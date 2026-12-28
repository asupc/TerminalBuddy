import { useEffect } from 'react';
import { AI_SESSION_UPDATE_EVENT, listenTauri, type AiSessionUpdateFrame } from '../services/tauri';
import { useAppStore, type NativeAgentTab } from '../stores/appStore';

const ACTIVE_STATUSES = new Set(['running', 'background', 'stopping']);

/** 原生 AI 会话完成任务时打「未读」标记并刷新任务排序时间；打开标签自动清除未读。 */
export function applyNativeAgentStatusToTab(
  tab: NativeAgentTab,
  nextStatus: string,
  sessionUpdatedAt?: number,
): void {
  const prevStatus = tab.status ?? '';
  const store = useAppStore.getState();
  const enteringRun = nextStatus === 'running' && !ACTIVE_STATUSES.has(prevStatus);
  const finishingRun = nextStatus === 'idle' && (ACTIVE_STATUSES.has(prevStatus) || prevStatus === 'approval');
  const patch: { status: string; lastActiveAt?: number } = { status: nextStatus };
  if (enteringRun || finishingRun) {
    patch.lastActiveAt = typeof sessionUpdatedAt === 'number' && sessionUpdatedAt > 0 ? sessionUpdatedAt : Date.now();
  }
  store.updateAgentTab(tab.key, patch);

  const unreadKey = `a:${tab.key}`;
  if (finishingRun) {
    const viewingActive = store.activeSpecialTab === 'agent-chat' && store.activeAgentTabKey === tab.key;
    const windowFocused = typeof document === 'undefined'
      || typeof document.hasFocus !== 'function'
      || document.hasFocus();
    if (!(viewingActive && windowFocused)) store.markTaskUnread(unreadKey);
  } else if (enteringRun) {
    store.markTaskRead(unreadKey);
  }
}

/**
 * 原生会话状态全局同步。
 *
 * 聊天页只在标签处于激活状态时挂载，切到别的标签后就收不到 `ai-session-update`，
 * 标签栏上的呼吸灯会停在上一次状态（执行中一直亮，或已结束仍在闪）。
 * 这里在应用根节点常驻订阅，只把状态回写到对应的原生会话标签；
 * 标题与模型仍由聊天页负责，避免流式期间重复写持久化。
 */
export function useAgentTabStatusSync() {
  useEffect(() => {
    let disposed = false;
    const unlisten = listenTauri<AiSessionUpdateFrame>(AI_SESSION_UPDATE_EVENT, frame => {
      if (disposed) return;
      const session = frame.session;
      if (!session?.id || !session.status) return;
      const store = useAppStore.getState();
      store.syncAgentSessionLineage([session]);
      const tab = store.agentTabs.find(item => item.shape === 'native' && item.sessionId === session.id);
      if (!tab || tab.shape !== 'native' || tab.status === session.status) return;
      applyNativeAgentStatusToTab(tab, session.status, session.updatedAt);
    });
    return () => {
      disposed = true;
      void unlisten.then(off => off());
    };
  }, []);
}
