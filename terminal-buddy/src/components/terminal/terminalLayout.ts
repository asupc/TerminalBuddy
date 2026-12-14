import type { MutableRefObject, RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import {
  hasTuiInputChrome,
  setForceFit,
  syncImeAnchorOf,
  xtermCoreOf,
} from './terminal-helpers';

export interface TerminalLayoutDeps {
  terminal: Terminal;
  terminalRef: RefObject<HTMLDivElement | null>;
  xtermRef: MutableRefObject<Terminal | null>;
  fitAddonRef: MutableRefObject<FitAddon | null>;
  visibleRef: MutableRefObject<boolean>;
  inAltBufferRef: MutableRefObject<boolean>;
  resizeTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  scrollViewportRef: MutableRefObject<HTMLElement | null>;
  scrollWrapperRef: RefObject<HTMLDivElement | null>;
  scrollThumbRef: RefObject<HTMLDivElement | null>;
  scrollThumbHeightRef: MutableRefObject<number>;
  scrollControlRef: MutableRefObject<{
    onAltBufferChanged: (inAlt: boolean) => void;
    setNormalAway: (away: boolean) => void;
    onAltWheel: (deltaY: number) => void;
    disposeScrollControl: () => void;
  }>;
  isDisposed: () => boolean;
  getWebTakeoverDimensions: () => { rows: number; cols: number } | null;
  queuePtyResize: (rows: number, cols: number, redeclare?: boolean) => void;
  clearAutocomplete: () => void;
}

export function installTerminalLayoutAndScrollbar(deps: TerminalLayoutDeps): () => void {
  const {
    terminal,
    terminalRef,
    xtermRef,
    fitAddonRef,
    visibleRef,
    inAltBufferRef,
    resizeTimerRef,
    scrollViewportRef,
    scrollWrapperRef,
    scrollThumbRef,
    scrollThumbHeightRef,
    scrollControlRef,
    isDisposed,
    getWebTakeoverDimensions,
    queuePtyResize,
    clearAutocomplete,
  } = deps;
  const cleanups: Array<() => void> = [];

  const doFit = (force?: boolean, redeclarePty?: boolean): boolean => {
    if (isDisposed() || !visibleRef.current || !xtermRef.current || !fitAddonRef.current) return false;
    const takeover = getWebTakeoverDimensions();
    if (takeover) {
      if (terminal.rows !== takeover.rows || terminal.cols !== takeover.cols) {
        terminal.resize(takeover.cols, takeover.rows);
      }
      return true;
    }
    if ((inAltBufferRef.current || hasTuiInputChrome(terminal)) && !force) return false;
    const container = terminalRef.current;
    if (container) {
      const rect = container.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return false;
    }
    fitAddonRef.current.fit();
    queuePtyResize(terminal.rows, terminal.cols, redeclarePty);
    return true;
  };

  let imeAnchorSyncRaf: number | null = null;
  const imeAnchorSyncTimers: number[] = [];
  const syncImeAnchorAfterLayout = () => {
    syncImeAnchorOf(terminal)?.();
    if (imeAnchorSyncRaf !== null) cancelAnimationFrame(imeAnchorSyncRaf);
    imeAnchorSyncRaf = requestAnimationFrame(() => {
      imeAnchorSyncRaf = null;
      if (!isDisposed()) syncImeAnchorOf(terminal)?.();
    });
  };

  const syncImeAnchorThroughTuiRedraw = () => {
    syncImeAnchorAfterLayout();
    while (imeAnchorSyncTimers.length > 0) window.clearTimeout(imeAnchorSyncTimers.pop());
    for (const delay of [50, 150]) {
      imeAnchorSyncTimers.push(window.setTimeout(syncImeAnchorAfterLayout, delay));
    }
  };

  const forceFit = (force?: boolean, redeclarePty?: boolean) => {
    if (isDisposed() || !visibleRef.current) return false;
    if (resizeTimerRef.current) {
      clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = null;
    }
    const fitted = doFit(force, redeclarePty);
    if (force) syncImeAnchorThroughTuiRedraw();
    else syncImeAnchorAfterLayout();
    return fitted;
  };

  const DEBOUNCE_THRESHOLD = 200;
  const HORIZONTAL_DEBOUNCE_MS = 100;
  let pendingResizeTimer: ReturnType<typeof setTimeout> | null = null;

  const applyResize = (immediate: boolean) => {
    if (isDisposed() || !visibleRef.current || !xtermRef.current) return;
    if (immediate || xtermRef.current.buffer.normal.length < DEBOUNCE_THRESHOLD) {
      if (pendingResizeTimer) {
        clearTimeout(pendingResizeTimer);
        pendingResizeTimer = null;
      }
      forceFit();
      return;
    }
    if (pendingResizeTimer) clearTimeout(pendingResizeTimer);
    pendingResizeTimer = setTimeout(() => {
      pendingResizeTimer = null;
      if (!isDisposed()) forceFit();
    }, HORIZONTAL_DEBOUNCE_MS);
  };

  const resizeObserver = new ResizeObserver(() => {
    if (!isDisposed() && visibleRef.current && xtermRef.current) applyResize(false);
  });
  const activateTimer = setTimeout(() => {
    if (!isDisposed() && terminalRef.current) resizeObserver.observe(terminalRef.current);
  }, 500);
  cleanups.push(() => {
    clearTimeout(activateTimer);
    resizeObserver.disconnect();
    if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
    if (pendingResizeTimer) clearTimeout(pendingResizeTimer);
    if (imeAnchorSyncRaf !== null) cancelAnimationFrame(imeAnchorSyncRaf);
    while (imeAnchorSyncTimers.length > 0) window.clearTimeout(imeAnchorSyncTimers.pop());
  });

  setForceFit(terminal, forceFit);

  const checkAltBuffer = () => {
    const inAlt = terminal.buffer.active === terminal.buffer.alternate;
    if (inAlt) clearAutocomplete();
    if (inAltBufferRef.current && !inAlt) {
      try {
        xtermCoreOf(terminal)?.viewport?._innerRefresh?.();
      } catch { /* xterm internal API may change */ }
      setTimeout(() => {
        if (!isDisposed()) forceFit();
      }, 100);
    }
    inAltBufferRef.current = inAlt;
    scrollControlRef.current.onAltBufferChanged(inAlt);
  };
  terminal.buffer.onBufferChange(checkAltBuffer);
  checkAltBuffer();
  terminal.focus();

  const xtermViewport = terminal.element!.querySelector('.xterm-viewport') as HTMLElement;
  if (xtermViewport) {
    scrollViewportRef.current = xtermViewport;
    let scrollRaf = 0;
    const updateScrollbarDom = () => {
      scrollRaf = 0;
      if (isDisposed()) return;
      const wrapper = scrollWrapperRef.current;
      const thumb = scrollThumbRef.current;
      if (!wrapper || !thumb) return;
      const scrollable = xtermViewport.scrollHeight > xtermViewport.clientHeight;
      if (!scrollable) {
        scrollThumbHeightRef.current = 0;
        wrapper.style.display = 'none';
        scrollControlRef.current.setNormalAway(false);
        return;
      }
      const ratio = xtermViewport.clientHeight / xtermViewport.scrollHeight;
      const thumbH = Math.max(20, xtermViewport.clientHeight * ratio);
      const maxTop = xtermViewport.clientHeight - thumbH;
      const maxScrollTop = xtermViewport.scrollHeight - xtermViewport.clientHeight;
      const top = maxScrollTop > 0 ? (xtermViewport.scrollTop / maxScrollTop) * maxTop : 0;
      scrollControlRef.current.setNormalAway(maxScrollTop - xtermViewport.scrollTop > 24);
      scrollThumbHeightRef.current = thumbH;
      wrapper.style.display = 'block';
      thumb.style.height = `${thumbH}px`;
      thumb.style.transform = `translateY(${top}px)`;
    };
    const syncScrollbar = () => {
      if (!scrollRaf) scrollRaf = requestAnimationFrame(updateScrollbarDom);
    };
    xtermViewport.addEventListener('scroll', syncScrollbar, { passive: true });
    syncScrollbar();
    const ro = new ResizeObserver(syncScrollbar);
    ro.observe(xtermViewport);
    const onTerminalWheel = (ev: WheelEvent) => {
      scrollControlRef.current.onAltWheel(ev.deltaY);
    };
    terminal.element!.addEventListener('wheel', onTerminalWheel, { passive: true, capture: true });
    cleanups.push(() => {
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
      xtermViewport.removeEventListener('scroll', syncScrollbar);
      terminal.element?.removeEventListener('wheel', onTerminalWheel, true);
      ro.disconnect();
      scrollControlRef.current.disposeScrollControl();
    });
  }

  return () => cleanups.forEach(fn => fn());
}
