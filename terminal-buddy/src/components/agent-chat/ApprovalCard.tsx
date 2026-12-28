import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ShieldQuestion, Wrench } from 'lucide-react';
import type { AiApproval, AnswerAiApproval } from '../../services/tauri';

interface Question {
  id: string;
  question: string;
  header?: string;
  options?: { label?: string; description?: string }[] | string[];
  multiSelect?: boolean;
}

type Option = { label: string; description?: string };

function questionOptions(question: Question): Option[] {
  return (question.options ?? []).map(option => (
    typeof option === 'string' ? { label: option } : { label: option.label ?? '', description: option.description }
  )).filter(option => option.label);
}

/** 某个问题最终提交的答案：单选时自定义输入优先，多选时与已选选项合并。 */
function answerValues(question: Question, selected: string[], custom: string): string[] {
  const trimmed = custom.trim();
  if (!question.multiSelect) return trimmed ? [trimmed] : selected;
  if (!trimmed || selected.includes(trimmed)) return selected;
  return [...selected, trimmed];
}

/** 原生会话的审批卡：决策问题按题目收集答案（选项或自定义输入），工具授权直接允许 / 拒绝。 */
export function ApprovalCard({ approval, onAnswer, keyboardActive = true }: {
  approval: AiApproval;
  onAnswer: (answer: AnswerAiApproval) => Promise<boolean> | void;
  /** 存在多张待审批卡时只由首张响应数字键快捷操作，避免一次按键同时批准多张。 */
  keyboardActive?: boolean;
}) {
  const details = (approval.details ?? {}) as Record<string, unknown>;
  const questions = Array.isArray(details.questions) ? details.questions as Question[] : [];
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState('');
  const [showFeedback, setShowFeedback] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = (answer: AnswerAiApproval) => {
    if (busy) return;
    setBusy(true);
    void Promise.resolve(onAnswer(answer)).then(ok => {
      if (ok === false) setBusy(false);
    }).catch(() => {
      setBusy(false);
    });
  };

  const selectionOf = (question: Question) => selected[question.id] ?? [];
  const customOf = (question: Question) => customAnswers[question.id] ?? '';
  const allAnswered = questions.length > 0 && questions.every(question => (
    selectionOf(question).length > 0 || Boolean(customOf(question).trim())
  ));

  const toggle = (question: Question, label: string) => {
    setSelected(previous => {
      const current = previous[question.id] ?? [];
      const next = question.multiSelect
        ? (current.includes(label) ? current.filter(value => value !== label) : [...current, label])
        : [label];
      return { ...previous, [question.id]: next };
    });
    if (!question.multiSelect && customOf(question)) {
      setCustomAnswers(previous => ({ ...previous, [question.id]: '' }));
    }
  };

  const submitAnswers = () => {
    if (!allAnswered) return;
    submit({
      approvalId: approval.id,
      decision: 'accept',
      answers: Object.fromEntries(questions.map(question => [
        question.id,
        { answers: answerValues(question, selectionOf(question), customOf(question)) },
      ])),
    });
  };

  const feedbackInputRef = useRef<HTMLTextAreaElement>(null);
  const toolName = typeof details.toolName === 'string' && details.toolName.trim()
    ? details.toolName
    : (typeof details.title === 'string' ? details.title : '');
  const command = typeof details.command === 'string'
    ? details.command
    : (typeof details.parsedCmd === 'string' ? details.parsedCmd : '');
  const filePath = typeof details.filePath === 'string'
    ? details.filePath
    : (typeof details.path === 'string' ? details.path : '');
  const reason = typeof details.reason === 'string' ? details.reason : '';
  const isPlanApproval = toolName === 'ExitPlanMode' || approval.method.toLowerCase().includes('plan');

  // 键盘数字快捷键：焦点不在文本输入框时，1..9 快速选择选项或允许/拒绝，Enter 提交已答完的问题。
  const keyHandlerRef = useRef<(event: globalThis.KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (event: globalThis.KeyboardEvent) => {
    if (busy || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
      return;
    }
    if (questions.length === 0) {
      if (isPlanApproval) {
        if (event.key === '1') {
          event.preventDefault();
          submit({ approvalId: approval.id, decision: 'accept', modeOverride: 'acceptEdits' });
        } else if (event.key === '2') {
          event.preventDefault();
          submit({ approvalId: approval.id, decision: 'accept', modeOverride: 'default' });
        }
        return;
      }
      if (event.key === '1') {
        event.preventDefault();
        submit({ approvalId: approval.id, decision: 'accept' });
      } else if (event.key === '2') {
        event.preventDefault();
        submit({ approvalId: approval.id, decision: 'decline' });
      }
      return;
    }
    if (event.key >= '1' && event.key <= '9') {
      const idx = Number(event.key) - 1;
      const targetQuestion = questions.find(q => selectionOf(q).length === 0 && !customOf(q).trim()) ?? questions[0];
      if (!targetQuestion) return;
      const opts = questionOptions(targetQuestion);
      if (idx < opts.length) {
        event.preventDefault();
        toggle(targetQuestion, opts[idx].label);
      }
    } else if (event.key === 'Enter' && allAnswered) {
      event.preventDefault();
      submitAnswers();
    }
  };

  useEffect(() => {
    if (!keyboardActive) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => keyHandlerRef.current(event);
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [keyboardActive]);

  if (questions.length === 0) {
    const declineWithFeedback = () => {
      submit({
        approvalId: approval.id,
        decision: 'decline',
        feedback: feedback.trim() || undefined,
      });
    };
    return (
      <div className="agent-approval-card">
        <div className="agent-approval-title">
          <Wrench aria-hidden="true" />
          <span>{isPlanApproval ? '规划审批：是否开始执行方案？' : `需要授权：${toolName || '工具调用'}`}</span>
          {keyboardActive && (
            <span className="agent-approval-hint">{isPlanApproval ? '选择执行模式或提出修改意见' : '按 1 允许 / 2 拒绝'}</span>
          )}
        </div>
        {filePath && <div className="agent-approval-path">{filePath}</div>}
        {command && <pre className="agent-approval-command">$ {command}</pre>}
        {reason && !command && <div className="agent-approval-reason">{reason}</div>}
        {isPlanApproval ? (
          <div className="agent-approval-actions agent-approval-plan-actions">
            <button className="agent-btn primary" disabled={busy}
              onClick={() => submit({ approvalId: approval.id, decision: 'accept', modeOverride: 'acceptEdits' })}>
              {keyboardActive && <kbd className="agent-approval-keycap">1</kbd>}批准并自动应用修改
            </button>
            <button className="agent-btn" disabled={busy}
              onClick={() => submit({ approvalId: approval.id, decision: 'accept', modeOverride: 'default' })}>
              {keyboardActive && <kbd className="agent-approval-keycap">2</kbd>}批准并逐步审批
            </button>
            <button className="agent-btn" disabled={busy}
              onClick={() => {
                setShowFeedback(true);
                window.requestAnimationFrame(() => feedbackInputRef.current?.focus());
              }}>
              提出修改意见
            </button>
          </div>
        ) : (
          <div className="agent-approval-actions">
            <button className="agent-btn primary" disabled={busy}
              onClick={() => submit({ approvalId: approval.id, decision: 'accept' })}>
              {keyboardActive && <kbd className="agent-approval-keycap">1</kbd>}允许
            </button>
            <button className="agent-btn" disabled={busy}
              onClick={declineWithFeedback}>
              {keyboardActive && <kbd className="agent-approval-keycap">2</kbd>}拒绝
            </button>
            <button className="agent-btn small" type="button" disabled={busy}
              onClick={() => setShowFeedback(v => !v)}>
              {showFeedback ? '收起意见' : '附带意见'}
            </button>
          </div>
        )}
        {(showFeedback || isPlanApproval) && (
          <div className="agent-approval-feedback">
            <textarea
              ref={feedbackInputRef}
              className="agent-approval-feedback-input"
              rows={2}
              value={feedback}
              disabled={busy}
              placeholder="输入修改意见或拒绝原因（Ctrl+Enter 提交并让模型按意见调整）…"
              onChange={e => setFeedback(e.target.value)}
              onKeyDown={e => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && feedback.trim()) {
                  e.preventDefault();
                  declineWithFeedback();
                }
              }}
            />
            {feedback.trim() && (
              <button type="button" className="agent-btn small" disabled={busy} onClick={declineWithFeedback}>
                发送修改意见
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const updateCustom = (question: Question, value: string) => {
    setCustomAnswers(previous => ({ ...previous, [question.id]: value }));
    // 单选时输入自定义回答即清空已选选项；多选允许两者并存。
    if (!question.multiSelect && value.trim()) {
      setSelected(previous => ({ ...previous, [question.id]: [] }));
    }
  };

  const handleCustomKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    if (allAnswered) {
      event.preventDefault();
      submitAnswers();
    }
  };

  return (
    <div className="agent-approval-card">
      <div className="agent-approval-title">
        <ShieldQuestion aria-hidden="true" />
        <span>需要你的决定</span>
        {questions.some(question => question.multiSelect) ? (
          <span className="agent-approval-hint">多选题可勾选多项{keyboardActive ? ' · 按 1-9 快选' : ''}</span>
        ) : (
          keyboardActive && questions.some(question => questionOptions(question).length > 0) && (
            <span className="agent-approval-hint">按 1-9 快选 · Enter 提交</span>
          )
        )}
      </div>
      {typeof details.message === 'string' && details.message.trim() !== '' && (
        <div className="agent-approval-reason">{details.message}</div>
      )}
      {questions.map((question, questionIndex) => {
        const options = questionOptions(question);
        const values = selectionOf(question);
        return (
          <div key={question.id} className="agent-approval-question">
            {question.header && <div className="agent-approval-header">{question.header}</div>}
            <div className="agent-approval-text">{question.question}</div>
            {options.length > 0 && (
              <div className="agent-approval-options">
                {options.map((option, optIndex) => {
                  const checked = values.includes(option.label);
                  return (
                    <button key={option.label} type="button"
                      disabled={busy}
                      className={`agent-approval-option${checked ? ' selected' : ''}`}
                      aria-pressed={checked}
                      onClick={() => toggle(question, option.label)}>
                      <span className="agent-approval-radio" data-multi={question.multiSelect === true}>
                        {checked ? <Check aria-hidden="true" /> : null}
                      </span>
                      {keyboardActive && optIndex < 9 && <kbd className="agent-approval-keycap">{optIndex + 1}</kbd>}
                      <span>
                        <span className="agent-approval-option-label">{option.label}</span>
                        {option.description && <span className="agent-approval-option-desc">{option.description}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            <label className="agent-approval-custom-row">
              <span>{options.length > 0 ? '其他回答' : '你的回答'}</span>
              <input
                className="agent-approval-custom"
                disabled={busy}
                value={customOf(question)}
                autoFocus={questionIndex === 0 && options.length === 0}
                placeholder={question.multiSelect && options.length > 0
                  ? '输入补充回答，可与选项同时提交'
                  : '输入自定义回答'}
                onChange={event => updateCustom(question, event.target.value)}
                onKeyDown={handleCustomKeyDown}
              />
            </label>
          </div>
        );
      })}
      <div className="agent-approval-actions">
        <button className="agent-btn" disabled={busy}
          onClick={() => submit({ approvalId: approval.id, decision: 'decline' })}>跳过</button>
        <button className="agent-btn primary" disabled={!allAnswered || busy} onClick={submitAnswers}>提交</button>
      </div>
    </div>
  );
}
