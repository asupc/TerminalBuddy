import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from './../../services/remoteWorkspace/events';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Folder,
  Layers,
  PanelRightClose,
  Star,
  StarOff,
  Trash2,
  X,
} from 'lucide-react';
import {
  getBackendAppSettings,
  saveConfigNavWidth,
  saveFileNavWidth,
  type ClaudeHistoryScanResult,
  type ClaudeSessionItem,
  type ClaudeSearchHit,
} from '../../services/tauri';
import { formatSessionTokens } from '../../utils/asyncAction';
import { useAppStore } from '../../stores/appStore';
import { normalizeProjectPath, projectForDirectory } from '../../utils/projectPath';
import { useActiveTabProjectDirectory } from '../../hooks/useActiveTabProjectDirectory';
import { useResizablePanel } from '../../hooks/useResizablePanel';
import { notifyTerminalPanelResize } from '../../utils/terminalResizeEvent';
import { ConfirmDialog } from '../shared/Dialog';
import { AgentIcon } from '../agent-chat/AgentIcon';
import { ClaudeExportDialog } from './ClaudeExportDialog';
import { SessionContextMenuItems, SessionContextMenuRow } from './SessionContextMenuItems';
import { AppContextMenu, AppContextMenuItem, AppContextMenuLabel, AppContextMenuSeparator } from '../shared/context-menu';
import { useAgentSessionActions } from './useAgentSessionActions';
import type { Project, SessionHistoryProvider } from '../../types';
import { AGENT_HISTORY_AUTO_ARCHIVED_EVENT, sessionHistory } from '../../services/sessionHistory';
import { getAgentCliEnvironment } from '../../services/agentCli';
import { resumedAntigravitySessionId } from '../../utils/antigravityLaunch';
import { resumedCodexSessionId } from '../../utils/codexLaunch';
import './HistoryPanel.css';

type UnifiedSessionItem = ClaudeSessionItem & { provider: SessionHistoryProvider };
type UnifiedSearchHit = ClaudeSearchHit & { provider: SessionHistoryProvider };

const sessionRowKey = (provider: SessionHistoryProvider, sessionId: string) => `${provider}:${sessionId}`;

interface ContextMenuState {
  x: number;
  y: number;
  item: UnifiedSessionItem;
}

interface HistoryPanelProps {
  isSidebarMode?: boolean;
  /** 面板当前可见且在最前：不可见时不响应 F1 / Del 快捷键。 */
  isActive?: boolean;
  /** 停靠方向：默认左侧；设为 right 时常驻停靠右侧并把拖拽条放到左边。 */
  dockSide?: 'left' | 'right';
  /** 外部指定的默认 Agent 来源（例如右侧常驻历史随当前激活的 Agent 会话自动切换）。 */
  preferredProvider?: SessionHistoryProvider;
  /** 点击面板标题栏隐藏按钮时的回调（右侧常驻面板使用）。 */
  onClose?: () => void;
  /** 嵌入上下文检查器等宿主容器：隐藏自身标题栏与拖拽条，宽度跟随宿主。 */
  embedded?: boolean;
}

function formatTime(millis: number | null): string {
  if (!millis) return '';
  return new Date(millis).toLocaleString('zh-CN', { hour12: false });
}

/** 会话所属分组（目录）的键；无目录时归到「未知目录」组。 */
function groupKeyOf(item: ClaudeSessionItem, projects: Project[]): string {
  const project = projectForDirectory(projects, item.projectDir);
  return project ? `project:${normalizeProjectPath(project.path)}` : item.projectDir || '（未知目录）';
}

/**
 * 分组展开态。集合的语义随过滤状态翻转：限定到单个项目时默认全展开、集合记「手动收起」
 * （否则只能看到一行目录名）；全目录视图默认全收起、集合记「手动展开」。
 */
function isGroupExpanded(toggled: Set<string>, dir: string, scoped: boolean): boolean {
  return scoped ? !toggled.has(dir) : toggled.has(dir);
}

function setGroupExpanded(
  toggled: Set<string>,
  dir: string,
  scoped: boolean,
  expanded: boolean,
): Set<string> {
  if (isGroupExpanded(toggled, dir, scoped) === expanded) return toggled;
  const next = new Set(toggled);
  if (next.has(dir)) next.delete(dir);
  else next.add(dir);
  return next;
}

const formatTokens = formatSessionTokens;

/** Claude Code / Codex 会话面板：列表、检索、回放与恢复共用同一套交互。 */
export const HistoryPanel: FC<HistoryPanelProps> = props => {
  const requestedProvider = useAppStore(s => s.historyPanelProvider);
  const focusToken = useAppStore(s => s.historyPanelFocusToken);
  const [provider, setProvider] = useState<SessionHistoryProvider>(props.preferredProvider ?? requestedProvider ?? 'claude');
  // 状态栏 Agent 历史入口等外部请求：切到指定来源；未指定时保持用户手动选择。
  useEffect(() => {
    if (requestedProvider) setProvider(requestedProvider);
  }, [requestedProvider, focusToken]);
  useEffect(() => {
    if (props.preferredProvider) setProvider(props.preferredProvider);
  }, [props.preferredProvider]);
  const [codexAvailable, setCodexAvailable] = useState(false);
  const [antigravityAvailable, setAntigravityAvailable] = useState(false);
  // 环境探测完成前不要因为 providers 暂时只有 Claude 就把外部请求切回的 Codex / Antigravity 打回去。
  const [environmentChecked, setEnvironmentChecked] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const isCliReady = (status?: string) =>
      status === 'installed' || status === 'updating' || status === 'installing';
    const apply = (environment: {
      codex?: { status: string };
      antigravity?: { status: string };
    }) => {
      if (cancelled) return;
      setCodexAvailable(isCliReady(environment.codex?.status));
      setAntigravityAvailable(isCliReady(environment.antigravity?.status));
      setEnvironmentChecked(true);
    };
    const cachedEnv = useAppStore.getState().agentCliEnvironment;
    if (cachedEnv) {
      apply(cachedEnv);
    } else {
      void getAgentCliEnvironment().then(apply).catch(() => {
        if (!cancelled) setEnvironmentChecked(true);
      });
    }
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{
        codex?: { status: string };
        antigravity?: { status: string };
      }>).detail;
      if (detail) apply(detail);
    };
    window.addEventListener('agent-cli-status-changed', onChange);
    return () => {
      cancelled = true;
      window.removeEventListener('agent-cli-status-changed', onChange);
    };
  }, []);
  const providers = useMemo<SessionHistoryProvider[]>(() => [
    'claude',
    ...(codexAvailable ? ['codex' as const] : []),
    ...(antigravityAvailable ? ['antigravity' as const] : []),
  ], [codexAvailable, antigravityAvailable]);
  useEffect(() => {
    if (environmentChecked && !providers.includes(provider)) setProvider('claude');
  }, [providers, provider, environmentChecked]);
  const isRightUnified = props.dockSide === 'right';
  return (
    <HistoryPanelContent
      key={isRightUnified ? 'right-unified' : provider}
      {...props}
      provider={provider}
      providers={providers}
      onProviderChange={setProvider}
      focusToken={focusToken}
    />
  );
};

const HistoryPanelContent: FC<HistoryPanelProps & {
  provider: SessionHistoryProvider;
  providers: SessionHistoryProvider[];
  onProviderChange: (provider: SessionHistoryProvider) => void;
  focusToken: number;
}> = ({ isSidebarMode = false, isActive = true, dockSide = 'left', onClose, embedded = false, provider, providers, onProviderChange, focusToken }) => {
  const isRightUnified = dockSide === 'right';
  const activeProviders = useMemo<SessionHistoryProvider[]>(
    () => (isRightUnified ? providers : [provider]),
    [isRightUnified, providers, provider],
  );
  const history = sessionHistory(provider);
  const showToast = useAppStore(s => s.showToast);
  const refreshClaudeLaunchTargets = useAppStore(s => s.refreshClaudeLaunchTargets);
  const refreshCodexLaunchTargets = useAppStore(s => s.refreshCodexLaunchTargets);
  const sessions = useAppStore(s => s.sessions);
  const claudeSessionIds = useAppStore(s => s.claudeSessionIds);
  const openClaudeReplayTab = useAppStore(s => s.openClaudeReplayTab);
  const projects = useAppStore(s => s.projects);
  // 默认风格下由标题栏的显示/隐藏按钮控制（侧栏风格下由面板互斥控制，不看它）
  const historyPanelVisible = useAppStore(s => s.historyPanelVisible);
  const scopeDir = useActiveTabProjectDirectory();
  const activeSessionId = useAppStore(s => s.activeSessionId);
  const activeSpecialTab = useAppStore(s => s.activeSpecialTab);
  const claudeReplayTab = useAppStore(s => s.claudeReplayTab);
  // 过滤条件可被手动 ×掉看全部目录（右侧面板固定查看当前项目）
  const [scopeDismissed, setScopeDismissed] = useState(false);
  const activeScope = isRightUnified ? scopeDir : (scopeDismissed ? undefined : scopeDir);

  const [items, setItems] = useState<UnifiedSessionItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [query, setQuery] = useState('');
  const [fulltextHits, setFulltextHits] = useState<UnifiedSearchHit[] | null>(null);
  const [fulltextQuery, setFulltextQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const selectionAnchor = useRef<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [exportTarget, setExportTarget] = useState<UnifiedSessionItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<UnifiedSessionItem[]>([]);
  // 分组手动翻转过的目录（默认态随过滤状态翻转，见 isGroupExpanded）
  const [toggledDirs, setToggledDirs] = useState<Set<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  // 指针最后一次按下是否落在本面板内：快捷键只认这个，不认面板是否可见
  const pointerInPanelRef = useRef(false);
  const initialLoadRef = useRef(false);
  const activeRef = useRef(isActive);
  activeRef.current = isActive;
  const scanPromisesRef = useRef<Partial<Record<SessionHistoryProvider, Promise<ClaudeHistoryScanResult>>>>({});
  const loadRequestRef = useRef(0);
  const searchRequestRef = useRef(0);
  const scopeCacheRef = useRef<Map<string, UnifiedSessionItem[]>>(new Map());
  const scopeCacheKey = useMemo(
    () => `${activeProviders.join(',')}|${includeArchived ? 1 : 0}|${activeScope ?? '*'}`,
    [activeProviders, includeArchived, activeScope],
  );

  useEffect(() => {
    setScopeDismissed(false);
  }, [activeSessionId, activeSpecialTab, claudeReplayTab?.sessionId, claudeReplayTab?.provider]);

  // 外部入口每次请求都重新应用「当前项目」过滤，即使用户之前手动 × 掉过。
  useEffect(() => {
    setScopeDismissed(false);
  }, [focusToken]);

  // 模型菜单数据源：面板可见且尚未缓存时再加载，右键打开时用缓存。
  useEffect(() => {
    if (!isActive) return;
    const state = useAppStore.getState();
    if (activeProviders.includes('claude') && !state.claudeLaunchTargetsLoaded) void refreshClaudeLaunchTargets();
    if (activeProviders.includes('codex') && !state.codexProviderState) void refreshCodexLaunchTargets();
  }, [activeProviders, refreshClaudeLaunchTargets, refreshCodexLaunchTargets, isActive]);

  useEffect(() => {
    searchRequestRef.current += 1;
    setFulltextHits(null);
    setSearching(false);
    setItems([]);
    setSelectedId(null);
    setSelectedIds(new Set());
    selectionAnchor.current = null;
  }, [activeScope]);

  useEffect(() => () => {
    loadRequestRef.current += 1;
    searchRequestRef.current += 1;
  }, []);

  // 宽度与其余侧栏面板共用一套：侧栏风格下都是 configNavWidth，拖完互相广播同步
  const { width, setWidth, isResizing, resizeHandleProps } = useResizablePanel({
    defaultWidth: dockSide === 'right' ? 280 : 250,
    minWidth: 180,
    maxWidth: isSidebarMode ? 420 : 500,
    side: dockSide,
    onResizeEnd: (w) => {
      const saveWidth = isSidebarMode ? saveConfigNavWidth : saveFileNavWidth;
      saveWidth(w).catch(console.error);
      notifyTerminalPanelResize();
      if (isSidebarMode) {
        window.dispatchEvent(new CustomEvent('navigation-width-changed', { detail: w }));
      }
    },
  });

  useEffect(() => {
    if (isResizing) notifyTerminalPanelResize();
  }, [isResizing, width]);

  useEffect(() => {
    if (embedded) return;
    getBackendAppSettings()
      .then(s => setWidth(isSidebarMode ? s.configNavWidth || 250 : s.fileNavWidth || 250))
      .catch(() => {});
  }, [embedded, isSidebarMode, setWidth]);

  useEffect(() => {
    if (!isSidebarMode || embedded) return;
    const syncWidth = (event: Event) => {
      const next = (event as CustomEvent<number>).detail;
      if (Number.isFinite(next)) setWidth(next);
    };
    window.addEventListener('navigation-width-changed', syncWidth);
    return () => window.removeEventListener('navigation-width-changed', syncWidth);
  }, [embedded, isSidebarMode, setWidth]);

  // 过滤生效 ↔ 全目录视图切换时清掉手动翻转，让默认态接管：
  // 切页签收窄到单项目 → 该分组自动展开；× 掉过滤 → 各分组自动收起
  useEffect(() => {
    setToggledDirs(new Set());
  }, [activeScope]);

  const toggleDirExpanded = useCallback((dir: string) => {
    setToggledDirs(prev => setGroupExpanded(
      prev, dir, Boolean(activeScope), !isGroupExpanded(prev, dir, Boolean(activeScope)),
    ));
  }, [activeScope]);

  const load = useCallback(async (withRescan: boolean) => {
    if (!activeRef.current) return;
    const request = ++loadRequestRef.current;
    setLoading(true);
    try {
      if (withRescan) {
        const scanTasks = activeProviders.map(async source => {
          let promise = scanPromisesRef.current[source];
          if (!promise) {
            promise = sessionHistory(source).rescan();
            scanPromisesRef.current[source] = promise;
          }
          try {
            return await promise;
          } finally {
            if (scanPromisesRef.current[source] === promise) delete scanPromisesRef.current[source];
          }
        });
        const scanResults = await Promise.allSettled(scanTasks);
        if (request === loadRequestRef.current) {
          const totalPending = scanResults.reduce(
            (sum, result) => sum + (result.status === 'fulfilled' ? result.value.pending : 0),
            0,
          );
          setPendingCount(totalPending);
        }
      }
      if (!activeRef.current || request !== loadRequestRef.current) return;
      const listResults = await Promise.allSettled(
        activeProviders.map(async source => {
          const rows = await sessionHistory(source).list(includeArchived, activeScope);
          return rows.map<UnifiedSessionItem>(row => ({ ...row, provider: source }));
        }),
      );
      if (request !== loadRequestRef.current) return;
      const merged: UnifiedSessionItem[] = [];
      const errors: string[] = [];
      for (const result of listResults) {
        if (result.status === 'fulfilled') merged.push(...result.value);
        else errors.push(String(result.reason));
      }
      if (merged.length === 0 && errors.length === activeProviders.length) {
        showToast(`加载${isRightUnified ? '' : ` ${history.label}`}会话失败: ${errors[0]}`, 'error');
      } else {
        merged.sort((a, b) => (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0));
        const cache = scopeCacheRef.current;
        if (withRescan) cache.clear();
        cache.delete(scopeCacheKey);
        cache.set(scopeCacheKey, merged);
        if (cache.size > 24) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        setItems(merged);
        setLoaded(true);
      }
    } catch (error) {
      if (request === loadRequestRef.current) showToast(`加载${isRightUnified ? '' : ` ${history.label}`}会话失败: ${String(error)}`, 'error');
    } finally {
      if (request === loadRequestRef.current) setLoading(false);
    }
  }, [activeProviders, history.label, includeArchived, activeScope, isRightUnified, scopeCacheKey, showToast]);

  // 首次可见才扫描；隐藏期间不读取历史，切换项目时先命中内存缓存再防抖刷新，避免快速点选引发 IPC 风暴。
  useEffect(() => {
    if (!isActive) return;
    if (!initialLoadRef.current) {
      initialLoadRef.current = true;
      void load(true);
      return () => { loadRequestRef.current += 1; };
    }
    const cached = scopeCacheRef.current.get(scopeCacheKey);
    if (cached) {
      setItems(cached);
      setLoaded(true);
    }
    const timer = window.setTimeout(() => {
      void load(false);
    }, 100);
    return () => {
      window.clearTimeout(timer);
      loadRequestRef.current += 1;
    };
  }, [load, isActive, scopeCacheKey]);

  // 扫描只处理最近一批，剩余由后台补齐任务分批索引；每批完成广播一次，
  // 合并短时间内的多 Agent 广播后重取列表，绝不能再触发 rescan（否则补齐任务层层叠加）。
  useEffect(() => {
    if (!isActive) return;
    let refreshTimer: number | null = null;
    const scheduleRefresh = () => {
      scopeCacheRef.current.clear();
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        void load(false);
      }, 150);
    };
    const unlisteners = activeProviders.map(source =>
      listen<ClaudeHistoryScanResult>(sessionHistory(source).indexedEvent, event => {
        setPendingCount(event.payload.pending);
        scheduleRefresh();
      }),
    );
    return () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      unlisteners.forEach(promise => { void promise.then(fn => fn()); });
    };
  }, [activeProviders, load, isActive]);

  // 服务端自动归档完成后重取列表：各 Agent 的会话都可能被归档，与当前面板无关。
  useEffect(() => {
    if (!isActive) return;
    const unlisten = listen(AGENT_HISTORY_AUTO_ARCHIVED_EVENT, () => {
      scopeCacheRef.current.clear();
      void load(false);
    });
    return () => {
      void unlisten.then(fn => fn());
    };
  }, [load, isActive]);

  // 记录指针最后按下的位置是否在面板内。本面板自身的 F2/Del 用 pointerInPanelRef 判：
  // lastClickRegion 落进终端区不会改写，那样终端里敲 Delete 会被当成删除会话记录。
  // 面板内点击时同步写 lastClickRegion='history'，让 TabNav/ConfigNav 的 F2 不再抢走按键。
  useEffect(() => {
    if (!isActive) {
      pointerInPanelRef.current = false;
      return;
    }
    const track = (e: MouseEvent) => {
      const root = rootRef.current;
      pointerInPanelRef.current = Boolean(
        root && e.target instanceof Node && root.contains(e.target),
      );
      if (pointerInPanelRef.current) {
        useAppStore.getState().setLastClickRegion('history');
      }
    };
    document.addEventListener('mousedown', track, true);
    return () => document.removeEventListener('mousedown', track, true);
  }, [isActive]);

  // 会话 → 运行中终端映射（provider:sessionId → terminalId）
  const liveTerminalBySession = useMemo(() => {
    const map = new Map<string, string>();
    if (!isActive) return map;
    if (activeProviders.includes('claude')) {
      for (const [terminalId, claudeId] of Object.entries(claudeSessionIds)) {
        map.set(sessionRowKey('claude', claudeId), terminalId);
      }
    }
    if (activeProviders.includes('codex')) {
      for (const session of sessions) {
        if (session.extraParamMode !== 'independent') continue;
        const id = resumedCodexSessionId(session.extraParams);
        if (id) map.set(sessionRowKey('codex', id), session.id);
      }
    }
    if (activeProviders.includes('antigravity')) {
      for (const session of sessions) {
        if (session.extraParamMode !== 'independent') continue;
        const id = resumedAntigravitySessionId(session.extraParams);
        if (id) map.set(sessionRowKey('antigravity', id), session.id);
      }
    }
    return map;
  }, [isActive, activeProviders, sessions, claudeSessionIds]);

  const filteredItems = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return items;
    return items.filter(item =>
      (item.customTitle || item.title).toLowerCase().includes(keyword)
      || item.projectDir.toLowerCase().includes(keyword)
      || (projectForDirectory(projects, item.projectDir)?.name.toLowerCase().includes(keyword) ?? false));
  }, [items, projects, query]);

  const groups = useMemo(() => {
    const map = new Map<string, UnifiedSessionItem[]>();
    for (const item of filteredItems) {
      const key = groupKeyOf(item, projects);
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }
    return [...map.entries()].sort((a, b) => (b[1][0]?.updatedAt ?? 0) - (a[1][0]?.updatedAt ?? 0));
  }, [filteredItems, projects]);

  const hitGroups = useMemo(() => {
    if (!fulltextHits) return null;
    const map = new Map<string, UnifiedSearchHit[]>();
    for (const hit of fulltextHits) {
      const key = sessionRowKey(hit.provider, hit.sessionId);
      const list = map.get(key) ?? [];
      list.push(hit);
      map.set(key, list);
    }
    return [...map.entries()].sort((a, b) => (b[1][0]?.timestamp ?? 0) - (a[1][0]?.timestamp ?? 0));
  }, [fulltextHits]);

  const runFulltextSearch = useCallback(async () => {
    const keyword = query.trim();
    if (!keyword) return;
    const request = ++searchRequestRef.current;
    setSearching(true);
    setFulltextQuery(keyword);
    try {
      const results = await Promise.allSettled(
        activeProviders.map(async source => {
          const hits = await sessionHistory(source).search(keyword, activeScope);
          return hits.map<UnifiedSearchHit>(hit => ({ ...hit, provider: source }));
        }),
      );
      if (request !== searchRequestRef.current) return;
      const merged: UnifiedSearchHit[] = [];
      const errors: string[] = [];
      for (const result of results) {
        if (result.status === 'fulfilled') merged.push(...result.value);
        else errors.push(String(result.reason));
      }
      if (merged.length === 0 && errors.length === activeProviders.length) {
        showToast(`全文检索失败: ${errors[0]}`, 'error');
      } else {
        merged.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
        setFulltextHits(merged);
      }
    } catch (error) {
      if (request === searchRequestRef.current) showToast(`全文检索失败: ${String(error)}`, 'error');
    } finally {
      if (request === searchRequestRef.current) setSearching(false);
    }
  }, [activeProviders, query, activeScope, showToast]);

  const exitFulltext = useCallback(() => {
    searchRequestRef.current += 1;
    setSearching(false);
    setFulltextHits(null);
    setFulltextQuery('');
  }, []);

  const isLiveSession = useCallback(
    (sessionId: string, itemProvider?: SessionHistoryProvider) =>
      liveTerminalBySession.has(sessionRowKey(itemProvider ?? provider, sessionId)),
    [liveTerminalBySession, provider],
  );
  const refreshSilent = useCallback(() => load(false), [load]);
  const {
    resume: handleResume,
    resumeAntigravityWithAccount: handleResumeAntigravityWithAccount,
    toggleFlag: handleToggleFlag,
    rename: renameSession,
    deleteMany: deleteSessions,
  } = useAgentSessionActions({ provider, isLiveSession, onRefresh: refreshSilent });

  const handleReplay = useCallback((
    sessionId: string,
    title: string,
    projectDir: string,
    itemProvider: SessionHistoryProvider,
    focusSeq?: number,
  ) => {
    openClaudeReplayTab({ sessionId, title, projectDir, focusSeq, provider: itemProvider });
  }, [openClaudeReplayTab]);

  const openContextMenu = useCallback((e: React.MouseEvent, item: UnifiedSessionItem) => {
    e.preventDefault();
    e.stopPropagation();
    const key = sessionRowKey(item.provider, item.sessionId);
    if (!selectedIds.has(key)) {
      setSelectedIds(new Set([key]));
      selectionAnchor.current = key;
    }
    setSelectedId(key);
    setContextMenu({ x: e.clientX, y: e.clientY, item });
  }, [selectedIds]);

  const handleRenameSubmit = useCallback(async (item: UnifiedSessionItem) => {
    setRenamingId(null);
    await renameSession(item, renameValue);
  }, [renameSession, renameValue]);

  const handleDelete = useCallback(async (targets: UnifiedSessionItem[]) => {
    if (await deleteSessions(targets)) {
      setDeleteTarget([]);
      setSelectedIds(new Set());
      setSelectedId(null);
    }
  }, [deleteSessions]);

  const handleBulkFlag = useCallback(async (targets: UnifiedSessionItem[], options: { starred?: boolean; archived?: boolean }) => {
    const results = await Promise.allSettled(
      targets.map(item => sessionHistory(item.provider).setFlags(item.sessionId, options)),
    );
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) showToast(`${failures.length} 条操作失败`, 'error');
    await load(false);
  }, [load, showToast]);

  const visibleSessionIds = useMemo(() => {
    if (isRightUnified) {
      return filteredItems.map(item => sessionRowKey(item.provider, item.sessionId));
    }
    return groups.flatMap(([dir, list]) =>
      isGroupExpanded(toggledDirs, dir, Boolean(activeScope)) || query.trim()
        ? list.map(item => sessionRowKey(item.provider, item.sessionId))
        : [],
    );
  }, [isRightUnified, filteredItems, groups, toggledDirs, activeScope, query]);

  const selectRow = (event: React.MouseEvent, key: string) => {
    if (event.shiftKey && selectionAnchor.current) {
      const start = visibleSessionIds.indexOf(selectionAnchor.current);
      const end = visibleSessionIds.indexOf(key);
      setSelectedIds(start < 0 || end < 0 ? new Set([key]) :
        new Set(visibleSessionIds.slice(Math.min(start, end), Math.max(start, end) + 1)));
    } else if (event.ctrlKey || event.metaKey) {
      setSelectedIds(previous => {
        const next = new Set(previous);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
      });
      selectionAnchor.current = key;
    } else {
      setSelectedIds(new Set([key]));
      selectionAnchor.current = key;
    }
    setSelectedId(key);
  };

  const selectedItems = useMemo(
    () => items.filter(item => selectedIds.has(sessionRowKey(item.provider, item.sessionId))),
    [items, selectedIds],
  );

  // 右键菜单在打开后可能被后台索引刷新替换掉旧对象；操作时始终取列表里的最新条目，
  // 否则「收藏/归档」会按打开菜单时的旧状态反向切换。
  const contextMenuItem = contextMenu
    ? items.find(item => item.provider === contextMenu.item.provider && item.sessionId === contextMenu.item.sessionId) ?? contextMenu.item
    : null;

  const itemTitle = (item: ClaudeSessionItem) => item.customTitle || item.title;

  // F2 重命名 / Del 删除选中的会话
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'F2' && e.key !== 'Delete') return;
      if (!isActive || !pointerInPanelRef.current) return;
      // 搜索框与重命名框里打字时不劫持按键
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea')) return;
      if (renamingId || deleteTarget.length || exportTarget) return;
      const item = items.find(i => sessionRowKey(i.provider, i.sessionId) === selectedId);
      if (!item && selectedItems.length === 0) return;
      e.preventDefault();
      if (e.key === 'F2' && selectedItems.length <= 1 && item) {
        // 折叠中的分组先展开，否则重命名输入框看不见
        if (!isRightUnified) {
          const key = groupKeyOf(item, projects);
          setToggledDirs(prev => setGroupExpanded(prev, key, Boolean(activeScope), true));
        }
        setRenameValue(item.customTitle || item.title);
        setRenamingId(sessionRowKey(item.provider, item.sessionId));
      } else if (e.key === 'Delete') {
        setDeleteTarget(selectedItems.length ? selectedItems : item ? [item] : []);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [isActive, isRightUnified, items, selectedId, selectedItems, renamingId, deleteTarget, exportTarget, activeScope, projects]);

  const renderSessionRow = (item: UnifiedSessionItem) => {
    const rowKey = sessionRowKey(item.provider, item.sessionId);
    const live = liveTerminalBySession.get(rowKey);
    const selected = selectedIds.has(rowKey);
    return (
      <div
        key={rowKey}
        className={`claude-hist-item${selected ? ' selected' : ''}`}
        onClick={e => selectRow(e, rowKey)}
        onDoubleClick={() => handleResume(item)}
        onContextMenu={e => openContextMenu(e, item)}
        title="单击选中 · Shift 连选 · Ctrl 多选 · Del 批量删除"
      >
        {renamingId === rowKey ? (
          <input
            className="claude-hist-rename-input"
            value={renameValue}
            autoFocus
            onChange={e => setRenameValue(e.target.value)}
            onBlur={() => void handleRenameSubmit(item)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === 'Enter') void handleRenameSubmit(item);
              if (e.key === 'Escape') setRenamingId(null);
            }}
            onClick={e => e.stopPropagation()}
          />
        ) : (
          <div className="claude-hist-item-title">
            {isRightUnified && (
              <span
                title={sessionHistory(item.provider).label}
                style={{ display: 'inline-flex', alignItems: 'center', flex: 'none' }}
              >
                <AgentIcon provider={item.provider} className="claude-hist-agent-logo" />
              </span>
            )}
            {item.starred && <span className="claude-hist-star">★</span>}
            <span className="claude-hist-item-name">{itemTitle(item)}</span>
            {item.archived && <span className="claude-hist-badge archived">归档</span>}
            {live && <span className="claude-hist-badge live">进行中</span>}
          </div>
        )}
        <div className="claude-hist-item-meta">
          {formatTime(item.updatedAt)}
          {item.messageCount > 0 && ` · ${item.messageCount} 条`}
          {formatTokens(item.inputTokens, item.outputTokens) && ` · ${formatTokens(item.inputTokens, item.outputTokens)}`}
        </div>
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className={embedded
        ? 'claude-hist embedded'
        : `claude-hist${isSidebarMode ? ' sidebar-mode' : ''}${dockSide === 'right' ? ' dock-right' : (historyPanelVisible ? '' : ' collapsed')}`}
      style={embedded ? undefined : (dockSide === 'right' && !isActive ? { display: 'none' } : { width })}
    >
      {!embedded && (
        <div className="panel-titlebar">
          <span className="panel-title">会话历史</span>
          <span className="panel-title-count">{items.length}</span>
          {onClose && (
            <button
              type="button"
              className="claude-hist-titlebar-btn"
              title="隐藏会话历史"
              aria-label="隐藏会话历史"
              onClick={onClose}
            >
              <PanelRightClose size={14} />
            </button>
          )}
        </div>
      )}
      {!isRightUnified && (
        <div className="session-history-tabs" role="tablist" aria-label="会话来源">
          {providers.map((source, index) => (
            <button
              key={source}
              id={`session-history-tab-${source}`}
              type="button"
              role="tab"
              aria-selected={provider === source}
              aria-controls="session-history-list"
              tabIndex={provider === source ? 0 : -1}
              className={`session-history-tab${provider === source ? ' active' : ''}`}
              onClick={() => onProviderChange(source)}
              onKeyDown={event => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  event.preventDefault();
                  const direction = event.key === 'ArrowLeft' ? -1 : 1;
                  const next = providers[(index + direction + providers.length) % providers.length];
                  onProviderChange(next);
                  requestAnimationFrame(() => document.getElementById(`session-history-tab-${next}`)?.focus());
                }
              }}
            >
              {sessionHistory(source).label}
            </button>
          ))}
        </div>
      )}
      <div className="claude-hist-toolbar">
        <input
          className="claude-hist-search"
          placeholder="搜索会话…"
          value={query}
          onChange={e => {
            setQuery(e.target.value);
            exitFulltext();
          }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === 'Enter') void runFulltextSearch();
            if (e.key === 'Escape') {
              setQuery('');
              exitFulltext();
            }
          }}
        />
        {!isRightUnified && scopeDir && (activeScope ? (
          <div className="claude-hist-filter" title={`仅显示该项目的会话：${scopeDir}`}>
            <Folder size={12} />
            <span className="claude-hist-filter-path">{projectForDirectory(projects, scopeDir)?.name ?? scopeDir}</span>
            <button
              type="button"
              className="claude-hist-filter-clear"
              title="显示全部目录的会话"
              aria-label="显示全部目录的会话"
              onClick={() => setScopeDismissed(true)}
            >
              <X size={12} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="claude-hist-filter-reset"
            onClick={() => setScopeDismissed(false)}
          >
            仅看当前项目
          </button>
        ))}
        <div className="claude-hist-toolbar-row">
          <label className="claude-hist-archived-toggle">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={e => setIncludeArchived(e.target.checked)}
            />
            显示已归档
          </label>
          <button
            type="button"
            className="claude-hist-tool-btn"
            title="重新扫描并索引"
            onClick={() => void load(true)}
          >
            {loading ? '…' : '↻'}
          </button>
          {pendingCount > 0 && (
            <span className="claude-hist-indexing" title="后台正在补齐剩余会话索引">
              索引中 · 剩 {pendingCount}
            </span>
          )}
        </div>
        {query.trim() && !fulltextHits && (
          <button
            type="button"
            className="claude-hist-fulltext-btn"
            disabled={searching}
            onClick={() => void runFulltextSearch()}
          >
            {searching ? '检索中…' : `在全部会话内容中搜索「${query.trim()}」`}
          </button>
        )}
      </div>

      {selectedItems.length > 1 && <div className="claude-hist-bulk-bar">
        <span className="claude-hist-bulk-count">已选 {selectedItems.length} 条</span>
        <button type="button" onClick={() => void handleBulkFlag(selectedItems, { starred: true })}>收藏</button>
        <button type="button" onClick={() => void handleBulkFlag(selectedItems, { starred: false })}>取消收藏</button>
        <button type="button" onClick={() => void handleBulkFlag(selectedItems, { archived: true })}>归档</button>
        <button type="button" onClick={() => void handleBulkFlag(selectedItems, { archived: false })}>取消归档</button>
        <button type="button" className="danger" onClick={() => setDeleteTarget(selectedItems)}>删除所选</button>
        <button type="button" onClick={() => { setSelectedIds(new Set()); setSelectedId(null); }}>取消选择</button>
      </div>}
      <div
        id="session-history-list"
        className="claude-hist-list"
        role={isRightUnified ? 'region' : 'tabpanel'}
        aria-labelledby={isRightUnified ? undefined : `session-history-tab-${provider}`}
      >
        {!loaded && loading && (
          <div className="claude-hist-empty">
            {isRightUnified ? '正在扫描会话记录…' : `正在扫描 ${history.home} 会话记录…`}
          </div>
        )}
        {loaded && !loading && items.length === 0 && (
          <div className="claude-hist-empty">暂无历史会话记录</div>
        )}

        {hitGroups && (
          <>
            <div className="claude-hist-fulltext-head">
              全文搜索「{fulltextQuery}」· 命中 {fulltextHits!.length} 处 / {hitGroups.length} 个会话
              <button type="button" className="claude-hist-tool-btn" onClick={exitFulltext}>返回列表</button>
            </div>
            {hitGroups.length === 0 && <div className="claude-hist-empty">没有命中任何会话内容</div>}
            {hitGroups.map(([hitKey, hits]) => {
              const hitProvider = hits[0].provider;
              const hitSessionId = hits[0].sessionId;
              const item = items.find(i => i.provider === hitProvider && i.sessionId === hitSessionId);
              const title = item ? itemTitle(item) : hits[0].title;
              return (
                <div key={hitKey} className="claude-hist-group">
                  <div
                    className="claude-hist-hit-session"
                    onClick={() => setSelectedId(hitKey)}
                    onDoubleClick={() => item && handleResume(item)}
                    onContextMenu={e => item && openContextMenu(e, item)}
                  >
                    {isRightUnified && (
                      <span
                        title={sessionHistory(hitProvider).label}
                        style={{ display: 'inline-flex', alignItems: 'center', marginRight: 5, verticalAlign: 'middle' }}
                      >
                        <AgentIcon provider={hitProvider} className="claude-hist-agent-logo" />
                      </span>
                    )}
                    {item?.starred && <span className="claude-hist-star">★</span>}
                    {title}
                  </div>
                  {hits.slice(0, 4).map(hit => (
                    <div
                      key={`${hit.provider}-${hit.sessionId}-${hit.seq}`}
                      className="claude-hist-hit"
                      onClick={() => handleReplay(hitSessionId, title, hit.projectDir, hitProvider, hit.seq)}
                      title="点击跳转回放定位"
                    >
                      <div className="claude-hist-hit-snippet">{hit.snippet}</div>
                      <div className="claude-hist-hit-meta">
                        {formatTime(hit.timestamp)} · 第 {hit.seq + 1} 条消息 · 点击定位回放
                      </div>
                    </div>
                  ))}
                  {hits.length > 4 && (
                    <div className="claude-hist-hit-more">还有 {hits.length - 4} 处命中</div>
                  )}
                </div>
              );
            })}
          </>
        )}

        {!hitGroups && isRightUnified && (
          <div className="claude-hist-flat-list">
            {filteredItems.map(renderSessionRow)}
          </div>
        )}

        {!hitGroups && !isRightUnified && groups.map(([dir, list]) => {
          // 有过滤词时强制展开，否则命中的会话会被收起的分组藏住
          const expanded = isGroupExpanded(toggledDirs, dir, Boolean(activeScope))
            || Boolean(query.trim());
          const project = projectForDirectory(projects, list[0].projectDir);
          return (
            <div key={dir} className="claude-hist-group">
              <div
                className="claude-hist-group-title"
                title={project?.path ?? dir}
                role="button"
                tabIndex={0}
                aria-expanded={expanded}
                onClick={() => toggleDirExpanded(dir)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggleDirExpanded(dir);
                  }
                }}
              >
                {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <Folder size={13} />
                <span className="claude-hist-group-name">{project?.name ?? dir}</span>
                <span className="claude-hist-group-count">{list.length}</span>
              </div>
              {expanded && list.map(renderSessionRow)}
            </div>
          );
        })}
      </div>

      {!embedded && (
        <div
          className={`resize-handle ${isResizing ? 'active' : ''}`}
          {...resizeHandleProps}
        />
      )}

      {contextMenu && contextMenuItem && (
        <AppContextMenu x={contextMenu.x} y={contextMenu.y} onClose={() => setContextMenu(null)} minWidth={208} ariaLabel="历史会话菜单">
          {selectedItems.length > 1 ? (
            <>
              <AppContextMenuLabel header>已选 {selectedItems.length} 条会话</AppContextMenuLabel>
              <AppContextMenuItem
                icon={<Layers size={14} strokeWidth={1.6} />}
                submenu={(
                  <>
                    <SessionContextMenuRow icon={Star} label="收藏" onClick={() => { void handleBulkFlag(selectedItems, { starred: true }); }} />
                    <SessionContextMenuRow icon={StarOff} label="取消收藏" onClick={() => { void handleBulkFlag(selectedItems, { starred: false }); }} />
                    <SessionContextMenuRow icon={Archive} label="归档" onClick={() => { void handleBulkFlag(selectedItems, { archived: true }); }} />
                    <SessionContextMenuRow icon={ArchiveRestore} label="取消归档" onClick={() => { void handleBulkFlag(selectedItems, { archived: false }); }} />
                  </>
                )}
              >
                整理所选
              </AppContextMenuItem>
              <AppContextMenuSeparator />
              <AppContextMenuItem
                icon={<Trash2 size={14} strokeWidth={1.6} />}
                danger
                onClick={() => { setDeleteTarget(selectedItems); setContextMenu(null); }}
              >
                {`删除 ${selectedItems.length} 条记录…`}
              </AppContextMenuItem>
            </>
          ) : (
            <SessionContextMenuItems
              provider={contextMenuItem.provider}
              item={contextMenuItem}
              onCloseMenu={() => setContextMenu(null)}
              onResume={() => { void handleResume(contextMenuItem); }}
              onResumeWithModel={(_item, vendor) => { void handleResume(contextMenuItem, vendor); }}
              onResumeAntigravityWithAccount={(_item, accountId) => handleResumeAntigravityWithAccount(contextMenuItem, accountId)}
              onReplay={() => handleReplay(contextMenuItem.sessionId, itemTitle(contextMenuItem), contextMenuItem.projectDir, contextMenuItem.provider)}
              onExport={() => setExportTarget(contextMenuItem)}
              onStartRename={() => {
                setRenameValue(itemTitle(contextMenuItem));
                setRenamingId(sessionRowKey(contextMenuItem.provider, contextMenuItem.sessionId));
              }}
              onToggleFlag={(_item, flags) => { void handleToggleFlag(contextMenuItem, flags); }}
              onDelete={() => setDeleteTarget([contextMenuItem])}
            />
          )}
        </AppContextMenu>
      )}

      {exportTarget && (
        <ClaudeExportDialog
          provider={exportTarget.provider}
          sessionId={exportTarget.sessionId}
          title={itemTitle(exportTarget)}
          onClose={() => setExportTarget(null)}
        />
      )}
      {deleteTarget.length > 0 && (
        <ConfirmDialog
          title="删除会话记录"
          message={`确定删除 ${deleteTarget.length} 条会话记录吗？记录文件将移入回收目录。`}
          confirmText="删除"
          onClose={() => setDeleteTarget([])}
          onConfirm={() => void handleDelete(deleteTarget)}
        />
      )}
    </div>
  );
};
