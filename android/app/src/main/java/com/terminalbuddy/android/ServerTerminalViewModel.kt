package com.terminalbuddy.android

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.terminalbuddy.android.data.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.*
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.ArrayDeque

/** 普通终端的连接与导航独立于 AI 会话；账号切换会使旧请求、回调和查看连接失效。 */
internal data class ServerTerminalUiState(
    val connection: AiConnection? = null,
    val dialogOpen: Boolean = false, val loading: Boolean = false, val loaded: Boolean = false,
    val projects: List<AiProject> = emptyList(), val profiles: List<ServerProfile> = emptyList(),
    val terminals: List<ServerTerminal> = emptyList(), val error: String? = null,
    val launchingId: String? = null,
    // 简版「开始对话」：按所选 Agent 创建服务端终端，与项目配置启动共用 actionJob 但状态独立。
    val launchingAgent: Boolean = false, val agentLaunchError: String? = null,
    val selected: ServerTerminal? = null,
    val connected: Boolean = false, val status: String = "等待连接",
    val terminalError: String? = null, val ended: Boolean = false, val closing: Boolean = false,
    val outputLog: String = "", val renderingError: String? = null, val rendererReady: Boolean = false,
)

internal class ServerTerminalViewModel(application: Application) : AndroidViewModel(application) {
    private val store = (application as TerminalBuddyApplication).aiRepository.store
    private val repository = ServerTerminalRepository()
    private val mutable = MutableStateFlow(ServerTerminalUiState())
    val state = mutable.asStateFlow()
    private var generation = 0
    private var streamGeneration = 0
    private var refreshJob: Job? = null
    private var actionJob: Job? = null
    private var retryJob: Job? = null
    private var socket: WebSocket? = null
    private var visible = false
    private var attempts = 0
    private var cols = 80
    private var rows = 24
    private var outputCols = 80
    private var outputRows = 24
    private val frames = ArrayDeque<ServerTerminalFrame>()
    private val outputLog = ServerTerminalLog()
    private var logJob: Job? = null
    private var bufferedCharacters = 0
    private var renderer: ((JsonObject) -> Unit)? = null

    fun isCurrentAccount(): Boolean = store.loggedIn && mutable.value.connection ==
        AiConnection(store.server, store.username, store.token)

    fun bindAccount() {
        val connection = if (store.loggedIn) AiConnection(store.server, store.username, store.token) else null
        if (mutable.value.connection == connection) return
        generation++
        refreshJob?.cancel()
        actionJob?.cancel()
        disconnect()
        visible = false
        renderer = null
        clearFrames()
        mutable.value = ServerTerminalUiState(connection = connection)
    }

    fun showConfigurations() {
        bindAccount()
        if (mutable.value.connection == null) return
        mutable.update { it.copy(dialogOpen = true, error = null) }
        refresh()
    }

    fun dismissConfigurations() {
        mutable.update { it.copy(dialogOpen = false) }
    }

    fun refresh() {
        refreshCatalog(clearError = true)
    }

    private fun refreshCatalog(clearError: Boolean) {
        val connection = mutable.value.connection ?: return
        if (refreshJob?.isActive == true) return
        val epoch = generation
        refreshJob = viewModelScope.launch {
            mutable.update { it.copy(loading = true, error = if (clearError) null else it.error) }
            var retries = 0
            try {
                // 网络故障持续重试，保留上次列表，不插入连接失败卡片。
                while (isActive && epoch == generation) {
                    try {
                        val catalog = repository.catalog(connection)
                        if (epoch != generation) return@launch
                        val projects = catalog.projects.toMutableList()
                        catalog.profiles.forEach { profile ->
                            if (projects.none { it.name == profile.projectName }) projects.add(AiProject(profile.projectName, ""))
                        }
                        mutable.update { it.copy(
                            projects = projects.sortedBy { project -> project.name.lowercase() },
                            profiles = catalog.profiles, terminals = catalog.terminals, loaded = true,
                        ) }
                        return@launch
                    } catch (e: CancellationException) { throw e }
                    catch (e: Exception) {
                        if (epoch != generation) return@launch
                        if (!e.isRetryableConnectionFailure()) {
                            mutable.update { it.copy(error = e.userMessage()) }
                            return@launch
                        }
                        delay(reconnectDelay(retries))
                        retries = (retries + 1).coerceAtMost(4)
                    }
                }
            } finally {
                if (epoch == generation) mutable.update { it.copy(loading = false) }
            }
        }
    }

    fun launch(profile: ServerProfile) {
        if (!profile.canLaunch || actionJob?.isActive == true) return
        val connection = mutable.value.connection ?: return
        val epoch = generation
        mutable.update { it.copy(launchingId = profile.id, error = null) }
        actionJob = viewModelScope.launch {
            try {
                val terminal = repository.start(connection, profile.id)
                if (epoch != generation) return@launch
                mutable.update { it.copy(terminals = it.terminals.filterNot { item -> item.id == terminal.id } + terminal) }
                open(terminal)
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                if (epoch == generation) {
                    val message = if (e.isConnectionFailure())
                        "未收到启动结果，命令可能已经执行。请刷新列表，查看已打开的终端后再决定是否重新执行。"
                    else e.userMessage()
                    mutable.update { it.copy(error = message) }
                    refreshCatalog(clearError = false)
                }
            } finally {
                if (epoch == generation) mutable.update { it.copy(launchingId = null) }
            }
        }
    }

    /**
     * 简版「开始对话」：按所选 Agent / 供应商 / 模型在服务端开一个真实终端并注入启动命令。
     * 创建成功只返回终端本身；转录与 Agent 绑定由服务端发现链补齐，调用方按 terminalId
     * 等待 `/api/terminal-agents` 出现后进入接力页（不在这里假设立即可见）。
     */
    fun launchAgent(
        agent: String, providerId: String, modelId: String, projectPath: String, projectName: String,
        onLaunched: (ServerTerminal) -> Unit,
    ) {
        val connection = mutable.value.connection ?: run {
            mutable.update { it.copy(agentLaunchError = "正在同步账号，请稍后再试") }
            return
        }
        if (actionJob?.isActive == true || mutable.value.launchingAgent) return
        val epoch = generation
        mutable.update { it.copy(launchingAgent = true, agentLaunchError = null) }
        actionJob = viewModelScope.launch {
            try {
                val runtime = repository.runtimeInfo(connection)
                val command = AgentLaunchCommand.build(agent, providerId, modelId, runtime.agentCommands.of(agent))
                val terminal = repository.startAgent(connection, command, projectPath, projectName)
                if (epoch != generation) return@launch
                mutable.update { state ->
                    state.copy(terminals = state.terminals.filterNot { item -> item.id == terminal.id } + terminal)
                }
                onLaunched(terminal)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                if (epoch == generation) {
                    // POST 不自动重试：连接中断时命令可能已经在服务端执行，提示用户先刷新确认。
                    val message = if (e.isConnectionFailure())
                        "未收到启动结果，Agent 可能已经在服务端启动。请刷新最近会话后再试，避免重复开终端。"
                    else e.userMessage()
                    mutable.update { it.copy(agentLaunchError = message) }
                }
            } finally {
                if (epoch == generation) mutable.update { it.copy(launchingAgent = false) }
            }
        }
    }

    fun clearAgentLaunchError() {
        mutable.update { it.copy(agentLaunchError = null) }
    }

    /** Agent 启动比终端创建慢：超时后停止轮询并给出可重试提示，不改动已创建的终端。 */
    fun reportAgentLaunchTimeout() {
        mutable.update {
            it.copy(agentLaunchError = "终端已创建，但 Agent 暂未出现在会话列表。稍后刷新「最近会话」，或在终端页签查看启动过程。")
        }
    }

    fun open(terminal: ServerTerminal) {
        if (terminal.owner != "web") return
        openView(terminal)
    }

    /**
     * 终端 Agent 会话接力的查看入口：Agent 列表来自 `/api/terminal-agents`，
     * 已按调用者可见性过滤，因此这里不再按 owner 限制；普通「打开终端」仍走 [open]。
     */
    fun openView(terminal: ServerTerminal) {
        if (mutable.value.selected?.id == terminal.id) return
        disconnect()
        clearFrames()
        renderer = null
        visible = false
        attempts = 0
        mutable.update { it.copy(
            selected = terminal, dialogOpen = false, connected = false, status = "等待连接",
            terminalError = null, ended = false, closing = false, renderingError = null, rendererReady = false,
        ) }
    }

    /** 页面返回只取消查看连接；PTY 与命令继续留在服务端。返回后刷新已打开终端，去掉已经结束的条目。 */
    fun leaveTerminal() {
        visible = false
        disconnect()
        renderer = null
        mutable.update { it.copy(selected = null, connected = false) }
        refreshCatalog(clearError = false)
    }

    fun setVisible(value: Boolean) {
        visible = value
        if (value) {
            // 先建立原生日志连接；网页渲染器的加载与布局不能阻塞输出订阅。
            if (socket == null && !mutable.value.ended) connect()
        } else {
            disconnect()
            mutable.update { it.copy(connected = false, status = if (it.ended) it.status else "已暂停查看") }
        }
    }

    fun attachRenderer(render: (JsonObject) -> Unit) {
        renderer = render
        mutable.update { it.copy(renderingError = null, rendererReady = true) }
        render(replayMessage())
    }

    fun detachRenderer() {
        renderer = null
        mutable.update { it.copy(rendererReady = false) }
    }

    fun renderingFailed() {
        renderer = null
        mutable.update { it.copy(rendererReady = false, renderingError = "终端画面暂不可用，已显示文本日志。") }
    }

    fun resize(newCols: Int, newRows: Int) {
        cols = newCols.coerceIn(1, 500)
        rows = newRows.coerceIn(1, 500)
        socket?.send(jsonBody { put("type", "resize"); put("cols", cols); put("rows", rows) }.toString())
    }

    fun input(text: String) {
        if (text.isEmpty() || !mutable.value.connected || mutable.value.ended) return
        val sent = socket?.send(jsonBody { put("type", "input"); put("data", text) }.toString()) == true
        if (!sent) connectionLost(null)
    }

    fun reconnect() {
        if (mutable.value.ended) return
        attempts = 0
        connect()
    }

    /** 服务恢复后只查找原终端，不创建新终端，不重发启动命令。 */
    fun refreshService() {
        val connection = mutable.value.connection ?: return
        val selected = mutable.value.selected ?: return
        if (actionJob?.isActive == true) return
        val epoch = generation
        actionJob = viewModelScope.launch {
            try {
                val allTerminals = repository.allTerminals(connection)
                if (epoch != generation || mutable.value.selected?.id != selected.id) return@launch
                val exists = allTerminals.any { it.id == selected.id }
                val webTerminals = allTerminals.filter { it.owner == "web" }
                mutable.update { it.copy(
                    terminals = webTerminals, ended = !exists,
                    status = if (exists) "等待连接" else "原终端已不存在",
                    terminalError = if (exists) null else "服务已恢复，原终端已结束或因服务重启被移除。升级结果请查看服务或脚本日志。",
                ) }
                if (exists) reconnect()
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                if (epoch == generation) mutable.update { it.copy(terminalError = e.userMessage()) }
            }
        }
    }

    fun closeTerminal() {
        val connection = mutable.value.connection ?: return
        val selected = mutable.value.selected ?: return
        if (actionJob?.isActive == true) return
        val epoch = generation
        mutable.update { it.copy(closing = true) }
        actionJob = viewModelScope.launch {
            try {
                try { repository.close(connection, selected.id) }
                catch (e: ApiException) { if (e.code != 404) throw e }
                if (epoch != generation || mutable.value.selected?.id != selected.id) return@launch
                disconnect()
                visible = false
                renderer = null
                // 终端已不存在，直接退回列表页；留在页面上只会看到一片已结束的画面。
                mutable.update { it.copy(
                    selected = null, connected = false, ended = false, status = "等待连接",
                    terminalError = null,
                    terminals = it.terminals.filterNot { terminal -> terminal.id == selected.id },
                ) }
                refreshCatalog(clearError = false)
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                if (epoch == generation) mutable.update { it.copy(terminalError = e.userMessage()) }
            } finally {
                if (epoch == generation) mutable.update { it.copy(closing = false) }
            }
        }
    }

    private fun disconnect() {
        streamGeneration++
        retryJob?.cancel()
        retryJob = null
        socket?.cancel()
        socket = null
    }

    private fun connect() {
        val connection = mutable.value.connection ?: return
        val terminal = mutable.value.selected ?: return
        if (!visible || mutable.value.ended) return
        disconnect()
        val epoch = streamGeneration
        mutable.update { it.copy(connected = false, status = "正在连接", terminalError = null) }
        socket = repository.connect(connection, terminal.id, object : WebSocketListener() {
            private fun dispatch(action: () -> Unit) {
                viewModelScope.launch {
                    if (epoch == streamGeneration && mutable.value.selected?.id == terminal.id) action()
                }
            }
            override fun onOpen(webSocket: WebSocket, response: Response) = dispatch {
                mutable.update { it.copy(connected = true, status = "终端已连接", terminalError = null) }
                webSocket.send(jsonBody { put("type", "resize"); put("cols", cols); put("rows", rows) }.toString())
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                // 在 OkHttp 顺序回调线程完成 JSON 与 replay 解码（保序 FIFO 且不阻塞主线程），再切回主线程更新状态。
                val parsed = runCatching {
                    val obj = ApiJson.parseToJsonElement(text).asObject()
                    val replay = if (obj.text("type") == "replay") {
                        ApiJson.decodeFromJsonElement<List<ServerTerminalFrame>>(
                            obj["frames"] ?: JsonArray(emptyList()),
                        )
                    } else null
                    obj to replay
                }.getOrNull()
                dispatch {
                    if (parsed == null) {
                        mutable.update { it.copy(terminalError = "终端消息格式不正确，请更新服务端") }
                    } else {
                        receive(parsed.first, parsed.second)
                    }
                }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val code = response?.code
                response?.close()
                dispatch { connectionLost(code) }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, reason) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = dispatch { connectionLost(null) }
        })
    }

    private fun connectionLost(code: Int?) {
        // 使该连接随后到达的 onClosed 等回调失效，避免同时排入多个重连任务。
        disconnect()
        if (mutable.value.ended) return
        val terminalMissing = code == 404
        val forbidden = code == 401 || code == 403
        val message = when (code) {
            401 -> "登录已过期，请返回账号页面重新登录"
            403 -> "没有查看此终端的权限"
            404 -> "原终端已结束或因服务重启被移除。可刷新服务状态，查看更新后的服务。"
            else -> null
        }
        val status = when {
            terminalMissing -> "原终端已不存在"
            forbidden -> "连接已中断"
            else -> "正在重新连接"
        }
        mutable.update { it.copy(
            connected = false, ended = terminalMissing, status = status, terminalError = message,
        ) }
        if (forbidden || terminalMissing || !visible) return
        val delayMillis = reconnectDelay(attempts)
        attempts = (attempts + 1).coerceAtMost(4)
        retryJob = viewModelScope.launch {
            delay(delayMillis)
            retryJob = null
            connect()
        }
    }

    private fun receive(message: JsonObject, decodedReplay: List<ServerTerminalFrame>? = null) {
        when (message.text("type")) {
            "viewport" -> {
                // 只记录输出网格（供 replay 帧按原网格回放），不转发渲染器：
                // 远端（PC）的尺寸不是手机屏幕的尺寸，手机端始终按本地容器测量。
                outputCols = message.number("cols")?.toInt()?.coerceIn(1, 500) ?: cols
                outputRows = message.number("rows")?.toInt()?.coerceIn(1, 500) ?: rows
            }
            "replay" -> {
                attempts = 0
                val replay = decodedReplay ?: ApiJson.decodeFromJsonElement<List<ServerTerminalFrame>>(
                    message["frames"] ?: JsonArray(emptyList()),
                )
                clearFrames()
                replay.forEach(::appendFrame)
                renderer?.invoke(replayMessage())
            }
            "output" -> {
                attempts = 0
                val data = message.text("data")
                appendFrame(ServerTerminalFrame(data, outputCols, outputRows))
                renderer?.invoke(message)
            }
            "error" -> mutable.update { it.copy(terminalError = message.text("message", fallback = "终端操作失败")) }
            "exited" -> {
                disconnect()
                mutable.update { it.copy(connected = false, ended = true, status = "终端已结束") }
            }
        }
    }

    private fun clearFrames() {
        frames.clear()
        bufferedCharacters = 0
        logJob?.cancel()
        logJob = null
        outputLog.clear()
        mutable.update { it.copy(outputLog = "") }
    }
    private fun appendFrame(frame: ServerTerminalFrame) {
        if (frame.data.isEmpty()) return
        outputLog.append(frame.data)
        // 高频输出合并发布，避免每个 PTY 分片都触发整个 Compose 页面重绘。
        if (logJob?.isActive != true) logJob = viewModelScope.launch {
            delay(100)
            mutable.update { it.copy(outputLog = outputLog.snapshot()) }
        }
        val bounded = frame.copy(data = frame.data.takeLast(MAX_BUFFER_CHARACTERS))
        frames.addLast(bounded)
        bufferedCharacters += bounded.data.length
        while (frames.size > 1000 || bufferedCharacters > MAX_BUFFER_CHARACTERS) {
            bufferedCharacters -= frames.removeFirst().data.length
        }
    }
    private fun replayMessage() = jsonBody {
        put("type", "replay")
        put("frames", ApiJson.encodeToJsonElement(frames.toList()))
    }

    private fun reconnectDelay(attempt: Int): Long = 1000L shl attempt.coerceIn(0, 4)

    private fun Throwable.isRetryableConnectionFailure(): Boolean = isConnectionFailure() ||
        this is ApiException && (code == 408 || code == 429 || code in 500..599)

    override fun onCleared() { disconnect(); renderer = null }
    private companion object { const val MAX_BUFFER_CHARACTERS = 2 * 1024 * 1024 }
}
