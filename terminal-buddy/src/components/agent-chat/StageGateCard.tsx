import { FC, useState } from 'react';
import { AlertTriangle, Check, MessageSquareWarning, X } from 'lucide-react';
import { aiOrchestrationGateAnswer, type GateAnswerResult, type OrchestrationGate } from '../../services/tauri';
import { buildGateAnswerInput, decisionLabel, gateStatusLabel } from './orchestrationUi';

export interface StageGateCardProps {
  orchestrationId: string;
  gate: OrchestrationGate;
  taskTitle?: string;
  /** 桌面端默认使用 desktop；完整网页/Android 各自传入对应端标识。 */
  client?: string;
  onUpdated?: (result: GateAnswerResult) => void;
  onError?: (message: string) => void;
  compact?: boolean;
  /** 收件箱/通知深链精确定位到该决策门时高亮。 */
  highlighted?: boolean;
}

const GATE_KIND_TEXT: Record<string, string> = {
  plan_approval: '方案确认',
  review_approval: '验收确认',
  custom: '阶段决策',
};

/**
 * 阶段决策卡：独立于工具权限审批的任务节点人工决策（批准 / 拒绝 / 要求修改），
 * 通过服务端幂等接口提交并展示处理回执；作用域仅限该节点，不阻塞并行分支。
 */
export const StageGateCard: FC<StageGateCardProps> = ({
  orchestrationId,
  gate,
  taskTitle,
  client = 'desktop',
  onUpdated,
  onError,
  compact = false,
  highlighted = false,
}) => {
  const [feedback, setFeedback] = useState('');
  const [modifiedBrief, setModifiedBrief] = useState('');
  const [showChangeForm, setShowChangeForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{ receiptId: string; decision: string; status: string } | null>(null);

  const decided = gate.decision ?? null;
  const open = gate.status === 'open' && !decided;
  const kindLabel = GATE_KIND_TEXT[gate.kind] ?? gate.kind;

  const submit = async (decision: 'approved' | 'rejected' | 'changes_requested') => {
    if (!open || busy) return;
    if (decision === 'changes_requested' && !feedback.trim() && !modifiedBrief.trim()) {
      const message = '要求修改时请填写反馈或修改后的任务说明';
      setError(message);
      onError?.(message);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const input = buildGateAnswerInput(gate, decision, feedback, modifiedBrief, client);
      const result = await aiOrchestrationGateAnswer(orchestrationId, gate.id, input);
      setReceipt({ receiptId: result.receiptId, decision: result.decision, status: result.status });
      setShowChangeForm(false);
      onUpdated?.(result);
    } catch (err) {
      const message = String(err);
      setError(message.includes('gate_already_decided') ? '该决策已由其他端处理，正在刷新最新结果'
        : message.includes('gate_stale_revision') ? '决策门已被修订，请刷新后重新确认'
        : `提交失败：${message}`);
      onError?.(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`agent-stage-gate ${gate.status}${compact ? ' compact' : ''}${highlighted ? ' focused' : ''}`}
      data-gate-id={gate.id}
      data-focused={highlighted ? 'true' : undefined}
      data-testid={`stage-gate-${gate.id}`}
    >
      <div className="agent-stage-gate-head">
        <span className="agent-stage-gate-tag"><AlertTriangle size={12} aria-hidden="true" /> {kindLabel}</span>
        <span className="agent-stage-gate-scope">{taskTitle ? `任务：${taskTitle}` : gate.taskId}</span>
        <span className={`agent-stage-gate-status st-${gate.status}`}>{gateStatusLabel(gate.status)}</span>
      </div>
      <div className="agent-stage-gate-prompt">{gate.prompt}</div>
      {gate.inputRefs.length > 0 && (
        <div className="agent-stage-gate-refs">
          依据：{gate.inputRefs.map(ref => <code key={ref}>{ref}</code>)}
        </div>
      )}
      {(decided || receipt) && (
        <div className="agent-stage-gate-receipt" data-testid="stage-gate-receipt">
          <SparkleReceipt
            decision={decided?.decision ?? receipt?.decision ?? ''}
            receiptId={decided?.receiptId ?? receipt?.receiptId ?? ''}
            client={decided?.decidedBy.client}
            feedback={decided?.feedback ?? undefined}
          />
        </div>
      )}
      {open && (
        <div className="agent-stage-gate-actions">
          <textarea
            className="agent-stage-gate-input"
            placeholder="退回/要求修改的原因（可选，批准时忽略）"
            value={feedback}
            onChange={event => setFeedback(event.target.value)}
            rows={compact ? 2 : 2}
            disabled={busy}
          />
          {showChangeForm && (
            <textarea
              className="agent-stage-gate-input"
              placeholder="修改后的任务说明（要求修改时可选，将进入新修订任务书）"
              value={modifiedBrief}
              onChange={event => setModifiedBrief(event.target.value)}
              rows={2}
              disabled={busy}
            />
          )}
          <div className="agent-stage-gate-btns">
            <button type="button" className="agent-btn small primary" disabled={busy} onClick={() => void submit('approved')}>
              <Check size={12} aria-hidden="true" /> {busy ? '提交中…' : '批准放行'}
            </button>
            <button type="button" className="agent-btn small warn" disabled={busy} onClick={() => setShowChangeForm(v => !v)}>
              <MessageSquareWarning size={12} aria-hidden="true" /> 要求修改
            </button>
            {showChangeForm && (
              <button type="button" className="agent-btn small warn" disabled={busy} onClick={() => void submit('changes_requested')}>
                提交修改要求
              </button>
            )}
            <button type="button" className="agent-btn small danger" disabled={busy} onClick={() => void submit('rejected')}>
              <X size={12} aria-hidden="true" /> 拒绝并取消任务
            </button>
          </div>
          <div className="agent-stage-gate-hint">此决策仅作用于当前任务节点；并行分支不受影响。提交后生成持久回执，重复请求幂等。</div>
        </div>
      )}
      {error && <div className="agent-stage-gate-error" role="alert">{error}</div>}
    </div>
  );
};

const SparkleReceipt: FC<{ decision: string; receiptId: string; client?: string; feedback?: string }> = ({ decision, receiptId, client, feedback }) => (
  <span className="agent-stage-gate-receipt-text">
    处理决定：{decisionLabel(decision)} · 回执 <code>{receiptId}</code>
    {client ? ` · 来源 ${client}` : ''}
    {feedback ? ` · 反馈：${feedback}` : ''}
  </span>
);
