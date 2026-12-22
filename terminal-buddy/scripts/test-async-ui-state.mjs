import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
function callbackFrom(file, name, context) {
  const source = read(file);
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  const helpers = [];
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      assert(ts.isCallExpression(node.initializer), `${name} must remain a callback`);
      callback = node.initializer.arguments[0].getText(ast);
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'adoptSessionSnapshot') helpers.push(node.getText(ast));
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert(callback, `Missing callback ${name}`);
  const { outputText } = ts.transpileModule(helpers.join('\n') + `\nreturn (${callback});`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  return new Function(...Object.keys(context), outputText)(...Object.values(context));
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
let failures = 0;
async function test(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failures++; console.error(`FAIL ${name}: ${error.message}`); }
}

for (const [callback, args] of [
  ['togglePlanMode', []], ['setConfigOption', ['model', 'new-model']],
  ['runSessionCommand', ['compact']], ['handleRewind', [{ id: 'm1', text: 'prompt' }]],
  ['switchModel', ['provider', 'model']],
]) {
  await test(`late ${callback} response does not overwrite a newer streaming frame`, async () => {
    const response = deferred();
    let state = { id: 's', revision: 10, messages: [], status: 'running' };
    const context = {
      session: state, tab: { sessionId: 's' }, busy: false,
      setSession: value => { state = typeof value === 'function' ? value(state) : value; },
      stripAnswered: value => value, setError: () => {}, setEditingMessage: () => {},
      previousComposerRef: { current: null }, restoreMessageToComposer: async () => {},
      window: { confirm: () => true }, useAppStore: { getState: () => ({ showToast: () => {} }) },
      aiSessionSetPlanMode: () => response.promise, aiSessionSetConfigOption: () => response.promise,
      aiSessionCommand: () => response.promise, aiSessionRewind: () => response.promise,
      aiSessionSwitchModel: () => response.promise,
    };
    const action = callbackFrom('src/components/agent-chat/NativeChatPage.tsx', callback, context);
    const pending = action(...args);
    state = { ...state, revision: 12, messages: [{ id: 'new', role: 'assistant', text: 'new output' }] };
    response.resolve({ ...state, revision: 11, messages: [] });
    await pending;
    assert.equal(state.revision, 12);
    assert.equal(state.messages[0]?.text, 'new output');
  });
}

function editorFixture(readPromise) {
  const state = { content: 'old content', value: 'old content', error: null, conflict: false, dirty: false };
  const isDirtyRef = { current: false };
  const contentRef = { current: state.content };
  const model = { getValue: () => state.value, setValue: value => { state.value = value; } };
  const context = {
    filePath: '/workspace/file.txt', filePathRef: { current: '/workspace/file.txt' },
    loadSeqRef: { current: 0 }, isDirtyRef, contentRef,
    editorRef: { current: { getModel: () => model, getValue: () => state.value, saveViewState: () => null } },
    diskMetaRef: { current: { lastModified: 1, size: 11 } }, lastLoadedContentRef: { current: 'old content' },
    getFileMeta: async () => ({ lastModified: 2, size: 12 }), readFileContent: () => readPromise,
    setContent: value => { state.content = value; }, setError: value => { state.error = value; },
    setConflictNotice: value => { state.conflict = value; }, setDiffDiskContent: () => {},
    notifiedModTimeRef: { current: 0 }, isInternalUpdateRef: { current: false },
    diffDiskContentRef: { current: null }, showAlert: async () => {},
  };
  return { state, context, edit: () => { state.value = 'unsaved user input'; state.content = state.value; contentRef.current = state.value; isDirtyRef.current = true; } };
}
await test('background file reload preserves edits made while reading the disk', async () => {
  const read = deferred();
  const f = editorFixture(read.promise);
  const load = callbackFrom('src/components/text-editor/TextEditor.tsx', 'loadFileContent', f.context);
  const pending = load(true, true);
  await Promise.resolve();
  f.edit();
  read.resolve('external disk content');
  await pending;
  assert.equal(f.state.value, 'unsaved user input');
  assert.equal(f.state.content, 'unsaved user input');
  assert.equal(f.context.lastLoadedContentRef.current, 'old content');
  assert.equal(f.state.conflict, true);
});
await test('background file read failure does not blank an edited document', async () => {
  const read = deferred();
  const f = editorFixture(read.promise);
  const load = callbackFrom('src/components/text-editor/TextEditor.tsx', 'loadFileContent', f.context);
  const pending = load(true, true);
  await Promise.resolve();
  f.edit();
  read.reject(new Error('file temporarily unavailable'));
  await pending;
  assert.equal(f.state.content, 'unsaved user input');
  assert.equal(f.state.error, null);
});
await test('failed discard must not mark unsaved content as clean', async () => {
  let dirty = true;
  const discard = callbackFrom('src/components/text-editor/TextEditor.tsx', 'handleDiscard', {
    loadFileContent: async () => false, reportDirty: value => { dirty = value; },
  });
  await discard();
  assert.equal(dirty, true);
});
await test('clean background reload still adopts disk content and metadata', async () => {
  const f = editorFixture(Promise.resolve('external disk content'));
  const load = callbackFrom('src/components/text-editor/TextEditor.tsx', 'loadFileContent', f.context);
  assert.equal(await load(true, true), true);
  assert.equal(f.state.value, 'external disk content');
  assert.equal(f.state.content, 'external disk content');
  assert.equal(f.context.diskMetaRef.current.lastModified, 2);
});
await test('explicit discard still replaces unsaved content after a successful read', async () => {
  const f = editorFixture(Promise.resolve('external disk content'));
  f.edit();
  const load = callbackFrom('src/components/text-editor/TextEditor.tsx', 'loadFileContent', f.context);
  assert.equal(await load(true), true);
  assert.equal(f.state.value, 'external disk content');
});
await test('failed explicit discard keeps the current document available', async () => {
  const read = deferred();
  const f = editorFixture(read.promise);
  f.edit();
  const load = callbackFrom('src/components/text-editor/TextEditor.tsx', 'loadFileContent', f.context);
  const pending = load(true);
  read.reject(new Error('file unavailable'));
  assert.equal(await pending, false);
  assert.equal(f.state.content, 'unsaved user input');
  assert.equal(f.state.error, null);
});
await test('file change during a read rejects the previous file snapshot', async () => {
  const read = deferred();
  const f = editorFixture(read.promise);
  const load = callbackFrom('src/components/text-editor/TextEditor.tsx', 'loadFileContent', f.context);
  const pending = load(true);
  await Promise.resolve();
  f.context.filePathRef.current = '/workspace/different.txt';
  read.resolve('old file content');
  assert.equal(await pending, false);
  assert.equal(f.state.content, 'old content');
});
await test('disk polling opts into edit-preserving reloads', async () => {
  const f = editorFixture(Promise.resolve('disk'));
  const calls = [];
  const check = callbackFrom('src/components/text-editor/TextEditor.tsx', 'checkDiskChange', {
    ...f.context, loadFileContent: async (...args) => { calls.push(args); },
  });
  await check();
  assert.deepEqual(calls, [[true, true]]);
});
if (failures) process.exitCode = 1;
