//! 定时任务：存储、Cron / 时区计算、调度循环与执行器。
//!
//! 调度器随 TerminalBuddy 进程运行：桌面端退出即停止，Docker 服务端可 7×24 执行。
//! 任务只能启动已登记项目的 Profile，或向 Agent 发送 Prompt，不执行任意 Shell 命令。
//! Agent 任务的执行形态跟随「新会话形态」设置：原生会话走 `ai_chat_service`，
//! 终端接力则在项目目录启动 Agent 终端后把任务描述键入 REPL。
use crate::commands::terminal::{default_terminal_type, teardown_terminal, TerminalCloseReason};
use crate::commands::TerminalService;
use crate::models::ai_chat::{AiSession, CreateAiSession, SendAiMessage};
use crate::models::scheduled_task::*;
use crate::models::{TerminalActor, TerminalCreator, TerminalOwner};
use crate::runtime::{AppHandle, Emitter, Manager};
use crate::services::{
    agent_usage_service, ai_catalog_service, ai_chat_service, ai_permission_service,
    terminal_agent_relay, terminal_task_service, AppNotificationService, PathService,
    ProfileService, SettingsService,
};
use chrono::{DateTime, Duration, TimeZone, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use uuid::Uuid;

/// 错过超过该宽限期就不补跑，避免停机后一次补跑几十次。
const GRACE_MINUTES: i64 = 5;
/// 全局同时执行的定时任务上限。
const MAX_CONCURRENT_RUNS: usize = 3;
/// 手动运行同一任务的去重窗口。
const MANUAL_DEDUP_MS: i64 = 5_000;
const TICK_SECONDS: u64 = 30;
const POLL_SECONDS: u64 = 5;

type Result<T> = std::result::Result<T, String>;

// ---------------------------------------------------------------------------
// 事件
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskRunEvent {
    task_id: String,
    run: ScheduledRun,
    task: ScheduledTask,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TasksChangedEvent {
    task_id: Option<String>,
    action: String,
}

fn emit_run(app: &AppHandle, task: &ScheduledTask, run: &ScheduledRun) {
    let _ = app.emit(
        "scheduled-task-run",
        TaskRunEvent { task_id: task.id.clone(), run: run.clone(), task: task.clone() },
    );
}

fn emit_changed(app: &AppHandle, task_id: Option<String>, action: &str) {
    let _ = app.emit(
        "scheduled-tasks-changed",
        TasksChangedEvent { task_id, action: action.to_string() },
    );
}

/// 广播定时任务创建的终端。
///
/// 桌面端创建的终端属于 `Pc`：浏览器在「会话不共享」时不能看到它，因此桌面模式下
/// 只推给 Tauri 窗口，只有开启共享才同时进入 EventBus（浏览器事件通道）。
/// 服务端创建的终端属于 `Web`，正常广播给所有已登录客户端。
fn emit_terminal_created(app: &AppHandle, payload: serde_json::Value) {
    #[cfg(feature = "desktop")]
    {
        let _ = tauri::Emitter::emit(app, "terminal-created", payload.clone());
        if crate::services::SettingsService::share_sessions_enabled() {
            let message = crate::runtime::RuntimeEvent {
                event: "terminal-created".to_string(),
                payload,
            };
            let _ = app.state::<crate::runtime::EventBus>().0.send(message);
        }
    }
    #[cfg(not(feature = "desktop"))]
    {
        let _ = app.emit("terminal-created", payload);
    }
}

/// 定时任务（项目配置 / Agent 终端）创建终端后统一补开标签：
/// `activate=false` 不抢当前焦点，`groupName` 让标签落入项目分组。
fn emit_created_terminal(app: &AppHandle, terminal_id: &str) {
    if let Some(info) = app
        .state::<TerminalService>()
        .list_terminals_info()
        .into_iter()
        .find(|info| info.id == terminal_id)
    {
        let group = info.group.clone();
        emit_terminal_created(
            app,
            serde_json::json!({
                "id": info.id,
                "profileId": info.profile_id,
                "profileName": info.profile_name,
                "terminalType": info.terminal_type,
                "owner": info.owner,
                "group": info.group,
                "groupName": group,
                "activate": false,
            }),
        );
    }
}

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------

fn store_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn storage_dir() -> Result<PathBuf> {
    let dir = PathService::require_data_dir()?.join("ScheduledTasks");
    fs::create_dir_all(&dir).map_err(|e| format!("创建定时任务目录失败：{e}"))?;
    Ok(dir)
}

fn tasks_path() -> Result<PathBuf> {
    Ok(storage_dir()?.join("tasks.json"))
}

fn runs_dir() -> Result<PathBuf> {
    let dir = storage_dir()?.join("runs");
    fs::create_dir_all(&dir).map_err(|e| format!("创建定时任务运行记录目录失败：{e}"))?;
    Ok(dir)
}

fn run_path(task_id: &str) -> Result<PathBuf> {
    // 任务 id 一律为 UUID；借用户输入的 id 拼路径前先校验，杜绝路径穿越。
    let id = Uuid::parse_str(task_id).map_err(|_| "定时任务标识无效".to_string())?;
    Ok(runs_dir()?.join(format!("{id}.json")))
}

#[derive(Serialize, Deserialize)]
struct TasksFile {
    version: u32,
    tasks: Vec<ScheduledTask>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum TasksFileCompat {
    Versioned(TasksFile),
    Legacy(Vec<ScheduledTask>),
}

pub(crate) fn load_defs() -> Result<Vec<ScheduledTask>> {
    let path = tasks_path()?;
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取定时任务失败：{e}"))?;
    match serde_json::from_slice::<TasksFileCompat>(&bytes) {
        Ok(TasksFileCompat::Versioned(file)) => Ok(file.tasks),
        Ok(TasksFileCompat::Legacy(tasks)) => Ok(tasks),
        Err(error) => Err(format!("定时任务文件格式无效：{error}")),
    }
}

fn save_defs(tasks: &[ScheduledTask]) -> Result<()> {
    let content = serde_json::to_vec_pretty(&TasksFile { version: 1, tasks: tasks.to_vec() })
        .map_err(|e| format!("编码定时任务失败：{e}"))?;
    crate::services::atomic_file::atomic_write(&tasks_path()?, &content)
        .map_err(|e| format!("保存定时任务失败：{e}"))
}

fn read_runs_unlocked(task_id: &str) -> Vec<ScheduledRun> {
    let Ok(path) = run_path(task_id) else { return Vec::new() };
    fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<ScheduledRun>>(&bytes).ok())
        .unwrap_or_default()
}

fn write_runs_unlocked(task_id: &str, runs: &[ScheduledRun]) -> Result<()> {
    let content = serde_json::to_vec(runs).map_err(|e| format!("编码运行记录失败：{e}"))?;
    crate::services::atomic_file::atomic_write(&run_path(task_id)?, &content)
        .map_err(|e| format!("保存运行记录失败：{e}"))
}

fn append_run(run: &ScheduledRun) {
    let Ok(_guard) = store_lock().lock() else { return };
    let mut runs = read_runs_unlocked(&run.task_id);
    runs.push(run.clone());
    if runs.len() > MAX_RUNS_PER_TASK {
        let excess = runs.len() - MAX_RUNS_PER_TASK;
        runs.drain(0..excess);
    }
    let _ = write_runs_unlocked(&run.task_id, &runs);
}

fn update_run(run: &ScheduledRun) {
    let Ok(_guard) = store_lock().lock() else { return };
    if load_defs().is_ok_and(|tasks| !tasks.iter().any(|task| task.id == run.task_id)) {
        return;
    }
    let mut runs = read_runs_unlocked(&run.task_id);
    match runs.iter_mut().find(|item| item.id == run.id) {
        Some(existing) => *existing = run.clone(),
        None => runs.push(run.clone()),
    }
    if runs.len() > MAX_RUNS_PER_TASK {
        let excess = runs.len() - MAX_RUNS_PER_TASK;
        runs.drain(0..excess);
    }
    let _ = write_runs_unlocked(&run.task_id, &runs);
}

pub fn read_runs(task_id: &str) -> Vec<ScheduledRun> {
    read_runs_unlocked(task_id)
}

fn touch_task(task_id: &str, last_run_at: i64) {
    let Ok(_guard) = store_lock().lock() else { return };
    let Ok(mut tasks) = load_defs() else { return };
    if let Some(task) = tasks.iter_mut().find(|task| task.id == task_id) {
        task.last_run_at = Some(last_run_at);
        let _ = save_defs(&tasks);
    }
}

// ---------------------------------------------------------------------------
// 运行态（内存）
// ---------------------------------------------------------------------------

/// Agent 任务的执行形态：派发时按「新会话形态」设置固化，运行期间不再变化，
/// 停止入口据此决定是停原生会话还是关终端（不依赖运行中再去读设置）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AgentRunMode {
    Native,
    Terminal,
}

#[derive(Debug, Clone)]
struct ActiveRun {
    run_id: String,
    mode: Option<AgentRunMode>,
    session_id: Option<String>,
    terminal_id: Option<String>,
    stop_requested: bool,
}

fn active() -> &'static Mutex<HashMap<String, ActiveRun>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, ActiveRun>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_active() -> std::sync::MutexGuard<'static, HashMap<String, ActiveRun>> {
    active().lock().unwrap_or_else(|error| error.into_inner())
}

fn active_run_id(task_id: &str) -> Option<String> {
    lock_active().get(task_id).map(|entry| entry.run_id.clone())
}

fn set_active_session(task_id: &str, run_id: &str, session_id: Option<String>, terminal_id: Option<String>) {
    if let Some(entry) = lock_active().get_mut(task_id) {
        if entry.run_id == run_id {
            entry.session_id = session_id;
            entry.terminal_id = terminal_id;
        }
    }
}

fn stop_requested(task_id: &str, run_id: &str) -> bool {
    lock_active()
        .get(task_id)
        .is_some_and(|entry| entry.run_id == run_id && entry.stop_requested)
}

fn remove_active(task_id: &str, run_id: &str) {
    let mut map = lock_active();
    if map.get(task_id).is_some_and(|entry| entry.run_id == run_id) {
        map.remove(task_id);
    }
}

fn last_manual() -> &'static Mutex<HashMap<String, i64>> {
    static LAST: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    LAST.get_or_init(|| Mutex::new(HashMap::new()))
}

fn manual_run_allowed(last: Option<i64>, now_ms: i64) -> bool {
    last.map_or(true, |last| now_ms - last >= MANUAL_DEDUP_MS)
}

#[derive(Debug, PartialEq, Eq)]
enum RunAdmission {
    Allowed,
    TaskRunning,
    GlobalLimit,
}

fn run_admission(active_same_task: bool, active_total: usize) -> RunAdmission {
    if active_same_task {
        RunAdmission::TaskRunning
    } else if active_total >= MAX_CONCURRENT_RUNS {
        RunAdmission::GlobalLimit
    } else {
        RunAdmission::Allowed
    }
}

// ---------------------------------------------------------------------------
// 时间计算
// ---------------------------------------------------------------------------

/// 返回严格晚于 `after` 的下一次计划时刻。
pub(crate) fn next_after(schedule: &TaskSchedule, after: DateTime<Utc>, tz: Tz) -> Option<DateTime<Utc>> {
    match schedule {
        TaskSchedule::Cron { expression } => {
            let schedule = crate::models::scheduled_task::parse_cron_schedule(expression).ok()?;
            schedule
                .after(&after.with_timezone(&tz))
                .next()
                .map(|value| value.with_timezone(&Utc))
        }
        TaskSchedule::Once { run_at } => {
            let utc = once_as_utc(run_at, tz)?;
            (utc > after).then_some(utc)
        }
    }
}

/// 返回 (最近一次已到期的计划时刻, 是否在宽限期内、应当执行)。
pub(crate) fn due_occurrence(task: &ScheduledTask, now: DateTime<Utc>) -> Option<(DateTime<Utc>, bool)> {
    let tz = parse_timezone(&task.timezone).ok()?;
    let anchor_ms = task.last_scheduled_at.unwrap_or(task.created_at);
    let anchor = Utc.timestamp_millis_opt(anchor_ms).single().unwrap_or(now);
    match &task.schedule {
        TaskSchedule::Once { run_at } => {
            let at = once_as_utc(run_at, tz)?;
            if at <= anchor || at > now {
                return None;
            }
            Some((at, now - at <= Duration::minutes(GRACE_MINUTES)))
        }
        TaskSchedule::Cron { .. } => {
            let first = next_after(&task.schedule, anchor, tz)?;
            if first > now {
                return None;
            }
            // 长时间停机后逐条迭代可能有几十万次。先检查宽限窗口内是否还有计划时刻：
            // 有（如每分钟任务）就只处理最近一次；宽限窗口内没有则可直接跳过本次补跑。
            let window_start = now - Duration::minutes(GRACE_MINUTES) - Duration::seconds(1);
            let mut latest = if first >= window_start {
                first
            } else {
                match next_after(&task.schedule, window_start, tz) {
                    Some(candidate) if candidate <= now => candidate,
                    _ => {
                        // 宽限窗口内没有计划时刻：本次不执行。锚点推进到 now 即可，
                        // 下一轮从当前时刻起算，不会把停机期间的时刻逐个补跑。
                        return Some((now, false));
                    }
                }
            };
            while let Some(next) = next_after(&task.schedule, latest, tz) {
                if next > now {
                    break;
                }
                latest = next;
            }
            Some((latest, now - latest <= Duration::minutes(GRACE_MINUTES)))
        }
    }
}

/// 未来最近一次运行时间（毫秒）；禁用任务由调用方决定是否展示。
pub(crate) fn next_run_at(task: &ScheduledTask, now: DateTime<Utc>) -> Option<i64> {
    let tz = parse_timezone(&task.timezone).ok()?;
    let anchor_ms = task
        .last_scheduled_at
        .unwrap_or(task.created_at)
        .max(now.timestamp_millis());
    let anchor = Utc.timestamp_millis_opt(anchor_ms).single()?;
    next_after(&task.schedule, anchor, tz).map(|value| value.timestamp_millis())
}

pub fn preview(expression: &str, timezone: &str, count: usize) -> Result<Vec<i64>> {
    let tz = parse_timezone(timezone)?;
    let schedule = crate::models::scheduled_task::parse_cron_schedule(expression)?;
    let count = count.clamp(1, 20);
    let mut cursor = Utc::now().with_timezone(&tz);
    let mut result = Vec::with_capacity(count);
    while result.len() < count {
        let Some(next) = schedule.after(&cursor).next() else { break };
        result.push(next.timestamp_millis());
        cursor = next;
    }
    if result.is_empty() {
        return Err("Cron 表达式在未来没有可执行时间，请检查".into());
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// 视图与 CRUD
// ---------------------------------------------------------------------------

/// 进程重启后运行记录里可能残留 running / waitingApproval：内存中的活动表已经清空，
/// 这些记录不应继续显示为执行中。只在读取视图时修正，不改写历史文件。
fn reconcile_run(mut run: ScheduledRun) -> ScheduledRun {
    if matches!(run.status.as_str(), "running" | "waitingApproval")
        && active_run_id(&run.task_id).as_deref() != Some(run.id.as_str())
    {
        run.status = "stopped".into();
        run.message = Some("执行已中断（应用已重启）".into());
        // 不伪造结束时间：真实收尾时刻未知，界面显示「—」比编造耗时要诚实。
    }
    run
}

fn view_for(task: ScheduledTask, now: DateTime<Utc>) -> ScheduledTaskView {
    let next_run_at = if task.enabled { next_run_at(&task, now) } else { None };
    let running_run_id = active_run_id(&task.id);
    let last_run = {
        let mut runs = read_runs_unlocked(&task.id);
        runs.pop().map(reconcile_run)
    };
    ScheduledTaskView { task, next_run_at, running_run_id, last_run }
}

pub fn list() -> Result<Vec<ScheduledTaskView>> {
    let tasks = load_defs()?;
    let now = Utc::now();
    Ok(tasks.into_iter().map(|task| view_for(task, now)).collect())
}

fn schedule_key(schedule: &TaskSchedule) -> String {
    match schedule {
        TaskSchedule::Cron { expression } => format!("cron:{}", expression.trim()),
        TaskSchedule::Once { run_at } => format!("once:{}", run_at.trim()),
    }
}

fn initial_once_anchor(task: &ScheduledTask, now_ms: i64) -> i64 {
    if let TaskSchedule::Once { run_at } = &task.schedule {
        if let Ok(tz) = parse_timezone(&task.timezone) {
            if let Some(at) = once_as_utc(run_at, tz) {
                let at_ms = at.timestamp_millis();
                if at_ms <= now_ms {
                    return at_ms - 1;
                }
            }
        }
    }
    now_ms
}

/// 在已校验输入上执行存储层的「读-改-写」。调用方负责传入当前项目 / Profile 列表。
fn persist_save(
    input: ScheduledTaskInput,
    projects: &[crate::commands::profile::Project],
    profiles: &[crate::models::Profile],
    now_ms: i64,
) -> Result<(ScheduledTask, bool)> {
    let _guard = store_lock().lock().unwrap_or_else(|error| error.into_inner());
    let mut tasks = load_defs()?;
    let existing_index = input
        .id
        .as_deref()
        .filter(|id| !id.is_empty())
        .and_then(|id| tasks.iter().position(|existing| existing.id == id));
    let allow_past_once = !input.enabled
        || existing_index.is_some_and(|index| {
            let old = &tasks[index];
            old.enabled && schedule_key(&input.schedule) == schedule_key(&old.schedule)
                && input.timezone.trim() == old.timezone
        });
    let mut task = crate::models::scheduled_task::validate_input_with_options(
        input,
        projects,
        profiles,
        allow_past_once,
    )?;
    let created = existing_index.is_none();
    match existing_index {
        Some(index) => {
            let old = &tasks[index];
            task.created_at = old.created_at;
            task.last_run_at = old.last_run_at;
            // 调度方式 / 时区变化或重新启用时重置锚点；仅改名、改 Prompt 不应改变调度。
            let schedule_changed =
                schedule_key(&task.schedule) != schedule_key(&old.schedule) || task.timezone != old.timezone;
            let reenabled = task.enabled && !old.enabled;
            task.last_scheduled_at = if schedule_changed {
                Some(initial_once_anchor(&task, now_ms))
            } else if reenabled {
                Some(activation_anchor(old, now_ms)?)
            } else {
                old.last_scheduled_at
            };
            task.updated_at = now_ms;
            tasks[index] = task.clone();
        }
        None => {
            if !task.id.is_empty() {
                return Err("定时任务不存在，可能已被删除".into());
            }
            if tasks.len() >= MAX_TASKS {
                return Err(format!("定时任务数量已达上限（{} 个）", MAX_TASKS));
            }
            task.id = Uuid::new_v4().to_string();
            task.created_at = now_ms;
            task.updated_at = now_ms;
            // 保存后不应立刻补跑创建之前的计划时刻；但「仅一次」落在当前分钟宽限窗口内时，
            // 将锚点置为 at - 1，确保下一次 tick 正常触发。
            task.last_scheduled_at = Some(initial_once_anchor(&task, now_ms));
            tasks.push(task.clone());
        }
    }
    save_defs(&tasks)?;
    Ok((task, created))
}

pub fn save(app: &AppHandle, input: ScheduledTaskInput) -> Result<ScheduledTaskView> {
    let projects = crate::commands::profile::get_projects()?;
    let profiles = ProfileService::get_all_profiles()?;
    let (task, created) = persist_save(input, &projects, &profiles, Utc::now().timestamp_millis())?;
    emit_changed(
        app,
        Some(task.id.clone()),
        if created { "created" } else { "updated" },
    );
    Ok(view_for(task, Utc::now()))
}

pub fn delete(app: &AppHandle, id: &str) -> Result<()> {
    let _guard = store_lock().lock().unwrap_or_else(|error| error.into_inner());
    if active_run_id(id).is_some() {
        return Err("定时任务正在执行中，请先停止后再删除".into());
    }
    let mut tasks = load_defs()?;
    let Some(index) = tasks.iter().position(|task| task.id == id) else {
        return Err("定时任务不存在，可能已被删除".into());
    };
    tasks.remove(index);
    save_defs(&tasks)?;
    if let Ok(path) = run_path(id) {
        let _ = fs::remove_file(path);
    }
    if let Ok(mut last) = last_manual().lock() {
        last.remove(id);
    }
    drop(_guard);
    emit_changed(app, Some(id.to_string()), "deleted");
    Ok(())
}

// Activation follows creation's one-minute tolerance for a recently elapsed single run.
// Cron resumes from now; a valid recent once run needs an at - 1 anchor to remain consumable.
fn activation_anchor(task: &ScheduledTask, now_ms: i64) -> Result<i64> {
    if let TaskSchedule::Once { run_at } = &task.schedule {
        let tz = parse_timezone(&task.timezone)?;
        let at = once_as_utc(run_at, tz).ok_or("单次执行时间无效，请修改计划后重试")?;
        let now = Utc.timestamp_millis_opt(now_ms).single().ok_or("当前调度时间无效")?;
        if at < now - Duration::minutes(1) {
            return Err("单次计划时间已过期，请修改执行时间或使用立即执行".into());
        }
        let anchor = task.last_scheduled_at.unwrap_or(task.created_at);
        if at <= now && anchor >= at.timestamp_millis() {
            return Err("单次计划已执行或已跳过，请修改执行时间或使用立即执行".into());
        }
    }
    Ok(initial_once_anchor(task, now_ms))
}

fn persist_enabled(id: &str, enabled: bool, now_ms: i64) -> Result<ScheduledTask> {
    let task = {
        let _guard = store_lock().lock().unwrap_or_else(|error| error.into_inner());
        let mut tasks = load_defs()?;
        let index = tasks
            .iter()
            .position(|task| task.id == id)
            .ok_or_else(|| "定时任务不存在，可能已被删除".to_string())?;
        let task = &mut tasks[index];
        if task.enabled == enabled { return Ok(task.clone()); }
        let next_anchor = if enabled { Some(activation_anchor(task, now_ms)?) } else { task.last_scheduled_at };
        task.enabled = enabled;
        // 重新启用时从当前时刻起算，避免停机期间错过的时间立即补跑。
        task.last_scheduled_at = next_anchor;
        task.updated_at = now_ms;
        let task = task.clone();
        save_defs(&tasks)?;
        task
    };
    Ok(task)
}

pub fn set_enabled(app: &AppHandle, id: &str, enabled: bool) -> Result<ScheduledTaskView> {
    let task = persist_enabled(id, enabled, Utc::now().timestamp_millis())?;
    emit_changed(app, Some(id.to_string()), if enabled { "enabled" } else { "disabled" });
    Ok(view_for(task, Utc::now()))
}

pub fn runs(id: &str, limit: Option<usize>) -> Result<Vec<ScheduledRun>> {
    let mut runs = read_runs(id);
    runs.reverse();
    if let Some(limit) = limit {
        runs.truncate(limit);
    }
    Ok(runs.into_iter().map(reconcile_run).collect())
}

pub fn options() -> Result<ScheduledTaskOptions> {
    Ok(ScheduledTaskOptions {
        projects: crate::commands::profile::get_projects()?,
        profiles: ProfileService::get_all_profiles()?,
        catalog: ai_catalog_service::catalog()?,
    })
}

// ---------------------------------------------------------------------------
// 调度循环
// ---------------------------------------------------------------------------

static STARTED: AtomicBool = AtomicBool::new(false);

pub fn start(app: AppHandle) {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    crate::runtime::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(TICK_SECONDS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            let tick_app = app.clone();
            match crate::runtime::async_runtime::spawn_blocking(move || tick(&tick_app)).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => eprintln!("定时任务调度失败：{error}"),
                Err(error) => eprintln!("定时任务调度任务失败：{error}"),
            }
        }
    });
}

enum TickAction {
    Run(ScheduledTask),
    Skip(ScheduledTask, String),
}

fn tick(app: &AppHandle) -> Result<()> {
    let now = Utc::now();
    let (actions, changed) = {
        let _guard = store_lock().lock().unwrap_or_else(|error| error.into_inner());
        let mut tasks = load_defs()?;
        let mut actions = Vec::new();
        let mut changed = false;
        for task in tasks.iter_mut().filter(|task| task.enabled) {
            let Some((latest, should_run)) = due_occurrence(task, now) else { continue };
            let latest_ms = latest.timestamp_millis();
            task.last_scheduled_at = Some(latest_ms);
            let once = task.schedule.is_once();
            if once {
                // 仅一次任务消费后自动停止，无论是否在宽限期内。
                task.enabled = false;
            }
            changed = true;
            if should_run {
                actions.push(TickAction::Run(task.clone()));
            } else if once {
                actions.push(TickAction::Skip(task.clone(), "已错过计划时间".into()));
            }
        }
        if changed {
            save_defs(&tasks)?;
        }
        (actions, changed)
    };
    if changed {
        emit_changed(app, None, "scheduled");
    }
    for action in actions {
        match action {
            TickAction::Run(task) => match dispatch(app, task.clone(), "scheduled") {
                Ok(_) => {}
                Err(RunAdmission::TaskRunning) => {
                    record_skipped(app, &task, "任务正在运行，本次已跳过");
                }
                Err(RunAdmission::GlobalLimit) => {
                    record_skipped(app, &task, "同时执行的定时任务已达上限，本次已跳过");
                }
                Err(RunAdmission::Allowed) => {}
            },
            TickAction::Skip(task, message) => record_skipped(app, &task, &message),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

fn new_run(task: &ScheduledTask, trigger: &str) -> ScheduledRun {
    let (agent, model) = match &task.target {
        TaskTarget::AgentPrompt { agent, model, .. } => (Some(agent.clone()), model.clone()),
        TaskTarget::ProjectProfile { .. } => (None, None),
    };
    ScheduledRun {
        id: Uuid::new_v4().to_string(),
        task_id: task.id.clone(),
        task_name: task.name.clone(),
        trigger: trigger.to_string(),
        status: "running".to_string(),
        started_at: Utc::now().timestamp_millis(),
        finished_at: None,
        message: None,
        terminal_id: None,
        session_id: None,
        agent,
        provider_name: None,
        model,
        input_tokens: None,
        output_tokens: None,
    }
}

fn record_skipped(app: &AppHandle, task: &ScheduledTask, message: &str) {
    let mut run = new_run(task, "scheduled");
    run.status = "skipped".to_string();
    run.finished_at = Some(run.started_at);
    run.message = Some(message.to_string());
    append_run(&run);
    emit_run(app, task, &run);
}

/// 原子地占用运行名额：单任务串行 + 全局并发上限在同一把锁内判定，
/// 避免调度 tick 与手动运行同时通过检查而超限。
fn try_admit(
    task_id: &str,
    run_id: &str,
    mode: Option<AgentRunMode>,
) -> std::result::Result<(), RunAdmission> {
    let mut map = lock_active();
    match run_admission(map.contains_key(task_id), map.len()) {
        RunAdmission::Allowed => {
            map.insert(
                task_id.to_string(),
                ActiveRun {
                    run_id: run_id.to_string(),
                    mode,
                    session_id: None,
                    terminal_id: None,
                    stop_requested: false,
                },
            );
            Ok(())
        }
        other => Err(other),
    }
}

fn agent_run_mode(task: &ScheduledTask) -> Option<AgentRunMode> {
    match &task.target {
        TaskTarget::ProjectProfile { .. } => None,
        // 原生会话开启时，Claude / Codex / Antigravity（ACP）均走原生会话。
        TaskTarget::AgentPrompt { .. } => {
            Some(if !SettingsService::get_settings().native_chat_sessions {
                AgentRunMode::Terminal
            } else {
                AgentRunMode::Native
            })
        }
    }
}

fn dispatch(app: &AppHandle, task: ScheduledTask, trigger: &str) -> std::result::Result<ScheduledRun, RunAdmission> {
    let run = new_run(&task, trigger);
    // 先登记活动运行，再写运行记录：其它客户端在两次写之间读取列表时，
    // 不会把刚创建、马上就要执行的记录误判为「应用重启导致的中断」。
    let mode = agent_run_mode(&task);
    try_admit(&task.id, &run.id, mode)?;
    append_run(&run);
    emit_run(app, &task, &run);

    let task_for_run = task.clone();
    let run_for_run = run.clone();
    let app_for_run = app.clone();
    crate::runtime::async_runtime::spawn(async move {
        let outcome = match &task_for_run.target {
            TaskTarget::ProjectProfile { .. } => {
                run_profile(app_for_run.clone(), &task_for_run, &run_for_run).await
            }
            TaskTarget::AgentPrompt { .. } => {
                run_agent(app_for_run.clone(), &task_for_run, &run_for_run, mode.unwrap_or(AgentRunMode::Native)).await
            }
        };
        finish_run(app_for_run, task_for_run, run_for_run, outcome).await;
    });
    Ok(run)
}

include!("runner.rs");
include!("storage.rs");

#[cfg(test)]
mod tests;
