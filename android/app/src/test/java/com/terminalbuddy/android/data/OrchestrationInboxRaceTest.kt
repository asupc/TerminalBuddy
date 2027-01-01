package com.terminalbuddy.android.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/**
 * 同一账号同一连接的并发同步竞争夹具：
 * 直接驱动生产同步入口使用的 [OrchestrationInboxSynchronizer]（三个入口共用），
 * 用生产 [planOrchestrationInboxApply] 收敛投影/回执并驱动通知动作，覆盖：
 * 旧快照晚到不复活投影与通知、新请求失败保留已应用状态、旧请求晚到失败、
 * 账号切换/登出重登/连接替换后的迟到响应隔离，以及快照未携带回执时的保留语义。
 */
class OrchestrationInboxRaceTest {
    private inline fun <reified T> decode(raw: String): T =
        ApiJson.decodeFromJsonElement<T>(ApiJson.parseToJsonElement(raw) as JsonElement)

    private fun connection(token: String = "token-a", username: String = "alice") =
        AiConnection("https://fake.example", username, token, username.replaceFirstChar { it.uppercase() })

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

    private fun openGateSnapshotB() = decode<AiInboxSnapshot>(
        """
        {"revision":7,"items":[
          {"id":"gate:g9","kind":"stage_gate","status":"open","revision":1,"orchestrationId":"orch-b","parentSessionId":"parent-b",
           "taskId":"task-b","attemptId":"att-b","childSessionId":"child-b","gateId":"g9","title":"阶段决策：B",
           "summary":"B 待处理","projectPath":"/repo-b","updatedAt":100,
           "deepLink":{"sessionId":"child-b","taskId":"task-b","attemptId":"att-b","focus":"gate","gateId":"g9"}}
        ],"receipts":[]}
        """
    )

    private fun emptySnapshot(revision: Long) = decode<AiInboxSnapshot>(
        """{"revision":$revision,"items":[],"receipts":[]}"""
    )

    private fun resolvedWithReceiptSnapshot() = decode<AiInboxSnapshot>(
        """
        {"revision":4,"items":[],"receipts":[
          {"receiptId":"rcpt-1","itemId":"gate:g1","kind":"stage_gate","orchestrationId":"orch-1","parentSessionId":"parent-1",
           "taskId":"task-1","attemptId":"att-1","childSessionId":"child-1","gateId":"g1","decision":"approved",
           "feedback":"可以开始","resolvedBy":"bob","client":"web","resolvedAt":200}
        ]}
        """
    )

    /** 生产通知层在 JVM 夹具中的最小投影/通知替身：应用逻辑使用生产 planOrchestrationInboxApply。 */
    private class Harness {
        val connections = mutableMapOf<String, AiConnection>()
        val projections = mutableMapOf<String, AiOrchestrationInboxState>()
        val seen = mutableSetOf<String>()
        /** 当前生效的通知标签（生产为 manager.notify("server-result:${event.id}")）。 */
        val activeNotifications = linkedSetOf<String>()
        val rememberedResults = mutableListOf<String>()

        val synchronizer = OrchestrationInboxSynchronizer(
            currentConnection = { id -> connections[id] },
            // 与生产 replaceOrchestrationInbox 一致：回调由 synchronizer 在同一保护锁内同步调用。
            applySnapshot = { id, snapshot ->
                val plan = planOrchestrationInboxApply(id, projections[id], snapshot, seen, now = 1_000)
                projections[id] = plan.transition.state
                plan.cancelNotificationTags.forEach { activeNotifications.remove(it) }
                plan.newNotificationEvents.forEach { event ->
                    rememberedResults.add(event.id)
                    activeNotifications.add("server-result:${event.id}")
                }
            },
        )

        suspend fun sync(
            accountId: String,
            connection: AiConnection,
            fetch: suspend () -> AiInboxSnapshot,
        ): OrchestrationInboxSyncResult =
            synchronizer.sync(accountId, connection, timeoutMillis = 5_000) { fetch() }

        fun removeAccount(accountId: String) {
            synchronizer.removeAccount(accountId) {
                activeNotifications.removeAll { it.startsWith("server-result:inbox:$accountId:") }
                projections.remove(accountId)
                seen.removeAll { it.startsWith("$accountId:inbox:") }
            }
        }
    }

    @Test
    fun `same account same connection late old snapshot cannot revive projection or notification`() = runBlocking {
        val conn = connection()
        val h = Harness()
        h.connections["acc-a"] = conn
        val oldGate = CompletableDeferred<AiInboxSnapshot>()
        val newGate = CompletableDeferred<AiInboxSnapshot>()
        // 旧请求先发起，看到仍待处理的旧快照；新请求稍后发起。
        val oldResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", conn) { oldGate.await() }
        }
        val newResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", conn) { newGate.await() }
        }
        // 新请求读到异端处理后的空快照并先返回应用。
        newGate.complete(emptySnapshot(4))
        assertEquals(OrchestrationInboxSyncResult.Updated, newResult.await())
        assertTrue(h.projections["acc-a"]!!.items.isEmpty())
        assertTrue(h.activeNotifications.isEmpty())
        // 随后旧请求才返回它看到的、本机从未见过的待办：必须整体忽略。
        oldGate.complete(openGateSnapshot())
        assertEquals(OrchestrationInboxSyncResult.Ignored, oldResult.await())
        assertEquals(4, h.projections["acc-a"]!!.revision)
        assertTrue(h.projections["acc-a"]!!.items.isEmpty())
        assertTrue(h.projections["acc-a"]!!.openItems.isEmpty())
        assertTrue("旧快照不得重新发出过期通知", h.activeNotifications.isEmpty())
        assertTrue("旧快照不得写入通知详情缓存", h.rememberedResults.isEmpty())
        assertFalse("被忽略的旧待办不得登记提醒去重", "acc-a:inbox:gate:g1" in h.seen)
    }

    @Test
    fun `new request failure keeps applied state and older late response cannot overwrite or clear it`() = runBlocking {
        val conn = connection()
        val h = Harness()
        h.connections["acc-a"] = conn
        // 已成功应用“他端已处理”快照：投影为空但保留回执。
        assertEquals(OrchestrationInboxSyncResult.Updated, h.sync("acc-a", conn) { resolvedWithReceiptSnapshot() })
        assertEquals(4, h.projections["acc-a"]!!.revision)
        assertEquals(listOf("rcpt-1"), h.projections["acc-a"]!!.receipts.map { it.receiptId })
        assertTrue(h.projections["acc-a"]!!.openItems.isEmpty())
        assertTrue(h.activeNotifications.isEmpty())

        val oldGate = CompletableDeferred<AiInboxSnapshot>()
        val newGate = CompletableDeferred<AiInboxSnapshot>()
        val oldResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", conn) { oldGate.await() }
        }
        val newResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", conn) { newGate.await() }
        }
        // 新请求失败：保留已知已应用状态，不误清投影/回执，不撤销或新发通知。
        newGate.completeExceptionally(IOException("offline"))
        assertEquals(OrchestrationInboxSyncResult.Failed, newResult.await())
        assertEquals(4, h.projections["acc-a"]!!.revision)
        assertEquals(listOf("rcpt-1"), h.projections["acc-a"]!!.receipts.map { it.receiptId })
        assertTrue(h.projections["acc-a"]!!.openItems.isEmpty())
        assertTrue(h.activeNotifications.isEmpty())

        // 被新请求取代的旧请求晚到成功：旧待办快照既不能复活待办，也不能清掉/覆盖已合并回执。
        oldGate.complete(openGateSnapshot())
        assertEquals(OrchestrationInboxSyncResult.Ignored, oldResult.await())
        assertEquals(4, h.projections["acc-a"]!!.revision)
        assertTrue(h.projections["acc-a"]!!.openItems.isEmpty())
        assertEquals(listOf("rcpt-1"), h.projections["acc-a"]!!.receipts.map { it.receiptId })
        assertTrue(h.activeNotifications.isEmpty())
        assertTrue(h.rememberedResults.isEmpty())

        // 最新请求自身失败也只保留状态，不回滚已应用快照。
        assertEquals(OrchestrationInboxSyncResult.Failed, h.sync("acc-a", conn) { throw IOException("offline") })
        assertEquals(4, h.projections["acc-a"]!!.revision)
        assertEquals(listOf("rcpt-1"), h.projections["acc-a"]!!.receipts.map { it.receiptId })
        // 后续新快照未携带历史回执时，已合并回执继续保留（按 receiptId 去重）。
        assertEquals(OrchestrationInboxSyncResult.Updated, h.sync("acc-a", conn) { emptySnapshot(5) })
        assertEquals(5, h.projections["acc-a"]!!.revision)
        assertEquals(listOf("rcpt-1"), h.projections["acc-a"]!!.receipts.map { it.receiptId })
        assertTrue(h.projections["acc-a"]!!.openItems.isEmpty())
        assertTrue(h.activeNotifications.isEmpty())
    }

    @Test
    fun `late failure from superseded request is ignored after newer snapshot applied`() = runBlocking {
        val conn = connection()
        val h = Harness()
        h.connections["acc-a"] = conn
        val oldGate = CompletableDeferred<AiInboxSnapshot>()
        val newGate = CompletableDeferred<AiInboxSnapshot>()
        val oldResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", conn) { oldGate.await() }
        }
        val newResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", conn) { newGate.await() }
        }
        newGate.complete(resolvedWithReceiptSnapshot())
        assertEquals(OrchestrationInboxSyncResult.Updated, newResult.await())
        // 旧请求晚到失败：不应作为失败触发重试/清状态，也不得改动已应用快照与回执。
        oldGate.completeExceptionally(IOException("timeout"))
        assertEquals(OrchestrationInboxSyncResult.Ignored, oldResult.await())
        assertEquals(4, h.projections["acc-a"]!!.revision)
        assertEquals(listOf("rcpt-1"), h.projections["acc-a"]!!.receipts.map { it.receiptId })
        assertTrue(h.projections["acc-a"]!!.openItems.isEmpty())
        assertTrue(h.activeNotifications.isEmpty())
    }

    @Test
    fun `connection replacement and logout relogin invalidate in-flight responses with equal or new connection`() = runBlocking {
        val connOld = connection(token = "token-old")
        val connNew = connection(token = "token-new")
        val h = Harness()
        h.connections["acc-a"] = connOld
        val oldGate = CompletableDeferred<AiInboxSnapshot>()
        val oldResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", connOld) { oldGate.await() }
        }
        // 同账号连接替换：新连接先应用新快照。
        h.connections["acc-a"] = connNew
        assertEquals(OrchestrationInboxSyncResult.Updated, h.sync("acc-a", connNew) { emptySnapshot(4) })
        // 旧连接响应晚到：即使旧连接请求更早，也不得写入。
        oldGate.complete(openGateSnapshot())
        assertEquals(OrchestrationInboxSyncResult.Ignored, oldResult.await())
        assertEquals(4, h.projections["acc-a"]!!.revision)
        assertTrue(h.projections["acc-a"]!!.items.isEmpty())
        assertTrue(h.activeNotifications.isEmpty())

        // 登出（移除账号状态）后以相同连接值重新登录：旧 epoch 的响应仍被替换后的新请求/新状态拒绝。
        val staleGate = CompletableDeferred<AiInboxSnapshot>()
        val staleResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", connNew) { staleGate.await() }
        }
        h.connections.remove("acc-a")
        h.removeAccount("acc-a")
        assertNull(h.projections["acc-a"])
        h.connections["acc-a"] = connNew
        val freshGate = CompletableDeferred<AiInboxSnapshot>()
        val freshResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", connNew) { freshGate.await() }
        }
        staleGate.complete(openGateSnapshot())
        assertEquals(OrchestrationInboxSyncResult.Ignored, staleResult.await())
        assertNull("登出前发起的旧响应不得写入重新登录后的投影", h.projections["acc-a"])
        freshGate.complete(emptySnapshot(6))
        assertEquals(OrchestrationInboxSyncResult.Updated, freshResult.await())
        assertEquals(6, h.projections["acc-a"]!!.revision)
        assertTrue(h.projections["acc-a"]!!.items.isEmpty())
        assertTrue(h.activeNotifications.isEmpty())

        // 登出后不重新登录：连接已不存在，任何旧响应都忽略且不创建投影。
        val afterLogoutGate = CompletableDeferred<AiInboxSnapshot>()
        val afterLogoutResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", connNew) { afterLogoutGate.await() }
        }
        h.connections.remove("acc-a")
        h.removeAccount("acc-a")
        afterLogoutGate.complete(openGateSnapshot())
        assertEquals(OrchestrationInboxSyncResult.Ignored, afterLogoutResult.await())
        assertNull(h.projections["acc-a"])
        assertTrue(h.activeNotifications.isEmpty())
    }

    @Test
    fun `account switch and old account returning stay isolated per account projection and notification`() = runBlocking {
        val connA = connection(token = "token-a", username = "alice")
        val connB = connection(token = "token-b", username = "bob")
        val h = Harness()
        h.connections["acc-a"] = connA
        h.connections["acc-b"] = connB
        // 账号 A 的旧请求在切换前发起，但尚未返回。
        val oldAGate = CompletableDeferred<AiInboxSnapshot>()
        val oldAResult = async(start = CoroutineStart.UNDISPATCHED) {
            h.sync("acc-a", connA) { oldAGate.await() }
        }
        // 切到账号 B：B 同步空快照，投影与通知不混入 A。
        assertEquals(OrchestrationInboxSyncResult.Updated, h.sync("acc-b", connB) { emptySnapshot(8) })
        assertTrue(h.projections["acc-b"]!!.items.isEmpty())
        assertTrue(h.activeNotifications.isEmpty())
        // 旧账号 A 的迟到响应只写 A 自己的账号投影与通知（使用 A 的账号/连接），不影响 B。
        oldAGate.complete(openGateSnapshot())
        assertEquals(OrchestrationInboxSyncResult.Updated, oldAResult.await())
        assertEquals(listOf("gate:g1"), h.projections["acc-a"]!!.openItems.map { it.id })
        assertTrue(h.projections["acc-b"]!!.items.isEmpty())
        assertEquals(setOf("server-result:inbox:acc-a:gate:g1"), h.activeNotifications)
        assertTrue(h.activeNotifications.none { it.contains(":acc-b:") })
        // 随后切回账号 B 拉取 B 自己的快照并应用，A 的待办仍只在 A 下。
        assertEquals(OrchestrationInboxSyncResult.Updated, h.sync("acc-b", connB) { openGateSnapshotB() })
        assertEquals(listOf("gate:g9"), h.projections["acc-b"]!!.openItems.map { it.id })
        assertEquals(listOf("gate:g1"), h.projections["acc-a"]!!.openItems.map { it.id })
        assertEquals(setOf("server-result:inbox:acc-a:gate:g1", "server-result:inbox:acc-b:gate:g9"), h.activeNotifications)
    }
}
