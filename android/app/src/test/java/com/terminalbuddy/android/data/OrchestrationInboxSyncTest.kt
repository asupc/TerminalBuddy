package com.terminalbuddy.android.data

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/**
 * 编排收件箱恢复共享 reducer 的可重现夹具（纯逻辑，不依赖 Android 运行时/真实账号）：
 * 覆盖离线新增、他端处理/回执收敛、重复重连去重、失败不误删、切号迟到响应隔离与精确深链。
 */
class OrchestrationInboxSyncTest {
    private inline fun <reified T> decode(raw: String): T =
        ApiJson.decodeFromJsonElement<T>(ApiJson.parseToJsonElement(raw) as JsonElement)

    private fun openGateSnapshot() = decode<AiInboxSnapshot>(
        """
        {"revision":3,"items":[
          {"id":"gate:g1","kind":"stage_gate","status":"open","revision":2,"orchestrationId":"orch-1","parentSessionId":"parent-1",
           "taskId":"task-1","attemptId":"att-1","childSessionId":"child-1","gateId":"g1","title":"阶段决策：实现功能",
           "summary":"确认方案后实施","projectPath":"/repo","updatedAt":100,
           "deepLink":{"sessionId":"child-1","taskId":"task-1","attemptId":"att-1","focus":"gate","gateId":"g1"}}
        ],"receipts":[]}
        """
    )

    @Test
    fun `offline new orchestration todo appears with exact deep link and repeats do not re-notify`() {
        val snapshot = openGateSnapshot()
        val first = convergeOrchestrationInbox("acc-a", null, snapshot, now = 1_000)
        assertEquals(1, first.state.openItems.size)
        assertEquals(1, first.newOpenItems.size)
        val item = first.newOpenItems.single()
        assertEquals("parent-1", item.parentSessionId)
        assertEquals("gate:g1", item.id)
        assertTrue(first.resolvedItems.isEmpty())

        // 通知事件保留父会话与任务/尝试/门/focus 的精确深链，且走编排通道而非旧 decisions。
        val event = item.toOrchestrationNotificationEvent("acc-a")
        assertFalse(event.isDecision)
        assertTrue(event.isOrchestration)
        assertTrue(event.isOrchestrationInbox)
        assertEquals("inbox:acc-a:gate:g1", event.id)
        assertEquals("parent-1", event.parentSessionId)
        assertEquals("child-1", event.sessionId)
        assertEquals("orch-1", event.orchestrationId)
        assertEquals("task-1", event.logicalTaskId)
        assertEquals("att-1", event.attemptId)
        assertEquals("g1", event.gateId)
        assertEquals("gate", event.focus)
        val nav = event.toResultNotice("acc-a").orchestrationNavigationTarget()
        assertEquals(OrchestrationNavigationTarget("parent-1", "orch-1", "task-1", "att-1", "g1", null, "gate"), nav)
        val target = ServerNotificationExtraKeys.all.associateWith { event.toResultTargetPayload().toExtras()[it] }
        val parsed = parseServerNotificationTargetPayload(target)!!
        assertEquals(nav, parsed.toNavigationTarget())

        // 重复重连：同一快照再收敛不产生新提醒。
        val second = convergeOrchestrationInbox("acc-a", first.state, snapshot, now = 2_000)
        assertTrue(second.newOpenItems.isEmpty())
        assertTrue(second.resolvedItems.isEmpty())
        assertEquals(1, second.state.openItems.size)

        // 进程重启丢失内存状态时，跨进程去重键仍保证同一账号同一条目只提醒一次。
        val seen = mutableSetOf<String>()
        assertEquals(listOf("gate:g1"), takeUnnotifiedInboxItems("acc-a", first.newOpenItems, seen).map { it.id })
        assertTrue(takeUnnotifiedInboxItems("acc-a", first.newOpenItems, seen).isEmpty())
        val cold = convergeOrchestrationInbox("acc-a", null, snapshot, now = 3_000)
        assertTrue(takeUnnotifiedInboxItems("acc-a", cold.newOpenItems, seen).isEmpty())
    }

    @Test
    fun `other device processing resolves todo with correct receipt and dedupes by item and receipt id`() {
        val first = convergeOrchestrationInbox("acc-a", null, openGateSnapshot(), now = 1_000)
        val previous = first.state.copy(
            receipts = listOf(
                AiInboxReceipt(
                    receiptId = "rcpt-old", itemId = "delivery_review:d0", kind = "delivery_review",
                    orchestrationId = "orch-1", decision = "approved", resolvedAt = 50,
                    parentSessionId = "parent-1",
                ),
            ),
        )
        // 他端处理：条目在快照中变为 resolved（条目未内嵌回执，仅 receipts 下发且重复出现一次）。
        val resolved = decode<AiInboxSnapshot>(
            """
            {"revision":4,"items":[
              {"id":"gate:g1","kind":"stage_gate","status":"resolved","revision":3,"orchestrationId":"orch-1","parentSessionId":"parent-1",
               "taskId":"task-1","attemptId":"att-1","childSessionId":"child-1","gateId":"g1","title":"阶段决策：实现功能",
               "summary":"批准：可以开始","projectPath":"/repo","updatedAt":200,
               "deepLink":{"sessionId":"child-1","taskId":"task-1","attemptId":"att-1","focus":"gate","gateId":"g1"}}
            ],"receipts":[
              {"receiptId":"rcpt-1","itemId":"gate:g1","kind":"stage_gate","orchestrationId":"orch-1","parentSessionId":"parent-1",
               "taskId":"task-1","attemptId":"att-1","childSessionId":"child-1","gateId":"g1","decision":"approved",
               "feedback":"可以开始","resolvedBy":"bob","client":"web","resolvedAt":200},
              {"receiptId":"rcpt-1","itemId":"gate:g1","kind":"stage_gate","orchestrationId":"orch-1","parentSessionId":"parent-1",
               "taskId":"task-1","attemptId":"att-1","childSessionId":"child-1","gateId":"g1","decision":"approved",
               "feedback":"可以开始","resolvedBy":"bob","client":"web","resolvedAt":200}
            ]}
            """
        )
        val transition = convergeOrchestrationInbox("acc-a", previous, resolved, now = 2_000)
        assertTrue(transition.newOpenItems.isEmpty())
        val resolvedItem = transition.resolvedItems.single()
        assertEquals("gate:g1", resolvedItem.id)
        assertTrue(resolvedItem.isResolved)
        assertEquals("rcpt-1", resolvedItem.receipt?.receiptId)
        assertEquals("approved", resolvedItem.receipt?.decision)
        assertEquals("已批准", resolvedItem.receipt?.decisionLabel)
        assertEquals("parent-1", resolvedItem.receipt?.parentSessionId)
        val stateItem = transition.state.item("gate:g1")!!
        assertTrue(stateItem.isResolved)
        assertEquals("rcpt-1", stateItem.receipt?.receiptId)
        assertTrue(transition.state.openItems.isEmpty())
        // 历史回执保留且按 receiptId 去重。
        assertEquals(listOf("rcpt-1", "rcpt-old"), transition.state.receipts.map { it.receiptId })
        assertEquals(2, transition.state.receipts.size)

        // 条目从快照完全消失（他端处理后不再投影）也视为已处理并可撤销旧提醒。
        val disappeared = convergeOrchestrationInbox("acc-a", first.state, decode("""{"revision":5,"items":[],"receipts":[]}"""), now = 3_000)
        assertTrue(disappeared.newOpenItems.isEmpty())
        assertEquals(listOf("gate:g1"), disappeared.resolvedItems.map { it.id })
        assertTrue(disappeared.state.openItems.isEmpty())
    }

    @Test
    fun `failed refresh keeps known items and does not resolve or notify`() {
        val first = convergeOrchestrationInbox("acc-a", null, openGateSnapshot(), now = 1_000)
        val kept = applyOrchestrationInboxResult("acc-a", first.state, Result.failure(IOException("offline")), now = 2_000)
        assertEquals(first.state, kept.state)
        assertEquals(listOf("gate:g1"), kept.state.openItems.map { it.id })
        assertTrue(kept.newOpenItems.isEmpty())
        assertTrue(kept.resolvedItems.isEmpty())
    }

    @Test
    fun `account switch and late response stay isolated per account`() {
        val snapshotA = openGateSnapshot()
        val snapshotB = decode<AiInboxSnapshot>(
            """
            {"revision":1,"items":[
              {"id":"delivery_review:d9","kind":"delivery_review","status":"open","revision":1,"orchestrationId":"orch-b",
               "parentSessionId":"parent-b","taskId":"task-b","attemptId":"att-b","deliveryId":"d9","title":"交付待审：B",
               "summary":"等待审核","projectPath":"/repo-b","updatedAt":500,
               "deepLink":{"sessionId":"parent-b","taskId":"task-b","attemptId":"att-b","focus":"delivery","deliveryId":"d9"}}
            ],"receipts":[]}
            """
        )
        val states = mutableMapOf<String, AiOrchestrationInboxState>()
        val a1 = convergeOrchestrationInbox("acc-a", states["acc-a"], snapshotA, now = 1_000)
        states["acc-a"] = a1.state
        val b1 = convergeOrchestrationInbox("acc-b", states["acc-b"], snapshotB, now = 1_100)
        states["acc-b"] = b1.state
        assertEquals(listOf("gate:g1"), states["acc-a"]!!.openItems.map { it.id })
        assertEquals(listOf("delivery_review:d9"), states["acc-b"]!!.openItems.map { it.id })

        // 切换到 B 后，账号 A 的迟到响应只能更新 A 自己的缓存，不能渗入 B 的展示/缓存。
        val lateA = decode<AiInboxSnapshot>(
            """
            {"revision":2,"items":[
              {"id":"task_blocked:task-a:att-a2","kind":"task_blocked","status":"open","revision":1,"orchestrationId":"orch-a",
               "parentSessionId":"parent-a","taskId":"task-a","attemptId":"att-a2","title":"任务失败：A","summary":"late",
               "projectPath":"/repo-a","updatedAt":900,
               "deepLink":{"sessionId":"parent-a","taskId":"task-a","attemptId":"att-a2","focus":"attempt"}}
            ],"receipts":[]}
            """
        )
        val bBefore = states["acc-b"]!!
        val late = convergeOrchestrationInbox("acc-a", states["acc-a"], lateA, now = 2_000)
        states["acc-a"] = late.state
        assertEquals(bBefore, states["acc-b"])
        assertEquals(listOf("delivery_review:d9"), states["acc-b"]!!.openItems.map { it.id })
        assertTrue(bBefore.openItems.none { it.id.startsWith("task_blocked:task-a") })
        assertEquals("acc-a", late.state.accountId)
        assertEquals("inbox:acc-a:task_blocked:task-a:att-a2", late.newOpenItems.single().toOrchestrationNotificationEvent("acc-a").id)
        // 即使误把 A 的旧状态传给 B 的收敛，也因账号不匹配不会继承 A 的条目。
        val cross = convergeOrchestrationInbox("acc-b", states["acc-a"], snapshotB, now = 2_100)
        assertEquals("acc-b", cross.state.accountId)
        assertTrue(cross.state.openItems.none { it.id == "gate:g1" })
        assertEquals(listOf("delivery_review:d9"), cross.newOpenItems.map { it.id })

        // 迟到响应归属校验：连接被替换/登出/换号后不再写入。
        val connectionA = AiConnection("https://fake.example", "alice", "token-a", "Alice")
        val connectionAStale = connectionA.copy(token = "token-old")
        val connectionB = AiConnection("https://fake.example", "bob", "token-b", "Bob")
        assertTrue(orchestrationInboxResponseAccepted("acc-a", connectionA, connectionA))
        assertFalse(orchestrationInboxResponseAccepted("acc-a", connectionAStale, connectionA))
        assertFalse(orchestrationInboxResponseAccepted("acc-a", connectionA, connectionB))
        assertFalse(orchestrationInboxResponseAccepted("acc-a", connectionA, null))
        assertFalse(orchestrationInboxResponseAccepted("", connectionA, connectionA))
    }

    @Test
    fun `realtime orchestration event marks matching inbox item seen to avoid duplicate snapshot notification`() {
        val seen = mutableSetOf<String>()
        val item = openGateSnapshot().items.single()
        // 实时事件先到并已提醒（生产侧 markInboxSeenFromEvent 会登记相同 key）。
        seen.add(orchestrationInboxNoticeKey("acc-a", "gate:g1"))
        val cold = convergeOrchestrationInbox("acc-a", null, openGateSnapshot(), now = 1_000)
        assertTrue(takeUnnotifiedInboxItems("acc-a", cold.newOpenItems, seen).isEmpty())
        assertNotNull(cold.state.item(item.id))
        // 另一账号同 id 的提醒互不影响。
        assertEquals(listOf("gate:g1"), takeUnnotifiedInboxItems("acc-b", cold.newOpenItems, seen).map { it.id })
        assertTrue(orchestrationInboxNoticeKey("acc-a", "gate:g1") in seen)
        assertTrue(orchestrationInboxNoticeKey("acc-b", "gate:g1") in seen)
    }
}
