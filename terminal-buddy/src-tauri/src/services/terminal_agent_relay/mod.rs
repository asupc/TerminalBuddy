//! 终端 Agent 会话接力（relay）：把桌面/服务端终端里正在运行的 Claude / Codex
//! 会话镜像成只读聊天气泡，并提供受限的多行回复注入（括号粘贴，整段插入后回车提交）。
//!
//! 设计依据：docs/specs/2026-11-01--terminal-agent-chat-relay.md。要点：
//! - 只读转录文件、只写 PTY 输入；不碰 SQLite、不碰 settings.json；
//! - 发现链固定为：可见终端 → PID → `terminal_task_service::summaries`（补写 transcript）
//!   → `session_bindings()`，顺序不能反，且不受 `showTaskSummary` 开关控制；
//! - 镜像同步不假定解析器 seq 稳定：完整消息比较 + revision 代次，任何旧消息变化、
//!   Codex 去重重排都发完整尾页（rotated），不做原地 patch；
//! - 回复七闸门 + 每终端串行临界区 + requestId 幂等，PTY 写失败结果未知、不自动重试；
//! - 订阅是带身份与唯一 subscriptionId 的租约，watcher 全终端唯一，零租约 30 秒后停止。

use crate::commands::TerminalService;
use crate::models::session_history::SessionReplayMessage;
use crate::models::{TerminalAction, TerminalActor};
use crate::runtime::{AppHandle, Emitter, Manager};
use crate::services::claude_session_registry_service::AgentSessionRecord;
use crate::services::terminal_task_service::{self, TerminalTaskSummary};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// ───────────────────────── 首版常量（集中定义，客户端不硬编码） ─────────────────────────

/// watcher 轮询周期。
const WATCH_TICK: Duration = Duration::from_secs(1);
/// 最后一个租约释放后 watcher 的停留窗口。
const WATCHER_LINGER: Duration = Duration::from_secs(30);
/// 完整进程扫描（/proc + 目录定位）结果的 TTL；watcher tick 与各调用方共用。
const SCAN_CACHE_TTL: Duration = Duration::from_secs(2);
/// 定位转录失败（找不到文件）的负缓存 TTL。
const LOCATE_NEGATIVE_TTL: Duration = Duration::from_secs(2);
/// hook 上报 running 之后，jsonl 尚未落盘的起始宽限期：UserPromptSubmit 先于文件写入，
/// 宽限期内找不到转录仍按空镜像处理，避免新会话首帧闪一下「读取失败」。
const TRANSCRIPT_START_GRACE_MS: i64 = 10_000;
/// 无 Hook 上报时按转录尾条推断出的 `running` 的最长可信时长。
/// 超过它说明这条「运行中」不会再有进展（Agent 崩溃 / 被杀 / 服务端重启后
/// 转录永久停在用户消息），必须改判为 failed，否则手机端会一直显示「思考中」。
///
/// 取值要显著大于单个工具调用的正常耗时（长构建、全量测试、大仓库检索都可能
/// 连续几十分钟不写正文），同时又要短到用户不必等太久就能看到明确结论。
const INFERRED_RUNNING_MAX_AGE_MS: i64 = 45 * 60 * 1000;
/// 镜像缓存条目无人访问后的清理时间。
const MIRROR_IDLE_EVICT: Duration = Duration::from_secs(30 * 60);
/// 超过该大小的转录直接判定 `transcript_too_large`，不做大字符串分配。
const FILE_TOO_LARGE_BYTES: u64 = 128 * 1024 * 1024;
/// 完整解析超过该体量（或消息条数超限）时只保留尾部窗口。
const TRUNCATE_PARSE_BYTES: usize = 32 * 1024 * 1024;
/// 触发尾部截断保留的最大完整解析消息数。
const MAX_PARSE_MESSAGES: usize = 5000;
/// 截断后保留的尾部窗口大小。
const RETAIN_TAIL: usize = 500;
/// 消息页缺省条数。
pub const DEFAULT_PAGE_LIMIT: usize = 200;
/// 消息页上限。
pub const MAX_PAGE_LIMIT: usize = 500;
/// afterSeq 的最小值（无消息时的游标哨兵）。
pub const MIN_AFTER_SEQ: i64 = -1;
/// 单次 append 推送的消息上限，超过则改发完整 mirror 快照。
const MAX_APPEND_MESSAGES: usize = 200;
/// 回复文本的最大 Unicode 字符数。
const REPLY_MAX_CHARS: usize = 2000;
/// 同终端两次成功回复的最小间隔。
const REPLY_COOLDOWN: Duration = Duration::from_secs(3);
/// 正文写入 PTY 不等于 TUI 已处理完粘贴。给输入缓冲留出余量，尤其是
/// 必须用普通文本写入的兼容路径；过早的回车会被当成粘贴中的换行。
const REPLY_SUBMIT_DELAY: Duration = Duration::from_millis(500);
/// 写入失败（结果未知）标记的保留时间，用于诊断与防重复试探。
const REPLY_FAILURE_TTL: Duration = Duration::from_secs(30);
/// requestId 幂等记录 TTL。
const REQUEST_ID_TTL: Duration = Duration::from_secs(5 * 60);
/// requestId 幂等记录条数上限。
const REQUEST_ID_CAP: usize = 500;
/// 阶段表保留时长。
const PHASE_RETAIN: Duration = Duration::from_secs(24 * 60 * 60);
/// 阶段表条数上限（按最近使用淘汰）。
const PHASE_CAP: usize = 500;
/// idle / completed / failed 阶段允许回复的最大龄期（毫秒）。
const IDLE_PHASE_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
/// 每终端出站帧队列上限（WS 慢消费者溢出即断开）。
const OUTBOUND_QUEUE: usize = 64;
/// 事件租约（桌面 React / 浏览器事件通道）的续租周期上限，超时未续租即释放。
const LEASE_TTL: Duration = Duration::from_secs(30);

/// 桌面 React / 浏览器事件通道的事件名（watcher 经 `crate::runtime::Emitter` 双通道推送）。
pub const AGENT_UPDATE_EVENT: &str = "terminal-agent-update";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

// ───────────────────────── 对外数据模型（camelCase 序列化） ─────────────────────────

/// 镜像可用性。`reason` 是服务端定义的机器码（transcript_unreadable / transcript_too_large），
/// 客户端据此显示引导文案。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MirrorStatus {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// 列表 / 首帧 / 状态更新共用的会话元数据。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAgentSession {
    pub terminal_id: String,
    pub profile_name: String,
    pub terminal_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    pub provider: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// attention / running / idle / completed / failed / ended / unknown
    /// （unknown 仅作为兜底：阶段表无记录时按镜像推断为 running / idle）
    pub phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_decision_id: Option<String>,
    pub pending_decision_count: usize,
    pub can_reply: bool,
    /// 不可回复时可直接显示的中文原因；可回复为 None。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_blocked_reason: Option<String>,
    /// 镜像重建代次（进程内单调递增；客户端只比较是否相等）。
    pub revision: u64,
    pub mirror: MirrorStatus,
}

/// 消息页：快照与重连补偿共用同一响应。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAgentPage {
    pub session: TerminalAgentSession,
    pub messages: Vec<SessionReplayMessage>,
    /// 本页最后一条的 seq；无消息时为 -1，不是消息条数或 total。
    pub cursor: i64,
    /// 本次完整解析得到的展示消息数（截断前）。
    pub total: i64,
    /// 服务端只保留尾部窗口时为 true。
    pub truncated: bool,
    /// 增量请求是否还有下一页；快照页恒为 false。
    pub has_more: bool,
    pub next_cursor: i64,
    /// 保留窗口中最小 seq；无消息为 None。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oldest_retained_seq: Option<i64>,
    /// true 时客户端必须清空本地并整体采用本页。
    pub reset_required: bool,
}

/// 推送帧：mirror / append / status / rotated / unavailable / error。
/// 用扁平结构而非 enum，让 Android（手动解析）最简单；
/// 所有帧都含 terminalId，判别字段是 `type`。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAgentFrame {
    pub r#type: String,
    pub terminal_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<Box<TerminalAgentSession>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub messages: Option<Vec<SessionReplayMessage>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_more: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oldest_retained_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// 事件通道（terminal-agent-update）附带：本帧发往的仍有效的租约；
    /// WS 直发帧不填。桌面 / 浏览器按自己的 subscriptionId 过滤。
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub subscription_ids: Vec<String>,
}

impl TerminalAgentFrame {
    fn content(kind: &str, terminal_id: &str, session: TerminalAgentSession, core: &TailCore) -> Self {
        Self {
            r#type: kind.to_string(),
            terminal_id: terminal_id.to_string(),
            session: Some(Box::new(session)),
            messages: Some(core.messages.clone()),
            revision: Some(core.revision),
            cursor: Some(core.cursor),
            total: Some(core.total),
            truncated: Some(core.truncated),
            has_more: Some(core.has_more),
            next_cursor: Some(core.next_cursor),
            oldest_retained_seq: core.oldest_retained_seq,
            reason: None,
            code: None,
            message: None,
            subscription_ids: Vec::new(),
        }
    }

    /// 同 revision 纯尾部新增。
    fn append(terminal_id: &str, revision: u64, tail: Vec<SessionReplayMessage>, total: i64, truncated: bool) -> Self {
        let cursor = tail.last().map(|message| message.seq).unwrap_or(-1);
        Self {
            r#type: "append".to_string(),
            terminal_id: terminal_id.to_string(),
            session: None,
            messages: Some(tail),
            revision: Some(revision),
            cursor: Some(cursor),
            total: Some(total),
            truncated: Some(truncated),
            has_more: Some(false),
            next_cursor: Some(cursor),
            oldest_retained_seq: None,
            reason: None,
            code: None,
            message: None,
            subscription_ids: Vec::new(),
        }
    }

    fn status(terminal_id: &str, session: TerminalAgentSession) -> Self {
        Self {
            r#type: "status".to_string(),
            terminal_id: terminal_id.to_string(),
            session: Some(Box::new(session)),
            messages: None,
            revision: None,
            cursor: None,
            total: None,
            truncated: None,
            has_more: None,
            next_cursor: None,
            oldest_retained_seq: None,
            reason: None,
            code: None,
            message: None,
            subscription_ids: Vec::new(),
        }
    }

    fn unavailable(terminal_id: &str, session: TerminalAgentSession) -> Self {
        let reason = session.mirror.reason.clone();
        Self {
            r#type: "unavailable".to_string(),
            terminal_id: terminal_id.to_string(),
            session: Some(Box::new(session)),
            messages: Some(Vec::new()),
            revision: None,
            cursor: None,
            total: None,
            truncated: None,
            has_more: None,
            next_cursor: None,
            oldest_retained_seq: None,
            reason,
            code: None,
            message: None,
            subscription_ids: Vec::new(),
        }
    }

    pub fn error(terminal_id: &str, code: &str, message: &str) -> Self {
        Self {
            r#type: "error".to_string(),
            terminal_id: terminal_id.to_string(),
            session: None,
            messages: None,
            revision: None,
            cursor: None,
            total: None,
            truncated: None,
            has_more: None,
            next_cursor: None,
            oldest_retained_seq: None,
            reason: None,
            code: Some(code.to_string()),
            message: Some(message.to_string()),
            subscription_ids: Vec::new(),
        }
    }
}

/// 回复写入结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyOutcome {
    pub accepted: bool,
    pub duplicated: bool,
    pub phase: String,
    pub at: i64,
}

/// `terminal_agent_subscribe` / WS 握手 `subscribe` 的返回。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeOutcome {
    pub subscription_id: String,
    pub initial_frame: TerminalAgentFrame,
}

/// `terminal_agent_heartbeat` 的单项与返回。
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatLease {
    pub terminal_id: String,
    pub subscription_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatOutcome {
    pub alive: Vec<HeartbeatLease>,
}

// ───────────────────────── 错误模型 ─────────────────────────

/// relay 业务错误：REST 映射为 `ApiError`，不允许把 404 / 403 / 409 / 429 统一降级成 400。
#[derive(Debug, Clone)]
pub enum RelayError {
    BadRequest(String),
    NotFound(String),
    Forbidden(String),
    /// 回复闸门失败（409），可附带 decisionId / replyBlockedReason。
    Conflict {
        message: String,
        decision_id: Option<String>,
        reply_blocked_reason: Option<String>,
    },
    TooManyRequests {
        message: String,
        retry_after_secs: u64,
    },
    Internal(String),
}

impl RelayError {
    /// Tauri 命令侧的机器码。
    pub fn code(&self) -> &'static str {
        match self {
            Self::BadRequest(_) => "bad_request",
            Self::NotFound(_) => "not_found",
            Self::Forbidden(_) => "forbidden",
            Self::Conflict { .. } => "conflict",
            Self::TooManyRequests { .. } => "too_many_requests",
            Self::Internal(_) => "internal",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::BadRequest(message)
            | Self::NotFound(message)
            | Self::Forbidden(message)
            | Self::Internal(message) => message.clone(),
            Self::Conflict { message, .. } | Self::TooManyRequests { message, .. } => message.clone(),
        }
    }

    pub fn decision_id(&self) -> Option<String> {
        match self {
            Self::Conflict { decision_id, .. } => decision_id.clone(),
            _ => None,
        }
    }

    pub fn reply_blocked_reason(&self) -> Option<String> {
        match self {
            Self::Conflict { reply_blocked_reason, .. } => reply_blocked_reason.clone(),
            _ => None,
        }
    }

    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::TooManyRequests { retry_after_secs, .. } => Some(*retry_after_secs),
            _ => None,
        }
    }
}

/// 终端路径参数只允许现有 ID 字符集，非法一律 400，不拼文件路径、不执行 shell。
pub fn valid_terminal_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.chars().all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

fn access_error(error: crate::models::TerminalAccessError) -> RelayError {
    match error {
        crate::models::TerminalAccessError::NotFound => RelayError::NotFound("终端不存在或已关闭".to_string()),
        crate::models::TerminalAccessError::Denied { .. } => {
            RelayError::Forbidden(error.to_string())
        }
    }
}

// ───────────────────────── 纯函数：回复闸门（可单测，不依赖 PTY / AppHandle） ─────────────────────────

/// 文本规则（第 5 条闸门）：trim 后非空、≤2000 个 Unicode 字符、不以 / ! @ # 开头、
/// 除换行（\n，多行草稿）外不含任何控制字符（C0/DEL/Unicode 控制区，覆盖 \r \t \x03 ESC DEL）。
/// 换行由注入层用括号粘贴包住，避免每一行都被当成一次提交。
/// trim 只用于校验，实际注入保留用户原始非控制字符文本。
pub(crate) fn validate_reply_text(text: &str) -> Result<(), String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("回复内容不能为空".to_string());
    }
    if text.chars().count() > REPLY_MAX_CHARS {
        return Err(format!("回复不能超过 {} 个字符", REPLY_MAX_CHARS));
    }
    if let Some(first) = trimmed.chars().next() {
        if matches!(first, '/' | '!' | '@' | '#') {
            return Err("暂不支持斜杠命令与 !、@、# 开头的输入，请回到终端操作".to_string());
        }
    }
    if let Some(control) = text.chars().find(|character| *character != '\n' && character.is_control()) {
        return Err(format!("回复不能包含换行以外的控制字符（如 Tab、Ctrl 组合键，检测到 U+{:04X}）", control as u32));
    }
    Ok(())
}

fn bracketed_paste(text: &str) -> String {
    format!("\x1b[200~{text}\x1b[201~")
}

/// 只构造正文；实际的提交键必须在正文成功写入并停顿后单独发送。
fn reply_payload(text: &str, provider: &str, windows: bool) -> String {
    // Claude 和非 Windows 的 Codex 连单行也显式粘贴，不让 TUI 根据输入速度猜测。
    // 旧版 Windows Codex 的 Win32 输入不保证能识别括号粘贴，保留原有兼容格式。
    let windows_codex = windows && provider == "codex";
    let paste_single_line = provider == "claude" || (provider == "codex" && !windows);
    if !paste_single_line && !text.contains('\n') {
        return text.to_string();
    }
    if windows_codex {
        return bracketed_paste(text);
    }
    // 与 xterm 的粘贴行为一致：粘贴帧内换行用 CR，避免 ConPTY 将 LF 解释成 Ctrl+Enter。
    bracketed_paste(&text.replace('\n', "\r"))
}

/// requestId 必须是 8–64 位 ASCII 字母 / 数字 / `-` / `_`。
pub(crate) fn valid_request_id(request_id: &str) -> bool {
    (8..=64).contains(&request_id.len())
        && request_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

/// 「agent 仍在」判定（第 7 条闸门）。
/// unknown 及未来新增值一律放行：会话出现在列表里即表示发现链（进程扫描）确认了
/// agent 进程仍在该终端里运行——无 Hook 上报（Codex / 手动启动 / 服务重启后）
/// 不再作为禁回理由。idle 的 24 小时闲置判定只在 Hook 上报过真实时间戳时生效；
/// 推断路径（无时间戳）视为此刻存活。
pub(crate) fn phase_allows_reply(phase: &str, phase_at: Option<i64>, now_ms: i64) -> Result<(), String> {
    match phase {
        "running" => Ok(()),
        // attention 由第 3 条闸门单独区分原因，这里兜底拒绝。
        "attention" => Err("Agent 正在等待确认，请先处理待决策问题或打开终端".to_string()),
        "idle" | "completed" | "failed" => {
            let Some(at) = phase_at else { return Ok(()) };
            if now_ms.saturating_sub(at) <= IDLE_PHASE_MAX_AGE_MS {
                Ok(())
            } else {
                Err("会话已闲置超过 24 小时，无法确认 Agent 仍在终端前台，已禁止回复".to_string())
            }
        }
        "ended" => Err("会话已结束，输入会落入 shell；如需继续请使用历史会话恢复".to_string()),
        _ => Ok(()),
    }
}

/// 阶段表无记录时按镜像尾条推断阶段（「绑定存在即进程存活」的同步状态）：
/// 最后一条是用户消息 → running（Agent 正在处理），否则 → idle（等待输入）。
/// phaseAt 取尾条时间戳，缺失时用转录文件 mtime；两者皆无为 None（视为存活）。
/// 推断值不写入阶段表：每次构建元数据时基于最新镜像重算，Hook 恢复上报后自动被真实值取代。
///
/// `running` 必须有时间兜底：Agent 在写完用户消息后崩溃 / 被杀 / 服务端重启，
/// 转录会永久停在「最后一条是 user」，没有兜底就会让手机端一直显示「思考中」，
/// 并且 `phase_allows_reply` 对 running 永远放行，用户还会被误导以为任务仍在推进。
/// 超过 [`INFERRED_RUNNING_MAX_AGE_MS`] 未再产生任何输出时改判为 failed，
/// 让界面显示明确的结束状态而不是无限转圈。
fn inferred_phase(entry: Option<&MirrorEntry>) -> (String, Option<i64>) {
    let Some(entry) = entry.filter(|entry| entry.available) else {
        return ("idle".to_string(), None);
    };
    if let Some(end) = entry.turn_end { return (end.phase().to_string(), Some(end.at())); }
    let last = entry.messages.last();
    let at = last
        .and_then(|message| message.timestamp)
        .or_else(|| entry.file_stamp.map(|(mtime, _)| mtime.duration_since(UNIX_EPOCH).ok().map(|value| value.as_millis() as i64)).flatten());
    if last.is_some_and(|message| message.role == "user") {
        // 有明确时间戳且早已超过阈值：这段「运行中」不可能还在推进，直接判为已失败。
        if at.is_some_and(|at| now_ms().saturating_sub(at) > INFERRED_RUNNING_MAX_AGE_MS) {
            return ("failed".to_string(), at);
        }
        return ("running".to_string(), at);
    }
    ("idle".to_string(), at)
}

/// 列表页的 canReply：复用第 1/2/3/7 条闸门，不检查文本、requestId 与频率。
pub(crate) fn evaluate_can_reply(
    input_allowed: bool,
    denied_message: Option<String>,
    phase: &str,
    phase_at: Option<i64>,
    pending_count: usize,
    now_ms: i64,
) -> (bool, Option<String>) {
    if !input_allowed {
        return (false, denied_message.or_else(|| Some("当前无权向该终端输入".to_string())));
    }
    if pending_count > 0 {
        return (false, Some(format!("有 {pending_count} 项待确认的决策，请先处理后再回复")));
    }
    if let Err(reason) = phase_allows_reply(phase, phase_at, now_ms) {
        return (false, Some(reason));
    }
    (true, None)
}

// ───────────────────────── 纯函数：快照 diff 与分页 ─────────────────────────

/// 镜像基线（diff / 分页的输入视图；生产上由 MirrorEntry 提供，测试可直接构造）。
#[cfg(test)]
#[derive(Debug, Clone, Default)]
pub(crate) struct MirrorBaseline {
    pub messages: Vec<SessionReplayMessage>,
    pub total: i64,
    pub truncated: bool,
}

/// 与旧基线比较的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ContentDiff {
    Unchanged,
    /// 同 revision 纯尾部新增。
    Append,
    /// 同 revision 整页刷新（截断窗口滑动）。
    Mirror,
    /// 旧消息变化 / 重排：revision + 1 全量重建。
    Rotated,
}

/// 完整消息比较 + 追加判定。
/// 任何旧 seq 的完整内容变化、同 seq 重复、旧消息消失、total 变小、Codex 去重重排
/// 都判 Rotated；已截断的基线不再做 append（窗口会滑动）。
#[cfg(test)]
pub(crate) fn diff_content(
    old: &MirrorBaseline,
    new_messages: &[SessionReplayMessage],
    new_total: i64,
    new_truncated: bool,
) -> ContentDiff {
    diff_slice(&old.messages, old.total, old.truncated, new_messages, new_total, new_truncated)
}

pub(crate) fn diff_slice(
    old_messages: &[SessionReplayMessage],
    old_total: i64,
    old_truncated: bool,
    new_messages: &[SessionReplayMessage],
    new_total: i64,
    new_truncated: bool,
) -> ContentDiff {
    // total 变小（Codex 去重把 event 收编等）一定 rotated。
    if new_total < old_total {
        return ContentDiff::Rotated;
    }
    if old_truncated {
        if !new_truncated {
            // 服务端窗口从截断恢复为完整（文件重写变小）：无法验证前缀，全量重建。
            return ContentDiff::Rotated;
        }
        if old_messages == new_messages {
            return ContentDiff::Unchanged;
        }
        // 窗口滑动：同 revision 发完整尾页，客户端整体采用，不伪造 append。
        return ContentDiff::Mirror;
    }
    let old_len = old_messages.len();
    if new_messages.len() >= old_len && old_messages == &new_messages[..old_len] {
        if new_messages.len() == old_len {
            ContentDiff::Unchanged
        } else {
            ContentDiff::Append
        }
    } else {
        ContentDiff::Rotated
    }
}

/// 尾页/增量切片的公共字段。
#[derive(Debug, Clone)]
pub(crate) struct TailCore {
    pub messages: Vec<SessionReplayMessage>,
    pub revision: u64,
    pub cursor: i64,
    pub total: i64,
    pub truncated: bool,
    pub has_more: bool,
    pub next_cursor: i64,
    pub oldest_retained_seq: Option<i64>,
}

impl TailCore {
    /// 当前 revision 的完整尾页（快照 / 重建 / 首帧共用）。
    pub(crate) fn tail_slice(
        source: &[SessionReplayMessage],
        total: i64,
        truncated: bool,
        revision: u64,
        limit: usize,
    ) -> Self {
        let limit = limit.clamp(1, RETAIN_TAIL);
        let start = source.len().saturating_sub(limit);
        let messages = source[start..].to_vec();
        let cursor = messages.last().map(|message| message.seq).unwrap_or(-1);
        Self {
            oldest_retained_seq: source.first().map(|message| message.seq),
            cursor,
            has_more: false,
            next_cursor: cursor,
            messages,
            revision,
            total,
            truncated,
        }
    }

    /// 增量切片：按 seq 升序取最早的 limit 条 seq > after 的消息。
    /// `reset_required` 为 true 时返回完整尾页（调用方置位）。
    #[cfg(test)]
    pub(crate) fn incremental(baseline: &MirrorBaseline, revision: u64, after: i64, limit: usize) -> Self {
        Self::incremental_slice(&baseline.messages, baseline.total, baseline.truncated, revision, after, limit)
    }

    pub(crate) fn incremental_slice(
        source: &[SessionReplayMessage],
        total: i64,
        truncated: bool,
        revision: u64,
        after: i64,
        limit: usize,
    ) -> Self {
        let limit = limit.clamp(1, MAX_PAGE_LIMIT);
        let first = source.partition_point(|message| message.seq <= after);
        let end = (first + limit).min(source.len());
        let messages = source[first..end].to_vec();
        let has_more = end < source.len();
        let cursor = messages.last().map(|message| message.seq).unwrap_or(after.max(-1));
        Self {
            oldest_retained_seq: source.first().map(|message| message.seq),
            messages,
            revision,
            cursor,
            has_more,
            next_cursor: cursor,
            total,
            truncated,
        }
    }
}

/// 判定增量请求是否必须 reset：revision 不同、或截断窗口已越过请求游标。
#[cfg(test)]
pub(crate) fn incremental_requires_reset(
    baseline: &MirrorBaseline,
    revision: u64,
    after_seq: i64,
    request_revision: Option<u64>,
) -> bool {
    incremental_requires_reset_slice(&baseline.messages, baseline.truncated, revision, after_seq, request_revision)
}

pub(crate) fn incremental_requires_reset_slice(
    source: &[SessionReplayMessage],
    truncated: bool,
    revision: u64,
    after_seq: i64,
    request_revision: Option<u64>,
) -> bool {
    if request_revision != Some(revision) {
        return true;
    }
    if truncated {
        if let Some(oldest) = source.first().map(|message| message.seq) {
            return after_seq < oldest;
        }
    }
    false
}

// ───────────────────────── 阶段表（内存态，键 = terminalId + provider + sessionId） ─────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct PhaseKey {
    pub terminal_id: String,
    pub provider: String,
    pub session_id: String,
}

#[derive(Debug, Clone)]
pub(crate) struct PhaseEntry {
    pub phase: String,
    pub occurred_at: i64,
    pub last_seen: Instant,
    /// Stop 已确认仍有真实后台工作时，不用前台回合结束记录提前结算。
    pub background_pending: bool,
    /// Claude 用户提示词的回合标识；工具心跳不能启动或切换用户回合。
    prompt_id: Option<String>,
    /// 最新一次 UserPromptSubmit 的时间，区别于工具心跳的到达时间。
    prompt_started_at: Option<i64>,
}

/// 阶段表：允许每终端多代次留存；至少保留 24 小时、上限 500 条并按最近使用淘汰。
#[derive(Default)]
pub(crate) struct PhaseTable {
    entries: HashMap<PhaseKey, PhaseEntry>,
}

include!("session.rs");
include!("protocol.rs");
include!("watcher.rs");

#[cfg(test)]
mod tests;
