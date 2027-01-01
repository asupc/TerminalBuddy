import { FC } from 'react';
import { AlertTriangle, Check, CheckCircle2, CornerDownRight, ShieldCheck, X } from 'lucide-react';
import type { DeckApprovalItem } from './useGlobalApprovals';

export interface ApprovalInboxProps {
  items: DeckApprovalItem[];
  scope: 'all' | 'project';
  currentProjectPath?: string;
  onScopeChange?: (scope: 'all' | 'project') => void;
  busyIds: ReadonlySet<string>;
  batchRunning: boolean;
  onAnswer: (item: DeckApprovalItem, decision: 'accept' | 'decline') => void;
  onBatchApprove: () => void;
  onOpenSession: (item: DeckApprovalItem) => void;
  compact?: boolean;
  className?: string;
}

export const ApprovalInbox: FC<ApprovalInboxProps> = ({
  items,
  scope,
  currentProjectPath = '',
  onScopeChange,
  busyIds,
  batchRunning,
  onAnswer,
  onBatchApprove,
  onOpenSession,
  compact = false,
  className = '',
}) => {
  const normProjPath = (currentProjectPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const filtered = scope === 'project' && normProjPath
    ? items.filter(it => {
        const normPath = it.projectPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        return normPath === normProjPath || normPath.startsWith(`${normProjPath}/`);
      })
    : items;

  const safeCount = filtered.filter(it => it.safe && !it.hasQuestions).length;
  const riskyCount = filtered.length - safeCount;

  return (
    <section className={`pd-inbox${compact ? ' pd-compact' : ''} ${className}`} aria-label="全局审批收件箱">
      <div className="pd-card-head pd-inbox-head">
        <div className="pd-card-title-group">
          <span className="pd-card-title">审批收件箱</span>
          <span className="pd-count-pill" data-testid="inbox-count">{filtered.length}</span>
        </div>
        <div className="pd-inbox-actions">
          {onScopeChange && (
            <div className="pd-seg pd-seg-sm" role="tablist" aria-label="收件箱范围">
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'all'}
                className={scope === 'all' ? 'active' : ''}
                onClick={() => onScopeChange('all')}
              >
                全部
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'project'}
                disabled={!normProjPath}
                className={scope === 'project' ? 'active' : ''}
                onClick={() => onScopeChange('project')}
              >
                本项目
              </button>
            </div>
          )}
          <button
            type="button"
            className="pd-btn pd-btn-batch"
            disabled={safeCount === 0 || batchRunning}
            onClick={onBatchApprove}
            title={safeCount > 0 ? `循环调用单次审批接口放行 ${safeCount} 个常规项，自动跳过 ${riskyCount} 个高危/问答项` : '当前范围内没有可批量放行的常规项'}
          >
            <ShieldCheck size={13} /> {batchRunning ? '放行中…' : `放行常规${safeCount ? ` (${safeCount})` : ''}`}
          </button>
        </div>
      </div>

      <div className="pd-inbox-body">
        {filtered.length === 0 ? (
          <div className="pd-inbox-empty" data-testid="inbox-empty">
            <span className="pd-empty-badge"><CheckCircle2 size={22} /></span>
            <div className="pd-empty-title">{items.length === 0 ? '全部处理完毕' : '本项目暂无待办审批'}</div>
            <div className="pd-empty-sub">
              {items.length === 0 ? '所有 Agent 请求均已处理，可专注继续推进任务' : '可切换「全部」查看其他项目的待审批请求'}
            </div>
          </div>
        ) : (
          filtered.map(item => {
            const busy = busyIds.has(item.id);
            const needSession = item.hasQuestions;
            if (item.source === 'orchestration') {
              const resolved = item.inboxStatus === 'resolved';
              return (
                <div
                  key={item.id}
                  className={`pd-q-item pd-orch-item${resolved ? ' pd-orch-resolved' : ' pd-high-risk'}`}
                  data-approval-id={item.id}
                  data-safe="0"
                  data-inbox-kind={item.inboxKind}
                >
                  <div className="pd-q-top">
                    <span className="pd-tag pd-tag-tool">{item.kind}</span>
                    {resolved ? (
                      <span className="pd-q-risk-safe">已处理</span>
                    ) : (
                      <span className="pd-q-risk-high"><AlertTriangle size={11} /> {item.riskLabel}</span>
                    )}
                    <span className="pd-q-proj" title={item.projectPath}>{item.projId}</span>
                  </div>
                  <code className="pd-q-cmd" title={item.command}>{item.command}</code>
                  {!compact && item.reason && (
                    <div className="pd-q-reason">{item.reason}</div>
                  )}
                  {item.receipt && (
                    <div className="pd-orch-receipt" data-testid="inbox-receipt">
                      回执 <code>{item.receipt.receiptId}</code> · 决定 {item.receipt.decision} · 处理人 {item.receipt.resolvedBy}（{item.receipt.client}）
                      {item.receipt.feedback ? ` · ${item.receipt.feedback}` : ''}
                    </div>
                  )}
                  <div className="pd-q-foot">
                    <span className="pd-q-sess-link" title="深链定位到对应会话任务节点">
                      <CornerDownRight size={11} /> <span>{item.sessTitle}</span>
                    </span>
                    <div className="pd-q-btns">
                      <button
                        type="button"
                        className="pd-btn pd-btn-primary pd-btn-xs"
                        onClick={() => onOpenSession(item)}
                      >
                        定位任务
                      </button>
                    </div>
                  </div>
                </div>
              );
            }
            return (
              <div
                key={item.id}
                className={`pd-q-item${item.safe ? '' : ' pd-high-risk'}`}
                data-approval-id={item.id}
                data-safe={item.safe ? '1' : '0'}
              >
                <div className="pd-q-top">
                  <span className="pd-tag pd-tag-tool">{item.kind}</span>
                  {item.safe ? (
                    <span className="pd-q-risk-safe">常规可批量</span>
                  ) : (
                    <span className="pd-q-risk-high" title={item.riskLabel}>
                      <AlertTriangle size={11} /> {item.riskLabel || '高危 · 需单独确认'}
                    </span>
                  )}
                  <span className="pd-q-proj" title={item.projectPath}>{item.projId}</span>
                </div>

                <code className="pd-q-cmd" title={item.command}>{item.command}</code>
                {!compact && item.reason && item.reason !== item.command && (
                  <div className="pd-q-reason">{item.reason}</div>
                )}

                <div className="pd-q-foot">
                  <button
                    type="button"
                    className="pd-q-sess-link"
                    title={`进入会话「${item.sessTitle}」专注查看`}
                    onClick={() => onOpenSession(item)}
                  >
                    <CornerDownRight size={11} /> <span>{item.sessTitle}</span>
                  </button>
                  <div className="pd-q-btns">
                    {needSession ? (
                      <button
                        type="button"
                        className="pd-btn pd-btn-primary pd-btn-xs"
                        onClick={() => onOpenSession(item)}
                      >
                        去会话作答
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="pd-btn pd-btn-ok pd-btn-xs"
                        disabled={busy}
                        onClick={() => onAnswer(item, 'accept')}
                        aria-label={`允许：${item.kind}`}
                      >
                        <Check size={12} /> {compact ? '允许' : '允许一次'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="pd-btn pd-btn-no pd-btn-xs"
                      disabled={busy}
                      onClick={() => onAnswer(item, 'decline')}
                      aria-label={`拒绝：${item.kind}`}
                    >
                      <X size={12} /> 拒绝
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
};
