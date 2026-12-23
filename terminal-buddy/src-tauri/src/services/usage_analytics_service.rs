//! 多平台 AI 用量统计与聚合服务（参照 Orca Usage Insights、Agy Powertools 与 CC Switch）。
//!
//! 核心原则：**跨天恢复会话绝不按整会话 `session_total` 归日**。
//! 所有数据源（Claude JSONL、Codex JSONL、Antigravity 对话库、原生会话回合账本）
//! 均以「单次请求 / 单回合增量」为最小粒度，严格按该次事件自身的 `timestamp_ms`
//! 归入对应的本地自然日（`YYYY-MM-DD`），并跨文件按 `dedup_key` 幂等去重，防止双算。

use crate::models::ai_chat::AiTokenUsage;
use crate::services::{claude_hook_settings, PathService};
use chrono::{DateTime, Duration as ChronoDuration, Local, TimeZone};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

const MAX_RECENT_REQUESTS: usize = 150;
const SHORT_INTERVAL_MS: i64 = 5 * 60 * 1000;
/// 单行 JSON 超过此阈值时跳过完整 DOM 解析，避免超大 base64 / 工具输出行占用过高内存。
const MAX_JSONL_LINE_BYTES: usize = 2 * 1024 * 1024;
const MAX_PB_FIELDS: usize = 4096;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEvent {
    pub id: String,
    pub dedup_key: String,
    pub session_key: String,
    pub thread_id: Option<String>,
    pub timestamp_ms: i64,
    pub platform: String, // claude | codex | antigravity | deepseek
    pub source: String,   // 原生会话 | 终端 CLI | ACP | 子代理
    pub model: String,
    pub project_name: String,
    pub project_path: String,
    pub session_title: String,
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
    pub reasoning: u64,
    pub ttft_ms: Option<u64>,
    pub tps: Option<f64>,
    pub duration_ms: Option<u64>,
    pub cost_usd: f64,
    pub saved_usd: f64,
    pub compacted: bool,
    pub cache_drop: bool,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub requests: u64,
    pub cache_rate: f64,
    pub cache_drops: u64,
    pub compactions: u64,
    pub avg_tps: Option<f64>,
    pub p95_tps: Option<f64>,
    pub avg_ttft_ms: Option<u64>,
    pub cost_usd: f64,
    pub saved_usd: f64,
    pub streak_days: u64,
    pub active_projects: usize,
    pub active_models: usize,
    pub today_tokens: u64,
    pub today_cost_usd: f64,
    pub today_saved_usd: f64,
    pub today_cache_rate: f64,
    pub today_avg_tps: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyUsagePoint {
    pub date: String,
    pub label: String,
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
    pub reasoning: u64,
    pub total: u64,
    pub requests: u64,
    pub cache_rate: f64,
    pub cost_usd: f64,
    pub saved_usd: f64,
    pub avg_tps: Option<f64>,
    pub avg_ttft_ms: Option<u64>,
    pub active_streak: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformUsageRow {
    pub platform: String,
    pub label: String,
    pub requests: u64,
    pub total_tokens: u64,
    pub cost_usd: f64,
    pub saved_usd: f64,
    pub cache_rate: f64,
    pub avg_tps: Option<f64>,
}


#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageRow {
    pub model: String,
    pub platform: String,
    pub requests: u64,
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
    pub reasoning: u64,
    pub total_tokens: u64,
    pub cache_rate: f64,
    pub avg_tps: Option<f64>,
    pub p95_tps: Option<f64>,
    pub avg_ttft_ms: Option<u64>,
    pub cost_usd: f64,
    pub saved_usd: f64,
    pub compactions: u64,
    pub cache_drops: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUsageRow {
    pub name: String,
    pub path: String,
    pub platform: String,
    pub top_model: String,
    pub requests: u64,
    pub total_tokens: u64,
    pub cache_rate: f64,
    pub compactions: u64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BreakdownBucket {
    pub key: String,
    pub name: String,
    pub color: String,
    pub tokens: u64,
    pub cost_usd: f64,
    pub share: f64,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRequestRow {
    pub id: String,
    pub timestamp_ms: i64,
    pub time_label: String,
    pub date: String,
    pub platform: String,
    pub source: String,
    pub model: String,
    pub project: String,
    pub project_path: String,
    pub session: String,
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
    pub reasoning: u64,
    pub cache_rate: f64,
    pub ttft_ms: Option<u64>,
    pub tps: Option<f64>,
    pub duration_ms: Option<u64>,
    pub cost_usd: f64,
    pub saved_usd: f64,
    pub flags: Vec<String>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageAnalyticsReport {
    pub range: String,
    pub platform: String,
    pub generated_at: i64,
    pub summary: UsageSummary,
    pub daily: Vec<DailyUsagePoint>,
    pub heatmap: Vec<DailyUsagePoint>,
    pub platforms: Vec<PlatformUsageRow>,
    pub models: Vec<ModelUsageRow>,
    pub projects: Vec<ProjectUsageRow>,
    pub breakdown: Vec<BreakdownBucket>,
    pub recent_requests: Vec<UsageRequestRow>,
}

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified_ms: u128,
}

#[derive(Clone)]
struct CachedFileEvents {
    stamp: FileStamp,
    wal_stamp: Option<FileStamp>,
    events: Vec<UsageEvent>,
}

fn file_event_cache() -> &'static Mutex<HashMap<PathBuf, CachedFileEvents>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedFileEvents>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ledger_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn safe_char_prefix(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn event_total_tokens(ev: &UsageEvent) -> u64 {
    ev.input
        .saturating_add(ev.cache_read)
        .saturating_add(ev.cache_write)
        .saturating_add(ev.output)
        .saturating_add(ev.reasoning)
}

fn event_prompt_tokens(ev: &UsageEvent) -> u64 {
    ev.input
        .saturating_add(ev.cache_read)
        .saturating_add(ev.cache_write)
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Some(FileStamp {
        len: meta.len(),
        modified_ms,
    })
}

fn ledger_path() -> Option<PathBuf> {
    PathService::require_data_dir()
        .ok()
        .map(|dir| dir.join("usage_ledger.jsonl"))
}

/// 原生会话每完成一轮时记录「本轮增量」到账本（按 `session_id:started_at` 幂等去重）。
/// 因为 `turn_tokens` 本身是相对本轮基线的增量，跨天恢复会话后绝不会重复累计历史 `session_total`。
#[allow(clippy::too_many_arguments)]
pub fn record_native_turn(
    session_id: &str,
    thread_id: Option<&str>,
    provider: &str,
    model: Option<&str>,
    project_path: &str,
    session_title: &str,
    tokens: &AiTokenUsage,
    started_at: Option<i64>,
    ended_at: i64,
    compacted: bool,
) {
    let raw_input = tokens.input_tokens.unwrap_or(0);
    let cache_read = tokens.cache_read_input_tokens.unwrap_or(0);
    let cache_write = tokens.cache_creation_input_tokens.unwrap_or(0);
    let output = tokens.output_tokens.unwrap_or(0);
    let reasoning = tokens.reasoning_output_tokens.unwrap_or(0);
    if raw_input == 0 && cache_read == 0 && cache_write == 0 && output == 0 && reasoning == 0 {
        return;
    }
    let fresh_input = if raw_input >= cache_read.saturating_add(cache_write) {
        raw_input.saturating_sub(cache_read).saturating_sub(cache_write)
    } else {
        raw_input
    };
    let Some(path) = ledger_path() else { return };
    let model_name = model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(provider)
        .to_string();
    let platform = normalize_platform(provider, &model_name);
    let duration_ms = started_at
        .filter(|s| ended_at > *s)
        .map(|s| ended_at.saturating_sub(s) as u64);
    let tps = duration_ms.and_then(|dur| {
        if dur >= 200 && output >= 10 {
            let v = (output as f64) * 1000.0 / (dur as f64);
            (v > 0.0 && v < 1500.0).then_some((v * 10.0).round() / 10.0)
        } else {
            None
        }
    });
    let (cost_usd, saved_usd) = estimate_cost_usd(&model_name, fresh_input, cache_read, cache_write, output);
    let turn_key = started_at.unwrap_or(ended_at);
    let dedup_key = format!("native:{}:{}", session_id, turn_key);
    let event = UsageEvent {
        id: dedup_key.clone(),
        dedup_key,
        session_key: format!("native:{}", session_id),
        thread_id: thread_id.map(str::to_string),
        timestamp_ms: ended_at,
        platform,
        source: "原生会话".to_string(),
        model: model_name,
        project_name: project_name_from_path(project_path),
        project_path: project_path.to_string(),
        session_title: safe_char_prefix(session_title.trim(), 64),
        input: fresh_input,
        cache_read,
        cache_write,
        output,
        reasoning,
        ttft_ms: None,
        tps,
        duration_ms,
        cost_usd,
        saved_usd,
        compacted,
        cache_drop: false,
        note: None,
    };

    let Ok(_guard) = ledger_lock().lock() else { return };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        if let Ok(line) = serde_json::to_string(&event) {
            let _ = writeln!(file, "{}", line);
        }
    }
}

struct ModelRate {
    input_per_m: f64,
    cache_read_per_m: f64,
    cache_write_per_m: f64,
    output_per_m: f64,
}

fn model_rate(model_name: &str) -> ModelRate {
    let lower = model_name.trim().to_ascii_lowercase();
    if lower.contains("opus-5") || lower.contains("opus 5") {
        return ModelRate { input_per_m: 4.0, cache_read_per_m: 0.2, cache_write_per_m: 5.0, output_per_m: 20.0 };
    }
    if lower.contains("opus") {
        return ModelRate { input_per_m: 15.0, cache_read_per_m: 1.5, cache_write_per_m: 18.75, output_per_m: 75.0 };
    }
    if lower.contains("sonnet-5") || lower.contains("sonnet 5") {
        return ModelRate { input_per_m: 2.0, cache_read_per_m: 0.1, cache_write_per_m: 2.5, output_per_m: 10.0 };
    }
    if lower.contains("sonnet") {
        return ModelRate { input_per_m: 3.0, cache_read_per_m: 0.3, cache_write_per_m: 3.75, output_per_m: 15.0 };
    }
    if lower.contains("haiku") {
        return ModelRate { input_per_m: 0.8, cache_read_per_m: 0.08, cache_write_per_m: 1.0, output_per_m: 4.0 };
    }
    if lower.contains("gemini-4-carbon") || lower.contains("gemini 4 carbon") || lower.contains("gemini-4-argon") || lower.contains("gemini 4 argon") {
        return ModelRate { input_per_m: 4.0, cache_read_per_m: 0.2, cache_write_per_m: 4.0, output_per_m: 20.0 };
    }
    if lower.contains("gemini-4-neon") || lower.contains("gemini 4 neon") || lower.contains("orchestrator (neon)") {
        return ModelRate { input_per_m: 3.0, cache_read_per_m: 0.15, cache_write_per_m: 3.0, output_per_m: 15.0 };
    }
    if lower.contains("gemini-4-hydrogen") || lower.contains("gemini 4 hydrogen") {
        return ModelRate { input_per_m: 1.5, cache_read_per_m: 0.075, cache_write_per_m: 1.5, output_per_m: 7.5 };
    }
    if lower.contains("gemini") && lower.contains("flash") {
        return ModelRate { input_per_m: 0.3, cache_read_per_m: 0.03, cache_write_per_m: 0.3, output_per_m: 2.5 };
    }
    if lower.contains("gemini") {
        return ModelRate { input_per_m: 2.0, cache_read_per_m: 0.2, cache_write_per_m: 2.0, output_per_m: 12.0 };
    }
    if lower.contains("gpt-5") && lower.contains("mini") {
        return ModelRate { input_per_m: 0.25, cache_read_per_m: 0.025, cache_write_per_m: 0.25, output_per_m: 2.0 };
    }
    if lower.contains("gpt-5") || lower.contains("codex") || lower.contains("o3") || lower.contains("o4") {
        return ModelRate { input_per_m: 1.5, cache_read_per_m: 0.15, cache_write_per_m: 1.5, output_per_m: 10.0 };
    }
    if lower.contains("deepseek") {
        return ModelRate { input_per_m: 0.27, cache_read_per_m: 0.07, cache_write_per_m: 0.27, output_per_m: 1.1 };
    }
    if lower.contains("glm") || lower.contains("minimax") || lower.contains("qwen") {
        return ModelRate { input_per_m: 0.5, cache_read_per_m: 0.1, cache_write_per_m: 0.5, output_per_m: 2.0 };
    }
    ModelRate { input_per_m: 1.5, cache_read_per_m: 0.15, cache_write_per_m: 1.8, output_per_m: 8.0 }
}

fn estimate_cost_usd(
    model_name: &str,
    fresh_input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
) -> (f64, f64) {
    let rate = model_rate(model_name);
    let cost = (fresh_input as f64) * rate.input_per_m / 1_000_000.0
        + (cache_read as f64) * rate.cache_read_per_m / 1_000_000.0
        + (cache_write as f64) * rate.cache_write_per_m / 1_000_000.0
        + (output as f64) * rate.output_per_m / 1_000_000.0;
    let saved = (cache_read as f64) * (rate.input_per_m - rate.cache_read_per_m).max(0.0) / 1_000_000.0;
    ((cost * 10_000.0).round() / 10_000.0, (saved * 10_000.0).round() / 10_000.0)
}

fn normalize_platform(provider: &str, model: &str) -> String {
    let p = provider.trim().to_ascii_lowercase();
    let m = model.trim().to_ascii_lowercase();
    if m.contains("deepseek") || m.contains("glm") || m.contains("minimax") || m.contains("qwen") || m.contains("kimi") {
        return "deepseek".to_string();
    }
    match p.as_str() {
        "claude" | "claude_code" => "claude".to_string(),
        "codex" | "openai" => "codex".to_string(),
        "antigravity" | "agy" | "gemini" => "antigravity".to_string(),
        _ if m.contains("claude") || m.contains("opus") || m.contains("sonnet") || m.contains("haiku") => "claude".to_string(),
        _ if m.contains("gpt") || m.contains("codex") || m.contains("o3") || m.contains("o4") => "codex".to_string(),
        _ if m.contains("gemini") => "antigravity".to_string(),
        _ => "deepseek".to_string(),
    }
}

fn platform_label(platform: &str) -> &'static str {
    match platform {
        "claude" => "Claude",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "deepseek" => "DeepSeek / 中转",
        _ => "其他",
    }
}

fn project_name_from_path(path: &str) -> String {
    let clean = path.trim().replace('\\', "/");
    let trimmed = clean.trim_end_matches('/');
    if trimmed.is_empty() {
        return "未关联项目".to_string();
    }
    trimmed
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string()
}

fn parse_iso_timestamp_ms(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn local_date_str(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

fn local_time_str(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%H:%M:%S").to_string())
        .unwrap_or_else(|| "00:00:00".to_string())
}

fn walk_files_with_ext(dir: &Path, ext: &str, out: &mut Vec<PathBuf>, depth: usize) {
    if depth > 6 || !dir.is_dir() || out.len() >= 1500 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if out.len() >= 1500 {
            break;
        }
        let path = entry.path();
        if path.is_dir() {
            walk_files_with_ext(&path, ext, out, depth + 1);
        } else if path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case(ext))
        {
            out.push(path);
        }
    }
}

fn cached_or_parse<F>(path: &Path, include_wal: bool, force_refresh: bool, parser: F) -> Vec<UsageEvent>
where
    F: FnOnce(&Path) -> Vec<UsageEvent>,
{
    let Some(stamp) = file_stamp(path) else {
        return Vec::new();
    };
    let wal_stamp = if include_wal {
        file_stamp(&PathBuf::from(format!("{}-wal", path.display())))
    } else {
        None
    };
    if !force_refresh {
        if let Ok(cache) = file_event_cache().lock() {
            if let Some(entry) = cache.get(path) {
                if entry.stamp == stamp && entry.wal_stamp == wal_stamp {
                    return entry.events.clone();
                }
            }
        }
    }
    let events = parser(path);
    if let Ok(mut cache) = file_event_cache().lock() {
        if cache.len() > 2000 {
            cache.clear();
        }
        cache.insert(
            path.to_path_buf(),
            CachedFileEvents {
                stamp,
                wal_stamp,
                events: events.clone(),
            },
        );
    }
    events
}

// ===================== 1. Claude JSONL 逐请求解析 =====================
fn parse_claude_jsonl_events(path: &Path) -> Vec<UsageEvent> {
    let Ok(file) = File::open(path) else { return Vec::new() };
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let fallback_ts = file_stamp(path)
        .map(|s| s.modified_ms.min(i64::MAX as u128) as i64)
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let file_stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("claude")
        .to_string();

    let mut cwd = String::new();
    let mut session_id = file_stem.clone();
    let mut session_title = String::new();
    let mut last_user_ts: Option<i64> = None;
    let mut next_compacted = false;
    let mut order: Vec<String> = Vec::new();
    let mut by_msg_id: HashMap<String, UsageEvent> = HashMap::new();
    let mut line_buf = String::new();
    let mut line_idx: usize = 0;

    loop {
        line_buf.clear();
        let bytes_read = match reader.read_line(&mut line_buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        line_idx = line_idx.saturating_add(1);
        if bytes_read > MAX_JSONL_LINE_BYTES {
            continue;
        }
        let trimmed = line_buf.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        // 快速预过滤：只解析可能含用量、压缩、或元数据/首条用户标题的行，避免解析巨大 tool_result
        let has_usage = trimmed.contains("\"usage\"");
        let has_compact = trimmed.contains("compact_boundary") || trimmed.contains("microcompact");
        let need_meta = (cwd.is_empty() || session_title.is_empty()) && line_idx <= 12;
        let is_user_line = trimmed.contains("\"type\":\"user\"") || trimmed.contains("\"type\": \"user\"");
        if !has_usage && !has_compact && !need_meta && !is_user_line {
            continue;
        }

        let Ok(val) = serde_json::from_str::<Value>(trimmed) else { continue };

        if let Some(s) = val.get("cwd").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
            cwd = s.trim().to_string();
        }
        if let Some(sid) = val.get("sessionId").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
            session_id = sid.trim().to_string();
        }

        let event_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        let ts_ms = val
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(parse_iso_timestamp_ms)
            .unwrap_or(fallback_ts);

        if event_type == "system" {
            let subtype = val.get("subtype").and_then(Value::as_str).unwrap_or("");
            if subtype == "compact_boundary" || subtype == "microcompact" {
                next_compacted = true;
            }
            continue;
        }

        if event_type == "user" {
            last_user_ts = Some(ts_ms);
            if session_title.is_empty() {
                if let Some(content) = val.pointer("/message/content").and_then(Value::as_str) {
                    let clean = content.trim().lines().next().unwrap_or("").trim();
                    if !clean.is_empty() && !clean.starts_with("Base directory for this skill:") {
                        session_title = safe_char_prefix(clean, 48);
                    }
                }
            }
            continue;
        }

        if event_type != "assistant" || !has_usage {
            continue;
        }
        let Some(msg) = val.get("message") else { continue };
        let Some(usage) = msg.get("usage") else { continue };

        let fresh_input = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
        let cache_read = usage.get("cache_read_input_tokens").and_then(Value::as_u64).unwrap_or(0);
        let cache_write = usage.get("cache_creation_input_tokens").and_then(Value::as_u64).unwrap_or(0);
        let output = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
        if fresh_input == 0 && cache_read == 0 && cache_write == 0 && output == 0 {
            continue;
        }

        let model = msg
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("claude")
            .to_string();
        let msg_id = msg
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| val.get("requestId").and_then(Value::as_str))
            .map(str::to_string)
            .unwrap_or_else(|| format!("{}:{}:{}:{}:{}", ts_ms, fresh_input, cache_read, cache_write, output));

        let duration_ms = last_user_ts
            .filter(|u| ts_ms > *u && ts_ms.saturating_sub(*u) <= 10 * 60 * 1000)
            .map(|u| ts_ms.saturating_sub(u) as u64);
        let tps = duration_ms.and_then(|dur| {
            if dur >= 300 && output >= 20 {
                let v = (output as f64) * 1000.0 / (dur as f64);
                (v > 0.0 && v < 1500.0).then_some((v * 10.0).round() / 10.0)
            } else {
                None
            }
        });
        let (cost_usd, saved_usd) = estimate_cost_usd(&model, fresh_input, cache_read, cache_write, output);
        let dedup_key = format!("claude:{}:{}", session_id, msg_id);
        let is_subagent = val.get("isSidechain").and_then(Value::as_bool).unwrap_or(false)
            || path.to_string_lossy().contains("subagents");

        if !by_msg_id.contains_key(&msg_id) {
            order.push(msg_id.clone());
        }
        let compacted = next_compacted;
        next_compacted = false;

        by_msg_id.insert(
            msg_id,
            UsageEvent {
                id: dedup_key.clone(),
                dedup_key,
                session_key: format!("claude:{}", session_id),
                thread_id: Some(session_id.clone()),
                timestamp_ms: ts_ms,
                platform: normalize_platform("claude", &model),
                source: if is_subagent { "子代理".to_string() } else { "终端 CLI".to_string() },
                model,
                project_name: project_name_from_path(&cwd),
                project_path: cwd.clone(),
                session_title: if session_title.is_empty() {
                    format!("Claude 会话 {}", safe_char_prefix(&session_id, 8))
                } else {
                    session_title.clone()
                },
                input: fresh_input,
                cache_read,
                cache_write,
                output,
                reasoning: 0,
                ttft_ms: None,
                tps,
                duration_ms,
                cost_usd,
                saved_usd,
                compacted,
                cache_drop: false,
                note: None,
            },
        );
    }

    order
        .into_iter()
        .filter_map(|id| by_msg_id.remove(&id))
        .collect()
}

// ===================== 2. Codex JSONL 逐请求增量解析（防跨天整会话重复统计） =====================
fn parse_codex_jsonl_events(path: &Path) -> Vec<UsageEvent> {
    let Ok(file) = File::open(path) else { return Vec::new() };
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let fallback_ts = file_stamp(path)
        .map(|s| s.modified_ms.min(i64::MAX as u128) as i64)
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let file_stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("codex")
        .to_string();

    let mut cwd = String::new();
    let mut session_id = file_stem.clone();
    let mut model = "codex".to_string();
    let mut session_title = String::new();
    let mut prev_total: Option<(u64, u64, u64, u64)> = None;
    let mut last_event_ts: Option<i64> = None;
    let mut events = Vec::new();
    let mut line_buf = String::new();
    let mut line_idx: usize = 0;

    loop {
        line_buf.clear();
        let bytes_read = match reader.read_line(&mut line_buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        line_idx = line_idx.saturating_add(1);
        if bytes_read > MAX_JSONL_LINE_BYTES {
            continue;
        }
        let trimmed = line_buf.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        // 快速预过滤：Codex 大部分体积是 response_item 工具输出，跳过无需解析的行
        let is_token = trimmed.contains("\"token_count\"");
        let is_meta = trimmed.contains("\"session_meta\"") || trimmed.contains("\"turn_context\"");
        let is_user_msg = trimmed.contains("\"user_message\"");
        let need_title = session_title.is_empty() && line_idx <= 20 && trimmed.contains("\"response_item\"");
        if !is_token && !is_meta && !is_user_msg && !need_title {
            continue;
        }

        let Ok(val) = serde_json::from_str::<Value>(trimmed) else { continue };
        let ts_ms = val
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(parse_iso_timestamp_ms)
            .unwrap_or(fallback_ts);
        let row_type = val.get("type").and_then(Value::as_str).unwrap_or("");

        if row_type == "session_meta" {
            if let Some(p) = val.pointer("/payload/cwd").and_then(Value::as_str) {
                cwd = p.trim().to_string();
            }
            if let Some(id) = val.pointer("/payload/id").and_then(Value::as_str) {
                session_id = id.trim().to_string();
            }
            continue;
        }
        if row_type == "turn_context" {
            if let Some(m) = val.pointer("/payload/model").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                model = m.trim().to_string();
            }
            if let Some(p) = val.pointer("/payload/cwd").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                cwd = p.trim().to_string();
            }
            continue;
        }
        if row_type == "response_item" && session_title.is_empty() {
            if val.pointer("/payload/role").and_then(Value::as_str) == Some("user") {
                if let Some(arr) = val.pointer("/payload/content").and_then(Value::as_array) {
                    for part in arr {
                        if let Some(txt) = part.get("text").and_then(Value::as_str) {
                            let clean = txt.trim().lines().next().unwrap_or("").trim();
                            if !clean.is_empty() && !clean.starts_with("<environment_context>") {
                                session_title = safe_char_prefix(clean, 48);
                                break;
                            }
                        }
                    }
                }
            }
            continue;
        }
        if row_type != "event_msg" {
            continue;
        }
        let payload_type = val.pointer("/payload/type").and_then(Value::as_str).unwrap_or("");
        if payload_type == "user_message" {
            last_event_ts = Some(ts_ms);
            continue;
        }
        if payload_type != "token_count" {
            continue;
        }
        let Some(info) = val.pointer("/payload/info") else { continue };
        if info.is_null() {
            continue;
        }

        let curr_total = info.get("total_token_usage").and_then(|t| {
            Some((
                t.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
                t.get("cached_input_tokens").and_then(Value::as_u64).unwrap_or(0),
                t.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
                t.get("reasoning_output_tokens").and_then(Value::as_u64).unwrap_or(0),
            ))
        });
        if let (Some(prev), Some(curr)) = (prev_total, curr_total) {
            if prev == curr {
                continue;
            }
        }

        let (raw_in, cache_read, output, reasoning) = if let Some(last) = info.get("last_token_usage") {
            (
                last.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
                last.get("cached_input_tokens").and_then(Value::as_u64).unwrap_or(0),
                last.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
                last.get("reasoning_output_tokens").and_then(Value::as_u64).unwrap_or(0),
            )
        } else if let Some(curr) = curr_total {
            if let Some(prev) = prev_total {
                (
                    curr.0.saturating_sub(prev.0),
                    curr.1.saturating_sub(prev.1),
                    curr.2.saturating_sub(prev.2),
                    curr.3.saturating_sub(prev.3),
                )
            } else {
                curr
            }
        } else {
            continue;
        };

        if let Some(curr) = curr_total {
            prev_total = Some(curr);
        }

        if raw_in == 0 && cache_read == 0 && output == 0 && reasoning == 0 {
            continue;
        }
        let fresh_input = raw_in.saturating_sub(cache_read);
        let duration_ms = last_event_ts
            .filter(|prev| ts_ms > *prev && ts_ms.saturating_sub(*prev) <= 10 * 60 * 1000)
            .map(|prev| ts_ms.saturating_sub(prev) as u64);
        last_event_ts = Some(ts_ms);
        let tps = duration_ms.and_then(|dur| {
            if dur >= 300 && output >= 20 {
                let v = (output as f64) * 1000.0 / (dur as f64);
                (v > 0.0 && v < 1500.0).then_some((v * 10.0).round() / 10.0)
            } else {
                None
            }
        });
        let (cost_usd, saved_usd) = estimate_cost_usd(&model, fresh_input, cache_read, 0, output);
        let dedup_key = if let Some(curr) = curr_total {
            format!("codex:{}:tot:{}:{}:{}:{}", session_id, curr.0, curr.1, curr.2, curr.3)
        } else {
            format!("codex:{}:{}:{}:{}:{}:{}", session_id, ts_ms, raw_in, cache_read, output, reasoning)
        };

        events.push(UsageEvent {
            id: dedup_key.clone(),
            dedup_key,
            session_key: format!("codex:{}", session_id),
            thread_id: Some(session_id.clone()),
            timestamp_ms: ts_ms,
            platform: normalize_platform("codex", &model),
            source: "终端 CLI".to_string(),
            model: model.clone(),
            project_name: project_name_from_path(&cwd),
            project_path: cwd.clone(),
            session_title: if session_title.is_empty() {
                format!("Codex 会话 {}", safe_char_prefix(&session_id, 8))
            } else {
                session_title.clone()
            },
            input: fresh_input,
            cache_read,
            cache_write: 0,
            output,
            reasoning,
            ttft_ms: None,
            tps,
            duration_ms,
            cost_usd,
            saved_usd,
            compacted: false,
            cache_drop: false,
            note: None,
        });
    }
    events
}

// ===================== 3. Antigravity SQLite 对话库逐请求解析 =====================
fn is_wal_database(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else { return false };
    let mut header = [0u8; 20];
    file.read_exact(&mut header).is_ok() && (header[18] == 2 || header[19] == 2)
}

fn sqlite_immutable_uri(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 24);
    if raw.starts_with('/') {
        encoded.push_str("file://");
    } else {
        encoded.push_str("file:///");
    }
    for ch in raw.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            '?' => encoded.push_str("%3F"),
            '#' => encoded.push_str("%23"),
            _ => encoded.push(ch),
        }
    }
    encoded.push_str("?immutable=1");
    encoded
}

fn open_readonly_sqlite(path: &Path) -> Option<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(path, flags) {
        Ok(conn) => Some(conn),
        Err(_) => {
            if !is_wal_database(path) {
                return None;
            }
            let wal_path = PathBuf::from(format!("{}-wal", path.display()));
            if fs::metadata(&wal_path).is_ok_and(|meta| meta.len() > 0) {
                return None;
            }
            let uri = sqlite_immutable_uri(path);
            Connection::open_with_flags(uri, flags | OpenFlags::SQLITE_OPEN_URI).ok()
        }
    }?;
    let _ = conn.busy_timeout(Duration::from_millis(50));
    Some(conn)
}

fn pb_read_varint(data: &[u8], pos: &mut usize) -> Option<u64> {
    let mut result = 0u64;
    let mut shift = 0u32;
    while *pos < data.len() && shift < 64 {
        let byte = data[*pos];
        *pos += 1;
        result |= ((byte & 0x7f) as u64).checked_shl(shift)?;
        if (byte & 0x80) == 0 {
            return Some(result);
        }
        shift += 7;
    }
    None
}

fn pb_skip_field(data: &[u8], pos: &mut usize, wire_type: u64) -> Option<()> {
    match wire_type {
        0 => { pb_read_varint(data, pos)?; }
        1 => { *pos = pos.checked_add(8)?; if *pos > data.len() { return None; } }
        2 => { let len = usize::try_from(pb_read_varint(data, pos)?).ok()?; *pos = pos.checked_add(len)?; if *pos > data.len() { return None; } }
        5 => { *pos = pos.checked_add(4)?; if *pos > data.len() { return None; } }
        _ => return None,
    }
    Some(())
}

fn pb_bytes<'a>(data: &'a [u8], field_num: u64) -> Option<&'a [u8]> {
    let mut pos = 0;
    let mut steps = 0;
    while pos < data.len() && steps < MAX_PB_FIELDS {
        steps += 1;
        let tag = pb_read_varint(data, &mut pos)?;
        let fnum = tag >> 3;
        let wtype = tag & 7;
        if wtype == 2 {
            let len = usize::try_from(pb_read_varint(data, &mut pos)?).ok()?;
            let end = pos.checked_add(len)?;
            if end > data.len() { return None; }
            if fnum == field_num { return Some(&data[pos..end]); }
            pos = end;
        } else {
            pb_skip_field(data, &mut pos, wtype)?;
        }
    }
    None
}

fn pb_num(data: &[u8], field_num: u64) -> u64 {
    let mut pos = 0;
    let mut steps = 0;
    while pos < data.len() && steps < MAX_PB_FIELDS {
        steps += 1;
        let Some(tag) = pb_read_varint(data, &mut pos) else { break };
        let fnum = tag >> 3;
        let wtype = tag & 7;
        if wtype == 0 {
            let Some(v) = pb_read_varint(data, &mut pos) else { break };
            if fnum == field_num { return v; }
        } else if pb_skip_field(data, &mut pos, wtype).is_none() {
            break;
        }
    }
    0
}

fn pb_str(data: &[u8], field_num: u64) -> Option<String> {
    let bytes = pb_bytes(data, field_num)?;
    std::str::from_utf8(bytes).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn pb_duration_ms(data: &[u8], field_num: u64) -> Option<f64> {
    let raw = pb_bytes(data, field_num)?;
    let secs = pb_num(raw, 1) as f64;
    let nanos = pb_num(raw, 2) as f64;
    let ms = secs * 1000.0 + nanos / 1_000_000.0;
    (ms > 0.0 && ms < 3_600_000.0).then_some(ms)
}

fn pb_timestamp_ms(data: &[u8], field_num: u64) -> Option<i64> {
    let raw = pb_bytes(data, field_num)?;
    let secs = i64::try_from(pb_num(raw, 1)).ok()?;
    let nanos = i64::try_from(pb_num(raw, 2)).ok().unwrap_or(0);
    if secs > 1_577_836_800 && secs < 4_102_444_800 {
        secs.checked_mul(1000)
            .map(|ms| ms.saturating_add(nanos / 1_000_000))
    } else {
        None
    }
}

fn resolve_request_speed(output_tokens: u64, ttft_ms: Option<f64>, streaming_ms: Option<f64>) -> Option<(f64, u64)> {
    if output_tokens == 0 { return None; }
    let full_ms = match (ttft_ms, streaming_ms) {
        (Some(t), Some(s)) if t + s > 0.0 => Some(t + s),
        (None, Some(s)) if s > 0.0 => Some(s),
        _ => None,
    };
    let is_buffered_tail = match (streaming_ms, full_ms) {
        (Some(s), Some(d)) if d > 0.0 => s < 1500.0 && (s / d) < 0.06 && output_tokens >= 500,
        _ => false,
    };
    let is_streamed = streaming_ms.is_some_and(|s| s >= 500.0) && output_tokens >= 20 && !is_buffered_tail;
    let dur = if is_streamed { streaming_ms } else { full_ms }?;
    if dur < 100.0 { return None; }
    let tps = (output_tokens as f64) * 1000.0 / dur;
    if !(tps > 0.0 && tps < 1500.0) { return None; }
    Some(((tps * 10.0).round() / 10.0, full_ms.unwrap_or(dur).round() as u64))
}

fn parse_antigravity_db_events(db_path: &Path) -> Vec<UsageEvent> {
    let Some(conn) = open_readonly_sqlite(db_path) else {
        return Vec::new();
    };
    let conv_id = db_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("agy")
        .to_string();
    let fallback_ts = file_stamp(db_path)
        .map(|s| s.modified_ms.min(i64::MAX as u128) as i64)
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());

    let Ok(mut stmt) = conn.prepare("SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC") else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?))) else {
        return Vec::new();
    };

    let source = if db_path.to_string_lossy().contains("antigravity-acp") {
        "ACP".to_string()
    } else {
        "终端 CLI".to_string()
    };

    let mut events = Vec::new();
    for row in rows.flatten() {
        let (idx, data) = row;
        let Some(chat) = pb_bytes(&data, 1) else { continue };
        let Some(usage) = pb_bytes(chat, 4) else { continue };
        let fresh = pb_num(usage, 2);
        let thinking = pb_num(usage, 9);
        let response_out = pb_num(usage, 10);
        let raw_output = pb_num(usage, 3);
        let output = if raw_output > 0 { raw_output } else { thinking.saturating_add(response_out) };
        let cache_write = pb_num(usage, 4);
        let cache_read = pb_num(usage, 5);
        if fresh == 0 && output == 0 && cache_write == 0 && cache_read == 0 {
            continue;
        }
        let dedup_id = pb_str(usage, 11)
            .or_else(|| pb_str(&data, 4))
            .unwrap_or_else(|| format!("{}:{}", conv_id, idx));
        let model = pb_str(chat, 21)
            .or_else(|| pb_str(chat, 19))
            .unwrap_or_else(|| "Antigravity".to_string());
        let ttft_ms = pb_duration_ms(chat, 11);
        let streaming_ms = pb_duration_ms(chat, 12);
        let ts_ms = pb_timestamp_ms(chat, 10)
            .or_else(|| pb_timestamp_ms(chat, 8))
            .unwrap_or(fallback_ts);
        let (tps, duration_ms) = resolve_request_speed(output, ttft_ms, streaming_ms)
            .map(|(t, d)| (Some(t), Some(d)))
            .unwrap_or((None, None));
        let (cost_usd, saved_usd) = estimate_cost_usd(&model, fresh, cache_read, cache_write, output);
        let dedup_key = format!("agy:{}", dedup_id);

        events.push(UsageEvent {
            id: dedup_key.clone(),
            dedup_key,
            session_key: format!("agy:{}", conv_id),
            thread_id: Some(conv_id.clone()),
            timestamp_ms: ts_ms,
            platform: "antigravity".to_string(),
            source: source.clone(),
            model,
            project_name: "Antigravity".to_string(),
            project_path: String::new(),
            session_title: format!("Antigravity 对话 {}", safe_char_prefix(&conv_id, 8)),
            input: fresh,
            cache_read,
            cache_write,
            output,
            reasoning: thinking,
            ttft_ms: ttft_ms.map(|v| v.round() as u64),
            tps,
            duration_ms,
            cost_usd,
            saved_usd,
            compacted: false,
            cache_drop: false,
            note: None,
        });
    }
    events
}

// ===================== 4. 原生回合账本读取 =====================
fn read_native_ledger_events() -> Vec<UsageEvent> {
    let Some(path) = ledger_path() else { return Vec::new() };
    let Ok(file) = File::open(&path) else { return Vec::new() };
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut by_key: HashMap<String, UsageEvent> = HashMap::new();
    let mut order = Vec::new();
    let mut line_buf = String::new();
    loop {
        line_buf.clear();
        let n = match reader.read_line(&mut line_buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        if n > MAX_JSONL_LINE_BYTES {
            continue;
        }
        let trimmed = line_buf.trim();
        if trimmed.is_empty() { continue; }
        if let Ok(event) = serde_json::from_str::<UsageEvent>(trimmed) {
            if !by_key.contains_key(&event.dedup_key) {
                order.push(event.dedup_key.clone());
            }
            by_key.insert(event.dedup_key.clone(), event);
        }
    }
    order.into_iter().filter_map(|k| by_key.remove(&k)).collect()
}

fn collect_all_events(force_refresh: bool) -> Vec<UsageEvent> {
    let mut dedup: HashMap<String, UsageEvent> = HashMap::new();
    let mut covered_threads: HashSet<String> = HashSet::new();

    // 1. Claude JSONL
    let mut claude_roots = Vec::new();
    if let Ok(cfg) = claude_hook_settings::resolve_claude_config_dir(None) {
        claude_roots.push(cfg.join("projects"));
    }
    if let Some(home) = dirs::home_dir() {
        let p = home.join(".claude").join("projects");
        if !claude_roots.contains(&p) {
            claude_roots.push(p);
        }
    }
    let mut claude_files = Vec::new();
    for root in claude_roots {
        walk_files_with_ext(&root, "jsonl", &mut claude_files, 0);
    }
    for file in claude_files {
        for ev in cached_or_parse(&file, false, force_refresh, parse_claude_jsonl_events) {
            if let Some(ref tid) = ev.thread_id {
                covered_threads.insert(format!("claude:{}", tid));
                covered_threads.insert(format!("{}:{}", ev.platform, tid));
            }
            dedup.insert(ev.dedup_key.clone(), ev);
        }
    }

    // 2. Codex JSONL
    let mut codex_roots = Vec::new();
    if let Some(val) = std::env::var_os("CODEX_HOME") {
        let p = PathBuf::from(val).join("sessions");
        if !p.as_os_str().is_empty() {
            codex_roots.push(p);
        }
    }
    if let Some(home) = dirs::home_dir() {
        let p = home.join(".codex").join("sessions");
        if !codex_roots.contains(&p) {
            codex_roots.push(p);
        }
    }
    let mut codex_files = Vec::new();
    for root in codex_roots {
        walk_files_with_ext(&root, "jsonl", &mut codex_files, 0);
    }
    for file in codex_files {
        for ev in cached_or_parse(&file, false, force_refresh, parse_codex_jsonl_events) {
            if let Some(ref tid) = ev.thread_id {
                covered_threads.insert(format!("codex:{}", tid));
                covered_threads.insert(format!("{}:{}", ev.platform, tid));
            }
            dedup.insert(ev.dedup_key.clone(), ev);
        }
    }

    // 3. Antigravity SQLite 对话库（本机默认 + 隔离多账号目录）
    let mut agy_roots = Vec::new();
    if let Some(home) = dirs::home_dir() {
        agy_roots.push(home.join(".gemini").join("antigravity-cli").join("conversations"));
        agy_roots.push(home.join(".gemini").join("antigravity-acp").join("conversations"));
    }
    if let Ok(data_dir) = PathService::require_data_dir() {
        let profiles = data_dir.join("antigravity-profiles");
        if let Ok(entries) = fs::read_dir(&profiles) {
            for entry in entries.flatten() {
                let p = entry.path().join(".gemini");
                agy_roots.push(p.join("antigravity-cli").join("conversations"));
                agy_roots.push(p.join("antigravity-acp").join("conversations"));
            }
        }
    }
    let mut agy_dbs = Vec::new();
    for root in agy_roots {
        walk_files_with_ext(&root, "db", &mut agy_dbs, 0);
    }
    for db in agy_dbs {
        for ev in cached_or_parse(&db, true, force_refresh, parse_antigravity_db_events) {
            if let Some(ref tid) = ev.thread_id {
                covered_threads.insert(format!("antigravity:{}", tid));
                covered_threads.insert(format!("{}:{}", ev.platform, tid));
            }
            dedup.entry(ev.dedup_key.clone()).or_insert(ev);
        }
    }

    // 4. 原生会话回合账本（仅补充未被 CLI/DB 覆盖的会话，彻底杜绝双算）
    for ev in read_native_ledger_events() {
        if let Some(ref tid) = ev.thread_id {
            if covered_threads.contains(&format!("{}:{}", ev.platform, tid)) {
                continue;
            }
        }
        dedup.entry(ev.dedup_key.clone()).or_insert(ev);
    }

    let mut all: Vec<UsageEvent> = dedup.into_values().collect();
    all.sort_by_key(|e| e.timestamp_ms);

    // 5. 同会话内短间隔掉缓存检测
    let mut last_by_session: HashMap<String, (i64, f64)> = HashMap::new();
    for ev in &mut all {
        let prompt = event_prompt_tokens(ev);
        let rate = if prompt > 0 { (ev.cache_read as f64) * 100.0 / (prompt as f64) } else { 0.0 };
        if let Some((prev_ts, prev_rate)) = last_by_session.get(&ev.session_key).copied() {
            let delta = ev.timestamp_ms.saturating_sub(prev_ts);
            if delta > 0 && delta <= SHORT_INTERVAL_MS && prev_rate >= 60.0 && rate < 35.0 && prompt >= 4000 {
                ev.cache_drop = true;
                ev.note = Some(format!(
                    "距上一次请求仅间隔 {} 秒，缓存命中率由 {:.1}% 骤降至 {:.1}%。",
                    delta / 1000,
                    prev_rate,
                    rate
                ));
            }
        }
        last_by_session.insert(ev.session_key.clone(), (ev.timestamp_ms, rate));
    }

    all
}

fn percentile(sorted: &[f64], p: f64) -> Option<f64> {
    if sorted.is_empty() { return None; }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    let v = sorted[idx.min(sorted.len() - 1)];
    Some((v * 10.0).round() / 10.0)
}

pub fn report(range: &str, platform: &str, force_refresh: bool) -> Result<UsageAnalyticsReport, String> {
    let now_local = Local::now();
    let now_ms = now_local.timestamp_millis();
    let today_str = now_local.format("%Y-%m-%d").to_string();
    let today_start_ms = now_local
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .and_then(|dt| Local.from_local_datetime(&dt).single())
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|| now_ms.saturating_sub(86_400_000));

    let range_norm = match range {
        "today" | "7d" | "30d" | "all" => range,
        _ => "7d",
    };
    let platform_norm = match platform {
        "claude" | "codex" | "antigravity" | "deepseek" => platform,
        _ => "all",
    };

    let cutoff_ms: Option<i64> = match range_norm {
        "today" => Some(today_start_ms),
        "7d" => Some(today_start_ms.saturating_sub(6 * 86_400_000)),
        "30d" => Some(today_start_ms.saturating_sub(29 * 86_400_000)),
        _ => None,
    };

    let all_events = collect_all_events(force_refresh);

    let mut active_dates: HashSet<String> = HashSet::new();
    let mut today_tokens = 0u64;
    let mut today_prompt = 0u64;
    let mut today_cache_read = 0u64;
    let mut today_cost = 0.0f64;
    let mut today_saved = 0.0f64;
    let mut today_tps_sum = 0.0f64;
    let mut today_tps_cnt = 0u64;

    for ev in &all_events {
        let d = local_date_str(ev.timestamp_ms);
        active_dates.insert(d.clone());
        if d == today_str {
            today_tokens = today_tokens.saturating_add(event_total_tokens(ev));
            today_prompt = today_prompt.saturating_add(event_prompt_tokens(ev));
            today_cache_read = today_cache_read.saturating_add(ev.cache_read);
            today_cost += ev.cost_usd;
            today_saved += ev.saved_usd;
            if let Some(t) = ev.tps {
                today_tps_sum += t;
                today_tps_cnt = today_tps_cnt.saturating_add(1);
            }
        }
    }

    let mut streak_days = 0u64;
    for offset in 0..365i64 {
        let Some(day) = now_local.date_naive().checked_sub_signed(ChronoDuration::days(offset)) else { break };
        let d = day.format("%Y-%m-%d").to_string();
        if active_dates.contains(&d) {
            streak_days = streak_days.saturating_add(1);
        } else if offset == 0 {
            continue;
        } else {
            break;
        }
    }

    let range_events: Vec<&UsageEvent> = all_events
        .iter()
        .filter(|ev| cutoff_ms.map_or(true, |c| ev.timestamp_ms >= c))
        .collect();

    let mut plat_acc: HashMap<String, (u64, u64, u64, u64, f64, f64, f64, u64)> = HashMap::new();
    for ev in &range_events {
        let entry = plat_acc.entry(ev.platform.clone()).or_default();
        entry.0 = entry.0.saturating_add(1);
        entry.1 = entry.1.saturating_add(event_total_tokens(ev));
        entry.2 = entry.2.saturating_add(event_prompt_tokens(ev));
        entry.3 = entry.3.saturating_add(ev.cache_read);
        entry.4 += ev.cost_usd;
        entry.5 += ev.saved_usd;
        if let Some(t) = ev.tps {
            entry.6 += t;
            entry.7 = entry.7.saturating_add(1);
        }
    }
    let mut platforms: Vec<PlatformUsageRow> = ["claude", "codex", "antigravity", "deepseek"]
        .iter()
        .map(|key| {
            let (reqs, tot, prompt, cr, cost, saved, tps_sum, tps_cnt) =
                plat_acc.get(*key).copied().unwrap_or_default();
            PlatformUsageRow {
                platform: (*key).to_string(),
                label: platform_label(key).to_string(),
                requests: reqs,
                total_tokens: tot,
                cost_usd: (cost * 100.0).round() / 100.0,
                saved_usd: (saved * 100.0).round() / 100.0,
                cache_rate: if prompt > 0 { ((cr as f64) * 1000.0 / (prompt as f64)).round() / 10.0 } else { 0.0 },
                avg_tps: (tps_cnt > 0).then_some(((tps_sum / (tps_cnt as f64)) * 10.0).round() / 10.0),
            }
        })
        .collect();
    platforms.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens));

    let filtered: Vec<&UsageEvent> = range_events
        .into_iter()
        .filter(|ev| platform_norm == "all" || ev.platform == platform_norm)
        .collect();

    let mut input_sum = 0u64;
    let mut cache_read_sum = 0u64;
    let mut cache_write_sum = 0u64;
    let mut output_sum = 0u64;
    let mut reasoning_sum = 0u64;
    let mut cost_sum = 0.0f64;
    let mut saved_sum = 0.0f64;
    let mut compactions = 0u64;
    let mut cache_drops = 0u64;
    let mut tps_values: Vec<f64> = Vec::new();
    let mut ttft_sum = 0u64;
    let mut ttft_cnt = 0u64;

    #[derive(Default)]
    struct ModelAcc {
        platform: String,
        requests: u64,
        input: u64,
        cache_read: u64,
        cache_write: u64,
        output: u64,
        reasoning: u64,
        tps_vals: Vec<f64>,
        ttft_sum: u64,
        ttft_cnt: u64,
        cost_usd: f64,
        saved_usd: f64,
        compactions: u64,
        cache_drops: u64,
    }
    let mut by_model: HashMap<String, ModelAcc> = HashMap::new();

    #[derive(Default)]
    struct ProjectAcc {
        name: String,
        path: String,
        platform: String,
        requests: u64,
        tokens: u64,
        prompt: u64,
        cache_read: u64,
        compactions: u64,
        cost_usd: f64,
        model_counts: HashMap<String, u64>,
    }
    let mut by_project: HashMap<String, ProjectAcc> = HashMap::new();

    #[derive(Default)]
    struct DayAcc {
        input: u64,
        cache_read: u64,
        cache_write: u64,
        output: u64,
        reasoning: u64,
        requests: u64,
        cost_usd: f64,
        saved_usd: f64,
        tps_sum: f64,
        tps_cnt: u64,
        ttft_sum: u64,
        ttft_cnt: u64,
    }
    let mut by_day: BTreeMap<String, DayAcc> = BTreeMap::new();

    for ev in &filtered {
        let tot = event_total_tokens(ev);
        let prompt = event_prompt_tokens(ev);
        input_sum = input_sum.saturating_add(ev.input);
        cache_read_sum = cache_read_sum.saturating_add(ev.cache_read);
        cache_write_sum = cache_write_sum.saturating_add(ev.cache_write);
        output_sum = output_sum.saturating_add(ev.output);
        reasoning_sum = reasoning_sum.saturating_add(ev.reasoning);
        cost_sum += ev.cost_usd;
        saved_sum += ev.saved_usd;
        if ev.compacted { compactions = compactions.saturating_add(1); }
        if ev.cache_drop { cache_drops = cache_drops.saturating_add(1); }
        if let Some(t) = ev.tps { tps_values.push(t); }
        if let Some(ttft) = ev.ttft_ms {
            ttft_sum = ttft_sum.saturating_add(ttft);
            ttft_cnt = ttft_cnt.saturating_add(1);
        }

        let m_acc = by_model.entry(ev.model.clone()).or_insert_with(|| ModelAcc {
            platform: ev.platform.clone(),
            ..Default::default()
        });
        m_acc.requests = m_acc.requests.saturating_add(1);
        m_acc.input = m_acc.input.saturating_add(ev.input);
        m_acc.cache_read = m_acc.cache_read.saturating_add(ev.cache_read);
        m_acc.cache_write = m_acc.cache_write.saturating_add(ev.cache_write);
        m_acc.output = m_acc.output.saturating_add(ev.output);
        m_acc.reasoning = m_acc.reasoning.saturating_add(ev.reasoning);
        if let Some(t) = ev.tps { m_acc.tps_vals.push(t); }
        if let Some(ttft) = ev.ttft_ms {
            m_acc.ttft_sum = m_acc.ttft_sum.saturating_add(ttft);
            m_acc.ttft_cnt = m_acc.ttft_cnt.saturating_add(1);
        }
        m_acc.cost_usd += ev.cost_usd;
        m_acc.saved_usd += ev.saved_usd;
        if ev.compacted { m_acc.compactions = m_acc.compactions.saturating_add(1); }
        if ev.cache_drop { m_acc.cache_drops = m_acc.cache_drops.saturating_add(1); }

        let p_key = if ev.project_path.is_empty() { ev.project_name.clone() } else { ev.project_path.clone() };
        let p_acc = by_project.entry(p_key).or_insert_with(|| ProjectAcc {
            name: ev.project_name.clone(),
            path: ev.project_path.clone(),
            platform: ev.platform.clone(),
            ..Default::default()
        });
        p_acc.requests = p_acc.requests.saturating_add(1);
        p_acc.tokens = p_acc.tokens.saturating_add(tot);
        p_acc.prompt = p_acc.prompt.saturating_add(prompt);
        p_acc.cache_read = p_acc.cache_read.saturating_add(ev.cache_read);
        if ev.compacted { p_acc.compactions = p_acc.compactions.saturating_add(1); }
        p_acc.cost_usd += ev.cost_usd;
        *p_acc.model_counts.entry(ev.model.clone()).or_insert(0) += 1;

        let d = local_date_str(ev.timestamp_ms);
        let d_acc = by_day.entry(d).or_default();
        d_acc.input = d_acc.input.saturating_add(ev.input);
        d_acc.cache_read = d_acc.cache_read.saturating_add(ev.cache_read);
        d_acc.cache_write = d_acc.cache_write.saturating_add(ev.cache_write);
        d_acc.output = d_acc.output.saturating_add(ev.output);
        d_acc.reasoning = d_acc.reasoning.saturating_add(ev.reasoning);
        d_acc.requests = d_acc.requests.saturating_add(1);
        d_acc.cost_usd += ev.cost_usd;
        d_acc.saved_usd += ev.saved_usd;
        if let Some(t) = ev.tps {
            d_acc.tps_sum += t;
            d_acc.tps_cnt = d_acc.tps_cnt.saturating_add(1);
        }
        if let Some(ttft) = ev.ttft_ms {
            d_acc.ttft_sum = d_acc.ttft_sum.saturating_add(ttft);
            d_acc.ttft_cnt = d_acc.ttft_cnt.saturating_add(1);
        }
    }

    let mut heat_map: HashMap<String, DayAcc> = HashMap::new();
    let heat_cutoff = today_start_ms.saturating_sub(29 * 86_400_000);
    for ev in &all_events {
        if ev.timestamp_ms < heat_cutoff { continue; }
        if platform_norm != "all" && ev.platform != platform_norm { continue; }
        let d = local_date_str(ev.timestamp_ms);
        let acc = heat_map.entry(d).or_default();
        acc.input = acc.input.saturating_add(ev.input);
        acc.cache_read = acc.cache_read.saturating_add(ev.cache_read);
        acc.cache_write = acc.cache_write.saturating_add(ev.cache_write);
        acc.output = acc.output.saturating_add(ev.output);
        acc.reasoning = acc.reasoning.saturating_add(ev.reasoning);
        acc.requests = acc.requests.saturating_add(1);
        acc.cost_usd += ev.cost_usd;
        acc.saved_usd += ev.saved_usd;
        if let Some(t) = ev.tps {
            acc.tps_sum += t;
            acc.tps_cnt = acc.tps_cnt.saturating_add(1);
        }
        if let Some(ttft) = ev.ttft_ms {
            acc.ttft_sum = acc.ttft_sum.saturating_add(ttft);
            acc.ttft_cnt = acc.ttft_cnt.saturating_add(1);
        }
    }
    let build_day_point = |date_str: String, acc: &DayAcc, streak_flag: bool| -> DailyUsagePoint {
        let total = acc.input
            .saturating_add(acc.cache_read)
            .saturating_add(acc.cache_write)
            .saturating_add(acc.output)
            .saturating_add(acc.reasoning);
        let prompt = acc.input
            .saturating_add(acc.cache_read)
            .saturating_add(acc.cache_write);
        let label = date_str.chars().skip(5).collect::<String>();
        let label = if label.is_empty() { date_str.clone() } else { label };
        DailyUsagePoint {
            date: date_str,
            label,
            input: acc.input,
            cache_read: acc.cache_read,
            cache_write: acc.cache_write,
            output: acc.output,
            reasoning: acc.reasoning,
            total,
            requests: acc.requests,
            cache_rate: if prompt > 0 { ((acc.cache_read as f64) * 1000.0 / (prompt as f64)).round() / 10.0 } else { 0.0 },
            cost_usd: (acc.cost_usd * 100.0).round() / 100.0,
            saved_usd: (acc.saved_usd * 100.0).round() / 100.0,
            avg_tps: (acc.tps_cnt > 0).then_some(((acc.tps_sum / (acc.tps_cnt as f64)) * 10.0).round() / 10.0),
            // 注意：`then_some` 会先求值参数，整数除零在 release（panic = "abort"）下直接闪退。
            avg_ttft_ms: acc.ttft_sum.checked_div(acc.ttft_cnt),
            active_streak: streak_flag,
        }
    };

    let heatmap: Vec<DailyUsagePoint> = (0..30i64)
        .rev()
        .filter_map(|offset| {
            let day = now_local.date_naive().checked_sub_signed(ChronoDuration::days(offset))?;
            let date_str = day.format("%Y-%m-%d").to_string();
            let empty = DayAcc::default();
            let acc = heat_map.get(&date_str).unwrap_or(&empty);
            Some(build_day_point(date_str, acc, offset < streak_days as i64 && acc.requests > 0))
        })
        .collect();

    let daily: Vec<DailyUsagePoint> = match range_norm {
        "today" | "7d" => heatmap.iter().rev().take(7).rev().cloned().collect(),
        "30d" => heatmap.clone(),
        _ => by_day
            .iter()
            .map(|(d, acc)| build_day_point(d.clone(), acc, false))
            .collect(),
    };

    tps_values.sort_by(f64::total_cmp);
    let avg_tps = (!tps_values.is_empty())
        .then_some(((tps_values.iter().sum::<f64>() / (tps_values.len() as f64)) * 10.0).round() / 10.0);
    let p95_tps = percentile(&tps_values, 0.95);
    let avg_ttft_ms = ttft_sum.checked_div(ttft_cnt);

    let total_tokens = input_sum
        .saturating_add(cache_read_sum)
        .saturating_add(cache_write_sum)
        .saturating_add(output_sum)
        .saturating_add(reasoning_sum);
    let prompt_sum = input_sum
        .saturating_add(cache_read_sum)
        .saturating_add(cache_write_sum);
    let cache_rate = if prompt_sum > 0 {
        ((cache_read_sum as f64) * 1000.0 / (prompt_sum as f64)).round() / 10.0
    } else {
        0.0
    };

    let mut models: Vec<ModelUsageRow> = by_model
        .into_iter()
        .map(|(model, mut acc)| {
            acc.tps_vals.sort_by(f64::total_cmp);
            let tot = acc.input
                .saturating_add(acc.cache_read)
                .saturating_add(acc.cache_write)
                .saturating_add(acc.output)
                .saturating_add(acc.reasoning);
            let prompt = acc.input
                .saturating_add(acc.cache_read)
                .saturating_add(acc.cache_write);
            ModelUsageRow {
                model,
                platform: acc.platform,
                requests: acc.requests,
                input: acc.input,
                cache_read: acc.cache_read,
                cache_write: acc.cache_write,
                output: acc.output,
                reasoning: acc.reasoning,
                total_tokens: tot,
                cache_rate: if prompt > 0 { ((acc.cache_read as f64) * 1000.0 / (prompt as f64)).round() / 10.0 } else { 0.0 },
                avg_tps: (!acc.tps_vals.is_empty()).then_some(((acc.tps_vals.iter().sum::<f64>() / (acc.tps_vals.len() as f64)) * 10.0).round() / 10.0),
                p95_tps: percentile(&acc.tps_vals, 0.95),
                avg_ttft_ms: acc.ttft_sum.checked_div(acc.ttft_cnt),
                cost_usd: (acc.cost_usd * 100.0).round() / 100.0,
                saved_usd: (acc.saved_usd * 100.0).round() / 100.0,
                compactions: acc.compactions,
                cache_drops: acc.cache_drops,
            }
        })
        .collect();
    models.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens));

    let mut projects: Vec<ProjectUsageRow> = by_project
        .into_values()
        .map(|acc| {
            let top_model = acc
                .model_counts
                .into_iter()
                .max_by_key(|(_, c)| *c)
                .map(|(m, _)| m)
                .unwrap_or_default();
            ProjectUsageRow {
                name: acc.name,
                path: acc.path,
                platform: acc.platform,
                top_model,
                requests: acc.requests,
                total_tokens: acc.tokens,
                cache_rate: if acc.prompt > 0 { ((acc.cache_read as f64) * 1000.0 / (acc.prompt as f64)).round() / 10.0 } else { 0.0 },
                compactions: acc.compactions,
                cost_usd: (acc.cost_usd * 100.0).round() / 100.0,
            }
        })
        .collect();
    projects.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens));

    let denom = total_tokens.max(1) as f64;
    let breakdown_raw = [
        ("cache_read", "缓存读取 (Cache Read)", "#10b981", cache_read_sum, "命中提示词缓存的历史上下文与系统前缀"),
        ("fresh_input", "未命中新输入", "#3b82f6", input_sum, "新工具输出、文件内容与当前轮次用户输入"),
        ("cache_write", "缓存写入与重建", "#f59e0b", cache_write_sum, "首次建缓存或短间隔掉缓存引发的缓存写入"),
        ("output", "模型正文输出", "#06b6d4", output_sum, "代码改动、回复正文与工具调用入参"),
        ("reasoning", "深度思考 (Reasoning)", "#a855f7", reasoning_sum, "高推理档位产生的思维链 Token"),
    ];
    let breakdown: Vec<BreakdownBucket> = breakdown_raw
        .into_iter()
        .map(|(key, name, color, tok, note)| {
            let share = (tok as f64) / denom;
            BreakdownBucket {
                key: key.to_string(),
                name: name.to_string(),
                color: color.to_string(),
                tokens: tok,
                cost_usd: (cost_sum * share * 100.0).round() / 100.0,
                share: (share * 1000.0).round() / 1000.0,
                note: note.to_string(),
            }
        })
        .collect();

    let recent_requests: Vec<UsageRequestRow> = filtered
        .iter()
        .rev()
        .take(MAX_RECENT_REQUESTS)
        .map(|ev| {
            let prompt = event_prompt_tokens(ev);
            let rate = if prompt > 0 { ((ev.cache_read as f64) * 1000.0 / (prompt as f64)).round() / 10.0 } else { 0.0 };
            let mut flags = Vec::new();
            if ev.cache_drop { flags.push("cache_drop".to_string()); }
            if ev.compacted { flags.push("compacted".to_string()); }
            if ev.tps.is_some_and(|t| t < 35.0) { flags.push("slow".to_string()); }
            UsageRequestRow {
                id: ev.id.clone(),
                timestamp_ms: ev.timestamp_ms,
                time_label: local_time_str(ev.timestamp_ms),
                date: local_date_str(ev.timestamp_ms),
                platform: ev.platform.clone(),
                source: ev.source.clone(),
                model: ev.model.clone(),
                project: ev.project_name.clone(),
                project_path: ev.project_path.clone(),
                session: ev.session_title.clone(),
                input: ev.input,
                cache_read: ev.cache_read,
                cache_write: ev.cache_write,
                output: ev.output,
                reasoning: ev.reasoning,
                cache_rate: rate,
                ttft_ms: ev.ttft_ms,
                tps: ev.tps,
                duration_ms: ev.duration_ms,
                cost_usd: ev.cost_usd,
                saved_usd: ev.saved_usd,
                flags,
                note: ev.note.clone(),
            }
        })
        .collect();

    Ok(UsageAnalyticsReport {
        range: range_norm.to_string(),
        platform: platform_norm.to_string(),
        generated_at: now_ms,
        summary: UsageSummary {
            total_tokens,
            input_tokens: input_sum,
            cache_read_tokens: cache_read_sum,
            cache_write_tokens: cache_write_sum,
            output_tokens: output_sum,
            reasoning_tokens: reasoning_sum,
            requests: filtered.len() as u64,
            cache_rate,
            cache_drops,
            compactions,
            avg_tps,
            p95_tps,
            avg_ttft_ms,
            cost_usd: (cost_sum * 100.0).round() / 100.0,
            saved_usd: (saved_sum * 100.0).round() / 100.0,
            streak_days,
            active_projects: projects.len(),
            active_models: models.len(),
            today_tokens,
            today_cost_usd: (today_cost * 100.0).round() / 100.0,
            today_saved_usd: (today_saved * 100.0).round() / 100.0,
            today_cache_rate: if today_prompt > 0 { ((today_cache_read as f64) * 1000.0 / (today_prompt as f64)).round() / 10.0 } else { 0.0 },
            today_avg_tps: (today_tps_cnt > 0).then_some(((today_tps_sum / (today_tps_cnt as f64)) * 10.0).round() / 10.0),
        },
        daily,
        heatmap,
        platforms,
        models,
        projects,
        breakdown,
        recent_requests,
    })
}
