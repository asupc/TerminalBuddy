import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function loadTsModule(source, mocks = {}, jsx = false) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: jsx ? ts.JsxEmit.ReactJSX : ts.JsxEmit.Preserve,
    },
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    assert(name in mocks, `Unexpected import: ${name}`);
    return mocks[name];
  }, module, module.exports);
  return module.exports;
}

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

// 1. 测试 SlashCompletions：光标级 `/` 唤起检测 + 无 12 条截断 + 按描述关键词检索
const slashMod = loadTsModule(
  read('src/components/agent-chat/SlashCompletions.tsx'),
  {
    react: { useEffect: () => {}, useRef: () => ({ current: null }) },
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null },
  },
  true,
);

const { detectActiveSlash, filterSlashCommands } = slashMod;

assert.deepEqual(detectActiveSlash('/', 1), { start: 0, end: 1, query: '' });
assert.deepEqual(detectActiveSlash('/goal', 5), { start: 0, end: 5, query: 'goal' });
assert.deepEqual(detectActiveSlash('／goal', 5), { start: 0, end: 5, query: 'goal' });
// 在已有后置正文或附带 @file / 多行输入后仍能正常唤起斜杠命令列表
assert.deepEqual(detectActiveSlash('/go 继续完成测试', 3), { start: 0, end: 3, query: 'go' });
assert.deepEqual(detectActiveSlash('@src/App.tsx /goal', 18), { start: 13, end: 18, query: 'goal' });
assert.deepEqual(detectActiveSlash('请先阅读代码\n/plan', 12), { start: 7, end: 12, query: 'plan' });
assert.deepEqual(detectActiveSlash('（/review）', 8), { start: 1, end: 8, query: 'review' });
// 输入空格后或输入 URL / 相对路径 / Unix 多级路径 / 注释时绝不误触发
assert.equal(detectActiveSlash('/goal ', 6), null);
assert.equal(detectActiveSlash('https://example.com/goal', 24), null);
assert.equal(detectActiveSlash('src/components/NativeChatPage.tsx', 33), null);
assert.equal(detectActiveSlash('/Users/admin/project', 20), null);
assert.equal(detectActiveSlash('// 单行注释', 7), null);

const manyCommands = Array.from({ length: 24 }, (_, idx) => `cmd-${idx + 1}`);
const catalog = {
  skills: ['code-skeleton', 'token-audit'],
  slashCommands: ['goal', 'plan', 'compact', 'doctor', ...manyCommands],
  terminalSlashCommands: ['doctor'],
  descriptions: {
    goal: '长程目标模式：持续深入执行直到目标完全达成',
    'code-skeleton': '提取代码文件或目录的紧凑语法骨架与行号',
    'token-audit': '审计会话真实 Token 账单与缓存断层',
    plan: '制定分步执行方案',
  },
};

const allFiltered = filterSlashCommands(catalog, '');
assert.ok(allFiltered.length > 20, '不应再被硬截断为 12 条');
assert.ok(!allFiltered.some(item => item.name === 'doctor'), '应过滤纯 TUI 命令');
const goalItem = allFiltered.find(item => item.name === 'goal');
assert.ok(goalItem, '列表应包含 /goal');
assert.equal(goalItem.group, 'goal');
assert.match(goalItem.description, /长程目标/);

const skillItem = allFiltered.find(item => item.name === 'code-skeleton');
assert.ok(skillItem);
assert.equal(skillItem.group, 'skill');
assert.match(skillItem.description, /语法骨架/);

// 支持通过中文描述关键词搜索（例如输入 `/骨架` 命中 `/code-skeleton`）
const byDesc = filterSlashCommands(catalog, '语法骨架');
assert.equal(byDesc[0]?.name, 'code-skeleton');

console.log('PASS: cursor-aware slash detection, full command list without 12-item truncation, and description search');

// 2. 测试 userMessageRich：已发送消息中的 Skill、Goal、文件、图片格式与内联标签解析
const richMod = loadTsModule(read('src/components/agent-chat/userMessageRich.ts'));
const {
  parseUserMessageContent,
  tokenizeUserBodyText,
  formatImageFormatBadge,
} = richMod;

const sentRaw = [
  '> 上一轮关于架构讨论的摘要',
  '@src/components/App.tsx @src/utils/helper.ts:28',
  '[附件: notes.md]\n```\n# 需求说明\n第一条\n第二条\n```',
  '/goal 请结合 /code-skeleton 与 $token-audit 分析 @src/main.ts:15，并忽略 $LASTEXITCODE 和 /Users/admin/demo.ts 及 the skill',
].join('\n\n');

const parsed = parseUserMessageContent(sentRaw, catalog);
assert.equal(parsed.replyQuote, '上一轮关于架构讨论的摘要');
assert.equal(parsed.files.length, 3);
assert.equal(parsed.files[0].name, 'App.tsx');
assert.equal(parsed.files[0].extBadge, 'TSX');
assert.equal(parsed.files[0].isCode, true);
assert.equal(parsed.files[1].name, 'helper.ts');
assert.equal(parsed.files[1].line, 28);
assert.equal(parsed.files[2].name, 'notes.md');
assert.equal(parsed.files[2].lineCount, 3);
assert.ok(parsed.files[2].inlineText.includes('# 需求说明'));
assert.ok(parsed.goalInfo, '应识别出 /goal 目标模式');
assert.match(parsed.goalInfo.description, /长程目标/);
assert.ok(!parsed.bodyText.includes('/goal'), '句首 /goal 抽离为横幅后不应在正文重复显示');

const segments = tokenizeUserBodyText(parsed.bodyText, catalog);
const richTokens = segments.filter(seg => seg.kind !== 'text');
assert.deepEqual(
  richTokens.map(t => ({ kind: t.kind, raw: t.raw, name: t.name })),
  [
    { kind: 'skill', raw: '/code-skeleton', name: 'code-skeleton' },
    { kind: 'skill', raw: '$token-audit', name: 'token-audit' },
    { kind: 'file', raw: '@src/main.ts:15', name: 'main.ts' },
  ],
  '应精准识别 /skill、$skill 与内联 @file:line，同时排除环境变量 $LASTEXITCODE、Unix 路径 /Users/... 与英文冠词 the skill',
);

const midGoal = parseUserMessageContent('请先讨论方案， /goal 目标留到后面再开启', catalog);
assert.equal(midGoal.goalInfo, null, '句中提及 /goal 不应额外生成顶部目标模式横幅');
assert.ok(
  tokenizeUserBodyText(midGoal.bodyText, catalog).some(seg => seg.kind === 'goal' && seg.raw === '/goal'),
  '句中 /goal 仍保留内联高亮标签',
);

const skeletonSeg = richTokens.find(t => t.name === 'code-skeleton');
assert.equal(skeletonSeg.description, '提取代码文件或目录的紧凑语法骨架与行号');
const inlineFileSeg = richTokens.find(t => t.kind === 'file');
assert.equal(inlineFileSeg.line, 15);
assert.equal(inlineFileSeg.extBadge, 'TS');

assert.equal(formatImageFormatBadge('image/jpeg', 'photo.jpeg'), 'JPG');
assert.equal(formatImageFormatBadge('image/png', 'shot.png'), 'PNG');
assert.equal(formatImageFormatBadge('', 'diagram.webp'), 'WEBP');

// 3. 回归验证：自然语言普通文字（「有 skill」「如发送 skill」「消息的 skill」「send skill」）、普通变量（$count）、接口路径（/login）与 npm 包名（@tauri-apps/api）绝不能被误标颜色
const naturalText = [
  '提升 原生会话 发送消息中 有 skill ，goal ，文件， 图片，的信息展示。',
  '如发送 skill ，移动到 消息的 skill 名称上 显示 skill 的 description 信息 等。',
  '另外 send skill、the skill、变量 $count、接口 /login 以及包 @tauri-apps/api 都是普通文字；只有真技能 用code-skeleton skill 才高亮。',
].join('\n');
const naturalSegments = tokenizeUserBodyText(naturalText, catalog);
const naturalHighlights = naturalSegments.filter(seg => seg.kind !== 'text');
assert.deepEqual(
  naturalHighlights.map(t => ({ kind: t.kind, raw: t.raw, name: t.name })),
  [{ kind: 'skill', raw: 'code-skeleton skill', name: 'code-skeleton' }],
  '无特殊含义的自然语言文字、普通代码变量、HTTP 接口路由与 npm 包名不应出现误高亮颜色标签',
);

// 验证 NativeChatPage 默认清单也已包含 Antigravity 的 goal 等内置命令
const pageSource = read('src/components/agent-chat/NativeChatPage.tsx');
assert.ok(pageSource.includes("goal: '长程目标模式"), 'NativeChatPage 默认 Antigravity 清单必须包含 /goal 及说明');

console.log('PASS: sent user message parsing for Skill descriptions, /goal mode, workspace/inline file cards, and image badges');
