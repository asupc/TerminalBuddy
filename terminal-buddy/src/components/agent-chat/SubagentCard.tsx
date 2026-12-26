import { memo } from 'react';
import { Bot, ChevronRight, GitBranch } from 'lucide-react';
import { AgentIcon } from './AgentIcon';
import { delegationRoleLabel } from './agentDispatchDraft';
import type { AiAgent } from '../../services/tauri';
import { durationText } from './AgentChips';

export interface SubagentPreviewStats {
  textCount: number;
  toolCount: number;
  latestPreview: string;
}

const STATUS_TEXT: Record<string, string> = {
  running: '执行中',
  pending: '等待中',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  killed: '已停止',
};

/**
 * 主消息流中的单一子代理卡片（对齐 Orca Subagent Card）：
 * 取代原本双份堆叠的 TaskHead + SubagentGroup，聚合展示状态、描述、耗时/工具统计与最新摘要，
 * 点击直接打开右侧 Subagent Sheet 查看完整工作过程。
 */
export const SubagentCard = memo(function SubagentCard({
  toolUseId,
  fallbackName,
  fallbackDescription,
  agent,
  stats,
  resultSummary,
  active,
  onOpen,
}: {
  toolUseId: string;
  fallbackName: string;
  fallbackDescription: string;
  agent?: AiAgent | null;
  stats?: SubagentPreviewStats | null;
  resultSummary?: string | null;
  active: boolean;
  onOpen?: (toolUseId: string) => void;
}) {
  const name = agent?.name || fallbackName || '子代理';
  const description = agent?.description || fallbackDescription || '';
  const status = agent?.status ?? 'completed';
  const isRunning = status === 'running' || status === 'pending' || status === 'paused';
  const duration = !isRunning && agent
    ? durationText(agent.durationMs ?? ((agent.endedAt ?? agent.startedAt) - agent.startedAt))
    : null;
  const toolCount = agent?.toolUses ?? stats?.toolCount ?? 0;
  const textCount = stats?.textCount ?? 0;
  const previewLine = isRunning
    ? (agent?.currentAction ? `正在执行：${agent.currentAction}` : (stats?.latestPreview || ''))
    : (agent?.summary || stats?.latestPreview || resultSummary || '');
  const cleanPreview = previewLine.split('\n').find(line => line.trim())?.trim().slice(0, 140) ?? '';

  return (
    <button
      type="button"
      className={`agent-subcard ${status}${active ? ' active' : ''}`}
      onClick={() => { if (toolUseId || agent?.origin === 'delegated') onOpen?.(toolUseId); }}
      aria-pressed={active}
      title={description || name}
      aria-label={`查看子代理 ${name} 的工作过程`}
    >
      <div className="agent-subcard-top">
        <span className={`agent-subcard-dot ${status}`} aria-hidden="true" />
        {agent?.origin === 'delegated'
          ? <AgentIcon provider={agent.provider} className="agent-subcard-icon" />
          : <Bot className="agent-subcard-icon" aria-hidden="true" />}
        <span className="agent-subcard-name">{name}</span>
        {agent?.origin === 'delegated' && (
          <span className="agent-subcard-role-tag">{delegationRoleLabel(agent.role)}</span>
        )}
        {agent?.worktreeIsolated && <GitBranch className="agent-subcard-wt-icon" aria-label="Worktree 隔离" />}
        {agent?.model && <span className="agent-subcard-model">{agent.model}</span>}
        <span className={`agent-subcard-badge ${status}`}>{agent?.hasPendingApproval ? '待审批' : (STATUS_TEXT[status] ?? status)}</span>
        <span className="agent-subcard-meta">
          {toolCount > 0 && <span>{toolCount} 次工具</span>}
          {textCount > 0 && <span>{textCount} 段输出</span>}
          {duration && <span>{duration}</span>}
        </span>
        <ChevronRight className="agent-subcard-arrow" aria-hidden="true" />
      </div>
      {description && <div className="agent-subcard-desc">{description}</div>}
      {cleanPreview && (
        <div className={`agent-subcard-preview${isRunning ? ' live' : ''}`}>{cleanPreview}</div>
      )}
      {agent?.hasPendingApproval && (
        <div className="agent-subcard-approval-hint">
          <span>⚠ 子会话等待审批：{agent.currentAction || '工具调用待确认'}</span>
          <span>点击打开抽屉审批 →</span>
        </div>
      )}
    </button>
  );
});
