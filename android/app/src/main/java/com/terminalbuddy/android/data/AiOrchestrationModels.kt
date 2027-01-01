package com.terminalbuddy.android.data

import kotlinx.serialization.Serializable
import java.util.UUID

/** 生成幂等请求标识：同一次决策重试时应复用调用方持有的值。 */
fun newOrchestrationRequestId(): String = UUID.randomUUID().toString()

/**
 * 持久任务编排 DTO：与 `src-tauri/src/models/orchestration.rs` 的 camelCase 结构一致。
 * 所有集合/可选字段都带默认值，旧服务端缺省字段时可正常解码；未知字段由 ApiJson 忽略。
 */
@Serializable
data class AiOrchestrationSummary(
    val id: String = "",
    val status: String = "active",
    val revision: Long = 0,
    val planRevision: Long = 0,
    val updatedAt: Long = 0,
    val taskCount: Int = 0,
    val completedCount: Int = 0,
    val blockedCount: Int = 0,
    val waitingDecisionCount: Int = 0,
    val awaitingReviewCount: Int = 0,
    val runningCount: Int = 0,
) {
    val statusLabel get() = orchestrationStatusLabel(status)
}

@Serializable
data class AiOrchestration(
    val id: String = "",
    val schemaVersion: Int = 1,
    val parentSessionId: String = "",
    val projectPath: String = "",
    val status: String = "active",
    val revision: Long = 0,
    val planRevision: Long = 0,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val tasks: List<AiLogicalTask> = emptyList(),
    val attempts: List<AiTaskAttempt> = emptyList(),
    val gates: List<AiStageGate> = emptyList(),
    val deliveries: List<AiDelivery> = emptyList(),
    val reviews: List<AiReview> = emptyList(),
    val worktrees: List<AiWorktreeRecord> = emptyList(),
    val inboxReceipts: List<AiInboxReceipt> = emptyList(),
    val reconciledAt: Long? = null,
) {
    val statusLabel get() = orchestrationStatusLabel(status)
    fun attemptsFor(taskId: String): List<AiTaskAttempt> =
        attempts.filter { it.taskId == taskId }.sortedBy { it.attemptNo }
    fun gatesFor(taskId: String): List<AiStageGate> = gates.filter { it.taskId == taskId }
    fun openGatesFor(taskId: String): List<AiStageGate> =
        gates.filter { it.taskId == taskId && it.status == "open" }
    fun latestDeliveryFor(taskId: String): AiDelivery? =
        deliveries.filter { it.taskId == taskId }.maxByOrNull { it.submittedAt }
    fun latestReviewFor(deliveryId: String): AiReview? =
        reviews.filter { it.deliveryId == deliveryId }.maxByOrNull { it.createdAt }
    fun worktreeFor(attempt: AiTaskAttempt): AiWorktreeRecord? =
        worktrees.firstOrNull { it.id == attempt.worktreeId }
            ?: worktrees.firstOrNull { it.sessionId != null && it.sessionId == attempt.childSessionId }
}

@Serializable
data class AiOrchestrationBlockReason(val code: String = "", val message: String = "")

@Serializable
data class AiGateBinding(
    val gateId: String = "",
    val phase: String = "before_start",
    val kind: String = "custom",
    val prompt: String? = null,
)

@Serializable
data class AiLogicalTask(
    val id: String = "",
    val key: String = "",
    val title: String = "",
    val brief: String = "",
    val role: String = "general",
    val dependsOn: List<String> = emptyList(),
    val reviewRequired: Boolean = false,
    val gates: List<AiGateBinding> = emptyList(),
    val executionStatus: String = "pending",
    val reviewStatus: String = "not_required",
    val currentAttemptId: String? = null,
    val attemptIds: List<String> = emptyList(),
    val latestDeliveryId: String? = null,
    val acceptedDeliveryId: String? = null,
    val blockReason: AiOrchestrationBlockReason? = null,
    val reviewSubmitted: Boolean = false,
    val revision: Long = 0,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
) {
    val titleLabel get() = title.ifBlank { brief }.ifBlank { key }
}

@Serializable
data class AiTaskFailure(
    val code: String = "",
    val message: String = "",
    val childSessionStatus: String? = null,
    val childError: String? = null,
    val at: Long = 0,
)

@Serializable
data class AiLateEventAudit(
    val eventId: String = "",
    val childSessionId: String = "",
    val kind: String = "",
    val receivedAt: Long = 0,
)

@Serializable
data class AiTaskAttempt(
    val id: String = "",
    val taskId: String = "",
    val attemptNo: Int = 1,
    val childSessionId: String? = null,
    val agentTaskId: String? = null,
    val isolation: String = "shared",
    val worktreeChoice: String? = null,
    val worktreeId: String? = null,
    val baselineBranch: String? = null,
    val baselineCommit: String? = null,
    val workspacePath: String? = null,
    /** created | dispatched | running | waiting_approval | waiting_input | completed | failed |
     * cancelled | interrupted | needs_reconciliation */
    val status: String = "created",
    val failure: AiTaskFailure? = null,
    val deliveryId: String? = null,
    val startedAt: Long = 0,
    val endedAt: Long? = null,
    val supersededBy: String? = null,
    val lateEvents: List<AiLateEventAudit> = emptyList(),
) {
    val isTerminal get() = status in setOf("completed", "failed", "cancelled", "interrupted")
    val isActive get() = status in setOf("created", "dispatched", "running", "waiting_approval", "waiting_input")
    val statusLabel get() = attemptStatusLabel(status)
    val superseded get() = !supersededBy.isNullOrBlank()
}

@Serializable
data class AiGateDecidedBy(
    val owner: String = "",
    val client: String = "unknown",
    val deviceLabel: String? = null,
)

@Serializable
data class AiGateDecision(
    val decision: String = "",
    val feedback: String? = null,
    val modifiedBrief: String? = null,
    val decidedBy: AiGateDecidedBy = AiGateDecidedBy(),
    val decidedAt: Long = 0,
    val receiptId: String = "",
    val requestId: String = "",
)

@Serializable
data class AiStageGate(
    val id: String = "",
    val taskId: String = "",
    /** before_start | before_accept */
    val phase: String = "before_start",
    /** plan_approval | review_approval | custom */
    val kind: String = "custom",
    val prompt: String = "",
    val inputRefs: List<String> = emptyList(),
    /** pending | open | approved | rejected | changes_requested | superseded | cancelled */
    val status: String = "pending",
    val revision: Long = 0,
    val round: Int = 1,
    val openedAt: Long? = null,
    val decidedAt: Long? = null,
    val decision: AiGateDecision? = null,
) {
    val isOpen get() = status == "open"
    val statusLabel get() = gateStatusLabel(status)
    val phaseLabel get() = if (phase == "before_accept") "验收前确认" else "开始前确认"
}

@Serializable
data class AiDeliveryBaseline(
    val baseBranch: String? = null,
    val baseCommit: String = "",
    val isolation: String = "shared",
)

@Serializable
data class AiDeliveryChangeRef(
    val branch: String? = null,
    val path: String = "",
    val headCommit: String = "",
    val dirty: Boolean = false,
    val diffDigest: String = "",
    val stat: String = "",
)

@Serializable
data class AiDeliveryTest(
    val command: String = "",
    val status: String = "not_run",
    val excerpt: String? = null,
)

@Serializable
data class AiDelivery(
    val id: String = "",
    val taskId: String = "",
    val attemptId: String = "",
    val round: Int = 1,
    val submittedAt: Long = 0,
    val baseline: AiDeliveryBaseline = AiDeliveryBaseline(),
    val changeRef: AiDeliveryChangeRef = AiDeliveryChangeRef(),
    val tests: List<AiDeliveryTest> = emptyList(),
    val knownIssues: List<String> = emptyList(),
    val summary: String = "",
    val previousDeliveryId: String? = null,
    val changeDigest: String = "",
)

@Serializable
data class AiReview(
    val id: String = "",
    val taskId: String = "",
    val deliveryId: String = "",
    val reviewerTaskId: String = "",
    val reviewerAttemptId: String = "",
    /** approved | changes_requested | rejected */
    val decision: String = "",
    val comments: String = "",
    val referencedChangeDigest: String = "",
    val createdAt: Long = 0,
    val receiptId: String = "",
) {
    val decisionLabel get() = reviewDecisionLabel(decision)
}

@Serializable
data class AiWorktreeStageError(
    val stage: String = "",
    val code: String = "",
    val message: String = "",
)

@Serializable
data class AiWorktreeRecord(
    val id: String = "",
    val orchestrationId: String? = null,
    val taskId: String? = null,
    val attemptId: String? = null,
    val sessionId: String? = null,
    val originRepo: String = "",
    val baseBranch: String? = null,
    val baseCommit: String = "",
    val sourceDirty: Boolean = false,
    val sourceStatusSummary: String? = null,
    val branch: String = "",
    val path: String = "",
    val stage: String = "planned",
    val stageError: AiWorktreeStageError? = null,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val lastCheckedDirty: Boolean? = null,
    val lastCheckedUnmerged: Boolean? = null,
    val cleanupReason: AiOrchestrationBlockReason? = null,
) {
    val stageLabel get() = worktreeStageLabel(stage)
    val shortBaseCommit get() = baseCommit.take(8)
}

@Serializable
data class AiInboxReceipt(
    val receiptId: String = "",
    val itemId: String = "",
    val kind: String = "",
    val orchestrationId: String = "",
    /** 编排父会话（真实父会话标识，供精确深链定位编排面板）。 */
    val parentSessionId: String? = null,
    val taskId: String? = null,
    val attemptId: String? = null,
    val childSessionId: String? = null,
    val gateId: String? = null,
    val deliveryId: String? = null,
    val reviewId: String? = null,
    val decision: String = "",
    val feedback: String? = null,
    val resolvedBy: String = "",
    val client: String = "",
    val resolvedAt: Long = 0,
    val effectRef: String? = null,
) {
    val decisionLabel get() = receiptDecisionLabel(kind, decision)
}

@Serializable
data class AiInboxDeepLink(
    val sessionId: String = "",
    val taskId: String? = null,
    val attemptId: String? = null,
    /** task | attempt | gate | delivery | review | approval */
    val focus: String? = null,
    val gateId: String? = null,
    val deliveryId: String? = null,
)

@Serializable
data class AiInboxItem(
    val id: String = "",
    /** tool_approval | business_question | stage_gate | task_blocked | delivery_review */
    val kind: String = "",
    /** open | resolved */
    val status: String = "open",
    val revision: Long = 0,
    val orchestrationId: String? = null,
    /** 编排父会话（旧服务端缺省时由 deepLink.sessionId 回退）。 */
    val parentSessionId: String? = null,
    val taskId: String? = null,
    val attemptId: String? = null,
    val childSessionId: String? = null,
    val gateId: String? = null,
    val approvalId: String? = null,
    val deliveryId: String? = null,
    val reviewId: String? = null,
    val title: String = "",
    val summary: String = "",
    val projectPath: String = "",
    val updatedAt: Long = 0,
    val deepLink: AiInboxDeepLink = AiInboxDeepLink(),
    val receipt: AiInboxReceipt? = null,
) {
    val kindLabel get() = inboxKindLabel(kind)
    val statusLabel get() = if (status == "open") "待处理" else "已处理"
    val isResolved get() = status == "resolved" || receipt != null
}

@Serializable
data class AiInboxSnapshot(
    val revision: Long = 0,
    val items: List<AiInboxItem> = emptyList(),
    val receipts: List<AiInboxReceipt> = emptyList(),
)

@Serializable
data class AiGateAnswerResult(
    val orchestrationId: String = "",
    val gateId: String = "",
    val taskId: String = "",
    val status: String = "",
    val decision: String = "",
    val receiptId: String = "",
    val gateRevision: Long = 0,
    val taskStatus: String = "",
    val revision: Long = 0,
)

@Serializable
data class AiWorktreeCleanupResult(
    val worktreeId: String = "",
    val stage: String = "",
    val removed: Boolean = false,
    val reason: AiOrchestrationBlockReason? = null,
    val dirty: Boolean? = null,
    val unmerged: Boolean? = null,
) {
    val stageLabel get() = worktreeStageLabel(stage)
}

// ---------- 中文标签与纯函数辅助（可在单测中独立验证） ----------

fun orchestrationStatusLabel(status: String): String = when (status) {
    "active" -> "进行中"
    "waiting_human" -> "等待人工处理"
    "blocked" -> "已阻塞"
    "completed" -> "已完成"
    "cancelled" -> "已取消"
    "failed" -> "执行失败"
    else -> status
}

/** 聚合任务展示状态：执行完成不等于审核通过。 */
fun taskStatusLabel(task: AiLogicalTask): String = when {
    task.executionStatus == "failed" -> "执行失败"
    task.executionStatus == "cancelled" -> "已取消"
    task.executionStatus == "interrupted" -> "已中断"
    task.executionStatus == "running" -> "执行中"
    task.executionStatus == "completed" -> when (task.reviewStatus) {
        "pending" -> "结果待审阅"
        "changes_requested" -> "待修改"
        "rejected" -> "已退回"
        "approved" -> "审阅通过"
        else -> "已完成"
    }
    task.blockReason != null -> "已阻塞"
    task.executionStatus == "pending" -> "等待依赖"
    else -> task.executionStatus
}

fun attemptStatusLabel(status: String): String = when (status) {
    "created" -> "已创建"
    "dispatched" -> "已派发"
    "running" -> "执行中"
    "waiting_approval" -> "等待工具审批"
    "waiting_input" -> "等待回答"
    "completed" -> "执行完成"
    "failed" -> "执行失败"
    "cancelled" -> "已取消"
    "interrupted" -> "已中断"
    "needs_reconciliation" -> "待重启对账"
    else -> status
}

fun gateStatusLabel(status: String): String = when (status) {
    "pending" -> "未开启"
    "open" -> "等待你的决策"
    "approved" -> "已批准"
    "rejected" -> "已拒绝"
    "changes_requested" -> "已要求修改"
    "superseded" -> "已被新修订取代"
    "cancelled" -> "已取消"
    else -> status
}

fun gateDecisionLabel(decision: String): String = when (decision) {
    "approved" -> "批准"
    "rejected" -> "拒绝"
    "changes_requested" -> "要求修改"
    else -> decision
}

fun inboxKindLabel(kind: String): String = when (kind) {
    "tool_approval" -> "工具审批"
    "business_question" -> "业务提问"
    "stage_gate" -> "阶段决策"
    "task_blocked" -> "任务阻塞"
    "delivery_review" -> "结果待审"
    else -> kind
}

fun reviewDecisionLabel(decision: String): String = when (decision) {
    "approved" -> "审核通过"
    "changes_requested" -> "退回修改"
    "rejected" -> "拒绝"
    else -> decision
}

fun receiptDecisionLabel(kind: String, decision: String): String = when (decision) {
    "approved" -> if (kind == "delivery_review") "已通过审阅" else "已批准"
    "rejected" -> "已拒绝"
    "changes_requested" -> "已要求修改"
    "answered" -> "已回答"
    "allow" -> "已允许"
    "deny" -> "已拒绝"
    else -> decision
}

fun worktreeStageLabel(stage: String): String = when (stage) {
    "planned" -> "规划中"
    "creating" -> "创建中"
    "created" -> "已创建"
    "initializing" -> "初始化中"
    "initialized" -> "已初始化"
    "agent_starting" -> "正在启动 Agent"
    "agent_started" -> "Agent 已启动"
    "active" -> "使用中"
    "cleanup_pending" -> "待清理"
    "merged" -> "已合并"
    "cleaned" -> "已清理"
    "retained" -> "已保留"
    "cleanup_blocked" -> "受保护，暂不能清理"
    "failed" -> "准备失败"
    else -> stage
}

/** 收件箱按状态和关键词过滤；空关键词返回全部。 */
fun filterInboxItems(
    items: List<AiInboxItem>,
    status: String? = null,
    query: String = "",
): List<AiInboxItem> {
    val q = query.trim().lowercase()
    return items.filter { item ->
        (status.isNullOrBlank() || item.status == status) &&
            (q.isEmpty() || item.title.lowercase().contains(q) || item.summary.lowercase().contains(q))
    }
}

/** 收件箱按条目 id 合并：同一 id 以新快照为准，未在该快照出现的旧条目原样保留。 */
fun mergeInboxSnapshot(previous: AiInboxSnapshot?, next: AiInboxSnapshot): AiInboxSnapshot {
    if (previous == null) return next
    val merged = LinkedHashMap<String, AiInboxItem>()
    previous.items.forEach { merged[it.id] = it }
    next.items.forEach { merged[it.id] = it }
    return next.copy(items = merged.values.toList())
}
