import { FC, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, FileDiff, GitBranch, History, PanelRightClose, RefreshCw } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { effectiveProfilePath } from '../../utils/projectPath';
import { getGitRepositoryStatus, gitGetChangedFiles, type GitChangedFile, type GitRepositoryStatus } from '../../services/tauri/git';
import { aiSessionGet, aiSessionList, AI_SESSION_UPDATE_EVENT, type AiSession, type AiSessionUpdateFrame } from '../../services/tauri/aiChat';
import { listenTauri } from '../../services/tauri/events';
import { adoptAiSessionSnapshot, countAiToolCalls, mergeAiSessionUpdate } from '../../utils/aiSessionMerge';
import {
  CONTEXT_INSPECTOR_WIDTH_MAX,
  CONTEXT_INSPECTOR_WIDTH_MIN,
  getAppSettings,
  saveAppSettings,
} from '../../utils/settings';
import './ContextInspectorPanel.css';

const HistoryPanel = lazy(() =>
  import('../claude-history/HistoryPanel').then(module => ({ default: module.HistoryPanel })),
);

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

/** 全皮肤通用的右侧上下文检查器：变更 / 历史 / 遥测 三个 Tab 合并在一个面板里。 */
export const ContextInspectorPanel: FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const [tab, setTab] = useState<InspectorTab>('history');
  const historyMountedRef = useRef(false);
  if (tab === 'history') historyMountedRef.current = true;
  const historyFocusToken = useAppStore(s => s.historyPanelFocusToken);
  const lastFocusTokenRef = useRef(historyFocusToken);
  useEffect(() => {
    if (historyFocusToken === lastFocusTokenRef.current) return;
    lastFocusTokenRef.current = historyFocusToken;
    if (historyFocusToken > 0) setTab('history');
  }, [historyFocusToken]);
  const activeSessionId = useAppStore(s => s.activeSessionId);
  const activeSpecialTab = useAppStore(s => s.activeSpecialTab);
  const activeAgentTabKey = useAppStore(s => s.activeAgentTabKey);
  const agentTabs = useAppStore(s => s.agentTabs);
  const sessions = useAppStore(s => s.sessions);
  const sessionDirectories = useAppStore(s => s.sessionDirectories);
  const profiles = useAppStore(s => s.profiles);
  const projects = useAppStore(s => s.projects);
  const currentDirectory = useAppStore(s => s.currentDirectory);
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
    try {
      const list = await aiSessionList();
      setAiSessions(Array.isArray(list) ? list : []);
    } catch {
      setAiSessions([]);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadGit(projectPath);
  }, [open, projectPath, loadGit]);

  const [detailSession, setDetailSession] = useState<AiSession | null>(null);
  const activeNativeSessionId = activeSpecialTab === 'agent-chat' && activeAgentTab?.shape === 'native'
    ? activeAgentTab.sessionId
    : null;

  // 只有遥测 Tab 可见时才拉取 AI 会话列表并定时刷新，避免隐藏时产生后台 IPC 开销。
  // 实时变化走增量帧本地合并，不再每次 token 推送都重新拉一遍全部会话列表。
  useEffect(() => {
    if (!open || tab !== 'telemetry') return;
    void loadAiSessions();
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenTauri<AiSessionUpdateFrame>(AI_SESSION_UPDATE_EVENT, frame => {
      if (!frame?.session?.id) return;
      setAiSessions(prev => prev.map(item => item.id === frame.session.id ? { ...item, ...frame.session } : item));
      setDetailSession(prev => prev && prev.id === frame.session.id ? mergeAiSessionUpdate(prev, frame) : prev);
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
  }, [open, tab, loadAiSessions, loadGit]);

  // ai_session_list / 实时帧的 session 字段都是 metadata（messages 为空数组），
  // 消息与工具计数必须另拉 ai_session_get 全量快照，再叠加增量帧维护。
  useEffect(() => {
    if (!open || tab !== 'telemetry' || !activeNativeSessionId) {
      setDetailSession(null);
      return;
    }
    let cancelled = false;
    let prevStatus: string | null = null;
    setDetailSession(prev => (prev?.id === activeNativeSessionId ? prev : null));
    void aiSessionGet(activeNativeSessionId).then(snap => {
      if (!cancelled) setDetailSession(prev => adoptAiSessionSnapshot(prev, snap));
    }).catch(() => {});
    let unlisten: (() => void) | null = null;
    void listenTauri<AiSessionUpdateFrame>(AI_SESSION_UPDATE_EVENT, frame => {
      if (cancelled || !frame?.session || frame.session.id !== activeNativeSessionId) return;
      setDetailSession(prev => {
        if (!prev || prev.id !== activeNativeSessionId) return prev;
        const merged = mergeAiSessionUpdate(prev, frame);
        prevStatus = merged.status;
        return merged;
      });
    }).then(fn => {
      if (cancelled) fn();
      else unlisten = fn;
    }).catch(() => {});
    // 回合结束（idle）时补一次全量快照，兜底对齐增量合并。
    const idleSync = window.setInterval(() => {
      if (cancelled || prevStatus !== 'idle') return;
      prevStatus = null;
      void aiSessionGet(activeNativeSessionId).then(snap => {
        if (!cancelled) setDetailSession(prev => adoptAiSessionSnapshot(prev, snap));
      }).catch(() => {});
    }, 2000);
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
      window.clearInterval(idleSync);
    };
  }, [open, tab, activeNativeSessionId]);

  const activeAiMeta = useMemo(() => {
    if (!activeNativeSessionId) return null;
    return aiSessions.find(s => s.id === activeNativeSessionId) ?? detailSession ?? null;
  }, [activeNativeSessionId, aiSessions, detailSession]);

  // 优先用带正文的完整快照；未就绪时退回列表元数据（消息计数暂为 0，快照到达后即刷新）。
  const activeAiSession = detailSession && detailSession.id === activeNativeSessionId
    ? detailSession
    : activeAiMeta;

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
    const toolCount = countAiToolCalls(activeAiSession.messages || []);
    const todoDone = (activeAiSession.todos || []).filter(t => t.status === 'completed').length;
    return { ctx, used, win, pct, toolCount, todoDone, todoTotal: activeAiSession.todos?.length ?? 0 };
  }, [activeAiSession]);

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

  const [width, setWidth] = useState<number | null>(() => getAppSettings().contextInspectorWidth);
  const [resizing, setResizing] = useState(false);
  const asideRef = useRef<HTMLElement>(null);
  const resizeActiveRef = useRef(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const syncWidth = () => {
      if (!resizeActiveRef.current) setWidth(getAppSettings().contextInspectorWidth);
    };
    window.addEventListener('app-settings-changed', syncWidth);
    return () => {
      window.removeEventListener('app-settings-changed', syncWidth);
      resizeCleanupRef.current?.();
    };
  }, []);

  const persistWidth = useCallback((next: number | null) => {
    saveAppSettings({ ...getAppSettings(), contextInspectorWidth: next });
  }, []);

  const maxDragWidth = useCallback(() => Math.min(
    CONTEXT_INSPECTOR_WIDTH_MAX,
    Math.max(CONTEXT_INSPECTOR_WIDTH_MIN, Math.round(window.innerWidth * 0.6)),
  ), []);

  const resetWidth = useCallback(() => {
    setWidth(null);
    persistWidth(null);
  }, [persistWidth]);

  const startResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const aside = asideRef.current;
    if (!aside) return;
    resizeCleanupRef.current?.();

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = aside.getBoundingClientRect().width;
    const minWidth = CONTEXT_INSPECTOR_WIDTH_MIN;
    const maxWidth = maxDragWidth();
    let latestWidth = Math.round(startWidth);
    let frame: number | null = null;
    resizeActiveRef.current = true;
    setResizing(true);

    // 用最近一次指针位置计算，rAF 合并高频 move 事件
    let lastClientX = startX;
    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      lastClientX = moveEvent.clientX;
      if (frame === null) {
        frame = requestAnimationFrame(() => {
          frame = null;
          const raw = startWidth - (lastClientX - startX);
          latestWidth = Math.round(Math.min(maxWidth, Math.max(minWidth, raw)));
          setWidth(latestWidth);
        });
      }
    };

    const cleanup = () => {
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
        latestWidth = Math.round(Math.min(maxWidth, Math.max(minWidth, startWidth - (lastClientX - startX))));
        setWidth(latestWidth);
      }
      document.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('pointerup', handlePointerEnd);
      document.removeEventListener('pointercancel', handlePointerEnd);
      window.removeEventListener('blur', cleanup);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      resizeActiveRef.current = false;
      resizeCleanupRef.current = null;
      setResizing(false);
      persistWidth(latestWidth);
    };

    const handlePointerEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId === pointerId) cleanup();
    };

    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('pointermove', handlePointerMove, { passive: true });
    document.addEventListener('pointerup', handlePointerEnd);
    document.addEventListener('pointercancel', handlePointerEnd);
    window.addEventListener('blur', cleanup);
    resizeCleanupRef.current = cleanup;
  }, [maxDragWidth, persistWidth]);

  const handleResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const current = width ?? asideRef.current?.getBoundingClientRect().width ?? 280;
    const next = Math.min(maxDragWidth(), Math.max(CONTEXT_INSPECTOR_WIDTH_MIN, Math.round(current + (event.key === 'ArrowLeft' ? 16 : -16))));
    setWidth(next);
    persistWidth(next);
  }, [width, maxDragWidth, persistWidth]);

  return (
    <aside
      ref={asideRef}
      className={`context-inspector${resizing ? ' resizing' : ''}`}
      aria-label="上下文检查器"
      style={{ ...(width !== null ? { width } : {}), ...(open ? {} : { display: 'none' }) }}
    >
      <div
        className="context-inspector-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整检查器宽度"
        title="拖动调整宽度，双击恢复默认"
        tabIndex={0}
        onPointerDown={startResize}
        onDoubleClick={resetWidth}
        onKeyDown={handleResizeKeyDown}
      />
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

      <div className={`context-inspector-body${tab === 'history' ? ' history-mode' : ''}`}>
        {historyMountedRef.current && (
          <div className="context-inspector-history-slot" style={tab === 'history' ? undefined : { display: 'none' }}>
            <Suspense fallback={<div className="ci-empty">正在加载会话历史…</div>}>
              <HistoryPanel
                dockSide="right"
                embedded
                isActive={open && tab === 'history'}
              />
            </Suspense>
          </div>
        )}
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
                          <span style={{ color: 'var(--ci-green)' }}>+{file.additions}</span>{' '}
                          <span style={{ color: 'var(--ci-red)' }}>−{file.deletions}</span>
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
                    <span className="ci-mono" style={{ color: 'var(--ci-amber)' }}>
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

/** 全皮肤通用的自治宿主：展开状态统一走 agentRightHistoryPinned（与顶栏/运行栏按钮、Ctrl+Shift+H 同步）。 */
export const ContextInspectorHost: FC = () => {
  const windowMode = useAppStore(s => s.windowMode);
  const [open, setOpen] = useState(() => getAppSettings().agentRightHistoryPinned);
  const everOpenedRef = useRef(open);
  if (open) everOpenedRef.current = true;

  useEffect(() => {
    const syncSettings = () => setOpen(getAppSettings().agentRightHistoryPinned);
    window.addEventListener('app-settings-changed', syncSettings);
    return () => window.removeEventListener('app-settings-changed', syncSettings);
  }, []);

  if (windowMode === 'panels-hidden' || !everOpenedRef.current) return null;

  return (
    <ContextInspectorPanel
      open={open}
      onClose={() => useAppStore.getState().closeRightHistory()}
    />
  );
};
