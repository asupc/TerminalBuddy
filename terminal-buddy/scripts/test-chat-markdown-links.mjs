import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function load(file, mocks = {}) {
  const filename = path.join(root, file);
  const source = fs.readFileSync(filename, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  });
  const module = { exports: {} };
  const mockedRequire = name => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.startsWith('.')) throw new Error('Missing mock: ' + name);
    return require(name);
  };
  new Function('require', 'module', 'exports', outputText)(mockedRequire, module, module.exports);
  return module.exports;
}

const { enhanceChatMarkdownLinks, parseMarkdownLocalHref } = load('src/components/agent-chat/chatMarkdownLinks.ts', {
  '../../services/preview': {
    isPreviewableFilePath: p => /\.(?:html?|svg|pdf|png|jpe?g|gif|webp|md)$/i.test(p),
  },
});

function inlineCode(text) {
  return enhanceChatMarkdownLinks(`<p><code>${text}</code></p>`);
}

// 命令行整串（即使带文件参数与扩展名）不识别为文件链接
const commands = [
  'node scripts/test-project-tasks-tree.mjs',
  'node scripts/test-tab-activation.mjs',
  'npx tsc --noEmit',
  'npm run dev',
  'pnpm build',
  'python scripts/test.py',
  'python3 -m pytest tests',
  'git diff --stat',
  'git commit -m msg',
  'cargo test --lib',
  'docker compose up -d',
  './gradlew.bat assembleDebug',
  'powershell -File scripts/deploy.ps1',
  'C:\\node\\node.exe scripts/a.mjs',
];
for (const cmd of commands) {
  const html = inlineCode(cmd);
  assert.equal(html, `<p><code>${cmd}</code></p>`, `命令行不应链接化为文件：${cmd}`);
}
console.log('PASS: 行内代码中的命令行不被误判为文件链接');

// 纯文件路径（含带空格目录的绝对路径）仍正常识别
const paths = [
  ['scripts/test-project-tasks-tree.mjs', 'scripts/test-project-tasks-tree.mjs', ''],
  ['./scripts/test-tab-activation.mjs', './scripts/test-tab-activation.mjs', ''],
  ['src/components/agent-chat/ChatMarkdown.tsx:42', 'src/components/agent-chat/ChatMarkdown.tsx', '42'],
  ['D:\\work\\demo\\src\\main.rs', 'D:\\work\\demo\\src\\main.rs', ''],
  ['C:\\Program Files\\Demo App\\lib.mjs', 'C:\\Program Files\\Demo App\\lib.mjs', ''],
  ['/usr/local/share/my docs/readme.md', '/usr/local/share/my docs/readme.md', ''],
];
for (const [raw, expectedPath, expectedLine] of paths) {
  const html = inlineCode(raw);
  assert.ok(html.includes(`data-file-path="${expectedPath}"`), `纯路径应链接化：${raw} -> ${html}`);
  assert.ok(html.includes(`data-file-line="${expectedLine}"`), `行号应正确：${raw} -> ${html}`);
}
console.log('PASS: 纯文件路径与带空格绝对路径保持文件链接识别');

// 正文纯文本中：命令词本身不高亮，其中的相对脚本路径单独可点
const textHtml = enhanceChatMarkdownLinks('<p>运行 node scripts/test-project-tasks-tree.mjs 与 git diff --stat 验证</p>');
assert.ok(!textHtml.includes('>node</a>'), '正文中的 node 命令词不应识别为文件');
assert.ok(textHtml.includes('data-file-path="scripts/test-project-tasks-tree.mjs"'), '正文中独立脚本路径仍识别为文件');
assert.ok(textHtml.includes('>scripts/test-project-tasks-tree.mjs</a>'), '链接文本只包含路径而非前面的 node');

// 目录路径（无扩展名的目录、带尾斜杠目录）不识别为文件链接，保持普通文本/行内代码
const dirs = [
  'D:\\terminal-buddy',
  'D:/terminal-buddy',
  'D:\\terminal-buddy\\',
  '/home/user/project',
  'terminal-buddy/src/components',
  './terminal-buddy/src',
];
for (const d of dirs) {
  assert.equal(inlineCode(d), `<p><code>${d}</code></p>`, `目录行内代码不应识别为文件：${d}`);
  const plainHtml = enhanceChatMarkdownLinks(`<p>位于 ${d} 目录下</p>`);
  assert.ok(!plainHtml.includes('agent-file-link'), `正文目录路径不应识别为文件：${d} -> ${plainHtml}`);
}

// 无扩展名的常见真实文件名与纯文件名（含代码文件名）仍识别为文件
assert.ok(inlineCode('Dockerfile').includes('data-file-path="Dockerfile"'));
assert.ok(inlineCode('.gitignore').includes('data-file-path=".gitignore"'));
assert.ok(inlineCode('package.json').includes('data-file-path="package.json"'));
assert.ok(inlineCode('ChatMarkdown.tsx').includes('data-file-path="ChatMarkdown.tsx"'));
assert.ok(inlineCode('ChatMarkdown.tsx:42').includes('data-file-line="42"'));
console.log('PASS: 文件夹路径不被识别为文件链接，无扩展名真实文件名与带行号文件正常识别');

// Markdown 链接 [label](href) 的本地文件解析：相对路径/盘符/file URI 支持，外链与目录排除
assert.deepEqual(parseMarkdownLocalHref('src/components/ChatMarkdown.tsx'), {
  filePath: 'src/components/ChatMarkdown.tsx',
});
assert.equal(parseMarkdownLocalHref('src/components/ChatMarkdown.tsx#L12')?.line, '12');
assert.deepEqual(parseMarkdownLocalHref('D:\\work\\a.ts'), { filePath: 'D:\\work\\a.ts' });
assert.equal(parseMarkdownLocalHref('https://example.com/a.ts'), null);
assert.equal(parseMarkdownLocalHref('#anchor'), null);
assert.equal(parseMarkdownLocalHref('mailto:a@b.com'), null);
assert.equal(parseMarkdownLocalHref('D:\\terminal-buddy'), null);
assert.equal(parseMarkdownLocalHref('src'), null);

// link_open 接线与点击跳转兜底源码检查
const chatMarkdownSrc = fs.readFileSync(path.join(root, 'src/components/agent-chat/ChatMarkdown.tsx'), 'utf8');
assert.ok(chatMarkdownSrc.includes('parseMarkdownLocalHref(rawHref)'), 'link_open 应使用 parseMarkdownLocalHref 处理本地相对链接');
assert.ok(chatMarkdownSrc.includes("if (el.closest<HTMLAnchorElement>('a')) {"), '应拦截未链接化 <a> 的默认跳转');
assert.ok(chatMarkdownSrc.includes('if (isDir) {'), '点击打开前应判断目录并走系统文件夹打开');
console.log('PASS: Markdown 本地链接解析与防目录误开接线正确');

console.log('\nALL CHAT MARKDOWN LINK CHECKS PASSED!');
