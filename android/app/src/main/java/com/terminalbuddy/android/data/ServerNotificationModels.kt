package com.terminalbuddy.android.data

import kotlinx.serialization.Serializable

/** 服务端任务通知事件：与 `AppNotificationEvent` 保持一致。 */
@Serializable
data class ServerNotificationEvent(
    val id: String, val kind: String,
    val terminalId: String = "", val terminalName: String = "",
    val provider: String? = null, val title: String = "", val summary: String = "",
    val decisionId: String? = null,
    val questions: List<ServerDecisionQuestion> = emptyList(),
    val expiresAt: Long? = null, val occurredAt: Long = 0,
    val sessionId: String? = null,
    /** 持久编排事件附加字段（旧服务端缺省为 null；旧客户端忽略未知字段）。 */
    val orchestrationId: String? = null,
    val attemptId: String? = null,
    /** task | attempt | gate | delivery | review | approval */
    val focus: String? = null,
    val parentSessionId: String? = null,
    val childSessionId: String? = null,
    val logicalTaskId: String? = null,
    val gateId: String? = null,
    val deliveryId: String? = null,
    val receiptId: String? = null,
) {
    val isDecision get() = kind == "decision"
    val isResolved get() = kind == "resolved"
    val isResult get() = kind == "completed" || kind == "failed"
    val isOrchestration get() = kind.startsWith("orchestration_")
    val isOrchestrationInbox get() = kind == "orchestration_inbox"
    val orchestrationKindLabel get() = when (kind) {
        "orchestration_inbox" -> "编排待处理"
        "orchestration_receipt" -> "编排处理回执"
        "orchestration_worktree_cleanup" -> "Worktree 清理"
        else -> kind
    }
}

/** App 内留存的服务端任务结果（完成 / 失败），点击通知后据此打开结果详情对话框。 */
@Serializable
data class ServerResultNotice(
    val accountId: String, val eventId: String,
    val terminalId: String = "", val terminalName: String = "",
    val provider: String? = null, val kind: String,
    val title: String = "", val summary: String = "",
    val occurredAt: Long = 0, val observedAt: Long = System.currentTimeMillis(),
    val sessionId: String? = null,
    val orchestrationId: String? = null,
    val attemptId: String? = null,
    val focus: String? = null,
    val parentSessionId: String? = null,
    val childSessionId: String? = null,
    val logicalTaskId: String? = null,
    val gateId: String? = null,
    val deliveryId: String? = null,
    val receiptId: String? = null,
) {
    val failed get() = kind == "failed"
    val isOrchestration get() = kind.startsWith("orchestration_")
    val kindLabel get() = when (kind) {
        "completed" -> "任务完成"
        "failed" -> "任务失败"
        "orchestration_inbox" -> "编排待处理"
        "orchestration_receipt" -> "编排处理回执"
        "orchestration_worktree_cleanup" -> "Worktree 清理"
        else -> kind
    }
}

/** 纯逻辑转换：服务端事件 → 本机留存的结果通知（字段映射不依赖 Android 运行时，便于单测冷启动/后台恢复）。 */
fun ServerNotificationEvent.toResultNotice(
    accountId: String,
    observedAt: Long = System.currentTimeMillis(),
): ServerResultNotice = ServerResultNotice(
    accountId = accountId, eventId = id,
    terminalId = terminalId, terminalName = terminalName,
    provider = provider, kind = kind, title = title, summary = summary,
    occurredAt = occurredAt, observedAt = observedAt, sessionId = sessionId,
    orchestrationId = orchestrationId, attemptId = attemptId, focus = focus,
    parentSessionId = parentSessionId, childSessionId = childSessionId,
    logicalTaskId = logicalTaskId, gateId = gateId, deliveryId = deliveryId, receiptId = receiptId,
)

/** 编排通知精确导航目标：优先打开父会话中的编排面板，并定位任务/尝试/门/交付。 */
data class OrchestrationNavigationTarget(
    val sessionId: String,
    val orchestrationId: String,
    val taskId: String? = null,
    val attemptId: String? = null,
    val gateId: String? = null,
    val deliveryId: String? = null,
    val focus: String? = null,
)

private fun String?.trimmedOrNull(): String? = this?.trim()?.takeIf { it.isNotEmpty() }

fun ServerResultNotice.orchestrationNavigationTarget(): OrchestrationNavigationTarget? {
    if (!isOrchestration) return null
    val orch = orchestrationId.trimmedOrNull() ?: return null
    val session = parentSessionId.trimmedOrNull() ?: sessionId.trimmedOrNull() ?: childSessionId.trimmedOrNull() ?: return null
    return OrchestrationNavigationTarget(
        sessionId = session,
        orchestrationId = orch,
        taskId = logicalTaskId.trimmedOrNull(),
        attemptId = attemptId.trimmedOrNull(),
        gateId = gateId.trimmedOrNull(),
        deliveryId = deliveryId.trimmedOrNull(),
        focus = focus.trimmedOrNull(),
    )
}

/** 通知 Intent extra 的纯逻辑编解码负载（冷启动与后台点击共用同一入口，便于单测）。 */
data class ServerNotificationTargetPayload(
    val accountId: String? = null,
    val decisionId: String? = null,
    val resultId: String? = null,
    val sessionId: String? = null,
    val orchestrationId: String? = null,
    val taskId: String? = null,
    val attemptId: String? = null,
    val gateId: String? = null,
    val deliveryId: String? = null,
    val focus: String? = null,
) {
    val isOrchestration get() = orchestrationId.trimmedOrNull() != null

    fun toNavigationTarget(): OrchestrationNavigationTarget? {
        val orch = orchestrationId.trimmedOrNull() ?: return null
        val session = sessionId.trimmedOrNull() ?: return null
        return OrchestrationNavigationTarget(
            sessionId = session,
            orchestrationId = orch,
            taskId = taskId.trimmedOrNull(),
            attemptId = attemptId.trimmedOrNull(),
            gateId = gateId.trimmedOrNull(),
            deliveryId = deliveryId.trimmedOrNull(),
            focus = focus.trimmedOrNull(),
        )
    }
}

object ServerNotificationExtraKeys {
    const val ACCOUNT_ID = "notification_server_account_id"
    const val DECISION_ID = "notification_server_decision_id"
    const val RESULT_ID = "notification_server_result_id"
    const val SESSION_ID = "notification_server_session_id"
    const val ORCHESTRATION_ID = "notification_server_orchestration_id"
    const val TASK_ID = "notification_server_task_id"
    const val ATTEMPT_ID = "notification_server_attempt_id"
    const val GATE_ID = "notification_server_gate_id"
    const val DELIVERY_ID = "notification_server_delivery_id"
    const val FOCUS = "notification_server_focus"

    val all: List<String> = listOf(
        ACCOUNT_ID, DECISION_ID, RESULT_ID, SESSION_ID, ORCHESTRATION_ID,
        TASK_ID, ATTEMPT_ID, GATE_ID, DELIVERY_ID, FOCUS,
    )
}

fun ServerNotificationTargetPayload.toExtras(): Map<String, String> = buildMap {
    accountId.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.ACCOUNT_ID, it) }
    decisionId.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.DECISION_ID, it) }
    resultId.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.RESULT_ID, it) }
    sessionId.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.SESSION_ID, it) }
    orchestrationId.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.ORCHESTRATION_ID, it) }
    taskId.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.TASK_ID, it) }
    attemptId.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.ATTEMPT_ID, it) }
    gateId.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.GATE_ID, it) }
    deliveryId.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.DELIVERY_ID, it) }
    focus.trimmedOrNull()?.let { put(ServerNotificationExtraKeys.FOCUS, it) }
}

/** 解析通知点击 extra；既无 decisionId 也无 resultId 时返回 null（不触发误导航）。 */
fun parseServerNotificationTargetPayload(extras: Map<String, String?>): ServerNotificationTargetPayload? {
    fun value(key: String) = extras[key].trimmedOrNull()
    val decisionId = value(ServerNotificationExtraKeys.DECISION_ID)
    val resultId = value(ServerNotificationExtraKeys.RESULT_ID)
    if (decisionId == null && resultId == null) return null
    return ServerNotificationTargetPayload(
        accountId = value(ServerNotificationExtraKeys.ACCOUNT_ID),
        decisionId = decisionId,
        resultId = resultId,
        sessionId = value(ServerNotificationExtraKeys.SESSION_ID),
        orchestrationId = value(ServerNotificationExtraKeys.ORCHESTRATION_ID),
        taskId = value(ServerNotificationExtraKeys.TASK_ID),
        attemptId = value(ServerNotificationExtraKeys.ATTEMPT_ID),
        gateId = value(ServerNotificationExtraKeys.GATE_ID),
        deliveryId = value(ServerNotificationExtraKeys.DELIVERY_ID),
        focus = value(ServerNotificationExtraKeys.FOCUS),
    )
}

fun ServerNotificationEvent.toResultTargetPayload(): ServerNotificationTargetPayload =
    ServerNotificationTargetPayload(
        resultId = id,
        sessionId = parentSessionId.trimmedOrNull() ?: sessionId.trimmedOrNull() ?: childSessionId.trimmedOrNull(),
        orchestrationId = orchestrationId.trimmedOrNull(),
        taskId = logicalTaskId.trimmedOrNull(),
        attemptId = attemptId.trimmedOrNull(),
        gateId = gateId.trimmedOrNull(),
        deliveryId = deliveryId.trimmedOrNull(),
        focus = focus.trimmedOrNull(),
    )

@Serializable
data class ServerDecisionQuestion(
    val question: String, val header: String = "",
    val options: List<ServerDecisionOption> = emptyList(),
    val multiSelect: Boolean = false,
)

@Serializable
data class ServerDecisionOption(
    val label: String, val description: String? = null,
)

/** `/ws/notifications` 的一帧：快照用于重连补齐，Event 为实时事件。 */
internal sealed class ServerNotificationFrame {
    data class Snapshot(val decisions: List<ServerNotificationEvent>) : ServerNotificationFrame()
    data class Event(val event: ServerNotificationEvent) : ServerNotificationFrame()
    data object Heartbeat : ServerNotificationFrame()
}
