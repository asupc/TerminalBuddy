import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function load(source, mocks = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    assert(name in mocks, `Unexpected import: ${name}`);
    return mocks[name];
  }, module, module.exports);
  return module.exports;
}

const source = readFileSync(new URL('../src/services/desktopOpenTabsSync.ts', import.meta.url), 'utf8');
const { createDesktopOpenTabsSync } = load(source, {
  './tauri/aiChat': { aiSessionList: async () => [] },
  '../stores/appStore': {
    nativeAgentTabKey: sessionId => `agent:${sessionId}`,
    useAppStore: { getState: () => ({ agentTabs: [], addAgentTab() {} }) },
  },
});

const session = (id, extra = {}) => ({
  id,
  title: `会话 ${id}`,
  provider: 'claude',
  projectPath: 'D:\\terminal-buddy',
  model: 'k3.2-flash',
  status: 'idle',
  desktopOpen: true,
  ...extra,
});

function harness(initialTabs = []) {
  const tabs = [...initialTabs];
  let serverSessions = [];
  let activeCalls = 0;
  let maxConcurrent = 0;
  const added = [];
  const syncer = createDesktopOpenTabsSync({
    listSessions: async () => {
      activeCalls += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCalls);
      await new Promise(resolve => setTimeout(resolve, 5));
      activeCalls -= 1;
      return serverSessions;
    },
    getOpenSessionIds: () => new Set(tabs.map(tab => tab.sessionId)),
    addAgentTab: tab => {
      if (!tabs.some(item => item.sessionId === tab.sessionId)) {
        tabs.push(tab);
        added.push(tab);
      }
    },
  });
  return {
    tabs,
    added,
    syncer,
    setServerSessions: value => { serverSessions = value; },
    getMaxConcurrent: () => maxConcurrent,
  };
}

// 1. start 之前的 sync 必须忽略，避免抢在 web_saved_tabs 恢复前写入原生标签。
{
  const h = harness();
  h.setServerSessions([session('a')]);
  await h.syncer.sync();
  assert.equal(h.tabs.length, 0);

  // 首次 start 只补 desktopOpen=true 且本地缺失的标签，保留本地已有标签与字段。
  h.setServerSessions([
    session('a', { provider: 'codex' }),
    session('b', { provider: 'antigravity' }),
    session('c', { desktopOpen: false }),
  ]);
  await h.syncer.start();
  assert.deepEqual(h.tabs.map(t => t.sessionId), ['a', 'b']);
  assert.equal(h.tabs[0].key, 'agent:a');
  assert.equal(h.tabs[0].shape, 'native');
  assert.equal(h.tabs[0].provider, 'codex');
  assert.equal(h.tabs[1].provider, 'antigravity');

  // 远端手动关掉 a（桌面端仍开着 a）；桌面再打开 d 时只补 d，不把 a 加回来。
  h.tabs.splice(h.tabs.findIndex(t => t.sessionId === 'a'), 1);
  h.setServerSessions([session('a'), session('b'), session('d')]);
  await h.syncer.sync();
  assert.deepEqual(h.tabs.map(t => t.sessionId), ['b', 'd']);

  // 桌面端先关闭 a（离开打开集合）再重新打开 a，远端允许再次补开。
  h.setServerSessions([session('b'), session('d')]);
  await h.syncer.sync();
  h.setServerSessions([session('a'), session('b'), session('d')]);
  await h.syncer.sync();
  assert.deepEqual(h.tabs.map(t => t.sessionId), ['b', 'd', 'a']);

  // 重复 start 幂等（StrictMode / 重入不会重复触发全量补齐）。
  const count = h.added.length;
  h.tabs.pop(); // 本地移除 a
  await h.syncer.start();
  assert.equal(h.tabs.some(t => t.sessionId === 'a'), false, '重复 start 不应重新全量补齐');
  assert.equal(h.added.length, count);
}

// 2. 拉取失败不推进基线，重试仍能补开；并发 sync 串行执行。
{
  const h = harness();
  await h.syncer.start();
  let shouldFail = true;
  h.setServerSessions([session('x')]);
  const failingList = async () => {
    if (shouldFail) {
      shouldFail = false;
      throw new Error('network down');
    }
    return [session('x')];
  };
  const h2 = createDesktopOpenTabsSync({
    listSessions: failingList,
    getOpenSessionIds: () => new Set(),
    addAgentTab: tab => h.tabs.push(tab),
  });
  await h2.start();
  assert.equal(h.tabs.length, 0, '首次失败不应添加标签');
  await h2.sync(); // 第一次失败未推进基线，后续 sync 仍应把 x 视为首次缺失项补开
  assert.deepEqual(h.tabs.map(t => t.sessionId), ['x']);

  // 并发触发多个 sync，底层 list 不应并发重叠。
  h.setServerSessions([session('x'), session('y')]);
  await Promise.all([h.syncer.sync(), h.syncer.sync(), h.syncer.sync()]);
  assert.equal(h.getMaxConcurrent(), 1);
  assert.equal(h.tabs.filter(t => t.sessionId === 'y').length, 1);
}

console.log('desktop-open-tabs-sync tests passed');
