import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronUp, GitBranch, Timer, Wrench } from 'lucide-react';
import { aiSessionWorktreeDiff, aiSessionWorktreeMerge, type AiAgent, type AiTodo, type AiWorktreeDiffResult } from '../../services/tauri';
import { AgentIcon } from './AgentIcon';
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

  if (delegated.length === 0 && !hasCrossEngineSwitch) return null;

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
