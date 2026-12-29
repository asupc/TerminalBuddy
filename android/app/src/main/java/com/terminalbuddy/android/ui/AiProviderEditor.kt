package com.terminalbuddy.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.terminalbuddy.android.data.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

private val claudeEfforts = listOf("low", "medium", "high", "xhigh", "max")
private val codexEfforts = listOf("", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")

@Composable
internal fun AiProviderEditor(
    initial: ProviderDraft, admin: AiProviderAdmin, busy: Boolean, error: String?, dismissError: () -> Unit,
    save: (ProviderDraft, JsonObject) -> Unit,
) {
    var draft by remember(initial) { mutableStateOf(initial) }
    // 密钥不会进入 rememberSaveable、日志或偏好文件。
    var apiKey by remember(initial) { mutableStateOf("") }
    var fetching by remember(initial) { mutableStateOf(false) }
    var fetchError by remember(initial) { mutableStateOf<String?>(null) }
    var formError by remember(initial) { mutableStateOf<String?>(null) }
    var fetchedModels by remember(initial) { mutableStateOf<List<String>?>(null) }
    var query by remember(initial) { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val claude = draft.agent == ManagedAgent.Claude
    val editable = !busy && !fetching
    val sameEndpoint = draft.baseUrl.trim().trimEnd('/') == initial.baseUrl.trim().trimEnd('/') &&
        draft.modelsUrl.trim() == initial.modelsUrl.trim()
    val suggestions = fetchedModels ?: initial.availableModels.takeIf { sameEndpoint && apiKey.isBlank() }.orEmpty()

    fun resetFetchedModels() {
        fetchedModels = null
        fetchError = null
    }
    fun addModel(id: String) {
        draft = if (claude) {
            if (id.isNotEmpty() && draft.claudeModels.any { it.id == id }) return
            draft.copy(claudeModels = draft.claudeModels + ManagedClaudeModel(id))
        } else {
            val variants = draft.codexModels + ManagedCodexModel(id, "max")
            draft.copy(codexModels = variants, defaultIndex = if (variants.size == 1) 0 else draft.defaultIndex)
        }
    }
    fun removeModel(index: Int) {
        val nextDefault = when {
            draft.defaultIndex == index -> -1
            draft.defaultIndex > index -> draft.defaultIndex - 1
            else -> draft.defaultIndex
        }
        draft = if (claude) draft.copy(
            claudeModels = draft.claudeModels.filterIndexed { i, _ -> i != index }, defaultIndex = nextDefault,
        ) else draft.copy(codexModels = draft.codexModels.filterIndexed { i, _ -> i != index }, defaultIndex = nextDefault)
    }
    fun fetchModels() {
        if (draft.baseUrl.isBlank() || (apiKey.isBlank() && (!draft.keySet || !sameEndpoint))) {
            fetchError = if (draft.baseUrl.isBlank()) "请先填写 API 地址" else "请填写此地址的 API 密钥再拉取模型"
            return
        }
        fetching = true
        fetchError = null
        scope.launch {
            try {
                fetchedModels = admin.fetchModels(draft, apiKey)
                query = ""
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                fetchError = e.userMessage()
            } finally {
                fetching = false
            }
        }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize().imePadding(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item(key = "connection") {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                ProviderTextField(draft.name, "供应商名称", editable) { draft = draft.copy(name = it) }
                ProviderTextField(draft.baseUrl, "API 地址", editable, KeyboardType.Uri) {
                    draft = draft.copy(baseUrl = it)
                    resetFetchedModels()
                }
                OutlinedTextField(
                    value = apiKey, onValueChange = { apiKey = it; resetFetchedModels() }, modifier = Modifier.fillMaxWidth(),
                    label = { Text("API 密钥") }, enabled = editable, singleLine = true,
                    visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    supportingText = {
                        Text(if (initial.keySet) "已保存（尾号 ${initial.keyTail}），留空沿用原密钥" else "密钥只提交给当前已登录的服务端")
                    },
                )
                if (claude) {
                    ProviderTextField(draft.modelsUrl, "模型列表地址（选填）", editable, KeyboardType.Uri) {
                        draft = draft.copy(modelsUrl = it)
                        resetFetchedModels()
                    }
                    ProviderOption("认证方式", draft.authType, listOf("ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"), editable) {
                        draft = draft.copy(authType = it)
                    }
                    ProviderOption("默认推理档位", draft.defaultEffortLevel, claudeEfforts, editable) {
                        draft = draft.copy(defaultEffortLevel = it)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = ::fetchModels, enabled = editable) { Text(if (fetching) "正在拉取…" else "拉取模型") }
                    TextButton(onClick = { addModel("") }, enabled = editable) { Text("手动添加") }
                }
                fetchError?.let { Text(it, color = TbColors.Danger) }
                if (fetchedModels?.isEmpty() == true) Text("上游未返回模型，可以手动添加。", color = TbColors.TextMuted)
                if (suggestions.isNotEmpty()) {
                    ProviderTextField(query, "搜索 ${suggestions.size} 个上游模型", editable) { query = it }
                }
            }
        }
        items(suggestions.filter { it.contains(query.trim(), ignoreCase = true) }.take(8), key = { "suggestion:$it" }) { id ->
            val added = if (claude) draft.claudeModels.any { it.id == id } else draft.codexModels.any { it.id == id && it.effort == "max" }
            OutlinedButton(onClick = { addModel(id) }, enabled = editable && !added, modifier = Modifier.fillMaxWidth()) {
                Text(if (added) "已添加 $id" else "添加 $id", maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        item(key = "models") {
            Text("启动模型", style = MaterialTheme.typography.titleMedium)
            Text(
                if (claude) "可将已启用模型设为 Claude CLI 的默认模型；清除默认标记不会还原 CLI 配置。"
                else "同一模型可添加多个推理档位。设为默认供应商后，默认启动项会写入服务端 Codex 配置。",
                style = MaterialTheme.typography.bodySmall, color = TbColors.TextMuted,
            )
        }
        if (claude) {
            itemsIndexed(draft.claudeModels) { index, model ->
                fun update(next: ManagedClaudeModel) {
                    draft = draft.copy(
                        claudeModels = draft.claudeModels.mapIndexed { i, old -> if (i == index) next else old },
                        defaultIndex = if (!next.enabled && draft.defaultIndex == index) -1 else draft.defaultIndex,
                    )
                }
                ProviderModelCard(index, draft.defaultIndex, editable, model.enabled, true,
                    selectDefault = { draft = draft.copy(defaultIndex = if (draft.defaultIndex == index) -1 else index) },
                    remove = { removeModel(index) }) {
                    ProviderTextField(model.id, "模型 ID", editable) { update(model.copy(id = it)) }
                    ProviderOption("推理档位", model.effortLevel, listOf("") + claudeEfforts, editable, "跟随供应商") {
                        update(model.copy(effortLevel = it))
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Switch(checked = model.enabled, onCheckedChange = { update(model.copy(enabled = it)) }, enabled = editable)
                        Spacer(Modifier.width(8.dp))
                        Text(if (model.enabled) "已启用" else "已停用")
                    }
                }
            }
        } else {
            itemsIndexed(draft.codexModels) { index, model ->
                fun update(next: ManagedCodexModel) {
                    draft = draft.copy(codexModels = draft.codexModels.mapIndexed { i, old -> if (i == index) next else old })
                }
                ProviderModelCard(index, draft.defaultIndex, editable, true, false,
                    selectDefault = { draft = draft.copy(defaultIndex = index) }, remove = { removeModel(index) }) {
                    ProviderTextField(model.id, "模型 ID", editable) { update(model.copy(id = it)) }
                    ProviderOption("推理档位", model.effort, codexEfforts, editable) { update(model.copy(effort = it)) }
                }
            }
        }
        item(key = "save") {
            error?.let { AiError(it, dismissError) }
            formError?.let { Text(it, color = TbColors.Danger) }
            Button(onClick = {
                formError = null
                dismissError()
                val input = try {
                    draft.saveInput(apiKey, fetchedModels)
                } catch (e: IllegalArgumentException) {
                    formError = e.userMessage()
                    return@Button
                }
                save(draft, input)
            }, modifier = Modifier.fillMaxWidth(), enabled = editable) { Text(if (busy) "正在保存…" else "保存配置") }
        }
    }
}

@Composable
private fun ProviderTextField(value: String, label: String, enabled: Boolean, type: KeyboardType = KeyboardType.Text, change: (String) -> Unit) {
    OutlinedTextField(value, change, Modifier.fillMaxWidth(), enabled = enabled, label = { Text(label) },
        singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = type))
}

@Composable
private fun ProviderOption(label: String, value: String, options: List<String>, enabled: Boolean,
    emptyLabel: String = "CLI 默认", change: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        OutlinedButton(onClick = { expanded = true }, enabled = enabled) { Text("$label：${value.ifEmpty { emptyLabel }}") }
        DropdownMenu(expanded = expanded && enabled, onDismissRequest = { expanded = false }) {
            options.forEach { option ->
                DropdownMenuItem(text = { Text(option.ifEmpty { emptyLabel }) }, onClick = { expanded = false; change(option) })
            }
        }
    }
}

@Composable
private fun ProviderModelCard(
    index: Int, defaultIndex: Int, editable: Boolean, enabledModel: Boolean, canClearDefault: Boolean,
    selectDefault: () -> Unit, remove: () -> Unit, content: @Composable ColumnScope.() -> Unit,
) {
    val selected = index == defaultIndex
    AiCard {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            content()
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = selectDefault, enabled = editable && enabledModel && (!selected || canClearDefault)) {
                    Text(if (!selected) "设为默认模型" else if (canClearDefault) "清除默认标记" else "默认模型")
                }
                TextButton(onClick = remove, enabled = editable) { Text("移除", color = TbColors.Danger) }
            }
        }
    }
}
