import type { AgentTab, GitChangesTab, GitHistoryTab, NativeAgentTab, TerminalActivityState } from '../stores/appStore';
import type { TerminalTaskSummary } from '../stores/taskSummaryStore';
import type { Profile, Project, TabGroup, TerminalSession } from '../types';
import { projectForDirectory } from './projectPath';

export const PINNED_GROUP_ID = '__pinned__';
export const projectConfigGroupId = (groupName: string): string => `__project_configs__:${groupName}`;

export type SessionLeaf =
  | { kind: 'terminal'; session: TerminalSession }
  | { kind: 'agent'; tab: NativeAgentTab }
  | { kind: 'git-changes'; tab: GitChangesTab }
  | { kind: 'git-history'; tab: GitHistoryTab };

export type RecentProjectTask =
  | { kind: 'terminal'; session: TerminalSession; timestamp: number }
  | { kind: 'agent'; tab: NativeAgentTab; timestamp: number };

export interface ProjectTasksGroup {
  id: string;
  label: string;
  configGroupId: string;
  profiles: Profile[];
  sessions: SessionLeaf[];
}

export interface ProjectTasksTreeModel {
  pinnedProfiles: Profile[];
  pinnedSessions: SessionLeaf[];
  pinnedProjects: ProjectTasksGroup[];
  groups: ProjectTasksGroup[];
  /** 按创建／打开时间倒序列出终端、文件编辑器与原生 AI 会话。 */
  recentItems: RecentProjectTask[];
  /** 已打开会话总数（终端 + 编辑器 + 原生 AI 会话），与会话标签面板标题计数口径一致。 */
  openSessionCount: number;
}

export interface BuildProjectTasksTreeInput {
  projects: Project[];
  profiles: Profile[];
  sessions: TerminalSession[];
  agentTabs: AgentTab[];
  tabGroups: TabGroup[];
  gitChangesTab: GitChangesTab | null;
  gitHistoryTab: GitHistoryTab | null;
  taskSummaries: Record<string, TerminalTaskSummary>;
  searchQuery?: string;
  /** 设置中隐藏的项目 / 分组名称；隐藏分组下的配置与非置顶会话不在树中出现。 */
  hiddenGroups?: ReadonlySet<string>;
}

/** 推导会话叶子所属的项目或显式分组，文件编辑器按文件位置归类。 */
export function resolveSessionLeafGroup(
  leaf: SessionLeaf,
  projects: Project[],
  profiles: Profile[],
  tabGroups: TabGroup[],
  sessions: TerminalSession[] = [],
): string {
  if (leaf.kind === 'git-changes' || leaf.kind === 'git-history') {
    return projectForDirectory(projects, leaf.tab.repoRoot)?.name || '默认';
  }
  if (leaf.kind === 'agent') {
    return projectForDirectory(projects, leaf.tab.projectPath)?.name || '默认';
  }
  const session = leaf.session;
  const isEditor = session.sessionType === 'editor';
  const explicitGroup = session.groupId && session.groupId !== 'default'
    ? tabGroups.find(group => group.id === session.groupId)
    : undefined;
  if (explicitGroup && (!isEditor || explicitGroup.name !== '文本编辑')) return explicitGroup.name;
  if (session.groupName && (!isEditor || session.groupName !== '文本编辑')) return session.groupName;
  if (isEditor) {
    const sourceTerminal = session.sshTerminalId ? sessions.find(item => item.id === session.sshTerminalId) : undefined;
    if (sourceTerminal) return resolveSessionLeafGroup({ kind: 'terminal', session: sourceTerminal }, projects, profiles, tabGroups);
    return projectForDirectory(projects, session.sshRemotePath || session.profileId)?.name || '默认';
  }
  const profile = profiles.find(p => p.id === session.profileId);
  return profile?.group || '默认';
}

function sessionLeafMatchesQuery(
  leaf: SessionLeaf,
  query: string,
  taskSummaries: Record<string, TerminalTaskSummary>,
): boolean {
  switch (leaf.kind) {
    case 'terminal': {
      if (leaf.session.profileName.toLowerCase().includes(query)) return true;
      const summary = taskSummaries[leaf.session.id]?.summary;
      return summary ? summary.toLowerCase().includes(query) : false;
    }
    case 'agent':
      return leaf.tab.title.toLowerCase().includes(query);
    case 'git-changes':
      return '未提交变更'.includes(query);
    case 'git-history':
      return 'git 历史记录'.includes(query);
  }
}

/**
 * 会话叶子最近一次任务活动时间：终端取任务开始/结束时间 `lastTaskAt`（忽略 PreToolUse 心跳，避免一直重排），
 * 原生 AI 取最近任务开始/结束时间 `lastActiveAt`；均无记录时回退到会话创建／打开时间；Git 视图不参与任务时间排序。
 */
export function sessionLeafTaskTimestamp(
  leaf: SessionLeaf,
  terminalActivities: Record<string, TerminalActivityState | undefined>,
): number {
  if (leaf.kind === 'terminal') {
    return terminalActivities[leaf.session.id]?.lastTaskAt || leaf.session.createdAt || 0;
  }
  if (leaf.kind === 'agent') {
    return leaf.tab.lastActiveAt || leaf.tab.openedAt || 0;
  }
  return 0;
}

/** 项目分组下当前已打开会话的最近一次任务时间（毫秒）；组内无任务记录时返回 0。 */
export function groupLastTaskTimestamp(
  group: Pick<ProjectTasksGroup, 'sessions'>,
  terminalActivities: Record<string, TerminalActivityState | undefined>,
): number {
  let latest = 0;
  for (const leaf of group.sessions) {
    const timestamp = sessionLeafTaskTimestamp(leaf, terminalActivities);
    if (timestamp > latest) latest = timestamp;
  }
  return latest;
}

/** 清洗持久化的项目最近任务时间表，只保留有限正数时间戳。 */
export function normalizeProjectLastTaskTimestamps(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) result[key] = raw;
  }
  return result;
}

/**
 * 单调合并项目最近任务时间：只前进不回退，任务标签全部关闭后仍保留该项目上次任务时间，
 * 避免关闭所有任务后项目排序退回名称排序。无变化时返回原对象引用。
 */
export function mergeProjectLastTaskTimestamps(
  groups: Array<Pick<ProjectTasksGroup, 'id' | 'sessions'>>,
  terminalActivities: Record<string, TerminalActivityState | undefined>,
  previous: Record<string, number>,
): Record<string, number> {
  let changed = false;
  const next = { ...previous };
  for (const group of groups) {
    const live = groupLastTaskTimestamp(group, terminalActivities);
    if (live > (next[group.id] ?? 0)) {
      next[group.id] = live;
      changed = true;
    }
  }
  return changed ? next : previous;
}

/**
 * 构建「项目与任务」树模型：
 * - 置顶分组依次展示置顶会话、项目与配置，并保留各自原有入口；
 * - 项目节点直接承载该项目下所有已打开会话（终端 / 文件编辑器 / 原生 AI / Git 视图），
 *   该项目下的命令配置统一收纳到「配置」子分组（仅当存在配置时展示）。
 */
export function buildProjectTasksTree({
  projects,
  profiles,
  sessions,
  agentTabs,
  tabGroups,
  gitChangesTab,
  gitHistoryTab,
  taskSummaries,
  searchQuery = '',
  hiddenGroups,
}: BuildProjectTasksTreeInput): ProjectTasksTreeModel {
  const query = searchQuery.trim().toLowerCase();
  const isHiddenGroup = (name?: string | null): boolean => Boolean(hiddenGroups?.has(name || '默认'));

  const allPinnedProfiles = profiles.filter(p => p.pinned && !isHiddenGroup(p.group));
  const nativeTabs = agentTabs.filter((tab): tab is NativeAgentTab => tab.shape === 'native');
  const pinnedSessions: SessionLeaf[] = [
    ...sessions.filter(session => session.pinned).map(session => ({ kind: 'terminal' as const, session })),
    ...nativeTabs.filter(tab => tab.pinned).map(tab => ({ kind: 'agent' as const, tab })),
  ].filter(leaf => !query || sessionLeafMatchesQuery(leaf, query, taskSummaries)
    || resolveSessionLeafGroup(leaf, projects, profiles, tabGroups, sessions).toLowerCase().includes(query));

  const allLeaves: SessionLeaf[] = [
    ...(gitChangesTab ? [{ kind: 'git-changes' as const, tab: gitChangesTab }] : []),
    ...(gitHistoryTab ? [{ kind: 'git-history' as const, tab: gitHistoryTab }] : []),
    ...sessions.map(session => ({ kind: 'terminal' as const, session })),
    ...nativeTabs.map(tab => ({ kind: 'agent' as const, tab })),
  ];

  const profilesByGroup = new Map<string, Profile[]>();
  const sessionsByGroup = new Map<string, SessionLeaf[]>();
  const groupOrder: string[] = [];

  const ensureGroup = (rawName: string): string | null => {
    const name = rawName || '默认';
    if (hiddenGroups?.has(name)) return null;
    if (!profilesByGroup.has(name)) {
      profilesByGroup.set(name, []);
      sessionsByGroup.set(name, []);
      groupOrder.push(name);
    }
    return name;
  };

  for (const project of projects) {
    ensureGroup(project.name);
  }
  for (const profile of profiles) {
    const groupName = ensureGroup(profile.group || '默认');
    if (groupName) profilesByGroup.get(groupName)!.push(profile);
  }
  for (const leaf of allLeaves) {
    const groupName = ensureGroup(resolveSessionLeafGroup(leaf, projects, profiles, tabGroups, sessions));
    if (groupName) sessionsByGroup.get(groupName)!.push(leaf);
  }

  const pinnedProfiles = query
    ? allPinnedProfiles.filter(p => p.name.toLowerCase().includes(query))
    : allPinnedProfiles;

  const groups: ProjectTasksGroup[] = [];
  for (const groupName of groupOrder) {
    const groupProfiles = profilesByGroup.get(groupName)!;
    const groupSessions = sessionsByGroup.get(groupName)!;

    if (!query) {
      groups.push({
        id: groupName,
        label: groupName,
        configGroupId: projectConfigGroupId(groupName),
        profiles: groupProfiles,
        sessions: groupSessions,
      });
      continue;
    }

    const groupMatched = groupName.toLowerCase().includes(query);
    const matchedProfiles = groupMatched
      ? groupProfiles
      : groupProfiles.filter(p => p.name.toLowerCase().includes(query));
    const matchedSessions = groupMatched
      ? groupSessions
      : groupSessions.filter(leaf => sessionLeafMatchesQuery(leaf, query, taskSummaries));

    if (groupMatched || matchedProfiles.length > 0 || matchedSessions.length > 0) {
      groups.push({
        id: groupName,
        label: groupName,
        configGroupId: projectConfigGroupId(groupName),
        profiles: matchedProfiles,
        sessions: matchedSessions,
      });
    }
  }

  groups.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN', { numeric: true, sensitivity: 'base' }));

  const pinnedProjectIds = new Set(projects.filter(project => project.pinned).map(project => project.name));
  const pinnedProjects = groups.filter(group => pinnedProjectIds.has(group.id));

  const recentItems: RecentProjectTask[] = [];
  for (const group of groups) {
    for (const leaf of group.sessions) {
      if (leaf.kind === 'terminal') {
        if (!leaf.session.pinned && !leaf.session.starting) recentItems.push({ ...leaf, timestamp: leaf.session.createdAt ?? 0 });
      } else if (leaf.kind === 'agent' && !leaf.tab.pinned) {
        recentItems.push({ ...leaf, timestamp: leaf.tab.openedAt });
      }
    }
  }
  recentItems.sort((a, b) => b.timestamp - a.timestamp);

  return {
    pinnedProfiles,
    pinnedSessions,
    pinnedProjects,
    groups,
    recentItems,
    openSessionCount: sessions.length + nativeTabs.length,
  };
}
