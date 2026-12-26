import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function loadTsModule(source) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    throw new Error(`Unexpected import: ${name}`);
  }, module, module.exports);
  return module.exports;
}
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

const draft = loadTsModule(read('src/components/agent-chat/agentDispatchDraft.ts'));

// 行首接力解析（支持 :model 后缀）
assert.deepEqual(
  draft.parseLeadingHandoff('@antigravity:pro 按方案实施'),
  { agent: 'antigravity', model: 'pro', body: '按方案实施', prefixLength: 17 },
);
assert.equal(draft.parseLeadingHandoff('请先 @claude 不要接力')?.agent, undefined);
assert.equal(draft.parseLeadingHandoff('@claude 帮我规划').agent, 'claude');

// 双模式判定与切换
const handoffMode = draft.parseDraftAgentMode('@codex 审查本次改动', false, false);
assert.equal(handoffMode?.mode, 'handoff');
assert.equal(handoffMode.target.agent, 'codex');
assert.equal(draft.parseDraftAgentMode('@codex 审查本次改动', false, true), null);
const converted = draft.convertLeadingHandoffToInline('@codex:5.4 审查改动');
assert.equal(converted, 'agent:codex/5.4 审查改动');
const delegateMode = draft.parseDraftAgentMode(converted, false, false);
assert.equal(delegateMode?.mode, 'delegate');
assert.deepEqual(delegateMode.targets, ['codex']);

// 句中 agent:<provider>(/<model>)? 提取
assert.deepEqual(
  draft.extractInlineAgentTargets('先给方案，再交给 agent:antigravity/gemini-3-pro 实施，最后 agent:codex 审核'),
  ['antigravity', 'codex'],
);

// 补全排序防噪音规则
const catalog = {
  providers: [
    { id: 'llm:1', agent: 'claude', name: 'Claude 主账号', isDefault: true, models: [
      { id: 'claude-sonnet-4', label: 'Claude Sonnet 4', effort: '' },
      { id: 'claude-opus-4', label: 'Claude Opus 4', effort: '' },
    ] },
    { id: 'codex:main', agent: 'codex', name: 'Codex 订阅', isDefault: true, models: [
      { id: 'gpt-5.4', label: 'GPT 5.4', effort: '' },
      { id: 'gpt-5.4-codex', label: 'GPT 5.4 Codex', effort: '' },
    ] },
  ],
};
const emptyQuery = draft.buildMentionAgentCandidates('', catalog);
assert.equal(emptyQuery.length, 3);
assert.deepEqual(emptyQuery.map(i => i.agent), ['claude', 'antigravity', 'codex']);
const codexQuery = draft.buildMentionAgentCandidates('codex:5.4', catalog);
assert.ok(codexQuery.some(i => i.model === 'gpt-5.4' && i.agent === 'codex'), JSON.stringify(codexQuery));
const agyQuery = draft.buildMentionAgentCandidates('agy', catalog);
assert.equal(agyQuery[0].agent, 'antigravity');

console.log('PASS: agent dispatch draft mode parsing, mention noise guard and inline target extraction');
