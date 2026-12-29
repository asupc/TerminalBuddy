package com.terminalbuddy.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.terminalbuddy.android.data.DelegationMessagePart
import com.terminalbuddy.android.data.delegationStatusLabel
import com.terminalbuddy.android.data.messageDelegationParts

/** 主会话非用户消息、历史回放和子代理详情共用。主会话用户气泡另保留附件和富标签。 */
@Composable
internal fun AiMessageBodyContent(
    role: String, text: String, style: TextStyle, modifier: Modifier = Modifier,
    parts: List<DelegationMessagePart>? = remember(role, text) { messageDelegationParts(role, text) },
) {
    when {
        parts != null -> AiDelegationResultContent(parts, modifier.aiMessageFirstLine(style))
        role == "tool" || role == "system" -> SelectionContainer(modifier.aiMessageFirstLine(style)) {
            Text(text, style = style, color = TbColors.Text)
        }
        else -> AiMarkdownContent(text, style, modifier)
    }
}

/** 复用现有 Markdown 安全链接策略与排版，不引入第二套渲染器。 */
@Composable
private fun StaticUserMarkdown(text: String, modifier: Modifier = Modifier) {
    AiMarkdownContent(text, MaterialTheme.typography.bodyMedium.copy(fontSize = 14.sp, lineHeight = 20.sp), modifier)
}

@Composable
internal fun AiUserMarkdownBody(text: String) {
    var expanded by remember(text) { mutableStateOf(false) }
    var overflows by remember(text) { mutableStateOf(false) }
    val maxHeight = 64.dp
    val maxHeightPx = with(LocalDensity.current) { maxHeight.roundToPx() }
    Column {
        Box(Modifier.fillMaxWidth().heightIn(max = if (expanded) Dp.Infinity else maxHeight).clipToBounds()) {
            StaticUserMarkdown(
                text,
                Modifier.fillMaxWidth().wrapContentHeight(Alignment.Top, unbounded = true)
                    .onSizeChanged { overflows = it.height > maxHeightPx },
            )
        }
        if (overflows || expanded) {
            TextButton(onClick = { expanded = !expanded }, contentPadding = PaddingValues(horizontal = 0.dp)) {
                Icon(if (expanded) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown, null, Modifier.size(14.dp))
                Text(if (expanded) "收起" else "展开全部", style = MaterialTheme.typography.labelSmall)
            }
        }
    }
}

@Composable
internal fun AiDelegationResultContent(
    parts: List<DelegationMessagePart>,
    modifier: Modifier = Modifier,
    ordinaryContent: @Composable (String) -> Unit = { StaticUserMarkdown(it, Modifier.fillMaxWidth()) },
) {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        parts.forEach { part ->
            when (part) {
                is DelegationMessagePart.Markdown -> ordinaryContent(part.text)
                is DelegationMessagePart.Result -> {
                    var expanded by rememberSaveable(part.taskId, part.childSessionId) { mutableStateOf(false) }
                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        color = TbColors.CanvasSoft,
                        shape = RoundedCornerShape(8.dp),
                        border = BorderStroke(1.dp, TbColors.Border),
                    ) {
                        Column {
                            Row(
                                Modifier.fillMaxWidth().clickable(role = Role.Button) { expanded = !expanded }.padding(10.dp),
                                horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(if (expanded) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown, "展开或收起子任务报告", Modifier.size(16.dp))
                                Text("子任务委派结果", Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
                                Text(delegationStatusLabel(part.status), style = MaterialTheme.typography.labelSmall,
                                    color = if (part.status == "failed") TbColors.Danger else TbColors.Accent)
                            }
                            if (expanded) {
                                SelectionContainer {
                                    Text("任务：${part.taskId}\n子会话：${part.childSessionId}", Modifier.padding(horizontal = 10.dp),
                                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace), color = TbColors.TextMuted)
                                }
                                HorizontalDivider(Modifier.padding(top = 8.dp), color = TbColors.Border)
                                StaticUserMarkdown(part.text.ifEmpty { "子任务未返回文本报告。" }, Modifier.fillMaxWidth().padding(10.dp))
                            }
                        }
                    }
                }
            }
        }
    }
}
