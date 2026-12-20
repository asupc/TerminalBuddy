import { invoke } from '../remoteWorkspace/core';

export type UsageRange = 'today' | '7d' | '30d' | 'all';
export type UsagePlatformFilter = 'all' | 'claude' | 'codex' | 'antigravity' | 'deepseek';

export interface UsageSummary {
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  requests: number;
  cacheRate: number;
  cacheDrops: number;
  compactions: number;
  avgTps: number | null;
  p95Tps: number | null;
  avgTtftMs: number | null;
  costUsd: number;
  savedUsd: number;
  streakDays: number;
  activeProjects: number;
  activeModels: number;
  todayTokens: number;
  todayCostUsd: number;
  todaySavedUsd: number;
  todayCacheRate: number;
  todayAvgTps: number | null;
}

export interface DailyUsagePoint {
  date: string;
  label: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  total: number;
  requests: number;
  cacheRate: number;
  costUsd: number;
  savedUsd: number;
  avgTps: number | null;
  avgTtftMs: number | null;
  activeStreak: boolean;
}

export interface PlatformUsageRow {
  platform: string;
  label: string;
  requests: number;
  totalTokens: number;
  costUsd: number;
  savedUsd: number;
  cacheRate: number;
  avgTps: number | null;
}

export interface ModelUsageRow {
  model: string;
  platform: string;
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  totalTokens: number;
  cacheRate: number;
  avgTps: number | null;
  p95Tps: number | null;
  avgTtftMs: number | null;
  costUsd: number;
  savedUsd: number;
  compactions: number;
  cacheDrops: number;
}

export interface ProjectUsageRow {
  name: string;
  path: string;
  platform: string;
  topModel: string;
  requests: number;
  totalTokens: number;
  cacheRate: number;
  compactions: number;
  costUsd: number;
}

export interface BreakdownBucket {
  key: string;
  name: string;
  color: string;
  tokens: number;
  costUsd: number;
  share: number;
  note: string;
}

export interface UsageRequestRow {
  id: string;
  timestampMs: number;
  timeLabel: string;
  date: string;
  platform: string;
  source: string;
  model: string;
  project: string;
  projectPath: string;
  session: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  cacheRate: number;
  ttftMs: number | null;
  tps: number | null;
  durationMs: number | null;
  costUsd: number;
  savedUsd: number;
  flags: string[];
  note: string | null;
}

export interface UsageAnalyticsReport {
  range: UsageRange;
  platform: UsagePlatformFilter;
  generatedAt: number;
  summary: UsageSummary;
  daily: DailyUsagePoint[];
  heatmap: DailyUsagePoint[];
  platforms: PlatformUsageRow[];
  models: ModelUsageRow[];
  projects: ProjectUsageRow[];
  breakdown: BreakdownBucket[];
  recentRequests: UsageRequestRow[];
}

export async function getUsageAnalyticsReport(
  range: UsageRange = '7d',
  platform: UsagePlatformFilter = 'all',
  forceRefresh = false,
): Promise<UsageAnalyticsReport> {
  return invoke<UsageAnalyticsReport>('usage_analytics_report', {
    range,
    platform,
    forceRefresh,
  });
}
