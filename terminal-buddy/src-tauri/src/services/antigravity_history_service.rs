//! Antigravity CLI（`agy`）历史会话索引、检索、回放、管理与导出。
//!
//! 数据源：`~/.gemini/antigravity-cli`（支持 `ANTIGRAVITY_CLI_HOME` 覆盖）：
//! - 以**只读**方式查询 `conversation_summaries.db` 获取标题与工作区目录并过滤子代理，
//!   不可写或破坏 `agy` 自有数据库（失败时优雅降级到 `cache/conversation_metadata.json`）。
//! - 扫描 `brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`（回退 `transcript.jsonl`）
//!   存入应用自身 SQLite 的 `antigravity_*` 表，支持全文检索、分页回放、导出、自动归档与移入回收目录删除。

use super::antigravity_transcript::{self, excerpt, parse_timestamp_str};
use super::history_store::HistoryTableConfig;
use super::{DatabaseService, PathService};
use crate::models::session_history::{
    SessionHistoryItem, SessionHistoryScanResult, SessionReplayPage, SessionSearchHit,
};
use crate::runtime::{AppHandle, Emitter};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const INDEXED_EVENT: &str = "antigravity-history-indexed";
const BATCH_SIZE: usize = 40;
const ANALYZER_VERSION: i64 = 1;
const MAX_CACHE_META_BYTES: u64 = 16 * 1024 * 1024;
static INDEX_LOCK: Mutex<()> = Mutex::new(());

const STORE: HistoryTableConfig = HistoryTableConfig {
    label: "Antigravity",
    sessions_table: "antigravity_sessions",
    meta_table: "antigravity_session_meta",
    messages_table: "antigravity_messages",
    state_table: "antigravity_index_state",
    updated_index: "idx_antigravity_sessions_updated",
    starred_first: true,
};

fn index_lock() -> Result<MutexGuard<'static, ()>, String> {
    INDEX_LOCK
        .lock()
        .map_err(|_| "Antigravity 会话索引锁不可用".to_string())
}

pub fn init_antigravity_schema(conn: &Connection) -> Result<(), String> {
    STORE.init_schema(conn)
}

pub(super) fn resolve_antigravity_home() -> Result<PathBuf, String> {
    if let Some(custom) = std::env::var_os("ANTIGRAVITY_CLI_HOME").filter(|p| !p.is_empty()) {
        let path = PathBuf::from(custom);
        return if path.is_absolute() {
            Ok(path)
        } else {
            std::env::current_dir()
                .map(|dir| dir.join(path))
                .map_err(|error| format!("无法解析 ANTIGRAVITY_CLI_HOME：{error}"))
        };
    }
    dirs::home_dir()
        .map(|home| home.join(".gemini").join("antigravity-cli"))
        .ok_or_else(|| "无法确定 Antigravity CLI 数据目录".to_string())
}

/// 汇总本机默认 `~/.gemini/{antigravity-cli,antigravity-acp}` 与所有多账号隔离目录下的
/// `antigravity-cli` / `antigravity-acp`：
/// - 终端模式 (`agy`) 写入 `antigravity-cli`
/// - 原生会话模式 (`agy acp --app-data-dir antigravity-acp`) 写入 `antigravity-acp`
/// 两者一并扫描，避免原生会话产生的历史记录丢失。
pub(super) fn resolve_antigravity_roots() -> Result<Vec<PathBuf>, String> {
    let mut roots = Vec::new();
    let mut push_unique = |candidate: PathBuf| {
        if !roots.iter().any(|r| r == &candidate) {
            roots.push(candidate);
        }
    };
    let default_root = resolve_antigravity_home()?;
    // 若 default_root 位于 `.gemini/antigravity-cli`，同时纳入同级 `antigravity-acp`。
    if let Some(parent) = default_root.parent() {
        let acp_sibling = parent.join("antigravity-acp");
        if acp_sibling.join("brain").is_dir() || acp_sibling.join("conversation_summaries.db").is_file() {
            push_unique(acp_sibling);
        }
    }
    push_unique(default_root);
    if let Some(home) = dirs::home_dir() {
        let default_acp = home.join(".gemini").join("antigravity-acp");
        if default_acp.join("brain").is_dir() || default_acp.join("conversation_summaries.db").is_file() {
            push_unique(default_acp);
        }
    }
    if let Ok(data_dir) = crate::services::PathService::require_data_dir() {
        let profiles_dir = data_dir.join("antigravity-profiles");
        if let Ok(entries) = fs::read_dir(&profiles_dir) {
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else { continue; };
                if !kind.is_dir() { continue; }
                let profile_dir = entry.path();
                for candidate in [
                    profile_dir.join(".gemini").join("antigravity-cli"),
                    profile_dir.join(".gemini").join("antigravity-acp"),
                    profile_dir.join("antigravity-cli"),
                    profile_dir.join("antigravity-acp"),
                ] {
                    if candidate.join("brain").is_dir() || candidate.join("conversation_summaries.db").is_file() {
                        push_unique(candidate);
                    }
                }
            }
        }
    }
    Ok(roots)
}

/// 从原生会话目录 (`ai_sessions/*.json`) 提取 Antigravity 会话的 `threadId -> (projectPath, title)`，
/// 当 `antigravity-acp` 尚未写入 `conversation_summaries.db` 或缺少 workspace URI 时兜底补齐项目目录与标题，
/// 避免按项目过滤历史会话时丢失原生 agy 对话。
#[derive(Clone)]
struct CachedNativeMeta {
    mtime: SystemTime,
    size: u64,
    entry: Option<(String, String, String)>,
}

fn native_meta_cache() -> &'static Mutex<HashMap<PathBuf, CachedNativeMeta>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedNativeMeta>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn read_native_antigravity_meta() -> HashMap<String, (String, String)> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct NativeHeader {
        #[serde(default)]
        provider: String,
        #[serde(default)]
        thread_id: Option<String>,
        #[serde(default)]
        project_path: String,
        #[serde(default)]
        title: String,
    }
    let mut map = HashMap::new();
    let Ok(data_dir) = crate::services::PathService::require_data_dir() else { return map; };
    let Ok(entries) = fs::read_dir(data_dir.join("AiSessions")) else { return map; };
    let mut seen_paths = HashSet::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.extension().is_some_and(|ext| ext == "json") { continue; }
        let Ok(meta) = fs::metadata(&path) else { continue; };
        let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
        let size = meta.len();
        seen_paths.insert(path.clone());
        if let Ok(cache) = native_meta_cache().lock() {
            if let Some(cached) = cache.get(&path) {
                if cached.mtime == mtime && cached.size == size {
                    if let Some((tid, project_path, title)) = &cached.entry {
                        map.insert(tid.clone(), (project_path.clone(), title.clone()));
                    }
                    continue;
                }
            }
        }
        let parsed = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<NativeHeader>(&bytes).ok())
            .and_then(|header| {
                if header.provider != "antigravity" || header.project_path.trim().is_empty() {
                    return None;
                }
                let tid = header.thread_id.filter(|s| !s.trim().is_empty())?;
                Some((tid, header.project_path, header.title))
            });
        if let Some((ref tid, ref project_path, ref title)) = parsed {
            map.insert(tid.clone(), (project_path.clone(), title.clone()));
        }
        if let Ok(mut cache) = native_meta_cache().lock() {
            cache.insert(path, CachedNativeMeta { mtime, size, entry: parsed });
        }
    }
    if let Ok(mut cache) = native_meta_cache().lock() {
        cache.retain(|path, _| seen_paths.contains(path));
    }
    map
}

#[derive(Debug, Clone, Default)]
struct SummaryMeta {
    title: String,
    project_dir: String,
    updated_at: Option<i64>,
    is_subagent: bool,
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(crate) fn workspace_uri_to_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed
        .as_bytes()
        .get(..7)
        .is_none_or(|prefix| !prefix.eq_ignore_ascii_case(b"file://"))
    {
        return None;
    }
    let decoded = percent_decode(&trimmed[7..]);
    let mut path = decoded.replace('\\', "/");
    // 本地 Windows URI 为 `file:///D:/...` -> stripped `file://` 后首字符为 `/` 且紧跟盘符
    let bytes = path.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        let mut chars: Vec<char> = path[1..].chars().collect();
        chars[0] = chars[0].to_ascii_uppercase();
        path = chars.into_iter().collect();
    } else if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let mut chars: Vec<char> = path.chars().collect();
        chars[0] = chars[0].to_ascii_uppercase();
        path = chars.into_iter().collect();
    }

    if path.len() >= 2 && path.as_bytes()[1] == b':' {
        if cfg!(windows) {
            path = path.replace('/', "\\");
            while path.len() > 3 && path.ends_with('\\') {
                path.pop();
            }
        } else {
            while path.len() > 3 && path.ends_with('/') {
                path.pop();
            }
        }
    } else {
        while path.len() > 1 && path.ends_with('/') {
            path.pop();
        }
    }

    (!path.is_empty()).then_some(path)
}

fn first_workspace_path_from_json_array(raw: &str) -> String {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else {
        return String::new();
    };
    items
        .iter()
        .filter_map(Value::as_str)
        .find_map(workspace_uri_to_path)
        .unwrap_or_default()
}

fn read_summary_metadata(root: &Path) -> HashMap<String, SummaryMeta> {
    let mut map = HashMap::new();
    let db_path = root.join("conversation_summaries.db");
    if db_path.is_file() {
        if let Ok(conn) = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            let _ = conn.busy_timeout(Duration::from_secs(2));
            if let Ok(mut stmt) = conn.prepare(
                "SELECT conversation_id, title, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth
                 FROM conversation_summaries",
            ) {
                if let Ok(rows) = stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                        row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                        row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                        row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                        row.get::<_, Option<i64>>(5)?.unwrap_or(0),
                    ))
                }) {
                    for row in rows.flatten() {
                        let (id, title, modified, uris, parent_id, depth) = row;
                        let id = id.trim().to_string();
                        if id.is_empty() {
                            continue;
                        }
                        map.insert(
                            id,
                            SummaryMeta {
                                title: title.trim().to_string(),
                                project_dir: first_workspace_path_from_json_array(&uris),
                                updated_at: parse_timestamp_str(&modified),
                                is_subagent: !parent_id.trim().is_empty() || depth > 0,
                            },
                        );
                    }
                    if !map.is_empty() {
                        return map;
                    }
                }
            }
        }
    }

    // 兜底读取 cache/conversation_metadata.json
    let cache_path = root.join("cache").join("conversation_metadata.json");
    if !fs::metadata(&cache_path).is_ok_and(|meta| meta.len() <= MAX_CACHE_META_BYTES) {
        return map;
    }
    let Ok(content) = fs::read_to_string(&cache_path) else {
        return map;
    };
    let Ok(Value::Object(root_obj)) = serde_json::from_str::<Value>(&content) else {
        return map;
    };
    let Some(conversations) = root_obj.get("conversations").and_then(Value::as_object) else {
        return map;
    };
    for (id, entry) in conversations {
        let Some(summary) = entry.get("summary") else {
            continue;
        };
        let title = summary
            .get("Title")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let parent_id = summary
            .get("ParentConversationID")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let depth = summary
            .get("NestingDepth")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let project_dir = summary
            .get("Workspaces")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter().find_map(|ws| {
                    ws.get("WorkspaceFolderAbsoluteUri")
                        .and_then(Value::as_str)
                        .and_then(workspace_uri_to_path)
                })
            })
            .unwrap_or_default();
        let updated_at = summary
            .get("LastModifiedTime")
            .and_then(Value::as_str)
            .and_then(parse_timestamp_str);
        map.insert(
            id.clone(),
            SummaryMeta {
                title,
                project_dir,
                updated_at,
                is_subagent: !parent_id.is_empty() || depth > 0,
            },
        );
    }
    map
}

type FileStamp = Option<(SystemTime, u64)>;

fn file_stamp(path: &Path) -> FileStamp {
    let meta = fs::metadata(path).ok()?;
    Some((meta.modified().unwrap_or(UNIX_EPOCH), meta.len()))
}

struct CachedSummaryTitles {
    stamps: (FileStamp, FileStamp, FileStamp),
    titles: Arc<HashMap<String, String>>,
}

fn summary_titles_cache() -> &'static Mutex<HashMap<PathBuf, CachedSummaryTitles>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedSummaryTitles>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 供终端摘要读取只读会话标题，跳过空标题条目，并按数据库与缓存文件邮戳做内存复用。
pub(super) fn summary_titles(root: &Path) -> Arc<HashMap<String, String>> {
    let stamps = (
        file_stamp(&root.join("conversation_summaries.db")),
        file_stamp(&root.join("conversation_summaries.db-wal")),
        file_stamp(&root.join("cache").join("conversation_metadata.json")),
    );
    if let Ok(cache) = summary_titles_cache().lock() {
        if let Some(cached) = cache.get(root) {
            if cached.stamps == stamps {
                return Arc::clone(&cached.titles);
            }
        }
    }
    let titles: Arc<HashMap<String, String>> = Arc::new(
        read_summary_metadata(root)
            .into_iter()
            .filter_map(|(id, meta)| {
                let trimmed = meta.title.trim();
                (!trimmed.is_empty()).then(|| (id, trimmed.to_string()))
            })
            .collect(),
    );
    if let Ok(mut cache) = summary_titles_cache().lock() {
        if cache.len() >= 16 && !cache.contains_key(root) {
            cache.clear();
        }
        cache.insert(root.to_path_buf(), CachedSummaryTitles {
            stamps,
            titles: Arc::clone(&titles),
        });
    }
    titles
}

/// 收集子代理会话 ID，防止嵌套子代理抢走主会话的终端绑定。
pub(super) fn subagent_conversation_ids(root: &Path) -> HashSet<String> {
    let db_path = root.join("conversation_summaries.db");
    if db_path.is_file() {
        if let Ok(conn) = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            let _ = conn.busy_timeout(Duration::from_secs(2));
            if let Ok(mut stmt) = conn.prepare(
                "SELECT conversation_id FROM conversation_summaries
                 WHERE COALESCE(parent_conversation_id, '') != '' OR COALESCE(nesting_depth, 0) > 0",
            ) {
                if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
                    let mut ids = HashSet::new();
                    for id in rows.flatten() {
                        let trimmed = id.trim();
                        if !trimmed.is_empty() {
                            ids.insert(trimmed.to_string());
                        }
                    }
                    return ids;
                }
            }
        }
    }
    read_summary_metadata(root)
        .into_iter()
        .filter_map(|(id, meta)| meta.is_subagent.then_some(id))
        .collect()
}

#[derive(Clone)]
struct SessionFile {
    id: String,
    path: PathBuf,
    mtime: i64,
    size: i64,
}

fn find_transcript_in_brain_dir(brain_dir: &Path) -> Option<PathBuf> {
    let logs_dir = brain_dir.join(".system_generated").join("logs");
    for name in ["transcript_full.jsonl", "transcript.jsonl"] {
        let candidate = logs_dir.join(name);
        if candidate
            .symlink_metadata()
            .is_ok_and(|meta| meta.file_type().is_file())
        {
            return Some(candidate);
        }
    }
    None
}

fn collect_files(root: &Path, summaries: &HashMap<String, SummaryMeta>) -> Result<Vec<SessionFile>, String> {
    let brain_root = root.join("brain");
    let entries = match fs::read_dir(&brain_root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(format!(
                "读取 Antigravity 会话目录 {} 失败: {error}",
                brain_root.display()
            ))
        }
    };

    let mut files = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| format!("读取 Antigravity 会话目录条目失败: {error}"))?;
        let kind = entry
            .file_type()
            .map_err(|error| format!("读取 Antigravity 会话目录类型失败: {error}"))?;
        // 不跟随符号链接，避免跳出会话目录边界。
        if !kind.is_dir() {
            continue;
        }
        let id = entry.file_name().to_string_lossy().into_owned();
        if id.is_empty() || id.starts_with('.') {
            continue;
        }
        if summaries.get(&id).is_some_and(|meta| meta.is_subagent) {
            continue;
        }
        let Some(path) = find_transcript_in_brain_dir(&entry.path()) else {
            continue;
        };
        let metadata = fs::metadata(&path)
            .map_err(|error| format!("读取 Antigravity 会话文件属性失败: {error}"))?;
        let mtime = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as i64)
            .unwrap_or(0);
        files.push(SessionFile {
            id,
            path,
            mtime,
            size: metadata.len() as i64,
        });
    }
    Ok(files)
}

#[cfg(test)]
fn scan_root(
    conn: &Connection,
    root: &Path,
    limit: usize,
) -> Result<SessionHistoryScanResult, String> {
    scan_roots(conn, &[root.to_path_buf()], limit)
}

fn ensure_analyzer_version(conn: &Connection) -> Result<(), String> {
    let version = conn
        .query_row(
            "SELECT value FROM antigravity_index_state WHERE key = 'analyzer_version'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    if version != Some(ANALYZER_VERSION) {
        let transaction = conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        transaction
            .execute_batch("DELETE FROM antigravity_messages; DELETE FROM antigravity_sessions;")
            .map_err(|error| error.to_string())?;
        transaction
            .execute(
                "INSERT OR REPLACE INTO antigravity_index_state (key, value) VALUES ('analyzer_version', ?1)",
                [ANALYZER_VERSION],
            )
            .map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn index_file(
    conn: &Connection,
    file: &SessionFile,
    summaries: &HashMap<String, SummaryMeta>,
    native_meta: &HashMap<String, (String, String)>,
) -> Result<bool, String> {
    let Ok(content) = fs::read_to_string(&file.path) else {
        return Ok(false);
    };
    let transcript = antigravity_transcript::parse(&content);
    let summary = summaries.get(&file.id);
    let native_fallback = native_meta.get(&file.id);
    let title = summary
        .map(|m| m.title.trim())
        .filter(|t| !t.is_empty())
        .map(|t| excerpt(t, 80))
        .or_else(|| {
            (!transcript.first_prompt.is_empty()).then(|| excerpt(&transcript.first_prompt, 80))
        })
        .or_else(|| {
            native_fallback
                .map(|(_, t)| t.trim())
                .filter(|t| !t.is_empty() && *t != "新对话")
                .map(|t| excerpt(t, 80))
        })
        .unwrap_or_else(|| format!("Antigravity 会话 {}", excerpt(&file.id, 8)));
    let project_dir = summary
        .map(|m| m.project_dir.clone())
        .filter(|d| !d.trim().is_empty())
        .or_else(|| native_fallback.map(|(dir, _)| dir.clone()))
        .unwrap_or_default();
    let updated_at = transcript
        .updated_at
        .or_else(|| summary.and_then(|m| m.updated_at))
        .unwrap_or(file.mtime);

    let item = SessionHistoryItem {
        session_id: file.id.clone(),
        project_dir,
        file_path: file.path.to_string_lossy().into_owned(),
        title,
        custom_title: None,
        started_at: transcript.started_at,
        updated_at,
        message_count: transcript.message_count,
        input_tokens: transcript.input_tokens,
        output_tokens: transcript.output_tokens,
        model: transcript.model,
        starred: false,
        archived: false,
    };
    let json = serde_json::to_string(&item).map_err(|error| error.to_string())?;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    transaction
        .execute(
            "INSERT INTO antigravity_sessions (session_id, file_path, file_mtime, file_size, project_dir, updated_at, item_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(session_id) DO UPDATE SET file_path=excluded.file_path, file_mtime=excluded.file_mtime,
             file_size=excluded.file_size, project_dir=excluded.project_dir, updated_at=excluded.updated_at, item_json=excluded.item_json",
            params![file.id, item.file_path, file.mtime, file.size, item.project_dir, item.updated_at, json],
        )
        .map_err(|error| format!("写入 Antigravity 会话索引失败: {error}"))?;
    transaction
        .execute(
            "DELETE FROM antigravity_messages WHERE session_id = ?1",
            [&file.id],
        )
        .map_err(|error| error.to_string())?;
    {
        let mut insert = transaction
            .prepare("INSERT INTO antigravity_messages (session_id, seq, content, timestamp) VALUES (?1, ?2, ?3, ?4)")
            .map_err(|error| error.to_string())?;
        for message in transcript.messages {
            let text = std::iter::once(message.text)
                .chain(
                    message
                        .tools
                        .into_iter()
                        .map(|tool| format!("{} {}", tool.name, tool.summary)),
                )
                .filter(|part| !part.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            if text.is_empty() {
                continue;
            }
            insert
                .execute(params![file.id, message.seq, text, message.timestamp])
                .map_err(|error| error.to_string())?;
        }
    }
    transaction
        .commit()
        .map_err(|error| format!("提交 Antigravity 会话索引失败: {error}"))?;
    Ok(true)
}

/// 按 conversation_id 直接定位各根目录下 brain/<id>/ 的转录文件做单文件补索引。
fn index_session_in_roots(
    conn: &Connection,
    roots: &[PathBuf],
    session_id: &str,
) -> Result<bool, String> {
    if session_id.trim().is_empty()
        || session_id == "."
        || session_id == ".."
        || session_id.starts_with('.')
        || session_id.contains(['/', '\\'])
    {
        return Ok(false);
    }
    let mut summaries: HashMap<String, SummaryMeta> = HashMap::new();
    let mut best: Option<SessionFile> = None;
    for root in roots {
        for (id, meta) in read_summary_metadata(root) {
            summaries.entry(id).or_insert(meta);
        }
        let brain_dir = root.join("brain").join(session_id);
        if !brain_dir.is_dir() || summaries.get(session_id).is_some_and(|m| m.is_subagent) {
            continue;
        }
        let Some(path) = find_transcript_in_brain_dir(&brain_dir) else { continue };
        let Ok(metadata) = fs::metadata(&path) else { continue };
        let mtime = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as i64)
            .unwrap_or(0);
        let candidate = SessionFile {
            id: session_id.to_string(),
            path,
            mtime,
            size: metadata.len() as i64,
        };
        if best.as_ref().is_none_or(|old| candidate.mtime > old.mtime) {
            best = Some(candidate);
        }
    }
    let Some(file) = best else { return Ok(false) };
    ensure_analyzer_version(conn)?;
    let native_meta = read_native_antigravity_meta();
    let _guard = index_lock()?;
    index_file(conn, &file, &summaries, &native_meta)
}

fn scan_roots(
    conn: &Connection,
    roots: &[PathBuf],
    limit: usize,
) -> Result<SessionHistoryScanResult, String> {
    ensure_analyzer_version(conn)?;

    let mut summaries = HashMap::new();
    let mut files_by_id: HashMap<String, SessionFile> = HashMap::new();
    for root in roots {
        let root_summaries = read_summary_metadata(root);
        let root_files = collect_files(root, &root_summaries)?;
        for (id, meta) in root_summaries {
            summaries.entry(id).or_insert(meta);
        }
        for file in root_files {
            match files_by_id.get(&file.id) {
                Some(existing) if existing.mtime >= file.mtime => {}
                _ => {
                    files_by_id.insert(file.id.clone(), file);
                }
            }
        }
    }
    let files: Vec<SessionFile> = files_by_id.into_values().collect();
    let existing = {
        let mut statement = conn
            .prepare("SELECT session_id, file_path, file_mtime, file_size FROM antigravity_sessions")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                    ),
                ))
            })
            .map_err(|error| error.to_string())?;
        let mut map = HashMap::new();
        for row in rows {
            let (id, info) = row.map_err(|error| error.to_string())?;
            map.insert(id, info);
        }
        map
    };
    let mut outdated = Vec::new();
    for file in &files {
        let path_str = file.path.to_string_lossy();
        let unchanged = existing.get(&file.id).is_some_and(|(p, mtime, size)| {
            p.as_str() == path_str.as_ref() && *mtime == file.mtime && *size == file.size
        });
        if !unchanged {
            outdated.push(file);
        }
    }
    outdated.sort_by(|a, b| b.mtime.cmp(&a.mtime));

    let native_meta = read_native_antigravity_meta();
    let mut updated = 0;
    for file in outdated.iter().take(limit) {
        if index_file(conn, file, &summaries, &native_meta)? {
            updated += 1;
        }
    }

    let seen: HashSet<_> = files.iter().map(|file| file.id.as_str()).collect();
    let brain_roots: Vec<PathBuf> = roots.iter().map(|r| r.join("brain")).collect();
    let mut statement = conn
        .prepare("SELECT session_id, file_path FROM antigravity_sessions")
        .map_err(|error| error.to_string())?;
    let stored = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    for (id, path) in stored {
        let path = Path::new(&path);
        let in_root = brain_roots.iter().any(|brain_root| path.starts_with(brain_root));
        let is_subagent = summaries.get(&id).is_some_and(|meta| meta.is_subagent);
        if is_subagent || (!seen.contains(id.as_str()) && (!path.exists() || !in_root)) {
            delete_rows(&transaction, &id, false)?;
        }
    }
    transaction.commit().map_err(|error| error.to_string())?;

    let total = conn
        .query_row("SELECT COUNT(*) FROM antigravity_sessions", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    Ok(SessionHistoryScanResult {
        scanned: files.len() as i64,
        updated,
        total,
        pending: outdated.len().saturating_sub(limit) as i64,
    })
}

pub fn scan_and_index(app: &AppHandle) -> Result<SessionHistoryScanResult, String> {
    let roots = resolve_antigravity_roots()?;
    let conn = DatabaseService::open()?;
    let result = {
        let _guard = index_lock()?;
        scan_roots(&conn, &roots, BATCH_SIZE)?
    };
    if result.pending > 0 {
        spawn_backfill(app.clone(), conn, roots);
    } else {
        crate::services::session_auto_archive_service::run_and_emit(app);
    }
    Ok(result)
}

fn spawn_backfill(app: AppHandle, conn: super::database_service::PooledConnection, roots: Vec<PathBuf>) {
    static BACKFILLING: AtomicBool = AtomicBool::new(false);
    if BACKFILLING.swap(true, Ordering::SeqCst) {
        return;
    }
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            BACKFILLING.store(false, Ordering::SeqCst);
        }
    }
    let _task = crate::runtime::async_runtime::spawn_blocking(move || {
        let _guard = Guard;
        let mut previous = i64::MAX;
        loop {
            let result = (|| {
                let _guard = index_lock()?;
                scan_roots(&conn, &roots, BATCH_SIZE)
            })();
            match result {
                Ok(result) => {
                    let finished = result.pending == 0 || result.pending >= previous;
                    previous = result.pending;
                    if finished {
                        crate::services::session_auto_archive_service::run_and_emit(&app);
                    }
                    let _ = app.emit(INDEXED_EVENT, &result);
                    if finished {
                        break;
                    }
                }
                Err(error) => {
                    crate::commands::terminal::log_debug(&format!("[antigravity-history] {error}"));
                    break;
                }
            }
        }
    });
}

fn list_in(
    conn: &Connection,
    include_archived: bool,
    project_dir: Option<&str>,
) -> Result<Vec<SessionHistoryItem>, String> {
    STORE.list(conn, None, include_archived, project_dir)
}

pub fn list_sessions(
    include_archived: bool,
    project_dir: Option<&str>,
) -> Result<Vec<SessionHistoryItem>, String> {
    list_in(&*DatabaseService::open()?, include_archived, project_dir)
}

fn search_in(
    conn: &Connection,
    query: &str,
    project_dir: Option<&str>,
) -> Result<Vec<SessionSearchHit>, String> {
    STORE.search(conn, None, query, project_dir)
}

pub fn search(query: &str, project_dir: Option<&str>) -> Result<Vec<SessionSearchHit>, String> {
    search_in(&*DatabaseService::open()?, query, project_dir)
}

fn item_in(conn: &Connection, session_id: &str) -> Result<SessionHistoryItem, String> {
    STORE.get_item(conn, None, session_id)
}

fn get_replay_in_with<F>(
    conn: &Connection,
    session_id: &str,
    offset: usize,
    limit: usize,
    on_missing: F,
) -> Result<SessionReplayPage, String>
where
    F: FnOnce(&Connection) -> Result<bool, String>,
{
    let item = match item_in(conn, session_id) {
        Ok(item) => Some(item),
        Err(_) => {
            on_missing(conn)?;
            item_in(conn, session_id).ok()
        }
    }
    .ok_or_else(|| format!("{} 会话记录不存在（可能已被删除）", STORE.label))?;
    let content = fs::read_to_string(&item.file_path)
        .map_err(|error| format!("读取 Antigravity 会话失败: {error}"))?;
    let transcript = antigravity_transcript::parse(&content);
    let total = transcript.messages.len() as i64;
    Ok(SessionReplayPage {
        total,
        messages: transcript
            .messages
            .into_iter()
            .skip(offset)
            .take(limit.max(1))
            .collect(),
        title: item.title,
        project_dir: item.project_dir,
        model: transcript.model.or(item.model),
        input_tokens: transcript.input_tokens,
        output_tokens: transcript.output_tokens,
        started_at: transcript.started_at.or(item.started_at),
        updated_at: transcript.updated_at.unwrap_or(item.updated_at),
    })
}

fn get_replay_in(
    conn: &Connection,
    session_id: &str,
    offset: usize,
    limit: usize,
) -> Result<SessionReplayPage, String> {
    get_replay_in_with(conn, session_id, offset, limit, |conn| {
        let roots = resolve_antigravity_roots()?;
        index_session_in_roots(conn, &roots, session_id)
    })
}

pub fn get_replay(
    session_id: &str,
    offset: usize,
    limit: usize,
) -> Result<SessionReplayPage, String> {
    get_replay_in(&*DatabaseService::open()?, session_id, offset, limit)
}

fn rename_in(conn: &Connection, session_id: &str, title: &str) -> Result<(), String> {
    STORE.rename(conn, session_id, title)
}

pub fn rename_session(session_id: &str, title: &str) -> Result<(), String> {
    rename_in(&*DatabaseService::open()?, session_id, title)
}

fn set_flags_in(
    conn: &Connection,
    session_id: &str,
    starred: Option<bool>,
    archived: Option<bool>,
) -> Result<(), String> {
    STORE.set_flags(conn, session_id, starred, archived)
}

pub fn set_flags(
    session_id: &str,
    starred: Option<bool>,
    archived: Option<bool>,
) -> Result<(), String> {
    set_flags_in(&*DatabaseService::open()?, session_id, starred, archived)
}

fn delete_rows(conn: &Connection, session_id: &str, metadata: bool) -> Result<(), String> {
    STORE.delete_rows(conn, session_id, metadata)
}

fn collect_session_log_files(root: &Path, id: &str) -> Vec<PathBuf> {
    let logs_dir = root.join("brain").join(id).join(".system_generated").join("logs");
    let mut paths = Vec::new();
    for name in ["transcript_full.jsonl", "transcript.jsonl"] {
        let candidate = logs_dir.join(name);
        if candidate
            .symlink_metadata()
            .is_ok_and(|meta| meta.file_type().is_file())
        {
            paths.push(candidate);
        }
    }
    paths
}

fn delete_in(
    conn: &mut Connection,
    root: &Path,
    trash: &Path,
    session_ids: &[String],
) -> Result<(), String> {
    let ids: HashSet<_> = session_ids
        .iter()
        .map(String::as_str)
        .filter(|id| !id.is_empty())
        .collect();
    if ids.is_empty() {
        return Ok(());
    }

    let brain_root = root.join("brain");
    let mut seen_paths = HashSet::new();
    let mut to_move = Vec::new();
    for &id in &ids {
        for path in collect_session_log_files(root, id) {
            if seen_paths.insert(path.clone()) {
                to_move.push(path);
            }
        }
        if let Some(stored_path) = conn
            .query_row(
                "SELECT file_path FROM antigravity_sessions WHERE session_id = ?1",
                [id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?
        {
            let path = PathBuf::from(stored_path);
            if path.starts_with(&brain_root)
                && path
                    .symlink_metadata()
                    .is_ok_and(|meta| meta.file_type().is_file())
                && seen_paths.insert(path.clone())
            {
                to_move.push(path);
            }
        }
    }

    let id_list: Vec<&str> = ids.iter().copied().collect();
    STORE.trash_and_delete(conn, trash, to_move, &id_list)
}

pub fn delete_sessions(session_ids: &[String]) -> Result<(), String> {
    let _guard = index_lock()?;
    let root = resolve_antigravity_home()?;
    let trash = PathService::require_data_dir()?
        .join("Trash")
        .join("antigravity-sessions");
    delete_in(&mut *DatabaseService::open()?, &root, &trash, session_ids)
}

pub fn delete_session(session_id: &str) -> Result<(), String> {
    delete_sessions(&[session_id.to_string()])
}

fn export_in(
    conn: &Connection,
    session_id: &str,
    format: &str,
    dest_path: &str,
) -> Result<(), String> {
    let item = item_in(conn, session_id)?;
    STORE.export(&item, format, dest_path, || {
        get_replay_in(conn, session_id, 0, usize::MAX)
    })
}

pub fn export_session(session_id: &str, format: &str, dest_path: &str) -> Result<(), String> {
    export_in(&*DatabaseService::open()?, session_id, format, dest_path)
}

#[cfg(test)]
#[path = "antigravity_history_tests.rs"]
mod tests;
