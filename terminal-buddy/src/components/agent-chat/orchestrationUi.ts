/**
 * 多 Agent 持久编排 UI 纯函数：状态中文标签、收件箱投影过滤/合并、阶段门 payload、深链聚焦通道。
 * 不依赖 React，供组件与 `scripts/test-orchestration-inbox.mjs` 直接加载验证。
 */
import type {
  GateAnswerInput,
  Orchestration,
  OrchestrationAttempt,
  OrchestrationDelivery,
  OrchestrationGate,
  OrchestrationInboxItem,
  OrchestrationInboxReceipt,
  OrchestrationInboxSnapshot,
  OrchestrationReview,
  OrchestrationTask,
  OrchestrationWorktreeRecord,
} from '../../services/tauri/aiChat';

const TASK_STATUS_TEXT: Record<string, string> = {
  pending: '等待前置',
  waiting_decision: '等待人工决策',
  ready: '已就绪待派发',
  running: '执行中',
  awaiting_review: '待审阅',
  changes_requested: '审阅退回',
  blocked: '阻塞',
  completed: '已完成',
  cancelled: '已取消',
  failed: '失败',
  interrupted: '已中断',
};

const ATTEMPT_STATUS_TEXT: Record<string, string> = {
  created: '已创建',
  dispatched: '已派发',
  running: '执行中',
  waiting_approval: '等待工具审批',
  waiting_input: '等待业务作答',
  completed: '执行完成',
  failed: '执行失败',
  cancelled: '已取消',
  interrupted: '已中断',
  needs_reconciliation: '待对账',
};

const GATE_STATUS_TEXT: Record<string, string> = {
  pending: '未开启',
  open: '等待决策',
  approved: '已批准',
  rejected: '已拒绝',
  changes_requested: '要求修改',
  superseded: '已作废（有修订）',
  cancelled: '已取消',
};

const WORKTREE_STAGE_TEXT: Record<string, string> = {
  planned: '已计划',
  creating: '创建中',
  created: '已创建',
  initializing: '初始化中',
  initialized: '已初始化',
  agent_starting: 'Agent 启动中',
  agent_started: 'Agent 已启动',
  active: '使用中',
  cleanup_pending: '等待清理',
  merged: '已合并',
  cleaned: '已清理',
  retained: '已保留',
  cleanup_blocked: '清理被拦截',
  failed: '准备失败',
};

const INBOX_KIND_TEXT: Record<string, string> = {
  tool_approval: '工具审批',
  business_question: '业务提问',
  stage_gate: '阶段决策',
  task_blocked: '任务阻塞',
  delivery_review: '交付审阅',
};

const DECISION_TEXT: Record<string, string> = {
  approved: '批准',
  reject: '拒绝',
  rejected: '拒绝',
  changes_requested: '要求修改',
  accept: '允许',
  decline: '拒绝',
  cancelled: '已取消',
  retried: '已重试',
};

const FAILURE_CODE_TEXT: Record<string, string> = {
  spawn_failed: '子会话启动失败',
  worktree_failed: 'Worktree 准备失败',
  agent_error: 'Agent 执行错误',
  provider_unavailable: '供应商不可用',
  rate_limit_exhausted: '限流重试耗尽',
  user_stopped: '用户已停止',
  restart_interrupted: '服务重启中断',
  interrupted: '执行中断',
  delivery_missing: '缺少结构化交付',
  delivery_invalid: '交付校验失败',
  gate_rejected: '阶段决策被拒绝',
  upstream_cancelled: '上游任务已取消',
  needs_reconciliation: '状态待对账',
  cancelled: '任务已取消',
};

export function taskStatusLabel(status: string): string {
  return TASK_STATUS_TEXT[status] ?? status;
}

export function attemptStatusLabel(status: string): string {
  return ATTEMPT_STATUS_TEXT[status] ?? status;
}

export function gateStatusLabel(status: string): string {
  return GATE_STATUS_TEXT[status] ?? status;
}

export function worktreeStageLabel(stage: string): string {
  return WORKTREE_STAGE_TEXT[stage] ?? stage;
}

export function inboxKindLabel(kind: string): string {
  return INBOX_KIND_TEXT[kind] ?? kind;
}

export function decisionLabel(decision: string): string {
  return DECISION_TEXT[decision] ?? decision;
}

export function failureCodeLabel(code: string): string {
  return FAILURE_CODE_TEXT[code] ?? code;
}

export function taskStatusTone(status: string): 'ok' | 'warn' | 'danger' | 'muted' | 'active' {
  switch (status) {
    case 'completed': return 'ok';
    case 'running': return 'active';
    case 'waiting_decision':
    case 'awaiting_review':
    case 'changes_requested':
    case 'ready': return 'warn';
    case 'failed':
    case 'blocked':
    case 'interrupted': return 'danger';
    default: return 'muted';
  }
}

export function formatShortSha(sha?: string | null): string {
  if (!sha) return '—';
  const trimmed = sha.trim();
  return trimmed.length > 10 ? trimmed.slice(0, 10) : trimmed || '—';
}

export function truncateText(text: string, max = 160): string {
  const trimmed = (text ?? '').trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

/** 按依赖拓扑排序逻辑任务，保证展示顺序与并行汇合关系稳定（无环图由服务端保证）。 */
export function orderTasksByDependencies(orchestration: Orchestration): OrchestrationTask[] {
  const byId = new Map(orchestration.tasks.map(t => [t.id, t]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: OrchestrationTask[] = [];
  const visit = (task: OrchestrationTask) => {
    if (visited.has(task.id) || visiting.has(task.id)) return;
    visiting.add(task.id);
    for (const depId of task.dependsOn) {
      const dep = byId.get(depId);
      if (dep) visit(dep);
    }
    visiting.delete(task.id);
    visited.add(task.id);
    ordered.push(task);
  };
  for (const task of orchestration.tasks) visit(task);
  return ordered;
}

/** 任务派生状态由服务端事实计算：执行/审核/决策门/阻塞统一推导，不在前端另建状态。 */
export function deriveTaskStatus(orchestration: Orchestration, task: OrchestrationTask): string {
  if (task.executionStatus === 'cancelled') return 'cancelled';
  if (task.executionStatus === 'failed') return 'failed';
  if (task.executionStatus === 'interrupted') return 'interrupted';
  if (task.blockReason) return 'blocked';
  if (task.executionStatus === 'running') return 'running';
  const gateOpen = (phase: string) => task.gates.some(b => {
    const gate = orchestration.gates.find(g => g.id === b.gateId);
    return b.phase === phase && gate?.status === 'open';
  });
  if (task.executionStatus === 'completed') {
    if (task.reviewStatus === 'changes_requested') return 'changes_requested';
    if (gateOpen('before_accept')) return 'waiting_decision';
    if (task.reviewRequired && task.reviewStatus !== 'approved') return 'awaiting_review';
    return 'completed';
  }
  if (gateOpen('before_start')) return 'waiting_decision';
  const depsSatisfied = task.dependsOn.every(depId => {
    const dep = orchestration.tasks.find(t => t.id === depId);
    if (!dep) return false;
    if (task.role === 'review' && dep.executionStatus === 'completed' && !dep.blockReason && dep.latestDeliveryId) return true;
    return deriveTaskStatus(orchestration, dep) === 'completed';
  });
  return depsSatisfied ? 'ready' : 'pending';
}

export function attemptsForTask(orchestration: Orchestration, taskId: string): OrchestrationAttempt[] {
  return orchestration.attempts
    .filter(a => a.taskId === taskId)
    .slice()
    .sort((a, b) => a.attemptNo - b.attemptNo);
}

export function currentAttemptOf(orchestration: Orchestration, task: OrchestrationTask): OrchestrationAttempt | undefined {
  return orchestration.attempts.find(a => a.id === task.currentAttemptId);
}

export function openGatesForTask(orchestration: Orchestration, task: OrchestrationTask): OrchestrationGate[] {
  return task.gates
    .map(b => orchestration.gates.find(g => g.id === b.gateId))
    .filter((g): g is OrchestrationGate => !!g && g.status === 'open');
}

export function latestDeliveryForTask(orchestration: Orchestration, task: OrchestrationTask): OrchestrationDelivery | undefined {
  if (!task.latestDeliveryId) return undefined;
  return orchestration.deliveries.find(d => d.id === task.latestDeliveryId);
}

export function latestReviewForDelivery(orchestration: Orchestration, deliveryId: string): OrchestrationReview | undefined {
  return [...orchestration.reviews].reverse().find(r => r.deliveryId === deliveryId);
}

export function worktreeForAttempt(orchestration: Orchestration, attempt: OrchestrationAttempt): OrchestrationWorktreeRecord | undefined {
  if (!attempt.worktreeId) return undefined;
  return orchestration.worktrees.find(w => w.id === attempt.worktreeId);
}

/** 阶段决策门提交载荷：携带幂等 requestId 与 expectedRevision，防止并发覆盖。 */
export function buildGateAnswerInput(
  gate: OrchestrationGate,
  decision: GateAnswerInput['decision'],
  feedback?: string,
  modifiedBrief?: string,
  client = 'desktop',
): GateAnswerInput {
  return {
    requestId: createRequestId(),
    expectedRevision: gate.revision,
    decision,
    feedback: feedback?.trim() ? feedback.trim() : null,
    modifiedBrief: modifiedBrief?.trim() ? modifiedBrief.trim() : null,
    client,
    deviceLabel: null,
  };
}

let requestCounter = 0;
export function createRequestId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  requestCounter += 1;
  return `req-${Date.now().toString(36)}-${requestCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface InboxFilterOptions {
  projectPath?: string;
  status?: string;
  kind?: string;
}

const normalizePath = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

export function filterInboxItems(items: OrchestrationInboxItem[], options: InboxFilterOptions = {}): OrchestrationInboxItem[] {
  const proj = options.projectPath ? normalizePath(options.projectPath) : '';
  return items.filter(item => {
    if (options.status && item.status !== options.status) return false;
    if (options.kind && item.kind !== options.kind) return false;
    if (proj) {
      const itemPath = normalizePath(item.projectPath || '');
      if (itemPath !== proj && !itemPath.startsWith(`${proj}/`)) return false;
    }
    return true;
  });
}

/** 合并本地已有收件箱快照与重连/推送快照：按条目 id 去重取较新，回执按 receiptId 去重。 */
export function mergeInboxProjection(
  local: OrchestrationInboxSnapshot | null,
  remote: OrchestrationInboxSnapshot | null,
): OrchestrationInboxSnapshot | null {
  if (!local) return remote;
  if (!remote) return local;
  const itemMap = new Map<string, OrchestrationInboxItem>();
  for (const item of local.items) itemMap.set(item.id, item);
  for (const item of remote.items) {
    const prev = itemMap.get(item.id);
    if (!prev || item.updatedAt >= prev.updatedAt || item.revision >= prev.revision) itemMap.set(item.id, item);
  }
  const receiptMap = new Map<string, OrchestrationInboxReceipt>();
  for (const receipt of [...local.receipts, ...remote.receipts]) receiptMap.set(receipt.receiptId, receipt);
  const items = [...itemMap.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const receipts = [...receiptMap.values()].sort((a, b) => b.resolvedAt - a.resolvedAt);
  return {
    revision: Math.max(local.revision || 0, remote.revision || 0),
    items,
    receipts,
  };
}

export function countInboxByKind(items: OrchestrationInboxItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    if (item.status !== 'open') continue;
    counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  }
  return counts;
}

export interface OrchestrationFocusTarget {
  sessionId: string;
  taskId?: string | null;
  attemptId?: string | null;
  gateId?: string | null;
  deliveryId?: string | null;
  focus?: string | null;
  at: number;
}

const focusListeners = new Set<(focus: OrchestrationFocusTarget) => void>();
const pendingFocusBySession = new Map<string, OrchestrationFocusTarget>();

/** 收件箱/任务卡直达节点：由指挥舱写入，原生会话页消费并聚焦对应任务/尝试/门。 */
export function requestOrchestrationFocus(target: Omit<OrchestrationFocusTarget, 'at'>): OrchestrationFocusTarget {
  const focus: OrchestrationFocusTarget = { ...target, at: Date.now() };
  pendingFocusBySession.set(focus.sessionId, focus);
  for (const listener of focusListeners) {
    try { listener(focus); } catch { /* 单个订阅者失败不影响其他端 */ }
  }
  return focus;
}

export function consumeOrchestrationFocus(sessionId: string): OrchestrationFocusTarget | null {
  const focus = pendingFocusBySession.get(sessionId) ?? null;
  pendingFocusBySession.delete(sessionId);
  return focus;
}

export function subscribeOrchestrationFocus(listener: (focus: OrchestrationFocusTarget) => void): () => void {
  focusListeners.add(listener);
  return () => { focusListeners.delete(listener); };
}

export interface OrchestrationFocusInput {
  taskId?: string | null;
  attemptId?: string | null;
  gateId?: string | null;
  deliveryId?: string | null;
  focus?: string | null;
}

export interface ResolvedOrchestrationFocus {
  taskId: string | null;
  attemptId: string | null;
  gateId: string | null;
  deliveryId: string | null;
  focus: string | null;
  expanded: boolean;
}

/**
 * 将收件箱/通知深链（可能只带门/尝试/交付 ID）解析为编排面板的精确定位：
 * 自动从尝试/决策门/交付反查所属逻辑任务，确保旧式或精简载荷也能展开并高亮正确节点。
 */
export function resolveOrchestrationFocus(
  orchestration: Orchestration | null,
  input: OrchestrationFocusInput | null | undefined,
): ResolvedOrchestrationFocus {
  const empty: ResolvedOrchestrationFocus = { taskId: null, attemptId: null, gateId: null, deliveryId: null, focus: null, expanded: false };
  if (!input) return empty;
  const attemptId = input.attemptId?.trim() || null;
  const gateId = input.gateId?.trim() || null;
  const deliveryId = input.deliveryId?.trim() || null;
  const focus = input.focus?.trim() || null;
  let taskId = input.taskId?.trim() || null;
  if (!taskId && orchestration) {
    if (attemptId) taskId = orchestration.attempts.find(a => a.id === attemptId)?.taskId ?? null;
    if (!taskId && gateId) taskId = orchestration.gates.find(g => g.id === gateId)?.taskId ?? null;
    if (!taskId && deliveryId) taskId = orchestration.deliveries.find(d => d.id === deliveryId)?.taskId ?? null;
  }
  const expanded = !!(taskId || attemptId || gateId || deliveryId);
  return { taskId, attemptId, gateId, deliveryId, focus, expanded };
}

const inboxRefreshListeners = new Set<() => void>();

/** 本端或异端处理阶段门/审批后，通知收件箱立即补拉最新投影与回执（不等 8s 轮询）。 */
export function requestInboxRefresh(): void {
  for (const listener of inboxRefreshListeners) {
    try { listener(); } catch { /* 单个订阅者失败不影响其他端 */ }
  }
}

export function subscribeInboxRefresh(listener: () => void): () => void {
  inboxRefreshListeners.add(listener);
  return () => { inboxRefreshListeners.delete(listener); };
}
