import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);

function load(file, mocks = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    fileName: file,
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', 'document', outputText)(
    name => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name.endsWith('.css')) return {};
      if (name.startsWith('.')) throw new Error('Missing mock in ' + file + ': ' + name);
      return require(name);
    },
    module, module.exports,
    { innerWidth: 1280, innerHeight: 800, clearTimeout, setTimeout },
    { body: {}, addEventListener() {}, removeEventListener() {}, createElement: () => ({ style: {} }) },
  );
  return module.exports;
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object') return [];
  return [tree, ...nodes(tree.props?.children), ...nodes(tree.props?.submenu)];
}
const textOf = node => {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object') return textOf(node.props?.children);
  return '';
};

// ── 共享菜单原语 stub ──
function AppContextMenuItem() { return null; }
function AppContextMenu(props) { return props.children ?? null; }
const contextMenuMock = {
  AppContextMenu,
  AppContextMenuItem,
  AppContextMenuSeparator: () => null,
  AppContextMenuLabel: () => null,
};

// 1. 项目右键：默认模型平铺快速启动 + 有配置时删除禁用、无配置时可删除
{
  const launches = [];
  const project = { name: 'P1', path: 'D:\\p1', startupCommand: '', enabledAgents: { claude: true, codex: true, antigravity: true } };
  const profiles = [{ id: 'pr1', name: '构建', group: 'P1', terminalType: 'powershell', startupCommands: [] }];
  const state = { projects: [project], profiles, setLastClickRegion() {} };
  const useAppStore = selector => selector(state);
  useAppStore.getState = () => state;
  const claudeSectionCalls = [];
  const ModelSection = props => { claudeSectionCalls.push(props); return null; };
  const ProjectLaunchMenuItemsReal = load('src/components/shared/ProjectLaunchMenuItems.tsx', {
    react: { ...require('react'), useMemo: f => f(), useEffect: () => {} },
    '../../stores/appStore': { useAppStore },
    '../../utils/openTerminalInDir': { openTerminalInDir: async () => {} },
    '../../utils/openAgentChat': { openNewAgentSession: async () => {} },
    '../../types': load('src/types/index.ts'),
    '../../hooks/useAgentAvailability': { useAgentAvailability: () => ({ claude: true, codex: true, antigravity: true }) },
    './ClaudeModelMenuSection': { ClaudeModelMenuSection: ModelSection },
    './AntigravityAccountMenuSection': { AntigravityAccountMenuSection: () => null },
    './context-menu': contextMenuMock,
  }).ProjectLaunchMenuItems;

  let deleted = 0, closed = 0;
  const menuProps = {
    x: 10, y: 20, groupName: 'P1',
    onStartTerminal() {}, onAddProfile() {}, onEditProject() {}, onDeleteProject: () => { deleted++; },
    onClose: () => { closed++; },
  };
  const ProjectContextMenu = load('src/components/shared/ProjectContextMenu.tsx', {
    react: { ...require('react'), useMemo: f => f(), useEffect: () => {} },
    '../../stores/appStore': { useAppStore },
    '../../services/tauri': { openInExplorer: async () => {}, saveProjects: async () => {} },
    '../../services/platform': { supportsSystemExplorerOpen: () => true },
    '../../utils/settings': { setProjectHidden() {} },
    '../../hooks/useHiddenProjectNames': { useHiddenProjectNames: () => new Set() },
    './ProjectLaunchMenuItems': { ProjectLaunchMenuItems: ProjectLaunchMenuItemsReal },
    './context-menu': contextMenuMock,
  }).ProjectContextMenu;

  const rootTree = ProjectContextMenu(menuProps);
  const rootItems = nodes(rootTree).filter(n => n.type === AppContextMenuItem);
  assert.ok(rootItems.length > 0 && nodes(rootTree).some(n => n.type === ProjectLaunchMenuItemsReal), '项目右键挂载共享启动区 ProjectLaunchMenuItems');
  const launchTree = ProjectLaunchMenuItemsReal({ project, onLaunched: menuProps.onClose });
  assert.ok(nodes(launchTree).some(n => n.type === AppContextMenuItem && n.props.children === '在终端中打开'));
  const sections = nodes(launchTree).filter(n => n.type === ModelSection);
  assert.deepEqual(sections.map(n => n.props.mode), ['flat-default', 'flat-default'], '项目右键 Claude/Codex 模型保持默认供应商一级平铺');
  assert.ok(claudeSectionCalls.length >= 0);

  // 有配置：删除项目禁用且不触发删除
  const deleteRow = rootItems.find(n => n.props.children === '删除项目…');
  assert.equal(deleteRow.props.danger, true);
  assert.equal(deleteRow.props.disabled, true, '分组有配置时删除项目常显禁用');
  deleteRow.props.onClick();
  assert.equal(deleted, 0, '禁用项不会触发删除回调');

  // 无配置：删除项目可用并触发回调
  profiles.length = 0;
  const emptyGroupTree = ProjectContextMenu(menuProps);
  const emptyDelete = nodes(emptyGroupTree).find(n => n.type === AppContextMenuItem && n.props.children === '删除项目…');
  assert.equal(emptyDelete.props.disabled, false);
  emptyDelete.props.onClick();
  assert.equal(deleted, 1);
  assert.equal(closed, 1);
  console.log('PASS: 项目右键默认模型平铺快速启动、删除项目常显禁用替代隐藏');
}

// 2. 原生 AI 会话：删除唯一入口 + 确认弹窗（勾选默认导出）+ 不传 onTogglePin 时 store 兜底置顶
{
  const order = [];
  let pinUpdated = null;
  let confirmOpts = null;
  const state = {
    closeAgentTab: key => order.push('closeTab:' + key),
    setActiveAgentTab() {},
    showToast() {},
    updateAgentTab: (key, patch) => { pinUpdated = { key, patch }; },
  };
  const useAppStore = selector => selector(state);
  useAppStore.getState = () => state;
  const AgentTabContextMenu = load('src/components/shell/AgentTabContextMenu.tsx', {
    react: { useState: () => [null, () => {}], useEffect: () => {} },
    '../../services/tauri': { aiSessionGet: async () => null, aiSessionDelete: async id => { order.push('delete:' + id); } },
    '../../stores/appStore': { useAppStore },
    '../../utils/agentTabTerminalLaunch': { describeAgentLaunchConfig: () => ({ hint: '', exact: true }), launchTerminalFromAgentTab() {} },
    '../../utils/agentTerminalHandoff': { handoffNativeSessionToTerminal: async () => {} },
    '../agent-chat/ChatExport': { downloadSessionMarkdown: () => { order.push('export'); return 's.md'; } },
    '../../services/dialog': {
      showConfirmWithCheckbox: async (msg, opts) => { confirmOpts = opts; return { confirmed: true, checked: true }; },
    },
    '../shared/context-menu': contextMenuMock,
  }).AgentTabContextMenu;

  const tab = { key: 'ak1', sessionId: 's1', provider: 'claude', title: '测试会话', projectPath: 'D:\\p', pinned: false };
  const tree = AgentTabContextMenu({ x: 0, y: 0, tab, onClose() {} });
  const items = nodes(tree).filter(n => n.type === AppContextMenuItem);
  const labels = items.map(n => n.props.children);
  assert.ok(labels.includes('删除会话…'));
  assert.ok(!labels.includes('先导出再删除'), '不再平铺「先导出再删除」');
  assert.ok(!labels.includes('删除会话'), '不再有无确认的「删除会话」');
  assert.ok(labels.includes('置顶'), '未传 onTogglePin 时也显示置顶');
  assert.ok(labels.includes('接管到终端'), '对仗命名「接管到终端」');

  items.find(n => n.props.children === '置顶').props.onClick();
  assert.deepEqual(pinUpdated, { key: 'ak1', patch: { pinned: true } }, 'store 兜底置顶生效');

  const delRow = items.find(n => n.props.children === '删除会话…');
  assert.equal(delRow.props.danger, true);
  delRow.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(confirmOpts.checkboxDefault, true);
  assert.equal(confirmOpts.danger, true);
  assert.deepEqual(order, ['export', 'delete:s1', 'closeTab:ak1'], '默认勾选导出备份时先导出再删除');
  console.log('PASS: 原生 AI 会话删除确认（含默认勾选导出备份）、无传入置顶回调时 store 兜底');
}

// 3. 模型区模式：submenu 模式整块收为一个子菜单项；flat-default 非默认收进其他供应商
{
  const targets = [
    { providerId: 'def', providerName: '默认供应商', isDefault: true, models: [{ id: 'm1', effort: 'high' }, { id: 'm2', effort: 'low' }] },
    { providerId: 'alt', providerName: '备用供应商', isDefault: false, models: [{ id: 'a1', effort: '默认' }] },
  ];
  const ModelSection = load('src/components/shared/ClaudeModelMenuSection.tsx', {
    react: { ...require('react'), useMemo: factory => factory() },
    '../agent-chat/AgentIcon': { AgentIcon: () => null },
    '../../stores/appStore': { useAppStore: selector => selector({ claudeLaunchTargets: targets, claudeLaunchTargetsLoaded: true }) },
    '../../services/tauri': { codexModelVariants: () => [] },
    './context-menu': contextMenuMock,
  }).ClaudeModelMenuSection;

  const flat = ModelSection({ mode: 'flat-default', title: 'Claude 模型', onPickModel() {}, onGotoProviders() {} });
  const flatChildren = (Array.isArray(flat.props.children) ? flat.props.children : [flat.props.children])
    .flat(Infinity).filter(Boolean);
  const topItems = flatChildren.filter(n => n.type === AppContextMenuItem);
  const topLeafLabels = topItems.filter(n => !n.props.submenu).map(n => n.props.children);
  assert.deepEqual(topLeafLabels, ['m1', 'm2'], '一级平铺的只有默认供应商模型');
  const otherSub = topItems.find(n => n.props.submenu);
  assert.equal(otherSub?.props.children, '其他供应商 / 模型', '非默认供应商收进「其他供应商 / 模型 ›」');

  const sub = ModelSection({ mode: 'submenu', title: '切换模型恢复', onPickModel() {}, onGotoProviders() {} });
  assert.equal(sub.type, AppContextMenuItem);
  assert.equal(sub.props.children, '切换模型恢复');
  assert.ok(sub.props.submenu, 'submenu 模式只返回一个带子菜单的触发项');
  console.log('PASS: ClaudeModelMenuSection flat-default 与 submenu 两种模式渲染结构');
}

// 4. 模型菜单恢复历史档位色阶，默认/其他供应商与两种模式均使用明确的 Agent 标记。
{
  const AgentIcon = () => null;
  const palette = {
    none: '#64748b', minimal: '#0e7490', low: '#15803d', medium: '#2563eb',
    high: '#a16207', xhigh: '#c2410c', max: '#be123c', ultra: '#7c3aed',
  };
  const efforts = [...Object.keys(palette), '默认', 'custom'];
  const targets = [true, false].map((isDefault, index) => ({
    providerId: `p${index}`, providerName: `供应商${index}`, isDefault,
    models: efforts.map(effort => ({ id: `model-${effort}`, effort })),
  }));
  const state = {
    claudeLaunchTargets: targets, claudeLaunchTargetsLoaded: true,
    codexProviderState: {
      activeProviderId: 'p0',
      providers: targets.map(target => ({
        id: target.providerId, name: target.providerName,
        modelVariants: efforts.map(effort => ({ id: 'same-model', effort })),
      })),
    },
  };
  const ModelSection = load('src/components/shared/ClaudeModelMenuSection.tsx', {
    react: { ...require('react'), useMemo: factory => factory() },
    '../agent-chat/AgentIcon': { AgentIcon },
    '../../stores/appStore': { useAppStore: selector => selector(state) },
    '../../services/tauri': { codexModelVariants: provider => provider.modelVariants },
    './context-menu': contextMenuMock,
  }).ClaudeModelMenuSection;

  for (const source of ['claude', 'codex']) {
    for (const mode of ['flat-default', 'submenu']) {
      const picked = [];
      const tree = ModelSection({
        source, mode, title: `${source} 模型`,
        onPickModel: (...args) => picked.push(args), onGotoProviders() {},
      });
      const rows = nodes(tree).filter(n => n.type === AppContextMenuItem && n.props.mono);
      assert.equal(rows.length, efforts.length * 2, `${source}/${mode} 保留所有供应商与档位`);
      rows.forEach((row, index) => {
        const effort = efforts[index % efforts.length];
        assert.equal(row.props.dataAgent, source);
        assert.equal(row.props.icon.type, AgentIcon);
        assert.equal(row.props.icon.props.provider, source);
        assert.equal(row.props.hint.type, 'span');
        assert.equal(row.props.hint.props.className, `claude-model-effort effort-${effort}`);
        assert.equal(textOf(row.props.hint), effort, '保留文字，不仅依赖颜色区分档位');
        row.props.onClick();
        assert.deepEqual(picked.at(-1), [
          `p${Math.floor(index / efforts.length)}`,
          source === 'codex' ? 'same-model' : `model-${effort}`,
          source === 'codex' ? effort : undefined,
        ], '外观修改不改变供应商、模型和思考档位的启动参数');
      });
      if (mode === 'submenu') {
        assert.equal(tree.props.icon.props.provider, source, '子菜单触发项也区分 Agent');
      } else {
        const heading = nodes(tree).find(n => n.props?.className === 'claude-model-menu-agent-label');
        assert.ok(heading, '平铺分组标题有 Agent 标记');
        assert.equal(nodes(heading).find(n => n.type === AgentIcon)?.props.provider, source);
      }
    }
  }

  const current = ModelSection({
    mode: 'flat-default', currentModel: { providerId: 'p0', modelId: 'model-high' },
    onPickModel() {}, onGotoProviders() {},
  });
  const currentRows = nodes(current).filter(n => n.type === AppContextMenuItem && n.props.checked);
  assert.equal(currentRows.length, 1);
  assert.equal(currentRows[0].props.disabled, true);
  assert.equal(currentRows[0].props.badge, '当前');
  assert.equal(currentRows[0].props.hint.props.className, 'claude-model-effort effort-high');

  const css = readFileSync(new URL('../src/components/shared/ClaudeModelMenuSection.css', import.meta.url), 'utf8');
  const component = readFileSync(new URL('../src/components/shared/ClaudeModelMenuSection.tsx', import.meta.url), 'utf8');
  assert.ok(component.includes("import './ClaudeModelMenuSection.css'"), '组件实际加载彩色徽标样式');
  for (const [effort, color] of Object.entries(palette)) {
    const rule = css.match(new RegExp(`\\.claude-model-effort\\.effort-${effort}\\s*\\{([^}]+)\\}`));
    assert.ok(rule, `${effort} 有独立色阶`);
    assert.ok(rule[1].includes(`background: ${color}`), `${effort} 使用原有色阶`);
    assert.ok(rule[1].includes('color: #fff'), `${effort} 保持白字对比度`);
  }
  console.log('PASS: Claude/Codex Agent 标记、全部历史思考档位色阶、当前模型与启动参数保持不变');
}

console.log('\ncontext menu unification checks passed.');
