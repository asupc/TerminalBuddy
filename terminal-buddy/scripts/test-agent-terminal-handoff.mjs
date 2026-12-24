import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, mocks = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: file,
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.startsWith('.')) throw new Error('Missing mock: ' + name);
    return require(name);
  }, module, module.exports);
  return module.exports;
}

const claudeLaunch = load('src/utils/claudeLaunch.ts');
const codexLaunch = load('src/utils/codexLaunch.ts', { './claudeLaunch': claudeLaunch });
const toastMessages = [];
const state = { projects: [], profiles: [], showToast: (msg, kind) => toastMessages.push([msg, kind]) };
const useAppStore = { getState: () => state };

function harness(session) {
  const calls = { claude: [], codex: [], antigravity: [], blankLaunch: 0, stop: 0, get: 0 };
  const tauri = {
    aiSessionGet: async () => { calls.get += 1; return session; },
    aiSessionResumeHistory: async () => { throw new Error('unexpected resumeHistory'); },
    aiSessionStop: async () => { calls.stop += 1; },
    buildClaudeRefCommand: (providerId, modelId, source) => {
      const args = typeof source === 'string' ? source : 'claude';
      return `__TB_CLAUDE_REF__:${providerId}:${modelId} ${args}`.trim();
    },
  };
  const agentTabTerminalLaunch = load('src/utils/agentTabTerminalLaunch.ts', {
    '../services/tauri': { ...tauri, buildClaudeRefCommand: tauri.buildClaudeRefCommand },
    './codexLaunch': codexLaunch,
    './agentCommands': { currentClaudeCommand: () => 'claude', currentCodexCommand: () => 'codex', currentAntigravityCommand: () => 'agy' },
    './claudeLaunch': claudeLaunch,
    './openTerminalInDir': { openTerminalInDir: async () => { calls.blankLaunch += 1; } },
    './projectPath': { projectForDirectory: () => undefined },
    '../stores/appStore': { useAppStore },
  });
  // blankLaunch 分支使用 launchTerminalFromAgentTab 内部逻辑（openTerminalInDir 由上面 mock 计数）。
  const handoff = load('src/utils/agentTerminalHandoff.ts', {
    '../services/tauri': tauri,
    '../stores/appStore': { useAppStore },
    '../components/claude-history/resumeClaudeSession': { resumeClaudeSession: async (...args) => calls.claude.push(args) },
    '../components/claude-history/resumeCodexSession': { resumeCodexSession: async (...args) => calls.codex.push(args) },
    '../components/claude-history/resumeAntigravitySession': { resumeAntigravitySession: async (...args) => calls.antigravity.push(args) },
    './agentTabTerminalLaunch': agentTabTerminalLaunch,
  });
  return { handoff, calls };
}

const baseSession = {
  id: 's1', title: '测试会话', status: 'idle', projectPath: 'D:\\proj',
  threadId: '11111111-2222-3333-4444-555555555555', model: 'claude-test-1',
};

// 1. Claude 目录 ID `llm:<id>`：剥前缀后传给终端引用，解析回读主键与模型一致。
{
  const { handoff, calls } = harness({ ...baseSession, provider: 'claude', providerId: 'llm:prov-abc' });
  const tab = { key: 'native:s1', shape: 'native', sessionId: 's1', provider: 'claude', title: '测试会话', projectPath: 'D:\\proj' };
  await handoff.handoffNativeSessionToTerminal(tab);
  assert.equal(calls.claude.length, 1);
  const [target, vendorRef, opts] = calls.claude[0];
  assert.equal(target.sessionId, baseSession.threadId);
  assert.deepEqual(vendorRef, { providerId: 'prov-abc', modelId: 'claude-test-1' });
  assert.deepEqual(opts, { forceNew: true });
  const parsed = claudeLaunch.parseClaudeRef(`__TB_CLAUDE_REF__:${vendorRef.providerId}:${vendorRef.modelId}`);
  assert.deepEqual(parsed, { providerId: 'prov-abc', modelId: 'claude-test-1' });
}

// 2. Claude 旧 Docker 目录 `claude:` 与 `default:claude`：无法映射终端引用，退回基础命令而非误传。
for (const providerId of ['claude:legacy-1', 'default:claude', undefined]) {
  const { handoff, calls } = harness({ ...baseSession, provider: 'claude', providerId });
  await handoff.handoffNativeSessionToTerminal({ key: 'native:s1', sessionId: 's1', provider: 'claude', title: 't', projectPath: 'D:\\proj' });
  assert.equal(calls.claude.length, 1);
  assert.equal(calls.claude[0][1], undefined, `providerId=${providerId} 不应生成 vendorRef`);
}

// 3. Codex 目录 ID `codex:<id>`：剥前缀并保留推理档位。
{
  const { handoff, calls } = harness({
    ...baseSession, provider: 'codex', providerId: 'codex:cp-9', model: 'gpt-5.2', reasoningEffort: 'high',
  });
  await handoff.handoffNativeSessionToTerminal({ key: 'native:s1', sessionId: 's1', provider: 'codex', title: 't', projectPath: 'D:\\proj' });
  assert.equal(calls.codex.length, 1);
  assert.deepEqual(calls.codex[0][1], { providerId: 'cp-9', modelId: 'gpt-5.2', reasoningEffort: 'high' });
  const command = codexLaunch.buildCodexResumeCommand(baseSession.threadId, undefined, calls.codex[0][1]);
  assert.deepEqual(codexLaunch.parseCodexRef(command), calls.codex[0][1]);
}

// 4. Antigravity：账号目录 ID 剥前缀；default 账号显式传 null（系统默认账号）。
for (const [providerId, expectedAccount] of [['antigravity:acc-7', 'acc-7'], ['default:antigravity', null]]) {
  const { handoff, calls } = harness({
    ...baseSession, provider: 'antigravity', providerId, model: '',
  });
  await handoff.handoffNativeSessionToTerminal({ key: 'native:s1', sessionId: 's1', provider: 'antigravity', title: 't', projectPath: 'D:\\proj' });
  assert.equal(calls.antigravity.length, 1);
  assert.deepEqual(calls.antigravity[0][1], { accountId: expectedAccount });
}

// 5. 尚未产生 CLI 线程且正在运行：停止原生回合后回退「以此配置新建终端」。
{
  const session = { ...baseSession, threadId: undefined, status: 'running', provider: 'claude', providerId: 'llm:prov-abc' };
  const { handoff, calls } = harness(session);
  await handoff.handoffNativeSessionToTerminal({ key: 'native:s1', sessionId: 's1', provider: 'claude', title: 't', projectPath: 'D:\\proj' });
  assert.equal(calls.stop, 1);
  assert.equal(calls.blankLaunch, 1);
  assert.equal(calls.claude.length, 0);
}

console.log('test-agent-terminal-handoff.mjs: OK');
