import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadTs(relPath) {
  const filename = path.join(root, relPath);
  const source = fs.readFileSync(filename, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(
    (name) => { throw new Error(`Unexpected import ${name}`); },
    module,
    module.exports,
  );
  return module.exports;
}

const ui = loadTs('src/components/agent-chat/orchestrationUi.ts');

// 1. 状态/阶段标签为简体中文
assert.equal(ui.taskStatusLabel('waiting_decision'), '等待人工决策');
assert.equal(ui.taskStatusLabel('awaiting_review'), '待审阅');
assert.equal(ui.taskStatusLabel('changes_requested'), '审阅退回');
assert.equal(ui.gateStatusLabel('open'), '等待决策');
assert.equal(ui.worktreeStageLabel('agent_starting'), 'Agent 启动中');
assert.equal(ui.inboxKindLabel('stage_gate'), '阶段决策');
assert.equal(ui.failureCodeLabel('delivery_missing'), '缺少结构化交付');
assert.equal(ui.decisionLabel('changes_requested'), '要求修改');

// 2. 任务图派生状态与依赖排序：A/B 并行汇合后才轮到 C，D 的 before_start 门开放会等待决策
const orchestration = {
  id: 'orch-1', schemaVersion: 1, owner: 'o', parentSessionId: 'p', projectPath: 'D:/proj', status: 'waiting_human',
  revision: 3, planRevision: 1, createdAt: 1, updatedAt: 2, mainTarget: { agent: 'claude' }, requestedTargets: [],
  tasks: [
    { id: 't-c', key: 'C', title: '汇总', brief: 'b', role: 'design', target: { agent: 'codex' }, targetExplicit: true, dependsOn: ['t-a', 't-b'], reviewRequired: false, gates: [], executionStatus: 'pending', reviewStatus: 'not_required', currentAttemptId: null, attemptIds: [], latestDeliveryId: null, acceptedDeliveryId: null, blockReason: null, reviewSubmitted: false, revision: 1, createdAt: 1, updatedAt: 1 },
    { id: 't-a', key: 'A', title: '调研 A', brief: 'a', role: 'research', target: { agent: 'claude' }, targetExplicit: true, dependsOn: [], reviewRequired: false, gates: [], executionStatus: 'completed', reviewStatus: 'not_required', currentAttemptId: null, attemptIds: [], latestDeliveryId: null, acceptedDeliveryId: null, blockReason: null, reviewSubmitted: false, revision: 1, createdAt: 1, updatedAt: 1 },
    { id: 't-b', key: 'B', title: '调研 B', brief: 'b', role: 'research', target: { agent: 'codex' }, targetExplicit: true, dependsOn: [], reviewRequired: false, gates: [], executionStatus: 'running', reviewStatus: 'not_required', currentAttemptId: 'att-b1', attemptIds: ['att-b1'], latestDeliveryId: null, acceptedDeliveryId: null, blockReason: null, reviewSubmitted: false, revision: 1, createdAt: 1, updatedAt: 1 },
    { id: 't-d', key: 'D', title: '实施', brief: 'd', role: 'implementation', target: { agent: 'claude' }, targetExplicit: true, dependsOn: ['t-c'], reviewRequired: true, gates: [{ gateId: 'g-d', phase: 'before_start', kind: 'plan_approval', prompt: '确认' }], executionStatus: 'pending', reviewStatus: 'pending', currentAttemptId: null, attemptIds: [], latestDeliveryId: null, acceptedDeliveryId: null, blockReason: null, reviewSubmitted: false, revision: 1, createdAt: 1, updatedAt: 1 },
  ],
  attempts: [{ id: 'att-b1', taskId: 't-b', attemptNo: 1, selection: { agent: 'codex' }, isolation: 'shared', status: 'running', startedAt: 1, lateEvents: [] }],
  gates: [{ id: 'g-d', taskId: 't-d', phase: 'before_start', kind: 'plan_approval', prompt: '确认', inputRefs: [], status: 'pending', revision: 0, round: 0 }],
  deliveries: [], reviews: [], worktrees: [], outbox: [], inboxReceipts: [],
};
const ordered = ui.orderTasksByDependencies(orchestration).map(t => t.key);
assert.deepEqual(ordered, ['A', 'B', 'C', 'D'], '依赖拓扑排序');
assert.equal(ui.deriveTaskStatus(orchestration, orchestration.tasks[0]), 'pending', 'C 需等待 B 完成');
assert.equal(ui.deriveTaskStatus(orchestration, orchestration.tasks[2]), 'running');
// A/B 都完成 → C ready
const done = structuredClone(orchestration);
done.tasks[2].executionStatus = 'completed';
assert.equal(ui.deriveTaskStatus(done, done.tasks[0]), 'ready', '汇合任务全部前置完成才就绪');
// C 完成且 D 的门打开 → D waiting_decision（不推进后继）
done.tasks[0].executionStatus = 'completed';
done.gates[0].status = 'open';
assert.equal(ui.deriveTaskStatus(done, done.tasks[3]), 'waiting_decision');
assert.equal(ui.openGatesForTask(done, done.tasks[3]).length, 1);
// D 执行完成但 reviewRequired 未通过 → awaiting_review（执行完成 != 审核通过）
const reviewState = structuredClone(done);
reviewState.gates[0].status = 'approved';
reviewState.tasks[3].executionStatus = 'completed';
reviewState.tasks[3].latestDeliveryId = 'deliv-1';
assert.equal(ui.deriveTaskStatus(reviewState, reviewState.tasks[3]), 'awaiting_review');
reviewState.tasks[3].reviewStatus = 'approved';
assert.equal(ui.deriveTaskStatus(reviewState, reviewState.tasks[3]), 'completed');

// 3. 收件箱投影过滤（项目/状态/类型）与合并去重
const inbox = [
  { id: 'gate:g-1', kind: 'stage_gate', status: 'open', revision: 2, orchestrationId: 'orch-1', taskId: 't-d', gateId: 'g-1', title: '阶段决策：实施', summary: '确认', projectPath: 'D:/proj', updatedAt: 10, deepLink: { sessionId: 'child-1', taskId: 't-d', attemptId: 'att-1', focus: 'gate' } },
  { id: 'task_blocked:t-d:att-1', kind: 'task_blocked', status: 'open', revision: 3, orchestrationId: 'orch-1', taskId: 't-d', attemptId: 'att-1', title: '任务失败：实施', summary: 'agent_error：退出', projectPath: 'D:/proj', updatedAt: 12, deepLink: { sessionId: 'child-1', taskId: 't-d', attemptId: 'att-1', focus: 'attempt' } },
  { id: 'delivery_review:d-1', kind: 'delivery_review', status: 'resolved', revision: 4, orchestrationId: 'orch-1', taskId: 't-d', deliveryId: 'd-1', title: '审阅已通过：实施', summary: '通过', projectPath: 'D:/other', updatedAt: 15, deepLink: { sessionId: 'child-2', taskId: 't-d', focus: 'delivery' }, receipt: { receiptId: 'rcpt-1', itemId: 'delivery_review:d-1', kind: 'delivery_review', orchestrationId: 'orch-1', decision: 'approved', resolvedBy: 'o', client: 'android', resolvedAt: 15 } },
];
assert.equal(ui.filterInboxItems(inbox, { status: 'open' }).length, 2);
assert.equal(ui.filterInboxItems(inbox, { kind: 'stage_gate' }).length, 1);
assert.equal(ui.filterInboxItems(inbox, { projectPath: 'D:\\proj' }).length, 2, '项目路径归一化过滤');
assert.equal(ui.filterInboxItems(inbox, { projectPath: 'D:/proj', status: 'resolved' }).length, 0);
assert.deepEqual(ui.countInboxByKind(inbox), { stage_gate: 1, task_blocked: 1 });
const merged = ui.mergeInboxProjection(
  { revision: 4, items: inbox.slice(0, 2), receipts: [] },
  { revision: 5, items: [{ ...inbox[0], status: 'resolved', updatedAt: 20, receipt: { receiptId: 'rcpt-2', itemId: 'gate:g-1', kind: 'stage_gate', orchestrationId: 'orch-1', decision: 'approved', resolvedBy: 'o', client: 'web', resolvedAt: 20 } }], receipts: [inbox[2].receipt] },
);
assert.equal(merged.items.length, 2, '按条目 id 合并去重');
assert.ok(merged.items.some(i => i.kind === 'task_blocked'));
const mergedGate = merged.items.find(i => i.id === 'gate:g-1');
assert.equal(mergedGate.status, 'resolved', '较新快照覆盖旧状态');
assert.equal(mergedGate.receipt.receiptId, 'rcpt-2');
assert.equal(merged.receipts.length, 1);
assert.equal(merged.revision, 5);

// 4. 阶段决策载荷：幂等 requestId + expectedRevision + 客户端标识
const gate = { id: 'g-1', taskId: 't-d', phase: 'before_start', kind: 'plan_approval', prompt: '确认', inputRefs: [], status: 'open', revision: 3, round: 0 };
const payload = ui.buildGateAnswerInput(gate, 'changes_requested', ' 补充测试 ', ' 新方案 ', 'web');
assert.equal(payload.expectedRevision, 3);
assert.equal(payload.decision, 'changes_requested');
assert.equal(payload.feedback, '补充测试');
assert.equal(payload.modifiedBrief, '新方案');
assert.equal(payload.client, 'web');
assert.ok(payload.requestId.length > 6);
assert.notEqual(ui.buildGateAnswerInput(gate, 'approved').requestId, ui.buildGateAnswerInput(gate, 'approved').requestId, '每次提交生成独立幂等键');

// 5. 深链聚焦通道：同会话消费一次，订阅者可实时收到
const seen = [];
const unsub = ui.subscribeOrchestrationFocus(f => seen.push(f));
ui.requestOrchestrationFocus({ sessionId: 'parent-1', taskId: 't-d', attemptId: 'att-2', focus: 'attempt' });
unsub();
ui.requestOrchestrationFocus({ sessionId: 'parent-2', taskId: 't-x' });
assert.equal(seen.length, 1, '取消订阅后不再收到');
const got = ui.consumeOrchestrationFocus('parent-1');
assert.equal(got.taskId, 't-d');
assert.equal(got.attemptId, 'att-2');
assert.equal(ui.consumeOrchestrationFocus('parent-1'), null, '聚焦目标只消费一次');
assert.equal(ui.consumeOrchestrationFocus('parent-2').taskId, 't-x');

// 6. 精确定位（门/尝试/交付反查任务）与收件箱回执补拉（异端作答/断线补偿）
const withDelivery = structuredClone(orchestration);
withDelivery.deliveries = [{ id: 'deliv-1', taskId: 't-d', attemptId: 'att-b1', round: 1 }];
assert.equal(ui.resolveOrchestrationFocus(withDelivery, { gateId: 'g-d' }).taskId, 't-d', '仅带 gateId 也能定位所属任务');
assert.equal(ui.resolveOrchestrationFocus(withDelivery, { gateId: 'g-d' }).expanded, true);
assert.equal(ui.resolveOrchestrationFocus(withDelivery, { attemptId: 'att-b1' }).taskId, 't-b', '仅带 attemptId 也能定位所属任务');
const byDelivery = ui.resolveOrchestrationFocus(withDelivery, { deliveryId: 'deliv-1', focus: 'delivery' });
assert.equal(byDelivery.taskId, 't-d');
assert.equal(byDelivery.focus, 'delivery');
const direct = ui.resolveOrchestrationFocus(withDelivery, { taskId: 't-c', gateId: 'g-d' });
assert.equal(direct.taskId, 't-c', '显式 taskId 优先于反查');
assert.equal(ui.resolveOrchestrationFocus(withDelivery, null).expanded, false);
assert.equal(ui.resolveOrchestrationFocus(withDelivery, {}).expanded, false);
const gateFocusSeen = [];
const unsubGateFocus = ui.subscribeOrchestrationFocus(f => gateFocusSeen.push(f));
ui.requestOrchestrationFocus({ sessionId: 'parent-gate', taskId: null, gateId: 'g-d', deliveryId: 'deliv-1', focus: 'gate' });
unsubGateFocus();
const gateFocus = ui.consumeOrchestrationFocus('parent-gate');
assert.equal(gateFocus.gateId, 'g-d');
assert.equal(gateFocus.deliveryId, 'deliv-1');
assert.equal(ui.consumeOrchestrationFocus('parent-gate'), null);

// 异端作答回执：本端仍显示 open，另一端已处理并返回 resolved + 回执；断线重连合并后不得回退为 open。
const localOpen = {
  revision: 10,
  items: [{ ...inbox[0] }],
  receipts: [],
};
const remoteResolved = {
  revision: 12,
  items: [{
    ...inbox[0], status: 'resolved', revision: 12, updatedAt: 25,
    receipt: { receiptId: 'rcpt-other-client', itemId: 'gate:g-1', kind: 'stage_gate', orchestrationId: 'orch-1', decision: 'approved', resolvedBy: 'o', client: 'android', resolvedAt: 25 },
  }],
  receipts: [{ receiptId: 'rcpt-other-client', itemId: 'gate:g-1', kind: 'stage_gate', orchestrationId: 'orch-1', decision: 'approved', resolvedBy: 'o', client: 'android', resolvedAt: 25 }],
};
const answered = ui.mergeInboxProjection(localOpen, remoteResolved);
assert.equal(answered.items.length, 1);
assert.equal(answered.items[0].status, 'resolved', '异端作答后旧 open 状态必须被 resolved 覆盖');
assert.equal(answered.items[0].receipt.receiptId, 'rcpt-other-client');
assert.equal(answered.receipts.length, 1, '回执按 receiptId 去重保留');
// 旧快照迟到（revision/updatedAt 更小）不得覆盖已收到的新回执。
const staleReplay = ui.mergeInboxProjection(answered, localOpen);
assert.equal(staleReplay.items[0].status, 'resolved');
assert.equal(staleReplay.receipts.length, 1);

// 本端/异端处理后的立即补拉通道（不轮询，仅事件触发一次）。
let refreshed = 0;
const unsubRefresh = ui.subscribeInboxRefresh(() => { refreshed += 1; });
ui.requestInboxRefresh();
unsubRefresh();
ui.requestInboxRefresh();
assert.equal(refreshed, 1, '补拉回调只通知订阅中的监听者');

// 7. Worktree 记录保护展示辅助
assert.equal(ui.formatShortSha('0123456789abcdef'), '0123456789');
assert.equal(ui.formatShortSha(null), '—');
assert.equal(ui.truncateText('a'.repeat(20), 5), 'aaaaa…');

console.log('test-orchestration-inbox: all checks passed');
