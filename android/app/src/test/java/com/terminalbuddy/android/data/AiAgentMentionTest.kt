package com.terminalbuddy.android.data

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AiAgentMentionTest {
    @Test
    fun `line start claude with body parses and strips prefix`() {
        val parsed = parseLineStartHandoff("@claude 正文")
        assertNotNull(parsed)
        assertEquals("claude", parsed!!.agent)
        assertNull(parsed.model)
        assertEquals("正文", parsed.body)

        val (text, target) = resolveHandoffForSend("@claude 正文", textOnlyMention = false)
        assertEquals("正文", text)
        assertEquals(AiTurnHandoffTarget(agent = "claude"), target)
    }

    @Test
    fun `model suffix after colon is parsed and forwarded`() {
        val (text, target) = resolveHandoffForSend("@codex:gpt-5.4 审查这次改动", textOnlyMention = false)
        assertEquals("审查这次改动", text)
        assertNotNull(target)
        assertEquals("codex", target!!.agent)
        assertEquals("gpt-5.4", target.model)

        val agy = parseLineStartHandoff("@Antigravity:gemini-3-pro 多行\n正文")
        assertEquals("antigravity", agy?.agent)
        assertEquals("gemini-3-pro", agy?.model)
        assertEquals("多行\n正文", agy?.body)
    }

    @Test
    fun `agy alias alone does not trigger while antigravity matches`() {
        assertNull(parseLineStartHandoff("@agy 正文"))
        val (agyText, agyTarget) = resolveHandoffForSend("@agy 正文", textOnlyMention = false)
        assertEquals("@agy 正文", agyText)
        assertNull(agyTarget)

        assertEquals("antigravity", parseLineStartHandoff("@antigravity 正文")?.agent)
        assertNull(parseLineStartHandoff("@claude2 正文"))
    }

    @Test
    fun `non line-start mention does not trigger handoff`() {
        assertNull(parseLineStartHandoff("请先让 @claude 写方案"))
        assertNull(parseLineStartHandoff("前导语\n@claude 第二行"))
        val (text, target) = resolveHandoffForSend("请先让 @claude 写方案", textOnlyMention = false)
        assertEquals("请先让 @claude 写方案", text)
        assertNull(target)
    }

    @Test
    fun `text-only flag disables stripping and keeps original draft`() {
        val draft = "@claude 只当文本提及"
        val (text, target) = resolveHandoffForSend(draft, textOnlyMention = true)
        assertEquals(draft, text)
        assertNull(target)
    }

    @Test
    fun `empty remaining body never strips or creates handoff target`() {
        val bare = parseLineStartHandoff("@claude")
        assertNotNull(bare)
        assertFalse(bare!!.canHandoff)

        for (draft in listOf("@claude", "@claude ", "@claude:opus   ")) {
            val (text, target) = resolveHandoffForSend(draft, textOnlyMention = false)
            assertEquals(draft, text)
            assertNull(target)
        }
    }

    @Test
    fun `mention insertion uses prefix at line start and agent token mid sentence`() {
        val (lineText, lineCursor) = insertAgentMention("@cl", 3, "claude")
        assertEquals("@claude ", lineText)
        assertEquals(lineText.length, lineCursor)

        val draft = "先规划再让 @anti 实施"
        val cursor = draft.indexOf("@anti") + "@anti".length
        val (midText, midCursor) = insertAgentMention(draft, cursor, "antigravity")
        assertEquals("先规划再让 agent:antigravity  实施", midText)
        assertEquals("先规划再让 agent:antigravity ".length, midCursor)

        val (spacesText, _) = insertAgentMention("  @co", 5, "codex")
        assertEquals("  @codex ", spacesText)
    }

    @Test
    fun `model decodes legacy payloads without new fields and serializes targetHandoff camelCase`() {
        val legacyMessage = ApiJson.decodeFromString<AiMessage>(
            """{"id":"m1","role":"assistant","text":"hi"}""",
        )
        assertNull(legacyMessage.agentProvider)
        assertNull(legacyMessage.systemNotice)

        val delegated = ApiJson.decodeFromString<AiSession>(
            """{"id":"child","title":"子会话","provider":"codex","projectPath":"/p","delegatedFrom":{"parentSessionId":"p1","taskId":"t1","role":"review","wakeMode":"async"},"hiddenInList":true}""",
        )
        assertEquals("p1", delegated.delegatedFrom?.parentSessionId)
        assertTrue(delegated.hiddenInList)

        val target = AiTurnHandoffTarget(agent = "antigravity", model = "pro")
        val encoded = ApiJson.encodeToJsonElement(AiTurnHandoffTarget.serializer(), target) as JsonObject
        assertEquals("antigravity", encoded.getValue("agent").jsonPrimitive.content)
        assertEquals("pro", encoded.getValue("model").jsonPrimitive.content)
    }

    @Test
    fun `badge visibility and child approval aggregation`() {
        val plain = listOf(AiMessage("1", "assistant", "a", agentProvider = "claude"))
        assertFalse(shouldShowAgentProviderBadge(plain))
        val multi = plain + AiMessage("2", "assistant", "b", agentProvider = "codex")
        assertTrue(shouldShowAgentProviderBadge(multi))
        val switched = listOf(AiMessage("s", "system", "", modelSwitch = AiModelSwitch("claude", null, "codex", null)))
        assertTrue(shouldShowAgentProviderBadge(switched))

        val all = listOf(
            AiSession(id = "p", title = "父", provider = "claude", projectPath = "/"),
            AiSession(
                id = "c1", title = "子1", provider = "codex", projectPath = "/",
                delegatedFrom = AiDelegationOrigin(parentSessionId = "p"),
                approvals = listOf(AiApproval("a1", "exec"), AiApproval("a2", "exec")),
            ),
            AiSession(id = "other", title = "无关", provider = "claude", projectPath = "/",
                delegatedFrom = AiDelegationOrigin(parentSessionId = "x"),
                approvals = listOf(AiApproval("a3", "exec"))),
        )
        assertEquals(2, childPendingApprovalCount(all, "p"))
    }

    @Test
    fun `buildTurnHandoffTarget does not force default reset for empty placeholder selection`() {
        val base = AiTurnHandoffTarget(agent = "codex")
        assertEquals(
            AiTurnHandoffTarget(agent = "codex", providerId = null, model = null, useDefaultSelection = false),
            buildTurnHandoffTarget(base, emptyList()),
        )
        assertEquals(
            AiTurnHandoffTarget(agent = "codex", providerId = null, model = null, useDefaultSelection = false),
            buildTurnHandoffTarget(base, listOf(AiAgentSelection(agent = "codex"))),
        )
        val explicitModel = AiTurnHandoffTarget(agent = "codex", model = "gpt-5.4")
        assertEquals(
            AiTurnHandoffTarget(agent = "codex", providerId = "codex:work", model = "gpt-5.4", useDefaultSelection = false),
            buildTurnHandoffTarget(explicitModel, listOf(AiAgentSelection(agent = "codex", providerId = "codex:work", model = "gpt-5.4"))),
        )
        assertEquals(
            AiTurnHandoffTarget(agent = "codex", providerId = null, model = null, useDefaultSelection = true),
            buildTurnHandoffTarget(base, listOf(AiAgentSelection(agent = "codex", useDefaultSelection = true))),
        )
    }
}
