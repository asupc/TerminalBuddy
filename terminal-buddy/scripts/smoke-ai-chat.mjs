// Opt-in live native-session checks. Only sessions created here are modified/deleted.
// Uses configured CLI accounts and may consume model quota; never prints credentials.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const option = name => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};
assert(process.argv.includes('--allow-live'), 'Pass --allow-live to explicitly allow real CLI/model calls');
const base = new URL(option('--url') ?? 'http://127.0.0.1:19610');
assert(['127.0.0.1', 'localhost'].includes(base.hostname), 'Only a local isolated server is allowed');
assert.notEqual(base.port, '9600', 'Do not run against the normal desktop/server port');
assert.equal(base.protocol, 'http:');
const workspace = await fs.realpath(option('--workspace'));
const dataDir = await fs.realpath(option('--data-dir'));
const username = option('--username') ?? 'native-test';
const password = (await fs.readFile(option('--password-file'), 'utf8')).trimEnd();
const timeoutMs = Number(option('--timeout-ms') ?? 120_000);
assert(Number.isFinite(timeoutMs) && timeoutMs > 0, 'Invalid timeout');
const providers = (option('--agents') ?? 'claude,codex,antigravity').split(',');
assert(providers.length && providers.every(agent => ['claude', 'codex', 'antigravity'].includes(agent)));
let token;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const samePath = value => {
  const resolved = path.resolve(value.replace(/^\\\\\?\\/, ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

async function request(route, { method = 'GET', body, auth = true } = {}) {
  const response = await fetch(new URL(route, base), {
    method, signal: AbortSignal.timeout(30_000),
    headers: { ...(auth && token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let value;
  try { value = text ? JSON.parse(text) : null; } catch { value = null; }
  return { status: response.status, ok: response.ok, value };
}
async function api(route, options) {
  const response = await request(route, options);
  assert(response.ok, `${options?.method ?? 'GET'} ${route}: HTTP ${response.status}`);
  return response.value;
}
async function invoke(command, args) {
  let value = await api(`/api/desktop/invoke/${command}`, { method: 'POST', body: args });
  if (value && typeof value === 'object' && '$jobId' in value) {
    const jobId = value.$jobId;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      value = await api(`/api/desktop/jobs/${jobId}`);
      if (value.status === 'done') return value.value;
      assert.notEqual(value.status, 'failed', `${command} failed`);
      await delay(100);
    }
    throw new Error(`${command} timed out`);
  }
  return value;
}
function connect(id) {
  const url = new URL(`/ws/ai/${id}`, base);
  url.protocol = 'ws:'; url.searchParams.set('token', token);
  const socket = new WebSocket(url);
  const frames = [];
  let error = false;
  socket.addEventListener('error', () => { error = true; });
  socket.addEventListener('message', event => {
    try { frames.push(JSON.parse(event.data)); } catch { error = true; }
  });
  return { socket, frames, failed: () => error };
}
async function waitFor(check, label, limit = timeoutMs) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`${label}: timed out after ${limit} ms`);
}

assert.equal((await request('/api/ai/catalog', { auth: false })).status, 401);
const login = await api('/api/auth/login', { method: 'POST', auth: false, body: { username, password } });
token = login.token;
assert(token, 'Missing login token');
assert.equal((await api('/api/runtime')).mode, 'server');
const projects = await invoke('get_projects', {});
assert(projects.some(project => samePath(project.path) === samePath(workspace)), 'Workspace must be registered');
const catalog = await api('/api/ai/catalog');
for (const provider of providers) {
  assert(catalog.providers.some(item => item.agent === provider), `Missing catalog: ${provider}`);
}

const results = await Promise.all(providers.map(async provider => {
  const started = Date.now();
  const checks = [];
  let id;
  const connections = [];
  let phase = 'create';
  let failure;
  const marker = `NATIVE_${randomUUID().replaceAll('-', '')}`;
  try {
    const session = await api('/api/ai/sessions', { method: 'POST', body: {
      provider, providerId: `default:${provider}`, projectPath: workspace,
    } });
    id = session.id;
    const route = `/api/ai/sessions/${id}`;
    assert.equal(session.status, 'idle');
    assert.equal(session.provider, provider);
    checks.push('create/catalog');
    let live = connect(id); connections.push(live);
    await waitFor(() => live.frames.find(frame => frame.type === 'session'), 'initial WS snapshot', 15_000);
    assert.equal(live.frames[0].session.id, id);
    phase = 'prewarm';
    await invoke('ai_session_warmup', { id });
    await delay(600);
    checks.push('prewarm/WS snapshot');

    async function round(text, name, compact = false, disconnect = false) {
      phase = name;
      const requestId = randomUUID();
      const response = await api(`${route}/messages${compact ? '?compact=true' : ''}`, {
        method: 'POST', body: { text, requestId },
      });
      assert.equal(response.requestId, requestId);
      if (compact) assert.equal(response.messages.length, 0);
      await api(`${route}/messages`, { method: 'POST', body: { text, requestId } });
      if (disconnect) live.socket.close();
      const completed = await waitFor(async () => {
        const current = await api(route);
        if (['error', 'interrupted', 'forceStopped'].includes(current.status)) {
          // Error is returned by our local service; redact credential-like fragments defensively.
          const detail = String(current.error ?? '').replace(/(?:sk-[\w-]+|Bearer\s+[^\s]+|(?:api[_-]?key|token|password)[=:]\s*[^\s,;]+)/gi, '[redacted]').slice(0, 500);
          throw new Error(`${name}: ${current.status}: ${detail}`);
        }
        assert.notEqual(current.status, 'approval', `${name}: unexpected tool permission request`);
        return current.status === 'idle' && !(current.pendingInputs ?? []).length ? current : null;
      }, name);
      assert.equal(completed.messages.filter(message => message.id === requestId).length, 1, 'Request must be idempotent');
      const index = completed.messages.findIndex(message => message.id === requestId);
      const reply = completed.messages.slice(index + 1).filter(message => message.role === 'assistant').map(message => message.text).join('\n');
      assert(reply.includes(marker), `${name}: reply did not preserve the context marker`);
      assert.equal(await api(`${route}?afterRevision=${completed.revision}`), null);
      checks.push(name);
      return completed;
    }

    const first = await round(`Remember this marker for later: ${marker}. Reply with only the marker. Do not use any tools, inspect files, or change anything.`, 'prewarmed-first-turn/idempotency/compact', true);
    assert(!('threadId' in first) && !('owner' in first) && !('requestIds' in first), 'Private fields must not leak over HTTP');
    const disk = async () => JSON.parse(await fs.readFile(path.join(dataDir, 'AiSessions', `${id}.json`), 'utf8'));
    const threadId = (await disk()).threadId;
    assert(threadId, 'Completed first turn must persist the native thread id');
    await waitFor(() => live.frames.some(frame => frame.type === 'update' && frame.session.revision >= first.revision), 'WS final update', 15_000);
    const updates = live.frames.filter(frame => frame.type === 'update');
    assert(updates.some(frame => frame.messages.some(message => message.role === 'assistant' && message.text.includes(marker))), 'WS must deliver assistant content');
    for (let i = 1; i < updates.length; i++) assert(updates[i].session.revision > updates[i - 1].session.revision);
    checks.push('WS deltas/revisions');

    await round('Reply with only the marker I asked you to remember earlier. Do not use any tools.', 'resident-second-turn/disconnect', false, true);
    live = connect(id); connections.push(live);
    const snapshot = await waitFor(() => live.frames.find(frame => frame.type === 'session'), 'reconnect snapshot', 15_000);
    assert(snapshot.session.messages.some(message => message.role === 'assistant' && message.text.includes(marker)));
    assert.equal((await disk()).threadId, threadId);
    checks.push('WS reconnect/full body');

    phase = 'force-stop';
    const forced = await api(`${route}/force-stop`, { method: 'POST' });
    assert.equal(forced.status, 'forceStopped');
    assert.equal((await disk()).threadId, threadId);
    assert.equal((forced.pendingInputs ?? []).length, 0);
    assert.equal(forced.approvals.length, 0);
    checks.push('force-stop');
    await round('What was the exact marker from earlier? Reply with only that marker. Do not use any tools.', 'new-worker/native-resume');
    assert.equal((await disk()).threadId, threadId);

    phase = 'stop';
    await api(`${route}/messages`, { method: 'POST', body: {
      text: 'Reply OK. Do not use any tools.', requestId: randomUUID(),
    } });
    await api(`${route}/stop`, { method: 'POST' });
    await waitFor(async () => {
      const current = await api(route);
      return ['idle', 'interrupted'].includes(current.status) ? current : null;
    }, 'cooperative stop', 30_000);
    assert.equal((await disk()).threadId, threadId);
    checks.push('cooperative-stop');
    phase = 'delete';
  } catch (error) {
    failure = `${phase}: ${error.message}`;
  } finally {
    for (const live of connections) live.socket.close();
    if (id) {
      try {
        const route = `/api/ai/sessions/${id}`;
        await api(`${route}/force-stop`, { method: 'POST' });
        await api(route, { method: 'DELETE' });
        assert.equal((await request(route)).status, 404);
        checks.push('cleanup/delete/404');
      } catch (error) { failure = [failure, `cleanup: ${error.message}`].filter(Boolean).join('; '); }
    }
  }
  const result = { provider, passed: !failure, elapsedMs: Date.now() - started, checks, ...(failure ? { failure } : {}) };
  console.log(JSON.stringify(result));
  return result;
}));
const report = { date: new Date().toISOString(), workspace, results };
if (option('--report')) await fs.writeFile(option('--report'), JSON.stringify(report, null, 2) + '\n');
if (results.some(result => !result.passed)) process.exitCode = 1;
