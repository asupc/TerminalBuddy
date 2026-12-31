package com.terminalbuddy.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.terminalbuddy.android.data.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun AiProviderManagementScreen(
    admin: AiProviderAdmin, catalog: List<AiProvider>, back: () -> Unit, configurationChanged: () -> Unit,
) {
    var section by remember { mutableIntStateOf(0) }
    val agent = ManagedAgent.entries.getOrNull(section)
    var snapshot by remember(agent) { mutableStateOf<ManagedProviders?>(null) }
    var error by remember(agent) { mutableStateOf<String?>(null) }
    var notice by remember(agent) { mutableStateOf<String?>(null) }
    var busy by remember(agent) { mutableStateOf(agent != null) }
    var editor by remember(agent) { mutableStateOf<ProviderDraft?>(null) }
    var deleteTarget by remember(agent) { mutableStateOf<ProviderDraft?>(null) }
    val scope = rememberCoroutineScope()
    val onConfigurationChanged by rememberUpdatedState(configurationChanged)

    suspend fun load(current: ManagedAgent) {
        busy = true
        error = null
        try {
            snapshot = admin.list(current)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = if (e is ApiException && e.code == 404) "当前服务不支持此供应商管理接口，请更新服务端"
                else e.userMessage()
        } finally {
            busy = false
        }
    }
    LaunchedEffect(agent) { if (agent != null) load(agent) }

    fun mutate(success: String, action: suspend () -> Unit) {
        if (agent == null || busy) return
        busy = true
        error = null
        notice = null
        scope.launch {
            try {
                action()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.userMessage()
                busy = false
                return@launch
            } finally {
                // 部分服务端操作可能已保存配置、随后写默认配置失败，目录仍需重新读取。
                onConfigurationChanged()
            }
            editor = null
            notice = success
            snapshot = null
            load(agent)
        }
    }

    val draft = editor
    val navigateBack: () -> Unit = {
        if (draft == null) back() else if (!busy) {
            editor = null
            error = null
        }
    }
    BackHandler(enabled = draft != null || (busy && snapshot != null), onBack = {
        if (!busy) navigateBack()
    })
    Column(Modifier.fillMaxSize().navigationBarsPadding()) {
        AiSubpageHeader(if (draft == null) "Agent 供应商与模型" else "${draft.agent.label} · ${if (draft.id.isEmpty()) "新增供应商" else "编辑供应商"}", {
            if (!busy || (draft == null && snapshot == null)) navigateBack()
        })
        if (draft != null) {
            AiProviderEditor(
                initial = draft, admin = admin, busy = busy, error = error, dismissError = { error = null },
                save = { edited, input -> mutate("已保存供应商与模型") { admin.save(edited, input) } },
            )
        } else {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                (ManagedAgent.entries.map { it.label } + "Antigravity").forEachIndexed { index, label ->
                    FilterChip(
                        selected = index == section, onClick = { section = index },
                        label = { Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        enabled = !busy || snapshot == null,
                    )
                }
            }
            val providers = snapshot?.providers.orEmpty()
            if (agent == ManagedAgent.Codex) {
                CodexAccountCard(
                    admin = admin, customDefault = providers.any { it.isDefault },
                    enabled = !busy && snapshot != null && snapshot?.configError == null,
                    onSignedIn = onConfigurationChanged,
                    modifier = Modifier.padding(horizontal = 16.dp).padding(bottom = 8.dp),
                )
            }
            LazyColumn(
                modifier = Modifier.fillMaxWidth().weight(1f),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (agent == null) {
                    item {
                        Text("Antigravity 通过服务端的 Google 账号运行，模型由 CLI 提供，不能手动添加 API 供应商或模型。",
                            style = MaterialTheme.typography.bodyMedium, color = TbColors.TextMuted)
                    }
                    items(catalog.filter { it.agent == "antigravity" }, key = { it.id }) { provider ->
                        AiCard {
                            Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(provider.name, style = MaterialTheme.typography.titleMedium)
                                if (provider.isDefault) Text("默认账号", color = TbColors.TextMuted)
                                provider.launchModels.forEach { Text(it.label, color = TbColors.TextMuted) }
                            }
                        }
                    }
                } else {
                    item {
                        Text("配置保存在当前服务，桌面与网页端共用。修改不会批量替换已有会话的模型选择。",
                            style = MaterialTheme.typography.bodyMedium, color = TbColors.TextMuted)
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = {
                                error = null
                                notice = null
                                editor = ProviderDraft(agent, sortIndex = (providers.maxOfOrNull { it.sortIndex } ?: -1) + 1)
                            }, enabled = !busy && snapshot != null) { Text("新增供应商") }
                            TextButton(onClick = { scope.launch { load(agent) } }, enabled = !busy) { Text("刷新") }
                        }
                        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                        notice?.let { Text(it, color = TbColors.TextMuted) }
                        error?.let { AiError(it) { error = null } }
                        snapshot?.configError?.let { Text(it, color = TbColors.Danger) }
                        if (snapshot != null && providers.isEmpty()) Text("尚未配置 ${agent.label} API 供应商", color = TbColors.TextMuted)
                    }
                    items(providers, key = { it.id }) { provider ->
                        ProviderSummary(
                            provider, enabled = !busy,
                            edit = { error = null; notice = null; editor = provider },
                            changeDefault = {
                                mutate(if (provider.isDefault) "已取消默认供应商" else "已设为默认供应商") {
                                    admin.changeDefault(provider)
                                }
                            },
                            delete = { deleteTarget = provider },
                        )
                    }
                }
            }
        }
    }
    deleteTarget?.let { provider ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("删除供应商？") },
            text = { Text("确定删除「${provider.name}」？引用此供应商的会话在再次启动时可能需要重新选择模型。") },
            confirmButton = {
                TextButton(onClick = {
                    deleteTarget = null
                    mutate("已删除供应商") { admin.delete(provider) }
                }) { Text("删除", color = TbColors.Danger) }
            },
            dismissButton = { TextButton(onClick = { deleteTarget = null }) { Text("取消") } },
        )
    }
}

@Composable
private fun ProviderSummary(
    provider: ProviderDraft, enabled: Boolean, edit: () -> Unit, changeDefault: () -> Unit, delete: () -> Unit,
) {
    AiCard {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(provider.name + if (provider.isDefault) " · 默认供应商" else "", style = MaterialTheme.typography.titleMedium)
            Text(provider.baseUrl, color = TbColors.TextMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
            val count = if (provider.agent == ManagedAgent.Claude) provider.claudeModels.count { it.enabled } else provider.codexModels.size
            Text("$count 个启动项" + if (provider.keySet) " · 密钥尾号 ${provider.keyTail}" else " · 未配置密钥",
                color = TbColors.TextMuted, style = MaterialTheme.typography.bodySmall)
            if (provider.defaultModel.isNotBlank()) Text("默认模型：${provider.defaultModel}", color = TbColors.TextMuted)
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = edit, enabled = enabled) { Text("编辑") }
                TextButton(onClick = changeDefault, enabled = enabled) { Text(if (provider.isDefault) "取消默认" else "设为默认") }
                TextButton(onClick = delete, enabled = enabled) { Text("删除", color = TbColors.Danger) }
            }
        }
    }
}
