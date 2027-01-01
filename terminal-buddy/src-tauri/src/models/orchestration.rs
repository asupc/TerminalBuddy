//! 多 Agent 持久任务编排聚合（P0/P1）：任务依赖图、尝试围栏、阶段决策门、结构化交付与审阅、
//! 收件箱投影与处理回执、Worktree 记录。独立文件原子持久化，不写入父会话聊天记录。
use serde::{Deserialize, Serialize};

use super::ai_chat::{AgentSelection, PendingInput};

pub const ORCHESTRATION_SCHEMA_VERSION: u32 = 1;

/// 父会话元数据里携带的轻量编排摘要（不包含完整任务图/子会话消息）。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct AiOrchestrationSummary {
    pub id: String,
    pub status: String,
    pub revision: u64,
    pub plan_revision: u64,
    pub updated_at: i64,
    pub task_count: usize,
    pub completed_count: usize,
    pub blocked_count: usize,
    pub waiting_decision_count: usize,
    pub awaiting_review_count: usize,
    pub running_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Orchestration {
    pub id: String,
    pub schema_version: u32,
    pub owner: String,
    pub parent_session_id: String,
    pub project_path: String,
    /// active | waiting_human | blocked | completed | cancelled | failed
    pub status: String,
    pub revision: u64,
    pub plan_revision: u64,
    pub created_at: i64,
    pub updated_at: i64,
    pub main_target: AgentSelection,
    pub requested_targets: Vec<AgentSelection>,
    pub original_request: Option<PendingInput>,
    /// 声明/修订计划时的幂等键，用于 `planId + clientRequestId` 去重。
    pub plan_client_request_id: Option<String>,
    pub tasks: Vec<LogicalTask>,
    pub attempts: Vec<TaskAttempt>,
    pub gates: Vec<StageGate>,
    pub deliveries: Vec<Delivery>,
    pub reviews: Vec<Review>,
    pub worktrees: Vec<WorktreeRecord>,
    pub outbox: Vec<WakeOutboxItem>,
    pub inbox_receipts: Vec<InboxReceipt>,
    /// 已完成的显式取消/失败计数等审计字段保持可选，方便扩展。
    pub reconciled_at: Option<i64>,
}

impl Default for Orchestration {
    fn default() -> Self {
        Self {
            id: String::new(),
            schema_version: ORCHESTRATION_SCHEMA_VERSION,
            owner: String::new(),
            parent_session_id: String::new(),
            project_path: String::new(),
            status: "active".into(),
            revision: 0,
            plan_revision: 0,
            created_at: 0,
            updated_at: 0,
            main_target: AgentSelection::default(),
            requested_targets: Vec::new(),
            original_request: None,
            plan_client_request_id: None,
            tasks: Vec::new(),
            attempts: Vec::new(),
            gates: Vec::new(),
            deliveries: Vec::new(),
            reviews: Vec::new(),
            worktrees: Vec::new(),
            outbox: Vec::new(),
            inbox_receipts: Vec::new(),
            reconciled_at: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GateBinding {
    pub gate_id: String,
    /// before_start | before_accept
    pub phase: String,
    /// plan_approval | review_approval | custom
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct BlockReason {
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LogicalTask {
    pub id: String,
    /// 编排内唯一、主控可见稳定键。
    pub key: String,
    pub title: String,
    pub brief: String,
    pub role: String,
    /// 创建任务时按显式选择冻结的执行目标。
    pub target: AgentSelection,
    /// 目标是否来自用户显式选择（为 false 时才允许显式重试覆盖目标）。
    pub target_explicit: bool,
    /// 依赖的逻辑任务 id（无环 DAG）。
    pub depends_on: Vec<String>,
    pub review_required: bool,
    pub gates: Vec<GateBinding>,
    /// pending | running | completed | failed | interrupted | cancelled
    pub execution_status: String,
    /// not_required | pending | changes_requested | approved
    pub review_status: String,
    pub current_attempt_id: Option<String>,
    pub attempt_ids: Vec<String>,
    pub latest_delivery_id: Option<String>,
    pub accepted_delivery_id: Option<String>,
    pub block_reason: Option<BlockReason>,
    /// 审阅角色任务已提交结构化审阅报告。
    pub review_submitted: bool,
    pub revision: u64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ExecutionOutcome {
    /// completed | failed | cancelled | interrupted
    pub kind: String,
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub evidence_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskFailure {
    /// spawn_failed | worktree_failed | agent_error | provider_unavailable | rate_limit_exhausted |
    /// user_stopped | restart_interrupted | delivery_missing | delivery_invalid | gate_rejected | ...
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_session_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_error: Option<String>,
    pub at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LateEventAudit {
    pub event_id: String,
    pub child_session_id: String,
    pub kind: String,
    pub received_at: i64,
}

/// 持久化停止意图：先落盘意图并尝试停止子会话，确认停止后才写入 cancelled 终态。
/// 旧快照缺省为 None（`status == "cancelled"` 无意图的旧数据由对账继续确认/补偿）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct StopIntent {
    pub requested_at: i64,
    pub reason: String,
    #[serde(default)]
    pub client: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    /// 最近一次停止失败原因与尝试次数（重启对账继续重试停止，不当作已停止）。
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub last_attempt_at: Option<i64>,
    #[serde(default)]
    pub attempts: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskAttempt {
    pub id: String,
    pub task_id: String,
    /// 从 1 递增。
    pub attempt_no: u32,
    pub idempotency_key: Option<String>,
    pub child_session_id: Option<String>,
    /// 父会话 agents[] 中的 task_id（继续 deleg- 前缀）。
    pub agent_task_id: Option<String>,
    pub selection: AgentSelection,
    pub permission_mode: Option<String>,
    /// shared | worktree
    pub isolation: String,
    /// new | shared | reuseAttempt:<id>
    pub worktree_choice: Option<String>,
    pub worktree_id: Option<String>,
    pub baseline_branch: Option<String>,
    pub baseline_commit: Option<String>,
    pub workspace_path: Option<String>,
    /// created | dispatched | running | waiting_approval | waiting_input |
    /// completed | failed | cancelled | interrupted | needs_reconciliation
    pub status: String,
    pub execution_outcome: Option<ExecutionOutcome>,
    pub failure: Option<TaskFailure>,
    pub delivery_id: Option<String>,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub superseded_by: Option<String>,
    pub late_events: Vec<LateEventAudit>,
    /// 最近一次已处理事件指纹（防重复终态/状态回流）。
    pub last_event_stamp: Option<String>,
    /// 已持久化的取消/停止意图（确认停止前不写 cancelled 终态）。
    #[serde(default)]
    pub stop_intent: Option<StopIntent>,
}

impl TaskAttempt {
    pub fn is_terminal(&self) -> bool {
        matches!(self.status.as_str(), "completed" | "failed" | "cancelled" | "interrupted")
    }

    pub fn is_active(&self) -> bool {
        matches!(self.status.as_str(), "created" | "dispatched" | "running" | "waiting_approval" | "waiting_input")
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GateDecidedBy {
    pub owner: String,
    /// desktop | web | android | mcp | unknown
    pub client: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_label: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GateDecision {
    /// approved | rejected | changes_requested
    pub decision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_brief: Option<String>,
    pub decided_by: GateDecidedBy,
    pub decided_at: i64,
    pub receipt_id: String,
    pub request_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct StageGate {
    pub id: String,
    pub task_id: String,
    /// before_start | before_accept
    pub phase: String,
    /// plan_approval | review_approval | custom
    pub kind: String,
    pub prompt: String,
    /// 前置 deliveryId/attemptId/摘要快照引用，不复制完整正文。
    pub input_refs: Vec<String>,
    /// pending | open | approved | rejected | changes_requested | superseded | cancelled
    pub status: String,
    pub revision: u64,
    pub round: u32,
    pub opened_at: Option<i64>,
    pub decided_at: Option<i64>,
    pub decision: Option<GateDecision>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DeliveryBaseline {
    pub base_branch: Option<String>,
    pub base_commit: String,
    /// shared | worktree
    pub isolation: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DeliveryChangeRef {
    pub branch: Option<String>,
    pub path: String,
    pub head_commit: String,
    pub dirty: bool,
    pub diff_digest: String,
    pub stat: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DeliveryTest {
    pub command: String,
    /// passed | failed | not_run
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DeliveryReportRef {
    pub child_session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Delivery {
    pub id: String,
    pub task_id: String,
    pub attempt_id: String,
    pub round: u32,
    pub submitted_at: i64,
    pub baseline: DeliveryBaseline,
    pub change_ref: DeliveryChangeRef,
    pub tests: Vec<DeliveryTest>,
    pub known_issues: Vec<String>,
    pub summary: String,
    pub report_ref: DeliveryReportRef,
    pub previous_delivery_id: Option<String>,
    /// 服务端计算的变更指纹：baseCommit + headCommit + 工作树差异。
    pub change_digest: String,
    pub idempotency_key: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Review {
    pub id: String,
    pub task_id: String,
    pub delivery_id: String,
    pub reviewer_task_id: String,
    pub reviewer_attempt_id: String,
    /// approved | changes_requested | rejected
    pub decision: String,
    pub comments: String,
    /// 必须等于目标 Delivery.changeDigest。
    pub referenced_change_digest: String,
    pub created_at: i64,
    pub receipt_id: String,
    pub idempotency_key: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WorktreeStageError {
    pub stage: String,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WorktreeRecord {
    pub id: String,
    pub orchestration_id: Option<String>,
    pub task_id: Option<String>,
    pub attempt_id: Option<String>,
    pub session_id: Option<String>,
    pub origin_repo: String,
    pub base_branch: Option<String>,
    pub base_commit: String,
    /// 创建前主工作区是否存在未提交改动（只记录边界，不搬运/不 stash）。
    pub source_dirty: bool,
    pub source_status_summary: Option<String>,
    pub branch: String,
    pub path: String,
    /// planned | creating | created | initializing | initialized | agent_starting | agent_started |
    /// active | cleanup_pending | merged | cleaned | retained | cleanup_blocked | failed
    pub stage: String,
    pub stage_error: Option<WorktreeStageError>,
    pub created_at: i64,
    pub updated_at: i64,
    pub initialized_at: Option<i64>,
    pub agent_started_at: Option<i64>,
    pub cleanup_checked_at: Option<i64>,
    pub last_checked_dirty: Option<bool>,
    pub last_checked_unmerged: Option<bool>,
    pub cleanup_reason: Option<BlockReason>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WakeOutboxItem {
    pub id: String,
    /// 幂等键：同一事实只醒一次。
    pub key: String,
    pub kind: String,
    pub parent_session_id: String,
    pub text: String,
    pub created_at: i64,
    pub attempts: u32,
    pub delivered_at: Option<i64>,
    /// 失败后的下次可重试时间（指数退避，避免恢复流程无界空转）。
    #[serde(default)]
    pub next_attempt_at: Option<i64>,
    #[serde(default)]
    pub last_error: Option<String>,
    pub request_id: String,
    pub gate_id: Option<String>,
    pub task_id: Option<String>,
    pub receipt_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct InboxReceipt {
    pub receipt_id: String,
    pub item_id: String,
    pub kind: String,
    pub orchestration_id: String,
    /// 编排父会话（真实父会话标识，便于跨端回执定位与权限核对）。
    #[serde(default)]
    pub parent_session_id: Option<String>,
    pub task_id: Option<String>,
    pub attempt_id: Option<String>,
    pub child_session_id: Option<String>,
    pub gate_id: Option<String>,
    pub delivery_id: Option<String>,
    pub review_id: Option<String>,
    pub decision: String,
    pub feedback: Option<String>,
    pub resolved_by: String,
    pub client: String,
    pub resolved_at: i64,
    pub effect_ref: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct InboxDeepLink {
    pub session_id: String,
    pub task_id: Option<String>,
    pub attempt_id: Option<String>,
    /// task | attempt | gate | delivery | review | approval
    pub focus: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_id: Option<String>,
}

/// 服务端从持久编排/会话状态实时投影的收件箱条目，不作为独立事实落盘。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct InboxItem {
    pub id: String,
    /// tool_approval | business_question | stage_gate | task_blocked | delivery_review
    pub kind: String,
    /// open | resolved
    pub status: String,
    pub revision: u64,
    pub orchestration_id: Option<String>,
    /// 编排父会话（真实父会话标识，供跨端精确深链定位编排面板）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    pub task_id: Option<String>,
    pub attempt_id: Option<String>,
    pub child_session_id: Option<String>,
    pub gate_id: Option<String>,
    pub delivery_id: Option<String>,
    pub approval_id: Option<String>,
    pub review_id: Option<String>,
    pub title: String,
    pub summary: String,
    pub project_path: String,
    pub updated_at: i64,
    pub deep_link: InboxDeepLink,
    pub receipt: Option<InboxReceipt>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct InboxSnapshot {
    pub revision: u64,
    pub items: Vec<InboxItem>,
    pub receipts: Vec<InboxReceipt>,
}

// ---------- 请求/响应 DTO ----------

#[derive(Clone, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PlanTaskGateInput {
    pub phase: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PlanTaskInput {
    pub key: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub brief: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub target: Option<AgentSelection>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub review_required: Option<bool>,
    #[serde(default)]
    pub gates: Vec<PlanTaskGateInput>,
}

#[derive(Clone, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PlanTasksRequest {
    #[serde(default)]
    pub plan_id: Option<String>,
    #[serde(default)]
    pub client_request_id: Option<String>,
    #[serde(default)]
    pub base_plan_revision: Option<u64>,
    #[serde(default)]
    pub tasks: Vec<PlanTaskInput>,
}

#[derive(Clone, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GateAnswerRequest {
    pub request_id: String,
    #[serde(default)]
    pub expected_revision: Option<u64>,
    /// approved | rejected | changes_requested
    pub decision: String,
    #[serde(default)]
    pub feedback: Option<String>,
    #[serde(default)]
    pub modified_brief: Option<String>,
    #[serde(default)]
    pub client: Option<String>,
    #[serde(default)]
    pub device_label: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GateAnswerResult {
    pub orchestration_id: String,
    pub gate_id: String,
    pub task_id: String,
    pub status: String,
    pub decision: String,
    pub receipt_id: String,
    pub gate_revision: u64,
    pub task_status: String,
    pub revision: u64,
}

#[derive(Clone, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskRetryRequest {
    pub request_id: String,
    /// 必须精确匹配任务当前尝试；缺省时要求任务当前尝试已终态也可重试（仍会校验）。
    #[serde(default)]
    pub retry_of_attempt_id: Option<String>,
    #[serde(default)]
    pub isolation: Option<String>,
    #[serde(default)]
    pub worktree_choice: Option<String>,
    /// 仅当任务未绑定用户显式目标时允许显式覆盖。
    #[serde(default)]
    pub target: Option<AgentSelection>,
    #[serde(default)]
    pub client: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskCancelRequest {
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub client: Option<String>,
    #[serde(default)]
    pub device_label: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WorktreeCleanupResult {
    pub worktree_id: String,
    pub stage: String,
    pub removed: bool,
    pub reason: Option<BlockReason>,
    pub dirty: Option<bool>,
    pub unmerged: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskReportRequest {
    /// delivery | review
    pub kind: String,
    #[serde(default)]
    pub client_request_id: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub tests: Vec<DeliveryTest>,
    #[serde(default)]
    pub known_issues: Vec<String>,
    /// 审阅字段
    #[serde(default)]
    pub delivery_id: Option<String>,
    #[serde(default)]
    pub decision: Option<String>,
    #[serde(default)]
    pub comments: Option<String>,
    #[serde(default)]
    pub change_digest: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskReportResult {
    pub kind: String,
    pub delivery_id: Option<String>,
    pub review_id: Option<String>,
    pub change_digest: Option<String>,
    pub task_id: String,
    pub task_status: String,
    pub receipt_id: Option<String>,
    pub duplicate: bool,
    pub orchestration_revision: u64,
}

/// 创建委托尝试时的编排绑定信息（由 `DelegatedChildCreate` 携带）。
#[derive(Clone, Debug, Default)]
pub struct OrchestrationOriginSpec {
    pub orchestration_id: String,
    pub logical_task_id: String,
    pub attempt_id: String,
    pub attempt_no: u32,
}
