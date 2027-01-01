package com.terminalbuddy.android.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.terminalbuddy.android.data.AiDelivery
import com.terminalbuddy.android.data.AiLogicalTask
import com.terminalbuddy.android.data.AiOrchestration
import com.terminalbuddy.android.data.AiRepository
import com.terminalbuddy.android.data.AiSession
import com.terminalbuddy.android.data.AiStageGate
import com.terminalbuddy.android.data.AiTaskAttempt
import com.terminalbuddy.android.data.AiWorktreeRecord
import com.terminalbuddy.android.data.OrchestrationNavigationTarget
import com.terminalbuddy.android.data.newOrchestrationRequestId
import com.terminalbuddy.android.data.receiptDecisionLabel
import com.terminalbuddy.android.data.reviewDecisionLabel
import com.terminalbuddy.android.data.taskStatusLabel
import com.terminalbuddy.android.data.worktreeStageLabel
import kotlinx.coroutines.launch

/**
 * 父会话内的轻量编排面板：默认折叠为摘要胶囊，展开后呈现逻辑任务图（依赖/尝试历史/失败原因）、
 * 独立阶段决策门、结构化交付与审阅、Worktree 准备阶段与受保护清理。
 * 数据源是服务端持久编排聚合；无编排的普通会话不渲染任何内容。
 */
@Composable
internal fun AiOrchestrationSection(
    session: AiSession,
    repository: AiRepository,
    onOpenSession: (String) -> Unit,
    modifier: Modifier = Modifier,
    focus: OrchestrationNavigationTarget? = null,
    onFocusConsumed: () -> Unit = {},
) {
    val summary = session.orchestration ?: return
    var expanded by rememberSaveable("orch:${session.id}") {
        mutableStateOf(summary.waitingDecisionCount > 0 && summary.taskCount <= 12)
    }
    var orchestration by remember(session.id) { mutableStateOf<AiOrchestration?>(null) }
    var loadError by remember(session.id) { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val busy = remember { mutableStateOf<String?>(null) }
    val actionErrors = remember { mutableStateMapOf<String, String>() }
    val gateErrors = remember { mutableStateMapOf<String, String>() }
    val gateReceipts = remember { mutableStateMapOf<String, String>() }
    val cleanupResults = remember { mutableStateMapOf<String, String>() }
    val requestIds = remember { mutableMapOf<String, String>() }
    var confirmKey by remember { mutableStateOf<String?>(null) }
    // 通知/深链精确导航：高亮并展开对应任务、尝试、决策门或交付。
    var focusedTaskId by remember(session.id) { mutableStateOf<String?>(null) }
    var focusedAttemptId by remember(session.id) { mutableStateOf<String?>(null) }
    var focusedGateId by remember(session.id) { mutableStateOf<String?>(null) }
    var focusedDeliveryId by remember(session.id) { mutableStateOf<String?>(null) }

    suspend fun reload(id: String = summary.id) {
        try {
            orchestration = repository.orchestration(id)
            loadError = null
        } catch (error: Exception) {
            loadError = error.message ?: "加载编排状态失败"
        }
    }

    LaunchedEffect(focus, summary.id) {
        val target = focus ?: return@LaunchedEffect
        if (target.orchestrationId != summary.id) return@LaunchedEffect
        expanded = true
        focusedTaskId = target.taskId
        focusedAttemptId = target.attemptId
        focusedGateId = target.gateId
        focusedDeliveryId = target.deliveryId
        reload(summary.id)
        onFocusConsumed()
    }

    LaunchedEffect(session.id, summary.revision, summary.updatedAt, summary.status) {
        reload()
    }

    fun requestIdFor(key: String): String = requestIds.getOrPut(key) { newOrchestrationRequestId() }

    fun answerGate(orch: AiOrchestration, gate: AiStageGate, decision: String, feedback: String?, modifiedBrief: String?) {
        val key = "gate:${gate.id}"
        if (busy.value != null) return
        busy.value = key
        gateErrors.remove(gate.id)
        scope.launch {
            try {
                val requestId = requestIdFor(key)
                val result = repository.answerStageGate(
                    orchestrationId = orch.id,
                    gateId = gate.id,
                    requestId = requestId,
                    expectedRevision = gate.revision,
                    decision = decision,
                    feedback = feedback,
                    modifiedBrief = modifiedBrief,
                )
                requestIds.remove(key)
                gateReceipts[gate.id] = "已记录（${receiptDecisionLabel("stage_gate", result.decision)}，回执 ${result.receiptId.take(8)}）"
                reload(orch.id)
            } catch (error: Exception) {
                gateErrors[gate.id] = error.message ?: "提交决策失败，请重试"
            } finally {
                busy.value = null
            }
        }
    }

    fun retryTask(orch: AiOrchestration, task: AiLogicalTask) {
        val key = "retry:${task.id}"
        if (busy.value != null) return
        busy.value = key
        actionErrors.remove(task.id)
        scope.launch {
            try {
                val requestId = requestIdFor(key)
                repository.retryOrchestrationTask(
                    orchestrationId = orch.id,
                    taskId = task.id,
                    requestId = requestId,
                    retryOfAttemptId = task.currentAttemptId,
                )
                requestIds.remove(key)
                confirmKey = null
                reload(orch.id)
            } catch (error: Exception) {
                actionErrors[task.id] = error.message ?: "重试失败"
            } finally {
                busy.value = null
            }
        }
    }

    fun cancelTask(orch: AiOrchestration, task: AiLogicalTask) {
        val key = "cancel:${task.id}"
        if (busy.value != null) return
        busy.value = key
        actionErrors.remove(task.id)
        scope.launch {
            try {
                val requestId = requestIdFor(key)
                orchestration = repository.cancelOrchestrationTask(orch.id, task.id, requestId, reason = "用户取消")
                requestIds.remove(key)
                confirmKey = null
                reload(orch.id)
            } catch (error: Exception) {
                actionErrors[task.id] = error.message ?: "取消失败"
            } finally {
                busy.value = null
            }
        }
    }

    fun cleanupWorktree(orch: AiOrchestration, worktree: AiWorktreeRecord) {
        val key = "cleanup:${worktree.id}"
        if (busy.value != null) return
        busy.value = key
        scope.launch {
            try {
                val result = repository.cleanupOrchestrationWorktree(orch.id, worktree.id)
                cleanupResults[worktree.id] = when {
                    result.removed -> "已清理 Worktree（${result.stageLabel}）"
                    else -> "未清理：${result.reason?.message ?: result.stageLabel}"
                }
                confirmKey = null
                reload(orch.id)
            } catch (error: Exception) {
                cleanupResults[worktree.id] = error.message ?: "清理检查失败"
            } finally {
                busy.value = null
            }
        }
    }

    val headerCounts = listOf(
        "任务 ${summary.completedCount}/${summary.taskCount}",
        "进行中 ${summary.runningCount}",
        "待决策 ${summary.waitingDecisionCount}",
        "待审阅 ${summary.awaitingReviewCount}",
        if (summary.blockedCount > 0) "阻塞 ${summary.blockedCount}" else null,
    ).filterNotNull().joinToString(" · ")

    Surface(
        modifier = modifier.fillMaxWidth().animateContentSize(),
        color = TbColors.CanvasSoft,
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(1.dp, if (summary.waitingDecisionCount > 0) TbColors.Accent.copy(alpha = 0.55f) else TbColors.Border),
    ) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth().clickable(role = Role.Button) { expanded = !expanded }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "编排 · ${summary.statusLabel}",
                    style = MaterialTheme.typography.labelMedium,
                    color = if (summary.waitingDecisionCount > 0) TbColors.Accent else TbColors.TextMuted,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    headerCounts,
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.labelSmall,
                    color = TbColors.TextMuted,
                    maxLines = 1,
                )
                Text(if (expanded) "收起" else "展开", style = MaterialTheme.typography.labelSmall, color = TbColors.TextSoft)
            }
            if (expanded) {
                Column(
                    Modifier.fillMaxWidth().heightIn(max = 320.dp).verticalScroll(rememberScrollState())
                        .padding(horizontal = 10.dp, vertical = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    loadError?.let {
                        Text(it, style = MaterialTheme.typography.labelSmall, color = TbColors.Danger)
                    }
                    val orch = orchestration
                    if (orch == null) {
                        Text("正在加载编排详情…", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
                    } else {
                        orch.tasks.forEach { task ->
                            OrchestrationTaskCard(
                                orchestration = orch,
                                task = task,
                                busyKey = busy.value,
                                actionError = actionErrors[task.id],
                                gateErrors = gateErrors,
                                gateReceipts = gateReceipts,
                                onOpenSession = onOpenSession,
                                onAnswerGate = { gate, decision, feedback, modified -> answerGate(orch, gate, decision, feedback, modified) },
                                onRetry = { retryTask(orch, task) },
                                onCancel = { cancelTask(orch, task) },
                                confirmKey = confirmKey,
                                onConfirmChange = { confirmKey = it },
                                focusedTaskId = focusedTaskId,
                                focusedAttemptId = focusedAttemptId,
                                focusedGateId = focusedGateId,
                                focusedDeliveryId = focusedDeliveryId,
                            )
                        }
                        if (orch.worktrees.isNotEmpty()) {
                            Text(
                                "Worktree（起始提交与保护状态）",
                                style = MaterialTheme.typography.labelMedium,
                                color = TbColors.TextSoft,
                                modifier = Modifier.padding(top = 2.dp),
                            )
                            orch.worktrees.forEach { worktree ->
                                WorktreeRow(
                                    worktree = worktree,
                                    busy = busy.value == "cleanup:${worktree.id}",
                                    result = cleanupResults[worktree.id],
                                    confirming = confirmKey == "cleanup:${worktree.id}",
                                    onAskCleanup = { confirmKey = "cleanup:${worktree.id}" },
                                    onCancelConfirm = { confirmKey = null },
                                    onConfirmCleanup = { cleanupWorktree(orch, worktree) },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun OrchestrationTaskCard(
    orchestration: AiOrchestration,
    task: AiLogicalTask,
    busyKey: String?,
    actionError: String?,
    gateErrors: Map<String, String>,
    gateReceipts: Map<String, String>,
    onOpenSession: (String) -> Unit,
    onAnswerGate: (AiStageGate, String, String?, String?) -> Unit,
    onRetry: () -> Unit,
    onCancel: () -> Unit,
    confirmKey: String?,
    onConfirmChange: (String?) -> Unit,
    focusedTaskId: String? = null,
    focusedAttemptId: String? = null,
    focusedGateId: String? = null,
    focusedDeliveryId: String? = null,
) {
    val attempts = orchestration.attemptsFor(task.id)
    val currentAttempt = attempts.firstOrNull { it.id == task.currentAttemptId } ?: attempts.lastOrNull()
    val gates = orchestration.gatesFor(task.id)
    val openGates = gates.filter { it.isOpen }
    val decidedGates = gates.filter { !it.isOpen && it.status != "pending" }
    val delivery = orchestration.latestDeliveryFor(task.id) ?: task.latestDeliveryId?.let { id -> orchestration.deliveries.firstOrNull { it.id == id } }
    val review = delivery?.let { orchestration.latestReviewFor(it.id) }
    val receiptsByGate = orchestration.inboxReceipts.filter { it.gateId != null }.associateBy { it.gateId!! }
    val deps = task.dependsOn.map { depId ->
        val dep = orchestration.tasks.firstOrNull { it.id == depId }
        dep?.key?.takeIf(String::isNotBlank) ?: dep?.id ?: depId
    }
    val canRetry = task.executionStatus in setOf("failed", "interrupted", "cancelled") &&
        (currentAttempt == null || !currentAttempt.isActive)
    val canCancel = currentAttempt?.isActive == true
    val focused = focusedTaskId == task.id
        || (focusedAttemptId != null && attempts.any { it.id == focusedAttemptId })
        || (focusedGateId != null && gates.any { it.id == focusedGateId })

    Surface(
        modifier = Modifier.fillMaxWidth(),
        color = TbColors.Surface,
        shape = RoundedCornerShape(8.dp),
        border = BorderStroke(
            if (focused) 2.dp else 1.dp,
            if (focused) TbColors.Accent else if (openGates.isNotEmpty()) TbColors.Accent.copy(alpha = 0.45f) else TbColors.Border,
        ),
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(task.key, style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
                Text(
                    task.titleLabel,
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.labelMedium,
                    color = TbColors.Text,
                )
                Text(taskStatusLabel(task), style = MaterialTheme.typography.labelSmall, color = TbColors.TextSoft)
            }
            if (deps.isNotEmpty()) {
                Text("依赖：${deps.joinToString("、")}", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
            }
            if (task.brief.isNotBlank()) {
                Text(task.brief, style = MaterialTheme.typography.bodySmall, color = TbColors.TextSoft, maxLines = 3)
            }
            task.blockReason?.let {
                Text("阻塞原因：${it.message}", style = MaterialTheme.typography.labelSmall, color = TbColors.Danger)
            }

            openGates.forEach { gate ->
                val receiptText = gateReceipts[gate.id] ?: receiptsByGate[gate.id]?.let { receipt ->
                    "处理回执：${receiptDecisionLabel("stage_gate", receipt.decision)} · ${receipt.resolvedBy.ifBlank { receipt.client }}"
                }
                StageGateCard(
                    gate = gate,
                    busy = busyKey == "gate:${gate.id}",
                    error = gateErrors[gate.id],
                    receiptText = receiptText,
                    onAnswer = { decision, feedback, modified -> onAnswerGate(gate, decision, feedback, modified) },
                    highlighted = focusedGateId == gate.id,
                )
            }
            decidedGates.forEach { gate ->
                val receiptText = gateReceipts[gate.id] ?: receiptsByGate[gate.id]?.let { receipt ->
                    "处理回执：${receiptDecisionLabel("stage_gate", receipt.decision)} · ${receipt.resolvedBy.ifBlank { receipt.client }}"
                }
                StageGateCard(
                    gate = gate,
                    busy = false,
                    error = null,
                    receiptText = receiptText,
                    onAnswer = { _, _, _ -> },
                    highlighted = focusedGateId == gate.id,
                )
            }

            if (attempts.isNotEmpty()) {
                Text("尝试历史（重试不续用旧子会话）", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
                attempts.sortedByDescending { it.attemptNo }.forEach { attempt ->
                    AttemptRow(attempt, orchestration.worktreeFor(attempt), onOpenSession, highlighted = focusedAttemptId == attempt.id)
                }
            }
            delivery?.let { DeliveryBlock(it, review?.decisionLabel, review?.comments, task.reviewRequired, highlighted = focusedDeliveryId == delivery.id) }
            actionError?.let {
                Text(it, style = MaterialTheme.typography.labelSmall, color = TbColors.Danger)
            }
            if (canRetry || canCancel) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (canRetry) {
                        val key = "retry:${task.id}"
                        if (confirmKey == key) {
                            Text("重试将新建尝试并保留历史，不续用旧子会话。", Modifier.weight(1f), style = MaterialTheme.typography.labelSmall, color = TbColors.TextSoft)
                            OutlinedButton(onClick = onRetry, enabled = busyKey == null) { Text(if (busyKey == key) "重试中…" else "确认重试") }
                            TextButton(onClick = { onConfirmChange(null) }, enabled = busyKey == null) { Text("取消") }
                        } else {
                            OutlinedButton(onClick = { onConfirmChange(key) }, enabled = busyKey == null) { Text("重试…") }
                        }
                    }
                    if (canCancel) {
                        val key = "cancel:${task.id}"
                        if (confirmKey == key) {
                            OutlinedButton(onClick = onCancel, enabled = busyKey == null) { Text(if (busyKey == key) "取消中…" else "确认取消任务") }
                            TextButton(onClick = { onConfirmChange(null) }, enabled = busyKey == null) { Text("返回") }
                        } else {
                            TextButton(onClick = { onConfirmChange(key) }, enabled = busyKey == null) { Text("取消任务…") }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AttemptRow(attempt: AiTaskAttempt, worktree: AiWorktreeRecord?, onOpenSession: (String) -> Unit, highlighted: Boolean = false) {
    Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (highlighted) Text("当前定位", style = MaterialTheme.typography.labelSmall, color = TbColors.Accent)
            Text(
                "尝试 #${attempt.attemptNo} · ${attempt.statusLabel}",
                style = MaterialTheme.typography.labelSmall,
                color = when (attempt.status) {
                    "failed", "interrupted" -> TbColors.Danger
                    "completed" -> TbColors.TextSoft
                    else -> TbColors.Text
                },
            )
            if (attempt.superseded) {
                Text("已被新尝试取代", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
            }
            attempt.childSessionId?.takeIf(String::isNotBlank)?.let { childId ->
                Text(
                    "打开子会话",
                    style = MaterialTheme.typography.labelSmall,
                    color = TbColors.Accent,
                    modifier = Modifier.clickable(role = Role.Button) { onOpenSession(childId) },
                )
            }
        }
        attempt.failure?.let { failure ->
            val code = failure.code.takeIf(String::isNotBlank)?.let { "[$it] " }.orEmpty()
            val message = failure.message.ifBlank { failure.childError.orEmpty() }
            Text("失败原因：$code$message", style = MaterialTheme.typography.labelSmall, color = TbColors.Danger)
        }
        if (attempt.status == "needs_reconciliation") {
            Text("服务重启后待对账，不代表已停止；不会自动重试。", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
        }
        val baseCommit = worktree?.baseCommit?.takeIf(String::isNotBlank) ?: attempt.baselineCommit
        val stage = worktree?.stageLabel ?: attempt.isolation
        val baseLabel = baseCommit?.take(8).orEmpty()
        Text(
            "Worktree：$stage" + if (baseLabel.isNotBlank()) " · 起始提交 $baseLabel" else "",
            style = MaterialTheme.typography.labelSmall,
            color = TbColors.TextMuted,
        )
        worktree?.let { wt ->
            if (wt.sourceDirty) {
                Text("创建时主工作区存在未提交改动（仅记录边界）", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
            }
            wt.stageError?.let {
                Text("阶段失败 ${it.stage}：${it.message}", style = MaterialTheme.typography.labelSmall, color = TbColors.Danger)
            }
        }
        attempt.lateEvents.lastOrNull()?.let { late ->
            Text("已忽略迟到/重复事件 ${late.kind}", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
        }
    }
}

@Composable
private fun DeliveryBlock(delivery: AiDelivery, reviewLabel: String?, reviewComments: String?, reviewRequired: Boolean, highlighted: Boolean = false) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        if (highlighted) Text("当前定位", style = MaterialTheme.typography.labelSmall, color = TbColors.Accent)
        Text(
            "交付 #${delivery.round} · 基线 ${delivery.baseline.baseCommit.take(8)} · 变更 ${delivery.changeRef.headCommit.take(8)}" +
                if (delivery.changeRef.dirty) "（工作树有未提交改动）" else "",
            style = MaterialTheme.typography.labelSmall,
            color = TbColors.TextMuted,
        )
        if (delivery.summary.isNotBlank()) {
            Text(delivery.summary, style = MaterialTheme.typography.bodySmall, color = TbColors.TextSoft, maxLines = 3)
        }
        if (delivery.tests.isNotEmpty()) {
            Text(
                "测试证据：" + delivery.tests.joinToString("；") { "${it.command}=${it.status}" },
                style = MaterialTheme.typography.labelSmall,
                color = TbColors.TextMuted,
            )
        }
        if (delivery.knownIssues.isNotEmpty()) {
            Text("已知问题：${delivery.knownIssues.joinToString("；")}", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
        }
        when {
            reviewLabel != null -> Text(
                "审阅：$reviewLabel" + (reviewComments?.takeIf(String::isNotBlank)?.let { " · $it" } ?: ""),
                style = MaterialTheme.typography.labelSmall,
                color = TbColors.TextSoft,
            )
            reviewRequired -> Text("执行完成 ≠ 审核通过：等待审阅", style = MaterialTheme.typography.labelSmall, color = TbColors.Accent)
            else -> Text("执行完成", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
        }
    }
}

@Composable
private fun WorktreeRow(
    worktree: AiWorktreeRecord,
    busy: Boolean,
    result: String?,
    confirming: Boolean,
    onAskCleanup: () -> Unit,
    onCancelConfirm: () -> Unit,
    onConfirmCleanup: () -> Unit,
) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            "${worktree.branch.ifBlank { worktree.id }} · ${worktreeStageLabel(worktree.stage)} · 起始提交 ${worktree.shortBaseCommit}",
            style = MaterialTheme.typography.labelSmall,
            color = TbColors.Text,
        )
        if (worktree.sourceDirty) {
            Text("创建时主工作区有未提交改动：${worktree.sourceStatusSummary.orEmpty()}", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
        }
        worktree.cleanupReason?.let {
            Text("受保护：${it.message}", style = MaterialTheme.typography.labelSmall, color = TbColors.Danger)
        }
        if (worktree.stageError != null) {
            Text("失败阶段 ${worktree.stageError.stage}：${worktree.stageError.message}", style = MaterialTheme.typography.labelSmall, color = TbColors.Danger)
        }
        result?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = TbColors.TextSoft) }
        if (worktree.stage != "cleaned" && worktree.stage != "merged") {
            if (confirming) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("仅清理干净且已合并的非活跃 Worktree。", Modifier.weight(1f), style = MaterialTheme.typography.labelSmall, color = TbColors.TextSoft)
                    OutlinedButton(onClick = onConfirmCleanup, enabled = !busy) { Text(if (busy) "检查中…" else "检查并清理") }
                    TextButton(onClick = onCancelConfirm, enabled = !busy) { Text("返回") }
                }
            } else {
                TextButton(onClick = onAskCleanup, enabled = !busy) { Text("清理 Worktree…") }
            }
        }
    }
}
