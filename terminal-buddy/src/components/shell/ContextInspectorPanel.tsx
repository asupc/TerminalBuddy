import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, FileDiff, GitBranch, History, PanelRightClose, RefreshCw } from 'lucide-react';
import { useAppStore, nativeAgentTabKey } from '../../stores/appStore';
import { effectiveProfilePath } from '../../utils/projectPath';
import { getGitRepositoryStatus, gitGetChangedFiles, type GitChangedFile, type GitRepositoryStatus } from '../../services/tauri/git';
import { aiSessionList, AI_SESSION_UPDATE_EVENT, type AiSession } from '../../services/tauri/aiChat';
import { listenTauri } from '../../services/tauri/events';
import { getAppSettings, isInstrumentSkin, saveAppSettings } from '../../utils/settings';

type InspectorTab = 'changes' | 'history' | 'telemetry';

const STATUS_LABEL: Record<string, string> = {
  idle: '空闲',
  running: '运行中',
  approval: '待审批',
  background: '后台运行',
  stopping: '停止中',
  interrupted: '已中断',
  error: '异常',
};

const formatTime = (ts: number): string => {
  if (!ts) return '—';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const fileBadgeClass = (file: GitChangedFile): string => {
  const s = (file.status || '').trim().toLowerCase();
  if (file.untracked || s.includes('u') || s.includes('untracked')) return 'added';
  if (s.startsWith('a') || s.includes('added')) return 'added';
  if (s.startsWith('d') || s.includes('deleted')) return 'deleted';
  return 'm';
};

const fileBadgeText = (file: GitChangedFile): string => {
  const cls = fileBadgeClass(file);
  if (cls === 'added') return 'A';
  if (cls === 'deleted') return 'D';
  return 'M';
};

/** 仅在 instrument / instrument-light 皮肤下挂载的右侧上下文检查器。 */
export const ContextInspectorPanel: FC<{ onClose: () => void }> = ({ onClose }) => {
  const [tab, setTab] = useState<InspectorTab>('changes');
  const activeSessionId = useAppStore(s => s.activeSessionId);
  const activeSpecialTab = useAppStore(s => s.activeSpecialTab);
  const activeAgentTabKey = useAppStore(s => s.activeAgentTabKey);
  const agentTabs = useAppStore(s => s.agentTabs);
  const sessions = useAppStore(s => s.sessions);
  const sessionDirectories = useAppStore(s => s.sessionDirectories);
  const profiles = useAppStore(s => s.profiles);
  const projects = useAppStore(s => s.projects);
  const currentDirectory = useAppStore(s => s.currentDirectory);
  const openAgentTab = useAppStore(s => s.openAgentTab);
  const openGitChangesTab = useAppStore(s => s.openGitChangesTab);
  const showToast = useAppStore(s => s.showToast);

  const activeAgentTab = useMemo(
    () => agentTabs.find(t => t.key === activeAgentTabKey) ?? null,
    [agentTabs, activeAgentTabKey],
  );
  const activeAgentProjectPath = activeAgentTab?.shape === 'native' ? activeAgentTab.projectPath : '';

  const projectPath = useMemo(() => {
    if (activeAgentProjectPath && activeSpecialTab === 'agent-chat') return activeAgentProjectPath;
    if (activeSessionId) {
      if (sessionDirectories?.[activeSessionId]) return sessionDirectories[activeSessionId];
      const sess = sessions.find(s => s.id === activeSessionId);
      const profile = sess ? (profiles ?? []).find(p => p.id === sess.profileId) : undefined;
      if (profile) return effectiveProfilePath(profile, projects ?? []);
    }
    return activeAgentProjectPath || currentDirectory || '';
  }, [activeAgentProjectPath, activeSpecialTab, activeSessionId, sessionDirectories, sessions, profiles, projects, currentDirectory]);

  const [repoStatus, setRepoStatus] = useState<GitRepositoryStatus | null>(null);
  const [changedFiles, setChangedFiles] = useState<GitChangedFile[]>([]);
  const [gitError, setGitError] = useState<string | null>(null);
  const [gitLoading, setGitLoading] = useState(false);

  const [aiSessions, setAiSessions] = useState<AiSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);

  const projectRef = useRef(projectPath);
  projectRef.current = projectPath;

  const loadGit = useCallback(async (path: string, silent = false) => {
    if (!path) {
      setRepoStatus(null);
      setChangedFiles([]);
      return;
    }
    if (!silent) setGitLoading(true);
    try {
      const [st, files] = await Promise.all([
        getGitRepositoryStatus(path),
        gitGetChangedFiles(path),
      ]);
      if (projectRef.current !== path) return;
      setRepoStatus(st);
      setChangedFiles(Array.isArray(files) ? files : []);
      setGitError(null);
    } catch {
      if (projectRef.current !== path) return;
      setRepoStatus(null);
      setChangedFiles([]);
      setGitError('当前目录不是 Git 仓库或暂不可读取');
    } finally {
      if (projectRef.current === path) setGitLoading(false);
    }
  }, []);

  const loadAiSessions = useCallback(async () => {
    setSessionsLoading(true);
    try {
      const list = await aiSessionList();
      setAiSessions(Array.isArray(list) ? list : []);
    } catch {
      setAiSessions([]);
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGit(projectPath);
  }, [projectPath, loadGit]);

  useEffect(() => {
    void loadAiSessions();
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenTauri<unknown>(AI_SESSION_UPDATE_EVENT, () => {
      void loadAiSessions();
    }).then(fn => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => {});
    const timer = window.setInterval(() => {
      void loadAiSessions();
      if (projectRef.current) void loadGit(projectRef.current, true);
    }, 15_000);
    return () => {
      disposed = true;
      if (unlisten) unlisten();
      window.clearInterval(timer);
    };
  }, [loadAiSessions, loadGit]);

  const openSession = (s: AiSession) => {
    openAgentTab({
      key: nativeAgentTabKey(s.id),
      shape: 'native',
      sessionId: s.id,
      title: s.title || 'AI 会话',
      provider: s.provider,
      projectPath: s.projectPath,
      model: s.model ?? null,
      status: s.status,
      openedAt: Date.now(),
    });
  };

  const activeAiSession = useMemo(() => {
    if (activeSpecialTab !== 'agent-chat' || !activeAgentTab || activeAgentTab.shape !== 'native') return null;
    return aiSessions.find(s => s.id === activeAgentTab.sessionId) ?? null;
  }, [activeSpecialTab, activeAgentTab, aiSessions]);

  const activeTermSession = useMemo(() => {
    if (activeSpecialTab !== null || !activeSessionId) return null;
    return sessions.find(s => s.id === activeSessionId) ?? null;
  }, [activeSpecialTab, activeSessionId, sessions]);

  const telemetry = useMemo(() => {
    if (!activeAiSession) return null;
    const ctx = activeAiSession.usage?.context;
    const used = ctx?.usedTokens ?? null;
    const win = ctx?.windowTokens ?? null;
    const pct = used !== null && win ? Math.min(100, Math.round((used / win) * 100)) : null;
    const toolCount = (activeAiSession.messages || []).filter(m => {
      const role = (m as { role?: string }).role;
      return role === 'tool' || role === 'tool_use' || role === 'tool_result';
    }).length;
    const todoDone = (activeAiSession.todos || []).filter(t => t.status === 'completed').length;
    return { ctx, used, win, pct, toolCount, todoDone, todoTotal: activeAiSession.todos?.length ?? 0 };
  }, [activeAiSession]);

  const historyList = useMemo(
    () => [...aiSessions].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 20),
    [aiSessions],
  );

  const openChangesPage = (filePath?: string) => {
    if (!projectPath) {
      showToast('当前没有可用的项目目录', 'error');
      return;
    }
    openGitChangesTab({
      repoRoot: repoStatus?.repoRoot || projectPath,
      branch: repoStatus?.branch || '',
      ...(filePath ? { initialFilePath: filePath, selectSeq: Date.now() } : {}),
    });
  };

  return (
    <aside className="context-inspector" aria-label="上下文检查器">
      <div className="context-inspector-head">
        <span>上下文检查器</span>
        <button type="button" className="context-inspector-close" title="收起检查器" aria-label="收起上下文检查器" onClick={onClose}>
          <PanelRightClose size={13} />
        </button>
      </div>
      <div className="context-inspector-tabs" role="tablist" aria-label="检查器分类">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'changes'}
          className={`context-inspector-tab${tab === 'changes' ? ' active' : ''}`}
          onClick={() => setTab('changes')}
        >
          变更
          {changedFiles.length > 0 && <span className="context-inspector-tab-badge">{changedFiles.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          className={`context-inspector-tab${tab === 'history' ? ' active' : ''}`}
          onClick={() => setTab('history')}
        >
          历史
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'telemetry'}
          className={`context-inspector-tab${tab === 'telemetry' ? ' active' : ''}`}
          onClick={() => setTab('telemetry')}
        >
          遥测
        </button>
      </div>

      <div className="context-inspector-body">
        {tab === 'changes' && (
          <>
            <div className="ci-section">
              <div className="ci-section-title">
                <span>仓库状态</span>
                <button
                  type="button"
                  className="context-inspector-close"
                  title="刷新 Git 状态"
                  aria-label="刷新 Git 状态"
                  onClick={() => void loadGit(projectPath)}
                >
                  <RefreshCw size={12} className={gitLoading ? 'spin' : undefined} />
                </button>
              </div>
              <div className="ci-card">
                <div className="ci-row-between">
                  <span className="ci-mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <GitBranch size={12} />
                    {repoStatus?.branch || '—'}
                  </span>
                  <span className="ci-muted ci-mono">
                    {repoStatus ? `↑${repoStatus.ahead} ↓${repoStatus.behind}` : ''}
                  </span>
                </div>
                <div className="ci-muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={projectPath}>
                  {projectPath || '无活动目录'}
                </div>
              </div>
            </div>
            <div className="ci-section">
              <div className="ci-section-title">
                <span>未提交改动</span>
                {repoStatus && (
                  <span className="ci-mono">
                    暂存 {repoStatus.stagedCount} · 未暂存 {repoStatus.unstagedCount}
                  </span>
                )}
              </div>
              {gitError ? (
                <div className="ci-empty">{gitError}</div>
              ) : changedFiles.length === 0 ? (
                <div className="ci-empty">{gitLoading ? '正在读取工作区…' : '工作区干净，没有未提交文件'}</div>
              ) : (
                <div className="ci-card" style={{ padding: '4px 7px' }}>
                  {changedFiles.slice(0, 30).map(file => (
                    <div
                      key={`${file.staged}-${file.path}`}
                      className="ci-file-row"
                      role="button"
                      tabIndex={0}
                      title={`${file.path}（点击定位 Diff）`}
                      style={{ cursor: 'pointer' }}
                      onClick={() => openChangesPage(file.path)}
                      onKeyDown={e => { if (e.key === 'Enter') openChangesPage(file.path); }}
                    >
                      <span className={`ci-file-badge ${fileBadgeClass(file)}`}>{fileBadgeText(file)}</span>
                      <span className="ci-file-name">{file.path}</span>
                      {(file.additions > 0 || file.deletions > 0) && (
                        <span className="ci-mono" style={{ fontSize: 10 }}>
                          <span style={{ color: 'var(--ins-green)' }}>+{file.additions}</span>{' '}
                          <span style={{ color: 'var(--ins-red)' }}>−{file.deletions}</span>
                        </span>
                      )}
                    </div>
                  ))}
                  {changedFiles.length > 30 && (
                    <div className="ci-muted" style={{ padding: '5px 2px' }}>其余 {changedFiles.length - 30} 个文件请在变更页查看</div>
                  )}
                </div>
              )}
              <div className="ci-btn-row">
                <button type="button" className="ci-btn primary" onClick={() => openChangesPage()}>
                  <FileDiff size={12} /> 打开变更页
                </button>
              </div>
            </div>
          </>
        )}

        {tab === 'history' && (
          <div className="ci-section">
            <div className="ci-section-title">
              <span>最近 AI 会话</span>
              <span className="ci-mono">{historyList.length}</span>
            </div>
            {historyList.length === 0 ? (
              <div className="ci-empty">
                {sessionsLoading ? '正在加载会话列表…' : '暂无原生 AI 会话记录'}
              </div>
            ) : (
              historyList.map(s => {
                const isCurrent = activeAiSession?.id === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`ci-hist-row${isCurrent ? ' active' : ''}`}
                    onClick={() => openSession(s)}
                    title={`在标签页中打开：${s.title}`}
                  >
                    <div className="ci-hist-title">{s.title || '未命名会话'}</div>
                    <div className="ci-hist-meta">
                      <span>{s.provider.toUpperCase()} · {STATUS_LABEL[s.status] || s.status}</span>
                      <span className="ci-mono">{formatTime(s.updatedAt)}</span>
                    </div>
                  </button>
                );
              })
            )}
            <div className="ci-muted" style={{ marginTop: 8, lineHeight: 1.5 }}>
              点击任一会话会在中央工作区打开（或聚焦）对应原生会话标签，终端与 PTY 保持不重建。
            </div>
          </div>
        )}

        {tab === 'telemetry' && (
          <>
            {activeAiSession && telemetry ? (
              <>
                <div className="ci-section">
                  <div className="ci-section-title"><span>上下文窗口占用</span></div>
                  <div className="ci-card">
                    <div className="ci-row-between">
                      <span style={{ fontWeight: 600 }}>{activeAiSession.model || activeAiSession.provider}</span>
                      <span className="ci-muted ci-mono">{telemetry.pct !== null ? `${telemetry.pct}%` : '测量中'}</span>
                    </div>
                    <div className="ci-meter">
                      <div className="ci-meter-fill" style={{ width: `${telemetry.pct ?? 4}%` }} />
                    </div>
                    <div className="ci-muted ci-mono" style={{ marginTop: 6 }}>
                      {telemetry.used !== null ? `${telemetry.used.toLocaleString()} tok` : '—'} / {telemetry.win !== null ? `${telemetry.win.toLocaleString()} tok` : '—'}
                    </div>
                  </div>
                </div>
                <div className="ci-section">
                  <div className="ci-section-title"><span>会话读数</span></div>
                  <div className="ci-stat-grid">
                    <div className="ci-stat-box">
                      <div className="ci-stat-val">{STATUS_LABEL[activeAiSession.status] || activeAiSession.status}</div>
                      <div className="ci-stat-key">运行状态</div>
                    </div>
                    <div className="ci-stat-box">
                      <div className="ci-stat-val">{activeAiSession.approvals?.length || 0}</div>
                      <div className="ci-stat-key">待审批请求</div>
                    </div>
                    <div className="ci-stat-box">
                      <div className="ci-stat-val">{activeAiSession.messages?.length || 0}</div>
                      <div className="ci-stat-key">消息条目</div>
                    </div>
                    <div className="ci-stat-box">
                      <div className="ci-stat-val">{telemetry.todoTotal ? `${telemetry.todoDone}/${telemetry.todoTotal}` : '—'}</div>
                      <div className="ci-stat-key">任务清单</div>
                    </div>
                  </div>
                  <div className="ci-card" style={{ marginTop: 6 }}>
                    <div className="ci-row-between"><span className="ci-muted">工具调用记录</span><span className="ci-mono">{telemetry.toolCount}</span></div>
                    <div className="ci-row-between"><span className="ci-muted">会话版本</span><span className="ci-mono">r{activeAiSession.revision}</span></div>
                  </div>
                </div>
              </>
            ) : activeTermSession ? (
              <div className="ci-section">
                <div className="ci-section-title"><span>当前终端会话</span></div>
                <div className="ci-card">
                  <div className="ci-row-between"><span>名称</span><span>{activeTermSession.profileName}</span></div>
                  <div className="ci-row-between"><span>类型</span><span className="ci-mono">{activeTermSession.terminalType}</span></div>
                  <div className="ci-row-between"><span>会话 ID</span><span className="ci-mono" style={{ fontSize: 10 }}>{activeTermSession.id.slice(0, 12)}…</span></div>
                </div>
                <div className="ci-muted">切换到原生 AI 会话标签后，此处显示 Token 上下文占用与工具计数。</div>
              </div>
            ) : (
              <div className="ci-empty">未选中会话。在左侧选择一个 AI 会话或终端后查看遥测读数。</div>
            )}
            {aiSessions.length > 0 && (
              <div className="ci-section" style={{ marginTop: 12 }}>
                <div className="ci-section-title"><span>运行概览</span></div>
                <div className="ci-card">
                  <div className="ci-row-between">
                    <span className="ci-muted"><Activity size={11} style={{ verticalAlign: -2, marginRight: 4 }} />运行中</span>
                    <span className="ci-mono">{aiSessions.filter(s => s.status === 'running' || s.status === 'background').length}</span>
                  </div>
                  <div className="ci-row-between">
                    <span className="ci-muted">等待审批</span>
                    <span className="ci-mono" style={{ color: 'var(--ins-amber)' }}>
                      {aiSessions.filter(s => s.status === 'approval' || (s.approvals?.length ?? 0) > 0).length}
                    </span>
                  </div>
                  <div className="ci-row-between">
                    <span className="ci-muted"><History size={11} style={{ verticalAlign: -2, marginRight: 4 }} />总会话数</span>
                    <span className="ci-mono">{aiSessions.length}</span>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
};

/** 皮肤与开关自治宿主：只在 instrument / instrument-light 下渲染检查器或重开按钮。 */
export const InstrumentInspectorHost: FC = () => {
  const windowMode = useAppStore(s => s.windowMode);
  const [skin, setSkin] = useState(() => document.documentElement.getAttribute('data-skin'));
  const [openPref, setOpenPref] = useState(() => getAppSettings().instrumentInspector !== false);
  const [desktopWide, setDesktopWide] = useState(() => window.innerWidth >= 1024);

  useEffect(() => {
    const syncTheme = () => setSkin(document.documentElement.getAttribute('data-skin'));
    const syncSettings = () => setOpenPref(getAppSettings().instrumentInspector !== false);
    const onResize = () => setDesktopWide(window.innerWidth >= 1024);
    window.addEventListener('app-theme-changed', syncTheme);
    window.addEventListener('app-settings-changed', syncSettings);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('app-theme-changed', syncTheme);
      window.removeEventListener('app-settings-changed', syncSettings);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const setOpenPrefPersisted = (open: boolean) => {
    saveAppSettings({ ...getAppSettings(), instrumentInspector: open });
  };

  if (!isInstrumentSkin(skin) || windowMode === 'panels-hidden' || !desktopWide) return null;

  if (!openPref) {
    return (
      <button
        type="button"
        className="context-inspector-reopen"
        onClick={() => setOpenPrefPersisted(true)}
        title="展开上下文检查器"
      >
        <PanelRightClose size={12} /> 检查器
      </button>
    );
  }

  return <ContextInspectorPanel onClose={() => setOpenPrefPersisted(false)} />;
};
