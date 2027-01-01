import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronUp, GitBranch, Timer, Wrench } from 'lucide-react';
import {
  AI_SESSION_UPDATE_EVENT,
  aiOrchestrationGet,
  aiOrchestrationTaskCancel,
  aiOrchestrationTaskRetry,
  aiOrchestrationWorktreeCleanup,
  aiSessionWorktreeDiff,
  aiSessionWorktreeMerge,
  listenTauri,
  type AiAgent,
  type AiOrchestrationSummary,
  type AiSessionUpdateFrame,
  type AiTodo,
  type AiWorktreeDiffResult,
  type Orchestration,
  type OrchestrationTask,
  type OrchestrationWorktreeRecord,
  type WorktreeCleanupResult,
} from '../../services/tauri';
import { AgentIcon } from './AgentIcon';
import { StageGateCard } from './StageGateCard';
import {
  attemptStatusLabel,
  attemptsForTask,
  createRequestId,
  currentAttemptOf,
  decisionLabel,
  deriveTaskStatus,
  failureCodeLabel,
  formatShortSha,
  gateStatusLabel,
  latestDeliveryForTask,
  latestReviewForDelivery,
  orderTasksByDependencies,
  requestInboxRefresh,
  resolveOrchestrationFocus,
  taskStatusLabel,
  taskStatusTone,
  truncateText,
  worktreeForAttempt,
  worktreeStageLabel,
} from './orchestrationUi';
import { durationText } from './AgentChips';
import './AgentChat-mission.css';

export type LeadEngine = 'claude' | 'codex' | 'antigravity';

const LEAD_NAMES: Record<string, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

import { delegationRoleLabel } from './agentDispatchDraft';
export { delegationRoleLabel };

type VisualStatus = 'running' | 'approval' | 'done' | 'failed' | 'pending';

function delegatedVisualStatus(agent: AiAgent): VisualStatus {
  if (agent.hasPendingApproval) return 'approval';
  if (agent.status === 'running' || agent.status === 'paused' || agent.status === 'pending') return 'running';
  if (agent.status === 'completed') return 'done';
  if (agent.status === 'failed') return 'failed';
  return 'pending';
}

function statusBadgeText(status: VisualStatus): string {
  switch (status) {
    case 'running': return '执行中';
    case 'approval': return '待审批';
    case 'done': return '已完成';
    case 'failed': return '失败';
    default: return '已停止';
  }
}

function agentProgress(status: VisualStatus): number {
  switch (status) {
    case 'done': return 100;
    case 'approval': return 55;
    case 'running': return 40;
    case 'failed': return 100;
    default: return 100;
  }
}

function durationLabel(agent: AiAgent, now: number): string {
  const ms = agent.durationMs ?? ((agent.status === 'running' ? now : (agent.endedAt ?? now)) - (agent.startedAt || now));
  return durationText(ms);
}

export interface MissionHudProps {
  provider: LeadEngine;
  model?: string | null;
  sessionStatus: string;
  agents: AiAgent[];
  todos: AiTodo[];
  /** 会话中发生过跨引擎 modelSwitch 时即使暂无委托子会话也展示流水线。 */
  hasCrossEngineSwitch: boolean;
  selectedTaskId?: string | null;
  onOpenAgent: (agent: AiAgent) => void;
  /** 当前父会话 ID（用于监听编排摘要修订并刷新任务图）。 */
  sessionId?: string;
  /** 父会话携带的编排摘要投影；无编排的旧会话为 null。 */
  orchestrationSummary?: AiOrchestrationSummary | null;
  /** 收件箱/通知深链聚焦的逻辑任务、尝试、决策门或交付 ID。 */
  focusTaskId?: string | null;
  focusAttemptId?: string | null;
  focusGateId?: string | null;
  focusDeliveryId?: string | null;
}

/**
 * 顶部 Mission HUD：折叠态阶段流水线 + 总进度 + 审批告警胶囊；展开态多 Agent 卡片网格 + 跨 Agent 统一清单。
 * 仅在存在委托子会话或发生过跨引擎交接时渲染，纯单引擎会话零干扰。
 */
export function MissionHud({
  provider,
  model,
  sessionStatus,
  agents,
  todos,
  hasCrossEngineSwitch,
  selectedTaskId,
  onOpenAgent,
  sessionId,
  orchestrationSummary,
  focusTaskId,
  focusAttemptId,
  focusGateId,
  focusDeliveryId,
}: MissionHudProps) {
  const delegated = useMemo(
    () => agents
      .filter(agent => agent.origin === 'delegated')
      .slice()
      .sort((a, b) => a.startedAt - b.startedAt),
    [agents],
  );
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [diffPanel, setDiffPanel] = useState<{ title: string; loading: boolean; data?: AiWorktreeDiffResult; error?: string } | null>(null);
  const [confirmMergeTaskId, setConfirmMergeTaskId] = useState<string | null>(null);
  const [mergingTaskId, setMergingTaskId] = useState<string | null>(null);
  const [mergeNotice, setMergeNotice] = useState<string | null>(null);
  const diffReqSeqRef = useRef(0);
  const [orchestration, setOrchestration] = useState<Orchestration | null>(null);
  const orchestrationPanelRef = useRef<HTMLDivElement | null>(null);
  const [orchLoading, setOrchLoading] = useState(false);
  const [orchNotice, setOrchNotice] = useState<string | null>(null);
  const [confirmRetryTask, setConfirmRetryTask] = useState<string | null>(null);
  const [confirmCancelTask, setConfirmCancelTask] = useState<string | null>(null);
  const [orchBusyKey, setOrchBusyKey] = useState<string | null>(null);
  const [confirmCleanupWt, setConfirmCleanupWt] = useState<string | null>(null);
  const [cleanupResult, setCleanupResult] = useState<(WorktreeCleanupResult & { branchLabel?: string }) | null>(null);
  const orchReqSeqRef = useRef(0);
  const summaryId = orchestrationSummary?.id ?? '';
  const summaryRevision = orchestrationSummary?.revision ?? 0;

  const loadOrchestration = useCallback(() => {
    if (!summaryId) return;
    const seq = ++orchReqSeqRef.current;
    setOrchLoading(true);
    aiOrchestrationGet(summaryId)
      .then(data => {
        if (orchReqSeqRef.current !== seq) return;
        setOrchestration(data);
      })
      .catch(err => {
        if (orchReqSeqRef.current !== seq) return;
        setOrchNotice(`编排任务图加载失败：${String(err)}`);
      })
      .finally(() => {
        if (orchReqSeqRef.current === seq) setOrchLoading(false);
      });
  }, [summaryId]);

  useEffect(() => {
    if (!summaryId) {
      setOrchestration(null);
      return;
    }
    loadOrchestration();
  }, [summaryId, summaryRevision, loadOrchestration]);

  useEffect(() => {
    if (!summaryId || !sessionId) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenTauri<AiSessionUpdateFrame>(AI_SESSION_UPDATE_EVENT, payload => {
      if (disposed) return;
      const session = payload?.session;
      if (session?.id === sessionId && session.orchestration?.id === summaryId) loadOrchestration();
    }).then(fn => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [summaryId, sessionId, loadOrchestration]);

  const resolvedFocus = useMemo(
    () => resolveOrchestrationFocus(orchestration, {
      taskId: focusTaskId, attemptId: focusAttemptId, gateId: focusGateId, deliveryId: focusDeliveryId,
    }),
    [orchestration, focusTaskId, focusAttemptId, focusGateId, focusDeliveryId],
  );
  useEffect(() => {
    if (resolvedFocus.expanded) setExpanded(true);
  }, [resolvedFocus.expanded, resolvedFocus.taskId, resolvedFocus.gateId, resolvedFocus.deliveryId]);
  useEffect(() => {
    if (!resolvedFocus.expanded) return;
    // 编排面板展开/数据加载后滚动到目标任务/门/尝试节点，保证深链确实可达。
    const timer = window.setTimeout(() => {
      const target = orchestrationPanelRef.current?.querySelector('[data-focused="true"]');
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [resolvedFocus.expanded, resolvedFocus.taskId, resolvedFocus.attemptId, resolvedFocus.gateId, resolvedFocus.deliveryId, orchestration?.revision]);

  const handleRetryTask = useCallback((task: OrchestrationTask) => {
    if (!orchestration) return;
    if (confirmRetryTask !== task.id) {
      setConfirmRetryTask(task.id);
      window.setTimeout(() => setConfirmRetryTask(cur => (cur === task.id ? null : cur)), 5_000);
      return;
    }
    setConfirmRetryTask(null);
    const key = `retry:${task.id}`;
    setOrchBusyKey(key);
    setOrchNotice(null);
    aiOrchestrationTaskRetry(orchestration.id, task.id, {
      requestId: createRequestId(),
      retryOfAttemptId: task.currentAttemptId ?? null,
      client: 'desktop',
    })
      .then(result => {
        setOrchestration(result.orchestration);
        setOrchNotice(`已创建第 ${result.attempt.attemptNo} 次尝试（保留旧尝试历史、失败原因与执行配置）`);
      })
      .catch(err => setOrchNotice(`重试失败：${String(err)}`))
      .finally(() => setOrchBusyKey(null));
  }, [orchestration, confirmRetryTask]);

  const handleCancelTask = useCallback((task: OrchestrationTask) => {
    if (!orchestration) return;
    if (confirmCancelTask !== task.id) {
      setConfirmCancelTask(task.id);
      window.setTimeout(() => setConfirmCancelTask(cur => (cur === task.id ? null : cur)), 5_000);
      return;
    }
    setConfirmCancelTask(null);
    const key = `cancel:${task.id}`;
    setOrchBusyKey(key);
    setOrchNotice(null);
    aiOrchestrationTaskCancel(orchestration.id, task.id, {
      requestId: createRequestId(),
      reason: '用户在工作台取消任务',
      client: 'desktop',
    })
      .then(updated => {
        setOrchestration(updated);
        setOrchNotice('任务已取消：当前尝试已停止，决策门已作废，后继保持锁定，历史与 Worktree 已保留');
      })
      .catch(err => setOrchNotice(`取消失败：${String(err)}`))
      .finally(() => setOrchBusyKey(null));
  }, [orchestration, confirmCancelTask]);

  const handleCleanupWorktree = useCallback((record: OrchestrationWorktreeRecord) => {
    if (!orchestration) return;
    if (confirmCleanupWt !== record.id) {
      setConfirmCleanupWt(record.id);
      window.setTimeout(() => setConfirmCleanupWt(cur => (cur === record.id ? null : cur)), 5_000);
      return;
    }
    setConfirmCleanupWt(null);
    const key = `cleanup:${record.id}`;
    setOrchBusyKey(key);
    setOrchNotice(null);
    setCleanupResult(null);
    aiOrchestrationWorktreeCleanup(orchestration.id, record.id)
      .then(result => {
        setCleanupResult({ ...result, branchLabel: record.branch });
        loadOrchestration();
      })
      .catch(err => setOrchNotice(`清理失败：${String(err)}`))
      .finally(() => setOrchBusyKey(null));
  }, [orchestration, confirmCleanupWt, loadOrchestration]);

  const anyActive = delegated.some(a => delegatedVisualStatus(a) === 'running' || delegatedVisualStatus(a) === 'approval')
    || sessionStatus === 'running' || sessionStatus === 'approval';
  useEffect(() => {
    if (!expanded || !anyActive) return;
    const timer = window.setInterval(() => setNow(Date.now()), 2000);
    return () => window.clearInterval(timer);
  }, [expanded, anyActive]);

  const approvalAgents = delegated.filter(a => delegatedVisualStatus(a) === 'approval');

  const overallProgress = useMemo(() => {
    if (todos.length > 0) {
      const done = todos.filter(t => t.status === 'completed').length;
      return Math.round((done / todos.length) * 100);
    }
    if (delegated.length === 0) return sessionStatus === 'idle' ? 100 : 50;
    const avg = delegated.reduce((sum, a) => sum + agentProgress(delegatedVisualStatus(a)), 0) / delegated.length;
    return Math.round(avg);
  }, [todos, delegated, sessionStatus]);

  const hasOrchestration = !!orchestration || !!orchestrationSummary;
  if (delegated.length === 0 && !hasCrossEngineSwitch && !hasOrchestration) return null;

  const orchestrOrTaskKey = (taskId: string): string => orchestration?.tasks.find(t => t.id === taskId)?.key ?? taskId;
  const orchestrationPanel = orchestration ? (
    <div className="agent-mission-orch" data-testid="orchestration-panel" ref={orchestrationPanelRef}>
      <div className="agent-mission-orch-head">
        <span className="agent-mission-orch-title">编排任务图</span>
        <span className={`agent-mission-status-tag ${taskStatusTone(orchestration.status)}`}>{orchestration.status}</span>
        <span className="agent-mission-orch-meta">方案修订 #{orchestration.planRevision} · 状态修订 #{orchestration.revision}</span>
        <button type="button" className="agent-mission-card-btn" onClick={loadOrchestration} disabled={orchLoading}>
          {orchLoading ? '刷新中…' : '刷新'}
        </button>
      </div>
      {orchNotice && <div className="agent-mission-orch-notice" role="status">{orchNotice}</div>}
      <div className="agent-mission-orch-tasks">
        {orderTasksByDependencies(orchestration).map(task => {
          const status = deriveTaskStatus(orchestration, task);
          const tone = taskStatusTone(status);
          const attempts = attemptsForTask(orchestration, task.id);
          const current = currentAttemptOf(orchestration, task);
          const taskGates = task.gates.map(b => orchestration.gates.find(g => g.id === b.gateId)).filter(Boolean);
          const delivery = latestDeliveryForTask(orchestration, task);
          const review = delivery ? latestReviewForDelivery(orchestration, delivery.id) : undefined;
          const focused = resolvedFocus.taskId === task.id;
          const canRetry = status === 'failed' || status === 'interrupted' || status === 'changes_requested';
          const canCancel = !['completed', 'cancelled'].includes(status);
          return (
            <div
              key={task.id}
              className={`agent-mission-orch-task tone-${tone}${focused ? ' focused' : ''}`}
              data-focused={focused ? 'true' : undefined}
              data-testid={`orchestration-task-${task.key}`}
              data-task-status={status}
            >
              <div className="agent-mission-orch-task-head">
                <span className="agent-mission-orch-key">{task.key}</span>
                <span className="agent-mission-orch-task-title" title={task.brief}>{task.title}</span>
                <span className="agent-mission-role-tag">{delegationRoleLabel(task.role)}</span>
                <span className={`agent-mission-status-tag ${tone}`}>{taskStatusLabel(status)}</span>
                {task.reviewRequired && <span className="agent-mission-orch-review-tag">需审阅</span>}
              </div>
              <div className="agent-mission-orch-task-meta">
                <span>目标：{LEAD_NAMES[task.target.agent] ?? task.target.agent}{task.target.model ? ` · ${task.target.model}` : ''}{task.target.reasoningEffort ? ` · 档位 ${task.target.reasoningEffort}` : ''}</span>
                {task.dependsOn.length > 0 && <span>依赖：{task.dependsOn.map(orchestrOrTaskKey).join(' / ')}</span>}
                {task.acceptedDeliveryId && <span>已接受交付：<code>{formatShortSha(task.acceptedDeliveryId)}</code></span>}
              </div>
              {task.blockReason && (
                <div className="agent-mission-orch-block">阻断 {failureCodeLabel(task.blockReason.code)}：{truncateText(task.blockReason.message, 180)}</div>
              )}
              {attempts.length > 0 && (
                <div className="agent-mission-orch-attempts">
                  {attempts.map(attempt => {
                    const wt = worktreeForAttempt(orchestration, attempt);
                    const isCurrent = attempt.id === task.currentAttemptId;
                    return (
                      <div
                        key={attempt.id}
                        className={`agent-mission-orch-attempt${isCurrent ? ' current' : ''}${resolvedFocus.attemptId === attempt.id ? ' focused' : ''}`}
                        data-focused={resolvedFocus.attemptId === attempt.id ? 'true' : undefined}
                        data-testid={`attempt-${attempt.id}`}
                      >
                        <span className="agent-mission-orch-attempt-no">尝试 #{attempt.attemptNo}</span>
                        <span className={`agent-mission-orch-attempt-status st-${attempt.status}`}>{attemptStatusLabel(attempt.status)}</span>
                        <span>{LEAD_NAMES[attempt.selection.agent] ?? attempt.selection.agent}{attempt.selection.model ? ` · ${attempt.selection.model}` : ''}{attempt.selection.reasoningEffort ? ` · ${attempt.selection.reasoningEffort}` : ''}</span>
                        <span>{attempt.isolation === 'worktree' ? `Worktree(${attempt.worktreeChoice ?? 'new'})` : '共享工作区'}</span>
                        {wt && <span>阶段 {worktreeStageLabel(wt.stage)} · 起始 {formatShortSha(wt.baseCommit)}</span>}
                        {attempt.failure && (
                          <span className="agent-mission-orch-failure">{failureCodeLabel(attempt.failure.code)}：{truncateText(attempt.failure.message, 120)}</span>
                        )}
                        {attempt.lateEvents.length > 0 && (
                          <span className="agent-mission-orch-late" title={attempt.lateEvents.map(ev => ev.kind).join(', ')}>
                            迟到事件 {attempt.lateEvents.length}（仅审计）
                          </span>
                        )}
                        {attempt.childSessionId && (
                          <button
                            type="button"
                            className="agent-mission-card-btn"
                            onClick={() => {
                              const agent = delegated.find(a => a.attemptId === attempt.id || a.childSessionId === attempt.childSessionId);
                              if (agent) onOpenAgent(agent);
                            }}
                          >
                            查看子会话
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              {taskGates.map(gate => gate && (
                gate.status === 'open' && !gate.decision ? (
                  <StageGateCard
                    key={gate.id}
                    orchestrationId={orchestration.id}
                    gate={gate}
                    taskTitle={task.title}
                    highlighted={resolvedFocus.gateId === gate.id}
                    onUpdated={() => {
                      setOrchNotice('阶段决策已提交并生成回执');
                      requestInboxRefresh();
                      loadOrchestration();
                    }}
                    onError={message => {
                      // 异端已作答/门修订冲突：刷新最新回执与修订，不让旧卡片停留在过期状态。
                      if (message.includes('gate_already_decided') || message.includes('gate_stale_revision')) {
                        setOrchNotice('该决策已由其他端处理或门已修订，正在刷新最新回执');
                        requestInboxRefresh();
                        loadOrchestration();
                      } else {
                        setOrchNotice(`决策提交失败：${message}`);
                      }
                    }}
                    compact
                  />
                ) : (
                  <div
                    key={gate.id}
                    className={`agent-mission-orch-gate-line st-${gate.status}${resolvedFocus.gateId === gate.id ? ' focused' : ''}`}
                    data-focused={resolvedFocus.gateId === gate.id ? 'true' : undefined}
                  >
                    {gate.phase === 'before_start' ? '开始前门' : '验收门'}：{gateStatusLabel(gate.status)}
                    {gate.decision && `（${decisionLabel(gate.decision.decision)} · 回执 ${gate.decision.receiptId}）`}
                  </div>
                )
              ))}
              {delivery && (
                <div
                  className={`agent-mission-orch-delivery${resolvedFocus.deliveryId === delivery.id ? ' focused' : ''}`}
                  data-focused={resolvedFocus.deliveryId === delivery.id ? 'true' : undefined}
                >
                  <div>
                    交付第 {delivery.round} 轮 · 变更摘要 <code>{formatShortSha(delivery.changeDigest)}</code> · 基线 <code>{formatShortSha(delivery.baseline.baseCommit)}</code>
                    {delivery.changeRef.dirty ? ' · 含未提交改动' : ''}
                  </div>
                  <div>{truncateText(delivery.summary, 200)}</div>
                  <div>
                    测试证据：{delivery.tests.length === 0 ? '未提供' : delivery.tests.map(t => `${t.command}（${t.status}）`).join('；')}
                    {delivery.knownIssues.length > 0 ? ` · 已知问题：${delivery.knownIssues.join('；')}` : ''}
                  </div>
                  {review && (
                    <div>
                      审阅：{decisionLabel(review.decision)} · 摘要 <code>{formatShortSha(review.referencedChangeDigest)}</code>
                      {review.comments ? ` · ${truncateText(review.comments, 140)}` : ''}
                    </div>
                  )}
                </div>
              )}
              {(canRetry || canCancel) && (
                <div className="agent-mission-orch-task-btns">
                  {canRetry && (
                    <button
                      type="button"
                      className={`agent-mission-card-btn${confirmRetryTask === task.id ? ' warn' : ''}`}
                      disabled={orchBusyKey !== null || !current}
                      title="显式重试：保留旧尝试历史、失败原因、Worktree 关系与显式执行配置"
                      onClick={() => handleRetryTask(task)}
                    >
                      {orchBusyKey === `retry:${task.id}` ? '重试中…' : confirmRetryTask === task.id ? '确认重试' : '重试任务'}
                    </button>
                  )}
                  {canCancel && (
                    <button
                      type="button"
                      className={`agent-mission-card-btn${confirmCancelTask === task.id ? ' warn' : ''}`}
                      disabled={orchBusyKey !== null}
                      title="取消任务：停止当前尝试、作废决策门，后继保持锁定，保留历史与 Worktree"
                      onClick={() => handleCancelTask(task)}
                    >
                      {orchBusyKey === `cancel:${task.id}` ? '取消中…' : confirmCancelTask === task.id ? '确认取消' : '取消任务'}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {orchestration.worktrees.length > 0 && (
        <div className="agent-mission-orch-worktrees">
          <div className="agent-mission-orch-subhead">Worktree 准备与清理</div>
          {orchestration.worktrees.map(record => (
            <div key={record.id} className={`agent-mission-orch-wt stage-${record.stage}`} data-testid={`orchestration-worktree-${record.id}`}>
              <div className="agent-mission-orch-wt-head">
                <span><GitBranch size={11} aria-hidden="true" /> {record.branch || '（分支创建中）'}</span>
                <span className="agent-mission-orch-wt-stage">{worktreeStageLabel(record.stage)}</span>
                <span className="agent-mission-orch-wt-base" title={record.path}>起始提交 {formatShortSha(record.baseCommit)}</span>
                {record.sourceDirty && (
                  <span className="agent-mission-orch-wt-dirty" title={record.sourceStatusSummary ?? ''}>主工作区有未提交改动（仅记录边界，不搬运）</span>
                )}
                <button
                  type="button"
                  className={`agent-mission-card-btn${confirmCleanupWt === record.id ? ' warn' : ''}`}
                  disabled={orchBusyKey !== null}
                  title="受保护清理：活跃会话、未提交修改或未合并提交都会被拒绝，绝不使用 --force"
                  onClick={() => handleCleanupWorktree(record)}
                >
                  {orchBusyKey === `cleanup:${record.id}` ? '清理中…' : confirmCleanupWt === record.id ? '确认清理' : '清理 Worktree'}
                </button>
              </div>
              {record.stageError && (
                <div className="agent-mission-orch-wt-error">{worktreeStageLabel(record.stageError.stage)}失败：{failureCodeLabel(record.stageError.code)} · {truncateText(record.stageError.message, 160)}</div>
              )}
              {record.cleanupReason && (
                <div className="agent-mission-orch-wt-error">清理被拦截：{failureCodeLabel(record.cleanupReason.code)} · {truncateText(record.cleanupReason.message, 160)}</div>
              )}
              {(record.lastCheckedDirty != null || record.lastCheckedUnmerged != null) && (
                <div className="agent-mission-orch-wt-check">
                  最近检查：{record.lastCheckedDirty ? '有未提交改动' : '工作区干净'} · {record.lastCheckedUnmerged ? '分支未合并' : '已合并或无需合并'}
                </div>
              )}
            </div>
          ))}
          {cleanupResult && (
            <div className={`agent-mission-orch-notice${cleanupResult.removed ? '' : ' warn'}`}>
              {cleanupResult.removed
                ? `已清理 ${cleanupResult.branchLabel ?? cleanupResult.worktreeId} 的工作副本（本地分支保留以便追溯）`
                : cleanupResult.reason
                  ? `清理被拒绝：${failureCodeLabel(cleanupResult.reason.code)} · ${cleanupResult.reason.message}`
                  : `${cleanupResult.branchLabel ?? cleanupResult.worktreeId} 当前阶段：${worktreeStageLabel(cleanupResult.stage)}`}
            </div>
          )}
        </div>
      )}
    </div>
  ) : null;


  const leadStatus: VisualStatus = sessionStatus === 'approval'
    ? 'approval'
    : (sessionStatus === 'running' || sessionStatus === 'background' || sessionStatus === 'stopping')
      ? 'running'
      : sessionStatus === 'error'
        ? 'failed'
        : sessionStatus === 'idle'
          ? 'done'
          : (delegated.length > 0 && delegated.every(a => delegatedVisualStatus(a) === 'done') ? 'done' : 'pending');
  const leadLabel = LEAD_NAMES[provider] ?? '主控';

  const todoOwnerAgent = (owner?: string | null): AiAgent | undefined => {
    if (!owner) return undefined;
    return delegated.find(a => a.taskId === owner || a.provider === owner || a.name === owner);
  };

  return (
    <section className="agent-mission-hud" aria-label="多 Agent 任务进度总览">
      <div className="agent-mission-bar" role="button" tabIndex={0} onClick={() => setExpanded(v => !v)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setExpanded(v => !v); } }}>
        <div className="agent-mission-steps">
          <span
            className={`agent-mission-step lead ${leadStatus}`}
            title={`主控引擎 ${leadLabel}${model ? ` · ${model}` : ''}`}
          >
            <AgentIcon provider={provider} />
            <span>{leadLabel}</span>
            <em>主控</em>
          </span>
          {delegated.map(agent => {
            const st = delegatedVisualStatus(agent);
            return (
              <span key={agent.taskId} className="agent-mission-step-group">
                <span className="agent-mission-step-arrow" aria-hidden="true">→</span>
                <button
                  type="button"
                  className={`agent-mission-step ${st}${selectedTaskId === agent.taskId ? ' selected' : ''}`}
                  title={`打开 ${agent.name} 子会话`}
                  onClick={event => { event.stopPropagation(); onOpenAgent(agent); }}
                >
                  <AgentIcon provider={agent.provider ?? undefined} />
                  <span className="agent-mission-step-name">{agent.name}</span>
                  <span className={`agent-mission-step-stat st-${st}`}>
                    {st === 'done' ? `✓ ${durationLabel(agent, now)}` : st === 'approval' ? '⚠ 审批' : st === 'running' ? '执行中' : statusBadgeText(st)}
                  </span>
                </button>
              </span>
            );
          })}
        </div>
        <div className="agent-mission-right" onClick={event => event.stopPropagation()}>
          {approvalAgents.length > 0 && (
            <button
              type="button"
              className="agent-mission-approval-pill"
              onClick={() => { setExpanded(true); onOpenAgent(approvalAgents[0]); }}
              title="打开等待审批的子会话"
            >
              <AlertTriangle size={12} aria-hidden="true" />
              <span>{approvalAgents.length} 项待审批</span>
            </button>
          )}
          <span className="agent-mission-progress" title={`总进度 ${overallProgress}%`}>
            <span className="agent-mission-progress-track">
              <span className={`agent-mission-progress-fill${overallProgress === 100 ? ' done' : ''}`} style={{ width: `${overallProgress}%` }} />
            </span>
            <span className="agent-mission-progress-pct">{overallProgress}%</span>
          </span>
          <button type="button" className="agent-mission-toggle" onClick={() => setExpanded(v => !v)} aria-expanded={expanded}>
            <span>{expanded ? '收起看板' : '展开看板'}</span>
            {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="agent-mission-board">
          {orchestrationPanel}
          <div className="agent-mission-grid">
            {delegated.map(agent => {
              const st = delegatedVisualStatus(agent);
              const progress = agentProgress(st);
              return (
                <div
                  key={agent.taskId}
                  className={`agent-mission-card ${st}${selectedTaskId === agent.taskId ? ' selected' : ''}${st === 'approval' ? ' approval' : ''}`}
                >
                  <div className="agent-mission-card-top">
                    <AgentIcon provider={agent.provider ?? undefined} />
                    <span className="agent-mission-card-title" title={agent.name}>{agent.name}</span>
                    <span className="agent-mission-role-tag">{delegationRoleLabel(agent.role)}</span>
                    <span className={`agent-mission-status-tag ${st}`}>{statusBadgeText(st)}</span>
                  </div>
                  <div className="agent-mission-card-model">
                    <span>{LEAD_NAMES[agent.provider ?? ''] ?? agent.provider ?? ''}{agent.model ? ` · ${agent.model}` : ''}</span>
                    {agent.worktreeIsolated && (
                      <span className="agent-mission-wt-chip"><GitBranch size={10} aria-hidden="true" /> Worktree 隔离</span>
                    )}
                  </div>
                  <div className="agent-mission-card-action" title={agent.currentAction || agent.summary || ''}>
                    {agent.currentAction || (agent.summary ? agent.summary.split('\n')[0] : '等待子会话输出…')}
                  </div>
                  <div className="agent-mission-card-bar">
                    <span style={{ width: `${progress}%` }} className={`fill-${st}`} />
                  </div>
                  <div className="agent-mission-card-foot">
                    <span className="agent-mission-card-stats">
                      <span title="耗时"><Timer size={11} aria-hidden="true" /> {durationLabel(agent, now)}</span>
                      {(agent.toolUses ?? 0) > 0 && (
                        <span title="工具调用次数"><Wrench size={11} aria-hidden="true" /> {agent.toolUses}</span>
                      )}
                    </span>
                    <span className="agent-mission-card-btns">
                      {agent.worktreeIsolated && agent.childSessionId && (
                        <>
                          <button
                            type="button"
                            className="agent-mission-card-btn"
                            onClick={() => {
                              const cid = agent.childSessionId!;
                              const reqSeq = ++diffReqSeqRef.current;
                              setDiffPanel({ title: `${agent.name}`, loading: true });
                              aiSessionWorktreeDiff(cid)
                                .then(data => {
                                  if (diffReqSeqRef.current !== reqSeq) return;
                                  setDiffPanel({ title: `${data.branch} → ${data.baseBranch ?? ''}`, loading: false, data });
                                })
                                .catch(err => {
                                  if (diffReqSeqRef.current !== reqSeq) return;
                                  setDiffPanel({ title: agent.name, loading: false, error: String(err) });
                                });
                            }}
                          >
                            分支 Diff
                          </button>
                          <button
                            type="button"
                            className={`agent-mission-card-btn${confirmMergeTaskId === agent.taskId ? ' warn' : ''}`}
                            disabled={mergingTaskId !== null || st === 'running' || st === 'approval'}
                            title="将该 Worktree 分支合并回基线分支（需无未提交修改且主仓库在基线分支）"
                            onClick={() => {
                              const cid = agent.childSessionId!;
                              if (confirmMergeTaskId !== agent.taskId) {
                                setConfirmMergeTaskId(agent.taskId);
                                window.setTimeout(() => setConfirmMergeTaskId(cur => cur === agent.taskId ? null : cur), 5_000);
                                return;
                              }
                              setConfirmMergeTaskId(null);
                              setMergingTaskId(agent.taskId);
                              setMergeNotice(null);
                              aiSessionWorktreeMerge(cid)
                                .then(msg => setMergeNotice(`合并成功：${msg}`))
                                .catch(err => setMergeNotice(`合并失败：${String(err)}`))
                                .finally(() => setMergingTaskId(null));
                            }}
                          >
                            {mergingTaskId === agent.taskId ? '合并中…' : confirmMergeTaskId === agent.taskId ? '确认合并' : '合并分支'}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className={`agent-mission-card-btn${st === 'approval' ? ' warn' : ''}`}
                        onClick={() => onOpenAgent(agent)}
                      >
                        {st === 'approval' ? '去审批' : '查看'}
                      </button>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {(diffPanel || mergeNotice) && (
            <div className="agent-mission-wt-panel">
              <div className="agent-mission-wt-panel-head">
                <span>{diffPanel ? `分支 Diff：${diffPanel.title}` : 'Worktree 合并结果'}</span>
                <button
                  type="button"
                  className="agent-mission-card-btn"
                  onClick={() => {
                    diffReqSeqRef.current += 1;
                    setDiffPanel(null);
                    setMergeNotice(null);
                  }}
                >
                  关闭
                </button>
              </div>
              {mergeNotice && (
                <div className="agent-mission-wt-merge-note">{mergeNotice}</div>
              )}
              {diffPanel?.loading && <div className="agent-mission-wt-diff">正在读取分支差异…</div>}
              {diffPanel?.error && <div className="agent-mission-wt-diff error">{diffPanel.error}</div>}
              {diffPanel?.data && (
                <pre className="agent-mission-wt-diff">
                  {diffPanel.data.stat ? `${diffPanel.data.stat}

` : ''}{diffPanel.data.diff || '（相对基线分支暂无文件差异）'}
                </pre>
              )}
            </div>
          )}

          {(todos.length > 0 || delegated.length > 0) && (
            <div className="agent-mission-todos">
              <div className="agent-mission-todos-head">
                <span>跨 Agent 统一任务清单</span>
                <span>
                  {todos.length > 0
                    ? `${todos.filter(t => t.status === 'completed').length} / ${todos.length} 已完成`
                    : `${delegated.filter(a => delegatedVisualStatus(a) === 'done').length} / ${delegated.length} 子任务完成`}
                </span>
              </div>
              <div className="agent-mission-todo-rows">
                {delegated.map(agent => {
                  const st = delegatedVisualStatus(agent);
                  return (
                    <button key={`task-${agent.taskId}`} type="button" className={`agent-mission-todo-row st-${st}`} onClick={() => onOpenAgent(agent)}>
                      <span className="agent-mission-todo-mark">
                        {st === 'done' ? <Check size={11} /> : st === 'approval' ? '!' : st === 'running' ? '◐' : '○'}
                      </span>
                      <span className="agent-mission-todo-text" title={agent.description || agent.name}>{agent.name}</span>
                      <span className={`agent-mission-todo-owner p-${agent.provider ?? 'claude'}`}>
                        {LEAD_NAMES[agent.provider ?? ''] ?? '子会话'}
                      </span>
                    </button>
                  );
                })}
                {todos.map((todo, index) => {
                  const ownerAgent = todoOwnerAgent(todo.ownerAgent);
                  const done = todo.status === 'completed';
                  const active = todo.status === 'in_progress';
                  const row = (
                    <>
                      <span className={`agent-mission-todo-mark${done ? ' done' : active ? ' active' : ''}`}>{done ? '✓' : active ? '◐' : ''}</span>
                      <span className="agent-mission-todo-text" title={todo.content}>{todo.content}</span>
                      <span className={`agent-mission-todo-owner p-${ownerAgent ? (ownerAgent.provider ?? 'claude') : provider}`}>
                        {ownerAgent ? (LEAD_NAMES[ownerAgent.provider ?? ''] ?? '子会话') : leadLabel}
                      </span>
                    </>
                  );
                  return ownerAgent ? (
                    <button key={`todo-${todo.id ?? index}`} type="button" className={`agent-mission-todo-row${done ? ' done' : ''}`} onClick={() => onOpenAgent(ownerAgent)}>
                      {row}
                    </button>
                  ) : (
                    <div key={`todo-${todo.id ?? index}`} className={`agent-mission-todo-row${done ? ' done' : ''}`}>{row}</div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
