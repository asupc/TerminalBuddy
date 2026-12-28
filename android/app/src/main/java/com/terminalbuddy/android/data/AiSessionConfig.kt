package com.terminalbuddy.android.data

/**
 * 会话内切换 Agent / 模型 / 思考等级的纯逻辑（无 Android 依赖，便于 JVM 单测）。
 * 规则与 PC 端 `ModelSwitcher` / `NativeChatPage.effectiveConfigOptions` 保持一致。
 */

data class AiEffortChoice(val value: String, val label: String)

data class AiEffortOptions(val configId: String, val current: String, val choices: List<AiEffortChoice>)

/** 一个可切换的模型：同引擎走 `/model`，ACP（Antigravity）走 `/config`。 */
data class AiModelChoice(
    val providerId: String,
    val providerName: String,
    val modelId: String,
    val title: String,
    val active: Boolean,
    /** 非空表示这是 ACP 配置项选项，需要通过 `/config` 切换。 */
    val configId: String? = null,
)

private fun choices(vararg pairs: Pair<String, String>) = pairs.map { AiEffortChoice(it.first, it.second) }

/** 与 PC 端兜底选项一致；ACP 下发 `thought_level` 时以会话选项为准。 */
val AI_FALLBACK_EFFORTS: Map<String, List<AiEffortChoice>> = mapOf(
    "claude" to choices(
        "default" to "默认", "low" to "低", "medium" to "中", "high" to "高", "xhigh" to "极高", "max" to "最高",
    ),
    "codex" to choices(
        "default" to "默认", "none" to "关闭", "minimal" to "极简", "low" to "低", "medium" to "中",
        "high" to "高", "xhigh" to "极高", "max" to "最高", "ultra" to "终极",
    ),
)

val AI_SWITCH_AGENTS: List<String> = listOf("claude", "codex", "antigravity")

private val HANDOFF_READY_STATUSES = setOf("idle", "forceStopped", "interrupted", "error")

fun effortOptionsFor(session: AiSession): AiEffortOptions? {
    val option = session.configOptions.find {
        it.category == "thought_level" || it.id.lowercase().let { id -> "effort" in id || "reason" in id }
    }
    if (option != null && option.options.isNotEmpty()) {
        return AiEffortOptions(
            option.id, option.currentValue,
            option.options.map { AiEffortChoice(it.value, it.label) },
        )
    }
    val fallback = AI_FALLBACK_EFFORTS[session.provider.lowercase()] ?: return null
    return AiEffortOptions("reasoning_effort", session.reasoningEffort?.takeIf(String::isNotBlank) ?: "default", fallback)
}

/** Antigravity 的 ACP 模型选项（热切换）。 */
fun acpModelOption(session: AiSession): AiConfigOption? =
    session.configOptions.find { it.category == "model" || it.id == "model" }

/**
 * 当前会话在 [agent] 下可选的模型。
 * - 与会话同引擎的 Antigravity：使用 ACP 配置项。
 * - 其余：取 catalog；有自定义供应商时隐藏 `default:<agent>` 占位项（与 PC 一致）。
 */
fun modelChoicesFor(session: AiSession, providers: List<AiProvider>, agent: String): List<AiModelChoice> {
    if (agent == "antigravity" && session.provider == "antigravity" && acpModelOption(session) != null) {
        val option = acpModelOption(session) ?: return emptyList()
        val current = option.currentValue.ifBlank { session.model.orEmpty() }
        return option.options.map {
            AiModelChoice(session.providerId.orEmpty(), session.providerName.orEmpty(), it.value, it.label, it.value == current, option.id)
        }
    }
    val matched = providers.filter { it.agent == agent }
    val custom = matched.filter { it.id != "default:$agent" }
    val visible = if (agent == "antigravity") matched else custom.ifEmpty { matched }
    return visible.flatMap { provider ->
        provider.models.map { model ->
            val sameAgent = session.provider == agent
            val active = sameAgent && (session.providerId ?: "default:$agent") == provider.id &&
                (session.model.orEmpty() == model.id)
            AiModelChoice(provider.id, provider.name, model.id, model.title, active)
        }
    }
}

fun canHandoff(session: AiSession): Boolean =
    session.status in HANDOFF_READY_STATUSES && session.delegatedFrom == null

/** 跨引擎交接被禁用的原因；允许时返回 null。 */
fun handoffBlockedReason(session: AiSession): String? = when {
    session.delegatedFrom != null -> "委托子会话不支持跨引擎交接，仅可切换模型与思考等级"
    session.status !in HANDOFF_READY_STATUSES -> "请等待当前回合结束或先停止任务后再跨引擎交接"
    else -> null
}

/** 同引擎切换在运行中允许，但需要提示「下一条消息生效」。 */
fun switchTakesEffectNextTurn(session: AiSession): Boolean =
    session.running || session.pendingInputs.isNotEmpty()

/** 尚未发送的会话壳采用与服务端创建相同的字段。 */
fun AiSession.withDraftModelSelection(providers: List<AiProvider>, agent: String, providerId: String, model: String): AiSession {
    val provider = providers.find { it.agent == agent && it.id == providerId }
        ?: throw IllegalArgumentException("所选供应商不可用，请刷新后重试")
    val selectedModel = provider.findLaunchModel(model, null) ?: AiModel(model)
    return copy(provider = agent, providerId = providerId, providerName = provider.name,
        model = model.takeIf(String::isNotBlank), reasoningEffort = provider.reasoningEffortFor(selectedModel),
        configOptions = emptyList())
}

fun AiSession.withDraftConfigOption(configId: String, value: String): AiSession {
    val option = configOptions.find { it.id == configId }
    val updated = configOptions.map { if (it.id == configId) it.copy(currentValue = value) else it }
    return when {
        configId == "model" || option?.category == "model" -> copy(model = value, configOptions = updated)
        configId == "reasoning_effort" || option?.category == "thought_level" ||
            "effort" in configId.lowercase() || "reason" in configId.lowercase() ->
            copy(reasoningEffort = value.takeUnless { it.isBlank() || it == "default" }, configOptions = updated)
        else -> throw IllegalArgumentException("本地会话暂不支持此配置项")
    }
}
