import { aiSessionList, type AiSession } from './tauri/aiChat';
import { nativeAgentTabKey, useAppStore, type NativeAgentTab } from '../stores/appStore';

export interface DesktopOpenTabsSyncDeps {
  listSessions: () => Promise<AiSession[]>;
  getOpenSessionIds: () => Set<string>;
  addAgentTab: (tab: NativeAgentTab) => void;
}

function toNativeAgentTab(session: AiSession): NativeAgentTab {
  return {
    key: nativeAgentTabKey(session.id),
    shape: 'native',
    sessionId: session.id,
    title: session.title || '新对话',
    provider: session.provider === 'codex' ? 'codex' : session.provider === 'antigravity' ? 'antigravity' : 'claude',
    projectPath: session.projectPath,
    model: session.model ?? null,
    status: session.status,
    openedAt: Date.now(),
  };
}

/**
 * 网页 / 桌面远程工作区补开桌面端当前已打开的原生会话标签。
 *
 * - `start` 在本地页签恢复完成后调用一次，补齐当时桌面已打开但远端还没有的标签；
 * - 后续 `sync`（桌面集合变化、WS 重连）只补“新进入桌面打开集合”的标签：
 *   远端用户手动关掉某个标签后，不会因为桌面又开了别的标签而被重新加回；
 *   桌面端先关再开（该 ID 离开过集合）时仍会再次补开。
 *
 * 所有拉取经同一条 Promise 链串行执行，避免并发 `sync` 交错写回过期基线。
 * 只调用幂等且不抢焦点的 `addAgentTab`，不会关闭远端已有标签，也不改动桌面标签。
 */
export function createDesktopOpenTabsSync(deps: DesktopOpenTabsSyncDeps) {
  let started = false;
  let lastDesktopIds: Set<string> | null = null;
  let queue: Promise<void> = Promise.resolve();

  const runOnce = async (initial: boolean): Promise<void> => {
    let sessions: AiSession[];
    try {
      sessions = await deps.listSessions();
    } catch (error) {
      // 失败不推进 lastDesktopIds，下一次事件或重连会用同一基线重试。
      console.error('同步桌面端已打开的原生会话失败:', error);
      return;
    }
    const openSessions = sessions.filter(session => session.desktopOpen);
    const nextIds = new Set(openSessions.map(session => session.id));
    const existingIds = deps.getOpenSessionIds();
    for (const session of openSessions) {
      if (existingIds.has(session.id)) continue;
      if (!initial && lastDesktopIds?.has(session.id)) continue;
      deps.addAgentTab(toNativeAgentTab(session));
      existingIds.add(session.id);
    }
    lastDesktopIds = nextIds;
  };

  const start = (): Promise<void> => {
    if (started) return queue;
    started = true;
    const task = queue.then(() => runOnce(true), () => runOnce(true));
    queue = task.catch(() => {});
    return task;
  };

  const sync = (): Promise<void> => {
    if (!started) return Promise.resolve();
    const task = queue.then(() => runOnce(false), () => runOnce(false));
    queue = task.catch(() => {});
    return task;
  };

  return { start, sync };
}

const defaultSync = createDesktopOpenTabsSync({
  listSessions: async () => {
    const sessions = await aiSessionList();
    useAppStore.getState().syncAgentSessionLineage(sessions);
    return sessions;
  },
  getOpenSessionIds: () => new Set(
    useAppStore.getState().agentTabs
      .filter((tab): tab is NativeAgentTab => tab.shape === 'native')
      .map(tab => tab.sessionId),
  ),
  addAgentTab: tab => useAppStore.getState().addAgentTab(tab),
});

export const startDesktopOpenTabsSync = defaultSync.start;
export const syncDesktopOpenTabs = defaultSync.sync;
