//! 全平台大模型供应商服务：`llm_providers.json` CRUD、模型列表拉取、
//! 引用展开（`__TB_CLAUDE_REF__` → 临时 `--settings` 文件）、临时文件清理。
//!
//! 引用展开走临时 `--settings` 文件，不依赖用户级 `settings.json`；
//! 只有供应商显式设置了 `defaultModel` 时，保存后才会把用户级
//! `~/.claude/settings.json` 改写为该供应商 + 模型，供普通启动与历史会话恢复使用。

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::atomic_file::{atomic_write, atomic_write_private};
use super::crypto_service::{decrypt_secret_field, encrypt_secret_field};
use super::path_service::PathService;
use crate::models::llm_provider::{
    resolve_model_effort, LlmLaunchModel, LlmLaunchTarget, LlmProvider, LlmProviderFile,
    LlmProviderInput, LlmProviderView, CLAUDE_PROVIDER_REF_PREFIX, CLAUDE_REF_PREFIX,
    CLAUDE_TEMP_SETTINGS_PREFIX, EFFORT_LEVELS,
};
use crate::models::profile_validation::{quote_cmd_argument, reject_control_chars};

const PROVIDERS_FILE: &str = "llm_providers.json";
const TEMP_MAP_FILE: &str = "claude_temp_map.json";
/// 启动时清扫超过此时长的残留临时 settings。
const STALE_TEMP_SETTINGS_AGE: Duration = Duration::from_secs(24 * 3600);
/// 模型列表拉取：单个候选 URL 超时。
const FETCH_TIMEOUT_SECS: u64 = 15;

/// 供应商文件读改写互斥锁：并发 save 不丢更新，list 读到一致快照。
fn providers_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn lock_error() -> String {
    "供应商配置读写锁不可用，请重试".to_string()
}

fn providers_path() -> Result<PathBuf, String> {
    Ok(PathService::require_data_dir()?.join(PROVIDERS_FILE))
}

fn temp_map_path() -> Result<PathBuf, String> {
    Ok(PathService::require_data_dir()?.join(TEMP_MAP_FILE))
}

/// 内存映射：`terminalId → 临时 settings 路径`。落盘小表是持久备份，
/// 内存映射供关闭清理时免读盘。
fn temp_file_registry() -> &'static Mutex<HashMap<String, PathBuf>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn read_providers_file() -> Result<LlmProviderFile, String> {
    let path = providers_path()?;
    let content = match fs::read_to_string(&path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(LlmProviderFile::default()),
        Err(error) => return Err(format!("读取供应商配置失败：{}", error)),
    };
    if content.trim().is_empty() {
        return Ok(LlmProviderFile::default());
    }
    serde_json::from_str(&content)
        .map_err(|_| format!("供应商配置文件已损坏（{}），请修复或删除后重试", path.display()))
}

fn write_providers_file(file: &LlmProviderFile) -> Result<(), String> {
    let content = serde_json::to_vec_pretty(file).map_err(|_| "无法编码供应商配置".to_string())?;
    atomic_write_private(&providers_path()?, &content)
        .map_err(|error| format!("写入供应商配置失败：{}", error))
}

fn sort_providers(providers: &mut [LlmProvider]) {
    providers.sort_by(|a, b| {
        a.sort_index
            .cmp(&b.sort_index)
            .then_with(|| a.created_at.cmp(&b.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
}

/// 已保存密文 → 解密 Key。解密失败说明密钥材料损坏，显式报错不静默。
fn decrypted_key(provider: &LlmProvider) -> Result<String, String> {
    if provider.api_key.is_empty() {
        return Ok(String::new());
    }
    decrypt_secret_field(&provider.api_key).map_err(|_| {
        format!(
            "供应商「{}」的密钥无法解密，请重新录入密钥",
            provider.name
        )
    })
}

fn to_view(provider: &LlmProvider) -> Result<LlmProviderView, String> {
    let key = decrypted_key(provider)?;
    Ok(provider.to_view(&key))
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/// 列出全部供应商（脱敏视图），按 `sortIndex` 排序。
pub fn list_providers() -> Result<Vec<LlmProviderView>, String> {
    let _guard = providers_lock().lock().map_err(|_| lock_error())?;
    let mut file = read_providers_file()?;
    sort_providers(&mut file.providers);
    file.providers.iter().map(to_view).collect()
}

/// 新建 + 更新合一：`input.id` 为空是新建，否则按 id 更新。
/// 返回脱敏视图。 Key 留空沿用已保存密钥。
pub fn save_provider(input: LlmProviderInput) -> Result<LlmProviderView, String> {
    let _guard = providers_lock().lock().map_err(|_| lock_error())?;
    let mut file = read_providers_file()?;
    let is_update = !input.id.trim().is_empty();
    let previous_key = if is_update {
        let previous = file
            .providers
            .iter()
            .find(|provider| provider.id == input.id.trim())
            .ok_or_else(|| "供应商不存在，可能已被删除".to_string())?;
        Some(decrypted_key(previous)?)
    } else {
        None
    };
    let (mut provider, key) = input.validate(previous_key.as_deref())?;
    let now = Utc::now().to_rfc3339();
    if is_update {
        let id = provider.id.clone();
        let slot_index = file
            .providers
            .iter()
            .position(|provider| provider.id == id)
            .ok_or_else(|| "供应商不存在，可能已被删除".to_string())?;
        if file.providers[slot_index].created_at.is_empty() {
            provider.created_at = now.clone();
        } else {
            provider.created_at.clone_from(&file.providers[slot_index].created_at);
        }
        provider.updated_at.clone_from(&now);
        provider.api_key = encrypt_secret_field(&key)?;
        if provider.is_default {
            for other in file.providers.iter_mut() {
                other.is_default = other.id == id;
            }
        }
        // 默认模型是全局唯一的一份 Claude 默认配置，其他供应商的旧标记要清掉。
        if !provider.default_model.is_empty() {
            for other in file.providers.iter_mut() {
                if other.id != id {
                    other.default_model.clear();
                }
            }
        }
        file.providers[slot_index] = provider.clone();
    } else {
        provider.id = uuid::Uuid::new_v4().to_string();
        provider.created_at = now.clone();
        provider.updated_at = now;
        provider.api_key = encrypt_secret_field(&key)?;
        if provider.is_default || file.providers.is_empty() {
            for other in file.providers.iter_mut() {
                other.is_default = false;
            }
            provider.is_default = true;
        }
        if !provider.default_model.is_empty() {
            for other in file.providers.iter_mut() {
                other.default_model.clear();
            }
        }
        file.providers.push(provider.clone());
    }
    sort_providers(&mut file.providers);
    write_providers_file(&file)?;
    let view = to_view(&provider)?;
    let has_default_model = !provider.default_model.is_empty();
    // 写用户级 settings 要拿另一把锁，先释放供应商文件锁，避免锁顺序耦合。
    drop(_guard);
    if has_default_model {
        write_default_claude_settings(&provider, &key).map_err(|error| {
            format!("供应商已保存，但写入 Claude 默认配置失败：{}", error)
        })?;
    }
    Ok(view)
}

/// 删除供应商。删除默认供应商后允许没有默认（右键菜单不再平铺任何模型）。
/// 不阻止删除：引用该供应商的页签快照在启动/恢复时按失效分支提示。
pub fn delete_provider(id: &str) -> Result<Vec<LlmProviderView>, String> {
    let _guard = providers_lock().lock().map_err(|_| lock_error())?;
    let mut file = read_providers_file()?;
    let position = file
        .providers
        .iter()
        .position(|provider| provider.id == id)
        .ok_or_else(|| "供应商不存在，可能已被删除".to_string())?;
    file.providers.remove(position);
    sort_providers(&mut file.providers);
    write_providers_file(&file)?;
    file.providers.iter().map(to_view).collect()
}

pub fn set_default_provider(id: &str) -> Result<Vec<LlmProviderView>, String> {
    let _guard = providers_lock().lock().map_err(|_| lock_error())?;
    let mut file = read_providers_file()?;
    if !file.providers.iter().any(|provider| provider.id == id) {
        return Err("供应商不存在，可能已被删除".to_string());
    }
    let now = Utc::now().to_rfc3339();
    for provider in file.providers.iter_mut() {
        let is_default = provider.id == id;
        if provider.is_default != is_default {
            provider.is_default = is_default;
            provider.updated_at.clone_from(&now);
        }
    }
    sort_providers(&mut file.providers);
    write_providers_file(&file)?;
    file.providers.iter().map(to_view).collect()
}

/// 取消所有默认标记：允许没有默认供应商，此时右键菜单不平铺任何模型。
pub fn clear_default_provider() -> Result<Vec<LlmProviderView>, String> {
    let _guard = providers_lock().lock().map_err(|_| lock_error())?;
    let mut file = read_providers_file()?;
    let now = Utc::now().to_rfc3339();
    for provider in file.providers.iter_mut() {
        if provider.is_default {
            provider.is_default = false;
            provider.updated_at.clone_from(&now);
        }
    }
    write_providers_file(&file)?;
    file.providers.iter().map(to_view).collect()
}

/// 按 `ids` 顺序重排 `sortIndex`（0 起）。列表须与现有 id 集合完全一致。
pub fn update_provider_order(ids: &[String]) -> Result<Vec<LlmProviderView>, String> {
    let _guard = providers_lock().lock().map_err(|_| lock_error())?;
    let mut file = read_providers_file()?;
    let unique_ids: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
    if ids.len() != file.providers.len()
        || unique_ids.len() != ids.len()
        || !ids.iter().all(|id| file.providers.iter().any(|provider| &provider.id == id))
    {
        return Err("排序列表与现有供应商不一致，请刷新后重试".to_string());
    }
    let now = Utc::now().to_rfc3339();
    for (index, id) in ids.iter().enumerate() {
        if let Some(provider) = file.providers.iter_mut().find(|provider| &provider.id == id) {
            provider.sort_index = index as i32;
            provider.updated_at.clone_from(&now);
        }
    }
    sort_providers(&mut file.providers);
    write_providers_file(&file)?;
    file.providers.iter().map(to_view).collect()
}

/// 右键菜单数据源：仅可用模型（`enabled`），不含 Key。
/// 按"默认优先、再 `sortIndex`"排序，`effort` 为解析后档位。
pub fn list_launch_targets() -> Result<Vec<LlmLaunchTarget>, String> {
    let _guard = providers_lock().lock().map_err(|_| lock_error())?;
    let mut file = read_providers_file()?;
    file.providers.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.sort_index.cmp(&b.sort_index))
            .then_with(|| a.created_at.cmp(&b.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(file
        .providers
        .iter()
        .map(|provider| LlmLaunchTarget {
            provider_id: provider.id.clone(),
            provider_name: provider.name.clone(),
            is_default: provider.is_default,
            models: provider
                .enabled_models
                .iter()
                .filter(|model| model.enabled)
                .map(|model| LlmLaunchModel {
                    id: model.id.clone(),
                    effort: resolve_model_effort(model, &provider.default_effort_level),
                    context_window: model.context_window,
                })
                .collect(),
        })
        .collect())
}

// ---------------------------------------------------------------------------
// 模型列表拉取
// ---------------------------------------------------------------------------

/// 拉取到的模型 id 列表（去重、trim、过滤空与控制字符）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedModel {
    pub id: String,
}

/// 候选 URL 策略（按序）：显式 `modelsUrl` ＞ `baseUrl` 本身以 `/v1` 结尾则
/// `{base}/models` ＞ `{base}/v1/models` ＞ `{base}/models` ＞ 剥离已知兼容后缀
/// 后重拼 `/v1/models` 与 `/models`。
pub fn candidate_models_urls(base_url: &str, models_url: &str) -> Vec<String> {
    let mut candidates = Vec::new();
    let push = |list: &mut Vec<String>, url: String| {
        if !url.is_empty() && !list.contains(&url) {
            list.push(url);
        }
    };
    let models_url = models_url.trim().trim_end_matches('/');
    if !models_url.is_empty() {
        push(&mut candidates, models_url.to_string());
    }
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return candidates;
    }
    if base.ends_with("/v1") {
        push(&mut candidates, format!("{}/models", base));
    }
    push(&mut candidates, format!("{}/v1/models", base.trim_end_matches("/v1")));
    push(&mut candidates, format!("{}/models", base.trim_end_matches("/v1")));
    const COMPAT_SUFFIXES: &[&str] = &["/api/anthropic", "/anthropic", "/claudecode", "/claude-code", "/api"];
    for suffix in COMPAT_SUFFIXES {
        if let Some(stripped) = base.strip_suffix(suffix) {
            let stripped = stripped.trim_end_matches('/');
            if stripped.is_empty() {
                continue;
            }
            push(&mut candidates, format!("{}/v1/models", stripped));
            push(&mut candidates, format!("{}/models", stripped));
        }
    }
    candidates
}

fn parse_models_payload(payload: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    let mut collect = |value: &Value| match value {
        Value::String(id) => ids.push(id.clone()),
        Value::Object(map) => {
            if let Some(id) = map.get("id").or_else(|| map.get("name")).and_then(Value::as_str) {
                ids.push(id.to_string());
            }
        }
        _ => {}
    };
    if let Some(list) = payload.get("data").or_else(|| payload.get("models")).and_then(Value::as_array) {
        for item in list {
            collect(item);
        }
    }
    let mut seen = std::collections::HashSet::new();
    ids.into_iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty() && !id.chars().any(char::is_control) && seen.insert(id.clone()))
        .collect()
}

fn sanitize_fetch_error(body: &str, api_key: &str) -> String {
    let mut text: String = body.chars().take(200).collect();
    if !api_key.is_empty() {
        text = text.replace(api_key, "***");
    }
    // 控制字符会污染日志与前端展示，压成空白。
    text.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// 手动拉取供应商的模型列表（只读，不落盘）。`api_key` 为空且带 `provider_id`
/// 时用已保存的解密 Key。404/405 换下一个候选继续，其他状态直接返回错误。
pub async fn fetch_provider_models(
    base_url: &str,
    api_key: &str,
    models_url: &str,
    provider_id: Option<&str>,
) -> Result<Vec<FetchedModel>, String> {
    let base_url = base_url.trim().trim_end_matches('/').to_string();
    if base_url.is_empty() {
        return Err("请先填写 API 地址".to_string());
    }
    let mut key = api_key.trim().to_string();
    if key.is_empty() {
        if let Some(id) = provider_id.map(str::trim).filter(|id| !id.is_empty()) {
            let _guard = providers_lock().lock().map_err(|_| lock_error())?;
            let file = read_providers_file()?;
            let provider = file
                .providers
                .iter()
                .find(|provider| provider.id == id)
                .ok_or_else(|| "供应商不存在，可能已被删除".to_string())?;
            key = decrypted_key(provider)?;
        }
    }
    let candidates = candidate_models_urls(&base_url, models_url);
    if candidates.is_empty() {
        return Err("无法从 API 地址推导出模型列表端点".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(FETCH_TIMEOUT_SECS))
        .build()
        .map_err(|error| format!("创建网络请求失败：{}", error))?;
    let mut last_error = String::from("所有候选端点均不可用");
    for url in &candidates {
        let mut request = client.get(url);
        if !key.is_empty() {
            let bearer = format!("Bearer {}", key);
            request = request.header("Authorization", bearer).header("x-api-key", &key);
        }
        let response = match request.send().await {
            Ok(response) => response,
            Err(error) => {
                last_error = if error.is_timeout() {
                    format!("请求 {} 超时（{} 秒）", url, FETCH_TIMEOUT_SECS)
                } else {
                    format!("请求 {} 失败：{}", url, error)
                };
                continue;
            }
        };
        let status = response.status();
        if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            last_error = format!("{} 返回 {}", url, status.as_u16());
            continue;
        }
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(format!(
                "拉取模型列表失败（HTTP {}）：{}",
                status.as_u16(),
                sanitize_fetch_error(&body, &key)
            ));
        }
        let payload: Value = response
            .json()
            .await
            .map_err(|error| format!("模型列表响应不是有效 JSON：{}", error))?;
        let ids = parse_models_payload(&payload);
        return Ok(ids.into_iter().map(|id| FetchedModel { id }).collect());
    }
    Err(last_error)
}

// ---------------------------------------------------------------------------
// 引用展开：`__TB_CLAUDE_REF__:<providerId>:<modelId>` → 临时 `--settings`
// ---------------------------------------------------------------------------

/// 解析引用标记：返回 `(providerId, modelId, 引用 token 结束位置)`。
/// `modelId` 取首个空白分隔 token 的剩余部分（保存时已禁空白，无歧义）。
fn parse_claude_ref(command: &str) -> Option<(String, String, usize)> {
    let trimmed = command.trim_start();
    let rest = trimmed.strip_prefix(CLAUDE_REF_PREFIX)?;
    let token_end = rest.find(char::is_whitespace).unwrap_or(rest.len());
    let token = &rest[..token_end];
    let (provider_id, model_id) = token.split_once(':')?;
    if provider_id.is_empty() || model_id.is_empty() {
        return None;
    }
    let token_start = trimmed.len() - rest.len() - CLAUDE_REF_PREFIX.len();
    Some((provider_id.to_string(), model_id.to_string(), token_start + CLAUDE_REF_PREFIX.len() + token.len()))
}

/// claude 按 `${ANTHROPIC_BASE_URL}/v1/messages` 拼接请求路径（实测 CLI 2.1.292），
/// 供应商地址若带 `/v1` 后缀（中转站常见粘贴形态）会被拼成 `/v1/v1/messages` 而 404。
/// 只改写进 env 的 API 根地址；`llm_providers.json` 保存用户原输入，
/// 模型列表拉取的候选 URL 策略对两种形态本就兼容。
fn api_root(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    trimmed.strip_suffix("/v1").unwrap_or(trimmed).to_string()
}

/// 生成临时 settings JSON。附带 TerminalBuddy hooks（`managed_hooks_object`）：
/// hook 随一次性文件下发，不再写入用户级 settings.json（旧版残留由桌面端启动时清理）。
/// 所有档位都写 `env.CLAUDE_CODE_EFFORT_LEVEL`：该 env 键优先级最高，用户级
/// settings.json 里残留的同名值会穿透临时文件未写的键，把所选档位压回去。
/// 同理，四档 `ANTHROPIC_DEFAULT_*_MODEL` 与 `CLAUDE_CODE_SUBAGENT_MODEL` 也全部
/// 写成所选模型：残留值会把 /model 档位切换、后台任务（Haiku）、子代理引到
/// 当前供应商上不存在的模型。
/// `level=max` 时不写 `effortLevel` / `modelSettings`（文件键仅收录到 xhigh）。
/// 上下文窗口两键互斥：配置了真实窗口写 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`
/// （auto-compact 按真实值触发）；未配置写 `CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_
/// WINDOW_ENFORCEMENT`，关闭 Claude Code 2.1.292+ 对未知模型按 200k 假设窗口的
/// 黄色告警（恢复旧行为）。
fn build_temp_settings(
    provider: &LlmProvider,
    decrypted_key: &str,
    model_id: &str,
    context_window: u32,
    max_output_tokens: u32,
    level: &str,
) -> Value {
    let mut env = serde_json::Map::new();
    env.insert("ANTHROPIC_BASE_URL".to_string(), json!(api_root(&provider.base_url)));
    env.insert(provider.auth_type.clone(), json!(decrypted_key));
    env.insert("ANTHROPIC_MODEL".to_string(), json!(model_id));
    // 档位映射与子代理模型全部锚定到所选模型：这些 env 键同样按 key 合并，
    // 用户级 settings.json 的残留值会穿透未写键（同 CLAUDE_CODE_EFFORT_LEVEL）。
    for key in [
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL",
    ] {
        env.insert(key.to_string(), json!(model_id));
    }
    if context_window > 0 {
        env.insert(
            "CLAUDE_CODE_MAX_CONTEXT_TOKENS".to_string(),
            json!(context_window.to_string()),
        );
    } else {
        // 未配置窗口：关闭 Claude Code 对未知模型的 200k 假设强制（官方出口），
        // 恢复旧行为并消除黄色告警。
        env.insert(
            "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT".to_string(),
            json!("1"),
        );
    }
    if max_output_tokens > 0 {
        env.insert(
            "CLAUDE_CODE_MAX_OUTPUT_TOKENS".to_string(),
            json!(max_output_tokens.to_string()),
        );
    }
    env.insert("CLAUDE_CODE_EFFORT_LEVEL".to_string(), json!(level));
    let mut root = serde_json::Map::new();
    if level != "max" {
        root.insert("effortLevel".to_string(), json!(level));
        root.insert(
            "modelSettings".to_string(),
            json!({ model_id: { "effortLevel": level } }),
        );
    }
    root.insert("model".to_string(), json!(model_id));
    root.insert("env".to_string(), Value::Object(env));
    // TerminalBuddy hooks 随临时文件下发；各 settings 来源的 hooks 会合并执行，
    // 用户级残留已在启动时清理，避免同一事件触发两次。
    root.insert(
        "hooks".to_string(),
        super::claude_hook_settings::managed_hooks_object(),
    );
    Value::Object(root)
}

fn find_provider_for_ref(provider_id: &str) -> Result<(LlmProvider, String), String> {
    let _guard = providers_lock().lock().map_err(|_| lock_error())?;
    let file = read_providers_file()?;
    let provider = file
        .providers
        .iter()
        .find(|provider| provider.id == provider_id)
        .ok_or_else(|| {
            "模型会话配置已失效：供应商已被删除，请从右键菜单重新选择模型启动".to_string()
        })?
        .clone();
    let key = decrypted_key(&provider)?;
    if key.is_empty() {
        return Err(format!(
            "供应商「{}」未配置密钥，请先补填密钥",
            provider.name
        ));
    }
    Ok((provider, key))
}

fn write_temp_settings(content: &Value) -> Result<PathBuf, String> {
    let bytes = serde_json::to_vec_pretty(content).map_err(|_| "无法编码临时模型配置".to_string())?;
    let path = std::env::temp_dir().join(format!(
        "{}{}.json",
        CLAUDE_TEMP_SETTINGS_PREFIX,
        uuid::Uuid::new_v4()
    ));
    atomic_write_private(&path, &bytes).map_err(|error| format!("写入临时模型配置失败：{}", error))?;
    Ok(path)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TempMapEntry {
    path: String,
    created_at: String,
}

fn read_temp_map() -> Result<BTreeMap<String, TempMapEntry>, String> {
    let path = temp_map_path()?;
    let content = match fs::read_to_string(&path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(format!("读取临时模型配置映射失败：{}", error)),
    };
    if content.trim().is_empty() {
        return Ok(BTreeMap::new());
    }
    serde_json::from_str(&content).map_err(|_| {
        format!(
            "临时模型配置映射文件已损坏，请删除 {} 后重试",
            path.to_string_lossy()
        )
    })
}

fn write_temp_map(map: &BTreeMap<String, TempMapEntry>) -> Result<(), String> {
    let path = temp_map_path()?;
    let bytes = serde_json::to_vec_pretty(map).map_err(|_| "无法编码临时模型配置映射".to_string())?;
    // 落盘小表只增不改、无密钥；路径解析失败显式报错，绝不静默回退。
    atomic_write(&path, &bytes).map_err(|error| format!("写入临时模型配置映射失败：{}", error))
}

/// 某终端启动时的临时模型配置快照：只取状态栏需要的模型、上下文窗口与思考强度，
/// 不把含密钥的完整 settings 暴露给调用方。
#[derive(Clone, Debug, Default)]
pub struct TerminalLaunchConfig {
    pub model: Option<String>,
    pub context_window: Option<u64>,
    pub effort: Option<String>,
}

include!("launch.rs");

#[cfg(test)]
mod tests;
