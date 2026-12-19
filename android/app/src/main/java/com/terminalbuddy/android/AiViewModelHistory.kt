package com.terminalbuddy.android

import androidx.lifecycle.viewModelScope
import com.terminalbuddy.android.data.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*

internal fun AiViewModel.toggleServerHistoryImpl(agent: String, projectPath: String) {
    val ui = mutable.value
    if (!ui.authenticated || ui.authenticating || ui.working || ui.projects.none { it.path == projectPath }) return
    val key = AiServerHistoryKey(agent, projectPath)
    val previous = ui.serverHistory[key] ?: AiServerProjectHistory()
    updateServerHistory(key) { it.copy(expanded = !previous.expanded) }
    if (!previous.expanded && (!previous.loaded || previous.error != null)) loadServerHistory(agent, projectPath)
}

internal fun AiViewModel.updateServerHistory(key: AiServerHistoryKey, update: (AiServerProjectHistory) -> AiServerProjectHistory) {
    mutable.update { state -> state.copy(serverHistory = state.serverHistory +
        (key to update(state.serverHistory[key] ?: AiServerProjectHistory()))) }
}

/** 前后台切换取消的请求，只在项目仍展开且尚未成功加载时恢复。 */
internal fun AiViewModel.reloadExpandedServerHistoryImpl(agent: String? = null) {
    mutable.value.serverHistory.filter { (key, history) ->
        (agent == null || key.agent == agent) && history.expanded && !history.loaded && !history.loading && history.error == null
    }.keys.forEach { loadServerHistory(it.agent, it.projectPath) }
}

internal fun AiViewModel.loadServerHistoryImpl(agent: String, projectPath: String) {
    val ui = mutable.value
    if (!store.loggedIn || ui.authenticating || agent !in listOf("claude", "codex", "antigravity") ||
        ui.projects.none { it.path == projectPath }) return
    val key = AiServerHistoryKey(agent, projectPath)
    if (serverHistoryJobs[key]?.isActive == true) return
    val epoch = generation
    updateServerHistory(key) { it.copy(loading = true, error = null) }
    // 先登记再启动，确保快速失败和账号切换时仍能准确取消、清理对应任务。
    val job = viewModelScope.launch(start = CoroutineStart.LAZY) {
        try {
            val scanError = runCatching { repository.rescanHistory(agent) }.exceptionOrNull()
            if (scanError is CancellationException) throw scanError
            if (scanError is ApiException && scanError.code == 401) throw scanError
            val sessions = repository.history(agent, projectPath).sortedByDescending { it.updatedAt }
            if (epoch == generation) updateServerHistory(key) { it.copy(sessions = sessions, loaded = true) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) {
                if (e is ApiException && e.code == 401) failure(e)
                else updateServerHistory(key) { it.copy(error = if (e is ApiException && e.code == 404)
                    "服务端暂不支持该助手的历史会话，请更新服务端。" else e.userMessage()) }
            }
        } finally {
            if (serverHistoryJobs[key] === coroutineContext.job) {
                serverHistoryJobs.remove(key)
                updateServerHistory(key) { it.copy(loading = false) }
            }
        }
    }
    serverHistoryJobs[key] = job
    job.start()
}

/** 按历史模型及其供应商直接续接，独立于快速开始的选择。 */
internal fun AiViewModel.resumeServerHistoryImpl(agent: String, project: AiProject, item: AiHistorySession) {
    val ui = mutable.value
    if (ui.working || ui.authenticating || !ui.authenticated || agent !in listOf("claude", "codex", "antigravity")) return
    val models = ui.projectModels(project, agent)
    val historyModels = item.model?.trim()?.takeIf(String::isNotBlank)?.let { model ->
        models.filter { it.model.id.equals(model, ignoreCase = true) }
    }.orEmpty()
    // 先保留历史模型；同名模型优先默认供应商，缺失时才回退项目默认模型。
    val target = historyModels.firstOrNull { it.provider.isDefault } ?: historyModels.firstOrNull()
        ?: models.firstOrNull { it.provider.isDefault } ?: models.firstOrNull() ?: return
    val epoch = generation
    refreshJob?.cancel(); selectJob?.cancel(); cancelSend(); stopRealtime()
    mutable.update { it.copy(working = true, error = null) }
    actionJob = viewModelScope.launch {
        try {
            // 点按恢复前先刷新历史索引，预填才能带上电脑端最近输出的回合（best-effort，失败沿用现有索引）。
            val scanFailure = runCatching { repository.rescanHistory(agent) }.exceptionOrNull()
            if (scanFailure is CancellationException) throw scanFailure
            val session = if (agent == "codex")
                repository.resumeCodexHistory(item.sessionId, target.provider, target.model, reasoningEffort = null)
            else repository.create(project, target.provider, target.model, item.sessionId)
            if (epoch != generation) return@launch
            mutable.update { it.copy(working = false) }
            open(session.id)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) failure(e)
        } finally {
            if (epoch == generation) mutable.update { it.copy(working = false) }
        }
    }
}

/** 简版首页的历史 Tab：汇总当前项目全部已启用助手的 CLI 历史，不受快速开始的助手选择影响。 */
internal fun AiViewModel.loadHistoryForSelectionImpl() {
    val ui = mutable.value
    if (!ui.authenticated || ui.authenticating) return
    val project = ui.launchProject
    val agents = historyAgents(ui)
    if (project == null || agents.isEmpty()) {
        cliHistoryJob?.cancel(); cliHistoryJob = null
        if (ui.historySessions.isNotEmpty() || ui.historyLoading) mutable.update {
            it.copy(historySessions = emptyList(), historyLoading = false, historyAgents = emptyList(),
                historyProjectPath = "")
        }
        return
    }
    // 重新进入历史 Tab 时重新读取，确保刚完成的对话能出现在列表里；同一目标只在读取进行中时跳过。
    if (ui.historyAgents == agents && ui.historyProjectPath == project.path &&
        (ui.historyLoading || cliHistoryJob?.isActive == true)) return
    loadHistory(project, agents)
}

/** 历史范围 = 当前项目启用的助手。 */
internal fun AiViewModel.historyAgents(ui: AiUiState) = ui.availableAgents

/** 按项目并行读取各助手历史；单个助手不可用（如旧服务端不支持）不阻断其他助手。 */
internal fun AiViewModel.loadHistory(project: AiProject, agents: List<String>) {
    cliHistoryJob?.cancel()
    val epoch = generation
    cliHistoryJob = viewModelScope.launch {
        val switched = mutable.value.historyAgents != agents || mutable.value.historyProjectPath != project.path
        mutable.update {
            it.copy(
                historyLoading = true, historyAgents = agents, historyProjectPath = project.path,
                // 切换项目或助手集合时先清空旧列表，避免短暂显示其他项目的“历史会话”。
                historySessions = if (switched) emptyList() else it.historySessions,
            )
        }
        try {
            val results = coroutineScope {
                agents.map { agent ->
                    async {
                        agent to try {
                            repository.rescanHistory(agent)
                            Result.success(repository.history(agent, project.path))
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Throwable) {
                            Result.failure(e)
                        }
                    }
                }.awaitAll()
            }
            if (epoch != generation) return@launch
            val failures = results.mapNotNull { (_, result) -> result.exceptionOrNull() }
            // 全部助手都失败才向用户报错；部分失败按空结果处理，仍展示其他助手的历史。
            if (failures.size == agents.size) throw failures.first()
            failures.firstOrNull { it is ApiException && it.code == 401 }?.let { throw it }
            val entries = results.flatMap { (agent, result) ->
                result.getOrNull().orEmpty().map { AiHistoryEntry(agent, it) }
            }.distinctBy { it.session.sessionId }
                .sortedByDescending { it.session.updatedAt }
            mutable.update { state ->
                // 请求期间用户可能已切换项目或助手集合，过期结果直接丢弃。
                if (state.historyAgents != agents || state.historyProjectPath != project.path) state
                else state.copy(historySessions = entries, historyLoading = false)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch != generation) return@launch
            if (e is ApiException && e.code == 401) failure(e)
            mutable.update { state ->
                if (state.historyAgents != agents || state.historyProjectPath != project.path) state
                else state.copy(historyLoading = false, error = e.userMessage())
            }
        }
    }
}

/** 恢复 CLI 历史会话为可继续对话的原生会话：服务端绑定历史线程并预填最近消息。 */
internal fun AiViewModel.resumeHistoryImpl(entry: AiHistoryEntry) {
    val ui = mutable.value
    val project = ui.launchProject ?: return
    if (ui.working || ui.authenticating || !ui.authenticated) return
    val target = resumeTarget(ui, project, entry.agent, entry.session.model) ?: return
    cliHistoryJob?.cancel()
    refreshJob?.cancel(); selectJob?.cancel(); cancelSend(); stopRealtime(); actionJob?.cancel()
    mutable.update { it.copy(working = true, error = null) }
    val epoch = generation
    actionJob = viewModelScope.launch {
        try {
            // 点按恢复前先刷新历史索引，预填才能带上电脑端最近输出的回合（best-effort，失败沿用现有索引）。
            val scanFailure = runCatching { repository.rescanHistory(entry.agent) }.exceptionOrNull()
            if (scanFailure is CancellationException) throw scanFailure
            val session = repository.create(project, target.provider, target.model, entry.session.sessionId)
            if (epoch != generation) return@launch
            // 列表由账号级通知流自行刷新；这里直接进入恢复出的会话。
            open(session.id)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) failure(e)
        } finally {
            if (epoch == generation) mutable.update { it.copy(working = false) }
        }
    }
}

/** 历史会话恢复的目标配置：优先沿用历史模型（同名模型优先默认供应商），缺失时回退该助手的默认配置。 */
internal fun AiViewModel.resumeTarget(ui: AiUiState, project: AiProject, agent: String, historyModel: String?): AiLaunchModel? {
    val models = ui.projectModels(project, agent)
    val matches = historyModel?.trim()?.takeIf(String::isNotBlank)?.let { model ->
        models.filter { it.model.id.equals(model, ignoreCase = true) }
    }.orEmpty()
    return matches.firstOrNull { it.provider.isDefault } ?: matches.firstOrNull()
        ?: models.firstOrNull { it.provider.isDefault } ?: models.firstOrNull()
}

internal fun AiViewModel.selectModelImpl(key: String) {
    mutable.update { ui ->
        val target = ui.availableModels.find { it.key == key } ?: return@update ui
        reconcile(ui.copy(
            providerId = target.provider.id, modelId = target.model.id,
            modelEffort = target.provider.reasoningEffortFor(target.model),
        ))
    }
    saveSelection()
}

/** 项目页的选择一次性应用，复用快速开始的本地会话壳与首次发送流程。 */
internal fun AiViewModel.createFromProjectImpl(path: String, modelKey: String) {
    val ui = mutable.value
    if (ui.working || ui.authenticating || ui.initialLoading) return
    val project = ui.projects.find { it.path == path } ?: return
    val target = ui.projectModels(project).find { it.key == modelKey } ?: return
    mutable.update { it.copy(
        projectPath = path, providerId = target.provider.id, modelId = target.model.id,
        modelEffort = target.provider.reasoningEffortFor(target.model),
    ) }
    saveSelection()
    create()
}

internal fun AiViewModel.toggleCodexHistoryImpl() {
    val expanded = !mutable.value.history.expanded
    mutable.update { it.copy(history = it.history.copy(expanded = expanded)) }
    if (expanded && !mutable.value.history.loaded) loadCodexHistory()
}

internal fun AiViewModel.loadCodexHistoryImpl() {
    if (!store.loggedIn || mutable.value.authenticating || historyJob?.isActive == true) return
    val epoch = generation
    historyJob = viewModelScope.launch {
        mutable.update { it.copy(history = it.history.copy(loading = true, error = null)) }
        try {
            val scan = repository.scanCodexHistory()
            val sessions = repository.codexHistory()
            if (epoch == generation) mutable.update {
                it.copy(history = it.history.copy(sessions = sessions, loaded = true, indexing = scan.pending > 0))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) {
                if (e is ApiException && e.code == 401) failure(e)
                else mutable.update { it.copy(history = it.history.copy(error = if (e is ApiException && e.code == 404)
                    "服务端暂不支持 Codex 历史，请更新 TerminalBuddy 服务端" else e.userMessage())) }
            }
        } finally {
            if (historyJob === coroutineContext.job) {
                historyJob = null
                mutable.update { it.copy(history = it.history.copy(loading = false)) }
            }
        }
    }
}

internal fun AiViewModel.openCodexHistoryImpl(session: AiHistorySession) {
    if (mutable.value.authenticating || mutable.value.working) return
    historyReplayJob?.cancel(); historyReplayJob = null
    mutable.update { it.copy(history = it.history.copy(selected = session, replay = null, replayError = null, loadingReplay = false)) }
    loadCodexReplay()
}

internal fun AiViewModel.closeCodexHistoryImpl() {
    if (mutable.value.working) return
    historyReplayJob?.cancel(); historyReplayJob = null
    mutable.update { it.copy(history = it.history.copy(selected = null, replay = null, replayError = null, loadingReplay = false)) }
}

internal fun AiViewModel.loadCodexReplayImpl(more: Boolean = false) {
    if (!store.loggedIn || mutable.value.authenticating) return
    val history = mutable.value.history
    val session = history.selected ?: return
    if (historyReplayJob?.isActive == true) return
    val offset = if (more) history.replay?.messages?.size ?: 0 else 0
    if (more && offset.toLong() >= (history.replay?.total ?: 0)) return
    val epoch = generation
    historyReplayJob = viewModelScope.launch {
        mutable.update { it.copy(history = it.history.copy(loadingReplay = true, replayError = null)) }
        try {
            val page = repository.codexHistoryReplay(session.sessionId, offset)
            if (epoch == generation && mutable.value.history.selected?.sessionId == session.sessionId) mutable.update {
                val messages = if (offset == 0) page.messages
                    else (it.history.replay?.messages.orEmpty() + page.messages).distinctBy(AiHistoryMessage::seq)
                it.copy(history = it.history.copy(replay = page.copy(messages = messages)))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) {
                if (e is ApiException && e.code == 401) failure(e)
                else mutable.update { it.copy(history = it.history.copy(replayError = e.userMessage())) }
            }
        } finally {
            if (historyReplayJob === coroutineContext.job) {
                historyReplayJob = null
                mutable.update { it.copy(history = it.history.copy(loadingReplay = false)) }
            }
        }
    }
}

internal fun AiViewModel.resumeCodexHistoryImpl(modelKey: String) {
    val ui = mutable.value
    val source = ui.history.selected ?: return
    if (ui.working || ui.authenticating) return
    val project = historyProject(ui.projects, ui.history.replay?.projectDir ?: source.projectDir) ?: return
    val target = ui.projectModels(project, "codex").find { it.key == modelKey } ?: return
    val epoch = generation
    actionJob = viewModelScope.launch {
        mutable.update { it.copy(working = true, error = null) }
        try {
            val session = repository.resumeCodexHistory(source.sessionId, target.provider, target.model)
            if (epoch != generation) return@launch
            mutable.update { it.copy(history = it.history.copy(selected = null, replay = null)) }
            open(session.id)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) failure(e)
        } finally {
            if (epoch == generation) mutable.update { it.copy(working = false) }
        }
    }
}

/** 先显示内存 / SQLite 中的完整会话，网络请求与磁盘恢复并行，随后静默同步。 */
