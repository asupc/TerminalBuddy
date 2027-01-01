package com.terminalbuddy.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedContentTransitionScope
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.IntOffset
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.terminalbuddy.android.AiViewModel
import com.terminalbuddy.android.ServerDecisionViewModel
import com.terminalbuddy.android.data.OrchestrationNavigationTarget
import com.terminalbuddy.android.notifications.AiNotificationTarget
import com.terminalbuddy.android.notifications.ServerNotificationTarget

private enum class RootPage { Home, AiConversation }

/**
 * 根导航：首页始终在下层，二级会话页从右侧滑入。
 * Ai 会话页的转场与状态恢复方式移植自葫芦娃 Android `ui/HuluwaRoot.kt`。
 */
@Composable
fun TerminalBuddyRoot(
    aiVm: AiViewModel = viewModel(), notificationTarget: AiNotificationTarget? = null,
    onNotificationConsumed: () -> Unit = {}, simplified: Boolean = false,
    onSimplifiedChange: (Boolean) -> Unit = {},
    serverNotificationTarget: ServerNotificationTarget? = null,
    onServerNotificationConsumed: () -> Unit = {},
    serverDecisionVm: ServerDecisionViewModel = viewModel(),
) {
    val aiUi by aiVm.state.collectAsStateWithLifecycle()
    val serverNotificationReady by aiVm.serverNotificationReady.collectAsStateWithLifecycle()
    val holder = rememberSaveableStateHolder()
    // 终端 Agent 对话页发起的受控决策请求：与通知点击共用根节点唯一的 ServerDecisionHost，
    // 对话页不实例化第二个 Host，点击也不伪装成 Activity 通知模型。
    var agentDecisionRequest by remember { mutableStateOf<ServerNotificationTarget?>(null) }
    // 编排通知点击后的精确导航目标：打开对应会话并聚焦任务/尝试/门/交付，由对话页编排面板消费一次。
    var orchestrationNavigation by remember { mutableStateOf<OrchestrationNavigationTarget?>(null) }
    LaunchedEffect(notificationTarget) {
        notificationTarget?.let {
            aiVm.openNotification(it)
            onNotificationConsumed()
        }
    }
    // 服务端通知可能属于其他已登录账号：先由 ViewModel 完成账号切换，再交给 ServerDecisionHost。
    LaunchedEffect(serverNotificationTarget) {
        serverNotificationTarget?.let {
            aiVm.openServerNotification(it)
            onServerNotificationConsumed()
        }
    }
    // 页面实时流跟随前台生命周期；后台通知由独立任务监听服务维护。
    val aiActive = aiUi.authenticated
    LifecycleStartEffect(aiActive) {
        aiVm.setVisible(true)
        onStopOrDispose { aiVm.setVisible(false) }
    }
    BackHandler(aiActive && aiUi.selected != null) { aiVm.closeSession() }
    val page = if (aiActive && aiUi.selected != null) RootPage.AiConversation else RootPage.Home
    // 退场动画期间 closeSession() 已清空 selected，保留最后一次快照供正在滑出的页面绘制。
    val aiSnapshot = remember { mutableStateOf(aiUi) }
    SideEffect { if (aiUi.selected != null) aiSnapshot.value = aiUi }
    val pageAiUi = if (aiUi.selected != null) aiUi else aiSnapshot.value
    // 根节点统一铺底色：Compose 的 Column/Box 不会自动绘制 Material 背景，否则会露出窗口默认底色。
    Surface(Modifier.fillMaxSize(), color = TbColors.Canvas) {
        Box(Modifier.fillMaxSize().skinBackground()) {
            AnimatedContent(targetState = page, transitionSpec = { pageSlideTransition() }, label = "页面转场") { destination ->
                if (destination == RootPage.Home) {
                    Box(
                        Modifier.fillMaxSize()
                            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
                    ) {
                        holder.SaveableStateProvider("ai-home") {
                            AiScreen(
                                aiUi, aiVm, simplified = simplified, onSimplifiedChange = onSimplifiedChange,
                                openDecision = { decisionId ->
                                    agentDecisionRequest = ServerNotificationTarget(
                                        decisionId = decisionId, accountId = aiUi.activeAccountId,
                                    )
                                },
                            )
                        }
                    }
                } else {
                    Box(Modifier.fillMaxSize()) {
                        holder.SaveableStateProvider("ai-session:${pageAiUi.activeAccountId}:${pageAiUi.selected?.id}") {
                            AiConversationScreen(
                                pageAiUi, aiVm,
                                orchestrationFocus = orchestrationNavigation?.takeIf { it.sessionId == pageAiUi.selected?.id },
                                onOrchestrationFocusConsumed = { orchestrationNavigation = null },
                            )
                        }
                    }
                }
            }
            ServerDecisionHost(
                vm = serverDecisionVm,
                openRequest = serverNotificationReady ?: agentDecisionRequest,
                onRequestConsumed = {
                    agentDecisionRequest = null
                    aiVm.consumeServerNotification()
                    onServerNotificationConsumed()
                },
                activeAccountId = aiUi.activeAccountId,
                onOpenOrchestration = { target ->
                    orchestrationNavigation = target
                    if (aiUi.selected?.id != target.sessionId) aiVm.open(target.sessionId)
                },
            )
        }
    }
}

/**
 * 与桌面端网页一致的页面转场：前进时新页从右滑入、旧页向左让出 1/4 宽度；返回时反向。
 * 时长 320ms，缓动曲线取网页端的 cubic-bezier(.32,.72,0,1)。
 */
private fun AnimatedContentTransitionScope<RootPage>.pageSlideTransition(): ContentTransform {
    val forward = targetState != RootPage.Home
    val spec = tween<IntOffset>(durationMillis = 320, easing = CubicBezierEasing(.32f, .72f, 0f, 1f))
    val enter = slideInHorizontally(spec) { width -> if (forward) width else -width / 4 }
    val exit = slideOutHorizontally(spec) { width -> if (forward) -width / 4 else width }
    return enter togetherWith exit
}
