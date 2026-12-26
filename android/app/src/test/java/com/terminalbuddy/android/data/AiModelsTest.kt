package com.terminalbuddy.android.data

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private inline fun <reified T> decode(raw: String): T =
    ApiJson.decodeFromJsonElement(ApiJson.parseToJsonElement(raw) as JsonElement)

class AiModelsTest {
    @Test
    fun `session list payload without messages decodes`() {
        val session = decode<AiSession>(
            """
            {"id":"s1","title":"新对话","provider":"claude","projectPath":"/p","providerId":"llm:x",
             "providerName":"Claude 官方","model":"claude-sonnet-5","status":"idle","messages":[],"approvals":[],
             "error":null,"updatedAt":100,"revision":3}
            """.trimIndent()
        )
        assertEquals("Claude 官方", session.providerName)
        assertEquals("Claude · Claude 官方 · claude-sonnet-5", session.targetLabel)
        assertFalse(session.running)
    }

    @Test
    fun `session tolerates missing optional fields from old servers`() {
        val session = decode<AiSession>(
            """{"id":"s1","title":"t","provider":"codex","projectPath":"p","status":"running","messages":[],"approvals":[],"error":null,"updatedAt":1,"revision":1}"""
        )
        assertEquals(null, session.model)
        assertEquals("服务端默认模型", session.modelLabel)
        assertTrue(session.running)
    }

    @Test
    fun `force stopped session is terminal and still can start a new turn`() {
        val session = decode<AiSession>(
            """{"id":"s1","title":"t","provider":"claude","projectPath":"p","status":"forceStopped","messages":[],"approvals":[],"error":"已强制结束","updatedAt":1,"revision":2}"""
        )
        assertFalse(session.running)
        assertTrue(session.canSend)
        assertEquals("已强制结束", session.statusLabel)
    }

    @Test
    fun `catalog providers decode with default and model effort`() {
        val catalog = decode<AiCatalog>(
            """
            {"providers":[{"id":"default:claude","agent":"claude","name":"服务端默认配置","isDefault":false,
              "models":[{"id":"","label":"服务端默认模型","effort":""}]},
             {"id":"codex:a","agent":"codex","name":"Codex A","isDefault":true,
              "models":[{"id":"gpt-5-codex","label":"gpt-5-codex","effort":"xhigh"}]}]}
            """.trimIndent()
        )
        assertEquals(2, catalog.providers.size)
        assertEquals("Codex · Codex A", catalog.providers[1].label)
        assertEquals("很高", catalog.providers[1].models[0].effortLabel)
        assertEquals("服务端默认模型", catalog.providers[0].models[0].title)
    }

    @Test
    fun `approval details decode into json object`() {
        val approval = decode<AiApproval>(
            """{"id":"a1","method":"exec","details":{"command":"rm -rf build","questions":[{"id":"q1"}]}}"""
        )
        assertEquals("rm -rf build", approval.details.text("command"))
        assertEquals(1, approval.details.rows("questions").size)
        assertEquals(JsonObject(emptyMap()), AiApproval("a2", "m").details)
    }

    @Test
    fun `project enabled agents defaults to both`() {
        val project = decode<AiProject>("""{"name":"p","path":"/p"}""")
        assertTrue(project.enabledAgents.claude)
        assertTrue(project.enabledAgents.codex)
        assertTrue(project.enabledAgents.antigravity)
    }

    @Test
    fun `model effort labels normalize case and new levels`() {
        assertEquals("极高", AiModel(id = "m", effort = " Ultra ").effortLabel)
        assertEquals("关闭", AiModel(id = "m", effort = "none").effortLabel)
        assertEquals("自动", AiModel(id = "m", effort = "Auto").effortLabel)
        assertEquals("跟随服务端", AiModel(id = "m", effort = "default").effortLabel)
    }

    @Test
    fun `slash catalog decodes and terminal commands are excluded`() {
        val session = decode<AiSession>(
            """
            {"id":"s1","title":"t","provider":"claude","projectPath":"p","status":"idle","messages":[],"approvals":[],
             "error":null,"updatedAt":1,"revision":2,
             "slashCatalog":{"skills":["code-review"],"slashCommands":["cost","code-review","doctor"],
             "terminalSlashCommands":["doctor"]}}
            """.trimIndent()
        )
        val catalog = requireNotNull(session.slashCatalog)
        assertEquals(listOf("code-review"), catalog.skills)
        val items = slashCompletions(catalog, "/")
        assertEquals(listOf("cost", "code-review"), items.map { it.name })
        assertEquals(listOf(false, true), items.map { it.isSkill })
    }

    @Test
    fun `slash completions follow prefix and stop after a space`() {
        val catalog = AiSlashCatalog(slashCommands = listOf("model", "cost", "compact"), skills = listOf("model"))
        assertEquals(listOf("model"), slashCompletions(catalog, "/mo").map { it.name })
        assertTrue(slashCompletions(catalog, "/model ").isEmpty())
        assertTrue(slashCompletions(catalog, "model").isEmpty())
        assertTrue(slashCompletions(null, "/").isEmpty())
        assertEquals(2, slashCompletions(catalog, "/", limit = 2).size)
    }

    @Test
    fun `old servers without slash catalog stay usable`() {
        val session = decode<AiSession>(
            """{"id":"s1","title":"t","provider":"codex","projectPath":"p","status":"idle","messages":[],"approvals":[],"error":null,"updatedAt":1,"revision":1}"""
        )
        assertNull(session.slashCatalog)
        assertTrue(slashCompletions(session.slashCatalog, "/").isEmpty())
    }

    @Test
    fun `slash completions support fullwidth slash standalone skills substring and terminal commands`() {
        val catalog = AiSlashCatalog(
            skills = listOf("code-review", "deploy-app"),
            slashCommands = listOf("compact", "doctor"),
            terminalSlashCommands = listOf("doctor"),
        )
        assertEquals(
            listOf("compact", "code-review", "deploy-app"),
            slashCompletions(catalog, "／").map { it.name },
        )
        assertEquals(
            listOf("code-review"),
            slashCompletions(catalog, "/review").map { it.name },
        )
        assertTrue(slashCompletions(catalog, "/doc", includeTerminalCommands = false).isEmpty())
        assertEquals(
            listOf("doctor"),
            slashCompletions(catalog, "/doc", includeTerminalCommands = true).map { it.name },
        )
        val merged = mergeSlashCatalogs(
            AiSlashCatalog(skills = listOf("s1"), slashCommands = listOf("compact")),
            defaultSlashCatalogForProvider("claude"),
        )
        assertTrue(merged != null)
        assertTrue("s1" in merged!!.skills)
        assertTrue("compact" in merged.slashCommands)
        assertTrue("model" in merged.slashCommands)
    }

    @Test
    fun `codex default slash catalog separates native and terminal commands`() {
        val codex = requireNotNull(defaultSlashCatalogForProvider("codex"))
        val nativeNames = slashCompletions(codex, "/", limit = 20, includeTerminalCommands = false).map { it.name }
        assertEquals(listOf("review", "plan", "compact", "clear", "diff", "status", "init", "model", "mcp", "fork", "fast", "help"), nativeNames)
        val terminalNames = slashCompletions(codex, "/", limit = 20, includeTerminalCommands = true).map { it.name }
        assertTrue("approvals" in terminalNames)
        assertTrue("permissions" in terminalNames)
    }

    @Test
    fun `antigravity session decodes provider label and acp config options`() {
        val session = decode<AiSession>(
            """
            {"id":"s2","title":"ACP 对话","provider":"antigravity","projectPath":"/p","providerId":"default:antigravity",
             "providerName":"Google 账号（ACP）","model":"gemini-4-neon","status":"idle","messages":[],"approvals":[],
             "error":null,"updatedAt":10,"revision":2,
             "configOptions":[{"id":"model","name":"模型","category":"model","currentValue":"gemini-4-neon",
             "options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"}]}]}
            """.trimIndent()
        )
        assertEquals("Antigravity", session.providerLabel)
        assertEquals(1, session.configOptions.size)
        assertEquals("gemini-4-neon", session.configOptions[0].currentValue)
    }
}
