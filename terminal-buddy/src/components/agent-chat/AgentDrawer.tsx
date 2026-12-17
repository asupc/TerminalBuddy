import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { ChatMarkdown } from './ChatMarkdown';
import { PairedToolList } from './ToolCallCards';
import type { AiAgent, AiMessage } from '../../services/tauri';

/**
 * 子代理右侧 Sheet / Drawer：展示单个子代理的完整工作过程。
 *
 * - 按 `subagentKey` 过滤父组件已持有的 `messages`（旧会话无分组键时按子代理名回落）；
 * - 内部连续工具调用复用 `PairedToolList`（Bash 终端条、Edit 行内 Diff、Read 探索组），告别原始 JSON；
 * - 桌面宽屏支持左缘拖拽调宽（340px–720px），窄屏（< 640px）由 CSS 铺满宽度；
 * - 运行中自动流式贴底，用户上翻阅读时暂停贴底。
 */

const DEFAULT_WIDTH = 460;
const MIN_WIDTH = 340;
const MAX_WIDTH = 740;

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
  const stickRef = useRef(true);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [resizing, setResizing] = useState(false);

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

  // 打开或切换子代理时重置贴底并聚焦关闭按钮。
  useEffect(() => {
    stickRef.current = true;
    closeRef.current?.focus();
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
  const startResize = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    setResizing(true);
    const onMove = (moveEvent: MouseEvent) => {
      const delta = startX - moveEvent.clientX;
      const maxAllowed = Math.min(MAX_WIDTH, Math.round(window.innerWidth * 0.82));
      setWidth(Math.min(maxAllowed, Math.max(MIN_WIDTH, startWidth + delta)));
    };
    const onUp = () => {
      setResizing(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [width]);

  // Esc 关闭。监听挂在 document 上：焦点可能落在抽屉内的任意元素。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const endedAt = agent.endedAt ?? Date.now();
  const duration = agent.durationMs ?? (isRunning ? null : (agent.startedAt > 0 ? endedAt - agent.startedAt : null));
  const meta = [
    agent.description,
    agent.startedAt > 0 ? `开始 ${formatClock(agent.startedAt)}` : null,
    duration != null ? `耗时 ${durationText(duration)}` : null,
    agent.toolUses != null ? `${agent.toolUses} 次工具` : null,
    agent.depth > 1 ? `深度 ${agent.depth}` : null,
  ].filter((item): item is string => Boolean(item && item.trim()));

  return (
    <aside
      className={`agent-drawer${resizing ? ' resizing' : ''}`}
      style={{ width: `min(${width}px, 82%)` }}
      aria-label={`${agent.name} 的工作过程`}
    >
      <div
        className="agent-drawer-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整子代理面板宽度"
        onMouseDown={startResize}
      />
      <div className="agent-drawer-head">
        <span className={`agent-drawer-dot ${agent.status}`} aria-hidden="true" />
        <span className="agent-drawer-name">{agent.name}</span>
        {agent.model && <span className="agent-drawer-model" title={agent.model}>{agent.model}</span>}
        <span className={`agent-drawer-badge ${agent.status}`}>{statusText(agent.status)}</span>
        <span className="agent-drawer-spacer" />
        <button ref={closeRef} type="button" className="agent-drawer-close" onClick={onClose} aria-label="关闭子代理面板" title="关闭 (Esc)">
          <X aria-hidden="true" />
        </button>
      </div>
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
      {siblings && siblings.length > 1 && onSwitchAgent && (
        <div className="agent-drawer-siblings" role="tablist" aria-label="切换子代理">
          {siblings.map(item => {
            const active = item.taskId === agent.taskId;
            return (
              <button
                key={item.taskId}
                type="button"
                role="tab"
                aria-selected={active}
                className={`agent-drawer-sibling${active ? ' active' : ''}`}
                onClick={() => { if (!active) onSwitchAgent(item); }}
                title={item.description ?? item.name}
              >
                <span className={`agent-drawer-dot ${item.status}`} aria-hidden="true" />
                <span>{item.name}</span>
              </button>
            );
          })}
        </div>
      )}
      {meta.length > 0 && (
        <div className="agent-drawer-meta">
          {meta.map(text => <span key={text}>{text}</span>)}
        </div>
      )}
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
        {own.length === 0 && agent.summary && (
          <div className="agent-drawer-row">
            <div className="agent-drawer-bubble assistant">
              <ChatMarkdown text={agent.summary} />
            </div>
          </div>
        )}
        {own.length === 0 && !agent.summary && <div className="agent-drawer-empty">该子代理尚未产生输出</div>}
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
                />
              </div>
            </div>
          )
        ))}
      </div>
    </aside>
  );
});
