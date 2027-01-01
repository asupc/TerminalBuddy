//! 原生 AI 会话：Claude print/stream-json 与 Codex app-server 的结构化消息适配。
//! CLI 进程在服务端执行，手机断开不会终止任务。所有文件/进程操作由 handler 的
//! spawn_blocking 或专用工作线程承载；用户文本只进入 stdin，不拼进 shell 命令。
use crate::models::ai_chat::*;
use crate::runtime::Emitter;
use super::{ai_chat_acp::{self as acp, AcpPermissionRequest}, ai_chat_approval::{self as approval, ClaudeApproval}, ai_chat_usage as usage};
use super::ai_chat_claude_hooks::{NativeClaudeHooks, NativeHookEvent};
use super::{atomic_file::atomic_write_private, process_tree::ProcessTree, terminal_task_service::SessionSummaryTracker, PathService, SettingsService};
use base64::Engine;
use serde::Deserialize as _;
use serde_json::{json, Value};
use std::{collections::{BTreeMap, HashMap, HashSet, hash_map::DefaultHasher}, fs,
    hash::{Hash, Hasher},
    io::{BufRead, BufReader, Read, Write}, path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Condvar, Mutex, OnceLock, Weak, mpsc, atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering}},
    thread, time::{Duration, Instant, SystemTime}};
use tokio::sync::watch;
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
// 仅记录运行任务以便退出时收尾，不限制任务并发数。
static RUNNING: AtomicUsize = AtomicUsize::new(0);

/// 会话变化广播：WS 订阅者收到一次唤醒后读取内存快照。
/// 这里只传递“有变化”的信号，不复制完整会话，避免每次流式增量都产生大对象。
/// 使用 watch 而非容量有限的队列：慢订阅者只需追赶最新版本，不会被历史帧拖住。
static SESSION_CHANGES: OnceLock<Mutex<HashMap<String, watch::Sender<u64>>>> = OnceLock::new();

fn session_change_registry() -> &'static Mutex<HashMap<String, watch::Sender<u64>>> {
    SESSION_CHANGES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 订阅一个会话的变化；注册表由会话服务持有，因此 receiver 的生命周期独立于单次 WS 请求。
pub fn subscribe_session_changes(id: &str) -> watch::Receiver<u64> {
    let normalized = Uuid::parse_str(id).map(|u| u.to_string()).unwrap_or_else(|_| id.to_string());
    let mut changes = session_change_registry().lock().unwrap_or_else(|e| e.into_inner());
    if changes.len() >= 64 {
        changes.retain(|key, sender| key == &normalized || sender.receiver_count() > 0);
    }
    let sender = changes.entry(normalized).or_insert_with(|| watch::channel(0).0);
    sender.subscribe()
}

fn notify_session_change(id: &str, revision: u64) {
    let changes = session_change_registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(sender) = changes.get(id) {
        sender.send_if_modified(|current| {
            if *current != revision {
                *current = revision;
                true
            } else {
                false
            }
        });
    }
}

/// 桌面端当前打开着的原生会话标签（由桌面端实时上报，服务重启即清空）。
/// 只用于给会话元数据打 `desktopOpen` 标记，不参与会话持久化。
static DESKTOP_OPEN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
fn desktop_open_set() -> &'static Mutex<HashSet<String>> {
    DESKTOP_OPEN.get_or_init(|| Mutex::new(HashSet::new()))
}
/// 桌面端打开集合变化事件：网页与桌面远程工作区据此增量补开桌面已打开的原生会话标签。
pub const DESKTOP_OPEN_SESSIONS_CHANGED_EVENT: &str = "desktop-open-sessions-changed";

/// 返回集合是否发生变化；拆出纯内存替换便于单测且不触发全局 APP 广播。
fn replace_desktop_open(ids: Vec<String>) -> bool {
    let next: HashSet<String> = ids.into_iter().filter(|id| !id.trim().is_empty()).collect();
    if let Ok(mut open) = desktop_open_set().lock() {
        if *open == next { return false; }
        *open = next;
        return true;
    }
    false
}

/// 整体替换桌面端打开集合：打开/关闭标签、启动恢复标签页都会触发一次上报。
fn list_change_senders() -> &'static Mutex<HashMap<String, tokio::sync::watch::Sender<u64>>> {
    static LIST_CHANGE_TXS: OnceLock<Mutex<HashMap<String, tokio::sync::watch::Sender<u64>>>> = OnceLock::new();
    LIST_CHANGE_TXS.get_or_init(|| Mutex::new(HashMap::new()))
}
pub(crate) fn notify_list_changed_for(owner: &str) {
    if let Ok(map) = list_change_senders().lock() {
        if let Some(tx) = map.get(owner) {
            tx.send_modify(|version| *version = version.wrapping_add(1));
        }
    }
}
pub(crate) fn notify_all_lists_changed() {
    if let Ok(map) = list_change_senders().lock() {
        for tx in map.values() {
            tx.send_modify(|version| *version = version.wrapping_add(1));
        }
    }
}
pub fn subscribe_list_changes(owner: &str) -> tokio::sync::watch::Receiver<u64> {
    let mut map = match list_change_senders().lock() {
        Ok(guard) => guard,
        Err(err) => err.into_inner(),
    };
    map.retain(|_, tx| tx.receiver_count() > 0);
    map.entry(owner.to_string())
        .or_insert_with(|| tokio::sync::watch::channel(0u64).0)
        .subscribe()
}

pub fn set_desktop_open(ids: Vec<String>) {
    if !replace_desktop_open(ids) { return; }
    notify_all_lists_changed();
    // AppHandle::emit 同时写入 Tauri 窗口与 Web EventBus（/ws/events），远端无需轮询。
    if let Some(app) = APP.get() {
        let _ = app.emit(DESKTOP_OPEN_SESSIONS_CHANGED_EVENT, json!({ "type": "desktop-open-changed" }));
    }
}
fn is_desktop_open(id: &str) -> bool {
    desktop_open_set().lock().map(|open| open.contains(id)).unwrap_or(false)
}

struct RunningTask;
impl Drop for RunningTask { fn drop(&mut self) { RUNNING.fetch_sub(1, Ordering::Relaxed); } }

enum Control { Stop, ForceStop, Retire, Compact, Message { text: String, request_id: String, images: Vec<AiImage> }, Approval(AnswerAiApproval), SetConfigOption { config_id: String, value: String } }
/// worker 的控制通道及所属代次。强制结束后旧通道会被移出会话，
/// worker 收尾时据此识别自己已经失效，不能覆盖强制结束状态或重新启动队列。
type WorkerControl = Arc<mpsc::Sender<Control>>;
struct WorkerHandle {
    id: u64,
    tx: WorkerControl,
    signal: Arc<WorkerSignal>,
}

/// 停止不经过普通消息队列，直接打断阻塞中的 CLI 管道与执行进程。
#[derive(Default)]
struct WorkerSignal {
    stopped: AtomicBool,
    process: Mutex<Option<Weak<Mutex<Process>>>>,
}
impl WorkerSignal {
    fn stop(&self) {
        if self.stopped.swap(true, Ordering::AcqRel) { return; }
        self.terminate_process();
    }
    fn attach(&self, process: &Arc<Mutex<Process>>) {
        if let Ok(mut current) = self.process.lock() { *current = Some(Arc::downgrade(process)); }
        // 覆盖停止先于进程创建到达的窗口。
        if self.stopped.load(Ordering::Acquire) { self.terminate_process(); }
    }
    fn terminate_process(&self) {
        let process = self.process.lock().ok().and_then(|current| current.as_ref().and_then(Weak::upgrade));
        if let Some(process) = process {
            // terminate 已是纯非阻塞信号/内核调用（TerminateJobObject / SIGKILL），
            // 直接在当前线程同步发出，确保随后的 app.exit / 进程退出不会先杀掉回收线程。
            if let Ok(mut process) = process.lock() { process.terminate(); }
        }
    }
    fn check(&self) -> Result<()> {
        if self.stopped.load(Ordering::Acquire) { Err("已中断".into()) } else { Ok(()) }
    }
}
enum WorkerExit { Completed, Retired, Forced }
static NEXT_WORKER_ID: AtomicUsize = AtomicUsize::new(1);
/// 桌面 webview 与浏览器事件通道共用的 AppHandle（启动时注入）。
static APP: OnceLock<crate::runtime::AppHandle> = OnceLock::new();
pub fn set_app_handle(app: crate::runtime::AppHandle) {
    let _ = APP.set(app);
}

pub(crate) type MessageFingerprint = (u64, usize, bool, bool);

pub(crate) fn message_fingerprint(message: &AiMessage) -> MessageFingerprint {
    let mut hasher = DefaultHasher::new();
    message.role.hash(&mut hasher);
    message.created_at.hash(&mut hasher);
    message.text.hash(&mut hasher);
    message.subagent.hash(&mut hasher);
    message.subagent_key.hash(&mut hasher);
    message.todo.hash(&mut hasher);
    message.tool_running.hash(&mut hasher);
    message.skill_name.hash(&mut hasher);
    message.model_switch.hash(&mut hasher);
    message.agent_provider.hash(&mut hasher);
    message.images.len().hash(&mut hasher);
    for img in &message.images {
        img.path.hash(&mut hasher);
        img.media_type.hash(&mut hasher);
        img.name.hash(&mut hasher);
    }
    if let Some(notice) = &message.system_notice {
        notice.kind.hash(&mut hasher);
        notice.title.hash(&mut hasher);
        notice.detail.hash(&mut hasher);
        notice.decision.hash(&mut hasher);
        notice.child_session_id.hash(&mut hasher);
    }
    (hasher.finish(), message.text.len(), message.todo, message.tool_running)
}

/// Compute changed bodies and explicit removals from the same snapshot for every transport.
pub(crate) fn message_delta(
    messages: &[AiMessage],
    previous: &mut HashMap<String, MessageFingerprint>,
) -> (Vec<AiMessage>, Vec<String>) {
    let mut changed = Vec::new();
    for message in messages {
        let fingerprint = message_fingerprint(message);
        if previous.get(&message.id) != Some(&fingerprint) {
            previous.insert(message.id.clone(), fingerprint);
            changed.push(message.clone());
        }
    }
    let mut removed = Vec::new();
    if previous.len() != messages.len() || !changed.is_empty() {
        let alive: HashSet<&str> = messages.iter().map(|message| message.id.as_str()).collect();
        previous.retain(|id, _| {
            if alive.contains(id.as_str()) { true }
            else { removed.push(id.clone()); false }
        });
        removed.sort();
    }
    (changed, removed)
}

/// 已推送给客户端的内容指纹基线：用于计算增量消息，避免每帧全量克隆整段对话。
#[derive(Default)]
struct Emitted {
    revision: u64,
    /// id → (hash(text, subagent, subagentKey, todo), text.len(), todo)：除正文外，
    /// 子代理字段变化与 `todo` 标记变化也必须触发推送，但不额外驻留第 2 份正文拷贝。
    messages: HashMap<String, MessageFingerprint>,
}

/// 实时帧最小推送间隔：Claude/Codex 的 token 级增量可达每秒上百条，
/// 逐条 `eval` 会让 WebView2 浏览器进程的 CDP 队列无限增长（实测堆积到 GB 级），
/// 前端也来不及消化。节流后只保留首帧与一个尾帧，尾帧保证最终状态不丢。
const AI_EMIT_MIN_INTERVAL: Duration = Duration::from_millis(150);
const MAX_CACHED_SESSIONS: usize = 8;
const MAX_META_CACHE_ENTRIES: usize = 256;

fn now_ms_u64() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

#[derive(Default)]
struct EmitGate {
    last: Option<Instant>,
    /// 已有一个尾帧在等待，避免同一会话堆积多个调度任务。
    scheduled: bool,
}

struct EmitScheduler {
    queue: Mutex<Vec<(Instant, Weak<Cell>)>>,
    cv: Condvar,
}

fn emit_scheduler() -> &'static Arc<EmitScheduler> {
    static SCHEDULER: OnceLock<Arc<EmitScheduler>> = OnceLock::new();
    SCHEDULER.get_or_init(|| {
        let scheduler = Arc::new(EmitScheduler {
            queue: Mutex::new(Vec::new()),
            cv: Condvar::new(),
        });
        let worker = Arc::clone(&scheduler);
        let _ = thread::Builder::new()
            .name("ai-emit-flush".into())
            .spawn(move || {
                let mut queue = worker.queue.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if queue.is_empty() {
                        queue = worker.cv.wait(queue).unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                    let now = Instant::now();
                    let next_due = queue.iter().map(|(due, _)| *due).min().unwrap_or(now);
                    if next_due > now {
                        let (guard, _) = worker
                            .cv
                            .wait_timeout(queue, next_due.saturating_duration_since(now))
                            .unwrap_or_else(|e| e.into_inner());
                        queue = guard;
                        continue;
                    }
                    let mut due_cells = Vec::new();
                    let mut idx = 0;
                    while idx < queue.len() {
                        if queue[idx].0 <= now {
                            due_cells.push(queue.swap_remove(idx).1);
                        } else {
                            idx += 1;
                        }
                    }
                    drop(queue);
                    for weak in due_cells {
                        let Some(cell) = weak.upgrade() else { continue; };
                        {
                            let mut gate = match cell.emit_gate.lock() {
                                Ok(gate) => gate,
                                Err(error) => error.into_inner(),
                            };
                            gate.scheduled = false;
                            gate.last = Some(Instant::now());
                        }
                        emit_update_now(&cell);
                    }
                    queue = worker.queue.lock().unwrap_or_else(|e| e.into_inner());
                }
            });
        scheduler
    })
}

struct Cell {
    data: Mutex<AiSession>,
    control: Mutex<Option<WorkerHandle>>,
    summary: Mutex<SessionSummaryTracker>,
    emitted: Mutex<Emitted>,
    emit_gate: Mutex<EmitGate>,
    emit_serial: Mutex<()>,
    /// 节流尾帧需要拿回 Arc 才能在统一调度线程里安全延迟推送；
    /// 单元测试直接构造 Cell 时为空，退化为立即推送。
    weak_self: OnceLock<Weak<Cell>>,
    deleted: AtomicBool,
    retire_after_turn: AtomicBool,
    merging: AtomicBool,
    persist_lock: Mutex<u64>,
    last_access: AtomicU64,
    path: PathBuf,
}

impl Cell {
    fn new(data: AiSession, path: PathBuf) -> Arc<Self> {
        let cell = Arc::new(Self {
            data: Mutex::new(data),
            control: Mutex::new(None),
            summary: Mutex::default(),
            emitted: Mutex::default(),
            emit_gate: Mutex::default(),
            emit_serial: Mutex::new(()),
            weak_self: OnceLock::new(),
            deleted: AtomicBool::new(false),
            retire_after_turn: AtomicBool::new(false),
            merging: AtomicBool::new(false),
            persist_lock: Mutex::new(0),
            last_access: AtomicU64::new(now_ms_u64()),
            path,
        });
        let _ = cell.weak_self.set(Arc::downgrade(&cell));
        cell
    }

    fn touch_access(&self) {
        self.last_access.store(now_ms_u64(), Ordering::Relaxed);
    }
}
fn registry() -> &'static Mutex<HashMap<PathBuf, Arc<Cell>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<PathBuf, Arc<Cell>>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}
/// 串行化冷会话读盘迁移回写与删除/首次加载，避免 list() 覆盖热会话或复活已删文件。
fn cold_io_lock() -> &'static Mutex<()> {
    static COLD_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    COLD_IO_LOCK.get_or_init(|| Mutex::new(()))
}
static META_CACHE_CLOCK: AtomicU64 = AtomicU64::new(1);

struct CachedMetaEntry {
    mtime: SystemTime,
    size: u64,
    owner: String,
    meta: AiSession,
    last_access: u64,
}
fn meta_cache() -> &'static Mutex<HashMap<PathBuf, CachedMetaEntry>> {
    static META_CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedMetaEntry>>> = OnceLock::new();
    META_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}
fn invalidate_meta_cache(path: &Path) {
    if let Ok(mut cache) = meta_cache().lock() {
        cache.remove(path);
    }
}
fn directory() -> Result<PathBuf> {
    let path = PathService::require_data_dir()?.join("AiSessions");
    fs::create_dir_all(&path).map_err(|e| format!("创建 AI 会话目录失败：{e}"))?;
    Ok(path)
}
fn touch(data: &mut AiSession) {
    data.updated_at = chrono::Utc::now().timestamp_millis();
    data.revision = data.revision.saturating_add(1).max(data.updated_at.max(0) as u64);
}
enum EmitPlan {
    Now,
    Later(Duration),
}

/// 实时推送会话变化：载荷与 HTTP WS 的 `update` 帧同构（session 元数据 + 变化的消息），
/// 桌面 webview 与浏览器事件通道共用同一套解析逻辑。
///
/// 入口按会话节流：流式 token 级更新最多每 `AI_EMIT_MIN_INTERVAL` 触发一次 `eval`，
/// 并在窗口结束时补一帧最新状态，保证最终内容不丢。
fn emit_update(cell: &Cell) {
    on_delegated_session_event(cell);
    if APP.get().is_none() { return; }
    let plan = {
        let mut gate = match cell.emit_gate.lock() {
            Ok(gate) => gate,
            Err(error) => error.into_inner(),
        };
        match gate.last {
            Some(last) if last.elapsed() < AI_EMIT_MIN_INTERVAL => {
                // 窗口内只允许一个尾帧：期间的所有变化由尾帧统一读取最新 revision。
                if gate.scheduled { return; }
                gate.scheduled = true;
                EmitPlan::Later(AI_EMIT_MIN_INTERVAL.saturating_sub(last.elapsed()))
            }
            _ => {
                gate.last = Some(Instant::now());
                EmitPlan::Now
            }
        }
    };
    match plan {
        EmitPlan::Now => emit_update_now(cell),
        EmitPlan::Later(delay) => {
            // 单元测试里直接构造的 Cell 没有 weak_self，退化为立即推送。
            let Some(weak) = cell.weak_self.get().cloned() else {
                if let Ok(mut gate) = cell.emit_gate.lock() { gate.scheduled = false; }
                emit_update_now(cell);
                return;
            };
            let scheduler = emit_scheduler();
            if let Ok(mut queue) = scheduler.queue.lock() {
                queue.push((Instant::now() + delay, weak));
                scheduler.cv.notify_one();
            }
        }
    }
}

/// 立即推送一次最新状态（跳过 150ms 节流窗口），用于回合结束/中断/出错/审批等关键状态切换。
fn emit_update_immediate(cell: &Cell) {
    on_delegated_session_event(cell);
    if APP.get().is_none() { return; }
    if let Ok(mut gate) = cell.emit_gate.lock() {
        gate.last = Some(Instant::now());
    }
    emit_update_now(cell);
}

fn emit_update_now(cell: &Cell) {
    if cell.deleted.load(Ordering::Acquire) { return; }
    let Some(app) = APP.get() else { return; };
    let _serial = match cell.emit_serial.lock() {
        Ok(guard) => guard,
        Err(error) => error.into_inner(),
    };
    if cell.deleted.load(Ordering::Acquire) { return; }
    cell.touch_access();
    let data = match cell.data.lock() { Ok(data) => data, Err(_) => return };
    let mut emitted = match cell.emitted.lock() { Ok(emitted) => emitted, Err(_) => return };
    if emitted.revision == data.revision {
        notify_session_change(&data.id, data.revision);
        return;
    }
    // 增量维护已发射内容指纹：只克隆本次变化的消息，未触及的消息不再驻留第 2 份正文。
    let (changed, removed) = message_delta(&data.messages, &mut emitted.messages);
    emitted.revision = data.revision;
    // metadata 只复制轻量状态，不复制 messages；先释放锁再序列化/发送。
    let mut metadata = data.metadata();
    // 子代理摘要是长篇任务结果，实时帧只带预览，避免每帧几十 KB 的冗余载荷。
    metadata.trim_realtime_payload();
    let session_id = data.id.clone();
    let session_owner = data.owner.clone();
    let session_revision = data.revision;
    drop(emitted);
    drop(data);
    notify_session_change(&session_id, session_revision);
    notify_list_changed_for(&session_owner);
    let _ = app.emit("ai-session-update", json!({"type":"update","session":metadata,"messages":changed,"removedMessageIds":removed}));
}
fn is_zero_u32_ref(value: &u32) -> bool {
    *value == 0
}
fn is_false_ref(value: &bool) -> bool {
    !*value
}
fn is_empty_slice<T>(slice: &&[T]) -> bool {
    slice.is_empty()
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAiSession<'a> {
    id: &'a str,
    title: &'a str,
    provider: &'a str,
    provider_id: &'a Option<String>,
    provider_name: &'a Option<String>,
    project_path: &'a str,
    model: &'a Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: &'a Option<String>,
    status: &'a str,
    messages: &'a [AiMessage],
    approvals: &'a [AiApproval],
    error: &'a Option<String>,
    created_at: i64,
    updated_at: i64,
    revision: u64,
    result_revision: u64,
    usage: &'a Option<AiUsage>,
    usage_checkpoint: &'a Option<AiTokenUsage>,
    owner: &'a str,
    thread_id: &'a Option<String>,
    request_ids: &'a [String],
    agent_selection_requests: &'a HashMap<String, Vec<AgentSelection>>,
    delegation_contexts: &'a HashMap<String, AiDelegationContext>,
    pending_inputs: &'a [PendingInput],
    #[serde(skip_serializing_if = "is_false_ref")]
    queue_paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    slash_catalog: &'a Option<SlashCatalog>,
    #[serde(skip_serializing_if = "is_empty_slice")]
    todos: &'a [AiTodo],
    #[serde(skip_serializing_if = "is_empty_slice")]
    agents: &'a [AiAgent],
    #[serde(skip_serializing_if = "is_zero_u32_ref")]
    compactions: u32,
    #[serde(skip_serializing_if = "is_empty_slice")]
    config_options: &'a [AiConfigOption],
    #[serde(skip_serializing_if = "is_false_ref")]
    plan_mode: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    permission_mode: &'a Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_handoff_context: &'a Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    forked_from: &'a Option<AiForkOrigin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    worktree: &'a Option<AiWorktreeInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fork_from_thread_id: &'a Option<String>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    turn_checkpoints: &'a HashMap<String, String>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    provider_threads: &'a HashMap<String, ProviderThreadState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delegated_from: &'a Option<AiDelegationOrigin>,
    #[serde(skip_serializing_if = "is_false_ref")]
    hidden_in_list: bool,
}
impl<'a> From<&'a AiSession> for PersistedAiSession<'a> {
    fn from(data: &'a AiSession) -> Self {
        Self {
            id: &data.id,
            title: &data.title,
            provider: &data.provider,
            provider_id: &data.provider_id,
            provider_name: &data.provider_name,
            project_path: &data.project_path,
            model: &data.model,
            reasoning_effort: &data.reasoning_effort,
            status: &data.status,
            messages: &data.messages,
            approvals: &data.approvals,
            error: &data.error,
            created_at: data.created_at,
            updated_at: data.updated_at,
            revision: data.revision,
            result_revision: data.result_revision,
            usage: &data.usage,
            usage_checkpoint: &data.usage_checkpoint,
            owner: &data.owner,
            thread_id: &data.thread_id,
            request_ids: &data.request_ids,
            agent_selection_requests: &data.agent_selection_requests,
            delegation_contexts: &data.delegation_contexts,
            pending_inputs: &data.pending_inputs,
            queue_paused: data.queue_paused,
            slash_catalog: &data.slash_catalog,
            todos: &data.todos,
            agents: &data.agents,
            compactions: data.compactions,
            config_options: &data.config_options,
            plan_mode: data.plan_mode,
            permission_mode: &data.permission_mode,
            pending_handoff_context: &data.pending_handoff_context,
            forked_from: &data.forked_from,
            worktree: &data.worktree,
            fork_from_thread_id: &data.fork_from_thread_id,
            turn_checkpoints: &data.turn_checkpoints,
            provider_threads: &data.provider_threads,
            delegated_from: &data.delegated_from,
            hidden_in_list: data.hidden_in_list,
        }
    }
}
fn serialize_persisted_session(data: &AiSession) -> Result<Vec<u8>> {
    serde_json::to_vec(&PersistedAiSession::from(data)).map_err(|e| e.to_string())
}
fn persist_bytes(cell: &Cell, revision: u64, bytes: &[u8]) -> Result<()> {
    let mut last_persisted = cell.persist_lock.lock().map_err(|_| "AI 会话状态不可用")?;
    if cell.deleted.load(Ordering::Acquire) { return Err("AI 会话不存在".into()); }
    // 串行化落盘并按 revision 单调递增，避免释锁后慢线程旧快照覆盖新快照。
    if *last_persisted > 0 && revision < *last_persisted {
        return Ok(());
    }
    atomic_write_private(&cell.path, bytes)
        .map_err(|e| format!("保存 AI 会话失败：{e}"))?;
    *last_persisted = revision;
    invalidate_meta_cache(&cell.path);
    cell.touch_access();
    Ok(())
}
fn persist(cell: &Cell) -> Result<()> {
    let (revision, bytes) = {
        let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if cell.deleted.load(Ordering::Acquire) { return Err("AI 会话不存在".into()); }
        (data.revision, serialize_persisted_session(&data)?)
    };
    persist_bytes(cell, revision, &bytes)
}
fn persist_if_changed(cell: &Cell, persisted_revision: &mut u64) -> Result<()> {
    let snapshot = {
        let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
        if data.revision == *persisted_revision {
            None
        } else {
            if cell.deleted.load(Ordering::Acquire) { return Err("AI 会话不存在".into()); }
            Some((data.revision, serialize_persisted_session(&data)?))
        }
    };
    if let Some((revision, bytes)) = snapshot {
        persist_bytes(cell, revision, &bytes)?;
        *persisted_revision = revision;
    }
    Ok(())
}
fn persist_data(cell: &Cell, data: &AiSession) -> Result<()> {
    if cell.deleted.load(Ordering::Acquire) { return Err("AI 会话不存在".into()); }
    let bytes = serialize_persisted_session(data)?;
    persist_bytes(cell, data.revision, &bytes)
}
fn normalize_loaded_session(data: &mut AiSession) -> (bool, bool) {
    let normalized_project_path = PathService::normalize_child_process_path_str(&data.project_path);
    let project_path_migrated = normalized_project_path != data.project_path;
    data.project_path = normalized_project_path;
    let pending_ids: HashSet<_> = data.pending_inputs.iter().map(|item| item.request_id.as_str()).collect();
    let previous_count = data.messages.len();
    data.messages.retain(|message| !pending_ids.contains(message.id.as_str()));
    let before_agents = data.agents.len();
    prune_non_subagent_agents(data);
    let mut acp_hydrated = false;
    if data.provider == "antigravity" && data.config_options.is_empty() {
        let mut cached = cached_acp_config_options(data.provider_id.as_deref());
        if !cached.is_empty() {
            align_model_config_options(&mut cached, data.model.as_deref());
            data.config_options = cached;
            acp_hydrated = true;
        }
    }
    let mut cleared_tool_running = false;
    for item in data.messages.iter_mut() {
        if item.tool_running {
            item.tool_running = false;
            cleared_tool_running = true;
        }
    }
    let content_migrated = data.messages.len() != previous_count || data.agents.len() != before_agents || acp_hydrated || cleared_tool_running;
    let migrated = content_migrated || project_path_migrated;
    if content_migrated { touch(data); }
    let interrupted = matches!(data.status.as_str(), "running" | "approval" | "background" | "stopping");
    if interrupted {
        data.status = "interrupted".into();
        data.approvals.clear();
        data.pending_inputs.clear();
        data.queue_paused = false;
        usage::finish_turn(data);
        settle_agents(data, "stopped");
        data.error = Some("服务已重启，上次执行已中断，可以继续发送消息".into());
        touch(data);
        data.result_revision = data.revision;
    }
    (migrated, interrupted)
}
fn evict_idle_registry_entries(registry: &mut HashMap<PathBuf, Arc<Cell>>, keep_path: &Path) {
    if registry.len() <= MAX_CACHED_SESSIONS {
        return;
    }
    let mut candidates: Vec<(u64, PathBuf)> = registry
        .iter()
        .filter(|(path, cell)| {
            path.as_path() != keep_path
                && Arc::strong_count(cell) == 1
                && cell.control.try_lock().is_ok_and(|control| control.is_none())
        })
        .map(|(path, cell)| (cell.last_access.load(Ordering::Relaxed), path.clone()))
        .collect();
    candidates.sort_by_key(|(last_access, _)| *last_access);
    for (_, path) in candidates {
        if registry.len() <= MAX_CACHED_SESSIONS {
            break;
        }
        registry.remove(&path);
    }
}
fn load(id: &str, owner: &str) -> Result<Arc<Cell>> {
    let id = Uuid::parse_str(id).map_err(|_| "AI 会话不存在")?.to_string();
    let path = directory()?.join(format!("{id}.json"));
    let existing = {
        let registry = registry().lock().map_err(|_| "AI 会话状态不可用")?;
        registry.get(&path).cloned()
    };
    let cell = if let Some(cell) = existing {
        cell
    } else {
        let _cold_guard = cold_io_lock().lock().map_err(|_| "AI 会话状态不可用")?;
        let existing_after_lock = {
            let registry = registry().lock().map_err(|_| "AI 会话状态不可用")?;
            registry.get(&path).cloned()
        };
        if let Some(cell) = existing_after_lock {
            cell
        } else {
            let bytes = fs::read(&path).map_err(|_| "AI 会话不存在")?;
            let mut data: AiSession = serde_json::from_slice(&bytes).map_err(|_| "AI 会话文件损坏")?;
            if data.owner != owner { return Err("AI 会话不存在".into()); }
            let (migrated, interrupted) = normalize_loaded_session(&mut data);
            let candidate = Cell::new(data, path.clone());
            let mut notify_delegated = false;
            if interrupted || migrated {
                persist(&candidate)?;
                notify_delegated = interrupted && candidate.data.lock().ok().is_some_and(|d| d.delegated_from.is_some());
            }
            let cell = {
                let mut registry = registry().lock().map_err(|_| "AI 会话状态不可用")?;
                let cell = match registry.entry(path.clone()) {
                    std::collections::hash_map::Entry::Occupied(entry) => Arc::clone(entry.get()),
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        entry.insert(Arc::clone(&candidate));
                        candidate
                    }
                };
                evict_idle_registry_entries(&mut registry, &path);
                cell
            };
            drop(_cold_guard);
            if notify_delegated {
                on_delegated_session_event(&cell);
            }
            cell
        }
    };
    cell.touch_access();
    if cell.data.lock().map_err(|_| "AI 会话状态不可用")?.owner != owner { return Err("AI 会话不存在".into()); }
    Ok(cell)
}
/// 条件读取：版本未变化时既不克隆正文，也不向手机重传整段历史。
pub fn get_if_changed(id: &str, owner: &str, after_revision: Option<u64>) -> Result<Option<AiSession>> {
    let cell = load(id, owner)?;
    heal_orphaned_running(&cell);
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    if after_revision.is_some_and(|revision| data.revision <= revision) { return Ok(None); }
    let mut snapshot = data.clone();
    drop(data);
    let mut catalog = snapshot.slash_catalog.take().unwrap_or_default();
    merge_project_skills(&mut catalog, &snapshot.project_path, &snapshot.provider);
    if !catalog.skills.is_empty() || !catalog.slash_commands.is_empty() || !catalog.terminal_slash_commands.is_empty() {
        snapshot.slash_catalog = Some(catalog);
    }
    snapshot.desktop_open = is_desktop_open(&snapshot.id);
    Ok(Some(snapshot))
}
pub fn get(id: &str, owner: &str) -> Result<AiSession> {
    get_if_changed(id, owner, None)?.ok_or_else(|| "AI 会话不存在".into())
}
/// 控制请求与项目权限检查只读取元数据，不复制正文。
pub fn metadata(id: &str, owner: &str) -> Result<AiSession> {
    let cell = load(id, owner)?;
    heal_orphaned_running(&cell);
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    let mut snapshot = data.metadata();
    snapshot.desktop_open = is_desktop_open(&snapshot.id);
    Ok(snapshot)
}
/// 轻量判断会话是否收到过消息（metadata 快照不携带正文）；供编排重启对账识别“已创建但首条消息从未送达”的空子会话。
pub fn has_messages(id: &str, owner: &str) -> Result<bool> {
    let cell = load(id, owner)?;
    let data = cell.data.lock().map_err(|_| "AI 会话状态不可用")?;
    Ok(!data.messages.is_empty())
}
fn response_snapshot(data: &AiSession, compact: bool) -> AiSession {
    if compact { data.metadata() } else { data.clone() }
}

/// 自愈：状态仍是「执行中」却没有任何 worker 时把它落为终止态。
///
/// 正常路径由 worker 线程收尾改状态；但 `finish()` 在拿不到 control 锁、
/// 或 worker 代次已被交接时会提前返回，`Process::drop` 也已把进程树交给回收线程。
/// 这种情况下磁盘与会话内存会永久停在 running，手机端由此一直显示「思考中」，
/// 而 `send` 又会因为「control 存在」而把新消息丢进一个没人消费的队列。
/// 每次读取会话前做一次校验，最多付出一次互斥锁的开销。
fn heal_orphaned_running(cell: &Cell) {
    // 锁顺序必须与 send_locked / start_turn / finish 一致：先 control 再 data。
    // 反过来会与「持有 control 后申请 data」的路径互等，直接死锁。
    let Ok(control) = cell.control.lock() else { return; };
    // worker 仍在时绝不改写状态，否则会把正常执行误判成结束。
    if control.is_some() { return; }
    let Ok(mut data) = cell.data.lock() else { return; };
    if !matches!(data.status.as_str(), "running" | "approval" | "background" | "stopping") { return; }
    data.status = "error".into();
    data.error = Some("执行进程已退出但未收到结束事件，已自动结束；聊天记录已保留，可重新发送消息继续".into());
    data.approvals.clear();
    data.pending_inputs.clear();
    data.queue_paused = false;
    for item in data.messages.iter_mut() { item.tool_running = false; }
    usage::finish_turn(&mut data);
    settle_agents(&mut data, "stopped");
    thinking_clear(&mut data);
    touch(&mut data);
    data.result_revision = data.revision;
    let _ = persist_data(cell, &data);
    drop(data);
    drop(control);
    emit_update(cell);
}

/// 实时推送只读取当前 revision；没有变化时不必锁会话、克隆正文。
pub fn revision(id: &str, owner: &str) -> Result<u64> {
    let cell = load(id, owner)?;
    heal_orphaned_running(&cell);
    cell.data.lock().map(|data| data.revision).map_err(|_| "AI 会话状态不可用".into())
}
/// 普通会话列表：单个历史文件读取/解析失败时跳过，保持既有容错行为（手机首页等常用入口依赖）。
pub fn list(owner: &str) -> Result<Vec<AiSession>> {
    list_impl(owner, false)
}

/// 严格枚举当前账号的会话：目录项、元数据、文件读取或反序列化任一步失败都返回错误。
/// 供编排重启对账区分“完整扫描确认无匹配”与“枚举/读取不完整、无法确认是否存在候选子会话”；
/// 匹配范围仍由调用方按 owner/父子/编排来源限制，不扩大项目范围。
pub fn list_for_reconciliation(owner: &str) -> Result<Vec<AiSession>> {
    list_impl(owner, true)
}

fn tolerate_or_fail<T>(strict: bool, result: Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if strict => Err(error),
        Err(_) => Ok(None),
    }
}

fn list_impl(owner: &str, strict: bool) -> Result<Vec<AiSession>> {
    let dir = directory()?;
    // 先快照当前内存注册表中的热会话，释放锁后再遍历磁盘，避免长会话读盘阻塞 load/emit。
    let active_cells: HashMap<PathBuf, Arc<Cell>> = {
        let reg = registry().lock().map_err(|_| "AI 会话状态不可用")?;
        reg.iter().map(|(path, cell)| (path.clone(), Arc::clone(cell))).collect()
    };
    let mut sessions = Vec::new();
    let mut seen_paths = HashSet::new();
    let entries = fs::read_dir(dir).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) if strict => return Err(format!("读取 AI 会话目录项失败：{error}")),
            Err(_) => continue,
        };
        let path = entry.path();
        if !path.extension().is_some_and(|ext| ext == "json") {
            continue;
        }
        seen_paths.insert(path.clone());
        if let Some(cell) = active_cells.get(&path) {
            let owned = match cell.data.lock() {
                Ok(data) => data.owner == owner,
                Err(_) if strict => return Err(format!("AI 会话状态不可用：{}", path.display())),
                Err(_) => false,
            };
            if !owned {
                continue;
            }
            // 列表是手机端最常用的入口：先自愈残留的「执行中」，避免首页一直显示运行中。
            heal_orphaned_running(cell);
            refresh_title(cell, false);
            match cell.data.lock() {
                Ok(data) => {
                    if data.owner == owner {
                        let mut meta = data.metadata();
                        meta.desktop_open = is_desktop_open(&meta.id);
                        // 列表是摘要视图：子代理长篇结果不随列表下发。
                        meta.trim_realtime_payload();
                        sessions.push(meta);
                    }
                }
                Err(_) if strict => return Err(format!("AI 会话状态不可用：{}", path.display())),
                Err(_) => {}
            }
            continue;
        }
        // 冷历史会话走文件邮戳元数据缓存：绝不把全部历史 messages 塞入常驻 REGISTRY。
        let file_meta = match strict_or_skip_meta(strict, &path) {
            Ok(Some(meta)) => meta,
            Ok(None) => continue,
            Err(error) => return Err(error),
        };
        let mtime = file_meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let size = file_meta.len();
        if let Ok(mut cache) = meta_cache().lock() {
            if let Some(cached) = cache.get_mut(&path) {
                if cached.mtime == mtime && cached.size == size {
                    cached.last_access = META_CACHE_CLOCK.fetch_add(1, Ordering::Relaxed);
                    if cached.owner == owner {
                        let mut meta = cached.meta.clone();
                        meta.desktop_open = is_desktop_open(&meta.id);
                        sessions.push(meta);
                    }
                    continue;
                }
            }
        }
        let bytes = match tolerate_or_fail(strict, fs::read(&path).map_err(|e| format!("读取 AI 会话文件失败（{}）：{e}", path.display())))? {
            Some(bytes) => bytes,
            None => continue,
        };
        let mut data = match tolerate_or_fail(strict, serde_json::from_slice::<AiSession>(&bytes).map_err(|e| format!("解析 AI 会话文件失败（{}）：{e}", path.display())))? {
            Some(data) => data,
            None => continue,
        };
        // 冷读期间可能有并发创建/加载把该路径注册为热会话：绝不能用重启中断覆盖刚启动的会话。
        let active_now = match registry().lock() {
            Ok(reg) => reg.get(&path).cloned(),
            Err(_) if strict => return Err(format!("AI 会话状态不可用：{}", path.display())),
            Err(_) => None,
        };
        if let Some(cell) = active_now {
            let owned = match cell.data.lock() {
                Ok(d) => d.owner == owner,
                Err(_) if strict => return Err(format!("AI 会话状态不可用：{}", path.display())),
                Err(_) => false,
            };
            if owned {
                heal_orphaned_running(&cell);
                refresh_title(&cell, false);
                match cell.data.lock() {
                    Ok(d) => {
                        if d.owner == owner {
                            let mut meta = d.metadata();
                            meta.desktop_open = is_desktop_open(&meta.id);
                            meta.trim_realtime_payload();
                            sessions.push(meta);
                        }
                    }
                    Err(_) if strict => return Err(format!("AI 会话状态不可用：{}", path.display())),
                    Err(_) => {}
                }
            }
            continue;
        }
        let (migrated, interrupted) = normalize_loaded_session(&mut data);
        let (final_mtime, final_size) = if interrupted || migrated {
            let _cold_guard = match cold_io_lock().lock() {
                Ok(guard) => guard,
                Err(_) if strict => return Err("AI 会话状态不可用".into()),
                Err(_) => continue,
            };
            let became_active = match registry().lock() {
                Ok(reg) => reg.get(&path).cloned(),
                Err(_) if strict => return Err(format!("AI 会话状态不可用：{}", path.display())),
                Err(_) => None,
            };
            if let Some(cell) = became_active {
                drop(_cold_guard);
                let owned = match cell.data.lock() {
                    Ok(d) => d.owner == owner,
                    Err(_) if strict => return Err(format!("AI 会话状态不可用：{}", path.display())),
                    Err(_) => false,
                };
                if owned {
                    heal_orphaned_running(&cell);
                    refresh_title(&cell, false);
                    match cell.data.lock() {
                        Ok(d) => {
                            if d.owner == owner {
                                let mut meta = d.metadata();
                                meta.desktop_open = is_desktop_open(&meta.id);
                                meta.trim_realtime_payload();
                                sessions.push(meta);
                            }
                        }
                        Err(_) if strict => return Err(format!("AI 会话状态不可用：{}", path.display())),
                        Err(_) => {}
                    }
                }
                continue;
            }
            if !path.is_file() { continue; }
            if let Ok(serialized) = serialize_persisted_session(&data) {
                if atomic_write_private(&path, &serialized).is_ok() {
                    if let Ok(updated_meta) = fs::metadata(&path) {
                        (updated_meta.modified().unwrap_or(mtime), updated_meta.len())
                    } else {
                        (mtime, size)
                    }
                } else {
                    (mtime, size)
                }
            } else {
                (mtime, size)
            }
        } else {
            (mtime, size)
        };
        let mut meta = data.metadata();
        meta.trim_realtime_payload();
        let entry_owner = data.owner.clone();
        if let Ok(mut cache) = meta_cache().lock() {
            if cache.len() >= MAX_META_CACHE_ENTRIES && !cache.contains_key(&path) {
                let evict_count = (MAX_META_CACHE_ENTRIES / 8).max(1);
                let mut victims: Vec<(u64, PathBuf)> = cache
                    .iter()
                    .map(|(k, v)| (v.last_access, k.clone()))
                    .collect();
                victims.sort_unstable_by_key(|(access, _)| *access);
                for (_, victim) in victims.into_iter().take(evict_count) {
                    cache.remove(&victim);
                }
            }
            cache.insert(path, CachedMetaEntry {
                mtime: final_mtime,
                size: final_size,
                owner: entry_owner.clone(),
                meta: meta.clone(),
                last_access: META_CACHE_CLOCK.fetch_add(1, Ordering::Relaxed),
            });
        }
        if entry_owner == owner {
            meta.desktop_open = is_desktop_open(&meta.id);
            sessions.push(meta);
        }
    }
    if let Ok(mut cache) = meta_cache().lock() {
        cache.retain(|path, _| seen_paths.contains(path));
    }
    sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
    Ok(sessions)
}

fn strict_or_skip_meta(strict: bool, path: &Path) -> Result<Option<std::fs::Metadata>> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if strict => Err(format!("读取 AI 会话文件元数据失败（{}）：{error}", path.display())),
        Err(_) => Ok(None),
    }
}

fn new_session(owner: &str, input: CreateAiSession) -> Result<AiSession> {
    let mut input = input;
    // Web / App 的 HTTP 创建路径会把 scope key（`//?/d:/project`）当成项目路径传回来；
    // canonicalize 也可能带 `\\?\` 前缀。CLI 经 cmd.exe 启动时这些形式会被当成 UNC，
    // 回落到 C:\Windows，因此统一还原成普通盘符路径。
    input.project_path = PathService::normalize_child_process_path_str(&input.project_path);
    if !matches!(input.provider.as_str(), "claude" | "codex" | "antigravity") { return Err("请选择 Claude、Codex 或 Antigravity".into()); }
    if input.model.as_ref().is_some_and(|v| !v.chars().all(|c| c.is_ascii_alphanumeric() || "-_.:/[]@+".contains(c))) { return Err("模型名称无效".into()); }
    if let Some(resume_id) = input.resume_session_id.clone().filter(|id| !id.trim().is_empty()) {
        return resume_from_history(owner, input, &resume_id);
    }
    let selection = super::ai_catalog_service::session_selection(&input)?;
    let permission_mode = normalize_permission_mode(input.permission_mode.as_deref())?;
    let id = Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    let initial_model = input.model.filter(|m| !m.trim().is_empty());
    let initial_provider_id = selection.as_ref().map(|(id, _)| id.as_str());
    let default_effort = super::ai_catalog_service::configured_default_effort(
        &input.provider, initial_provider_id, initial_model.as_deref());
    let mut initial_config_options = match input.provider.as_str() { "antigravity" => cached_acp_config_options(initial_provider_id), "codex" => vec![codex_reasoning_config_option(input.reasoning_effort.as_deref(), default_effort.as_deref())], "claude" => vec![claude_reasoning_config_option(input.reasoning_effort.as_deref(), default_effort.as_deref())], _ => Vec::new() };
    if let Some(ref m) = initial_model {
        if let Some(opt) = initial_config_options.iter_mut().find(|o| o.category.as_deref() == Some("model") || o.id == "model") {
            opt.current_value = m.clone();
        }
    }
    let (effective_project_path, worktree_info) = if input.use_worktree {
        let wt = create_session_worktree(&input.project_path, &id, input.worktree_branch.as_deref())?;
        (wt.path.clone(), Some(wt))
    } else {
        (input.project_path, None)
    };
    let slash_catalog = initial_project_slash_catalog(&effective_project_path, &input.provider, initial_provider_id);
    let data = AiSession { id: id.clone(), title: "新对话".into(), provider: input.provider,
        provider_id: selection.as_ref().map(|(id, _)| id.clone()), provider_name: selection.map(|(_, name)| name),
        project_path: effective_project_path, model: initial_model, reasoning_effort: input.reasoning_effort,
        status: "idle".into(), messages: Vec::new(), approvals: Vec::new(), error: None,
        usage: Some(usage::initial()), usage_checkpoint: None,
        created_at: now, updated_at: now, revision: 1, result_revision: 0, owner: owner.into(), thread_id: None, request_ids: Vec::new(), agent_selection_requests: Default::default(), delegation_contexts: Default::default(), pending_inputs: Vec::new(), queue_paused: false,
        slash_catalog, todos: Vec::new(), agents: Vec::new(), thinking: None, prompt_suggestion: None, compactions: 0, desktop_open: false, config_options: initial_config_options,
        plan_mode: input.plan_mode, permission_mode, pending_handoff_context: None, forked_from: None, worktree: worktree_info, fork_from_thread_id: None, turn_checkpoints: HashMap::new(), provider_threads: std::collections::HashMap::new(), delegated_from: None, hidden_in_list: false, orchestration: None, };
    Ok(data)
}
fn claude_reasoning_config_option(current: Option<&str>, provider_default: Option<&str>) -> AiConfigOption {
    let current_value = current
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .or_else(|| provider_default.map(str::trim).filter(|v| !v.is_empty()))
        .unwrap_or("default")
        .to_string();
    AiConfigOption {
        id: "reasoning_effort".into(),
        name: "思考等级".into(),
        category: Some("thought_level".into()),
        current_value,
        options: vec![
            AiConfigOptionChoice { value: "default".into(), name: "默认".into(), description: Some("跟随供应商默认配置".into()) },
            AiConfigOptionChoice { value: "low".into(), name: "低".into(), description: Some("low".into()) },
            AiConfigOptionChoice { value: "medium".into(), name: "中".into(), description: Some("medium".into()) },
            AiConfigOptionChoice { value: "high".into(), name: "高".into(), description: Some("high".into()) },
            AiConfigOptionChoice { value: "xhigh".into(), name: "极高".into(), description: Some("xhigh".into()) },
            AiConfigOptionChoice { value: "max".into(), name: "最高".into(), description: Some("max".into()) },
        ],
    }
}

fn codex_reasoning_config_option(current: Option<&str>, provider_default: Option<&str>) -> AiConfigOption {
    let current_value = current
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .or_else(|| provider_default.map(str::trim).filter(|v| !v.is_empty()))
        .unwrap_or("default")
        .to_string();
    AiConfigOption {
        id: "reasoning_effort".into(),
        name: "思考等级".into(),
        category: Some("thought_level".into()),
        current_value,
        options: vec![
            AiConfigOptionChoice { value: "default".into(), name: "默认".into(), description: Some("跟随供应商/模型默认配置".into()) },
            AiConfigOptionChoice { value: "none".into(), name: "关闭".into(), description: Some("none".into()) },
            AiConfigOptionChoice { value: "minimal".into(), name: "极简".into(), description: Some("minimal".into()) },
            AiConfigOptionChoice { value: "low".into(), name: "低".into(), description: Some("low".into()) },
            AiConfigOptionChoice { value: "medium".into(), name: "中".into(), description: Some("medium".into()) },
            AiConfigOptionChoice { value: "high".into(), name: "高".into(), description: Some("high".into()) },
            AiConfigOptionChoice { value: "xhigh".into(), name: "极高".into(), description: Some("xhigh".into()) },
            AiConfigOptionChoice { value: "max".into(), name: "最高".into(), description: Some("max".into()) },
            AiConfigOptionChoice { value: "ultra".into(), name: "终极".into(), description: Some("ultra".into()) },
        ],
    }
}

/// 切换模型/引擎后，旧的显式配置容量不再适用，清掉以便按新模型重新播种。
fn clear_configured_window(data: &mut AiSession) {
    if let Some(context) = data.usage.as_mut().map(|usage| &mut usage.context) {
        if context.window_source.as_deref() == Some("configuration") {
            context.window_tokens = None;
            context.window_source = None;
        }
    }
}

/// 创建/恢复会话时就把配置里已知的上下文窗口写进用量：首条消息发出前，
/// 界面也能显示最大上下文，不必等 CLI 的第一份用量报告。
fn seed_context_window(data: &mut AiSession) {
    if data.usage.is_none() { return; }
    let window = super::ai_catalog_service::configured_context_window(
        &data.provider, data.provider_id.as_deref(), data.model.as_deref());
    usage::configured_window(data, window);
}
/// 会话成功创建或被其他客户端重新打开时广播。
///
/// 广播必须覆盖“复用已有会话”分支：安卓从同一历史会话恢复时，服务端按线程
/// 复用已有记录；若只在首次落盘时广播，电脑端已开着其它会话时就会漏掉标签。
fn emit_created(data: &AiSession) {
    notify_list_changed_for(&data.owner);
    if let Some(app) = APP.get() {
        let _ = app.emit("ai-session-created", json!({"type": "created", "session": data.metadata()}));
    }
}

fn save_new_session(mut data: AiSession) -> Result<AiSession> {
    seed_context_window(&mut data);
    let cell = Cell::new(data.clone(), directory()?.join(format!("{}.json", data.id)));
    persist(&cell)?;
    {
        let mut reg = registry().lock().map_err(|_| "AI 会话状态不可用")?;
        let path = cell.path.clone();
        reg.insert(path.clone(), cell);
        evict_idle_registry_entries(&mut reg, &path);
    }
    // 新建会话即时广播：桌面端据此补开聊天标签（不抢焦点），
    // 与终端会话的 `terminal-created` 对齐。手机 App 建会话时桌面端也能看到。
    emit_created(&data);
    Ok(data)
}

/// 恢复历史会话时预填的最大消息条数：按 seq 从尾部截取，避免超大转录拖慢创建。
const RESUME_PREFILL_MESSAGES: usize = 300;

/// CLI 历史会话的分发入口：三种 Agent 共用 `models::session_history` 协议。
pub fn list_history(agent: &str, include_archived: bool, project_dir: Option<&str>) -> Result<Vec<crate::models::session_history::SessionHistoryItem>> {
    match agent {
        "claude" => super::claude_history_service::list_sessions(include_archived, project_dir),
        "codex" => super::codex_history_service::list_sessions(include_archived, project_dir),
        "antigravity" => super::antigravity_history_service::list_sessions(include_archived, project_dir),
        _ => Err("未知 Agent，请选择 Claude 或 Codex".into()),
    }
}

include!("session_ops.rs");
include!("delegation.rs");
include!("agent_selection.rs");
include!("runtime.rs");
include!("stream_events.rs");
include!("providers.rs");
include!("helpers.rs");

#[cfg(test)]
mod tests;
#[cfg(test)]
mod delegation_tests;
#[cfg(test)]
mod todo_agent_tests;
#[cfg(test)]
mod interrupt_notice_tests;

#[cfg(test)]
mod lifecycle_tests;
#[cfg(test)]
mod upgrade_protocol_tests;

#[cfg(test)]
mod cli_launch_tests;
