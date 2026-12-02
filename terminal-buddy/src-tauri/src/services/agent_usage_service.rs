//! 终端内运行的 Agent 用量快照（底部状态栏）。
//!
//! 原生聊天会话由 app-server 主动推送 usage；终端里启动的 Claude / Codex 没有这条通道，
//! 只能读 CLI 自己写的 transcript。这里只做只读解析，并把结果按文件 mtime/size 缓存，
//! 供状态栏按终端轮询。
use crate::models::ai_chat::AiTokenUsage;
use crate::services::{
    ai_catalog_service, claude_hook_settings, llm_provider_service,
    terminal_task_service,
};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

#[derive(Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentTelemetry {
    /// 最近一次有效请求的解码速度（tok/s），自动排除 TTFT 与缓冲尾部突发失真。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_tps: Option<f64>,
    /// 本会话有效请求的加权平均解码速度（tok/s）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avg_tps: Option<f64>,
    /// 平均首字响应时间 TTFT（毫秒）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avg_ttft_ms: Option<u64>,
    /// 本会话已完成请求总数（含 CHECKPOINT 压缩请求）。
    pub request_count: u64,
    /// 本会话上下文压缩次数（来自 steps.step_type=23 与上下文显著回落检测）。
    pub compaction_count: u64,
    /// 按官方标准 API 单价估算的会话参考费用（USD）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_cost_usd: Option<f64>,
    /// 按官方标准 API 单价估算的缓存命中节省费用（USD）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_saved_usd: Option<f64>,
    /// 是否刚刚完成上下文压缩、等待下一轮请求上报新上下文占用。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compacted_pending: Option<bool>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAgentUsage {
    pub provider: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub context_used_tokens: Option<u64>,
    pub context_window_tokens: Option<u64>,
    pub total: AiTokenUsage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<AgentTelemetry>,
    pub updated_at: i64,
}

#[derive(Clone, Default)]
struct ParsedUsage {
    model: Option<String>,
    context_used: Option<u64>,
    context_window: Option<u64>,
    total: AiTokenUsage,
    telemetry: Option<AgentTelemetry>,
}

#[derive(Clone, Default)]
struct ClaudeIncremental {
    line_index: usize,
    by_message: HashMap<String, AiTokenUsage>,
    last_main_used: Option<u64>,
    last_main_model: Option<String>,
}

#[derive(Clone, Default)]
struct CodexIncremental {
    model: Option<String>,
    context_used: Option<u64>,
    context_window: Option<u64>,
    total: AiTokenUsage,
    has_totals: bool,
    last_sum: AiTokenUsage,
}

#[derive(Clone, Default)]
struct AntigravityIncremental {
    line_index: usize,
    model: Option<String>,
    context_used: Option<u64>,
    by_step: HashMap<String, AiTokenUsage>,
}

#[derive(Clone)]
enum IncrementalState {
    Claude(ClaudeIncremental),
    Codex(CodexIncremental),
    Antigravity(AntigravityIncremental),
}

impl IncrementalState {
    fn new(provider: &str) -> Self {
        match provider {
            "codex" => Self::Codex(CodexIncremental::default()),
            "antigravity" => Self::Antigravity(AntigravityIncremental::default()),
            _ => Self::Claude(ClaudeIncremental::default()),
        }
    }

    fn feed_line(&mut self, trimmed_line: &str, has_newline: bool) -> bool {
        if !has_newline && trimmed_line.is_empty() {
            return true;
        }
        // `\n` 已落盘的行允许先做廉价子串过滤；末尾无 `\n` 的残行可能是半行写入，
        // 需先尝试解析完整 JSON 才能确认是否推进偏移。
        let parsed_value = if has_newline {
            let matches_prefilter = match self {
                Self::Claude(_) => trimmed_line.contains("\"assistant\""),
                Self::Codex(_) => {
                    trimmed_line.contains("token_count") || trimmed_line.contains("\"model\"")
                }
                Self::Antigravity(_) => trimmed_line.contains("PLANNER_RESPONSE") || trimmed_line.contains("CHECKPOINT"),
            };
            if !matches_prefilter {
                match self {
                    Self::Claude(state) => state.line_index += 1,
                    Self::Antigravity(state) => state.line_index += 1,
                    Self::Codex(_) => {}
                }
                return true;
            }
            let Ok(value) = serde_json::from_str::<Value>(trimmed_line) else {
                match self {
                    Self::Claude(state) => state.line_index += 1,
                    Self::Antigravity(state) => state.line_index += 1,
                    Self::Codex(_) => {}
                }
                return true;
            };
            value
        } else {
            let Ok(value) = serde_json::from_str::<Value>(trimmed_line) else {
                // 半行仍未写完：不推进偏移或行号，等待下一轮补齐换行。
                return false;
            };
            value
        };

        match self {
            Self::Claude(state) => {
                let index = state.line_index;
                state.line_index += 1;
                if parsed_value.get("type").and_then(Value::as_str) != Some("assistant") {
                    return true;
                }
                let Some(message) = parsed_value.get("message") else {
                    return true;
                };
                let usage = message.get("usage").unwrap_or(&Value::Null);
                let fresh = number(usage, "input_tokens");
                let cached = number(usage, "cache_read_input_tokens");
                let created = number(usage, "cache_creation_input_tokens");
                let output = number(usage, "output_tokens");
                if fresh.is_none() && cached.is_none() && created.is_none() && output.is_none() {
                    return true;
                }
                let input = add(add(fresh, cached), created);
                let tokens = AiTokenUsage {
                    input_tokens: input,
                    output_tokens: output,
                    cache_read_input_tokens: cached,
                    cache_creation_input_tokens: created,
                    reasoning_output_tokens: usage
                        .pointer("/output_tokens_details/thinking_tokens")
                        .and_then(Value::as_u64),
                };
                let id = message
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("line-{index}"));
                merge_max(state.by_message.entry(id).or_default(), &tokens);
                if parsed_value.get("isSidechain").and_then(Value::as_bool) != Some(true) {
                    if let Some(model) = message
                        .get("model")
                        .and_then(Value::as_str)
                        .filter(|model| !model.is_empty())
                    {
                        state.last_main_model = Some(model.to_string());
                    }
                    if let Some(used) = input.filter(|used| *used > 0) {
                        state.last_main_used = Some(used);
                    }
                }
                true
            }
            Self::Codex(state) => {
                let payload = parsed_value.get("payload").unwrap_or(&parsed_value);
                let kind = parsed_value.get("type").and_then(Value::as_str).unwrap_or("");
                let payload_kind = payload.get("type").and_then(Value::as_str).unwrap_or("");
                if let Some(model) = payload
                    .get("model")
                    .and_then(Value::as_str)
                    .filter(|model| !model.is_empty())
                {
                    state.model = Some(model.to_string());
                }
                if kind != "event_msg" || payload_kind != "token_count" {
                    return true;
                }
                let info = payload.get("info").unwrap_or(&Value::Null);
                if let Some(total) = info.get("total_token_usage").filter(|value| value.is_object()) {
                    state.has_totals = true;
                    merge_max(
                        &mut state.total,
                        &AiTokenUsage {
                            input_tokens: number(total, "input_tokens"),
                            output_tokens: number(total, "output_tokens"),
                            cache_read_input_tokens: number(total, "cached_input_tokens"),
                            cache_creation_input_tokens: None,
                            reasoning_output_tokens: number(total, "reasoning_output_tokens"),
                        },
                    );
                } else if !state.has_totals {
                    let last = info.get("last_token_usage").unwrap_or(&Value::Null);
                    state.last_sum = plus(
                        &state.last_sum,
                        &AiTokenUsage {
                            input_tokens: number(last, "input_tokens"),
                            output_tokens: number(last, "output_tokens"),
                            ..Default::default()
                        },
                    );
                }
                if let Some(last) = info.get("last_token_usage").filter(|value| value.is_object()) {
                    let used = number(last, "total_tokens")
                        .or_else(|| add(number(last, "input_tokens"), number(last, "output_tokens")));
                    if let Some(used) = used.filter(|used| *used > 0) {
                        state.context_used = Some(used);
                    }
                }
                if let Some(window) = number(info, "model_context_window")
                    .or_else(|| number(info, "modelContextWindow"))
                {
                    if window > 0 {
                        state.context_window = Some(window);
                    }
                }
                true
            }
            Self::Antigravity(state) => {
                let index = state.line_index;
                state.line_index += 1;
                let row_type = parsed_value.get("type").and_then(Value::as_str).unwrap_or("");
                let is_planner = row_type == "PLANNER_RESPONSE";
                let is_checkpoint = row_type == "CHECKPOINT";
                if !is_planner && !is_checkpoint {
                    return true;
                }
                if is_planner {
                    let source = parsed_value.get("source").and_then(Value::as_str).unwrap_or("");
                    if !matches!(source, "" | "MODEL") {
                        return true;
                    }
                }
                // 跳过明确标记为未完成的流式行（如 status: "GENERATING"），防止缺失 step_index 时重复累加。
                if let Some(status) = parsed_value
                    .get("status")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|status| !status.is_empty())
                {
                    if status != "DONE" {
                        return true;
                    }
                }
                if is_planner {
                    if let Some(model) = parsed_value
                        .get("model")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|model| !model.is_empty())
                    {
                        state.model = Some(model.to_string());
                    }
                }
                let fresh = number(&parsed_value, "input_tokens");
                let cached = number(&parsed_value, "cache_read_tokens");
                let created = number(&parsed_value, "cache_creation_input_tokens")
                    .or_else(|| number(&parsed_value, "cache_write_tokens"));
                let output = number(&parsed_value, "output_tokens");
                if fresh.is_none() && cached.is_none() && created.is_none() && output.is_none() {
                    return true;
                }
                let input = add(add(fresh, cached), created);
                let tokens = AiTokenUsage {
                    input_tokens: input,
                    output_tokens: output,
                    cache_read_input_tokens: cached,
                    cache_creation_input_tokens: created,
                    reasoning_output_tokens: None,
                };
                let prefix = if is_checkpoint { "checkpoint" } else { "step" };
                let key = parsed_value
                    .get("step_index")
                    .and_then(Value::as_u64)
                    .map(|step| format!("{prefix}-{step}"))
                    .unwrap_or_else(|| format!("line-{index}"));
                merge_max(state.by_step.entry(key).or_default(), &tokens);
                if is_planner {
                    if let Some(used) = input.filter(|used| *used > 0) {
                        state.context_used = Some(used);
                    }
                }
                true
            }
        }
    }

    fn finalize(&self) -> ParsedUsage {
        match self {
            Self::Claude(state) => {
                let mut result = ParsedUsage {
                    model: state.last_main_model.clone(),
                    context_used: state.last_main_used,
                    context_window: None,
                    total: AiTokenUsage::default(),
                    telemetry: None,
                };
                for tokens in state.by_message.values() {
                    result.total = plus(&result.total, tokens);
                }
                result
            }
            Self::Codex(state) => ParsedUsage {
                model: state.model.clone(),
                context_used: state.context_used,
                context_window: state.context_window,
                total: if state.has_totals {
                    state.total.clone()
                } else {
                    state.last_sum.clone()
                },
                telemetry: None,
            },
            Self::Antigravity(state) => {
                let mut result = ParsedUsage {
                    model: state.model.clone(),
                    context_used: state.context_used,
                    context_window: None,
                    total: AiTokenUsage::default(),
                    telemetry: None,
                };
                for tokens in state.by_step.values() {
                    result.total = plus(&result.total, tokens);
                }
                result
            }
        }
    }
}

#[derive(Clone)]
struct CachedParse {
    provider: String,
    mtime: u64,
    size: u64,
    parsed_offset: u64,
    state: IncrementalState,
    parsed: ParsedUsage,
}

fn cache() -> &'static Mutex<HashMap<PathBuf, CachedParse>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedParse>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn number(value: &Value, key: &str) -> Option<u64> {
    value.get(key).and_then(|raw| {
        raw.as_u64()
            .or_else(|| raw.as_str()?.trim().parse::<u64>().ok())
    })
}

fn add(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (None, None) => None,
        _ => Some(a.unwrap_or(0).saturating_add(b.unwrap_or(0))),
    }
}

fn max(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.max(b)),
        _ => a.or(b),
    }
}

fn plus(a: &AiTokenUsage, b: &AiTokenUsage) -> AiTokenUsage {
    AiTokenUsage {
        input_tokens: add(a.input_tokens, b.input_tokens),
        output_tokens: add(a.output_tokens, b.output_tokens),
        cache_read_input_tokens: add(a.cache_read_input_tokens, b.cache_read_input_tokens),
        cache_creation_input_tokens: add(a.cache_creation_input_tokens, b.cache_creation_input_tokens),
        reasoning_output_tokens: add(a.reasoning_output_tokens, b.reasoning_output_tokens),
    }
}

/// 同一 API 消息可能被 transcript 重复写入（流式落盘 / 重放）：
/// 同一字段取高水位，不能按行累加。
fn merge_max(target: &mut AiTokenUsage, source: &AiTokenUsage) {
    target.input_tokens = max(target.input_tokens, source.input_tokens);
    target.output_tokens = max(target.output_tokens, source.output_tokens);
    target.cache_read_input_tokens = max(target.cache_read_input_tokens, source.cache_read_input_tokens);
    target.cache_creation_input_tokens = max(target.cache_creation_input_tokens, source.cache_creation_input_tokens);
    target.reasoning_output_tokens = max(target.reasoning_output_tokens, source.reasoning_output_tokens);
}

#[cfg(test)]
fn parse_with_state(provider: &str, content: &str) -> ParsedUsage {
    let mut state = IncrementalState::new(provider);
    for raw in content.split_inclusive('\n') {
        let has_newline = raw.ends_with('\n');
        let trimmed = raw.trim_end_matches(['\r', '\n']);
        state.feed_line(trimmed, has_newline);
    }
    state.finalize()
}

/// Claude transcript：assistant 行既有正文也有 usage。上下文按主线程最后一条
/// 消息的输入量（含缓存读写）计算，累计量覆盖主线程与子代理的全部 API 调用。
#[cfg(test)]
fn parse_claude(content: &str) -> ParsedUsage {
    parse_with_state("claude", content)
}

/// Codex rollout：`token_count` 的 `total_token_usage` 是累计快照（取高水位），
/// `last_token_usage` 是本轮用量，可估算当前上下文占用；`model_context_window`
/// 由 CLI 直接给出。
#[cfg(test)]
fn parse_codex(content: &str) -> ParsedUsage {
    parse_with_state("codex", content)
}

/// Antigravity CLI transcript：`PLANNER_RESPONSE` 行中的 `input_tokens` 为未缓存输入，
/// `cache_read_tokens` 为缓存命中输入；两者之和才是该步总输入与上下文占用。
#[cfg(test)]
fn parse_antigravity(content: &str) -> ParsedUsage {
    parse_with_state("antigravity", content)
}

fn file_stamp(path: &Path) -> Option<(u64, u64)> {
    let metadata = fs::metadata(path).ok()?;
    let mtime = metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as u64;
    Some((mtime, metadata.len()))
}

fn parse_file(path: &Path, provider: &str) -> Result<ParsedUsage, String> {
    let (mtime, size) = file_stamp(path)
        .ok_or_else(|| format!("读取会话文件信息失败：{}", path.display()))?;
    let mut resume_from: Option<(u64, IncrementalState)> = None;
    if let Ok(map) = cache().lock() {
        if let Some(cached) = map.get(path) {
            if cached.provider == provider && cached.mtime == mtime && cached.size == size {
                return Ok(cached.parsed.clone());
            }
            if cached.provider == provider && size > cached.size && cached.parsed_offset <= size {
                resume_from = Some((cached.parsed_offset, cached.state.clone()));
            }
        }
    }

    let (mut offset, mut state) =
        resume_from.unwrap_or_else(|| (0, IncrementalState::new(provider)));
    let mut file = File::open(path).map_err(|error| format!("读取会话文件失败：{}", error))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("定位会话文件失败：{}", error))?;
    let mut reader = BufReader::new(file);
    let mut raw_line = String::new();
    loop {
        raw_line.clear();
        let bytes = reader
            .read_line(&mut raw_line)
            .map_err(|error| format!("读取会话文件失败：{}", error))?;
        if bytes == 0 {
            break;
        }
        let has_newline = raw_line.ends_with('\n');
        let trimmed = raw_line.trim_end_matches(['\r', '\n']);
        if state.feed_line(trimmed, has_newline) {
            offset += bytes as u64;
        } else {
            break;
        }
    }
    let parsed = state.finalize();
    if let Ok(mut map) = cache().lock() {
        // 会话数量有限；超过上限时整体清空，避免长期运行后无界增长。
        if map.len() > 32 {
            map.clear();
        }
        map.insert(
            path.to_path_buf(),
            CachedParse {
                provider: provider.to_string(),
                mtime,
                size,
                parsed_offset: offset,
                state,
                parsed: parsed.clone(),
            },
        );
    }
    Ok(parsed)
}


// ── Antigravity 对话库解析（gen_metadata + steps CHECKPOINT）─────────
// 字段映射参考 Antigravity 2.31+ Protobuf 描述符与 WhiteBr1ck/agy-powertools：
//   gen_metadata.data:
//     field 1 (chat):
//       field 3  = model_enum
//       field 4  = usage (input=2, output=3, cache_write=4, cache_read=5, thinking=9, response=10, response_id=11)
//       field 9  = start -> field 10 (context_window_metadata: used_tokens=1, max_tokens=4)
//       field 11 = ttft (Duration: seconds=1, nanos=2)
//       field 12 = streaming (Duration: seconds=1, nanos=2)
//       field 19 = model_config_id, field 21 = display_name
//       field 20 = repeated key/value (key="request_id" -> value=request_id)
//     field 2 = step_indices (varint 或 packed varints)
//     field 4 = execution_id
//   steps (step_type = 23 CHECKPOINT):
//     metadata field 9 (或 field 28 -> field 2) 记录压缩 LLM 调用的 Token 用量；
//     step_payload field 30 -> field 5 非空（或 status = 5 CLEARED）代表一次上下文压缩。

#[derive(Clone)]
struct CachedGenDb {
    db_stamp: (u64, u64),
    wal_stamp: Option<(u64, u64)>,
    parsed: ParsedUsage,
}

fn gen_db_cache() -> &'static Mutex<HashMap<PathBuf, CachedGenDb>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedGenDb>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

enum PbField<'a> {
    Num(u64),
    Bytes(&'a [u8]),
}

fn pb_read_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut value: u64 = 0;
    let mut shift: u32 = 0;
    for _ in 0..10 {
        let &byte = buf.get(*pos)?;
        *pos += 1;
        if shift == 63 && byte > 1 {
            return None;
        }
        value |= ((byte & 0x7f) as u64) << shift;
        if (byte & 0x80) == 0 {
            return Some(value);
        }
        if shift == 63 {
            return None;
        }
        shift += 7;
    }
    None
}

fn pb_fields<'a>(buf: &'a [u8], wanted: u64) -> Vec<PbField<'a>> {
    let mut pos = 0usize;
    let mut out = Vec::new();
    while pos < buf.len() {
        let key = match pb_read_varint(buf, &mut pos) {
            Some(v) => v,
            None => break,
        };
        let field_no = key >> 3;
        if field_no == 0 {
            break;
        }
        let field = match key & 7 {
            0 => match pb_read_varint(buf, &mut pos) {
                Some(v) => PbField::Num(v),
                None => break,
            },
            2 => {
                let len = match pb_read_varint(buf, &mut pos) {
                    Some(n) => n as usize,
                    None => break,
                };
                let end = match pos.checked_add(len) {
                    Some(e) if e <= buf.len() => e,
                    _ => break,
                };
                let slice = &buf[pos..end];
                pos = end;
                PbField::Bytes(slice)
            }
            1 => {
                let end = match pos.checked_add(8) {
                    Some(e) if e <= buf.len() => e,
                    _ => break,
                };
                pos = end;
                PbField::Num(0)
            }
            5 => {
                let end = match pos.checked_add(4) {
                    Some(e) if e <= buf.len() => e,
                    _ => break,
                };
                pos = end;
                PbField::Num(0)
            }
            _ => break,
        };
        if field_no == wanted {
            out.push(field);
        }
    }
    out
}

fn pb_field<'a>(buf: &'a [u8], wanted: u64) -> Option<PbField<'a>> {
    pb_fields(buf, wanted).into_iter().last()
}

fn pb_bytes<'a>(buf: &'a [u8], field_no: u64) -> Option<&'a [u8]> {
    match pb_field(buf, field_no)? {
        PbField::Bytes(bytes) => Some(bytes),
        PbField::Num(_) => None,
    }
}

fn pb_num(buf: &[u8], field_no: u64) -> u64 {
    match pb_field(buf, field_no) {
        Some(PbField::Num(n)) => n,
        _ => 0,
    }
}

fn pb_str(buf: &[u8], field_no: u64) -> Option<String> {
    let bytes = pb_bytes(buf, field_no)?;
    if bytes.is_empty() {
        return None;
    }
    std::str::from_utf8(bytes)
        .ok()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn pb_duration_ms(buf: &[u8], field_no: u64) -> Option<f64> {
    let dur = pb_bytes(buf, field_no)?;
    let secs = pb_num(dur, 1);
    let nanos = pb_num(dur, 2);
    if nanos >= 1_000_000_000 {
        return None;
    }
    let ms = (secs as f64) * 1000.0 + (nanos as f64) / 1_000_000.0;
    (ms.is_finite() && ms >= 0.0).then_some(ms)
}

fn pb_step_indices(buf: &[u8], field_no: u64) -> Vec<u64> {
    let mut indices = Vec::new();
    for field in pb_fields(buf, field_no) {
        match field {
            PbField::Num(n) => indices.push(n),
            PbField::Bytes(packed) => {
                let mut pos = 0usize;
                while pos < packed.len() {
                    if let Some(n) = pb_read_varint(packed, &mut pos) {
                        indices.push(n);
                    } else {
                        break;
                    }
                }
            }
        }
    }
    indices
}

fn pb_kv_lookup(buf: &[u8], field_no: u64, wanted_key: &str) -> Option<String> {
    for field in pb_fields(buf, field_no) {
        if let PbField::Bytes(entry) = field {
            if pb_str(entry, 1).as_deref() == Some(wanted_key) {
                if let Some(val) = pb_str(entry, 2) {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn known_antigravity_model_name(model_enum: u64) -> Option<&'static str> {
    match model_enum {
        342 => Some("GPT-OSS 120B (Medium)"),
        1016 => Some("Gemini 3.1 Pro (High)"),
        1026 => Some("Claude Opus 4.6 (Thinking)"),
        1035 => Some("Claude Sonnet 4.6 (Thinking)"),
        1071 => Some("Gemini 3.6 Flash (High)"),
        1132 => Some("Gemini 3.5 Flash (High)"),
        1298 => Some("Gemini 3.7 Flash"),
        1318 | 1320 => Some("Gemini 3.8 Flash"),
        1319 => Some("Gemini 3.8 Flash (Medium)"),
        1401 => Some("Claude Opus 5.5 (Medium)"),
        1402 => Some("Claude Opus 5.5 (High)"),
        1417 => Some("Gemini 4 Argon (High)"),
        1418 => Some("Gemini 4 Argon (Medium)"),
        1419 => Some("Gemini 4 Argon (Low)"),
        1427 => Some("Gemini 4 Carbon (High)"),
        1437 => Some("Gemini 4 Carbon (Medium)"),
        1525 | 1530 => Some("Gemini 4 Hydrogen (High)"),
        1526 => Some("Gemini 4 Hydrogen (Medium)"),
        1528 => Some("Gemini 4 Hydrogen (XHigh)"),
        1532 => Some("Gemini 4 Neon (High)"),
        1533 => Some("Gemini 4 Neon (Medium)"),
        1535 => Some("Gemini 4 Neon (XHigh)"),
        1537 => Some("Orchestrator (Neon)"),
        1668 => Some("Orchestrator (Argon)"),
        1669 => Some("Gemini 4 Hydrogen (Orchestrator)"),
        _ => None,
    }
}

struct DecodedGeneration {
    dedup_id: Option<String>,
    request_id: Option<String>,
    step_indices: Vec<u64>,
    model_name: Option<String>,
    fresh_input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
    tokens: AiTokenUsage,
    context_used_meta: Option<u64>,
    context_max_meta: Option<u64>,
    ttft_ms: Option<f64>,
    streaming_ms: Option<f64>,
}

fn decode_antigravity_generation(data: &[u8]) -> Option<DecodedGeneration> {
    let chat = pb_bytes(data, 1)?;
    let usage = pb_bytes(chat, 4)?;
    let fresh = pb_num(usage, 2);
    let thinking = pb_num(usage, 9);
    let response_out = pb_num(usage, 10);
    let raw_output = pb_num(usage, 3);
    let output = if raw_output > 0 {
        raw_output
    } else {
        thinking.saturating_add(response_out)
    };
    let cache_write = pb_num(usage, 4);
    let cache_read = pb_num(usage, 5);
    if fresh == 0 && output == 0 && cache_write == 0 && cache_read == 0 {
        return None;
    }

    let total_input = fresh.saturating_add(cache_read).saturating_add(cache_write);
    let request_id = pb_kv_lookup(chat, 20, "request_id");
    let dedup_id = request_id
        .clone()
        .or_else(|| pb_str(usage, 11))
        .or_else(|| pb_str(data, 4));
    let model_enum = pb_num(chat, 3);
    let model_name = pb_str(chat, 21)
        .or_else(|| pb_str(chat, 19))
        .or_else(|| known_antigravity_model_name(model_enum).map(str::to_string));

    let (context_used_meta, context_max_meta) = pb_bytes(chat, 9)
        .and_then(|start| pb_bytes(start, 10))
        .map(|ctx| {
            let max_t = pb_num(ctx, 4);
            let used_t = pb_num(ctx, 1);
            (
                (used_t > 0).then_some(used_t),
                (max_t > 0).then_some(max_t),
            )
        })
        .unwrap_or((None, None));

    let ttft_ms = pb_duration_ms(chat, 11);
    let streaming_ms = pb_duration_ms(chat, 12);
    let step_indices = pb_step_indices(data, 2);

    let tokens = AiTokenUsage {
        input_tokens: Some(total_input),
        output_tokens: Some(output),
        cache_read_input_tokens: Some(cache_read),
        cache_creation_input_tokens: (cache_write > 0).then_some(cache_write),
        reasoning_output_tokens: (thinking > 0).then_some(thinking),
    };

    Some(DecodedGeneration {
        dedup_id,
        request_id,
        step_indices,
        model_name,
        fresh_input: fresh,
        cache_read,
        cache_write,
        output,
        tokens,
        context_used_meta,
        context_max_meta,
        ttft_ms,
        streaming_ms,
    })
}

#[cfg(test)]
fn parse_antigravity_gen_metadata_blob(data: &[u8]) -> Option<(Option<String>, AiTokenUsage)> {
    let gen = decode_antigravity_generation(data)?;
    Some((gen.dedup_id, gen.tokens))
}

/// 识别流式解码速度，排除 TTFT 与缓冲尾部突发（buffered tail flush）导致的虚假极速。
fn resolve_request_speed(output_tokens: u64, ttft_ms: Option<f64>, streaming_ms: Option<f64>) -> Option<(f64, f64)> {
    if output_tokens == 0 {
        return None;
    }
    let full_duration_ms = match (ttft_ms, streaming_ms) {
        (Some(t), Some(s)) if t + s > 0.0 => Some(t + s),
        (None, Some(s)) if s > 0.0 => Some(s),
        _ => None,
    };
    let is_buffered_tail = match (streaming_ms, full_duration_ms) {
        (Some(s), Some(d)) if d > 0.0 => s < 1500.0 && (s / d) < 0.06 && output_tokens >= 500,
        _ => false,
    };
    let is_streamed = streaming_ms.map_or(false, |s| s >= 500.0) && output_tokens >= 20 && !is_buffered_tail;
    let tps_duration_ms = if is_streamed { streaming_ms } else { full_duration_ms }?;
    if tps_duration_ms < 100.0 {
        return None;
    }
    let tps = (output_tokens as f64) * 1000.0 / tps_duration_ms;
    if !(tps > 0.0 && tps < 1500.0) {
        return None;
    }
    Some((tps, tps_duration_ms))
}

struct ModelRate {
    input_per_m: f64,
    cache_read_per_m: f64,
    cache_write_per_m: f64,
    output_per_m: f64,
}

/// 官方标准 API 参考单价（USD / 百万 token，与 agy-powertools pricing.mjs 对齐）。
fn antigravity_model_rate(model_name: Option<&str>) -> Option<ModelRate> {
    let lower = model_name?.trim().to_ascii_lowercase();
    if lower.contains("gemini-4-carbon") || lower.contains("gemini 4 carbon") {
        return Some(ModelRate { input_per_m: 4.0, cache_read_per_m: 0.2, cache_write_per_m: 4.0, output_per_m: 20.0 });
    }
    if lower.contains("gemini-4-argon") || lower.contains("gemini 4 argon") {
        return Some(ModelRate { input_per_m: 4.0, cache_read_per_m: 0.2, cache_write_per_m: 4.0, output_per_m: 20.0 });
    }
    if lower.contains("gemini-4-neon") || lower.contains("gemini 4 neon") || lower.contains("orchestrator (neon)") {
        return Some(ModelRate { input_per_m: 3.0, cache_read_per_m: 0.15, cache_write_per_m: 3.0, output_per_m: 15.0 });
    }
    if lower.contains("gemini-4-hydrogen") || lower.contains("gemini 4 hydrogen") {
        return Some(ModelRate { input_per_m: 1.5, cache_read_per_m: 0.075, cache_write_per_m: 1.5, output_per_m: 7.5 });
    }
    if lower.contains("gemini-3.1-pro") || lower.contains("gemini 3.1 pro") {
        return Some(ModelRate { input_per_m: 2.0, cache_read_per_m: 0.2, cache_write_per_m: 2.0, output_per_m: 12.0 });
    }
    if lower.contains("claude-opus-5-5") || lower.contains("claude opus 5.5") {
        return Some(ModelRate { input_per_m: 4.0, cache_read_per_m: 0.2, cache_write_per_m: 5.0, output_per_m: 20.0 });
    }
    if lower.contains("claude-sonnet-5-5") || lower.contains("claude sonnet 5.5") {
        return Some(ModelRate { input_per_m: 2.0, cache_read_per_m: 0.1, cache_write_per_m: 2.5, output_per_m: 10.0 });
    }
    None
}

fn estimate_turn_cost_usd(
    model_name: Option<&str>,
    fresh_input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
) -> Option<(f64, f64)> {
    let rate = antigravity_model_rate(model_name)?;
    let cost = ((fresh_input as f64) * rate.input_per_m
        + (cache_read as f64) * rate.cache_read_per_m
        + (cache_write as f64) * rate.cache_write_per_m
        + (output as f64) * rate.output_per_m)
        / 1_000_000.0;
    let saved = ((cache_read as f64) * (rate.input_per_m - rate.cache_read_per_m).max(0.0)) / 1_000_000.0;
    if cost.is_finite() && saved.is_finite() {
        Some((cost, saved))
    } else {
        None
    }
}

fn is_compaction_checkpoint(payload: Option<&[u8]>, status: Option<i64>, has_status: bool, has_payload: bool) -> bool {
    if !has_payload {
        return !has_status || matches!(status, Some(3 | 5));
    }
    if let Some(bytes) = payload.filter(|b| !b.is_empty()) {
        if let Some(cp) = pb_bytes(bytes, 30) {
            return pb_str(cp, 5).is_some();
        }
        return has_status && status == Some(5);
    }
    has_status && status == Some(5)
}

fn decode_checkpoint_step_usage(metadata: &[u8]) -> Option<(Option<String>, u64, u64, u64, u64, u64, AiTokenUsage)> {
    let usage9 = pb_bytes(metadata, 9).filter(|u| pb_num(u, 2) > 0 || pb_num(u, 3) > 0 || pb_num(u, 5) > 0);
    let usage = usage9.or_else(|| pb_bytes(metadata, 28).and_then(|m| pb_bytes(m, 2)))?;
    let model_enum = pb_num(usage, 1);
    let fresh = pb_num(usage, 2);
    let thinking = pb_num(usage, 9);
    let response_out = pb_num(usage, 10);
    let raw_output = pb_num(usage, 3);
    let output = if raw_output > 0 { raw_output } else { thinking.saturating_add(response_out) };
    let cache_write = pb_num(usage, 4);
    let cache_read = pb_num(usage, 5);
    if fresh == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    let request_id = pb_str(usage, 7)
        .or_else(|| pb_str(usage, 11))
        .or_else(|| pb_str(metadata, 35));
    let total_input = fresh.saturating_add(cache_read).saturating_add(cache_write);
    let tokens = AiTokenUsage {
        input_tokens: Some(total_input),
        output_tokens: Some(output),
        cache_read_input_tokens: Some(cache_read),
        cache_creation_input_tokens: (cache_write > 0).then_some(cache_write),
        reasoning_output_tokens: (thinking > 0).then_some(thinking),
    };
    Some((request_id, model_enum, fresh, cache_read, cache_write, output, tokens))
}

fn is_uuid_like(value: &str) -> bool {
    value.len() == 36 && value.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// 从 `<root>/brain/<conversation_id>/.system_generated/logs/transcript[_full].jsonl`
/// 推导同账号隔离目录下的 `<root>/conversations/<conversation_id>.db`。
fn derive_antigravity_conversation_db(transcript_path: &Path) -> Option<PathBuf> {
    let mut current = transcript_path.parent()?;
    while let Some(parent) = current.parent() {
        if parent.file_name().and_then(|n| n.to_str()) == Some("brain") {
            let conv_id = current.file_name().and_then(|n| n.to_str())?;
            if is_uuid_like(conv_id) {
                let root = parent.parent()?;
                return Some(root.join("conversations").join(format!("{conv_id}.db")));
            }
            return None;
        }
        current = parent;
    }
    None
}

fn is_wal_database(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut hdr = [0u8; 20];
    file.read_exact(&mut hdr).is_ok() && (hdr[18] == 2 || hdr[19] == 2)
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

fn parse_antigravity_conversation_db(db_path: &Path) -> Option<ParsedUsage> {
    if !db_path.is_file() {
        return None;
    }
    let db_stamp = file_stamp(db_path)?;
    let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
    let wal_stamp = file_stamp(&wal_path);

    if let Ok(map) = gen_db_cache().lock() {
        if let Some(cached) = map.get(db_path) {
            if cached.db_stamp == db_stamp && cached.wal_stamp == wal_stamp {
                return Some(cached.parsed.clone());
            }
        }
    }

    let conn = open_readonly_sqlite(db_path)?;
    let mut stmt = conn
        .prepare("SELECT data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC")
        .ok()?;
    let rows = stmt
        .query_map([], |row| row.get::<_, Vec<u8>>(0))
        .ok()?;

    let mut by_id: HashMap<String, AiTokenUsage> = HashMap::new();
    let mut covered_steps: HashSet<u64> = HashSet::new();
    let mut covered_request_ids: HashSet<String> = HashSet::new();
    let mut latest_model: Option<String> = None;
    let mut latest_context_used: Option<u64> = None;
    let mut latest_context_max: Option<u64> = None;
    let mut latest_gen_max_step: Option<u64> = None;
    let mut prev_landed_used: Option<u64> = None;
    let mut detected_compactions: u64 = 0;

    let mut latest_tps: Option<f64> = None;
    let mut speed_out_sum: f64 = 0.0;
    let mut speed_dur_sum_ms: f64 = 0.0;
    let mut ttft_sum_ms: f64 = 0.0;
    let mut ttft_count: u64 = 0;
    let mut cost_sum_usd: f64 = 0.0;
    let mut saved_sum_usd: f64 = 0.0;
    let mut has_cost = false;
    let mut row_idx: usize = 0;

    for row in rows {
        let Ok(blob) = row else {
            continue;
        };
        if let Some(gen) = decode_antigravity_generation(&blob) {
            let key = gen.dedup_id.clone().unwrap_or_else(|| format!("row-{row_idx}"));
            let is_new = !by_id.contains_key(&key);
            merge_max(by_id.entry(key).or_default(), &gen.tokens);

            for &step_idx in &gen.step_indices {
                covered_steps.insert(step_idx);
            }
            if let Some(req_id) = &gen.request_id {
                covered_request_ids.insert(req_id.clone());
            }

            let provider_in = gen.fresh_input.saturating_add(gen.cache_read).saturating_add(gen.cache_write);
            let is_landed = provider_in > 0 || (gen.context_max_meta.is_some() && !gen.step_indices.is_empty());
            if is_landed {
                if let Some(name) = &gen.model_name {
                    latest_model = Some(name.clone());
                }
                let used = if provider_in > 0 { Some(provider_in) } else { gen.context_used_meta };
                if let Some(u) = used {
                    if let Some(prev) = prev_landed_used {
                        if prev > 0 && (u as f64) < (prev as f64) * 0.72 && prev.saturating_sub(u) > 30_000 {
                            detected_compactions += 1;
                        }
                    }
                    prev_landed_used = Some(u);
                    latest_context_used = Some(u);
                }
                if let Some(max_t) = gen.context_max_meta {
                    if latest_context_used.map_or(true, |u| u <= max_t) {
                        latest_context_max = Some(max_t);
                    }
                }
                if let Some(&max_step) = gen.step_indices.iter().max() {
                    latest_gen_max_step = Some(latest_gen_max_step.map_or(max_step, |old| old.max(max_step)));
                }
            }

            if is_new {
                if let Some((tps, tps_dur_ms)) = resolve_request_speed(gen.output, gen.ttft_ms, gen.streaming_ms) {
                    latest_tps = Some((tps * 10.0).round() / 10.0);
                    speed_out_sum += gen.output as f64;
                    speed_dur_sum_ms += tps_dur_ms;
                }
                if let Some(ttft) = gen.ttft_ms {
                    if gen.output > 0 && ttft < 300_000.0 {
                        ttft_sum_ms += ttft;
                        ttft_count += 1;
                    }
                }
                let rate_model = gen.model_name.as_deref().or(latest_model.as_deref());
                if let Some((cost, saved)) = estimate_turn_cost_usd(
                    rate_model,
                    gen.fresh_input,
                    gen.cache_read,
                    gen.cache_write,
                    gen.output,
                ) {
                    cost_sum_usd += cost;
                    saved_sum_usd += saved;
                    has_cost = true;
                }
            }
        }
        row_idx += 1;
    }

    // 补充扫描 `steps` 表中 `step_type = 23`（CHECKPOINT），补齐压缩次数与压缩 LLM Token 消耗。
    let mut checkpoint_compactions: u64 = 0;
    let mut latest_checkpoint_step: Option<u64> = None;
    let mut checkpoint_request_count: u64 = 0;
    let mut checkpoint_total = AiTokenUsage::default();

    if let Ok(mut col_stmt) = conn.prepare("PRAGMA table_info(steps)") {
        let cols: Vec<String> = col_stmt
            .query_map([], |row| row.get::<_, String>(1))
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .collect();
        let has_step_type = cols.iter().any(|c| c == "step_type");
        let has_status = cols.iter().any(|c| c == "status");
        let has_payload = cols.iter().any(|c| c == "step_payload");
        if has_step_type {
            let query = format!(
                "SELECT idx, {}, metadata, {} FROM steps WHERE step_type = 23 ORDER BY idx ASC",
                if has_status { "status" } else { "NULL" },
                if has_payload { "step_payload" } else { "NULL" }
            );
            if let Ok(mut cp_stmt) = conn.prepare(&query) {
                if let Ok(cp_rows) = cp_stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, Option<Vec<u8>>>(2)?,
                        row.get::<_, Option<Vec<u8>>>(3)?,
                    ))
                }) {
                    for cp in cp_rows.flatten() {
                        let (idx_i64, status, metadata, payload) = cp;
                        if idx_i64 < 0 {
                            continue;
                        }
                        let step_idx = idx_i64 as u64;
                        let is_compaction = is_compaction_checkpoint(
                            payload.as_deref(),
                            status,
                            has_status,
                            has_payload,
                        );
                        if is_compaction {
                            checkpoint_compactions += 1;
                            if !has_status || status == Some(3) {
                                latest_checkpoint_step = Some(step_idx);
                            }
                        }
                        if covered_steps.contains(&step_idx) {
                            continue;
                        }
                        if let Some(meta_bytes) = metadata.as_deref() {
                            if let Some((req_id, model_enum, fresh, cache_read, cache_write, output, tokens)) =
                                decode_checkpoint_step_usage(meta_bytes)
                            {
                                if let Some(ref rid) = req_id {
                                    if covered_request_ids.contains(rid) {
                                        continue;
                                    }
                                    covered_request_ids.insert(rid.clone());
                                }
                                checkpoint_request_count += 1;
                                checkpoint_total = plus(&checkpoint_total, &tokens);
                                let cp_model = known_antigravity_model_name(model_enum)
                                    .or(latest_model.as_deref());
                                if let Some((cost, saved)) = estimate_turn_cost_usd(
                                    cp_model,
                                    fresh,
                                    cache_read,
                                    cache_write,
                                    output,
                                ) {
                                    cost_sum_usd += cost;
                                    saved_sum_usd += saved;
                                    has_cost = true;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if by_id.is_empty() && checkpoint_request_count == 0 {
        return None;
    }

    let mut total = checkpoint_total;
    for tokens in by_id.values() {
        total = plus(&total, tokens);
    }

    let avg_tps = if speed_dur_sum_ms >= 100.0 && speed_out_sum > 0.0 {
        let v = speed_out_sum * 1000.0 / speed_dur_sum_ms;
        (v > 0.0 && v < 1500.0).then_some((v * 10.0).round() / 10.0)
    } else {
        None
    };
    let avg_ttft_ms = (ttft_count > 0).then_some((ttft_sum_ms / (ttft_count as f64)).round() as u64);
    let compaction_count = checkpoint_compactions.max(detected_compactions);
    let compacted_pending = match (latest_checkpoint_step, latest_gen_max_step) {
        (Some(cp_step), Some(gen_step)) if cp_step > gen_step => Some(true),
        _ => None,
    };

    let telemetry = AgentTelemetry {
        latest_tps,
        avg_tps,
        avg_ttft_ms,
        request_count: (by_id.len() as u64).saturating_add(checkpoint_request_count),
        compaction_count,
        estimated_cost_usd: has_cost.then_some((cost_sum_usd * 10_000.0).round() / 10_000.0),
        cache_saved_usd: (has_cost && saved_sum_usd > 0.0)
            .then_some((saved_sum_usd * 10_000.0).round() / 10_000.0),
        compacted_pending,
    };

    let parsed = ParsedUsage {
        model: latest_model,
        context_used: latest_context_used,
        context_window: latest_context_max,
        total,
        telemetry: Some(telemetry),
    };

    if let Ok(mut map) = gen_db_cache().lock() {
        if map.len() > 32 {
            map.clear();
        }
        map.insert(
            db_path.to_path_buf(),
            CachedGenDb {
                db_stamp,
                wal_stamp,
                parsed: parsed.clone(),
            },
        );
    }

    Some(parsed)
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// settings 里的上下文窗口与思考强度；env 优先于文件里的 effortLevel。
fn settings_values(value: &Value) -> (Option<u64>, Option<String>) {
    let env = value.get("env");
    let window = env
        .and_then(|env| env.get("CLAUDE_CODE_MAX_CONTEXT_TOKENS"))
        .and_then(|raw| raw.as_u64().or_else(|| raw.as_str()?.trim().parse().ok()))
        .filter(|window| *window > 0);
    let effort = env
        .and_then(|env| env.get("CLAUDE_CODE_EFFORT_LEVEL"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            value
                .get("effortLevel")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
        })
        .map(str::to_string);
    (window, effort)
}

/// Claude 配置优先级：项目本地 → 项目共享 → 用户级，先命中的值生效。
fn claude_settings(cwd: Option<&str>) -> (Option<u64>, Option<String>) {
    let mut paths = Vec::new();
    if let Some(cwd) = cwd.filter(|cwd| !cwd.trim().is_empty()) {
        paths.push(Path::new(cwd).join(".claude").join("settings.local.json"));
        paths.push(Path::new(cwd).join(".claude").join("settings.json"));
    }
    if let Ok(dir) = claude_hook_settings::resolve_claude_config_dir(None) {
        paths.push(dir.join("settings.json"));
    }
    let mut window = None;
    let mut effort = None;
    for path in paths {
        let Some(value) = read_json(&path) else { continue };
        let (found_window, found_effort) = settings_values(&value);
        window = window.or(found_window);
        effort = effort.or(found_effort);
    }
    (window, effort)
}

/// 供应商目录里的思考强度：终端启动时无法从命令反查供应商，按模型匹配兜底。
fn catalog_effort(provider: &str, model: Option<&str>) -> Option<String> {
    let model = model?;
    let catalog = ai_catalog_service::catalog().ok()?;
    catalog
        .providers
        .iter()
        .filter(|provider_option| provider_option.agent == provider)
        .flat_map(|provider_option| provider_option.models.iter())
        .find(|option| option.id == model && !option.effort.trim().is_empty())
        .map(|option| option.effort.trim().to_string())
}

/// 没有显式配置时，只对能确定的 Claude 模型给出常见窗口；未知模型不猜，
/// 避免把错误的分母显示成占用率。
fn default_claude_window(model: Option<&str>) -> Option<u64> {
    let model = model?.to_ascii_lowercase();
    if model.contains("[1m]") || model.contains("-1m") {
        return Some(1_000_000);
    }
    if ["claude", "opus", "sonnet", "haiku", "fable", "mythos"]
        .iter()
        .any(|key| model.contains(key))
    {
        return Some(200_000);
    }
    None
}

fn antigravity_model_effort_suffix(model: Option<&str>) -> Option<String> {
    let lower = model?.trim().to_ascii_lowercase();
    for (suffix, level) in [
        ("-xhigh", "xhigh"),
        ("-medium", "medium"),
        ("-high", "high"),
        ("-low", "low"),
        ("-max", "max"),
    ] {
        if lower.ends_with(suffix) {
            return Some(level.to_string());
        }
    }
    None
}

fn resolve_antigravity_effort(launch_effort: Option<&str>, model: Option<&str>) -> Option<String> {
    launch_effort
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_ascii_lowercase())
        .or_else(|| antigravity_model_effort_suffix(model))
}

fn default_antigravity_window(model: Option<&str>, context_used: Option<u64>) -> Option<u64> {
    let lower = model?.to_ascii_lowercase();
    if lower.contains("gemini") {
        return Some(1_000_000);
    }
    if ["claude", "opus", "sonnet", "haiku", "fable", "mythos"]
        .iter()
        .any(|key| lower.contains(key))
    {
        if lower.contains("[1m]")
            || lower.contains("-1m")
            || context_used.is_some_and(|used| used > 200_000)
        {
            return Some(1_000_000);
        }
        return Some(200_000);
    }
    None
}

/// 当前选中终端背后的 Agent 用量；终端尚未绑定 Agent 时返回 None。
pub fn usage(terminal_id: &str) -> Result<Option<TerminalAgentUsage>, String> {
    let launch = llm_provider_service::terminal_launch_config(terminal_id);
    let task_hints = terminal_task_service::launch_hints(terminal_id);
    let Some(location) = terminal_task_service::locate_transcript(terminal_id) else {
        // 绑定已经建立、但 transcript 还没落盘（Claude 首轮对话之前 / Codex 或 agy 刚启动）
        // 或暂时找不到文件时，先用启动配置给状态栏一个快照，避免整条 Agent 信息
        // 在会话最初几秒里消失；用量留空，下一轮轮询会补齐。
        let Some(provider) = terminal_task_service::current_binding(terminal_id)
            .map(|(provider, _)| provider)
            .or_else(|| {
                task_hints
                    .as_ref()
                    .and_then(|hints| hints.provider.clone())
                    .filter(|provider| provider == "antigravity")
            })
        else {
            return Ok(None);
        };
        if provider == "antigravity" {
            let model = task_hints.as_ref().and_then(|hints| hints.model.clone());
            let effort = resolve_antigravity_effort(
                task_hints.as_ref().and_then(|hints| hints.effort.as_deref()),
                model.as_deref(),
            );
            let context_window_tokens = default_antigravity_window(model.as_deref(), None);
            return Ok(Some(TerminalAgentUsage {
                provider,
                model,
                effort,
                context_window_tokens,
                updated_at: chrono::Utc::now().timestamp_millis(),
                ..Default::default()
            }));
        }
        return Ok(Some(TerminalAgentUsage {
            provider,
            model: launch.as_ref().and_then(|config| config.model.clone()),
            effort: launch.as_ref().and_then(|config| config.effort.clone()),
            context_window_tokens: launch.as_ref().and_then(|config| config.context_window),
            updated_at: chrono::Utc::now().timestamp_millis(),
            ..Default::default()
        }));
    };
    let mut parsed = parse_file(&location.path, &location.provider)?;
    let is_antigravity = location.provider == "antigravity";
    if is_antigravity {
        // 对话库 `gen_metadata` + `steps(CHECKPOINT)` 包含完整 Token、真实上下文上限、解码速度与 TTFT。
        if let Some(db_path) = derive_antigravity_conversation_db(&location.path) {
            if let Some(db_usage) = parse_antigravity_conversation_db(&db_path) {
                parsed.total = db_usage.total;
                parsed.telemetry = db_usage.telemetry;
                if db_usage.context_window.is_some() {
                    parsed.context_window = db_usage.context_window;
                }
                if parsed.context_used.is_none() {
                    parsed.context_used = db_usage.context_used;
                }
                if parsed.model.is_none() {
                    parsed.model = db_usage.model;
                }
            }
        }
    }
    let is_claude = location.provider == "claude";
    let model = parsed.model.clone().or_else(|| {
        if is_antigravity {
            task_hints.as_ref().and_then(|hints| hints.model.clone())
        } else {
            launch.as_ref().and_then(|config| config.model.clone())
        }
    });
    let (settings_window, settings_effort) = if is_claude {
        claude_settings(terminal_task_service::current_cwd(terminal_id).as_deref())
    } else {
        (None, None)
    };
    let effort = if is_antigravity {
        resolve_antigravity_effort(
            task_hints.as_ref().and_then(|hints| hints.effort.as_deref()),
            model.as_deref(),
        )
    } else {
        launch
            .as_ref()
            .and_then(|config| config.effort.clone())
            .or(settings_effort)
            .or_else(|| catalog_effort(&location.provider, model.as_deref()))
    };
    let context_window = if is_antigravity {
        parsed
            .context_window
            .or_else(|| default_antigravity_window(model.as_deref(), parsed.context_used))
    } else {
        parsed
            .context_window
            .or_else(|| launch.as_ref().and_then(|config| config.context_window))
            .or(settings_window)
            .or_else(|| if is_claude { default_claude_window(model.as_deref()) } else { None })
    };
    Ok(Some(TerminalAgentUsage {
        provider: location.provider,
        model,
        effort,
        context_used_tokens: parsed.context_used,
        context_window_tokens: context_window,
        total: parsed.total,
        telemetry: parsed.telemetry,
        updated_at: chrono::Utc::now().timestamp_millis(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn jsonl(records: Vec<Value>) -> String {
        records.into_iter().map(|record| record.to_string()).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn claude_usage_dedupes_messages_and_keeps_main_thread_context() {
        let content = jsonl(vec![
            json!({"type":"assistant","isSidechain":false,"message":{"id":"a","model":"claude-sonnet-4-5","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":900,"cache_creation_input_tokens":50}}}),
            // 同一消息重复落盘：取高水位而不是累加。
            json!({"type":"assistant","isSidechain":false,"message":{"id":"a","model":"claude-sonnet-4-5","usage":{"input_tokens":100,"output_tokens":12,"cache_read_input_tokens":900,"cache_creation_input_tokens":50}}}),
            json!({"type":"assistant","isSidechain":false,"message":{"id":"b","model":"claude-sonnet-4-5","usage":{"input_tokens":120,"output_tokens":8,"cache_read_input_tokens":1800,"cache_creation_input_tokens":0}}}),
            // 子代理的调用计入累计，但不覆盖主线程上下文与模型。
            json!({"type":"assistant","isSidechain":true,"message":{"id":"c","model":"claude-haiku-4-5","usage":{"input_tokens":30,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}),
        ]);
        let parsed = parse_claude(&content);
        assert_eq!(parsed.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(parsed.context_used, Some(1920));
        assert_eq!(parsed.total.input_tokens, Some(3000));
        assert_eq!(parsed.total.output_tokens, Some(25));
        assert_eq!(parsed.total.cache_read_input_tokens, Some(2700));
        assert_eq!(parsed.total.cache_creation_input_tokens, Some(50));
    }

    #[test]
    fn codex_usage_uses_high_water_totals_and_last_turn_context() {
        let content = jsonl(vec![
            json!({"type":"turn_context","payload":{"model":"gpt-5-codex"}}),
            json!({"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"cached_input_tokens":60,"output_tokens":10},"last_token_usage":{"input_tokens":40,"output_tokens":5,"total_tokens":45},"model_context_window":258400}}}),
            json!({"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":300,"cached_input_tokens":200,"output_tokens":25},"last_token_usage":{"input_tokens":60,"output_tokens":5,"total_tokens":65},"model_context_window":258400}}}),
        ]);
        let parsed = parse_codex(&content);
        assert_eq!(parsed.model.as_deref(), Some("gpt-5-codex"));
        assert_eq!(parsed.context_used, Some(65));
        assert_eq!(parsed.context_window, Some(258400));
        assert_eq!(parsed.total.input_tokens, Some(300));
        assert_eq!(parsed.total.output_tokens, Some(25));
        assert_eq!(parsed.total.cache_read_input_tokens, Some(200));
    }

    #[test]
    fn tracked_terminal_transcript_returns_usage_snapshot() {
        let dir = std::env::temp_dir().join(format!("tb-usage-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("创建临时目录");
        let session_id = uuid::Uuid::new_v4().to_string();
        let path = dir.join(format!("{session_id}.jsonl"));
        fs::write(&path, jsonl(vec![
            json!({"type":"assistant","isSidechain":false,"message":{"id":"a","model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":2,"cache_read_input_tokens":90,"cache_creation_input_tokens":0}}}),
        ])).expect("写入会话文件");
        let terminal_id = format!("usage-test-{}", uuid::Uuid::new_v4());
        terminal_task_service::prepare_launch(&terminal_id, "bash", None, &[], Vec::new());
        terminal_task_service::record_agent_session(
            &terminal_id,
            "claude",
            &session_id,
            Some(&path.to_string_lossy()),
            true,
        );
        let snapshot = usage(&terminal_id).expect("读取用量").expect("应返回快照");
        terminal_task_service::forget_terminal(&terminal_id);
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(snapshot.provider, "claude");
        assert_eq!(snapshot.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(snapshot.context_used_tokens, Some(100));
        assert_eq!(snapshot.total.input_tokens, Some(100));
        assert_eq!(snapshot.total.cache_read_input_tokens, Some(90));
    }

    #[test]
    fn antigravity_usage_sums_fresh_and_cached_and_dedupes_steps() {
        let content = jsonl(vec![
            json!({"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"hi"}),
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-3.1-pro-low","input_tokens":100,"cache_read_tokens":900,"output_tokens":20}),
            // 同一步骤重复写入时按字段取高水位，不能重复累加。
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-3.1-pro-low","input_tokens":100,"cache_read_tokens":900,"output_tokens":25}),
            json!({"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","model":"claude-opus-4-6-thinking","input_tokens":150,"cache_read_tokens":1850,"output_tokens":30}),
        ]);
        let parsed = parse_antigravity(&content);
        assert_eq!(parsed.model.as_deref(), Some("claude-opus-4-6-thinking"));
        assert_eq!(parsed.context_used, Some(2000));
        assert_eq!(parsed.total.input_tokens, Some(3000));
        assert_eq!(parsed.total.output_tokens, Some(55));
        assert_eq!(parsed.total.cache_read_input_tokens, Some(2750));
    }

    #[test]
    fn antigravity_window_and_effort_resolution() {
        assert_eq!(default_antigravity_window(Some("gemini-3.1-pro-high"), None), Some(1_000_000));
        assert_eq!(default_antigravity_window(Some("claude-sonnet-4-6"), Some(50_000)), Some(200_000));
        assert_eq!(default_antigravity_window(Some("claude-opus-4-6-thinking"), Some(250_000)), Some(1_000_000));
        assert_eq!(default_antigravity_window(Some("gpt-oss-120b-medium"), None), None);

        assert_eq!(antigravity_model_effort_suffix(Some("gemini-3.1-pro-high")).as_deref(), Some("high"));
        assert_eq!(antigravity_model_effort_suffix(Some("gpt-oss-120b-medium")).as_deref(), Some("medium"));
        assert_eq!(antigravity_model_effort_suffix(Some("claude-opus-4-6-thinking")), None);

        assert_eq!(
            resolve_antigravity_effort(Some("MAX"), Some("gemini-3.1-pro-low")).as_deref(),
            Some("max")
        );
        assert_eq!(
            resolve_antigravity_effort(None, Some("gemini-3.1-pro-low")).as_deref(),
            Some("low")
        );
        assert_eq!(resolve_antigravity_effort(None, Some("claude-opus-4-6-thinking")), None);
    }

    #[test]
    fn tracked_antigravity_terminal_returns_usage_snapshot() {
        let dir = std::env::temp_dir().join(format!("tb-agy-usage-{}", uuid::Uuid::new_v4()));
        let conv_id = uuid::Uuid::new_v4().to_string();
        let logs_dir = dir.join("brain").join(&conv_id).join(".system_generated").join("logs");
        fs::create_dir_all(&logs_dir).expect("创建临时日志目录");
        fs::write(
            logs_dir.join("transcript_full.jsonl"),
            jsonl(vec![json!({
                "step_index": 1,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "model": "gemini-3.1-pro-high",
                "input_tokens": 15000,
                "cache_read_tokens": 420000,
                "output_tokens": 800
            })]),
        )
        .expect("写入 Antigravity 转录");

        let terminal_id = format!("agy-usage-test-{}", uuid::Uuid::new_v4());
        terminal_task_service::prepare_launch(
            &terminal_id,
            "powershell",
            None,
            &[("ANTIGRAVITY_CLI_HOME".to_string(), dir.to_string_lossy().into_owned())],
            vec![format!(
                "agy --dangerously-skip-permissions --model gemini-3.1-pro-high --effort high --conversation {conv_id}"
            )],
        );
        let snapshot = usage(&terminal_id).expect("读取 Antigravity 用量").expect("应返回快照");
        terminal_task_service::forget_terminal(&terminal_id);
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(snapshot.provider, "antigravity");
        assert_eq!(snapshot.model.as_deref(), Some("gemini-3.1-pro-high"));
        assert_eq!(snapshot.effort.as_deref(), Some("high"));
        assert_eq!(snapshot.context_used_tokens, Some(435_000));
        assert_eq!(snapshot.context_window_tokens, Some(1_000_000));
        assert_eq!(snapshot.total.input_tokens, Some(435_000));
        assert_eq!(snapshot.total.output_tokens, Some(800));
        assert_eq!(snapshot.total.cache_read_input_tokens, Some(420_000));
    }

    #[test]
    fn incremental_parse_file_handles_append_partial_line_and_truncate() {
        let dir = std::env::temp_dir().join(format!("tb-usage-inc-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("创建临时目录");
        let path = dir.join("claude.jsonl");

        let line1 = json!({"type":"assistant","isSidechain":false,"message":{"id":"m1","model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":90,"cache_creation_input_tokens":0}}}).to_string();
        let line2 = json!({"type":"assistant","isSidechain":false,"message":{"id":"m2","model":"claude-sonnet-4-5","usage":{"input_tokens":20,"output_tokens":8,"cache_read_input_tokens":180,"cache_creation_input_tokens":0}}}).to_string();
        let split_at = line2.len() / 2;

        // 写入首行与半行（无换行结尾）：应先统计 line1，保留半行到下一轮。
        fs::write(&path, format!("{line1}\n{}", &line2[..split_at])).unwrap();
        let first = parse_file(&path, "claude").unwrap();
        assert_eq!(first.total.input_tokens, Some(100));
        assert_eq!(first.total.output_tokens, Some(5));

        // 补全第二行（无换行结尾同样完整 JSON），再追加噪声行（确保走过预过滤分支）。
        let noise = json!({"type":"user","message":{"role":"user","content":"ping"}}).to_string();
        fs::write(&path, format!("{line1}\n{line2}\n{noise}\n")).unwrap();
        let appended = parse_file(&path, "claude").unwrap();
        let full = parse_claude(&format!("{line1}\n{line2}\n{noise}\n"));
        assert_eq!(appended.total.input_tokens, full.total.input_tokens);
        assert_eq!(appended.total.output_tokens, full.total.output_tokens);
        assert_eq!(appended.context_used, full.context_used);

        // 文件被截断缩小后应重置解析状态。
        fs::write(&path, format!("{line1}\n")).unwrap();
        let truncated = parse_file(&path, "claude").unwrap();
        assert_eq!(truncated.total.input_tokens, Some(100));
        assert_eq!(truncated.total.output_tokens, Some(5));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn antigravity_usage_includes_checkpoint_and_skips_generating() {
        let content = jsonl(vec![
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"GENERATING","model":"gemini-4-neon-xhigh","input_tokens":50,"cache_read_tokens":500,"output_tokens":5}),
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon-xhigh","input_tokens":100,"cache_read_tokens":900,"output_tokens":20}),
            json!({"step_index":2,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","input_tokens":200,"cache_read_tokens":800,"output_tokens":40}),
        ]);
        let parsed = parse_antigravity(&content);
        assert_eq!(parsed.model.as_deref(), Some("gemini-4-neon-xhigh"));
        // 上下文占用保持主线程 PLANNER_RESPONSE（1000），不被 CHECKPOINT 覆盖。
        assert_eq!(parsed.context_used, Some(1000));
        // 累计总量包含 CHECKPOINT。
        assert_eq!(parsed.total.input_tokens, Some(2000));
        assert_eq!(parsed.total.cache_read_input_tokens, Some(1700));
        assert_eq!(parsed.total.output_tokens, Some(60));
    }

    #[test]
    fn antigravity_gen_metadata_protobuf_parses_all_fields() {
        // 构造一个最小的 protobuf：
        // usage(chat field 4):
        //   field 2 (input_tokens) = 120 (0x10 0x78)
        //   field 3 (output_tokens) = 80 (0x18 0x50)
        //   field 4 (cache_write) = 30 (0x20 0x1e)
        //   field 5 (cache_read) = 1000 (0x28 0xe8 0x07)
        //   field 9 (thinking) = 50 (0x48 0x32)
        //   field 11 (response_id) = "r1" (0x5a 0x02 'r' '1')
        let usage = [0x10u8, 0x78, 0x18, 0x50, 0x20, 0x1e, 0x28, 0xe8, 0x07, 0x48, 0x32, 0x5a, 0x02, b'r', b'1'];
        let mut chat = vec![0x22u8, usage.len() as u8];
        chat.extend_from_slice(&usage);
        let mut root = vec![0x0au8, chat.len() as u8];
        root.extend_from_slice(&chat);

        let (dedup_id, tokens) = parse_antigravity_gen_metadata_blob(&root).expect("应成功解析");
        assert_eq!(dedup_id.as_deref(), Some("r1"));
        assert_eq!(tokens.input_tokens, Some(1150)); // 120 + 1000 + 30
        assert_eq!(tokens.output_tokens, Some(80));
        assert_eq!(tokens.cache_read_input_tokens, Some(1000));
        assert_eq!(tokens.cache_creation_input_tokens, Some(30));
        assert_eq!(tokens.reasoning_output_tokens, Some(50));
    }

    #[test]
    fn derive_antigravity_conversation_db_maps_isolated_profile_path() {
        let conv_id = "12345678-abcd-ef01-2345-6789abcdef01";
        let transcript = PathBuf::from(format!(
            "/data/antigravity-profiles/us/.gemini/antigravity-cli/brain/{conv_id}/.system_generated/logs/transcript_full.jsonl"
        ));
        let expected = PathBuf::from(format!(
            "/data/antigravity-profiles/us/.gemini/antigravity-cli/conversations/{conv_id}.db"
        ));
        assert_eq!(derive_antigravity_conversation_db(&transcript), Some(expected));
    }
}
