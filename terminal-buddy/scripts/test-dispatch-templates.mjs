import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/components/agent-chat/dispatchTemplates.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const mod = { exports: {} };
new Function('require', 'module', 'exports', outputText)(name => { throw new Error(name); }, mod, mod.exports);
const {
  BUILTIN_DISPATCH_TEMPLATES,
  matchDispatchTemplateSlash,
  mergeCustomTemplates,
  sanitizeTemplateName,
  extractCustomTemplates,
} = mod.exports;

assert.ok(BUILTIN_DISPATCH_TEMPLATES.length >= 3);
const flagship = BUILTIN_DISPATCH_TEMPLATES.find(t => t.name === 'plan-impl-review');
assert.ok(flagship.prompt.includes('agent:antigravity') && flagship.prompt.includes('agent:codex'));
assert.ok(flagship.prompt.includes('确认'));

assert.equal(matchDispatchTemplateSlash('/plan-impl-review', BUILTIN_DISPATCH_TEMPLATES), flagship.prompt);
assert.equal(
  matchDispatchTemplateSlash('/plan-impl-review 加上中文注释', BUILTIN_DISPATCH_TEMPLATES),
  `${flagship.prompt}\n\n补充要求：加上中文注释`,
);
assert.equal(matchDispatchTemplateSlash('/unknown-cmd', BUILTIN_DISPATCH_TEMPLATES), null);
assert.equal(sanitizeTemplateName('/My Custom 模板!!'), 'my-custom');
assert.equal(sanitizeTemplateName('  Plan_X  '), 'plan_x');

const custom = [{ name: 'my-flow', label: '我的流程', description: '', prompt: 'agent:codex 检查代码' }];
const merged = mergeCustomTemplates(JSON.stringify(custom));
assert.equal(merged.length, BUILTIN_DISPATCH_TEMPLATES.length + 1);
assert.deepEqual(extractCustomTemplates(merged), custom);
// 自定义可覆盖内置同名模板
const override = [{ name: 'plan-impl', label: '自定义规划实施', description: '', prompt: 'override prompt' }];
const overMerged = mergeCustomTemplates(JSON.stringify(override));
assert.equal(overMerged.find(t => t.name === 'plan-impl').prompt, 'override prompt');
assert.equal(mergeCustomTemplates('bad json').length, BUILTIN_DISPATCH_TEMPLATES.length);

console.log('PASS: multi-agent dispatch builtin/custom templates, slash expansion and merge logic');
