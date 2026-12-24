import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  aiSessionAnswer,
  aiSessionList,
  AI_SESSION_UPDATE_EVENT,
  type AiApproval,
  type AiSession,
} from '../../services/tauri/aiChat';
import { listenTauri } from '../../services/tauri/events';
import { useAppStore } from '../../stores/appStore';
import { classifyApprovalRisk, extractApprovalDetails } from './approvalRisk';

export interface DeckApprovalItem {
  id: string;
  sessId: string;
  sessTitle: string;
  projId: string;
  projectPath: string;
  provider: 'claude' | 'codex' | 'antigravity' | string;
  kind: string;
  command: string;
  filePath: string;
  reason: string;
  safe: boolean;
  riskLabel: string;
  hasQuestions: boolean;
  updatedAt: number;
}

const toProjectKey = (projectPath: string): string => {
  const norm = projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const seg = norm.split('/').filter(Boolean).pop();
  return seg || norm || '全局';
};

const projectItemsFromSession = (s: AiSession, answered: ReadonlySet<string>): DeckApprovalItem[] => {
  const approvals: AiApproval[] = Array.isArray(s.approvals) ? s.approvals : [];
  const out: DeckApprovalItem[] = [];
  for (const ap of approvals) {
    if (!ap || typeof ap.id !== 'string' || answered.has(ap.id)) continue;
    const info = extractApprovalDetails(ap.details);
    const risk = classifyApprovalRisk({
      kind: info.kind,
      command: info.command,
      filePath: info.filePath,
      projectRoot: s.projectPath || '',
      cwd: s.projectPath || '',
    });
    out.push({
      id: ap.id,
      sessId: s.id,
      sessTitle: s.title || '未命名会话',
      projId: toProjectKey(s.projectPath || ''),
      projectPath: s.projectPath || '',
      provider: s.provider || 'claude',
      kind: info.kind,
      command: info.command || info.filePath || info.reason || '（无命令摘要）',
      filePath: info.filePath,
      reason: info.reason,
      safe: risk.safe && !info.hasQuestions,
      riskLabel: info.hasQuestions ? '交互问答 · 需进入会话作答' : risk.riskLabel,
      hasQuestions: info.hasQuestions,
      updatedAt: s.updatedAt || 0,
    });
  }
  return out;
};

export interface GlobalApprovalsApi {
  items: DeckApprovalItem[];
  sessions: Record<string, AiSession>;
  loading: boolean;
  busyIds: ReadonlySet<string>;
  batchRunning: boolean;
  refresh: () => Promise<void>;
  answerOne: (item: DeckApprovalItem, decision: 'accept' | 'decline') => Promise<boolean>;
  approveSafeBatch: (scopeProjectPath?: string | null) => Promise<{ approved: number; remainingRisky: number }>;
}

/**
 * 跨会话审批聚合 hook：
 * - aiSessionList() 初始拉取 + AI_SESSION_UPDATE_EVENT 实时推送 + 8s 兜底轮询；
 * - 乐观已答 approvalId 集合防止服务端快照迟到导致已批卡片「复活」；
 * - 批量放行仅循环调用单次 aiSessionAnswer，且只放行 classifyApprovalRisk 判定的常规项。
 */
export function useGlobalApprovals(enabled = true): GlobalApprovalsApi {
  const [sessionsMap, setSessionsMap] = useState<Record<string, AiSession>>({});
  const [loading, setLoading] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const answeredRef = useRef<Set<string>>(new Set());
  const [answeredTick, setAnsweredTick] = useState(0);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const showToast = useAppStore(s => s.showToast);

  const ingestSessions = useCallback((list: AiSession[]) => {
    if (!Array.isArray(list)) return;
    setSessionsMap(prev => {
      const next = { ...prev };
      for (const s of list) {
        if (s && s.id) next[s.id] = s;
      }
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await aiSessionList();
      ingestSessions(Array.isArray(list) ? list : []);
    } catch {
      // 未连接原生会话服务（如未配置后端）时保持空队列，不弹错误打扰用户
    }
  }, [ingestSessions]);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    setLoading(true);
    void refresh().finally(() => { if (!disposed) setLoading(false); });
    let unlisten: (() => void) | null = null;
    void listenTauri<unknown>(AI_SESSION_UPDATE_EVENT, (payload) => {
      const frame = payload as { session?: AiSession } | null;
      if (frame?.session && typeof frame.session.id === 'string') {
        ingestSessions([frame.session]);
      } else if (Array.isArray(payload)) {
        ingestSessions(payload as AiSession[]);
      }
    }).then(fn => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => {});
    const timer = window.setInterval(() => { void refresh(); }, 8000);
    return () => {
      disposed = true;
      if (unlisten) unlisten();
      window.clearInterval(timer);
    };
  }, [enabled, refresh, ingestSessions]);

  const items = useMemo(() => {
    const all = Object.values(sessionsMap)
      .flatMap(s => projectItemsFromSession(s, answeredRef.current));
    all.sort((a, b) => {
      if (a.safe !== b.safe) return a.safe ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
    return all;
  }, [sessionsMap, answeredTick]);

  const answerOne = useCallback(async (item: DeckApprovalItem, decision: 'accept' | 'decline'): Promise<boolean> => {
    if (answeredRef.current.has(item.id)) return true;
    answeredRef.current.add(item.id);
    setAnsweredTick(v => v + 1);
    setBusyIds(prev => new Set(prev).add(item.id));
    try {
      await aiSessionAnswer(item.sessId, { approvalId: item.id, decision });
      // 会话状态通常由 ai-session-update 事件回流；顺手乐观把本地快照 approvals 同步移除
      setSessionsMap(prev => {
        const cur = prev[item.sessId];
        if (!cur) return prev;
        return {
          ...prev,
          [item.sessId]: {
            ...cur,
            approvals: (cur.approvals || []).filter(a => a.id !== item.id),
          },
        };
      });
      return true;
    } catch (err) {
      answeredRef.current.delete(item.id);
      setAnsweredTick(v => v + 1);
      showToast(`审批操作失败：${String(err)}`, 'error');
      return false;
    } finally {
      setBusyIds(prev => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }, [showToast]);

  const itemsRef = useRef<DeckApprovalItem[]>(items);
  itemsRef.current = items;

  const approveSafeBatch = useCallback(async (scopeProjectPath?: string | null) => {
    if (batchRunning) return { approved: 0, remainingRisky: 0 };
    setBatchRunning(true);
    const normScope = scopeProjectPath ? scopeProjectPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : null;
    const targets = itemsRef.current.filter(it => {
      if (!it.safe || it.hasQuestions) return false;
      if (!normScope) return true;
      const proj = it.projectPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      return proj === normScope || proj.startsWith(`${normScope}/`);
    });

    let approved = 0;
    for (let i = 0; i < targets.length; i += 1) {
      const ok = await answerOne(targets[i], 'accept');
      if (ok) approved += 1;
      // 170ms 错峰：避免瞬时打满后端 CLI stdin，也形成逐项消除的视觉反馈
      if (i < targets.length - 1) await new Promise(resolve => setTimeout(resolve, 170));
    }

    const remainingRisky = itemsRef.current.filter(it => {
      if (it.safe && !it.hasQuestions) return false;
      if (!normScope) return true;
      const proj = it.projectPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      return proj === normScope || proj.startsWith(`${normScope}/`);
    }).length;

    setBatchRunning(false);
    if (approved > 0) {
      if (remainingRisky > 0) {
        showToast(`已批量放行 ${approved} 个常规项；剩余 ${remainingRisky} 个高危/问答项需逐条确认`, 'info');
      } else {
        showToast(`已批量放行 ${approved} 个常规项，审批队列已清零`, 'info');
      }
    } else if (remainingRisky > 0) {
      showToast('队列中没有可批量放行的常规项，高危操作需逐条确认', 'info');
    }
    return { approved, remainingRisky };
  }, [batchRunning, answerOne, showToast]);

  return { items, sessions: sessionsMap, loading, busyIds, batchRunning, refresh, answerOne, approveSafeBatch };
}
