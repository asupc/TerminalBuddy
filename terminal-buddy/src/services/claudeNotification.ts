import { getCurrentWindow } from '@tauri-apps/api/window';
import { useAppStore } from '../stores/appStore';
import { getAppSettings } from '../utils/settings';
import { waitForCriticalStartup } from './remoteBootstrap';
import {
  getPendingClaudeHookDecisions,
  onClaudeHookDecision,
  onClaudeHookDecisionExpired,
  onClaudeHookDecisionResolved,
  onClaudeHookTerminalEvent,
  onClaudeNotificationActivated,
  showClaudeCodeNotification as showNativeNotification,
  type ClaudeHookDecisionEvent,
  type ClaudeHookTerminalEvent,
} from './tauri';

type NotificationGuard = () => boolean;

interface PendingNotification {
  token: number;
}

interface CompletionNotificationDetails {
  eventId: string;
  terminalId: string;
  phase: 'completed' | 'failed';
  taskTitle?: string;
  summary?: string;
  provider?: 'claude' | 'codex' | 'antigravity';
}

const pendingCompletionNotifications = new Map<string, PendingNotification>();
const pendingAttentionNotifications = new Map<
  string,
  PendingNotification & { terminalId: string }
>();
const claudeActivityExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
let notificationToken = 0;
let activeNotificationRuntimeToken = 0;
const CLAUDE_RUNNING_STALE_MS = 30 * 60 * 1_000;

async function focusTerminal(terminalId: string): Promise<void> {
  const store = useAppStore.getState();
  if (!store.sessions.some(session => session.id === terminalId)) return;

  if (store.splitMode !== 'off' && !store.splitSlots.some(slot => slot.sessionId === terminalId)) {
    store.placeSessionInSplitSlot(terminalId);
  } else {
    store.setActiveSession(terminalId);
  }

  const appWindow = getCurrentWindow();
  await appWindow.unminimize().catch(() => {});
  await appWindow.show().catch(() => {});
  await appWindow.setFocus().catch(() => {});
}

async function appIsInForeground(): Promise<boolean> {
  const appWindow = getCurrentWindow();
  const [focused, minimized, visible] = await Promise.all([
    appWindow.isFocused().catch(() => false),
    appWindow.isMinimized().catch(() => true),
    appWindow.isVisible().catch(() => false),
  ]);
  return focused && visible && !minimized;
}

function terminalIsBeingViewed(terminalId: string, appInForeground: boolean): boolean {
  if (!appInForeground) return false;
  const store = useAppStore.getState();
  if (store.activeSpecialTab !== null) return false;
  return store.activeSessionId === terminalId
    || (store.splitMode !== 'off' && store.splitSlots.some(slot => slot.sessionId === terminalId));
}

function terminalName(terminalId: string): string | null {
  return useAppStore.getState().sessions.find(item => item.id === terminalId)?.profileName ?? null;
}

async function showStructuredDecisionNotification(decision: ClaudeHookDecisionEvent, isCurrent: NotificationGuard): Promise<void> {
  const name = terminalName(decision.terminalId);
  if (!name) return;
  const appInForeground = await appIsInForeground();
  if (!isCurrent()) return;
  if (getAppSettings().claudeDecisionNotifications && !appInForeground) {
    await showNativeNotification(decision.terminalId, name, 'question')
      .catch(error => console.error('发送 Claude Code 决策通知失败:', error));
  }
}

async function showAttentionNotification(event: ClaudeHookTerminalEvent, isCurrent: NotificationGuard): Promise<void> {
  const settings = getAppSettings();
  const nativeEnabled = settings.claudeDecisionNotifications;
  if (!nativeEnabled) return;

  const name = terminalName(event.terminalId);
  if (!name) return;
  const appInForeground = await appIsInForeground();
  if (!isCurrent()) return;
  const isPermission = event.notificationType === 'permission_prompt';
  if (!appInForeground) {
    await showNativeNotification(event.terminalId, name, isPermission ? 'confirmation' : 'question')
      .catch(error => console.error('发送 Claude Code 待处理通知失败:', error));
  }
}

async function showCompletionNotification(
  details: CompletionNotificationDetails,
  isCurrent: NotificationGuard,
): Promise<void> {
  const { terminalId, phase } = details;
  const settings = getAppSettings();
  const nativeEnabled = settings.claudeCompletionNotifications;
  if (!nativeEnabled) return;
  const appInForeground = await appIsInForeground();
  if (!isCurrent()) return;

  const name = terminalName(terminalId);
  if (!name) return;
  const isBeingViewed = terminalIsBeingViewed(terminalId, appInForeground);
  const failed = phase === 'failed';
  const agentName = details.provider === 'codex' ? 'Codex' : details.provider === 'antigravity' ? 'Antigravity' : 'Claude Code';
  const taskTitle = details.taskTitle?.trim();
  const title = taskTitle
    ? `${failed ? '任务失败' : '任务完成'}：${taskTitle}`
    : failed ? `${agentName} 任务执行失败` : `${agentName} 任务已完成`;
  const summary = details.summary?.trim()
    || (failed ? `${agentName} 未能完成当前任务。` : `${agentName} 已完成当前任务。`);
  if (nativeEnabled && !isBeingViewed) {
    await showNativeNotification(terminalId, name, failed ? 'failed' : 'completed', title, summary)
      .catch(error => console.error('发送 Claude Code 任务结束通知失败:', error));
  }
}

function scheduleAttention(
  key: string,
  terminalId: string,
  callback: (isCurrent: NotificationGuard) => Promise<void>,
): void {
  cancelAttention(key);
  const token = ++notificationToken;
  const isCurrent = () => pendingAttentionNotifications.get(key)?.token === token;
  pendingAttentionNotifications.set(key, { terminalId, token });
  void callback(isCurrent).finally(() => {
    if (isCurrent()) pendingAttentionNotifications.delete(key);
  });
}

function scheduleStructuredDecision(decision: ClaudeHookDecisionEvent): void {
  scheduleAttention(decision.decisionId, decision.terminalId, isCurrent => showStructuredDecisionNotification(decision, isCurrent));
}

function scheduleCompletion(details: CompletionNotificationDetails): void {
  cancelPendingClaudeCompletion(details.terminalId);
  const token = ++notificationToken;
  const isCurrent = () => pendingCompletionNotifications.get(details.terminalId)?.token === token;
  pendingCompletionNotifications.set(details.terminalId, { token });
  void showCompletionNotification(details, isCurrent).finally(() => {
    if (isCurrent()) pendingCompletionNotifications.delete(details.terminalId);
  });
}

function cancelAttention(key: string): void {
  pendingAttentionNotifications.delete(key);
}

function cancelAttentionForTerminal(terminalId: string): void {
  for (const [key, pending] of pendingAttentionNotifications) {
    if (pending.terminalId === terminalId) pendingAttentionNotifications.delete(key);
  }
}

function cancelClaudeActivityExpiry(terminalId: string): void {
  const timer = claudeActivityExpiryTimers.get(terminalId);
  if (timer) clearTimeout(timer);
  claudeActivityExpiryTimers.delete(terminalId);
}

function scheduleClaudeActivityExpiry(terminalId: string, expectedUpdatedAt: number): void {
  cancelClaudeActivityExpiry(terminalId);
  const timer = setTimeout(() => {
    if (claudeActivityExpiryTimers.get(terminalId) !== timer) return;
    claudeActivityExpiryTimers.delete(terminalId);
    useAppStore.getState().expireClaudeHookActivity(terminalId, expectedUpdatedAt);
  }, CLAUDE_RUNNING_STALE_MS);
  claudeActivityExpiryTimers.set(terminalId, timer);
}

export function cancelPendingClaudeCompletion(terminalId: string): void {
  pendingCompletionNotifications.delete(terminalId);
}

export function cancelPendingClaudeNotifications(terminalId: string): void {
  cancelPendingClaudeCompletion(terminalId);
  cancelAttentionForTerminal(terminalId);
  cancelClaudeActivityExpiry(terminalId);
}

export function handleClaudeTerminalInputActivity(terminalId: string): void {
  cancelPendingClaudeNotifications(terminalId);
  const store = useAppStore.getState();
  store.handleTerminalInputActivity(terminalId);
  const current = useAppStore.getState().terminalActivities[terminalId];
  if (current && current.runtimeKind !== 'shell' && current.phase === 'running') {
    scheduleClaudeActivityExpiry(terminalId, current.updatedAt);
  }
}

export function applyTerminalEvent(event: ClaudeHookTerminalEvent, notify = true): void {
  notify = notify && event.eventName !== 'CodexTranscriptSnapshot' && event.eventName !== 'AntigravityTranscriptSnapshot';
  const store = useAppStore.getState();
  if (event.phase === 'ended') {
    if (!store.endClaudeHookSession(event.terminalId, event.occurredAt)) return;
    if (event.sessionId && event.provider !== 'codex' && event.provider !== 'antigravity') {
      store.setClaudeSessionId(event.terminalId, event.sessionId);
    }
    cancelAttentionForTerminal(event.terminalId);
    cancelClaudeActivityExpiry(event.terminalId);
    return;
  }
  // 事件摘要进活动态（总览面板 / 指示灯 tooltip）；Stop/StopFailure 带 taskTitle/summary
  const details = {
    provider: event.provider ?? 'claude',
    taskTitle: event.taskTitle,
    summary: event.summary ?? event.message,
  };
  if (!store.applyClaudeHookActivity(event.terminalId, event.phase, event.occurredAt, details)) return;
  if (event.sessionId) {
    if (event.provider === 'codex' || event.provider === 'antigravity') {
      const existing = store.agentSessionBindings[event.terminalId];
      store.setAgentSessionBinding(event.terminalId, existing?.provider === event.provider && existing.sessionId === event.sessionId
        ? existing : { provider: event.provider, sessionId: event.sessionId });
    } else {
      store.setClaudeSessionId(event.terminalId, event.sessionId);
    }
  }
  if (event.phase === 'idle') {
    // 转录中的用户中断不会触发 Stop；退回空闲时清除执行过期计时和待发送通知。
    cancelPendingClaudeNotifications(event.terminalId);
  } else if (event.phase === 'running') {
    cancelPendingClaudeCompletion(event.terminalId);
    cancelAttentionForTerminal(event.terminalId);
    scheduleClaudeActivityExpiry(event.terminalId, event.occurredAt);
  } else if (event.phase === 'attention') {
    cancelClaudeActivityExpiry(event.terminalId);
    cancelPendingClaudeCompletion(event.terminalId);
    if (notify && event.eventName === 'Notification') {
      scheduleAttention(event.eventId, event.terminalId, isCurrent => showAttentionNotification(event, isCurrent));
    }
  } else if (event.phase === 'completed' || event.phase === 'failed') {
    cancelClaudeActivityExpiry(event.terminalId);
    cancelAttentionForTerminal(event.terminalId);
    // 实时完成事件给会话打上「未读」标记（后台快照轮询 notify=false 不打标，避免切会话时误报）；
    // 若用户正聚焦看着该终端则不标记。打开/切到该标签会自动清除未读。
    if (notify && event.phase === 'completed') {
      const viewingActive = store.activeSpecialTab === null
        && (store.activeSessionId === event.terminalId
          || (store.splitMode !== 'off' && store.splitSlots.some(slot => slot.sessionId === event.terminalId)));
      const windowFocused = typeof document === 'undefined'
        || typeof document.hasFocus !== 'function'
        || document.hasFocus();
      if (!(viewingActive && windowFocused)) {
        store.markTaskUnread(`t:${event.terminalId}`);
      }
    }
    if (notify) scheduleCompletion({
      eventId: event.eventId,
      terminalId: event.terminalId,
      phase: event.phase,
      taskTitle: event.taskTitle,
      summary: event.summary,
      provider: event.provider,
    });
  } else {
    // idle：后端把 ESC 中断的回合兜底结算为「会话在场」，不再需要 running 过期定时器。
    cancelClaudeActivityExpiry(event.terminalId);
  }
}

export async function initializeClaudeNotificationActions(): Promise<() => void> {
  const runtimeToken = ++activeNotificationRuntimeToken;
  let disposed = false;
  const isActiveRuntime = () => !disposed && activeNotificationRuntimeToken === runtimeToken;
  let initialHydrationDone = false;
  const settledDecisionIds = new Set<string>();
  const listenerResults = await Promise.allSettled([
    onClaudeNotificationActivated(terminalId => {
      if (isActiveRuntime()) void focusTerminal(terminalId);
    }),
    onClaudeHookTerminalEvent(event => {
      if (isActiveRuntime()) applyTerminalEvent(event);
    }),
    onClaudeHookDecision(decision => {
      if (!isActiveRuntime()) return;
      const store = useAppStore.getState();
      if (!store.applyClaudeHookActivity(decision.terminalId, 'attention', decision.occurredAt, {
        summary: decision.questions[0]?.question,
      })) return;
      cancelClaudeActivityExpiry(decision.terminalId);
      scheduleStructuredDecision(decision);
    }),
    onClaudeHookDecisionExpired(payload => {
      if (!isActiveRuntime()) return;
      if (!initialHydrationDone) settledDecisionIds.add(payload.decisionId);
      cancelAttention(payload.decisionId);
    }),
    onClaudeHookDecisionResolved(payload => {
      if (!isActiveRuntime()) return;
      if (!initialHydrationDone) settledDecisionIds.add(payload.decisionId);
      cancelAttention(payload.decisionId);
      const phase = payload.resolution === 'continueInTerminal' ? 'attention' : 'running';
      if (!useAppStore.getState().applyClaudeHookActivity(
        payload.terminalId,
        phase,
        payload.occurredAt,
        payload.resolution === 'continueInTerminal' ? { summary: '决策转回终端处理' } : undefined,
      )) return;
      if (payload.resolution !== 'continueInTerminal') {
        scheduleClaudeActivityExpiry(payload.terminalId, payload.occurredAt);
      } else {
        cancelClaudeActivityExpiry(payload.terminalId);
      }
    }),
  ]);

  const cleanups: Array<() => void> = [];
  let registrationFailed = false;
  let registrationError: unknown;
  for (const result of listenerResults) {
    if (result.status === 'fulfilled') cleanups.push(result.value);
    else {
      registrationFailed = true;
      if (registrationError === undefined) registrationError = result.reason;
    }
  }
  if (registrationFailed) {
    disposed = true;
    cleanups.forEach(cleanup => cleanup());
    if (activeNotificationRuntimeToken === runtimeToken) activeNotificationRuntimeToken++;
    throw registrationError ?? new Error('初始化 Claude 通知监听失败');
  }
  if (!isActiveRuntime()) {
    disposed = true;
    cleanups.forEach(cleanup => cleanup());
    return () => {};
  }

  void waitForCriticalStartup()
    .then(() => {
      if (!isActiveRuntime()) return [];
      return getPendingClaudeHookDecisions();
    })
    .then(decisions => decisions.forEach(decision => {
      if (!isActiveRuntime()) return;
      if (settledDecisionIds.has(decision.decisionId)) return;
      if (!useAppStore.getState().applyClaudeHookActivity(
        decision.terminalId,
        'attention',
        decision.occurredAt,
        undefined,
      )) return;
      scheduleStructuredDecision(decision);
      cancelClaudeActivityExpiry(decision.terminalId);
    }))
    .catch(error => console.error('恢复 Claude Code 待处理决策失败:', error))
    .finally(() => {
      initialHydrationDone = true;
      settledDecisionIds.clear();
    });

  return () => {
    if (disposed) return;
    disposed = true;
    cleanups.forEach(cleanup => cleanup());
    if (activeNotificationRuntimeToken !== runtimeToken) return;
    activeNotificationRuntimeToken++;
    pendingCompletionNotifications.clear();
    pendingAttentionNotifications.clear();
    for (const timer of claudeActivityExpiryTimers.values()) clearTimeout(timer);
    claudeActivityExpiryTimers.clear();
  };
}
