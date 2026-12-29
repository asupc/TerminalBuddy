package com.terminalbuddy.android.data

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class AiProviderAdminTest {
    private data class Call(val method: String, val path: String, val body: JsonObject?)

    @Test
    fun `Claude edit keeps stored key and unmodified model settings`() = runBlocking {
        val calls = mutableListOf<Call>()
        val admin = AiProviderAdmin { method, path, body ->
            calls += Call(method, path.joinToString("/"), body)
            if (method == "GET") ApiJson.parseToJsonElement(CLAUDE_LIST) else JsonNull
        }
        val provider = admin.list(ManagedAgent.Claude).providers.single()
        assertEquals("main", provider.defaultModel)
        assertTrue(provider.isDefault)
        val edited = provider.copy(name = "新名称")
        admin.save(edited, edited.saveInput("  ", null))
        admin.changeDefault(provider)
        admin.changeDefault(provider.copy(isDefault = false))
        admin.delete(provider)
        val payload = requireNotNull(calls[1].body)
        assertEquals("新名称", payload.text("name"))
        assertFalse(payload.containsKey("apiKey"))
        assertFalse(payload.containsKey("keyTail"))
        assertEquals(JsonPrimitive(7), payload["sortIndex"])
        assertEquals(JsonPrimitive(true), payload["isDefault"])
        assertEquals("main", payload.text("defaultModel"))
        val models = ApiJson.decodeFromJsonElement<List<ManagedClaudeModel>>(payload.getValue("enabledModels"))
        assertEquals(2, models.size)
        assertEquals(120000L, models[0].contextWindow)
        assertEquals(4096L, models[0].maxOutputTokens)
        assertFalse(models[1].enabled)
        assertEquals(listOf(
            "GET llm-providers", "PUT llm-providers/c1", "POST llm-providers/clear-default",
            "POST llm-providers/c1/set-default", "DELETE llm-providers/c1",
        ), calls.map { "${it.method} ${it.path}" })
    }

    @Test
    fun `Claude create omits id and requires a new key`() = runBlocking {
        val draft = ProviderDraft(ManagedAgent.Claude, name = "供应商", baseUrl = "https://example.test")
        assertThrows(IllegalArgumentException::class.java) { draft.saveInput("", null) }
        val admin = AiProviderAdmin { method, path, body ->
            assertEquals("POST", method)
            assertEquals(listOf("llm-providers"), path)
            assertEquals("test-key", body.asObject().text("apiKey"))
            assertFalse(body.asObject().containsKey("id"))
            JsonNull
        }
        admin.save(draft, draft.saveInput(" test-key ", null))
    }

    @Test
    fun `Codex retains variants default effort and tuning while editing`() = runBlocking {
        val calls = mutableListOf<Call>()
        val admin = AiProviderAdmin { method, path, body ->
            calls += Call(method, path.joinToString("/"), body)
            if (path.last() == "get_codex_provider_state") ApiJson.parseToJsonElement(CODEX_STATE) else JsonNull
        }
        val draft = admin.list(ManagedAgent.Codex).providers.single()
        assertTrue(draft.isDefault)
        assertEquals(1, draft.defaultIndex)
        assertEquals(listOf("cached"), draft.availableModels)
        admin.save(draft, draft.saveInput("", null))
        admin.changeDefault(draft)
        admin.changeDefault(draft.copy(isDefault = false))
        admin.delete(draft)
        val body = requireNotNull(calls[1].body)
        assertEquals(JsonPrimitive(false), body["activate"])
        val input = body["input"].asObject()
        assertEquals("codex-1", input.text("id"))
        assertEquals("", input.getValue("defaultModelEffort").jsonPrimitive.content)
        assertEquals(draft.codexModels, ApiJson.decodeFromJsonElement<List<ManagedCodexModel>>(input.getValue("modelVariants")))
        assertEquals(JsonPrimitive(128000), input["contextWindow"])
        assertEquals(JsonPrimitive(100000), input["autoCompactTokenLimit"])
        assertEquals(JsonPrimitive(false), input["disableResponseStorage"])
        assertFalse(input.containsKey("apiKey"))
        assertFalse(input.containsKey("availableModels"))
        assertEquals(listOf("get_codex_provider_state", "save_codex_provider", "clear_default_codex_provider",
            "activate_codex_provider", "delete_codex_provider"), calls.map { it.path.substringAfter("desktop/invoke/") })
        assertTrue(calls.all { it.method == "POST" })
    }

    @Test
    fun `model discovery sends stored reference only without replacement key`() = runBlocking {
        val calls = mutableListOf<Call>()
        val admin = AiProviderAdmin { method, path, body ->
            calls += Call(method, path.joinToString("/"), body)
            ApiJson.parseToJsonElement("""[{"id":"alpha"},{"id":"alpha"},{"id":"beta"}]""")
        }
        val claude = ProviderDraft(ManagedAgent.Claude, id = "c1", baseUrl = "https://example.test",
            modelsUrl = "https://example.test/models", keySet = true)
        val codex = claude.copy(agent = ManagedAgent.Codex, id = "c2")
        assertEquals(listOf("alpha", "beta"), admin.fetchModels(claude, ""))
        assertEquals(listOf("alpha", "beta"), admin.fetchModels(codex, " replacement "))
        assertEquals(Call("POST", "llm-providers/fetch-models", jsonBody {
            put("baseUrl", "https://example.test"); put("modelsUrl", "https://example.test/models")
            put("apiKey", ""); put("providerId", "c1")
        }), calls[0])
        assertEquals(Call("POST", "desktop/invoke/fetch_codex_provider_models", jsonBody {
            put("baseUrl", "https://example.test"); put("apiKey", "replacement"); put("providerId", JsonNull)
        }), calls[1])
    }

    private companion object {
        const val CLAUDE_LIST = """[{
            "id":"c1","name":"Claude API","baseUrl":"https://example.test","keySet":true,"keyTail":"1234",
            "isDefault":true,"defaultModel":"main","authType":"ANTHROPIC_API_KEY","defaultEffortLevel":"high",
            "modelsUrl":"","sortIndex":7,"enabledModels":[
                {"id":"main","effortLevel":"max","contextWindow":120000,"maxOutputTokens":4096},
                {"id":"disabled","enabled":false}
            ]
        }]"""
        const val CODEX_STATE = """{"activeProviderId":"codex-1","configError":null,"providers":[{
            "id":"codex-1","name":"Codex API","baseUrl":"https://example.test","keySet":true,"keyTail":"5678",
            "model":"alpha","models":["alpha"],"availableModels":["cached"],"modelReasoningEfforts":{"alpha":""},
            "modelVariants":[{"id":"alpha","effort":"high"},{"id":"alpha","effort":""}],
            "contextWindow":128000,"autoCompactTokenLimit":100000,"disableResponseStorage":false
        }]}"""
    }
}
