import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function loadTsModule(absFile, mocks = {}) {
  const source = fs.readFileSync(absFile, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: absFile,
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

const { buildDirectCandidates, normalizeFsPath, pickBestWorkspaceMatch, resolveChatFileTarget } =
  loadTsModule(path.join(root, 'src/components/agent-chat/chatFileOpen.ts'), {
    '../../services/tauri': { getFileMeta: async () => ({}), searchWorkspaceFiles: async () => [] },
  });

// 1. 纯函数与 mock 单元测试
{
  assert.equal(normalizeFsPath('D:\\work\\proj\\src\\..\\lib\\a.ts'), 'D:/work/proj/lib/a.ts');
  assert.equal(normalizeFsPath('//server/share/a/../b.ts'), '//server/share/b.ts');
  assert.deepEqual(buildDirectCandidates('./src/a.ts', ['D:\\repo', 'D:\\repo\\']), ['D:/repo/src/a.ts']);

  const mockDeps = (paths, dirPaths = []) => {
    const fileSet = new Set(paths.map(p => normalizeFsPath(p).toLowerCase()));
    const dirSet = new Set(dirPaths.map(p => normalizeFsPath(p).toLowerCase()));
    return {
      statPath: async p => {
        const key = normalizeFsPath(p).toLowerCase();
        if (fileSet.has(key)) return { isDir: false };
        if (dirSet.has(key)) return { isDir: true };
        return null;
      },
      searchFiles: async () => [],
    };
  };
  assert.deepEqual(
    await resolveChatFileTarget('src/a.ts', ['D:/wt', 'D:/main'], mockDeps(['D:/wt/src/a.ts', 'D:/main/src/a.ts'])),
    { path: 'D:/wt/src/a.ts', isDir: false },
  );
  assert.deepEqual(
    await resolveChatFileTarget('D:\\proj\\my.folder', ['D:/repo'], mockDeps([], ['D:/proj/my.folder'])),
    { path: 'D:/proj/my.folder', isDir: true },
  );
  assert.equal(await resolveChatFileTarget('src/ghost.ts', ['D:/repo'], mockDeps([])), null);

  const matches = [
    { path: 'a/b/deep/foo.ts', name: 'foo.ts', isDir: false },
    { path: 'other/foo.ts', name: 'foo.ts', isDir: false },
    { path: 'dir/foo.ts', name: 'foo.ts', isDir: true },
  ];
  assert.equal(pickBestWorkspaceMatch('b/deep/foo.ts', matches)?.path, 'a/b/deep/foo.ts');
  assert.equal(pickBestWorkspaceMatch('foo.ts', matches)?.path, 'other/foo.ts');
  assert.equal(pickBestWorkspaceMatch('missing.ts', matches), null);
}
console.log('PASS: 路径规范化、优先级、目录剔除等基础逻辑');

// 2. 真实文件系统端到端测试（临时目录，模拟 monorepo 项目根与实际子包层级差异）
const SKIP = new Set(['node_modules', '.git', 'dist', 'target', 'build']);
async function walkWorkspace(baseDir, currentDir = baseDir, out = []) {
  const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, '/');
    const isDir = entry.isDirectory();
    out.push({ path: rel, name: entry.name, isDir });
    if (isDir) await walkWorkspace(baseDir, full, out);
  }
  return out;
}

const tmpBase = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tb-chat-resolve-'));
const toPosix = p => p.replace(/\\/g, '/');
try {
  const files = [
    'terminal-buddy/src/components/agent-chat/ChatMarkdown.tsx',
    'terminal-buddy/src/components/agent-chat/chatFileOpen.ts',
    'terminal-buddy/package.json',
    'package.json',
    'Dockerfile',
  ];
  for (const rel of files) {
    const full = path.join(tmpBase, rel);
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    await fs.promises.writeFile(full, '// test file content', 'utf8');
  }
  const dottedDir = path.join(tmpBase, 'terminal-buddy/.folder.with.dots');
  const plainDir = path.join(tmpBase, 'terminal-buddy');
  await fs.promises.mkdir(dottedDir, { recursive: true });
  await fs.promises.mkdir(path.join(plainDir, 'empty-dir'), { recursive: true });

  const realDeps = {
    statPath: async p => {
      try {
        const s = await fs.promises.stat(p);
        return { isDir: s.isDirectory() };
      } catch {
        return null;
      }
    },
    searchFiles: async (rootDir, query) => {
      const all = await walkWorkspace(rootDir);
      return all.filter(m => m.name.toLowerCase().includes(query.toLowerCase()));
    },
  };

  // 子包相对路径省略 terminal-buddy 前缀，项目根是 tmpBase：应定位到真实文件
  const r1 = await resolveChatFileTarget('src/components/agent-chat/ChatMarkdown.tsx', [tmpBase], realDeps);
  assert.equal(r1?.path.toLowerCase(), toPosix(path.join(tmpBase, files[0])).toLowerCase());
  assert.equal(r1?.isDir, false);

  // 仅给文件名也能找到真实文件
  const r2 = await resolveChatFileTarget('chatFileOpen.ts', [tmpBase], realDeps);
  assert.equal(r2?.isDir, false);
  assert.ok(r2.path.endsWith('chatFileOpen.ts'));

  // 已知无扩展名文件 Dockerfile
  const r3 = await resolveChatFileTarget('Dockerfile', [tmpBase], realDeps);
  assert.equal(r3?.isDir, false);

  // 文件夹（包括带点的文件夹名 .folder.with.dots）：明确标记 isDir=true，绝不返回 isDir=false 让编辑器打开
  const d1 = await resolveChatFileTarget(plainDir, [tmpBase], realDeps);
  assert.equal(d1?.isDir, true, '绝对目录路径返回 isDir=true');
  const d2 = await resolveChatFileTarget(dottedDir, [tmpBase], realDeps);
  assert.equal(d2?.isDir, true, '带 . 的目录名经磁盘校验返回 isDir=true');

  // 不存在的路径与文件一律返回 null
  assert.equal(await resolveChatFileTarget('D:\\nonexistent-xyz\\ghost.ts', [tmpBase], realDeps), null);
  assert.equal(await resolveChatFileTarget('ghost-file-not-exist.ts', [tmpBase], realDeps), null);

  console.log('PASS: 真实磁盘端到端解析（部分路径定位、目录识别 isDir、不存在返回 null）');

  // 同时用真实仓库根目录 D:\terminal-buddy 做一次自校验（真实仓库 monorepo 结构）
  const repoRoot = path.resolve(root, '..');
  const repoDeps = {
    statPath: realDeps.statPath,
    searchFiles: async (rootDir, query) => (await walkWorkspace(rootDir)).filter(m => m.name.toLowerCase().includes(query.toLowerCase())),
  };
  const selfHit = await resolveChatFileTarget('src/components/agent-chat/chatMarkdownLinks.ts', [repoRoot], repoDeps);
  assert.ok(selfHit && !selfHit.isDir && selfHit.path.endsWith('terminal-buddy/src/components/agent-chat/chatMarkdownLinks.ts'), `真实仓库子包相对路径应解析成功: ${JSON.stringify(selfHit)}`);
  const repoDir = await resolveChatFileTarget(repoRoot, [repoRoot], repoDeps);
  assert.equal(repoDir?.isDir, true, '仓库根目录应识别为目录而非文件');
  console.log('PASS: 对当前真实仓库 monorepo 路径自校验通过');
} finally {
  await fs.promises.rm(tmpBase, { recursive: true, force: true });
}
