import {
  claimWebSessionRestore,
  closeTerminal,
  getAgentSessionsForTerminals,
  getFileSize,
  listTerminals,
  releaseWebSessionRestore,
  startBlankTerminal,
  startTerminal,
  writeToTerminal,
  aiSessionList,
  type BackendTerminalInfo,
} from './tauri';
import { loadSavedTabs, useAppStore, type NativeAgentTab, type SavedNativeAgentTab } from '../stores/appStore';
import { flushPendingSaveTabs, flushPendingSaveTabsIfAny } from '../stores/slices/sessionsSlice';
import { getAppSettings, isAppSettingsInitialized } from '../utils/settings';
import { containsClaudeRef, isClaudeCommand } from '../utils/claudeLaunch';
import { buildCodexResumeCommand } from '../utils/codexLaunch';
import { buildAntigravityResumeCommand, isAntigravityCommand, resumedAntigravitySessionId } from '../utils/antigravityLaunch';
import { currentAntigravityCommand, currentCodexCommand } from '../utils/agentCommands';
import { showAlert } from './dialog';
import { PRESET_THEMES } from '../types';
import type { AgentSessionBinding, TerminalSession } from '../types';
import { isWebBackend, clientTerminalOwner, defaultShellType } from './platform';
import { stripAntigravityResumeArgs, stripCodexResumeArgs, stripResumeArgs } from '../utils/commandParams';
import {
  agentChatTabKey,
  appendBackgroundTab,
  getVisibleActiveTabKey,
  recordTabActivation,
  sessionTabKey,
} from '../utils/tabActivation';

const RESTORE_TERMINAL_CONCURRENCY = 2;

/** Estimate terminal rows/cols from the .terminal-content container size. */
function estimateTerminalSize(): { rows: number; cols: number } {
  const content = document.querySelector('.terminal-content');
  if (!content) return { rows: 0, cols: 0 };
  const w = content.clientWidth;
  const h = content.clientHeight;
  const availW = w - 20; // .xterm padding: 10px each side
  const availH = h - 20;
  const cols = Math.max(2, Math.floor(availW / 8.4));
  const rows = Math.max(1, Math.floor(availH / 17));
  return { rows, cols };
}

function isLocalShellTerminal(terminalType: string): boolean {
  return ['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh'].includes(terminalType);
}

function quoteCdDirectory(dir: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(dir) || dir.startsWith('\\\\')) {
    return `"${dir.replace(/["`$&|;<>^%!]/g, '')}"`;
  }
  return `'${dir.replace(/'/g, "'\\''")}'`;
}

function waitForNextFrame(): Promise<void> {
  return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

type SavedTab = Awaited<ReturnType<typeof loadSavedTabs>>['tabs'][number];

/** 恢复编辑器页签：文件仍存在则直接建会话，否则跳过。返回会话 id 或 undefined。 */
async function restoreEditorTab(tab: SavedTab): Promise<string | undefined> {
  const store = useAppStore.getState();
  // 浏览器刷新与容器重启恢复可能先后走到这里，已存在的 editor 会话直接复用。
  const existing = store.sessions.find(
    session => session.sessionType === 'editor' && session.profileId === tab.profileId,
  );
  if (existing) return existing.id;
  store.ensureEditorGroup();
  try {
    await getFileSize(tab.profileId);
    const session: TerminalSession = {
      id: crypto.randomUUID(),
      profileId: tab.profileId,
      profileName: tab.profileName,
      terminalType: 'editor',
      colorTheme: tab.colorTheme,
      tabColor: tab.tabColor,
      groupId: 'editor-group',
      sessionType: 'editor',
      isDirty: false,
      pinned: tab.pinned,
    };
    store.addSession(session, true);
    return session.id;
  } catch {
    // File no longer exists, skip this tab
    return undefined;
  }
}

/** 恢复终端页签：重建 PTY 并回填会话（含 --resume 参数与目录记录）。返回终端 id 或 undefined。 */
async function restoreTerminalTab(tab: SavedTab): Promise<string | undefined> {
  const store = useAppStore.getState();
  const { rows: estRows, cols: estCols } = estimateTerminalSize();
  const rawParams = tab.extraParams || '';
  // 旧数据可能把 --resume / --session / `resume` 直接存进 extraParams（例如从历史
  // 会话恢复出来的页签）。先剥除再按 provider 重建，避免重复叠加或拼坏原命令。
  const claudeStripped = stripResumeArgs(rawParams);
  const codexStripped = stripCodexResumeArgs(claudeStripped.params);
  const agySessionId = resumedAntigravitySessionId(rawParams);
  const agyStripped = stripAntigravityResumeArgs(codexStripped.params);
  const baseParams = tab.extraParamMode === 'independent'
    ? agyStripped.trim()
    : agyStripped.replace(/\s+/g, ' ').trim();
  const binding: AgentSessionBinding | undefined = tab.agentSession
    ?? (tab.claudeSessionId || claudeStripped.resumeId
      ? { provider: 'claude', sessionId: tab.claudeSessionId || claudeStripped.resumeId!, cwd: tab.directory }
      : codexStripped.sessionId
        ? { provider: 'codex', sessionId: codexStripped.sessionId, cwd: tab.directory }
        : agySessionId
          ? { provider: 'antigravity', sessionId: agySessionId, cwd: tab.directory }
          : undefined);
  const autoResume = binding ? getAppSettings().autoResumeClaudeSession : false;
  const profile = tab.profileId ? store.profiles.find(item => item.id === tab.profileId) : undefined;
  let launchParams = baseParams;
  let launchMode = tab.extraParamMode;
  let blankCommand: string | undefined;
  if (binding && autoResume) {
    if (binding.provider === 'claude') {
      const resumeParam = `--resume ${binding.sessionId}`;
      launchParams = launchParams ? `${launchParams} ${resumeParam}` : resumeParam;
    } else if (binding.provider === 'antigravity') {
      const profileAgy = profile?.startupCommands?.find(cmd => isAntigravityCommand(cmd));
      const baseCommand = (baseParams && isAntigravityCommand(baseParams))
        ? baseParams
        : (profileAgy || currentAntigravityCommand());
      const command = buildAntigravityResumeCommand(binding.sessionId, baseCommand);
      if (tab.profileId) {
        launchParams = command;
        launchMode = 'independent';
      } else {
        blankCommand = command;
      }
    } else {
      const command = buildCodexResumeCommand(binding.sessionId, profile?.startupCommands ?? (baseParams || currentCodexCommand()));
      if (tab.profileId) {
        launchParams = command;
        launchMode = 'independent';
      } else {
        blankCommand = command;
      }
    }
  }
  // 空白终端（项目右键启动等）的 extraParams 保存的是完整启动命令，恢复时重跑：
  // - 命令跑 claude（含模型引用标记）→ 连同 --resume 一起恢复会话
  // - 命令不含 claude 但记录了会话（当时手动敲的 claude）→ 只重跑原命令，
  //   追加 --resume 会把原命令拼坏
  // - 没保存命令（纯手动敲 claude 的空白终端）→ 直接 claude --resume
  if (!tab.profileId && !blankCommand) {
    const claudeResume = binding?.provider === 'claude' && autoResume;
    blankCommand = baseParams
      ? ((isClaudeCommand(baseParams) || containsClaudeRef(baseParams)) ? launchParams : baseParams)
      : (claudeResume ? `claude --resume ${binding!.sessionId}` : undefined);
  }
  // 旧版后端对空白终端广播空 terminalType，旧快照因此存了空串；恢复时回退
  // 本地默认 Shell，否则重建的会话仍无法命中右键菜单的本地 Shell 判定。
  // 本地 Shell 判定同样要用归一化后的类型：空串会让记录目录被误判为非本地
  // 终端而丢弃（startupPath 变 undefined，恢复后只能靠 writeToTerminal 补 cd）。
  const blankTerminalType = (tab.terminalType || defaultShellType()) as 'powershell' | 'pwsh' | 'cmd' | 'bash' | 'sh' | 'zsh';
  const startupPath = tab.directory && isLocalShellTerminal(blankTerminalType)
    ? tab.directory
    : undefined;
  const terminalId = tab.profileId
    ? await startTerminal(tab.profileId, launchParams, estRows, estCols, tab.profileName, startupPath, launchMode)
    : await startBlankTerminal(
      blankTerminalType,
      estRows,
      estCols,
      startupPath,
      tab.profileName,
      blankCommand,
      // 项目启动的空白终端依靠分组名归位；不传的话容器重启后会掉进“默认”。
      tab.groupName,
    );
  store.addSession({
    id: terminalId,
    profileId: tab.profileId,
    profileName: tab.profileName,
    terminalType: blankTerminalType as any,
    colorTheme: tab.colorTheme,
    tabColor: tab.tabColor,
    groupId: tab.groupId || 'default',
    groupName: tab.groupName,
    owner: clientTerminalOwner(),
    startupPath: tab.startupPath,
    extraParams: tab.profileId ? baseParams : tab.extraParams,
    extraParamMode: tab.extraParamMode,
    manualTitle: tab.manualTitle,
    pinned: tab.pinned,
  }, true);
  // 统一回填 Agent 会话绑定；旧 claudeSessionId 同步派生。
  if (binding) {
    store.setAgentSessionBinding(terminalId, binding);
  }
  // 恢复上次记录的目录：本地 shell 直接用启动 cwd，避免恢复时额外写入
  // 可见的 cd 命令与后端启动命令（powershell/claude）发生竞态。
  if (tab.directory) {
    store.setSessionDirectory(terminalId, tab.directory);
    if (!startupPath) {
      const sanitizedDir = tab.directory.replace(/[\r\n\0]/g, '');
      if (sanitizedDir) {
        writeToTerminal(terminalId, `cd ${quoteCdDirectory(sanitizedDir)}\r`).catch(() => {});
      }
    }
  }
  return terminalId;
}

/**
 * 后端 PTY 仍存活时直接接回原会话（不再新建进程）。
 *
 * 页面重载（切换本地 / 远程工作区、WebView reload）不会终止桌面端 Rust 进程，
 * 旧终端依旧在运行；此时若按快照重建 PTY，就会和存活会话并存出现「已打开的会话再次打开」。
 * 命中 terminalId 的页签复用原 id，并按后端真值回填目录与启动参数。
 */
function reattachLiveTerminalTab(tab: SavedTab, live: BackendTerminalInfo): string {
  const store = useAppStore.getState();
  const terminalId = tab.terminalId!;
  const existing = store.sessions.find(session => session.id === terminalId);
  if (existing) return existing.id;
  const terminalType = (tab.terminalType || live.terminalType || defaultShellType()) as TerminalSession['terminalType'];
  store.addSession({
    id: terminalId,
    profileId: tab.profileId || live.profileId,
    profileName: tab.profileName || live.profileName,
    terminalType,
    colorTheme: tab.colorTheme,
    tabColor: tab.tabColor,
    groupId: tab.groupId || 'default',
    groupName: tab.groupName || live.group || undefined,
    owner: live.owner,
    startupPath: tab.startupPath,
    extraParams: live.extraStartupParams ?? tab.extraParams,
    extraParamMode: live.extraStartupMode ?? tab.extraParamMode,
    manualTitle: tab.manualTitle,
    pinned: tab.pinned,
  }, true);
  // 后端目录可能已在远程工作区期间被 cd 过，优先采用；否则回落到快照目录。
  const directory = live.directory || tab.directory;
  if (directory) store.setSessionDirectory(terminalId, directory, { skipRemoteSync: true });
  const binding: AgentSessionBinding | undefined = tab.agentSession
    ?? (tab.claudeSessionId
      ? { provider: 'claude', sessionId: tab.claudeSessionId, cwd: directory }
      : undefined);
  if (binding) store.setAgentSessionBinding(terminalId, binding);
  return terminalId;
}

/** 将持久化的 recentTabs token 恢复为 store 的 tabActivationHistory，并保证当前激活页签位于最前。 */
function seedRestoredTabHistory(
  recentTabs: readonly string[],
  resolveSavedSessionId: (savedIndex: number) => string | undefined,
): void {
  const state = useAppStore.getState();
  const validSessionIds = new Set(state.sessions.map(session => session.id));
  const validAgentKeys = new Set((state.agentTabs ?? []).map(tab => tab.key));
  let history: string[] = [];
  for (const token of recentTabs) {
    if (token.startsWith('s:')) {
      const idx = Number(token.slice(2));
      const sessionId = Number.isInteger(idx) ? resolveSavedSessionId(idx) : undefined;
      if (sessionId && validSessionIds.has(sessionId)) {
        history = appendBackgroundTab(history, sessionTabKey(sessionId));
      }
    } else if (token.startsWith('a:')) {
      const agentKey = token.slice(2);
      if (validAgentKeys.has(agentKey)) {
        history = appendBackgroundTab(history, agentChatTabKey(agentKey));
      }
    }
  }
  const activeKey = getVisibleActiveTabKey(state);
  if (activeKey) {
    history = recordTabActivation(history, activeKey);
  }
  for (const session of state.sessions) {
    history = appendBackgroundTab(history, sessionTabKey(session.id));
  }
  for (const tab of state.agentTabs ?? []) {
    history = appendBackgroundTab(history, agentChatTabKey(tab.key));
  }
  useAppStore.setState({ tabActivationHistory: history });
}

interface RestoreSavedTabsOptions {
  /** 浏览器重启恢复：先移除后端已不存在的前端会话，避免新旧页签并存。 */
  dropStaleSessions?: boolean;
  /** 与入参 `tabs` 下标对齐的最近激活记录。 */
  recentTabs?: string[];
  /** 后端仍存活的终端：terminalId 命中时直接接回，不重复创建 PTY。 */
  liveTerminals?: BackendTerminalInfo[];
}

/**
 * 恢复页签集合：活动页签优先，其余并发池恢复，完成后统一落盘。
 * 返回成功恢复的会话 id；空数组表示一个都没恢复（调用方可据此回滚一次性恢复锁）。
 */
async function restoreSavedTabs(
  tabs: SavedTab[],
  activeIndex: number,
  options: RestoreSavedTabsOptions = {},
): Promise<string[]> {
  if (tabs.length === 0) return [];
  const restoredSessionIds: Array<string | undefined> = new Array(tabs.length);
  const liveById = new Map((options.liveTerminals ?? []).map(terminal => [terminal.id, terminal]));
  // 暂停逐次写入，恢复完后统一写一次
  useAppStore.setState({ _skipSaveTabs: true });
  try {
    if (options.dropStaleSessions) {
      // 容器重启后旧 PTY 已消失；先清掉前端残留，避免恢复期间新旧页签并存。
      // removeSessions 已遵守 _skipSaveTabs，不会把中间状态写盘。
      const staleIds = useAppStore.getState().sessions
        .filter(session => session.sessionType !== 'editor')
        .map(session => session.id);
      if (staleIds.length > 0) useAppStore.getState().removeSessions(staleIds);
    }
    const restoreTab = async (i: number) => {
      const tab = tabs[i];
      try {
        if (tab.sessionType === 'editor') {
          restoredSessionIds[i] = await restoreEditorTab(tab);
        } else {
          const live = tab.terminalId ? liveById.get(tab.terminalId) : undefined;
          restoredSessionIds[i] = live
            ? reattachLiveTerminalTab(tab, live)
            : await restoreTerminalTab(tab);
        }
        if (i === activeIndex || useAppStore.getState().activeSessionId === null) {
          const id = restoredSessionIds[i];
          if (id) useAppStore.getState().setActiveSession(id);
        }
      } catch (err) {
        console.error('Failed to restore tab:', tab.profileName, err);
        // 单页签失败不中断其余恢复（并发池隔离），但必须明确提示：
        // 引用展开失败（供应商被删）时用户需要知道去重新选择模型。
        useAppStore.getState().showToast(`恢复页签「${tab.profileName}」失败：${String(err)}`, 'error');
      }
    };

    // 优先恢复并展示上次活动标签，避免等待全部终端启动后才出现可操作界面。
    await restoreTab(activeIndex);

    const pendingIndexes = tabs
      .map((_, index) => index)
      .filter(index => index !== activeIndex);
    let nextPendingIndex = 0;
    const worker = async () => {
      while (nextPendingIndex < pendingIndexes.length) {
        const index = pendingIndexes[nextPendingIndex++];
        // 启动下一项前先让出一帧，并用 worker 上限控制重型组件的初始化峰值。
        await waitForNextFrame();
        await restoreTab(index);
      }
    };
    const workerCount = Math.min(RESTORE_TERMINAL_CONCURRENCY, pendingIndexes.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    // 并发完成顺序不稳定，恢复为保存时的标签顺序，同时保留恢复期间外部新建的会话。
    const restoredIdSet = new Set(restoredSessionIds.filter((id): id is string => id !== undefined));
    useAppStore.setState(state => {
      const sessionsById = new Map(state.sessions.map(session => [session.id, session]));
      const restoredSessions = restoredSessionIds
        .map(id => id ? sessionsById.get(id) : undefined)
        .filter((session): session is TerminalSession => session !== undefined);
      const otherSessions = state.sessions.filter(session => !restoredIdSet.has(session.id));
      return { sessions: [...restoredSessions, ...otherSessions] };
    });
    const store = useAppStore.getState();
    const restoredActiveId = restoredSessionIds[activeIndex]
      ?? restoredSessionIds.find((id): id is string => id !== undefined)
      ?? null;
    store.setActiveSession(restoredActiveId);
    seedRestoredTabHistory(options.recentTabs ?? [], index => restoredSessionIds[index]);
    useAppStore.setState({ _skipSaveTabs: false });
    void flushPendingSaveTabs();
  }
  return restoredSessionIds.filter((id): id is string => id !== undefined);
}

/**
 * 从服务端持久化登记表回填旧页签的 Agent 会话绑定。
 * 容器重启后旧 terminalId 已不存在，只能按 ID 回查（登记表由服务端后台任务维护）。
 */
async function backfillAgentSessionBindings(tabs: SavedTab[]): Promise<void> {
  const ids = [...new Set(tabs
    .filter(tab => tab.sessionType !== 'editor' && tab.terminalId && !tab.agentSession)
    .map(tab => tab.terminalId!))];
  if (ids.length === 0) return;
  try {
    const persisted = await getAgentSessionsForTerminals(ids);
    for (const tab of tabs) {
      if (tab.agentSession || !tab.terminalId) continue;
      const record = persisted[tab.terminalId];
      if (!record) continue;
      tab.agentSession = {
        provider: record.provider,
        sessionId: record.sessionId,
        sessionFile: record.sessionFile,
        cwd: record.cwd,
      };
      if (record.provider === 'claude') tab.claudeSessionId = record.sessionId;
    }
  } catch (error) {
    console.error('回查 Agent 会话绑定失败:', error);
  }
}

export type BrowserSessionRestoreOutcome = 'not-needed' | 'restored' | 'claimed-elsewhere' | 'failed';

let browserRestoreInFlight: Promise<BrowserSessionRestoreOutcome> | null = null;

/**
 * 浏览器端在「后端没有任何存活终端」时恢复上次页签（容器重启后的主路径）。
 * 服务端一次性租约保证多个浏览器同时打开时只有一份 PTY / 一份 claude --resume。
 */
export function ensureBrowserSessionsRestored(): Promise<BrowserSessionRestoreOutcome> {
  if (!browserRestoreInFlight) {
    browserRestoreInFlight = runBrowserSessionRestore()
      .finally(() => { browserRestoreInFlight = null; });
  }
  return browserRestoreInFlight;
}

async function runBrowserSessionRestore(): Promise<BrowserSessionRestoreOutcome> {
  if (!isWebBackend() || !isAppSettingsInitialized()) return 'not-needed';
  const settings = getAppSettings();
  // dev 下 Vite 重启频繁，自动拉起 claude --resume 会很吵；与启动恢复保持一致。
  if (!settings.restoreTabsOnStartup || import.meta.env.DEV) return 'not-needed';

  let live;
  try {
    live = await listTerminals();
  } catch (error) {
    console.error('列出后端终端失败:', error);
    return 'failed';
  }
  // 服务端仍存活：普通刷新只接回，不重复创建 PTY。
  if (live.length > 0) return 'not-needed';

  // 用户刚关闭会话时页签保存可能还在防抖窗口内。先落盘，避免恢复读到旧列表，
  // 把刚关掉的会话重新创建出来。
  await flushPendingSaveTabsIfAny();
  const { tabs, activeIndex, recentTabs } = await loadSavedTabs();
  // PC 端页签由桌面端负责恢复，浏览器不越权重建。
  const terminalTabs = tabs.filter(tab => tab.sessionType !== 'editor' && tab.owner !== 'pc');
  if (terminalTabs.length === 0) {
    // 没有可恢复的 Web 页签时，顺手清掉前端残留的失效会话，避免一直显示“正在重连”。
    await clearStaleBrowserSessions();
    return 'not-needed';
  }

  let claimed = false;
  try {
    claimed = await claimWebSessionRestore();
  } catch (error) {
    console.error('申请恢复锁失败:', error);
    return 'failed';
  }
  if (!claimed) return 'claimed-elsewhere';

  try {
    // 抢到锁后二次确认：另一个客户端可能刚恢复完成并释放租约。
    if ((await listTerminals()).length > 0) return 'not-needed';
    await backfillAgentSessionBindings(terminalTabs);
    const savedActiveTab = tabs[activeIndex];
    let activeTerminalIndex = savedActiveTab ? terminalTabs.indexOf(savedActiveTab) : -1;
    if (activeTerminalIndex < 0) activeTerminalIndex = 0;
    const mappedRecentTabs = recentTabs.flatMap((token) => {
      if (token.startsWith('s:')) {
        const origIdx = Number(token.slice(2));
        const origTab = Number.isInteger(origIdx) ? tabs[origIdx] : undefined;
        const mappedIdx = origTab ? terminalTabs.indexOf(origTab) : -1;
        return mappedIdx >= 0 ? [`s:${mappedIdx}`] : [];
      }
      return [token];
    });
    const restored = await restoreSavedTabs(terminalTabs, activeTerminalIndex, {
      dropStaleSessions: true,
      recentTabs: mappedRecentTabs,
    });
    if (restored.length === 0) {
      console.error('浏览器页签恢复失败：没有任何页签恢复成功');
      return 'failed';
    }
    return 'restored';
  } catch (error) {
    console.error('浏览器页签恢复失败:', error);
    return 'failed';
  } finally {
    // 成功或失败都释放；服务端租约另有 TTL 兜底，防止客户端断线后永久占用。
    await releaseWebSessionRestore().catch(() => {});
  }
}

/** 关闭恢复开关但页面跨容器重启时，清掉前端残留的失效页签。 */
async function clearStaleBrowserSessions(): Promise<void> {
  if (!isWebBackend()) return;
  const terminals = await listTerminals().catch(() => null);
  if (!terminals || terminals.length > 0) return;
  const stale = useAppStore.getState().sessions.filter(session => session.sessionType !== 'editor');
  if (stale.length > 0) {
    useAppStore.getState().removeSessions(stale.map(session => session.id));
  }
}

let resyncRunning = false;
let resyncPending = false;
let resyncPendingAllowRestore = false;
let startupRestoreComplete = false;

/** 启动流程（含初始恢复与对账）结束后才允许 web-resync 走重启恢复逻辑。 */
export function markStartupRestoreComplete(): void {
  startupRestoreComplete = true;
}

interface BrowserResyncOptions {
  /**
   * 是否允许「后端无存活终端 → 按保存的页签重建」。
   * 只有事件连接（重新）建立时才允许：这可能是容器重启，旧 PTY 已消失。
   * 终端增删也会触发 web-resync，此时若允许恢复，用户关闭最后一个会话后会被立刻重建。
   */
  allowRestore?: boolean;
}

/**
 * web-resync 在 socket 打开、终端增删和事件丢包时都会触发，可能连续多次到达。
 * 串行合并处理：运行期间重复到达的触发合并为至多一次后续执行（保留 allowRestore），
 * 避免慢速网络下 `web-connected` + `web-resync` 连续跑两轮完整对账。
 */
export function scheduleBrowserResync(options: BrowserResyncOptions = {}): void {
  if (!isWebBackend() || !startupRestoreComplete) return;
  resyncPending = true;
  if (options.allowRestore) resyncPendingAllowRestore = true;
  if (resyncRunning) return;
  resyncRunning = true;
  void (async () => {
    try {
      while (resyncPending) {
        const allowRestore = resyncPendingAllowRestore;
        resyncPending = false;
        resyncPendingAllowRestore = false;
        const settings = getAppSettings();
        if (settings.restoreTabsOnStartup && !import.meta.env.DEV) {
          if (allowRestore) await ensureBrowserSessionsRestored();
        } else {
          await clearStaleBrowserSessions();
        }
        await reconcileBackendSessions();
      }
    } catch (error) {
      console.error('网页会话重同步失败:', error);
    } finally {
      resyncRunning = false;
      if (resyncPending) scheduleBrowserResync();
    }
  })();
}

/**
 * 恢复原生会话标签：刷新页面或重启后按会话 ID 重新打开聊天页。
 * 用服务端快照刷新标题/状态，并剔除已被删除的会话；服务端不可达时按保存值恢复。
 */
async function restoreNativeAgentTabs(saved: SavedNativeAgentTab[], activeKey: string | null): Promise<void> {
  if (saved.length === 0) return;
  // 已有运行中的聊天标签（例如 web-resync 重入）时不再覆盖。
  if (useAppStore.getState().agentTabs.some(tab => tab.shape === 'native')) return;
  const live = await aiSessionList().catch(() => null);
  if (live) useAppStore.getState().syncAgentSessionLineage(live);
  const restored: NativeAgentTab[] = (live
    ? saved.filter(tab => live.some(session => session.id === tab.sessionId))
    : saved
  ).map(tab => {
    const fresh = live?.find(session => session.id === tab.sessionId);
    return {
      ...tab,
      shape: 'native',
      title: fresh?.title || tab.title,
      provider: fresh ? (fresh.provider === 'codex' ? 'codex' : fresh.provider === 'antigravity' ? 'antigravity' : 'claude') : tab.provider,
      projectPath: fresh?.projectPath || tab.projectPath,
      model: fresh?.model ?? tab.model,
      status: fresh?.status,
      lastActiveAt: fresh?.updatedAt || tab.lastActiveAt || tab.openedAt,
    };
  });
  if (restored.length === 0) return;
  useAppStore.setState({
    agentTabs: restored,
    activeAgentTabKey: activeKey && restored.some(tab => tab.key === activeKey) ? activeKey : null,
  });
}

/** 只恢复原生会话标签（不涉及终端 PTY），用于关闭「启动恢复页签」时仍保留聊天页签。 */
export async function restoreAgentChatTabs(): Promise<void> {
  const { agentTabs, activeAgentTabKey, agentChatActive, recentTabs } = await loadSavedTabs();
  await restoreNativeAgentTabs(agentTabs, activeAgentTabKey);
  seedRestoredTabHistory(recentTabs, () => undefined);
  if (agentChatActive && activeAgentTabKey) {
    const store = useAppStore.getState();
    if (store.agentTabs.some(tab => tab.key === activeAgentTabKey)) store.setActiveAgentTab(activeAgentTabKey);
  }
}

/** 恢复上次保存的页签：活动页签优先，其余并发池恢复，完成后统一落盘。 */
export async function restoreTabs() {
  const { tabs, activeIndex, agentTabs: savedAgentTabs, activeAgentTabKey, agentChatActive, recentTabs } = await loadSavedTabs();
  // 先恢复聊天标签：终端恢复流程结尾会落盘，若此时 agentTabs 还是空，会把保存的聊天标签覆盖掉。
  await restoreNativeAgentTabs(savedAgentTabs, activeAgentTabKey);
  if (isWebBackend()) {
    // 每次页面加载都恢复 editor 页签（幂等），并行校验文件存在性，避免多文件串行等待；
    // 终端页签只在服务端重启后重建。
    const editorTabs = tabs.filter(tab => tab.sessionType === 'editor');
    if (editorTabs.length > 0) {
      await Promise.all(editorTabs.map(tab => restoreEditorTab(tab)));
    }
    const browserOutcome = await ensureBrowserSessionsRestored();
    await reconcileBackendSessions();
    if (browserOutcome !== 'restored') {
      seedRestoredTabHistory(recentTabs, (savedIdx) => {
        const savedTab = tabs[savedIdx];
        if (!savedTab) return undefined;
        const sessions = useAppStore.getState().sessions;
        if (savedTab.sessionType === 'editor') {
          return sessions.find(s => s.sessionType === 'editor' && s.profileId === savedTab.profileId)?.id;
        }
        return savedTab.terminalId && sessions.some(s => s.id === savedTab.terminalId)
          ? savedTab.terminalId
          : undefined;
      });
    }
  } else if (tabs.length === 0) {
    seedRestoredTabHistory(recentTabs, () => undefined);
  } else {
    // 桌面端进程在页面重载（切换工作区、WebView reload）后仍然存活：
    // 先取一次后端存活终端，命中 terminalId 的页签直接接回，避免重复创建 PTY。
    // 真正冷启动时列表为空，仍按快照恢复。
    const liveTerminals = await listTerminals().catch((): BackendTerminalInfo[] => []);
    await restoreSavedTabs(tabs, activeIndex, { recentTabs, liveTerminals });
  }
  // 终端恢复会把 activeSpecialTab 归零；保存时正在看原生会话则最后切回去并落盘。
  if (agentChatActive && activeAgentTabKey) {
    const store = useAppStore.getState();
    if (store.agentTabs.some(tab => tab.key === activeAgentTabKey)) {
      store.setActiveAgentTab(activeAgentTabKey);
      void flushPendingSaveTabs();
    }
  }
}

/**
 * 与后端存活会话对账，补建前端缺失的页签。
 *
 * 桌面端建页签只由 `terminal-created` 事件驱动，而默认终端 handoff 会话往往建得更早：
 * COM 类在 setup 里注册，OpenConsole 的激活调用（约 rust+340ms）可以早于 WebView
 * 加载完成（约 rust+415ms）。事件发进还没有监听器的窗口就被丢弃，双击的 bat 于是
 * 在一间看不见的会话里跑完。启动流程末尾按后端真实存活列表补一次账。
 */
export async function reconcileBackendSessions() {
  let terminals;
  try {
    terminals = await listTerminals();
  } catch (error) {
    console.error('Failed to list backend terminals:', error);
    return;
  }
  // 浏览器端只有拿到非空列表才能判断“哪些会话已失效”。容器重启窗口里后端可能
  // 暂时为 0，此时按空列表清空会触发保存，把 web_saved_tabs 覆盖成空文件，
  // 必须等恢复流程先跑完。
  if (isWebBackend() && terminals.length > 0) {
    const ids = new Set(terminals.map(terminal => terminal.id));
    useAppStore.getState().removeSessions(useAppStore.getState().sessions
      .filter(session => session.sessionType !== 'editor' && !session.starting && !ids.has(session.id)).map(session => session.id));
  }
  for (const terminal of terminals) {
    const store = useAppStore.getState();
    // 占位会话还没回填成真实 terminalId，此时补建会和它撞成两个页签。
    if (store.sessions.some(session => session.starting)) return;
    const existingSession = store.sessions.find(session => session.id === terminal.id);
    if (existingSession) {
      store.updateSession(terminal.id, {
        profileName: terminal.profileName,
        owner: terminal.owner,
        groupName: existingSession.groupName || terminal.group || undefined,
        extraParams: terminal.extraStartupParams ?? existingSession.extraParams,
        extraParamMode: terminal.extraStartupMode ?? existingSession.extraParamMode,
        // 旧快照可能存了空 terminalType（旧版后端广播空串），对账时按后端真值回填。
        ...(existingSession.terminalType
          ? {}
          : terminal.terminalType ? { terminalType: terminal.terminalType as TerminalSession['terminalType'] } : {}),
      });
      // 后端目录是权威值（任一端 cd 都会上报）：对账时回填，浏览器端刷新/断线
      // 重连后文件导航与会话历史才能立刻跟随其他端已 cd 过的目录。
      if (terminal.directory && store.sessionDirectories[terminal.id] !== terminal.directory) {
        store.setSessionDirectory(terminal.id, terminal.directory, { skipRemoteSync: true });
      }
      continue;
    }
    const profile = store.profiles.find(item => item.id === terminal.profileId);
    const theme = PRESET_THEMES.find(item => item.id === profile?.colorTheme) || PRESET_THEMES[0];
    // 无活动页签时必须把补建的页签选上，否则用户看到的还是空窗口（与 handoff
    // 事件路径 activate=true 的语义一致）；已有活动页签则不抢焦点。
    const keepActive = store.activeSessionId !== null;
    store.addSession({
      id: terminal.id,
      profileId: terminal.profileId,
      profileName: terminal.profileName,
      terminalType: terminal.terminalType as TerminalSession['terminalType'],
      colorTheme: { background: theme.background, foreground: theme.foreground },
      tabColor: profile?.tabColor || null,
      groupId: 'default',
      groupName: terminal.group || undefined,
      owner: terminal.owner,
      extraParams: terminal.extraStartupParams,
      extraParamMode: terminal.extraStartupMode,
    }, keepActive);
    if (terminal.directory) {
      useAppStore.getState().setSessionDirectory(terminal.id, terminal.directory, { skipRemoteSync: true });
    }
  }
}

export interface LaunchTerminalSessionOptions {
  addSession: (session: TerminalSession, keepActive?: boolean) => void;
  resolveStartingSession: (startingId: string, terminalId: string) => boolean;
  /** 构造占位会话（starting: true 由本函数补齐）。 */
  makeSession: (startingId: string) => TerminalSession;
  /** 启动后端 PTY，返回 terminalId。 */
  start: (rows: number, cols: number) => Promise<string>;
  /** 启动成功后的收尾（记录最后使用、同步目录等）。 */
  onStarted?: (terminalId: string) => void;
  /** 失败日志前缀（区分「启动终端」/「启动空白终端」）。 */
  errorLogPrefix: string;
}

/**
 * 终端启动公共流程：占位会话 → 分屏落位 → 启动 PTY → 解析回填，
 * 失败时清理占位并弹窗。handleStartTerminal / handleStartBlankTerminal 共用。
 */
export async function launchTerminalSession(opts: LaunchTerminalSessionOptions): Promise<void> {
  let startingId: string | null = null;
  try {
    const { rows, cols } = estimateTerminalSize();
    startingId = crypto.randomUUID();
    opts.addSession({ ...opts.makeSession(startingId), id: startingId, starting: true });
    const pendingStore = useAppStore.getState();
    if (pendingStore.splitMode !== 'off') pendingStore.placeSessionInSplitSlot(startingId);

    const terminalId = await opts.start(rows, cols);
    if (!opts.resolveStartingSession(startingId, terminalId)) {
      void closeTerminal(terminalId).catch(() => {});
      return;
    }
    opts.onStarted?.(terminalId);
  } catch (err) {
    console.error(opts.errorLogPrefix, err);
    const startingSessionVisible = startingId !== null
      && useAppStore.getState().sessions.some(session => session.id === startingId);
    if (startingId) useAppStore.getState().removeSession(startingId);
    if (startingSessionVisible) void showAlert('启动终端失败: ' + String(err), '启动失败');
  }
}
