import { delegatedDescendants, delegatedNeedsAttention, hasOpenDelegatedAncestor, delegatedNavigationVisible } from '../../utils/delegatedNavigation';
import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CalendarClock,
  ChevronRight,
  Copy,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Play,
  Plus,
  Sparkles,
  SquarePen,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useAppStore, sessionReplayTabKey, nativeAgentTabKey, type TerminalActivityState } from '../../stores/appStore';
import { terminalDisplayTitle, useTaskSummaryStore } from '../../stores/taskSummaryStore';
import {
  AI_SESSION_CREATED_EVENT,
  AI_SESSION_REMOVED_EVENT,
  AI_SESSION_UPDATE_EVENT,
  aiSessionList,
  deleteProfile as deleteProfileCmd,
  listenTauri,
  type AiSession,
  type AiSessionUpdateFrame,
  type AiSessionCreatedFrame,
  getAllProfiles,
  getBackendAppSettings,
  readClientData,
  saveConfigNavWidth,
  writeClientData,
} from '../../services/tauri';
import { isDockerClient } from '../../services/platform';
import { openExistingAgentSession } from '../../utils/openAgentChat';
import { waitForCriticalStartup } from '../../services/remoteBootstrap';
import { useHiddenProjectNames } from '../../hooks/useHiddenProjectNames';
import { useResizablePanel } from '../../hooks/useResizablePanel';
import { useSessionCloseActions } from '../../hooks/useSessionCloseActions';
import {
  buildProjectTasksTree,
  groupLastTaskTimestamp,
  mergeProjectLastTaskTimestamps,
  normalizeProjectLastTaskTimestamps,
  type ProjectTasksGroup,
  type SessionLeaf,
} from '../../utils/projectTasksTree';
import {
  getIndicatorClassName,
  getIndicatorColor,
  getIndicatorLight,
  getIndicatorTitle,
  getNativeAgentLight,
  type IndicatorLight,
} from '../../utils/claudeIndicator';
import { openTerminalInDir } from '../../utils/openTerminalInDir';
import { notifyTerminalPanelResize } from '../../utils/terminalResizeEvent';
import { fitContextMenuToViewport } from '../../utils/contextMenu';
import { AgentIcon } from '../agent-chat/AgentIcon';
import { ProjectContextMenu } from '../shared/ProjectContextMenu';
import { ProjectEditDialog } from '../shared/ProjectEditDialog';
import { ProjectDeleteDialog } from '../shared/ProjectDeleteDialog';
import { ProjectLaunchMenuItems } from '../shared/ProjectLaunchMenuItems';
import { TabContextMenu } from '../shell/TabContextMenu';
import { AgentTabContextMenu } from '../shell/AgentTabContextMenu';
import { ConfirmDialog, Dialog } from '../shared/Dialog';
import { AppContextMenu, AppContextMenuItem, AppContextMenuSeparator } from '../shared/context-menu';
import type { ExtraParamMode, Profile, Project, TerminalSession } from '../../types';
import './UnifiedWorkspaceNav.css';

type StatusFilter = 'all' | 'active' | 'approval';

const TYPE_BADGE: Record<string, string> = {
  powershell: 'PS',
  pwsh: 'PS7',
  cmd: 'CMD',
  bash: 'SH',
  sh: 'SH',
  zsh: 'ZSH',
  mstsc: 'RDP',
};

interface UnifiedWorkspaceNavProps {
  isActive: boolean;
  onStartTerminal: (profile: Profile, extraParams?: string, tabName?: string, extraParamMode?: ExtraParamMode) => void;
  onEditProfile: (profile: Profile) => void;
  onCopyProfile: (profile: Profile) => void;
  onAddProfile: (defaultGroup?: string) => void;
}

interface UnifiedViewState {
  collapsedProjects: string[];
  expandedCmdGroups: string[];
  showQuickCommands?: boolean;
  /** 各项目最近一次执行任务的时间戳（含已关闭任务），持久化保证关掉所有任务后排序不回退。 */
  projectLastTaskAt?: Record<string, number>;
}

function getLeafLight(
  leaf: SessionLeaf,
  terminalActivities: Record<string, TerminalActivityState>,
): IndicatorLight {
  if (leaf.kind === 'agent') return getNativeAgentLight(leaf.tab.status);
  if (leaf.kind === 'terminal') return getIndicatorLight(terminalActivities[leaf.session.id]);
  return 'none';
}

function matchesStatusFilter(_leaf: SessionLeaf, light: IndicatorLight, filter: StatusFilter): boolean {
  if (filter === 'all' || filter === 'active') return true;
  return light === 'attention' || light === 'failed';
}

function leafKey(leaf: SessionLeaf): string {
  switch (leaf.kind) {
    case 'terminal': return `t:${leaf.session.id}`;
    case 'agent': return `a:${leaf.tab.key}`;
    case 'git-changes': return `gc:${leaf.tab.repoRoot}`;
    case 'git-history': return `gh:${leaf.tab.repoRoot}`;
  }
}

export const UnifiedWorkspaceNav: FC<UnifiedWorkspaceNavProps> = ({
  isActive,
  onStartTerminal,
  onEditProfile,
  onCopyProfile,
  onAddProfile,
}) => {
  const projects = useAppStore(s => s.projects);
  const hiddenProjects = useHiddenProjectNames();
  const profiles = useAppStore(s => s.profiles);
  const sessions = useAppStore(s => s.sessions);
  const agentTabs = useAppStore(s => s.agentTabs);
  const agentSessionParents = useAppStore(s => s.agentSessionParents);
  const closedAgentSessionIds = useAppStore(s => s.closedAgentSessionIds);
  const openNativeSessionIds = useMemo(() => new Set(agentTabs.filter(tab => tab.shape === 'native').map(tab => tab.sessionId)), [agentTabs]);
  const [delegatedMetaById, setDelegatedMetaById] = useState<Record<string, AiSession>>({});

  // 拉取并订阅隐藏的委托子会话元数据，用于左侧父会话下方的缩进子行与审批橙点聚合。
  useEffect(() => {
    let disposed = false;
    // 列表和实时推送可能乱序。按版本合并，避免旧快照重新点亮已结束或删除的任务。
    let changedDuringLoad: Map<string, number> | undefined = new Map();
    const upsert = (session: AiSession | undefined) => {
      if (!session?.id) return;
      if ((changedDuringLoad?.get(session.id) ?? -1) > session.revision) return;
      changedDuringLoad?.set(session.id, session.revision);
      useAppStore.getState().syncAgentSessionLineage([session]);
      setDelegatedMetaById(prev => {
        if (prev[session.id]?.revision > session.revision) return prev;
        const keep = Boolean(session.hiddenInList && session.delegatedFrom?.parentSessionId);
        if (!keep && !(session.id in prev)) return prev;
        const next = { ...prev };
        if (keep) next[session.id] = session;
        else delete next[session.id];
        return next;
      });
    };
    aiSessionList()
      .then(list => {
        if (disposed) return;
        const snapshot = list.filter(s => (changedDuringLoad?.get(s.id) ?? -1) < s.revision);
        useAppStore.getState().syncAgentSessionLineage(snapshot);
        setDelegatedMetaById(prev => {
          const next = { ...prev };
          for (const s of snapshot) {
            if (s.hiddenInList && s.delegatedFrom?.parentSessionId) next[s.id] = s;
            else delete next[s.id];
          }
          return next;
        });
      })
      .catch(() => {})
      .finally(() => { changedDuringLoad = undefined; });
    const unlistenUpdate = listenTauri<AiSessionUpdateFrame>(AI_SESSION_UPDATE_EVENT, frame => {
      if (!disposed && frame.session?.id) upsert(frame.session);
    });
    const unlistenCreated = listenTauri<AiSessionCreatedFrame>(AI_SESSION_CREATED_EVENT, frame => {
      if (!disposed && frame.session?.id) upsert(frame.session);
    });
    const unlistenRemoved = listenTauri<string>(AI_SESSION_REMOVED_EVENT, id => {
      if (disposed || !id) return;
      changedDuringLoad?.set(id, Number.POSITIVE_INFINITY);
      setDelegatedMetaById(prev => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    });
    return () => {
      disposed = true;
      void unlistenUpdate.then(off => off());
      void unlistenCreated.then(off => off());
      void unlistenRemoved.then(off => off());
    };
  }, []);

  const delegatedByParent = useMemo(() => {
    const map: Record<string, AiSession[]> = {};
    for (const s of Object.values(delegatedMetaById)) {
      const pid = s.delegatedFrom?.parentSessionId;
      if (!pid) continue;
      (map[pid] ??= []).push(s);
    }
    for (const list of Object.values(map)) list.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    return map;
  }, [delegatedMetaById]);
  const descendantsByParent = useMemo(() => Object.fromEntries(
    Object.keys(delegatedByParent).map(id => [id, delegatedDescendants(id, delegatedByParent)
      .filter(child => delegatedNavigationVisible(child.id, openNativeSessionIds, closedAgentSessionIds, agentSessionParents))]),
  ), [delegatedByParent, openNativeSessionIds, closedAgentSessionIds, agentSessionParents]);
  const tabGroups = useAppStore(s => s.groups);
  const activeSessionId = useAppStore(s => s.activeSessionId);
  const activeAgentTabKey = useAppStore(s => s.activeAgentTabKey);
  const activeSpecialTab = useAppStore(s => s.activeSpecialTab);
  const gitChangesTab = useAppStore(s => s.gitChangesTab);
  const gitHistoryTab = useAppStore(s => s.gitHistoryTab);
  const claudeReplayTab = useAppStore(s => s.claudeReplayTab);
  const claudeReplayTabs = useAppStore(s => s.claudeReplayTabs);
  const openClaudeReplayTab = useAppStore(s => s.openClaudeReplayTab);
  const closeClaudeReplayTab = useAppStore(s => s.closeClaudeReplayTab);
  const scheduledTasksTabOpen = useAppStore(s => s.scheduledTasksTabOpen);
  const openScheduledTasksPage = useAppStore(s => s.openScheduledTasksPage);
  const closeScheduledTasksPage = useAppStore(s => s.closeScheduledTasksPage);
  const terminalActivities = useAppStore(s => s.terminalActivities);
  const unreadTasks = useAppStore(s => s.unreadTasks);
  const selectedProfileId = useAppStore(s => s.selectedProfileId);
  const selectProfile = useAppStore(s => s.selectProfile);
  const lastClickRegion = useAppStore(s => s.lastClickRegion);
  const isNavSelectionActive = lastClickRegion === 'config' || lastClickRegion === 'history';
  const setProfiles = useAppStore(s => s.setProfiles);
  const removeProfile = useAppStore(s => s.removeProfile);
  const setActiveAgentTab = useAppStore(s => s.setActiveAgentTab);
  const closeAgentTab = useAppStore(s => s.closeAgentTab);
  const renameSession = useAppStore(s => s.renameSession);
  const refreshClaudeLaunchTargets = useAppStore(s => s.refreshClaudeLaunchTargets);
  const refreshCodexLaunchTargets = useAppStore(s => s.refreshCodexLaunchTargets);
  useAppStore(s => s.settingsVersion);

  const taskSummaries = useTaskSummaryStore(s => s.summaries);
  const {
    confirmDialog: sessionConfirmDialog,
    setConfirmDialog: setSessionConfirmDialog,
    draftCloseDialog,
    setDraftCloseDialog,
    handleCloseTerminal,
    handleDraftSaveAs,
    handleDraftDiscard,
  } = useSessionCloseActions();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set());
  const [expandedCmdGroups, setExpandedCmdGroups] = useState<Set<string>>(() => new Set());
  const [showQuickCommands, setShowQuickCommands] = useState(true);
  const [projectLastTaskAt, setProjectLastTaskAt] = useState<Record<string, number>>({});
  const [viewStateLoaded, setViewStateLoaded] = useState(false);

  // Popovers & menus
  const [quickCmdPopover, setQuickCmdPopover] = useState<{
    x: number;
    y: number;
    groupName: string;
    profiles: Profile[];
  } | null>(null);
  const [quickAiPopover, setQuickAiPopover] = useState<{
    x: number;
    y: number;
    project: Project;
  } | null>(null);
  const [groupContextMenu, setGroupContextMenu] = useState<{ x: number; y: number; group: string } | null>(null);
  const [profileContextMenu, setProfileContextMenu] = useState<{ x: number; y: number; profile: Profile } | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<{ x: number; y: number; sessionId: string } | null>(null);
  const [agentTabMenu, setAgentTabMenu] = useState<{ x: number; y: number; key: string } | null>(null);

  // Dialogs
  const [editingProject, setEditingProject] = useState<string | null>(null);
  const [confirmDeleteProject, setConfirmDeleteProject] = useState<string | null>(null);
  const [confirmDeleteProfileId, setConfirmDeleteProfileId] = useState<string | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameBaseline, setRenameBaseline] = useState('');
  const renameInputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    void waitForCriticalStartup().then(() => {
      if (cancelled) return;
      const state = useAppStore.getState();
      if (!state.claudeLaunchTargetsLoaded) void refreshClaudeLaunchTargets();
      if (!state.codexProviderState) void refreshCodexLaunchTargets();
    });
    return () => { cancelled = true; };
  }, [refreshClaudeLaunchTargets, refreshCodexLaunchTargets]);

  // Load/save collapse state
  useEffect(() => {
    let cancelled = false;
    void readClientData('unified_workspace_view').then(raw => {
      if (cancelled || !raw) return;
      const saved = JSON.parse(raw) as Partial<UnifiedViewState> | null;
      if (!saved || typeof saved !== 'object') return;
      if (Array.isArray(saved.collapsedProjects)) {
        setCollapsedProjects(new Set(saved.collapsedProjects.filter(v => typeof v === 'string')));
      }
      if (Array.isArray(saved.expandedCmdGroups)) {
        setExpandedCmdGroups(new Set(saved.expandedCmdGroups.filter(v => typeof v === 'string')));
      }
      if (typeof saved.showQuickCommands === 'boolean') {
        setShowQuickCommands(saved.showQuickCommands);
      }
      setProjectLastTaskAt(normalizeProjectLastTaskTimestamps(saved.projectLastTaskAt));
    }).catch(() => {}).finally(() => {
      if (!cancelled) setViewStateLoaded(true);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!viewStateLoaded) return;
    const state: UnifiedViewState = {
      collapsedProjects: [...collapsedProjects],
      expandedCmdGroups: [...expandedCmdGroups],
      showQuickCommands,
      projectLastTaskAt,
    };
    const timer = window.setTimeout(() => {
      void writeClientData('unified_workspace_view', JSON.stringify(state)).catch(() => {});
    }, 400);
    return () => window.clearTimeout(timer);
  }, [viewStateLoaded, collapsedProjects, expandedCmdGroups, showQuickCommands, projectLastTaskAt]);

  // Resizable panel width synced with configNavWidth
  const { width, setWidth, isResizing, resizeHandleProps } = useResizablePanel({
    defaultWidth: 268,
    minWidth: 210,
    maxWidth: 420,
    onResizeEnd: (w) => {
      saveConfigNavWidth(w).catch(console.error);
      notifyTerminalPanelResize();
      window.dispatchEvent(new CustomEvent('navigation-width-changed', { detail: w }));
    },
  });

  useEffect(() => {
    if (isResizing) notifyTerminalPanelResize();
  }, [isResizing, width]);

  useEffect(() => {
    getBackendAppSettings().then(s => {
      if (s.configNavWidth) setWidth(Math.max(210, Math.min(420, s.configNavWidth)));
    }).catch(() => {});
  }, [setWidth]);

  useEffect(() => {
    const syncWidth = (event: Event) => {
      const next = (event as CustomEvent<number>).detail;
      if (Number.isFinite(next)) setWidth(Math.max(210, Math.min(420, next)));
    };
    window.addEventListener('navigation-width-changed', syncWidth);
    return () => window.removeEventListener('navigation-width-changed', syncWidth);
  }, [setWidth]);

  // Close popovers on outside click / Escape
  const closeAllMenus = useCallback(() => {
    setQuickCmdPopover(null);
    setQuickAiPopover(null);
    setGroupContextMenu(null);
    setProfileContextMenu(null);
    setTabContextMenu(null);
    setAgentTabMenu(null);
  }, []);

  useEffect(() => {
    if (!quickCmdPopover && !quickAiPopover && !profileContextMenu && !tabContextMenu && !agentTabMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (popoverRef.current?.contains(e.target as Node)) return;
      if (e.target instanceof Element && e.target.closest('.app-context-menu')) return;
      setQuickCmdPopover(null);
      setQuickAiPopover(null);
      setProfileContextMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeAllMenus();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [quickCmdPopover, quickAiPopover, profileContextMenu, tabContextMenu, agentTabMenu, closeAllMenus]);

  useEffect(() => {
    const el = popoverRef.current;
    const anchor = quickCmdPopover || quickAiPopover;
    if (!el || !anchor) return;
    const rect = el.getBoundingClientRect();
    const pos = fitContextMenuToViewport(anchor.x, anchor.y, rect.width, rect.height);
    el.style.left = `${pos.x}px`;
    el.style.top = `${pos.y}px`;
  }, [quickCmdPopover, quickAiPopover]);

  useEffect(() => {
    if (renamingSessionId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingSessionId]);

  // 委托子会话在父会话已打开时仅作为父会话下的缩进子行展示，
  // 避免点击子行加入 agentTabs 后在左侧导航树里重复出现第二个标签。
  const visibleAgentTabs = useMemo(() => {
    const openNativeIds = new Set(
      agentTabs.filter(tab => tab.shape === 'native').map(tab => tab.sessionId),
    );
    return agentTabs.filter(tab => {
      if (tab.shape !== 'native') return true;
      return !hasOpenDelegatedAncestor(tab.sessionId, openNativeIds, delegatedMetaById);
    });
  }, [agentTabs, delegatedMetaById]);

  // Build unified tree from canonical model
  const model = useMemo(() => buildProjectTasksTree({
    projects,
    profiles,
    sessions,
    agentTabs: visibleAgentTabs,
    tabGroups,
    gitChangesTab,
    gitHistoryTab,
    taskSummaries,
    hiddenGroups: hiddenProjects,
  }), [projects, profiles, sessions, visibleAgentTabs, tabGroups, gitChangesTab, gitHistoryTab, taskSummaries, hiddenProjects]);

  // Status counts across all opened tabs (terminals, editors, agents, git views, replay, scheduled tasks)
  const statusCounts = useMemo(() => {
    let active = (scheduledTasksTabOpen ? 1 : 0) + claudeReplayTabs.length;
    let approval = 0;
    for (const group of model.groups) {
      for (const leaf of group.sessions) {
        active += 1;
        const light = getLeafLight(leaf, terminalActivities);
        if (light === 'attention' || light === 'failed') approval += 1;
        if (leaf.kind === 'agent' && leaf.tab.shape === 'native') {
          const descendants = descendantsByParent[leaf.tab.sessionId] ?? [];
          active += descendants.length;
          approval += descendants.filter(delegatedNeedsAttention).length;
        }
      }
    }
    return { active, approval };
  }, [model.groups, terminalActivities, scheduledTasksTabOpen, claudeReplayTabs.length, descendantsByParent]);

  const projectsByName = useMemo(() => new Map(projects.map(p => [p.name, p])), [projects]);

  // 记住每个项目最近一次任务时间（单调递增）：关闭任务标签后仍保留，项目排序不回退到名称排序。
  useEffect(() => {
    if (!viewStateLoaded) return;
    setProjectLastTaskAt(prev => mergeProjectLastTaskTimestamps(model.groups, terminalActivities, prev));
  }, [viewStateLoaded, model.groups, terminalActivities]);

  const filteredGroups = useMemo(() => {
    const pinnedNames = new Set(projects.filter(p => p.pinned).map(p => p.name));
    const list = model.groups.map(group => {
      // 会话保持稳定的打开顺序，不随执行/完成/待确认状态跳动，避免在树里来回换位。
      const sortedSessions = [...group.sessions]
        .filter(leaf => matchesStatusFilter(leaf, getLeafLight(leaf, terminalActivities), statusFilter)
          || leaf.kind === 'agent' && leaf.tab.shape === 'native' && (descendantsByParent[leaf.tab.sessionId] ?? []).some(delegatedNeedsAttention));
      return {
        ...group,
        sessions: sortedSessions,
        isPinned: pinnedNames.has(group.id),
        lastTaskAt: Math.max(
          projectLastTaskAt[group.id] ?? 0,
          groupLastTaskTimestamp(group, terminalActivities),
        ),
      };
    });
    const visible = statusFilter === 'all'
      ? list
      : list.filter(g => g.sessions.length > 0);
    // 置顶项目优先，其余按最近执行任务时间倒序；无任务记录或时间相同时回退到名称自然排序
    visible.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      if (isDockerClient()) {
        if (a.id === '服务器工作区' && b.id !== '服务器工作区') return -1;
        if (b.id === '服务器工作区' && a.id !== '服务器工作区') return 1;
      }
      if (a.lastTaskAt !== b.lastTaskAt) return b.lastTaskAt - a.lastTaskAt;
      return a.label.localeCompare(b.label, 'zh-CN', { numeric: true, sensitivity: 'base' });
    });
    return visible;
  }, [model.groups, projects, statusFilter, terminalActivities, projectLastTaskAt, descendantsByParent]);

  const toggleProject = (id: string) => {
    setCollapsedProjects(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleCmdGroup = (id: string) => {
    setExpandedCmdGroups(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const activateTerminalSession = useCallback((sessionId: string) => {
    const store = useAppStore.getState();
    store.setLastClickRegion('tab');
    store.selectProfile(null);
    if (store.splitMode !== 'off') {
      if (!store.splitSlots.some(slot => slot.sessionId === sessionId)) {
        store.placeSessionInSplitSlot(sessionId);
      } else {
        store.setActiveSession(sessionId);
      }
    } else {
      store.setActiveSession(sessionId);
    }
  }, []);

  const handleRenameSubmit = (sessionId: string) => {
    const trimmed = renameValue.trim();
    if (trimmed && trimmed !== renameBaseline) renameSession(sessionId, trimmed);
    setRenamingSessionId(null);
  };

  const confirmDeleteProfile = async () => {
    if (!confirmDeleteProfileId) return;
    const id = confirmDeleteProfileId;
    setConfirmDeleteProfileId(null);
    try {
      await deleteProfileCmd(id);
      removeProfile(id);
      const updated = await getAllProfiles();
      setProfiles(updated);
    } catch (err) {
      useAppStore.getState().showToast(`删除命令失败：${String(err)}`, 'error');
    }
  };

  const handleOpenQuickAi = (e: React.MouseEvent, project: Project | undefined) => {
    e.stopPropagation();
    closeAllMenus();
    if (!project?.path) {
      setEditingProject(project?.name || '');
      return;
    }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setQuickAiPopover({ x: rect.left, y: rect.bottom + 4, project });
  };

  const handleOpenQuickShell = (e: React.MouseEvent, group: ProjectTasksGroup, project: Project | undefined) => {
    e.stopPropagation();
    useAppStore.getState().setLastClickRegion('tab');
    void openTerminalInDir(project?.path || undefined, { groupName: group.label }).catch(console.error);
  };

  const handleOpenQuickCmds = (e: React.MouseEvent, group: ProjectTasksGroup) => {
    e.stopPropagation();
    closeAllMenus();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setQuickCmdPopover({
      x: rect.left,
      y: rect.bottom + 4,
      groupName: group.label,
      profiles: group.profiles,
    });
  };

  const hasFooterItems = scheduledTasksTabOpen || claudeReplayTabs.length > 0;

  return (
    <aside
      className="uwn-sidebar"
      style={{ width: `${width}px` }}
      aria-label="工作区"
      data-active={isActive ? 'true' : 'false'}
    >
      {/* Top header */}
      <div className="uwn-header">
        <div className="uwn-header-title">
          <span>工作区</span>
          {model.openSessionCount > 0 && (
            <span className="uwn-count-pill" title={`当前已打开 ${model.openSessionCount} 个会话`}>
              {model.openSessionCount}
            </span>
          )}
        </div>
        <div className="uwn-header-actions">
          <button
            type="button"
            className="uwn-icon-btn"
            title="添加项目"
            aria-label="添加项目"
            onClick={() => setEditingProject('')}
          >
            <FolderPlus size={14} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="uwn-icon-btn"
            title="新建快捷命令"
            aria-label="新建快捷命令"
            onClick={() => onAddProfile(projects.find(p => !hiddenProjects.has(p.name))?.name)}
          >
            <Plus size={15} strokeWidth={2} />
          </button>
        </div>
      </div>

      {/* Status Filter Pills */}
      <div className="uwn-controls">
        <div className="uwn-filter-pills" role="tablist" aria-label="按会话状态筛选">
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'all'}
            className={`uwn-pill${statusFilter === 'all' ? ' active' : ''}`}
            onClick={() => setStatusFilter('all')}
          >
            全部
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'active'}
            className={`uwn-pill${statusFilter === 'active' ? ' active' : ''}`}
            onClick={() => {
              setStatusFilter('active');
              // 切到「进行中」时清空折叠记录，无论之前折叠状态如何都全部展开
              setCollapsedProjects(new Set());
            }}
          >
            <span className="uwn-pill-dot running" />
            进行中{statusCounts.active > 0 ? ` ${statusCounts.active}` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'approval'}
            className={`uwn-pill${statusFilter === 'approval' ? ' active' : ''}`}
            onClick={() => setStatusFilter('approval')}
          >
            <span className="uwn-pill-dot approval" />
            待处理{statusCounts.approval > 0 ? ` ${statusCounts.approval}` : ''}
          </button>
          <button
            type="button"
            className={`uwn-quick-cmd-toggle${showQuickCommands ? ' active' : ''}`}
            title={showQuickCommands ? '隐藏项目下的快捷命令' : '显示项目下的快捷命令'}
            aria-label={showQuickCommands ? '隐藏项目下的快捷命令' : '显示项目下的快捷命令'}
            aria-pressed={showQuickCommands}
            onClick={() => setShowQuickCommands(v => !v)}
          >
            <Play size={11} fill={showQuickCommands ? 'currentColor' : 'none'} />
          </button>
        </div>
      </div>

      {/* Unified Project -> Active Sessions + Collapsible Quick Commands Tree */}
      <div className="uwn-tree" role="tree">
        {filteredGroups.length === 0 ? (
          <div className="uwn-empty">
            {statusFilter !== 'all' ? (
              <span>没有匹配的项目或会话</span>
            ) : (
              <>
                <span>还没有项目</span>
                <button
                  type="button"
                  className="uwn-empty-btn"
                  onClick={() => setEditingProject('')}
                >
                  <FolderPlus size={13} />
                  <span>添加第一个项目</span>
                </button>
              </>
            )}
          </div>
        ) : (
          filteredGroups.map(group => {
            const project = projectsByName.get(group.id);
            const isExpanded = !collapsedProjects.has(group.id);
            const cmdExpanded = expandedCmdGroups.has(group.id);
            const isProjectSelected = isNavSelectionActive && selectedProfileId === group.id;
            return (
              <div key={group.id} className="uwn-project-block" role="treeitem" aria-expanded={isExpanded} aria-selected={isProjectSelected}>
                {/* Project Header */}
                <div
                  className={`uwn-project-row${isProjectSelected ? ' selected' : ''}`}
                  onClick={() => {
                    const store = useAppStore.getState();
                    const wasSelected = (store.lastClickRegion === 'config' || store.lastClickRegion === 'history')
                      && store.selectedProfileId === group.id;
                    store.setLastClickRegion('config');
                    selectProfile(group.id);
                    if (wasSelected) toggleProject(group.id);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    useAppStore.getState().setLastClickRegion('config');
                    selectProfile(group.id);
                    closeAllMenus();
                    setGroupContextMenu({ x: e.clientX, y: e.clientY, group: group.id });
                  }}
                >
                  <button
                    type="button"
                    className="uwn-chevron-btn"
                    title={isExpanded ? '折叠项目' : '展开项目'}
                    aria-label={isExpanded ? `折叠 ${group.label}` : `展开 ${group.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleProject(group.id);
                    }}
                  >
                    <ChevronRight
                      size={13}
                      className={`uwn-chevron${isExpanded ? ' expanded' : ''}`}
                      aria-hidden="true"
                    />
                  </button>
                  {isExpanded ? (
                    <FolderOpen size={14} className="uwn-folder-icon" aria-hidden="true" />
                  ) : (
                    <Folder size={14} className="uwn-folder-icon" aria-hidden="true" />
                  )}
                  <span className="uwn-project-name" title={project?.path || group.label}>
                    {group.label}
                  </span>
                  {group.sessions.length > 0 && (
                    <span className="uwn-project-count">{group.sessions.length}</span>
                  )}

                  {/* Hover quick actions: +AI / >_ / ▶ */}
                  <div className="uwn-project-actions" onClick={(e) => e.stopPropagation()}>
                    {project?.path && (
                      <button
                        type="button"
                        className="uwn-act-btn uwn-act-ai"
                        title="新建 AI 会话"
                        aria-label={`在 ${group.label} 新建 AI 会话`}
                        onClick={(e) => handleOpenQuickAi(e, project)}
                      >
                        <Sparkles size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="uwn-act-btn"
                      title="打开命令行终端"
                      aria-label={`在 ${group.label} 打开命令行`}
                      onClick={(e) => handleOpenQuickShell(e, group, project)}
                    >
                      <Terminal size={12} />
                    </button>
                    <button
                      type="button"
                      className="uwn-act-btn uwn-act-run"
                      title="快捷命令"
                      aria-label={`运行 ${group.label} 的快捷命令`}
                      onClick={(e) => handleOpenQuickCmds(e, group)}
                    >
                      <Play size={11} fill="currentColor" />
                    </button>
                  </div>
                </div>

                {/* Project Children */}
                {isExpanded && (
                  <div className="uwn-project-children">
                    {/* Active Sessions */}
                    {group.sessions.map(leaf => {
                      const key = leafKey(leaf);
                      const light = getLeafLight(leaf, terminalActivities);

                      if (leaf.kind === 'agent') {
                        const tab = leaf.tab;
                        const active = !isNavSelectionActive && activeSpecialTab === 'agent-chat' && activeAgentTabKey === tab.key;
                        const unread = Boolean(unreadTasks[`a:${tab.key}`]);
                        const childList = tab.shape === 'native' ? descendantsByParent[tab.sessionId] ?? [] : [];
                        const childApprovalCount = childList.reduce((sum, c) => sum + (delegatedNeedsAttention(c) ? Math.max(1, c.approvals?.length ?? 0) : 0), 0);
                        return (
                          <React.Fragment key={key}>
                          <div
                            className={`uwn-session-row${active ? ' active' : ''}${unread ? ' unread' : ''}`}
                            title={unread ? `${tab.title}（任务已完成，点击查看）` : tab.title}
                            onClick={() => {
                              const store = useAppStore.getState();
                              store.setLastClickRegion('tab');
                              store.selectProfile(null);
                              setActiveAgentTab(tab.key);
                            }}
                            onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                            onAuxClick={(e) => {
                              if (e.button === 1) { e.preventDefault(); closeAgentTab(tab.key); }
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              closeAllMenus();
                              setAgentTabMenu({ x: e.clientX, y: e.clientY, key: tab.key });
                            }}
                          >
                            <span
                              className={`uwn-status-dot${getIndicatorClassName(light)}`}
                              style={{ background: getIndicatorColor(light) }}
                              title={getIndicatorTitle(light, tab.provider) || undefined}
                            />
                            <AgentIcon provider={tab.provider} className="uwn-agent-icon" />
                            <span className="uwn-session-title">{tab.title}</span>
                            {childApprovalCount > 0 && (
                              <span className="uwn-child-approval-dot" title={`${childApprovalCount} 项子任务待审批`} aria-label="子任务待审批" />
                            )}
                            {unread && (
                              <span className="uwn-unread-dot" title="任务已完成，点击查看" aria-label="未读任务" />
                            )}
                            <button
                              type="button"
                              className="uwn-close-btn"
                              title="关闭会话"
                              onClick={(e) => { e.stopPropagation(); closeAgentTab(tab.key); }}
                            >
                              <X size={12} />
                            </button>
                          </div>
                          {childList.map(child => {
                            const childKey = nativeAgentTabKey(child.id);
                            const childActive = !isNavSelectionActive && activeSpecialTab === 'agent-chat' && activeAgentTabKey === childKey;
                            const childLight = getNativeAgentLight(child.status);
                            return (
                              <div
                                key={`child-${child.id}`}
                                className={`uwn-session-row uwn-session-child-row${childActive ? ' active' : ''}`}
                                style={{ '--delegation-indent': `${14 + 12 * child.navigationDepth}px` } as React.CSSProperties}
                                title={`委托子会话：${child.title}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openExistingAgentSession(child);
                                }}
                                onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                                onAuxClick={(e) => {
                                  e.preventDefault();
                                  if (e.button === 1) { e.stopPropagation(); closeAgentTab(childKey); }
                                }}
                                onContextMenu={(e) => e.preventDefault()}
                              >
                                <span
                                  className={`uwn-status-dot${getIndicatorClassName(childLight)}`}
                                  style={{ background: getIndicatorColor(childLight) }}
                                  title={getIndicatorTitle(childLight, child.provider) || undefined}
                                />
                                <AgentIcon provider={child.provider} className="uwn-agent-icon" />
                                <span className="uwn-session-title">{child.title}</span>
                                {(child.approvals?.length ?? 0) > 0 && (
                                  <span className="uwn-child-approval-dot" title={`${child.approvals.length} 项待审批`} aria-label="待审批" />
                                )}
                                <button type="button" className="uwn-close-btn" title="关闭子会话" aria-label={`关闭子会话：${child.title}`}
                                  onClick={e => { e.stopPropagation(); closeAgentTab(childKey); }}>
                                  <X size={12} />
                                </button>
                              </div>
                            );
                          })}
                          </React.Fragment>
                        );
                      }

                      if (leaf.kind === 'terminal') {
                        const session = leaf.session;
                        const active = !isNavSelectionActive && activeSpecialTab === null && activeSessionId === session.id;
                        const summary = taskSummaries[session.id];
                        const displayTitle = session.sessionType === 'editor'
                          ? session.profileName
                          : terminalDisplayTitle(session.profileName, summary, session.manualTitle);
                        const isRenaming = renamingSessionId === session.id;
                        const profile = profiles.find(p => p.id === session.profileId);
                        const badge = session.sessionType === 'editor'
                          ? null
                          : (TYPE_BADGE[profile?.terminalType || ''] || 'SH');
                        const unread = session.sessionType !== 'editor' && Boolean(unreadTasks[`t:${session.id}`]);

                        return (
                          <div
                            key={key}
                            className={`uwn-session-row${active ? ' active' : ''}${unread ? ' unread' : ''}`}
                            title={unread ? `${displayTitle}（任务已完成，点击查看）` : displayTitle}
                            onClick={() => activateTerminalSession(session.id)}
                            onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                            onAuxClick={(e) => {
                              if (e.button === 1) { e.preventDefault(); handleCloseTerminal(session.id); }
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              closeAllMenus();
                              setTabContextMenu({ x: e.clientX, y: e.clientY, sessionId: session.id });
                            }}
                          >
                            {session.sessionType === 'editor' ? (
                              <FileText size={13} className="uwn-editor-icon" aria-hidden="true" />
                            ) : (
                              <>
                                <span
                                  className={`uwn-status-dot${getIndicatorClassName(light)}`}
                                  style={{ background: getIndicatorColor(light, session.tabColor) }}
                                  title={getIndicatorTitle(light) || undefined}
                                />
                                {badge && <span className="uwn-type-badge">{badge}</span>}
                              </>
                            )}
                            {isRenaming ? (
                              <input
                                ref={renameInputRef}
                                className="uwn-rename-input"
                                value={renameValue}
                                onChange={(e) => setRenameValue(e.target.value)}
                                onKeyDown={(e) => {
                                  e.stopPropagation();
                                  if (e.key === 'Enter') handleRenameSubmit(session.id);
                                  if (e.key === 'Escape') setRenamingSessionId(null);
                                }}
                                onBlur={() => handleRenameSubmit(session.id)}
                                onClick={(e) => e.stopPropagation()}
                              />
                            ) : (
                              <span
                                className="uwn-session-title"
                                style={session.tabColor ? { color: session.tabColor } : undefined}
                              >
                                {displayTitle}
                              </span>
                            )}
                            {unread && (
                              <span className="uwn-unread-dot" title="任务已完成，点击查看" aria-label="未读任务" />
                            )}
                            <button
                              type="button"
                              className="uwn-close-btn"
                              title="关闭会话"
                              onClick={(e) => { e.stopPropagation(); handleCloseTerminal(session.id); }}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        );
                      }

                      // Git changes / Git history tab
                      const isChanges = leaf.kind === 'git-changes';
                      const active = !isNavSelectionActive && activeSpecialTab === leaf.kind;
                      const label = isChanges ? '未提交变更' : 'Git 历史记录';
                      return (
                        <div
                          key={key}
                          className={`uwn-session-row${active ? ' active' : ''}`}
                          onClick={() => {
                            const store = useAppStore.getState();
                            store.setLastClickRegion('tab');
                            store.selectProfile(null);
                            if (isChanges && store.gitChangesTab) store.openGitChangesTab(store.gitChangesTab);
                            else if (!isChanges && store.gitHistoryTab) store.openGitHistoryTab(store.gitHistoryTab);
                          }}
                          onMouseDown={(e) => {
                            if (e.button === 1) e.preventDefault();
                          }}
                          onAuxClick={(e) => {
                            if (e.button === 1) {
                              e.preventDefault();
                              const store = useAppStore.getState();
                              if (isChanges) store.closeGitChangesTab();
                              else store.closeGitHistoryTab();
                            }
                          }}
                        >
                          <GitBranch size={13} className="uwn-git-icon" aria-hidden="true" />
                          <span className="uwn-session-title">{label}</span>
                          <button
                            type="button"
                            className="uwn-close-btn"
                            title="关闭"
                            onClick={(e) => {
                              e.stopPropagation();
                              const store = useAppStore.getState();
                              if (isChanges) store.closeGitChangesTab();
                              else store.closeGitHistoryTab();
                            }}
                          >
                            <X size={12} />
                          </button>
                        </div>
                      );
                    })}

                    {/* Collapsible Quick Commands sub-section */}
                    {showQuickCommands && statusFilter === 'all' && group.profiles.length > 0 && (
                      <div className="uwn-cmd-section">
                        <div
                          className="uwn-cmd-header"
                          onClick={() => toggleCmdGroup(group.id)}
                        >
                          <ChevronRight
                            size={12}
                            className={`uwn-chevron${cmdExpanded ? ' expanded' : ''}`}
                            aria-hidden="true"
                          />
                          <Play size={11} className="uwn-cmd-header-icon" aria-hidden="true" />
                          <span className="uwn-cmd-header-label">快捷命令</span>
                          <span className="uwn-cmd-count">{group.profiles.length}</span>
                          <button
                            type="button"
                            className="uwn-cmd-add-btn"
                            title="在此项目添加快捷命令"
                            onClick={(e) => {
                              e.stopPropagation();
                              onAddProfile(group.id);
                            }}
                          >
                            <Plus size={12} />
                          </button>
                        </div>
                        {cmdExpanded && (
                          <div className="uwn-cmd-list">
                            {group.profiles.map(profile => {
                              const firstCmd = profile.startupCommands?.find(c => c.trim()) || '';
                              return (
                                <div
                                  key={profile.id}
                                  className={`uwn-cmd-row${isNavSelectionActive && selectedProfileId === profile.id ? ' selected' : ''}`}
                                  title={firstCmd ? `${profile.name}（双击运行）\n${firstCmd}` : `${profile.name}（双击运行）`}
                                  onClick={() => {
                                    useAppStore.getState().setLastClickRegion('config');
                                    selectProfile(profile.id);
                                  }}
                                  onDoubleClick={() => onStartTerminal(profile)}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    useAppStore.getState().setLastClickRegion('config');
                                    selectProfile(profile.id);
                                    closeAllMenus();
                                    setProfileContextMenu({ x: e.clientX, y: e.clientY, profile });
                                  }}
                                >
                                  <span className="uwn-cmd-badge">
                                    {TYPE_BADGE[profile.terminalType] || profile.terminalType.toUpperCase()}
                                  </span>
                                  <span className="uwn-cmd-name">{profile.name}</span>
                                  <button
                                    type="button"
                                    className="uwn-cmd-run-btn"
                                    title={`运行 ${profile.name}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onStartTerminal(profile);
                                    }}
                                    onDoubleClick={(e) => e.stopPropagation()}
                                  >
                                    <Play size={10} fill="currentColor" />
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}

        {/* Special Views Footer (Scheduled tasks / Replay tabs) */}
        {hasFooterItems && (
          <div className="uwn-special-section">
            <div className="uwn-special-label">其他视图</div>
            {scheduledTasksTabOpen && (
              <div
                className={`uwn-session-row${!isNavSelectionActive && activeSpecialTab === 'scheduled-tasks' ? ' active' : ''}`}
                onClick={() => {
                  const store = useAppStore.getState();
                  store.setLastClickRegion('tab');
                  store.selectProfile(null);
                  openScheduledTasksPage();
                }}
                onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); closeScheduledTasksPage(); } }}
              >
                <CalendarClock size={13} className="uwn-git-icon" aria-hidden="true" />
                <span className="uwn-session-title">定时任务</span>
                <button
                  type="button"
                  className="uwn-close-btn"
                  title="关闭"
                  onClick={(e) => { e.stopPropagation(); closeScheduledTasksPage(); }}
                >
                  <X size={12} />
                </button>
              </div>
            )}
            {claudeReplayTabs.map(tab => {
              const tabKey = sessionReplayTabKey(tab);
              const active = !isNavSelectionActive && activeSpecialTab === 'claude-replay'
                && claudeReplayTab !== null
                && sessionReplayTabKey(claudeReplayTab) === tabKey;
              return (
                <div
                  key={tabKey}
                  className={`uwn-session-row${active ? ' active' : ''}`}
                  onClick={() => {
                    const store = useAppStore.getState();
                    store.setLastClickRegion('tab');
                    store.selectProfile(null);
                    openClaudeReplayTab(tab);
                  }}
                  onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                  onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); closeClaudeReplayTab(tab.sessionId, tab.provider); } }}
                >
                  <AgentIcon provider={tab.provider ?? 'claude'} className="uwn-agent-icon" />
                  <span className="uwn-session-title">{tab.title || '会话回放'}</span>
                  <button
                    type="button"
                    className="uwn-close-btn"
                    title="关闭"
                    onClick={(e) => { e.stopPropagation(); closeClaudeReplayTab(tab.sessionId, tab.provider); }}
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Quick Commands Portal Popover */}
      {quickCmdPopover && createPortal(
        <div
          ref={popoverRef}
          className="uwn-popover"
          style={{ left: quickCmdPopover.x, top: quickCmdPopover.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="uwn-popover-head">
            <span>{quickCmdPopover.groupName} · 快捷命令</span>
          </div>
          {quickCmdPopover.profiles.length === 0 ? (
            <div className="uwn-popover-empty">暂无快捷命令</div>
          ) : (
            quickCmdPopover.profiles.map(profile => (
              <button
                key={profile.id}
                type="button"
                className="uwn-popover-item"
                onClick={() => {
                  setQuickCmdPopover(null);
                  onStartTerminal(profile);
                }}
              >
                <Play size={11} className="uwn-popover-play" fill="currentColor" />
                <span className="uwn-popover-name">{profile.name}</span>
                <span className="uwn-popover-badge">
                  {TYPE_BADGE[profile.terminalType] || profile.terminalType.toUpperCase()}
                </span>
              </button>
            ))
          )}
          <div className="uwn-popover-sep" />
          <button
            type="button"
            className="uwn-popover-item uwn-popover-add"
            onClick={() => {
              const targetGroup = quickCmdPopover.groupName;
              setQuickCmdPopover(null);
              onAddProfile(targetGroup);
            }}
          >
            <Plus size={12} />
            <span>添加快捷命令</span>
          </button>
        </div>,
        document.body,
      )}

      {/* Quick AI Launch Portal Popover */}
      {quickAiPopover && (
        <AppContextMenu x={quickAiPopover.x} y={quickAiPopover.y} zIndex={2200}
          className="uwn-ai-popover" onClose={() => setQuickAiPopover(null)} ariaLabel="新建 AI 会话">
          <ProjectLaunchMenuItems
            project={quickAiPopover.project}
            onLaunched={() => setQuickAiPopover(null)}
          />
        </AppContextMenu>
      )}

      {/* Profile Context Menu：与配置面板保持一致的「启动 / 编辑配置… / 创建副本 / 删除配置…」用词 */}
      {profileContextMenu && (
        <AppContextMenu
          x={profileContextMenu.x}
          y={profileContextMenu.y}
          onClose={() => setProfileContextMenu(null)}
          minWidth={180}
          ariaLabel="快捷命令菜单"
        >
          <AppContextMenuItem icon={<Play size={14} strokeWidth={1.6} />} onClick={() => onStartTerminal(profileContextMenu.profile)}>
            启动
          </AppContextMenuItem>
          <AppContextMenuItem icon={<SquarePen size={14} strokeWidth={1.6} />} onClick={() => onEditProfile(profileContextMenu.profile)}>
            编辑配置…
          </AppContextMenuItem>
          <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => onCopyProfile(profileContextMenu.profile)}>
            创建副本
          </AppContextMenuItem>
          <AppContextMenuSeparator />
          <AppContextMenuItem
            icon={<Trash2 size={14} strokeWidth={1.6} />}
            danger
            onClick={() => setConfirmDeleteProfileId(profileContextMenu.profile.id)}
          >
            删除配置…
          </AppContextMenuItem>
        </AppContextMenu>
      )}

      {/* Project Context Menu */}
      {groupContextMenu && (
        <ProjectContextMenu
          x={groupContextMenu.x}
          y={groupContextMenu.y}
          groupName={groupContextMenu.group}
          onStartTerminal={onStartTerminal}
          onAddProfile={onAddProfile}
          onEditProject={(name) => setEditingProject(name || '')}
          onDeleteProject={setConfirmDeleteProject}
          onClose={() => setGroupContextMenu(null)}
        />
      )}

      {/* Session & Agent Tab Context Menus */}
      {tabContextMenu && (
        <TabContextMenu
          x={tabContextMenu.x}
          y={tabContextMenu.y}
          sessionId={tabContextMenu.sessionId}
          sessions={sessions}
          profiles={profiles}
          onStartTerminal={onStartTerminal}
          onClose={() => setTabContextMenu(null)}
          onRename={(s: TerminalSession | undefined) => {
            if (!s) return;
            const displayed = s.manualTitle
              ? s.profileName
              : (useTaskSummaryStore.getState().summaries[s.id]?.summary?.trim() || s.profileName);
            setRenameValue(displayed);
            setRenameBaseline(displayed);
            setRenamingSessionId(s.id);
            setTabContextMenu(null);
          }}
          onCloseSession={(id: string) => {
            setTabContextMenu(null);
            handleCloseTerminal(id);
          }}
          onCloseOthers={(keepId: string) => {
            setTabContextMenu(null);
            const target = sessions.find(s => s.id === keepId);
            // 修复：编辑器菜单的「关闭其他编辑器」此前会遍历关闭所有非当前会话（含运行中的终端）。
            for (const s of sessions) {
              if (s.id === keepId) continue;
              if (target?.sessionType === 'editor' && s.sessionType !== 'editor') continue;
              handleCloseTerminal(s.id);
            }
          }}
        />
      )}

      {agentTabMenu && (() => {
        const tab = agentTabs.find(t => t.key === agentTabMenu.key && t.shape === 'native');
        if (!tab || tab.shape !== 'native') return null;
        return (
          <AgentTabContextMenu
            x={agentTabMenu.x}
            y={agentTabMenu.y}
            tab={tab}
            onClose={() => setAgentTabMenu(null)}
          />
        );
      })()}

      {/* Dialogs */}
      {editingProject !== null && (
        <ProjectEditDialog targetName={editingProject || undefined} onClose={() => setEditingProject(null)} />
      )}
      {confirmDeleteProject && (
        <ProjectDeleteDialog projectName={confirmDeleteProject} onClose={() => setConfirmDeleteProject(null)} />
      )}
      {confirmDeleteProfileId && (
        <ConfirmDialog
          title="确认删除"
          message="确定要删除此快捷命令配置吗？"
          onClose={() => setConfirmDeleteProfileId(null)}
          onConfirm={confirmDeleteProfile}
          confirmText="删除"
        />
      )}
      {sessionConfirmDialog && (
        <ConfirmDialog
          title={sessionConfirmDialog.title}
          message={sessionConfirmDialog.message}
          onClose={() => setSessionConfirmDialog(null)}
          onConfirm={sessionConfirmDialog.onConfirm}
        />
      )}
      {draftCloseDialog && (
        <Dialog
          title="草稿有未保存的内容"
          role="alertdialog"
          className="tb-confirm-dialog"
          onClose={() => setDraftCloseDialog(null)}
          footer={(
            <>
              <button className="btn-secondary" onClick={() => setDraftCloseDialog(null)}>取消</button>
              <button className="btn-danger" onClick={handleDraftDiscard}>不保存</button>
              <button className="btn-primary" onClick={handleDraftSaveAs}>另存为...</button>
            </>
          )}
        >
          <div className="tb-confirm-message">是否保存此草稿？</div>
        </Dialog>
      )}

      {/* Resize handle */}
      <div
        className={`uwn-resize-handle${isResizing ? ' active' : ''}`}
        {...resizeHandleProps}
      />
    </aside>
  );
};
