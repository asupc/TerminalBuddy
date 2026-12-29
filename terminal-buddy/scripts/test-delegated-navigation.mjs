import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const source = readFileSync(new URL('../src/utils/delegatedNavigation.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } });
const mod = { exports: {} };
new Function('module', 'exports', outputText)(mod, mod.exports);
const { delegatedDescendants, delegatedNeedsAttention, hasOpenDelegatedAncestor, delegatedSessionIds, delegatedNavigationVisible } = mod.exports;
const session = (id, status = 'idle', approvals = []) => ({ id, status, approvals });
const byParent = { p: [session('c')], c: [session('g', 'approval')], g: [session('p')] };
const children = delegatedDescendants('p', byParent);
assert.deepEqual(children.map(c => [c.id, c.navigationDepth]), [['c', 1], ['g', 2]]);
assert.equal(children.filter(delegatedNeedsAttention).length, 1);
assert.equal(delegatedNeedsAttention(session('e', 'error')), true);
assert.equal(delegatedNeedsAttention(session('a', 'running', [{}])), true);
assert.deepEqual(delegatedDescendants('missing', byParent), []);
console.log('PASS: delegated navigation includes grandchildren, pending/error children, and guards cycles');

const metadata = {
  c: { ...session('c'), delegatedFrom: { parentSessionId: 'p' } },
  g: { ...session('g'), delegatedFrom: { parentSessionId: 'c' } },
};
assert.equal(hasOpenDelegatedAncestor('g', new Set(['p', 'g']), metadata), true, '中间层未打开时孙会话不可重复成为根标签');
assert.equal(hasOpenDelegatedAncestor('g', new Set(['c', 'g']), metadata), true);
assert.equal(hasOpenDelegatedAncestor('g', new Set(['g']), metadata), false);
assert.equal(hasOpenDelegatedAncestor('p', new Set(['p', 'g']), metadata), false);
assert.equal(delegatedNeedsAttention({ id: 'legacy', status: 'idle' }), false);

const parents = { c: 'p', g: 'c', sibling: 'p' };
assert.deepEqual([...delegatedSessionIds('p', parents)].sort(), ['p', 'c', 'g', 'sibling'].sort());
assert.deepEqual([...delegatedSessionIds('c', parents)].sort(), ['c', 'g']);
assert.deepEqual([...delegatedSessionIds('p', { c: 'p', p: 'c' })].sort(), ['c', 'p']);
assert.equal(delegatedNavigationVisible('c', new Set(), { c: true }, parents), false);
assert.equal(delegatedNavigationVisible('g', new Set(), { c: true }, parents), false, '关闭子会话也隐藏之后出现的自动孙行');
assert.equal(delegatedNavigationVisible('sibling', new Set(), { c: true }, parents), true);
assert.equal(delegatedNavigationVisible('g', new Set(['g']), { c: true }, parents), true, '用户显式重开孙会话仍能显示');
assert.equal(delegatedNavigationVisible('g', new Set(), {}, parents), true);
console.log('PASS: delegated close traversal, dismissed child rows, and explicit reopening');

// 直接执行实际导航组件中的子行 JSX 回调，验证关闭事件不会冒泡为「打开会话」。
const navSource = readFileSync(new URL('../src/components/workspace/UnifiedWorkspaceNav.tsx', import.meta.url), 'utf8');
const navAst = ts.createSourceFile('UnifiedWorkspaceNav.tsx', navSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let renderChild;
function findChildRenderer(node) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.expression.getText(navAst) === 'childList' && node.expression.name.text === 'map') {
    renderChild = node.arguments[0].getText(navAst);
  }
  ts.forEachChild(node, findChildRenderer);
}
findChildRenderer(navAst);
assert.ok(renderChild, '应存在实际子会话行渲染器');
// 复用实际状态、主题色与标题逻辑；仅替换设置来源，验证子行遵循用户的自定义呼吸灯颜色。
function loadUtil(name, imports) {
  const src = readFileSync(new URL(`../src/utils/${name}.ts`, import.meta.url), 'utf8');
  const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } });
  const exports = {};
  new Function('require', 'exports', out.outputText)(id => imports[id], exports);
  return exports;
}
const settings = { breathingLightColorMode: 'custom', breathingLightCustomColor: '#af42ef' };
const tabColor = loadUtil('tabColor', { './settings': { getAppSettings: () => settings } });
const indicator = loadUtil('claudeIndicator', { './tabColor': tabColor });
const rowModule = { exports: {} };
const rowCode = ts.transpileModule(`export const render = ${renderChild};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const opened = [], closed = [];
const jsx = (type, props, key) => ({ type, props, key });
new Function('require', 'module', 'exports', 'nativeAgentTabKey', 'isNavSelectionActive', 'activeSpecialTab',
  'activeAgentTabKey', 'openExistingAgentSession', 'closeAgentTab', 'X', 'AgentIcon',
  'getNativeAgentLight', 'getIndicatorClassName', 'getIndicatorColor', 'getIndicatorTitle', rowCode)(
  name => { assert.equal(name, 'react/jsx-runtime'); return { jsx, jsxs: jsx }; }, rowModule, rowModule.exports,
  id => `agent:${id}`, false, 'agent-chat', 'agent:c', child => opened.push(child.id), key => closed.push(key), 'X', 'AgentIcon',
  indicator.getNativeAgentLight, indicator.getIndicatorClassName, indicator.getIndicatorColor, indicator.getIndicatorTitle,
);
const row = rowModule.exports.render({ ...session('c'), title: '实施子会话', navigationDepth: 1, provider: 'codex' });
const closeButton = row.props.children.find(child => child?.type === 'button');
assert.ok(closeButton);
assert.equal(closeButton.props['aria-label'], '关闭子会话：实施子会话');
let stopped = 0;
closeButton.props.onClick({ stopPropagation: () => stopped++ });
assert.deepEqual(closed, ['agent:c']);
assert.deepEqual(opened, []);
assert.equal(stopped, 1);
row.props.onAuxClick({ button: 1, preventDefault() {}, stopPropagation: () => stopped++ });
assert.deepEqual(closed, ['agent:c', 'agent:c']);
row.props.onClick({ stopPropagation() {} });
assert.deepEqual(opened, ['c']);
console.log('PASS: real delegated row close button and middle-click close without opening the child');

// 「进行中」和「全部」复用任务行。按下中键时必须先阻止滚动，释放后的 auxclick 才执行关闭。
const sessionRows = [];
function collectRows(node) {
  if (ts.isJsxOpeningElement(node) && node.attributes.properties.some(prop =>
    ts.isJsxAttribute(prop) && prop.name.text === 'className' && prop.initializer?.getText(navAst).includes('uwn-session-row'))) {
    sessionRows.push(node);
  }
  ts.forEachChild(node, collectRows);
}
collectRows(navAst);
function checkMiddleClose(props, expected) {
  closed.length = 0;
  opened.length = 0;
  for (const button of [0, 2, 1]) {
    let prevented = false;
    const event = { button, preventDefault() { prevented = true; }, stopPropagation() {} };
    props.onMouseDown(event);
    assert.equal(prevented, button === 1, '只拦截中键按下的默认滚动');
    assert.deepEqual(closed, [], '按下时不提前关闭或连关下一行');
    if (button !== 0) props.onAuxClick(event);
  }
  assert.deepEqual(closed, [expected]);
  assert.deepEqual(opened, []);
}
checkMiddleClose(rowModule.exports.render({ ...session('c', 'running'), navigationDepth: 1 }).props, 'agent:c');
for (const [target, expected] of [['tab.key', 'agent:p'], ['session.id', 'terminal:t']]) {
  const element = sessionRows.find(node => node.getText(navAst).includes(`(${target});`) &&
    node.getText(navAst).includes('onAuxClick'));
  assert.ok(element, `应存在 ${target} 任务行`);
  const props = {};
  for (const prop of element.attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !['onMouseDown', 'onAuxClick'].includes(prop.name.text)) continue;
    props[prop.name.text] = new Function('tab', 'session', 'closeAgentTab', 'handleCloseTerminal',
      `return ${prop.initializer.expression.getText(navAst)}`)(
      { key: 'agent:p' }, { id: 't' }, key => closed.push(key), id => closed.push(`terminal:${id}`));
  }
  checkMiddleClose(props, expected);
}
console.log('PASS: workspace task rows suppress middle-button scrolling and close only once');

const dot = status => rowModule.exports.render({ ...session('c', status), provider: 'antigravity', navigationDepth: 1 }).props.children[0].props;
for (const status of ['running', 'background', 'stopping']) {
  assert.equal(dot(status).className, 'uwn-status-dot led-running');
  assert.equal(dot(status).style.background, settings.breathingLightCustomColor);
  assert.equal(dot(status).title, 'Antigravity 执行中');
}
settings.breathingLightColorMode = 'tab';
assert.equal(dot('running').style.background, 'var(--accent)');
assert.equal(dot('approval').className, 'uwn-status-dot led-attention');
assert.equal(dot('approval').style.background, '#e6a23c');
assert.equal(dot('error').className, 'uwn-status-dot led-failed');
assert.equal(dot('error').style.background, '#f14c4c');
for (const status of ['idle', 'interrupted', 'forceStopped']) {
  assert.equal(dot(status).className, 'uwn-status-dot led-presence');
  assert.equal(dot(status).style.background, 'var(--text-tertiary)');
}
const css = readFileSync(new URL('../src/styles/global.css', import.meta.url), 'utf8');
for (const light of ['running', 'attention']) {
  const rules = css.split('}').filter(rule => rule.includes(`.uwn-status-dot.led-${light}`));
  assert.ok(rules.some(rule => rule.includes('animation: working-pulse')));
  assert.ok(rules.some(rule => rule.includes('animation: led-reduced-pulse')));
}
console.log('PASS: delegated indicators use native light settings, pulse in active states, and stop on termination');

// 驱动导航实际的列表加载与订阅回调，模拟子任务在首次列表返回前结束或被移除。
const subscription = navSource.slice(navSource.indexOf('    let disposed = false;', navSource.indexOf('const [delegatedMetaById')),
  navSource.indexOf('  }, []);', navSource.indexOf('const [delegatedMetaById')));
const compiled = ts.transpileModule(`function subscribe() { ${subscription} }`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } });
const listeners = {};
let meta = {}, resolveList;
const list = new Promise(resolve => { resolveList = resolve; });
const off = new Function('aiSessionList', 'listenTauri', 'useAppStore', 'setDelegatedMetaById',
  'AI_SESSION_UPDATE_EVENT', 'AI_SESSION_CREATED_EVENT', 'AI_SESSION_REMOVED_EVENT', `${compiled.outputText}; return subscribe();`)(
  () => list, async (event, listener) => { listeners[event] = listener; return () => {}; },
  { getState: () => ({ syncAgentSessionLineage() {} }) }, fn => { meta = fn(meta); }, 'update', 'created', 'removed',
);
const snapshot = (id, status, revision) => ({ ...session(id, status), revision, hiddenInList: true, delegatedFrom: { parentSessionId: 'p' } });
listeners.update({ session: snapshot('done', 'idle', 3) });
listeners.created({ session: snapshot('new', 'running', 1) });
listeners.removed('removed');
resolveList([snapshot('done', 'running', 1), snapshot('new', 'approval', 2), snapshot('removed', 'running', 1)]);
await list;
assert.equal(meta.done.status, 'idle');
assert.equal(meta.new.status, 'approval');
assert.equal(meta.removed, undefined);
listeners.update({ session: snapshot('done', 'running', 2) });
assert.equal(meta.done.status, 'idle');
listeners.update({ session: snapshot('done', 'running', 4) });
assert.equal(meta.done.status, 'running');
off();
console.log('PASS: delegated lights ignore stale snapshots and updates while accepting newer turns');
