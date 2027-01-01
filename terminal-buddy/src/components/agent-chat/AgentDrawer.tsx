import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ExternalLink, Send, Square, X } from 'lucide-react';
import { ChatMarkdown } from './ChatMarkdown';
import { PairedToolList } from './ToolCallCards';
import { ApprovalCard } from './ApprovalCard';
import { AgentIcon } from './AgentIcon';
import {
  AI_SESSION_UPDATE_EVENT,
  aiSessionAnswer,
  aiSessionGet,
  aiSessionSend,
  aiSessionStop,
  listenTauri,
  type AiAgent,
  type AiMessage,
  type AiSession,
  type AiSessionUpdateFrame,
  type AnswerAiApproval,
} from '../../services/tauri';
import { adoptAiSessionSnapshot, mergeAiSessionUpdate } from '../../utils/aiSessionMerge';
import { openExistingAgentSession } from '../../utils/openAgentChat';
import { delegationRoleLabel } from './agentDispatchDraft';

/**
 * 子代理右侧 Sheet / Drawer：展示子代理列表与完整工作过程。
 *
 * - 按 `subagentKey` 过滤父组件已持有的 `messages`（旧会话无分组键时按子代理名回落）；
 * - 内部连续工具调用复用 `PairedToolList`（Bash 终端条、Edit 行内 Diff、Read 探索组），告别原始 JSON；
 * - 存在多个子代理时，左侧提供纵向选项卡列表，点击切换右侧详情；
 * - 桌面宽屏支持左缘拖拽调宽，窄屏（< 720px）铺满宽度并退化为上下堆叠；
 * - 运行中自动流式贴底，用户上翻阅读时暂停贴底。
 */

const DEFAULT_SINGLE_WIDTH = 620;
const DEFAULT_MULTI_WIDTH = 840;
const MIN_SINGLE_WIDTH = 420;
const MIN_MULTI_WIDTH = 560;
const MAX_WIDTH = 1200;

function formatClock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function durationText(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}m${seconds}s` : `${total}s`;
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
function statusText(status: string): string {
  return STATUS_TEXT[status] ?? status;
}

/** 运行中子代理的活动/停滞状态行：每 5 秒检查最近活动时间，超过 30 秒提示静默。 */
const SubagentLiveBar = memo(function SubagentLiveBar({ currentAction, lastActivityAt }: {
  currentAction?: string | null;
  lastActivityAt?: number | null;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);
  const idleSec = lastActivityAt ? Math.max(0, Math.floor((now - lastActivityAt) / 1000)) : 0;
  const stalled = idleSec >= 30;
  if (!currentAction && !stalled) return null;
  return (
    <div className={`agent-drawer-live${stalled ? ' stalled' : ''}`}>
      {currentAction && <span className="agent-drawer-live-action">正在执行：{currentAction}</span>}
      {stalled && <span className="agent-drawer-live-stall">已静默 {idleSec}s</span>}
    </div>
  );
});

type DrawerSegment =
  | { kind: 'tools'; id: string; messages: AiMessage[] }
  | { kind: 'message'; message: AiMessage };

interface Props {
  agent: AiAgent;
  /** 该子代理的分组键（`{turn}:{parent}`）；为空时不筛选任何消息。 */
  subagentKey: string | null;
  messages: AiMessage[];
  projectPath?: string;
  onClose: () => void;
  /** 同会话内可切换的其他子代理列表。 */
  siblings?: AiAgent[];
  onSwitchAgent?: (agent: AiAgent) => void;
  /** 主会话正在等待审批时在抽屉顶部提示并返回主会话。 */
  parentNeedsApproval?: boolean;
  onJumpToApproval?: () => void;
}

function tabDurationLabel(item: AiAgent): string {
  const active = item.status === 'running' || item.status === 'pending' || item.status === 'paused';
  if (active) return statusText(item.status);
  const ms = item.durationMs ?? (item.startedAt > 0 && item.endedAt ? item.endedAt - item.startedAt : null);
  if (ms != null) return durationText(ms);
  return statusText(item.status);
}

function tabSubtitle(item: AiAgent): string | null {
  const desc = item.description?.trim();
  if (desc && desc !== item.name.trim()) return desc;
  const active = item.status === 'running' || item.status === 'pending' || item.status === 'paused';
  if (active && item.currentAction?.trim()) return item.currentAction.trim();
  if (item.model?.trim()) return item.model.trim();
  return null;
}


/** 可交互委托子会话视图：完整消息流 + 内联审批卡（支持附意见）+ 底部插话输入框。 */
function DelegatedChildBody({ childSessionId, projectPath }: { childSessionId: string; projectPath?: string }) {
  const [child, setChild] = useState<AiSession | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const composingRef = useRef(false);
  const activeIdRef = useRef(childSessionId);
  const mountedRef = useRef(true);
  activeIdRef.current = childSessionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    let disposed = false;
    let resyncTimer: number | null = null;
    stickRef.current = true;
    setChild(null);
    setActionError(null);
    setDraft('');
    const fetchChild = () => {
      aiSessionGet(childSessionId)
        .then(snap => { if (!disposed && snap.id === childSessionId) setChild(prev => adoptAiSessionSnapshot(prev, snap)); })
        .catch(reason => { if (!disposed) setActionError(String(reason)); });
    };
    const scheduleResync = () => {
      if (disposed) return;
      if (resyncTimer !== null) window.clearTimeout(resyncTimer);
      resyncTimer = window.setTimeout(() => {
        resyncTimer = null;
        if (!disposed) fetchChild();
      }, 200);
    };
    fetchChild();
    const unlisten = listenTauri<AiSessionUpdateFrame>(AI_SESSION_UPDATE_EVENT, frame => {
      if (disposed || frame.session.id !== childSessionId) return;
      setChild(prev => mergeAiSessionUpdate(prev, frame));
    });
    const unlistenResync = listenTauri('web-resync', scheduleResync);
    const unlistenConnected = listenTauri('web-connected', scheduleResync);
    return () => {
      disposed = true;
      if (resyncTimer !== null) window.clearTimeout(resyncTimer);
      void unlisten.then(off => off()).catch(() => {});
      void unlistenResync.then(off => off()).catch(() => {});
      void unlistenConnected.then(off => off()).catch(() => {});
    };
  }, [childSessionId]);

  const messages = useMemo(() => child?.messages ?? [], [child?.messages]);
  useEffect(() => {
    if (!stickRef.current) return;
    const node = bodyRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages.length, messages[messages.length - 1]?.text]);

  const segments = useMemo<DrawerSegment[]>(() => {
    const result: DrawerSegment[] = [];
    for (const msg of messages) {
      if (msg.todo) continue;
      if (msg.role === 'tool') {
        const last = result[result.length - 1];
        if (last?.kind === 'tools') last.messages.push(msg);
        else result.push({ kind: 'tools', id: `cdtools-${msg.id}`, messages: [msg] });
      } else {
        result.push({ kind: 'message', message: msg });
      }
    }
    return result;
  }, [messages]);

  const isChildRunning = child?.status === 'running' || child?.status === 'background' || child?.status === 'stopping';

  const handleAnswer = useCallback(async (input: AnswerAiApproval): Promise<boolean> => {
    const targetId = childSessionId;
    try {
      setActionError(null);
      await aiSessionAnswer(targetId, input);
      if (!mountedRef.current || activeIdRef.current !== targetId) return true;
      setChild(prev => prev && prev.id === targetId ? { ...prev, approvals: prev.approvals.filter(item => item.id !== input.approvalId) } : prev);
      return true;
    } catch (reason) {
      if (mountedRef.current && activeIdRef.current === targetId) setActionError(String(reason));
      return false;
    }
  }, [childSessionId]);

  const handleSend = useCallback(async () => {
    const text = draft.trim();
    if (!text || sending) return;
    const targetId = childSessionId;
    setSending(true);
    setActionError(null);
    try {
      const snap = await aiSessionSend(targetId, {
        text,
        requestId: crypto.randomUUID(),
        steer: true,
      });
      if (!mountedRef.current || activeIdRef.current !== targetId) return;
      setChild(prev => adoptAiSessionSnapshot(prev, snap));
      setDraft('');
      stickRef.current = true;
    } catch (reason) {
      if (mountedRef.current && activeIdRef.current === targetId) setActionError(String(reason));
    } finally {
      if (mountedRef.current && activeIdRef.current === targetId) setSending(false);
    }
  }, [childSessionId, draft, sending]);

  return (
    <>
      <div
        className="agent-drawer-body"
        ref={bodyRef}
        onScroll={() => {
          const node = bodyRef.current;
          if (node) stickRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
        }}
      >
        {agentPromptHeader(child)}
        {segments.map((segment, index) => {
          if (segment.kind === 'tools') {
            return (
              <PairedToolList
                key={segment.id}
                messages={segment.messages}
                projectPath={projectPath}
                isTailRunning={isChildRunning && index === segments.length - 1}
              />
            );
          }
          const message = segment.message;
          if (message.modelSwitch || message.systemNotice) {
            return <div key={message.id} className="agent-drawer-deleg-sysline">{message.text}</div>;
          }
          return (
            <div key={message.id} className={`agent-drawer-row ${message.role}`}>
              {message.role === 'assistant' && message.agentProvider && (
                <span className={`agent-provider-badge provider-${message.agentProvider}`}>
                  <AgentIcon provider={message.agentProvider} />
                </span>
              )}
              <div className={`agent-drawer-bubble ${message.role}`}>
                <ChatMarkdown text={message.text} streaming={isChildRunning && index === segments.length - 1} projectPath={projectPath} />
              </div>
            </div>
          );
        })}
        {messages.length === 0 && (
          <div className="agent-drawer-empty">{child ? '该子会话暂无聊天记录' : '正在加载子会话…'}</div>
        )}
        {isChildRunning && (
          <div className="agent-drawer-live"><span className="agent-drawer-live-action">子会话正在执行，可直接输入插话引导方向…</span></div>
        )}
      </div>

      {(child?.approvals?.length ?? 0) > 0 && (
        <div className="agent-drawer-child-approvals" role="region" aria-label="子会话待审批">
          {child!.approvals.map(approval => (
            <ApprovalCard
              key={approval.id}
              approval={approval}
              onAnswer={handleAnswer}
              keyboardActive={false}
            />
          ))}
        </div>
      )}
      {actionError && <div className="agent-drawer-deleg-error" role="alert">{actionError}</div>}
      <div className="agent-drawer-deleg-footer">
        <textarea
          className="agent-drawer-deleg-input"
          value={draft}
          rows={1}
          placeholder="向该子会话插话或下达返工指令…（Enter 发送，Shift+Enter 换行）"
          aria-label="向子会话发送指令"
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            const isIme = composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229;
            if (event.key === 'Enter' && !event.shiftKey && !isIme) {
              event.preventDefault();
              void handleSend();
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              event.nativeEvent.stopPropagation();
              (event.currentTarget as HTMLTextAreaElement).blur();
            }
          }}
        />
        <button type="button" className="agent-drawer-deleg-send" disabled={sending || !draft.trim()} onClick={() => { void handleSend(); }} title="发送给子会话">
          <Send size={13} aria-hidden="true" />
        </button>
      </div>
    </>
  );
}

function agentPromptHeader(child: AiSession | null) {
  if (!child) return null;
  return (
    <div className="agent-drawer-deleg-origin">
      {child.delegatedFrom && <span>角色：{delegationRoleLabel(child.delegatedFrom.role)} · 独立子会话（{child.provider}）</span>}
      {child.planMode && <span className="agent-drawer-deleg-plan">Plan 只读模式</span>}
    </div>
  );
}

export const AgentDrawer = memo(function AgentDrawer({
  agent,
  subagentKey,
  messages,
  projectPath,
  onClose,
  siblings,
  onSwitchAgent,
  parentNeedsApproval,
  onJumpToApproval,
}: Props) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const stickRef = useRef(true);
  const [customWidth, setCustomWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);

  const tabItems = useMemo<AiAgent[]>(() => {
    if (!siblings || siblings.length <= 1 || !onSwitchAgent) return [];
    const hasCurrent = siblings.some(item => item.taskId === agent.taskId);
    return hasCurrent ? siblings : [agent, ...siblings];
  }, [siblings, onSwitchAgent, agent]);

  const hasVerticalTabs = tabItems.length > 1;
  const minWidth = hasVerticalTabs ? MIN_MULTI_WIDTH : MIN_SINGLE_WIDTH;
  const defaultWidth = hasVerticalTabs ? DEFAULT_MULTI_WIDTH : DEFAULT_SINGLE_WIDTH;
  const width = customWidth != null ? Math.max(minWidth, Math.min(MAX_WIDTH, customWidth)) : defaultWidth;

  const own = useMemo(() => {
    if (subagentKey) return messages.filter(message => message.subagentKey === subagentKey);
    return messages.filter(message => !message.subagentKey && message.subagent === agent.name);
  }, [messages, subagentKey, agent.name]);

  // 将抽屉内连续工具消息合并为段，交给 PairedToolList 配对渲染（与主流程一致）。
  const segments = useMemo<DrawerSegment[]>(() => {
    const result: DrawerSegment[] = [];
    for (const msg of own) {
      if (msg.role === 'tool') {
        const last = result[result.length - 1];
        if (last?.kind === 'tools') last.messages.push(msg);
        else result.push({ kind: 'tools', id: `dtools-${msg.id}`, messages: [msg] });
      } else {
        result.push({ kind: 'message', message: msg });
      }
    }
    return result;
  }, [own]);

  const isRunning = agent.status === 'running' || agent.status === 'pending' || agent.status === 'paused';

  // 首次打开抽屉时聚焦关闭按钮；切换子代理时只重置贴底，避免抢走纵向选项卡的键盘焦点。
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    stickRef.current = true;
    const node = bodyRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [agent.taskId]);

  // 运行中流式输出到达时若处于底部，自动平滑跟随。
  useEffect(() => {
    if (!stickRef.current) return;
    const node = bodyRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [own.length, own[own.length - 1]?.text]);

  const onBodyScroll = useCallback(() => {
    const node = bodyRef.current;
    if (!node) return;
    stickRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
  }, []);

  // 宽屏左缘拖拽调宽。
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    resizeCleanupRef.current?.();
  }, []);

  const startResize = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    resizeCleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = width;
    setResizing(true);
    const onMove = (moveEvent: MouseEvent) => {
      const delta = startX - moveEvent.clientX;
      const maxAllowed = Math.min(MAX_WIDTH, Math.round(window.innerWidth * 0.92));
      setCustomWidth(Math.min(maxAllowed, Math.max(minWidth, startWidth + delta)));
    };
    const cleanup = () => {
      setResizing(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      window.removeEventListener('blur', cleanup);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
    window.addEventListener('blur', cleanup);
  }, [minWidth, width]);

  // Esc 关闭。监听挂在 document 上：焦点在输入框内时仅交由输入框处理，避免误关抽屉丢草稿。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return;
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!onSwitchAgent || tabItems.length <= 1) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') nextIndex = (index + 1) % tabItems.length;
    else if (event.key === 'ArrowUp') nextIndex = (index - 1 + tabItems.length) % tabItems.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabItems.length - 1;
    if (nextIndex == null) return;
    event.preventDefault();
    const target = tabItems[nextIndex];
    if (target) {
      onSwitchAgent(target);
      tabRefs.current[nextIndex]?.focus();
    }
  }, [onSwitchAgent, tabItems]);

  const endedAt = agent.endedAt ?? Date.now();
  const duration = agent.durationMs ?? (isRunning ? null : (agent.startedAt > 0 ? endedAt - agent.startedAt : null));
  const trimmedName = agent.name.trim();
  const trimmedDesc = agent.description?.trim() || '';
  const trimmedSummary = agent.summary?.trim() || '';
  const showSummaryBubble = Boolean(
    trimmedSummary && trimmedSummary !== trimmedName && trimmedSummary !== trimmedDesc,
  );
  const meta = [
    trimmedDesc && trimmedDesc !== trimmedName ? trimmedDesc : null,
    agent.startedAt > 0 ? `开始 ${formatClock(agent.startedAt)}` : null,
    duration != null ? `耗时 ${durationText(duration)}` : null,
    agent.toolUses != null ? `${agent.toolUses} 次工具` : null,
    agent.depth > 1 ? `深度 ${agent.depth}` : null,
  ].filter((item): item is string => Boolean(item && item.trim()));

  const runningTabCount = useMemo(
    () => tabItems.filter(item => item.status === 'running' || item.status === 'pending' || item.status === 'paused').length,
    [tabItems],
  );

  return (
    <aside
      className={`agent-drawer${hasVerticalTabs ? ' has-tabs' : ''}${resizing ? ' resizing' : ''}`}
      style={{ width: `min(${width}px, 92%)` }}
      aria-label={`${agent.name} 的工作过程`}
    >
      <div
        className="agent-drawer-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整子代理面板宽度"
        onMouseDown={startResize}
      />
      <div className="agent-drawer-shell">
        {hasVerticalTabs && onSwitchAgent && (
          <div className="agent-drawer-rail">
            <div className="agent-drawer-rail-head">
              <span>子代理</span>
              <span className="agent-drawer-rail-count">
                {runningTabCount > 0 ? `${runningTabCount}/${tabItems.length}` : tabItems.length}
              </span>
            </div>
            <div
              className="agent-drawer-tabs"
              role="tablist"
              aria-label="切换子代理"
              aria-orientation="vertical"
            >
              {tabItems.map((item, index) => {
                const active = item.taskId === agent.taskId;
                const subtitle = tabSubtitle(item);
                const tooltip = [item.name, item.description, item.model].filter(Boolean).join(' · ');
                return (
                  <button
                    key={item.taskId}
                    ref={el => { tabRefs.current[index] = el; }}
                    type="button"
                    role="tab"
                    id={`agent-drawer-tab-${item.taskId}`}
                    aria-selected={active}
                    aria-controls="agent-drawer-detail-panel"
                    tabIndex={active ? 0 : -1}
                    className={`agent-drawer-tab${active ? ' active' : ''}`}
                    onClick={() => { if (!active) onSwitchAgent(item); }}
                    onKeyDown={event => handleTabKeyDown(event, index)}
                    title={tooltip}
                  >
                    <span className="agent-drawer-tab-top">
                      <span className={`agent-drawer-dot ${item.status}`} aria-hidden="true" />
                      <span className="agent-drawer-tab-name">{item.name}</span>
                      <span className="agent-drawer-tab-meta">{tabDurationLabel(item)}</span>
                    </span>
                    {subtitle && <span className="agent-drawer-tab-desc">{subtitle}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div
          id="agent-drawer-detail-panel"
          className="agent-drawer-main"
          role={hasVerticalTabs ? 'tabpanel' : undefined}
          aria-labelledby={hasVerticalTabs ? `agent-drawer-tab-${agent.taskId}` : undefined}
        >
          <div className="agent-drawer-head">
            <span className={`agent-drawer-dot ${agent.status}`} aria-hidden="true" />
            <span className="agent-drawer-name" title={agent.name}>{agent.name}</span>
            {agent.model && <span className="agent-drawer-model" title={agent.model}>{agent.model}</span>}
            <span className={`agent-drawer-badge ${agent.status}`}>{statusText(agent.status)}</span>
            <span className="agent-drawer-spacer" />
            {agent.origin === 'delegated' && agent.childSessionId && (
              <>
                <button
                  type="button"
                  className="agent-drawer-ico-btn"
                  title="在独立标签页打开该子会话"
                  onClick={() => {
                    const id = agent.childSessionId;
                    if (!id) return;
                    aiSessionGet(id).then(openExistingAgentSession).catch(() => {});
                  }}
                >
                  <ExternalLink size={11} aria-hidden="true" />
                  <span>独立标签页</span>
                </button>
                <button
                  type="button"
                  className="agent-drawer-ico-btn"
                  title="停止该子会话当前执行"
                  onClick={() => { const id = agent.childSessionId; if (id) void aiSessionStop(id).catch(() => {}); }}
                >
                  <Square size={11} aria-hidden="true" />
                  <span>停止</span>
                </button>
              </>
            )}
            <button ref={closeRef} type="button" className="agent-drawer-close" onClick={onClose} aria-label="关闭子代理面板" title="关闭 (Esc)">
              <X aria-hidden="true" />
            </button>
          </div>
          {(agent.attemptNo != null || agent.logicalTaskId || agent.worktreeBaseCommit || agent.deliveryState) && (
            <div className="agent-drawer-orch-meta" data-testid="agent-drawer-orchestration-meta">
              {agent.attemptNo != null && <span className="agent-drawer-orch-tag">编排尝试 #{agent.attemptNo}</span>}
              {agent.logicalTaskId && <span>逻辑任务 <code>{agent.logicalTaskId}</code></span>}
              {agent.worktreeBaseCommit && <span>Worktree 起始提交 <code>{agent.worktreeBaseCommit.slice(0, 10)}</code></span>}
              {agent.worktreeStage && <span>阶段 {agent.worktreeStage}</span>}
              {agent.deliveryState && <span>交付 {agent.deliveryState}</span>}
              <span className="agent-drawer-orch-hint">重试会创建新尝试，不会续用旧子会话</span>
            </div>
          )}
          {parentNeedsApproval && (
            <div className="agent-drawer-approval-banner" role="alert">
              <AlertTriangle aria-hidden="true" />
              <span>主会话正在等待你的审批</span>
              {onJumpToApproval && (
                <button type="button" className="agent-btn small primary" onClick={onJumpToApproval}>
                  前往处理
                </button>
              )}
            </div>
          )}
          {meta.length > 0 && (
            <div className="agent-drawer-meta">
              {meta.map((text, index) => <span key={`${index}-${text}`}>{text}</span>)}
            </div>
          )}
          {agent.origin === 'delegated' && agent.childSessionId ? (
            <DelegatedChildBody key={agent.childSessionId} childSessionId={agent.childSessionId} projectPath={projectPath} />
          ) : (
            <>
          {isRunning && (
            <SubagentLiveBar
              currentAction={agent.currentAction}
              lastActivityAt={agent.lastActivityAt ?? agent.startedAt}
            />
          )}
          <div className="agent-drawer-body" ref={bodyRef} onScroll={onBodyScroll}>
            {agent.prompt && (
              <details className="agent-drawer-prompt">
                <summary>初始任务 Prompt</summary>
                <pre>{agent.prompt}</pre>
              </details>
            )}
            {own.length === 0 && showSummaryBubble && (
              <div className="agent-drawer-row">
                <div className="agent-drawer-bubble assistant">
                  <ChatMarkdown text={trimmedSummary} />
                </div>
              </div>
            )}
            {own.length === 0 && !showSummaryBubble && (
              <div className="agent-drawer-empty">
                {isRunning ? '该子代理尚未产生输出' : '暂无子代理执行详情（可能为未记录输出的历史或后台任务）'}
              </div>
            )}
            {segments.map((segment, index) => (
              segment.kind === 'tools' ? (
                <PairedToolList
                  key={segment.id}
                  messages={segment.messages}
                  projectPath={projectPath}
                  isTailRunning={isRunning && index === segments.length - 1}
                />
              ) : (
                <div key={segment.message.id} className="agent-drawer-row">
                  <div className={`agent-drawer-bubble ${segment.message.role}`}>
                    <ChatMarkdown
                      text={segment.message.text}
                      streaming={isRunning && index === segments.length - 1}
                      projectPath={projectPath}
                    />
                  </div>
                </div>
              )
            ))}
          </div>
            </>
          )}
        </div>
      </div>
    </aside>
  );
});
