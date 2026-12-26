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

// 6. 命令实时进度消息配对到对应 Bash 调用，结果到达后优先展示最终结果
{
  assert.deepEqual(parseToolMessageId('t1-progress-b1'), { role: 'progress', toolUseId: 'b1' });
  assert.deepEqual(parseToolMessageId('t1-sub-progress-p1-b2'), { role: 'progress', toolUseId: 'b2' });

  const runningMsgs = [
    { id: 't1-tool-b1', role: 'tool', text: 'Bash\n{"command":"sh scripts/build.sh","description":"构建"}', toolRunning: true, createdAt: 1 },
    { id: 't1-progress-b1', role: 'tool', text: 'compiling...\n', toolRunning: true, createdAt: 2 },
    { id: 't1-progress-b1', role: 'tool', text: 'compiling...\nlinked ok\n', toolRunning: true, createdAt: 3 },
  ];
  const running = pairToolMessages(runningMsgs, { isTailRunning: false });
  assert.equal(running.length, 1);
  assert.equal(running[0].status, 'running');
  assert.equal(running[0].commandText, 'sh scripts/build.sh');
  assert.equal(running[0].liveOutput, 'compiling...\nlinked ok\n');
  assert.equal(running[0].resultText, null);

  const done = pairToolMessages([
    ...runningMsgs,
    { id: 't1-result-b1', role: 'tool', text: 'done output', createdAt: 4 },
  ], { isTailRunning: false });
  assert.equal(done.length, 1);
  assert.equal(done[0].status, 'done');
  assert.equal(done[0].resultText, 'done output');
  assert.equal(done[0].liveOutput, 'compiling...\nlinked ok\n');
}

// 7. Codex commandExecution 单消息聚合：按 toolRunning 驱动执行态，即使没有输出也算 running
{
  const running = pairToolMessages([
    { id: 'turn-item-cmd1', role: 'tool', text: 'ls -la\npartial', toolRunning: true, createdAt: 1 },
  ], { isTailRunning: false });
  assert.equal(running[0].category, 'command');
  assert.equal(running[0].status, 'running');
  assert.equal(running[0].resultText, 'partial');
  assert.equal(running[0].summary, 'ls -la');

  const done = pairToolMessages([
    { id: 'turn-item-cmd1', role: 'tool', text: 'ls -la\npartial\nfull', toolRunning: false, createdAt: 1 },
  ], { isTailRunning: true });
  assert.equal(done[0].status, 'done');
}

// 8. ACP :tool: 消息解析状态后缀、$ 命令行与输出；完成后不被 isTailRunning 误标为执行中
{
  const running = pairToolMessages([
    { id: 't1:tool:tc1', role: 'tool', text: 'Bash（执行中）\n$ sh check.sh\nok line1\n路径略\n', toolRunning: true, createdAt: 1 },
  ], { isTailRunning: true });
  assert.equal(running.length, 1);
  assert.equal(running[0].category, 'command');
  assert.equal(running[0].toolName, 'Bash');
  assert.equal(running[0].commandText, 'sh check.sh');
  assert.equal(running[0].status, 'running');
  assert.equal(running[0].liveOutput, 'ok line1\n路径略');

  const done = pairToolMessages([
    { id: 't1:tool:tc1', role: 'tool', text: 'Bash（已完成）\n$ sh check.sh\nok line1', toolRunning: false, createdAt: 1 },
  ], { isTailRunning: true });
  assert.equal(done[0].status, 'done');
  assert.equal(done[0].resultText, 'ok line1');

  const failed = pairToolMessages([
    { id: 't1:tool:tc2', role: 'tool', text: 'Bash（失败）\n$ sh fail.sh\nboom', toolRunning: false, createdAt: 1 },
  ], { isTailRunning: false });
  assert.equal(failed[0].isError, true);
  assert.equal(failed[0].status, 'error');
}

// 9. 执行过程步骤卡片默认全部折叠（包含运行中与报错步骤），不自动展开
{
  const toolCardsSrc = fs.readFileSync(path.join(root, 'src/components/agent-chat/ToolCallCards.tsx'), 'utf8');
  assert.match(toolCardsSrc, /useState\(\(\) => cardOpenState\.get\(storageKey\) \?\? false\)/);
  assert.match(toolCardsSrc, /useState\(\(\) => cardOpenState\.get\(`edit-\$\{item\.id\}`\) \?\? false\)/);
  assert.match(toolCardsSrc, /useState\(\(\) => cardOpenState\.get\(`gen-\$\{item\.id\}`\) \?\? false\)/);
  assert.doesNotMatch(toolCardsSrc, /cardOpenState\.get\([^)]+\)\s*\?\?\s*\(?item\.isError/);
  assert.doesNotMatch(toolCardsSrc, /if\s*\(isRunning\s*&&\s*!wasRunningRef\.current/);

  const skillEntrySrc = fs.readFileSync(path.join(root, 'src/components/agent-chat/SkillEntry.tsx'), 'utf8');
  assert.match(skillEntrySrc, /const \[open, setOpen\] = useState\(false\);/);
}

console.log('test-tool-grouping: ok');
