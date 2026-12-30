package com.terminalbuddy.android

import android.app.Application
import android.net.Uri
import android.os.SystemClock
import android.provider.OpenableColumns
import android.util.Base64
import androidx.lifecycle.viewModelScope
import com.terminalbuddy.android.data.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.selects.select
import kotlinx.serialization.json.*
import kotlinx.serialization.encodeToString
import java.util.UUID

internal fun AiViewModel.draftImpl(text: String) {
    mutable.value.selected?.id?.let { drafts[it] = text }
    mutable.update { current ->
        // 草稿改到不再是原来的行首 @agent 时，自然恢复自动接力判断。
        val keepTextOnly = current.handoffTextOnly && parseLineStartHandoff(text)?.let { next ->
            next.agent == parseLineStartHandoff(current.draft)?.agent
        } == true
        current.copy(draft = text, handoffTextOnly = keepTextOnly,
            agentSelections = reconcileAgentSelections(text, current.agentSelections).also { next -> current.selected?.id?.let { agentSelectionDrafts[it] = next } })
    }
}

/** 从系统相册 / 文件选择器添加图片：读取为 base64 并生成即时预览。 */
internal fun AiViewModel.addImagesImpl(uris: List<Uri>) {
    if (uris.isEmpty()) return
    val epoch = generation
    val sessionId = mutable.value.selected?.id
    val room = (AiViewModel.MAX_ATTACHMENTS - mutable.value.attachments.size).coerceAtLeast(0)
    if (room == 0) {
        mutable.update { it.copy(error = "一次最多发送 ${AiViewModel.MAX_ATTACHMENTS} 张图片") }
        return
    }
    if (uris.size > room) mutable.update { it.copy(error = "一次最多发送 ${AiViewModel.MAX_ATTACHMENTS} 张图片") }
    val selected = uris.take(room)
    viewModelScope.launch {
        val images = withContext(Dispatchers.IO) {
            selected.mapNotNull { uri -> runCatching { readDraftImage(uri) }.getOrNull() }
        }
        if (epoch != generation || mutable.value.selected?.id != sessionId) return@launch
        if (images.isEmpty()) {
            mutable.update { it.copy(error = "图片读取失败，请选择 10MB 以内的 PNG / JPEG / GIF / WebP 图片") }
            return@launch
        }
        mutable.update { current ->
            current.copy(attachments = (current.attachments + images).take(AiViewModel.MAX_ATTACHMENTS))
        }
    }
}

internal fun AiViewModel.removeAttachmentImpl(id: String) {
    mutable.update { it.copy(attachments = it.attachments.filterNot { image -> image.id == id }) }
}

internal fun AiViewModel.readDraftImage(uri: Uri): AiDraftImage {
    val resolver = getApplication<Application>().contentResolver
    val mediaType = resolver.getType(uri)?.lowercase()
        ?.takeIf { it.startsWith("image/") }
        ?: throw IllegalArgumentException("仅支持图片文件")
    val bytes = resolver.openInputStream(uri)?.use { stream ->
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        var total = 0
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            total += read
            if (total > AiViewModel.MAX_ATTACHMENT_BYTES) throw IllegalArgumentException("图片超过 10MB")
            out.write(buffer, 0, read)
        }
        out.toByteArray()
    } ?: throw IllegalArgumentException("无法读取图片")
    if (bytes.isEmpty()) throw IllegalArgumentException("无法读取图片")
    val data = Base64.encodeToString(bytes, Base64.NO_WRAP)
    val name = runCatching {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }.getOrNull() ?: "图片"
    return AiDraftImage(UUID.randomUUID().toString(), data, mediaType, name)
}

/** 服务端图片预览地址：本地 data: URL 直接返回，落盘附件走带 JWT 的只读文件接口。 */
internal fun AiViewModel.imageUrlImpl(path: String): String =
    if (path.startsWith("data:")) path
    else ServerAddress.endpoint(store.server, listOf("desktop", "file"), mapOf("path" to path, "token" to store.token)).toString()

/**
 * `/` 补全候选：优先使用会话自身的 `system/init` 清单；
 * 新建会话尚未启动 CLI 时回退到同一 Agent 最近一次拿到的缓存。
 */
internal fun AiViewModel.slashItemsImpl(draft: String): List<AiSlashItem> {
    val state = mutable.value
    val session = state.selected ?: return emptyList()
    val provider = session.provider.ifBlank { return emptyList() }
    val sameProviderSessions = state.sessions
        .filter { it.provider.equals(provider, ignoreCase = true) && it.slashCatalog != null }
    val siblingCatalog = (
        sameProviderSessions.firstOrNull { session.projectPath.isNotBlank() && it.projectPath == session.projectPath }
            ?: sameProviderSessions.firstOrNull()
        )?.slashCatalog
    val fallback = state.slashCatalogFallback
        ?.takeIf { slashFallback?.first.equals(provider, ignoreCase = true) }
        ?: siblingCatalog
        ?: cachedSlashCatalog(provider)
    val merged = mergeSlashCatalogs(
        mergeSlashCatalogs(session.slashCatalog, fallback),
        defaultSlashCatalogForProvider(provider),
    )
    return slashCompletions(merged, draft)
}

/** 按 Agent 记住解析结果，避免每敲一个字符都重新读偏好并反序列化清单。 */
internal fun AiViewModel.cachedSlashCatalog(agent: String): AiSlashCatalog? {
    slashFallback?.let { (cachedAgent, catalog) -> if (cachedAgent == agent) return catalog }
    val catalog = repository.cachedSlashCatalog(agent)
    slashFallback = agent to catalog
    return catalog
}

internal fun AiViewModel.refreshSlashCatalog(agent: String, projectDir: String?) {
    val local = cachedSlashCatalog(agent)
    mutable.update { it.copy(slashCatalogFallback = local) }
    val key = "$agent|${projectDir.orEmpty()}"
    if (slashCatalogFetchedKey == key) return
    slashCatalogFetchedKey = key
    slashCatalogJob?.cancel()
    slashCatalogJob = viewModelScope.launch {
        val remote = repository.fetchServerSlashCatalog(agent, projectDir) ?: return@launch
        slashFallback = agent to remote
        mutable.update { current ->
            if (current.selected?.provider.equals(agent, ignoreCase = true)) {
                current.copy(slashCatalogFallback = remote)
            } else current
        }
    }
}

/** 退出或切换会话时，尚未确认的消息回到草稿，仍可复用原请求标识重试。 */
internal fun AiViewModel.cancelSend() {
    sendJob?.cancel()
    sendJob = null
    clearOutgoing(restoreDraft = true)
}

/** 发送确认后按 requestId 替换本地占位，避免等待完整历史回包。 */
internal fun AiViewModel.confirmedUserMessage(sessionId: String, requestId: String, result: AiSendResult?) {
    val message = outgoing?.takeIf { it.sessionId == sessionId && it.requestId == requestId } ?: return
    outgoing = null
    message.accepted.complete(Unit)
    val receipt = result?.takeIf { it.revision >= controlRevisionFor(sessionId) }
    receipt?.let { controlRevision = sessionId to it.revision }
    mutable.update { current ->
        val selected = current.selected
        if (selected == null || selected.id != sessionId) current
        else current.copy(selected = selected.copy(
            status = receipt?.takeIf { it.revision >= selected.revision }?.status ?: selected.status,
            messages = selected.messages.map { item ->
                if (item.id == message.message.id) item.copy(id = requestId) else item
            },
            pendingInputs = selected.pendingInputs.map { item ->
                if (item.requestId == message.message.id) item.copy(requestId = requestId) else item
            },
        ))
    }
}

internal fun AiViewModel.clearOutgoing(restoreDraft: Boolean) {
    val message = outgoing ?: return
    outgoing = null
    val restoreOriginal = restoreDraft && drafts[message.sessionId].orEmpty().isEmpty()
    if (restoreOriginal) agentSelectionDrafts[message.sessionId] = message.agentSelections
    val restored = drafts[message.sessionId].orEmpty().let { draft ->
        if (restoreDraft && draft.isEmpty()) message.draft else draft
    }
    drafts[message.sessionId] = restored
    mutable.update { current ->
        val selected = current.selected
        if (selected == null || selected.id != message.sessionId) current
        else current.copy(
            selected = selected.copy(
                messages = selected.messages.filterNot { it.id == message.message.id },
                pendingInputs = selected.pendingInputs.filterNot { it.requestId == message.message.id },
            ),
            draft = restored,
            // 失败/取消时把待发送图片放回输入框上方；成功确认时当前列表已为空。
            attachments = if (restoreDraft && current.attachments.isEmpty()) message.attachments else current.attachments,
            agentSelections = if (restoreOriginal) message.agentSelections else current.agentSelections,
        )
    }
}

internal fun AiViewModel.sendImpl() {
    val ui = mutable.value
    val session = ui.selected ?: return
    val (handoffBody, handoffTarget) = resolveHandoffForSend(ui.draft, ui.handoffTextOnly)
    val targetHandoff = handoffTarget?.let { target ->
        val selection = ui.agentSelections.find { it.agent == target.agent && it.model.orEmpty() == target.model.orEmpty() }
        target.copy(providerId = selection?.providerId, useDefaultSelection = selection != null)
    }
    val selections = try { if (targetHandoff == null) agentSelectionsForSend(ui.draft, ui.agentSelections, ui.handoffTextOnly) else emptyList() }
        catch (e: IllegalArgumentException) { failure(ApiException(400, e.message ?: "派发配置无效")); return }
    val rawText = handoffBody.trim()
    val replyTarget = ui.replyTo
    val attachments = ui.attachments
    if ((rawText.isEmpty() && attachments.isEmpty()) || !session.canSend || ui.sending || ui.loadingSession || sendJob?.isActive == true) return
    val text = if (replyTarget != null) {
        if (rawText.isNotEmpty()) "> ${replyTarget.preview}\n\n$rawText" else "> ${replyTarget.preview}"
    } else rawText
    val launch = session.takeIf { pending?.id == it.id }
    // 文本 + 图片 + 接力目标共同构成幂等键：只改图片或目标引擎时不能复用旧的 requestId。
    val signature = text + "\u0000" + attachments.joinToString("\u0000") { it.id } +
        "\u0000" + (targetHandoff?.let { "${it.agent}:${it.providerId.orEmpty()}:${it.model.orEmpty()}:${it.useDefaultSelection}" } ?: "") + "\u0000" + Json.encodeToString(selections)
    val request = requests[session.id]?.takeIf { it.first == signature }
        ?: (signature to UUID.randomUUID().toString()).also { requests[session.id] = it }
    val message = AiViewModel.OutgoingMessage(
        session.id,
        AiMessage(
            "local-${request.second}", "user", text, System.currentTimeMillis(),
            // 本地占位用 dataUrl 直接预览；服务端确认后会被落盘路径替换。
            images = attachments.map { AiChatImage(it.dataUrl, it.mediaType, it.name) },
        ),
        ui.draft,
        queued = session.running || session.pendingInputs.isNotEmpty(),
        attachments = attachments,
        agentSelections = ui.agentSelections,
    )
    outgoing = message
    drafts[session.id] = ""
    agentSelectionDrafts.remove(session.id)
    // 任务未结束时只在下方队列显示，发送确认后即可继续添加下一条。
    mutable.update {
        it.copy(selected = message.display(session), draft = "", attachments = emptyList(), replyTo = null, sending = true, error = null, handoffTextOnly = false, agentSelections = emptyList())
    }
    val notificationAccountId = repository.accounts.activeId
    notificationAccountId?.let { taskNotifications.expectTask(it, session) }
    // 首发送可能先以 local-* 临时 ID 登记通知基线，创建成功后再替换为真实 ID；
    // 失败路径必须清理对应条目，否则「运行中」通知会滞留到 2 分钟兜底。
    var notificationSessionId = session.id
    val epoch = generation
    sendJob = viewModelScope.launch {
        try {
            val target = if (launch == null) session else repository.createDraft(launch).also { created ->
                if (pending?.id == session.id) pending = null
                if (epoch == generation && mutable.value.selected?.id == session.id) {
                    if (visible) markViewed(created.id, created.revision)
                    notificationAccountId?.let { taskNotifications.replaceExpectedTask(it, session.id, created) }
                    notificationSessionId = created.id
                    outgoing = outgoing?.copy(sessionId = created.id)
                    mutable.update { current ->
                        current.copy(selected = current.selected?.let { selected ->
                            selected.copy(
                                id = created.id,
                                revision = maxOf(selected.revision, created.revision),
                                updatedAt = maxOf(selected.updatedAt, created.updatedAt),
                            )
                        })
                    }
                    drafts[created.id] = drafts.remove(session.id).orEmpty()
                    agentSelectionDrafts.remove(session.id)?.let { agentSelectionDrafts[created.id] = it }
                    requests.remove(session.id)
                    requests[created.id] = request
                    // 新建会话在服务端落盘后立即登记到「已打开」。
                    rememberOpened(created.id)
                }
            }
            if (epoch != generation || mutable.value.selected?.id != target.id) return@launch
            // 真实会话 ID 就绪后启动实时订阅和轮询，首次发送也能持续接收回复。
            repository.accounts.activeId?.let { taskNotifications.expectTask(it, target) }
            startRealtime()
            // 实时确认比 HTTP 回包先到时，立即完成发送并取消多余下载。
            val result = withTimeout(60_000) {
                coroutineScope {
                    val submission = async {
                        repository.send(
                            target.id, text, request.second, ui.sendSteer && targetHandoff == null,
                            attachments.map { AiSendImage(it.data, it.mediaType, it.name) },
                            targetHandoff = targetHandoff,
                            agentSelections = selections,
                        )
                    }
                    try {
                        select<AiSendResult?> {
                            message.accepted.onAwait { null }
                            submission.onAwait { it }
                        }
                    } finally {
                        submission.cancel()
                    }
                }
            }
            if (epoch != generation || mutable.value.selected?.id != target.id) return@launch
            requests.remove(target.id)
            confirmedUserMessage(target.id, request.second, result)
            // 确认只证明消息已接纳，不能推进正文版本，否则补拉会误以为正文已经同步。
        } catch (e: TimeoutCancellationException) {
            if (epoch == generation && !message.accepted.isCompleted) {
                clearOutgoing(restoreDraft = true)
                notificationAccountId?.let { taskNotifications.forgetSession(it, notificationSessionId) }
                failure(ApiException(408, "发送确认超时，消息可能已送达；可重试，系统会按请求标识去重"))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation && !message.accepted.isCompleted) {
                clearOutgoing(restoreDraft = true)
                // 发送失败时撤掉刚登记的「运行中」通知基线。
                notificationAccountId?.let { taskNotifications.forgetSession(it, notificationSessionId) }
                failure(e)
            }
        } finally {
            if (epoch == generation) mutable.update { it.copy(sending = false) }
        }
    }
}

/** 插话排队消息：服务端把该消息直接交给运行中的 CLI 进程，不中断当前任务。 */
internal fun AiViewModel.sendQueuedNowImpl(requestId: String) {
    action { receiveMetadata(repository.flush(it.id, requestId)) }
}

/** 队列因上一轮失败暂停时，点击「继续执行」恢复队首出队。 */
internal fun AiViewModel.resumePausedQueueImpl() {
    action { receiveMetadata(repository.flush(it.id, null)) }
}

/** 将全部排队消息合并为一条立即发送。 */
internal fun AiViewModel.flushAllQueuedImpl() {
    action { receiveMetadata(repository.flushAll(it.id)) }
}

internal fun AiViewModel.setReplyToImpl(id: String, text: String, imageCount: Int) {
    val firstLine = text.lineSequence().firstOrNull { it.isNotBlank() }?.trim().orEmpty()
    val preview = firstLine.take(120).ifBlank { if (imageCount > 0) "[$imageCount 张图片]" else "" }
    if (preview.isEmpty()) return
    mutable.update { it.copy(replyTo = AiReplyTarget(id, preview)) }
}

internal fun AiViewModel.clearReplyToImpl() {
    mutable.update { it.copy(replyTo = null) }
}

internal fun AiViewModel.deleteQueuedMessageImpl(requestId: String) {
    // 当前发送就绪后可删除；占位 ID 只存在于本地，提交时会被服务端拒绝，因此直接忽略。
    if (requestId.startsWith("local-")) return
    action { receiveMetadata(repository.deletePendingInput(it.id, requestId)) }
}

/** 发送方式是全局设置，立即生效并持久化，不影响服务端已排队的消息。 */
internal fun AiViewModel.setSendSteerImpl(value: Boolean) {
    repository.sendSteer = value
    mutable.update { it.copy(sendSteer = value) }
}

/** 强制结束：入口在「对话操作」中，二次确认后调用。成功后立即采用服务端已落盘的终止快照。 */
internal fun AiViewModel.forceStopImpl() {
    val session = mutable.value.selected ?: return
    if (actionJob?.isActive == true) return
    val epoch = generation
    mutable.update { it.copy(working = true, error = null) }
    actionJob = viewModelScope.launch {
        try {
            // 强制结束本身是服务端毫秒级操作；AI 客户端默认不设超时，
            // 代理切换或半开连接会让按钮永久卡在「处理中」，这里显式限时。
            val snapshot = withTimeoutOrNull(AiViewModel.FORCE_STOP_TIMEOUT_MS) { repository.forceStop(session.id) }
            if (snapshot == null) {
                if (epoch == generation) {
                    mutable.update { it.copy(error = "强制结束请求超时，请检查网络后重试") }
                    // 超时后用普通超时的客户端补拉一次，确认是否其实已成功。
                    withTimeoutOrNull(3_000) { repository.session(session.id) }?.let(::receive)
                }
            } else if (epoch == generation) {
                receiveMetadata(snapshot)
                // 终止结果不是执行故障：清掉任何旧错误，只保留状态文案。
                mutable.update {
                    if (it.selected?.id == snapshot.id) it.copy(error = null) else it
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) failure(e)
        } finally {
            if (epoch == generation) mutable.update { it.copy(working = false) }
        }
    }
}

internal fun AiViewModel.stopImpl() {
    val session = mutable.value.selected ?: return
    if (actionJob?.isActive == true || session.status == "stopping") return
    val epoch = generation
    // 点击即反馈，不等网络返回；失败时恢复原状态并展示原因。
    mutable.update { it.copy(working = true, error = null, selected = it.selected?.copy(status = "stopping")) }
    actionJob = viewModelScope.launch {
        try {
            val snapshot = repository.stop(session.id)
            if (epoch == generation && snapshot != null) receiveMetadata(snapshot)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) {
                mutable.update { it.copy(selected = it.selected?.takeIf { item -> item.id == session.id && item.status == "stopping" && item.revision <= session.revision }
                        ?.copy(status = session.status) ?: it.selected) }
                failure(e)
            }
        } finally {
            if (epoch == generation) mutable.update { it.copy(working = false) }
        }
    }
}

/** 点击后立即收起卡片；旧快照不能让已提交的请求重新出现，提交失败时恢复。 */
internal fun AiViewModel.answerImpl(
    approval: AiApproval,
    decision: String,
    answers: JsonObject = JsonObject(emptyMap()),
    feedback: String? = null,
    modeOverride: String? = null,
) {
    val session = mutable.value.selected ?: return
    if (actionJob?.isActive == true || approval.id in mutable.value.answeringApprovalIds) return
    if (session.approvals.none { it.id == approval.id }) return
    val epoch = generation
    mutable.update { it.copy(working = true, error = null, answeringApprovalIds = it.answeringApprovalIds + approval.id) }
    actionJob = viewModelScope.launch {
        var submitted = false
        try {
            repository.answer(session.id, approval, decision, answers, feedback, modeOverride)
            submitted = true
            if (epoch == generation) withTimeoutOrNull(3_000) { repository.session(session.id) }?.let(::receive)
        } catch (e: CancellationException) {
            if (epoch == generation && !submitted) mutable.update {
                it.copy(answeringApprovalIds = it.answeringApprovalIds - approval.id)
            }
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) {
                if (!submitted) mutable.update { it.copy(answeringApprovalIds = it.answeringApprovalIds - approval.id) }
                failure(e)
            }
        } finally {
            if (epoch == generation) mutable.update { it.copy(working = false) }
        }
    }
}

internal fun AiViewModel.deleteImpl(session: AiSession) {
    if (pending?.id == session.id) {
        drafts.remove(session.id); agentSelectionDrafts.remove(session.id); requests.remove(session.id)
        closeSession()
        return
    }
    if (actionJob?.isActive == true) return
    val epoch = generation
    actionJob = viewModelScope.launch {
        mutable.update { it.copy(working = true, error = null) }
        try {
            repository.delete(session.id)
            if (epoch == generation) {
                if (mutable.value.selected?.id == session.id) closeSession()
                mutable.update {
                    it.copy(
                        sessions = it.sessions.filterNot { item -> item.id == session.id },
                        openedSessionIds = it.openedSessionIds - session.id, working = false,
                    )
                }
                drafts.remove(session.id); agentSelectionDrafts.remove(session.id); requests.remove(session.id)
                forgetSession(session.id)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) {
                mutable.update { it.copy(working = false) }
                failure(e)
            }
        }
    }
}

/** 批量清理未运行对话，逐条同步成功结果，失败项保留供重试。 */
internal fun AiViewModel.deleteAllImpl() {
    if (actionJob?.isActive == true || mutable.value.working) return
    val sessions = mutable.value.sessions.filterNot { it.running }
    if (sessions.isEmpty()) return
    refreshJob?.cancel(); refreshJob = null
    val epoch = generation
    actionJob = viewModelScope.launch {
        mutable.update { it.copy(working = true, deletingAll = true, loading = false, error = null) }
        var deleted = 0
        var firstError: Throwable? = null
        try {
            for (session in sessions) {
                if (epoch != generation) return@launch
                try {
                    repository.delete(session.id)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Throwable) {
                    if (epoch != generation) return@launch
                    if (firstError == null) firstError = e
                    if (e.isConnectionFailure() || (e is ApiException && e.code == 401)) {
                        firstError = e
                        break
                    }
                    continue
                }
                if (epoch != generation) return@launch
                mutable.update {
                    it.copy(
                        sessions = it.sessions.filterNot { item -> item.id == session.id },
                        openedSessionIds = it.openedSessionIds - session.id,
                    )
                }
                drafts.remove(session.id); agentSelectionDrafts.remove(session.id); requests.remove(session.id)
                forgetSession(session.id)
                deleted++
            }
        } finally {
            if (epoch == generation) mutable.update { it.copy(working = false, deletingAll = false) }
        }
        if (epoch != generation) return@launch
        firstError?.let { error ->
            failure(error)
            if (epoch == generation) mutable.update {
                it.copy(error = "已删除 $deleted 段对话，仍有 ${sessions.size - deleted} 段未删除：${error.userMessage()}")
            }
        }
    }
}

/** 队列操作采用状态回执，正文交给实时流补齐，不在动作结束后等待整段历史。 */
internal fun AiViewModel.action(block: suspend (AiSession) -> Unit) {
    val session = mutable.value.selected ?: return
    if (actionJob?.isActive == true) return
    val epoch = generation
    actionJob = viewModelScope.launch {
        mutable.update { it.copy(working = true, error = null) }
        try {
            block(session)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (epoch == generation) failure(e)
        } finally {
            if (epoch == generation) mutable.update { it.copy(working = false) }
        }
    }
}

/** 控制回执只更新状态与队列，保留正文和正文版本，后续实时帧仍能补齐内容。 */

internal fun AiViewModel.togglePlanModeImpl() = action { session ->
    if (updatePendingConfig(session) { it.copy(planMode = !it.planMode) }) return@action
    val updated = repository.setPlanMode(session.id, !session.planMode)
    receive(updated)
}

/** 同引擎切换供应商 / 模型：运行中也接受，服务端在下一条消息时以新配置续接。 */
internal fun AiViewModel.switchSessionModelImpl(providerId: String, model: String) = action { session ->
    if (updatePendingConfig(session) { localModelSelection(it, it.provider, providerId, model) }) return@action
    receive(repository.switchModel(session.id, providerId, model))
}

/** ACP 配置项（Antigravity 模型）与思考等级共用的热切换。 */
internal fun AiViewModel.setSessionConfigOptionImpl(configId: String, value: String) = action { session ->
    if (updatePendingConfig(session) { it.withDraftConfigOption(configId, value) }) return@action
    receive(repository.setConfigOption(session.id, configId, value))
}

/** 跨引擎交接：成功后刷新新引擎的斜杠命令清单。 */
internal fun AiViewModel.handoffSessionImpl(agent: String, providerId: String, model: String) = action { session ->
    if (updatePendingConfig(session) { localModelSelection(it, agent, providerId, model) }) {
        refreshSlashCatalog(agent, session.projectPath.ifBlank { null })
        return@action
    }
    val updated = repository.handoff(session.id, agent, providerId, model)
    receive(updated)
    refreshSlashCatalog(updated.provider, updated.projectPath.ifBlank { null })
}

internal fun AiViewModel.runSessionCommandImpl(command: String) = action { session ->
    val updated = repository.runCommand(session.id, command)
    receive(updated)
}

internal fun AiViewModel.rewindToImpl(messageId: String, restorePrompt: String, revertFiles: Boolean) = action { session ->
    val updated = repository.rewind(session.id, messageId, revertFiles)
    receive(updated)
    if (restorePrompt.isNotBlank()) {
        drafts[session.id] = restorePrompt
        mutable.update { it.copy(draft = restorePrompt) }
    }
}

internal fun AiViewModel.forkFromImpl(messageId: String) = action { session ->
    val forked = repository.fork(session.id, messageId)
    rememberOpened(forked.id)
    open(forked.id)
}

/** 本地壳的配置就是首次创建请求的配置，不依赖首页已改变的启动选择。 */
private fun AiViewModel.updatePendingConfig(session: AiSession, transform: (AiSession) -> AiSession): Boolean {
    val current = pending?.takeIf { it.id == session.id } ?: return false
    if (mutable.value.sending) return true
    val updated = transform(current)
    pending = updated
    mutable.update { ui -> if (ui.selected?.id == updated.id) ui.copy(selected = updated) else ui }
    return true
}

private fun AiViewModel.localModelSelection(session: AiSession, agent: String, providerId: String, model: String): AiSession {
    return session.withDraftModelSelection(mutable.value.allProviders, agent, providerId, model)
}
