//! 多 Agent 持久任务编排服务（P0/P1）：
//! - 独立编排聚合原子持久化（`<dataDir>/Orchestrations/<id>.json`），不塞进父会话聊天记录；
//! - 服务端事实来源：DAG 就绪、逻辑任务/尝试围栏、阶段决策门、结构化交付与审阅、
//!   收件箱投影/回执、Worktree 准备阶段与清理保护；
//! - 锁序：绝不嵌套持有会话锁与编排锁；锁内只改内存并落盘，外部效果（创建子会话、
//!   发送唤醒、Git 子进程）一律在释放编排锁后执行。
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::models::ai_chat::{AiDelegationContext, AgentSelection};
use crate::models::orchestration::*;
use crate::services::ai_chat_service;
use crate::services::PathService;

mod attempts;
mod deliveries;
mod gates;
mod graph;
mod inbox;
mod store;
mod wake;
mod worktrees;
#[cfg(test)]
mod tests;

pub use attempts::{
    cancel_task, get_orchestration, on_child_session_event, reconcile_orchestration,
};
pub use deliveries::submit_report;
pub use gates::{answer_gate, record_tool_approval_receipt};
pub use graph::plan_tasks;
pub use inbox::inbox_snapshot;
pub use worktrees::cleanup_worktree;
pub use attempts::{dispatch_attempt, retry_task, ChildSessionEvent, DispatchOptions, DispatchOutcome};

type Result<T> = std::result::Result<T, String>;

/// 结构化编排错误：`code` 用于跨端 HTTP 409/400 与 MCP 错误码，`message` 面向用户。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OrchError {
    pub code: String,
    pub message: String,
}

impl OrchError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into() }
    }
    /// 兼容现有返回 `Result<_, String>` 的命令/服务边界：`code:message`。
    pub fn into_string(self) -> String {
        format!("{}:{}", self.code, self.message)
    }
}

impl std::fmt::Display for OrchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.code, self.message)
    }
}

pub(crate) type OrchResult<T> = std::result::Result<T, OrchError>;

pub(crate) fn orch_err<T>(code: &str, message: impl Into<String>) -> OrchResult<T> {
    Err(OrchError::new(code, message))
}

pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(crate) fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", &Uuid::new_v4().simple().to_string()[..12])
}

pub(crate) fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    hex::encode(digest)
}

/// 由幂等键生成确定性 UUID 格式的 requestId（`send` 要求合法 UUID）。
pub(crate) fn deterministic_uuid(key: &str) -> String {
    let digest = Sha256::digest(key.as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    Uuid::from_bytes(bytes).to_string()
}

pub(crate) fn task_by_id<'a>(o: &'a Orchestration, task_id: &str) -> Option<&'a LogicalTask> {
    o.tasks.iter().find(|t| t.id == task_id)
}

pub(crate) fn task_by_key<'a>(o: &'a Orchestration, key: &str) -> Option<&'a LogicalTask> {
    o.tasks.iter().find(|t| t.key == key)
}

pub(crate) fn task_by_id_mut<'a>(o: &'a mut Orchestration, task_id: &str) -> Option<&'a mut LogicalTask> {
    o.tasks.iter_mut().find(|t| t.id == task_id)
}

pub(crate) fn attempt_by_id<'a>(o: &'a Orchestration, attempt_id: &str) -> Option<&'a TaskAttempt> {
    o.attempts.iter().find(|a| a.id == attempt_id)
}

pub(crate) fn attempt_by_id_mut<'a>(o: &'a mut Orchestration, attempt_id: &str) -> Option<&'a mut TaskAttempt> {
    o.attempts.iter_mut().find(|a| a.id == attempt_id)
}

impl Orchestration {
    pub(crate) fn all_attempts(&self) -> Vec<TaskAttempt> {
        self.attempts.clone()
    }
}

/// 尝试索引：child_session_id -> (orchestration_id, attempt_id)。
static ATTEMPT_INDEX: OnceLock<Mutex<HashMap<String, (String, String)>>> = OnceLock::new();
fn attempt_index() -> &'static Mutex<HashMap<String, (String, String)>> {
    ATTEMPT_INDEX.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn index_attempt(o: &Orchestration, attempt: &TaskAttempt) {
    if let Some(child) = attempt.child_session_id.as_deref() {
        if let Ok(mut map) = attempt_index().lock() {
            if map.len() > 4096 { map.clear(); }
            map.insert(child.to_string(), (o.id.clone(), attempt.id.clone()));
        }
    }
}

pub(crate) fn index_orchestration(o: &Orchestration) {
    for attempt in o.all_attempts() {
        index_attempt(o, &attempt);
    }
}

pub fn find_attempt_by_child_session(owner: &str, child_session_id: &str) -> Option<(String, String)> {
    if let Ok(map) = attempt_index().lock() {
        if let Some(found) = map.get(child_session_id) {
            return Some(found.clone());
        }
    }
    // 进程重启后索引为空：扫描当前账号的编排文件补齐。
    let items = store::list_owner_orchestrations(owner).ok()?;
    for o in items {
        for attempt in o.all_attempts() {
            index_attempt(&o, &attempt);
            if attempt.child_session_id.as_deref() == Some(child_session_id) {
                return Some((o.id.clone(), attempt.id.clone()));
            }
        }
    }
    None
}

pub(crate) fn summary_of(o: &Orchestration) -> AiOrchestrationSummary {
    let mut summary = AiOrchestrationSummary {
        id: o.id.clone(),
        status: o.status.clone(),
        revision: o.revision,
        plan_revision: o.plan_revision,
        updated_at: o.updated_at,
        task_count: o.tasks.len(),
        ..Default::default()
    };
    for task in &o.tasks {
        match graph::task_status(o, task) {
            "completed" => summary.completed_count += 1,
            "blocked" | "failed" | "interrupted" => summary.blocked_count += 1,
            "waiting_decision" => summary.waiting_decision_count += 1,
            "awaiting_review" | "changes_requested" => summary.awaiting_review_count += 1,
            "running" => summary.running_count += 1,
            _ => {}
        }
    }
    summary
}

/// 读取编排所属项目路径（用于 Web 侧项目范围过滤）。
pub fn orchestration_project_path(owner: &str, id: &str) -> Option<String> {
    store::snapshot(owner, id).ok().map(|o| o.project_path)
}

/// 逻辑任务派生状态字符串（跨端/MCP 统一标签）。
pub fn task_status_label(o: &Orchestration, task: &LogicalTask) -> String {
    graph::task_status(o, task).to_string()
}

/// 持久化完成后同步父会话摘要投影并投递 outbox（不持有编排锁）。
pub(crate) fn after_commit(owner: &str, orch_id: &str) {
    let Ok(snapshot) = get_orchestration(owner, orch_id) else { return };
    sync_parent_projection(owner, &snapshot);
    if !wake::flush_deferred() {
        wake::flush_outbox(owner, orch_id, false);
    }
}

pub(crate) fn sync_parent_projection(owner: &str, o: &Orchestration) {
    let summary = summary_of(o);
    let _ = ai_chat_service::update_orchestration_summary(&o.parent_session_id, owner, Some(summary));
}

/// 父会话冻结的编排上下文（主控配置、用户显式选择与原始请求）。
pub(crate) fn parent_context(parent_id: &str, owner: &str) -> OrchResult<AiDelegationContext> {
    ai_chat_service::orchestration_parent_context(parent_id, owner)
        .map_err(|e| OrchError::new("parent_unavailable", e))
}


/// 标记某任务的传递后继为上游阻塞（取消/拒绝后后继保持锁定）。
pub(crate) fn mark_dependents_blocked(o: &mut Orchestration, root_task_id: &str, reason: BlockReason) -> bool {
    let mut frontier = vec![root_task_id.to_string()];
    let mut changed = false;
    while let Some(current) = frontier.pop() {
        let dependents: Vec<String> = o.tasks.iter()
            .filter(|t| t.depends_on.iter().any(|d| d == &current))
            .map(|t| (t.id.clone(), t.depends_on.clone()))
            .filter(|(id, _)| {
                o.tasks.iter().find(|t| t.id == *id).is_some_and(|t| {
                    t.execution_status == "pending" && t.block_reason.is_none()
                })
            })
            .map(|(id, _)| id)
            .collect();
        for dep_id in dependents {
            if let Some(task) = o.tasks.iter_mut().find(|t| t.id == dep_id) {
                task.block_reason = Some(reason.clone());
                task.updated_at = now_ms();
                task.revision = task.revision.saturating_add(1);
                changed = true;
                frontier.push(dep_id);
            }
        }
    }
    changed
}

/// 任务相关的已开启/待开启决策门在任务取消/失败时作废。
pub(crate) fn cancel_task_gates(o: &mut Orchestration, task_id: &str, keep_gate_id: Option<&str>) -> bool {
    let mut changed = false;
    let gate_ids: Vec<String> = o.tasks.iter().find(|t| t.id == task_id)
        .map(|t| t.gates.iter().map(|b| b.gate_id.clone()).collect())
        .unwrap_or_default();
    for gate_id in gate_ids {
        if Some(gate_id.as_str()) == keep_gate_id { continue; }
        if let Some(gate) = o.gates.iter_mut().find(|g| g.id == gate_id) {
            if matches!(gate.status.as_str(), "open" | "pending") {
                gate.status = "cancelled".into();
                changed = true;
            }
        }
    }
    changed
}

/// 构造编排发往父会话的定向唤醒文本（紧凑，不轮询）。
pub(crate) fn format_wake_event(o: &Orchestration, kind: &str, task_key: &str, attempt: Option<&TaskAttempt>, body: &str) -> String {
    let attempt_part = attempt.map(|a| format!(" attemptId=\"{}\" attemptNo=\"{}\"", a.id, a.attempt_no)).unwrap_or_default();
    format!(
        "<orchestration_event planId=\"{}\" event=\"{}\" taskKey=\"{}\"{}>\n{}\n</orchestration_event>\n这是服务端编排事实与受影响步骤的定向通知：不要轮询；按服务端任务状态决定是否派发后继或审阅，必要时用 tb_task_status 查询。",
        o.id, kind, task_key, attempt_part, body,
    )
}
