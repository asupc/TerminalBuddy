package com.terminalbuddy.android.data

import kotlin.math.roundToInt

/**
 * 与 PC 端 `userMessageRich.ts` / `composerDraft.ts` 对齐的用户消息富文本解析与关键词整段删除逻辑。
 * 纯 Kotlin 实现（不依赖 Android Context），便于 JVM 单测验证。
 */

val BUILTIN_SLASH_DESCRIPTIONS: Map<String, String> = mapOf(
    "goal" to "长程目标模式：持续深入执行并严格验证，直到指定目标完全达成",
    "plan" to "规划模式：在动手执行前先制定分步实施方案",
    "boost" to "深度增强编排：调用多视角策略规划与严格验证处理复杂任务",
    "teamwork" to "多代理协作：组建自主协作的 Agent 团队处理大型工程任务",
    "swarm" to "并行代理集群：启动多工作代理在共享看板上并行推进任务",
    "grill-me" to "方案访谈对齐：通过交互式追问厘清设计决策与边界条件",
    "learn" to "经验沉淀：总结近期纠偏或排障经验并固化为可复用规则或技能",
    "schedule" to "定时与周期任务：按计划周期或倒计时自动触发指令",
    "browser" to "浏览器代理：调用浏览器能力完成网页检索与交互任务",
    "compact" to "压缩上下文：总结历史对话以释放上下文窗口空间",
    "usage" to "用量与配额：查看当前会话 Token 消耗与账号额度状态",
    "clear" to "清空当前会话上下文并重新开始",
    "model" to "查看或切换当前会话使用的模型与推理等级",
    "help" to "查看可用斜杠命令与使用帮助",
    "review" to "代码审查：检查当前变更或拉取请求中的缺陷与风险",
    "security-review" to "安全审查：分析当前分支改动中的潜在安全漏洞",
    "pr-comments" to "读取并处理当前 GitHub PR 的评审意见",
    "simplify" to "精简优化：复查近期修改的代码质量、复用性与简洁度",
    "init" to "扫描当前仓库结构并生成项目协作规范文件",
    "memory" to "查看或管理项目与用户级持久记忆及指令文件",
    "context" to "分析当前上下文窗口各项内容的 Token 占用分布",
    "cost" to "查看当前会话累计 Token 用量与费用统计",
    "status" to "查看当前会话状态、模型、工作目录与连接信息",
    "effort" to "调整模型思考与推理投入等级",
    "fast" to "切换快速响应模式",
    "mcp" to "查看和管理已连接的 MCP 服务与工具状态",
    "agents" to "查看可用的自定义子代理配置",
    "permissions" to "查看或调整工具执行权限规则",
    "diff" to "查看当前工作区未提交的 Git 变更差异",
    "btw" to "旁路提问：不打断当前主任务流进行简短问答",
    "export" to "将当前对话导出为文本或 Markdown 文件",
    "fork" to "从当前对话节点分叉出独立的新会话",
)

private val CODE_FILE_EXTENSIONS: Set<String> = setOf(
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "kts",
    "c", "cc", "cpp", "h", "hpp", "cs", "swift", "rb", "php", "vue", "svelte",
    "css", "scss", "less", "html", "htm", "xml", "svg", "json", "jsonc", "yaml", "yml",
    "toml", "ini", "sql", "sh", "bash", "zsh", "ps1", "bat", "cmd",
)

data class ParsedUserFileAttachment(
    val key: String,
    val name: String,
    val path: String,
    val dirHint: String,
    val extBadge: String,
    val isCode: Boolean,
    val line: Int? = null,
    val inlineText: String? = null,
    val lineCount: Int? = null,
    val sizeLabel: String? = null,
    val previewSnippet: String? = null,
)

data class ParsedGoalInfo(
    val description: String,
    val summary: String,
)

data class ParsedUserMessageContent(
    val replyQuote: String? = null,
    val files: List<ParsedUserFileAttachment> = emptyList(),
    val bodyText: String = "",
    val goalInfo: ParsedGoalInfo? = null,
)

sealed interface UserBodySegment {
    val rawText: String

    data class Text(val text: String) : UserBodySegment {
        override val rawText: String get() = text
    }

    data class Skill(val raw: String, val name: String, val description: String) : UserBodySegment {
        override val rawText: String get() = raw
    }

    data class Goal(val raw: String, val name: String, val description: String) : UserBodySegment {
        override val rawText: String get() = raw
    }

    data class Command(val raw: String, val name: String, val description: String) : UserBodySegment {
        override val rawText: String get() = raw
    }

    data class File(
        val raw: String,
        val path: String,
        val name: String,
        val dirHint: String,
        val extBadge: String,
        val isCode: Boolean,
        val line: Int? = null,
    ) : UserBodySegment {
        override val rawText: String get() = raw
    }

    data class Agent(
        val raw: String,
        val agent: String,
        val model: String? = null,
        val label: String,
        val description: String,
    ) : UserBodySegment {
        override val rawText: String get() = raw
    }
}

data class ResolvedSlashOrSkillInfo(
    val kind: String, // "skill" | "goal" | "command"
    val name: String,
    val description: String,
    val isKnownSkill: Boolean,
    val isKnownCommand: Boolean,
)

data class FileDisplayParts(
    val path: String,
    val name: String,
    val dirHint: String,
    val extBadge: String,
    val isCode: Boolean,
    val line: Int? = null,
)

fun formatByteSize(bytes: Int): String {
    if (bytes < 1024) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024.0) {
        return if (kb < 10.0) String.format(java.util.Locale.US, "%.1f KB", kb) else "${kb.roundToInt()} KB"
    }
    return String.format(java.util.Locale.US, "%.1f MB", kb / 1024.0)
}

private val FILE_LINE_REGEX = Regex("^(.*?):L?(\\d+)(?:-L?\\d+)?$", RegexOption.IGNORE_CASE)
private val SINGLE_DRIVE_LETTER_REGEX = Regex("^[a-zA-Z]$")

fun splitFilePathAndLine(rawToken: String): Pair<String, Int?> {
    val match = FILE_LINE_REGEX.matchEntire(rawToken)
    if (match != null) {
        val path = match.groupValues[1]
        if (path.isNotEmpty() && !SINGLE_DRIVE_LETTER_REGEX.matches(path)) {
            val lineNum = match.groupValues[2].toIntOrNull()
            return path to lineNum?.takeIf { it > 0 }
        }
    }
    return rawToken to null
}

fun extractFileDisplayParts(rawPath: String): FileDisplayParts {
    val (path, line) = splitFilePathAndLine(rawPath)
    val normalized = path.replace('\\', '/').trimEnd('/')
    val slashIdx = normalized.lastIndexOf('/')
    val name = if (slashIdx >= 0) normalized.substring(slashIdx + 1) else normalized.ifEmpty { path }
    val dirHint = if (slashIdx > 0) normalized.substring(0, slashIdx) else ""
    val dotIdx = name.lastIndexOf('.')
    val rawExt = if (dotIdx > 0 && dotIdx < name.length - 1) name.substring(dotIdx + 1).lowercase() else ""
    val extBadge = rawExt.uppercase()
    val isCode = rawExt in CODE_FILE_EXTENSIONS
    return FileDisplayParts(path = path, name = name, dirHint = dirHint, extBadge = extBadge, isCode = isCode, line = line)
}

fun formatImageFormatBadge(mediaType: String?, name: String?): String {
    val mime = mediaType?.trim()?.lowercase().orEmpty()
    if (mime.startsWith("image/")) {
        val sub = mime.removePrefix("image/").substringBefore('+').substringBefore(';').trim()
        if (sub == "jpeg") return "JPG"
        if (sub.isNotEmpty()) return sub.uppercase()
    }
    if (!name.isNullOrBlank()) {
        val dot = name.lastIndexOf('.')
        if (dot > 0 && dot < name.length - 1) {
            val ext = name.substring(dot + 1).uppercase()
            return if (ext == "JPEG") "JPG" else ext
        }
    }
    return "IMG"
}

private fun buildSkillsMap(catalog: AiSlashCatalog?): Map<String, String> {
    if (catalog == null || catalog.skills.isEmpty()) return emptyMap()
    val map = LinkedHashMap<String, String>()
    for (raw in catalog.skills) {
        val trimmed = raw.trim()
        if (trimmed.isNotEmpty()) map[trimmed.lowercase()] = trimmed
    }
    return map
}

private fun lookupCatalogDescription(name: String, catalog: AiSlashCatalog?): String? {
    val descriptions = catalog?.descriptions
    if (!descriptions.isNullOrEmpty()) {
        descriptions[name]?.trim()?.takeIf(String::isNotEmpty)?.let { return it }
        val lower = name.lowercase()
        for ((key, value) in descriptions) {
            if (key.lowercase() == lower && value.isNotBlank()) return value.trim()
        }
        val colonIdx = name.lastIndexOf(':')
        if (colonIdx >= 0 && colonIdx < name.length - 1) {
            val shortName = name.substring(colonIdx + 1)
            descriptions[shortName]?.trim()?.takeIf(String::isNotEmpty)?.let { return it }
            val shortLower = shortName.lowercase()
            for ((key, value) in descriptions) {
                if (key.lowercase() == shortLower && value.isNotBlank()) return value.trim()
            }
        }
    }
    return BUILTIN_SLASH_DESCRIPTIONS[name.lowercase()]
}

private val LEADING_SLASH_PREFIX = Regex("^[\\/／$]+")
private val LEADING_SKILL_PREFIX = Regex("^skill:", RegexOption.IGNORE_CASE)
private val CJK_CHAR_REGEX = Regex("[\\u4e00-\\u9fa5]")

fun resolveSlashOrSkillInfo(
    rawName: String,
    forceSkill: Boolean,
    catalog: AiSlashCatalog?,
): ResolvedSlashOrSkillInfo {
    val cleaned = rawName.trim()
        .replace(LEADING_SLASH_PREFIX, "")
        .replace(LEADING_SKILL_PREFIX, "")
        .trim()
    val lower = cleaned.lowercase()
    if (!forceSkill && lower == "goal") {
        val cliDesc = lookupCatalogDescription("goal", catalog)
        val defaultGoalDesc = BUILTIN_SLASH_DESCRIPTIONS["goal"]!!
        val description = if (cliDesc != null && cliDesc != defaultGoalDesc && !CJK_CHAR_REGEX.containsMatchIn(cliDesc)) {
            "$defaultGoalDesc\n$cliDesc"
        } else {
            cliDesc ?: defaultGoalDesc
        }
        return ResolvedSlashOrSkillInfo("goal", "goal", description, isKnownSkill = false, isKnownCommand = true)
    }

    val skillsMap = buildSkillsMap(catalog)
    val canonicalSkill = skillsMap[lower]
        ?: if (':' in lower) skillsMap[lower.substringAfterLast(':')] else null
    val isKnownSkill = canonicalSkill != null

    val cmdSet = catalog?.slashCommands.orEmpty().map { it.trim().lowercase() }.filter(String::isNotEmpty).toSet()
    val isKnownCommand = isKnownSkill || lower in cmdSet || BUILTIN_SLASH_DESCRIPTIONS.containsKey(lower)

    val effectiveName = canonicalSkill ?: cleaned
    val kind = if (forceSkill || isKnownSkill) "skill" else "command"
    val foundDesc = lookupCatalogDescription(effectiveName, catalog)
    val description = foundDesc ?: if (kind == "skill") {
        "已引用 Skill「$effectiveName」"
    } else {
        "斜杠命令 /$effectiveName"
    }

    return ResolvedSlashOrSkillInfo(kind, effectiveName, description, isKnownSkill, isKnownCommand)
}

private val HEX_16_REGEX = Regex("^[0-9a-f]{16}$")

/** 剥离 Antigravity 首轮编排信封（仅在结构完整且带 `[TB <16位hex>]` 签名标记时剥离）。 */
fun stripTbPromptEnvelope(text: String): String {
    val open = "<user_request>\n"
    val close = "\n</user_request>\n\n<tb_orchestration_instructions>\n"
    if (!text.startsWith(open)) return text
    val closeIdx = text.indexOf(close)
    if (closeIdx < 0) return text
    val trailer = text.substring(closeIdx + close.length)
    val endTag = "\n\n[TB "
    val suffix = "]\n</tb_orchestration_instructions>"
    val tagIdx = trailer.lastIndexOf(endTag)
    if (tagIdx < 0 || !trailer.endsWith(suffix)) return text
    val hexTag = trailer.substring(tagIdx + endTag.length, trailer.length - suffix.length)
    if (!HEX_16_REGEX.matches(hexTag)) return text
    return text.substring(open.length, closeIdx)
}

private fun decodeQuotedFilePath(raw: String): String {
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
        val inner = raw.substring(1, raw.length - 1)
        val sb = StringBuilder(inner.length)
        var i = 0
        while (i < inner.length) {
            val ch = inner[i]
            if (ch == '\\' && i + 1 < inner.length) {
                val next = inner[i + 1]
                when (next) {
                    '"', '\\', '/' -> { sb.append(next); i += 2 }
                    'n' -> { sb.append('\n'); i += 2 }
                    'r' -> { sb.append('\r'); i += 2 }
                    't' -> { sb.append('\t'); i += 2 }
                    else -> { sb.append(ch); i++ }
                }
            } else {
                sb.append(ch)
                i++
            }
        }
        return sb.toString()
    }
    if (raw.startsWith('\'') && raw.endsWith('\'') && raw.length >= 2) {
        return raw.substring(1, raw.length - 1)
    }
    return raw
}

private val KNOWN_EXTENSIONLESS_FILES = Regex(
    "^(?:Makefile|Dockerfile|Jenkinsfile|Procfile|LICENSE|README|Cargo\\.lock)$",
    RegexOption.IGNORE_CASE,
)
private val FILE_EXTENSION_REGEX = Regex("\\.[a-zA-Z0-9]{1,10}$")

private fun looksLikeInlineFilePath(candidate: String): Boolean {
    if (candidate.isEmpty() || candidate.length > 260) return false
    val (path, _) = splitFilePathAndLine(candidate)
    if (path.isEmpty() || path.startsWith("//") || path.contains("..")) return false
    if (path.endsWith('/') || path.contains('\\')) return true
    val fileName = path.substringAfterLast('/')
    if (KNOWN_EXTENSIONLESS_FILES.matches(fileName)) return true
    return FILE_EXTENSION_REGEX.containsMatchIn(path)
}

// 使用编号捕获组以兼容所有 Android API 版本：
// 1: slashWhole, 2: slashName
// 3: skillPrefixName
// 4: dollarWhole, 5: dollarName
// 6: wordSkillWhole, 7: wordBefore
// 8: inlineAgentWhole, 9: inlineAgent, 10: inlineModel
// 11: headAgentWhole, 12: headAgent, 13: headModel
// 14: fileWhole, 15: filePath
private val USER_BODY_TOKEN_REGEX = Regex(
    """((?:^|(?<=[\s(\[（【，。！？：；]))[/／]([a-zA-Z][\w:.-]*)(?![\w:./\\-]))""" +
        """|(?:\bskill:([a-zA-Z0-9_.:-]+))""" +
        """|((?:^|(?<=[\s(\[（【，。！？：；]))\$([a-zA-Z][a-zA-Z0-9_.:-]*)(?![\w:./\\{-]))""" +
        """|((?<![a-zA-Z0-9_.:-])([a-zA-Z][a-zA-Z0-9_.:-]{0,48})\s+skill\b)""" +
        """|((?:^|(?<=[\s(\[（【，。！？：；]))agent:(claude|antigravity|codex|agy)(?![\w:.-])(?:/([^\s,;，；)）\]】"'`]+))?)""" +
        """|((?:^|(?<=[\s(\[（【，。！？：；]))@(claude|antigravity|codex)(?::([^\s,;，；)）\]】"'`]+))?)(?![\w:./\\-])""" +
        """|((?:^|(?<=[\s(\[（【，。！？：；]))@("(?:\\.|[^"\\])*"|'[^'\r\n]*'|[^\s,;，；)）\]】"'`]+))""",
    RegexOption.IGNORE_CASE,
)

private val TRAILING_FILE_PUNCTUATION = Regex("[.!?。！？：]+$")

fun tokenizeUserBodyText(
    rawBodyText: String,
    catalog: AiSlashCatalog? = null,
): List<UserBodySegment> {
    if (rawBodyText.isEmpty()) return emptyList()
    val bodyText = stripTbPromptEnvelope(rawBodyText)
    val segments = mutableListOf<UserBodySegment>()
    var lastIndex = 0

    fun pushPlainText(str: String) {
        if (str.isEmpty()) return
        val prev = segments.lastOrNull()
        if (prev is UserBodySegment.Text) {
            segments[segments.lastIndex] = UserBodySegment.Text(prev.text + str)
        } else {
            segments.add(UserBodySegment.Text(str))
        }
    }

    fun buildAgentSegment(raw: String, agent: String, model: String?): UserBodySegment.Agent {
        val canonical = if (agent.lowercase() == "agy") "antigravity" else agent.lowercase()
        val display = when (canonical) {
            "antigravity" -> "Antigravity"
            "claude" -> "Claude"
            else -> "Codex"
        }
        val modelLabel = model?.trim().orEmpty()
        return UserBodySegment.Agent(
            raw = raw,
            agent = canonical,
            model = modelLabel.takeIf(String::isNotEmpty),
            label = if (modelLabel.isNotEmpty()) "$display · $modelLabel" else display,
            description = "指定由 $display${if (modelLabel.isNotEmpty()) "（模型 $modelLabel）" else ""} 处理的跨引擎任务标记",
        )
    }

    for (match in USER_BODY_TOKEN_REGEX.findAll(bodyText)) {
        val full = match.value
        val start = match.range.first
        if (start > lastIndex) {
            pushPlainText(bodyText.substring(lastIndex, start))
        }

        val slashWhole = match.groups[1]?.value
        val slashName = match.groups[2]?.value
        val skillPrefixName = match.groups[3]?.value
        val dollarWhole = match.groups[4]?.value
        val dollarName = match.groups[5]?.value
        val wordSkillWhole = match.groups[6]?.value
        val wordBefore = match.groups[7]?.value
        val inlineAgentWhole = match.groups[8]?.value
        val inlineAgent = match.groups[9]?.value
        val inlineModel = match.groups[10]?.value
        val headAgentWhole = match.groups[11]?.value
        val headAgent = match.groups[12]?.value
        val headModel = match.groups[13]?.value
        val fileWhole = match.groups[14]?.value
        val filePath = match.groups[15]?.value

        when {
            slashWhole != null && slashName != null -> {
                val info = resolveSlashOrSkillInfo(slashName, forceSkill = false, catalog = catalog)
                if (!info.isKnownCommand) {
                    pushPlainText(full)
                } else {
                    when (info.kind) {
                        "skill" -> segments.add(UserBodySegment.Skill(full, info.name, info.description))
                        "goal" -> segments.add(UserBodySegment.Goal(full, info.name, info.description))
                        else -> segments.add(UserBodySegment.Command(full, info.name, info.description))
                    }
                }
            }
            skillPrefixName != null -> {
                val info = resolveSlashOrSkillInfo(skillPrefixName, forceSkill = true, catalog = catalog)
                segments.add(UserBodySegment.Skill(full, info.name, info.description))
            }
            dollarWhole != null && dollarName != null -> {
                val info = resolveSlashOrSkillInfo(dollarName, forceSkill = true, catalog = catalog)
                if (!info.isKnownSkill) {
                    pushPlainText(full)
                } else {
                    segments.add(UserBodySegment.Skill(full, info.name, info.description))
                }
            }
            wordSkillWhole != null && wordBefore != null -> {
                val info = resolveSlashOrSkillInfo(wordBefore, forceSkill = true, catalog = catalog)
                if (!info.isKnownSkill) {
                    pushPlainText(full)
                } else {
                    segments.add(UserBodySegment.Skill(full, info.name, info.description))
                }
            }
            inlineAgentWhole != null && inlineAgent != null -> {
                segments.add(buildAgentSegment(full, inlineAgent, inlineModel))
            }
            headAgentWhole != null && headAgent != null -> {
                segments.add(buildAgentSegment(full, headAgent, headModel))
            }
            fileWhole != null && filePath != null -> {
                val explicitlyQuoted = filePath.startsWith('"') || filePath.startsWith('\'')
                val rawPath = if (explicitlyQuoted) filePath else filePath.replace(TRAILING_FILE_PUNCTUATION, "")
                val candidatePath = decodeQuotedFilePath(rawPath)
                if (candidatePath.isEmpty() || (!explicitlyQuoted && !looksLikeInlineFilePath(candidatePath))) {
                    pushPlainText(full)
                } else {
                    val parts = extractFileDisplayParts(candidatePath)
                    segments.add(
                        UserBodySegment.File(
                            raw = "@$rawPath",
                            path = parts.path,
                            name = parts.name,
                            dirHint = parts.dirHint,
                            extBadge = parts.extBadge,
                            isCode = parts.isCode,
                            line = parts.line,
                        ),
                    )
                    pushPlainText(full.substring(rawPath.length + 1))
                }
            }
            else -> pushPlainText(full)
        }

        lastIndex = match.range.last + 1
    }

    if (lastIndex < bodyText.length) {
        pushPlainText(bodyText.substring(lastIndex))
    }

    return segments
}

private val INLINE_ATTACHMENT_REGEX = Regex(
    """^\[附件:\s*("(?:\\.|[^"\\])*"|[^\]\r\n]+)\]\r?\n(`{3,})\r?\n([\s\S]*?)\r?\n\2(?=\r?$|\r?\n)""",
    setOf(RegexOption.MULTILINE),
)
private val PARAGRAPH_SPLIT_REGEX = Regex("\\r?\\n\\r?\\n")
private val LEADING_GOAL_REGEX = Regex(
    """^[/／]goal(?=$|[\s)\]）】.,;:!?，。；：！？])([\s\S]*)""",
    RegexOption.IGNORE_CASE,
)

fun parseUserMessageContent(
    rawTextInput: String,
    catalog: AiSlashCatalog? = null,
    preserveBodyMarkers: Boolean = false,
): ParsedUserMessageContent {
    if (rawTextInput.isEmpty()) return ParsedUserMessageContent()
    val rawText = stripTbPromptEnvelope(rawTextInput)

    val inlineFiles = mutableListOf<ParsedUserFileAttachment>()
    val refFiles = mutableListOf<ParsedUserFileAttachment>()
    var fileIndex = 0

    val withoutInline = INLINE_ATTACHMENT_REGEX.replace(rawText) { match ->
        val rawName = match.groupValues[1].trim()
        val content = match.groupValues[3]
        val name = decodeQuotedFilePath(rawName)
        if (name.isEmpty()) return@replace match.value
        val parts = extractFileDisplayParts(name)
        val lineCount = if (content.isEmpty()) 0 else content.split(Regex("\\r?\\n")).size
        val bytes = content.toByteArray(Charsets.UTF_8).size
        val previewLines = content.lineSequence().map(String::trim).filter(String::isNotEmpty).take(4).toList()
        inlineFiles.add(
            ParsedUserFileAttachment(
                key = "inline-${fileIndex++}-$name",
                name = parts.name,
                path = parts.path,
                dirHint = parts.dirHint,
                extBadge = parts.extBadge,
                isCode = parts.isCode,
                inlineText = content,
                lineCount = lineCount,
                sizeLabel = formatByteSize(bytes),
                previewSnippet = previewLines.joinToString("\n"),
            ),
        )
        ""
    }

    val paragraphs = withoutInline.split(PARAGRAPH_SPLIT_REGEX).map(String::trim).filter(String::isNotEmpty)
    var replyQuote: String? = null
    val keptParagraphs = mutableListOf<String>()
    val seenPaths = mutableSetOf<String>()

    for (i in paragraphs.indices) {
        val para = paragraphs[i]
        if (!preserveBodyMarkers && i == 0 && para.startsWith("> ") && '\n' !in para && (paragraphs.size > 1 || inlineFiles.isNotEmpty())) {
            val quote = para.substring(2).trim()
            if (quote.isNotEmpty()) {
                replyQuote = quote
                continue
            }
        }
        val tokens = tokenizeUserBodyText(para, catalog)
        if (tokens.any { it is UserBodySegment.File } &&
            tokens.all { it is UserBodySegment.File || (it is UserBodySegment.Text && it.text.isBlank()) }
        ) {
            for (token in tokens) {
                if (token !is UserBodySegment.File) continue
                val rawPath = token.path + (token.line?.let { ":L$it" } ?: "")
                if (rawPath.isEmpty() || !seenPaths.add(rawPath)) continue
                val parts = extractFileDisplayParts(rawPath)
                refFiles.add(
                    ParsedUserFileAttachment(
                        key = "ref-${fileIndex++}-$rawPath",
                        name = parts.name,
                        path = parts.path,
                        dirHint = parts.dirHint,
                        extBadge = parts.extBadge,
                        isCode = parts.isCode,
                        line = parts.line,
                    ),
                )
            }
            continue
        }
        keptParagraphs.add(para)
    }

    val files = refFiles + inlineFiles
    var bodyText = keptParagraphs.joinToString("\n\n")
    var goalInfo: ParsedGoalInfo? = null

    val goalMatch = LEADING_GOAL_REGEX.matchEntire(bodyText)
    if (goalMatch != null && !preserveBodyMarkers) {
        val info = resolveSlashOrSkillInfo("goal", forceSkill = false, catalog = catalog)
        val afterGoal = goalMatch.groupValues[1].trim()
        val firstLine = afterGoal.lineSequence().firstOrNull(String::isNotBlank)?.trim().orEmpty()
        goalInfo = ParsedGoalInfo(description = info.description, summary = firstLine.take(120))
        bodyText = afterGoal
    }

    return ParsedUserMessageContent(
        replyQuote = replyQuote,
        files = files,
        bodyText = bodyText,
        goalInfo = goalInfo,
    )
}

/**
 * 光标紧贴关键词末尾退格（删除最后一个字符）时整段删除，排除文件引用与普通文本。
 * 覆盖 skill（/skill、skill:name、$skill、name skill）、/goal、已注册斜杠命令与 @agent / agent:xxx。
 */
fun deleteComposerKeywordAtCursor(
    text: String,
    cursor: Int,
    catalog: AiSlashCatalog? = null,
): Pair<String, Int>? {
    if (cursor <= 0 || cursor > text.length) return null
    val tokens = tokenizeUserBodyText(text, catalog)
    if (tokens.joinToString("") { it.rawText } != text) return null
    var offset = 0
    for (token in tokens) {
        val start = offset
        val end = offset + token.rawText.length
        offset = end
        val isWholeDeleteKeyword = token is UserBodySegment.Skill ||
            token is UserBodySegment.Goal ||
            token is UserBodySegment.Command ||
            token is UserBodySegment.Agent
        if (end == cursor && isWholeDeleteKeyword) {
            return (text.substring(0, start) + text.substring(end)) to start
        }
    }
    return null
}

/**
 * 适配 Android 软键盘输入法：检测 `onValueChange` 中的单字符退格动作，若删除的是关键词最后一个字符则整段删除。
 */
fun deleteComposerKeywordOnBackspace(
    prevText: String,
    prevCursor: Int,
    nextText: String,
    nextCursor: Int,
    catalog: AiSlashCatalog? = null,
): Pair<String, Int>? {
    if (prevCursor <= 0 || prevCursor > prevText.length) return null
    if (nextText.length != prevText.length - 1 || nextCursor != prevCursor - 1) return null
    if (prevText.removeRange(nextCursor, prevCursor) != nextText) return null
    return deleteComposerKeywordAtCursor(prevText, prevCursor, catalog)
}
