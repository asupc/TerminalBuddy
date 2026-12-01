import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const exports = {};
runInNewContext(ts.transpileModule(
  readFileSync(new URL('../src/components/terminal/browser-clipboard.ts', import.meta.url), 'utf8'),
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } },
).outputText, { exports });
const { installBrowserClipboard, isTerminalCopyShortcut, isBrowserPasteShortcut } = exports;

// Node EventTarget requires the object form of capture when removing a listener.
class DomEvents extends EventTarget {
  addEventListener(type, callback, options) {
    super.addEventListener(type, callback, typeof options === 'boolean' ? { capture: options } : options);
  }
  removeEventListener(type, callback, options) {
    super.removeEventListener(type, callback, typeof options === 'boolean' ? { capture: options } : options);
  }
}
class Element extends DomEvents {
  ownerDocument = new DomEvents();
  attributes = new Map();
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  querySelector(selector) {
    assert.equal(selector, '.xterm-screen');
    return { getBoundingClientRect: () => ({ left: 50, top: 80 }) };
  }
}
const event = (type, data = {}) => Object.assign(new Event(type, { cancelable: true }), data);
const copyEvent = (clipboard) => event('copy', {
  clipboardData: { setData: (format, text) => clipboard.set(format, text) },
});
const terminalKey = (type, textarea, data) => Object.defineProperty(event(type, data), 'target', {
  value: textarea,
});
const pasteEvent = (text = '', files = []) => event('paste', {
  clipboardData: { files, getData: format => format === 'text/plain' ? text : '' },
});
function fixture(overrides = {}, selection = '') {
  const calls = { texts: [], files: [], uploads: [], errors: [], focus: 0, selects: 0 };
  const element = new Element();
  const textarea = { value: '', style: {}, focus: () => calls.focus++, select: () => calls.selects++ };
  const terminal = { element, textarea, getSelection: () => selection, paste: text => calls.texts.push(text), focus: () => calls.focus++ };
  let writable = true;
  const dispose = installBrowserClipboard(terminal, {
    canPaste: () => writable,
    uploadFiles: async files => { calls.uploads.push(files); return ['/uploads/image.png']; },
    insertFiles: paths => calls.files.push(...paths),
    onError: error => calls.errors.push(error),
    ...overrides,
  });
  return {
    element, textarea, calls, dispose,
    readOnly: () => { writable = false; },
    setSelection: value => { selection = value; },
  };
}
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

// No navigator.clipboard exists here: HTTP paste must use only the event payload.
{
  const f = fixture();
  let legacyPasteCalls = 0;
  f.element.addEventListener('paste', () => legacyPasteCalls++);
  const e = pasteEvent('第一行\r\n第二行');
  f.element.dispatchEvent(e);
  assert.equal(e.defaultPrevented, true);
  assert.deepEqual(f.calls.texts, ['第一行\r\n第二行']);
  assert.equal(legacyPasteCalls, 0, 'xterm default handler must not send a second paste');
  assert.equal(f.calls.focus, 1);
  f.dispose();
}
{
  const f = fixture({}, '选中的内容');
  assert.equal(f.element.hasAttribute('data-native-context-menu'), true);
  const e = event('contextmenu', { clientX: 100, clientY: 110 });
  f.element.dispatchEvent(e);
  assert.equal(e.defaultPrevented, false, 'native context menu must remain available');
  assert.equal(f.textarea.value, '选中的内容', 'Native Copy must use the terminal selection');
  assert.equal(f.textarea.style.left, '40px');
  assert.equal(f.textarea.style.top, '20px');
  assert.equal(f.calls.selects, 1, 'The textarea must be ready before the browser opens its editing menu');
  assert.equal(f.element.hasAttribute('data-native-context-menu-open'), true);
  f.element.ownerDocument.dispatchEvent(event('keydown'));
  assert.equal(f.element.hasAttribute('data-native-context-menu-open'), false);
  f.element.dispatchEvent(event('mousedown', { button: 2, clientX: 120, clientY: 130 }));
  assert.equal(f.element.hasAttribute('data-native-context-menu-open'), true);
  assert.equal(f.textarea.style.left, '60px');
  assert.equal(f.textarea.style.top, '40px');
  assert.equal(f.calls.selects, 2, 'Firefox needs the textarea ready on mousedown, before contextmenu');
  f.element.dispatchEvent(pasteEvent('right click'));
  assert.equal(f.element.hasAttribute('data-native-context-menu-open'), false);
  f.dispose();
  assert.equal(f.element.hasAttribute('data-native-context-menu'), false);
}
// 右键准备菜单时保留原始选区，终端后续重绘也不会改变本次复制内容。
{
  const f = fixture({}, '原始选区\n第二行');
  f.readOnly();
  let xtermMenus = 0;
  let xtermCopies = 0;
  f.element.addEventListener('contextmenu', () => xtermMenus++);
  f.element.addEventListener('copy', () => xtermCopies++);
  f.element.dispatchEvent(event('mousedown', { button: 2, clientX: 100, clientY: 110 }));
  f.setSelection('');
  f.element.dispatchEvent(event('contextmenu', { clientX: 100, clientY: 110 }));
  const clipboard = new Map();
  const copy = copyEvent(clipboard);
  f.element.dispatchEvent(copy);
  assert.deepEqual([...clipboard], [['text/plain', '原始选区\n第二行']]);
  assert.equal(copy.defaultPrevented, true);
  assert.equal(xtermMenus + xtermCopies, 0);
  assert.equal(f.textarea.value, '');
  assert.equal(f.element.hasAttribute('data-native-context-menu-open'), false);
  f.dispose();
}
// 有选区时复制快捷键交给浏览器，无选区时 Ctrl+C 仍能到达终端。
for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
  const f = fixture({}, '快捷键复制');
  let terminalKeys = 0;
  f.element.addEventListener('keydown', () => terminalKeys++);
  f.element.addEventListener('keyup', () => terminalKeys++);
  const keyDown = terminalKey('keydown', f.textarea, { key: 'c', ...modifier });
  f.element.dispatchEvent(keyDown);
  assert.equal(keyDown.defaultPrevented, false);
  assert.equal(f.textarea.value, '快捷键复制');
  const clipboard = new Map();
  f.element.dispatchEvent(copyEvent(clipboard));
  assert.equal(clipboard.get('text/plain'), '快捷键复制');
  f.element.dispatchEvent(terminalKey('keyup', f.textarea, { key: 'c' }));
  assert.equal(terminalKeys, 0);
  f.setSelection('');
  f.element.dispatchEvent(terminalKey('keydown', f.textarea, { key: 'c', ctrlKey: true }));
  f.element.dispatchEvent(terminalKey('keyup', f.textarea, { key: 'c', ctrlKey: true }));
  assert.equal(terminalKeys, 2);
  const emptyCopy = copyEvent(clipboard);
  f.element.dispatchEvent(emptyCopy);
  assert.equal(emptyCopy.defaultPrevented, false);
  assert.equal(clipboard.get('text/plain'), '快捷键复制');
  f.dispose();
}
// A context menu gesture belongs to the browser, even when the TUI enables mouse reporting.
{
  const f = fixture();
  const reported = [];
  for (const type of ['mousedown', 'mouseup', 'auxclick']) {
    f.element.addEventListener(type, e => reported.push([type, e.button]));
    const right = event(type, { button: 2 });
    f.element.dispatchEvent(right);
    assert.equal(right.defaultPrevented, false, 'Right click must keep the browser menu available');
    for (const button of [0, 1]) f.element.dispatchEvent(event(type, { button }));
  }
  assert.deepEqual(reported, [
    ['mousedown', 0], ['mousedown', 1],
    ['mouseup', 0], ['mouseup', 1],
    ['auxclick', 0], ['auxclick', 1],
  ], 'Right clicks must not reach the TUI clipboard handler; other buttons still work');
  let keys = 0;
  f.element.addEventListener('keydown', () => keys++);
  f.element.dispatchEvent(event('keydown', { key: 'a' }));
  assert.equal(keys, 1, 'Normal typing must still reach xterm after a right click');
  f.element.dispatchEvent(pasteEvent('client clipboard'));
  assert.deepEqual(f.calls.texts, ['client clipboard']);
  f.dispose();
  f.element.dispatchEvent(event('mousedown', { button: 2 }));
  assert.deepEqual(reported.at(-1), ['mousedown', 2], 'Disposal removes the mouse guard');
}
{
  const f = fixture();
  f.readOnly();
  f.element.dispatchEvent(pasteEvent('blocked', [{ name: 'image.png' }]));
  await settle();
  assert.equal(f.calls.texts.length + f.calls.uploads.length, 0);
  f.dispose();
}
{
  const f = fixture();
  f.element.dispatchEvent(pasteEvent('image alt text', [{ name: 'image.png' }]));
  await settle();
  assert.equal(f.calls.uploads.length, 1);
  assert.deepEqual(f.calls.files, ['/uploads/image.png']);
  assert.deepEqual(f.calls.texts, []);
  f.dispose();
}
for (const action of ['readOnly', 'dispose']) {
  let resolveUpload;
  const f = fixture({ uploadFiles: () => new Promise(resolve => { resolveUpload = resolve; }) });
  f.element.dispatchEvent(pasteEvent('', [{ name: 'image.png' }]));
  f[action]();
  resolveUpload(['/uploads/late.png']);
  await settle();
  assert.equal(f.calls.files.length, 0, `${action} during upload must block insertion`);
  f.dispose();
}
{
  const failure = new Error('upload failed');
  const f = fixture({ uploadFiles: async () => { throw failure; } });
  f.element.dispatchEvent(pasteEvent('', [{ name: 'image.png' }]));
  await settle();
  assert.deepEqual(f.calls.errors, [failure]);
  f.dispose();
  const e = pasteEvent('after dispose');
  f.element.dispatchEvent(e);
  assert.equal(e.defaultPrevented, false);
  assert.deepEqual(f.calls.texts, []);
}
for (const shortcut of [
  { key: 'v', ctrlKey: true }, { key: 'V', ctrlKey: true, shiftKey: true },
  { key: 'v', metaKey: true }, { key: 'Insert', shiftKey: true },
]) assert.equal(isBrowserPasteShortcut({ ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...shortcut }), true);
for (const shortcut of [
  { key: 'v' }, { key: 'v', ctrlKey: true, altKey: true },
  { key: 'c', ctrlKey: true }, { key: 'Insert' },
]) assert.equal(isBrowserPasteShortcut({ ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...shortcut }), false);

const copyKeyDefaults = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false };
for (const shortcut of [
  { key: 'c', ctrlKey: true }, { key: 'C', metaKey: true },
]) assert.equal(isTerminalCopyShortcut({ ...copyKeyDefaults, ...shortcut }), true);
for (const shortcut of [
  { key: 'c' }, { key: 'c', ctrlKey: true, shiftKey: true },
  { key: 'c', ctrlKey: true, altKey: true }, { key: 'c', ctrlKey: true, isComposing: true },
]) assert.equal(isTerminalCopyShortcut({ ...copyKeyDefaults, ...shortcut }), false);

console.log('Browser clipboard regression checks passed: local right clicks, native menu, copy, continued typing, single paste, shortcuts, readonly, image upload, async permissions, disposal and errors.');
