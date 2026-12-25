import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function load(file, mocks = {}, extraGlobals = {}) {
  const filename = path.join(root, file);
  const source = fs.readFileSync(filename, 'utf8')
    .replace(/import\.meta\.env\.DEV/g, 'false')
    .replace(/import\.meta\.env/g, '({})');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  });
  const module = { exports: {} };
  const mockedRequire = name => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.endsWith('services/platform')) return { serverUsesWindowsPaths: () => true };
    if (name.startsWith('.')) throw new Error('Missing mock: ' + name);
    return require(name);
  };
  const globals = { document: { documentElement: { style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, getAttribute() { return null; }, removeAttribute() {} } }, window: globalThis, ...extraGlobals };
  new Function('require', 'module', 'exports', 'document', 'window', outputText)(
    mockedRequire, module, module.exports, globals.document, globals.window,
  );
  return module.exports;
}

// 1. 纯过滤辅助函数
const { isGroupHidden, filterVisibleProjects, filterVisibleProfiles } = load('src/utils/projectVisibility.ts');
const projects = [
  { name: 'Alpha', path: 'D:\\work\\alpha' },
  { name: 'Beta', path: 'D:\\work\\beta' },
];
const hidden = new Set(['Alpha', '默认']);
assert.equal(isGroupHidden(hidden, 'Alpha'), true);
assert.equal(isGroupHidden(hidden, 'Beta'), false);
assert.equal(isGroupHidden(hidden, undefined), true, '未分组配置对应默认分组');
assert.equal(isGroupHidden(hidden, null), true);
assert.deepEqual(filterVisibleProjects(projects, hidden).map(p => p.name), ['Beta']);
const profiles = [
  { id: 'p1', name: 'Alpha Dev', group: 'Alpha' },
  { id: 'p2', name: 'Beta Dev', group: 'Beta' },
  { id: 'p3', name: 'No Group' },
];
assert.deepEqual(filterVisibleProfiles(profiles, hidden).map(p => p.id), ['p2']);
assert.equal(filterVisibleProjects(projects, new Set()), projects, '无隐藏项时返回原引用');

// 2. 项目与任务 / 工作区树模型过滤隐藏项目
const projectPath = load('src/utils/projectPath.ts');
const { buildProjectTasksTree } = load('src/utils/projectTasksTree.ts', {
  './projectPath': projectPath,
});
const treeProfiles = [
  { id: 'p1', name: 'Alpha Dev', group: 'Alpha', terminalType: 'powershell' },
  { id: 'p2', name: 'Alpha Pinned', group: 'Alpha', terminalType: 'cmd', pinned: true },
  { id: 'p3', name: 'Beta Dev', group: 'Beta', terminalType: 'cmd', pinned: true },
  { id: 'p4', name: 'Legacy Default', group: '', terminalType: 'cmd' },
];
const sessions = [
  { id: 's1', profileId: 'p1', profileName: 'Alpha Dev', terminalType: 'powershell', createdAt: 100 },
  { id: 's2', profileId: 'p3', profileName: 'Beta Dev', terminalType: 'cmd', createdAt: 200 },
];
const baseInput = {
  projects: [...projects, { name: 'Gamma', path: 'D:\\work\\gamma', pinned: true }],
  profiles: treeProfiles,
  sessions,
  agentTabs: [],
  tabGroups: [],
  gitChangesTab: null,
  gitHistoryTab: null,
  taskSummaries: {},
};

const fullTree = buildProjectTasksTree(baseInput);
assert.ok(fullTree.groups.some(g => g.id === 'Alpha'));
assert.ok(fullTree.groups.some(g => g.id === '默认'));

const filteredTree = buildProjectTasksTree({ ...baseInput, hiddenGroups: new Set(['Alpha']) });
assert.deepEqual(filteredTree.groups.map(g => g.id).sort(), ['Beta', 'Gamma', '默认'].sort());
assert.ok(!filteredTree.pinnedProjects.some(g => g.id === 'Alpha'));
assert.deepEqual(filteredTree.pinnedProfiles.map(p => p.id), ['p3'], '隐藏项目的置顶配置不进入置顶区');
assert.deepEqual(filteredTree.recentItems.map(item => item.session.id), ['s2'], '最近列表不混入隐藏项目会话');
const noDefaultTree = buildProjectTasksTree({ ...baseInput, hiddenGroups: new Set(['默认']) });
assert.ok(!noDefaultTree.groups.some(g => g.id === '默认'), '旧式默认分组同样可隐藏');
// 空集合与默认行为一致
assert.deepEqual(
  buildProjectTasksTree({ ...baseInput, hiddenGroups: new Set() }),
  fullTree,
);

// 3. AppSettings 持久化与 setProjectHidden
const storeData = new Map();
const fakeWindow = {
  events: [],
  dispatchEvent(event) { this.events.push(event); return true; },
  addEventListener() {},
  removeEventListener() {},
};
const settingsModule = load('src/utils/settings.ts', {
  '../services/tauri': {
    async readClientData(key) { return storeData.get(key) ?? null; },
    async writeClientData(key, value) { storeData.set(key, value); },
  },
}, { window: fakeWindow });

assert.deepEqual(settingsModule.getAppSettings().hiddenProjects, [], '默认不隐藏任何项目');
settingsModule.setProjectHidden('Alpha', true);
settingsModule.setProjectHidden('Alpha', true);
assert.deepEqual(settingsModule.getAppSettings().hiddenProjects, ['Alpha'], '重复隐藏不会重复写入');
assert.ok(fakeWindow.events.some(e => e.type === 'app-settings-changed'), '派发设置变更事件驱动导航刷新');
await settingsModule.flushPendingAppSettings();
const persisted = JSON.parse(storeData.get('settings'));
assert.deepEqual(persisted.hiddenProjects, ['Alpha'], '写入共享客户端数据');

// 重新初始化时保留合法项并剔除非法项
storeData.set('settings', JSON.stringify({ hiddenProjects: ['Beta', 'Beta', '', 1] }));
await settingsModule.initAppSettings();
assert.deepEqual(settingsModule.getAppSettings().hiddenProjects, ['Beta']);

settingsModule.setProjectHidden('Beta', false);
assert.deepEqual(settingsModule.getAppSettings().hiddenProjects, []);

storeData.set('settings', JSON.stringify({ hiddenProjects: 'not-an-array' }));
await settingsModule.initAppSettings();
assert.deepEqual(settingsModule.getAppSettings().hiddenProjects, [], '非法字段回退为空数组');

console.log('test-hidden-projects: all assertions passed');
