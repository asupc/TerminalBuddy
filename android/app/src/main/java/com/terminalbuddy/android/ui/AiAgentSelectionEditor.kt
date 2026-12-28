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
internal fun AiAgentSelectionDialog(mention: AiAgentMentionSpan, text: String, initial: AiAgentSelection?, providers: List<AiProvider>, onDismiss: () -> Unit, onApply: (AiAgentSelection, Boolean) -> Unit) {
    var handoff by remember { mutableStateOf(mention.handoff && agentMentionSpans(text).size == 1) }
    var providerId by remember { mutableStateOf(initial?.providerId.orEmpty()) }
    var model by remember { mutableStateOf(initial?.model ?: mention.model.orEmpty()) }
    var effort by remember { mutableStateOf(initial?.reasoningEffort.orEmpty()) }
    val targets = providers.filter { it.agent == mention.agent }
    val provider = targets.find { it.id == providerId } ?: targets.find { it.isDefault } ?: targets.firstOrNull()
    val models = (provider?.models.orEmpty() + provider?.modelVariants.orEmpty()).distinctBy { it.id }.filter { it.id.isNotEmpty() }
    val efforts = provider?.modelVariants.orEmpty().filter { it.id == model && it.effort.isNotEmpty() }.distinctBy { it.effort }
    val validProvider = providerId.isEmpty() || targets.any { it.id == providerId }
    val validModel = model.isEmpty() || mention.agent == "antigravity" || models.any { it.id == model }
    val canHandoff = agentMentionSpans(text).size == 1 && text.take(mention.start).isBlank()
    AlertDialog(onDismissRequest = onDismiss, title = { Text("配置 ${agentProviderLabel(mention.agent)}") }, text = {
        Column(Modifier.fillMaxWidth().heightIn(max = 440.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("同一引擎的提及共用此配置，仅作用于本条消息。", style = MaterialTheme.typography.bodySmall)
            AgentSettingDropdown("执行方式", if (handoff) "交接当前会话" else "派发子任务", buildList {
                add("delegate" to "派发子任务（保留主会话）")
                if (canHandoff) add("handoff" to "交接当前会话")
            }) { handoff = it == "handoff" }
            AgentSettingDropdown("供应商", targets.find { it.id == providerId }?.name ?: if (providerId.isEmpty()) "默认供应商" else "已失效的供应商", listOf("" to "跟随该引擎默认供应商") + targets.map { it.id to (it.name + if (it.isDefault) "（默认）" else "") }) {
                providerId = it; model = ""; effort = ""
            }
            AgentSettingDropdown("模型", models.find { it.id == model }?.title ?: model.ifEmpty { "默认模型" }, listOf("" to "供应商默认模型") + models.map { it.id to it.title }) { model = it; effort = "" }
            if (mention.agent == "antigravity") OutlinedTextField(value = model, onValueChange = { model = it.trim() }, label = { Text("ACP 模型 ID（可选）") }, singleLine = true)
            if (!handoff && efforts.isNotEmpty()) AgentSettingDropdown("思考强度", efforts.find { it.effort == effort }?.effortLabel ?: "跟随模型默认", listOf("" to "跟随模型默认") + efforts.map { it.effort to it.effortLabel }) { effort = it }
            if (!validProvider || !validModel) Text("供应商或模型已不可用，请重新选择。", color = MaterialTheme.colorScheme.error)
        }
    }, confirmButton = {
        TextButton(enabled = validProvider && validModel, onClick = { onApply(AiAgentSelection(mention.agent, providerId.ifEmpty { null }, model.ifEmpty { null }, if (handoff) null else effort.ifEmpty { null }), handoff) }) { Text("应用到此消息") }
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
