package com.terminalbuddy.android.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

internal enum class ManagedAgent(val label: String) { Claude("Claude"), Codex("Codex") }

@Serializable
internal data class ManagedClaudeModel(
    val id: String,
    val enabled: Boolean = true,
    val effortLevel: String = "",
    val contextWindow: Long = 0,
    val maxOutputTokens: Long = 0,
)

@Serializable
internal data class ManagedCodexModel(val id: String, val effort: String)

@Serializable
internal data class ManagedClaudeProvider(
    val id: String, val name: String, val baseUrl: String, val keySet: Boolean, val keyTail: String,
    val isDefault: Boolean, val defaultModel: String, val authType: String, val defaultEffortLevel: String,
    val modelsUrl: String, val enabledModels: List<ManagedClaudeModel>, val sortIndex: Int,
)

@Serializable
internal data class ManagedCodexProvider(
    val id: String, val name: String, val baseUrl: String, val keySet: Boolean, val keyTail: String,
    val model: String, val models: List<String>, val availableModels: List<String>,
    val modelReasoningEfforts: Map<String, String>, val modelVariants: List<ManagedCodexModel>,
    val contextWindow: Long, val autoCompactTokenLimit: Long, val disableResponseStorage: Boolean,
)

@Serializable
private data class ManagedCodexState(
    val providers: List<ManagedCodexProvider>, val activeProviderId: String? = null,
    val configError: String? = null,
)

@Serializable
private data class FetchedProviderModel(val id: String)

/** 只存编辑所需的脱敏配置；密钥单独由表单暂存，不属于草稿。 */
internal data class ProviderDraft(
    val agent: ManagedAgent,
    val id: String = "",
    val name: String = "",
    val baseUrl: String = "",
    val keySet: Boolean = false,
    val keyTail: String = "",
    val isDefault: Boolean = false,
    val claudeModels: List<ManagedClaudeModel> = emptyList(),
    val codexModels: List<ManagedCodexModel> = emptyList(),
    val defaultIndex: Int = -1,
    val authType: String = "ANTHROPIC_AUTH_TOKEN",
    val defaultEffortLevel: String = "high",
    val modelsUrl: String = "",
    val sortIndex: Int = 0,
    val availableModels: List<String> = emptyList(),
    val contextWindow: Long = 0,
    val autoCompactTokenLimit: Long = 0,
    val disableResponseStorage: Boolean = true,
) {
    val defaultModel: String get() = if (agent == ManagedAgent.Claude) {
        claudeModels.getOrNull(defaultIndex)?.id.orEmpty()
    } else codexModels.getOrNull(defaultIndex)?.id.orEmpty()

    fun saveInput(apiKey: String, fetchedModels: List<String>?): JsonObject = jsonBody {
        require(name.isNotBlank()) { "请填写供应商名称" }
        require(baseUrl.isNotBlank()) { "请填写 API 地址" }
        require(keySet || apiKey.isNotBlank()) { "请填写 API 密钥" }
        if (id.isNotEmpty()) put("id", id)
        put("name", name.trim())
        put("baseUrl", baseUrl.trim())
        // 空栏不清除或回传服务端原有密钥。
        if (apiKey.isNotBlank()) put("apiKey", apiKey.trim())
        when (agent) {
            ManagedAgent.Claude -> {
                val models = claudeModels.map { it.copy(id = it.id.trim()) }
                require(models.none { it.id.isEmpty() }) { "请填写模型 ID，或移除空白模型" }
                require(models.distinctBy { it.id }.size == models.size) { "Claude 模型 ID 不能重复" }
                put("authType", authType)
                put("isDefault", isDefault)
                put("defaultEffortLevel", defaultEffortLevel)
                put("defaultModel", models.getOrNull(defaultIndex)?.takeIf { it.enabled }?.id.orEmpty())
                put("modelsUrl", modelsUrl.trim())
                put("enabledModels", ApiJson.encodeToJsonElement(models))
                put("sortIndex", sortIndex)
            }
            ManagedAgent.Codex -> {
                val models = codexModels.map { it.copy(id = it.id.trim()) }
                require(models.none { it.id.isEmpty() }) { "请填写模型 ID，或移除空白模型" }
                require(models.distinct().size == models.size) { "同一模型的推理档位不能重复" }
                val default = requireNotNull(models.getOrNull(defaultIndex)) { "请添加模型并选择默认启动项" }
                put("model", default.id)
                put("defaultModelEffort", default.effort)
                put("modelVariants", ApiJson.encodeToJsonElement(models))
                // 没有重新拉取时让服务端保留同一地址和密钥的缓存，地址或密钥改变时不沿用旧缓存。
                if (fetchedModels != null) put("availableModels", ApiJson.encodeToJsonElement(fetchedModels))
                put("contextWindow", contextWindow)
                put("autoCompactTokenLimit", autoCompactTokenLimit)
                put("disableResponseStorage", disableResponseStorage)
            }
        }
    }
}

internal fun ManagedClaudeProvider.toDraft() = ProviderDraft(
    agent = ManagedAgent.Claude, id = id, name = name, baseUrl = baseUrl, keySet = keySet, keyTail = keyTail,
    isDefault = isDefault, claudeModels = enabledModels,
    defaultIndex = enabledModels.indexOfFirst { it.enabled && it.id == defaultModel },
    authType = authType, defaultEffortLevel = defaultEffortLevel, modelsUrl = modelsUrl, sortIndex = sortIndex,
)

internal fun ManagedCodexProvider.toDraft(activeProviderId: String?): ProviderDraft {
    val variants = modelVariants.ifEmpty {
        models.ifEmpty { listOf(model) }.map { ManagedCodexModel(it, modelReasoningEfforts[it] ?: "max") }
    }
    val effort = modelReasoningEfforts[model]
    val default = variants.indexOfFirst { it.id == model && it.effort == effort }
        .takeIf { it >= 0 } ?: variants.indexOfFirst { it.id == model }
    return ProviderDraft(
        agent = ManagedAgent.Codex, id = id, name = name, baseUrl = baseUrl, keySet = keySet, keyTail = keyTail,
        isDefault = id == activeProviderId, codexModels = variants, defaultIndex = default,
        availableModels = availableModels, contextWindow = contextWindow, autoCompactTokenLimit = autoCompactTokenLimit,
        disableResponseStorage = disableResponseStorage,
    )
}

@Serializable
internal data class CodexLoginStatus(
    val status: String,
    val url: String? = null,
    val userCode: String? = null,
    val message: String? = null,
)

internal data class ManagedProviders(val providers: List<ProviderDraft>, val configError: String? = null)

/** 沿用用户已登录的服务端配置接口；不从 App 直连供应商，也不读取明文密钥。 */
internal class AiProviderAdmin(
    private val request: suspend (method: String, path: List<String>, body: JsonObject?) -> JsonElement,
) {
    private val claude = listOf("llm-providers")

    private suspend fun codex(command: String, body: JsonObject? = null): JsonElement =
        request("POST", listOf("desktop", "invoke", command), body)

    suspend fun codexSignedIn(): Boolean =
        ApiJson.decodeFromJsonElement<Boolean>(codex("get_codex_account_signed_in"))

    suspend fun startCodexLogin(): String =
        ApiJson.decodeFromJsonElement<String>(codex("start_codex_login"))

    suspend fun codexLoginStatus(id: String): CodexLoginStatus =
        ApiJson.decodeFromJsonElement<CodexLoginStatus>(codex("get_codex_login_status", jsonBody { put("id", id) }))

    suspend fun cancelCodexLogin(id: String) {
        codex("cancel_codex_login", jsonBody { put("id", id) })
    }

    suspend fun list(agent: ManagedAgent): ManagedProviders = when (agent) {
        ManagedAgent.Claude -> ManagedProviders(
            ApiJson.decodeFromJsonElement<List<ManagedClaudeProvider>>(request("GET", claude, null)).map { it.toDraft() },
        )
        ManagedAgent.Codex -> ApiJson.decodeFromJsonElement<ManagedCodexState>(codex("get_codex_provider_state")).let { state ->
            ManagedProviders(state.providers.map { it.toDraft(state.activeProviderId) }, state.configError)
        }
    }

    suspend fun save(draft: ProviderDraft, input: JsonObject) {
        when (draft.agent) {
            ManagedAgent.Claude -> if (draft.id.isEmpty()) request("POST", claude, input) else request("PUT", claude + draft.id, input)
            ManagedAgent.Codex -> codex("save_codex_provider", jsonBody { put("input", input); put("activate", false) })
        }
    }

    suspend fun delete(provider: ProviderDraft) {
        when (provider.agent) {
            ManagedAgent.Claude -> request("DELETE", claude + provider.id, null)
            ManagedAgent.Codex -> codex("delete_codex_provider", jsonBody { put("id", provider.id) })
        }
    }

    suspend fun changeDefault(provider: ProviderDraft) {
        when (provider.agent) {
            ManagedAgent.Claude -> {
                val path = if (provider.isDefault) claude + "clear-default" else claude + listOf(provider.id, "set-default")
                request("POST", path, null)
            }
            ManagedAgent.Codex -> if (provider.isDefault) codex("clear_default_codex_provider")
                else codex("activate_codex_provider", jsonBody { put("id", provider.id) })
        }
    }

    suspend fun fetchModels(draft: ProviderDraft, apiKey: String): List<String> {
        val body = jsonBody {
            put("baseUrl", draft.baseUrl.trim())
            put("apiKey", apiKey.trim())
            if (draft.agent == ManagedAgent.Claude) put("modelsUrl", draft.modelsUrl.trim())
            // 显式传 null：Codex invoke 的 providerId 参数是 Option，REST 也接受 null。
            put("providerId", if (apiKey.isBlank() && draft.id.isNotEmpty()) JsonPrimitive(draft.id) else JsonNull)
        }
        val value = when (draft.agent) {
            ManagedAgent.Claude -> request("POST", claude + "fetch-models", body)
            ManagedAgent.Codex -> codex("fetch_codex_provider_models", body)
        }
        return ApiJson.decodeFromJsonElement<List<FetchedProviderModel>>(value).map { it.id }.distinct()
    }
}
