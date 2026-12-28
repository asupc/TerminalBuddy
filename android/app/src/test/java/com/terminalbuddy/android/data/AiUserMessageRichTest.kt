package com.terminalbuddy.android.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AiUserMessageRichTest {

    private val catalog = AiSlashCatalog(
        skills = listOf("code-skeleton", "token-audit"),
        slashCommands = listOf("goal", "plan", "compact"),
        descriptions = mapOf(
            "goal" to "长程目标模式：持续深入执行直到目标完全达成",
            "code-skeleton" to "提取代码文件或目录的紧凑语法骨架与行号",
            "token-audit" to "审计会话真实 Token 账单与缓存断层",
            "plan" to "制定分步执行方案",
        ),
    )

    @Test
    fun parseUserMessageContentExtractsReplyFilesGoalAndRichTokens() {
        val sentRaw = listOf(
            "> 上一轮关于架构讨论的摘要",
            "@src/components/App.tsx @src/utils/helper.ts:28",
            "[附件: notes.md]\n```\n# 需求说明\n第一条\n第二条\n```",
            "/goal 请结合 /code-skeleton 与 \$token-audit 分析 @src/main.ts:15，并忽略 \$LASTEXITCODE 和 /Users/admin/demo.ts 及 the skill",
        ).joinToString("\n\n")

        val parsed = parseUserMessageContent(sentRaw, catalog)
        assertEquals("上一轮关于架构讨论的摘要", parsed.replyQuote)
        assertEquals(3, parsed.files.size)
        assertEquals("App.tsx", parsed.files[0].name)
        assertEquals("TSX", parsed.files[0].extBadge)
        assertTrue(parsed.files[0].isCode)
        assertEquals("helper.ts", parsed.files[1].name)
        assertEquals(28, parsed.files[1].line)
        assertEquals("notes.md", parsed.files[2].name)
        assertEquals(3, parsed.files[2].lineCount)
        assertTrue(parsed.files[2].inlineText.orEmpty().contains("# 需求说明"))
        assertNotNull(parsed.goalInfo)
        assertTrue(!parsed.bodyText.contains("/goal"))

        val richTokens = tokenizeUserBodyText(parsed.bodyText, catalog).filterNot { it is UserBodySegment.Text }
        assertEquals(3, richTokens.size)
        assertTrue(richTokens[0] is UserBodySegment.Skill && (richTokens[0] as UserBodySegment.Skill).name == "code-skeleton")
        assertTrue(richTokens[1] is UserBodySegment.Skill && (richTokens[1] as UserBodySegment.Skill).name == "token-audit")
        assertTrue(richTokens[2] is UserBodySegment.File && (richTokens[2] as UserBodySegment.File).name == "main.ts")
    }

    @Test
    fun stripTbPromptEnvelopeRemovesSignedWrapperOnly() {
        val wrapped = "<user_request>\n请修复登录\n</user_request>\n\n<tb_orchestration_instructions>\nrules\n\n[TB 0123456789abcdef]\n</tb_orchestration_instructions>"
        assertEquals("请修复登录", stripTbPromptEnvelope(wrapped))

        val unsigned = "<user_request>\n请修复登录\n</user_request>"
        assertEquals(unsigned, stripTbPromptEnvelope(unsigned))
    }

    @Test
    fun tokenizeRecognizesAgentsAndDoesNotMisclassifyFilesOrUnknowns() {
        val tokens = tokenizeUserBodyText("请交给 @claude:sonnet 与 agent:agy/pro 处理 /plan", catalog)
        val agents = tokens.filterIsInstance<UserBodySegment.Agent>()
        assertEquals(2, agents.size)
        assertEquals("claude", agents[0].agent)
        assertEquals("sonnet", agents[0].model)
        assertEquals("antigravity", agents[1].agent)
        assertEquals("pro", agents[1].model)
        assertEquals(1, tokens.filterIsInstance<UserBodySegment.Command>().size)

        for (ignored in listOf("/login", "agent:codexify", "@codex/file.ts", "@codex.ts", "@tauri-apps/api")) {
            val t = tokenizeUserBodyText(ignored, catalog)
            assertTrue(ignored, t.none { it is UserBodySegment.Agent || it is UserBodySegment.Command })
        }
    }

    @Test
    fun deleteComposerKeywordOnBackspaceDeletesWholeKeywordsButExcludesFiles() {
        val keywordCases = listOf(
            Triple("/code-skeleton", 14, "" to 0),
            Triple("请用 /code-skeleton 看看", 17, "请用  看看" to 3),
            Triple("运行 skill:token-audit", 20, "运行 " to 3),
            Triple("使用 \$token-audit", 15, "使用 " to 3),
            Triple("使用 code-skeleton skill", 22, "使用 " to 3),
            Triple("/goal 完成重构", 5, " 完成重构" to 0),
            Triple("/plan", 5, "" to 0),
            Triple("@claude 帮我看下", 7, " 帮我看下" to 0),
            Triple("@codex:o3", 9, "" to 0),
            Triple("交给 agent:agy/pro 处理", 16, "交给  处理" to 3),
        )
        for ((text, cursor, expected) in keywordCases) {
            val simulatedNext = text.removeRange(cursor - 1, cursor)
            assertEquals(text, expected, deleteComposerKeywordOnBackspace(text, cursor, simulatedNext, cursor - 1, catalog))
        }

        val excludedCases = listOf(
            "@src/main.ts" to 12,
            "@src/main.ts:15" to 15,
            "@\"src/中文 文件.ts\"" to 15,
            "普通文字" to 4,
            "@claude" to 5,
            "@claude " to 8,
            "/unknown-cmd" to 12,
        )
        for ((text, cursor) in excludedCases) {
            val simulatedNext = text.removeRange(cursor - 1, cursor)
            assertNull(text, deleteComposerKeywordOnBackspace(text, cursor, simulatedNext, cursor - 1, catalog))
        }
    }
}
