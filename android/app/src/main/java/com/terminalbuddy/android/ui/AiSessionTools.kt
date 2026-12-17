package com.terminalbuddy.android.ui

import android.content.Context
import android.content.Intent
import android.speech.tts.TextToSpeech
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountTree
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.terminalbuddy.android.data.AiForkOrigin
import com.terminalbuddy.android.data.AiSession
import com.terminalbuddy.android.data.AiWorktreeInfo
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val FENCED_CODE_REGEX = Regex("```[\\s\\S]*?```")
private val INLINE_CODE_REGEX = Regex("`([^`]+)`")
private val MARKDOWN_LINK_REGEX = Regex("\\[([^\\]]+)]\\([^)]+\\)")

/** 过滤代码块与 Markdown 符号，便于 Android TTS 清晰朗读正文回复。 */
internal fun stripCodeBlocksForSpeech(markdown: String): String =
    markdown
        .replace(FENCED_CODE_REGEX, "（此处省略代码块）")
        .replace(MARKDOWN_LINK_REGEX, "$1")
        .replace(INLINE_CODE_REGEX, "$1")
        .replace(Regex("^[#>*\\-\\s]+", RegexOption.MULTILINE), "")
        .replace(Regex("\\s{2,}"), " ")
        .trim()

/** 将原生会话导出为干净可读的 Markdown（过滤底层工具 JSON 与 Todo 快照）。 */
internal fun exportSessionToMarkdown(session: AiSession): String {
    val fmt = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.getDefault())
    val sb = StringBuilder()
    sb.appendLine("# ${session.title.ifBlank { "AI 会话记录" }}")
    sb.appendLine()
    sb.appendLine("- **Agent**: ${session.provider}")
    session.model?.takeIf(String::isNotBlank)?.let { sb.appendLine("- **模型**: $it") }
    session.providerName?.takeIf(String::isNotBlank)?.let { sb.appendLine("- **供应商**: $it") }
    sb.appendLine("- **项目目录**: `${session.projectPath}`")
    session.worktree?.let { sb.appendLine("- **Worktree 分支**: `${it.branch}`") }
    session.forkedFrom?.let {
        sb.appendLine("- **分叉自**: ${it.sessionTitle?.ifBlank { it.sessionId } ?: it.sessionId}")
    }
    sb.appendLine("- **导出时间**: ${fmt.format(Date())}")
    sb.appendLine()
    for (msg in session.messages) {
        if (msg.todo || !msg.subagent.isNullOrBlank() || msg.role == "tool") continue
        if (msg.role == "system") {
            if (msg.modelSwitch != null || msg.systemNotice != null) {
                sb.appendLine("> *${msg.text.trim()}*")
                sb.appendLine()
            }
            continue
        }
        val heading = if (msg.role == "user") "## 用户" else "## 助手"
        val ts = if (msg.createdAt > 0) " (${fmt.format(Date(msg.createdAt))})" else ""
        sb.appendLine("$heading$ts")
        sb.appendLine()
        if (msg.images.isNotEmpty()) {
            sb.appendLine("*附件图片：${msg.images.joinToString("、") { it.name.ifBlank { "image" } }}*")
            sb.appendLine()
        }
        sb.appendLine(msg.text.trim())
        sb.appendLine()
    }
    return sb.toString()
}

/** 通过 Android 系统分享面板导出/发送 Markdown 对话记录。 */
internal fun shareSessionMarkdown(context: Context, session: AiSession) {
    val content = exportSessionToMarkdown(session)
    val intent = Intent(Intent.ACTION_SEND).apply {
        type = "text/markdown"
        putExtra(Intent.EXTRA_SUBJECT, "${session.title.ifBlank { "AI会话" }}.md")
        putExtra(Intent.EXTRA_TEXT, content)
    }
    val chooser = Intent.createChooser(intent, "导出会话为 Markdown").apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    runCatching { context.startActivity(chooser) }
}

/** Android 原生 TTS 朗读控制器：按消息 ID 切换朗读 / 停止，自动释放引擎资源。 */
internal class AiSpeakerController(
    private val tts: TextToSpeech?,
    private val ready: State<Boolean>,
    private val activeId: MutableState<String?>,
) {
    val speakingMessageId: String? get() = activeId.value

    fun toggle(messageId: String, markdownText: String) {
        val engine = tts ?: return
        if (!ready.value) return
        if (activeId.value == messageId) {
            engine.stop()
            activeId.value = null
            return
        }
        val spoken = stripCodeBlocksForSpeech(markdownText)
        if (spoken.isBlank()) return
        activeId.value = messageId
        engine.speak(spoken.take(3500), TextToSpeech.QUEUE_FLUSH, null, messageId)
    }

    fun stop() {
        tts?.stop()
        activeId.value = null
    }
}

@Composable
internal fun rememberAiSpeaker(): AiSpeakerController {
    val context = LocalContext.current
    val ready = remember { mutableStateOf(false) }
    val activeId = remember { mutableStateOf<String?>(null) }
    val tts = remember(context) {
        var engine: TextToSpeech? = null
        engine = TextToSpeech(context.applicationContext) { status ->
            if (status == TextToSpeech.SUCCESS) {
                engine?.language = Locale.getDefault()
                ready.value = true
            }
        }
        engine
    }
    DisposableEffect(tts) {
        onDispose {
            runCatching {
                tts.stop()
                tts.shutdown()
            }
        }
    }
    return remember(tts) { AiSpeakerController(tts, ready, activeId) }
}

/** 分叉来源提示条：点击可跳转回原会话。 */
@Composable
internal fun AiForkOriginBanner(origin: AiForkOrigin, onOpenParent: () -> Unit) {
    Surface(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onOpenParent),
        color = TbColors.Accent.copy(alpha = 0.10f),
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(1.dp, TbColors.Accent.copy(alpha = 0.28f)),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(Icons.Outlined.AccountTree, null, Modifier.size(15.dp), tint = TbColors.Accent)
            Text(
                "分叉自：${origin.sessionTitle?.ifBlank { origin.sessionId } ?: origin.sessionId}",
                Modifier.weight(1f),
                style = MaterialTheme.typography.labelMedium,
                color = TbColors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text("打开原会话", style = MaterialTheme.typography.labelSmall, color = TbColors.Accent)
        }
    }
}

/** 单会话 Git Worktree 分支徽章。 */
@Composable
internal fun AiWorktreeChip(worktree: AiWorktreeInfo) {
    Surface(
        color = Color(0xFF10B981).copy(alpha = 0.12f),
        shape = RoundedCornerShape(999.dp),
        border = BorderStroke(1.dp, Color(0xFF10B981).copy(alpha = 0.32f)),
    ) {
        Row(
            Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(Icons.Outlined.AccountTree, null, Modifier.size(12.dp), tint = Color(0xFF10B981))
            Text(
                "Worktree: ${worktree.branch}",
                style = MaterialTheme.typography.labelSmall,
                color = Color(0xFF10B981),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
