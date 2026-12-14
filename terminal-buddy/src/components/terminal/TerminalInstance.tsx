import { FC, memo, useEffect, useRef, useState, useCallback, useLayoutEffect } from 'react';
import { X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import { acknowledgeTerminalOutput, getTerminalLoadingMode, resizeTerminal, openUrl, writeDesktopClipboardText, readClipboardFilePaths, onTerminalOutput, drainTerminalOutput, getWindowsBuildNumber } from '../../services/tauri';
import { showConfirm } from '../../services/dialog';
import { defaultShellType, isBrowserClient, isWebBackend } from '../../services/platform';
import { ServerMonitor } from '../shared/ServerMonitor';
import { listen } from './../../services/remoteWorkspace/events';
import { getAppSettings, matchesHotkey } from '../../utils/settings';
import { getHotkey, isAppHotkeyEvent } from '../../services/hotkeys';
import { getAllSuggestions, getTerminalSuggestions } from '../../data/commandTemplates';
import { bootLog } from '../../utils/bootLog';
import { useAppStore } from '../../stores/appStore';
import { isLightBackground, normalizeAnsiForLightBackground, type TerminalColors } from '../../utils/terminalTheme';
import { installTerminalMouseGuard } from '../../utils/terminalMouse';
import { cancelPendingClaudeNotifications, handleClaudeTerminalInputActivity } from '../../services/claudeNotification';
import '@xterm/xterm/css/xterm.css';
import './TerminalInstance.css';
import { PasteImageDialog } from '../claude-images/PasteImageDialog';
import { RIGHT_CLICK_PASTE_DEDUPE_MS, RIGHT_CLICK_NATIVE_PASTE_SUPPRESS_MS, resolveSplitFontSize, adaptCodexInputBackground, recolorCodexInputBuffer } from './instance-utils';
import {
  TerminalContextMenuState, AutocompleteState, RightClickPasteState,
  fitFloatingElementToViewport,
  hasTuiInputChrome, allowsTerminalAutocomplete,
  getInputAtCursor, getAutocompleteCompletion,
  getCommandSuggestions, installAutocompleteRefresh, installStableImeAnchor,
  resolveCdTarget, detectAndTrackCd, SUGGESTION_KIND_LABEL,
  pasteFromClipboard, forceFitOf, setForceFit, syncImeAnchorOf, xtermCoreOf,
  getKittyKeyboardFlags,
} from './terminal-helpers';
import type { WebTerminalResizePayload } from './terminal-helpers';
import { usePtyResize } from './hooks/usePtyResize';
import { useDragDrop } from './hooks/useDragDrop';
import { TerminalUploadProgress } from './TerminalUploadProgress';
import { TerminalScrollControls } from './TerminalScrollControls';
import { TuiMessageNavigator, type TuiTurnSummary } from './TuiMessageNavigator';
import {
  buildMessageMatcher,
  findMessageRowInLines,
  inferAltScrollDirection,
  jumpInNormalBuffer,
  readVisibleScreenLines,
} from './tuiMessageJump';
import { installBrowserClipboard, isTerminalCopyShortcut, isBrowserPasteShortcut } from './browser-clipboard';
import { uploadFiles } from '../../services/browser/connection';


function copyDesktopSelection(selection: string): void {
  if (!selection) return;
  void writeDesktopClipboardText(selection).catch(error => {
    const message = typeof error === 'string' ? error : '复制失败：无法写入系统剪贴板';
    useAppStore.getState().showToast(message, 'error');
  });
}

interface TerminalInstanceProps {
  terminalId: string;
  onOutput: (sessionId: string, data: string) => void;
  colorTheme?: TerminalColors;
  isActive?: boolean;
  visible?: boolean;
  onScreen?: boolean;
  isSsh?: boolean;
  readOnly?: boolean;
  splitMode?: 'off' | '2x1' | '2x2';
}

// 共享单对 Ctrl 按键监听，避免每个终端实例都在 document 上重复注册 keydown/keyup。
let ctrlHoverConsumers = 0;
let ctrlHoverCleanup: (() => void) | null = null;
function registerCtrlHover(): () => void {
  ctrlHoverConsumers += 1;
  if (ctrlHoverConsumers === 1) {
    const syncCtrl = (pressed: boolean) => {
      document.documentElement.classList.toggle('tb-ctrl-pressed', pressed);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Control' || e.ctrlKey) syncCtrl(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control' || !e.ctrlKey) syncCtrl(e.ctrlKey);
    };
    const onBlur = () => syncCtrl(false);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    ctrlHoverCleanup = () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      syncCtrl(false);
    };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ctrlHoverConsumers = Math.max(0, ctrlHoverConsumers - 1);
    if (ctrlHoverConsumers === 0 && ctrlHoverCleanup) {
      ctrlHoverCleanup();
      ctrlHoverCleanup = null;
    }
  };
}

/** xterm 回滚行数上限。237 列时每行约占 8B/格，5 万行单个终端约需 95MB。 */
const TERMINAL_SCROLLBACK = 10000;
/** 内存压力下临时压缩回滚：先回收历史，再考虑整页刷新。 */
const TERMINAL_SCROLLBACK_UNDER_PRESSURE = 2000;
/**
 * xterm 已接收但尚未解析完的字符上限。终端输出速度可以远高于解析速度，
 * 不设上限时待解析字符串会直接堆在 JS 堆里（实测把渲染进程顶到 4GB OOM）。
 * 超过上限丢弃新输出但仍回执，让 Rust 侧流控暂停 PTY，而不是继续堆积。
 */
const MAX_TERMINAL_WRITE_BACKLOG_CHARS = 512_000;
/** xterm 尚未创建时的启动输出缓存上限。 */
const MAX_PRE_OPEN_BUFFER_CHARS = 256_000;
/** 启动快照尚未落地时的实时输出缓存上限。 */
const MAX_PENDING_LIVE_OUTPUT_CHARS = 256_000;
/** 回执粒度：一次 invoke 覆盖的字符数，降低频繁 IPC 次数。 */
const ACK_CHUNK_CHARS = 32 * 1024;
/** 尾部回执最长延迟：防止突发输出停下后未满一批的字符迟迟不回执。 */
const ACK_IDLE_FLUSH_MS = 100;

// 半透明皮肤由 terminal-instance 外层统一绘制一次背景。xterm 画布保持透明，
// 避免相同 rgba 在外层与画布上重复合成（例如 45% 两层叠加后视觉接近 70%）。
const toXtermCanvasTheme = (colors: TerminalColors) => {
  const { lightOptimized: _lightOptimized, canvasBackground, ...theme } = colors;
  return colors.background.startsWith('rgba(')
    ? { ...theme, background: canvasBackground ?? 'rgba(0, 0, 0, 0)' }
    : theme;
};


export const TerminalInstance: FC<TerminalInstanceProps> = memo(({
  terminalId,
  onOutput,
  colorTheme,
  isActive,
  visible = true,
  onScreen,
  isSsh = false,
  readOnly,
  splitMode = 'off',
}) => {
  const effectiveOnScreen = onScreen ?? Boolean(isActive);
  const terminalRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<Terminal | null>(null);
  // 会话归属可能在终端初始化后才同步；长生命周期监听必须读取当前权限。
  const readOnlyRef = useRef(!!readOnly);
  readOnlyRef.current = !!readOnly;
  useLayoutEffect(() => {
    if (xtermRef.current) xtermRef.current.options.disableStdin = !!readOnly;
  }, [readOnly]);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const onOutputRef = useRef(onOutput);
  onOutputRef.current = onOutput;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onScreenRef = useRef(effectiveOnScreen);
  onScreenRef.current = effectiveOnScreen;
  const attachWebglRef = useRef<(() => void) | null>(null);
  const webglAddonRef = useRef<WebglAddon | null>(null);
  const webglRetriesRef = useRef(0);
  const webglDisposeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const webglRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingWebTakeoverRecoveryRef = useRef(false);
  // 让 initTerminal 在首次创建 xterm 时读到最新分屏模式,避免初次即处于分屏时字号漏改。
  const splitModeRef = useRef(splitMode);
  splitModeRef.current = splitMode;
  const [contextMenu, setContextMenu] = useState<TerminalContextMenuState>({
    x: 0,
    y: 0,
    anchorX: 0,
    anchorY: 0,
    visible: false,
  });
  const [searchVisible, setSearchVisible] = useState(false);
  const [pasteImageOpen, setPasteImageOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const [autocomplete, setAutocomplete] = useState<AutocompleteState | null>(null);
  // 快捷键唤起面板内搜索框的关键字（自动弹出面板不使用）
  const [autocompleteSearch, setAutocompleteSearch] = useState('');
  const windowMode = useAppStore(s => s.windowMode);
  const scrollWrapperRef = useRef<HTMLDivElement>(null);
  const scrollThumbRef = useRef<HTMLDivElement>(null);
  const scrollThumbHeightRef = useRef(0);
  const scrollViewportRef = useRef<HTMLElement | null>(null);
  const scrollbarDragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    scrollbarDragCleanupRef.current?.();
  }, []);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const autocompletePopupRef = useRef<HTMLDivElement>(null);
  const autocompleteRef = useRef<typeof autocomplete>(null);
  const autocompleteRefreshRef = useRef<ReturnType<typeof installAutocompleteRefresh> | null>(null);
  const colorThemeRef = useRef(colorTheme);
  const codexTuiRef = useRef(false);
  const rightClickPasteRef = useRef<RightClickPasteState>({
    inFlight: false,
    suppressNativePasteUntil: 0,
    lastText: '',
    lastTextAt: 0,
    gestureHandled: false,
  });
  const updateAutocomplete = useCallback((val: typeof autocomplete) => {
    autocompleteRef.current = val;
    setAutocomplete(val);
  }, []);

  // 关闭补全面板；搜索面板关闭后把焦点还给终端（搜索框卸载后焦点会丢失）
  const closeAutocomplete = useCallback(() => {
    autocompleteRefreshRef.current?.cancel();
    if (autocompleteRef.current?.searchable) {
      xtermRef.current?.focus();
    }
    updateAutocomplete(null);
  }, [updateAutocomplete]);

  // 搜索式补全的选择接受（审查 M-21）：终端行已有输入时按差量补全，
  // 已输入与所选命令不构成前缀则先退格清空再整条插入——此前整条发送
  // 会造成 `gi` + `git status` → `gigit status` 的前缀重复。
  const acceptSearchPick = useCallback((command: string) => {
    const term = xtermRef.current;
    if (!term || !allowsTerminalAutocomplete(term)) {
      closeAutocomplete();
      return;
    }
    const input = getInputAtCursor(term);
    if (input) {
      const completion = getAutocompleteCompletion(command, input);
      if (completion) {
        onOutputRef.current(terminalId, completion);
        closeAutocomplete();
        return;
      }
      onOutputRef.current(terminalId, '\b'.repeat(input.length) + command);
      closeAutocomplete();
      return;
    }
    onOutputRef.current(terminalId, command);
    closeAutocomplete();
  }, [terminalId, closeAutocomplete]);
  colorThemeRef.current = colorTheme;

  // 括号粘贴必须一次性写入：开启/关闭标记（\x1b[200~ / \x1b[201~）若被异步分块
  // 拆到不同 tick，用户在这期间的按键会落进粘贴内容里（Enter 变成换行而不是提交），
  // 两次快速粘贴也会互相穿插。大段内容交给后端一次写 PTY，由 write_all 处理缓冲。
  const sendPastedText = useCallback((text: string, submit = false): boolean => {
    if (readOnlyRef.current || !text) return false;
    if (text.includes('\n') || text.includes('\r')) {
      // 粘贴行尾必须写 CR：ConPTY 会把输入流里的 LF 当成带 Ctrl 修饰的 Enter，
      // 在开启 kitty 键盘协议的 TUI 里被编码成 CSI 13;5u（Ctrl+Enter=提交），
      // 导致粘贴内容被逐行提交、或 CSI-u 序列被字面插进消息文本。
      const sanitized = text.replace(/\r?\n/g, '\r');
      onOutputRef.current(terminalId, `\x1b[200~${sanitized}\x1b[201~${submit ? '\r' : ''}`);
    } else {
      onOutputRef.current(terminalId, `${text}${submit ? '\r' : ''}`);
    }
    return true;
  }, [terminalId]);

  // 图片粘贴辅助的插入回调：引用文本走粘贴规范（CR + 括号粘贴），发送时补 \r
  const handlePasteImageInsert = useCallback((text: string, submit: boolean) => {
    if (readOnlyRef.current) return;
    // \r 与粘贴内容合并为同一次写入，避免两次 IPC 乱序把回车插进粘贴中间。
    sendPastedText(text, submit);
    xtermRef.current?.focus();
  }, [sendPastedText]);

  const adjustTerminalContextMenuPosition = useCallback(() => {
    if (!contextMenu.visible) return;
    const menu = contextMenuRef.current;
    if (!menu) return;

    const { width: menuWidth, height: menuHeight } = menu.getBoundingClientRect();
    const next = fitFloatingElementToViewport(
      contextMenu.anchorX,
      contextMenu.anchorY,
      contextMenu.anchorY,
      menuWidth,
      menuHeight
    );

    if (next.x !== contextMenu.x || next.y !== contextMenu.y) {
      setContextMenu(prev => prev.visible ? { ...prev, ...next } : prev);
    }
  }, [contextMenu]);

  const adjustAutocompletePosition = useCallback(() => {
    if (!autocomplete) return;
    const popup = autocompletePopupRef.current;
    if (!popup) return;

    const { width: popupWidth, height: popupHeight } = popup.getBoundingClientRect();
    const next = fitFloatingElementToViewport(
      autocomplete.anchorX,
      autocomplete.anchorBelowY,
      autocomplete.anchorAboveY,
      popupWidth,
      popupHeight
    );

    if (next.x !== autocomplete.x || next.y !== autocomplete.y) {
      updateAutocomplete({ ...autocomplete, ...next });
    }
  }, [autocomplete, updateAutocomplete]);

  useLayoutEffect(() => {
    adjustTerminalContextMenuPosition();
  }, [adjustTerminalContextMenuPosition]);

  useLayoutEffect(() => {
    adjustAutocompletePosition();
  }, [adjustAutocompletePosition]);

  useEffect(() => {
    if (!contextMenu.visible) return;
    window.addEventListener('resize', adjustTerminalContextMenuPosition);
    return () => window.removeEventListener('resize', adjustTerminalContextMenuPosition);
  }, [contextMenu.visible, adjustTerminalContextMenuPosition]);

  useEffect(() => {
    if (!autocomplete) return;
    window.addEventListener('resize', adjustAutocompletePosition);
    return () => window.removeEventListener('resize', adjustAutocompletePosition);
  }, [autocomplete, adjustAutocompletePosition]);

  const applyXtermTheme = useCallback((term: Terminal) => {
    const currentTheme = colorThemeRef.current;
    const bg = currentTheme?.background || '#1e1e1e';
    const fg = currentTheme?.foreground || '#cccccc';
    const lightOptimized = !!currentTheme?.lightOptimized;
    term.options.theme = toXtermCanvasTheme(currentTheme || { background: bg, foreground: fg });
    term.options.minimumContrastRatio = lightOptimized ? 4.5 : 1;
  }, []);

  // --- 滚动增强（统一回到底部 + 全屏 TUI 虚拟速滚条）与用户消息快捷定位 ---
  const [inAltBuffer, setInAltBuffer] = useState(false);
  const [normalAwayFromBottom, setNormalAwayFromBottom] = useState(false);
  const normalAwayFromBottomRef = useRef(false);
  const [altScrolledUp, setAltScrolledUp] = useState(false);
  const altScrolledUpRef = useRef(false);
  const altScrollBurstTimerRef = useRef<number | null>(null);
  const altJumpTimerRef = useRef<number | null>(null);
  const altJumpLabelTimerRef = useRef<number | null>(null);
  const lastLocatedTurnIndexRef = useRef<number | null>(null);
  const [jumpingLabel, setJumpingLabel] = useState<string | null>(null);
  const [tuiActivityTick, setTuiActivityTick] = useState(0);
  const [messageQuickJump, setMessageQuickJump] = useState(() => getAppSettings().messageQuickJump);

  useEffect(() => {
    const sync = () => setMessageQuickJump(getAppSettings().messageQuickJump);
    window.addEventListener('app-settings-changed', sync);
    return () => window.removeEventListener('app-settings-changed', sync);
  }, []);

  const stopAltScrollBurst = useCallback(() => {
    if (altScrollBurstTimerRef.current !== null) {
      window.clearInterval(altScrollBurstTimerRef.current);
      altScrollBurstTimerRef.current = null;
    }
  }, []);

  const cancelAltJump = useCallback(() => {
    if (altJumpTimerRef.current !== null) {
      window.clearInterval(altJumpTimerRef.current);
      altJumpTimerRef.current = null;
    }
    if (altJumpLabelTimerRef.current !== null) {
      window.clearTimeout(altJumpLabelTimerRef.current);
      altJumpLabelTimerRef.current = null;
    }
    setJumpingLabel(null);
  }, []);

  const emitAltScrollSequence = useCallback((term: Terminal, direction: 'up' | 'down', ticks: number) => {
    if (readOnlyRef.current || ticks <= 0) return;
    const tracking = term.modes?.mouseTrackingMode;
    if (tracking && tracking !== 'none') {
      const code = direction === 'up' ? 64 : 65;
      const col = Math.max(1, Math.floor(term.cols / 2));
      const row = Math.max(1, Math.floor(term.rows / 2));
      onOutputRef.current(terminalId, `\x1b[<${code};${col};${row}M`.repeat(ticks));
    } else {
      const seq = direction === 'up' ? '\x1b[5~' : '\x1b[6~';
      const count = Math.max(1, Math.round(ticks / 4));
      onOutputRef.current(terminalId, seq.repeat(count));
    }
  }, [terminalId]);

  const sendAltScrollStep = useCallback((direction: 'up' | 'down', ticks: number) => {
    const term = xtermRef.current;
    if (!term || readOnlyRef.current || ticks <= 0) return;
    cancelAltJump();
    if (direction === 'up') {
      stopAltScrollBurst();
      if (!altScrolledUpRef.current) {
        altScrolledUpRef.current = true;
        setAltScrolledUp(true);
      }
    }
    emitAltScrollSequence(term, direction, ticks);
  }, [cancelAltJump, stopAltScrollBurst, emitAltScrollSequence]);

  const triggerScrollToBottom = useCallback(() => {
    const term = xtermRef.current;
    if (!term) return;
    stopAltScrollBurst();
    cancelAltJump();
    lastLocatedTurnIndexRef.current = null;
    if (!inAltBufferRef.current) {
      term.scrollToBottom();
      if (normalAwayFromBottomRef.current) {
        normalAwayFromBottomRef.current = false;
        setNormalAwayFromBottom(false);
      }
      term.focus();
      return;
    }
    if (altScrolledUpRef.current) {
      altScrolledUpRef.current = false;
      setAltScrolledUp(false);
    }
    term.focus();
    if (readOnlyRef.current) return;

    const tracking = term.modes?.mouseTrackingMode;
    if (tracking && tracking !== 'none') {
      const snapshotScreen = () => readVisibleScreenLines(term).join('\n');
      let prevSnap = snapshotScreen();
      let unchangedCount = 0;
      let batches = 0;
      emitAltScrollSequence(term, 'down', 12);
      batches += 1;
      altScrollBurstTimerRef.current = window.setInterval(() => {
        if (!inAltBufferRef.current || batches >= 8) {
          stopAltScrollBurst();
          return;
        }
        const currSnap = snapshotScreen();
        if (currSnap === prevSnap) {
          unchangedCount += 1;
          if (unchangedCount >= 2) {
            stopAltScrollBurst();
            return;
          }
        } else {
          unchangedCount = 0;
          prevSnap = currSnap;
        }
        emitAltScrollSequence(term, 'down', 12);
        batches += 1;
      }, 28);
    } else {
      onOutputRef.current(terminalId, '\x1b[F\x1b[6~\x1b[6~\x1b[6~');
    }
  }, [terminalId, stopAltScrollBurst, cancelAltJump, emitAltScrollSequence]);

  const triggerScrollToBottomRef = useRef(triggerScrollToBottom);
  triggerScrollToBottomRef.current = triggerScrollToBottom;

  const handleJumpToTurn = useCallback((target: TuiTurnSummary, allTurns: TuiTurnSummary[]) => {
    const term = xtermRef.current;
    if (!term) return;
    stopAltScrollBurst();
    cancelAltJump();

    // 普通缓冲区：直接在 xterm scrollback 中精准查找并滚动到位
    if (!inAltBufferRef.current) {
      const ok = jumpInNormalBuffer(term, target.userText);
      if (ok) {
        lastLocatedTurnIndexRef.current = target.index;
      } else {
        useAppStore.getState().showToast('未在当前终端回滚缓冲区中找到该消息', 'info');
      }
      term.focus();
      return;
    }

    // 全屏 TUI（alternate buffer）：闭环读取视口文本 + 连续注入滚轮步进，命中目标消息立即停住
    const matcher = buildMessageMatcher(target.userText);
    if (!matcher) {
      term.focus();
      return;
    }

    const initialLines = readVisibleScreenLines(term);
    if (findMessageRowInLines(initialLines, matcher) >= 0) {
      lastLocatedTurnIndexRef.current = target.index;
      term.focus();
      return;
    }

    let direction: 'up' | 'down' = inferAltScrollDirection(initialLines, allTurns, target.index)
      ?? (
        lastLocatedTurnIndexRef.current !== null && lastLocatedTurnIndexRef.current !== target.index
          ? (target.index < lastLocatedTurnIndexRef.current ? 'up' : 'down')
          : 'up'
      );
    let reversed = false;
    let prevSnap = initialLines.join('\n');
    let unchangedCount = 0;
    let steps = 0;
    const ticksPerStep = 3;
    const maxSteps = 160;

    altJumpLabelTimerRef.current = window.setTimeout(() => {
      setJumpingLabel(`正在定位第 #${target.index} 条消息…`);
    }, 180);

    emitAltScrollSequence(term, direction, ticksPerStep);
    steps += 1;

    altJumpTimerRef.current = window.setInterval(() => {
      if (!inAltBufferRef.current || steps >= maxSteps) {
        cancelAltJump();
        if (steps >= maxSteps) {
          useAppStore.getState().showToast('未在当前 TUI 历史范围内找到该消息', 'info');
        }
        term.focus();
        return;
      }

      const currLines = readVisibleScreenLines(term);
      const hitRow = findMessageRowInLines(currLines, matcher);
      if (hitRow >= 0) {
        // 若刚好露在视口最边缘 2 行，轻推 2 格让消息处于更舒适的阅读位置
        if (direction === 'up' && hitRow >= term.rows - 3) {
          emitAltScrollSequence(term, 'up', 2);
        } else if (direction === 'down' && hitRow <= 1) {
          emitAltScrollSequence(term, 'down', 2);
        }
        lastLocatedTurnIndexRef.current = target.index;
        if (target.index < allTurns.length && !altScrolledUpRef.current) {
          altScrolledUpRef.current = true;
          setAltScrolledUp(true);
        }
        cancelAltJump();
        term.focus();
        return;
      }

      const currSnap = currLines.join('\n');
      if (currSnap === prevSnap) {
        unchangedCount += 1;
        if (unchangedCount >= 3) {
          if (!reversed) {
            reversed = true;
            direction = direction === 'up' ? 'down' : 'up';
            unchangedCount = 0;
          } else {
            cancelAltJump();
            useAppStore.getState().showToast('未在当前 TUI 历史范围内找到该消息', 'info');
            term.focus();
            return;
          }
        }
      } else {
        unchangedCount = 0;
        prevSnap = currSnap;
      }

      emitAltScrollSequence(term, direction, ticksPerStep);
      steps += 1;
    }, 32);
  }, [stopAltScrollBurst, cancelAltJump, emitAltScrollSequence]);

  // Resize-related refs (learned from VS Code's terminal implementation)
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPtyDimensionsRef = useRef<{ cols: number; rows: number } | null>(null);
  const [termBg, setTermBg] = useState(colorTheme?.background || '#1e1e1e');
  const inAltBufferRef = useRef(false);

  // Sync terminal theme (xterm canvas + outer div) when colorTheme prop changes.
  // xterm 在 options.theme 变化后自动重绘（canvas/webgl 渲染器均支持），
  // 因此切换应用主题时运行中的终端也能实时换色，而非只有外层 div 背景变化。
  // 注意 resolveTerminalColors 返回的引用稳定（cache），不会因无关渲染误触发。
  useEffect(() => {
    const bg = colorTheme?.background || '#1e1e1e';
    setTermBg(bg);
    const term = xtermRef.current;
    if (term) {
      applyXtermTheme(term);
      if (codexTuiRef.current) {
        const lightBackground = !!colorTheme?.lightOptimized
          || isLightBackground(colorTheme?.background || '#1e1e1e');
        recolorCodexInputBuffer(term, lightBackground);
      }
    }
  }, [colorTheme, applyXtermTheme]);

  useEffect(() => {
    if (!terminalRef.current) return;
    pendingWebTakeoverRecoveryRef.current = false;
    let disposed = false;
    let usesVsCodeTerminal = false;
    let unsentAckCharCount = 0;
    let ackFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let resyncInFlight = false;
    // xterm 已接收、尚未在 write 回调里确认解析完成的字符数。
    let pendingWriteChars = 0;

    const cleanupFns: (() => void)[] = [];
    const preOpenOutputBuffer: string[] = [];
    const pendingLiveOutput: string[] = [];
    let preOpenChars = 0;
    let pendingLiveChars = 0;
    let terminalOutputAttached = false;
    let workingDebounce: ReturnType<typeof setTimeout> | null = null;
    let workingFallback: ReturnType<typeof setTimeout> | null = null;
    let resizeInFlight = false;
    let pendingPtyResize: { rows: number; cols: number } | null = null;
    let webTakeoverDimensions: { rows: number; cols: number } | null = null;

    const clearAutocomplete = () => {
      autocompleteRefreshRef.current?.cancel();
      if (autocompleteRef.current) {
        closeAutocomplete();
      }
    };

    // Tauri invokes are asynchronous. Keep one resize in flight per terminal and
    // collapse rapid layout transitions to the newest dimensions so an older
    // response can never arrive after the stable layout resize.
    const flushPtyResize = async () => {
      if (resizeInFlight || disposed) return;
      resizeInFlight = true;
      try {
        while (!disposed && pendingPtyResize) {
          if (!visibleRef.current) {
            pendingPtyResize = null;
            break;
          }
          const next = pendingPtyResize;
          pendingPtyResize = null;
          lastPtyDimensionsRef.current = next;
          try {
            await resizeTerminal(terminalId, next.rows, next.cols);
          } catch { /* terminal may have closed while the resize was queued */ }
        }
      } finally {
        resizeInFlight = false;
        if (!disposed && pendingPtyResize) void flushPtyResize();
      }
    };

    const queuePtyResize = (rows: number, cols: number, redeclare = false) => {
      if (disposed || !visibleRef.current || rows < 1 || cols < 1) return;
      const next = { rows, cols };
      const pending = pendingPtyResize;
      const last = lastPtyDimensionsRef.current;
      if (!redeclare) {
        if (pending?.rows === rows && pending.cols === cols) return;
        if (last?.rows === rows && last.cols === cols) {
          // The latest layout returned to the size currently being processed;
          // discard an obsolete intermediate pending resize.
          pendingPtyResize = null;
          return;
        }
      }
      pendingPtyResize = next;
      void flushPtyResize();
    };

    const checkBufferForPrompt = () => {
      if (disposed || !xtermRef.current) return false;
      const buf = xtermRef.current!.buffer.active;
      const absY = buf.baseY + buf.cursorY;
      for (let offset = 0; offset <= 2; offset++) {
        const line = buf.getLine(absY - offset);
        if (line) {
          const text = line.translateToString(true);
          if (/(?:PS )?([A-Za-z]:\\[^\s>]*)>/.test(text)) {
            return true;
          }
        }
      }
      return false;
    };

    const checkWorkingState = () => {
      if (disposed) return;
      if (checkBufferForPrompt()) {
        useAppStore.getState().setTerminalFallbackWorking(terminalId, false);
        if (workingFallback) clearTimeout(workingFallback);
      }
    };

    const flushPendingAck = () => {
      if (ackFlushTimer !== null) {
        clearTimeout(ackFlushTimer);
        ackFlushTimer = null;
      }
      if (unsentAckCharCount <= 0) return;
      const count = unsentAckCharCount;
      unsentAckCharCount = 0;
      acknowledgeTerminalOutput(terminalId, count).catch(() => {});
    };

    /** 渲染回执：所有后端都发。Rust 侧用回执控制「已下发未消费」的字符数并在超限时暂停读取 PTY。 */
    const acknowledgeRendered = (charCount: number) => {
      if (disposed || charCount <= 0) return;
      unsentAckCharCount += charCount;
      if (unsentAckCharCount >= ACK_CHUNK_CHARS) {
        flushPendingAck();
      } else if (ackFlushTimer === null) {
        ackFlushTimer = setTimeout(flushPendingAck, ACK_IDLE_FLUSH_MS);
      }
    };

    /** 缓存超限时丢弃最旧的片段，并回执这些不会渲染的字符，避免流控永久停住。 */
    const trimBufferedOutput = (
      list: string[],
      totalChars: number,
      limit: number,
      acknowledge: (chars: number) => void,
    ): number => {
      while (totalChars > limit && list.length > 1) {
        const dropped = list.shift()!;
        totalChars -= dropped.length;
        acknowledge(dropped.length);
      }
      return totalChars;
    };

    const writeTerminalOutput = (output: string) => {
      if (disposed || !output) return;
      const term = xtermRef.current;
      if (!term) {
        preOpenOutputBuffer.push(output);
        preOpenChars = trimBufferedOutput(
          preOpenOutputBuffer,
          preOpenChars + output.length,
          MAX_PRE_OPEN_BUFFER_CHARS,
          acknowledgeRendered,
        );
        return;
      }
      // 解析严重积压：这一批直接不写，但立刻回执，让后端流控去暂停 PTY。
      // 宁可丢掉极端洪峰下的输出，也不能让待解析字符串把渲染进程撑到 OOM。
      if (pendingWriteChars >= MAX_TERMINAL_WRITE_BACKLOG_CHARS) {
        acknowledgeRendered(output.length);
        return;
      }

      const currentTheme = colorThemeRef.current;
      const lightBackground = !!currentTheme?.lightOptimized
        || isLightBackground(currentTheme?.background || '#1e1e1e');
      const tuiAdaptedOutput = codexTuiRef.current
        ? adaptCodexInputBackground(output, lightBackground)
        : output;
      const renderedOutput = normalizeAnsiForLightBackground(tuiAdaptedOutput, lightBackground);

      const outputLen = output.length;
      pendingWriteChars += outputLen;
      term.write(renderedOutput, () => {
        if (disposed) return;
        pendingWriteChars = Math.max(0, pendingWriteChars - outputLen);
        if (autocompleteRef.current && !allowsTerminalAutocomplete(term)) {
          clearAutocomplete();
        }
        acknowledgeRendered(outputLen);
      });
    };

    const handleOutput = (output: string) => {
      if (disposed || !output) return;
      if (!codexTuiRef.current && /OpenAI Codex|codex-cli/.test(output)) {
        codexTuiRef.current = true;
      }
      writeTerminalOutput(output);

      // Working state: reset debounce on each output, check xterm buffer for prompt
      if (workingDebounce) clearTimeout(workingDebounce);
      if (workingFallback) clearTimeout(workingFallback);
      // Quick check after 300ms — xterm buffer has clean text (no ANSI codes)
      workingDebounce = setTimeout(checkWorkingState, 300);
      // 静默一段时间后恢复空闲；Claude 的精确完成状态由 Stop Hook 更新。
      workingFallback = setTimeout(() => {
        if (!disposed) {
          useAppStore.getState().setTerminalFallbackWorking(terminalId, false);
        }
      }, 1500);
    };

    const initTerminal = async () => {
      const tTotal = performance.now();
      void bootLog(`initTerminal[${terminalId}]: START`);

      // Wait for fonts to be fully loaded so xterm measures correct cell dimensions
      const tFontStart = performance.now();
      await document.fonts.ready;
      void bootLog(`initTerminal[${terminalId}]: fonts.ready took ${(performance.now() - tFontStart).toFixed(0)}ms`);

      if (disposed || !terminalRef.current) return;

      const tBuildNum = performance.now();
      const [buildNumber, terminalLoadingMode] = await Promise.all([
        getWindowsBuildNumber(),
        getTerminalLoadingMode(terminalId),
      ]);
      // traits 查询的 await 窗口内组件可能已卸载（M-25）：继续执行会对 null
      // 容器 terminal.open() 抛异常并泄漏已注册的监听。
      if (disposed || !terminalRef.current) return;
      usesVsCodeTerminal = terminalLoadingMode === 'vsCode';
      void bootLog(`initTerminal[${terminalId}]: terminal traits took ${(performance.now() - tBuildNum).toFixed(0)}ms, build=${buildNumber}, mode=${terminalLoadingMode}`);

      const tNewTerm = performance.now();
      const initialColors = colorThemeRef.current || {
        background: '#1e1e1e',
        foreground: '#cccccc',
      };
      const initialLightOptimized = !!initialColors.lightOptimized;
      const initialTheme = toXtermCanvasTheme(initialColors);
      const browserClient = isBrowserClient();
      const terminal = new Terminal({
        cursorBlink: false,
        cursorStyle: 'block',
        cursorInactiveStyle: 'outline',
        cursorWidth: 1,
        fontSize: resolveSplitFontSize(splitModeRef.current, getAppSettings()),
        fontFamily: "'Cascadia Mono', Consolas, 'Courier New', monospace",
        fontWeight: 'normal',
        fontWeightBold: 'bold',
        lineHeight: 1,
        letterSpacing: 0,
        scrollback: TERMINAL_SCROLLBACK,
        theme: initialTheme,
        allowTransparency: true,
        // 仅跟随应用的浅色终端启用最低对比度增强；黑板/自定义终端配色保持原样
        minimumContrastRatio: initialLightOptimized ? 4.5 : 1,
        allowProposedApi: true,
        // 除了 Windows（ConPTY 无法把 kitty 协议的 CSI-u 输入翻译成按键事件，查询回复会被
        // 当作普通字符灌进 TUI 输入框）之外开启 kitty 键盘协议。xterm 回包后 Codex 等 TUI
        // 会启用增强按键上报，Shift+Enter 等带修饰键才能被正确区分。
        vtExtensions: { kittyKeyboard: !buildNumber },
        // 桌面端和网页端都优先拖选文字，按住 Alt 才把点击与拖动交给启用了鼠标跟踪的程序。
        mouseEventsRequireAlt: true,
        disableStdin: readOnlyRef.current,
        ...(buildNumber ? { windowsPty: { backend: 'conpty' as const, buildNumber } } : {}),
        reflowCursorLine: usesVsCodeTerminal,
        screenReaderMode: false,
        // 接管 xterm.js 内置 OSC 8 链接点击：替换原生 window.confirm 弹窗与失效的 window.open
        linkHandler: {
          activate: (event: MouseEvent, text: string) => {
            void confirmAndOpenTerminalLink(event, text);
          },
        },
      });
      void bootLog(`initTerminal[${terminalId}]: new Terminal() took ${(performance.now() - tNewTerm).toFixed(0)}ms`);

      let linkConfirmInFlight = false;
      const confirmAndOpenTerminalLink = async (event: MouseEvent, rawUri: string) => {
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

      const tAddons = performance.now();
      const fitAddon = new FitAddon();
      const clipboardAddon = new ClipboardAddon();
      const unicode11Addon = new Unicode11Addon();

      terminal.loadAddon(fitAddon);
      terminal.loadAddon(new WebLinksAddon((event: MouseEvent, uri: string) => {
        void confirmAndOpenTerminalLink(event, uri);
      }));
      terminal.loadAddon(clipboardAddon);

      const searchAddon = new SearchAddon();
      terminal.loadAddon(searchAddon);
      searchAddonRef.current = searchAddon;

      terminal.loadAddon(unicode11Addon);
      terminal.unicode.activeVersion = '11';
      if (isBrowserClient()) {
        // WebSocket 延迟可能使 XTVERSION 回包落入 Codex 的输入框，跳过可选的版本探测。
        const xtVersionHandler = terminal.parser.registerCsiHandler({ prefix: '>', final: 'q' }, () => true);
        cleanupFns.push(() => xtVersionHandler.dispose());
      }
      if (usesVsCodeTerminal) {
        const da1Handler = terminal.parser.registerCsiHandler({ final: 'c' }, params => {
          if (params.length === 0 || (params.length === 1 && params[0] === 0)) {
            // The VS Code terminal host answers DA1 synchronously. Consume the
            // forwarded query here so xterm does not send a delayed duplicate.
            return true;
          }
          return false;
        });
        cleanupFns.push(() => da1Handler.dispose());
      }
      void bootLog(`initTerminal[${terminalId}]: loadAddons (fit/weblinks/clipboard/search/unicode11) took ${(performance.now() - tAddons).toFixed(0)}ms`);

      let desktopCopyKeyHeld = false;
      // F11 默认会被 xterm 当作 VT 功能键消费（转成转义序列发给 PTY），终端持有
      // 焦点时 App.tsx 的 window/document keydown 监听收不到，表现为「非分屏模式下
      // 按 F11 没反应」。这里显式放行 F11，让它冒泡到 cycleWindowMode。返回 false
      // 表示 xterm 不要处理该键。
      terminal.attachCustomKeyEventHandler((e: KeyboardEvent) => {
        if (desktopCopyKeyHeld && e.key.toLowerCase() === 'c') {
          desktopCopyKeyHeld = false;
          // 终端没有收到复制键的按下事件，也不应收到 Kitty 或 Win32 编码的松键事件。
          if (e.type === 'keyup') return false;
        }
        // 阻止 xterm 把 Ctrl+V / Cmd+V 编码成终端输入，保留浏览器默认粘贴。
        if (isBrowserClient() && isBrowserPasteShortcut(e)) return false;
        // Ctrl+Shift+End：普通终端与全屏 TUI 统一快速回到底部
        if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && !e.altKey && e.key === 'End') {
          e.preventDefault();
          e.stopPropagation();
          triggerScrollToBottomRef.current();
          return false;
        }
        if (e.type === 'keydown' && inAltBufferRef.current && e.key === 'PageUp' && !altScrolledUpRef.current) {
          altScrolledUpRef.current = true;
          setAltScrolledUp(true);
        }
        // F11: 全屏切换；F2: 重命名（TabNav / ConfigNav / TerminalTabBar）
        // 返回 false 让这些键冒泡到 document，不被 xterm 消费
        if (e.type === 'keydown' && (e.key === 'F11' || e.key === 'F2')) return false;
        // 应用内快捷键（导航开关/设置/新建/关闭标签）放行到 window 分发器,不被 xterm 消费;
        // autocomplete 不在此列,由 capture 阶段 handleKeyDown 本地拦截
        if (isAppHotkeyEvent(e)) return false;
        return true;
      });

      const tOpen = performance.now();
      terminal.open(terminalRef.current!);
      cleanupFns.push(installTerminalMouseGuard(terminal));
      void bootLog(`initTerminal[${terminalId}]: terminal.open() took ${(performance.now() - tOpen).toFixed(0)}ms`);

      // 仅对在屏终端挂接 WebGL，离屏超过 1.5s 后释放 GL 上下文与 VRAM，避免多标签突破浏览器 8~16 个上限触发静默丢失风暴。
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
        if (disposed || !onScreenRef.current || webglAddonRef.current) return;
        const webglAddon = new WebglAddon();
        webglAddon.onContextLoss(() => {
          if (webglAddonRef.current === webglAddon) {
            webglAddonRef.current = null;
          }
          try { webglAddon.dispose(); } catch {}
          try {
            if (terminal.cols === 0 || terminal.rows === 0) {
              terminal.resize(80, 24);
            }
            terminal.refresh(0, terminal.rows - 1);
          } catch { /* refresh may throw during teardown */ }
          if (disposed || !onScreenRef.current || webglRetriesRef.current >= 5) return;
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
      cleanupFns.push(() => {
        detachWebgl();
        attachWebglRef.current = null;
      });
      if (visibleRef.current) {
        const tFit = performance.now();
        if (webTakeoverDimensions) {
          terminal.resize(webTakeoverDimensions.cols, webTakeoverDimensions.rows);
        } else {
          fitAddon.fit();
        }
        void bootLog(`initTerminal[${terminalId}]: fitAddon.fit() took ${(performance.now() - tFit).toFixed(0)}ms`);
      }

      xtermRef.current = terminal;

      // 创建 WebGL context 通常会连续占用主线程 20-40ms。先让终端首帧完成，
      // 再在浏览器空闲阶段按需切换到 GPU 渲染器（仅当前在屏终端）。
      const attachWebglWhenIdle = () => {
        if (disposed || !onScreenRef.current) return;
        const tWebgl = performance.now();
        attachWebgl();
        void bootLog(`initTerminal[${terminalId}]: deferred WebGL addon took ${(performance.now() - tWebgl).toFixed(0)}ms`);
      };
      const idleWindow = window as Window & {
        requestIdleCallback?: Window['requestIdleCallback'];
        cancelIdleCallback?: Window['cancelIdleCallback'];
      };
      if (idleWindow.requestIdleCallback) {
        const idleId = idleWindow.requestIdleCallback(attachWebglWhenIdle, { timeout: 500 });
        cleanupFns.push(() => idleWindow.cancelIdleCallback?.(idleId));
      } else {
        const timerId = setTimeout(attachWebglWhenIdle, 50);
        cleanupFns.push(() => clearTimeout(timerId));
      }

      // Keep the OS IME candidate anchor stable while composing. Some TUIs
      // repaint status areas while keeping their visual input prompt elsewhere.
      const disposeStableImeAnchor = installStableImeAnchor(
        terminal,
        () => inAltBufferRef.current || hasTuiInputChrome(terminal),
      );
      if (disposeStableImeAnchor) cleanupFns.push(disposeStableImeAnchor);

      // A split-hidden pane has display:none and xterm would measure it as 5x10.
      // Wait until it is visible before fitting or synchronizing its PTY.
      if (visibleRef.current && !webTakeoverDimensions) {
        queuePtyResize(terminal.rows, terminal.cols);
      }

      // Flush buffered output that arrived before xterm was ready in one write.
      if (preOpenOutputBuffer.length > 0) {
        const combined = preOpenOutputBuffer.join('');
        preOpenOutputBuffer.length = 0;
        preOpenChars = 0;
        writeTerminalOutput(combined);
      }
      fitAddonRef.current = fitAddon;

      void bootLog(`initTerminal[${terminalId}]: TOTAL took ${(performance.now() - tTotal).toFixed(0)}ms`);

      // --- Resize handling (learned from VS Code's terminalResizeDebouncer) ---
      const doFit = (force?: boolean, redeclarePty?: boolean): boolean => {
        if (disposed || !visibleRef.current || !xtermRef.current || !fitAddonRef.current) return false;

        if (webTakeoverDimensions) {
          const { rows, cols } = webTakeoverDimensions;
          if (terminal.rows !== rows || terminal.cols !== cols) {
            terminal.resize(cols, rows);
          }
          return true;
        }

        // Don't resize while TUI is active in alternate buffer.
        // TUI programs (claude code, vim, htop) manage their own screen layout
        // and expect stable terminal dimensions.  Resize is triggered when
        // exiting the alt buffer via checkAltBuffer().
        // `force` bypasses this guard for deliberate split-screen layout changes.
        if ((inAltBufferRef.current || hasTuiInputChrome(terminal)) && !force) return false;

        // 防止 fit() 在容器尺寸为 0 时把 xterm 设为 0×0（布局过渡期间可能发生）。
        // F11 切换 panels-hidden + 分屏场景：.terminal-content 宽度突变时，
        // ResizeObserver 可能在过渡帧里先于 CSS 落定拿到 0 尺寸；若直接 fit，
        // xterm 会进入 0×0 不可见状态（容器已变宽但 canvas 还是 0），表现为黑屏。
        // 阈值放宽到 < 1（只在真正为 0 时跳过），下一帧 ResizeObserver 通常会
        // 拿到稳定尺寸，fit 会自动跟上。
        const container = terminalRef.current;
        if (container) {
          const rect = container.getBoundingClientRect();
          if (rect.width < 1 || rect.height < 1) return false;
        }

        fitAddonRef.current.fit();
        // A final layout repair may redeclare an unchanged stable size. This is
        // intentionally still serialized with all ordinary resize requests.
        queuePtyResize(terminal.rows, terminal.cols, redeclarePty);
        return true;
      };

      // Force an immediate resize (bypasses debounce) for tab switches and other
      // visibility changes where we need the correct dimensions right away.
      let imeAnchorSyncRaf: number | null = null;
      const imeAnchorSyncTimers: number[] = [];
      const syncImeAnchorAfterLayout = () => {
        const syncImeAnchor = syncImeAnchorOf(terminal);
        if (syncImeAnchor) {
          syncImeAnchor();
        }
        if (imeAnchorSyncRaf !== null) {
          cancelAnimationFrame(imeAnchorSyncRaf);
        }
        imeAnchorSyncRaf = requestAnimationFrame(() => {
          imeAnchorSyncRaf = null;
          if (disposed) return;
          const nextSyncImeAnchor = syncImeAnchorOf(terminal);
          if (nextSyncImeAnchor) {
            nextSyncImeAnchor();
          }
        });
      };

      const syncImeAnchorThroughTuiRedraw = () => {
        syncImeAnchorAfterLayout();
        while (imeAnchorSyncTimers.length > 0) {
          window.clearTimeout(imeAnchorSyncTimers.pop());
        }
        for (const delay of [50, 150]) {
          imeAnchorSyncTimers.push(window.setTimeout(syncImeAnchorAfterLayout, delay));
        }
      };

      const forceFit = (force?: boolean, redeclarePty?: boolean) => {
        if (disposed || !visibleRef.current) return false;
        if (resizeTimerRef.current) {
          clearTimeout(resizeTimerRef.current);
          resizeTimerRef.current = null;
        }
        const fitted = doFit(force, redeclarePty);
        if (force) {
          syncImeAnchorThroughTuiRedraw();
        } else {
          syncImeAnchorAfterLayout();
        }
        return fitted;
      };

      // ResizeObserver: respond to container size changes with debouncing.
      // Learned from VS Code's TerminalResizeDebouncer:
      // - Vertical resize is cheap, apply immediately
      // - Horizontal resize is expensive (reflow), debounce it
      // - When buffer is small (< 200 lines), apply immediately to avoid visual glitches
      const DEBOUNCE_THRESHOLD = 200; // Buffer length threshold for debouncing
      const HORIZONTAL_DEBOUNCE_MS = 100;

      let pendingResizeTimer: ReturnType<typeof setTimeout> | null = null;

      const applyResize = (immediate: boolean) => {
        if (disposed || !visibleRef.current || !xtermRef.current) return;

        const bufferLength = xtermRef.current.buffer.normal.length;
        const isSmallBuffer = bufferLength < DEBOUNCE_THRESHOLD;

        // Apply immediately if requested or buffer is small
        if (immediate || isSmallBuffer) {
          if (pendingResizeTimer) {
            clearTimeout(pendingResizeTimer);
            pendingResizeTimer = null;
          }
          forceFit();
          return;
        }

        // For large buffers, debounce resize to avoid expensive reflow
        // blocking the UI during TUI program updates
        if (pendingResizeTimer) {
          clearTimeout(pendingResizeTimer);
        }
        pendingResizeTimer = setTimeout(() => {
          pendingResizeTimer = null;
          if (!disposed) {
            forceFit();
          }
        }, HORIZONTAL_DEBOUNCE_MS);
      };

      const resizeObserver = new ResizeObserver(() => {
        if (disposed || !visibleRef.current || !xtermRef.current) return;
        applyResize(false);
      });
      const activateTimer = setTimeout(() => {
        if (!disposed) resizeObserver.observe(terminalRef.current!);
      }, 500);
      cleanupFns.push(() => {
        clearTimeout(activateTimer);
        resizeObserver.disconnect();
        if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
        if (pendingResizeTimer) clearTimeout(pendingResizeTimer);
        if (imeAnchorSyncRaf !== null) cancelAnimationFrame(imeAnchorSyncRaf);
        while (imeAnchorSyncTimers.length > 0) {
          window.clearTimeout(imeAnchorSyncTimers.pop());
        }
      });

      // Expose forceFit for the isActive effect below
      setForceFit(terminal, forceFit);

      // --- TUI buffer tracking (learned from VS Code's terminalInstance.ts) ---
      // Track alternate buffer to detect TUI programs (vim, claude, htop, etc.)
      const checkAltBuffer = () => {
        const inAlt = terminal.buffer.active === terminal.buffer.alternate;
        if (inAlt) {
          clearAutocomplete();
        }
        if (inAltBufferRef.current && !inAlt) {
          // TUI program just exited: force viewport refresh to clear stale content.
          // This mirrors VS Code's forceRefresh() which calls viewport._innerRefresh().
          try {
            xtermCoreOf(terminal)?.viewport?._innerRefresh?.();
          } catch { /* xterm internal API may change */ }
          // Schedule a deferred fit to handle any dimension mismatch
          setTimeout(() => {
            if (!disposed) forceFit();
          }, 100);
        }
        inAltBufferRef.current = inAlt;
        setInAltBuffer(inAlt);
        if (!inAlt) {
          stopAltScrollBurst();
          cancelAltJump();
          if (altScrolledUpRef.current) {
            altScrolledUpRef.current = false;
            setAltScrolledUp(false);
          }
        }
      };
      terminal.buffer.onBufferChange(checkAltBuffer);
      checkAltBuffer();


      // Auto-focus after initialization
      terminal.focus();

      const xtermViewport = terminal.element!.querySelector('.xterm-viewport') as HTMLElement;
      if (xtermViewport) {
        scrollViewportRef.current = xtermViewport;
        let scrollRaf = 0;
        const updateScrollbarDom = () => {
          scrollRaf = 0;
          if (disposed) return;
          const wrapper = scrollWrapperRef.current;
          const thumb = scrollThumbRef.current;
          if (!wrapper || !thumb) return;
          const el = xtermViewport;
          const scrollable = el.scrollHeight > el.clientHeight;
          if (!scrollable) {
            scrollThumbHeightRef.current = 0;
            wrapper.style.display = 'none';
            if (normalAwayFromBottomRef.current) {
              normalAwayFromBottomRef.current = false;
              setNormalAwayFromBottom(false);
            }
            return;
          }
          const ratio = el.clientHeight / el.scrollHeight;
          const thumbH = Math.max(20, el.clientHeight * ratio);
          const maxTop = el.clientHeight - thumbH;
          const maxScrollTop = el.scrollHeight - el.clientHeight;
          const top = maxScrollTop > 0 ? (el.scrollTop / maxScrollTop) * maxTop : 0;
          const away = maxScrollTop - el.scrollTop > 24;
          if (away !== normalAwayFromBottomRef.current) {
            normalAwayFromBottomRef.current = away;
            setNormalAwayFromBottom(away);
          }
          scrollThumbHeightRef.current = thumbH;
          wrapper.style.display = 'block';
          thumb.style.height = `${thumbH}px`;
          thumb.style.transform = `translateY(${top}px)`;
        };
        const syncScrollbar = () => {
          if (scrollRaf) return;
          scrollRaf = requestAnimationFrame(updateScrollbarDom);
        };
        xtermViewport.addEventListener('scroll', syncScrollbar, { passive: true });
        syncScrollbar();
        const ro = new ResizeObserver(syncScrollbar);
        ro.observe(xtermViewport);
        const onTerminalWheel = (ev: WheelEvent) => {
          if (!inAltBufferRef.current) return;
          cancelAltJump();
          if (ev.deltaY < 0) {
            stopAltScrollBurst();
            if (!altScrolledUpRef.current) {
              altScrolledUpRef.current = true;
              setAltScrolledUp(true);
            }
          }
        };
        terminal.element!.addEventListener('wheel', onTerminalWheel, { passive: true, capture: true });
        cleanupFns.push(() => {
          if (scrollRaf) cancelAnimationFrame(scrollRaf);
          xtermViewport.removeEventListener('scroll', syncScrollbar);
          terminal.element?.removeEventListener('wheel', onTerminalWheel, true);
          ro.disconnect();
          stopAltScrollBurst();
          cancelAltJump();
        });
      }

      // 括号粘贴（含 xterm 自身的中键粘贴）同样必须一次性写入，理由见 sendPastedText。

      // 远端 Linux 会话的 cd 解析按 POSIX 语义（审查 M-22）：ssh/docker/k8s
      // 不能套用 Windows 规则，否则解析出的路径持久化后会在恢复时注入错误 cd。
      // 本地 bash（Linux 桌面 / Docker 服务端）同样是 POSIX 路径，一并纳入。
      const isUnixSession = () => {
        const type = useAppStore.getState().sessions.find(s => s.id === terminalId)?.terminalType;
        if (type === 'ssh' || type === 'docker' || type === 'k8s') return true;
        return defaultShellType() === 'bash';
      };

      terminal.onData((data) => {
        if (readOnlyRef.current) return;
        if (altJumpTimerRef.current !== null) {
          cancelAltJump();
        }
        // Track command history on Enter
        if (data === '\r' || data === '\n') {
          handleClaudeTerminalInputActivity(terminalId);
          setTuiActivityTick((v) => v + 1);
          if (inAltBufferRef.current && altScrolledUpRef.current) {
            altScrolledUpRef.current = false;
            setAltScrolledUp(false);
          }
          clearAutocomplete();
          // Enter 后稍等缓冲区刷新，检测 cd 命令并记录目录
          setTimeout(() => {
            if (!disposed) detectAndTrackCd(terminal, terminalId, isUnixSession());
          }, 50);
        }

        const isBracketedPaste = data.startsWith('\x1b[200~');
        if (isBracketedPaste) {
          const inner = data.endsWith('\x1b[201~') ? data.slice(6, -6) : data.slice(6);
          // 粘贴内容中可能包含 cd 命令，提取最后一个 cd 的目标目录
          const lines = inner.split(/\r?\n/);
          for (const ln of lines) {
            const trimmed = ln.trim();
            if (/^cd(\s|$)/i.test(trimmed)) {
              const args = trimmed.split(/\s+/);
              const cwd = useAppStore.getState().sessionDirectories[terminalId] || '';
              const target = resolveCdTarget(cwd, args[1], isUnixSession());
              if (target) {
                useAppStore.getState().setSessionDirectory(terminalId, target);
              }
            }
          }
          if (inner.includes('\n')) {
            // 同 sendPastedText：行尾归一化为 CR，避免 ConPTY 把 LF 当 Ctrl+Enter 上报。
            onOutputRef.current(terminalId, `\x1b[200~${inner.replace(/\r?\n/g, '\r')}\x1b[201~`);
          } else {
            onOutputRef.current(terminalId, data);
          }
        } else if (data.length > 1 && /[\r\n]/.test(data)) {
          // 同 sendPastedText：行尾归一化为 CR，避免 ConPTY 把 LF 当 Ctrl+Enter 上报
          const sanitized = data.replace(/\r?\n/g, '\r');
          onOutputRef.current(terminalId, `\x1b[200~${sanitized}\x1b[201~`);
        } else {
          onOutputRef.current(terminalId, data);
        }
      });

      // 计算补全面板锚点（光标位置），供自动弹出与快捷键唤起共用
      const computeAutocompleteAnchors = () => {
        const buffer = terminal.buffer.active;
        const screenEl = terminal.element!.querySelector('.xterm-screen') as HTMLElement;
        if (!screenEl) return null;
        const screenRect = screenEl.getBoundingClientRect();
        const cellW = screenRect.width / terminal.cols;
        const cellH = screenRect.height / terminal.rows;
        const anchorX = screenRect.left + buffer.cursorX * cellW;
        const anchorBelowY = screenRect.top + (buffer.cursorY + 1) * cellH;
        const anchorAboveY = screenRect.top + buffer.cursorY * cellH;
        return {
          x: anchorX,
          y: anchorBelowY,
          anchorX,
          anchorBelowY,
          anchorAboveY,
          inlineX: anchorX,
          inlineY: screenRect.top + buffer.cursorY * cellH,
          inlineHeight: cellH,
        };
      };

      // 打开补全面板。forceAll 时输入为空也显示全部命令（快捷键唤起，内置搜索框）
      const openAutocomplete = (forceAll = false) => {
        if (disposed) return;
        if (readOnlyRef.current || !allowsTerminalAutocomplete(terminal)) {
          clearAutocomplete();
          return;
        }
        const input = getInputAtCursor(terminal) ?? '';
        if (!input && !forceAll) {
          updateAutocomplete(null);
          return;
        }
        const searchable = forceAll;
        // 搜索面板用全量模糊匹配（可滚动浏览）；自动弹出保持 8 条上限
        const matches = searchable
          ? (input ? getTerminalSuggestions(input) : getAllSuggestions())
          : getCommandSuggestions(input);
        if (matches.length === 0) {
          updateAutocomplete(null);
          return;
        }
        const anchors = computeAutocompleteAnchors();
        if (!anchors) return;
        if (searchable) setAutocompleteSearch(input);
        updateAutocomplete({
          items: matches,
          // 搜索面板默认高亮第一条，Enter/Tab 直接插入
          index: searchable ? 0 : -1,
          selectionExplicit: false,
          input,
          // 空输入（全部命令）时无内联提示，避免首条命令整体浮现在光标处
          inlineCompletion: input ? getAutocompleteCompletion(matches[0].command, input) : '',
          ...anchors,
          searchable: searchable || undefined,
        });
      };

      const autocompleteRefresh = installAutocompleteRefresh(terminal, () => {
        // 快捷键打开的搜索面板保留用户的搜索内容。
        if (!autocompleteRef.current?.searchable) openAutocomplete();
      }, clearAutocomplete);
      autocompleteRefreshRef.current = autocompleteRefresh;
      cleanupFns.push(() => {
        autocompleteRefresh.dispose();
        if (autocompleteRefreshRef.current === autocompleteRefresh) autocompleteRefreshRef.current = null;
      });

      const containerEl = terminalRef.current!;

      const acceptAutocompleteCommand = (command: string): boolean => {
        if (!allowsTerminalAutocomplete(terminal)) {
          clearAutocomplete();
          return false;
        }
        const input = getInputAtCursor(terminal);
        if (!input) return false;
        const completion = getAutocompleteCompletion(command, input);
        if (!completion) return false;
        onOutputRef.current(terminalId, completion);
        clearAutocomplete();
        return true;
      };

      const acceptActiveAutocomplete = (): boolean => {
        const ac = autocompleteRef.current;
        if (!ac || ac.items.length === 0) return false;
        const index = ac.index >= 0 ? ac.index : 0;
        return acceptAutocompleteCommand(ac.items[index].command);
      };

      // Capture-phase keydown — fires before xterm's internal textarea sees the event
      const handleKeyDown = (e: KeyboardEvent) => {
        // 补全面板内部的按键（如搜索框）由面板自行处理，避免被终端快捷键逻辑截获
        if ((e.target as HTMLElement | null)?.closest?.('.autocomplete-popup')) return;
        if (isTerminalCopyShortcut(e)) {
          // 搜索框等输入控件保留自己的复制行为。
          if (e.target !== terminal.textarea) return;
          const selection = terminal.getSelection();
          if (selection) {
            // 网页端交给浏览器的原生 copy 事件处理。
            if (!browserClient) {
              e.preventDefault();
              e.stopPropagation();
              desktopCopyKeyHeld = true;
              copyDesktopSelection(selection);
            }
            return;
          }
        }
        // 只读模式仅允许复制和搜索。
        if (readOnlyRef.current) {
          if (e.key === 'f' && e.ctrlKey && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            setSearchVisible(true);
            return;
          }
          // Block all other input in readOnly mode
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (browserClient && isBrowserPasteShortcut(e)) return;
        // 补全面板快捷键：面板开→关、关→开（空输入时显示全部命令）
        const autocompleteHotkey = getHotkey('autocomplete');
        if (autocompleteHotkey && matchesHotkey(e, autocompleteHotkey)) {
          e.preventDefault();
          e.stopPropagation();
          if (autocompleteRef.current) {
            closeAutocomplete();
          } else {
            openAutocomplete(true);
          }
          return;
        }
        const autocompleteAllowed = allowsTerminalAutocomplete(terminal);
        if (!autocompleteAllowed) {
          clearAutocomplete();
        }
        // Tab: accept autocomplete suggestion
        if (autocompleteAllowed && e.key === 'Tab' && !e.ctrlKey && !e.altKey) {
          if (acceptActiveAutocomplete()) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
        }
        // RightArrow: accept inline ghost suggestion, matching common terminal UX.
        if (autocompleteAllowed && e.key === 'ArrowRight' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
          const ac = autocompleteRef.current;
          if (ac?.inlineCompletion && acceptActiveAutocomplete()) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
        }
        // Escape: close autocomplete
        if (autocompleteAllowed && e.key === 'Escape') {
          if (autocompleteRef.current) {
            e.preventDefault();
            e.stopPropagation();
            clearAutocomplete();
            return;
          }
        }
        // ArrowUp/ArrowDown: navigate autocomplete
        if (autocompleteAllowed && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && autocompleteRef.current) {
          const ac = autocompleteRef.current;
          if (ac.items.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            let newIndex: number;
            if (e.key === 'ArrowDown') {
              newIndex = ac.index < 0 ? 0 : Math.min(ac.index + 1, ac.items.length - 1);
            } else {
              newIndex = ac.index < 0 ? ac.items.length - 1 : Math.max(ac.index - 1, 0);
            }
            updateAutocomplete({
              ...ac,
              index: newIndex,
              selectionExplicit: true,
              inlineCompletion: getAutocompleteCompletion(ac.items[newIndex].command, ac.input),
            });
            return;
          }
        }
        // Enter: accept autocomplete suggestion without submitting
        if (autocompleteAllowed && e.key === 'Enter' && !e.ctrlKey && !e.shiftKey && autocompleteRef.current) {
          const ac = autocompleteRef.current;
          if (ac.items.length > 0 && ac.index >= 0 && ac.selectionExplicit) {
            e.preventDefault();
            e.stopPropagation();
            acceptAutocompleteCommand(ac.items[ac.index].command);
            return;
          }
        }
        if (e.key === 'Enter' && (e.ctrlKey || e.shiftKey)) {
          // 应用已启用 kitty 键盘协议时，Shift+Enter 必须交给 xterm 自己编码成
          // CSI 13;2u（kitty 下带修饰键只能走 CSI-u），自行注入字节会被 TUI 当成
          // 普通 Enter 或未绑定组合。
          if (e.shiftKey && !e.ctrlKey && getKittyKeyboardFlags(terminal) > 0) return;
          e.preventDefault();
          e.stopPropagation();
          // 显式换行（不提交）。
          // Windows ConPTY 会把注入的 LF 上报成 Ctrl+Enter，Codex 不识别该组合，
          // 表现为 Shift+Enter 完全没反应（N-9）。因此 TUI（alt buffer）里改注入
          // Alt+Enter（ESC+CR）：ConPTY 会把它翻译成带 LEFT_ALT_PRESSED 的 Enter，
          // 而 Codex / Claude Code 的默认键位都把 Alt+Enter 绑定为插入换行。
          // 非 Windows 继续用 LF（Linux 上是 Ctrl+J）；普通 shell 不注入 ESC，
          // 避免 vim 等程序把 ESC 当成退出插入模式（bash 的 Meta-Return 也未绑定）。
          const tuiActive = inAltBufferRef.current || hasTuiInputChrome(terminal);
          onOutputRef.current(terminalId, buildNumber && tuiActive ? '\x1b\r' : '\n');
          return;
        }
        if (e.key === 'v' && e.ctrlKey && !e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          // Try reading file paths from clipboard first (files copied in Explorer)
          readClipboardFilePaths().then((paths) => {
            if (disposed || readOnlyRef.current) return;
            if (paths.length > 0) {
              const IMAGE_EXT = /\.(png|jpg|jpeg|gif|bmp|ico|svg|webp|tiff|tif)$/i;
              if (paths.length === 1 && IMAGE_EXT.test(paths[0])) {
                onOutputRef.current(terminalId, `[图片:${paths[0]}]`);
              } else {
                onOutputRef.current(terminalId, paths.join(' '));
              }
            } else {
              // No file paths — fall back to image (e.g. screenshot), then text
              void pasteFromClipboard().then((result) => {
                if (disposed || readOnlyRef.current || !result) return;
                if (result.kind === 'image') {
                  onOutputRef.current(terminalId, `[图片:${result.path}]`);
                  return;
                }
                const text = result.text;
                const trimmed = text.trim();
                if (/^[A-Za-z]:[\\/]/.test(trimmed) && !trimmed.includes('\n')) {
                  onOutputRef.current(terminalId, trimmed.replace(/"/g, '\\"'));
                } else {
                  // 多行粘贴统一走 sendPastedText（H-7）：行尾归一化为 CR，避免 ConPTY 当 Ctrl+Enter 上报
                  sendPastedText(text);
                }
              });
            }
          }).catch(() => {
            if (disposed || readOnlyRef.current) return;
            // readClipboardFilePaths 失败（无文件剪贴板权限等）→ 图片/文本回退
            void pasteFromClipboard().then((result) => {
              if (disposed || readOnlyRef.current || !result) return;
              if (result.kind === 'image') {
                onOutputRef.current(terminalId, `[图片:${result.path}]`);
              } else {
                sendPastedText(result.text);
              }
            });
          });
          return;
        }
        if (e.key === 'f' && e.ctrlKey && !e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          setSearchVisible(true);
          return;
        }
      };
      containerEl.addEventListener('keydown', handleKeyDown, true);
      cleanupFns.push(() => containerEl.removeEventListener('keydown', handleKeyDown, true));

      // Right-click context menu
      const xtermEl = terminal.element!;
      if (browserClient) {
        cleanupFns.push(installBrowserClipboard(terminal, {
          canPaste: () => !disposed && !readOnlyRef.current,
          uploadFiles,
          insertFiles: paths => sendPastedText(paths.map(path =>
            /\.(png|jpe?g|gif|bmp|ico|svg|webp|tiff?)$/i.test(path) ? `[图片:${path}]` : path
          ).join(' ')),
          onError: error => useAppStore.getState().showToast(
            error instanceof Error ? error.message : '粘贴文件上传失败', 'error'
          ),
        }));
      }

      let rightClickSelection: string | null = null;
      const shouldAutoPasteOnRightClick = (selection: string): boolean => {
        if (readOnlyRef.current || selection) return false;
        return getAppSettings().rightClickPaste;
      };

      const suppressRightClickEvent = (e: Event) => {
        e.preventDefault();
        e.stopImmediatePropagation();
      };

      const isSuppressingNativePaste = () => {
        return performance.now() < rightClickPasteRef.current.suppressNativePasteUntil;
      };

      const requestRightClickPaste = () => {
        const pasteState = rightClickPasteRef.current;
        const now = performance.now();
        pasteState.suppressNativePasteUntil = now + RIGHT_CLICK_NATIVE_PASTE_SUPPRESS_MS;

        if (pasteState.inFlight) return;
        pasteState.inFlight = true;

        void pasteFromClipboard().then((result) => {
          if (disposed || readOnlyRef.current || !result) return;
          if (result.kind === 'image') {
            onOutputRef.current(terminalId, `[图片:${result.path}]`);
          } else {
            const text = result.text;
            if (
              pasteState.lastText === text &&
              performance.now() - pasteState.lastTextAt < RIGHT_CLICK_PASTE_DEDUPE_MS
            ) {
              return;
            }
            pasteState.lastText = text;
            pasteState.lastTextAt = performance.now();
            sendPastedText(text);
          }
          terminal.focus();
        }).finally(() => {
          pasteState.inFlight = false;
        });
      };

      const handleRightMouseDown = (e: MouseEvent) => {
        if (browserClient || e.button !== 2) return;
        // 终端输出可能在菜单打开前重绘，先保留点击时的选区。
        rightClickSelection = terminal.getSelection();
        // 右键由本地菜单/粘贴处理，不能同时上报给 Codex 等启用鼠标协议的 TUI。
        suppressRightClickEvent(e);
        terminal.focus();
        // 每次右键手势开始时先复位，保证 mousedown/contextmenu 只粘贴一次
        rightClickPasteRef.current.gestureHandled = false;
        if (!shouldAutoPasteOnRightClick(rightClickSelection)) return;

        // Handle auto paste before xterm moves/focuses its hidden textarea for
        // the native context menu; otherwise a later paste path can join in.
        rightClickPasteRef.current.gestureHandled = true;
        requestRightClickPaste();
      };

      const handleRightMouseUp = (e: MouseEvent) => {
        if (!browserClient && e.button === 2) {
          suppressRightClickEvent(e);
        }
      };

      const handleRightAuxClick = (e: MouseEvent) => {
        if (!browserClient && e.button === 2) {
          suppressRightClickEvent(e);
        }
      };

      const handleNativePaste = (e: ClipboardEvent) => {
        if (isSuppressingNativePaste()) {
          suppressRightClickEvent(e);
        }
      };

      const handleContextMenu = (e: MouseEvent) => {
        // 网页端由 installBrowserClipboard 准备原生编辑菜单。
        if (browserClient) return;
        suppressRightClickEvent(e);
        // 优先保留右键按下时的选区，也允许菜单打开前刚完成的拖选生效。
        const selection = (e.button === 2 && rightClickSelection) || terminal.getSelection();
        rightClickSelection = null;
        if (shouldAutoPasteOnRightClick(selection)) {
          // mousedown 已为本次手势触发过粘贴则不再重复；否则作为兜底触发一次
          if (rightClickPasteRef.current.gestureHandled) {
            rightClickPasteRef.current.gestureHandled = false;
            return;
          }
          requestRightClickPaste();
          return;
        }

        if (!selection && isSuppressingNativePaste()) return;

        setContextMenu({
          x: e.clientX,
          y: e.clientY,
          anchorX: e.clientX,
          anchorY: e.clientY,
          visible: true,
          selection,
        });
      };
      xtermEl.addEventListener('mousedown', handleRightMouseDown, true);
      xtermEl.addEventListener('mouseup', handleRightMouseUp, true);
      xtermEl.addEventListener('auxclick', handleRightAuxClick, true);
      xtermEl.addEventListener('paste', handleNativePaste, true);
      xtermEl.addEventListener('contextmenu', handleContextMenu, true);
      cleanupFns.push(() => {
        rightClickPasteRef.current.inFlight = false;
        rightClickPasteRef.current.suppressNativePasteUntil = 0;
        xtermEl.removeEventListener('mousedown', handleRightMouseDown, true);
        xtermEl.removeEventListener('mouseup', handleRightMouseUp, true);
        xtermEl.removeEventListener('auxclick', handleRightAuxClick, true);
        xtermEl.removeEventListener('paste', handleNativePaste, true);
        xtermEl.removeEventListener('contextmenu', handleContextMenu, true);
      });

      // Ctrl+hover: 全局共享一对键鼠状态监听，通过根节点 class 控制超链接手型。
      cleanupFns.push(registerCtrlHover());

    };

    const resyncTerminalOutput = async () => {
      if (disposed || resyncInFlight || isWebBackend()) return;
      resyncInFlight = true;
      terminalOutputAttached = false;
      try {
        const drained = await drainTerminalOutput(terminalId);
        if (disposed) return;
        preOpenOutputBuffer.length = 0;
        preOpenChars = 0;
        xtermRef.current?.reset();
        if (drained) {
          handleOutput(drained);
        }
        terminalOutputAttached = true;
        if (pendingLiveOutput.length > 0) {
          const pending = pendingLiveOutput.join('');
          pendingLiveOutput.length = 0;
          pendingLiveChars = 0;
          handleOutput(pending);
        }
      } catch (err) {
        console.error('Failed to resync terminal output:', err);
        if (!disposed) {
          terminalOutputAttached = true;
          if (pendingLiveOutput.length > 0) {
            const pending = pendingLiveOutput.join('');
            pendingLiveOutput.length = 0;
            pendingLiveChars = 0;
            handleOutput(pending);
          }
        }
      } finally {
        resyncInFlight = false;
      }
    };

    void Promise.all([
      listen<WebTerminalResizePayload>('terminal-web-resize', (event) => {
        const payload = event.payload;
        if (payload.terminalId !== terminalId || disposed) return;

        useAppStore.getState().setTerminalWebTakeover(terminalId, true);
        pendingWebTakeoverRecoveryRef.current = false;
        webTakeoverDimensions = { rows: payload.rows, cols: payload.cols };
        pendingPtyResize = null;
        lastPtyDimensionsRef.current = webTakeoverDimensions;

        const terminal = xtermRef.current;
        if (!terminal) return;
        if (terminal.rows !== payload.rows || terminal.cols !== payload.cols) {
          terminal.resize(payload.cols, payload.rows);
        }
        try { terminal.refresh(0, terminal.rows - 1); } catch { /* renderer may be disposing */ }
      }),
      listen<string>('terminal-web-takeover-ended', (event) => {
        if (event.payload !== terminalId || disposed) return;

        useAppStore.getState().setTerminalWebTakeover(terminalId, false);
        webTakeoverDimensions = null;
        pendingPtyResize = null;
        lastPtyDimensionsRef.current = null;

        const terminal = xtermRef.current;
        if (!terminal || !visibleRef.current) {
          pendingWebTakeoverRecoveryRef.current = true;
          return;
        }
        const forceFit = forceFitOf(terminal);
        if (forceFit) {
          pendingWebTakeoverRecoveryRef.current = !forceFit(true, true);
        } else if (fitAddonRef.current) {
          fitAddonRef.current.fit();
          queuePtyResize(terminal.rows, terminal.cols, true);
          pendingWebTakeoverRecoveryRef.current = false;
        }
      }),
      ...(!isWebBackend()
        ? [listen<void>(`terminal_output_resync_${terminalId}`, () => {
            void resyncTerminalOutput();
          })]
        : []),
    ]).then((unlisteners) => {
      if (disposed) {
        unlisteners.forEach((unlisten) => unlisten());
        return;
      }
      cleanupFns.push(...unlisteners);
    });

    // Register the listener before attaching, but hold live events until the
    // startup snapshot has been written. The backend handshake guarantees that
    // snapshot output is never also emitted as a live event.
    (async () => {
      const tListener = performance.now();
      void bootLog(`initTerminal[${terminalId}]: registering onTerminalOutput listener`);
      const handleLiveOutput = (output: string) => {
        if (terminalOutputAttached) {
          handleOutput(output);
        } else if (output) {
          pendingLiveOutput.push(output);
          pendingLiveChars = trimBufferedOutput(
            pendingLiveOutput,
            pendingLiveChars + output.length,
            MAX_PENDING_LIVE_OUTPUT_CHARS,
            acknowledgeRendered,
          );
        }
      };
      const unlisten = await onTerminalOutput(terminalId, handleLiveOutput);
      if (disposed) { unlisten(); return; }
      cleanupFns.push(unlisten);
      void bootLog(`initTerminal[${terminalId}]: onTerminalOutput registered in ${(performance.now() - tListener).toFixed(0)}ms`);

      // Atomically attach and fetch everything produced before live delivery starts.
      try {
        const tDrain = performance.now();
        const drained = await drainTerminalOutput(terminalId);
        if (drained && !disposed) {
          handleOutput(drained);
        }
        if (!disposed) {
          terminalOutputAttached = true;
          if (pendingLiveOutput.length > 0) {
            const pending = pendingLiveOutput.join('');
            pendingLiveOutput.length = 0;
            pendingLiveChars = 0;
            handleOutput(pending);
          }
        }
        void bootLog(`initTerminal[${terminalId}]: drainTerminalOutput took ${(performance.now() - tDrain).toFixed(0)}ms, len=${drained?.length ?? 0}`);
      } catch (err) {
        console.error('Failed to drain terminal output:', err);
        if (!disposed) {
          terminalOutputAttached = true;
          if (pendingLiveOutput.length > 0) {
            const pending = pendingLiveOutput.join('');
            pendingLiveOutput.length = 0;
            pendingLiveChars = 0;
            handleOutput(pending);
          }
        }
      }
    })();

    void bootLog(`initTerminal[${terminalId}]: calling initTerminal()`);
    initTerminal();

    return () => {
      disposed = true;
      cancelPendingClaudeNotifications(terminalId);
      if (workingDebounce) {
        clearTimeout(workingDebounce);
        workingDebounce = null;
      }
      if (workingFallback) {
        clearTimeout(workingFallback);
        workingFallback = null;
      }
      unsentAckCharCount += pendingWriteChars + preOpenChars + pendingLiveChars;
      pendingWriteChars = 0;
      preOpenChars = 0;
      pendingLiveChars = 0;
      flushPendingAck();
      pendingPtyResize = null;
      preOpenOutputBuffer.length = 0;
      pendingLiveOutput.length = 0;
      cleanupFns.forEach(fn => fn());
      xtermRef.current?.dispose();
      xtermRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
      scrollViewportRef.current = null;
    };
  }, [terminalId]);

  // 按是否在屏管理 WebGL 上下文：切走 1.5s 后释放 GL 上下文，切回时立即重新挂接并重绘。
  useEffect(() => {
    if (effectiveOnScreen) {
      if (webglDisposeTimerRef.current) {
        clearTimeout(webglDisposeTimerRef.current);
        webglDisposeTimerRef.current = null;
      }
      const term = xtermRef.current;
      if (term && !webglAddonRef.current) {
        webglRetriesRef.current = 0;
        attachWebglRef.current?.();
        try {
          if (term.rows > 0) term.refresh(0, term.rows - 1);
        } catch { /* renderer may be disposing */ }
      }
      return;
    }
    if (webglRetryTimerRef.current) {
      clearTimeout(webglRetryTimerRef.current);
      webglRetryTimerRef.current = null;
    }
    if (webglDisposeTimerRef.current) {
      clearTimeout(webglDisposeTimerRef.current);
    }
    webglDisposeTimerRef.current = setTimeout(() => {
      webglDisposeTimerRef.current = null;
      if (!onScreenRef.current && webglAddonRef.current) {
        const addon = webglAddonRef.current;
        webglAddonRef.current = null;
        try { addon.dispose(); } catch {}
      }
    }, 1500);
  }, [effectiveOnScreen]);

  // 渲染进程内存压力由 utils/rendererMemoryGuard 广播：优先压缩回滚历史，
  // 这是单个终端里占比最大、且可以无损丢弃（对运行中的 TUI 无副作用）的内存。
  useEffect(() => {
    const applyScrollback = (value: number) => {
      const term = xtermRef.current;
      if (!term || term.options.scrollback === value) return;
      try {
        term.options.scrollback = value;
      } catch {
        // 渲染器已销毁时忽略。
      }
    };
    const onPressure = () => applyScrollback(TERMINAL_SCROLLBACK_UNDER_PRESSURE);
    const onRelief = () => applyScrollback(TERMINAL_SCROLLBACK);
    window.addEventListener('terminal-memory-pressure', onPressure);
    window.addEventListener('terminal-memory-relief', onRelief);
    return () => {
      window.removeEventListener('terminal-memory-pressure', onPressure);
      window.removeEventListener('terminal-memory-relief', onRelief);
    };
  }, [terminalId]);

  usePtyResize({
    terminalRef,
    xtermRef,
    fitAddonRef,
    visibleRef,
    onScreenRef,
    pendingWebTakeoverRecoveryRef,
    terminalId,
    isActive,
    visible,
    onScreen: effectiveOnScreen,
    splitMode,
    windowMode,
  });

  const handleSearch = useCallback((direction: 'next' | 'prev' = 'next') => {
    const searchAddon = searchAddonRef.current;
    if (!searchAddon || !searchText) return;
    if (direction === 'next') {
      searchAddon.findNext(searchText, { caseSensitive: searchCaseSensitive, regex: false });
    } else {
      searchAddon.findPrevious(searchText, { caseSensitive: searchCaseSensitive, regex: false });
    }
  }, [searchText, searchCaseSensitive]);

  const handleCloseSearch = useCallback(() => {
    setSearchVisible(false);
    setSearchText('');
    searchAddonRef.current?.clearDecorations();
  }, []);

  const handleContextMenuAction = useCallback((action: 'copy' | 'paste') => {
    const terminal = xtermRef.current;
    if (!terminal) return;
    if (action === 'copy') {
      if (contextMenu.selection) copyDesktopSelection(contextMenu.selection);
      terminal.focus();
    } else if (!readOnlyRef.current) {
      void pasteFromClipboard().then((result) => {
        if (xtermRef.current !== terminal || readOnlyRef.current || !result) return;
        if (result.kind === 'image') {
          onOutputRef.current(terminalId, `[图片:${result.path}]`);
        } else {
          sendPastedText(result.text);
        }
        terminal.focus();
      });
    }
    setContextMenu({ x: 0, y: 0, anchorX: 0, anchorY: 0, visible: false });
  }, [contextMenu.selection, sendPastedText, terminalId]);

  // Close context menu on click outside, keydown, or scroll
  useEffect(() => {
    if (!contextMenu.visible) return;
    const close = () => setContextMenu({ x: 0, y: 0, anchorX: 0, anchorY: 0, visible: false });
    document.addEventListener('click', close, { once: true });
    document.addEventListener('keydown', close);
    document.addEventListener('wheel', close);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', close);
      document.removeEventListener('wheel', close);
    };
  }, [contextMenu.visible]);

  // Close autocomplete on click outside
  useEffect(() => {
    if (!autocomplete) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.autocomplete-popup')) {
        closeAutocomplete();
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [autocomplete, closeAutocomplete]);

  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  const { dragOver, internalDragOver, uploads, dismissUpload } = useDragDrop({
    terminalRef,
    isActiveRef,
    readOnly,
    onDrop: (text) => {
      if (readOnlyRef.current) return;
      onOutputRef.current(terminalId, text);
      xtermRef.current?.focus();
    },
  });

  return (
    <div
      ref={terminalRef}
      className={`terminal-instance${dragOver || internalDragOver ? ' drag-over' : ''}`}
      style={{ backgroundColor: termBg }}
    >
      <TerminalUploadProgress uploads={uploads} onDismiss={dismissUpload} />
      {searchVisible && (
        <div className="terminal-search-bar">
          <input
            className="terminal-search-input"
            value={searchText}
            onChange={(e) => {
              setSearchText(e.target.value);
              if (e.target.value) {
                searchAddonRef.current?.findNext(e.target.value, {
                  caseSensitive: searchCaseSensitive,
                  regex: false,
                });
              } else {
                searchAddonRef.current?.clearDecorations();
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                handleSearch(e.shiftKey ? 'prev' : 'next');
              } else if (e.key === 'Escape') {
                handleCloseSearch();
              }
            }}
            placeholder="搜索终端输出..."
            autoFocus
          />
          <button
            className={`terminal-search-case ${searchCaseSensitive ? 'active' : ''}`}
            onClick={() => {
              const next = !searchCaseSensitive;
              setSearchCaseSensitive(next);
              // 切换大小写后必须按新选项重新搜索，否则高亮仍是旧规则的结果。
              if (searchAddonRef.current && searchText) {
                searchAddonRef.current.findNext(searchText, { caseSensitive: next, regex: false });
              }
            }}
            title="区分大小写"
          >
            Aa
          </button>
          <button className="terminal-search-nav" onClick={() => handleSearch('prev')} title="上一个">▲</button>
          <button className="terminal-search-nav" onClick={() => handleSearch('next')} title="下一个">▼</button>
          <button className="terminal-search-close" onClick={handleCloseSearch} title="关闭 (Esc)" aria-label="关闭搜索">
            <X aria-hidden="true" />
          </button>
        </div>
      )}
      {contextMenu.visible && (
        <div
          ref={contextMenuRef}
          className="terminal-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <div
            className={`context-menu-item${contextMenu.selection ? '' : ' disabled'}`}
            aria-disabled={!contextMenu.selection}
            onClick={() => handleContextMenuAction('copy')}
          >
            复制
          </div>
          <div className="context-menu-item" onClick={() => handleContextMenuAction('paste')}>
            粘贴
          </div>
          <div
            className={`context-menu-item${isSsh || readOnly ? ' disabled' : ''}`}
            title={isSsh ? 'SSH 远程会话读不到本地图片路径' : '剪贴板图片转为 @路径 引用（Claude Code）'}
            onClick={() => {
              if (isSsh || readOnly) return;
              setPasteImageOpen(true);
              setContextMenu({ x: 0, y: 0, anchorX: 0, anchorY: 0, visible: false });
            }}
          >
            粘贴图片…
          </div>
        </div>
      )}
      {pasteImageOpen && (
        <PasteImageDialog
          onClose={() => setPasteImageOpen(false)}
          onInsert={handlePasteImageInsert}
        />
      )}
      {autocomplete?.inlineCompletion && (
        <div
          className="autocomplete-inline-ghost"
          style={{
            left: autocomplete.inlineX,
            top: autocomplete.inlineY,
            height: autocomplete.inlineHeight,
            lineHeight: `${autocomplete.inlineHeight}px`,
            fontSize: `${resolveSplitFontSize(splitMode, getAppSettings())}px`,
          }}
        >
          {autocomplete.inlineCompletion}
        </div>
      )}
      {autocomplete && (autocomplete.items.length > 0 || autocomplete.searchable) && (
        <div
          ref={autocompletePopupRef}
          className={`autocomplete-popup ${autocomplete.searchable ? 'has-search' : ''}`}
          style={{ left: autocomplete.x, top: autocomplete.y }}
        >
          {autocomplete.searchable && (
            <input
              className="autocomplete-search"
              type="text"
              placeholder="搜索命令或说明..."
              value={autocompleteSearch}
              autoFocus
              onChange={(e) => {
                const query = e.target.value;
                setAutocompleteSearch(query);
                const items = query ? getTerminalSuggestions(query) : getAllSuggestions();
                updateAutocomplete({ ...autocomplete, items, index: items.length > 0 ? 0 : -1 });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  closeAutocomplete();
                  return;
                }
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  if (autocomplete.items.length === 0) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const delta = e.key === 'ArrowDown' ? 1 : -1;
                  const next = Math.min(Math.max(autocomplete.index + delta, 0), autocomplete.items.length - 1);
                  updateAutocomplete({ ...autocomplete, index: next });
                  return;
                }
                if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) {
                  const item = autocomplete.items[autocomplete.index >= 0 ? autocomplete.index : 0];
                  if (!item) return;
                  e.preventDefault();
                  e.stopPropagation();
                  acceptSearchPick(item.command);
                }
              }}
            />
          )}
          {autocomplete.items.length === 0 && (
            <div className="autocomplete-empty">无匹配命令</div>
          )}
          {autocomplete.items.map((cmd, i) => (
            <div
              key={cmd.command}
              className={`autocomplete-item ${i === autocomplete.index ? 'selected' : ''}`}
              onClick={() => {
                const buffer = xtermRef.current?.buffer.active;
                const term = xtermRef.current;
                if (!buffer || !term || !allowsTerminalAutocomplete(term)) {
                  closeAutocomplete();
                  return;
                }
                acceptSearchPick(cmd.command);
              }}
            >
              <span className="autocomplete-cmd">{cmd.command}</span>
              {cmd.kind && <span className="autocomplete-kind">{SUGGESTION_KIND_LABEL[cmd.kind]}</span>}
              <span className="autocomplete-desc">{cmd.desc}</span>
            </div>
          ))}
        </div>
      )}
      <div
        ref={scrollWrapperRef}
        className="terminal-scroll-wrapper"
        style={{ display: 'none' }}
      >
        <div className="terminal-scroll-track">
          <div
            ref={scrollThumbRef}
            className="terminal-scroll-thumb"
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const vp = scrollViewportRef.current;
              if (!vp) return;
              const startY = e.clientY;
              const startScrollTop = vp.scrollTop;
              const maxScrollTop = vp.scrollHeight - vp.clientHeight;
              const maxThumbTop = vp.clientHeight - scrollThumbHeightRef.current;
              const onMove = (ev: MouseEvent) => {
                if (maxThumbTop <= 0 || maxScrollTop <= 0) return;
                const delta = ev.clientY - startY;
                vp.scrollTop = startScrollTop + (delta / maxThumbTop) * maxScrollTop;
              };
              const onUp = () => {
                cleanup();
              };
              const cleanup = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                if (scrollbarDragCleanupRef.current === cleanup) {
                  scrollbarDragCleanupRef.current = null;
                }
              };
              scrollbarDragCleanupRef.current?.();
              scrollbarDragCleanupRef.current = cleanup;
              document.addEventListener('mousemove', onMove);
              document.addEventListener('mouseup', onUp);
            }}
          />
        </div>
      </div>
      <TerminalScrollControls
        inAltBuffer={inAltBuffer}
        showScrollToBottom={inAltBuffer ? altScrolledUp : normalAwayFromBottom}
        onScrollToBottom={triggerScrollToBottom}
        onAltScrollStep={sendAltScrollStep}
        offsetBottom={Boolean(isSsh)}
      />
      {!readOnly && (
        <TuiMessageNavigator
          terminalId={terminalId}
          isActive={Boolean(isActive)}
          visible={Boolean(visible)}
          enabled={messageQuickJump}
          activityTick={tuiActivityTick}
          jumpingLabel={jumpingLabel}
          onCancelJump={cancelAltJump}
          onJumpToTurn={handleJumpToTurn}
        />
      )}
      {isSsh && <ServerMonitor terminalId={terminalId} isSsh isActive={Boolean(isActive)} />}
    </div>
  );
});
