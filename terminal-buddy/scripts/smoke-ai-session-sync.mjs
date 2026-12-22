// No model/CLI calls: exercise two-client WS synchronization using local session operations.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const option = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const base = new URL(option('--url') ?? 'http://127.0.0.1:19610');
assert(base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname) && base.port !== '9600', 'Use a local isolated server');
const workspace = await fs.realpath(option('--workspace'));
const password = (await fs.readFile(option('--password-file'), 'utf8')).trimEnd();
let token;
let id;
let socket;
const frames = [];
async function api(route, method = 'GET', body) {
  const response = await fetch(new URL(route, base), { method, signal: AbortSignal.timeout(15_000),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${route}: HTTP ${response.status}`);
  return response.json();
}
async function waitFor(check, label) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`${label}: timed out`);
}
try {
  token = (await api('/api/auth/login', 'POST', { username: option('--username') ?? 'native-test', password })).token;
  assert.equal((await api('/api/runtime')).mode, 'server');
  const created = await api('/api/ai/sessions', 'POST', { provider: 'codex', providerId: 'default:codex', projectPath: workspace });
  id = created.id;
  const route = `/api/ai/sessions/${id}`;
  const ws = new URL(`/ws/ai/${id}`, base); ws.protocol = 'ws:'; ws.searchParams.set('token', token);
  socket = new WebSocket(ws);
  socket.addEventListener('error', () => {});
  socket.addEventListener('message', event => frames.push(JSON.parse(event.data)));
  await waitFor(() => frames.find(frame => frame.type === 'session'), 'WS snapshot');
  const first = await api(`${route}/plan-mode`, 'POST', { enabled: true });
  const second = await api(`${route}/plan-mode`, 'POST', { enabled: false });
  assert.equal(second.messages.length, first.messages.length + 1);
  const removedId = second.messages.at(-1).id;
  await waitFor(() => frames.some(frame => frame.session.revision >= second.revision), 'WS plan delta');
  const rewound = await api(`${route}/rewind`, 'POST', { messageId: removedId, revertFiles: false });
  const delta = await waitFor(() => frames.find(frame => frame.type === 'update' && frame.session.revision >= rewound.revision), 'WS rewind delta');
  assert(delta.removedMessageIds?.includes(removedId), 'Remote rewind must explicitly remove the obsolete message in the WS delta');
  const messages = new Map();
  for (const frame of frames) {
    if (frame.type === 'session') { messages.clear(); for (const message of frame.session.messages) messages.set(message.id, message); }
    if (frame.type === 'update') {
      for (const id of frame.removedMessageIds ?? []) messages.delete(id);
      for (const message of frame.messages) messages.set(message.id, message);
    }
  }
  const full = await api(route);
  assert.deepEqual([...messages.keys()], full.messages.map(message => message.id), 'Passive client must match the authoritative transcript without reconnecting');
  assert(!messages.has(removedId));
  console.log('PASS: real HTTP/WS remote rewind; passive client matches full snapshot; no CLI/model calls');
} finally {
  socket?.close();
  if (id) await api(`/api/ai/sessions/${id}`, 'DELETE');
}
