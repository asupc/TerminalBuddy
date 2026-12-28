package com.terminalbuddy.android

import com.terminalbuddy.android.data.*

/** 供应商、模型和档位共同标识一个启动项。 */
data class AiLaunchModel(val provider: AiProvider, val model: AiModel) {
    val key get() = "${provider.id.length}:${provider.id}${model.id.length}:${model.id}${model.effort}"
    val title get() = if (provider.reasoningEffortFor(model) == null) model.title
        else "${model.title} · ${model.effort.ifBlank { "跟随模型默认" }}"
}

/** 简版历史 Tab 的条目：历史记录来自哪个助手，与快速开始当前选中的助手无关。 */
data class AiHistoryEntry(val agent: String, val session: AiHistorySession)

/** 引用回复目标：发送时自动拼接为 Markdown 引用块。 */
data class AiReplyTarget(val id: String, val preview: String)

/**
 * AI 页面状态。登录、项目 / Agent / 模型选择和当前会话各自独立，
 * 首页同步不会覆盖正在进行的对话；关闭 App 后重新打开回到选择首页。
 */
data class AiUiState(
    val server: String = "", val username: String = "admin", val authenticated: Boolean = false,
    val authenticating: Boolean = false, val loading: Boolean = false, val loadingSession: Boolean = false,
    val sessions: List<AiSession> = emptyList(), val projects: List<AiProject> = emptyList(),
    /** 本机本次运行打开过的原生会话 id（仅内存，不持久化）；简版「已打开」据此展示手机端打开的会话。 */
    val openedSessionIds: Set<String> = emptySet(),
    /** 首页最近任务独立恢复，避免将两条展示缓存当成完整会话列表。 */
    val recentSessions: List<AiSession> = emptyList(),
    val providers: List<AiProvider> = emptyList(),
    val projectPath: String = "", val providerId: String = "", val modelId: String = "",
    val modelEffort: String? = null,
    val selected: AiSession? = null, val draft: String = "", val sending: Boolean = false,
    /** 当前行首 `@agent` 草稿被用户设为「仅作为文本提及」，本次草稿不再自动接力。 */
    val handoffTextOnly: Boolean = false,
    val agentSelections: List<AiAgentSelection> = emptyList(),
    val slashCatalogFallback: AiSlashCatalog? = null,
    /** 输入框上方待发送的图片：与草稿一起在发送成功后清空。 */
    val attachments: List<AiDraftImage> = emptyList(),
    /** 当前引用的消息目标；发送成功后清空。 */
    val replyTo: AiReplyTarget? = null,
    val connected: Boolean = false, val working: Boolean = false, val error: String? = null,
    val answeringApprovalIds: Set<String> = emptySet(),
    val reconnecting: Boolean = false,
    val deletingAll: Boolean = false,
    val connectionRevision: Long = 0,
    val homeLoaded: Boolean = false,
    val unviewedIds: Set<String> = emptySet(),
    val accounts: List<AiAccount> = emptyList(), val activeAccountId: String? = null,
    /** 当前服务端的备注名；未填写时为空，界面回退显示登录账号。 */
    val serverName: String = "",
    val switchingAccountId: String? = null,
    val notificationLoginAccountId: String? = null,
    /** 简版首页历史 Tab 的查询范围：当前项目汇总全部已启用助手，与快速开始的助手选择无关。 */
    val historySessions: List<AiHistoryEntry> = emptyList(),
    val historyLoading: Boolean = false,
    /** 已查询的助手列表；与当前项目可用的助手一致时列表才算就绪。 */
    val historyAgents: List<String> = emptyList(),
    val historyProjectPath: String = "",
    /** 连续发送方式：false 等当前回合任务完成后排队续发，true 直接交给运行中的 CLI 进程插话。 */
    val sendSteer: Boolean = false,
    val history: AiHistoryState = AiHistoryState(),
    val serverHistory: Map<AiServerHistoryKey, AiServerProjectHistory> = emptyMap(),
) {
    /** 仅首次取数限制操作，后续刷新保留已有内容并保持页面可操作。 */
    val initialLoading get() = loading && !homeLoaded
    /**
     * 「已打开」中的原生会话：电脑端正打开着的（服务端 `desktopOpen` 标记）
     * 与本机本次运行打开过的会话，按最近更新排序。
     */
    val openedSessions get() = (sessions + listOfNotNull(selected))
        .distinctBy { it.id }
        .filter { it.desktopOpen || it.id in openedSessionIds }
        .sortedByDescending { it.updatedAt }
    val launchProject get() = projects.find { it.path == projectPath }
    /**
     * 服务端 catalog 没有某助手供应商时补一个「服务端默认配置」：项目启用了该助手就仍然可选。
     * 兼容两种环境：服务端版本较旧（catalog 不返回 `default:<agent>`），
     * 或服务端尚未给该助手配置任何供应商。创建会话时会省略 providerId，走服务端默认 CLI 配置。
     */
    private val fallbackProviders get() = listOf("claude", "codex", "antigravity")
        .filter { agent -> providers.none { it.agent == agent } }
        .map { agent -> AiProvider("default:$agent", agent, "服务端默认配置",
            models = listOf(AiModel("")), localDefault = true) }
    val allProviders get() = providers + fallbackProviders
    /** 只列出当前项目启用的 Agent 对应供应商。 */
    fun projectProviders(project: AiProject) = allProviders.filter { project.enabledAgents.enabled(it.agent) }
    fun projectModels(project: AiProject, agent: String? = null) = projectProviders(project)
        .filter { agent == null || it.agent == agent }
        .flatMap { provider -> provider.launchModels.map { AiLaunchModel(provider, it) } }
    val availableProviders get() = launchProject?.let(::projectProviders).orEmpty()
    val availableAgents get() = listOf("claude", "codex", "antigravity").filter { agent -> availableProviders.any { it.agent == agent } }
    val launchProvider get() = availableProviders.find { it.id == providerId }
    /** 汇总当前 Agent 的全部模型，启动时仍使用模型所属的供应商。 */
    val availableModels get() = availableProviders.filter { it.agent == launchProvider?.agent }.flatMap { provider ->
        provider.launchModels.map { AiLaunchModel(provider, it) }
    }
    val launchModel get() = launchProvider?.findLaunchModel(modelId, modelEffort)
    val launchModelKey get() = launchProvider?.let { provider -> launchModel?.let { AiLaunchModel(provider, it).key } }.orEmpty()
    /** 二级会话页按会话自身的供应商与模型读取配置。 */
    val selectedModelOption: AiModel?
        get() {
            val session = selected ?: return null
            return allProviders.find { it.agent == session.provider && it.id == session.providerId }
                ?.findLaunchModel(session.model.orEmpty(), session.reasoningEffort)
        }
    val selectedModelLabel get() = selectedModelOption?.title ?: selected?.modelLabel.orEmpty()
    val selectedEffortLabel get() = selected?.let { session ->
        effortOptionsFor(session)?.let { options -> options.choices.find { it.value == options.current }?.label }
    } ?: selected?.reasoningEffort?.let {
        AiModel("", effort = it).effortLabel.ifBlank { "跟随模型默认" }
    } ?: selectedModelOption?.effortLabel?.takeIf(String::isNotBlank) ?: "跟随服务端"
    val canCreate get() = launchProject != null && launchProvider != null && launchModel != null && !initialLoading && !working && !authenticating
}

