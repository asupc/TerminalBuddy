package com.terminalbuddy.android.data

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class AiAgentSelectionTest {
    private val selected = AiAgentSelection("codex", "codex:b", "shared", "high")
    @Test fun antigravityDispatchRetainsSelectedEffort() {
        val target = AiAgentSelection("antigravity", "antigravity:work", "agy-pro", "deep")
        val text = replaceAgentSelection("请 agent:agy 实施", target, false)
        assertEquals("请 agent:antigravity/agy-pro 实施", text)
        assertEquals(listOf(target), agentSelectionsForSend(text, listOf(target)))
        assertTrue(reconcileAgentSelections("请 agent:agy/other 实施", listOf(target)).isEmpty())
    }
    @Test fun parsesLeadingAndInlineReferencesWithoutFilenameNoise() {
        assertTrue(agentMentionSpans("  @codex:shared 做任务").single().handoff)
        assertEquals("shared", agentMentionSpans("请 agent:codex/shared 审核").single().model)
        assertFalse(agentMentionSpans("请 @codex 审核").single().handoff)
        for (text in listOf("@codex.ts", "@codex/file.ts", "agent:codexify", "notagent:codex", "mail@example.com")) assertTrue(text, agentMentionSpans(text).isEmpty())
        assertEquals("antigravity", agentMentionSpans("agent:agy/pro 处理").single().agent)
    }
    @Test fun modesAndRepeatedEngineReferencesStayConsistent() {
        assertEquals("agent:codex/shared 做任务", replaceAgentSelection("@codex 做任务", selected, false))
        assertEquals("@codex:shared 做任务", replaceAgentSelection("agent:codex/shared 做任务", selected, true))
        assertEquals("agent:codex/shared 一项，再 agent:codex/shared 第二项", replaceAgentSelection("agent:codex/old 一项，再 agent:codex/old 第二项", selected, false))
        assertTrue(runCatching { replaceAgentSelection("请 agent:codex 做任务", selected, true) }.isFailure)
        assertTrue(runCatching { replaceAgentSelection("@codex 做任务， agent:claude 审核", selected, true) }.isFailure)
    }
    @Test fun sameModelDoesNotLoseProviderOrReasoningEffort() {
        assertEquals(listOf(selected), agentSelectionsForSend("agent:codex/shared 审核", listOf(selected)))
        val another = selected.copy(providerId = "codex:a")
        assertEquals(listOf(another), agentSelectionsForSend("agent:codex/shared 审核", listOf(another)))
        assertTrue(agentSelectionsForSend("@codex:shared 做任务", listOf(selected)).isEmpty())
    }
    @Test fun editsCannotKeepAStaleSupplierBinding() {
        assertTrue(reconcileAgentSelections("提及已删除", listOf(selected)).isEmpty())
        assertTrue(reconcileAgentSelections("agent:codex/other 审核", listOf(selected)).isEmpty())
        assertEquals(listOf(selected), reconcileAgentSelections("agent:codex/shared 审核", listOf(selected)))
    }
    @Test fun sameEngineMultipleModelsStayIndependentAndEditablePerMention() {
        val first = AiAgentSelection("claude", "claude:p1", "deepseek-flash", "high")
        val second = AiAgentSelection("claude", "claude:p2", "kimi-k3.2-flash", "low")
        val text = "agent:claude/deepseek-flash 实施， agent:claude/kimi-k3.2-flash 验收"
        assertEquals(listOf(first, second), agentSelectionsForSend(text, listOf(second, first)))
        assertEquals(listOf(first), agentSelectionsForSend("再 agent:claude/deepseek-flash 复核", listOf(first, second)))
        assertEquals(listOf(first, second), reconcileAgentSelections(text, listOf(first, second)))
        assertEquals(listOf(first), reconcileAgentSelections("agent:claude/deepseek-flash 实施", listOf(first, second)))
        val secondStart = agentMentionSpans(text)[1].start
        val edited = replaceAgentSelection(text, second.copy(model = "kimi-next"), false, secondStart)
        assertEquals("agent:claude/deepseek-flash 实施， agent:claude/kimi-next 验收", edited)
        val firstStart = agentMentionSpans(text)[0].start
        assertEquals("agent:claude/kimi-next 实施， agent:claude/kimi-k3.2-flash 验收", replaceAgentSelection(text, second.copy(model = "kimi-next"), false, firstStart))
    }
    @Test fun multipleEnginesKeepIndependentBindings() {
        assertEquals(listOf(AiAgentSelection("claude"), selected), agentSelectionsForSend("agent:claude 实施， agent:codex/shared 审核", listOf(selected)))
        assertEquals(listOf(AiAgentSelection("claude"), selected), agentSelectionsForSend("@claude 实施， agent:codex/shared 审核", listOf(selected)))
        assertNull(resolveHandoffForSend("@claude 实施， agent:codex/shared 审核", false).second)
    }
    @Test fun wireFormatIsCamelCaseAndLegacyCompatible() {
        val encoded = ApiJson.encodeToJsonElement(AiAgentSelection.serializer(), selected) as JsonObject
        assertEquals("codex:b", encoded["providerId"]?.jsonPrimitive?.content)
        assertEquals("high", encoded["reasoningEffort"]?.jsonPrimitive?.content)
        assertEquals(AiAgentSelection("codex"), ApiJson.decodeFromString<AiAgentSelection>("""{"agent":"codex"}"""))
    }
}
