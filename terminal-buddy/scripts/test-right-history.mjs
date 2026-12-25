import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function load(file, mocks = {}) {
  const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    if (!(name in mocks)) throw new Error('Unexpected dependency: ' + name);
    return mocks[name];
  }, module, module.exports);
  return module.exports;
}

// 1. store：右侧会话历史开关 / 打开 / 收起统一走 agentRightHistoryPinned 持久化
let settings = { agentRightHistoryPinned: false, historyPanelAutoExpand: false };
const saved = [];
const settingsMock = {
  getAppSettings: () => settings,
  saveAppSettings: next => { settings = next; saved.push(next); },
};
const { createProfilesSlice } = load('src/stores/slices/profilesSlice.ts', {
  '../../utils/sessionHistory': { sessionReplayTabKey: () => 'replay' },
  '../../utils/tabActivation': {
    getVisibleActiveTabKey: () => null,
    GIT_CHANGES_TAB_KEY: 'git-changes',
    GIT_HISTORY_TAB_KEY: 'git-history',
    recordTabActivation: s => s,
    replayTabKey: () => 'replay',
    resolveCloseTabState: s => s,
    SCHEDULED_TASKS_TAB_KEY: 'scheduled',
  },
  '../../utils/settings': settingsMock,
});

const state = { terminalLayoutVersion: 0, historyPanelVisible: false, ...createProfilesSlice(() => {}) };
const set = partial => Object.assign(state, typeof partial === 'function' ? partial(state) : partial);
Object.assign(state, createProfilesSlice(set));

state.toggleRightHistory();
assert.equal(settings.agentRightHistoryPinned, true);
state.toggleRightHistory();
assert.equal(settings.agentRightHistoryPinned, false);
assert.equal(saved.length, 2);

const versionBeforeOpen = state.terminalLayoutVersion;
state.openHistoryPanel('codex');
assert.equal(settings.agentRightHistoryPinned, true);
assert.equal(state.historyPanelProvider, 'codex');
assert.equal(state.historyPanelFocusToken, 1);
assert.equal(state.terminalLayoutVersion, versionBeforeOpen + 1);
assert.equal(state.historyPanelVisible, false, 'openHistoryPanel 不应再切左侧旧历史栏');

state.closeRightHistory();
assert.equal(settings.agentRightHistoryPinned, false);
const focusBeforeRepeat = state.historyPanelFocusToken;
state.closeRightHistory();
assert.equal(state.historyPanelFocusToken, focusBeforeRepeat);

// 2. 快捷键：Ctrl+Shift+H 默认绑定右侧会话历史开关并分发到 store
let rightHistoryToggled = 0;
const storeState = {
  toggleRightHistory: () => { rightHistoryToggled += 1; },
  toggleConfigPanel() {}, toggleFileTree() {}, openSettingsDialog() {},
};
const hotkeys = load('src/services/hotkeys.ts', {
  '@tauri-apps/api/window': { getCurrentWindow: () => ({}) },
  '@tauri-apps/plugin-global-shortcut': { register: async () => {}, unregister: async () => {} },
  '../stores/appStore': { useAppStore: { getState: () => storeState }, isTerminalWorking: () => false },
  '../utils/settings': {
    getAppSettings: () => ({ hotkeys: {} }),
    matchesHotkey: (e, hotkey) => hotkey === 'Ctrl+Shift+H' && Boolean(e.ctrlKey && e.shiftKey),
  },
  './tauri': { closeTerminal: async () => {}, readFileContent: async () => '' },
  './dialog': { showConfirm: async () => false },
  '../hooks/useSessionCloseActions': { isDraftEditorPath: () => false },
});
const meta = hotkeys.HOTKEY_ACTIONS.find(item => item.id === 'toggleRightHistory');
assert.ok(meta, '缺少 toggleRightHistory 快捷键定义');
assert.equal(meta.defaultHotkey, 'Ctrl+Shift+H');
assert.equal(hotkeys.getHotkey('toggleRightHistory'), 'Ctrl+Shift+H');

const listeners = [];
globalThis.window = { addEventListener: (type, fn) => { if (type === 'keydown') listeners.push(fn); }, removeEventListener() {} };
globalThis.document = { addEventListener: () => {}, removeEventListener: () => {}, activeElement: null };
try {
  const dispose = hotkeys.initAppHotkeys();
  assert.ok(listeners.length > 0);
  let prevented = false;
  listeners[0]({ key: 'H', ctrlKey: true, shiftKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(rightHistoryToggled, 1);
  assert.equal(prevented, true);
  dispose();
} finally {
  delete globalThis.window;
  delete globalThis.document;
}

// 3. 结构约束：变更/历史/遥测 三个 Tab 合并在同一检查器，检查器全皮肤通用，不再另挂独立右侧 HistoryPanel
const inspectorSource = readFileSync(new URL('../src/components/shell/ContextInspectorPanel.tsx', import.meta.url), 'utf8');
assert.ok(inspectorSource.includes("type InspectorTab = 'changes' | 'history' | 'telemetry'"), '检查器应包含 变更/历史/遥测 三个 Tab');
assert.ok(!inspectorSource.includes('ci-hist-row'), '检查器不应再使用旧简易历史列表');
assert.ok(inspectorSource.includes('embedded') && inspectorSource.includes('dockSide="right"'),
  '历史 Tab 应内嵌完整 HistoryPanel');
assert.ok(!inspectorSource.includes('isInstrumentSkin') && !inspectorSource.includes('InstrumentInspectorHost'),
  '上下文检查器不应再限定精密仪器皮肤');

const inspectorCss = readFileSync(new URL('../src/components/shell/ContextInspectorPanel.css', import.meta.url), 'utf8');
assert.ok(inspectorCss.includes('repeat(3, minmax(0, 1fr))'), '检查器 Tab 栅格应为 3 列');
assert.ok(inspectorCss.includes('.context-inspector-history-slot') && inspectorCss.includes('.context-inspector-body.history-mode'),
  '检查器缺少历史 Tab 的宿主布局样式');

const historyPanelSource = readFileSync(new URL('../src/components/claude-history/HistoryPanel.tsx', import.meta.url), 'utf8');
assert.ok(historyPanelSource.includes('embedded?: boolean;') && historyPanelSource.includes("'claude-hist embedded'"),
  'HistoryPanel 应支持 embedded 嵌入模式');

const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
assert.ok(appSource.includes('<ContextInspectorHost />'), 'App 应挂载全皮肤通用 ContextInspectorHost');
assert.ok(!appSource.includes('InstrumentInspectorHost'), 'App 不应再使用旧 InstrumentInspectorHost');
assert.ok(!appSource.includes('dockSide="right"'), 'App 不应再单独挂载右侧 HistoryPanel（已并入检查器历史 Tab）');

// 4. 检查器宽度可调并持久化（settings clientData）
let storedSettings = null;
const fakeStyle = { setProperty() {}, removeProperty() {} };
const fakeRoot = { style: fakeStyle, setAttribute() {}, getAttribute() { return null; }, removeAttribute() {} };
const prevWindow = globalThis.window;
const prevDocument = globalThis.document;
globalThis.document = { documentElement: fakeRoot };
globalThis.window = {
  addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
  matchMedia: () => ({ matches: false }),
};
try {
  const settingsMod = load('src/utils/settings.ts', {
    '../services/tauri': {
      readClientData: async key => (key === 'settings' ? storedSettings : null),
      writeClientData: async (key, content) => { if (key === 'settings') storedSettings = content; },
    },
  });
  assert.equal(settingsMod.getAppSettings().contextInspectorWidth, null, '默认宽度为 null（跟随皮肤）');
  assert.equal(settingsMod.clampContextInspectorWidth(100), 220, '窄于下限应收敛到 220');
  assert.equal(settingsMod.clampContextInspectorWidth(9999), 720, '宽于上限应收敛到 720');
  assert.equal(settingsMod.clampContextInspectorWidth('abc'), null, '非数字回退 null');

  settingsMod.saveAppSettings({ ...settingsMod.getAppSettings(), contextInspectorWidth: 360 });
  await settingsMod.flushPendingAppSettings();
  assert.ok(storedSettings && JSON.parse(storedSettings).contextInspectorWidth === 360, '宽度应写入 settings clientData');

  storedSettings = JSON.stringify({ contextInspectorWidth: 500 });
  await settingsMod.initAppSettings();
  assert.equal(settingsMod.getAppSettings().contextInspectorWidth, 500, '重新初始化后应恢复持久化宽度');

  storedSettings = JSON.stringify({ contextInspectorWidth: 'bad' });
  await settingsMod.initAppSettings();
  assert.equal(settingsMod.getAppSettings().contextInspectorWidth, null, '非法持久化值应回退 null');
} finally {
  if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
  if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
}

assert.ok(inspectorSource.includes('context-inspector-resizer') && inspectorSource.includes('persistWidth'),
  '检查器应渲染拖拽手柄并持久化宽度');
assert.ok(inspectorCss.includes('.context-inspector-resizer'), '缺少检查器拖拽手柄样式');


console.log('test-right-history: ok');
