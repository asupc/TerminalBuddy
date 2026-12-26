import type { AgentTab } from '../stores/appStore';
import type { Profile, Project, TabGroup, TerminalSession } from '../types';
import { resolveSessionLeafGroup } from './projectTasksTree';

export type SessionBarItem =
  | { kind: 'terminal'; session: TerminalSession }
  | { kind: 'agent'; tab: AgentTab };

export interface SessionBarGroup {
  name: string;
  items: SessionBarItem[];
}

/**
 * 横向会话标签按项目分组：
 * - 终端、文件编辑器、原生 AI 会话复用「项目与任务」的归组规则（文件编辑器按文件路径归入所属项目）；
 * - 终端接力标签跟随所属终端所在分组，原终端已关闭时归入「默认」；
 * - 组内保持终端在前、AI 会话在后，各自原有相对顺序不变。
 */
export function buildSessionBarGroups(input: {
  sessions: TerminalSession[];
  agentTabs: AgentTab[];
  projects: Project[];
  profiles: Profile[];
  tabGroups: TabGroup[];
}): SessionBarGroup[] {
  const { sessions, agentTabs, projects, profiles, tabGroups } = input;
  const groupForSession = (session: TerminalSession): string =>
    resolveSessionLeafGroup({ kind: 'terminal', session }, projects, profiles, tabGroups, sessions);

  const sessionGroupNames = new Map<string, string>();
  for (const session of sessions) sessionGroupNames.set(session.id, groupForSession(session));

  const buckets = new Map<string, SessionBarItem[]>();
  const push = (groupName: string, item: SessionBarItem) => {
    const existing = buckets.get(groupName);
    if (existing) existing.push(item);
    else buckets.set(groupName, [item]);
  };

  for (const session of sessions) {
    push(sessionGroupNames.get(session.id) || '默认', { kind: 'terminal', session });
  }
  for (const tab of agentTabs) {
    if (tab.shape === 'native') {
      push(resolveSessionLeafGroup({ kind: 'agent', tab }, projects, profiles, tabGroups, sessions), { kind: 'agent', tab });
    } else {
      push(sessionGroupNames.get(tab.terminalId) || '默认', { kind: 'agent', tab });
    }
  }

  return Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' }))
    .map(([name, items]) => ({ name, items }));
}
