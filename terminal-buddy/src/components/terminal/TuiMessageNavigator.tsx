import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChatNodeRail, type ChatNode } from '../agent-chat/ChatNodeRail';
import { useAppStore } from '../../stores/appStore';
import { terminalAgentMessages } from '../../services/tauri/agentRelay';
import { getClaudeReplay, type ClaudeReplayMessage } from '../../services/tauri/claudeHistory';
import { getCodexReplay } from '../../services/tauri/codexHistory';
import { getAntigravityReplay } from '../../services/tauri/antigravityHistory';
import type { AgentSessionBinding } from '../../types';
import './TuiMessageNavigator.css';

export interface TuiTurnSummary {
  id: string;
  index: number;
  seq: number;
  userText: string;
  assistantText: string;
}

interface TuiMessageNavigatorProps {
  terminalId: string;
  isActive: boolean;
  visible: boolean;
  enabled: boolean;
  /** 每次终端内按回车时递增，用于触发新轮次转录刷新 */
  activityTick: number;
  /** 当前正在全屏 TUI 中自动滚屏定位的提示文案，null 表示空闲 */
  jumpingLabel: string | null;
  /** 取消正在进行的全屏 TUI 自动滚屏定位 */
  onCancelJump: () => void;
  /** 点击导轨节点时，在终端窗口内直接滚动定位到目标用户消息 */
  onJumpToTurn: (target: TuiTurnSummary, allTurns: TuiTurnSummary[]) => void;
}

const MAX_REPLAY_MESSAGES = 500;
const POLL_INTERVAL_MS = 6000;

function fetchReplayPage(binding: AgentSessionBinding, offset: number, limit: number) {
  if (binding.provider === 'codex') {
    return getCodexReplay(binding.sessionId, offset, limit);
  }
  if (binding.provider === 'antigravity') {
    return getAntigravityReplay(binding.sessionId, offset, limit);
  }
  return getClaudeReplay(binding.sessionId, offset, limit);
}

function buildTurnsFromReplay(messages: Pick<ClaudeReplayMessage, 'seq' | 'role' | 'text' | 'skillName'>[], sessionKey: string): TuiTurnSummary[] {
  const turns: TuiTurnSummary[] = [];
  let current: TuiTurnSummary | null = null;
  const assistantParts: string[] = [];

  const flushCurrent = () => {
    if (!current) return;
    current.assistantText = assistantParts.join('\n\n').trim();
    assistantParts.length = 0;
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      if (msg.skillName) continue;
      const text = (msg.text || '').trim();
      if (!text) continue;
      flushCurrent();
      current = {
        id: `${sessionKey}:${msg.seq}`,
        index: turns.length + 1,
        seq: msg.seq,
        userText: text,
        assistantText: '',
      };
      turns.push(current);
    } else if (msg.role === 'assistant' && current) {
      const text = (msg.text || '').trim();
      if (text) assistantParts.push(text);
    }
  }
  flushCurrent();
  return turns;
}

export const TuiMessageNavigator: FC<TuiMessageNavigatorProps> = ({
  terminalId,
  isActive,
  visible,
  enabled,
  activityTick,
  jumpingLabel,
  onCancelJump,
  onJumpToTurn,
}) => {
  const directBinding = useAppStore((s) => s.agentSessionBindings[terminalId]);
  const claudeId = useAppStore((s) => s.claudeSessionIds[terminalId]);
  const runtimeKind = useAppStore((s) => s.terminalActivities[terminalId]?.runtimeKind);
  const binding = useMemo<AgentSessionBinding | null>(() => directBinding
    ?? (claudeId ? { provider: 'claude', sessionId: claudeId } : null), [directBinding, claudeId]);
  const agentRunning = !!runtimeKind && runtimeKind !== 'shell';
  const shouldLoad = enabled && isActive && visible;

  const [turns, setTurns] = useState<TuiTurnSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const refreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setTurns([]);
    setActiveId(null);
  }, [terminalId, enabled]);

  useEffect(() => {
    if (!shouldLoad) return;
    let disposed = false;
    let inFlight = false;
    let confirmedAgent = false;
    const loadTurns = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      try {
        const readLive = async () => {
          // 已有终端级鉴权，按终端查找实时转录，不需要先收到前端会话绑定事件。
          const page = await terminalAgentMessages(terminalId, undefined, MAX_REPLAY_MESSAGES);
          confirmedAgent = !!page.session.sessionId;
          return page.session.mirror.available && confirmedAgent
            ? buildTurnsFromReplay(page.messages, `${page.session.provider}:${page.session.sessionId}`)
            : null;
        };
        let nextTurns = await readLive().catch(() => null);
        if (!nextTurns && binding) {
          const first = await fetchReplayPage(binding, 0, MAX_REPLAY_MESSAGES);
          const tail = first.total > MAX_REPLAY_MESSAGES
            ? await fetchReplayPage(binding, first.total - MAX_REPLAY_MESSAGES, MAX_REPLAY_MESSAGES)
            : first;
          nextTurns = buildTurnsFromReplay(tail.messages ?? [], `${binding.provider}:${binding.sessionId}`);
        }
        if (disposed || !nextTurns) return;
        const loadedTurns = nextTurns;
        setTurns((prev) => prev.length === loadedTurns.length
          && prev.every((item, i) => item.id === loadedTurns[i].id
            && item.userText === loadedTurns[i].userText
            && item.assistantText === loadedTurns[i].assistantText)
          ? prev : loadedTurns);
      } catch {
        // 转录尚未落盘，下次输入或轮询时重试。
      } finally {
        inFlight = false;
      }
    };
    refreshRef.current = () => { void loadTurns(); };
    void loadTurns();
    const timer = window.setInterval(() => {
      // 未运行 Agent 的普通 shell 不持续轮询，只在激活或提交后探测。
      if (binding || agentRunning || confirmedAgent) void loadTurns();
    }, POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      refreshRef.current = null;
      window.clearInterval(timer);
    };
  }, [shouldLoad, terminalId, binding, agentRunning]);

  useEffect(() => {
    if (!shouldLoad || activityTick === 0) return;
    const t1 = window.setTimeout(() => refreshRef.current?.(), 500);
    const t2 = window.setTimeout(() => refreshRef.current?.(), 1800);
    const t3 = window.setTimeout(() => refreshRef.current?.(), 4500);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
    };
  }, [shouldLoad, terminalId, activityTick]);

  const nodes = useMemo<ChatNode[]>(() => (
    turns.map((turn) => {
      const firstLine = turn.userText.split(/\r?\n/).find((l) => l.trim())?.trim() || `第 ${turn.index} 条消息`;
      return {
        id: turn.id,
        label: `#${turn.index} ${firstLine.slice(0, 48)}`,
        userText: turn.userText,
        assistantText: turn.assistantText || undefined,
      };
    })
  ), [turns]);

  const effectiveActiveId = turns.some((turn) => turn.id === activeId)
    ? activeId : (turns[turns.length - 1]?.id ?? null);

  const handleJump = useCallback((nodeId: string) => {
    const turn = turns.find((t) => t.id === nodeId);
    if (!turn) return;
    setActiveId(nodeId);
    onJumpToTurn(turn, turns);
  }, [turns, onJumpToTurn]);

  if (!enabled || nodes.length === 0) {
    return null;
  }

  return (
    <>
      <ChatNodeRail
        nodes={nodes}
        activeId={effectiveActiveId}
        onJump={handleJump}
        className="tui-node-rail"
      />
      {jumpingLabel && (
        <div className="tui-jump-status" role="status" aria-live="polite" onMouseDown={(e) => e.stopPropagation()}>
          <span>{jumpingLabel}</span>
          <button
            type="button"
            className="tui-jump-status-cancel"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onCancelJump();
            }}
          >
            取消
          </button>
        </div>
      )}
    </>
  );
};
