import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function load(file, mocks = {}) {
  const filename = path.join(root, file);
  const source = fs.readFileSync(filename, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(
    (name) => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      throw new Error(`Unexpected dependency in ${file}: ${name}`);
    },
    module,
    module.exports,
  );
  return module.exports;
}

const platformMock = { serverUsesWindowsPaths: () => true };
const projectPath = load('src/utils/projectPath.ts', { '../services/platform': platformMock });
const projectTasksTree = load('src/utils/projectTasksTree.ts', { './projectPath': projectPath });
const { buildSessionBarGroups } = load('src/utils/tabBarGroups.ts', {
  './projectTasksTree': projectTasksTree,
});
const { isBinaryFile } = load('src/utils/fileExtensions.ts');

// 1. 常见文本类文件与二进制文件的判定
for (const textPath of ['src/app.ts', 'README.md', 'page.html', 'icon.svg', 'config.json', 'Dockerfile']) {
  assert.equal(isBinaryFile(textPath), false, `${textPath} 应按文本文件交给内置编辑器`);
}
for (const binaryPath of ['a.png', 'b.pdf', 'c.zip', 'd.exe']) {
  assert.equal(isBinaryFile(binaryPath), true, `${binaryPath} 不应走内置文本编辑器`);
}

// 2. 横向会话标签按项目分组：原生会话、终端、文件编辑器归入同一项目
const projects = [
  { name: 'Alpha', path: 'D:\\work\\alpha' },
  { name: 'Beta', path: 'D:\\work\\beta' },
];
const profiles = [{ id: 'p-alpha', name: '终端', group: 'Alpha' }];
const tabGroups = [{ id: 'editor-group', name: '文本编辑', collapsed: false }];
const sessions = [
  { id: 's-beta', profileId: 'p-beta', profileName: 'beta-term', groupId: 'default', groupName: 'Beta', sessionType: 'terminal' },
  { id: 's-alpha', profileId: 'p-alpha', profileName: 'alpha-term', groupId: 'default', sessionType: 'terminal' },
  { id: 's-edit', profileId: 'D:\\work\\alpha\\docs\\README.md', profileName: 'README.md', groupId: 'editor-group', sessionType: 'editor' },
];
const agentTabs = [
  { key: 'agent:a1', shape: 'native', sessionId: 'a1', title: '原生会话A', provider: 'claude', projectPath: 'D:\\work\\alpha', openedAt: 1 },
  { key: 'agent:b1', shape: 'native', sessionId: 'b1', title: '原生会话B', provider: 'codex', projectPath: 'D:\\work\\beta\\sub', openedAt: 2 },
  { key: 'relay:s-alpha', shape: 'relay', terminalId: 's-alpha', title: '接力A', openedAt: 3 },
  { key: 'relay:missing', shape: 'relay', terminalId: 'closed-term', title: '孤儿接力', openedAt: 4 },
];

const groups = buildSessionBarGroups({ sessions, agentTabs, projects, profiles: profiles.map(p => ({ id: p.id, group: p.group })), tabGroups });
assert.deepEqual(
  groups.map(g => g.name),
  [...groups.map(g => g.name)].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' })),
  '分组名称按中文排序',
);
assert.deepEqual(new Set(groups.map(g => g.name)), new Set(['Alpha', 'Beta', '默认']));
const alpha = groups.find(g => g.name === 'Alpha');
assert.deepEqual(
  alpha.items.map(item => item.kind === 'terminal' ? item.session.id : item.tab.key),
  ['s-alpha', 's-edit', 'agent:a1', 'relay:s-alpha'],
  'Alpha 组应包含 Alpha 终端、项目内打开的编辑器文件、跟随终端的接力标签与 Alpha 原生会话，且终端在前 AI 会话在后',
);
const beta = groups.find(g => g.name === 'Beta');
assert.deepEqual(
  beta.items.map(item => item.kind === 'terminal' ? item.session.id : item.tab.key),
  ['s-beta', 'agent:b1'],
);
const fallback = groups.find(g => g.name === '默认');
assert.deepEqual(fallback.items.map(item => item.tab?.key), ['relay:missing']);

// 无项目文件路径的草稿编辑器归入默认组，不残留独立「文本编辑」分组
const draftGroups = buildSessionBarGroups({
  sessions: [{ ...sessions[2], id: 's-draft', profileId: 'D:\\data\\drafts\\draft_1.txt' }],
  agentTabs: [],
  projects,
  profiles: [],
  tabGroups,
});
assert.deepEqual(draftGroups.map(g => g.name), ['默认']);

// 3. 关键源码接线检查
const readSrc = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const nativePage = readSrc('src/components/agent-chat/NativeChatPage.tsx');
assert.match(nativePage, /if \(!isBinaryFile\(fullPath\)\) \{\s*useAppStore\.getState\(\)\.openEditorSession\(fullPath\);/);

const chatMarkdown = readSrc('src/components/agent-chat/ChatMarkdown.tsx');
assert.match(chatMarkdown, /resolveChatFileTarget\(rawPath, resolveBases\)/);
assert.match(chatMarkdown, /else if \(!binary\) \{[\s\S]*?onOpenFileLink\(fullPath, line\);[\s\S]*?openBuiltInEditor\(fullPath\);/);
assert.match(chatMarkdown, /内置编辑器打开/);

const changedCard = readSrc('src/components/agent-chat/SessionChangedFilesCard.tsx');
assert.match(changedCard, /openEditorSession\(ctxMenu\.fullPath\)/);

const tabBar = readSrc('src/components/terminal/TerminalTabBar.tsx');
assert.match(tabBar, /buildSessionBarGroups\(/);
assert.match(tabBar, /terminal-tab-group-label/);
assert.ok(!tabBar.includes('{sessions.map((session) => ('), '横向标签栏不应再绕过项目分组直接平铺 sessions');

const tabNav = readSrc('src/components/shell/TabNav.tsx');
assert.match(tabNav, /resolveSessionLeafGroup\(leaf, projects, profiles, tabGroups, sessions\)/);
assert.ok(!tabNav.includes("id: '文本编辑'"), '纵向会话标签不应再单独设置文本编辑分组');

console.log('test-native-editor-and-tab-groups: ok');
