package com.terminalbuddy.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.unit.dp
import com.terminalbuddy.android.data.AiProviderAdmin
import com.terminalbuddy.android.data.CodexLoginStatus
import com.terminalbuddy.android.data.userMessage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

@Composable
internal fun CodexAccountCard(
    admin: AiProviderAdmin, customDefault: Boolean, enabled: Boolean, onSignedIn: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var signedIn by remember(admin) { mutableStateOf<Boolean?>(null) }
    var error by remember(admin) { mutableStateOf<String?>(null) }
    var state by remember(admin) { mutableStateOf<CodexLoginStatus?>(null) }
    var loginId by remember(admin) { mutableStateOf<String?>(null) }
    var canceling by remember(admin) { mutableStateOf(false) }
    var attempt by remember(admin) { mutableIntStateOf(0) }
    var refresh by remember(admin) { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    val signedInCallback by rememberUpdatedState(onSignedIn)
    val pending = state?.status == "starting" || state?.status == "authorize"

    LaunchedEffect(admin, refresh) {
        try {
            signedIn = admin.codexSignedIn()
            error = null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            signedIn = null
            error = e.userMessage()
        }
    }
    LaunchedEffect(admin, attempt) {
        if (attempt == 0) return@LaunchedEffect
        var id: String? = null
        var finished = false
        try {
            // 领到请求 ID 再响应离开界面的取消，确保服务端不会留下无人跟踪的登录。
            withContext(NonCancellable) { id = admin.startCodexLogin() }
            val current = checkNotNull(id)
            loginId = current
            while (true) {
                val next = admin.codexLoginStatus(current)
                state = next
                if (next.status != "starting" && next.status != "authorize") {
                    finished = true
                    refresh++
                    if (next.status == "succeeded") signedInCallback()
                    break
                }
                delay(1200)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            state = CodexLoginStatus("failed", message = e.userMessage())
        } finally {
            loginId = null
            val current = id
            if (!finished && current != null) withContext(NonCancellable) {
                withTimeoutOrNull(3000) {
                    try {
                        admin.cancelCodexLogin(current)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) { /* 服务端也有登录超时。 */ }
                }
            }
        }
    }

    OutlinedCard(modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("ChatGPT 官方登录", style = MaterialTheme.typography.titleMedium)
            Text(when (signedIn) { true -> "已登录"; false -> "未登录"; null -> "未确认登录状态" }, color = TbColors.TextMuted)
            if (customDefault) Text("当前使用 API 供应商。取消默认后，新开的 Codex 会话可使用 ChatGPT 登录。")
            when (state?.status) {
                "starting" -> Text("正在启动 Codex 授权…")
                "authorize" -> {
                    Text("请在 ChatGPT 安全设置中启用设备码登录，再打开授权页输入：")
                    state?.userCode?.let { code -> SelectionContainer { Text(code) } }
                    state?.url?.let { url ->
                        TextButton(onClick = {
                            try { uriHandler.openUri(url) } catch (_: Exception) { error = "无法打开官方授权页" }
                        }) { Text("打开官方授权页") }
                    }
                }
                "succeeded" -> Text("已确认 ChatGPT 登录；重新启动已有会话后生效。")
                "canceled" -> Text("已取消授权。")
                "failed" -> Text(state?.message ?: "Codex 授权失败，请重试", color = TbColors.Danger)
            }
            error?.let { Text(it, color = TbColors.Danger) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (pending) {
                    TextButton(enabled = loginId != null && !canceling, onClick = {
                        val id = loginId ?: return@TextButton
                        canceling = true
                        scope.launch {
                            try { admin.cancelCodexLogin(id) }
                            catch (e: CancellationException) { throw e }
                            catch (e: Exception) { error = e.userMessage(); canceling = false }
                        }
                    }) { Text(if (canceling) "正在取消…" else "取消授权") }
                } else {
                    OutlinedButton(enabled = enabled && !customDefault, onClick = {
                        error = null
                        canceling = false
                        state = CodexLoginStatus("starting")
                        attempt++
                    }) { Text(if (signedIn == true) "重新登录" else "使用 ChatGPT 登录") }
                    TextButton(onClick = { error = null; refresh++ }) { Text("刷新状态") }
                }
            }
        }
    }
}
