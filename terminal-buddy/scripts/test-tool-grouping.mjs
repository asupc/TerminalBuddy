import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadTs(relPath) {
  const filename = path.join(root, relPath);
  const source = fs.readFileSync(filename, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(
    (name) => { throw new Error(`Unexpected import ${name}`); },
    module,
    module.exports,
  );
  return module.exports;
}

const {
  parseToolMessageId,
  pairToolMessages,
  groupPairedToolCalls,
  formatExploreGroupLabel,
  shortenProjectPath,
} = loadTs('src/components/agent-chat/toolGrouping.ts');

// 1. 解析主线程与子代理工具消息 ID
assert.deepEqual(parseToolMessageId('turn-1-tool-toolu_abc'), { role: 'call', toolUseId: 'toolu_abc' });
assert.deepEqual(parseToolMessageId('turn-1-result-toolu_abc'), { role: 'result', toolUseId: 'toolu_abc' });
assert.deepEqual(parseToolMessageId('turn-1-sub-tool-parent1-toolu_sub1'), { role: 'call', toolUseId: 'toolu_sub1' });
assert.deepEqual(parseToolMessageId('turn-1-sub-result-parent1-toolu_sub1'), { role: 'result', toolUseId: 'toolu_sub1' });

// 2. Windows 路径大小写不敏感缩为相对路径
assert.equal(
  shortenProjectPath('d:\\terminal-buddy\\src\\App.tsx', 'D:/terminal-buddy'),
  'src/App.tsx',
);

// 3. Call + Result 配对、分类与连续只读探索归组
{
  const messages = [
    { id: 't1-tool-r1', role: 'tool', text: 'Read\n{"file_path":"D:/repo/src/a.ts"}', createdAt: 1 },
    { id: 't1-result-r1', role: 'tool', text: 'const a = 1;', createdAt: 2 },
    { id: 't1-tool-g1', role: 'tool', text: 'Grep\n{"pattern":"subagent","path":"D:/repo/src"}', createdAt: 3 },
    { id: 't1-result-g1', role: 'tool', text: 'src/a.ts:1', createdAt: 4 },
    { id: 't1-tool-b1', role: 'tool', text: 'Bash\n{"command":"npm test","description":"运行单测"}', createdAt: 5 },
    { id: 't1-result-b1', role: 'tool', text: 'ok', createdAt: 6 },
    { id: 't1-tool-e1', role: 'tool', text: 'Edit\n{"file_path":"D:/repo/src/a.ts","old_string":"1","new_string":"2"}', createdAt: 7 },
    { id: 't1-result-e1', role: 'tool', text: 'updated', createdAt: 8 },
    { id: 't1-tool-s1', role: 'tool', text: 'Agent\n{"subagent_type":"Explore","description":"排查架构"}', createdAt: 9 },
  ];

  const paired = pairToolMessages(messages, { projectPath: 'D:/repo', isTailRunning: false });
  assert.equal(paired.length, 5);
  assert.equal(paired[0].category, 'explore');
  assert.equal(paired[0].summary, 'src/a.ts');
  assert.equal(paired[0].resultText, 'const a = 1;');
  assert.equal(paired[1].category, 'explore');
  assert.equal(paired[2].category, 'command');
  assert.equal(paired[2].summary, 'npm test');
  assert.equal(paired[2].description, '运行单测');
  assert.equal(paired[2].resultText, 'ok');
  assert.equal(paired[3].category, 'edit');
  assert.equal(paired[3].summary, 'src/a.ts');
  assert.equal(paired[4].category, 'subagent');
  assert.equal(paired[4].summary, 'Explore');
  assert.equal(paired[4].description, '排查架构');

  const grouped = groupPairedToolCalls(paired);
  assert.equal(grouped.length, 4);
  assert.equal(grouped[0].kind, 'exploreGroup');
  assert.equal(grouped[0].items.length, 2);
  assert.equal(formatExploreGroupLabel(grouped[0].items), '已探索：读取 1 个文件、1 次检索');
  assert.equal(grouped[1].kind, 'single');
  assert.equal(grouped[1].item.category, 'command');
  assert.equal(grouped[2].kind, 'single');
  assert.equal(grouped[2].item.category, 'edit');
  assert.equal(grouped[3].kind, 'single');
  assert.equal(grouped[3].item.category, 'subagent');
}

// 4. 报错的只读工具不被吞进 exploreGroup，且标记为 error
{
  const messages = [
    { id: 't1-tool-r1', role: 'tool', text: 'Read\n{"file_path":"src/ok.ts"}', createdAt: 1 },
    { id: 't1-result-r1', role: 'tool', text: 'ok', createdAt: 2 },
    { id: 't1-tool-r2', role: 'tool', text: 'Read\n{"file_path":"src/missing.ts"}', createdAt: 3 },
    { id: 't1-result-r2', role: 'tool', text: 'Error: ENOENT no such file', createdAt: 4 },
  ];
  const paired = pairToolMessages(messages, { isTailRunning: false });
  assert.equal(paired[1].isError, true);
  assert.equal(paired[1].status, 'error');
  const grouped = groupPairedToolCalls(paired);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].kind, 'exploreGroup');
  assert.equal(grouped[1].kind, 'single');
  assert.equal(grouped[1].item.isError, true);
}

// 5. 运行中尾部未返回 result 的调用标为 running
{
  const messages = [
    { id: 't1-tool-b1', role: 'tool', text: 'Bash\n{"command":"cargo test"}', createdAt: 1 },
  ];
  const paired = pairToolMessages(messages, { isTailRunning: true });
  assert.equal(paired[0].status, 'running');
}

console.log('test-tool-grouping: ok');
