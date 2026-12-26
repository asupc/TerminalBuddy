import { useTerminalTaskSummaries } from './hooks/useTerminalTaskSummaries';
import { useAgentTabStatusSync } from './hooks/useAgentTabStatusSync';
import { useAgentSessionCreatedSync } from './hooks/useAgentSessionCreatedSync';
import { useDesktopOpenSessionSync } from './hooks/useDesktopOpenSessionSync';
import { useDesktopOpenTabsSync } from './hooks/useDesktopOpenTabsSync';
import { lazy, memo, Suspense, useEffect, useState, useCallback, useRef } from 'react';
import { getCurrentWindow } from './services/remoteWorkspace/window';
import { listen } from './services/remoteWorkspace/events';
import { TitleBar } from "./components/shell/TitleBar";
import { ContextInspectorHost } from "./components/shell/ContextInspectorPanel";
import { ParallelDeckShell } from "./components/deck/ParallelDeckShell";
import { AppStatusBar } from "./components/shell/AppStatusBar";
import { ConfigNav } from "./components/profile-config/ConfigNav";
import { UnifiedWorkspaceNav } from "./components/workspace/UnifiedWorkspaceNav";
import { WorkspaceRunBar } from "./components/workspace/WorkspaceRunBar";
import { TerminalPanel } from "./components/terminal/TerminalPanel";
import { TabNav } from "./components/shell/TabNav";
import { ActivityBar, type SidebarPanel } from "./components/shell/ActivityBar";
import { effectiveProfilePath } from './utils/projectPath';
import { containsClaudeRef } from './utils/claudeLaunch';
import { ClaudeDecisionDialog } from "./components/shared/ClaudeDecisionDialog";
import { ConfirmDialog } from "./components/shared/Dialog";
import { GlobalDialogHost } from "./components/shared/GlobalDialogHost";
import { Toast } from "./components/shared/Toast";
import { initTheme, applyTheme, getAppSettings, initAppSettings, saveAppSettings, flushPendingAppSettings, applyListSelectionStyle } from './utils/settings';
import { useAppStore, initFileTreeNav } from './stores/appStore';
import { useTaskSummaryStore } from './stores/taskSummaryStore';
import { flushPendingSaveTabs } from './stores/slices/sessionsSlice';
import {
  finishStartupBootstrapCache,
  markCriticalStartupReady,
  prefetchSecondaryBatch,
  prefetchStartupBatch,
  waitForCriticalStartup,
} from './services/remoteBootstrap';
import { defaultShellType } from './services/platform';
import { getAgentCliEnvironment, type AgentCliEnvironment } from './services/agentCli';
import { getAllProfiles, getProjects, startTerminal, startBlankTerminal, updateProfileLastUsed, createProfile, updateProfile, windowExitApp, startMstsc, getBackendAppSettings, getClaudeSessionsForTerminals, getAgentSessionsForTerminals, checkAppUpdate, readClientData, type UpdateInfo } from './services/tauri';
import { compareVersions } from './utils/version';
import { APP_VERSION } from './version';
import { migrateLocalStorageToBackend } from './utils/migration';
import { notifyTerminalPanelResize, TERMINAL_RESIZE_EVENT, type TerminalResizeDetail } from './utils/terminalResizeEvent';
import { initializeClaudeNotificationActions } from './services/claudeNotification';
import { initAppHotkeys, registerHotkeyAction } from './services/hotkeys';
import { restoreTabs, launchTerminalSession, reconcileBackendSessions, markStartupRestoreComplete, scheduleBrowserResync, restoreAgentChatTabs } from './services/sessionRestore';
import { startDesktopOpenTabsSync } from './services/desktopOpenTabsSync';
import { useExitConfirm } from './hooks/useExitConfirm';
import { clientTerminalOwner, isBrowserClient, isWebBackend } from './services/platform';

const SettingsPage = lazy(() => import('./components/settings/SettingsPage').then(module => ({ default: module.SettingsPage })));
const UsageAnalyticsModal = lazy(() => import('./components/usage-center/UsageAnalyticsModal').then(module => ({ default: module.UsageAnalyticsModal })));
const FileNav = lazy(() => import('./components/file-explorer/FileNav').then(module => ({ default: module.FileNav })));
const HistoryPanel = lazy(() => import('./components/claude-history/HistoryPanel').then(module => ({ default: module.HistoryPanel })));
const ConfigEditDialog = lazy(() => import('./components/profile-config/ConfigEditDialog').then(module => ({ default: module.ConfigEditDialog })));

const AppBackgroundSync = memo(() => {
  useTerminalTaskSummaries();
  useAgentTabStatusSync();
  useAgentSessionCreatedSync();
  useDesktopOpenSessionSync();
  useDesktopOpenTabsSync();
  return null;
});

/**
 * 启动恢复的单次初始化守卫：dev 与 prod 行为一致。
 * - 模块级 Promise 只创建一次，React StrictMode 的 mount → unmount → remount
 *   会共享同一次恢复，不会重复创建已恢复的终端；
 * - 失败时把 Promise 清空，允许下一次完整应用启动重试，不会永久卡在半完成标记。
 */
let restoreTabsPromise: Promise<void> | null = null;
function restoreTabsOnce(): Promise<void> {
  if (!restoreTabsPromise) {
    restoreTabsPromise = restoreTabs().catch((error) => {
      console.error('Startup tab restore failed:', error);
      restoreTabsPromise = null;
    });
  }
  return restoreTabsPromise;
}


import type { ExtraParamMode, Profile, TerminalSession } from './types';
import { PRESET_THEMES } from './types';

function App() {
  const setProfiles = useAppStore(s => s.setProfiles);
  const setProjects = useAppStore(s => s.setProjects);
  const addSession = useAppStore(s => s.addSession);
  const resolveStartingSession = useAppStore(s => s.resolveStartingSession);
  const setSessionDirectory = useAppStore(s => s.setSessionDirectory);
  const setCurrentDirectory = useAppStore(s => s.setCurrentDirectory);
  const configPanelVisible = useAppStore(s => s.configPanelVisible);
  const fileTreeVisible = useAppStore(s => s.fileTreeVisible);
  const historyPanelVisible = useAppStore(s => s.historyPanelVisible);
  const toggleConfigPanel = useAppStore(s => s.toggleConfigPanel);
  const toggleFileTree = useAppStore(s => s.toggleFileTree);
  const toggleHistoryPanel = useAppStore(s => s.toggleHistoryPanel);
  const historyPanelFocusToken = useAppStore(s => s.historyPanelFocusToken);
  const openSettingsDialog = useAppStore(s => s.openSettingsDialog);
  const usageCenterOpen = useAppStore(s => s.usageCenterOpen);
  const closeUsageCenter = useAppStore(s => s.closeUsageCenter);
  const settingsDialogOpen = useAppStore(s => s.settingsDialogOpen);
  const closeSettingsDialog = useAppStore(s => s.closeSettingsDialog);
  const profiles = useAppStore(s => s.profiles);
  const windowMode = useAppStore(s => s.windowMode);
  const cycleWindowMode = useAppStore(s => s.cycleWindowMode);
  const [showEditDialog, setShowEditDialog] = useState(false);
  const [editingProfile, setEditingProfile] = useState<Profile | null>(null);
  const [defaultGroupForNewProfile, setDefaultGroupForNewProfile] = useState<string | undefined>();
  const [enableTabNav, setEnableTabNav] = useState(true);
  const [experimentalProjectTasks, setExperimentalProjectTasks] = useState(() => getAppSettings().experimentalProjectTasks);
  const [showProjectConfigs, setShowProjectConfigs] = useState(() => getAppSettings().showProjectConfigs);
  const [panelSettingsReady, setPanelSettingsReady] = useState(false);
  const [workspaceLayoutMode, setWorkspaceLayoutMode] = useState(() => getAppSettings().workspaceLayoutMode);
  const [uiStyle, setUiStyle] = useState(() => getAppSettings().uiStyle);
  const isUnifiedLayout = workspaceLayoutMode === 'unified';
  const effectiveUiStyle = isUnifiedLayout ? 'default' : uiStyle;
  const [showStatusBar, setShowStatusBar] = useState(() => getAppSettings().showStatusBar);
  const [agentRightHistoryPinned, setAgentRightHistoryPinned] = useState(() => getAppSettings().agentRightHistoryPinned);
  const [sidebarPanel, setSidebarPanel] = useState<SidebarPanel | null>(() => getAppSettings().sidebarPanel);
  // 文件与历史面板首次可见才挂载，之后保留组件状态，隐藏时暂停目录读取与历史刷新。
  const [everOpened, setEverOpened] = useState({ files: false, history: false });
  const filePanelActive = !isUnifiedLayout && panelSettingsReady && windowMode !== 'panels-hidden'
    && (effectiveUiStyle === 'sidebar' ? sidebarPanel === 'files' : fileTreeVisible);
  const historyPanelActive = !isUnifiedLayout && panelSettingsReady && windowMode !== 'panels-hidden'
    && (effectiveUiStyle === 'sidebar' ? sidebarPanel === 'history' : historyPanelVisible);

  useEffect(() => {
    if (!filePanelActive && !historyPanelActive) return;
    setEverOpened(prev => {
      const files = prev.files || filePanelActive;
      const history = prev.history || historyPanelActive;
      return files === prev.files && history === prev.history ? prev : { files, history };
    });
  }, [filePanelActive, historyPanelActive]);

  const rightHistoryResizeInitRef = useRef(false);
  useEffect(() => {
    if (!rightHistoryResizeInitRef.current) {
      rightHistoryResizeInitRef.current = true;
      return;
    }
    notifyTerminalPanelResize();
  }, [agentRightHistoryPinned]);

  const handleToggleRightHistory = useCallback(() => {
    useAppStore.getState().toggleRightHistory();
  }, []);

  useEffect(() => {
    if (!panelSettingsReady) return;
    const settings = getAppSettings();
    if (settings.sidebarPanel !== sidebarPanel) saveAppSettings({ ...settings, sidebarPanel });
  }, [panelSettingsReady, sidebarPanel]);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(() => {
    const v = localStorage.getItem('appUpdate.lastCheckedAt');
    return v ? Number(v) : null;
  });
  // openHistoryPanel 请求打开右侧会话历史：正常已由 store 写入设置，
  // 这里在 focusToken 变化时兜底确保右侧面板处于展开状态（所有皮肤与布局一致）。
  const lastHistoryFocusTokenRef = useRef(historyPanelFocusToken);
  useEffect(() => {
    if (historyPanelFocusToken === lastHistoryFocusTokenRef.current) return;
    lastHistoryFocusTokenRef.current = historyPanelFocusToken;
    if (historyPanelFocusToken <= 0) return;
    const settings = getAppSettings();
    if (!settings.agentRightHistoryPinned) {
      saveAppSettings({ ...settings, agentRightHistoryPinned: true });
    }
    setAgentRightHistoryPinned(true);
  }, [historyPanelFocusToken]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      await waitForCriticalStartup();
      if (cancelled) return;
      // 远程 / 网页端错峰 2 秒检查更新，避免占满慢网连接槽位。
      if (isWebBackend()) {
        await new Promise<void>(resolve => {
          timer = setTimeout(resolve, 2_000);
        });
      }
      if (cancelled) return;
      try {
        const info = await checkAppUpdate();
        if (cancelled) return;
        const now = Date.now();
        setLastCheckedAt(now);
        if (!info) return;
        const dismissed = localStorage.getItem('appUpdate.dismissedVersion');
        if (info.version === dismissed) return;
        if (compareVersions(info.version, APP_VERSION) <= 0) return;
        setUpdateInfo(info);
      } catch {
        // 检查更新失败静默忽略。
      }
    })();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);

  // 预加载终端组件 chunk（xterm.js + addons），让 restoreTabs 时不需等待网络/IO
  useEffect(() => {
    void import('./components/terminal/TerminalInstance');
  }, []);

  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    void initializeClaudeNotificationActions()
      .then(cleanup => {
        if (cancelled) cleanup();
        else dispose = cleanup;
      })
      .catch(error => console.error('初始化桌面通知失败:', error));
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  // F11 键监听：切换窗口模式
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'F11') return;
      // 同一个 keydown 事件冒泡时会依次经过 document 和 window，两者上的监听器
      // 都会收到。若不去重，一次 F11 会触发两次 cycleWindowMode，导致切换失效。
      if ((e as any)._tbF11Handled) return;
      (e as any)._tbF11Handled = true;
      e.preventDefault();
      cycleWindowMode();
    };
    // 监听 window 和 document，确保全屏模式下也能响应
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [cycleWindowMode]);

  // 监听窗口 resize 事件，确保终端在全屏切换后能正确重绘
  useEffect(() => {
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let raf1 = 0;
    let raf2 = 0;

    const unlisten = listen('tauri://resize', () => {
      // 清除之前的定时器，避免重复触发
      if (resizeTimer) clearTimeout(resizeTimer);
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);

      // 使用双层 requestAnimationFrame + setTimeout 确保 CSS 网格布局已完成计算
      // 分屏模式下网格布局更复杂，需要更多时间稳定
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          resizeTimer = setTimeout(() => {
            resizeTimer = null;
            const { sessions, splitMode, splitSlots, windowMode, terminalLayoutVersion } = useAppStore.getState();
            const terminalIds = splitMode === 'off'
              ? sessions.filter(s => s.sessionType !== 'editor' && s.owner === clientTerminalOwner()).map(s => s.id)
              : splitSlots.map(s => s.sessionId).filter((s): s is string => s !== null);
            if (terminalIds.length > 0) {
              const detail: TerminalResizeDetail = {
                terminalIds,
                layoutVersion: terminalLayoutVersion,
                splitMode,
                windowMode,
                reason: 'window-resize',
              };
              window.dispatchEvent(new CustomEvent(TERMINAL_RESIZE_EVENT, { detail }));
            }
          }, 50); // 额外 50ms 延迟确保布局完全稳定
        });
      });
    });
    return () => {
      unlisten.then(fn => fn());
      if (resizeTimer) clearTimeout(resizeTimer);
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, []);

  // 应用列表选中样式：设置或主题变化时都重新计算内置配色。
  useEffect(() => {
    const apply = () => applyListSelectionStyle(getAppSettings());
    apply();
    window.addEventListener('app-settings-changed', apply);
    window.addEventListener('app-theme-changed', apply);
    return () => {
      window.removeEventListener('app-settings-changed', apply);
      window.removeEventListener('app-theme-changed', apply);
    };
  }, []);

  // 启动时预加载菜单数据，右键菜单挂载时只读取全局缓存。
  // 远程 / 网页端等核心界面数据就绪后再合并批量拉取，避免与首屏项目/页签争抢慢网连接。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await waitForCriticalStartup();
      if (cancelled) return;
      void prefetchSecondaryBatch();
      const {
        setAgentCliEnvironment,
        refreshClaudeLaunchTargets,
        refreshCodexLaunchTargets,
        refreshAntigravityAccounts,
      } = useAppStore.getState();
      void refreshClaudeLaunchTargets();
      void refreshCodexLaunchTargets();
      void refreshAntigravityAccounts();
      void getAgentCliEnvironment().then(environment => {
        if (!cancelled) setAgentCliEnvironment(environment);
      }).catch(() => {});
    })();

    const onChange = (event: Event) => {
      const environment = (event as CustomEvent<AgentCliEnvironment>).detail;
      if (environment) useAppStore.getState().setAgentCliEnvironment(environment);
    };
    window.addEventListener('agent-cli-status-changed', onChange);
    return () => {
      cancelled = true;
      window.removeEventListener('agent-cli-status-changed', onChange);
    };
  }, []);

  useEffect(() => {
    void (async () => {
      await migrateLocalStorageToBackend();
      // 远程 / 网页端一次性批量预取全部首屏数据，将十余轮串行往返合并为单次请求。
      void prefetchStartupBatch();

      const [
        [theme],
        ,
        rawExclusions,
        backend,
        profilesAndProjects,
      ] = await Promise.all([
        Promise.all([initTheme(), initAppSettings()]),
        initFileTreeNav(),
        readClientData('exclusion_patterns').catch(() => null),
        getBackendAppSettings().catch(() => null),
        Promise.all([getAllProfiles(), getProjects()]).catch((err) => {
          console.error('Failed to load profiles:', err);
          return null;
        }),
      ]);

      applyTheme(theme);
      // 先恢复布局再挂载面板，避免冷启动或工作区切换时短暂全部展开并触发历史扫描。
      const settings = getAppSettings();
      setWorkspaceLayoutMode(settings.workspaceLayoutMode);
      setUiStyle(settings.uiStyle);
      setShowStatusBar(settings.showStatusBar);
      setExperimentalProjectTasks(settings.experimentalProjectTasks);
      setShowProjectConfigs(settings.showProjectConfigs);
      setEnableTabNav(settings.enableTabNavigation);
      setSidebarPanel(settings.sidebarPanel === 'tabs'
        && (settings.workspaceLayoutMode === 'unified' || settings.experimentalProjectTasks || !settings.enableTabNavigation)
        ? 'config' : settings.sidebarPanel);
      useAppStore.setState({
        configPanelVisible: settings.configPanelAutoExpand,
        fileTreeVisible: settings.fileTreeAutoExpand,
        historyPanelVisible: settings.historyPanelAutoExpand,
      });
      setPanelSettingsReady(true);

      // 文件排除规则回读（审查 H-9）：持久化在 ClientData/exclusion_patterns，
      // 读取失败或无记录时保持默认规则。直接 setState，避免触发 action 里的写回。
      if (rawExclusions) {
        try {
          const parsed = JSON.parse(rawExclusions);
          // 空数组是用户明确清空规则的结果，必须原样恢复；只有「无记录」才保持默认。
          if (Array.isArray(parsed) && parsed.every(p => typeof p === 'string')) {
            useAppStore.setState({ exclusionPatterns: parsed });
          }
        } catch { /* 保持默认规则 */ }
      }

      // Sync backend settings (source of truth) into frontend cache
      if (backend) {
        const currentSettings = getAppSettings();
        const synced = {
          ...currentSettings,
          closeBehavior: backend.closeBehavior,
          launchWindowMode: backend.launchWindowMode,
          enableTabNavigation: backend.enableTabNavigation,
          singleInstance: backend.singleInstance,
          agentIdleRecycleEnabled: backend.agentIdleRecycleEnabled ?? currentSettings.agentIdleRecycleEnabled,
          agentIdleRecycleHours: backend.agentIdleRecycleHours ?? currentSettings.agentIdleRecycleHours,
        };
        // Agent 基础启动命令（后端为数据源；浏览器模式在 WebEntry 里经 /api/runtime 提前写入）
        const commands = backend.agentCommands ?? { claude: '', codex: '', antigravity: '' };
        useAppStore.getState().setAgentCommands({
          claude: commands.claude ?? '',
          codex: commands.codex ?? '',
          antigravity: commands.antigravity ?? '',
        });
        if (typeof backend.showTaskSummary === 'boolean') {
          useTaskSummaryStore.setState({ enabled: backend.showTaskSummary });
        }
        // 仅在后端权威值与前端缓存确有差异时才写回，避免每次远程启动多打一次写盘请求。
        const settingsChanged =
          synced.closeBehavior !== currentSettings.closeBehavior
          || synced.launchWindowMode !== currentSettings.launchWindowMode
          || synced.enableTabNavigation !== currentSettings.enableTabNavigation
          || synced.singleInstance !== currentSettings.singleInstance
          || synced.agentIdleRecycleEnabled !== currentSettings.agentIdleRecycleEnabled
          || synced.agentIdleRecycleHours !== currentSettings.agentIdleRecycleHours;
        if (settingsChanged) {
          saveAppSettings(synced);
        }
        setEnableTabNav(synced.enableTabNavigation);
      } else {
        setEnableTabNav(getAppSettings().enableTabNavigation);
      }

      if (profilesAndProjects) {
        setProfiles(profilesAndProjects[0]);
        setProjects(profilesAndProjects[1]);
      }

      // 首屏关键信息（主题、设置、项目与配置）已就绪，放行次要背景请求。
      markCriticalStartupReady();

      // dev（Vite 开发服务器）下不自动恢复：改代码重启频繁，恢复会连带拉起一堆
      // claude --resume 会话。设置项语义不变，发布版照旧按开关执行。
      const willRestoreTabs = getAppSettings().restoreTabsOnStartup && !import.meta.env.DEV;
      if (willRestoreTabs) {
        await restoreTabsOnce();
        await useAppStore.getState().restoreDraftTabs();
      } else {
        // 聊天标签不拉起任何进程；即使用户关闭了终端页签恢复，也保留上次打开的 AI 会话。
        await restoreAgentChatTabs();
      }
      // 恢复完成后补一次账：网页 / 远程端在 restoreTabs 内已对账，仅在未走 restoreTabs 或本机桌面时补调。
      if (!isWebBackend() || !willRestoreTabs) {
        await reconcileBackendSessions();
      }
      // 远端（网页 / 桌面远程工作区）本地页签恢复完成后，再补齐桌面端当前已打开的原生会话标签；
      // 放到恢复之后是为了不干扰 restoreNativeAgentTabs 对 web_saved_tabs 的恢复。
      if (isWebBackend()) await startDesktopOpenTabsSync();
    })().finally(() => {
      finishStartupBootstrapCache();
      markCriticalStartupReady();
      // 启动流程结束（成功或失败）后才允许 web-resync 走重启恢复，避免与初始恢复并发。
      markStartupRestoreComplete();
    });
  }, []);

  // 退出前保存 Claude Code 终端的 session ID（仅在设置开启时）
  const saveClaudeSessionsBeforeExit = useCallback(async () => {
    const settings = getAppSettings();
    if (!settings.autoResumeClaudeSession) return;

    const store = useAppStore.getState();
    const { sessions, profiles } = store;
    if (sessions.length === 0) return;

    // 先筛选出 Claude 终端
    const claudeTerminalIds: string[] = [];
    for (const session of sessions) {
      if (session.sessionType === 'editor') continue;
      const profile = profiles.find(p => p.id === session.profileId);
      const startupCommands = profile?.startupCommands || [];
      const extraParams = session.extraParams || '';
      const hookIdentified = store.terminalActivities[session.id]?.runtimeKind === 'claude';
      const configuredCommands = session.extraParamMode === 'independent'
        ? [extraParams]
        : [...startupCommands, extraParams];
      const configuredClaude = configuredCommands
        .some(command => /(^|[\s;&|])claude(?:\.(?:cmd|exe|ps1))?(?=$|\s)/i.test(command) || containsClaudeRef(command));
      const isClaudeTerminal = hookIdentified || configuredClaude;
      if (isClaudeTerminal) claudeTerminalIds.push(session.id);
    }

    // 一次性批量获取所有 Claude 终端的 session ID（单次进程快照）
    let claudeIds: Record<string, string> = {};
    if (claudeTerminalIds.length > 0) {
      try {
        claudeIds = await getClaudeSessionsForTerminals(claudeTerminalIds);
      } catch {}
    }

    if (Object.keys(claudeIds).length > 0) {
      useAppStore.setState(state => ({
        claudeSessionIds: { ...state.claudeSessionIds, ...claudeIds },
      }));
    }
    // 统一 Agent 绑定（含 Codex）一并落盘，容器重启后按 provider 拼恢复命令。
    try {
      const ids = sessions.filter(session => session.sessionType !== 'editor').map(session => session.id);
      const bindings = await getAgentSessionsForTerminals(ids);
      useAppStore.setState(state => {
        const agentSessionBindings = { ...state.agentSessionBindings };
        for (const [terminalId, record] of Object.entries(bindings)) {
          agentSessionBindings[terminalId] = {
            provider: record.provider,
            sessionId: record.sessionId,
            sessionFile: record.sessionFile,
            cwd: record.cwd,
          };
        }
        return { agentSessionBindings };
      });
    } catch {}
  }, []);

  const { closeConfirm, requestExit, confirmExit, cancelExit } = useExitConfirm(async () => {
    // 先保存 Claude 会话，然后等 300ms 防抖保存立即落盘（读取退出时刻的最新快照），
    // 最后才退出：不 await 的话未 settle 的 invoke 会随进程结束丢失最后一次变更。
    // 注意保存失败不能阻断退出——窗口关闭已被 preventDefault 拦截，一旦跳过 windowExitApp
    // 整个 TB 进程和所有常驻 CLI 子进程都会继续留在后台。
    try {
      await saveClaudeSessionsBeforeExit();
      await flushPendingSaveTabs();
    } catch (error) {
      console.error('Failed to flush sessions/tabs before exit:', error);
    }
    await flushPendingAppSettings().catch(() => {});
    await windowExitApp();
  });

  useEffect(() => {
    const handler = () => {
      const enabled = getAppSettings().enableTabNavigation;
      setEnableTabNav(enabled);
      // 切回纵向标签时同步激活侧栏的会话标签槽位，避免开关已开但面板未激活而看不到标签。
      if (enabled) setSidebarPanel('tabs');
    };
    window.addEventListener('tab-navigation-changed', handler);
    return () => window.removeEventListener('tab-navigation-changed', handler);
  }, []);

  // 关闭纵向会话标签后不再让 sidebarPanel 停留在 'tabs'（该槽位内已无 TabNav）。
  useEffect(() => {
    if (!enableTabNav) {
      setSidebarPanel(current => (current === 'tabs' ? 'config' : current));
    }
  }, [enableTabNav]);

  useEffect(() => {
    const handler = () => {
      const settings = getAppSettings();
      // 延迟到微任务更新 App 状态，避免与设置页批量更新交错；同时同步 enableTabNav，
      // 保证只派发 app-settings-changed 的调用方也不会让左侧 TabNav 与顶部 TerminalTabBar 状态分叉。
      queueMicrotask(() => {
        setEnableTabNav(settings.enableTabNavigation);
        setWorkspaceLayoutMode(settings.workspaceLayoutMode);
        setUiStyle(settings.uiStyle);
        setShowStatusBar(settings.showStatusBar);
        setExperimentalProjectTasks(settings.experimentalProjectTasks);
        setShowProjectConfigs(settings.showProjectConfigs);
        setAgentRightHistoryPinned(settings.agentRightHistoryPinned);
      });
    };
    window.addEventListener('app-settings-changed', handler);
    return () => window.removeEventListener('app-settings-changed', handler);
  }, []);

  // 侧栏模式下切换/隐藏导航面板只改本地 sidebarPanel，不经过 store toggle，
  // 终端区宽度随之变化但 TUI 下 ResizeObserver 不重排。这里 bump 布局版本，
  // 走与 F11/分屏同款的强制 fit 链路。首帧跳过，避免干扰初始布局。
  const sidebarLayoutMountedRef = useRef(false);
  useEffect(() => {
    if (!sidebarLayoutMountedRef.current) {
      sidebarLayoutMountedRef.current = true;
      return;
    }
    useAppStore.getState().bumpTerminalLayout();
  }, [sidebarPanel, effectiveUiStyle, workspaceLayoutMode]);

  useEffect(() => {
    if (isUnifiedLayout) {
      setSidebarPanel(current => (current === 'tabs' ? 'config' : current));
    }
  }, [isUnifiedLayout]);

  // 状态栏显隐会改变终端可用高度；TUI 下 ResizeObserver 不重排，走与 F11 同款强制 fit。
  const statusBarLayoutMountedRef = useRef(false);
  useEffect(() => {
    if (!statusBarLayoutMountedRef.current) {
      statusBarLayoutMountedRef.current = true;
      return;
    }
    useAppStore.getState().bumpTerminalLayout();
  }, [showStatusBar]);

  // 切换「项目与任务」实验开关：开启时若侧栏停在会话标签页则切到项目与任务，
  // 且保证面板可见；同时触发终端重新布局 fit。
  const projectTasksMountedRef = useRef(false);
  useEffect(() => {
    if (!panelSettingsReady) return;
    if (!projectTasksMountedRef.current) {
      projectTasksMountedRef.current = true;
      if (experimentalProjectTasks) {
        setSidebarPanel(current => (current === 'tabs' ? 'config' : current));
      }
      return;
    }
    if (experimentalProjectTasks) {
      setSidebarPanel(current => (current === 'tabs' ? 'config' : current));
      if (!useAppStore.getState().configPanelVisible) {
        useAppStore.setState({ configPanelVisible: true });
      }
    }
    useAppStore.getState().bumpTerminalLayout();
  }, [experimentalProjectTasks, panelSettingsReady]);

  // Listen for terminals created/closed via Web API to sync with desktop UI
  useEffect(() => {
    const unlistenCreated = listen<{ id: string; profileId: string; profileName: string; terminalType: string; owner: 'pc' | 'web'; groupId?: string; groupName?: string; group?: string; extraStartupParams?: string; extraStartupMode?: ExtraParamMode; activate?: boolean }>('terminal-created', (event) => {
      const { id, profileId, profileName, terminalType, owner, groupId, groupName = event.payload.group, extraStartupParams, extraStartupMode, activate } = event.payload;
      const store = useAppStore.getState();
      let resolvedGroupId = groupId || 'default';
      if (groupId && groupName) {
        const existingProjectGroup = store.groups.find((group) => group.id === groupId);
        const existingNamedGroup = store.groups.find((group) => group.name === groupName);
        resolvedGroupId = existingProjectGroup?.id || existingNamedGroup?.id || groupId;
        if (existingProjectGroup) {
          useAppStore.setState((state) => ({
            groups: state.groups.map((group) => group.id === groupId ? { ...group, name: groupName } : group),
          }));
        } else if (!existingNamedGroup) {
          useAppStore.setState((state) => ({
            groups: [...state.groups, { id: groupId, name: groupName, collapsed: false }],
          }));
        }
      }
      const profile = store.profiles.find((p) => p.id === profileId);
      const theme = PRESET_THEMES.find((t) => t.id === profile?.colorTheme) || PRESET_THEMES[0];
      const existingSession = useAppStore.getState().sessions.find((session) => session.id === id);
      if (existingSession) {
        store.updateSession(id, {
          profileName,
          owner,
          groupId: groupId ? resolvedGroupId : existingSession.groupId,
          groupName: groupName ?? existingSession.groupName,
          extraParams: extraStartupParams ?? existingSession.extraParams,
          extraParamMode: extraStartupMode ?? existingSession.extraParamMode,
          // 旧版后端对空白终端广播过空 terminalType（已存进页签快照），
          // 会话已存在时事件不会重建，这里有值就回填，让空值不再流传。
          ...(existingSession.terminalType
            ? {}
            : terminalType ? { terminalType: terminalType as TerminalSession['terminalType'] } : {}),
        });
        return;
      }
      // Web 端创建的终端不抢焦点（用户在看手机）；默认终端 handoff 会话
      // （activate=true）是用户刚发起的本地动作，建 tab 后立即激活。
      store.addSession({
        id,
        profileId,
        profileName,
        terminalType: terminalType as any,
        colorTheme: { background: theme.background, foreground: theme.foreground },
        tabColor: profile?.tabColor || null,
        groupId: resolvedGroupId,
        groupName,
        owner,
        extraParams: extraStartupParams,
        extraParamMode: extraStartupMode,
      }, !activate);
    });

    const unlistenClosed = listen<string>('terminal-closed', (event) => {
      useAppStore.getState().removeSession(event.payload);
    });
    // 会话目录变化（任一端 cd 后由后端广播）：写入本地 store，让文件导航与会话历史
    // 在浏览器端也能跟随其他端的目录，skipRemoteSync 防止再次上报形成回环。
    const unlistenDirectory = listen<{ terminalId: string; directory: string }>('session-directory-changed', (event) => {
      useAppStore.getState().setSessionDirectory(event.payload.terminalId, event.payload.directory, { skipRemoteSync: true });
    });
    const unlistenResync = isWebBackend()
      ? listen('web-resync', () => { scheduleBrowserResync(); })
      : Promise.resolve(() => {});
    // 事件连接（重新）建立只可能发生在页面加载或容器重启后：此时才允许按保存的页签恢复。
    const unlistenConnected = isWebBackend()
      ? listen('web-connected', () => { scheduleBrowserResync({ allowRestore: true }); })
      : Promise.resolve(() => {});

    // Listen for tray exit request to show confirmation dialog
    const unlistenTrayExit = listen('tray-exit-requested', () => {
      requestExit();
    });

    // 托盘不可用时 closeBehavior=tray 已降级为直接退出；给用户一次性的说明
    const unlistenTrayFallback = listen('tray-unavailable-exit', () => {
      import('./services/dialog').then(({ showAlert }) =>
        showAlert(
          '系统托盘不可用，「关闭时最小化到托盘」已临时失效。本次关闭将直接退出应用。',
          '托盘不可用',
        ),
      ).catch(() => {});
    });

    return () => {
      unlistenCreated.then((f) => f());
      unlistenClosed.then((f) => f());
      unlistenDirectory.then((f) => f());
      unlistenResync.then((f) => f());
      unlistenConnected.then((f) => f());
      unlistenTrayExit.then((f) => f());
      unlistenTrayFallback.then((f) => f());
    };
  }, []);

  useEffect(() => {
    if (isBrowserClient()) return;
    const unlisten = getCurrentWindow().onCloseRequested(async (event) => {
      const settings = getAppSettings();
      if (settings.closeBehavior === 'tray') return; // tray mode handled by Rust

      // 已确认过（confirmExit 已触发）则放行窗口关闭，否则拦截并弹确认框。
      if (!requestExit()) return;
      event.preventDefault();
    });
    return () => { unlisten.then(fn => fn()); };
  }, [requestExit]);

  const loadProfiles = useCallback(async () => {
    try {
      const [data, projectList] = await Promise.all([getAllProfiles(), getProjects()]);
      setProfiles(data);
      setProjects(projectList);
    } catch (err) {
      console.error('Failed to load profiles:', err);
    }
  }, [setProfiles, setProjects]);

  const handleStartTerminal = useCallback(async (profile: Profile, extraParams?: string, tabName?: string, extraParamMode?: ExtraParamMode) => {
    // 启动终端后焦点转到新会话：状态栏不再跟随「项目与命令」面板里的选中项。
    useAppStore.getState().setLastClickRegion('tab');
    if (profile.terminalType === 'mstsc') {
      try {
        await startMstsc(profile.id);
        await updateProfileLastUsed(profile.id);
        useAppStore.getState().updateProfile({ ...profile, lastUsedAt: new Date().toISOString() });
      } catch (err) {
        console.error('Failed to start mstsc:', err);
        import('./services/dialog').then(({ showAlert }) =>
          showAlert(String(err), '远程桌面启动失败'),
        ).catch(() => {});
      }
      return;
    }
    // Split mode: when the grid is full, placeSessionInSplitSlot will auto-replace the oldest slot.
    const resolvedTabName = tabName ?? profile.name;
    const theme = PRESET_THEMES.find(t => t.id === profile.colorTheme) || PRESET_THEMES[0];
    await launchTerminalSession({
      addSession,
      resolveStartingSession,
      errorLogPrefix: 'Failed to start terminal:',
      makeSession: (startingId) => ({
        id: startingId,
        profileId: profile.id,
        profileName: resolvedTabName,
        terminalType: profile.terminalType,
        colorTheme: { background: theme.background, foreground: theme.foreground },
        tabColor: profile.tabColor || null,
        groupId: 'default',
        owner: clientTerminalOwner(),
        extraParams,
        extraParamMode,
        starting: true,
      }),
      start: (rows, cols) => startTerminal(profile.id, extraParams, rows, cols, resolvedTabName, undefined, extraParamMode),
      onStarted: (terminalId) => {
        useAppStore.getState().updateProfile({ ...profile, lastUsedAt: new Date().toISOString() });
        void updateProfileLastUsed(profile.id).catch(err => console.error('Failed to update profile last used:', err));
        const path = effectiveProfilePath(profile, useAppStore.getState().projects);
        if (path) {
          setSessionDirectory(terminalId, path);
          setCurrentDirectory(path);
        }
      },
    });
  }, [addSession, resolveStartingSession, setSessionDirectory, setCurrentDirectory]);

  const handleEditProfile = useCallback((profile: Profile) => {
    setDefaultGroupForNewProfile(undefined);
    setEditingProfile(profile);
    setShowEditDialog(true);
  }, []);

  const handleCopyProfile = useCallback(async (profile: Profile) => {
    try {
      const newProfile = await createProfile(
        `${profile.name} (副本)`,
        profile.group,
        profile.terminalType as 'powershell' | 'pwsh' | 'cmd' | 'bash' | 'sh' | 'zsh' | 'mstsc'
      );
      await updateProfile({
        ...newProfile,
        startupPath: profile.startupPath,
        startupCommands: profile.startupCommands,
        environmentVariables: profile.environmentVariables,
        colorTheme: profile.colorTheme,
        windowSize: profile.windowSize,
        sshHost: profile.sshHost,
        sshPort: profile.sshPort,
        sshUser: profile.sshUser,
        sshAuthType: profile.sshAuthType,
        sshKeyPath: profile.sshKeyPath,
        sshPassword: profile.sshPassword,
        dockerContainerId: profile.dockerContainerId,
        dockerContainerName: profile.dockerContainerName,
        k8sNamespace: profile.k8sNamespace,
        k8sPodName: profile.k8sPodName,
        k8sContainerName: profile.k8sContainerName,
        mstscHost: profile.mstscHost,
        mstscPort: profile.mstscPort,
        mstscUser: profile.mstscUser,
        mstscPassword: profile.mstscPassword,
        mstscResolution: profile.mstscResolution,
      });
      await loadProfiles();
    } catch (err) {
      console.error('Failed to copy profile:', err);
    }
  }, [loadProfiles]);

  const handleSettings = useCallback(() => {
    openSettingsDialog();
  }, [openSettingsDialog]);

  const handleStartBlankTerminal = useCallback(async (terminalType: 'powershell' | 'pwsh' | 'cmd' | 'bash' | 'sh' | 'zsh') => {
    const store = useAppStore.getState();
    if (store.splitMode !== 'off' && !store.splitSlots.some(s => s.sessionId === null)) {
      store.showToast('分屏模式已满，请先关闭某个分屏或退出分屏', 'info');
      return;
    }
    const name = terminalType === 'powershell' ? 'PowerShell' : terminalType === 'pwsh' ? 'PowerShell 7' : terminalType === 'cmd' ? 'CMD' : terminalType;
    await launchTerminalSession({
      addSession,
      resolveStartingSession,
      errorLogPrefix: 'Failed to start blank terminal:',
      makeSession: (startingId) => ({
        id: startingId,
        profileId: '',
        profileName: name,
        terminalType,
        colorTheme: { background: '#1E1E1E', foreground: '#CCCCCC' },
        tabColor: null,
        groupId: 'default',
        owner: clientTerminalOwner(),
        starting: true,
      }),
      start: (rows, cols) => startBlankTerminal(terminalType, rows, cols, undefined, name),
    });
  }, [addSession, resolveStartingSession]);

  // 统一快捷键系统:注册应用内分发与全局快捷键;newTerminal 依赖 App 上下文,在此注册执行器
  useEffect(() => {
    registerHotkeyAction('newTerminal', () => { void handleStartBlankTerminal(defaultShellType()); });
    return initAppHotkeys();
  }, [handleStartBlankTerminal]);

  const handleStartTextEditor = useCallback(() => {
    useAppStore.getState().openDraftSession();
  }, []);

  const handleAddProfile = useCallback((defaultGroup?: string) => {
    setDefaultGroupForNewProfile(defaultGroup);
    setEditingProfile(null);
    setShowEditDialog(true);
  }, []);

  const handleDialogSave = useCallback(() => {
    setShowEditDialog(false);
    loadProfiles();
  }, [loadProfiles]);

  const handleDialogClose = useCallback(() => {
    setShowEditDialog(false);
  }, []);

  const handlePromoteToUpdate = useCallback((info: UpdateInfo) => {
    const dismissed = localStorage.getItem('appUpdate.dismissedVersion');
    if (info.version === dismissed) return;
    if (compareVersions(info.version, APP_VERSION) <= 0) return;
    setUpdateInfo(info);
  }, []);

  const handleSidebarPanel = useCallback((panel: SidebarPanel) => {
    if (panel === 'config' || panel === 'tabs') {
      useAppStore.getState().setLastClickRegion(panel === 'config' ? 'config' : 'tab');
    } else if (panel === 'history') {
      useAppStore.getState().setLastClickRegion('history');
    } else {
      useAppStore.getState().setLastClickRegion(null);
    }

    const store = useAppStore.getState();
    let toggledToOpen = false;
    if (panel === 'config' && !store.configPanelVisible) {
      store.toggleConfigPanel();
      toggledToOpen = true;
    } else if (panel === 'files' && !store.fileTreeVisible) {
      store.toggleFileTree();
      toggledToOpen = true;
    } else if (panel === 'history' && !store.historyPanelVisible) {
      store.toggleHistoryPanel();
      toggledToOpen = true;
    }

    setSidebarPanel(current => {
      if (toggledToOpen) return panel;
      if (current === panel) return null;
      return panel;
    });
  }, []);

  if (!panelSettingsReady) return <div className="app-container" aria-busy="true" />;

  return (
    <div className={`app-container ui-style-${effectiveUiStyle}${isUnifiedLayout ? ' layout-unified' : ' layout-classic'}${windowMode === 'panels-hidden' ? ' panels-hidden' : ''}`} tabIndex={0}>
      <AppBackgroundSync />
      <TitleBar
        uiStyle={effectiveUiStyle}
        experimentalProjectTasks={experimentalProjectTasks || isUnifiedLayout}
        unifiedWorkspaceMode={isUnifiedLayout}
        onSettings={handleSettings}
        configPanelVisible={configPanelVisible}
        fileTreeVisible={fileTreeVisible}
        historyPanelVisible={historyPanelVisible}
        onToggleConfigPanel={toggleConfigPanel}
        onToggleFileTree={toggleFileTree}
        onToggleHistoryPanel={toggleHistoryPanel}
        rightHistoryPinned={agentRightHistoryPinned}
        onToggleRightHistory={handleToggleRightHistory}
        updateInfo={updateInfo}
        onUpdateDismiss={() => setUpdateInfo(null)}
        onPromoteToUpdate={handlePromoteToUpdate}
        lastCheckedAt={lastCheckedAt}
        onUpdateLastChecked={setLastCheckedAt}
      />
      <div className="main-content">
        {!isUnifiedLayout && effectiveUiStyle === 'sidebar' && (
          <ActivityBar
            activePanel={sidebarPanel}
            tabNavigationEnabled={enableTabNav}
            experimentalProjectTasks={experimentalProjectTasks}
            onSelectPanel={handleSidebarPanel}
            onSettings={handleSettings}
          />
        )}
        <div className={`nav-panel-slot nav-panel-config${sidebarPanel === 'config' ? ' active' : ''}`}>
          {isUnifiedLayout ? (
            configPanelVisible && windowMode !== 'panels-hidden' && (
              <UnifiedWorkspaceNav
                isActive={true}
                onStartTerminal={handleStartTerminal}
                onEditProfile={handleEditProfile}
                onCopyProfile={handleCopyProfile}
                onAddProfile={handleAddProfile}
              />
            )
          ) : (
            <ConfigNav
              isActive={windowMode !== 'panels-hidden' && (uiStyle !== 'sidebar' || sidebarPanel === 'config')}
              isSidebarMode={uiStyle === 'sidebar'}
              experimentalProjectTasks={experimentalProjectTasks}
              showProjectConfigs={showProjectConfigs}
              onStartTerminal={handleStartTerminal}
              onStartBlankTerminal={handleStartBlankTerminal}
              onStartTextEditor={handleStartTextEditor}
              onEditProfile={handleEditProfile}
              onCopyProfile={handleCopyProfile}
              onAddProfile={handleAddProfile}
            />
          )}
        </div>
        {!isUnifiedLayout && (
          <>
            <div className={`nav-panel-slot nav-panel-files${sidebarPanel === 'files' ? ' active' : ''}`}>
              {(filePanelActive || everOpened.files) && (
                <Suspense fallback={null}>
                  <FileNav isSidebarMode={effectiveUiStyle === 'sidebar'} isActive={filePanelActive} />
                </Suspense>
              )}
            </div>
            <div className={`nav-panel-slot nav-panel-history${sidebarPanel === 'history' ? ' active' : ''}`}>
              {(historyPanelActive || everOpened.history) && (
                <Suspense fallback={null}>
                  <HistoryPanel
                    isSidebarMode={effectiveUiStyle === 'sidebar'}
                    isActive={historyPanelActive}
                  />
                </Suspense>
              )}
            </div>
          </>
        )}
        {!isUnifiedLayout && enableTabNav && !experimentalProjectTasks && (
          <div className={`nav-panel-slot nav-panel-tabs${sidebarPanel === 'tabs' ? ' active' : ''}`}>
            <TabNav
              isActive={windowMode !== 'panels-hidden' && (uiStyle !== 'sidebar' || sidebarPanel === 'tabs')}
              isSidebarMode={uiStyle === 'sidebar'}
              profiles={profiles}
              onStartTerminal={handleStartTerminal}
              onStartBlankTerminal={handleStartBlankTerminal}
              onStartTextEditor={handleStartTextEditor}
              onAddProfile={handleAddProfile}
            />
          </div>
        )}
        <TerminalPanel
          topBar={isUnifiedLayout && windowMode !== 'panels-hidden' ? (
            <WorkspaceRunBar
              onStartTerminal={handleStartTerminal}
              onAddProfile={handleAddProfile}
              rightHistoryPinned={agentRightHistoryPinned}
              onToggleRightHistory={handleToggleRightHistory}
            />
          ) : undefined}
        />
        <ContextInspectorHost />
      </div>
      <ParallelDeckShell onStartTerminal={handleStartTerminal} />
      {showStatusBar && windowMode !== 'panels-hidden' && <AppStatusBar />}
      <div className="cartoon-anime1-overlay" aria-hidden="true">
        <span className="cartoon-anime1-left" />
        <span className="cartoon-anime1-center" />
        <span className="cartoon-anime1-hero" />
      </div>
      {showEditDialog && (
        <Suspense fallback={null}>
          <ConfigEditDialog
            profile={editingProfile}
            onClose={handleDialogClose}
            onSave={handleDialogSave}
            defaultGroup={defaultGroupForNewProfile}
            profiles={profiles}
          />
        </Suspense>
      )}
      {settingsDialogOpen && (
        <Suspense fallback={<div className="settings-dialog-loading">加载设置…</div>}>
          <SettingsPage onClose={closeSettingsDialog} />
        </Suspense>
      )}
      {usageCenterOpen && (
        <Suspense fallback={null}>
          <UsageAnalyticsModal onClose={closeUsageCenter} />
        </Suspense>
      )}
      {closeConfirm && (
        <ConfirmDialog
          title="确认退出"
          message={`当前有 ${closeConfirm.sessionCount} 个终端正在运行，确定要退出吗？`}
          onClose={cancelExit}
          onConfirm={confirmExit}
          confirmText="退出"
        />
      )}
      <ClaudeDecisionDialog />
      <Toast />
      <GlobalDialogHost />
    </div>
  );
}

export default App;
