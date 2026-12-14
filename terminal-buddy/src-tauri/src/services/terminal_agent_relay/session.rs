impl PhaseTable {
    pub fn note(&mut self, key: PhaseKey, phase: &str, occurred_at: i64) {
        let entry = self.entries.get_mut(&key);
        match entry {
            Some(existing) => {
                existing.phase = phase.to_string();
                existing.occurred_at = occurred_at;
                existing.last_seen = Instant::now();
                if phase != "running" { existing.background_pending = false; }
            }
            None => {
                self.entries.insert(
                    key,
                    PhaseEntry {
                        phase: phase.to_string(),
                        occurred_at,
                        last_seen: Instant::now(),
                        background_pending: false,
                        prompt_id: None,
                        prompt_started_at: None,
                    },
                );
            }
        }
        self.prune();
    }

    /// 回合开始由 UserPromptSubmit 确认；迟到的工具 / 通知不能重新点亮已结算的回合。
    fn note_claude_hook(
        &mut self, key: PhaseKey, event_name: &str, prompt_id: Option<&str>, phase: &str, occurred_at: i64,
    ) -> bool {
        let prompt_id = prompt_id.filter(|id| !id.is_empty());
        let current = self.entries.get(&key);
        let settled = current.is_some_and(|entry| {
            matches!(entry.phase.as_str(), "completed" | "failed" | "ended")
                || (entry.phase == "idle" && entry.prompt_started_at.is_some())
        });
        let new_prompt = event_name == "UserPromptSubmit";
        if event_name != "SessionStart" {
            if !new_prompt {
                if matches!(phase, "running" | "attention") && settled { return false; }
                if current.and_then(|entry| entry.prompt_id.as_deref()).zip(prompt_id)
                    .is_some_and(|(active, incoming)| active != incoming) { return false; }
            } else if current.filter(|entry| entry.prompt_started_at.is_some())
                .and_then(|entry| entry.prompt_id.as_deref()).zip(prompt_id)
                .is_some_and(|(active, incoming)| active == incoming) {
                // 同一提示词的重复提交事件不能改变回合开始时间或覆盖完成状态。
                return false;
            }
        }
        self.note(key.clone(), phase, occurred_at);
        let entry = self.entries.get_mut(&key).expect("刚写入的回合状态必须存在");
        if event_name == "SessionStart" {
            entry.prompt_id = prompt_id.map(str::to_string);
            entry.prompt_started_at = None;
        } else if new_prompt {
            entry.prompt_id = prompt_id.map(str::to_string);
            entry.prompt_started_at = Some(occurred_at);
        } else if entry.prompt_id.is_none() {
            entry.prompt_id = prompt_id.map(str::to_string);
        }
        true
    }

    /// 审批结束等场景：已 ended（或换绑后键不匹配）则不覆盖。
    pub fn note_unless_ended(&mut self, key: &PhaseKey, phase: &str, occurred_at: i64) {
        if self.entries.get(key).is_some_and(|existing| existing.phase == "ended") {
            return;
        }
        self.note(key.clone(), phase, occurred_at);
    }

    pub fn current(&self, terminal_id: &str, provider: &str, session_id: &str) -> Option<(String, i64)> {
        self.entries
            .get(&PhaseKey {
                terminal_id: terminal_id.to_string(),
                provider: provider.to_string(),
                session_id: session_id.to_string(),
            })
            .map(|entry| (entry.phase.clone(), entry.occurred_at))
    }

    /// 只结算早于结束记录的活动回合；用户中断还会解除 attention 和旧后台等待标记。
    fn settle_from_transcript(&mut self, key: &PhaseKey, end: ClaudeTurnEnd) -> bool {
        let Some(entry) = self.entries.get_mut(key) else { return false; };
        let interrupted = matches!(end, ClaudeTurnEnd::Interrupted(_));
        if (entry.phase != "running" && !(interrupted && entry.phase == "attention"))
            || (!interrupted && entry.background_pending)
            || end.at() <= entry.prompt_started_at.unwrap_or(entry.occurred_at) {
            return false;
        }
        entry.phase = end.phase().to_string();
        // 结算依据是用户回合开始时间；广播时间仍须晚于迟到心跳，前端才会接受纠正。
        entry.occurred_at = end.at().max(entry.occurred_at.saturating_add(1));
        entry.background_pending = false;
        entry.last_seen = Instant::now();
        true
    }

    pub fn prune_expired(&mut self) {
        let cutoff = Instant::now() - PHASE_RETAIN;
        self.entries.retain(|_, entry| entry.last_seen >= cutoff);
        if self.entries.len() > PHASE_CAP {
            let mut keys: Vec<PhaseKey> = self.entries.keys().cloned().collect();
            keys.sort_by_key(|key| std::cmp::Reverse(self.entries[key].last_seen));
            for key in keys.into_iter().skip(PHASE_CAP) {
                self.entries.remove(&key);
            }
        }
    }

    fn prune(&mut self) {
        if self.entries.len() > PHASE_CAP * 2 {
            self.prune_expired();
        }
    }

    fn remove_terminal(&mut self, terminal_id: &str) {
        self.entries.retain(|key, _| key.terminal_id != terminal_id);
    }
}

// ───────────────────────── requestId 幂等表 ─────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct RequestKey {
    /// 区分 Pc / Web：同一 requestId 在两侧是不同的幂等域。
    pub actor_web: bool,
    pub terminal_id: String,
    pub request_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LedgerStatus {
    /// 写入成功；TTL 内同键同文本重放返回 duplicated=true。
    Completed,
    /// 写入结果未知；30 秒内同键重放返回同一未知结果，不自动重试。
    Unknown,
}

#[derive(Debug, Clone)]
pub(crate) struct LedgerEntry {
    pub normalized_text: String,
    pub status: LedgerStatus,
    pub at: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LedgerCheck {
    Fresh,
    Duplicated,
    /// 同键不同文本。
    Mismatch,
}

/// requestId 幂等表：TTL 5 分钟、上限 500 条，按插入时间淘汰。
#[derive(Default)]
pub(crate) struct ReplyLedger {
    entries: HashMap<RequestKey, LedgerEntry>,
}

impl ReplyLedger {
    fn is_fresh(entry: &LedgerEntry, now: Instant) -> bool {
        let ttl = match entry.status {
            LedgerStatus::Completed => REQUEST_ID_TTL,
            LedgerStatus::Unknown => REPLY_FAILURE_TTL,
        };
        now.saturating_duration_since(entry.at) < ttl
    }

    pub fn check(&self, key: &RequestKey, normalized_text: &str) -> LedgerCheck {
        let now = Instant::now();
        match self.entries.get(key).filter(|entry| Self::is_fresh(entry, now)) {
            Some(entry) if entry.normalized_text == normalized_text => LedgerCheck::Duplicated,
            Some(_) => LedgerCheck::Mismatch,
            None => LedgerCheck::Fresh,
        }
    }

    pub fn record(&mut self, key: RequestKey, normalized_text: &str, status: LedgerStatus) {
        self.entries.insert(
            key,
            LedgerEntry {
                normalized_text: normalized_text.to_string(),
                status,
                at: Instant::now(),
            },
        );
        self.prune();
    }

    pub fn status_of(&self, key: &RequestKey) -> Option<LedgerStatus> {
        let now = Instant::now();
        self.entries
            .get(key)
            .filter(|entry| Self::is_fresh(entry, now))
            .map(|entry| entry.status)
    }

    fn prune(&mut self) {
        let now = Instant::now();
        self.entries.retain(|_, entry| Self::is_fresh(entry, now));
        if self.entries.len() > REQUEST_ID_CAP {
            let mut keys: Vec<RequestKey> = self.entries.keys().cloned().collect();
            keys.sort_by_key(|key| self.entries[key].at);
            for key in keys.into_iter().take(self.entries.len().saturating_sub(REQUEST_ID_CAP)) {
                self.entries.remove(&key);
            }
        }
    }

    fn remove_terminal(&mut self, terminal_id: &str) {
        self.entries.retain(|key, _| key.terminal_id != terminal_id);
    }
}

// ───────────────────────── 全局状态 ─────────────────────────

/// 镜像缓存条目：`messages` 是当前 revision 的基线（仅在超大阈值下裁剪为尾部窗口）。
#[derive(Clone)]
struct MirrorEntry {
    provider: String,
    session_id: String,
    path: Option<PathBuf>,
    revision: u64,
    available: bool,
    reason: Option<String>,
    messages: Arc<Vec<SessionReplayMessage>>,
    total: i64,
    truncated: bool,
    file_stamp: Option<(SystemTime, u64)>,
    /// 主会话最后一个正常结束或被用户中断的回合；后续输入或模型请求会清空。
    turn_end: Option<ClaudeTurnEnd>,
    last_access: Instant,
}

impl MirrorEntry {
    fn identity(&self) -> (String, String) {
        (self.provider.clone(), self.session_id.clone())
    }
}

#[derive(Clone)]
struct Lease {
    actor: TerminalActor,
    /// Socket：Android / 浏览器 WS 订阅，连接结束由 RAII 释放，不按租约超时回收；
    /// Event：桌面 React / 浏览器事件通道租约，30 秒未续租即释放。
    kind: &'static str,
    /// WS 订阅由连接生命周期管理（None）；事件租约到期即回收。
    sender: Option<tokio::sync::mpsc::Sender<TerminalAgentFrame>>,
    expires: Option<Instant>,
}

struct WatcherHandle {
    leases: HashMap<String, Lease>,
    /// 每个身份最近一次下发的会话元数据（判定 status 帧是否需要发送）。
    last_meta: HashMap<TerminalActor, TerminalAgentSession>,
    linger_since: Option<Instant>,
}

#[derive(Default)]
struct RelayState {
    mirrors: HashMap<String, MirrorEntry>,
    phases: PhaseTable,
    ledger: ReplyLedger,
    /// 同终端两次成功回复的时间（monotonic，避免时钟回拨绕过限流）。
    rate: HashMap<String, Instant>,
    watchers: HashMap<String, WatcherHandle>,
    /// Hook 驱动的活动监测独立于聊天镜像租约，终端界面也能收到中断 / 结束事件。
    activity_monitors: HashSet<String>,
    /// 每终端回复临界区。
    reply_locks: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// 每终端 poll 串行锁：page_for / subscribe / watcher 并发驱动时保证
    /// 「单条解析任务串行」，旧结果不会覆盖已提交的新快照。
    poll_locks: HashMap<String, Arc<std::sync::Mutex<()>>>,
    scan_cache: Option<(Instant, u64, Arc<ScanData>)>,
    locate_negative: HashMap<String, Instant>,
}

impl RelayState {
    fn remove_terminal(&mut self, terminal_id: &str) -> Vec<tokio::sync::mpsc::Sender<TerminalAgentFrame>> {
        self.mirrors.remove(terminal_id);
        self.activity_monitors.remove(terminal_id);
        self.phases.remove_terminal(terminal_id);
        self.ledger.remove_terminal(terminal_id);
        self.rate.remove(terminal_id);
        self.reply_locks.remove(terminal_id);
        self.poll_locks.remove(terminal_id);
        self.locate_negative.remove(terminal_id);
        self.watchers
            .remove(terminal_id)
            .map(|handle| handle.leases.into_values().filter_map(|lease| lease.sender).collect())
            .unwrap_or_default()
    }
}

fn state() -> &'static Mutex<RelayState> {
    static STATE: OnceLock<Mutex<RelayState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(RelayState::default()))
}

fn lock_state() -> std::sync::MutexGuard<'static, RelayState> {
    state().lock().unwrap_or_else(|error| error.into_inner())
}

// ───────────────────────── 进程扫描缓存（权限无关数据，2 秒 TTL） ─────────────────────────

pub(crate) struct ScanData {
    pub summaries: HashMap<String, TerminalTaskSummary>,
    pub bindings: HashMap<String, AgentSessionRecord>,
}

fn is_relay_provider(provider: &str) -> bool {
    matches!(provider, "claude" | "codex" | "antigravity")
}

/// 完整进程扫描：summaries 先补写 transcript，再读绑定表——顺序不能反（§4.2）。
/// 结果为不带权限语义的快照，各调用方自行按可见终端过滤与鉴权。
fn relay_scan(app: &AppHandle) -> Arc<ScanData> {
    let service = app.state::<TerminalService>();
    let ids: Vec<String> = service.lock_instances().keys().cloned().collect();
    let pids = crate::commands::claude_session::terminal_processes(&ids, &service);
    let pids_key = {
        let mut sorted = pids.clone();
        sorted.sort();
        let mut hash = 1469598103934665603_u64;
        for (id, pid) in sorted {
            for byte in id.as_bytes().iter().chain(pid.to_string().as_bytes()) {
                hash ^= *byte as u64;
                hash = hash.wrapping_mul(1099511628211);
            }
        }
        hash
    };
    {
        let current = lock_state();
        if let Some((at, key, data)) = &current.scan_cache {
            if *key == pids_key && at.elapsed() < SCAN_CACHE_TTL {
                return data.clone();
            }
        }
    }
    let summaries = terminal_task_service::summaries(pids);
    let bindings = terminal_task_service::session_bindings()
        .into_iter()
        .filter(|(_, record)| is_relay_provider(&record.provider))
        .collect();
    let data = Arc::new(ScanData { summaries, bindings });
    lock_state().scan_cache = Some((Instant::now(), pids_key, data.clone()));
    data
}

// ───────────────────────── 转录读取与解析（阻塞上下文） ─────────────────────────

enum TranscriptRead {
    Ok { content: String, stamp: (SystemTime, u64) },
    TooLarge,
    Unreadable,
    /// 读取期间文件持续变化：本轮保留旧快照，下一 tick 重试。
    Unstable,
}

/// 读取前后各取一次元数据，只解析到最后一个换行；严格 UTF-8，不做 lossy 转换。
fn read_transcript_stable(path: &std::path::Path) -> TranscriptRead {
    for _ in 0..3 {
        let Ok(before) = std::fs::metadata(path) else { return TranscriptRead::Unreadable; };
        if before.len() > FILE_TOO_LARGE_BYTES {
            return TranscriptRead::TooLarge;
        }
        let Ok(content) = std::fs::read_to_string(path) else { return TranscriptRead::Unreadable; };
        let Ok(after) = std::fs::metadata(path) else { return TranscriptRead::Unreadable; };
        let before_mtime = before.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let after_mtime = after.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        if after.len() != before.len() || after_mtime != before_mtime {
            continue;
        }
        let complete = match content.rfind('\n') {
            Some(end) => {
                let mut content = content;
                content.truncate(end + 1);
                content
            }
            // 一个完整行都还没有：视为空快照，而不是把半行喂给解析器。
            None => String::new(),
        };
        return TranscriptRead::Ok { content: complete, stamp: (before_mtime, before.len()) };
    }
    TranscriptRead::Unstable
}

/// 解析并按阈值裁剪：返回（保留消息、截断前总数、是否裁剪、分支身份）。
fn parse_and_retain(provider: &str, content: &str) -> (Vec<SessionReplayMessage>, i64, bool) {
    let mut messages = match provider {
        "claude" => super::claude_history_service::parse_replay_messages(content),
        "antigravity" => super::antigravity_transcript::parse(content).messages,
        _ => super::codex_transcript::parse(content).messages,
    };
    let total = messages.len() as i64;
    let oversize = content.len() > TRUNCATE_PARSE_BYTES || messages.len() > MAX_PARSE_MESSAGES;
    let mut truncated = false;
    if oversize && messages.len() > RETAIN_TAIL {
        let keep = messages.len() - RETAIN_TAIL;
        messages.drain(..keep);
        truncated = true;
    }
    (messages, total, truncated)
}

fn locate_negative_fresh(terminal_id: &str) -> bool {
    lock_state()
        .locate_negative
        .get(terminal_id)
        .is_some_and(|at| at.elapsed() < LOCATE_NEGATIVE_TTL)
}

fn mark_locate_negative(terminal_id: &str) {
    lock_state().locate_negative.insert(terminal_id.to_string(), Instant::now());
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClaudeTurnEnd {
    Completed(i64),
    Interrupted(i64),
}

impl ClaudeTurnEnd {
    fn at(self) -> i64 {
        match self { Self::Completed(at) | Self::Interrupted(at) => at }
    }

    fn phase(self) -> &'static str {
        match self { Self::Completed(_) => "completed", Self::Interrupted(_) => "idle" }
    }
}

fn is_claude_interrupt_message(content: &serde_json::Value) -> bool {
    let text = content.as_str().or_else(|| {
        let blocks = content.as_array()?;
        if blocks.len() != 1 || blocks[0]["type"] != "text" { return None; }
        blocks[0]["text"].as_str()
    });
    matches!(text, Some("[Request interrupted by user]" | "[Request interrupted by user for tool use]"))
}

/// Claude 用户中断可能不触发 Stop，也不一定写 turn_duration；必须单独识别中断消息。
/// 只接受主会话的完整标记，工具输出 / 引用文本 / 子任务均不能结束当前回合。
fn claude_turn_end(content: &str) -> Option<ClaudeTurnEnd> {
    // 只需定位最后一个主会话有效回合终态：从尾部逆序扫描并在命中首条主会话
    // user/assistant/api-request 或中断消息时立即结束，避免全文件逐行 JSON 反序列化。
    let mut pending_completed: Option<Option<i64>> = None;
    for line in content.lines().rev() {
        if !line.contains("\"type\"") {
            continue;
        }
        let Ok(row) = serde_json::from_str::<serde_json::Value>(line) else { continue; };
        if row["isSidechain"] == true || row["is_sidechain"] == true { continue; }
        let timestamp = || row["timestamp"].as_str()
            .and_then(|timestamp| chrono::DateTime::parse_from_rfc3339(timestamp).ok())
            .map(|timestamp| timestamp.timestamp_millis());
        match row["type"].as_str() {
            Some("user") if is_claude_interrupt_message(&row["message"]["content"]) => {
                // 中断后的 turn_duration 不能把主动取消改写成已完成。
                return timestamp().map(ClaudeTurnEnd::Interrupted);
            }
            Some("user" | "assistant" | "api-request") => {
                return pending_completed.flatten().map(ClaudeTurnEnd::Completed);
            }
            Some("system") if row["subtype"] == "turn_duration" => {
                if pending_completed.is_none() {
                    pending_completed = Some(timestamp());
                }
            }
            _ => {}
        }
    }
    pending_completed.flatten().map(ClaudeTurnEnd::Completed)
}

// ───────────────────────── poll：镜像刷新（阻塞上下文，串行由调用频次与提交校验保证） ─────────────────────────

#[derive(Debug)]
pub(crate) enum PollContent {
    None,
    Append {
        revision: u64,
        tail: Vec<SessionReplayMessage>,
        total: i64,
        truncated: bool,
    },
    Page {
        kind: &'static str,
        core: TailCore,
    },
    Unavailable {
        reason: String,
    },
}

/// 刷新某终端的镜像缓存；返回需要下发的内容变化（帧由调用方组合会话元数据）。
/// 文件未变化不重复解析；旧任务完成后身份已变则丢弃结果。
fn poll_mirror(terminal_id: &str, scan: &ScanData) -> PollContent {
    // 串行化同终端的解析任务（§4.3）：锁是叶子锁，内部只再取 relay 状态锁，
    // 与 tracked / instances 锁无嵌套；持锁期间允许文件 I/O（这正是它的职责）。
    let serial_lock = Arc::clone(lock_state().poll_locks.entry(terminal_id.to_string()).or_default());
    let _serial = serial_lock.lock().unwrap_or_else(|error| error.into_inner());
    let Some(record) = scan.bindings.get(terminal_id).cloned() else {
        return PollContent::None;
    };
    if !is_relay_provider(&record.provider) {
        return PollContent::None;
    }
    let light_existing = {
        let current = lock_state();
        current.mirrors.get(terminal_id).map(|entry| {
            (
                entry.identity(),
                entry.available,
                entry.path.clone(),
                entry.file_stamp,
                entry.messages.is_empty(),
            )
        })
    };
    let identity_matches = light_existing
        .as_ref()
        .is_some_and(|(identity, ..)| identity.0 == record.provider && identity.1 == record.session_id);

    if !identity_matches {
        let existing = lock_state().mirrors.get(terminal_id).cloned();
        // 首次建镜像或换绑。
        if locate_negative_fresh(terminal_id) {
            return PollContent::None;
        }
        let located = terminal_task_service::locate_transcript(terminal_id)
            .filter(|location| location.provider == record.provider && location.session_id == record.session_id);
        let Some(location) = located else {
            mark_locate_negative(terminal_id);
            // 新建会话在用户发出第一条消息前不会写 jsonl：找不到转录是正常状态，
            // 按「已就绪但还没有消息」的空镜像处理，而不是报读取失败。
            if transcript_not_started(terminal_id, &record) {
                return commit_empty_mirror(terminal_id, &record, existing.as_ref());
            }
            return commit_unavailable(terminal_id, &record, existing.as_ref(), "transcript_unreadable");
        };
        return match read_transcript_stable(&location.path) {
            TranscriptRead::Ok { content, stamp } => {
                let (messages, total, truncated) = parse_and_retain(&record.provider, &content);
                let messages = Arc::new(messages);
                let revision = existing.as_ref().map_or(1, |entry| entry.revision.wrapping_add(1));
                let entry = MirrorEntry {
                    provider: record.provider.clone(),
                    session_id: record.session_id.clone(),
                    path: Some(location.path),
                    revision,
                    available: true,
                    reason: None,
                    messages,
                    total,
                    truncated,
                    file_stamp: Some(stamp),
                    turn_end: if record.provider == "claude" { claude_turn_end(&content) } else { None },
                    last_access: Instant::now(),
                };
                let kind: &'static str = if existing.is_some() { "rotated" } else { "mirror" };
                let core = TailCore::tail_slice(&entry.messages, entry.total, entry.truncated, entry.revision, RETAIN_TAIL);
                commit_entry(terminal_id, entry, PollContent::Page { kind, core }, existing.as_ref().map(|old| old.identity()))
            }
            TranscriptRead::TooLarge => commit_unavailable(terminal_id, &record, existing.as_ref(), "transcript_too_large"),
            TranscriptRead::Unreadable => commit_unavailable(terminal_id, &record, existing.as_ref(), "transcript_unreadable"),
            TranscriptRead::Unstable => PollContent::None,
        };
    }

    let (old_identity, old_available, old_path, old_file_stamp, old_messages_empty) =
        light_existing.expect("identity_matches 蕴含 light_existing.is_some()");
    // 同身份：文件未变化则直接返回，绝不在热路径克隆 MirrorEntry（最多 5000 条消息）。
    let stamp_now = old_path
        .as_ref()
        .filter(|path| path.is_file())
        .and_then(|path| std::fs::metadata(path).ok())
        .and_then(|metadata| Some((metadata.modified().ok()?, metadata.len())));
    if old_available && stamp_now.is_some_and(|stamp| Some(stamp) == old_file_stamp) {
        return PollContent::None;
    }
    // 路径失效（重定位）或文件变化。
    let path = match old_path.as_ref().filter(|path| path.is_file()) {
        Some(path) => path.clone(),
        None => {
            if locate_negative_fresh(terminal_id) {
                return PollContent::None;
            }
            let relocated = terminal_task_service::locate_transcript(terminal_id).filter(|location| {
                location.provider == old_identity.0 && location.session_id == old_identity.1
            });
            match relocated {
                Some(location) => location.path,
                None => {
                    mark_locate_negative(terminal_id);
                    // 空镜像（会话建立后尚未写入任何消息）继续维持空态；
                    // 一旦镜像里有过内容，文件消失就是真实故障，照常上报不可用。
                    if old_messages_empty && transcript_not_started(terminal_id, &record) {
                        return PollContent::None;
                    }
                    let existing = lock_state().mirrors.get(terminal_id).cloned();
                    return commit_unavailable(terminal_id, &record, existing.as_ref(), "transcript_unreadable");
                }
            }
        }
    };
    let Some(entry) = lock_state().mirrors.get(terminal_id).cloned() else {
        return PollContent::None;
    };
    match read_transcript_stable(&path) {
        TranscriptRead::TooLarge => commit_unavailable(terminal_id, &record, Some(&entry), "transcript_too_large"),
        TranscriptRead::Unreadable => commit_unavailable(terminal_id, &record, Some(&entry), "transcript_unreadable"),
        TranscriptRead::Unstable => PollContent::None,
        TranscriptRead::Ok { content, stamp } => {
            let (messages, total, truncated) = parse_and_retain(&record.provider, &content);
            let turn_end = if record.provider == "claude" { claude_turn_end(&content) } else { None };
            // 从不可用恢复：revision + 1 全量快照。
            if !entry.available {
                let mut next = entry;
                next.available = true;
                next.reason = None;
                next.path = Some(path);
                next.file_stamp = Some(stamp);
                next.turn_end = turn_end;
                next.messages = Arc::new(messages);
                next.total = total;
                next.truncated = truncated;
                next.last_access = Instant::now();
                next.revision = next.revision.wrapping_add(1);
                let core = TailCore::tail_slice(&next.messages, next.total, next.truncated, next.revision, RETAIN_TAIL);
                return commit_entry(terminal_id, next, PollContent::Page { kind: "mirror", core }, None);
            }
            match diff_slice(&entry.messages, entry.total, entry.truncated, &messages, total, truncated) {
                ContentDiff::Unchanged => {
                    // 内容未变但文件戳变了（touch/重写同内容）：只更新戳，避免每 tick 重读。
                    let mut next = entry;
                    next.file_stamp = Some(stamp);
                    next.turn_end = turn_end;
                    next.last_access = Instant::now();
                    commit_entry(terminal_id, next, PollContent::None, None)
                }
                ContentDiff::Append => {
                    let tail: Vec<SessionReplayMessage> = messages[entry.messages.len()..].to_vec();
                    let mut next = entry;
                    next.messages = Arc::new(messages);
                    next.total = total;
                    next.truncated = truncated;
                    next.file_stamp = Some(stamp);
                    next.turn_end = turn_end;
                    next.path = Some(path);
                    next.last_access = Instant::now();
                    if tail.len() > MAX_APPEND_MESSAGES {
                        let core = TailCore::tail_slice(&next.messages, next.total, next.truncated, next.revision, RETAIN_TAIL);
                        commit_entry(terminal_id, next, PollContent::Page { kind: "mirror", core }, None)
                    } else {
                        let revision = next.revision;
                        let total = next.total;
                        let truncated = next.truncated;
                        commit_entry(
                            terminal_id,
                            next,
                            PollContent::Append { revision, tail, total, truncated },
                            None,
                        )
                    }
                }
                ContentDiff::Mirror => {
                    let mut next = entry;
                    next.messages = Arc::new(messages);
                    next.total = total;
                    next.truncated = truncated;
                    next.file_stamp = Some(stamp);
                    next.turn_end = turn_end;
                    next.path = Some(path);
                    next.last_access = Instant::now();
                    let core = TailCore::tail_slice(&next.messages, next.total, next.truncated, next.revision, RETAIN_TAIL);
                    commit_entry(terminal_id, next, PollContent::Page { kind: "mirror", core }, None)
                }
                ContentDiff::Rotated => {
                    let mut next = entry;
                    next.messages = Arc::new(messages);
                    next.total = total;
                    next.truncated = truncated;
                    next.file_stamp = Some(stamp);
                    next.turn_end = turn_end;
                    next.path = Some(path);
                    next.last_access = Instant::now();
                    next.revision = next.revision.wrapping_add(1);
                    let core = TailCore::tail_slice(&next.messages, next.total, next.truncated, next.revision, RETAIN_TAIL);
                    commit_entry(terminal_id, next, PollContent::Page { kind: "rotated", core }, None)
                }
            }
        }
    }
}

/// 提交新镜像条目。`observed` 是本次 poll 起点观察到的镜像身份（None = 当时无条目）：
/// 只有当状态在 poll 期间被并发的另一次写入推进到了**其他**身份（既不是起点也不是
/// 本次要提交的身份）时才丢弃结果；起点身份 → 新身份正是合法的换绑提交路径。
fn commit_entry(
    terminal_id: &str,
    entry: MirrorEntry,
    content: PollContent,
    observed: Option<(String, String)>,
) -> PollContent {
    let identity = entry.identity();
    let mut current = lock_state();
    let stale = match current.mirrors.get(terminal_id) {
        None => false,
        Some(existing) => {
            let current_identity = existing.identity();
            current_identity != identity && Some(current_identity) != observed
        }
    };
    if stale {
        return PollContent::None;
    }
    current.mirrors.insert(terminal_id.to_string(), entry);
    content
}

/// 绑定已建立但会话尚未产生任何转录（例如 App 新建会话后还没发消息）。
/// Claude 只在产生消息后才写 jsonl，此时「找不到文件」是正常状态：
/// 以空镜像代替不可用，避免把「等待第一条消息」显示成读取失败。
/// 一旦 hook 上报过非 idle 阶段（已提交提示词 / 正在执行 / 已结束等），
/// 仍找不到文件就属于真实异常，继续按不可用上报；
/// 唯一例外是 running（UserPromptSubmit 先于 jsonl 落盘）的起始宽限期。
fn transcript_not_started(terminal_id: &str, record: &AgentSessionRecord) -> bool {
    match lock_state()
        .phases
        .current(terminal_id, &record.provider, &record.session_id)
    {
        None => true,
        Some((phase, _)) if phase == "idle" => true,
        // hook 已上报「已提交提示词」，但 Claude 还没把首条消息写进 jsonl：
        // 这是启动瞬间的正常竞态，宽限期内仍按空镜像处理，过了宽限期才算故障。
        Some((phase, at)) if phase == "running" => now_ms().saturating_sub(at) < TRANSCRIPT_START_GRACE_MS,
        Some(_) => false,
    }
}

/// 提交空镜像：可用但没有任何消息。文件出现后由同身份分支按 append 或快照补齐。
fn commit_empty_mirror(
    terminal_id: &str,
    record: &AgentSessionRecord,
    existing: Option<&MirrorEntry>,
) -> PollContent {
    let revision = existing.map_or(1, |entry| entry.revision.wrapping_add(1));
    let kind: &'static str = if existing.is_some() { "rotated" } else { "mirror" };
    let entry = MirrorEntry {
        provider: record.provider.clone(),
        session_id: record.session_id.clone(),
        path: None,
        revision,
        available: true,
        reason: None,
        messages: Arc::new(Vec::new()),
        total: 0,
        truncated: false,
        file_stamp: None,
        turn_end: None,
        last_access: Instant::now(),
    };
    let core = TailCore::tail_slice(&entry.messages, entry.total, entry.truncated, entry.revision, RETAIN_TAIL);
    commit_entry(terminal_id, entry, PollContent::Page { kind, core }, existing.map(|old| old.identity()))
}

