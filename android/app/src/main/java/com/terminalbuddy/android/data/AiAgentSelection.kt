package com.terminalbuddy.android.data

import kotlinx.serialization.Serializable

@Serializable
data class AiAgentSelection(val agent: String, val providerId: String? = null, val model: String? = null, val reasoningEffort: String? = null, val useDefaultSelection: Boolean = false)
data class AiAgentMentionSpan(val agent: String, val model: String?, val start: Int, val end: Int, val handoff: Boolean)
private val selectionMentionRegex = Regex("""(?:^|(?<=[\s(\[（【，。！？：；]))(?:(@)(claude|codex|antigravity)(?::([^\s,;，；)）\]】"'`]+))?|agent:(claude|codex|antigravity|agy)(?:/([^\s,;，；)）\]】"'`]+))?)(?![\w:./\\-])""", RegexOption.IGNORE_CASE)
fun agentMentionSpans(text: String): List<AiAgentMentionSpan> = selectionMentionRegex.findAll(text).map { m ->
    val rawAgent = m.groupValues[2].ifEmpty { m.groupValues[4] }.lowercase()
    AiAgentMentionSpan(if (rawAgent == "agy") "antigravity" else rawAgent,
        m.groupValues[3].ifEmpty { m.groupValues[5] }.ifEmpty { null }, m.range.first, m.range.last + 1,
        m.groupValues[1].isNotEmpty() && text.take(m.range.first).isBlank())
}.toList()
fun reconcileAgentSelections(text: String, selections: List<AiAgentSelection>): List<AiAgentSelection> {
    val mentions = agentMentionSpans(text)
    return selections.filter { s -> mentions.any { it.agent == s.agent && it.model.orEmpty() == s.model.orEmpty() } }
}
/** 传入与 selection 匹配的 mention.start 时只改写该提及；否则兼容旧行为改写该引擎全部提及。 */
fun replaceAgentSelection(text: String, selection: AiAgentSelection, handoff: Boolean, targetStart: Int? = null): String {
    val mentions = agentMentionSpans(text)
    val first = mentions.firstOrNull { it.agent == selection.agent } ?: return text
    val targets = mentions.filter { it.agent == selection.agent && (targetStart == null || it.start == targetStart) }
    if (targets.isEmpty()) return text
    require(!handoff || (mentions.size == 1 && text.take(first.start).isBlank())) { "仅行首单个 Agent 可以设置为交接" }
    var next = text
    targets.sortedByDescending { it.start }.forEach { m ->
        val prefix = if (handoff && m == first) "@${selection.agent}" else "agent:${selection.agent}"
        val suffix = selection.model?.takeIf { it.isNotBlank() }?.let { (if (handoff && m == first) ":" else "/") + it }.orEmpty()
        next = next.take(m.start) + prefix + suffix + next.substring(m.end)
    }
    return next
}
fun agentSelectionsForSend(text: String, selections: List<AiAgentSelection>, textOnlyLeading: Boolean = false): List<AiAgentSelection> {
    val all = agentMentionSpans(text)
    val mentions = all.filter { !it.handoff || (all.size > 1 && !textOnlyLeading) }
    return mentions.distinctBy { it.agent to it.model.orEmpty() }.map { mention ->
        val model = mention.model.orEmpty()
        selections.find { it.agent == mention.agent && it.model.orEmpty() == model }
            ?: AiAgentSelection(mention.agent, model = model.ifEmpty { null })
    }
}
