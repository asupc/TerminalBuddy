import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as React from 'react';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, mocks = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    fileName: file,
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.endsWith('.css')) return {};
    if (name.startsWith('.')) throw new Error('Missing mock: ' + name);
    return require(name);
  }, module, module.exports);
  return module.exports;
}
// 运行真实的菜单事件处理和命令组装，仅替换环境、终端创建和 React 的挂载过程。
function hooks() {
  let stateIndex = 0, refIndex = 0;
  const values = [], refs = [], effects = [];
  return {
    ...React,
    begin() { stateIndex = 0; refIndex = 0; },
    async mount() {
      effects.splice(0).forEach(effect => effect());
      await tick();
    },
    useState(initial) {
      const index = stateIndex++;
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial;
      return [values[index], value => { values[index] = typeof value === 'function' ? value(values[index]) : value; }];
    },
    useRef(initial) { return refs[refIndex++] ??= { current: initial }; },
    useMemo(compute) { return compute(); },
    useCallback(callback) { return callback; },
    useEffect: effect => effects.push(effect),
    useLayoutEffect(effect) { effect(); },
  };
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object') return [];
  return [tree, ...nodes(tree.props?.children)];
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const claude = load('src/utils/claudeLaunch.ts');
const codex = load('src/utils/codexLaunch.ts', { './claudeLaunch': claude });
const antigravity = load('src/utils/antigravityLaunch.ts');
const claudeRef = load('src/services/tauri/claudeEnhance.ts', { './../remoteWorkspace/core': {} });
const openAgentChat = { openNewAgentSession: async () => {} };
const agentCommands = load('src/utils/agentCommands.ts', {
  './claudeLaunch': claude, './codexLaunch': codex, './antigravityLaunch': antigravity,
  '../stores/appStore': { useAppStore: { getState: () => ({ agentCommands: { claude: claude.DEFAULT_CLAUDE_COMMAND, codex: codex.DEFAULT_CODEX_COMMAND, antigravity: antigravity.DEFAULT_ANTIGRAVITY_COMMAND } }) } },
});
const types = load('src/types/index.ts');
const projectPath = load('src/utils/projectPath.ts', { '../services/platform': { serverUsesWindowsPaths: () => false } });
const TreeView = () => null;
const ClaudeModelMenuSection = () => null;
const AppContextMenu = ({ children }) => children;
const AppContextMenuItem = () => null;
const contextMenuMock = { AppContextMenu, AppContextMenuItem, AppContextMenuSeparator: () => null, AppContextMenuLabel: () => null };
const AntigravityAccountMenuSection = () => null;
const event = { preventDefault() {}, stopPropagation() {}, clientX: 30, clientY: 40,
  currentTarget: { getBoundingClientRect: () => ({ left: 30, bottom: 40 }) } };

function desktop(command, kind = 'profile', terminalType = 'cmd', enabledAgents = undefined) {
  return desktopWithProject({ name: '测试项目', path: '/test/project', startupCommand: command, enabledAgents })(command, kind, terminalType);
}

function desktopWithProject(project, availability = { claude: true, codex: true, antigravity: true }) {
  return (command = '', kind = 'group', terminalType = 'cmd') => {
  const react = hooks(), launches = [], antigravityLaunches = [], settings = [];
  const profile = { id: 'profile', name: '测试命令', group: project.name, terminalType, startupPath: '', startupCommands: [command] };
  const state = {
    profiles: [profile], projects: [project], sessions: [], agentTabs: [],
    gitChangesTab: null, gitHistoryTab: null, scheduledTasksTabOpen: false, claudeReplayTabs: [],
    selectedProfileId: null, configPanelVisible: true, configSearchQuery: '',
    refreshClaudeLaunchTargets: async () => {}, refreshCodexLaunchTargets: async () => {},
    selectProfile() {}, removeProfile() {}, setProfiles() {}, setConfigSearchQuery() {},
    setDragProfileId() {}, setProviderSettingsTab: source => settings.push(source),
    openSettingsDialog() {}, setLastClickRegion() {},
  };
  const useAppStore = selector => selector(state);
  useAppStore.getState = () => state;
  const launchMenu = load('src/components/shared/ProjectLaunchMenuItems.tsx', {
    react,
    '../../stores/appStore': { useAppStore },
    '../../utils/openTerminalInDir': {
      openProjectAgentTerminal: async () => {},
      openProjectAntigravityTerminal: async (targetProject) => antigravityLaunches.push(targetProject),
    },
    '../../utils/openAgentChat': {
      openNewAgentSession: async (targetProject, source, providerId) => {
        if (source === 'antigravity') antigravityLaunches.push({ project: targetProject, providerId });
        return openAgentChat.openNewAgentSession();
      },
    },
    '../../utils/agentCommands': agentCommands,
    '../../hooks/useAgentAvailability': { useAgentAvailability: () => availability },
    '../../types': types,
    '../agent-chat/AgentIcon': { AgentIcon: () => null },
    './ClaudeModelMenuSection': { ClaudeModelMenuSection },
    './AntigravityAccountMenuSection': { AntigravityAccountMenuSection },
    './context-menu': contextMenuMock,
  });
  const hiddenState = { names: new Set(), setCalls: [] };
  const setProjectHiddenMock = (name, hidden) => {
    hiddenState.setCalls.push([name, hidden]);
    if (hidden) hiddenState.names.add(name);
    else hiddenState.names.delete(name);
  };
  const ProjectContextMenu = load('src/components/shared/ProjectContextMenu.tsx', {
    react,
    '../../stores/appStore': { useAppStore },
    '../../services/tauri': claudeRef,
    '../../services/platform': { supportsSystemExplorerOpen: () => false },
    '../../utils/contextMenu': { fitContextMenuToViewport: ({ x, y }) => ({ x, y }) },
    '../../utils/settings': { setProjectHidden: setProjectHiddenMock },
    '../../hooks/useHiddenProjectNames': { useHiddenProjectNames: () => hiddenState.names },
    './ProjectLaunchMenuItems': launchMenu,
    './context-menu': contextMenuMock,
  }).ProjectContextMenu;
  const { ConfigNav } = load('src/components/profile-config/ConfigNav.tsx', {
    react, '../../stores/appStore': { useAppStore }, '../../services/tauri': claudeRef,
    '../../utils/openTerminalInDir': { openTerminalInDir: async (...args) => launches.push(args) },
    '../../utils/contextMenu': {}, '../../utils/terminalResizeEvent': {},
    '../../utils/codexLaunch': codex, '../../utils/claudeLaunch': claude,
    '../../utils/agentCommands': agentCommands,
    '../file-explorer/TreeView': { TreeView }, '../shared/Dialog': {},
    '../shared/ClaudeModelMenuSection': { ClaudeModelMenuSection },
    '../shared/ProjectLaunchMenuItems': launchMenu, '../shared/ProjectContextMenu': { ProjectContextMenu },
    '../shared/ProjectEditDialog': {}, '../shared/ProjectDeleteDialog': {},
    '../shared/context-menu': contextMenuMock,
    '../shell/NewTerminalMenu': { ConfiguredTerminalMenuItem: () => null },
    './ProjectTasksView': { ProjectTasksView: () => null },
    '../../hooks/useSessionCloseActions': {
      useSessionCloseActions: () => ({
        confirmDialog: null, setConfirmDialog() {}, draftCloseDialog: null, setDraftCloseDialog() {},
        handleCloseTerminal() {}, handleDraftSaveAs() {}, handleDraftDiscard() {},
        handleCloseGroup() {}, handleCloseAllTabs() {},
      }),
    },
    '@tauri-apps/plugin-dialog': {},
    '../../types': types,
    '../../utils/projectPath': projectPath, '../../services/platform': { isDockerClient: () => false, supportsSystemExplorerOpen: () => false },
    '../../utils/projectVisibility': load('src/utils/projectVisibility.ts'),
    '../../hooks/useHiddenProjectNames': { useHiddenProjectNames: () => hiddenState.names },
  });
  function render() {
    react.begin();
    return ConfigNav({ isActive: true, isSidebarMode: true, onStartTerminal: (...args) => launches.push(args) });
  }
  const tree = nodes(render()).find(node => node.type === TreeView);
  tree.props.onContextMenu(event, kind === 'profile' ? { data: profile } : { isGroup: true, id: project.name });
  const rendered = nodes(render());
  let launchNodes = [];
  let projectMenuNodes = [];
  if (kind === 'group') {
    const projectMenu = rendered.find(node => node.type === ProjectContextMenu);
    projectMenuNodes = nodes(ProjectContextMenu(projectMenu.props));
    const launchElement = projectMenuNodes.find(node => node.type === launchMenu.ProjectLaunchMenuItems);
    launchNodes = [...projectMenuNodes, ...nodes(launchMenu.ProjectLaunchMenuItems(launchElement.props))];
  } else {
    const profileMenu = rendered.find(node => node.type === AppContextMenu);
    launchNodes = nodes(profileMenu);
  }
  const sections = launchNodes.filter(node => node.type === ClaudeModelMenuSection);
  const agyItems = launchNodes.filter(node => node.type === AntigravityAccountMenuSection);
  if (sections.length) {
    assert.ok(launchNodes.indexOf(sections[0]) > launchNodes.findIndex(node => node.props?.children === '在终端中打开'));
  }
  if (agyItems.length) {
    assert.ok(launchNodes.indexOf(agyItems[0]) > launchNodes.findIndex(node => node.props?.children === '在终端中打开'));
  }
  return {
    sections, agyItems, launches, antigravityLaunches, settings, profile, project,
    hiddenState, TreeView, projectMenuNodes,
    renderConfigTree: () => { react.begin(); return render(); },
  };
  };
}

// 配置右键：模型区排序、命令整体替换与配置入口；分组右键：按项目启用 Agent 展开启动区。
for (const kind of ['profile', 'group']) {
  for (const [command, order] of [
    ['claude --model old --verbose', ['claude', 'codex']],
    ['codex --model old --sandbox read-only', ['codex', 'claude']],
    ['CLAUDE.CMD --resume session', ['claude', 'codex']],
    ['"codex.exe" --sandbox read-only', ['codex', 'claude']],
  ]) {
    const enabledAgents = kind === 'group' ? { claude: true, codex: true, antigravity: true } : undefined;
    const d = desktop(command, kind, 'cmd', enabledAgents);
    // profile 按 profile 启动命令推导顺序；group 固定按项目启用顺序（claude → codex）。
    assert.deepEqual(d.sections.map(section => section.props.source), kind === 'profile' ? order : ['claude', 'codex']);
    for (const source of ['claude', 'codex']) {
      const expected = source === 'claude'
        ? claudeRef.buildClaudeRefCommand('provider', 'model', claude.inheritableClaudeArgs(command, claude.DEFAULT_CLAUDE_COMMAND))
        : codex.buildCodexRefCommand('provider', 'model', command);
      const ds = d.sections.find(section => section.props.source === source);
      if (kind === 'profile') {
        ds.props.onPickModel('provider', 'model');
        await tick();
        const dc = d.launches.at(-1);
        assert.equal(dc[0], d.profile);
        assert.equal(dc[1], expected);
        assert.equal(dc[3], 'independent', '配置模型启动应替换整条原命令');
      }
      ds.props.onGotoProviders();
      assert.equal(d.settings.at(-1), source);
    }
  }
}
for (const command of ['', 'npm run dev']) {
  assert.equal(desktop(command, 'profile').sections.length, 0);
}
// 项目停用全部 Agent 后，分组右键不再展开模型区。
const disabledAll = desktopWithProject({ name: '停用项目', path: '/test/disabled', enabledAgents: { claude: false, codex: false, antigravity: false } })();
assert.equal(disabledAll.sections.length, 0);
assert.equal(disabledAll.agyItems.length, 0);

// Antigravity CLI 命令组装（含 conversation 恢复）、taskLaunchInfo 识别、右键菜单显隐。
assert.equal(antigravity.buildAntigravityLaunchCommand(), antigravity.DEFAULT_ANTIGRAVITY_COMMAND);
assert.equal(antigravity.buildAntigravityLaunchCommand('agy --mode auto'), 'agy --mode auto');
assert.equal(
  antigravity.buildAntigravityResumeCommand('abc-123', 'agy --dangerously-skip-permissions -c'),
  'agy --dangerously-skip-permissions --conversation abc-123',
);
assert.equal(
  antigravity.buildAntigravityResumeCommand('abc-123', 'agy --conversation old && echo ok'),
  'agy --conversation abc-123 && echo ok',
);
assert.equal(
  antigravity.resumedAntigravitySessionId('agy --dangerously-skip-permissions --conversation abc-123'),
  'abc-123',
);
assert.equal(antigravity.resumedAntigravitySessionId('claude --conversation abc-123'), undefined);
assert.throws(() => antigravity.buildAntigravityResumeCommand('bad id;rm'));

const taskLaunchInfo = load('src/utils/taskLaunchInfo.ts', {
  './claudeLaunch': claude,
  './codexLaunch': codex,
});
assert.deepEqual(
  taskLaunchInfo.getTaskLaunchInfo('agy --dangerously-skip-permissions --model gemini-4-neon-high --effort high', [], 'independent'),
  { provider: 'antigravity', model: 'gemini-4-neon-high', effort: 'high' },
);
assert.deepEqual(
  taskLaunchInfo.getTaskLaunchInfo('agy.exe --conversation conv-1', [], 'independent'),
  { provider: 'antigravity', model: undefined, effort: undefined },
);

const agyProject = { name: 'Agy项目', path: '/test/agy', enabledAgents: { claude: false, codex: false, antigravity: true } };
const agyEnabled = desktopWithProject(agyProject)();
assert.equal(agyEnabled.agyItems.length, 1);
assert.equal(agyEnabled.agyItems[0].props.mode, 'flat', '项目右键 Antigravity 账号默认一级平铺展开');
agyEnabled.agyItems[0].props.onPickAccount(null);
await tick();
assert.deepEqual(agyEnabled.antigravityLaunches, [{ project: agyProject, providerId: 'default:antigravity' }]);

assert.equal(
  desktopWithProject(agyProject, { claude: true, codex: true, antigravity: false })().agyItems.length,
  0,
);
assert.equal(
  desktopWithProject({ name: '停用Agy', path: '/test/no-agy', enabledAgents: { claude: true, codex: true, antigravity: false } })().agyItems.length,
  0,
);

for (const terminalType of ['ssh', 'docker', 'k8s']) {
  assert.equal(desktop('claude', 'profile', terminalType).sections.length, 0);
}
console.log('PASS: 项目/配置菜单排序、双向模型切换、Antigravity CLI 启动、命令整体替换、目录保留及配置入口；普通命令和远程终端不显示模型区');

// 右键「隐藏项目」后写入隐藏集合，且「项目与命令」树不再包含该项目。
{
  const d = desktop('claude', 'group', 'cmd');
  const itemsBefore = d.projectMenuNodes.filter(node => node.type === AppContextMenuItem).map(node => node.props.children);
  assert.ok(itemsBefore.includes('隐藏项目'), '项目右键提供隐藏项目入口');
  d.projectMenuNodes.find(node => node.type === AppContextMenuItem && node.props.children === '隐藏项目').props.onClick();
  assert.deepEqual(d.hiddenState.setCalls, [[d.project.name, true]]);
  assert.ok(d.hiddenState.names.has(d.project.name));
  const navItems = nodes(d.renderConfigTree()).find(node => node.type === d.TreeView).props.items;
  assert.ok(!navItems.some(item => item.id === d.project.name), '隐藏后项目与命令导航不再显示该项目');
  console.log('PASS: 项目右键隐藏入口与「项目与命令」导航过滤');
}
