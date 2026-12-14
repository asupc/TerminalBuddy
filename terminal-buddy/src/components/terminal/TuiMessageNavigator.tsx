import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Copy, X } from 'lucide-react';
import { ChatNodeRail, type ChatNode } from '../agent-chat/ChatNodeRail';
import { ChatMarkdown } from '../agent-chat/ChatMarkdown';
import { useAppStore } from '../../stores/appStore';
import { getClaudeReplay, type ClaudeReplayMessage, type ClaudeReplayTool } from '../../services/tauri/claudeHistory';
import { getCodexReplay } from '../../services/tauri/codexHistory';
import { getAntigravityReplay } from '../../services/tauri/antigravityHistory';
import { writeDesktopClipboardText } from '../../services/tauri';
import type { AgentSessionBinding } from '../../types';
import './TuiMessageNavigator.css';

interface TuiTurn {
  id: string;
  index: number;
  seq: number;
  timestamp: number | null;
  userText: string;
  assistantText: string;
  tools: ClaudeReplayTool[];
}

interface TuiMessageNavigatorProps {
  terminalId: string;
  inAltBuffer: boolean;
  isActive: boolean;
  visible: boolean;
  enabled: boolean;
  /** 每次终端内按回车时递增，用于触发新轮次转录刷新 */
  activityTick: number;
  /** 普通缓冲区下尝试直接滚到对应用户消息所在行，命中返回 true */
  onJumpNormalLine: (userText: string) => boolean;
  /** 关闭抽屉后把焦点还给终端 */
  onFocusTerminal: () => void;
}

const MAX_REPLAY_MESSAGES = 500;
const POLL_INTERVAL_MS = 6000;

const PROVIDER_LABEL: Record<AgentSessionBinding['provider'], string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

function fetchReplayPage(binding: AgentSessionBinding, offset: number, limit: number) {
  if (binding.provider === 'codex') {
    return getCodexReplay(binding.sessionId, offset, limit);
  }
  if (binding.provider === 'antigravity') {
    return getAntigravityReplay(binding.sessionId, offset, limit);
  }
  return getClaudeReplay(binding.sessionId, offset, limit);
}

function buildTurnsFromReplay(messages: ClaudeReplayMessage[]): TuiTurn[] {
  const turns: TuiTurn[] = [];
  let current: TuiTurn | null = null;
  const assistantParts: string[] = [];

  const flushCurrent = () => {
    if (!current) return;
    current.assistantText = assistantParts.join('\n\n').trim();
    assistantParts.length = 0;
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      // 跳过纯技能展开注入块，只保留真正的用户输入轮次
      if (msg.skillName) continue;
      const text = (msg.text || '').trim();
      if (!text) continue;
      flushCurrent();
      current = {
        id: `tui-turn-${msg.seq}`,
        index: turns.length + 1,
        seq: msg.seq,
        timestamp: msg.timestamp ?? null,
        userText: text,
        assistantText: '',
        tools: [],
      };
      turns.push(current);
    } else if (msg.role === 'assistant' && current) {
      const text = (msg.text || '').trim();
      if (text) assistantParts.push(text);
      if (msg.tools && msg.tools.length > 0) {
        current.tools.push(...msg.tools);
      }
    }
  }
  flushCurrent();
  return turns;
}

function formatTurnTime(ts: number | null): string {
  if (!ts) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const TuiMessageNavigator: FC<TuiMessageNavigatorProps> = ({
  terminalId,
  inAltBuffer,
  isActive,
  visible,
  enabled,
  activityTick,
  onJumpNormalLine,
  onFocusTerminal,
}) => {
  const binding = useAppStore((s) => {
    const direct = s.agentSessionBindings[terminalId];
    if (direct) return direct;
    const claudeId = s.claudeSessionIds[terminalId];
    return claudeId ? { provider: 'claude' as const, sessionId: claudeId } : null;
  });

  const [turns, setTurns] = useState<TuiTurn[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [drawerTurnId, setDrawerTurnId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<'user' | 'assistant' | null>(null);

  const inFlightRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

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
            && item.tools.length === nextTurns[i].tools.length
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

  // 绑定变化或开关切换时重新拉取；无绑定或关闭时清空状态
  useEffect(() => {
    if (!enabled || !binding) {
      setTurns([]);
      setDrawerTurnId(null);
      setActiveId(null);
      return;
    }
    void loadTurns();
  }, [enabled, binding?.provider, binding?.sessionId, loadTurns]);

  // 用户在终端内回车提交消息后，延迟刷新两次以捕捉新问题与回复
  useEffect(() => {
    if (!enabled || !binding || activityTick === 0) return;
    const t1 = window.setTimeout(() => { void loadTurns(); }, 1200);
    const t2 = window.setTimeout(() => { void loadTurns(); }, 4000);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [enabled, binding?.provider, binding?.sessionId, activityTick, loadTurns]);

  // 仅在当前标签激活且可见时低频轮询，保持回复摘要同步
  useEffect(() => {
    if (!enabled || !binding || !isActive || !visible) return;
    const timer = window.setInterval(() => {
      void loadTurns();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, binding?.provider, binding?.sessionId, isActive, visible, loadTurns]);

  // Esc 关闭轻量抽屉并把焦点还给终端
  useEffect(() => {
    if (!drawerTurnId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDrawerTurnId(null);
        onFocusTerminal();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [drawerTurnId, onFocusTerminal]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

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
  const drawerIndex = drawerTurnId ? turns.findIndex((t) => t.id === drawerTurnId) : -1;
  const drawerTurn = drawerIndex >= 0 ? turns[drawerIndex] : null;

  const handleJump = useCallback((nodeId: string) => {
    const turn = turns.find((t) => t.id === nodeId);
    if (!turn) return;
    setActiveId(nodeId);
    if (!inAltBuffer) {
      const jumped = onJumpNormalLine(turn.userText);
      if (jumped) {
        setDrawerTurnId(null);
        onFocusTerminal();
        return;
      }
    }
    setDrawerTurnId(nodeId);
  }, [turns, inAltBuffer, onJumpNormalLine, onFocusTerminal]);

  const handleCloseDrawer = useCallback(() => {
    setDrawerTurnId(null);
    onFocusTerminal();
  }, [onFocusTerminal]);

  const handleCopy = useCallback((kind: 'user' | 'assistant', text: string) => {
    if (!text) return;
    void writeDesktopClipboardText(text).then(() => {
      setCopiedKey(kind);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1500);
    }).catch(() => {});
  }, []);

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
      {drawerTurn && (
        <aside
          className="tui-msg-drawer"
          aria-label="消息快捷定位详情"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="tui-msg-drawer-header">
            <div className="tui-msg-drawer-meta">
              <span className="tui-msg-drawer-badge">#{drawerTurn.index} / {turns.length}</span>
              <span className="tui-msg-drawer-provider">{PROVIDER_LABEL[binding.provider]}</span>
              {drawerTurn.timestamp && (
                <span className="tui-msg-drawer-time">{formatTurnTime(drawerTurn.timestamp)}</span>
              )}
            </div>
            <div className="tui-msg-drawer-actions">
              <button
                type="button"
                className="tui-msg-drawer-icon-btn"
                title="上一条消息"
                aria-label="上一条消息"
                disabled={drawerIndex <= 0}
                onClick={() => {
                  const prev = turns[drawerIndex - 1];
                  if (prev) {
                    setDrawerTurnId(prev.id);
                    setActiveId(prev.id);
                  }
                }}
              >
                <ChevronUp size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="tui-msg-drawer-icon-btn"
                title="下一条消息"
                aria-label="下一条消息"
                disabled={drawerIndex >= turns.length - 1}
                onClick={() => {
                  const next = turns[drawerIndex + 1];
                  if (next) {
                    setDrawerTurnId(next.id);
                    setActiveId(next.id);
                  }
                }}
              >
                <ChevronDown size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="tui-msg-drawer-icon-btn"
                title="关闭 (Esc)"
                aria-label="关闭抽屉"
                onClick={handleCloseDrawer}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="tui-msg-drawer-body">
            <section className="tui-msg-section">
              <div className="tui-msg-section-head">
                <span className="tui-msg-section-label">用户消息</span>
                <button
                  type="button"
                  className="tui-msg-copy-btn"
                  onClick={() => handleCopy('user', drawerTurn.userText)}
                >
                  {copiedKey === 'user' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copiedKey === 'user' ? '已复制' : '复制'}</span>
                </button>
              </div>
              <div className="tui-msg-user-card">{drawerTurn.userText}</div>
            </section>

            <section className="tui-msg-section">
              <div className="tui-msg-section-head">
                <span className="tui-msg-section-label">助手回复</span>
                {drawerTurn.assistantText && (
                  <button
                    type="button"
                    className="tui-msg-copy-btn"
                    onClick={() => handleCopy('assistant', drawerTurn.assistantText)}
                  >
                    {copiedKey === 'assistant' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    <span>{copiedKey === 'assistant' ? '已复制' : '复制'}</span>
                  </button>
                )}
              </div>
              <div className="tui-msg-assistant-card">
                {drawerTurn.assistantText ? (
                  <ChatMarkdown text={drawerTurn.assistantText} />
                ) : (
                  <div className="tui-msg-empty">该轮暂无文字回复或正在生成中…</div>
                )}
              </div>
            </section>

            {drawerTurn.tools.length > 0 && (
              <section className="tui-msg-section">
                <div className="tui-msg-section-head">
                  <span className="tui-msg-section-label">工具调用（{drawerTurn.tools.length}）</span>
                </div>
                <div className="tui-msg-tools">
                  {drawerTurn.tools.slice(0, 20).map((tool, idx) => (
                    <div key={`${tool.name}-${idx}`} className="tui-msg-tool-item">
                      <span className="tui-msg-tool-name">{tool.name}</span>
                      {tool.summary && <span className="tui-msg-tool-summary">{tool.summary}</span>}
                    </div>
                  ))}
                  {drawerTurn.tools.length > 20 && (
                    <div className="tui-msg-empty">其余 {drawerTurn.tools.length - 20} 次调用已省略</div>
                  )}
                </div>
              </section>
            )}
          </div>
        </aside>
      )}
    </>
  );
};
