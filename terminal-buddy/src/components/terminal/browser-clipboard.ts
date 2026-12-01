import type { Terminal } from '@xterm/xterm';

interface BrowserClipboardOptions {
  canPaste: () => boolean;
  uploadFiles: (files: File[]) => Promise<string[]>;
  insertFiles: (paths: string[]) => void;
  onError: (error: unknown) => void;
}

export function isBrowserPasteShortcut(event: KeyboardEvent): boolean {
  if (event.altKey) return false;
  return (event.key.toLowerCase() === 'v' && (event.ctrlKey || event.metaKey))
    || (event.key === 'Insert' && event.shiftKey && !event.ctrlKey && !event.metaKey);
}

export function isTerminalCopyShortcut(event: KeyboardEvent): boolean {
  return event.key.toLowerCase() === 'c' && (event.ctrlKey || event.metaKey)
    && !event.altKey && !event.shiftKey && !event.isComposing;
}

/** 通过浏览器原生剪贴板事件支持局域网 HTTP 下的终端复制与粘贴。 */
export function installBrowserClipboard(terminal: Terminal, options: BrowserClipboardOptions): () => void {
  const element = terminal.element!;
  const textarea = terminal.textarea;
  let disposed = false;
  let preparedSelection: string | null = null;
  let copyKeyHeld = false;
  element.setAttribute('data-native-context-menu', '');

  const prepareSelection = (selection: string) => {
    if (!textarea) return;
    textarea.value = selection;
    textarea.select();
    preparedSelection = selection;
  };
  const resetClipboardSurface = () => {
    element.removeAttribute('data-native-context-menu-open');
    if (textarea && preparedSelection !== null && textarea.value === preparedSelection.replace(/\r\n?/g, '\n')) {
      textarea.value = '';
    }
    preparedSelection = null;
  };

  // xterm 会把 textarea 移到鼠标下供浏览器显示编辑菜单；菜单打开时保留这个位置。
  const openMenu = (event: MouseEvent) => {
    element.setAttribute('data-native-context-menu-open', '');
    // 右键 mousedown 不再交给 xterm；Firefox 原本在该事件中准备编辑菜单，
    // 因此这里也要把公开的 textarea 放到鼠标下，保留原生复制/粘贴入口。
    const screen = element.querySelector<HTMLElement>('.xterm-screen');
    if (!textarea || !screen) return;
    const selection = preparedSelection ?? terminal.getSelection();
    const { left, top } = screen.getBoundingClientRect();
    Object.assign(textarea.style, {
      width: '20px', height: '20px', zIndex: '1000',
      left: (event.clientX - left - 10) + 'px',
      top: (event.clientY - top - 10) + 'px',
    });
    textarea.focus({ preventScroll: true });
    prepareSelection(selection);
  };
  const onMouseDown = (event: MouseEvent) => {
    if (event.button === 2) {
      openMenu(event);
      // 只阻止鼠标协议上报，保留浏览器默认菜单。否则 Codex 等 TUI 会收到
      // 右键并尝试读取服务器剪贴板，报 clipboard text is unavailable。
      event.stopImmediatePropagation();
    } else resetClipboardSurface();
  };
  const onRightMouseEvent = (event: MouseEvent) => {
    if (event.button === 2) event.stopImmediatePropagation();
  };
  const onContextMenu = (event: MouseEvent) => {
    openMenu(event);
    // 保留浏览器菜单，阻止 xterm 再次处理右键并覆盖已有选区。
    event.stopImmediatePropagation();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target !== textarea || event.key.toLowerCase() !== 'c') return;
    copyKeyHeld = false;
    if (!isTerminalCopyShortcut(event)) return;
    const selection = terminal.getSelection();
    if (!selection) return;
    prepareSelection(selection);
    copyKeyHeld = true;
    // 让浏览器触发 copy，同时阻止 xterm 把快捷键发送到 PTY。
    event.stopImmediatePropagation();
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (!copyKeyHeld || event.key.toLowerCase() !== 'c') return;
    copyKeyHeld = false;
    // 启用 Kitty 或 Win32 键盘协议时，松键也可能被编码成终端输入。
    event.stopImmediatePropagation();
  };
  const onCopy = (event: ClipboardEvent) => {
    const selection = preparedSelection ?? terminal.getSelection();
    if (!selection || !event.clipboardData) return;
    event.clipboardData.setData('text/plain', selection);
    event.preventDefault();
    event.stopImmediatePropagation();
    resetClipboardSurface();
  };
  const onPaste = (event: ClipboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    resetClipboardSurface();
    if (disposed || !options.canPaste() || !event.clipboardData) return;

    const files = Array.from(event.clipboardData.files);
    if (files.length) {
      void options.uploadFiles(files).then(paths => {
        if (disposed || !options.canPaste()) return;
        options.insertFiles(paths);
        terminal.focus();
      }).catch(error => {
        if (!disposed) options.onError(error);
      });
      return;
    }

    // 只交给 xterm 一次，沿用换行归一化、括号粘贴与终端 onData 路径。
    const text = event.clipboardData.getData('text/plain');
    if (text) terminal.paste(text);
    terminal.focus();
  };

  element.addEventListener('mousedown', onMouseDown, true);
  element.addEventListener('mouseup', onRightMouseEvent, true);
  element.addEventListener('auxclick', onRightMouseEvent, true);
  element.addEventListener('contextmenu', onContextMenu, true);
  element.addEventListener('keydown', onKeyDown, true);
  element.addEventListener('keyup', onKeyUp, true);
  element.addEventListener('copy', onCopy, true);
  element.addEventListener('paste', onPaste, true);
  element.ownerDocument.addEventListener('pointerdown', resetClipboardSurface, true);
  element.ownerDocument.addEventListener('keydown', resetClipboardSurface, true);
  return () => {
    disposed = true;
    resetClipboardSurface();
    element.removeAttribute('data-native-context-menu');
    element.removeEventListener('mousedown', onMouseDown, true);
    element.removeEventListener('mouseup', onRightMouseEvent, true);
    element.removeEventListener('auxclick', onRightMouseEvent, true);
    element.removeEventListener('contextmenu', onContextMenu, true);
    element.removeEventListener('keydown', onKeyDown, true);
    element.removeEventListener('keyup', onKeyUp, true);
    element.removeEventListener('copy', onCopy, true);
    element.removeEventListener('paste', onPaste, true);
    element.ownerDocument.removeEventListener('pointerdown', resetClipboardSurface, true);
    element.ownerDocument.removeEventListener('keydown', resetClipboardSurface, true);
  };
}
