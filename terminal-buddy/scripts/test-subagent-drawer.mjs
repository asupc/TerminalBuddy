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
  subagentKeyFor,
  findLiveSubagent,
  shouldKeepSubagentDrawerOpen,
} = loadTs('src/components/agent-chat/subagentDrawer.ts');

// 1. 已完成子代理仍在 session.agents 中，但无带 subagentKey / subagent 的流式子消息时，点击后不能自动关闭抽屉
{
  const agent = {
    taskId: 'task-1',
    toolUseId: 'toolu_abc',
    name: 'Explore',
    status: 'completed',
    background: false,
    depth: 1,
    startedAt: 1000,
    endedAt: 5000,
    summary: '已找到目标文件',
  };
  const messages = [
    { id: 't1-tool-toolu_abc', role: 'tool', text: 'Agent\n{"subagent_type":"Explore"}', createdAt: 1000 },
    { id: 't1-result-toolu_abc', role: 'tool', text: '结果正文', createdAt: 5000 },
  ];
  assert.equal(subagentKeyFor(messages, 'toolu_abc'), null);
  assert.equal(
    shouldKeepSubagentDrawerOpen({
      selected: { agent, key: null },
      drawerKey: null,
      agents: [agent],
      messages,
      running: false,
    }),
    true,
  );
}

// 2. toolUseId 缺失且 agent.name 与消息 subagent 名不一致，但仍在 session.agents 中时，保持打开
{
  const agent = {
    taskId: 'task-2',
    toolUseId: null,
    name: '排查构建失败',
    status: 'completed',
    background: true,
    depth: 1,
    startedAt: 1000,
    endedAt: 4000,
  };
  const messages = [
    { id: 't1-sub-1', role: 'assistant', text: '分析中', createdAt: 2000, subagent: 'subagent', subagentKey: 't1:toolu_x' },
  ];
  assert.equal(
    shouldKeepSubagentDrawerOpen({
      selected: { agent, key: null },
      drawerKey: null,
      agents: [agent],
      messages,
      running: false,
    }),
    true,
  );
}

// 3. 运行中点开时尚无消息（selected.key 为 null），随后消息到达由 drawerKey 补齐，回合结束后仍保持打开
{
  const agent = {
    taskId: 'task-3',
    toolUseId: 'toolu_3',
    name: '研究源码',
    status: 'completed',
    background: false,
    depth: 1,
    startedAt: 1000,
  };
  const messages = [
    { id: 't1-sub-3', role: 'assistant', text: '完成', createdAt: 2000, subagent: 'Explore', subagentKey: 't1:toolu_3' },
  ];
  const drawerKey = subagentKeyFor(messages, 'toolu_3');
  assert.equal(drawerKey, 't1:toolu_3');
  assert.equal(
    shouldKeepSubagentDrawerOpen({
      selected: { agent, key: null },
      drawerKey,
      agents: [], // 模拟下一轮清空了 session.agents
      messages,
      running: false,
    }),
    true,
  );
}

// 4. /clear 清空会话后（session.agents 与 messages 均不再包含该子代理）且空闲时，自动关闭抽屉
{
  const agent = {
    taskId: 'task-1',
    toolUseId: 'toolu_abc',
    name: 'Explore',
    status: 'completed',
    background: false,
    depth: 1,
    startedAt: 1000,
  };
  assert.equal(
    shouldKeepSubagentDrawerOpen({
      selected: { agent, key: 't1:toolu_abc' },
      drawerKey: 't1:toolu_abc',
      agents: [],
      messages: [],
      running: false,
    }),
    false,
  );
}

// 5. findLiveSubagent 优先按 taskId 匹配，其次按 toolUseId 匹配
{
  const liveByTask = { taskId: 'task-a', toolUseId: null, name: 'Explore', status: 'completed', background: false, depth: 1, startedAt: 1 };
  const liveByTool = { taskId: 'task-b', toolUseId: 'toolu_b', name: 'Plan', status: 'running', background: false, depth: 1, startedAt: 2 };
  assert.equal(findLiveSubagent([liveByTask, liveByTool], { ...liveByTask, status: 'running' }), liveByTask);
  assert.equal(findLiveSubagent([liveByTask, liveByTool], { ...liveByTool, taskId: 'synthetic-key' }), liveByTool);
  assert.equal(findLiveSubagent([liveByTask], { ...liveByTool, taskId: 'other', toolUseId: 'other' }), null);
}

console.log('test-subagent-drawer: ok');
