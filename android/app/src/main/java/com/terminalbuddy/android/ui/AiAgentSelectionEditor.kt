package com.terminalbuddy.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.terminalbuddy.android.data.*

@Composable
internal fun AiAgentSelectionDialog(mention: AiAgentMentionSpan, text: String, initial: AiAgentSelection?, providers: List<AiProvider>, loadOptions: suspend (String, String) -> List<AiConfigOption>, onDismiss: () -> Unit, onApply: (AiAgentSelection, Boolean) -> Unit) {
    var handoff by remember { mutableStateOf(mention.handoff && agentMentionSpans(text).size == 1) }
    var providerId by remember { mutableStateOf(initial?.providerId.orEmpty()) }
    var model by remember { mutableStateOf(initial?.model ?: mention.model.orEmpty()) }
    var effort by remember { mutableStateOf(initial?.reasoningEffort.orEmpty()) }
    val targets = providers.filter { it.agent == mention.agent }
    val provider = targets.find { it.id == providerId } ?: targets.find { it.isDefault } ?: targets.firstOrNull()
    val validProvider = providerId.isEmpty() || targets.any { it.id == providerId }
    val acpProvider = provider?.id?.takeIf { validProvider && mention.agent == "antigravity" }
    var acp by remember(acpProvider) { mutableStateOf<List<AiConfigOption>?>(null) }
    var probeModel by remember(acpProvider) { mutableStateOf(model) }
    var loadedModel by remember(acpProvider) { mutableStateOf<String?>(null) }
    var probeFailed by remember(acpProvider, probeModel) { mutableStateOf(false) }
    LaunchedEffect(acpProvider, probeModel) {
        if (acpProvider != null) {
            try {
                acp = loadOptions(acpProvider, probeModel)
                loadedModel = probeModel
            }
            catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
            catch (_: Exception) { probeFailed = true }
        }
    }
    val loading = acpProvider != null && !probeFailed && loadedModel != probeModel
    val acpModels = acp?.find { it.category == "model" || it.id == "model" }?.options.orEmpty()
    val models = (acpModels.map { AiModel(it.value, it.label) } + provider?.models.orEmpty() + provider?.modelVariants.orEmpty())
        .distinctBy { it.id }.filter { it.id.isNotEmpty() }
    val efforts = if (mention.agent == "antigravity") {
        acp?.takeIf { !loading && !probeFailed }?.find { it.category == "thought_level" || it.id == "thought_level" || it.id.contains("effort", true) || it.id.contains("reason", true) }
            ?.options.orEmpty().map { it.value to it.label }
    } else provider?.modelVariants.orEmpty().filter { it.id == model && it.effort.isNotEmpty() }.distinctBy { it.effort }.map { it.effort to it.effortLabel }
    val validEffort = handoff || effort.isEmpty() || efforts.any { it.first == effort }
    val validModel = model.isEmpty() || mention.agent == "antigravity" || models.any { it.id == model }
    val canHandoff = agentMentionSpans(text).size == 1 && text.take(mention.start).isBlank()
    AlertDialog(onDismissRequest = onDismiss, title = { Text("配置 ${agentProviderLabel(mention.agent)}") }, text = {
        Column(Modifier.fillMaxWidth().heightIn(max = 440.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("仅作用于当前提及；相同引擎和模型的提及共用此配置。", style = MaterialTheme.typography.bodySmall)
            AgentSettingDropdown("执行方式", if (handoff) "交接当前会话" else "派发子任务", buildList {
                add("delegate" to "派发子任务（保留主会话）")
                if (canHandoff) add("handoff" to "交接当前会话")
            }) { handoff = it == "handoff" }
            AgentSettingDropdown("供应商", targets.find { it.id == providerId }?.name ?: if (providerId.isEmpty()) "默认供应商" else "已失效的供应商", listOf("" to "跟随该引擎默认供应商") + targets.map { it.id to (it.name + if (it.isDefault) "（默认）" else "") }) {
                providerId = it; model = ""; probeModel = ""; effort = ""
            }
            AgentSettingDropdown("模型", models.find { it.id == model }?.title ?: model.ifEmpty { "默认模型" }, listOf("" to "供应商默认模型") + models.map { it.id to it.title }) { model = it; probeModel = it; effort = "" }
            if (probeFailed) Text("无法读取 Antigravity 配置，请检查账号和 CLI，或手动填写模型 ID。", color = MaterialTheme.colorScheme.error)
            else if (loading) Text("正在读取 Antigravity 模型和思考强度…")
            if (mention.agent == "antigravity" && (acpModels.isEmpty() || model.isNotEmpty() && models.none { it.id == model })) {
                OutlinedTextField(value = model, onValueChange = { model = it.trim(); probeModel = ""; effort = "" }, label = { Text("ACP 模型 ID（可选）") }, singleLine = true)
            }
            if (!handoff && (efforts.isNotEmpty() || mention.agent == "antigravity")) {
                val fallback = if (loading) "正在读取…" else if (acp != null && efforts.isEmpty()) "当前账号未提供可选强度" else "跟随模型默认"
                AgentSettingDropdown("思考强度", efforts.find { it.first == effort }?.second ?: if (!validEffort) "原强度不可用，请重新选择" else fallback,
                    listOf("" to fallback) + efforts) { effort = it }
            }
            if (!validProvider || !validModel) Text("供应商或模型已不可用，请重新选择。", color = MaterialTheme.colorScheme.error)
        }
    }, confirmButton = {
        TextButton(enabled = validProvider && validModel && validEffort, onClick = { onApply(AiAgentSelection(mention.agent, providerId.ifEmpty { null }, model.ifEmpty { null }, if (handoff) null else effort.ifEmpty { null }), handoff) }) { Text("应用到此消息") }
    }, dismissButton = { TextButton(onDismiss) { Text("取消") } })
}

@Composable
private fun AgentSettingDropdown(label: String, value: String, items: List<Pair<String, String>>, onPick: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Column {
        Text(label, style = MaterialTheme.typography.labelMedium)
        Box {
            OutlinedButton(onClick = { expanded = true }, modifier = Modifier.fillMaxWidth()) { Text(value) }
            DropdownMenu(expanded, onDismissRequest = { expanded = false }, modifier = Modifier.heightIn(max = 260.dp)) {
                items.forEach { (id, title) -> DropdownMenuItem(text = { Text(title) }, onClick = { expanded = false; onPick(id) }) }
            }
        }
    }
}
