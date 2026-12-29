package com.terminalbuddy.android.data

import org.junit.Assert.*
import org.junit.Test

class AiDelegationMessageTest {
    private fun node(body: String = "## 结果\n\n- **通过**", status: String = "completed") =
        """<delegation_result task_id="deleg-538cc9b564da" child_session_id="74672e9b-abd0-493d-b184-53521e8ffec3" status="$status">
$body
</delegation_result>"""

    @Test fun parsesCompleteResultAndPreservesSurroundingMarkdown() {
        val text = "这是自动回传。\n\n${node()}\n\n请继续。"
        val parts = requireNotNull(parseDelegationMessage(text))
        assertEquals(3, parts.size)
        assertEquals("这是自动回传。", (parts[0] as DelegationMessagePart.Markdown).text)
        val result = parts[1] as DelegationMessagePart.Result
        assertEquals("deleg-538cc9b564da", result.taskId)
        assertEquals("74672e9b-abd0-493d-b184-53521e8ffec3", result.childSessionId)
        assertEquals("## 结果\n\n- **通过**", result.text)
        assertEquals("请继续。", (parts[2] as DelegationMessagePart.Markdown).text)
        assertEquals(parts, parseDelegationMessage(text.replace("\n", "\r\n"))?.map {
            when (it) {
                is DelegationMessagePart.Markdown -> it.copy(text = it.text.replace("\r\n", "\n"))
                is DelegationMessagePart.Result -> it.copy(text = it.text.replace("\r\n", "\n"))
            }
        })
        assertEquals("", (parseDelegationMessage(node("").replace('"', '\''))!![0] as DelegationMessagePart.Result).text)
    }

    @Test fun callbacksShareDisplayRulesAcrossRolesButNeverConsumeToolLogs() {
        val source = node("## 复验报告\n\n**已通过**：`检查项`。") + "\n\n请继续。"
        val parts = requireNotNull(parseDelegationMessage(source))
        for (role in listOf("user", "assistant", "system")) {
            assertEquals(role, parts, messageDelegationParts(role, source))
            assertNull(messageDelegationParts(role, "```xml\n$source\n```"))
        }
        assertNull(messageDelegationParts("tool", source))
        val wrapped = "<user_request>\n$source\n</user_request>\n\n<tb_orchestration_instructions>\nrules\n\n[TB 0123456789abcdef]\n</tb_orchestration_instructions>"
        assertEquals(parts, messageDelegationParts("user", wrapped))
    }

    @Test fun malformedAndCodeExamplesFallBackToOriginal() {
        listOf(
            "普通消息", "<delegation_result task_id=\"x\">", node().replace("</delegation_result>", ""),
            node().replace("task_id=", "other="), node().replace("task_id=\"deleg-538cc9b564da\"", "task_id=\"\""),
            node().replace("status=\"completed\"", "status=\"completed\" status=\"failed\""),
            node().replace("<delegation_result ", "<delegation_result-example "),
            "```xml\n${node()}\n```", "~~~~xml\n${node()}\n~~~~", "```xml\n${node()}",
            "    ${node().replace("\n", "\n    ")}",
        ).forEach { assertNull(it, parseDelegationMessage(it)) }
    }

    @Test fun reportCodeAndMultipleResultsArePreserved() {
        val report = "> 报告引用\n\n/goal 不应被抽离\n\n@src/main.ts\n\n```xml\n</delegation_result>\n```"
        assertEquals(report, (parseDelegationMessage(node(report))!![0] as DelegationMessagePart.Result).text)
        assertEquals(2, parseDelegationMessage("${node()}\n${node("失败详情", "failed")}")!!.size)
        val recovered = parseDelegationMessage(node().replace("</delegation_result>", "") + "\n" + node("完整报告"))!!
        assertEquals("完整报告", (recovered.last() as DelegationMessagePart.Result).text)
    }

    @Test fun statusAndMarkdownFormatting() {
        mapOf("completed" to "已完成", "failed" to "执行失败", "stopped" to "已中断", "cancelled" to "已中断", "future-status" to "future-status")
            .forEach { (status, label) -> assertEquals(label, delegationStatusLabel(status)) }
        listOf("# 标题", "**粗体**", "- 列表", "1. 列表", "> 引用", "`code`", "```ts\nlet n = 1;\n```", "[文档](https://example.com)", "| A | B |\n| --- | --- |")
            .forEach { assertTrue(it, hasMarkdownFormatting(it)) }
        listOf("普通消息", "/goal 请继续", "@src/main.ts", "agent:claude 请检查")
            .forEach { assertFalse(it, hasMarkdownFormatting(it)) }
    }
    @Test fun unclosedReportFenceDoesNotHideClosingNodeOrNextResult() {
        for (body in listOf("```ts\n未闭合报告", "~~~~text\n未闭合报告", "```inline```\n正文")) {
            assertEquals(body, (parseDelegationMessage(node(body))!!.first() as DelegationMessagePart.Result).text)
        }
        val parts = parseDelegationMessage("${node("```ts\n截断报告")}\n${node("下一张报告")}")!!
        assertEquals(2, parts.filterIsInstance<DelegationMessagePart.Result>().size)
    }

    @Test fun intrawordUnderscoresDoNotTriggerMarkdownAndMixedPartsKeepMetadata() {
        listOf("@src/__init__.py", "foo__bar__baz").forEach { assertFalse(hasMarkdownFormatting(it)) }
        assertTrue(hasMarkdownFormatting("这是 __重点__。"))
        val text = "> 引用\n\n[附件: notes.md]\n```\n附件内容\n```\n\n/goal 检查文件\n\n${node("/goal 报告内容")}"
        val parts = parseDelegationMessage(text)!!
        val parsed = parseUserMessageContent((parts.first() as DelegationMessagePart.Markdown).text)
        assertEquals("引用", parsed.replyQuote)
        assertEquals("notes.md", parsed.files.single().name)
        assertNotNull(parsed.goalInfo)
    }

    @Test fun codeExamplesKeepLiteralAgentAndFileText() {
        assertTrue(hasMarkdownCode("```ts\nagent:claude @src/main.ts\n```"))
        assertTrue(hasMarkdownCode("查看 `agent:claude` 示例"))
        assertFalse(hasMarkdownCode("1. agent:claude 检查 @src/main.ts"))
    }

}
