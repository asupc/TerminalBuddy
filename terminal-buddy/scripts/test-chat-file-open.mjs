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

const { buildDirectCandidates, normalizeFsPath, pickBestWorkspaceMatch, resolveChatFileTarget } =
  load('src/components/agent-chat/chatFileOpen.ts', {
    '../../services/tauri': { getFileMeta: async () => ({}), searchWorkspaceFiles: async () => [] },
  });

function makeDeps(existingPaths, searchResultsByRoot = {}) {
  const existing = new Set(existingPaths.map(p => normalizeFsPath(p).toLowerCase()));
  const calls = { exists: [], search: [] };
  return {
    calls,
    deps: {
      fileExists: async p => { calls.exists.push(p); return existing.has(p.toLowerCase()); },
      searchFiles: async (dir, query) => {
        calls.search.push({ dir, query });
        const all = searchResultsByRoot[dir.toLowerCase()] || [];
        return all.filter(m => m.name.toLowerCase().includes(query.toLowerCase()));
      },
    },
  };
}

// 路径规范化
assert.equal(normalizeFsPath('D:\\work\\proj\\src\\..\\lib\\a.ts'), 'D:/work/proj/lib/a.ts');
assert.equal(normalizeFsPath('//server/share/a/../b.ts'), '//server/share/b.ts');
assert.deepEqual(buildDirectCandidates('./src/a.ts', ['D:\\repo', 'D:\\repo\\']), ['D:/repo/src/a.ts']);

// 1. workDir 优先于 projectPath，直接命中时不走搜索
{
  const { deps, calls } = makeDeps(['D:/repo/wt/src/a.ts', 'D:/repo/main/src/a.ts']);
  const got = await resolveChatFileTarget('src/a.ts', ['D:/repo/wt', 'D:/repo/main'], deps);
  assert.equal(got, 'D:/repo/wt/src/a.ts');
  assert.equal(calls.search.length, 0);
}

// 2. 子包相对路径缺前缀：D:/repo 根下实际是 terminal-buddy/src/...，通过工作区搜索补全
{
  const rel = 'terminal-buddy/src/components/agent-chat/ChatMarkdown.tsx';
  const full = `D:/repo/${rel}`;
  const { deps } = makeDeps([full], {
    'd:/repo': [
      { path: rel, name: 'ChatMarkdown.tsx', isDir: false },
      { path: 'docs/ChatMarkdown.tsx', name: 'ChatMarkdown.tsx', isDir: false },
    ],
  });
  const got = await resolveChatFileTarget('src/components/agent-chat/ChatMarkdown.tsx', ['D:/repo'], deps);
  assert.equal(got, full, '省略子包前缀的路径应定位到真实文件');
}

// 3. 仅给文件名 / 短后缀，挑尾部公共目录段最多、路径最短的非目录匹配
{
  const matches = [
    { path: 'a/b/deep/foo.ts', name: 'foo.ts', isDir: false },
    { path: 'other/foo.ts', name: 'foo.ts', isDir: false },
    { path: 'node_modules/foo.ts', name: 'foo.ts', isDir: false },
    { path: 'dir/foo.ts', name: 'foo.ts', isDir: true },
  ];
  assert.equal(pickBestWorkspaceMatch('b/deep/foo.ts', matches)?.path, 'a/b/deep/foo.ts');
  assert.equal(pickBestWorkspaceMatch('foo.ts', matches)?.path, 'other/foo.ts');
  assert.equal(pickBestWorkspaceMatch('missing.ts', matches), null);
}

// 4. 绝对路径根写错（如旧 worktree 路径），至少 2 段尾部匹配才允许兜底
{
  const existing = ['D:/repo/terminal-buddy/src/services/tauri/fs.ts'];
  const { deps } = makeDeps(existing, {
    'd:/repo': [{ path: 'terminal-buddy/src/services/tauri/fs.ts', name: 'fs.ts', isDir: false }],
  });
  const got = await resolveChatFileTarget('C:\\old\\terminal-buddy\\src\\services\\tauri\\fs.ts', ['D:/repo'], deps);
  assert.equal(got, existing[0]);
}

// 5. 不存在的文件返回 null（绝不把不存在路径丢给内置编辑器）
{
  const { deps } = makeDeps([], { 'd:/repo': [{ path: 'src/real.ts', name: 'real.ts', isDir: false }] });
  assert.equal(await resolveChatFileTarget('src/ghost.ts', ['D:/repo'], deps), null);
  assert.equal(await resolveChatFileTarget('no-dir-relative.ts', [], deps), null);
}

console.log('ALL CHAT FILE OPEN RESOLVER CHECKS PASSED!');
