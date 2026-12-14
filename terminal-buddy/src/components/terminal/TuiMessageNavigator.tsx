import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChatNodeRail, type ChatNode } from '../agent-chat/ChatNodeRail';
import { useAppStore } from '../../stores/appStore';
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

function buildTurnsFromReplay(messages: ClaudeReplayMessage[]): TuiTurnSummary[] {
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
        id: `tui-turn-${msg.seq}`,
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
  const binding = useAppStore((s) => {
    const direct = s.agentSessionBindings[terminalId];
    if (direct) return direct;
    const claudeId = s.claudeSessionIds[terminalId];
    return claudeId ? { provider: 'claude' as const, sessionId: claudeId } : null;
  });

  const [turns, setTurns] = useState<TuiTurnSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const loadTurns = useCallback(async () => {
    if (!enabled || !binding || inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const first = await fetchReplayPage(binding, 0, MAX_REPLAY_MESSAGES);
      let messages = first.messages ?? [];
      if (first.total > MAX_REPLAY_MESSAGES) {
        const tailOffset = Math.max(0, first.total - MAX_REPLAY_MESSAGES);
        const tail = await fetchReplayPage(binding, tailOffset, MAX_REPLAY_MESSAGES);
        messages = tail.messages ?? messages;
      }
      const nextTurns = buildTurnsFromReplay(messages);
      setTurns((prev) => {
        if (
          prev.length === nextTurns.length
          && prev.every((item, i) => (
            item.id === nextTurns[i].id
            && item.userText === nextTurns[i].userText
            && item.assistantText === nextTurns[i].assistantText
          ))
        ) {
          return prev;
        }
        return nextTurns;
      });
    } catch {
      // 刚启动的会话转录文件尚未落盘时静默等待下一次刷新
    } finally {
      inFlightRef.current = false;
    }
  }, [enabled, binding]);

  useEffect(() => {
    if (!enabled || !binding) {
      setTurns([]);
      setActiveId(null);
      return;
    }
    void loadTurns();
  }, [enabled, binding?.provider, binding?.sessionId, loadTurns]);

  useEffect(() => {
    if (!enabled || !binding || activityTick === 0) return;
    const t1 = window.setTimeout(() => { void loadTurns(); }, 1200);
    const t2 = window.setTimeout(() => { void loadTurns(); }, 4000);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [enabled, binding?.provider, binding?.sessionId, activityTick, loadTurns]);

  useEffect(() => {
    if (!enabled || !binding || !isActive || !visible) return;
    const timer = window.setInterval(() => {
      void loadTurns();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, binding?.provider, binding?.sessionId, isActive, visible, loadTurns]);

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

  const effectiveActiveId = activeId ?? (turns.length > 0 ? turns[turns.length - 1].id : null);

  const handleJump = useCallback((nodeId: string) => {
    const turn = turns.find((t) => t.id === nodeId);
    if (!turn) return;
    setActiveId(nodeId);
    onJumpToTurn(turn, turns);
  }, [turns, onJumpToTurn]);

  if (!enabled || !binding || nodes.length === 0) {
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
