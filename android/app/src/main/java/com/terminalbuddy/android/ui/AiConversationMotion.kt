package com.terminalbuddy.android.ui

import android.os.SystemClock
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.*
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import com.terminalbuddy.android.data.AiMessage
import com.terminalbuddy.android.data.AiSession
import com.terminalbuddy.android.data.messageDelegationParts
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first

/**
 * 逐字显示状态放在 LazyColumn 的 item 之外，滚动离开再回来不会重播动画。
 * 只有 assistant 的新增/增量文本做打字效果；用户消息、工具日志和替换内容直接展示服务端文本。
 */
@Stable
internal class AiAnimatedMessage(message: AiMessage, animate: Boolean) {
    val id = message.id
    val role = message.role
    val markdown = AiMarkdownState()
    var text by mutableStateOf(if (animate && role == "assistant") "" else message.text)
        private set
    // 气泡样式和正文共用一次解析。流式回复没有完整结果时，不因逐字变化重组卡片。
    val delegationParts by derivedStateOf(structuralEqualityPolicy()) { messageDelegationParts(role, text) }
    private var targetText by mutableStateOf(message.text)
    var entered by mutableStateOf(!animate)
    val isRevealing get() = text.length < targetText.length
    /** 用户消息附带的图片：本地占位是 data: URL，服务端确认后替换为落盘路径。 */
    var images by mutableStateOf(message.images)
        private set
    var skillName by mutableStateOf(message.skillName)
        private set
    var subagent by mutableStateOf(message.subagent)
        private set
    var subagentKey by mutableStateOf(message.subagentKey)
        private set
    var modelSwitch by mutableStateOf(message.modelSwitch)
        private set
    var todo by mutableStateOf(message.todo)
        private set
    var systemNotice by mutableStateOf(message.systemNotice)
        private set
    var agentProvider by mutableStateOf(message.agentProvider)
        private set

    fun update(message: AiMessage, animate: Boolean) {
        // 服务端替换整段文本或缩短回复时必须立即对齐，不能装作还在增长。
        if (!animate || role != "assistant" || !message.text.startsWith(text)) text = message.text
        targetText = message.text
        images = message.images
        skillName = message.skillName
        subagent = message.subagent
        subagentKey = message.subagentKey
        modelSwitch = message.modelSwitch
        todo = message.todo
        systemNotice = message.systemNotice
        agentProvider = message.agentProvider
    }

    fun revealNext() {
        if (!isRevealing) return
        // 每次追上剩余长度的 1/12：大块增量不会积压成很长的动画队列。
        val step = ((targetText.length - text.length) / 12).coerceAtLeast(1)
        var end = (text.length + step).coerceAtMost(targetText.length)
        // 不要在中途切开代理对，否则会短暂显示乱码方框。
        if (end < targetText.length && Character.isHighSurrogate(targetText[end - 1]) && Character.isLowSurrogate(targetText[end])) end++
        text = targetText.substring(0, end)
    }
}

@Stable
internal class AiConversationMotion {
    val messages = mutableStateListOf<AiAnimatedMessage>()
    // 过滤 todo 噪音工具消息，合并相邻工具记录与子代理消息，并在每轮末尾汇总文件改动。
    val entries by derivedStateOf {
        buildList<AiConversationEntry> {
            var currentTurnId = "turn-0"
            val turnTools = mutableListOf<AiAnimatedMessage>()

            fun flushTurnDiff() {
                if (turnTools.isNotEmpty()) {
                    val changes = extractTurnFileChanges(turnTools)
                    if (changes.isNotEmpty()) {
                        add(AiConversationEntry.TurnDiff(currentTurnId, changes))
                    }
                    turnTools.clear()
                }
            }

            var index = 0
            while (index < messages.size) {
                val message = messages[index]
                if (message.todo) {
                    index++
                    continue
                }
                if (message.role == "user" && message.subagent == null) {
                    flushTurnDiff()
                    currentTurnId = message.id
                    add(AiConversationEntry.Message(message, currentTurnId))
                    index++
                } else if (message.subagent != null) {
                    val key = message.subagentKey ?: message.subagent!!
                    val label = message.subagent!!
                    val start = index
                    while (index < messages.size && (messages[index].subagentKey ?: messages[index].subagent) == key && !messages[index].todo) {
                        index++
                    }
                    add(AiConversationEntry.Subagent(label, message.subagentKey, messages.subList(start, index).toList(), currentTurnId))
                } else if (message.role == "tool") {
                    val start = index
                    while (index < messages.size && messages[index].role == "tool" && messages[index].subagent == null && !messages[index].todo) {
                        turnTools.add(messages[index])
                        index++
                    }
                    add(AiConversationEntry.Tools(messages.subList(start, index).toList(), currentTurnId))
                } else {
                    add(AiConversationEntry.Message(message, currentTurnId))
                    index++
                }
            }
            flushTurnDiff()
        }
    }
    var initialized by mutableStateOf(false)
        private set

    fun update(incoming: List<AiMessage>, animate: Boolean = true) {
        val previous = messages.associateBy { it.id }
        val next = incoming.map { message ->
            previous[message.id]?.also { it.update(message, animate) } ?: AiAnimatedMessage(message, animate = initialized && animate)
        }
        if (next != messages) {
            messages.clear()
            messages.addAll(next)
        }
        initialized = true
    }
}

internal sealed interface AiConversationEntry {
    val id: String
    val turnId: String

    data class Message(val message: AiAnimatedMessage, override val turnId: String) : AiConversationEntry {
        override val id get() = "message:${message.id}"
    }

    data class Tools(val messages: List<AiAnimatedMessage>, override val turnId: String) : AiConversationEntry {
        override val id get() = "tools:${messages.first().id}"
    }

    data class Subagent(
        val label: String,
        val subagentKey: String?,
        val messages: List<AiAnimatedMessage>,
        override val turnId: String,
    ) : AiConversationEntry {
        override val id get() = "subagent:${messages.first().id}"
    }

    data class TurnDiff(
        override val turnId: String,
        val changes: List<AiTurnFileChange>,
    ) : AiConversationEntry {
        override val id get() = "diff:$turnId"
    }
}

/** 按本轮用户消息计算耗时，逐字更新和滚动离屏都不会重置计时。 */
@Composable
internal fun rememberAiReplyElapsedSeconds(session: AiSession, active: Boolean): Long {
    val request = session.conversationMessages.lastOrNull { it.role == "user" }
    return rememberAiReplyElapsedSeconds(session.id, request?.id, request?.createdAt, active)
}

/** 终端镜像与原生对话共用计时，消息追加与重新布局不会重置本轮耗时。 */
@Composable
internal fun rememberAiReplyElapsedSeconds(
    conversationId: String, requestId: String?, requestAt: Long?, active: Boolean,
): Long {
    val startedAt = remember(conversationId, requestId) {
        requestAt?.takeIf { it > 0 } ?: System.currentTimeMillis()
    }
    val elapsed by produceState(0L, conversationId, requestId, active) {
        if (!active) return@produceState
        val initialElapsed = (System.currentTimeMillis() - startedAt).coerceAtLeast(0L)
        val monotonicStart = SystemClock.elapsedRealtime()
        while (true) {
            value = (initialElapsed + SystemClock.elapsedRealtime() - monotonicStart) / 1000
            delay(1000)
        }
    }
    return elapsed
}

@Composable
internal fun rememberAiConversationMotion(session: AiSession, loading: Boolean): AiConversationMotion {
    val messages = remember(session.messages, session.pendingInputs) { session.conversationMessages }
    val motion = remember(session.id) {
        AiConversationMotion().also { if (!loading) it.update(messages) }
    }
    LaunchedEffect(motion, messages, loading, session.running) {
        // 完成结果及恢复到的整段回复直接对齐全文，不重播打字效果。
        if (!loading) motion.update(messages, animate = session.running)
    }
    LaunchedEffect(motion) {
        snapshotFlow { motion.messages.any { it.isRevealing } }.collect { pending ->
            if (pending) {
                while (true) {
                    val revealing = motion.messages.filter { it.isRevealing }
                    if (revealing.isEmpty()) break
                    revealing.forEach { it.revealNext() }
                    delay(24)
                }
            }
        }
    }
    return motion
}

/** 跟随最新消息的滚动状态：用户手动上滑后停止跟随，点「回到最新」或发送后恢复。 */
@Stable
internal class AiConversationScroll(val list: LazyListState) {
    var following by mutableStateOf(true)
    var positioned by mutableStateOf(false)
    val gestures = object : NestedScrollConnection {
        override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
            if (source == NestedScrollSource.UserInput && available.y != 0f) following = false
            return Offset.Zero
        }
    }
}

@Composable
internal fun rememberAiConversationScroll(sessionId: String, ready: Boolean, entryCount: Int): AiConversationScroll {
    val scroll = remember(sessionId) { AiConversationScroll(LazyListState()) }
    val list = scroll.list
    LaunchedEffect(scroll, ready, entryCount) {
        if (ready && !scroll.positioned) {
            // 工具记录已合并，按实际展示项数加底部锚点等待布局完成。
            val count = snapshotFlow { list.layoutInfo.totalItemsCount }.first { it >= entryCount + 1 }
            // 打开历史只定位一次，直接的 scrollToItem 不会出现滚动动画。
            list.scrollToItem(count - 1)
            scroll.positioned = true
        }
    }
    LaunchedEffect(scroll) {
        snapshotFlow { list.isScrollInProgress }.collect { moving ->
            if (!moving && !list.canScrollForward) scroll.following = true
        }
    }
    LaunchedEffect(scroll) {
        snapshotFlow { scroll.positioned && scroll.following }.collectLatest { follow ->
            if (follow) {
                snapshotFlow { list.canScrollForward }.collect { canScroll ->
                    if (canScroll) {
                        // 每段短滚动完成后重新测量，流式 token 更新不会打断动画。
                        while (list.canScrollForward) {
                            val layout = list.layoutInfo
                            val lastIndex = layout.totalItemsCount - 1
                            val bottom = layout.visibleItemsInfo.lastOrNull()?.takeIf { it.index == lastIndex }
                            if (bottom == null) {
                                // 底部锚点整项不可见说明视口离最新内容超过一屏（打开会话或
                                // 内容整体替换）：直接对齐底部，不播放贯穿全部历史的长滚动动画。
                                list.scrollToItem(lastIndex)
                            } else {
                                val distance = (bottom.offset + bottom.size + layout.afterContentPadding - layout.viewportEndOffset).coerceAtLeast(1)
                                list.animateScrollBy(distance.toFloat(), tween(220, easing = LinearOutSlowInEasing))
                            }
                            withFrameNanos { }
                        }
                    }
                }
            }
        }
    }
    return scroll
}
