// 远程工作区启动批量预取、在途去重、写入失效与旧服务端 404 降级测试。
// 运行：node scripts/test-remote-bootstrap.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-remote-bootstrap-'));

function compileToTemp(relPath, outName, replacements = []) {
  let source = fs.readFileSync(path.join(root, relPath), 'utf8');
  for (const [pattern, replacement] of replacements) {
    source = source.replace(pattern, replacement);
  }
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const outPath = path.join(tmpDir, outName);
  fs.writeFileSync(outPath, transpiled, 'utf8');
  return outPath;
}

fs.writeFileSync(
  path.join(tmpDir, 'platform.mjs'),
  'export const isBrowserClient = () => false; export const isWebBackend = () => true;\n',
  'utf8',
);
fs.writeFileSync(
  path.join(tmpDir, 'config.mjs'),
  'export const isRemoteWorkspace = () => true;\n',
  'utf8',
);

const modulePath = compileToTemp('src/services/remoteBootstrap.ts', 'remoteBootstrap.mjs', [
  [/from '\.\/platform'/g, "from './platform.mjs'"],
  [/from '\.\/remoteWorkspace\/config'/g, "from './config.mjs'"],
]);

try {
  const { createRemoteBootstrapController, STARTUP_BATCH_CALLS } = await import(pathToFileURL(modulePath).href);

  // 1. 单次批量预取覆盖所有启动读命令（含 saved_tabs -> web_saved_tabs 映射）且并发调用方共享在途批次
  {
    let batchCalls = 0;
    let singleCalls = 0;
    let releaseBatch;
    const batchGate = new Promise(resolve => { releaseBatch = resolve; });

    const controller = createRemoteBootstrapController({
      postBatch: async (calls) => {
        batchCalls += 1;
        await batchGate;
        return calls.map(call => {
          if (call.command === 'read_client_data') {
            return { ok: true, value: JSON.stringify({ from: call.args?.key }) };
          }
          if (call.command === 'get_all_profiles') return { ok: true, value: [{ id: 'p1' }] };
          if (call.command === 'get_projects') return { ok: true, value: [{ name: 'demo', path: '/demo' }] };
          if (call.command === 'list_terminals') return { ok: true, value: [{ id: 't1' }] };
          if (call.command === 'ai_session_list') return { ok: true, value: [{ id: 's1' }] };
          return { ok: true, value: { ok: true } };
        });
      },
      invokeSingle: async (command) => {
        singleCalls += 1;
        return { single: command };
      },
    });

    const prefetchPromise = controller.prefetchStartupBatch();
    // 批次还在路上时并发读取，应该直接等待同一批次而不是抢发单请求
    const themeP = controller.invokeWithDedup('read_client_data', { key: 'theme' }, async () => { singleCalls += 1; return null; });
    const tabsP = controller.invokeWithDedup('read_client_data', { key: 'saved_tabs' }, async () => { singleCalls += 1; return null; });
    const profilesP = controller.invokeWithDedup('get_all_profiles', {}, async () => { singleCalls += 1; return []; });
    const terminalsP = controller.invokeWithDedup('list_terminals', {}, async () => { singleCalls += 1; return []; });
    const aiListP = controller.invokeWithDedup('ai_session_list', {}, async () => { singleCalls += 1; return []; });

    releaseBatch();
    await prefetchPromise;
    const [theme, tabs, profiles, terminals, aiList] = await Promise.all([themeP, tabsP, profilesP, terminalsP, aiListP]);

    assert.equal(batchCalls, 1, '启动预取应只发 1 次批量请求');
    assert.equal(singleCalls, 0, '命中启动预取不应发出额外单请求');
    assert.equal(theme, JSON.stringify({ from: 'theme' }));
    assert.equal(tabs, JSON.stringify({ from: 'web_saved_tabs' }));
    assert.deepEqual(profiles, [{ id: 'p1' }]);
    assert.deepEqual(terminals, [{ id: 't1' }]);
    assert.deepEqual(aiList, [{ id: 's1' }]);

    // 2. 写入应立即让对应缓存失效
    await controller.invokeWithDedup('write_client_data', { key: 'theme', content: '"light"' }, async () => undefined);
    const freshTheme = await controller.invokeWithDedup('read_client_data', { key: 'theme' }, async () => {
      singleCalls += 1;
      return '"light"';
    });
    assert.equal(freshTheme, '"light"');
    assert.equal(singleCalls, 1);

    // 3. finishStartupBootstrapCache 应清除易变启动缓存（list_terminals / ai_session_list）
    controller.finishStartupBootstrapCache();
    const freshTerminals = await controller.invokeWithDedup('list_terminals', {}, async () => {
      singleCalls += 1;
      return [{ id: 't2' }];
    });
    assert.deepEqual(freshTerminals, [{ id: 't2' }]);
    assert.equal(singleCalls, 2);
  }

  // 4. 并发在途去重：同一 ai_session_get 同时发起两次，只执行一次底层请求
  {
    let calls = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const controller = createRemoteBootstrapController({
      postBatch: async () => [],
      invokeSingle: async () => null,
    });

    const p1 = controller.invokeWithDedup('ai_session_get', { id: 'sess-1' }, async () => {
      calls += 1;
      await gate;
      return { id: 'sess-1', messages: [1, 2, 3] };
    });
    const p2 = controller.invokeWithDedup('ai_session_get', { id: 'sess-1' }, async () => {
      calls += 1;
      return { id: 'sess-1', messages: [] };
    });
    const p3 = controller.invokeWithDedup('ai_session_get', { id: 'sess-2' }, async () => {
      calls += 1;
      return { id: 'sess-2', messages: [] };
    });
    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(calls, 2, '相同 sessionId 合并为 1 次，不同 sessionId 独立请求');
    assert.deepEqual(r1, r2);
    assert.equal(r3.id, 'sess-2');
  }

  // 5. 旧服务端不支持 /api/desktop/batch（返回 404）时自动降级为并行单调用
  {
    let batchAttempts = 0;
    const singleCommands = [];
    const controller = createRemoteBootstrapController({
      postBatch: async () => {
        batchAttempts += 1;
        throw new Error('远程服务请求失败：404');
      },
      invokeSingle: async (command) => {
        singleCommands.push(command);
        return `fallback:${command}`;
      },
    });

    await controller.prefetchStartupBatch();
    assert.equal(batchAttempts, 1);
    assert.equal(controller.isBatchSupported(), false);
    assert.equal(singleCommands.length, STARTUP_BATCH_CALLS.length);

    // 降级后结果仍写入启动缓存，后续读取直接命中
    let extraSingle = 0;
    const projects = await controller.invokeWithDedup('get_projects', {}, async () => {
      extraSingle += 1;
      return [];
    });
    assert.equal(projects, 'fallback:get_projects');
    assert.equal(extraSingle, 0);

    // 次要批次不再尝试已失败的 /api/desktop/batch
    await controller.prefetchSecondaryBatch(true);
    assert.equal(batchAttempts, 1);
  }

  console.log('OK: test-remote-bootstrap passed');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
