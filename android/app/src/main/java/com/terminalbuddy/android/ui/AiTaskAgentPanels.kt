package com.terminalbuddy.android.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.terminalbuddy.android.data.*
import kotlinx.coroutines.delay

private val STATUS_GREEN = Color(0xFF16A34A)
private val STATUS_AMBER = Color(0xFFD97706)

/** 格式化毫秒耗时为紧凑字符串（如 12s / 1m 20s）。 */
private fun formatElapsedDuration(ms: Long): String {
    val sec = (ms / 1000L).coerceAtLeast(0L)
    return if (sec < 60L) "${sec}s" else "${sec / 60L}m ${sec % 60L}s"
}

/** 紧凑型 Todo / Codex Plan 折叠清单卡：紧贴输入框上方，默认单行进度胶囊，点击展开完整步骤。 */
@Composable
internal fun AiTodoCard(
    sessionId: String,
    todos: List<AiTodo>,
    running: Boolean,
    modifier: Modifier = Modifier,
) {
    if (todos.isEmpty()) return
    var expanded by rememberSaveable("todo:$sessionId") { mutableStateOf(false) }
    val completed = todos.count { it.status == "completed" }
    val active = todos.firstOrNull { it.status == "in_progress" }
    val allDone = completed == todos.size
    val headline = when {
        active != null -> active.activeForm?.takeIf(String::isNotBlank) ?: active.content
        allDone -> "全部 ${todos.size} 项任务已完成"
        else -> "待办进度"
    }

    Surface(
        modifier = modifier.fillMaxWidth().animateContentSize(tween(160, easing = LinearOutSlowInEasing)),
        color = TbColors.CanvasSoft,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, TbColors.Border),
    ) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth()
                    .clickable(role = Role.Button) { expanded = !expanded }
                    .heightIn(min = 40.dp)
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    if (allDone) Icons.Outlined.CheckCircle else Icons.Outlined.Checklist,
                    null,
                    Modifier.size(16.dp),
                    tint = if (allDone) STATUS_GREEN else TbColors.Accent,
                )
                Text(
                    "$completed/${todos.size}",
                    style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold),
                    color = if (allDone) STATUS_GREEN else TbColors.Accent,
                )
                Text(
                    headline,
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    color = TbColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (running && !allDone) {
                    AiConnectionSpinner(TbColors.Accent, Modifier.size(13.dp))
                }
                Icon(
                    if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    if (expanded) "收起任务清单" else "展开任务清单",
                    Modifier.size(16.dp),
                    tint = TbColors.TextMuted,
                )
            }
            if (expanded) {
                AiDivider()
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    todos.forEach { todo ->
                        val isDone = todo.status == "completed"
                        val isActive = todo.status == "in_progress"
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                when {
                                    isDone -> Icons.Outlined.CheckCircle
                                    isActive -> Icons.Outlined.RadioButtonChecked
                                    else -> Icons.Outlined.RadioButtonUnchecked
                                },
                                null,
                                Modifier.padding(top = 2.dp).size(15.dp),
                                tint = when {
                                    isDone -> STATUS_GREEN
                                    isActive -> TbColors.Accent
                                    else -> TbColors.TextMuted
                                },
                            )
                            Text(
                                if (isActive) (todo.activeForm?.takeIf(String::isNotBlank) ?: todo.content) else todo.content,
                                Modifier.weight(1f),
                                style = MaterialTheme.typography.bodySmall,
                                color = if (isDone) TbColors.TextMuted else TbColors.Text,
                                textDecoration = if (isDone) TextDecoration.LineThrough else TextDecoration.None,
                            )
                            todo.ownerAgent?.takeIf(String::isNotBlank)?.let { owner ->
                                Text(
                                    owner,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = TbColors.TextMuted,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/** 过滤出主聊天页可展示的顶层子代理（排除后台 shell）。 */
internal fun topLevelSubagents(agents: List<AiAgent>): List<AiAgent> =
    agents.filter { it.depth <= 1 && it.taskType != "local_bash" && it.taskType != "background_shell" }

/** 水平子代理 Chip 带：实时显示运行状态、当前动作、耗时与「等待主会话审批」琥珀色徽标。 */
@Composable
internal fun AiAgentChips(
    agents: List<AiAgent>,
    selectedTaskId: String?,
    parentWaitingApproval: Boolean,
    onSelect: (AiAgent) -> Unit,
    modifier: Modifier = Modifier,
) {
    val visible = remember(agents) { topLevelSubagents(agents) }
    if (visible.isEmpty()) return
    val hasRunning = visible.any { it.status == "running" }
    val now by produceState(System.currentTimeMillis(), hasRunning) {
        if (!hasRunning) return@produceState
        while (true) {
            value = System.currentTimeMillis()
            delay(1000)
        }
    }

    LazyRow(
        modifier = modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        contentPadding = PaddingValues(vertical = 2.dp),
    ) {
        items(visible, key = { it.taskId }) { agent ->
            val isDelegated = agent.origin == "delegated"
            val isRunning = agent.status == "running"
            val waitingApproval = agent.hasPendingApproval || agent.status == "approval" || (isRunning && parentWaitingApproval)
            val isSelected = selectedTaskId == agent.taskId
            val elapsedMs = agent.durationMs ?: if (agent.startedAt > 0) (now - agent.startedAt).coerceAtLeast(0L) else 0L
            val accentColor = when {
                waitingApproval -> STATUS_AMBER
                isRunning -> TbColors.Accent
                agent.status == "completed" -> STATUS_GREEN
                agent.status == "failed" -> TbColors.Danger
                else -> TbColors.TextMuted
            }
            Surface(
                color = if (isSelected) accentColor.copy(alpha = 0.16f) else TbColors.CanvasSoft,
                shape = RoundedCornerShape(10.dp),
                border = BorderStroke(1.dp, if (isSelected || waitingApproval) accentColor.copy(alpha = 0.55f) else TbColors.Border),
                modifier = Modifier.clickable(role = Role.Button) { onSelect(agent) },
            ) {
                Row(
                    Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (isDelegated) {
                        AiAgentLogo(agent.provider ?: "claude", Modifier.size(14.dp), tint = accentColor)
                        Text(
                            delegatedRoleLabel(agent.role),
                            style = MaterialTheme.typography.labelSmall,
                            color = TbColors.TextMuted,
                        )
                    } else {
                        Box(Modifier.size(7.dp).background(accentColor, CircleShape))
                    }
                    Text(
                        agent.name,
                        style = MaterialTheme.typography.labelMedium,
                        color = TbColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (isDelegated && waitingApproval) {
                        Text(
                            "待审批",
                            style = MaterialTheme.typography.labelSmall,
                            color = STATUS_AMBER,
                        )
                    } else if (!isDelegated && waitingApproval) {
                        Text(
                            "等待审批",
                            style = MaterialTheme.typography.labelSmall,
                            color = STATUS_AMBER,
                        )
                    } else if (isRunning && !agent.currentAction.isNullOrBlank()) {
                        Text(
                            agent.currentAction,
                            Modifier.widthIn(max = 110.dp),
                            style = MaterialTheme.typography.labelSmall,
                            color = TbColors.TextMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (elapsedMs > 0) {
                        Text(
                            formatElapsedDuration(elapsedMs),
                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                            color = TbColors.TextMuted,
                        )
                    }
                    if (isDelegated && !agent.childSessionId.isNullOrBlank()) {
                        Icon(Icons.Outlined.ChevronRight, "打开子会话", Modifier.size(13.dp), tint = TbColors.TextMuted)
                    }
                }
            }
        }
    }
}

/** 子代理详情底部抽屉（复用 AiSheet）：同级切换、主会话审批跳转横幅、初始 Prompt 折叠区、实时动作栏与消息流。 */
@Composable
internal fun AiAgentDrawerSheet(
    agent: AiAgent,
    siblings: List<AiAgent>,
    messages: List<AiMessage>,
    parentNeedsApproval: Boolean,
    onSwitchAgent: (AiAgent) -> Unit,
    onJumpToApproval: () -> Unit,
    onDismiss: () -> Unit,
) {
    var promptExpanded by rememberSaveable("agent-prompt:${agent.taskId}") { mutableStateOf(false) }
    val isRunning = agent.status == "running"
    val now by produceState(System.currentTimeMillis(), isRunning) {
        if (!isRunning) return@produceState
        while (true) {
            value = System.currentTimeMillis()
            delay(1000)
        }
    }
    val agentMessages = remember(messages, agent.toolUseId, agent.name) {
        val toolUseId = agent.toolUseId
        messages.filter { msg ->
            if (msg.subagent == null) return@filter false
            if (!toolUseId.isNullOrBlank() && msg.subagentKey?.endsWith(":$toolUseId") == true) true
            else toolUseId.isNullOrBlank() && msg.subagent == agent.name
        }
    }
    val quietSec = remember(now, agent.lastActivityAt, agent.startedAt, isRunning) {
        if (!isRunning) 0L
        else {
            val ref = agent.lastActivityAt?.takeIf { it > 0 } ?: agent.startedAt
            if (ref > 0) ((now - ref) / 1000L).coerceAtLeast(0L) else 0L
        }
    }

    AiSheet(title = agent.name, dismiss = onDismiss, heightFraction = 0.82f) {
        Column(Modifier.fillMaxSize()) {
            // 1. 主会话等待审批跳转横幅
            if (parentNeedsApproval) {
                Surface(
                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                    color = STATUS_AMBER.copy(alpha = 0.14f),
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, STATUS_AMBER.copy(alpha = 0.4f)),
                ) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Outlined.WarningAmber, null, Modifier.size(16.dp), tint = STATUS_AMBER)
                        Text(
                            "主会话正在等待操作确认，子代理可能已暂停",
                            Modifier.weight(1f),
                            style = MaterialTheme.typography.bodySmall,
                            color = TbColors.Text,
                        )
                        TextButton(onClick = onJumpToApproval, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp)) {
                            Text("前往审批", color = STATUS_AMBER)
                        }
                    }
                }
            }

            // 2. 同级子代理切换 Tab
            if (siblings.size > 1) {
                LazyRow(
                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    items(siblings, key = { it.taskId }) { sib ->
                        val active = sib.taskId == agent.taskId
                        FilterChip(
                            selected = active,
                            onClick = { onSwitchAgent(sib) },
                            label = { Text(sib.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        )
                    }
                }
            }

            // 3. 元信息与实时动作栏
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val statusText = when {
                    isRunning && parentNeedsApproval -> "等待审批"
                    isRunning -> "执行中"
                    agent.status == "completed" -> "已完成"
                    agent.status == "failed" -> "已失败"
                    else -> "已结束"
                }
                Text(statusText, style = MaterialTheme.typography.labelMedium, color = if (isRunning) TbColors.Accent else TbColors.TextMuted)
                agent.model?.takeIf(String::isNotBlank)?.let {
                    Text(it, style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace), color = TbColors.TextMuted)
                }
                agent.toolUses?.takeIf { it > 0 }?.let {
                    Text("工具 $it 次", style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
                }
                val elapsed = agent.durationMs ?: if (agent.startedAt > 0) (now - agent.startedAt).coerceAtLeast(0L) else 0L
                if (elapsed > 0) {
                    Text(formatElapsedDuration(elapsed), style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace), color = TbColors.TextMuted)
                }
            }

            if (isRunning && (!agent.currentAction.isNullOrBlank() || quietSec >= 30)) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 4.dp)
                        .background(TbColors.CanvasSoft, RoundedCornerShape(8.dp))
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    AiConnectionSpinner(TbColors.Accent, Modifier.size(13.dp))
                    Text(
                        agent.currentAction?.takeIf(String::isNotBlank) ?: "正在执行子任务…",
                        Modifier.weight(1f),
                        style = MaterialTheme.typography.bodySmall,
                        color = TbColors.TextSoft,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (quietSec >= 30) {
                        Text("已静默 ${quietSec}s", style = MaterialTheme.typography.labelSmall, color = STATUS_AMBER)
                    }
                }
            }

            // 4. 初始 Prompt 折叠块
            agent.prompt?.takeIf(String::isNotBlank)?.let { promptText ->
                Surface(
                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                    color = TbColors.CanvasSoft,
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, TbColors.Border),
                ) {
                    Column(Modifier.fillMaxWidth()) {
                        Row(
                            Modifier.fillMaxWidth().clickable(role = Role.Button) { promptExpanded = !promptExpanded }
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("派发指令（Prompt）", Modifier.weight(1f), style = MaterialTheme.typography.labelMedium, color = TbColors.TextSoft)
                            Icon(
                                if (promptExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                                null, Modifier.size(16.dp), tint = TbColors.TextMuted,
                            )
                        }
                        if (promptExpanded) {
                            AiDivider()
                            AiMessageBodyContent(
                                "user", promptText, MaterialTheme.typography.bodySmall,
                                Modifier.fillMaxWidth().heightIn(max = 240.dp).verticalScroll(rememberScrollState()).padding(10.dp),
                            )
                        }
                    }
                }
            }

            AiDivider()

            // 5. 子代理消息流
            if (agentMessages.isEmpty()) {
                val summary = agent.summary?.takeIf(String::isNotBlank)
                if (summary != null) {
                    Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(12.dp)) {
                        AiMessageBodyContent("assistant", summary, MaterialTheme.typography.bodySmall, Modifier.fillMaxWidth())
                    }
                } else {
                    Box(Modifier.weight(1f).fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                        Text(
                            if (isRunning) "子代理正在运行，等待输出…" else "暂无详细输出记录。",
                            style = MaterialTheme.typography.bodySmall, color = TbColors.TextMuted,
                        )
                    }
                }
            } else {
                LazyColumn(
                    Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(agentMessages, key = { it.id }) { msg ->
                        Surface(
                            color = if (msg.role == "tool") TbColors.CanvasSoft else TbColors.SurfaceRaised,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, TbColors.BorderSoft),
                        ) {
                            Column(Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    if (msg.role == "tool") "工具执行" else "子代理回复",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (msg.role == "tool") TbColors.TextMuted else TbColors.Accent,
                                )
                                AiMessageBodyContent(
                                    msg.role, msg.text,
                                    MaterialTheme.typography.bodySmall.copy(
                                        fontFamily = if (msg.role == "tool") FontFamily.Monospace else FontFamily.Default,
                                        lineHeight = 18.sp,
                                    ),
                                    Modifier.fillMaxWidth(),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/** 唤醒通知和委派报告是独立事件，不按相邻位置猜测对应关系。 */
@Composable
private fun DelegationWakeRow(notice: AiSystemNotice, fallbackText: String, modifier: Modifier) {
    val detail = notice.detail?.takeIf(String::isNotBlank)
    var expanded by rememberSaveable(notice.childSessionId, notice.title) { mutableStateOf(false) }
    Column(modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().clickable(enabled = detail != null, role = Role.Button) { expanded = !expanded }
                .padding(vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            HorizontalDivider(Modifier.width(16.dp), color = TbColors.BorderSoft)
            Text("⚡", style = MaterialTheme.typography.labelMedium)
            Text(
                notice.title.ifBlank { fallbackText }.ifBlank { "子任务已唤醒主会话" },
                Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelSmall,
                color = TbColors.Accent, maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
            if (detail != null) {
                Icon(
                    if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    if (expanded) "收起回调摘要" else "展开回调摘要", Modifier.size(16.dp), tint = TbColors.TextMuted,
                )
            }
            HorizontalDivider(Modifier.width(16.dp), color = TbColors.BorderSoft)
        }
        if (expanded && detail != null) {
            AiMarkdownContent(detail, MaterialTheme.typography.bodySmall, Modifier.fillMaxWidth().padding(horizontal = 16.dp))
        }
    }
}

/** 系统事件渲染：上下文压缩居中分隔线、审批/问答回执卡。 */
@Composable
internal fun AiSystemNoticeRow(notice: AiSystemNotice, fallbackText: String, modifier: Modifier = Modifier) {
    if (notice.kind == "delegationWake") {
        DelegationWakeRow(notice, fallbackText, modifier)
    } else if (notice.kind == "approvalReceipt") {
        val accepted = notice.decision == "accept"
        val tint = if (accepted) STATUS_GREEN else STATUS_AMBER
        Surface(
            modifier = modifier.fillMaxWidth().padding(start = 38.dp),
            color = tint.copy(alpha = 0.10f),
            shape = RoundedCornerShape(10.dp),
            border = BorderStroke(1.dp, tint.copy(alpha = 0.35f)),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    if (accepted) Icons.Outlined.CheckCircle else Icons.Outlined.Cancel,
                    null, Modifier.size(15.dp), tint = tint,
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(notice.title.ifBlank { fallbackText }, style = MaterialTheme.typography.labelMedium, color = tint)
                    notice.detail?.takeIf(String::isNotBlank)?.let { detail ->
                        Text(
                            detail,
                            style = MaterialTheme.typography.bodySmall,
                            color = TbColors.TextSoft,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    } else {
        // compaction 或其他系统分隔事件
        Row(
            modifier.fillMaxWidth().padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            HorizontalDivider(Modifier.weight(1f), color = TbColors.BorderSoft)
            Text(
                notice.title.ifBlank { fallbackText },
                style = MaterialTheme.typography.labelSmall,
                color = TbColors.TextMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            HorizontalDivider(Modifier.weight(1f), color = TbColors.BorderSoft)
        }
    }
}

/** 模型切换居中分隔线。 */
@Composable
internal fun AiModelSwitchDivider(info: AiModelSwitch, fallbackText: String, modifier: Modifier = Modifier) {
    val fromPart = listOfNotNull(info.fromModel, info.fromProvider).filter(String::isNotBlank).joinToString(" · ").ifBlank { "默认" }
    val toPart = listOfNotNull(info.toModel, info.toProvider).filter(String::isNotBlank).joinToString(" · ").ifBlank { "默认" }
    val label = if (info.toModel != null || info.toProvider != null) "模型切换：$fromPart → $toPart" else fallbackText
    Row(
        modifier.fillMaxWidth().padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        HorizontalDivider(Modifier.weight(1f), color = TbColors.BorderSoft)
        Icon(Icons.Outlined.SwapHoriz, null, Modifier.size(14.dp), tint = TbColors.TextMuted)
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = TbColors.TextMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        HorizontalDivider(Modifier.weight(1f), color = TbColors.BorderSoft)
    }
}
