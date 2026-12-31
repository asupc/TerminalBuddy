//! 参考 CC Switch 的通用 Codex 直连配置：auth.json + config.toml。
//! 应用内供应商独立保存；启用时保留其他 TOML 设置，备份并事务式写回两个 live 文件。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use chrono::Utc;
use serde_json::{json, Value};
use toml_edit::{value, DocumentMut, Item, Table};

use super::atomic_file::atomic_write_private;
use super::crypto_service::{decrypt_secret_field, encrypt_secret_field};
use super::llm_provider_service::{self, FetchedModel};
use super::path_service::PathService;
use crate::models::codex_provider::{
    normalize_available_models, CodexProvider, CodexProviderFile, CodexProviderInput, CodexProviderState,
};
use crate::models::llm_provider::validate_base_url;

const PROVIDER_ID: &str = "custom";
const BACKUP_DIR: &str = "terminal-buddy-backups";

pub(super) fn config_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn lock_error() -> String {
    "Codex 供应商配置锁不可用，请重试".to_string()
}

pub(super) fn resolve_config_dir() -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("CODEX_HOME").filter(|path| !path.is_empty()) {
        let path = PathBuf::from(path);
        return if path.is_absolute() {
            Ok(path)
        } else {
            std::env::current_dir()
                .map(|dir| dir.join(path))
                .map_err(|error| format!("无法解析 CODEX_HOME：{}", error))
        };
    }
    dirs::home_dir()
        .map(|dir| dir.join(".codex"))
        .ok_or_else(|| "无法确定 Codex 配置目录".to_string())
}

struct ProviderStore {
    path: PathBuf,
    config_dir: PathBuf,
}

fn store() -> Result<ProviderStore, String> {
    Ok(ProviderStore {
        path: PathService::require_data_dir()?.join("codex_providers.json"),
        config_dir: resolve_config_dir()?,
    })
}

pub(super) fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取 {} 失败：{}", path.display(), error)),
    }
}

pub(super) fn parse_config(bytes: &[u8]) -> Result<DocumentMut, String> {
    // 不把解析错误中的源码片段回传，TOML 里可能包含用户凭据。
    std::str::from_utf8(bytes)
        .ok()
        .and_then(|text| text.parse().ok())
        .ok_or_else(|| {
            "Codex config.toml 不是有效的 UTF-8 TOML，请修复后重试；原文件未更改".to_string()
        })
}

fn preserve_cli_credentials(config: &DocumentMut, auth: Option<&[u8]>) -> bool {
    // 系统凭据库由 CLI 管理，不得改成文件模式；已有官方文件凭据也不能被 API Key 替换。
    matches!(config.get("cli_auth_credentials_store").and_then(Item::as_str), Some("keyring" | "auto"))
        || auth.and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
            .is_some_and(|auth| has_chatgpt_auth(&auth))
}

fn has_chatgpt_auth(auth: &Value) -> bool {
    auth.get("auth_mode").and_then(Value::as_str) == Some("chatgpt")
        || auth.get("tokens").is_some_and(Value::is_object)
}

fn key_for(provider: &CodexProvider) -> Result<String, String> {
    decrypt_secret_field(&provider.api_key)
        .map_err(|_| format!("供应商「{}」的密钥无法解密，请重新录入", provider.name))
}

/// 只替换通用供应商相关字段；MCP、项目权限、功能开关及其注释保留。
fn build_config(current: &[u8], provider: &CodexProvider, key: &str) -> Result<Vec<u8>, String> {
    let mut doc = parse_config(current)?;
    if doc
        .get("model_providers")
        .is_some_and(|item| !item.is_table())
    {
        return Err("Codex model_providers 必须是 TOML 表；原文件未更改".to_string());
    }
    doc["model_provider"] = value(PROVIDER_ID);
    doc["model"] = value(&provider.model);
    // 新版 Codex CLI 已移除 disable_response_storage，保存/启用时清理旧配置残留。
    doc.remove("disable_response_storage");
    let reasoning_effort = provider.model_reasoning_effort(&provider.model);
    if reasoning_effort.is_empty() {
        doc.remove("model_reasoning_effort");
    } else {
        doc["model_reasoning_effort"] = value(reasoning_effort);
    }
    for (name, tokens) in [
        ("model_context_window", provider.context_window),
        (
            "model_auto_compact_token_limit",
            provider.auto_compact_token_limit,
        ),
    ] {
        if tokens == 0 {
            doc.remove(name);
        } else {
            doc[name] = value(i64::from(tokens));
        }
    }
    let mut table = Table::new();
    table["name"] = value(&provider.name);
    table["base_url"] = value(&provider.base_url);
    table["wire_api"] = value("responses");
    // 与 CC Switch 的 live/project/codex.rs 一致：新版自定义供应商通过表内
    // bearer token 认证；requires_openai_auth=false 避免无官方登录时卡在登录页。
    table["experimental_bearer_token"] = value(key);
    table["requires_openai_auth"] = value(false);
    if !doc.contains_key("model_providers") {
        doc["model_providers"] = Item::Table(Table::new());
    }
    // 替换该供应商的整张表，避免旧 env_key / auth 命令覆盖本次配置的密钥。
    doc["model_providers"][PROVIDER_ID] = Item::Table(table);
    Ok(doc.to_string().into_bytes())
}

/// 先收集完整旧值并备份；任一写入失败则恢复已写过的文件（包括原先不存在的文件）。
/// `pub(super)` 供其他 provider 服务复用同一套事务语义。
pub(super) fn write_transaction(
    writes: &[(PathBuf, Vec<u8>)],
    backup_root: Option<&Path>,
    writer: impl Fn(&Path, &[u8]) -> std::io::Result<()>,
) -> Result<(), String> {
    let previous = writes
        .iter()
        .map(|(path, _)| read_optional(path))
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(root) = backup_root {
        let dir = root.join(format!(
            "{}-{}",
            Utc::now().format("%Y%m%d-%H%M%S"),
            uuid::Uuid::new_v4()
        ));
        for ((path, _), bytes) in writes.iter().zip(&previous) {
            if let Some(bytes) = bytes {
                let name = path
                    .file_name()
                    .ok_or_else(|| "备份文件名无效".to_string())?;
                atomic_write_private(&dir.join(name), bytes)
                    .map_err(|error| format!("备份 Codex 配置失败：{}", error))?;
            }
        }
    }
    for (index, (path, bytes)) in writes.iter().enumerate() {
        if let Err(error) = writer(path, bytes) {
            let mut rollback_errors = Vec::new();
            for ((old_path, _), old_bytes) in writes[..index].iter().zip(&previous) {
                let result = match old_bytes {
                    Some(bytes) => atomic_write_private(old_path, bytes),
                    None => fs::remove_file(old_path),
                };
                if let Err(error) = result {
                    rollback_errors.push(format!("{}：{}", old_path.display(), error));
                }
            }
            return Err(if rollback_errors.is_empty() {
                format!("写入 {} 失败，已恢复原配置：{}", path.display(), error)
            } else {
                format!(
                    "写入失败：{}；部分恢复失败，请从 {} 恢复：{}",
                    error,
                    backup_root
                        .unwrap_or_else(|| Path::new(BACKUP_DIR))
                        .display(),
                    rollback_errors.join("；")
                )
            });
        }
    }
    Ok(())
}

impl ProviderStore {
    fn read(&self) -> Result<CodexProviderFile, String> {
        let Some(bytes) = read_optional(&self.path)? else {
            return Ok(CodexProviderFile::default());
        };
        serde_json::from_slice(&bytes)
            .map_err(|_| "Codex 供应商数据已损坏，请修复 codex_providers.json 后重试".to_string())
    }

    fn read_live(&self) -> Result<Option<(CodexProviderInput, String)>, String> {
        let Some(bytes) = read_optional(&self.config_dir.join("config.toml"))? else {
            return Ok(None);
        };
        let doc = parse_config(&bytes)?;
        let provider_id = doc
            .get("model_provider")
            .and_then(Item::as_str)
            .unwrap_or("openai");
        let table = doc
            .get("model_providers")
            .and_then(|providers| providers.get(provider_id));
        if table.is_some_and(|table| {
            ["env_key", "auth", "aws"]
                .iter()
                .any(|name| table.get(name).is_some())
        }) {
            // 这些凭据通道优先于静态 API Key，不冒充已经导入或启用了它们。
            return Ok(None);
        }
        let base_url = table
            .and_then(|table| table.get("base_url"))
            .and_then(Item::as_str)
            .or_else(|| {
                (provider_id == "openai").then(|| {
                    doc.get("openai_base_url")
                        .and_then(Item::as_str)
                        .unwrap_or("https://api.openai.com/v1")
                })
            });
        let Some(base_url) = base_url else {
            return Ok(None);
        };
        if table
            .and_then(|table| table.get("wire_api"))
            .and_then(Item::as_str)
            .is_some_and(|api| api != "responses")
        {
            return Ok(None);
        }
        // bearer token 优先；不需要读取 CLI 的账号文件，也不导入 ChatGPT 登录票据。
        let key = match table.and_then(|table| table.get("experimental_bearer_token")).and_then(Item::as_str) {
            Some(key) => key.trim().to_owned(),
            None => {
                let auth: Value = match read_optional(&self.config_dir.join("auth.json"))? {
                    Some(bytes) => serde_json::from_slice(&bytes)
                        .map_err(|_| "Codex auth.json 不是有效 JSON，请修复后重试".to_string())?,
                    None => json!({}),
                };
                if has_chatgpt_auth(&auth) {
                    return Ok(None);
                }
                auth.get("OPENAI_API_KEY").and_then(Value::as_str).unwrap_or("").trim().to_owned()
            }
        };
        if key.is_empty() {
            return Ok(None);
        }
        let number = |name| {
            doc.get(name)
                .and_then(Item::as_integer)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(0)
        };
        Ok(Some((
            CodexProviderInput {
                id: String::new(),
                name: table
                    .and_then(|table| table.get("name"))
                    .and_then(Item::as_str)
                    .unwrap_or("当前 Codex 配置")
                    .to_string(),
                base_url: base_url.to_string(),
                api_key: Some(key.clone()),
                model: doc
                    .get("model")
                    .and_then(Item::as_str)
                    .unwrap_or("")
                    .to_string(),
                models: Vec::new(),
                available_models: None,
                model_reasoning_efforts: Default::default(),
                model_variants: None,
                default_model_effort: None,
                reasoning_effort: Some(doc
                    .get("model_reasoning_effort")
                    .and_then(Item::as_str)
                    .unwrap_or("")
                    .to_string()),
                context_window: number("model_context_window"),
                auto_compact_token_limit: number("model_auto_compact_token_limit"),
                disable_response_storage: doc
                    .get("disable_response_storage")
                    .and_then(Item::as_bool)
                    .unwrap_or(true),
            },
            key,
        )))
    }

    fn active_id(&self, file: &CodexProviderFile) -> Result<Option<String>, String> {
        let Some((live, key)) = self.read_live()? else {
            return Ok(None);
        };
        let matches = |provider: &&CodexProvider| -> bool {
            provider.base_url.trim_end_matches('/') == live.base_url.trim_end_matches('/')
                && provider.model == live.model
                && Some(provider.model_reasoning_effort(&provider.model)) == live.reasoning_effort.as_deref()
                && provider.context_window == live.context_window
                && provider.auto_compact_token_limit == live.auto_compact_token_limit
                && key_for(provider).is_ok_and(|saved| saved == key)
        };
        // 同样配置可以另存多张卡，优先识别上次由本应用启用的那张。
        let preferred = file
            .providers
            .iter()
            .find(|provider| Some(&provider.id) == file.current_provider_id.as_ref())
            .filter(matches);
        Ok(preferred
            .or_else(|| file.providers.iter().find(matches))
            .map(|p| p.id.clone()))
    }

    fn view(&self, file: &CodexProviderFile) -> Result<CodexProviderState, String> {
        let (active_provider_id, config_error) = match self.active_id(file) {
            Ok(id) => (id, None),
            Err(error) => (None, Some(error)),
        };
        let providers = file
            .providers
            .iter()
            .map(|p| Ok(p.to_view(&key_for(p)?)))
            .collect::<Result<Vec<_>, String>>()?;
        Ok(CodexProviderState {
            providers,
            active_provider_id,
            config_dir: self.config_dir.to_string_lossy().to_string(),
            config_error,
        })
    }

    fn commit(&self, file: &CodexProviderFile, live: Option<&CodexProvider>) -> Result<(), String> {
        let bytes =
            serde_json::to_vec_pretty(file).map_err(|_| "编码 Codex 供应商失败".to_string())?;
        let mut writes = Vec::new();
        if let Some(provider) = live {
            super::codex_auth::ensure_idle()?;
            let path = self.config_dir.join("config.toml");
            let current = read_optional(&path)?.unwrap_or_default();
            let key = key_for(provider)?;
            // 先同步模型目录再收集写入项：目录损坏时本次不写任何文件。
            let mut doc = parse_config(&build_config(&current, provider, &key)?)?;
            let (catalog_path, catalog, catalog_changed) =
                super::codex_catalog::sync_catalog(&mut doc, &self.config_dir, provider)?;
            let auth_path = self.config_dir.join("auth.json");
            let auth = read_optional(&auth_path)?;
            let write_api_auth = !preserve_cli_credentials(&doc, auth.as_deref());
            if write_api_auth {
                // 兼容从 auth.json 取密钥的旧客户端。已有官方登录则只用供应商表内的 bearer token。
                doc["cli_auth_credentials_store"] = value("file");
            }
            writes.push((path, doc.to_string().into_bytes()));
            if catalog_changed {
                writes.push((catalog_path, catalog));
            }
            if write_api_auth {
                let auth = serde_json::to_vec_pretty(&json!({"OPENAI_API_KEY": key}))
                    .map_err(|_| "编码 Codex 凭据失败".to_string())?;
                writes.push((auth_path, auth));
            }
        }
        writes.push((self.path.clone(), bytes));
        let root = self.config_dir.join(BACKUP_DIR);
        write_transaction(&writes, live.map(|_| root.as_path()), atomic_write_private)
    }

    fn save(
        &self,
        input: CodexProviderInput,
        activate: bool,
    ) -> Result<CodexProviderState, String> {
        let mut file = self.read()?;
        let previous = if input.id.trim().is_empty() {
            None
        } else {
            Some(
                file.providers
                    .iter()
                    .find(|p| p.id == input.id.trim())
                    .ok_or_else(|| "Codex 供应商不存在，可能已被删除".to_string())?,
            )
        };
        let replacing_key = input
            .api_key
            .as_deref()
            .is_some_and(|key| !key.trim().is_empty());
        let previous_key = if replacing_key {
            None
        } else {
            previous.map(key_for).transpose()?
        };
        let should_activate = activate
            || file.providers.is_empty()
            || previous
                .is_some_and(|p| self.active_id(&file).ok().flatten().as_deref() == Some(&p.id));
        let keep_available_models = input.available_models.is_none();
        let (mut provider, key) = input.validate(previous_key.as_deref())?;
        if keep_available_models {
            if let Some(previous) = previous.filter(|p| {
                p.base_url.trim_end_matches('/') == provider.base_url.trim_end_matches('/')
                    && key_for(p).is_ok_and(|saved| saved == key)
            }) {
                provider.available_models = previous.available_models.clone();
            }
        }
        provider.created_at = previous
            .map(|p| p.created_at.clone())
            .unwrap_or_else(|| Utc::now().to_rfc3339());
        provider.updated_at = Utc::now().to_rfc3339();
        provider.api_key = encrypt_secret_field(&key)?;
        if provider.id.is_empty() {
            provider.id = uuid::Uuid::new_v4().to_string();
        }
        if let Some(slot) = file.providers.iter_mut().find(|p| p.id == provider.id) {
            *slot = provider.clone();
        } else {
            file.providers.push(provider.clone());
        }
        if should_activate {
            file.current_provider_id = Some(provider.id.clone());
        }
        self.commit(&file, should_activate.then_some(&provider))?;
        self.view(&file)
    }

    /// 只更新与本次请求相同地址和密钥的供应商，避免在途请求覆盖已修改的配置。
    fn cache_models(&self, id: &str, base_url: &str, key: &str, models: Vec<String>) -> Result<(), String> {
        let mut file = self.read()?;
        let Some(provider) = file.providers.iter_mut().find(|p| p.id == id) else {
            return Ok(());
        };
        if provider.base_url.trim_end_matches('/') != base_url.trim_end_matches('/')
            || key_for(provider)? != key {
            return Ok(());
        }
        provider.available_models = normalize_available_models(models)?;
        provider.updated_at = Utc::now().to_rfc3339();
        // 更新列表不改写或重新启用 Codex 的当前配置。
        self.commit(&file, None)
    }

    fn launch_provider(&self, provider_id: &str) -> Result<CodexProvider, String> {
        self.read()?.providers.into_iter().find(|p| p.id == provider_id)
            .ok_or_else(|| "Codex 供应商已被删除，请重新选择模型启动".to_string())
    }

    /// 注册独立供应商；CLI 参数选择本次会话的供应商，不切换全局默认及登录凭据。
    fn prepare_launch_args(&self, provider_id: &str, model_id: &str, effort: Option<&str>) -> Result<Vec<String>, String> {
        crate::models::profile_validation::quote_cmd_argument("Codex 模型", model_id)?;
        let provider = self.launch_provider(provider_id)?;
        let reasoning_effort = provider.launch_effort(model_id, effort)?;
        let id = uuid::Uuid::parse_str(&provider.id)
            .map_err(|_| "Codex 供应商 ID 无效，请重新添加".to_string())?;
        let launch_id = format!("terminal_buddy_{}", id.simple());
        let path = self.config_dir.join("config.toml");
        let current = read_optional(&path)?.unwrap_or_default();
        let mut doc = parse_config(&current)?;
        if doc.get("model_providers").is_some_and(|item| !item.is_table()) {
            return Err("Codex model_providers 必须是 TOML 表；原文件未更改".to_string());
        }
        if !doc.contains_key("model_providers") {
            doc["model_providers"] = Item::Table(Table::new());
        }
        let selected = parse_config(&build_config(b"", &provider, &key_for(&provider)?)?)?;
        doc["model_providers"][&launch_id] = selected["model_providers"][PROVIDER_ID].clone();
        // 新版 Codex CLI 已移除 disable_response_storage，启动模型时顺带清理旧配置残留。
        doc.remove("disable_response_storage");
        // 同步模型目录；config 或目录任一有变化才写入，避免重复启动产生冗余备份。
        let (catalog_path, catalog, catalog_changed) =
            super::codex_catalog::sync_catalog(&mut doc, &self.config_dir, &provider)?;
        // 显式选择「跟随模型默认」时，从目录读取该模型的默认档位，覆盖全局推理配置。
        let reasoning_effort = if effort == Some("") {
            super::codex_catalog::default_reasoning_level(&catalog, model_id).unwrap_or(reasoning_effort)
        } else {
            reasoning_effort
        };
        let updated = doc.to_string().into_bytes();
        let mut writes = Vec::new();
        if updated != current {
            writes.push((path, updated));
        }
        if catalog_changed {
            writes.push((catalog_path, catalog));
        }
        if !writes.is_empty() {
            write_transaction(&writes, Some(&self.config_dir.join(BACKUP_DIR)), atomic_write_private)?;
        }
        // -c 在新旧版 Codex 中均支持；不混用新版独立 profile 文件与旧版 profiles 表。
        // 参数只含非敏感配置，API 密钥始终留在受限权限的配置文件中。
        let mut args = vec!["-c".into(), format!("model_provider={launch_id}"), "--model".into(), model_id.into()];
        if !reasoning_effort.is_empty() {
            args.extend(["-c".into(), format!("model_reasoning_effort={reasoning_effort}")]);
        }
        for (name, tokens) in [("model_context_window", provider.context_window),
            ("model_auto_compact_token_limit", provider.auto_compact_token_limit)] {
            if tokens > 0 { args.extend(["-c".into(), format!("{name}={tokens}")]); }
        }
        Ok(args)
    }

    fn prepare_launch(&self, provider_id: &str, model_id: &str, effort: Option<&str>) -> Result<String, String> {
        let args = self.prepare_launch_args(provider_id, model_id, effort)?;
        let mut command = String::from("codex");
        for (index, arg) in args.iter().enumerate() {
            command.push(' ');
            if index > 0 && args[index - 1] == "--model" {
                command.push_str(&crate::models::profile_validation::quote_cmd_argument("Codex 模型", arg)?);
            } else { command.push_str(arg); }
        }
        Ok(command)
    }

    fn activate(&self, id: &str) -> Result<CodexProviderState, String> {
        let mut file = self.read()?;
        let provider = file
            .providers
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(|| "Codex 供应商不存在，可能已被删除".to_string())?;
        file.current_provider_id = Some(id.to_string());
        self.commit(&file, Some(provider))?;
        self.view(&file)
    }

    /// 取消默认供应商：撤掉本应用写入全局 Codex 配置的模型/供应商选择与凭据，
    /// 已保存的供应商卡片保留，可随时重新设为默认。
    fn clear_default(&self) -> Result<CodexProviderState, String> {
        super::codex_auth::ensure_idle()?;
        let mut file = self.read()?;
        file.current_provider_id = None;
        let config_path = self.config_dir.join("config.toml");
        let auth_path = self.config_dir.join("auth.json");
        let mut writes = Vec::new();
        if let Some(bytes) = read_optional(&config_path)? {
            let mut doc = parse_config(&bytes)?;
            if doc
                .get("model_providers")
                .is_some_and(|item| !item.is_table())
            {
                return Err("Codex model_providers 必须是 TOML 表；原文件未更改".to_string());
            }
            for key in [
                "model_provider",
                "model",
                "model_reasoning_effort",
                "model_context_window",
                "model_auto_compact_token_limit",
                "disable_response_storage",
            ] {
                doc.remove(key);
            }
            if let Some(table) = doc.get_mut("model_providers").and_then(Item::as_table_mut) {
                table.remove(PROVIDER_ID);
            }
            let updated = doc.to_string().into_bytes();
            if updated != bytes {
                writes.push((config_path, updated));
            }
        }
        if let Some(bytes) = read_optional(&auth_path)? {
            let mut auth: Value = serde_json::from_slice(&bytes)
                .map_err(|_| "Codex auth.json 不是有效 JSON，请修复后重试".to_string())?;
            if !has_chatgpt_auth(&auth)
                && auth.as_object_mut().is_some_and(|object| object.remove("OPENAI_API_KEY").is_some())
            {
                writes.push((
                    auth_path,
                    serde_json::to_vec_pretty(&auth)
                        .map_err(|_| "编码 Codex 凭据失败".to_string())?,
                ));
            }
        }
        writes.push((
            self.path.clone(),
            serde_json::to_vec_pretty(&file).map_err(|_| "编码 Codex 供应商失败".to_string())?,
        ));
        write_transaction(
            &writes,
            Some(&self.config_dir.join(BACKUP_DIR)),
            atomic_write_private,
        )?;
        self.view(&file)
    }

    fn delete(&self, id: &str) -> Result<CodexProviderState, String> {
        let mut file = self.read()?;
        if self.active_id(&file)?.as_deref() == Some(id) {
            return Err("请先启用其他供应商，再删除当前启用的供应商".to_string());
        }
        let index = file
            .providers
            .iter()
            .position(|p| p.id == id)
            .ok_or_else(|| "Codex 供应商不存在，可能已被删除".to_string())?;
        file.providers.remove(index);
        if file.current_provider_id.as_deref() == Some(id) {
            file.current_provider_id = None;
        }
        // 删除快速启动注册的供应商表，避免已删除供应商的密钥留在当前配置中。
        let path = self.config_dir.join("config.toml");
        let mut config = read_optional(&path)?.map(|bytes| parse_config(&bytes)).transpose()?;
        let removed = uuid::Uuid::parse_str(id).ok().is_some_and(|uuid| {
            config.as_mut().and_then(|doc| doc.get_mut("model_providers"))
                .and_then(Item::as_table_mut)
                .and_then(|table| table.remove(&format!("terminal_buddy_{}", uuid.simple())))
                .is_some()
        });
        if removed {
            let bytes = serde_json::to_vec_pretty(&file).map_err(|_| "编码 Codex 供应商失败".to_string())?;
            write_transaction(&[(path, config.unwrap().to_string().into_bytes()), (self.path.clone(), bytes)],
                Some(&self.config_dir.join(BACKUP_DIR)), atomic_write_private)?;
        } else {
            self.commit(&file, None)?;
        }
        self.view(&file)
    }

    fn import(&self) -> Result<CodexProviderState, String> {
        let (input, _) = self.read_live()?.ok_or_else(|| {
            "当前没有可导入的 Codex 通用 API 配置；需要 Responses 端点、模型和 API 密钥".to_string()
        })?;
        let (mut provider, key) = input.validate(None)?;
        let mut file = self.read()?;
        if self.active_id(&file)?.is_some() {
            return Err("当前 Codex 配置已存在于供应商列表中".to_string());
        }
        provider.id = uuid::Uuid::new_v4().to_string();
        provider.created_at = Utc::now().to_rfc3339();
        provider.updated_at = provider.created_at.clone();
        provider.api_key = encrypt_secret_field(&key)?;
        file.current_provider_id = Some(provider.id.clone());
        file.providers.push(provider);
        // 导入只保存应用数据，绝不改写已有 Codex 配置。
        self.commit(&file, None)?;
        self.view(&file)
    }
}

pub const CODEX_REF_PREFIX: &str = "__TB_CODEX_REF__:";

/// 启动引用为 `供应商[@档位]:模型`，档位放在供应商一侧以保留模型 ID 内的冒号。
pub fn expand_leading_codex_ref(command: &str) -> Result<String, String> {
    let trimmed = command.trim_start();
    let Some(rest) = trimmed.strip_prefix(CODEX_REF_PREFIX) else { return Ok(command.to_string()); };
    let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
    let (provider_id, model_id) = rest[..end].split_once(':')
        .filter(|(p, m)| !p.is_empty() && !m.is_empty())
        .ok_or_else(|| "Codex 模型引用无效，请重新选择模型启动".to_string())?;
    let (provider_id, effort) = provider_id.split_once('@')
        .map_or((provider_id, None), |(id, effort)| (id, Some(effort)));
    let _guard = config_lock().lock().map_err(|_| lock_error())?;
    let mut expanded = store()?.prepare_launch(provider_id, model_id, effort)?;
    let suffix = rest[end..].trim_start();
    if !suffix.is_empty() { expanded.push(' '); expanded.push_str(suffix); }
    Ok(expanded)
}

/// 原生 app-server 直接使用参数数组，密钥留在受限权限的供应商配置中。
pub(crate) fn native_session_args(provider_id: &str, model_id: &str, effort: Option<&str>) -> Result<Vec<String>, String> {
    let _guard = config_lock().lock().map_err(|_| lock_error())?;
    let mut args = store()?.prepare_launch_args(provider_id, model_id, effort)?.into_iter();
    let mut result = Vec::new();
    while let Some(arg) = args.next() {
        // 模型通过 thread/start 或 thread/resume 传递，app-server 只接收配置覆盖项。
        if arg == "--model" { args.next(); } else { result.push(arg); }
    }
    Ok(result)
}

pub(crate) fn validate_launch_effort(provider_id: &str, model_id: &str, effort: &str) -> Result<(), String> {
    let _guard = config_lock().lock().map_err(|_| lock_error())?;
    store()?.launch_provider(provider_id)?.launch_effort(model_id, Some(effort))?;
    Ok(())
}

pub fn get_provider_state() -> Result<CodexProviderState, String> {
    let _guard = config_lock().lock().map_err(|_| lock_error())?;
    let store = store()?;
    store.view(&store.read()?)
}

pub fn save_provider(
    input: CodexProviderInput,
    activate: bool,
) -> Result<CodexProviderState, String> {
    let _guard = config_lock().lock().map_err(|_| lock_error())?;
    store()?.save(input, activate)
}

pub fn activate_provider(id: &str) -> Result<CodexProviderState, String> {
    let _guard = config_lock().lock().map_err(|_| lock_error())?;
    store()?.activate(id)
}

pub fn clear_default_provider() -> Result<CodexProviderState, String> {
    let _guard = config_lock().lock().map_err(|_| lock_error())?;
    store()?.clear_default()
}

pub fn delete_provider(id: &str) -> Result<CodexProviderState, String> {
    let _guard = config_lock().lock().map_err(|_| lock_error())?;
    store()?.delete(id)
}

pub fn import_provider() -> Result<CodexProviderState, String> {
    let _guard = config_lock().lock().map_err(|_| lock_error())?;
    store()?.import()
}

pub async fn fetch_models(
    base_url: String,
    api_key: String,
    provider_id: Option<String>,
) -> Result<Vec<FetchedModel>, String> {
    let base_url = validate_base_url(&base_url)?;
    let lookup_id = provider_id.clone();
    let key = crate::runtime::async_runtime::spawn_blocking(move || {
        let _guard = config_lock().lock().map_err(|_| lock_error())?;
        if !api_key.trim().is_empty() {
            return Ok(api_key.trim().to_string());
        }
        let store = store()?;
        let file = store.read()?;
        let provider = file
            .providers
            .iter()
            .find(|p| Some(&p.id) == lookup_id.as_ref())
            .ok_or_else(|| "请先填写 API 密钥".to_string())?;
        key_for(provider)
    })
    .await
    .map_err(|error| format!("读取 Codex 密钥失败：{}", error))??;
    let fetched = llm_provider_service::fetch_provider_models(&base_url, &key, "", None).await?;
    let ids = normalize_available_models(fetched.into_iter().map(|model| model.id).collect())?;
    if let Some(id) = provider_id.filter(|id| !id.is_empty()) {
        let models = ids.clone();
        crate::runtime::async_runtime::spawn_blocking(move || {
            let _guard = config_lock().lock().map_err(|_| lock_error())?;
            store()?.cache_models(&id, &base_url, &key, models)
        }).await.map_err(|error| format!("保存 Codex 模型列表失败：{}", error))??;
    }
    Ok(ids.into_iter().map(|id| FetchedModel { id }).collect())
}

#[cfg(test)]
#[path = "codex_provider_tests.rs"]
mod tests;
