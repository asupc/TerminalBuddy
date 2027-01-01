package com.terminalbuddy.android.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/**
 * 与 `src-tauri/src/models/ai_chat.rs` 一致的原生 AI 会话模型。
 * 字段全部为 camelCase；服务端不返回内部线程、账户归属和请求去重信息。
 */
/** 会话时间线中的系统事件（上下文压缩、审批/问答回执）。 */
@Serializable
data class AiSystemNotice(
    val kind: String,
    val title: String,
    val detail: String? = null,
    val decision: String? = null,
    /** kind 为 delegationWake 时可能携带的子会话 ID（旧服务端缺省为 null）。 */
    val childSessionId: String? = null,
)

/** 会话中途切换模型/供应商时写入的结构化分隔记录。 */
@Serializable
data class AiModelSwitch(
    val fromProvider: String? = null,
    val fromModel: String? = null,
    val toProvider: String? = null,
    val toModel: String? = null,
)

/** TodoWrite / TaskCreate / Codex Plan 任务条目。 */
@Serializable
data class AiTodo(
    val content: String,
    val status: String = "pending",
    val activeForm: String? = null,
    val id: String? = null,
    val ownerAgent: String? = null,
)

/** 子代理（Subagent）运行状态快照。 */
@Serializable
data class AiAgent(
    val taskId: String,
    val toolUseId: String? = null,
    val name: String,
    val model: String? = null,
    val description: String? = null,
    val status: String = "running",
    val taskType: String? = null,
    val background: Boolean = false,
    val parentTaskId: String? = null,
    val depth: Int = 1,
    val startedAt: Long = 0,
    val endedAt: Long? = null,
    val summary: String? = null,
    val durationMs: Long? = null,
    val toolUses: Long? = null,
    val prompt: String? = null,
    val currentAction: String? = null,
    val lastActivityAt: Long? = null,
    /** "native" | "delegated"；旧服务端缺省为 null。 */
    val origin: String? = null,
    val provider: String? = null,
    val childSessionId: String? = null,
    /** implementation | research | review | design | test | general */
    val role: String? = null,
    val hasPendingApproval: Boolean = false,
    val worktreeIsolated: Boolean = false,
    /** 编排尝试绑定字段（旧服务端缺省为 null）。 */
    val logicalTaskId: String? = null,
    val attemptId: String? = null,
    val attemptNo: Int? = null,
    val worktreeBaseCommit: String? = null,
    val worktreeStage: String? = null,
    val deliveryState: String? = null,
)

@Serializable
data class AiMessage(
    val id: String, val role: String, val text: String, val createdAt: Long = 0,
    /** 用户消息附带的图片：服务端落盘后只返回路径与元数据。 */
    val images: List<AiChatImage> = emptyList(),
    val skillName: String? = null,
    val subagent: String? = null,
    val subagentKey: String? = null,
    val modelSwitch: AiModelSwitch? = null,
    val todo: Boolean = false,
    val systemNotice: AiSystemNotice? = null,
    /** 助手消息产生时的引擎标识：claude | codex | antigravity。 */
    val agentProvider: String? = null,
)

/** 委托子会话的父子谱系信息。 */
@Serializable
data class AiDelegationOrigin(
    val parentSessionId: String = "",
    val parentSessionTitle: String? = null,
    val taskId: String = "",
    val role: String = "general",
    val wakeMode: String = "async",
    val resultAcked: Boolean = false,
    val clientRequestId: String? = null,
    /** 持久编排聚合引用（旧委托缺省为 null）。 */
    val orchestrationId: String? = null,
    val logicalTaskId: String? = null,
    val attemptId: String? = null,
    val attemptNo: Int? = null,
)

/** 模式 A：随发送消息原子附带的跨引擎接力目标。 */
@Serializable
data class AiTurnHandoffTarget(
    val agent: String,
    val providerId: String? = null,
    val model: String? = null,
    val useDefaultSelection: Boolean = false,
)

/** 服务端已落盘的聊天图片；本地待发送预览用 `data:` URL 装在 path 里。 */
@Serializable
data class AiChatImage(
    val path: String = "",
    val mediaType: String = "image/png",
    val name: String = "",
)

/** 发送给服务端的图片：base64 正文，服务端校验后落盘并转换为 [AiChatImage]。 */
@Serializable
data class AiSendImage(val data: String, val mediaType: String, val name: String)

/** 输入框上方待发送的图片：data 是交给服务端的 base64，dataUrl 按需拼接避免双份大字符串常驻内存。 */
data class AiDraftImage(
    val id: String, val data: String, val mediaType: String, val name: String,
) {
    val dataUrl: String get() = "data:$mediaType;base64,$data"
}

@Serializable
data class AiApproval(val id: String, val method: String, val details: JsonObject = JsonObject(emptyMap()))

/** 回合进行中排队的消息：当前回合结束后按序自动发送。 */
@Serializable
data class AiPendingInput(
    val text: String = "", val requestId: String = "",
    /** 排队期间保留图片附件，出队时与文本一起交给 CLI。 */
    val images: List<AiChatImage> = emptyList(),
)

/** `/` 补全清单：Claude 来自 `system/init`，Codex 来自内置命令与 `skills/list`，Antigravity 来自 ACP `available_commands_update`。 */
@Serializable
data class AiSlashCatalog(
    val skills: List<String> = emptyList(), val slashCommands: List<String> = emptyList(),
    val terminalSlashCommands: List<String> = emptyList(),
    val descriptions: Map<String, String> = emptyMap(),
)

/** 一条斜杠命令候选；Skill 与内建命令分组展示。 */
data class AiSlashItem(val name: String, val isSkill: Boolean, val description: String? = null)

/**
 * 输入框文本转候选：只认「以 / 或全角 ／ 开头且尚未写入空格」的草稿。
 * - 原生对话默认排除纯 TUI 命令（doctor / color 等）；终端接力会话可通过 [includeTerminalCommands] 放行。
 * - 合并 `slashCommands` 与 `skills`，避免只出现在 `skills` 里的技能被漏掉。
 * - 前缀命中优先，其次包含命中（如 `/review` 可匹配 `code-review`）。
 */
fun slashCompletions(
    catalog: AiSlashCatalog?,
    draft: String,
    limit: Int = 40,
    includeTerminalCommands: Boolean = false,
): List<AiSlashItem> {
    if (catalog == null || draft.isEmpty()) return emptyList()
    val first = draft[0]
    if (first != '/' && first != '／') return emptyList()
    val query = draft.substring(1)
    if (query.any(Char::isWhitespace)) return emptyList()
    val terminal = if (includeTerminalCommands) emptySet() else catalog.terminalSlashCommands.toSet()
    val skills = catalog.skills.asSequence().map(String::trim).filter(String::isNotEmpty).toSet()
    val normalized = query.lowercase()
    val candidates = (catalog.slashCommands.asSequence() + catalog.skills.asSequence())
        .map(String::trim)
        .filter(String::isNotEmpty)
        .distinct()
        .filter { it in skills || it !in terminal }
        .toList()
    val matched = if (normalized.isEmpty()) {
        candidates
    } else {
        val prefix = candidates.filter { it.lowercase().startsWith(normalized) }
        val contains = candidates.filter { !it.lowercase().startsWith(normalized) && it.lowercase().contains(normalized) }
        prefix + contains
    }
    return matched.asSequence()
        .map { AiSlashItem(it, it in skills, catalog.descriptions[it]) }
        .take(limit)
        .toList()
}

/** 合并两份斜杠目录：保留主清单顺序并去重，同时补全来自服务端资产或兜底清单的技能、命令与描述。 */
fun mergeSlashCatalogs(primary: AiSlashCatalog?, fallback: AiSlashCatalog?): AiSlashCatalog? {
    if (primary == null) return fallback
    if (fallback == null) return primary
    val skills = (primary.skills + fallback.skills).map(String::trim).filter(String::isNotEmpty).distinct()
    val commands = (primary.slashCommands + fallback.slashCommands + skills)
        .map(String::trim)
        .filter(String::isNotEmpty)
        .distinct()
    val terminal = (primary.terminalSlashCommands + fallback.terminalSlashCommands)
        .map(String::trim)
        .filter(String::isNotEmpty)
        .distinct()
    val descriptions = LinkedHashMap<String, String>().apply {
        putAll(fallback.descriptions)
        putAll(primary.descriptions)
    }
    return AiSlashCatalog(
        skills = skills,
        slashCommands = commands,
        terminalSlashCommands = terminal,
        descriptions = descriptions,
    )
}

/** CLI 尚未上报 `system/init` 时的按 Agent 兜底命令清单，保证首次输入 `/` 也能唤起快速选择。 */
fun defaultSlashCatalogForProvider(provider: String): AiSlashCatalog? = when (provider.lowercase()) {
    "claude" -> AiSlashCatalog(
        slashCommands = listOf(
            "compact", "clear", "plan", "review", "security-review", "pr-comments",
            "simplify", "init", "memory", "context", "cost", "status", "model",
            "effort", "fast", "mcp", "agents", "permissions", "diff", "btw", "export", "help",
        ),
        terminalSlashCommands = listOf("doctor", "color", "focus", "reload-plugins"),
    )
    "codex" -> AiSlashCatalog(
        slashCommands = listOf("review", "plan", "compact", "clear", "diff", "status", "init", "model", "mcp", "fork", "fast", "new", "approvals", "permissions", "help"),
        terminalSlashCommands = listOf("new", "approvals", "permissions"),
    )
    "antigravity" -> AiSlashCatalog(
        slashCommands = listOf(
            "goal", "plan", "boost", "teamwork", "swarm", "grill-me", "learn",
            "schedule", "browser", "compact", "usage", "clear", "model", "help",
        ),
    )
    else -> null
}

/** 主线程当前思考的实时快照（Claude thinking 块）。不落盘、不进聊天记录：
 * 长回合里模型可能思考几十分钟才输出一句正文，界面靠它证明模型仍在推进。 */
@Serializable
data class AiThinking(
    val text: String = "",
    val startedAt: Long = 0,
    val updatedAt: Long = 0,
    /** 是否仍在输出：思考块结束后为 false。 */
    val active: Boolean = false,
    /** 本回合已开始的思考段数。 */
    val blocks: Int = 0,
    /** 本回合思考累计字符数（截断前统计）。 */
    val totalChars: Long = 0,
)

/** 发送确认：手机只消费请求标识与版本，正文统一由实时 WebSocket 或 GET 合并。 */
data class AiSendResult(
    val id: String = "",
    val requestId: String = "",
    val revision: Long = 0,
    val status: String? = null,
)

/** ACP 动态配置项的可选值（模型、模式、推理强度等）。 */
@Serializable
data class AiConfigOptionChoice(
    val value: String,
    val name: String = "",
    val description: String? = null,
) {
    val label get() = name.ifBlank { value }
}

/** ACP 会话下发的动态配置项，客户端据此渲染热切换选项。 */
/** 分叉来源元数据。 */
@Serializable
data class AiForkOrigin(
    val sessionId: String = "",
    val sessionTitle: String? = null,
    val messageId: String = "",
)

/** 单会话 Git Worktree 隔离信息。 */
@Serializable
data class AiWorktreeInfo(
    val branch: String = "",
    val path: String = "",
    val originRepo: String = "",
    val baseBranch: String? = null,
    /** 创建前显式解析的起始提交 SHA。 */
    val baseCommit: String? = null,
    /** 准备阶段：created | initialized | agent_started | active | cleanup_blocked 等。 */
    val status: String? = null,
    val dirty: Boolean? = null,
    val unmerged: Boolean? = null,
)

@Serializable
data class AiConfigOption(
    val id: String,
    val name: String = "",
    val category: String? = null,
    val currentValue: String = "",
    val options: List<AiConfigOptionChoice> = emptyList(),
)

@Serializable
data class AiSession(
    val id: String, val title: String, val provider: String, val projectPath: String,
    val providerId: String? = null, val providerName: String? = null,
    val model: String? = null, val status: String = "idle", val messages: List<AiMessage> = emptyList(),
    val approvals: List<AiApproval> = emptyList(), val error: String? = null,
    val updatedAt: Long = 0, val revision: Long = 0, val resultRevision: Long = 0,
    val usage: AiUsage? = null,
    val pendingInputs: List<AiPendingInput> = emptyList(),
    /** CLI `system/init` 下发的 `/` 命令清单；会话启动后自动刷新。 */
    val slashCatalog: AiSlashCatalog? = null,
    /** 主线程当前思考的实时快照；无思考或回合结束时为 null。 */
    val thinking: AiThinking? = null,
    /** 桌面端是否正打开着该会话（服务端运行时标记）；手机「已打开」据此与服务端同步。 */
    val desktopOpen: Boolean = false,
    /** ACP 动态配置项（模型、模式、推理强度等）。 */
    val configOptions: List<AiConfigOption> = emptyList(),
    /** 当前回合的任务清单（Claude TodoWrite/Task 与 Codex Plan）。 */
    val todos: List<AiTodo> = emptyList(),
    /** 本回合派发的子代理列表。 */
    val agents: List<AiAgent> = emptyList(),
    /** 本会话已发生的上下文压缩次数。 */
    val compactions: Int = 0,
    /** 上一轮异常结束时置 true，暂停排队消息自动出队。 */
    val queuePaused: Boolean = false,
    /** Plan 只读规划模式开关。 */
    val planMode: Boolean = false,
    /** 从其他会话分叉而来时的来源元信息。 */
    val forkedFrom: AiForkOrigin? = null,
    /** 单会话独立 Git Worktree 隔离信息。 */
    val worktree: AiWorktreeInfo? = null,
    val reasoningEffort: String? = null,
    /** Claude 回合后预测的下一步提示词（服务端可选下发，客户端不缓存丢失）。 */
    val promptSuggestion: String? = null,
    /** 委托子会话的父会话谱系；非委托会话为 null。 */
    val delegatedFrom: AiDelegationOrigin? = null,
    /** 委托子会话默认不在顶层列表独立展示，而归组到父会话下。 */
    val hiddenInList: Boolean = false,
    /** 持久编排聚合摘要；非编排父会话为 null。 */
    val orchestration: AiOrchestrationSummary? = null,
) {
    /** 服务端仍在该会话执行任务（含等待用户确认）。 */
    val running get() = status == "running" || status == "approval" || status == "background" || status == "stopping"
    /** 回复/等待确认期间发送的消息会排队，回合结束后自动按序发送；中断瞬间禁发防误触。 */
    val canSend get() = status != "stopping"
    /** 旧快照可能同时包含队列消息，正文只显示已经实际发出的消息。 */
    val conversationMessages: List<AiMessage>
        get() {
            if (pendingInputs.isEmpty()) return messages
            val pendingIds = pendingInputs.mapTo(mutableSetOf()) { it.requestId }
            return messages.filterNot { it.id in pendingIds }
        }
    /** 排队待发条数，供状态提示展示。 */
    val pendingCount get() = pendingInputs.size
    val statusLabel get() = when (status) {
        "running" -> "正在回复"
        "approval" -> "等待确认"
        "background" -> "后台任务执行中"
        "stopping" -> "正在中断"
        "forceStopped" -> "已强制结束"
        "error" -> "执行失败"
        "interrupted" -> "已中断"
        else -> "可以发送消息"
    }
    val providerLabel get() = when (provider) {
        "codex" -> "Codex"
        "antigravity" -> "Antigravity"
        else -> "Claude"
    }
    val modelLabel get() = model?.takeIf(String::isNotBlank) ?: "服务端默认模型"
    val targetLabel get() = listOfNotNull(providerLabel, providerName?.takeIf(String::isNotBlank), modelLabel).joinToString(" · ")
}

/** `/api/projects` 返回的已登记项目，enabledAgents 决定首页可选哪些 Agent。 */
@Serializable
data class AiAgents(val claude: Boolean = true, val codex: Boolean = true, val antigravity: Boolean = true) {
    fun enabled(agent: String): Boolean = when (agent) {
        "claude" -> claude
        "codex" -> codex
        "antigravity" -> antigravity
        else -> false
    }
    val names get() = listOf("claude", "codex", "antigravity").filter(::enabled)
}

@Serializable
data class AiProject(val name: String, val path: String, val enabledAgents: AiAgents = AiAgents())

@Serializable
data class AiCatalog(val providers: List<AiProvider> = emptyList())

@Serializable
data class AiProvider(
    val id: String, val agent: String, val name: String, val isDefault: Boolean = false,
    val models: List<AiModel> = emptyList(),
    /**
     * 客户端兜底项：服务端 catalog 没有返回该助手的供应商时，只要项目启用了该助手，
     * 就用「服务端默认配置」占位。创建会话时不能把兜底 id 发给服务端（旧版服务端不认识），
     * 而是省略 providerId，让服务端按默认 CLI 配置启动。
     */
    val localDefault: Boolean = false,
    val modelVariants: List<AiModel> = emptyList(),
) {
    val launchModels get() = modelVariants.ifEmpty { models }
    val defaultLaunchModel get() = models.firstOrNull()?.let { findLaunchModel(it.id) } ?: launchModels.firstOrNull()

    /** 旧选择没有档位；优先还原该模型原来的默认档位，不按启动项的顺序猜测。 */
    fun findLaunchModel(id: String, effort: String? = null): AiModel? {
        val default = models.find { it.id == id }
        if (modelVariants.isEmpty()) return default
        val variants = modelVariants.filter { it.id == id }
        return variants.find { it.effort == (effort ?: default?.effort) }
            ?: variants.find { it.effort == default?.effort }
            ?: variants.firstOrNull()
    }

    /** 只有明确支持多档位的目录才发送档位；空字符串是合法的「跟随模型默认」。 */
    fun reasoningEffortFor(model: AiModel): String? = model.effort.takeIf { agent == "codex" && model in modelVariants }

    val agentLabel get() = when (agent) {
        "codex" -> "Codex"
        "antigravity" -> "Antigravity"
        else -> "Claude"
    }
    val label get() = "$agentLabel · $name"
}

@Serializable
data class AiModel(val id: String, val label: String = "", val effort: String = "") {
    val title get() = label.ifBlank { id.ifBlank { "服务端默认模型" } }
    val effortLabel get() = when (effort.trim().lowercase()) {
        "none" -> "关闭"
        "auto" -> "自动"
        "default" -> "跟随服务端"
        "minimal" -> "极简"
        "low" -> "低"
        "medium" -> "中"
        "high" -> "高"
        "xhigh" -> "极高"
        "max" -> "最高"
        "ultra" -> "终极"
        else -> effort
    }
}

/** 缺失值为 null，和已确认的零消耗区分；输入量已经包含缓存。 */
@Serializable
data class AiTokenUsage(
    val inputTokens: Long? = null, val outputTokens: Long? = null,
    val cacheReadInputTokens: Long? = null, val cacheCreationInputTokens: Long? = null,
    val reasoningOutputTokens: Long? = null,
    val state: String = "", val coverage: String = "",
)

@Serializable
data class AiContextUsage(
    val usedTokens: Long? = null, val windowTokens: Long? = null,
    val basis: String = "", val usedSource: String? = null, val windowSource: String? = null,
    val updating: Boolean = false,
) {
    val percentage: Double?
        get() {
            val used = usedTokens?.takeIf { it >= 0 } ?: return null
            val window = windowTokens?.takeIf { it > 0 } ?: return null
            return if (updating) null else (used.toDouble() / window * 100).takeIf(Double::isFinite)
        }
    val estimated get() = usedSource == "calculated" || windowSource == "configuration"
}

@Serializable
data class AiUsage(
    val context: AiContextUsage? = null, val lastTurn: AiTokenUsage? = null,
    val sessionTotal: AiTokenUsage? = null,
)

/** Native message deltas include removals; omission remains compatible with older servers. */
@Serializable
internal data class AiSessionUpdate(
    val session: AiSession,
    val messages: List<AiMessage> = emptyList(),
    val removedMessageIds: List<String> = emptyList(),
) {
    fun merge(previous: AiSession): AiSession {
        require(previous.id == session.id) { "AI session update belongs to a different session" }
        if (session.revision < previous.revision) return previous
        // 流式高频快路径：无删除且仅更新/追加单条尾部消息时避免重建全量 LinkedHashMap。
        if (removedMessageIds.isEmpty() && messages.size == 1) {
            val incoming = messages[0]
            val prev = previous.messages
            if (prev.isNotEmpty() && prev.last().id == incoming.id) {
                val next = ArrayList<AiMessage>(prev.size).apply {
                    addAll(prev)
                    set(lastIndex, incoming)
                }
                return session.copy(messages = next)
            }
            if (prev.none { it.id == incoming.id }) {
                val next = ArrayList<AiMessage>(prev.size + 1).apply {
                    addAll(prev)
                    add(incoming)
                }
                return session.copy(messages = next)
            }
        }
        val merged = previous.messages.associateByTo(linkedMapOf()) { it.id }
        removedMessageIds.forEach { merged.remove(it) }
        messages.forEach { merged[it.id] = it }
        return session.copy(messages = merged.values.toList())
    }
}
