import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import MarkdownIt from 'markdown-it';

const read = file => readFileSync(new URL(`../src/components/agent-chat/${file}`, import.meta.url), 'utf8');
function load(source, mocks = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    assert(name in mocks, `Unexpected import: ${name}`);
    return mocks[name];
  }, mod, mod.exports);
  return mod.exports;
}
const parser = load(read('delegationMessage.ts'));
const { parseDelegationMessage: parse, delegationStatusLabel: statusLabel, hasMarkdownFormatting } = parser;
const node = (body = '## 结果\n\n- **通过**\n- `npm test`', status = 'completed') =>
  `<delegation_result task_id="deleg-538cc9b564da" child_session_id="74672e9b-abd0-493d-b184-53521e8ffec3" status="${status}">\n${body}\n</delegation_result>`;
const input = `这是自动回传。\n\n${node()}\n\n请审阅并继续。`;
const parts = parse(input);
assert.deepEqual(parts.map(part => part.kind), ['markdown', 'result', 'markdown']);
assert.equal(parts[1].taskId, 'deleg-538cc9b564da');
assert.equal(parts[1].childSessionId, '74672e9b-abd0-493d-b184-53521e8ffec3');
assert.equal(parts[1].text, '## 结果\n\n- **通过**\n- `npm test`');
assert.equal(parts[2].text, '请审阅并继续。');
assert.equal(parse(input.replaceAll('\n', '\r\n'))[1].status, 'completed');
assert.equal(parse(node('').replaceAll('"', "'"))[0].text, '');
assert.equal(parse(`${node()}\n\n${node('失败详情', 'failed')}`).filter(part => part.kind === 'result').length, 2);
for (const [status, label] of [['completed', '已完成'], ['failed', '执行失败'], ['stopped', '已中断'], ['cancelled', '已中断'], ['future-status', 'future-status']]) {
  assert.equal(statusLabel(status), label);
  assert.equal(parse(node('report', status))[0].status, status);
}
for (const invalid of [
  '普通消息', '<delegation_result task_id="x">', node().replace('</delegation_result>', ''),
  node().replace('task_id=', 'other='), node().replace('task_id="deleg-538cc9b564da"', 'task_id=""'),
  node().replace('status="completed"', 'status="completed" status="failed"'),
  node().replace('<delegation_result ', '<delegation_result-example '),
  `\`\`\`xml\n${node()}\n\`\`\``, `~~~~xml\n${node()}\n~~~~`,
  `\`\`\`xml\n${node()}`, `    ${node().replaceAll('\n', '\n    ')}`,
]) assert.equal(parse(invalid), null, invalid);
const report = `> 报告引用\n\n/goal 不应被抽离\n\n@src/main.ts\n\n\`\`\`xml\n</delegation_result>\n\`\`\``;
assert.equal(parse(node(report))[0].text, report, '报告内引用、富标签和代码示例均应完整保留');
const recovered = parse(node().replace('</delegation_result>', '') + '\n' + node('完整报告'));
assert.equal(recovered.at(-1).text, '完整报告');
assert.equal(recovered.at(-1).kind, 'result');

for (const text of ['# 标题', '**粗体**', '- 列表', '1. 列表', '> 引用', '`code`', '```ts\nlet n = 1;\n```', '[文档](https://example.com)', '| A | B |\n| --- | --- |']) {
  assert.equal(hasMarkdownFormatting(text), true, text);
}
for (const text of ['普通消息', '/goal 请继续', '@src/main.ts', 'agent:claude 请检查']) assert.equal(hasMarkdownFormatting(text), false, text);

// 卡片结构使用真实 React SSR；Markdown 替身仅隔离应用桥接，仍验证 HTML 默认不执行。
const md = new MarkdownIt({ html: false });
const ChatMarkdown = ({ text }) => React.createElement('div', { className: 'agent-chat-markdown', dangerouslySetInnerHTML: { __html: md.render(text) } });
const { DelegationResultContent } = load(read('DelegationResultContent.tsx'), {
  react: React, 'react/jsx-runtime': jsxRuntime,
  'lucide-react': { GitBranch: () => React.createElement('span') },
  './ChatMarkdown': { ChatMarkdown }, './delegationMessage': parser,
});
const html = renderToStaticMarkup(React.createElement(DelegationResultContent, { parts }));
assert.match(html, /<details\b[^>]*class="agent-delegation-result"/);
assert.doesNotMatch(html, /<details\b[^>]*\sopen(?:[\s=>])/);
assert.match(html, /<summary\b[^>]*class="agent-delegation-result-head"/);
assert.match(html, /子任务委派结果/);
assert.match(html, /已完成/);
assert.match(html, /<h2>结果<\/h2>/);
assert.match(html, /<strong>通过<\/strong>/);
assert.match(html, /<code>npm test<\/code>/);
assert.match(html, /请审阅并继续/);
assert.ok(!html.includes('<delegation_result'));
const malicious = renderToStaticMarkup(React.createElement(DelegationResultContent, { parts: parse(node('<script>alert(1)</script>')) }));
assert.ok(!malicious.includes('<script>'));
assert.match(malicious, /&lt;script&gt;/);
// 所有状态及同一消息中的多张结果卡片都默认折叠，报告内容保留供用户展开。
for (const status of ['completed', 'failed', 'stopped', 'cancelled', 'future-status']) {
  const resultHtml = renderToStaticMarkup(React.createElement(DelegationResultContent, { parts: parse(node('完整报告', status)) }));
  assert.doesNotMatch(resultHtml, /<details\b[^>]*\sopen(?:[\s=>])/);
  assert.match(resultHtml, /<summary\b/);
  assert.ok(resultHtml.includes(statusLabel(status)));
  assert.ok(resultHtml.includes('完整报告'));
}
const multiHtml = renderToStaticMarkup(React.createElement(DelegationResultContent, { parts: parse(`${node()}\n\n${node('失败详情', 'failed')}`) }));
assert.equal([...multiHtml.matchAll(/<details\b/g)].length, 2);
assert.doesNotMatch(multiHtml, /<details\b[^>]*\sopen(?:[\s=>])/);
// 普通 Markdown 走现有渲染器；无 Markdown 的 Skill/文件标签仍保留原组件。
const rich = load(read('userMessageRich.ts'));
const Icon = () => React.createElement('span');
const { UserRichTextBody, UserMessageRichBlock } = load(read('UserMessageRichContent.tsx'), {
  react: React, 'react/jsx-runtime': jsxRuntime, 'react-dom': { createPortal: () => null },
  'lucide-react': new Proxy({}, { get: () => Icon }),
  '../../services/remoteWorkspace/core': { convertFileSrc: path => path },
  './AgentIcon': { AgentIcon: Icon }, './AgentMentionLabel': { AgentMentionLabel: Icon },
  './ChatMarkdown': { ChatMarkdown }, './delegationMessage': parser, './userMessageRich': rich,
});
const formatted = renderToStaticMarkup(React.createElement(UserRichTextBody, { text: '## 标题\n\n**重点**' }));
assert.match(formatted, /<h2>标题<\/h2>/);
assert.match(formatted, /<strong>重点<\/strong>/);
const tagged = renderToStaticMarkup(React.createElement(UserRichTextBody, {
  text: '/code-skeleton 请检查 @src/main.ts', slashCatalog: { skills: ['code-skeleton'] },
}));
assert.match(tagged, /agent-user-skill-tag/);
assert.match(tagged, /agent-user-inline-file-tag/);
const listSource = read('AgentMessageList.tsx');
assert.ok(listSource.includes("parseUserMessageContent(delegationParts ? '' : text || '', slashCatalog)"));
assert.ok(listSource.includes('<DelegationResultContent parts={delegationParts}'));
assert.ok(listSource.includes('renderText={partText => <UserMessageRichBlock'));
for (const report of ['```ts\nconst value = 1;', '~~~~text\n未闭合报告', '```inline```\n正文']) {
  assert.equal(parse(node(report))[0].text, report, '历史截断报告也能识别外层边界');
}
const afterUnclosed = parse(`${node('```ts\n截断报告')}\n${node('下一张报告')}`);
assert.equal(afterUnclosed.filter(part => part.kind === 'result').length, 2);
for (const text of ['@src/__init__.py', 'foo__bar__baz', 'src/__generated__/test.ts']) assert.equal(hasMarkdownFormatting(text), false);
for (const text of ['__重点__', '这是 __重点__。']) assert.equal(hasMarkdownFormatting(text), true);
const numbered = renderToStaticMarkup(React.createElement(UserRichTextBody, {
  text: '1. agent:claude 检查 @src/__init__.py\n2. 使用 /code-skeleton', slashCatalog: { skills: ['code-skeleton'] },
}));
assert.match(numbered, /agent-user-agent-tag/);
assert.match(numbered, /agent-user-inline-file-tag/);
assert.match(numbered, /agent-user-skill-tag/);
assert.match(numbered, /__init__\.py/);
const ordinary = '> 上一轮问题\n\n[附件: notes.md]\n```\n附件内容\n```\n\n/goal 使用 /code-skeleton 检查 @src/main.ts';
const mixed = renderToStaticMarkup(React.createElement(DelegationResultContent, {
  parts: parse(`${ordinary}\n\n${node('/goal 只是报告，不开启目标模式')}`),
  renderText: text => React.createElement(UserMessageRichBlock, { text, slashCatalog: { skills: ['code-skeleton'] } }),
}));
assert.match(mixed, /agent-user-reply-quote/);
assert.match(mixed, /agent-user-goal-banner/);
assert.match(mixed, /notes\.md/);
assert.match(mixed, /agent-user-skill-tag/);
assert.equal((mixed.match(/agent-user-goal-banner-label/g) ?? []).length, 1, '报告内部 Goal 不参与普通用户语法解析');
console.log('PASS: delegation parsing, Markdown detection, safe collapsed-by-default result cards, statuses, malformed/code examples, and message-list integration');

const codeLiteral = renderToStaticMarkup(React.createElement(UserRichTextBody, { text: '```ts\nagent:claude @src/main.ts\n```' }));
assert.match(codeLiteral, /<pre><code/);
assert.doesNotMatch(codeLiteral, /agent-user-agent-tag|agent-user-inline-file-tag/);
