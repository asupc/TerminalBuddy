import { FC, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  CheckSquare,
  Clock,
  Command,
  ExternalLink,
  FileDiff,
  FolderGit2,
  GitBranch,
  Grid2X2,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  Moon,
  PanelLeftClose,
  Plus,
  Search,
  Settings,
  ShieldAlert,
  SquareTerminal,
  Sun,
  Terminal as TerminalIcon,
} from 'lucide-react';
import type { Profile } from '../../types';
import { useAppStore, nativeAgentTabKey } from '../../stores/appStore';
import { useTaskSummaryStore } from '../../stores/taskSummaryStore';
import { getGitRepositoryStatus, gitGetChangedFiles, type GitChangedFile, type GitRepositoryStatus } from '../../services/tauri/git';
import {
  applyTheme,
  getAppSettings,
  isCommandDeckSkin,
  saveAppSettings,
  saveTheme,
  type DeckLayout,
} from '../../utils/settings';
import { notifyTerminalPanelResize } from '../../utils/terminalResizeEvent';
import { isGroupHidden } from '../../utils/projectVisibility';
import { useHiddenProjectNames } from '../../hooks/useHiddenProjectNames';
import { ApprovalInbox } from './ApprovalInbox';
import { requestOrchestrationFocus } from '../agent-chat/orchestrationUi';
import { useGlobalApprovals, type DeckApprovalItem, type GlobalApprovalsApi } from './useGlobalApprovals';

type FocusSubview = 'chat' | 'term' | 'diff';
type MobileTab = 'deck' | 'approvals' | 'focus' | 'settings';

const LAYOUT_LABELS: Record<DeckLayout, string> = {
  bento: '标准 Bento',
  inbox: '审批优先',
  wall: '监控墙',
};

const normPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

const statusLabel = (s?: string): string => {
  switch (s) {
    case 'running': return '运行中';
    case 'approval': return '待审批';
    case 'idle': return '空闲';
    case 'background': return '后台运行';
    case 'error': return '异常';
    case 'stopping': return '停止中';
    default: return s || '就绪';
  }
};

const monogram = (name: string): string => {
  const ascii = name.replace(/[^a-zA-Z0-9]/g, '');
  if (ascii.length >= 2) return ascii.slice(0, 2).toUpperCase();
  return name.slice(0, 2);
};

interface DeckProject {
  key: string;
  name: string;
  path: string;
}

/** 并行指挥舱自治宿主：仅在 workbenchMode === 'parallel-deck' 时激活，覆盖层不重建中央 TerminalPanel。 */
export const ParallelDeckShell: FC<{ onStartTerminal: (profile: Profile) => void }> = ({ onStartTerminal }) => {
  const [workbenchMode, setWorkbenchMode] = useState(() => getAppSettings().workbenchMode);
  const [deckLayout, setDeckLayout] = useState<DeckLayout>(() => getAppSettings().deckLayout || 'bento');
  const [deckDensity, setDeckDensity] = useState(() => getAppSettings().deckDensity || 'standard');
  const [pdView, setPdView] = useState<'deck' | 'focus'>('deck');
  const [isMobile, setIsMobile] = useState(() => window.innerWidth <= 760 || document.body.classList.contains('phone-mode'));
  const [mobileTab, setMobileTab] = useState<MobileTab>('deck');
  const [selectedProjectPath, setSelectedProjectPath] = useState<string>('');
  const [inboxScope, setInboxScope] = useState<'all' | 'project'>('all');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');

  const activeSessionId = useAppStore(s => s.activeSessionId);
  const activeSpecialTab = useAppStore(s => s.activeSpecialTab);
  const activeAgentTabKey = useAppStore(s => s.activeAgentTabKey);
  const sessions = useAppStore(s => s.sessions);
  const agentTabs = useAppStore(s => s.agentTabs);
  const profiles = useAppStore(s => s.profiles);
  const projects = useAppStore(s => s.projects);
  const hiddenProjects = useHiddenProjectNames();
  const sessionDirectories = useAppStore(s => s.sessionDirectories);
  const setActiveSession = useAppStore(s => s.setActiveSession);
  const setActiveSpecialTab = useAppStore(s => s.setActiveSpecialTab);
  const setActiveAgentTab = useAppStore(s => s.setActiveAgentTab);
  const openAgentTab = useAppStore(s => s.openAgentTab);
  const openGitChangesTab = useAppStore(s => s.openGitChangesTab);
  const openScheduledTasksPage = useAppStore(s => s.openScheduledTasksPage);
  const openSettingsDialog = useAppStore(s => s.openSettingsDialog);
  const openUsageCenter = useAppStore(s => s.openUsageCenter);
  const showToast = useAppStore(s => s.showToast);
  const taskSummaries = useTaskSummaryStore(s => s.summaries);

  const enabled = workbenchMode === 'parallel-deck';
  const approvals: GlobalApprovalsApi = useGlobalApprovals(enabled);

  // 监听设置变更（外观设置页或顶栏模式切换）同步工作台开关与布局预设
  useEffect(() => {
    const sync = () => {
      const s = getAppSettings();
      setWorkbenchMode(s.workbenchMode);
      setDeckLayout(s.deckLayout || 'bento');
      setDeckDensity(s.deckDensity || 'standard');
    };
    const onResize = () => setIsMobile(window.innerWidth <= 760 || document.body.classList.contains('phone-mode'));
    window.addEventListener('app-settings-changed', sync);
    window.addEventListener('resize', onResize);
    const bodyObs = new MutationObserver(onResize);
    bodyObs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => {
      window.removeEventListener('app-settings-changed', sync);
      window.removeEventListener('resize', onResize);
      bodyObs.disconnect();
    };
  }, []);

  // 专注模式（桌面或手机会话 Tab）下把真实 .main-content 提升为居中卡片，绝不卸载重建
  const focusActive = enabled && (isMobile ? mobileTab === 'focus' : pdView === 'focus');
  useEffect(() => {
    const root = document.querySelector('.app-container') as HTMLElement | null;
    if (!root) return;
    root.classList.toggle('pd-focus-mode', focusActive && !isMobile);
    root.classList.toggle('pd-mobile-focus', focusActive && isMobile);
    if (focusActive) {
      const raf = requestAnimationFrame(() => notifyTerminalPanelResize());
      const t = window.setTimeout(() => notifyTerminalPanelResize(), 140);
      return () => {
        cancelAnimationFrame(raf);
        window.clearTimeout(t);
        root.classList.remove('pd-focus-mode', 'pd-mobile-focus');
      };
    }
    return () => {
      root.classList.remove('pd-focus-mode', 'pd-mobile-focus');
    };
  }, [focusActive, isMobile]);

  // 组件卸载兜底清理根类名
  useEffect(() => () => {
    document.querySelector('.app-container')?.classList.remove('pd-focus-mode', 'pd-mobile-focus');
  }, []);

  // Ctrl+K 快速切换会话（桌面指挥舱内）
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        e.stopPropagation();
        setPaletteOpen(v => !v);
      } else if (e.key === 'Escape') {
        setPaletteOpen(false);
        setPickerOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enabled]);

  const projectsList = useMemo<DeckProject[]>(() => {
    const map = new Map<string, DeckProject>();
    const hiddenPaths = (projects ?? [])
      .filter(p => hiddenProjects.has(p.name) && p.path)
      .map(p => normPath(p.path).toLowerCase());
    const add = (name: string, path: string) => {
      const norm = normPath(path);
      if (!norm) return;
      const key = norm.toLowerCase();
      if (hiddenPaths.some(hp => key === hp || key.startsWith(`${hp}/`))) return;
      if (!map.has(key)) map.set(key, { key, name: name || norm.split('/').pop() || '项目', path: norm });
    };
    (projects ?? []).forEach(p => { if (!hiddenProjects.has(p.name)) add(p.name, p.path); });
    agentTabs.forEach(t => { if (t.shape === 'native' && t.projectPath) add('', t.projectPath); });
    Object.values(approvals.sessions).forEach(s => { if (s.projectPath) add('', s.projectPath); });
    if (map.size === 0) {
      profiles.forEach(p => { if (p.startupPath && !isGroupHidden(hiddenProjects, p.group)) add(p.name, p.startupPath); });
    }
    return [...map.values()];
  }, [projects, profiles, approvals.sessions, agentTabs, hiddenProjects]);

  const activeAgentTab = useMemo(() => agentTabs.find(t => t.key === activeAgentTabKey) ?? null, [agentTabs, activeAgentTabKey]);

  const currentProject = useMemo<DeckProject | null>(() => {
    if (selectedProjectPath) {
      const hit = projectsList.find(p => p.key === selectedProjectPath.toLowerCase());
      if (hit) return hit;
    }
    if (activeSpecialTab === 'agent-chat' && activeAgentTab?.shape === 'native' && activeAgentTab.projectPath) {
      const p = activeAgentTab.projectPath.toLowerCase();
      const hit = projectsList.find(pr => normPath(pr.path).toLowerCase() === normPath(p));
      if (hit) return hit;
      return { key: p, name: p.split('/').pop() || p, path: p };
    }
    if (activeSessionId) {
      const dir = sessionDirectories[activeSessionId];
      if (dir) {
        const d = normPath(dir).toLowerCase();
        const hit = projectsList.find(pr => normPath(pr.path).toLowerCase() === d || d.startsWith(`${normPath(pr.path).toLowerCase()}/`));
        if (hit) return hit;
      }
      const sess = sessions.find(s => s.id === activeSessionId);
      const prof = sess ? profiles.find(p => p.id === sess.profileId) : undefined;
      if (prof?.startupPath) {
        const sp = normPath(prof.startupPath).toLowerCase();
        const hit = projectsList.find(pr => normPath(pr.path).toLowerCase() === sp);
        if (hit) return hit;
      }
    }
    return projectsList[0] ?? null;
  }, [selectedProjectPath, projectsList, activeSpecialTab, activeAgentTab, activeSessionId, sessionDirectories, sessions, profiles]);

  const projectPendingCount = useCallback((proj: DeckProject) => {
    const rootP = normPath(proj.path).toLowerCase();
    if (!rootP) return 0;
    return approvals.items.filter(it => {
      const ip = normPath(it.projectPath).toLowerCase();
      return ip === rootP || ip.startsWith(`${rootP}/`);
    }).length;
  }, [approvals.items]);

  const terminalInProject = useCallback((proj: DeckProject | null) => {
    if (!proj) return sessions;
    const rootP = normPath(proj.path).toLowerCase();
    const filtered = sessions.filter(s => {
      const dir = normPath(sessionDirectories[s.id] || '').toLowerCase();
      const prof = profiles.find(p => p.id === s.profileId);
      const sp = normPath(prof?.startupPath || '').toLowerCase();
      return (dir && (dir === rootP || dir.startsWith(`${rootP}/`))) || (sp && (sp === rootP || sp.startsWith(`${rootP}/`))) || prof?.group === proj.name;
    });
    return filtered.length ? filtered : sessions.slice(0, 6);
  }, [sessions, profiles, sessionDirectories]);

  const openNativeSessionInFocus = useCallback((sessionId: string, title?: string, provider?: 'claude' | 'codex' | 'antigravity', projectPath?: string, model?: string | null) => {
    const existing = agentTabs.find(t => t.shape === 'native' && t.sessionId === sessionId);
    if (existing) {
      setActiveAgentTab(existing.key);
    } else {
      openAgentTab({
        key: nativeAgentTabKey(sessionId),
        shape: 'native',
        sessionId,
        title: title || 'AI 会话',
        provider: provider || 'claude',
        projectPath: projectPath || currentProject?.path || '',
        model: model ?? null,
        openedAt: Date.now(),
      });
    }
    setPdView('focus');
    if (isMobile) setMobileTab('focus');
  }, [agentTabs, setActiveAgentTab, openAgentTab, currentProject, isMobile]);

  const openTerminalInFocus = useCallback((terminalId: string) => {
    setActiveSession(terminalId);
    setPdView('focus');
    if (isMobile) setMobileTab('focus');
    requestAnimationFrame(() => notifyTerminalPanelResize());
  }, [setActiveSession, isMobile]);

  const handleApprovalFocusSession = useCallback((item: DeckApprovalItem) => {
    if (item.deepLink) {
      requestOrchestrationFocus({
        sessionId: item.deepLink.sessionId,
        taskId: item.deepLink.taskId ?? item.taskId ?? null,
        attemptId: item.deepLink.attemptId ?? item.attemptId ?? null,
        gateId: item.deepLink.gateId ?? item.gateId ?? null,
        deliveryId: item.deepLink.deliveryId ?? item.deliveryId ?? null,
        focus: item.deepLink.focus ?? null,
      });
      openNativeSessionInFocus(item.deepLink.sessionId, item.sessTitle, item.provider as 'claude' | 'codex' | 'antigravity', item.projectPath);
      return;
    }
    openNativeSessionInFocus(item.sessId, item.sessTitle, item.provider as 'claude' | 'codex' | 'antigravity', item.projectPath);
  }, [openNativeSessionInFocus]);

  const handleFocusSubview = (sub: FocusSubview) => {
    if (sub === 'diff') {
      openGitChangesTab({ repoRoot: projectPathForDiff(), branch: repoBranch || '' });
      return;
    }
    if (sub === 'term') {
      const list = terminalInProject(currentProject);
      const target = list.find(s => s.id === activeSessionId) || list[0];
      if (target) openTerminalInFocus(target.id);
      else showToast('当前项目暂无运行中的终端会话', 'info');
      return;
    }
    // chat
    if (activeSpecialTab === 'agent-chat' && activeAgentTab) {
      setActiveSpecialTab('agent-chat');
      setActiveAgentTab(activeAgentTab.key);
      return;
    }
    const focusNative = aiSessionsInProject(currentProject)[0];
    if (focusNative) openNativeSessionInFocus(focusNative.id, focusNative.title, focusNative.provider, focusNative.projectPath, focusNative.model);
    else showToast('该项目暂无原生 AI 会话，可在左侧会话列表选择一个会话', 'info');
  };

  const projectPathForDiff = () => currentProject?.path || '';
  const [repoStatus, setRepoStatus] = useState<GitRepositoryStatus | null>(null);
  const [changedFiles, setChangedFiles] = useState<GitChangedFile[]>([]);
  const repoBranch = repoStatus?.branch || '';

  useEffect(() => {
    const path = currentProject?.path || '';
    if (!path || !enabled) return;
    let cancelled = false;
    const load = async () => {
      try {
        const [st, files] = await Promise.all([getGitRepositoryStatus(path), gitGetChangedFiles(path)]);
        if (cancelled) return;
        setRepoStatus(st);
        setChangedFiles(Array.isArray(files) ? files : []);
      } catch {
        if (!cancelled) { setRepoStatus(null); setChangedFiles([]); }
      }
    };
    void load();
    const timer = window.setInterval(load, 12_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [currentProject?.path, enabled]);

  const aiSessionsInProject = useCallback((proj: DeckProject | null) => {
    const list = Object.values(approvals.sessions).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (!proj) return list;
    const rootP = normPath(proj.path).toLowerCase();
    const matched = list.filter(s => {
      const sp = normPath(s.projectPath || '').toLowerCase();
      return sp === rootP || (sp && rootP && (sp.startsWith(`${rootP}/`) || rootP.startsWith(`${sp}/`)));
    });
    return matched;
  }, [approvals.sessions]);

  const updateDeckLayout = (layout: DeckLayout) => {
    setDeckLayout(layout);
    saveAppSettings({ ...getAppSettings(), deckLayout: layout });
  };

  const exitWorkbench = () => {
    saveAppSettings({ ...getAppSettings(), workbenchMode: 'standard' });
    showToast('已切回经典工作台，终端与对话保持运行', 'info');
  };

  const paletteResults = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase();
    const rows: Array<{ key: string; label: string; sub: string; action: () => void }> = [];
    agentTabs.forEach(t => {
      if (t.shape !== 'native') return;
      if (!q || t.title.toLowerCase().includes(q) || (t.projectPath || '').toLowerCase().includes(q)) {
        rows.push({
          key: `ag-${t.key}`,
          label: t.title,
          sub: `AI 会话 · ${t.projectPath || ''}`,
          action: () => { openAgentTab(t); setPdView('focus'); if (isMobile) setMobileTab('focus'); },
        });
      }
    });
    Object.values(approvals.sessions).forEach(s => {
      if (agentTabs.some(t => t.shape === 'native' && t.sessionId === s.id)) return;
      if (!q || s.title.toLowerCase().includes(q)) {
        rows.push({
          key: `as-${s.id}`,
          label: s.title,
          sub: `AI 会话 · ${s.projectPath || ''}`,
          action: () => openNativeSessionInFocus(s.id, s.title, s.provider, s.projectPath, s.model),
        });
      }
    });
    sessions.forEach(s => {
      if (!q || s.profileName.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)) {
        rows.push({
          key: `tm-${s.id}`,
          label: s.profileName || s.id,
          sub: `终端 · ${sessionDirectories[s.id] || ''}`,
          action: () => openTerminalInFocus(s.id),
        });
      }
    });
    return rows.slice(0, 10);
  }, [agentTabs, approvals.sessions, sessions, paletteQuery, sessionDirectories, isMobile, openAgentTab, openNativeSessionInFocus, openTerminalInFocus]);

  if (!enabled) return null;

  const setDensity = (density: 'standard' | 'compact') => {
    setDeckDensity(density);
    saveAppSettings({ ...getAppSettings(), deckDensity: density });
  };

  const modeSwitcher = (
    <div className="pd-seg pd-mode-seg" role="tablist" aria-label="指挥舱视图模式">
      <button
        type="button"
        role="tab"
        aria-selected={pdView === 'deck' && !isMobile}
        className={pdView === 'deck' && !isMobile ? 'active' : ''}
        onClick={() => { setPdView('deck'); if (isMobile) setMobileTab('deck'); }}
      >
        <LayoutDashboard size={13} /> 并行指挥舱
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={pdView === 'focus' && !isMobile}
        className={pdView === 'focus' && !isMobile ? 'active' : ''}
        onClick={() => { setPdView('focus'); if (isMobile) setMobileTab('focus'); }}
      >
        <MessageSquare size={13} /> 专注单会话
      </button>
    </div>
  );

  const inboxNode = (compact = false, extraClass = '') => (
    <ApprovalInbox
      items={approvals.items}
      scope={inboxScope}
      currentProjectPath={currentProject?.path || ''}
      onScopeChange={setInboxScope}
      busyIds={approvals.busyIds}
      batchRunning={approvals.batchRunning}
      onAnswer={(item, d) => { void approvals.answerOne(item, d); }}
      onBatchApprove={() => { void approvals.approveSafeBatch(inboxScope === 'project' ? currentProject?.path : null); }}
      onOpenSession={handleApprovalFocusSession}
      compact={compact}
      className={extraClass}
    />
  );

  const inboxCount = approvals.items.length;

  // ---------------- 手机端（四 Tab：指挥舱 / 审批 / 会话 / 设置） ----------------
  if (isMobile) {
    const focusTabLabel = mobileTab === 'focus' ? '返回看板' : '';
    return (
      <div className={`pd-shell pd-mobile pd-density-${deckDensity}${mobileTab === 'focus' ? ' pd-mobile-focus-host' : ''}`} data-testid="pd-mobile-shell">
        <div className="pd-mobile-header">
          <span className="pd-logo-mark">TB</span>
          <span className="pd-mobile-title">{mobileTab === 'deck' ? '并行指挥舱' : mobileTab === 'approvals' ? '审批收件箱' : mobileTab === 'focus' ? '会话专注' : '工作台设置'}</span>
          <button type="button" className="pd-btn pd-btn-xs" onClick={exitWorkbench} title="切回经典工作台">
            <PanelLeftClose size={13} /> 退出
          </button>
        </div>

        {mobileTab === 'deck' && (
          <div className="pd-mobile-body">
            <div className="pd-proj-strip">
              {projectsList.map(p => {
                const cnt = projectPendingCount(p);
                const active = currentProject?.key === p.key;
                return (
                  <button
                    key={p.key}
                    type="button"
                    className={`pd-proj-chip${active ? ' active' : ''}`}
                    onClick={() => setSelectedProjectPath(p.path)}
                  >
                    <span>{p.name}</span>
                    {cnt > 0 && <em>{cnt}</em>}
                  </button>
                );
              })}
            </div>
            <div className="pd-bento pd-mobile-bento">
              <div className="pd-card pd-main-summary">
                <div className="pd-card-head">
                  <span className="pd-card-title">当前焦点会话</span>
                  <span className="pd-tag pd-tag-purple">{currentProject?.name || '全部项目'}</span>
                </div>
                {(() => {
                  const list = aiSessionsInProject(currentProject);
                  const focus = list[0];
                  if (!focus) {
                    return <div className="pd-empty-sub" style={{ padding: '10px 0' }}>当前项目暂无原生 AI 会话</div>;
                  }
                  return (
                    <div className="pd-focus-brief">
                      <div className="pd-brief-title">{focus.title}</div>
                      <div className="pd-brief-meta">
                        <span className={`pd-status-tag pd-status-${focus.status}`}>{statusLabel(focus.status)}</span>
                        <span className="pd-mono">{focus.model || focus.provider}</span>
                      </div>
                      <div className="pd-btn-row">
                        <button type="button" className="pd-btn pd-btn-primary" onClick={() => openNativeSessionInFocus(focus.id, focus.title, focus.provider, focus.projectPath, focus.model)}>
                          进入会话
                        </button>
                        <button type="button" className="pd-btn" onClick={() => { openGitChangesTab({ repoRoot: currentProject?.path || focus.projectPath, branch: '' }); setMobileTab('focus'); }}>
                          Diff
                        </button>
                      </div>
                    </div>
                  );
                })()}
              </div>
              {inboxNode(true, 'pd-mobile-inbox-preview')}
            </div>
          </div>
        )}

        {mobileTab === 'approvals' && (
          <div className="pd-mobile-body pd-mobile-full-inbox">
            {inboxNode(false, 'pd-inbox-page')}
          </div>
        )}

        {mobileTab === 'focus' && (
          <div className="pd-mobile-veil" aria-hidden="true" />
        )}

        {mobileTab === 'settings' && (
          <div className="pd-mobile-body">
            <div className="pd-card pd-mobile-settings">
              <div className="pd-card-head"><span className="pd-card-title">工作台与外观</span></div>
              <p className="pd-empty-sub">快速切换配色主题或打开完整设置中心，所有修改自动保存。</p>
              <div className="pd-btn-col">
                <button
                  type="button"
                  className={`pd-btn ${isCommandDeckSkin(document.documentElement.getAttribute('data-skin')) ? '' : 'pd-btn-primary'}`}
                  onClick={() => { saveTheme('command-deck'); applyTheme('command-deck'); }}
                >
                  <Moon size={14} /> 指挥舱 · 夜幕皮肤
                </button>
                <button
                  type="button"
                  className="pd-btn"
                  onClick={() => { saveTheme('command-deck-light'); applyTheme('command-deck-light'); }}
                >
                  <Sun size={14} /> 指挥舱 · 日光皮肤
                </button>
                <button type="button" className="pd-btn pd-btn-primary" onClick={() => openSettingsDialog()}>
                  <Settings size={14} /> 打开完整设置中心
                </button>
                <button type="button" className="pd-btn" onClick={() => { saveAppSettings({ ...getAppSettings(), workbenchMode: 'standard' }); }}>
                  <PanelLeftClose size={14} /> 切回经典工作台
                </button>
              </div>
            </div>
          </div>
        )}

        <nav className="pd-mobile-tabbar" aria-label="手机指挥舱导航">
          {([
            { id: 'deck' as MobileTab, label: '指挥舱', icon: Grid2X2, badge: 0 },
            { id: 'approvals' as MobileTab, label: '审批', icon: ListChecks, badge: inboxCount },
            { id: 'focus' as MobileTab, label: mobileTab === 'focus' ? focusTabLabel || '会话' : '会话', icon: SquareTerminal, badge: 0 },
            { id: 'settings' as MobileTab, label: '设置', icon: Settings, badge: 0 },
          ]).map(t => {
            const Icon = t.icon;
            const active = mobileTab === t.id;
            return (
              <button key={t.id} type="button" className={active ? 'active' : ''} onClick={() => setMobileTab(t.id)}>
                <Icon size={17} />
                <span>{t.label}</span>
                {t.badge > 0 && <em className="pd-tab-badge">{t.badge}</em>}
              </button>
            );
          })}
        </nav>
      </div>
    );
  }

  // ---------------- 桌面专注模式（左会话栏 + 真实中央工作区 + 右审批栏） ----------------
  if (pdView === 'focus') {
    const aiList = aiSessionsInProject(currentProject);
    const termList = terminalInProject(currentProject);
    const activeSub: FocusSubview = activeSpecialTab === 'git-changes'
      ? 'diff'
      : activeSpecialTab === 'agent-chat'
        ? 'chat'
        : 'term';
    const currentAiSession = activeAgentTab?.shape === 'native' ? approvals.sessions[activeAgentTab.sessionId] : undefined;

    return (
      <div className={`pd-shell pd-focus-shell pd-density-${deckDensity}`} data-testid="pd-focus-shell">
        <div className="pd-veil" />
        <header className="pd-focus-topbar">
          <div className="pd-topbar-left">
            <button type="button" className="pd-btn pd-btn-sm" onClick={() => setPdView('deck')}>
              <ArrowLeft size={13} /> 返回指挥舱
            </button>
            {modeSwitcher}
          </div>
          <div className="pd-focus-subseg pd-seg" role="tablist" aria-label="专注子视图">
            <button type="button" role="tab" aria-selected={activeSub === 'chat'} className={activeSub === 'chat' ? 'active' : ''} onClick={() => handleFocusSubview('chat')}>
              对话
            </button>
            <button type="button" role="tab" aria-selected={activeSub === 'term'} className={activeSub === 'term' ? 'active' : ''} onClick={() => handleFocusSubview('term')}>
              终端
            </button>
            <button type="button" role="tab" aria-selected={activeSub === 'diff'} className={activeSub === 'diff' ? 'active' : ''} onClick={() => handleFocusSubview('diff')}>
              Diff
            </button>
          </div>
          <div className="pd-topbar-right">
            <button type="button" className="pd-btn pd-btn-sm" onClick={() => { openScheduledTasksPage(); showToast('已在中央区打开定时任务页，点击「返回指挥舱」回到看板', 'info'); }} title="在中央工作区打开定时任务">
              <Clock size={13} /> 定时任务
            </button>
            <button type="button" className="pd-btn pd-btn-sm" onClick={() => openSettingsDialog()} title="设置">
              <Settings size={13} />
            </button>
          </div>
        </header>

        <aside className="pd-focus-left">
          <div className="pd-side-head">
            <span>{currentProject?.name || '当前项目'}</span>
            <span className="pd-mono">{aiList.length + termList.length}</span>
          </div>
          <div className="pd-side-scroll">
            <div className="pd-side-group-title">AI 会话</div>
            {aiList.length === 0 && <div className="pd-empty-sub" style={{ padding: '4px 8px' }}>暂无原生 AI 会话</div>}
            {aiList.map(s => {
              const active = activeSpecialTab === 'agent-chat' && activeAgentTab?.shape === 'native' && activeAgentTab.sessionId === s.id;
              const badge = approvals.items.filter(it => it.sessId === s.id).length;
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`pd-side-item${active ? ' active' : ''}`}
                  onClick={() => openNativeSessionInFocus(s.id, s.title, s.provider, s.projectPath, s.model)}
                >
                  <span className={`pd-status-dot pd-dot-${s.status}`} />
                  <span className="pd-side-item-title" title={s.title}>{s.title}</span>
                  {badge > 0 && <em className="pd-mini-badge">{badge}</em>}
                </button>
              );
            })}
            <div className="pd-side-group-title">终端</div>
            {termList.map(t => {
              const active = activeSpecialTab === null && activeSessionId === t.id;
              const sum = taskSummaries[t.id]?.summary;
              return (
                <button
                  key={t.id}
                  type="button"
                  className={`pd-side-item${active ? ' active' : ''}`}
                  onClick={() => openTerminalInFocus(t.id)}
                  title={sum || t.profileName}
                >
                  <TerminalIcon size={12} className="pd-dim-icon" />
                  <span className="pd-side-item-title">{sum || t.profileName}</span>
                </button>
              );
            })}
            <div className="pd-side-group-title">Git</div>
            <button type="button" className="pd-side-item" onClick={() => handleFocusSubview('diff')}>
              <FileDiff size={12} className="pd-dim-icon" />
              <span className="pd-side-item-title">未提交变更</span>
              {changedFiles.length > 0 && <em className="pd-mini-badge pd-badge-neutral">{changedFiles.length}</em>}
            </button>
          </div>
        </aside>

        <aside className="pd-focus-right">
          <div className="pd-focus-right-inbox">{inboxNode(true)}</div>
          <div className="pd-card pd-context-card">
            <div className="pd-card-head"><span className="pd-card-title">会话上下文</span></div>
            <div className="pd-kv"><span>分支</span><strong className="pd-mono">{repoBranch || '—'}</strong></div>
            <div className="pd-kv"><span>权限模式</span><span>{currentAiSession?.permissionMode || '跟随默认'}</span></div>
            {currentAiSession?.usage?.context?.windowTokens ? (
              <>
                <div className="pd-kv"><span>上下文占用</span><span className="pd-mono">{Math.round(((currentAiSession.usage.context.usedTokens || 0) / currentAiSession.usage.context.windowTokens) * 100)}%</span></div>
                <div className="pd-meter"><i style={{ width: `${Math.min(100, Math.round(((currentAiSession.usage.context.usedTokens || 0) / currentAiSession.usage.context.windowTokens) * 100))}%` }} /></div>
              </>
            ) : null}
            <div className="pd-kv"><span>变更文件</span><span className="pd-mono">{changedFiles.length}</span></div>
          </div>
        </aside>
      </div>
    );
  }

  // ---------------- 桌面看板模式 ----------------
  const focusProjectAi = aiSessionsInProject(currentProject);
  const activeNativeSessionId = activeAgentTab && activeAgentTab.shape === 'native' ? activeAgentTab.sessionId : null;
  const mainAi = focusProjectAi.find(s => s.id === activeNativeSessionId) || focusProjectAi[0] || null;
  const mainLastAssistant = mainAi ? [...(mainAi.messages || [])].reverse().find(m => m.role === 'assistant' && m.text) : null;
  const mainLastUser = mainAi ? [...(mainAi.messages || [])].reverse().find(m => m.role === 'user' && m.text) : null;
  const termList = terminalInProject(currentProject);
  const liveTerm = termList.find(t => t.id === activeSessionId) || termList[0] || null;
  const totalAdd = changedFiles.reduce((acc, f) => acc + (f.additions || 0), 0);
  const totalDel = changedFiles.reduce((acc, f) => acc + (f.deletions || 0), 0);

  return (
    <div className={`pd-shell pd-board-shell pd-density-${deckDensity}`} data-testid="pd-board-shell">
      <header className="pd-topbar">
        <div className="pd-topbar-left">
          <span className="pd-logo-mark">TB</span>
          <span className="pd-brand">TerminalBuddy</span>
          <span className="pd-tag pd-tag-purple">指挥舱</span>
          {modeSwitcher}
        </div>

        <div className="pd-topbar-mid">
          <button type="button" className="pd-search-pill" onClick={() => setPaletteOpen(true)} title="快速切换会话（Ctrl+K）">
            <Search size={13} /> <span>搜索或跳转会话…</span> <kbd>Ctrl K</kbd>
          </button>
        </div>

        <div className="pd-topbar-right">
          <button type="button" className={`pd-status-pill${inboxCount > 0 ? ' has-pending' : ' is-clear'}`} onClick={() => { setInboxScope('all'); }} title="当前全局待审批数量">
            {inboxCount > 0 ? <ShieldAlert size={13} /> : <CheckSquare size={13} />}
            {inboxCount > 0 ? `${inboxCount} 待审批` : '审批已清零'}
          </button>
          <div className="pd-launch-wrap">
            <button type="button" className="pd-btn pd-btn-primary pd-btn-sm" onClick={() => setPickerOpen(v => !v)}>
              <Plus size={13} /> 启动终端 / Agent
            </button>
            {pickerOpen && (
              <div className="pd-dropdown pd-launch-menu">
                <div className="pd-dropdown-head">选择终端配置启动（不离开看板）</div>
                {profiles.slice(0, 12).map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className="pd-dropdown-item"
                    onClick={() => { setPickerOpen(false); onStartTerminal(p); }}
                  >
                    <SquareTerminal size={13} />
                    <span>{p.name}</span>
                    <small>{p.group || p.terminalType}</small>
                  </button>
                ))}
                {profiles.length === 0 && <div className="pd-empty-sub" style={{ padding: 10 }}>暂无终端配置</div>}
              </div>
            )}
          </div>
          <button type="button" className="pd-icon-btn" onClick={openUsageCenter} title="AI 用量中心" aria-label="AI 用量中心">
            <Activity size={15} />
          </button>
          <button type="button" className="pd-icon-btn" onClick={() => openSettingsDialog()} title="设置" aria-label="打开设置">
            <Settings size={15} />
          </button>
          <button type="button" className="pd-btn pd-btn-sm pd-exit-btn" onClick={exitWorkbench} title="返回经典工作台">
            <PanelLeftClose size={13} /> 经典工作台
          </button>
        </div>
      </header>

      <div className="pd-workspace">
        <nav className="pd-rail" aria-label="项目轨">
          <button
            type="button"
            className={`pd-rail-item${!currentProject ? ' active' : ''}`}
            title="全部项目"
            onClick={() => { setSelectedProjectPath(''); setInboxScope('all'); }}
          >
            <Grid2X2 size={17} />
            {inboxCount > 0 && <em>{inboxCount}</em>}
          </button>
          {projectsList.map(p => {
            const cnt = projectPendingCount(p);
            const active = currentProject?.key === p.key;
            return (
              <button
                key={p.key}
                type="button"
                className={`pd-rail-item${active ? ' active' : ''}`}
                title={`${p.name} (${p.path})`}
onClick={() => setSelectedProjectPath(p.path)}
              >
                <span className="pd-rail-mono">{monogram(p.name)}</span>
                {cnt > 0 && <em className="pd-rail-badge" data-testid={`rail-badge-${p.name}`}>{cnt}</em>}
              </button>
            );
          })}
          <div className="pd-rail-spacer" />
          <button type="button" className="pd-rail-item" title="经典工作台" onClick={exitWorkbench}>
            <ExternalLink size={16} />
          </button>
        </nav>

        <main className="pd-board-main">
          <div className="pd-board-head">
            <div className="pd-board-title-group">
              <h1>{currentProject?.name || '全部项目并行看板'}</h1>
              <span className="pd-board-path pd-mono">{currentProject?.path || '跨项目聚合视图'}</span>
              <span className="pd-tag pd-tag-sky"><GitBranch size={11} /> {repoBranch || '—'}</span>
            </div>
            <div className="pd-board-controls">
              <div className="pd-density-toggle pd-seg pd-seg-sm" title="卡片密度">
                <button type="button" className={deckDensity === 'standard' ? 'active' : ''} onClick={() => setDensity('standard')}>舒适</button>
                <button type="button" className={deckDensity === 'compact' ? 'active' : ''} onClick={() => setDensity('compact')}>紧凑</button>
              </div>
              <div className="pd-seg" role="tablist" aria-label="看板布局预设">
                {(['bento', 'inbox', 'wall'] as DeckLayout[]).map(l => (
                  <button key={l} type="button" role="tab" aria-selected={deckLayout === l} className={deckLayout === l ? 'active' : ''} onClick={() => updateDeckLayout(l)}>
                    {LAYOUT_LABELS[l]}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className={`pd-bento pd-layout-${deckLayout}`} data-testid="pd-bento-grid">
            {/* 主会话摘要卡 */}
            <div className="pd-card pd-main-summary pd-card-main">
              <div className="pd-card-head">
                <div className="pd-card-title-group">
                  <MessageSquare size={14} className="pd-purple-icon" />
                  <span className="pd-card-title">{mainAi ? mainAi.title : '主会话焦点'}</span>
                </div>
                {mainAi && (
                  <div className="pd-card-head-tags">
                    <span className="pd-tag pd-tag-purple">{mainAi.model || mainAi.provider}</span>
                    <span className={`pd-status-tag pd-status-${mainAi.status}`}>{statusLabel(mainAi.status)}</span>
                  </div>
                )}
              </div>

              {mainAi ? (
                <div className="pd-main-body">
                  {mainLastUser && (
                    <div className="pd-preview-msg pd-preview-user">
                      <span className="pd-preview-role">你</span>
                      <p>{mainLastUser.text}</p>
                    </div>
                  )}
                  {mainLastAssistant && (
                    <div className="pd-preview-msg pd-preview-ai">
                      <span className="pd-preview-role">AI</span>
                      <p>{mainLastAssistant.text}</p>
                    </div>
                  )}
                  {(mainAi.todos?.length ?? 0) > 0 && (
                    <div className="pd-todo-brief">
                      <div className="pd-todo-head">
                        <span>任务清单</span>
                        <span className="pd-mono">{mainAi.todos!.filter(t => t.status === 'completed').length}/{mainAi.todos!.length}</span>
                      </div>
                      <div className="pd-meter"><i style={{ width: `${Math.round((mainAi.todos!.filter(t => t.status === 'completed').length / mainAi.todos!.length) * 100)}%` }} /></div>
                    </div>
                  )}
                  {mainAi.approvals && mainAi.approvals.length > 0 && (
                    <div className="pd-main-alert">
                      <ShieldAlert size={14} /> 该会话有 {mainAi.approvals.length} 项待授权请求，右侧收件箱或下方可直接处理。
                    </div>
                  )}
                  <div className="pd-btn-row">
                    <button type="button" className="pd-btn pd-btn-primary" onClick={() => openNativeSessionInFocus(mainAi.id, mainAi.title, mainAi.provider, mainAi.projectPath, mainAi.model)}>
                      进入完整对话 <ExternalLink size={12} />
                    </button>
                    <button type="button" className="pd-btn" onClick={() => { openGitChangesTab({ repoRoot: currentProject?.path || mainAi.projectPath, branch: repoBranch }); setPdView('focus'); }}>
                      <FileDiff size={12} /> Diff
                    </button>
                  </div>
                </div>
              ) : (
                <div className="pd-main-empty">
                  <Command size={24} className="pd-purple-icon" />
                  <p>当前项目还没有已连接的原生 AI 会话快照。可在左侧启动终端，或打开已有会话标签。</p>
                  <div className="pd-btn-row">
                    <button
                      type="button"
                      className="pd-btn pd-btn-primary"
                      onClick={() => {
                        if (termList[0]) openTerminalInFocus(termList[0].id);
                        else if (profiles[0]) { onStartTerminal(profiles[0]); showToast('已按默认配置启动终端会话', 'info'); }
                        else openSettingsDialog();
                      }}
                    >
                      <SquareTerminal size={13} /> 进入终端工作区
                    </button>
                    {liveTerm && (
                      <button type="button" className="pd-btn" onClick={() => openTerminalInFocus(liveTerm.id)}>查看运行终端</button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* 全局审批收件箱卡 */}
            <div className="pd-card pd-inbox-card pd-card-inbox">
              {inboxNode(false)}
            </div>

            {/* 终端实况卡 */}
            <div className="pd-card pd-term-card pd-card-term">
              <div className="pd-card-head">
                <div className="pd-card-title-group">
                  <SquareTerminal size={14} className="pd-sky-icon" />
                  <span className="pd-card-title">终端实况</span>
                  <span className="pd-tag">{termList.length} 个会话</span>
                </div>
                {liveTerm && (
                  <button type="button" className="pd-link-btn" onClick={() => openTerminalInFocus(liveTerm.id)}>放大</button>
                )}
              </div>
              <div className="pd-term-list">
                {termList.length === 0 ? (
                  <div className="pd-empty-sub" style={{ padding: '12px 4px' }}>当前项目暂无运行中的终端</div>
                ) : (
                  termList.slice(0, 4).map(t => {
                    const sum = taskSummaries[t.id]?.summary || taskSummaries[t.id]?.provider || '';
                    const dir = sessionDirectories[t.id] || profiles.find(p => p.id === t.profileId)?.startupPath || '';
                    return (
                      <button key={t.id} type="button" className="pd-term-row" onClick={() => openTerminalInFocus(t.id)}>
                        <span className="pd-status-dot pd-dot-running" />
                        <div className="pd-term-info">
                          <strong>{t.profileName}</strong>
                          <span className="pd-term-sub">{sum || normPath(dir).split('/').slice(-2).join('/') || '终端运行中'}</span>
                        </div>
                        <ExternalLink size={12} className="pd-dim-icon" />
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* 变更与自动化卡 */}
            <div className="pd-card pd-git-card pd-card-git">
              <div className="pd-card-head">
                <div className="pd-card-title-group">
                  <FolderGit2 size={14} className="pd-mint-icon" />
                  <span className="pd-card-title">变更与自动化</span>
                </div>
                <span className="pd-tag pd-tag-amber">{changedFiles.length} 文件</span>
              </div>
              <div className="pd-git-stats">
                <div className="pd-git-big pd-mono">{changedFiles.length}</div>
                <div className="pd-git-nums pd-mono">
                  <span className="pd-add">+{totalAdd}</span>
                  <span className="pd-del">−{totalDel}</span>
                </div>
              </div>
              {(totalAdd + totalDel) > 0 && (
                <div className="pd-diff-bar">
                  <i className="add" style={{ width: `${(totalAdd / (totalAdd + totalDel)) * 100}%` }} />
                  <i className="del" style={{ width: `${(totalDel / (totalAdd + totalDel)) * 100}%` }} />
                </div>
              )}
              <div className="pd-git-top">
                {changedFiles.slice(0, 3).map(f => (
                  <div key={`${f.staged}-${f.path}`} className="pd-git-file pd-mono" title={f.path}>
                    <span>{f.path}</span>
                    <small>+{f.additions} −{f.deletions}</small>
                  </div>
                ))}
                {changedFiles.length === 0 && <div className="pd-empty-sub">工作区干净，无未提交文件</div>}
              </div>
              <div className="pd-btn-row">
                <button type="button" className="pd-btn pd-btn-sm" onClick={() => { openGitChangesTab({ repoRoot: currentProject?.path || '', branch: repoBranch }); setPdView('focus'); }}>
                  <FileDiff size={12} /> 打开 Diff
                </button>
                <button type="button" className="pd-btn pd-btn-sm" onClick={() => { openScheduledTasksPage(); setPdView('focus'); }} title="打开定时巡检与任务">
                  <Clock size={12} /> 定时任务
                </button>
              </div>
            </div>
          </div>
        </main>
      </div>

      {paletteOpen && (
        <div className="pd-modal-backdrop" onClick={() => setPaletteOpen(false)}>
          <div className="pd-palette" onClick={e => e.stopPropagation()} role="dialog" aria-label="快速切换会话">
            <div className="pd-palette-input">
              <Search size={15} />
              <input
                autoFocus
                value={paletteQuery}
                onChange={e => setPaletteQuery(e.target.value)}
                placeholder="输入会话标题、项目名或终端名…"
                aria-label="搜索会话"
              />
              <button type="button" className="pd-btn pd-btn-xs" onClick={() => setPaletteOpen(false)}>Esc</button>
            </div>
            <div className="pd-palette-list">
              {paletteResults.map(r => (
                <button key={r.key} type="button" className="pd-palette-item" onClick={() => { r.action(); setPaletteOpen(false); }}>
                  <strong>{r.label}</strong>
                  <span>{r.sub}</span>
                </button>
              ))}
              {paletteResults.length === 0 && <div className="pd-empty-sub" style={{ padding: 16 }}>没有匹配的会话</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// 专注模式右栏复用引用的占位导出保护（无业务副作用）
export type { GlobalApprovalsApi };
