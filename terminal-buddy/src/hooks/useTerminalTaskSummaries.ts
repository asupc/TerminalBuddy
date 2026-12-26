import { useEffect, useRef } from 'react';
import { getCurrentWindow } from '../services/remoteWorkspace/window';
import { useAppStore } from '../stores/appStore';
import { isBrowserClient, isWebBackend } from '../services/platform';
import { waitForCriticalStartup } from '../services/remoteBootstrap';
import { refreshTaskSummaries, terminalDisplayTitle, useTaskSummaryStore } from '../stores/taskSummaryStore';
import { onPageVisible } from '../utils/visibility';

export function useTerminalTaskSummaries() {
  const ids = useAppStore(state => state.sessions.filter(session => session.sessionType !== 'editor' && !session.starting).map(session => session.id).sort().join(','));
  const activeSession = useAppStore(state => state.sessions.find(session => session.id === state.activeSessionId));
  const specialTab = useAppStore(state => state.activeSpecialTab);
  const enabled = useTaskSummaryStore(state => state.enabled);
  const task = useTaskSummaryStore(state => activeSession ? state.summaries[activeSession.id] : undefined);
  const baseTitle = useRef(document.title || 'TerminalBuddy');
  const titleChanged = useRef(false);

  useEffect(() => {
    let disposed = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pollIntervalMs = isWebBackend() ? 6_000 : 4_000;
    const refresh = async () => {
      if (disposed || busy || document.hidden) return;
      // 没有任何终端会话时无需周期性轮询，避免远程慢网下空转打请求；
      // 有会话打开或设置变更事件到达时会立即刷新。
      if (!ids) return;
      busy = true;
      clearTimeout(timer);
      try {
        await refreshTaskSummaries(ids.split(','));
      } catch {
        // 暂时离线时保留已显示的摘要，下一次自动重试。
      } finally {
        busy = false;
        if (!disposed && !document.hidden && ids) timer = setTimeout(refresh, pollIntervalMs);
      }
    };
    const refreshOnSettingsChange = () => {
      if (ids) void refresh();
      else void refreshTaskSummaries([]).catch(() => {});
    };
    void waitForCriticalStartup().then(() => {
      if (!disposed) void refresh();
    });
    const unlistenVisible = onPageVisible(() => { void refresh(); });
    window.addEventListener('terminal-task-summary-changed', refreshOnSettingsChange);
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      clearTimeout(timer);
      unlistenVisible();
      window.removeEventListener('terminal-task-summary-changed', refreshOnSettingsChange);
      window.removeEventListener('focus', refresh);
    };
  }, [ids]);

  const title = enabled && task && activeSession && !specialTab
    ? terminalDisplayTitle(activeSession.profileName, task, activeSession.manualTitle)
    : null;
  useEffect(() => {
    // 浏览器标签页由主页标题设置管理，任务摘要只更新桌面窗口标题。
    if (isBrowserClient()) return;
    if (!title && !titleChanged.current) return;
    if (title && !titleChanged.current) baseTitle.current = document.title || 'TerminalBuddy';
    titleChanged.current = title !== null;
    void getCurrentWindow().setTitle(title ? `${title} — ${baseTitle.current}` : baseTitle.current).catch(() => {});
  }, [title]);
}
