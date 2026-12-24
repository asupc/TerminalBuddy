import { useEffect } from 'react';
import { DESKTOP_OPEN_SESSIONS_EVENT, listenTauri } from '../services/tauri';
import { isWebBackend } from '../services/platform';
import { syncDesktopOpenTabs } from '../services/desktopOpenTabsSync';

/**
 * 远端（浏览器或桌面远程工作区）实时跟随桌面端新打开的原生会话标签。
 *
 * 首次同步由 App 启动恢复流程末尾的 `startDesktopOpenTabsSync` 触发；在此之前到达的
 * `web-connected` 或集合事件都会被 `syncDesktopOpenTabs` 忽略，避免抢先写入导致
 * `restoreNativeAgentTabs` 跳过本地 `web_saved_tabs` 恢复。WS 重连时再走一次增量对账。
 */
export function useDesktopOpenTabsSync() {
  useEffect(() => {
    if (!isWebBackend()) return;
    let disposed = false;
    const trigger = () => {
      if (!disposed) void syncDesktopOpenTabs();
    };
    const unlistenChanged = listenTauri(DESKTOP_OPEN_SESSIONS_EVENT, trigger);
    const unlistenConnected = listenTauri('web-connected', trigger);
    return () => {
      disposed = true;
      void unlistenChanged.then(off => off());
      void unlistenConnected.then(off => off());
    };
  }, []);
}
