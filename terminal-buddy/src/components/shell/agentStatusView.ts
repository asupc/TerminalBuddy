import type { AgentTelemetry, AiContextUsage, AiTokenUsage } from '../../services/tauri';

/**
 * 状态栏 Agent 条目的统一视图：原生会话与终端里启动的 Agent 共用同一份数据口径，
 * 由 AppStatusBar 负责把两种来源映射成这个结构。
 */
export interface AgentStatusView {
  provider: 'claude' | 'codex' | string;
  providerLabel: string;
  providerName: string | null;
  model: string | null;
  effort: string | null;
  /** 原生会话的运行状态；终端 Agent 没有推送通道，恒为 null。 */
  status: string | null;
  context: AiContextUsage | null;
  sessionTotal: AiTokenUsage | null;
  lastTurn: AiTokenUsage | null;
  source: 'native' | 'terminal';
  /** 终端来源最近一次读到 transcript 的时间。 */
  updatedAt: number | null;
  /** Antigravity 账号 ID（null 表示系统默认登录）。 */
  accountId?: string | null;
  /** Antigravity 当前使用的账号别名。 */
  accountAlias?: string | null;
  /** 终端会话性能与开销遥测（解码速度、TTFT、压缩次数、参考费用）。 */
  telemetry?: AgentTelemetry | null;
}

/** 思考强度保持 CLI 原始英文枚举，避免不同来源的档位被二次翻译。 */
export function agentEffortLabel(effort: string | null | undefined): string | null {
  return effort || null;
}

/** 上下文告警级别：超过 60% 转黄，超过 80% 转红。 */
export function contextLevel(percent: number | null): 'warn' | 'critical' | null {
  if (percent == null) return null;
  if (percent > 80) return 'critical';
  if (percent > 60) return 'warn';
  return null;
}
