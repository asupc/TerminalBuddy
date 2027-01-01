package com.terminalbuddy.android.data

/** 行首 `@agent` 接力与 `@` 补全的纯逻辑（不依赖 Android Context，便于 JVM 单测）。 */

val AI_HANDOFF_AGENTS: List<String> = listOf("claude", "antigravity", "codex")

fun agentProviderLabel(provider: String?): String = when (provider?.trim()?.lowercase()) {
    "claude" -> "Claude"
    "codex" -> "Codex"
    "antigravity" -> "Antigravity"
    else -> provider.orEmpty()
}

/** 委托子代理的角色中文标签。 */
fun delegatedRoleLabel(role: String?): String = when (role) {
    "implementation" -> "实施"
    "review" -> "审核"
    "research" -> "调研"
    "design" -> "设计"
    "test" -> "测试"
    else -> "通用"
}

private val LINE_START_HANDOFF_REGEX = Regex(
    "^@(claude|antigravity|codex)(?::([^\\s]+))?(?:\\s+([\\s\\S]*))?$",
    RegexOption.IGNORE_CASE,
)

data class AiLineStartHandoff(
    val agent: String,
    val model: String? = null,
    val body: String = "",
) {
    /** 剩余正文非空时才允许剥离前缀接力，避免发出空消息。 */
    val canHandoff: Boolean get() = body.isNotBlank()
    val displayLabel: String get() = agentProviderLabel(agent)
}

/** 解析行首 `@claude` / `@antigravity` / `@codex`（可带 `:model`）。`@agy`、非行首等不匹配。 */
fun parseLineStartHandoff(draft: String): AiLineStartHandoff? {
    val match = LINE_START_HANDOFF_REGEX.matchEntire(draft) ?: return null
    val agent = match.groupValues[1].lowercase()
    val model = match.groupValues[2].takeIf(String::isNotBlank)
    val body = match.groupValues[3]
    return AiLineStartHandoff(agent = agent, model = model, body = body)
}

/**
 * 计算发送时真正提交的 `text` 与 `targetHandoff`。
 * - 命中行首接力、用户未点「仅作为文本提及」且剩余正文非空：剥离前缀并返回目标。
 * - 其余情况（含剩余正文为空）：原样发送草稿、不附带 targetHandoff。
 */
fun resolveHandoffForSend(draft: String, textOnlyMention: Boolean): Pair<String, AiTurnHandoffTarget?> {
    if (textOnlyMention || agentMentionSpans(draft).any { !it.handoff }) return draft to null
    val handoff = parseLineStartHandoff(draft) ?: return draft to null
    if (!handoff.canHandoff) return draft to null
    val target = AiTurnHandoffTarget(agent = handoff.agent, model = handoff.model)
    return handoff.body.trim() to target
}

/** 将草稿中的配置绑定合并到行首接力目标；空 providerId/model 占位不强制重置为全局默认。 */
fun buildTurnHandoffTarget(
    target: AiTurnHandoffTarget,
    selections: List<AiAgentSelection>,
): AiTurnHandoffTarget {
    val selection = selections.find { it.agent == target.agent && it.model.orEmpty() == target.model.orEmpty() }
    return target.copy(
        providerId = selection?.providerId,
        useDefaultSelection = selection?.useDefaultSelection == true,
    )
}

/** 判断助手消息是否展示引擎徽章：有 modelSwitch 分隔记录或消息里出现了多个不同 agentProvider。 */
fun shouldShowAgentProviderBadge(messages: List<AiMessage>): Boolean {
    if (messages.any { it.modelSwitch != null }) return true
    val providers = messages.mapNotNull { it.agentProvider?.takeIf(String::isNotBlank) }.toSet()
    return providers.size > 1
}

/** 父会话卡片聚合的子会话待审批数。 */
fun childPendingApprovalCount(allSessions: List<AiSession>, parentId: String): Int =
    allSessions.filter { it.delegatedFrom?.parentSessionId == parentId }
        .sumOf { it.approvals.size }

data class AiActiveMentionToken(
    val start: Int,
    val end: Int,
    val query: String,
    val isLineStart: Boolean,
)

/** 找出光标前正在输入的 `@token`（前面必须是行首或空白，且 `@` 后不含空白）。 */
fun findActiveMentionToken(text: String, cursor: Int = text.length): AiActiveMentionToken? {
    val end = cursor.coerceIn(0, text.length)
    val before = text.substring(0, end)
    val at = before.lastIndexOf('@')
    if (at < 0) return null
    if (at > 0 && !before[at - 1].isWhitespace()) return null
    val tokenTail = before.substring(at + 1)
    if (tokenTail.any(Char::isWhitespace)) return null
    val isLineStart = before.substring(0, at).isBlank()
    return AiActiveMentionToken(start = at, end = end, query = tokenTail, isLineStart = isLineStart)
}

/** 根据光标前 `@` 过滤三项引擎快捷候选。 */
fun filterAgentMentionCandidates(token: AiActiveMentionToken?): List<String> {
    if (token == null) return emptyList()
    val query = token.query.lowercase()
    if (query.isEmpty()) return AI_HANDOFF_AGENTS
    return AI_HANDOFF_AGENTS.filter { agent ->
        agent.startsWith(query) || (agent == "antigravity" && "agy".startsWith(query))
    }
}

/**
 * 选中补全项后替换当前 `@query` 词元并返回新文本与新光标位置：
 * 行首插入 `@claude `，句中插入 `agent:claude `。
 */
fun insertAgentMention(text: String, cursor: Int, agent: String): Pair<String, Int> {
    val token = findActiveMentionToken(text, cursor)
        ?: return (text + "@$agent ") to (text.length + agent.length + 2)
    val insertion = if (token.isLineStart) "@$agent " else "agent:$agent "
    val next = text.substring(0, token.start) + insertion + text.substring(token.end)
    return next to (token.start + insertion.length)
}
