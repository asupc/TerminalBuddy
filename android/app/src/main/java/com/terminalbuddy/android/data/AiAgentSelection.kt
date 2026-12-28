package com.terminalbuddy.android.data

import kotlinx.serialization.Serializable

@Serializable
data class AiAgentSelection(val agent: String, val providerId: String? = null, val model: String? = null, val reasoningEffort: String? = null)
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
    return selections.filter { s -> mentions.filter { it.agent == s.agent }.let { matches ->
        matches.isNotEmpty() && matches.all { it.model.orEmpty() == s.model.orEmpty() }
    } }
}
fun replaceAgentSelection(text: String, selection: AiAgentSelection, handoff: Boolean): String {
    val mentions = agentMentionSpans(text)
    val first = mentions.firstOrNull { it.agent == selection.agent } ?: return text
    require(!handoff || (mentions.size == 1 && text.take(first.start).isBlank())) { "仅行首单个 Agent 可以设置为交接" }
    var next = text
    mentions.filter { it.agent == selection.agent }.asReversed().forEach { m ->
        val prefix = if (handoff && m == first) "@${selection.agent}" else "agent:${selection.agent}"
        val suffix = selection.model?.takeIf { it.isNotBlank() }?.let { (if (handoff && m == first) ":" else "/") + it }.orEmpty()
        next = next.take(m.start) + prefix + suffix + next.substring(m.end)
    }
    return next
}
fun agentSelectionsForSend(text: String, selections: List<AiAgentSelection>, textOnlyLeading: Boolean = false): List<AiAgentSelection> =
    agentMentionSpans(text).let { all -> all.filter { !it.handoff || (all.size > 1 && !textOnlyLeading) } }.groupBy { it.agent }.map { (agent, mentions) ->
        val models = mentions.map { it.model.orEmpty() }.distinct()
        require(models.size == 1) { "同一引擎 $agent 的提及共用一份配置，请点击标签统一模型" }
        selections.find { it.agent == agent && it.model.orEmpty() == models.single() }
            ?: AiAgentSelection(agent, model = models.single().ifEmpty { null })
    }
