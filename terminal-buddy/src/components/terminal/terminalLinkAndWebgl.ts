import type { MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { WebglAddon } from '@xterm/addon-webgl';
import { openUrl } from '../../services/tauri';
import { showConfirm } from '../../services/dialog';
import { isBrowserClient } from '../../services/platform';
import { bootLog } from '../../utils/bootLog';
import type { TerminalColors } from '../../utils/terminalTheme';

// 半透明皮肤由 terminal-instance 外层统一绘制一次背景。xterm 画布保持透明，
// 避免相同 rgba 在外层与画布上重复合成（例如 45% 两层叠加后视觉接近 70%）。
export const toXtermCanvasTheme = (colors: TerminalColors) => {
  const { lightOptimized: _lightOptimized, canvasBackground, ...theme } = colors;
  return colors.background.startsWith('rgba(')
    ? { ...theme, background: canvasBackground ?? 'rgba(0, 0, 0, 0)' }
    : theme;
};

export function createTerminalLinkOpener(): (event: MouseEvent, rawUri: string) => Promise<void> {
  let linkConfirmInFlight = false;
  return async (event: MouseEvent, rawUri: string) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    const trimmed = rawUri.trim();
    if (!trimmed || linkConfirmInFlight) return;
    try {
      const parsed = new URL(trimmed);
      if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return;
    } catch {
      return;
    }
    linkConfirmInFlight = true;
    try {
      const confirmed = await showConfirm(
        `确定要在浏览器中打开以下链接吗？\n\n${trimmed}\n\n请确认链接来源可信后再访问。`,
        {
          title: '打开外部链接',
          confirmText: '打开链接',
          cancelText: '取消',
          danger: false,
        },
      );
      if (!confirmed) return;
      if (isBrowserClient()) {
        window.open(trimmed, '_blank', 'noopener,noreferrer');
      } else {
        await openUrl(trimmed);
      }
    } catch (err) {
      console.error('Failed to open URL:', err);
    } finally {
      linkConfirmInFlight = false;
    }
  };
}

export interface WebglLifecycleDeps {
  terminal: Terminal;
  terminalId: string;
  isDisposed: () => boolean;
  onScreenRef: MutableRefObject<boolean>;
  webglAddonRef: MutableRefObject<WebglAddon | null>;
  webglRetriesRef: MutableRefObject<number>;
  webglRetryTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  webglDisposeTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  attachWebglRef: MutableRefObject<(() => void) | null>;
}

export function installTerminalWebgl(deps: WebglLifecycleDeps): {
  scheduleIdleAttach: () => () => void;
  cleanup: () => void;
} {
  const {
    terminal,
    terminalId,
    isDisposed,
    onScreenRef,
    webglAddonRef,
    webglRetriesRef,
    webglRetryTimerRef,
    webglDisposeTimerRef,
    attachWebglRef,
  } = deps;

  const detachWebgl = () => {
    if (webglRetryTimerRef.current) {
      clearTimeout(webglRetryTimerRef.current);
      webglRetryTimerRef.current = null;
    }
    if (webglDisposeTimerRef.current) {
      clearTimeout(webglDisposeTimerRef.current);
      webglDisposeTimerRef.current = null;
    }
    const current = webglAddonRef.current;
    if (current) {
      webglAddonRef.current = null;
      try { current.dispose(); } catch { /* ignore during teardown */ }
    }
  };

  const attachWebgl = () => {
    if (isDisposed() || !onScreenRef.current || webglAddonRef.current) return;
    const webglAddon = new WebglAddon();
    webglAddon.onContextLoss(() => {
      if (webglAddonRef.current === webglAddon) webglAddonRef.current = null;
      try { webglAddon.dispose(); } catch {}
      try {
        if (terminal.cols === 0 || terminal.rows === 0) terminal.resize(80, 24);
        terminal.refresh(0, terminal.rows - 1);
      } catch { /* refresh may throw during teardown */ }
      if (isDisposed() || !onScreenRef.current || webglRetriesRef.current >= 5) return;
      webglRetriesRef.current += 1;
      if (webglRetryTimerRef.current) clearTimeout(webglRetryTimerRef.current);
      webglRetryTimerRef.current = setTimeout(() => {
        webglRetryTimerRef.current = null;
        attachWebgl();
      }, 200);
    });
    try {
      terminal.loadAddon(webglAddon);
      webglAddonRef.current = webglAddon;
    } catch {
      try { webglAddon.dispose(); } catch {}
      webglAddonRef.current = null;
    }
  };

  attachWebglRef.current = attachWebgl;

  const scheduleIdleAttach = () => {
    const attachWhenIdle = () => {
      if (isDisposed() || !onScreenRef.current) return;
      const tWebgl = performance.now();
      attachWebgl();
      void bootLog(`initTerminal[${terminalId}]: deferred WebGL addon took ${(performance.now() - tWebgl).toFixed(0)}ms`);
    };
    const idleWindow = window as Window & {
      requestIdleCallback?: Window['requestIdleCallback'];
      cancelIdleCallback?: Window['cancelIdleCallback'];
    };
    if (idleWindow.requestIdleCallback) {
      const idleId = idleWindow.requestIdleCallback(attachWhenIdle, { timeout: 500 });
      return () => idleWindow.cancelIdleCallback?.(idleId);
    }
    const timerId = setTimeout(attachWhenIdle, 50);
    return () => clearTimeout(timerId);
  };

  return {
    scheduleIdleAttach,
    cleanup: () => {
      detachWebgl();
      attachWebglRef.current = null;
    },
  };
}
