import type { MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { readClipboardFilePaths, writeDesktopClipboardText } from '../../services/tauri';
import { getAppSettings, matchesHotkey } from '../../utils/settings';
import { getHotkey } from '../../services/hotkeys';
import { getAllSuggestions, getTerminalSuggestions } from '../../data/commandTemplates';
import { useAppStore } from '../../stores/appStore';
import { uploadFiles } from '../../services/browser/connection';
import { RIGHT_CLICK_NATIVE_PASTE_SUPPRESS_MS, RIGHT_CLICK_PASTE_DEDUPE_MS } from './instance-utils';
import {
  allowsTerminalAutocomplete,
  getAutocompleteCompletion,
  getCommandSuggestions,
  getInputAtCursor,
  getKittyKeyboardFlags,
  hasTuiInputChrome,
  installAutocompleteRefresh,
  pasteFromClipboard,
  type AutocompleteState,
  type RightClickPasteState,
  type TerminalContextMenuState,
} from './terminal-helpers';
import { installBrowserClipboard, isBrowserPasteShortcut, isTerminalCopyShortcut } from './browser-clipboard';

export function copyDesktopSelection(selection: string): void {
  if (!selection) return;
  void writeDesktopClipboardText(selection).catch(error => {
    const message = typeof error === 'string' ? error : '复制失败：无法写入系统剪贴板';
    useAppStore.getState().showToast(message, 'error');
  });
}

// 共享单对 Ctrl 按键监听，避免每个终端实例都在 document 上重复注册 keydown/keyup。
let ctrlHoverConsumers = 0;
let ctrlHoverCleanup: (() => void) | null = null;
export function registerCtrlHover(): () => void {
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

export interface KeyHandlerDeps {
  terminal: Terminal;
  terminalId: string;
  containerEl: HTMLElement;
  browserClient: boolean;
  buildNumber: number | null;
  isDisposed: () => boolean;
  readOnlyRef: MutableRefObject<boolean>;
  inAltBufferRef: MutableRefObject<boolean>;
  onOutputRef: MutableRefObject<(sessionId: string, data: string) => void>;
  autocompleteRef: MutableRefObject<AutocompleteState | null>;
  autocompleteRefreshRef: MutableRefObject<ReturnType<typeof installAutocompleteRefresh> | null>;
  setAutocompleteSearch: (v: string) => void;
  updateAutocomplete: (val: AutocompleteState | null) => void;
  clearAutocomplete: () => void;
  closeAutocomplete: () => void;
  setSearchVisible: (v: boolean) => void;
  sendPastedText: (text: string, submit?: boolean) => boolean;
  onDesktopCopyKeyDown: () => void;
}

export function installTerminalKeyHandler(deps: KeyHandlerDeps): () => void {
  const {
    terminal,
    terminalId,
    containerEl,
    browserClient,
    buildNumber,
    isDisposed,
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
    onDesktopCopyKeyDown,
  } = deps;

  const computeAutocompleteAnchors = () => {
    const buffer = terminal.buffer.active;
    const screenEl = terminal.element!.querySelector('.xterm-screen') as HTMLElement;
    if (!screenEl) return null;
    const screenRect = screenEl.getBoundingClientRect();
    const cellW = screenRect.width / terminal.cols;
    const cellH = screenRect.height / terminal.rows;
    const anchorX = screenRect.left + buffer.cursorX * cellW;
    return {
      x: anchorX,
      y: screenRect.top + (buffer.cursorY + 1) * cellH,
      anchorX,
      anchorBelowY: screenRect.top + (buffer.cursorY + 1) * cellH,
      anchorAboveY: screenRect.top + buffer.cursorY * cellH,
      inlineX: anchorX,
      inlineY: screenRect.top + buffer.cursorY * cellH,
      inlineHeight: cellH,
    };
  };

  const openAutocomplete = (forceAll = false) => {
    if (isDisposed()) return;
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
      index: searchable ? 0 : -1,
      selectionExplicit: false,
      input,
      inlineCompletion: input ? getAutocompleteCompletion(matches[0].command, input) : '',
      ...anchors,
      searchable: searchable || undefined,
    });
  };

  const autocompleteRefresh = installAutocompleteRefresh(terminal, () => {
    if (!autocompleteRef.current?.searchable) openAutocomplete();
  }, clearAutocomplete);
  autocompleteRefreshRef.current = autocompleteRefresh;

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

  const handleKeyDown = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement | null)?.closest?.('.autocomplete-popup')) return;
    if (isTerminalCopyShortcut(e)) {
      if (e.target !== terminal.textarea) return;
      const selection = terminal.getSelection();
      if (selection) {
        if (!browserClient) {
          e.preventDefault();
          e.stopPropagation();
          onDesktopCopyKeyDown();
          copyDesktopSelection(selection);
        }
        return;
      }
    }
    if (readOnlyRef.current) {
      if (e.key === 'f' && e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        setSearchVisible(true);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (browserClient && isBrowserPasteShortcut(e)) return;
    const autocompleteHotkey = getHotkey('autocomplete');
    if (autocompleteHotkey && matchesHotkey(e, autocompleteHotkey)) {
      e.preventDefault();
      e.stopPropagation();
      if (autocompleteRef.current) closeAutocomplete();
      else openAutocomplete(true);
      return;
    }
    const autocompleteAllowed = allowsTerminalAutocomplete(terminal);
    if (!autocompleteAllowed) clearAutocomplete();
    if (autocompleteAllowed && e.key === 'Tab' && !e.ctrlKey && !e.altKey) {
      if (acceptActiveAutocomplete()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
    if (autocompleteAllowed && e.key === 'ArrowRight' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const ac = autocompleteRef.current;
      if (ac?.inlineCompletion && acceptActiveAutocomplete()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
    if (autocompleteAllowed && e.key === 'Escape' && autocompleteRef.current) {
      e.preventDefault();
      e.stopPropagation();
      clearAutocomplete();
      return;
    }
    if (autocompleteAllowed && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && autocompleteRef.current) {
      const ac = autocompleteRef.current;
      if (ac.items.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const newIndex = e.key === 'ArrowDown'
          ? (ac.index < 0 ? 0 : Math.min(ac.index + 1, ac.items.length - 1))
          : (ac.index < 0 ? ac.items.length - 1 : Math.max(ac.index - 1, 0));
        updateAutocomplete({
          ...ac,
          index: newIndex,
          selectionExplicit: true,
          inlineCompletion: getAutocompleteCompletion(ac.items[newIndex].command, ac.input),
        });
        return;
      }
    }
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
      if (e.shiftKey && !e.ctrlKey && getKittyKeyboardFlags(terminal) > 0) return;
      e.preventDefault();
      e.stopPropagation();
      const tuiActive = inAltBufferRef.current || hasTuiInputChrome(terminal);
      onOutputRef.current(terminalId, buildNumber && tuiActive ? '\x1b\r' : '\n');
      return;
    }
    if (e.key === 'v' && e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      const fallbackPaste = () => {
        void pasteFromClipboard().then((result) => {
          if (isDisposed() || readOnlyRef.current || !result) return;
          if (result.kind === 'image') {
            onOutputRef.current(terminalId, `[图片:${result.path}]`);
            return;
          }
          const trimmed = result.text.trim();
          if (/^[A-Za-z]:[\\/]/.test(trimmed) && !trimmed.includes('\n')) {
            onOutputRef.current(terminalId, trimmed.replace(/"/g, '\\"'));
          } else {
            sendPastedText(result.text);
          }
        });
      };
      readClipboardFilePaths().then((paths) => {
        if (isDisposed() || readOnlyRef.current) return;
        if (paths.length > 0) {
          const IMAGE_EXT = /\.(png|jpg|jpeg|gif|bmp|ico|svg|webp|tiff|tif)$/i;
          onOutputRef.current(
            terminalId,
            paths.length === 1 && IMAGE_EXT.test(paths[0]) ? `[图片:${paths[0]}]` : paths.join(' '),
          );
        } else {
          fallbackPaste();
        }
      }).catch(() => {
        if (!isDisposed() && !readOnlyRef.current) fallbackPaste();
      });
      return;
    }
    if (e.key === 'f' && e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      setSearchVisible(true);
    }
  };

  containerEl.addEventListener('keydown', handleKeyDown, true);
  return () => {
    autocompleteRefresh.dispose();
    if (autocompleteRefreshRef.current === autocompleteRefresh) autocompleteRefreshRef.current = null;
    containerEl.removeEventListener('keydown', handleKeyDown, true);
  };
}

export interface RightClickHandlerDeps {
  terminal: Terminal;
  terminalId: string;
  browserClient: boolean;
  isDisposed: () => boolean;
  readOnlyRef: MutableRefObject<boolean>;
  onOutputRef: MutableRefObject<(sessionId: string, data: string) => void>;
  rightClickPasteRef: MutableRefObject<RightClickPasteState>;
  sendPastedText: (text: string, submit?: boolean) => boolean;
  setContextMenu: (v: TerminalContextMenuState) => void;
}

export function installTerminalRightClickHandlers(deps: RightClickHandlerDeps): () => void {
  const {
    terminal,
    terminalId,
    browserClient,
    isDisposed,
    readOnlyRef,
    onOutputRef,
    rightClickPasteRef,
    sendPastedText,
    setContextMenu,
  } = deps;
  const xtermEl = terminal.element!;
  const cleanups: Array<() => void> = [];

  if (browserClient) {
    cleanups.push(installBrowserClipboard(terminal, {
      canPaste: () => !isDisposed() && !readOnlyRef.current,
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
  const shouldAutoPasteOnRightClick = (selection: string): boolean =>
    !readOnlyRef.current && !selection && getAppSettings().rightClickPaste;

  const suppressRightClickEvent = (e: Event) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  const isSuppressingNativePaste = () =>
    performance.now() < rightClickPasteRef.current.suppressNativePasteUntil;

  const requestRightClickPaste = () => {
    const pasteState = rightClickPasteRef.current;
    pasteState.suppressNativePasteUntil = performance.now() + RIGHT_CLICK_NATIVE_PASTE_SUPPRESS_MS;
    if (pasteState.inFlight) return;
    pasteState.inFlight = true;
    void pasteFromClipboard().then((result) => {
      if (isDisposed() || readOnlyRef.current || !result) return;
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
    rightClickSelection = terminal.getSelection();
    suppressRightClickEvent(e);
    terminal.focus();
    rightClickPasteRef.current.gestureHandled = false;
    if (!shouldAutoPasteOnRightClick(rightClickSelection)) return;
    rightClickPasteRef.current.gestureHandled = true;
    requestRightClickPaste();
  };

  const handleRightSuppress = (e: MouseEvent) => {
    if (!browserClient && e.button === 2) suppressRightClickEvent(e);
  };

  const handleNativePaste = (e: ClipboardEvent) => {
    if (isSuppressingNativePaste()) suppressRightClickEvent(e);
  };

  const handleContextMenu = (e: MouseEvent) => {
    if (browserClient) return;
    suppressRightClickEvent(e);
    const selection = (e.button === 2 && rightClickSelection) || terminal.getSelection();
    rightClickSelection = null;
    if (shouldAutoPasteOnRightClick(selection)) {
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
  xtermEl.addEventListener('mouseup', handleRightSuppress, true);
  xtermEl.addEventListener('auxclick', handleRightSuppress, true);
  xtermEl.addEventListener('paste', handleNativePaste, true);
  xtermEl.addEventListener('contextmenu', handleContextMenu, true);
  cleanups.push(() => {
    rightClickPasteRef.current.inFlight = false;
    rightClickPasteRef.current.suppressNativePasteUntil = 0;
    xtermEl.removeEventListener('mousedown', handleRightMouseDown, true);
    xtermEl.removeEventListener('mouseup', handleRightSuppress, true);
    xtermEl.removeEventListener('auxclick', handleRightSuppress, true);
    xtermEl.removeEventListener('paste', handleNativePaste, true);
    xtermEl.removeEventListener('contextmenu', handleContextMenu, true);
  });

  return () => cleanups.forEach(fn => fn());
}
