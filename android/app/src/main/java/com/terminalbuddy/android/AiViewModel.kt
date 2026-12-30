package com.terminalbuddy.android

import android.app.Application
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.UUID
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.terminalbuddy.android.data.*
import com.terminalbuddy.android.notifications.AiNotificationTarget
import com.terminalbuddy.android.notifications.ServerNotificationTarget
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.*

class AiViewModel(application: Application) : AndroidViewModel(application) {
    internal companion object {
        /** 与服务端保持一致的单条消息图片数量与体积上限。 */
        const val MAX_ATTACHMENTS = 8
        const val MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
        /** 强制结束的请求上限：服务端是毫秒级操作，超时说明连接已失效而不是任务太慢。 */
        const val FORCE_STOP_TIMEOUT_MS = 15_000L
    }
    internal val repository = (application as TerminalBuddyApplication).aiRepository
    internal val store = repository.store
    internal val taskNotifications = (application as TerminalBuddyApplication).taskNotifications
    internal val mutable = MutableStateFlow(restoredConnectionState())
    val state = mutable.asStateFlow()

    private var notificationTarget: AiNotificationTarget? = null
    private var notificationSwitchAttempted: String? = null
    /** 服务端任务通知点击后的待处理导航：切换账号成功后再交给 ServerDecisionHost 打开。 */
    private var serverNotificationTarget: ServerNotificationTarget? = null
    private var serverNotificationSwitchAttempted: String? = null
    private val mutableServerNotificationReady = MutableStateFlow<ServerNotificationTarget?>(null)
    /** 账号已就绪、可以打开决策 / 结果对话框的通知请求；消费后清空。 */
    val serverNotificationReady = mutableServerNotificationReady.asStateFlow()
    internal var visible = false
    internal var generation = 0
    private var authJob: Job? = null
    internal var refreshJob: Job? = null
    internal var cliHistoryJob: Job? = null
    internal val serverHistoryJobs = mutableMapOf<AiServerHistoryKey, Job>()
    private var streamJob: Job? = null
    private var cacheJob: Job? = null
    private var pollingJob: Job? = null
    internal var selectJob: Job? = null
    internal var sendJob: Job? = null
    internal var actionJob: Job? = null
    internal var historyJob: Job? = null
    internal var historyReplayJob: Job? = null
    /** 尚未落盘的本地新对话；为空表示当前会话已经存在于服务端。 */
    internal var pending: AiSession? = null
    /** 最后实际查看到的版本；首页发现新结果时保留这条已读基线。 */
    private var viewedRevisions = mutableMapOf<String, Long>()
    private var viewedBaselineReady = false
    internal val drafts = mutableMapOf<String, String>()
    internal val agentSelectionDrafts = mutableMapOf<String, List<AiAgentSelection>>()
    /** 会话 ID → 待发送文本 + requestId；结果未知时重试复用同一个 requestId。 */
    internal val requests = mutableMapOf<String, Pair<String, String>>()
    /** 斜杠命令清单的兜底缓存：会话尚未启动 CLI 时借用同一 Agent 上一次的清单。 */
    internal var slashFallback: Pair<String, AiSlashCatalog?>? = null
    internal var slashCatalogJob: Job? = null
    internal var slashCatalogFetchedKey: String? = null
    internal data class OutgoingMessage(
        val sessionId: String, val message: AiMessage, val draft: String, val queued: Boolean,
        /** 发送失败/取消时放回输入框上方的图片。 */
        val attachments: List<AiDraftImage> = emptyList(),
        val agentSelections: List<AiAgentSelection> = emptyList(),
        /** HTTP 与实时流共用同一确认，任一路收到回执即可完成本次发送。 */
        val accepted: CompletableDeferred<Unit> = CompletableDeferred(),
    ) {
        val requestId get() = message.id.removePrefix("local-")
        fun display(session: AiSession): AiSession = if (queued) {
            session.copy(pendingInputs = session.pendingInputs + AiPendingInput(message.text, message.id, message.images))
        } else session.copy(messages = session.messages + message)
    }
    /** 未确认消息按发送时的任务状态展示在队列或正文，实时快照不会覆盖占位。 */
    internal var outgoing: OutgoingMessage? = null
    /** 控制状态与正文分开记录版本，防止迟到的缓存帧把停止状态覆盖回运行中。 */
    internal var controlRevision: Pair<String, Long>? = null

    internal fun controlRevisionFor(id: String): Long = controlRevision?.takeIf { it.first == id }?.second ?: 0L

    private val connectivity = requireNotNull(application.getSystemService(ConnectivityManager::class.java))
    private var defaultNetwork = connectivity.activeNetwork
    private var defaultNetworkValidated = connectivity.getNetworkCapabilities(defaultNetwork)
        ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
    private var receivedNetworkCapabilities = false
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val validated = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            val recovered = network != defaultNetwork ||
                (receivedNetworkCapabilities && validated && !defaultNetworkValidated)
            receivedNetworkCapabilities = true
            defaultNetwork = network
            defaultNetworkValidated = validated
            // 局域网服务不要求互联网验证通过，默认网络切换后就立即尝试。
            if (recovered) reconnectNow()
        }

        override fun onLost(network: Network) {
            if (network != defaultNetwork) return
            defaultNetwork = null
            defaultNetworkValidated = false
            if (!visible || !store.loggedIn || mutable.value.authenticating) return
            cancelConnectionJobs()
            mutable.update { it.copy(reconnecting = true, error = null) }
        }
    }
    private val networkCallbackRegistered = runCatching {
        // 与页面状态统一在主线程处理，避免网络切换和选择会话并发更新。
        connectivity.registerDefaultNetworkCallback(networkCallback, Handler(Looper.getMainLooper()))
    }.isSuccess

    init {
        viewModelScope.launch {
            state.map { Triple(it.authenticating, it.working, it.activeAccountId) }.distinctUntilChanged().collect {
                resumeNotificationNavigation()
                resumeServerNotificationNavigation()
            }
        }
    }

    fun openNotification(target: AiNotificationTarget) {
        notificationTarget = target
        notificationSwitchAttempted = null
        resumeNotificationNavigation()
    }

    /** 点击服务端任务通知：先把当前账号切到通知所属服务端，再打开对应对话框。 */
    fun openServerNotification(target: ServerNotificationTarget) {
        serverNotificationTarget = target
        serverNotificationSwitchAttempted = null
        resumeServerNotificationNavigation()
    }

    /** ServerDecisionHost 已消费打开请求（或已过期），清空待处理通知。 */
    fun consumeServerNotification() {
        mutableServerNotificationReady.value = null
    }

    /**
     * 服务端通知导航：账号可用时切换过去，未登录时引导重新登录；
     * 切换完成由 state 变化再次触发，成功后把目标交给界面打开对话框。
     */
    private fun resumeServerNotificationNavigation() {
        val target = serverNotificationTarget ?: return
        val accountId = target.accountId
        if (accountId == null) {
            serverNotificationTarget = null
            mutableServerNotificationReady.value = target
            return
        }
        val ui = mutable.value
        if (ui.authenticating || ui.working) return
        val account = repository.accounts.accounts.find { it.id == accountId }
        when {
            account == null -> {
                serverNotificationTarget = null
                mutable.update { it.copy(error = "该通知所属账号已移除，请重新添加账号") }
            }
            !account.loggedIn -> {
                if (ui.selected != null) closeSession()
                serverNotificationTarget = null
                mutable.update {
                    it.copy(notificationLoginAccountId = accountId, error = "请重新登录该通知所属账号后继续")
                }
            }
            repository.accounts.activeId == accountId -> {
                serverNotificationTarget = null
                mutableServerNotificationReady.value = target
            }
            serverNotificationSwitchAttempted != accountId -> {
                serverNotificationSwitchAttempted = accountId
                switchAccount(accountId)
            }
            // 已尝试切换但仍未激活（切换失败）：不保留陈旧通知，错误由切换流程提示。
            else -> serverNotificationTarget = null
        }
    }

    /** 通知导航等待已有操作完成，并在需要时恢复原账号；不会使用当前账号请求别人的任务。 */
    private fun resumeNotificationNavigation() {
        val target = notificationTarget ?: return
        val ui = mutable.value
        if (ui.authenticating || ui.working) return
        val account = repository.accounts.accounts.find { it.id == target.accountId }
        if (account == null) {
            notificationTarget = null
            mutable.update { it.copy(error = "该任务所属账号已移除，请重新添加账号") }
        } else if (!account.loggedIn) {
            if (ui.selected != null) closeSession()
            mutable.update { it.copy(notificationLoginAccountId = account.id, error = "请重新登录该任务所属账号后继续") }
        } else if (repository.accounts.activeId == account.id) {
            notificationTarget = null
            open(target.sessionId)
            if (!mutable.value.homeLoaded) refresh()
        } else if (notificationSwitchAttempted != account.id) {
            notificationSwitchAttempted = account.id
            switchAccount(account.id)
        }
    }

    private fun cancelConnectionJobs() {
        cancelHistoryJobs()
        stopRealtime()
        refreshJob?.cancel(); refreshJob = null
        selectJob?.cancel(); selectJob = null
        mutable.update { it.copy(loading = false, loadingSession = false) }
    }

    internal fun cancelHistoryJobs() {
        cliHistoryJob?.cancel(); cliHistoryJob = null
        historyJob?.cancel(); historyJob = null
        historyReplayJob?.cancel(); historyReplayJob = null
        serverHistoryJobs.values.toList().forEach { it.cancel() }
        serverHistoryJobs.clear()
        mutable.update { state -> state.copy(
            historyLoading = false,
            historyAgents = emptyList(), historyProjectPath = "", historySessions = emptyList(),
            history = state.history.copy(loading = false, loadingReplay = false),
            serverHistory = state.serverHistory.mapValues { (_, history) -> history.copy(loading = false) },
        ) }
    }

    /** 网络恢复后取消旧连接和退避等待，立即建立实时连接并补拉完整会话。 */
    private fun reconnectNow() {
        if (!visible || !store.loggedIn || mutable.value.authenticating) return
        cancelConnectionJobs()
        mutable.update { it.copy(reconnecting = true, error = null) }
        if (mutable.value.selected == null) {
            if (mutable.value.deletingAll) startHomePolling() else refresh()
        } else if (pending == null) startRealtime(refreshImmediately = true)
        if (mutable.value.history.selected != null && mutable.value.history.replay == null) loadCodexReplay()
        if (mutable.value.history.expanded && !mutable.value.history.loaded) loadCodexHistory()
        reloadExpandedServerHistory()
    }

    override fun onCleared() {
        if (networkCallbackRegistered) runCatching { connectivity.unregisterNetworkCallback(networkCallback) }
        super.onCleared()
    }

    /** 页面实时流只在前台维持，后台任务监听由独立前台服务负责。 */
    fun setVisible(active: Boolean) {
        if (visible == active) return
        visible = active
        if (active && mutable.value.authenticated && !store.loggedIn) {
            resetConnection()
            mutable.value = connectionState().copy(error = "AI 服务登录已过期，请重新登录")
        }
        if (active && store.loggedIn && !mutable.value.authenticating) {
            if (mutable.value.selected == null) refresh()
            else if (pending == null) startRealtime(refreshImmediately = true)
            val history = mutable.value.history
            if (history.selected != null && history.replay == null && history.replayError == null) loadCodexReplay()
            if (history.expanded && !history.loaded && history.error == null) loadCodexHistory()
            reloadExpandedServerHistory()
        } else {
            cancelHistoryJobs()
            stopRealtime()
            refreshJob?.cancel(); refreshJob = null
            mutable.update { it.copy(loading = false) }
        }
    }

    fun login(server: String, username: String, password: String, name: String = "") = authenticate {
        require(username.isNotBlank()) { "请输入 AI 服务账号" }
        require(password.isNotEmpty()) { "请输入 AI 服务密码" }
        repository.login(server, username.trim(), password, name.trim())
    }

    fun switchAccount(id: String) {
        if (id == repository.accounts.activeId) return
        authenticate(id) { repository.savedConnection(id) }
    }

    private fun authenticate(accountId: String? = null, connect: suspend () -> AiConnection) {
        if (authJob?.isActive == true || mutable.value.working) return
        authJob = viewModelScope.launch {
            mutable.update { it.copy(authenticating = true, switchingAccountId = accountId, error = null) }
            // 验证目标账号期间暂停原账号同步，避免旧连接的 401 中断新登录。
            cancelConnectionJobs()
            try {
                val connection = withContext(Dispatchers.IO) { connect() }
                // 激活与旧请求取消在同一个主线程片段完成，旧响应不能写入新账号状态。
                repository.activate(connection)
                taskNotifications.syncAccounts()
                resetConnection()
                mutable.value = connectionState()
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                if (accountId != null && e is ApiException && e.code == 401) repository.accounts.invalidate(accountId)
                mutable.update {
                    it.copy(authenticating = false, switchingAccountId = null, accounts = repository.accounts.accounts,
                        error = if (accountId != null && e is ApiException && e.code == 401) "该账号登录已过期，请重新登录" else e.userMessage())
                }
                resumeConnection()
            }
        }
    }

    fun cancelAuthentication() {
        val inProgress = mutable.value.authenticating
        authJob?.cancel(); authJob = null
        mutable.update { it.copy(authenticating = false, switchingAccountId = null, error = null) }
        if (inProgress) resumeConnection()
    }

    private fun resumeConnection() {
        if (!visible || !store.loggedIn || mutable.value.authenticating) return
        if (mutable.value.selected == null) {
            if (mutable.value.homeLoaded) startHomePolling() else refresh()
        } else if (pending == null) startRealtime(refreshImmediately = true)
    }

    /** 清空当前连接的内存状态和在途任务，各账号的磁盘数据仍按身份隔离。 */
    private fun resetConnection() {
        generation++
        controlRevision = null
        cancelHistoryJobs()
        stopRealtime(); refreshJob?.cancel(); refreshJob = null; selectJob?.cancel(); cancelSend(); actionJob?.cancel()
        repository.sessionCache.invalidate()
        drafts.clear(); agentSelectionDrafts.clear(); requests.clear(); pending = null
        slashFallback = null
        slashCatalogFetchedKey = null
        viewedRevisions.clear(); viewedBaselineReady = false
    }

    private fun connectionState() = restoredConnectionState(mutable.value.connectionRevision + 1)

    /** 只恢复选择；项目可见性可能在其他端变化，服务端确认前不展示旧列表。 */
    private fun restoredConnectionState(revision: Long = 0): AiUiState {
        val recent = repository.cachedRecentSessions()
        val viewed = repository.viewedRevisions()
        val unviewed = if (viewed == null) emptySet() else recent.filter { session ->
            session.status !in listOf("running", "background", "stopping") && session.revision > (viewed[session.id] ?: 1L)
        }.mapTo(mutableSetOf()) { it.id }
        val accounts = repository.accounts
        return AiUiState(
            store.server, store.username, store.loggedIn,
            loading = store.loggedIn,
            recentSessions = recent, unviewedIds = unviewed,
            projectPath = repository.selectedProject,
            providerId = repository.selectedProvider,
            modelId = repository.selectedModel,
            modelEffort = repository.selectedModelEffort,
            accounts = accounts.accounts, activeAccountId = accounts.activeId,
            serverName = accounts.accounts.find { it.id == accounts.activeId }?.name.orEmpty(),
            // 手机端打开记录只活在本进程内：切换账号/重连接时清空，避免沿用上一个账号的会话。
            openedSessionIds = emptySet(),
            connectionRevision = revision,
            sendSteer = repository.sendSteer,
        )
    }

    fun logout() {
        authJob?.cancel(); authJob = null
        repository.logout()
        taskNotifications.syncAccounts()
        resetConnection()
        mutable.value = connectionState()
    }

    fun removeAccount(id: String) {
        if (mutable.value.authenticating) return
        try {
            val current = repository.accounts.activeId == id
            repository.removeAccount(id)
            taskNotifications.removeAccount(id)
            taskNotifications.syncAccounts()
            if (current) {
                resetConnection()
                mutable.value = connectionState()
            } else mutable.update { it.copy(accounts = repository.accounts.accounts, error = null) }
        } catch (e: Throwable) {
            mutable.update { it.copy(error = e.userMessage()) }
        }
    }

    /** 修改已保存服务端的备注名；改的是当前账号时同步刷新当前服务名称。 */
    fun renameAccount(id: String, name: String) {
        if (mutable.value.authenticating) return
        try {
            repository.renameAccount(id, name)
            val accounts = repository.accounts
            mutable.update {
                it.copy(
                    accounts = accounts.accounts, error = null,
                    serverName = if (it.activeAccountId == id)
                        accounts.accounts.find { account -> account.id == id }?.name.orEmpty() else it.serverName,
                )
            }
        } catch (e: Throwable) {
            mutable.update { it.copy(error = e.userMessage()) }
        }
    }

    internal fun failure(error: Throwable) {
        if (error is ApiException && error.code == 401) {
            logout()
            mutable.update { it.copy(error = "AI 服务登录已过期，请重新登录") }
        } else if (error.isConnectionFailure()) {
            // 网络抖动只更新悬浮连接状态，不再插入错误条挤动页面。
            mutable.update { it.copy(reconnecting = true, error = null) }
            if (visible && store.loggedIn) {
                if (mutable.value.selected == null) refresh()
                else if (pending == null) startRealtime()
            }
        } else mutable.update { it.copy(reconnecting = false, error = error.userMessage()) }
    }

    fun clearError() {
        mutable.update { it.copy(error = null) }
    }

    internal fun refreshAfterProviderChange(connectionRevision: Long) {
        if (mutable.value.connectionRevision != connectionRevision) return
        // 不复用可能已读取旧 catalog 的在途首页刷新。
        refreshJob?.cancel()
        refreshJob = null
        refresh()
    }

    /** 首页连接失败时持续退避重试，已有内容和有效选择保持可用。 */
    fun refresh() {
        if (!store.loggedIn || mutable.value.authenticating || refreshJob?.isActive == true || mutable.value.deletingAll) return
        val epoch = generation
        refreshJob = viewModelScope.launch {
            mutable.update { it.copy(loading = true) }
            var retries = 0
            try {
                while (isActive && epoch == generation) {
                    try {
                        val (sessions, projects, catalog) = coroutineScope {
                            val sessions = async { repository.sessions() }
                            val projects = async { repository.projects() }
                            val catalog = async { repository.catalog() }
                            Triple(sessions.await(), projects.await(), catalog.await())
                        }
                        if (epoch != generation) return@launch
                        val unviewed = recordSessions(sessions)
                        // 服务端列表刷新后清理已不存在的本机打开记录，避免内存无限增长。
                        val aliveOpened = mutable.value.openedSessionIds.intersect(sessions.mapTo(mutableSetOf()) { it.id })
                        mutable.update {
                            reconcile(
                                it.copy(
                                    sessions = sessions, projects = projects, providers = catalog.providers,
                                    loading = false, homeLoaded = true, reconnecting = false, error = null,
                                    unviewedIds = unviewed, openedSessionIds = aliveOpened,
                                )
                            )
                        }
                        updateRecentSessions(sessions)
                        saveSelection()
                        startHomePolling()
                        return@launch
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Throwable) {
                        if (epoch != generation) return@launch
                        failure(e)
                        if (!e.isConnectionFailure() || !visible || !store.loggedIn) return@launch
                        delay(reconnectDelay(retries))
                        retries = (retries + 1).coerceAtMost(4)
                    }
                }
            } finally {
                // 取消旧请求时，不能清除后续刷新任务的进度。
                if (refreshJob === coroutineContext.job) {
                    mutable.update { it.copy(loading = false) }
                }
            }
        }
    }

    /** 首页静默同步摘要标题与运行状态；进入对话或退到后台时由 stopRealtime 停止。 */
    internal fun startHomePolling() {
        if (!visible || !store.loggedIn || mutable.value.authenticating || mutable.value.selected != null || pollingJob?.isActive == true) return
        val epoch = generation
        pollingJob = viewModelScope.launch {
            var retries = 0
            while (isActive && epoch == generation) {
                val hasRunning = mutable.value.sessions.any { it.running }
                delay(if (retries == 0) (if (hasRunning) 5_000L else 15_000L) else reconnectDelay(retries))
                if (!visible || !store.loggedIn || mutable.value.selected != null) return@launch
                if (refreshJob?.isActive == true || mutable.value.working) continue
                val previous = mutable.value.sessions
                try {
                    val connection = AiConnection(store.server, store.username, store.token)
                    val sessions = repository.homeSessions(connection)
                    if (epoch != generation) return@launch
                    if (sessions == null) {
                        if (mutable.value.reconnecting) mutable.update { it.copy(reconnecting = false) }
                        retries = 0
                        continue
                    }
                    // 先丢弃在途的旧列表，再记录版本，避免旧请求改写已读基线。
                    val current = mutable.value
                    if (current.selected != null || current.working || current.sessions !== previous) continue
                    // compact=true 会裁剪 slashCatalog，保留已有兄弟会话的命令清单以免新建会话补全失效。
                    val previousById = previous.associateBy { it.id }
                    val merged = sessions.map { item ->
                        if (item.slashCatalog == null) {
                            previousById[item.id]?.slashCatalog?.let { item.copy(slashCatalog = it) } ?: item
                        } else item
                    }
                    val unviewed = recordSessions(merged)
                    mutable.update {
                        it.copy(sessions = merged, reconnecting = false, unviewedIds = unviewed)
                    }
                    updateRecentSessions(merged)
                    retries = 0
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Throwable) {
                    if (epoch != generation) return@launch
                    if (e is ApiException && e.code == 401) {
                        failure(e)
                        return@launch
                    }
                    if (e.isConnectionFailure()) mutable.update { it.copy(reconnecting = true) }
                    retries = (retries + 1).coerceAtMost(4)
                }
            }
        }
    }

    /** 完整列表同步时直接替换；单个任务更新时保留尚未同步的缓存卡片。 */
    private fun updateRecentSessions(sessions: List<AiSession> = mutable.value.sessions + mutable.value.recentSessions) {
        val recent = sessions.filterNot { it.id.startsWith("local-") }.distinctBy { it.id }
            .sortedByDescending { it.updatedAt }.take(2)
        mutable.update { it.copy(recentSessions = recent) }
        repository.saveRecentSessions(recent)
    }

    /** 保持服务端仍存在的选择；失效时回落到默认供应商和首个模型，但不静默切到其他项目。 */
    internal fun reconcile(ui: AiUiState): AiUiState {
        val project = ui.launchProject ?: ui.projects.firstOrNull()
        val projectUi = ui.copy(projectPath = project?.path.orEmpty())
        val choices = projectUi.availableProviders
        val provider = choices.find { it.id == ui.providerId }
            ?: choices.firstOrNull { it.isDefault && it.launchModels.isNotEmpty() }
            ?: choices.firstOrNull { it.launchModels.isNotEmpty() }
            ?: choices.firstOrNull()
        val model = provider?.takeIf { it.id == ui.providerId }?.findLaunchModel(ui.modelId, ui.modelEffort)
            ?: provider?.defaultLaunchModel
        return projectUi.copy(
            providerId = provider?.id.orEmpty(), modelId = model?.id.orEmpty(),
            modelEffort = model?.let { provider?.reasoningEffortFor(it) },
        )
    }

    internal fun saveSelection() {
        val ui = mutable.value
        repository.saveSelection(
            ui.projectPath, ui.providerId, ui.modelId, ui.modelEffort, ui.launchProvider?.agent,
        )
    }

    fun selectProject(path: String) {
        mutable.update { reconcile(it.copy(projectPath = path)) }
        saveSelection()
    }

    fun selectAgent(agent: String) {
        mutable.update { ui ->
            if (ui.launchProvider?.agent == agent) return@update ui
            val choices = ui.availableProviders.filter { it.agent == agent }
            val savedProviderId = repository.selectedAgentProvider(agent)
            val savedModelId = repository.selectedAgentModel(agent)
            val savedProvider = choices.find { provider ->
                provider.id == savedProviderId && provider.launchModels.any { it.id == savedModelId }
            }
            val provider = savedProvider
                ?: choices.firstOrNull { it.isDefault && it.launchModels.isNotEmpty() }
                ?: choices.firstOrNull { it.launchModels.isNotEmpty() }
                ?: choices.firstOrNull()
                ?: return@update ui
            reconcile(ui.copy(
                providerId = provider.id, modelId = if (savedProvider != null) savedModelId else "",
                modelEffort = savedProvider?.let { repository.selectedAgentModelEffort(agent) },
            ))
        }
        saveSelection()
    }

    /** 各项目可以独立展开，缓存不会混入其他助手，也不会改写快速开始的选择。 */
    fun toggleServerHistory(agent: String, projectPath: String) = toggleServerHistoryImpl(agent, projectPath)
    fun reloadExpandedServerHistory(agent: String? = null) = reloadExpandedServerHistoryImpl(agent)
    fun loadServerHistory(agent: String, projectPath: String) = loadServerHistoryImpl(agent, projectPath)
    fun resumeServerHistory(agent: String, project: AiProject, item: AiHistorySession) = resumeServerHistoryImpl(agent, project, item)
    fun loadHistoryForSelection() = loadHistoryForSelectionImpl()
    fun resumeHistory(entry: AiHistoryEntry) = resumeHistoryImpl(entry)
    fun selectModel(key: String) = selectModelImpl(key)
    fun createFromProject(path: String, modelKey: String) = createFromProjectImpl(path, modelKey)
    fun toggleCodexHistory() = toggleCodexHistoryImpl()
    fun loadCodexHistory() = loadCodexHistoryImpl()
    fun openCodexHistory(session: AiHistorySession) = openCodexHistoryImpl(session)
    fun closeCodexHistory() = closeCodexHistoryImpl()
    fun loadCodexReplay(more: Boolean = false) = loadCodexReplayImpl(more)
    fun resumeCodexHistory(modelKey: String) = resumeCodexHistoryImpl(modelKey)

    fun open(id: String) {
        rememberOpened(id)
        if (mutable.value.selected?.id == id) {
            if (pending == null) startRealtime(refreshImmediately = true)
            return
        }
        refreshJob?.cancel(); selectJob?.cancel(); cancelSend(); stopRealtime()
        pending = null
        val epoch = ++generation
        val cacheScope = repository.sessionCache.scope()
        val cached = cacheScope?.let { repository.sessionCache.peek(it, id) }
        val initial = cached ?: mutable.value.sessions.find { it.id == id }
            ?: mutable.value.recentSessions.find { it.id == id }
            ?: AiSession(id, "正在加载对话", "", "")
        repository.lastSession = id
        mutable.update {
            it.copy(
                selected = initial, loading = false, loadingSession = cached == null,
                draft = drafts[id].orEmpty(), agentSelections = agentSelectionDrafts[id].orEmpty(), attachments = emptyList(), replyTo = null, sending = false, working = false, error = null,
                handoffTextOnly = false,
            )
        }
        selectJob = viewModelScope.launch restoreCache@{
            if (cached == null && cacheScope != null) {
                val stored = repository.sessionCache.read(cacheScope, id) ?: return@restoreCache
                if (epoch == generation) mutable.update { current ->
                    // 网络若先返回，则不再用磁盘快照覆盖；读缓存不推进已读版本。
                    if (current.selected === initial) current.copy(selected = stored, loadingSession = false) else current
                }
            }
        }
        if (initial.provider.isNotBlank()) {
            refreshSlashCatalog(initial.provider, initial.projectPath.ifBlank { null })
        }
        // 实时首帧、REST 补偿和磁盘恢复并行，不再等待完整 GET 才建立连接。
        startRealtime(refreshImmediately = true)
    }

    /**
     * 打开原生会话时登记到「已打开」。只记在内存：App 重启后以服务端
     * `desktopOpen` 标记为准，不再沿用手机历史上点开过的会话。
     */
    internal fun rememberOpened(id: String) {
        if (id.isBlank() || id.startsWith("local-")) return
        if (id !in mutable.value.openedSessionIds) {
            mutable.update { it.copy(openedSessionIds = it.openedSessionIds + id) }
        }
    }

    fun closeSession() {
        generation++
        controlRevision = null
        selectJob?.cancel(); actionJob?.cancel(); actionJob = null; cancelSend(); stopRealtime(); repository.lastSession = ""
        pending = null
        slashCatalogJob?.cancel()
        slashCatalogJob = null
        mutable.update {
            it.copy(selected = null, draft = "", agentSelections = emptyList(), attachments = emptyList(), replyTo = null, slashCatalogFallback = null, loadingSession = false, sending = false, working = false, error = null, handoffTextOnly = false)
        }
        refresh()
    }

    /** 先打开本地会话壳，首次发送成功后才在服务端落盘。 */
    fun create() {
        val ui = mutable.value
        val project = ui.launchProject ?: return
        val provider = ui.launchProvider ?: return
        val model = ui.launchModel ?: return
        if (!ui.canCreate) return
        refreshJob?.cancel(); selectJob?.cancel(); cancelSend(); stopRealtime()
        val session = AiSession(
            id = "local-${UUID.randomUUID()}",
            title = "新对话",
            provider = provider.agent,
            projectPath = project.path,
            providerId = provider.id,
            providerName = provider.name,
            model = model.id.takeIf(String::isNotBlank),
            reasoningEffort = provider.reasoningEffortFor(model),
            usage = AiUsage(
                context = AiContextUsage(usedTokens = 0),
                sessionTotal = AiTokenUsage(inputTokens = 0, outputTokens = 0, coverage = "complete"),
            ),
        )
        pending = session
        ++generation
        repository.lastSession = ""
        mutable.update {
            it.copy(
                selected = session, loading = false, loadingSession = false,
                draft = "", agentSelections = emptyList(), attachments = emptyList(), replyTo = null, slashCatalogFallback = null,
                sending = false, working = false, connected = false,
                reconnecting = false, error = null, handoffTextOnly = false,
            )
        }
        if (session.provider.isNotBlank()) {
            refreshSlashCatalog(session.provider, session.projectPath.ifBlank { null })
        }
    }

    fun configureAgent(selection: AiAgentSelection, handoff: Boolean, mention: AiAgentMentionSpan? = null) {
        val ui = mutable.value
        val text = replaceAgentSelection(ui.draft, selection, handoff, mention?.start)
        val next = ui.agentSelections.filterNot {
            (if (mention != null) it.agent == mention.agent && it.model.orEmpty() == mention.model.orEmpty() else it.agent == selection.agent)
                || (it.agent == selection.agent && it.model.orEmpty() == selection.model.orEmpty())
        } + selection
        ui.selected?.id?.let { drafts[it] = text; agentSelectionDrafts[it] = next }
        mutable.update { it.copy(draft = text, agentSelections = next, handoffTextOnly = false) }
    }
    fun draft(text: String) = draftImpl(text)
    fun setHandoffTextOnly(value: Boolean) = mutable.update { it.copy(handoffTextOnly = value) }
    fun addImages(uris: List<Uri>) = addImagesImpl(uris)
    fun removeAttachment(id: String) = removeAttachmentImpl(id)
    fun imageUrl(path: String): String = imageUrlImpl(path)
    fun slashItems(draft: String): List<AiSlashItem> = slashItemsImpl(draft)
    fun send() = sendImpl()
    fun sendQueuedNow(requestId: String) = sendQueuedNowImpl(requestId)
    fun deleteQueuedMessage(requestId: String) = deleteQueuedMessageImpl(requestId)
    fun resumePausedQueue() = resumePausedQueueImpl()
    fun flushAllQueued() = flushAllQueuedImpl()
    fun setReplyTo(id: String, text: String, imageCount: Int = 0) = setReplyToImpl(id, text, imageCount)
    fun clearReplyTo() = clearReplyToImpl()
    fun setSendSteer(value: Boolean) = setSendSteerImpl(value)
    fun forceStop() = forceStopImpl()
    fun stop() = stopImpl()
    fun answer(
        approval: AiApproval,
        decision: String,
        answers: JsonObject = JsonObject(emptyMap()),
        feedback: String? = null,
        modeOverride: String? = null,
    ) = answerImpl(approval, decision, answers, feedback, modeOverride)
    fun togglePlanMode() = togglePlanModeImpl()
    fun runSessionCommand(command: String) = runSessionCommandImpl(command)
    fun switchSessionModel(providerId: String, model: String) = switchSessionModelImpl(providerId, model)
    fun setSessionConfigOption(configId: String, value: String) = setSessionConfigOptionImpl(configId, value)
    fun handoffSession(agent: String, providerId: String, model: String) = handoffSessionImpl(agent, providerId, model)
    fun rewindTo(messageId: String, restorePrompt: String, revertFiles: Boolean = false) = rewindToImpl(messageId, restorePrompt, revertFiles)
    fun forkFrom(messageId: String) = forkFromImpl(messageId)
    fun delete(session: AiSession) = deleteImpl(session)
    fun deleteAll() = deleteAllImpl()

    internal fun receiveMetadata(session: AiSession) {
        val selected = mutable.value.selected ?: return
        if (selected.id != session.id || session.revision < maxOf(selected.revision, controlRevisionFor(session.id))) return
        controlRevision = session.id to session.revision
        // 兼容旧服务端忽略 compact 参数并返回全文。
        if (session.messages.isNotEmpty()) {
            receive(session)
            return
        }
        val message = outgoing?.takeIf { it.sessionId == session.id }
        val accepted = message != null && session.pendingInputs.any { it.requestId == message.requestId }
        if (accepted) {
            message?.accepted?.complete(Unit)
            outgoing = null
            requests.remove(session.id)
        }
        mutable.update { current ->
            val previous = current.selected
            if (previous == null || previous.id != session.id || session.revision < previous.revision) current
            else {
                val messages = if (accepted) previous.messages.filterNot { it.id == message.message.id }
                    else previous.messages
                var snapshot = session.copy(messages = messages, revision = previous.revision)
                if (message != null && !accepted && message.queued) snapshot = message.display(snapshot)
                current.copy(selected = snapshot, error = null)
            }
        }
    }

    /** Revision 单调递增：旧快照不会覆盖新状态；列表项按更新时间重排且不携带完整历史。 */
    internal fun receive(session: AiSession) {
        val selected = mutable.value.selected ?: return
        if (selected.id != session.id || session.revision < maxOf(selected.revision, controlRevisionFor(session.id))) return
        // `/` 清单随 CLI 启动刷新：按 Agent 缓存一份，新会话在 init 到达前也能补全；内容一致时跳过 JSON 序列化与写盘。
        session.slashCatalog?.let { catalog ->
            val merged = mergeSlashCatalogs(catalog, cachedSlashCatalog(session.provider)) ?: catalog
            if (slashFallback?.first != session.provider || slashFallback?.second != merged) {
                repository.saveSlashCatalog(session.provider, merged)
                slashFallback = session.provider to merged
            }
        } ?: run {
            if (mutable.value.slashCatalogFallback == null && session.provider.isNotBlank()) {
                refreshSlashCatalog(session.provider, session.projectPath.ifBlank { null })
            }
        }
        // 只缓存服务端原始快照，本地尚未确认的消息仍由 outgoing 单独管理。
        repository.sessionCache.scope()?.let { repository.sessionCache.save(it, session) }
        repository.accounts.activeId?.let { taskNotifications.observe(it, listOf(session)) }
        if (pending?.id == session.id) pending = null
        val message = outgoing?.takeIf { it.sessionId == session.id }
        // 入队也算发送确认；按请求标识匹配，连续发送相同正文仍是独立消息。
        // 服务端现在会先回传轻量确认，这里仍保留快照兜底，兼容尚未升级的服务端。
        val accepted = message != null && (
            session.messages.any { it.role == "user" && it.id == message.requestId } ||
                session.pendingInputs.any { it.requestId == message.requestId }
        )
        if (accepted) {
            message.accepted.complete(Unit)
            outgoing = null
            requests.remove(session.id)
        }
        val displayed = if (message != null && !accepted) message.display(session) else session
        // 只有当前可见会话的有效正文快照才算查看；流式运行中仅更新内存已读位，回合结束再落盘。
        if (visible) markViewed(session.id, session.revision, persist = !session.running)
        var recentToPersist: List<AiSession>? = null
        mutable.update { current ->
            val currentSelected = current.selected
            if (currentSelected == null || currentSelected.id != session.id || session.revision < currentSelected.revision) current
            else {
                val updatedSessions = (listOf(session.copy(messages = emptyList())) + current.sessions.filterNot { it.id == session.id })
                    .sortedByDescending { it.updatedAt }
                val recent = (updatedSessions + current.recentSessions)
                    .filterNot { it.id.startsWith("local-") }.distinctBy { it.id }
                    .sortedByDescending { it.updatedAt }.take(2)
                if (!session.running) recentToPersist = recent
                current.copy(
                    selected = displayed, loadingSession = false,
                    answeringApprovalIds = current.answeringApprovalIds.intersect(session.approvals.map { it.id }.toSet()),
                    sessions = updatedSessions,
                    recentSessions = recent,
                )
            }
        }
        recentToPersist?.let(repository::saveRecentSessions)
    }

    /** 首次使用时接纳现有历史；已保存的空表也必须保留，不能重新建立基线。 */
    private fun ensureViewedBaseline(sessions: List<AiSession> = mutable.value.sessions) {
        if (viewedBaselineReady) return
        viewedRevisions = (repository.viewedRevisions()
            ?: sessions.associate { it.id to it.revision }).toMutableMap()
        viewedBaselineReady = true
    }

    /**
     * 列表不含消息正文，直接比较当前版本与最后实际查看版本。
     * 运行中的快照不推进已读基线，结束或等待确认后仍能识别未查看结果。
     */
    private fun recordSessions(sessions: List<AiSession>): Set<String> {
        repository.accounts.activeId?.let { taskNotifications.observe(it, sessions, accountSnapshot = true) }
        ensureViewedBaseline(sessions)
        val visibleIds = sessions.mapTo(mutableSetOf()) { it.id }
        viewedRevisions.keys.retainAll(visibleIds)
        val unviewed = sessions.filter { session ->
            // 服务端新建的空会话版本为 1，没有执行结果，不应提示已完成。
            val viewed = viewedRevisions[session.id] ?: 1L
            session.status != "running" && session.status != "background" && session.status != "stopping" && session.revision > viewed
        }.mapTo(mutableSetOf()) { it.id }
        repository.saveViewedRevisions(viewedRevisions)
        return unviewed
    }

    internal fun markViewed(id: String, revision: Long, persist: Boolean = true) {
        ensureViewedBaseline()
        viewedRevisions[id] = maxOf(viewedRevisions[id] ?: 0, revision)
        if (persist) repository.saveViewedRevisions(viewedRevisions)
        if (id in mutable.value.unviewedIds) {
            mutable.update { it.copy(unviewedIds = it.unviewedIds - id) }
        }
    }

    internal fun forgetSession(id: String) {
        repository.accounts.activeId?.let { taskNotifications.forgetSession(it, id) }
        repository.sessionCache.scope()?.let { repository.sessionCache.remove(it, id) }
        ensureViewedBaseline()
        viewedRevisions.remove(id)
        repository.saveViewedRevisions(viewedRevisions)
        mutable.update {
            it.copy(unviewedIds = it.unviewedIds - id, recentSessions = it.recentSessions.filterNot { session -> session.id == id })
        }
        updateRecentSessions()
    }

    /** 正常订阅和前台恢复静默补拉；重连状态仅由实际断线更新。 */
    internal fun startRealtime(refreshImmediately: Boolean = false) {
        val id = mutable.value.selected?.id ?: return
        if (!visible || !store.loggedIn || mutable.value.authenticating || streamJob?.isActive == true) return
        val epoch = generation
        var lastFrameAt = 0L
        val cache = repository.sessionCache
        cache.scope()?.let { cacheScope ->
            // 从后台恢复时先用已经持续同步的正文，网络连接随后静默追上。
            cache.peek(cacheScope, id)?.let(::receive)
            cacheJob?.cancel()
            cacheJob = viewModelScope.launch {
                cache.observe(cacheScope, id).collect { snapshot ->
                    if (epoch == generation) receive(snapshot)
                }
            }
        }
        streamJob = viewModelScope.launch {
            var retries = 0
            while (isActive && epoch == generation) {
                try {
                    // 仅以 SQLite 中的服务端原始快照作为增量基准，避免带入本地 local-* 占位消息。
                    val cached = cache.scope()?.let { cache.read(it, id) }
                    repository.observeForeground(id, cached).collect { frame ->
                        if (epoch == generation) {
                            retries = 0
                            lastFrameAt = SystemClock.elapsedRealtime()
                            if (!mutable.value.connected || mutable.value.reconnecting || mutable.value.loadingSession) {
                                mutable.update { it.copy(connected = true, reconnecting = false, loadingSession = false) }
                            }
                            if (frame is AiSessionFrame.Session) receive(frame.session)
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Throwable) {
                    if (epoch != generation) return@launch
                    if (e is ApiException && e.code == 404) {
                        closeSession()
                        mutable.update { it.copy(error = "该任务已删除或当前账号无法访问") }
                        return@launch
                    }
                    if (e is ApiException && e.code == 401) {
                        failure(e)
                        return@launch
                    }
                }
                if (epoch != generation) break
                mutable.update {
                    // REST 补偿成功后保持在线提示，避免代理拦截 WS 时每次重试都闪现。
                    it.copy(connected = false, reconnecting = it.reconnecting || it.connected || it.loadingSession)
                }
                delay(reconnectDelay(retries))
                retries = (retries + 1).coerceAtMost(4)
            }
        }
        // 实时正文活跃时不补拉；静默或断线后检查版本，有更新才下载全文。
        pollingJob = viewModelScope.launch {
            var refreshNow = refreshImmediately
            while (isActive && epoch == generation) {
                if (!refreshNow) delay(if (mutable.value.connected) 15_000 else 3_000)
                val forceRefresh = refreshNow
                refreshNow = false
                if (!forceRefresh && mutable.value.connected && lastFrameAt > 0 &&
                    SystemClock.elapsedRealtime() - lastFrameAt < 20_000) continue
                try {
                    val snapshot = repository.sessionIfChanged(id, mutable.value.selected?.revision ?: 0L)
                    if (epoch == generation) {
                        snapshot?.let(::receive)
                        mutable.update { it.copy(reconnecting = false, loadingSession = false, error = null) }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Throwable) {
                    if (epoch != generation) return@launch
                    if (e is ApiException && e.code == 404) {
                        closeSession()
                        mutable.update { it.copy(error = "该任务已删除或当前账号无法访问") }
                        return@launch
                    }
                    failure(e)
                }
            }
        }
    }

    internal fun stopRealtime() {
        cacheJob?.cancel(); cacheJob = null
        streamJob?.cancel(); streamJob = null
        pollingJob?.cancel(); pollingJob = null
        mutable.update { it.copy(connected = false, reconnecting = false) }
    }

    /** 首次半秒后重试，逐步退避至八秒；网络恢复事件会直接跳过等待。 */
    private fun reconnectDelay(attempt: Int): Long = 500L shl attempt.coerceIn(0, 4)
}
