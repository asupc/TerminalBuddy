import { FC, memo, useEffect, useRef, useState, useCallback, useLayoutEffect } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import type { WebglAddon } from '@xterm/addon-webgl';
import { getTerminalLoadingMode, onTerminalOutput, drainTerminalOutput, getWindowsBuildNumber } from '../../services/tauri';
import { defaultShellType, isBrowserClient, isWebBackend } from '../../services/platform';
import { ServerMonitor } from '../shared/ServerMonitor';
import { listen } from './../../services/remoteWorkspace/events';
import { getAppSettings } from '../../utils/settings';
import { isAppHotkeyEvent } from '../../services/hotkeys';
import { bootLog } from '../../utils/bootLog';
import { useAppStore } from '../../stores/appStore';
import { isLightBackground, type TerminalColors } from '../../utils/terminalTheme';
import { installTerminalMouseGuard } from '../../utils/terminalMouse';
import { cancelPendingClaudeNotifications, handleClaudeTerminalInputActivity } from '../../services/claudeNotification';
import '@xterm/xterm/css/xterm.css';
import './TerminalInstance.css';
import { resolveSplitFontSize, recolorCodexInputBuffer } from './instance-utils';
import {
  TerminalContextMenuState, AutocompleteState, RightClickPasteState,
  fitFloatingElementToViewport,
  hasTuiInputChrome, allowsTerminalAutocomplete,
  getInputAtCursor, getAutocompleteCompletion,
  installStableImeAnchor,
  resolveCdTarget, detectAndTrackCd,
  pasteFromClipboard, forceFitOf,
} from './terminal-helpers';
import type { WebTerminalResizePayload } from './terminal-helpers';
import { usePtyResize } from './hooks/usePtyResize';
import { useDragDrop } from './hooks/useDragDrop';
import { useTerminalScrollControl } from './hooks/useTerminalScrollControl';
import { TerminalUploadProgress } from './TerminalUploadProgress';
import { TerminalScrollControls } from './TerminalScrollControls';
import { TuiMessageNavigator } from './TuiMessageNavigator';
import { isBrowserPasteShortcut } from './browser-clipboard';
import { TerminalOverlays } from './TerminalOverlays';
import { copyDesktopSelection, installTerminalKeyHandler, installTerminalRightClickHandlers, registerCtrlHover } from './terminalInputHandlers';
import { installTerminalLayoutAndScrollbar } from './terminalLayout';
import { createTerminalLinkOpener, installTerminalWebgl, toXtermCanvasTheme } from './terminalLinkAndWebgl';
import { createPtyResizeQueue, createTerminalOutputPipeline } from './terminalOutputPipeline';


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

/** xterm 回滚行数上限。237 列时每行约占 8B/格，5 万行单个终端约需 95MB。 */
const TERMINAL_SCROLLBACK = 10000;
/** 内存压力下临时压缩回滚：先回收历史，再考虑整页刷新。 */
const TERMINAL_SCROLLBACK_UNDER_PRESSURE = 2000;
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
  const autocompleteRefreshRef = useRef<ReturnType<typeof import('./terminal-helpers').installAutocompleteRefresh> | null>(null);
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

  const [tuiActivityTick, setTuiActivityTick] = useState(0);
  const [messageQuickJump, setMessageQuickJump] = useState(() => getAppSettings().messageQuickJump);
  useEffect(() => {
    const sync = () => setMessageQuickJump(getAppSettings().messageQuickJump);
    window.addEventListener('app-settings-changed', sync);
    return () => window.removeEventListener('app-settings-changed', sync);
  }, []);

  const inAltBufferRef = useRef(false);
  const scrollControl = useTerminalScrollControl({
    terminalId,
    xtermRef,
    inAltBufferRef,
    readOnlyRef,
    onOutputRef,
  });
  const scrollControlRef = useRef(scrollControl);
  scrollControlRef.current = scrollControl;

  // Resize-related refs (learned from VS Code's terminal implementation)
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPtyDimensionsRef = useRef<{ cols: number; rows: number } | null>(null);
  const [termBg, setTermBg] = useState(colorTheme?.background || '#1e1e1e');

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
    let resyncInFlight = false;
    const cleanupFns: (() => void)[] = [];
    let webTakeoverDimensions: { rows: number; cols: number } | null = null;

    const clearAutocomplete = () => {
      autocompleteRefreshRef.current?.cancel();
      if (autocompleteRef.current) closeAutocomplete();
    };

    const ptyResize = createPtyResizeQueue({
      terminalId,
      isDisposed: () => disposed,
      visibleRef,
      lastPtyDimensionsRef,
    });
    const queuePtyResize = ptyResize.queuePtyResize;

    const pipeline = createTerminalOutputPipeline({
      terminalId,
      isDisposed: () => disposed,
      xtermRef,
      colorThemeRef,
      codexTuiRef,
      autocompleteRef,
      clearAutocomplete,
    });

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

      const confirmAndOpenTerminalLink = createTerminalLinkOpener();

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
          scrollControlRef.current.triggerScrollToBottom();
          return false;
        }
        if (e.type === 'keydown' && inAltBufferRef.current && e.key === 'PageUp') {
          scrollControlRef.current.setAltUp(true);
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

      const webgl = installTerminalWebgl({
        terminal,
        terminalId,
        isDisposed: () => disposed,
        onScreenRef,
        webglAddonRef,
        webglRetriesRef,
        webglRetryTimerRef,
        webglDisposeTimerRef,
        attachWebglRef,
      });
      cleanupFns.push(webgl.cleanup);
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

      cleanupFns.push(webgl.scheduleIdleAttach());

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
      pipeline.flushPreOpen();
      fitAddonRef.current = fitAddon;

      void bootLog(`initTerminal[${terminalId}]: TOTAL took ${(performance.now() - tTotal).toFixed(0)}ms`);

      cleanupFns.push(installTerminalLayoutAndScrollbar({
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
        isDisposed: () => disposed,
        getWebTakeoverDimensions: () => webTakeoverDimensions,
        queuePtyResize,
        clearAutocomplete,
      }));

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
        const isEnter = data === '\r' || data === '\n';
        scrollControlRef.current.onUserInput(isEnter);
        // Track command history on Enter
        if (isEnter) {
          handleClaudeTerminalInputActivity(terminalId);
          setTuiActivityTick((v) => v + 1);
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

      cleanupFns.push(installTerminalKeyHandler({
        terminal,
        terminalId,
        containerEl: terminalRef.current!,
        browserClient,
        buildNumber,
        isDisposed: () => disposed,
        readOnlyRef,
        inAltBufferRef,
        onOutputRef,
        autocompleteRef,
        autocompleteRefreshRef,
        setAutocompleteSearch,
        updateAutocomplete,
        clearAutocomplete,
        closeAutocomplete,
        setSearchVisible,
        sendPastedText,
        onDesktopCopyKeyDown: () => { desktopCopyKeyHeld = true; },
      }));

      cleanupFns.push(installTerminalRightClickHandlers({
        terminal,
        terminalId,
        browserClient,
        isDisposed: () => disposed,
        readOnlyRef,
        onOutputRef,
        rightClickPasteRef,
        sendPastedText,
        setContextMenu,
      }));

      // Ctrl+hover: 全局共享一对键鼠状态监听，通过根节点 class 控制超链接手型。
      cleanupFns.push(registerCtrlHover());

    };

    const resyncTerminalOutput = async () => {
      if (disposed || resyncInFlight || isWebBackend()) return;
      resyncInFlight = true;
      pipeline.setAttached(false);
      try {
        const drained = await drainTerminalOutput(terminalId);
        if (disposed) return;
        pipeline.clearPreOpen();
        xtermRef.current?.reset();
        if (drained) pipeline.handleOutput(drained);
        pipeline.flushPendingLiveOutput();
      } catch (err) {
        console.error('Failed to resync terminal output:', err);
        if (!disposed) pipeline.flushPendingLiveOutput();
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
        ptyResize.clearPending();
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
        ptyResize.clearPending();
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
      const unlisten = await onTerminalOutput(terminalId, pipeline.handleLiveOutput);
      if (disposed) { unlisten(); return; }
      cleanupFns.push(unlisten);
      void bootLog(`initTerminal[${terminalId}]: onTerminalOutput registered in ${(performance.now() - tListener).toFixed(0)}ms`);

      // Atomically attach and fetch everything produced before live delivery starts.
      try {
        const tDrain = performance.now();
        const drained = await drainTerminalOutput(terminalId);
        if (drained && !disposed) {
          pipeline.handleOutput(drained);
        }
        if (!disposed) {
          pipeline.flushPendingLiveOutput();
        }
        void bootLog(`initTerminal[${terminalId}]: drainTerminalOutput took ${(performance.now() - tDrain).toFixed(0)}ms, len=${drained?.length ?? 0}`);
      } catch (err) {
        console.error('Failed to drain terminal output:', err);
        if (!disposed) {
          pipeline.flushPendingLiveOutput();
        }
      }
    })();

    void bootLog(`initTerminal[${terminalId}]: calling initTerminal()`);
    initTerminal();

    return () => {
      disposed = true;
      cancelPendingClaudeNotifications(terminalId);
      pipeline.dispose();
      ptyResize.clearPending();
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
      <TerminalOverlays
        searchVisible={searchVisible}
        searchText={searchText}
        setSearchText={setSearchText}
        searchCaseSensitive={searchCaseSensitive}
        setSearchCaseSensitive={setSearchCaseSensitive}
        searchAddonRef={searchAddonRef}
        onSearch={handleSearch}
        onCloseSearch={handleCloseSearch}
        contextMenu={contextMenu}
        setContextMenu={setContextMenu}
        contextMenuRef={contextMenuRef}
        isSsh={isSsh}
        readOnly={readOnly}
        onContextMenuAction={handleContextMenuAction}
        pasteImageOpen={pasteImageOpen}
        setPasteImageOpen={setPasteImageOpen}
        onPasteImageInsert={handlePasteImageInsert}
        autocomplete={autocomplete}
        autocompletePopupRef={autocompletePopupRef}
        autocompleteSearch={autocompleteSearch}
        setAutocompleteSearch={setAutocompleteSearch}
        updateAutocomplete={updateAutocomplete}
        closeAutocomplete={closeAutocomplete}
        acceptSearchPick={acceptSearchPick}
        xtermRef={xtermRef}
        splitMode={splitMode}
        scrollWrapperRef={scrollWrapperRef}
        scrollThumbRef={scrollThumbRef}
        scrollViewportRef={scrollViewportRef}
        scrollThumbHeightRef={scrollThumbHeightRef}
        scrollbarDragCleanupRef={scrollbarDragCleanupRef}
      />
      <TerminalScrollControls
        inAltBuffer={scrollControl.inAltBuffer}
        showScrollToBottom={scrollControl.showScrollToBottom}
        onScrollToBottom={scrollControl.triggerScrollToBottom}
        onAltScrollStep={scrollControl.sendAltScrollStep}
        offsetBottom={Boolean(isSsh)}
      />
      {!readOnly && (
        <TuiMessageNavigator
          terminalId={terminalId}
          isActive={Boolean(isActive)}
          visible={Boolean(visible)}
          enabled={messageQuickJump}
          activityTick={tuiActivityTick}
          jumpingLabel={scrollControl.jumpingLabel}
          onCancelJump={scrollControl.cancelAltJump}
          onJumpToTurn={scrollControl.handleJumpToTurn}
        />
      )}
      {isSsh && <ServerMonitor terminalId={terminalId} isSsh isActive={Boolean(isActive)} />}
    </div>
  );
});
