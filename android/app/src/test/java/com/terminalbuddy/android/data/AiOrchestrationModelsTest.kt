package com.terminalbuddy.android.data

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private inline fun <reified T> decodeOrch(raw: String): T =
    ApiJson.decodeFromJsonElement(ApiJson.parseToJsonElement(raw) as JsonElement)

class AiOrchestrationModelsTest {
    @Test
    fun `old session agent delegation and worktree payloads decode with defaults`() {
        val session = decodeOrch<AiSession>(
            """{"id":"s1","title":"t","provider":"claude","projectPath":"p","status":"idle","messages":[],"approvals":[],"updatedAt":1,"revision":1,
               "agents":[{"taskId":"deleg-1","name":"A","origin":"delegated","childSessionId":"c1"}],
               "delegatedFrom":{"parentSessionId":"p1","taskId":"deleg-1","role":"implementation","wakeMode":"async"},
               "worktree":{"branch":"tb/x","path":"/w","originRepo":"/r"}}"""
        )
        assertNull(session.orchestration)
        val agent = session.agents.single()
        assertNull(agent.logicalTaskId)
        assertNull(agent.attemptId)
        assertNull(agent.attemptNo)
        assertNull(agent.worktreeBaseCommit)
        assertNull(agent.worktreeStage)
        assertNull(agent.deliveryState)
        assertNull(session.delegatedFrom?.orchestrationId)
        assertNull(session.delegatedFrom?.attemptNo)
        assertNull(session.worktree?.baseCommit)
        assertNull(session.worktree?.status)
        assertNull(session.worktree?.dirty)
        assertNull(session.worktree?.unmerged)
    }

    @Test
    fun `session summary and agent orchestration fields decode`() {
        val session = decodeOrch<AiSession>(
            """{"id":"s1","title":"t","provider":"claude","projectPath":"p","status":"running","messages":[],"approvals":[],"updatedAt":1,"revision":2,
               "orchestration":{"id":"orch-1","status":"waiting_human","revision":7,"planRevision":2,"updatedAt":100,"taskCount":4,"completedCount":1,"blockedCount":0,"waitingDecisionCount":1,"awaitingReviewCount":1,"runningCount":1},
               "agents":[{"taskId":"deleg-1","name":"A","origin":"delegated","childSessionId":"c1","logicalTaskId":"t1","attemptId":"a1","attemptNo":2,"worktreeBaseCommit":"abcdef1234567890","worktreeStage":"active","deliveryState":"submitted"}],
               "delegatedFrom":{"parentSessionId":"p1","taskId":"deleg-1","role":"implementation","wakeMode":"orchestrated","orchestrationId":"orch-1","logicalTaskId":"t1","attemptId":"a1","attemptNo":2}}"""
        )
        val summary = session.orchestration
        assertNotNull(summary)
        assertEquals("orch-1", summary!!.id)
        assertEquals("等待人工处理", summary.statusLabel)
        assertEquals(1, summary.waitingDecisionCount)
        val agent = session.agents.single()
        assertEquals("t1", agent.logicalTaskId)
        assertEquals("a1", agent.attemptId)
        assertEquals(2, agent.attemptNo)
        assertEquals("abcdef1234567890", agent.worktreeBaseCommit)
        assertEquals("active", agent.worktreeStage)
        assertEquals("submitted", agent.deliveryState)
        assertEquals("orch-1", session.delegatedFrom?.orchestrationId)
        assertEquals(2, session.delegatedFrom?.attemptNo)
    }

    @Test
    fun `orchestration payload exposes tasks attempts gates deliveries reviews and worktrees`() {
        val orch = decodeOrch<AiOrchestration>(
            """
            {"id":"orch-1","parentSessionId":"p1","projectPath":"/repo","status":"waiting_human","revision":9,"planRevision":1,
             "tasks":[
               {"id":"t1","key":"impl","title":"实现功能","brief":"改代码","role":"implementation","dependsOn":[],"executionStatus":"completed","reviewStatus":"pending","currentAttemptId":"a1","attemptIds":["a1"],"latestDeliveryId":"d1","reviewRequired":true},
               {"id":"t2","key":"review","title":"审阅实现","brief":"审阅","role":"review","dependsOn":["t1"],"executionStatus":"pending","reviewStatus":"not_required"}
             ],
             "attempts":[
               {"id":"a1","taskId":"t1","attemptNo":1,"childSessionId":"c1","isolation":"worktree","worktreeId":"w1","status":"completed","baselineCommit":"base1111","deliveryId":"d1"},
               {"id":"a0","taskId":"t1","attemptNo":0,"childSessionId":"c0","status":"failed","failure":{"code":"agent_error","message":"模型错误"},"supersededBy":"a1","lateEvents":[{"eventId":"e1","childSessionId":"c0","kind":"completed","receivedAt":5}]}
             ],
             "gates":[
               {"id":"g1","taskId":"t2","phase":"before_start","kind":"plan_approval","prompt":"确认审阅范围","status":"open","revision":1},
               {"id":"g2","taskId":"t1","phase":"before_accept","kind":"review_approval","prompt":"验收","status":"approved","revision":2,"decision":{"decision":"approved","feedback":"可以","decidedBy":{"owner":"u","client":"android"},"decidedAt":10,"receiptId":"r1","requestId":"q1"}}
             ],
             "deliveries":[
               {"id":"d1","taskId":"t1","attemptId":"a1","round":1,"submittedAt":20,"baseline":{"baseBranch":"dev","baseCommit":"base1111","isolation":"worktree"},"changeRef":{"branch":"tb/x","path":"/w","headCommit":"head2222","dirty":true,"diffDigest":"dd","stat":"1 file"},"tests":[{"command":"cargo test","status":"passed"}],"knownIssues":["少样式"],"summary":"完成","changeDigest":"cd"}
             ],
             "reviews":[
               {"id":"rv1","taskId":"t1","deliveryId":"d1","reviewerTaskId":"t2","reviewerAttemptId":"a2","decision":"changes_requested","comments":"补测试","referencedChangeDigest":"cd","createdAt":30,"receiptId":"r2"}
             ],
             "worktrees":[
               {"id":"w1","taskId":"t1","attemptId":"a1","sessionId":"c1","originRepo":"/repo","baseBranch":"dev","baseCommit":"base1111","sourceDirty":true,"sourceStatusSummary":"M README.md","branch":"tb/x","path":"/w","stage":"cleanup_blocked","cleanupReason":{"code":"dirty","message":"工作区有未提交改动"}}
             ],
             "inboxReceipts":[{"receiptId":"r1","itemId":"gate:g2","kind":"stage_gate","orchestrationId":"orch-1","taskId":"t1","gateId":"g2","decision":"approved","resolvedBy":"u","client":"android","resolvedAt":10}]
            }
            """
        )
        assertEquals(2, orch.tasks.size)
        assertEquals("impl", orch.tasks.first().key)
        assertEquals(2, orch.attemptsFor("t1").size)
        assertEquals("a0", orch.attemptsFor("t1").first().id) // sorted by attemptNo
        assertEquals("a1", orch.attemptsFor("t1").last().id)
        assertEquals(1, orch.openGatesFor("t2").size)
        assertEquals("等待你的决策", orch.openGatesFor("t2").single().statusLabel)
        assertEquals("验收前确认", orch.gates.first { it.id == "g2" }.phaseLabel)
        val delivery = orch.latestDeliveryFor("t1")
        assertNotNull(delivery)
        assertEquals("cd", delivery!!.changeDigest)
        assertTrue(delivery.changeRef.dirty)
        assertEquals("退回修改", orch.latestReviewFor("d1")?.decisionLabel)
        val attempt = orch.attemptsFor("t1").last()
        assertEquals("w1", orch.worktreeFor(attempt)?.id)
        val blocked = orch.worktreeFor(attempt)!!
        assertEquals("受保护，暂不能清理", blocked.stageLabel)
        assertEquals("base1111", blocked.baseCommit)
        assertEquals("工作区有未提交改动", blocked.cleanupReason?.message)
        assertTrue(attempt.isTerminal)
        assertFalse(attempt.isActive)
        assertEquals("受保护，暂不能清理", worktreeStageLabel("cleanup_blocked"))

        val task = orch.tasks.first()
        // 执行完成不等于审核通过：reviewStatus=pending 时展示「结果待审阅」。
        assertEquals("结果待审阅", taskStatusLabel(task))
        assertEquals("审阅通过", taskStatusLabel(task.copy(reviewStatus = "approved")))
        assertEquals("待修改", taskStatusLabel(task.copy(reviewStatus = "changes_requested")))
        assertEquals("等待依赖", taskStatusLabel(orch.tasks[1]))
    }

    @Test
    fun `gate answer cleanup and retry response payloads decode`() {
        val result = decodeOrch<AiGateAnswerResult>(
            """{"orchestrationId":"orch-1","gateId":"g1","taskId":"t1","status":"approved","decision":"approved","receiptId":"r1","gateRevision":2,"taskStatus":"running","revision":10}"""
        )
        assertEquals("approved", result.decision)
        assertEquals("r1", result.receiptId)
        assertEquals(10, result.revision)
        val cleanup = decodeOrch<AiWorktreeCleanupResult>(
            """{"worktreeId":"w1","stage":"cleanup_blocked","removed":false,"reason":{"code":"unmerged","message":"存在未合并提交"},"dirty":false,"unmerged":true}"""
        )
        assertFalse(cleanup.removed)
        assertTrue(cleanup.unmerged == true)
        assertEquals("存在未合并提交", cleanup.reason?.message)
        assertEquals("等待你的决策", gateStatusLabel("open"))
        assertEquals("要求修改", gateDecisionLabel("changes_requested"))
    }

    @Test
    fun `inbox snapshot decodes receipts filters and merges by item id`() {
        val snapshot = decodeOrch<AiInboxSnapshot>(
            """
            {"revision":3,"items":[
              {"id":"gate:g1","kind":"stage_gate","status":"open","revision":2,"orchestrationId":"orch-1","taskId":"t1","gateId":"g1","title":"阶段决策","summary":"确认方案","projectPath":"/repo","updatedAt":5,"deepLink":{"sessionId":"p1","taskId":"t1","focus":"gate"}},
              {"id":"blocked:t2","kind":"task_blocked","status":"open","revision":1,"orchestrationId":"orch-1","taskId":"t2","title":"任务阻塞","summary":"执行失败","projectPath":"/repo","updatedAt":6,"deepLink":{"sessionId":"p1","taskId":"t2","focus":"task"}},
              {"id":"tool:a1","kind":"tool_approval","status":"open","revision":1,"childSessionId":"c1","approvalId":"ap1","title":"工具审批","summary":"执行命令","projectPath":"/repo","updatedAt":7,"deepLink":{"sessionId":"c1","focus":"approval"}},
              {"id":"review:d1","kind":"delivery_review","status":"resolved","revision":4,"orchestrationId":"orch-1","taskId":"t1","deliveryId":"d1","title":"结果待审","summary":"摘要","projectPath":"/repo","updatedAt":8,"deepLink":{"sessionId":"p1","taskId":"t1","focus":"delivery"}}
            ],
            "receipts":[{"receiptId":"r9","itemId":"review:d1","kind":"delivery_review","orchestrationId":"orch-1","decision":"approved","resolvedBy":"u","client":"android","resolvedAt":9}]}
            """
        )
        assertEquals(4, snapshot.items.size)
        assertEquals("阶段决策", snapshot.items.first().kindLabel)
        assertEquals("gate", snapshot.items.first().deepLink.focus)
        assertEquals("工具审批", snapshot.items[2].kindLabel)
        val open = filterInboxItems(snapshot.items, status = "open", query = "阻塞")
        assertEquals(1, open.size)
        assertEquals("blocked:t2", open.single().id)
        assertEquals(3, filterInboxItems(snapshot.items, status = "open").size)
        val receipt = snapshot.receipts.single()
        assertEquals("已通过审阅", receiptDecisionLabel(receipt.kind, receipt.decision))
        val merged = mergeInboxSnapshot(
            snapshot.copy(items = snapshot.items.take(2)),
            snapshot.copy(revision = 4, items = snapshot.items.filter { it.id == "blocked:t2" } + snapshot.items.last()),
        )
        assertEquals(4, merged.revision)
        assertEquals(3, merged.items.size)
        assertEquals("review:d1", merged.items.last().id)
    }

    @Test
    fun `orchestration notifications decode optional focus and unknown subtypes stay inert`() {
        val inbox = decodeOrch<ServerNotificationEvent>(
            """{"id":"orch:orchestration_inbox:o1:1","kind":"orchestration_inbox","title":"结果待审阅","summary":"等待审核","orchestrationId":"o1","attemptId":"a1","focus":"delivery","occurredAt":123}"""
        )
        assertTrue(inbox.isOrchestration)
        assertTrue(inbox.isOrchestrationInbox)
        assertFalse(inbox.isDecision)
        assertFalse(inbox.isResult)
        assertEquals("o1", inbox.orchestrationId)
        assertEquals("a1", inbox.attemptId)
        assertEquals("delivery", inbox.focus)
        assertEquals("编排待处理", inbox.orchestrationKindLabel)
        val unknown = decodeOrch<ServerNotificationEvent>(
            """{"id":"orch:orchestration_future:o1:2","kind":"orchestration_future","title":"新事件","summary":"","orchestrationId":"o1","occurredAt":124}"""
        )
        assertTrue(unknown.isOrchestration)
        assertFalse(unknown.isOrchestrationInbox)
        assertNull(unknown.focus)
        val receipt = decodeOrch<ServerResultNotice>(
            """{"accountId":"acc","eventId":"e1","kind":"orchestration_receipt","title":"已批准","summary":"回执","sessionId":"p1","orchestrationId":"o1","attemptId":"a1","focus":"gate","occurredAt":1,"observedAt":2}"""
        )
        assertTrue(receipt.isOrchestration)
        assertFalse(receipt.failed)
        assertEquals("编排处理回执", receipt.kindLabel)
        assertEquals("o1", receipt.orchestrationId)
        // 旧版已存结果记录没有编排字段也能解码。
        val legacy = decodeOrch<ServerResultNotice>(
            """{"accountId":"acc","eventId":"e0","kind":"completed","title":"完成","summary":"","occurredAt":1,"observedAt":2}"""
        )
        assertNull(legacy.orchestrationId)
        assertFalse(legacy.isOrchestration)
    }
}
