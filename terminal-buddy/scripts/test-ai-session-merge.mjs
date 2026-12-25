import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadTs(relativePath, mocks = {}) {
  const file = path.join(root, relativePath);
  const source = fs.readFileSync(file, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: file,
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.startsWith('.')) {
      const resolved = path.posix.join(path.posix.dirname(relativePath), name);
      return loadTs(`${resolved}.ts`, mocks);
    }
    throw new Error(`Unexpected dependency: ${name}`);
  }, mod, mod.exports);
  return mod.exports;
}

const { countAiToolCalls, mergeAiSessionUpdate, adoptAiSessionSnapshot } = loadTs('src/utils/aiSessionMerge.ts');

const base = {
  id: 's1',
  title: 'test',
  provider: 'claude',
  projectPath: 'D:/p',
  status: 'running',
  messages: [
    { id: '1-text-0', role: 'user', text: 'hi', createdAt: 1 },
    { id: '1-tool-t1', role: 'tool', text: 'Bash', createdAt: 2 },
    { id: '1-result-t1', role: 'tool', text: 'ok', createdAt: 3 },
    { id: '1-sub-tool-t2-tool-t3', role: 'tool', text: 'Read', createdAt: 4 },
    { id: '1-sub-result-t2-tool-t3', role: 'tool', text: 'done', createdAt: 5 },
  ],
  approvals: [],
  createdAt: 1,
  updatedAt: 1,
  revision: 10,
  resultRevision: 10,
};

// 1. 工具计数只算调用、不算结果（含子代理前缀工具）
assert.equal(countAiToolCalls(base.messages), 2);
assert.equal(countAiToolCalls([]), 0);

// 2. 元数据列表 messages 为空时计数为 0（复现 bug 根因），快照 + 增量合并后恢复真实数量
const metaOnly = { ...base, messages: [] };
assert.equal(countAiToolCalls(metaOnly.messages), 0);
assert.equal(metaOnly.messages.length, 0);

const frame1 = {
  type: 'update',
  session: { ...metaOnly, revision: 11, status: 'running' },
  messages: [
    { id: '2-tool-t4', role: 'tool', text: 'Edit', createdAt: 6 },
    { id: '1-text-0', role: 'user', text: 'hi updated', createdAt: 1 },
  ],
};
const merged = mergeAiSessionUpdate(base, frame1);
assert.equal(merged.messages.length, 6, '追加 1 条工具调用，更新已有消息不重复插入');
assert.equal(merged.messages[0].text, 'hi updated');
assert.equal(countAiToolCalls(merged.messages), 3);

// 移除消息与旧 revision 帧忽略
const mergedRemoved = mergeAiSessionUpdate(merged, {
  type: 'update',
  session: { ...metaOnly, revision: 12 },
  messages: [],
  removedMessageIds: ['1-result-t1'],
});
assert.equal(mergedRemoved.messages.length, 5);
assert.equal(countAiToolCalls(mergedRemoved.messages), 3, '移除工具结果不影响调用次数');

const stale = mergeAiSessionUpdate(mergedRemoved, { type: 'update', session: { ...metaOnly, revision: 11 }, messages: [] });
assert.equal(stale.revision, 12, '旧 revision 帧不覆盖新状态');

assert.equal(adoptAiSessionSnapshot(mergedRemoved, { ...base, revision: 9 }), mergedRemoved, '旧全量快照不覆盖新状态');
assert.equal(adoptAiSessionSnapshot(mergedRemoved, { ...base, revision: 13 }).revision, 13);

console.log('test-ai-session-merge: ok');
