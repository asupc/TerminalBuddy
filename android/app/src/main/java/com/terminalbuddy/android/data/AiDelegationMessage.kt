package com.terminalbuddy.android.data

/** 展示层专用；不修改历史消息或将节点作为 HTML 执行。 */
internal sealed interface DelegationMessagePart {
    data class Markdown(val text: String) : DelegationMessagePart
    data class Result(val taskId: String, val childSessionId: String, val status: String, val text: String) : DelegationMessagePart
}

private fun fencedRanges(text: String, includeUnclosed: Boolean = true): List<IntRange> {
    val ranges = mutableListOf<IntRange>()
    var marker: Char? = null
    var length = 0
    var start = 0
    Regex("^ {0,3}(`{3,}|~{3,})([^\r\n]*)", RegexOption.MULTILINE).findAll(text).forEach { match ->
        val run = match.groupValues[1]
        if (marker == null) {
            if (run.first() == '`' && match.groupValues[2].contains('`')) return@forEach
            marker = run[0]
            length = run.length
            start = match.range.first
        } else if (run[0] == marker && run.length >= length && match.groupValues[2].isBlank()) {
            ranges += start..match.range.last
            marker = null
        }
    }
    if (marker != null && includeUnclosed) ranges += start until text.length
    return ranges
}

/** 各消息入口共用。工具日志中的协议示例必须保持原文。 */
internal fun messageDelegationParts(role: String, source: String): List<DelegationMessagePart>? {
    if (role == "tool" || !source.contains("</delegation_result>")) return null
    return parseDelegationMessage(if (role == "user") stripTbPromptEnvelope(source) else source)
}

internal fun parseDelegationMessage(text: String): List<DelegationMessagePart>? {
    if (!text.contains("<delegation_result")) return null
    val parts = mutableListOf<DelegationMessagePart>()
    var cursor = 0
    fun isCode(offset: Int) = fencedRanges(text.substring(cursor)).any { offset - cursor in it }
    val opening = Regex("""^ {0,3}<delegation_result(?=[\s>])([^<>]*)>""", RegexOption.MULTILINE)
    for (match in opening.findAll(text)) {
        if (match.range.first < cursor || isCode(match.range.first)) continue
        val attrs = mutableMapOf<String, String>()
        for (attr in Regex("""([\w-]+)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')""").findAll(match.groupValues[1])) {
            if (attrs.containsKey(attr.groupValues[1])) { attrs.clear(); break }
            attrs[attr.groupValues[1]] = attr.groups[2]?.value ?: attr.groupValues[3]
        }
        val taskId = attrs["task_id"]?.takeIf { it.isNotBlank() } ?: continue
        val childSessionId = attrs["child_session_id"]?.takeIf { it.isNotBlank() } ?: continue
        val status = attrs["status"]?.takeIf { it.isNotBlank() } ?: continue
        val bodyStart = match.range.last + 1
        val bodyRanges = fencedRanges(text.substring(bodyStart), includeUnclosed = false)
        fun bodyIsCode(offset: Int) = bodyRanges.any { offset - bodyStart in it }
        val end = Regex("""</delegation_result>[ \t]*(?=\r?$|\r?\n)""", RegexOption.MULTILINE)
            .findAll(text, bodyStart).firstOrNull { !bodyIsCode(it.range.first) } ?: continue
        if (opening.findAll(text, bodyStart).any { it.range.first < end.range.first && !bodyIsCode(it.range.first) }) continue
        text.substring(cursor, match.range.first).trim().takeIf { it.isNotEmpty() }?.let {
            parts += DelegationMessagePart.Markdown(it)
        }
        parts += DelegationMessagePart.Result(taskId, childSessionId, status, text.substring(bodyStart, end.range.first).trim())
        cursor = end.range.last + 1
    }
    if (parts.isEmpty()) return null
    text.substring(cursor).trim().takeIf { it.isNotEmpty() }?.let { parts += DelegationMessagePart.Markdown(it) }
    return parts
}

internal fun delegationStatusLabel(status: String): String = when (status) {
    "completed" -> "已完成"
    "failed" -> "执行失败"
    "cancelled", "canceled", "stopped", "interrupted" -> "已中断"
    else -> status
}

internal fun hasMarkdownFormatting(text: String): Boolean = Regex(
    """(^|\n) {0,3}(#{1,6}\s|[-+*]\s|\d+[.)]\s|>\s|`{3,}|~{3,}|(?:[-*_]\s*){3,}$)|`[^`\n]+`|\*\*[^*]+\*\*|(?:^|[\s(（])__[^_\n]+__(?=$|[\s).,!?:;，。！？）])|(?:^|\s)\*[^*\n]+\*(?=\s|$|[.,!?，。！？])|\[[^\]\n]+\]\([^\n)]+\)|(^|\n)\s*\|?.+\|[^\n]*\n\s*\|?\s*:?-{3,}""",
    RegexOption.MULTILINE,
).containsMatchIn(text)

internal fun hasMarkdownCode(text: String): Boolean =
    fencedRanges(text).isNotEmpty() || Regex("`[^`\\n]+`").containsMatchIn(text)
