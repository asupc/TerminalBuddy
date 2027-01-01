package com.terminalbuddy.android.data

import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 纯逻辑导航夹具：覆盖 Android 通知冷启动/后台/已打开三种入口共用的 extra 解析与结果缓存字段映射。
 * 不依赖 Android 运行时，也不连接真实服务端或账号。
 */
class ServerNotificationNavigationTest {
    private inline fun <reified T> decodeOrch(raw: String): T =
        ApiJson.decodeFromJsonElement<T>(ApiJson.parseToJsonElement(raw) as JsonElement)

    private fun event(
        parent: String? = "parent-1",
        child: String? = "child-1",
        task: String? = "task-1",
        attempt: String? = "att-1",
        gate: String? = "gate-1",
        delivery: String? = "deliv-1",
        focus: String? = "gate",
        orch: String? = "orch-1",
    ) = decodeOrch<ServerNotificationEvent>(
        """
        {"id":"orch:orchestration_receipt:$orch:9","kind":"orchestration_receipt","title":"阶段决策已处理","summary":"已批准",
         "orchestrationId":${orch?.let { "\"$it\"" } ?: "null"},"attemptId":${attempt?.let { "\"$it\"" } ?: "null"},
         "focus":${focus?.let { "\"$it\"" } ?: "null"},"parentSessionId":${parent?.let { "\"$it\"" } ?: "null"},
         "childSessionId":${child?.let { "\"$it\"" } ?: "null"},"logicalTaskId":${task?.let { "\"$it\"" } ?: "null"},
         "gateId":${gate?.let { "\"$it\"" } ?: "null"},"deliveryId":${delivery?.let { "\"$it\"" } ?: "null"},
         "receiptId":"rcpt-1","occurredAt":123}
        """
    )

    @Test
    fun `orchestration event maps to result notice and exact navigation target`() {
        val ev = event()
        assertTrue(ev.isOrchestration)
        assertEquals("parent-1", ev.parentSessionId)
        assertEquals("child-1", ev.childSessionId)
        assertEquals("task-1", ev.logicalTaskId)
        assertEquals("gate-1", ev.gateId)
        assertEquals("deliv-1", ev.deliveryId)
        assertEquals("rcpt-1", ev.receiptId)

        val notice = ev.toResultNotice("fake-account", observedAt = 999)
        assertEquals("fake-account", notice.accountId)
        assertEquals(999, notice.observedAt)
        assertEquals("rcpt-1", notice.receiptId)
        val nav = notice.orchestrationNavigationTarget()
        assertNotNull(nav)
        assertEquals("parent-1", nav!!.sessionId)
        assertEquals("orch-1", nav.orchestrationId)
        assertEquals("task-1", nav.taskId)
        assertEquals("att-1", nav.attemptId)
        assertEquals("gate-1", nav.gateId)
        assertEquals("deliv-1", nav.deliveryId)
        assertEquals("gate", nav.focus)
        // 结果通知持久化后（模拟进程重启/冷启动）仍能还原同一导航目标。
        val persisted = ApiJson.encodeToString(notice)
        val restored = ApiJson.decodeFromString<ServerResultNotice>(persisted)
        assertEquals(nav, restored.orchestrationNavigationTarget())
    }

    @Test
    fun `navigation falls back to sessionId and refuses incomplete orchestration targets`() {
        val noParent = event(parent = null, child = "child-1").toResultNotice("fake-account")
        assertEquals("child-1", noParent.orchestrationNavigationTarget()?.sessionId)
        val noSession = event(parent = null, child = null).toResultNotice("fake-account")
        assertNull(noSession.orchestrationNavigationTarget())
        val noOrch = event(orch = null).toResultNotice("fake-account")
        assertNull(noOrch.orchestrationNavigationTarget())
        // 非编排结果通知不导航到编排面板。
        val completed = decodeOrch<ServerNotificationEvent>(
            """{"id":"terminal:1","kind":"completed","title":"完成","summary":"ok",
                "orchestrationId":"orch-1","sessionId":"child-1","occurredAt":1}"""
        )
        assertFalse(completed.isOrchestration)
        assertNull(completed.toResultNotice("fake-account").orchestrationNavigationTarget())
    }

    @Test
    fun `result notification extras roundtrip for cold start and background launches`() {
        val ev = event()
        val extras = ev.toResultTargetPayload().toExtras()
        // 模拟 AiTaskNotifications.consumeServerTarget 从 Intent 读取所有键（缺失为 null）。
        val raw: Map<String, String?> = ServerNotificationExtraKeys.all.associateWith { extras[it] }
        val parsed = parseServerNotificationTargetPayload(raw)
        assertNotNull(parsed)
        assertEquals("orch:orchestration_receipt:orch-1:9", parsed!!.resultId)
        assertTrue(parsed.isOrchestration)
        val nav = parsed.toNavigationTarget()
        assertEquals(OrchestrationNavigationTarget("parent-1", "orch-1", "task-1", "att-1", "gate-1", "deliv-1", "gate"), nav)

        // 决策通知（仅 decisionId + account）仍可解析。
        val decisionRaw: Map<String, String?> = ServerNotificationExtraKeys.all.associateWith { key ->
            when (key) {
                ServerNotificationExtraKeys.ACCOUNT_ID -> "fake-account"
                ServerNotificationExtraKeys.DECISION_ID -> "decision-1"
                else -> null
            }
        }
        val decision = parseServerNotificationTargetPayload(decisionRaw)!!
        assertEquals("decision-1", decision.decisionId)
        assertEquals("fake-account", decision.accountId)
        assertNull(decision.toNavigationTarget())
        // 无有效点击标识或全空 extra：不触发误导航。
        assertNull(parseServerNotificationTargetPayload(ServerNotificationExtraKeys.all.associateWith { null }))
        assertNull(parseServerNotificationTargetPayload(mapOf(ServerNotificationExtraKeys.FOCUS to "gate")))
        // 空白字段被裁剪忽略。
        val trimmed = parseServerNotificationTargetPayload(
            mapOf(
                ServerNotificationExtraKeys.RESULT_ID to "result-1",
                ServerNotificationExtraKeys.ORCHESTRATION_ID to "  orch-2  ",
                ServerNotificationExtraKeys.SESSION_ID to " parent-2 ",
                ServerNotificationExtraKeys.TASK_ID to "   ",
            )
        )!!
        val trimmedNav = trimmed.toNavigationTarget()!!
        assertEquals("orch-2", trimmedNav.orchestrationId)
        assertEquals("parent-2", trimmedNav.sessionId)
        assertNull(trimmedNav.taskId)
        assertNull(trimmedNav.gateId)
    }
}
