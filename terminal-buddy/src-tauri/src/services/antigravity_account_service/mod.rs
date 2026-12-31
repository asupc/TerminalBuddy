//! Antigravity（agy）多账号管理服务。
//!
//! 设计边界：
//! 1. 录入授权 Token 后仅做标准 Google OAuth 身份解析（JWT `id_token` 解码 / `acp-auth-state.json` / Google UserInfo），
//!    **绝不使用授权 Token 发起任何 LLM 推理或模型接口调用**。
//! 2. 浏览器 OAuth 登录通过隔离目录拉起官方 `agy acp --login` 完成，原样保留 `agy` 生成的凭据文件，100% 兼容 `agy` 原生格式。
//! 3. 每个账号物化独立的 `GEMINI_HOME` 隔离目录并写入 `antigravity-keyring-unavailable` 标记，
//!    支持桌面端同时并发运行多个不同账号的原生 ACP 会话与终端 CLI 会话。
use crate::models::antigravity_account::{
    AntigravityAccountRecord, AntigravityAccountState, AntigravityAccountStoreFile,
    AntigravityAccountView, AntigravityOAuthCompleteInput, AntigravityOAuthStartResult,
    AntigravityQuotaSummary, AntigravityQuotaWindow, AntigravityTokenInput,
};
use super::agent_cli_service::{self, CliTool};
use super::atomic_file::atomic_write_private;
use super::crypto_service::{decrypt_secret_field, encrypt_secret_field};
use super::path_service::PathService;
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use chrono::Utc;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;

/// 终端命令行引用前缀：后端在启动终端前展开为带隔离 `GEMINI_HOME` 的启动命令，不把凭据暴露进命令行。
pub const ANTIGRAVITY_REF_PREFIX: &str = "__tb_agy_account__:";

const STORE_FILE_NAME: &str = "antigravity_accounts.json";
const PROFILES_DIR_NAME: &str = "antigravity-profiles";
const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URLS: &[&str] = &[
    "https://www.googleapis.com/oauth2/v2/userinfo",
    "https://openidconnect.googleapis.com/v1/userinfo",
];
const ISOLATED_SSH_CONNECTION: &str = "127.0.0.1 0 127.0.0.1 0";

#[derive(Debug, Clone, Default)]
struct AccountIdentity {
    email: String,
    name: String,
    picture: String,
    subject: String,
}

struct PendingOAuthLogin {
    child: Child,
    stdin: Option<ChildStdin>,
    staging_dir: PathBuf,
    output_rx: mpsc::Receiver<String>,
    created_at: Instant,
}

struct OAuthCapturedFiles {
    token_raw: String,
    auth_state_raw: Option<String>,
}

fn store_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn pending_oauth_logins() -> &'static Mutex<HashMap<String, PendingOAuthLogin>> {
    static MAP: OnceLock<Mutex<HashMap<String, PendingOAuthLogin>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn store_path() -> Result<PathBuf> {
    Ok(PathService::require_data_dir()?.join(STORE_FILE_NAME))
}

fn profiles_root() -> Result<PathBuf> {
    Ok(PathService::require_data_dir()?.join(PROFILES_DIR_NAME))
}

fn load_store_from(path: &Path) -> Result<AntigravityAccountStoreFile> {
    if !path.exists() {
        return Ok(AntigravityAccountStoreFile::default());
    }
    let bytes = fs::read(path).map_err(|e| format!("读取 Antigravity 账号配置失败：{e}"))?;
    serde_json::from_slice(&bytes)
        .map_err(|_| "Antigravity 账号配置已损坏，请检查 antigravity_accounts.json".to_string())
}

fn save_store_to(path: &Path, store: &AntigravityAccountStoreFile) -> Result<()> {
    crate::services::atomic_file::write_json(path, store, true, " Antigravity 账号配置")
}

fn to_state(store: &AntigravityAccountStoreFile) -> AntigravityAccountState {
    let active = store.active_account_id.as_deref();
    let mut accounts: Vec<AntigravityAccountView> = store
        .accounts
        .iter()
        .map(|rec| AntigravityAccountView {
            id: rec.id.clone(),
            alias: rec.alias.clone(),
            email: rec.email.clone(),
            name: rec.name.clone(),
            picture: rec.picture.clone(),
            auth_source: rec.auth_source.clone(),
            has_refresh_token: rec.has_refresh_token,
            token_hint: rec.token_hint.clone(),
            updated_at: rec.updated_at.clone(),
            is_default: active == Some(rec.id.as_str()),
            plan_tier: rec.plan_tier.clone(),
        })
        .collect();
    accounts.sort_by_key(|a| !a.is_default);
    AntigravityAccountState {
        accounts,
        active_account_id: store.active_account_id.clone(),
        has_local_auth: has_local_agy_cli_credential(),
    }
}

pub fn get_account_state() -> Result<AntigravityAccountState> {
    let _guard = store_lock().lock().map_err(|_| "账号存储锁不可用")?;
    let store = load_store_from(&store_path()?)?;
    Ok(to_state(&store))
}

pub fn set_default_account(id: Option<&str>) -> Result<AntigravityAccountState> {
    let _guard = store_lock().lock().map_err(|_| "账号存储锁不可用")?;
    let path = store_path()?;
    let mut store = load_store_from(&path)?;
    match id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(target_id) => {
            if !store.accounts.iter().any(|a| a.id == target_id) {
                return Err("所选 Antigravity 账号不存在".into());
            }
            store.active_account_id = Some(target_id.to_string());
        }
        None => store.active_account_id = None,
    }
    save_store_to(&path, &store)?;
    Ok(to_state(&store))
}

pub fn delete_account(id: &str) -> Result<AntigravityAccountState> {
    let _guard = store_lock().lock().map_err(|_| "账号存储锁不可用")?;
    let path = store_path()?;
    let mut store = load_store_from(&path)?;
    let before = store.accounts.len();
    store.accounts.retain(|a| a.id != id);
    if store.accounts.len() == before {
        return Err("未找到要删除的 Antigravity 账号".into());
    }
    if store.active_account_id.as_deref() == Some(id) {
        store.active_account_id = None;
    }
    save_store_to(&path, &store)?;
    if let Ok(root) = profiles_root() {
        let dir = root.join(sanitize_account_dir_name(id));
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
    }
    Ok(to_state(&store))
}

pub fn rename_account(id: &str, alias: &str) -> Result<AntigravityAccountState> {
    let trimmed = alias.trim();
    if trimmed.is_empty() {
        return Err("账号别名不能为空".into());
    }
    let _guard = store_lock().lock().map_err(|_| "账号存储锁不可用")?;
    let path = store_path()?;
    let mut store = load_store_from(&path)?;
    let Some(account) = store.accounts.iter_mut().find(|a| a.id == id) else {
        return Err("未找到指定的 Antigravity 账号".into());
    };
    account.alias = trimmed.to_string();
    account.updated_at = Utc::now().to_rfc3339();
    save_store_to(&path, &store)?;
    Ok(to_state(&store))
}

fn normalize_plan_tier(raw: &str) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.contains("ultra") {
        Some("Ultra".to_string())
    } else if lower.contains("pro") {
        Some("Pro".to_string())
    } else if lower.contains("plus") {
        Some("Plus".to_string())
    } else {
        None
    }
}

fn update_account_metadata(
    id: &str,
    alias: &str,
    plan_tier_input: Option<&str>,
) -> Result<AntigravityAccountState> {
    let trimmed = alias.trim();
    if trimmed.is_empty() {
        return Err("账号别名不能为空".into());
    }
    let _guard = store_lock().lock().map_err(|_| "账号存储锁不可用")?;
    let path = store_path()?;
    let mut store = load_store_from(&path)?;
    let Some(account) = store.accounts.iter_mut().find(|a| a.id == id) else {
        return Err("未找到指定的 Antigravity 账号".into());
    };
    account.alias = trimmed.to_string();
    if let Some(raw_tier) = plan_tier_input {
        account.plan_tier = normalize_plan_tier(raw_tier);
    }
    account.updated_at = Utc::now().to_rfc3339();
    save_store_to(&path, &store)?;
    Ok(to_state(&store))
}

fn update_account_plan_tier_if_detected(account_id: &str, detected_tier: &str) {
    let Some(normalized) = normalize_plan_tier(detected_tier) else { return; };
    let Ok(_guard) = store_lock().lock() else { return; };
    let Ok(path) = store_path() else { return; };
    let Ok(mut store) = load_store_from(&path) else { return; };
    let Some(account) = store.accounts.iter_mut().find(|a| a.id == account_id) else { return; };
    if account.plan_tier.as_deref() == Some(normalized.as_str()) {
        return;
    }
    account.plan_tier = Some(normalized);
    let _ = save_store_to(&path, &store);
}

/// 根据账号 ID 物化独立的 `GEMINI_HOME` 目录，并返回启动 `agy` / `agy acp` 所需的隔离环境。
pub fn prepare_isolated_env(account_id: &str) -> Result<(PathBuf, Vec<(String, String)>)> {
    let (token_raw, profile_dir) = {
        let _guard = store_lock().lock().map_err(|_| "账号存储锁不可用")?;
        let store = load_store_from(&store_path()?)?;
        let account = store
            .accounts
            .iter()
            .find(|a| a.id == account_id)
            .ok_or_else(|| "所选 Antigravity 账号已不存在，请重新选择".to_string())?;
        let token_raw = decrypt_secret_field(&account.encrypted_token_json)?;
        let profile_dir = profiles_root()?.join(sanitize_account_dir_name(&account.id));
        (token_raw, profile_dir)
    };
    materialize_profile_dir(&profile_dir, &token_raw, None)?;
    let env = isolated_env_for_dir(&profile_dir);
    Ok((profile_dir, env))
}

pub fn isolated_env_for_dir(profile_dir: &Path) -> Vec<(String, String)> {
    let home_str = PathService::normalize_child_process_path_str(&profile_dir.to_string_lossy());
    let gemini_str = PathService::normalize_child_process_path_str(
        &profile_dir.join(".gemini").to_string_lossy(),
    );
    let mut env = vec![
        ("HOME".into(), home_str.clone()),
        ("GEMINI_HOME".into(), gemini_str),
        ("AGY_ACP_FORCE_FILE_STORAGE".into(), "1".into()),
        ("SSH_CONNECTION".into(), ISOLATED_SSH_CONNECTION.into()),
        ("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "1".into()),
    ];
    #[cfg(windows)]
    env.push(("USERPROFILE".into(), home_str));
    #[cfg(not(windows))]
    env.push(("WSL_INTEROP".into(), "1".into()));
    env
}

fn materialize_profile_dir(
    profile_dir: &Path,
    token_raw: &str,
    auth_state_raw: Option<&str>,
) -> Result<()> {
    // 同时物化 `<profile>/.gemini/...`（agy CLI 通过 USERPROFILE/HOME/GEMINI_HOME 查找）
    // 与 `<profile>/...`（兼容直接指向根路径的调用），并每次刷新 keyring-unavailable 标记以防 TTL 过期。
    let roots = [profile_dir.join(".gemini"), profile_dir.to_path_buf()];
    for base in &roots {
        for sub in ["antigravity-acp", "antigravity-cli"] {
            let app_dir = base.join(sub);
            let cache_dir = app_dir.join("cache");
            fs::create_dir_all(&cache_dir)
                .map_err(|e| format!("创建 Antigravity 账号隔离目录失败：{e}"))?;
            let token_path = app_dir.join("antigravity-oauth-token");
            let token_unchanged = fs::read(&token_path)
                .ok()
                .is_some_and(|existing| existing == token_raw.as_bytes());
            if !token_unchanged {
                atomic_write_private(&token_path, token_raw.as_bytes())
                    .map_err(|e| format!("写入 Antigravity 账号凭据失败：{e}"))?;
            }
            let marker = cache_dir.join("antigravity-keyring-unavailable");
            let marker_fresh = fs::metadata(&marker)
                .ok()
                .and_then(|meta| meta.modified().ok())
                .and_then(|modified| modified.elapsed().ok())
                .is_some_and(|age| age < Duration::from_secs(3600));
            if !marker_fresh {
                let _ = fs::write(&marker, b"1");
            }
            if sub == "antigravity-acp" {
                if let Some(state_json) = auth_state_raw {
                    let _ = atomic_write_private(
                        &cache_dir.join("acp-auth-state.json"),
                        state_json.as_bytes(),
                    );
                }
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        let host_gemini = home.join(".gemini");
        sync_default_agy_user_configs(&host_gemini, profile_dir);
        sync_agy_history_into_profile_async(host_gemini, profile_dir.to_path_buf());
    }
    Ok(())
}

const TRUSTED_PATH_ARRAY_KEYS: &[&str] = &["trustedWorkspaces", "trustedFolders"];

fn is_settings_json_rel(rel: &str) -> bool {
    matches!(
        rel,
        "settings.json" | "antigravity-cli/settings.json" | "antigravity-acp/settings.json"
    )
}

/// 同步本机 `settings.json` 到隔离目录时，合并保留隔离目录中已记录的 `trustedWorkspaces` / `trustedFolders`，
/// 避免每次启动都被本机默认配置覆盖清空，导致 `agy` 反复弹出目录信任确认。
fn merge_settings_preserving_trusted(src_bytes: &[u8], dst_bytes: &[u8]) -> Vec<u8> {
    let (Ok(Value::Object(mut src_obj)), Ok(Value::Object(dst_obj))) = (
        serde_json::from_slice::<Value>(src_bytes),
        serde_json::from_slice::<Value>(dst_bytes),
    ) else {
        return src_bytes.to_vec();
    };
    let mut merged_any = false;
    for key in TRUSTED_PATH_ARRAY_KEYS {
        let Some(dst_arr) = dst_obj.get(*key).and_then(Value::as_array) else {
            continue;
        };
        let dst_paths: Vec<String> = dst_arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        if dst_paths.is_empty() {
            continue;
        }
        let mut combined: Vec<String> = src_obj
            .get(*key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let initial_len = combined.len();
        for path in dst_paths {
            if !combined.iter().any(|existing| existing == &path) {
                combined.push(path);
            }
        }
        if combined.len() > initial_len || !src_obj.contains_key(*key) {
            src_obj.insert(
                (*key).to_string(),
                Value::Array(combined.into_iter().map(Value::String).collect()),
            );
            merged_any = true;
        }
    }
    if !merged_any {
        return src_bytes.to_vec();
    }
    serde_json::to_vec_pretty(&Value::Object(src_obj)).unwrap_or_else(|_| src_bytes.to_vec())
}

fn normalize_trusted_workspace_path(workspace_path: &str) -> Option<String> {
    let normalized = PathService::normalize_child_process_path_str(workspace_path.trim());
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return None;
    }
    let cleaned = if trimmed.len() == 1 && (trimmed == "/" || trimmed == "\\") {
        trimmed.to_string()
    } else if trimmed.len() == 3
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
        && (trimmed.as_bytes()[2] == b'\\' || trimmed.as_bytes()[2] == b'/')
    {
        trimmed.to_string()
    } else {
        trimmed.trim_end_matches(['\\', '/']).to_string()
    };
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// 将本次终端工作目录预先写入隔离 profile 的 `antigravity-cli/settings.json` 的 `trustedWorkspaces`，
/// 避免首次或重复打开工作目录时弹出 `Do you trust the contents of this project?`。
fn ensure_trusted_workspace(profile_dir: &Path, workspace_path: &str) {
    let Some(normalized) = normalize_trusted_workspace_path(workspace_path) else {
        return;
    };
    let target_roots = [profile_dir.join(".gemini"), profile_dir.to_path_buf()];
    for base in &target_roots {
        let settings_path = base.join("antigravity-cli").join("settings.json");
        if let Some(parent) = settings_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let mut obj: Map<String, Value> = match fs::read(&settings_path) {
            Ok(bytes) if !bytes.iter().all(|b| b.is_ascii_whitespace()) => {
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(Value::Object(map)) => map,
                    _ => continue,
                }
            }
            _ => Map::new(),
        };
        let mut list: Vec<String> = obj
            .get("trustedWorkspaces")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if list.iter().any(|existing| existing == &normalized) {
            continue;
        }
        list.push(normalized.clone());
        obj.insert(
            "trustedWorkspaces".to_string(),
            Value::Array(list.into_iter().map(Value::String).collect()),
        );
        if let Ok(bytes) = serde_json::to_vec_pretty(&Value::Object(obj)) {
            let _ = fs::write(&settings_path, bytes);
        }
    }
}

/// 从本机默认 `~/.gemini` 同步非凭据类用户配置（如 Rendering Mode / altscreen、主题、MCP 配置等）
/// 到账号隔离目录，确保切换多账号时仍沿用本机默认 `agy` 偏好，且不串用任何登录凭据。
fn sync_default_agy_user_configs(source_gemini_dir: &Path, profile_dir: &Path) {
    if !source_gemini_dir.is_dir() {
        return;
    }
    const CONFIG_FILES: &[&str] = &[
        "settings.json",
        "GEMINI.md",
        "AGENTS.md",
        "antigravity-cli/settings.json",
        "antigravity-acp/settings.json",
        "config/config.json",
        "config/mcp_config.json",
    ];
    let target_roots = [profile_dir.join(".gemini"), profile_dir.to_path_buf()];
    for rel in CONFIG_FILES {
        let src = source_gemini_dir.join(rel);
        if !src.is_file() {
            continue;
        }
        let Ok(bytes) = fs::read(&src) else { continue };
        for base in &target_roots {
            let dst = base.join(rel);
            if let Some(parent) = dst.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let existing = fs::read(&dst).ok();
            let final_bytes = match (is_settings_json_rel(rel), existing.as_deref()) {
                (true, Some(dst_bytes)) => merge_settings_preserving_trusted(&bytes, dst_bytes),
                _ => bytes.clone(),
            };
            if existing.as_deref() != Some(final_bytes.as_slice()) {
                let _ = fs::write(&dst, &final_bytes);
            }
        }
    }
}

fn copy_file_if_newer(src: &Path, dst: &Path) {
    let Ok(src_meta) = fs::metadata(src) else { return; };
    if !src_meta.is_file() {
        return;
    }
    if let Ok(dst_meta) = fs::metadata(dst) {
        if dst_meta.is_file() {
            let src_mtime = src_meta.modified().ok();
            let dst_mtime = dst_meta.modified().ok();
            if dst_mtime >= src_mtime && dst_meta.len() == src_meta.len() {
                return;
            }
            if dst_mtime > src_mtime {
                return;
            }
        }
    }
    if let Some(parent) = dst.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::copy(src, dst);
}

fn sync_dir_if_newer(src_dir: &Path, dst_dir: &Path) {
    if !src_dir.is_dir() {
        return;
    }
    let mut stack = vec![(src_dir.to_path_buf(), dst_dir.to_path_buf())];
    while let Some((cur_src, cur_dst)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&cur_src) else { continue; };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue; };
            if kind.is_symlink() {
                continue;
            }
            let src_path = entry.path();
            let dst_path = cur_dst.join(entry.file_name());
            if kind.is_dir() {
                stack.push((src_path, dst_path));
            } else if kind.is_file() {
                copy_file_if_newer(&src_path, &dst_path);
            }
        }
    }
}

fn db_sync_stamp_cache() -> &'static Mutex<std::collections::HashMap<(PathBuf, PathBuf), (u64, u64)>> {
    static CACHE: OnceLock<Mutex<std::collections::HashMap<(PathBuf, PathBuf), (u64, u64)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn file_mtime_len(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Some((mtime, meta.len()))
}

fn merge_conversation_summaries_db(src_db: &Path, dst_db: &Path) {
    if !src_db.is_file() {
        return;
    }
    if !dst_db.is_file() {
        copy_file_if_newer(src_db, dst_db);
        return;
    }
    let Some(src_stamp) = file_mtime_len(src_db) else {
        return;
    };
    let key = (src_db.to_path_buf(), dst_db.to_path_buf());
    if let Ok(cache) = db_sync_stamp_cache().lock() {
        if cache.get(&key) == Some(&src_stamp) {
            return;
        }
    }
    let Ok(src_conn) = rusqlite::Connection::open_with_flags(
        src_db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return;
    };
    let _ = src_conn.busy_timeout(Duration::from_secs(1));
    let Ok(mut dst_conn) = rusqlite::Connection::open(dst_db) else {
        return;
    };
    let _ = dst_conn.busy_timeout(Duration::from_secs(1));
    let Ok(mut stmt) = src_conn.prepare(
        "SELECT conversation_id, title, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth
         FROM conversation_summaries",
    ) else {
        return;
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<i64>>(5)?,
        ))
    }) else {
        return;
    };
    let collected: Vec<_> = rows.flatten().collect();
    if let Ok(tx) = dst_conn.transaction() {
        for (id, title, modified, uris, parent_id, depth) in collected {
            let _ = tx.execute(
                "INSERT OR IGNORE INTO conversation_summaries
                 (conversation_id, title, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![id, title, modified, uris, parent_id, depth],
            );
        }
        if tx.commit().is_ok() {
            if let Ok(mut cache) = db_sync_stamp_cache().lock() {
                cache.insert(key, src_stamp);
            }
        }
    };
}

fn agy_history_sync_tracker() -> &'static Mutex<std::collections::HashMap<PathBuf, Instant>> {
    static TRACKER: OnceLock<Mutex<std::collections::HashMap<PathBuf, Instant>>> = OnceLock::new();
    TRACKER.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

const AGY_HISTORY_SYNC_DEBOUNCE: Duration = Duration::from_secs(60);

fn should_spawn_history_sync(target_key: PathBuf) -> bool {
    let Ok(mut tracker) = agy_history_sync_tracker().lock() else {
        return false;
    };
    if let Some(last) = tracker.get(&target_key) {
        if last.elapsed() < AGY_HISTORY_SYNC_DEBOUNCE {
            return false;
        }
    }
    tracker.insert(target_key, Instant::now());
    true
}

fn sync_agy_history_into_profile_async(source_gemini_dir: PathBuf, profile_dir: PathBuf) {
    if !should_spawn_history_sync(profile_dir.clone()) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("agy-history-sync".into())
        .spawn(move || {
            sync_agy_history_into_profile(&source_gemini_dir, &profile_dir);
        });
}

/// 异步防抖版 `sync_agy_history_into_host`，避免每次启动默认账号 `agy acp` 时阻塞主启动路径。
pub fn sync_agy_history_into_host_async() {
    let key = PathBuf::from("__host__");
    if !should_spawn_history_sync(key) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("agy-host-sync".into())
        .spawn(sync_agy_history_into_host);
}

/// 仅同步非凭据的会话历史文件（`brain/`、`conversations/`、`annotations/`、`conversation_summaries.db`、
/// `cache/conversation_metadata.json`），绝不触碰任何 OAuth token 或登录缓存。
fn sync_agy_history_roots(source_roots: &[PathBuf], target_dir: &Path) {
    let _ = fs::create_dir_all(target_dir);
    for src in source_roots {
        if src == target_dir || !src.is_dir() {
            continue;
        }
        for sub in ["brain", "conversations", "annotations"] {
            sync_dir_if_newer(&src.join(sub), &target_dir.join(sub));
        }
        copy_file_if_newer(
            &src.join("cache").join("conversation_metadata.json"),
            &target_dir.join("cache").join("conversation_metadata.json"),
        );
        merge_conversation_summaries_db(
            &src.join("conversation_summaries.db"),
            &target_dir.join("conversation_summaries.db"),
        );
    }
}

/// 将本机默认 `~/.gemini/{antigravity-cli,antigravity-acp}` 及其他隔离账号目录中的对话历史
/// 增量同步到当前隔离账号目录（同时覆盖终端 `antigravity-cli` 与原生会话 `antigravity-acp`），
/// 使切换账号或恢复历史会话时 `agy` / `agy acp` 均能找到既有上下文，且不触碰任何登录凭据。
fn sync_agy_history_into_profile(source_gemini_dir: &Path, profile_dir: &Path) {
    let target_cli = profile_dir.join(".gemini").join("antigravity-cli");
    let target_acp = profile_dir.join(".gemini").join("antigravity-acp");

    let mut cli_sources: Vec<PathBuf> = Vec::new();
    let mut acp_sources: Vec<PathBuf> = Vec::new();

    for app_sub in ["antigravity-cli", "antigravity-acp"] {
        let host_dir = source_gemini_dir.join(app_sub);
        if host_dir.is_dir() {
            if app_sub == "antigravity-cli" {
                cli_sources.push(host_dir.clone());
            }
            acp_sources.push(host_dir);
        }
    }
    if target_cli.is_dir() {
        acp_sources.push(target_cli.clone());
    }

    if let Some(profiles_parent) = profile_dir.parent() {
        if let Ok(entries) = fs::read_dir(profiles_parent) {
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else { continue; };
                if !kind.is_dir() {
                    continue;
                }
                let sibling_dir = entry.path();
                if sibling_dir == profile_dir {
                    continue;
                }
                let sibling_cli = sibling_dir.join(".gemini").join("antigravity-cli");
                if sibling_cli.is_dir() {
                    cli_sources.push(sibling_cli.clone());
                    acp_sources.push(sibling_cli);
                }
                let sibling_acp = sibling_dir.join(".gemini").join("antigravity-acp");
                if sibling_acp.is_dir() {
                    acp_sources.push(sibling_acp);
                }
            }
        }
    }

    sync_agy_history_roots(&cli_sources, &target_cli);
    sync_agy_history_roots(&acp_sources, &target_acp);
}

/// 切回本机默认 Antigravity 账号时，把所有隔离账号目录中的 `antigravity-acp` / `antigravity-cli`
/// 历史同步回 `~/.gemini/antigravity-acp`，避免默认账号下 `session/load` 找不到跨账号会话。
pub fn sync_agy_history_into_host() {
    let Some(home) = dirs::home_dir() else { return; };
    let Ok(profiles_dir) = profiles_root() else { return; };
    if !profiles_dir.is_dir() {
        return;
    }
    let target_acp = home.join(".gemini").join("antigravity-acp");
    let mut sources: Vec<PathBuf> = Vec::new();
    let host_cli = home.join(".gemini").join("antigravity-cli");
    if host_cli.is_dir() {
        sources.push(host_cli);
    }
    if let Ok(entries) = fs::read_dir(&profiles_dir) {
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue; };
            if !kind.is_dir() {
                continue;
            }
            let sibling_dir = entry.path();
            for candidate in [
                sibling_dir.join(".gemini").join("antigravity-acp"),
                sibling_dir.join(".gemini").join("antigravity-cli"),
            ] {
                if candidate.is_dir() {
                    sources.push(candidate);
                }
            }
        }
    }
    if !sources.is_empty() {
        sync_agy_history_roots(&sources, &target_acp);
    }
}

fn sanitize_account_dir_name(id: &str) -> String {
    id.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

/// 展开终端命令开头的 `__tb_agy_account__:<accountId> <agy command>`。
/// 只注入隔离目录路径环境变量，不在命令行中包含任何 Token 明文。
pub fn expand_leading_antigravity_ref(command: &str) -> Result<String> {
    expand_leading_antigravity_ref_with_cwd(command, None)
}

/// 展开 `__tb_agy_account__:<accountId> <agy command>`，并在提供工作目录时预先写入 `trustedWorkspaces`。
pub fn expand_leading_antigravity_ref_with_cwd(
    command: &str,
    working_dir: Option<&str>,
) -> Result<String> {
    let trimmed = command.trim_start();
    let Some(rest) = trimmed.strip_prefix(ANTIGRAVITY_REF_PREFIX) else {
        return Ok(command.to_string());
    };
    let (account_id, tail) = match rest.find(char::is_whitespace) {
        Some(idx) => (&rest[..idx], rest[idx..].trim_start()),
        None => (rest, ""),
    };
    if account_id.is_empty()
        || !account_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Antigravity 账号引用格式无效".into());
    }
    let (profile_dir, _env) = prepare_isolated_env(account_id)?;
    if let Some(cwd) = working_dir.map(str::trim).filter(|s| !s.is_empty()) {
        ensure_trusted_workspace(&profile_dir, cwd);
    }
    let dir_str = PathService::normalize_child_process_path_str(&profile_dir.to_string_lossy());
    let launch_cmd = if tail.is_empty() {
        "agy --dangerously-skip-permissions"
    } else {
        tail
    };
    Ok(format_isolated_cli_command(&dir_str, launch_cmd))
}

fn format_isolated_cli_command(profile_dir: &str, launch_cmd: &str) -> String {
    #[cfg(windows)]
    {
        let home_escaped = profile_dir.replace('\'', "''");
        let gemini_escaped = format!("{}\\.gemini", profile_dir.trim_end_matches(['\\', '/'])).replace('\'', "''");
        format!(
            "$env:USERPROFILE='{}'; $env:HOME='{}'; $env:GEMINI_HOME='{}'; $env:AGY_ACP_FORCE_FILE_STORAGE='1'; $env:SSH_CONNECTION='{}'; $env:AGY_CLI_DISABLE_AUTO_UPDATE='1'; {}",
            home_escaped, home_escaped, gemini_escaped, ISOLATED_SSH_CONNECTION, launch_cmd
        )
    }
    #[cfg(not(windows))]
    {
        let home_escaped = profile_dir.replace('\'', "'\\''");
        let gemini_escaped = format!("{}/.gemini", profile_dir.trim_end_matches('/')).replace('\'', "'\\''");
        format!(
            "HOME='{}' GEMINI_HOME='{}' AGY_ACP_FORCE_FILE_STORAGE='1' SSH_CONNECTION='{}' WSL_INTEROP='1' AGY_CLI_DISABLE_AUTO_UPDATE='1' {}",
            home_escaped, gemini_escaped, ISOLATED_SSH_CONNECTION, launch_cmd
        )
    }
}

mod oauth;
use oauth::*;
pub use oauth::{save_account_from_token, import_local_account, start_oauth_login, complete_oauth_login, cancel_oauth_login};

mod identity;
use identity::*;

mod quota;
#[cfg(test)]
use quota::*;
pub use quota::{get_account_quota};

#[cfg(test)]
mod tests;
