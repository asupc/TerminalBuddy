import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { outputText } = ts.transpileModule(readFileSync(
  new URL('../src/components/terminal/TuiMessageNavigator.tsx', import.meta.url), 'utf8',
), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } });

// Minimal hook harness: verify the navigator's data flow without a Tauri window.
const slots = [];
let cursor = 0;
let effects = [];
const hook = (init) => {
  const i = cursor++;
  if (!(i in slots)) slots[i] = init();
  return i;
};
const jsx = (type, props) => ({ type, props });
const timeouts = [];
const timers = {
  setInterval: () => 1, clearInterval() {},
  setTimeout(fn, delay) { timeouts.push({ fn, delay }); return timeouts.length; }, clearTimeout() {},
};
const rail = Symbol('rail');
let reads = 0;
const props = { terminalId: 'new-terminal', isActive: true, visible: true, enabled: true, activityTick: 1 };
const state = { agentSessionBindings: {}, claudeSessionIds: {}, terminalActivities: {} };
const missingHistory = () => { throw new Error('No history call should be needed without a binding'); };
const mocks = {
  react: {
    useState(init) {
      const i = hook(() => init);
      return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useRef(init) { return slots[hook(() => ({ current: init }))]; },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useEffect: (fn) => effects.push(fn),
  },
  'react/jsx-runtime': { jsx, jsxs: jsx },
  '../agent-chat/ChatNodeRail': { ChatNodeRail: rail },
  '../../stores/appStore': { useAppStore: (select) => select(state) },
  '../../services/tauri/agentRelay': {
    async terminalAgentMessages(id) {
      assert.equal(id, props.terminalId);
      if (++reads === 1) throw new Error('Transcript not yet created');
      return {
        session: { provider: 'codex', sessionId: 'session-1', mirror: { available: true } },
        messages: [{ seq: 2, role: 'user', text: '第一条消息' }],
      };
    },
  },
  '../../services/tauri/claudeHistory': { getClaudeReplay: missingHistory },
  '../../services/tauri/codexHistory': { getCodexReplay: missingHistory },
  '../../services/tauri/antigravityHistory': { getAntigravityReplay: missingHistory },
  './TuiMessageNavigator.css': {},
};
const exports = {};
new Function('require', 'exports', 'window', outputText)((name) => mocks[name], exports, timers);
const render = () => {
  cursor = 0;
  effects = [];
  return exports.TuiMessageNavigator(props);
};
const settle = () => new Promise((resolve) => setImmediate(resolve));
assert.equal(render(), null);
const cleanups = effects.map((effect) => effect());
try {
  await settle();
  assert.equal(reads, 1);
  timeouts.find(({ delay }) => delay === 500).fn();
  await settle();
  const nodeRail = render().props.children[0];
  assert.equal(nodeRail.type, rail);
  assert.equal(nodeRail.props.nodes[0].userText, '第一条消息');
  assert.equal(nodeRail.props.activeId, 'codex:session-1:2');
} finally {
  cleanups.forEach((cleanup) => cleanup?.());
}
console.log('PASS: The first user message appears after transcript retry without a frontend session binding.');
