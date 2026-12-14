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

include!("parsers.rs");

#[cfg(test)]
mod tests;
