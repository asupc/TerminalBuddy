package com.terminalbuddy.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.SwapHoriz
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.terminalbuddy.android.AiUiState
import com.terminalbuddy.android.AiViewModel
import com.terminalbuddy.android.data.*

/** 输入框上方的常驻配置入口：用量卡片默认折叠后，仍可一键切换引擎 / 模型 / 思考等级。 */
@Composable
internal fun AiSessionConfigChip(
    session: AiSession, modelLabel: String, effortLabel: String, onClick: () -> Unit, modifier: Modifier = Modifier,
) {
    val effort = remember(session) {
        effortOptionsFor(session)?.let { options -> options.choices.find { it.value == options.current }?.label }
    } ?: effortLabel
    Surface(
        modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = "切换引擎、模型与思考等级", onClick = onClick)
            .semantics { contentDescription = "会话配置" },
        color = TbColors.CanvasSoft, shape = RoundedCornerShape(10.dp), border = BorderStroke(1.dp, TbColors.Border),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            AiAgentLogo(session.provider, Modifier.size(16.dp))
            Text(
                "${session.providerLabel} · $modelLabel", Modifier.weight(1f),
                style = MaterialTheme.typography.labelMedium.copy(fontSize = 12.sp),
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            Text("思考 $effort", style = MaterialTheme.typography.labelSmall, color = TbColors.Accent, maxLines = 1)
            Icon(Icons.Outlined.KeyboardArrowUp, null, Modifier.size(18.dp), tint = TbColors.TextMuted)
        }
    }
}

/** 会话配置底部面板：选择即生效，跨引擎交接需二次确认且仅空闲时可用。 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun AiSessionConfigSheet(ui: AiUiState, session: AiSession, vm: AiViewModel, onDismiss: () -> Unit) {
    val project = ui.projects.find { it.path == session.projectPath }
    val providers = remember(ui.providers, project) { project?.let(ui::projectProviders) ?: ui.allProviders }
    val agents = remember(providers, session.provider) {
        AI_SWITCH_AGENTS.filter { agent -> agent == session.provider || providers.any { it.agent == agent } }
    }
    var viewing by remember(session.id, session.provider) { mutableStateOf(session.provider) }
    var pendingHandoff by remember(session.id, session.provider, session.providerId, session.model) { mutableStateOf<Pair<String, AiModelChoice>?>(null) }
    val crossEngine = viewing != session.provider
    val blockedReason = if (crossEngine) handoffBlockedReason(session) else null
    val models = remember(session, providers, viewing) { modelChoicesFor(session, providers, viewing) }
    val effort = if (crossEngine) null else remember(session) { effortOptionsFor(session) }
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    pendingHandoff?.let { (targetAgent, choice) ->
        AlertDialog(
            onDismissRequest = { pendingHandoff = null },
            title = { Text("跨引擎交接") },
            text = {
                Text(
                    "将当前会话交接给 ${agentProviderLabel(targetAgent)}" +
                        (choice.title.takeIf { it.isNotBlank() }?.let { "（$it）" } ?: "") +
                        "，历史上下文会自动打包续接。",
                )
            },
            confirmButton = {
                TextButton({
                    pendingHandoff = null
                    vm.handoffSession(targetAgent, choice.providerId, choice.modelId)
                    onDismiss()
                }) { Text("交接") }
            },
            dismissButton = { TextButton({ pendingHandoff = null }) { Text("取消") } },
        )
    }

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheetState, containerColor = TbColors.Surface) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("会话配置", style = MaterialTheme.typography.titleMedium)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                agents.forEach { agent ->
                    FilterChip(
                        selected = viewing == agent, onClick = { viewing = agent },
                        label = { Text(agentProviderLabel(agent) + if (agent == session.provider) " · 当前" else "") },
                        leadingIcon = { AiAgentLogo(agent, Modifier.size(16.dp)) },
                    )
                }
            }
            when {
                blockedReason != null -> AiConfigNotice(blockedReason, warn = true)
                crossEngine -> AiConfigNotice("跨引擎交接至 ${agentProviderLabel(viewing)}：自动打包历史上下文无缝续接", warn = false)
                switchTakesEffectNextTurn(session) -> AiConfigNotice("运行中修改将在下一条消息生效", warn = false)
            }
            Text("模型", style = MaterialTheme.typography.labelLarge, color = TbColors.TextSoft)
            if (models.isEmpty()) {
                Text(
                    if (viewing == "antigravity") "暂未获取到模型列表，发送首条消息后会自动同步。" else "暂无可用模型，请稍后重试。",
                    style = MaterialTheme.typography.bodySmall, color = TbColors.TextMuted,
                )
            }
            val multiProvider = models.map { it.providerId }.distinct().size > 1
            var lastProvider: String? = null
            models.forEach { choice ->
                if (multiProvider && choice.providerId != lastProvider) {
                    Text(choice.providerName, style = MaterialTheme.typography.labelSmall, color = TbColors.TextMuted)
                }
                lastProvider = choice.providerId
                val enabled = !ui.working && !ui.sending && !ui.loadingSession && blockedReason == null
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 44.dp)
                        .clickable(enabled = enabled && !choice.active, role = Role.RadioButton) {
                            when {
                                crossEngine -> pendingHandoff = viewing to choice
                                choice.configId != null -> { vm.setSessionConfigOption(choice.configId, choice.modelId); onDismiss() }
                                else -> { vm.switchSessionModel(choice.providerId, choice.modelId); onDismiss() }
                            }
                        },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    RadioButton(selected = choice.active, onClick = null, enabled = enabled)
                    Text(
                        choice.title, Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (enabled) TbColors.Text else TbColors.TextMuted,
                        fontWeight = if (choice.active) FontWeight.SemiBold else FontWeight.Normal,
                    )
                    if (crossEngine && enabled) Icon(Icons.Outlined.SwapHoriz, null, Modifier.size(18.dp), tint = TbColors.TextMuted)
                }
            }
            if (effort != null) {
                HorizontalDivider(color = TbColors.BorderSoft)
                Text("思考等级", style = MaterialTheme.typography.labelLarge, color = TbColors.TextSoft)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    effort.choices.forEach { choice ->
                        FilterChip(
                            selected = choice.value == effort.current,
                            enabled = !ui.working && !ui.sending && !ui.loadingSession,
                            onClick = {
                                if (choice.value != effort.current) vm.setSessionConfigOption(effort.configId, choice.value)
                            },
                            label = { Text(choice.label) },
                        )
                    }
                }
            } else if (crossEngine && blockedReason == null) {
                Text("交接完成后可在此调整思考等级。", style = MaterialTheme.typography.bodySmall, color = TbColors.TextMuted)
            }
        }
    }
}

@Composable
private fun AiConfigNotice(text: String, warn: Boolean) {
    val tint = if (warn) TbColors.Warning else TbColors.Accent
    Surface(color = tint.copy(alpha = .12f), shape = RoundedCornerShape(8.dp)) {
        Text(
            text, Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 7.dp),
            style = MaterialTheme.typography.labelMedium, color = tint,
        )
    }
}
