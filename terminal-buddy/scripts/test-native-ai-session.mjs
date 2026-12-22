import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function load(source, mocks = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    assert(name in mocks, `Unexpected import: ${name}`);
    return mocks[name];
  }, module, module.exports);
  return module.exports;
}
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const calls = [];
const bridge = load(read('src/services/tauri/aiChat.ts'), {
  './../remoteWorkspace/core': { invoke: async (command, args) => { calls.push({ command, args }); } },
});
for (const provider of ['claude', 'codex', 'antigravity']) {
  const id = `session-${provider}`;
  const input = { provider, providerId: `default:${provider}`, projectPath: 'C:/native test', model: null };
  const message = { text: 'literal "quoted" text; not a shell command', requestId: 'request', steer: true,
    images: [{ name: 'test.png', mediaType: 'image/png', base64: 'test-image' }] };
  const answer = { approvalId: 'a', decision: 'accept', answers: { q: { answers: ['yes'] } } };
  const cases = [
    ['aiSessionCreate', [input], 'ai_session_create', { input }],
    ['aiSessionSend', [id, message], 'ai_session_send', { id, input: message }],
    ['aiSessionWarmup', [id], 'ai_session_warmup', { id }],
    ['aiSessionGet', [id], 'ai_session_get', { id }],
    ['aiSessionStop', [id], 'ai_session_stop', { id }],
    ['aiSessionForceStop', [id], 'ai_session_force_stop', { id }],
    ['aiSessionSwitchModel', [id, input.providerId, 'm2'], 'ai_session_switch_model', { id, providerId: input.providerId, model: 'm2' }],
    ['aiSessionSetConfigOption', [id, 'mode', 'plan'], 'ai_session_set_config_option', { id, configId: 'mode', value: 'plan' }],
    ['aiSessionSetPlanMode', [id, true], 'ai_session_set_plan_mode', { id, enabled: true }],
    ['aiSessionCommand', [id, 'clear'], 'ai_session_command', { id, command: 'clear' }],
    ['aiSessionPendingUpdate', [id, 'request', 'edited'], 'ai_session_pending_update', { id, requestId: 'request', text: 'edited' }],
    ['aiSessionPendingDelete', [id, 'request'], 'ai_session_pending_delete', { id, requestId: 'request' }],
    ['aiSessionFlush', [id], 'ai_session_flush', { id, requestId: null }],
    ['aiSessionFlush', [id, 'request'], 'ai_session_flush', { id, requestId: 'request' }],
    ['aiSessionFlushAll', [id], 'ai_session_flush_all', { id }],
    ['aiSessionAnswer', [id, answer], 'ai_session_answer', { id, input: answer }],
    ['aiSessionFork', [id, 'message'], 'ai_session_fork', { id, upToMessageId: 'message' }],
    ['aiSessionRewind', [id, 'message'], 'ai_session_rewind', { id, messageId: 'message', revertFiles: false }],
    ['aiSessionRewind', [id, 'message', true], 'ai_session_rewind', { id, messageId: 'message', revertFiles: true }],
    ['aiSessionHistory', [provider], 'ai_session_history', { agent: provider, includeArchived: false, projectDir: null }],
    ['aiSessionResumeHistory', [provider, 'history'], 'ai_session_resume_history', { agent: provider, sessionId: 'history', providerId: null, model: null, reasoningEffort: null }],
    ['aiSessionDelete', [id], 'ai_session_delete', { id }],
  ];
  for (const [name, args, command, expected] of cases) {
    const count = calls.length;
    await bridge[name](...args);
    assert.equal(calls.length, count + 1);
    assert.deepEqual(calls.at(-1), { command, args: expected });
  }
}

// Test the actual private merge function through the TS AST, without duplicating it or mocking React.
const source = read('src/components/agent-chat/NativeChatPage.tsx');
const ast = ts.createSourceFile('NativeChatPage.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const selected = ast.statements.filter(statement =>
  (ts.isFunctionDeclaration(statement) && statement.name?.text === 'mergeSession') ||
  (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(declaration =>
    ts.isIdentifier(declaration.name) && declaration.name.text === 'MERGE_TAIL_SCAN')));
assert.equal(selected.length, 2, 'Merge function and tail constant must be tested from source');
const { mergeSession } = load(selected.map(statement => statement.getText(ast)).join('\n') + '\nexports.mergeSession = mergeSession;');
for (const provider of ['claude', 'codex', 'antigravity']) {
  const message = (id, text = id) => ({ id, role: 'assistant', text, createdAt: 1 });
  const session = { id: provider, provider, revision: 10, status: 'running', messages: Array.from({ length: 16 }, (_, i) => message(`m${i}`)) };
  const frame = { type: 'update', session: { ...session, revision: 11, status: 'idle', messages: [] },
    messages: [message('m0', 'old item updated'), message('m15', 'tail updated'), message('m16', 'new'), message('m16', 'new final')] };
  const merged = mergeSession(session, frame);
  assert.equal(merged.messages.length, 17);
  assert.equal(merged.messages[0].text, 'old item updated');
  assert.equal(merged.messages[15].text, 'tail updated');
  assert.equal(merged.messages[16].text, 'new final');
  assert.equal(merged.status, 'idle');
  assert.equal(session.messages.length, 16, 'Previous snapshot must not be mutated');
  assert.equal(session.messages[0].text, 'm0');
  assert.strictEqual(mergeSession(merged, { ...frame, session: { ...frame.session, revision: 9 } }), merged, 'Old frames cannot overwrite a fresh snapshot');
  assert.deepEqual(mergeSession(merged, frame).messages, merged.messages, 'Replayed deltas must be idempotent');
  const metadataOnly = mergeSession(merged, { ...frame, session: { ...frame.session, revision: 12 }, messages: [] });
  assert.deepEqual(metadataOnly.messages, merged.messages, 'Metadata updates must not erase body');
  const cold = mergeSession(null, frame);
  assert.deepEqual(cold.messages, frame.messages);
  assert.notStrictEqual(cold.messages, frame.messages);
}
console.log('PASS: native bridges for all 3 agents; streaming merge, revisions, replay and body preservation');

// Rewind/resume can remove old messages without a running -> idle transition.
for (const provider of ['claude', 'codex', 'antigravity']) {
  const previous = { id: provider, provider, revision: 20, status: 'idle', messages: [
    { id: 'keep', role: 'user', text: 'keep' }, { id: 'removed', role: 'assistant', text: 'obsolete' },
  ] };
  const frame = { type: 'update', session: { ...previous, revision: 21, messages: [] },
    messages: [{ id: 'rewind', role: 'system', text: 'rewound' }], removedMessageIds: ['removed'] };
  const updated = mergeSession(previous, frame);
  assert.deepEqual(updated.messages.map(message => message.id), ['keep', 'rewind'], 'Remote rewind must remove obsolete content');
  assert.deepEqual(previous.messages.map(message => message.id), ['keep', 'removed']);
  assert.deepEqual(mergeSession(updated, frame).messages, updated.messages, 'Removal replay is idempotent');
  const old = { ...frame, session: { ...frame.session, revision: 19 }, removedMessageIds: ['keep'] };
  assert.strictEqual(mergeSession(updated, old), updated, 'Stale removal must not erase new content');
}
console.log('PASS: remote rewind deletions, replay, old frames and previous-snapshot isolation');
