import { create } from "zustand";
import type { Profile, TerminalSession, TabGroup, RemoteFileEntry, ServerStats, TransferItem, SessionHistoryProvider, AgentSessionBinding } from "../types";
import { readClientData, writeClientData } from "../services/tauri";
import { serverPathsCaseInsensitive } from "../services/platform";
import { serializeRecentTabs } from "../utils/tabActivation";
import { createProfilesSlice } from "./slices/profilesSlice";
import { createFileTreeSlice } from "./slices/fileTreeSlice";
import { createSessionsSlice } from "./slices/sessionsSlice";
import { createTabsSlice } from "./slices/tabsSlice";
import { createTransfersSlice } from "./slices/transfersSlice";
import { createWindowSlice } from "./slices/windowSlice";
import { createClaudeLaunchSlice } from "./slices/claudeLaunchSlice";
import { createAgentChatSlice } from "./slices/agentChatSlice";
import type { AgentCliEnvironment, AntigravityAccountState, CodexProviderState, LlmLaunchTarget } from "../services/tauri";

interface SavedTab {
	pinned?: boolean;
	profileId: string;
	profileName: string;
	terminalType: string;
	colorTheme: { background: string; foreground: string };
	tabColor: string | null;
	groupId: string;
	groupName?: string;
	sessionType?: "terminal" | "editor";
	isDirty?: boolean;
	owner?: "pc" | "web";
	startupPath?: string;
	extraParams?: string;
	extraParamMode?: "append" | "independent";
	directory?: string;
	/** 后端终端 ID（editor 页签没有）。浏览器重启后用它回查持久化的 Claude 会话 ID。 */
	terminalId?: string;
	claudeSessionId?: string;
	/** 统一 Agent 会话绑定；旧快照只有 claudeSessionId 时在恢复时迁移。 */
	agentSession?: AgentSessionBinding;
	/** 用户手动重命名过：恢复后标签固定显示手动名称，不被任务摘要覆盖。 */
	manualTitle?: boolean;
}

export interface GitHistoryTab {
	repoRoot: string;
	branch: string;
}

/** 未提交变更页：与历史页同结构，但展示工作区文件列表与 diff。 */
export interface GitChangesTab extends GitHistoryTab {
	/** 打开未提交变更页时自动定位并展示 Git Diff 的仓库相对路径。 */
	initialFilePath?: string;
	/** 同仓库重复跳转不同文件时用于触发重新定位与刷新。 */
	selectSeq?: number;
}

export interface ClaudeReplayTab {
	provider?: SessionHistoryProvider;
	sessionId: string;
	title: string;
	projectDir?: string;
	/** 从全文检索命中跳入时，锚定到该条消息 */
	focusSeq?: number;
}

/** 会话式聊天的两种形态：原生会话（独立 CLI 进程）与终端接力（镜像终端里的 Agent）。 */
export type AgentTabShape = 'native' | 'relay';

export interface NativeAgentTab {
	pinned?: boolean;
	key: string;
	shape: 'native';
	sessionId: string;
	title: string;
	provider: 'claude' | 'codex' | 'antigravity';
	projectPath: string;
	model?: string | null;
	status?: string;
	openedAt: number;
	/** 最近一次任务状态变更时间（毫秒），用于项目按最近任务排序；旧数据缺省回退到 openedAt。 */
	lastActiveAt?: number;
}

export interface RelayAgentTab {
	key: string;
	shape: 'relay';
	terminalId: string;
	title: string;
	provider?: 'claude' | 'codex' | 'antigravity';
	openedAt: number;
}

export type AgentTab = NativeAgentTab | RelayAgentTab;

/** 持久化的原生会话标签：只存恢复所需的最小元数据，标题/状态在恢复时用服务端快照刷新。 */
export interface SavedNativeAgentTab {
	pinned?: boolean;
	key: string;
	sessionId: string;
	title: string;
	provider: 'claude' | 'codex' | 'antigravity';
	projectPath: string;
	model?: string | null;
	openedAt: number;
	lastActiveAt?: number;
}

export const nativeAgentTabKey = (sessionId: string) => `agent:${sessionId}`;
export const relayAgentTabKey = (terminalId: string) => `relay:${terminalId}`;

export { sessionReplayTabKey } from '../utils/sessionHistory';

export type WorkspaceSpecialTab = "git-history" | "git-changes" | "claude-replay" | "agent-chat" | "scheduled-tasks" | null;

export type TerminalRuntimeKind = "shell" | "claude" | "codex" | "antigravity";
export type TerminalActivityPhase = "idle" | "running" | "attention" | "completed" | "failed";

export interface TerminalActivityDetails {
	provider?: "claude" | "codex" | "antigravity";
	taskTitle?: string;
	summary?: string;
}

export interface TerminalActivityState {
	runtimeKind: TerminalRuntimeKind;
	/** 产生事件的 Agent；旧 Claude 事件没有 provider 时按 claude 处理。 */
	provider?: "claude" | "codex" | "antigravity";
	source: "legacy" | "hook";
	phase: TerminalActivityPhase;
	updatedAt: number;
	/** 最近一次任务开始/结束时间（毫秒）：忽略 PreToolUse 心跳，用于项目按最近任务稳定排序。 */
	lastTaskAt?: number;
	lastHookAt?: number;
	/** 最近一次 hook 事件的任务摘要（总览面板 / 指示灯 tooltip 用） */
	taskTitle?: string;
	summary?: string;
}

export function isTerminalWorking(activity: TerminalActivityState | undefined): boolean {
	return activity?.phase === "running";
}

export function saveTabsToStorage(sessions: TerminalSession[], activeSessionId: string | null): Promise<void> {
	try {
		const dirs = useAppStore.getState().sessionDirectories;
		const claudeIds = useAppStore.getState().claudeSessionIds;
		const bindings = useAppStore.getState().agentSessionBindings;
		// 启动中的临时会话没有后端 PTY，退出应用后不能恢复，也不能影响 activeIndex。
		const persistedSessions = sessions.filter((s) => !s.starting);
		const tabs: SavedTab[] = persistedSessions.map((s) => ({
			profileId: s.profileId,
			profileName: s.profileName,
			terminalType: s.terminalType,
			colorTheme: s.colorTheme,
			tabColor: s.tabColor,
			groupId: s.groupId,
			groupName: s.groupName,
			sessionType: s.sessionType,
			isDirty: s.sessionType === "editor" ? false : undefined,
			owner: s.owner,
			terminalId: s.sessionType === "editor" ? undefined : s.id,
			startupPath: s.startupPath,
			extraParams: s.extraParams,
			extraParamMode: s.extraParamMode,
			directory: dirs[s.id],
			claudeSessionId: claudeIds[s.id],
			agentSession: bindings[s.id],
			manualTitle: s.manualTitle,
			pinned: s.pinned,
		}));
		const resolvedActiveIndex = activeSessionId ? persistedSessions.findIndex((s) => s.id === activeSessionId) : -1;
		const activeIndex = resolvedActiveIndex >= 0 ? resolvedActiveIndex : 0;
		// 原生会话标签不依赖后端 PTY，刷新页面后按会话 ID 重新打开聊天页；
		// 终端接力标签跟着终端恢复，不单独持久化。
		const state = useAppStore.getState();
		const agentTabs: SavedNativeAgentTab[] = state.agentTabs
			.filter((tab): tab is NativeAgentTab => tab.shape === "native")
			.map(({ key, sessionId, title, provider, projectPath, model, openedAt, lastActiveAt, pinned }) => ({
				key, sessionId, title, provider, projectPath, model, openedAt, lastActiveAt, pinned,
			}));
		const agentViewActive = state.activeSpecialTab === "agent-chat" && state.activeAgentTabKey != null;
		const activeAgentTabKey = state.activeAgentTabKey && agentTabs.some(tab => tab.key === state.activeAgentTabKey)
			? state.activeAgentTabKey : null;
		const recentTabs = serializeRecentTabs(state.tabActivationHistory, persistedSessions, agentTabs);
		// 保存失败必须留痕：静默吞掉会让「重启后标签丢了」无从排查。
		// 返回 Promise 让退出流程可以 await，避免 invoke 未 settle 进程就退出。
		return writeClientData("saved_tabs", JSON.stringify({
			tabs, activeIndex, agentTabs, activeAgentTabKey, agentChatActive: agentViewActive, recentTabs,
		})).catch((error) => {
			console.error("Failed to save tabs:", error);
		});
	} catch (error) {
		console.error("Failed to serialize tabs:", error);
		return Promise.resolve();
	}
}

/**
 * 最低字段校验 + 默认值归一化。磁盘数据可能来自旧版本或手工编辑，
 * 畸形条目不能产生 NaN / undefined 渲染状态。
 */
function normalizeSavedTab(raw: unknown): SavedTab | null {
	if (typeof raw !== "object" || raw === null) return null;
	const tab = raw as Record<string, unknown>;
	const profileId = typeof tab.profileId === "string" ? tab.profileId : "";
	const profileName = typeof tab.profileName === "string" ? tab.profileName : "";
	const terminalType = typeof tab.terminalType === "string" ? tab.terminalType : "";
	const terminalId = typeof tab.terminalId === "string" && tab.terminalId ? tab.terminalId : undefined;
	// 快照至少要有一个可恢复的锚点（类型 / 配置 / 会话 ID / 名称）才算损坏。
	// 旧版后端曾把空白终端的 terminalType 广播成空串，这类条目带着 terminalId
	// 与名称，恢复路径会按本地默认 Shell 归一化，不能当损坏丢弃导致页签消失。
	if (!terminalType && !profileId && !terminalId && !profileName) return null;
	const colorTheme =
		typeof tab.colorTheme === "object" && tab.colorTheme !== null
			? (tab.colorTheme as { background?: unknown; foreground?: unknown })
			: {};
	return {
		profileId,
		profileName,
		terminalType,
		colorTheme: {
			background: typeof colorTheme.background === "string" ? colorTheme.background : "#1e1e1e",
			foreground: typeof colorTheme.foreground === "string" ? colorTheme.foreground : "#d4d4d4",
		},
		tabColor: typeof tab.tabColor === "string" ? tab.tabColor : null,
		groupId: typeof tab.groupId === "string" ? tab.groupId : "default",
		groupName: typeof tab.groupName === "string" ? tab.groupName : undefined,
		sessionType: tab.sessionType === "editor" || tab.sessionType === "terminal" ? tab.sessionType : undefined,
		isDirty: typeof tab.isDirty === "boolean" ? tab.isDirty : undefined,
		owner: tab.owner === "pc" || tab.owner === "web" ? tab.owner : undefined,
		startupPath: typeof tab.startupPath === "string" ? tab.startupPath : undefined,
		extraParams: typeof tab.extraParams === "string" ? tab.extraParams : undefined,
		extraParamMode: tab.extraParamMode === "independent" ? "independent" : tab.extraParamMode === "append" ? "append" : undefined,
		directory: typeof tab.directory === "string" ? tab.directory : undefined,
		terminalId,
		claudeSessionId: typeof tab.claudeSessionId === "string" ? tab.claudeSessionId : undefined,
		agentSession: (() => {
			const value = tab.agentSession;
			if (typeof value !== "object" || value === null) return undefined;
			const session = value as Record<string, unknown>;
			const provider = session.provider;
			const sessionId = session.sessionId;
			if ((provider !== "claude" && provider !== "codex" && provider !== "antigravity") || typeof sessionId !== "string" || !sessionId) return undefined;
			return {
				provider,
				sessionId,
				sessionFile: typeof session.sessionFile === "string" ? session.sessionFile : undefined,
				cwd: typeof session.cwd === "string" ? session.cwd : undefined,
			};
		})(),
		manualTitle: tab.manualTitle === true ? true : undefined,
		pinned: tab.pinned === true ? true : undefined,
	};
}

export async function loadSavedTabs(): Promise<{
	tabs: SavedTab[];
	activeIndex: number;
	agentTabs: SavedNativeAgentTab[];
	activeAgentTabKey: string | null;
	agentChatActive: boolean;
	recentTabs: string[];
}> {
	try {
		const raw = await readClientData("saved_tabs");
		if (raw) {
			const data = JSON.parse(raw);
			// 根值必须是对象；tabs 必须是数组；逐条校验归一化
			if (typeof data !== "object" || data === null || !Array.isArray(data.tabs)) {
				return { tabs: [], activeIndex: 0, agentTabs: [], activeAgentTabKey: null, agentChatActive: false, recentTabs: [] };
			}
			const tabs = data.tabs
				.map(normalizeSavedTab)
				.filter((tab: SavedTab | null): tab is SavedTab => tab !== null);
			// activeIndex 必须是有限整数并 clamp 到有效范围，畸形值（"x"、NaN、1e9）一律安全降级
			const rawActiveIndex = data.activeIndex;
			const activeIndex =
				typeof rawActiveIndex === "number" && Number.isFinite(rawActiveIndex) && Number.isInteger(rawActiveIndex)
					? Math.min(Math.max(rawActiveIndex, 0), Math.max(tabs.length - 1, 0))
					: 0;
			const agentTabs: SavedNativeAgentTab[] = (Array.isArray(data.agentTabs) ? data.agentTabs as unknown[] : [])
				.map(normalizeSavedAgentTab)
				.filter((tab): tab is SavedNativeAgentTab => tab !== null);
			const activeAgentTabKey = typeof data.activeAgentTabKey === "string"
				&& agentTabs.some(tab => tab.key === data.activeAgentTabKey)
				? data.activeAgentTabKey : null;
			const agentKeySet = new Set(agentTabs.map(tab => tab.key));
			const seenRecent = new Set<string>();
			const recentTabs: string[] = [];
			if (Array.isArray(data.recentTabs)) {
				for (const entry of data.recentTabs) {
					if (typeof entry !== "string" || seenRecent.has(entry)) continue;
					if (entry.startsWith("s:")) {
						const idx = Number(entry.slice(2));
						if (Number.isInteger(idx) && idx >= 0 && idx < tabs.length) {
							seenRecent.add(entry);
							recentTabs.push(entry);
						}
					} else if (entry.startsWith("a:")) {
						const agentKey = entry.slice(2);
						if (agentKeySet.has(agentKey)) {
							seenRecent.add(entry);
							recentTabs.push(entry);
						}
					}
				}
			}
			return { tabs, activeIndex, agentTabs, activeAgentTabKey, agentChatActive: data.agentChatActive === true && activeAgentTabKey != null, recentTabs };
		}
	} catch (error) {
		console.error("Failed to load saved tabs:", error);
	}
	return { tabs: [], activeIndex: 0, agentTabs: [], activeAgentTabKey: null, agentChatActive: false, recentTabs: [] };
}

/** 原生会话标签的持久化数据校验：会话 ID 是唯一恢复锚点，其余字段给安全默认值。 */
function normalizeSavedAgentTab(raw: unknown): SavedNativeAgentTab | null {
	if (typeof raw !== "object" || raw === null) return null;
	const tab = raw as Record<string, unknown>;
	const sessionId = typeof tab.sessionId === "string" ? tab.sessionId : "";
	if (!sessionId) return null;
	return {
		key: typeof tab.key === "string" && tab.key ? tab.key : nativeAgentTabKey(sessionId),
		sessionId,
		title: typeof tab.title === "string" && tab.title ? tab.title : "新对话",
		provider: tab.provider === "codex" ? "codex" : tab.provider === "antigravity" ? "antigravity" : "claude",
		projectPath: typeof tab.projectPath === "string" ? tab.projectPath : "",
		model: typeof tab.model === "string" ? tab.model : null,
		openedAt: typeof tab.openedAt === "number" && Number.isFinite(tab.openedAt) ? tab.openedAt : Date.now(),
		lastActiveAt: typeof tab.lastActiveAt === "number" && Number.isFinite(tab.lastActiveAt) ? tab.lastActiveAt : undefined,
		pinned: tab.pinned === true ? true : undefined,
	};
}

export async function initFileTreeNav() {
	try {
		const raw = await readClientData("file_nav");
		if (raw) {
			const data = JSON.parse(raw);
			if (Array.isArray(data?.backStack)) {
				useAppStore.setState({ navBackStack: data.backStack.filter((p: unknown) => typeof p === "string") });
			}
			if (Array.isArray(data?.forwardStack)) {
				useAppStore.setState({ navForwardStack: data.forwardStack.filter((p: unknown) => typeof p === "string") });
			}
			if (data?.sortBy === "name" || data?.sortBy === "size" || data?.sortBy === "modified") {
				useAppStore.setState({ fileSortBy: data.sortBy });
			}
			if (data?.sortDir === "asc" || data?.sortDir === "desc") {
				useAppStore.setState({ fileSortDir: data.sortDir });
			}
			if (Array.isArray(data?.roots)) {
				const rootKey = (path: string) => (serverPathsCaseInsensitive() ? path.toLowerCase() : path);
				const fileRoots = data.roots.filter((path: unknown): path is string => typeof path === "string" && path.trim().length > 0).filter((path: string, index: number, paths: string[]) => paths.findIndex((candidate) => rootKey(candidate) === rootKey(path)) === index);
				useAppStore.setState({ fileRoots });
			}
		}
	} catch {}
}

/** 待发送的图片：dataUrl 用于即时预览，data 是随消息提交的 base64 正文。 */
export interface AgentDraftImage {
	id: string;
	dataUrl: string;
	data: string;
	mediaType: string;
	name: string;
}

export interface AppState {
	// Profiles
	profiles: Profile[];
	projects: import("../types").Project[];
	setProjects: (projects: import("../types").Project[]) => void;
	selectedProfileId: string | null;
	setProfiles: (profiles: Profile[]) => void;
	addProfile: (profile: Profile) => void;
	updateProfile: (profile: Profile) => void;
	removeProfile: (id: string) => void;
	selectProfile: (id: string | null) => void;

	// UI State
	configPanelVisible: boolean;
	fileTreeVisible: boolean;
	historyPanelVisible: boolean;
	/** 最近一次显式指定的历史来源；openHistoryPanel 用它切到对应 Agent。 */
	historyPanelProvider: SessionHistoryProvider | null;
	/** 每次请求打开右侧检查器历史 Tab 自增，供宿主聚焦/兜底展开。 */
	historyPanelFocusToken: number;
	toggleConfigPanel: () => void;
	toggleFileTree: () => void;
	toggleHistoryPanel: () => void;
	/** 切换右侧上下文检查器（全皮肤、全布局通用，持久化 agentRightHistoryPinned）。 */
	toggleRightHistory: () => void;
	/** 收起右侧上下文检查器。 */
	closeRightHistory: () => void;
	/** 打开右侧上下文检查器并切到「历史」Tab，可指定要展示的 Agent 来源；所有皮肤通用。 */
	openHistoryPanel: (provider?: SessionHistoryProvider) => void;

	// Settings dialog and workspace special tabs
	settingsDialogOpen: boolean;
	// 打开设置时跳转到的分组（null 表示默认分组）；供右键菜单引导项使用
	settingsDialogSection: string | null;
	openSettingsDialog: (section?: string) => void;
	closeSettingsDialog: () => void;
	usageCenterOpen: boolean;
	openUsageCenter: () => void;
	closeUsageCenter: () => void;
	gitHistoryTab: GitHistoryTab | null;
	openGitHistoryTab: (tab: GitHistoryTab) => void;
	closeGitHistoryTab: () => void;
	gitChangesTab: GitChangesTab | null;
	openGitChangesTab: (tab: GitChangesTab) => void;
	closeGitChangesTab: () => void;
	claudeReplayTab: ClaudeReplayTab | null;
	claudeReplayTabs: ClaudeReplayTab[];
	openClaudeReplayTab: (tab: ClaudeReplayTab) => void;
	closeClaudeReplayTab: (sessionId?: string, provider?: SessionHistoryProvider) => void;
	activeSpecialTab: WorkspaceSpecialTab;
	setActiveSpecialTab: (tab: WorkspaceSpecialTab) => void;
	/** 定时任务独立工作区页面是否已打开：关闭后消失，切换终端时保留。不持久化。 */
	scheduledTasksTabOpen: boolean;
	openScheduledTasksPage: () => void;
	closeScheduledTasksPage: () => void;

	// 会话式聊天标签（原生会话 / 终端接力）
	agentTabs: AgentTab[];
	activeAgentTabKey: string | null;
	/** 服务端快照派生的委托谱系，保留未打开的中间层，供所有标签关闭入口使用。 */
	agentSessionParents: Record<string, string>;
	syncAgentSessionLineage: (sessions: readonly Pick<import("../services/tauri").AiSession, "id" | "delegatedFrom">[]) => void;
	/** 当前工作区内关闭的派生会话导航行；显式打开会话时清除，不影响后台任务。 */
	closedAgentSessionIds: Record<string, true>;
	openAgentTab: (tab: AgentTab) => void;
	/** 仅追加标签、不切换焦点：用于其他端新建会话时在后台补开标签。 */
	addAgentTab: (tab: AgentTab) => void;
	closeAgentTab: (key: string) => void;
	updateAgentTab: (key: string, patch: Partial<NativeAgentTab> & Partial<RelayAgentTab>) => void;
	setActiveAgentTab: (key: string) => void;
	/** 会话式聊天的输入草稿：按标签 key 保存。聊天页在切换标签时会被整页卸载
	 * （容器用 key 强制重挂载），草稿必须留在 store 里才不会丢。 */
	agentDrafts: Record<string, string>;
	agentDraftSelections: Record<string, import("../services/tauri").AgentSelection[]>;
	setAgentDraftSelections: (key: string, selections: import("../services/tauri").AgentSelection[]) => void;
	setAgentDraft: (key: string, text: string) => void;
	/** 输入框上方待发送的图片：与文本草稿同生命周期保存，切换标签不丢图。 */
	agentDraftImages: Record<string, AgentDraftImage[]>;
	setAgentDraftImages: (key: string, images: AgentDraftImage[]) => void;
	/** 新建会话后要给输入框补焦点的标签 key（一次性，消费即清空，不持久化）。
	 * 聊天页在标签切换时会被 key 强制重挂载，只有新建这一路径才该抢焦点。 */
	pendingAgentInputFocusKey: string | null;
	requestAgentInputFocus: (key: string) => void;
	/** 标记仍属于该标签时清空并返回 true：调用方据此决定是否聚焦。 */
	consumeAgentInputFocus: (key: string) => boolean;

	// File exclusion patterns
	exclusionPatterns: string[];
	setExclusionPatterns: (patterns: string[]) => void;

	// File tree navigation history (back/forward across directories)
	currentDirectory: string;
	setCurrentDirectory: (path: string) => void;
	navBackStack: string[];
	navForwardStack: string[];
	navigateWithHistory: (path: string) => void;
	navBack: () => string | null;
	navForward: () => string | null;

	// File tree sort preference
	fileSortBy: "name" | "size" | "modified";
	fileSortDir: "asc" | "desc";
	setFileSort: (by: "name" | "size" | "modified", dir: "asc" | "desc") => void;
	fileRoots: string[];
	addFileRoot: (path: string) => void;
	removeFileRoot: (path: string) => void;

	// Tab Groups & activation history (MRU, index 0 = most recently active)
	groups: TabGroup[];
	tabActivationHistory: string[];
	addGroup: (name: string, color?: string) => void;
	removeGroup: (id: string) => void;
	renameGroup: (id: string, name: string) => void;
	setGroupColor: (id: string, color: string) => void;
	toggleGroupCollapse: (id: string) => void;
	moveSessionToGroup: (sessionId: string, groupId: string) => void;

	// Terminal Sessions
	sessions: TerminalSession[];
	activeSessionId: string | null;
	_skipSaveTabs: boolean;
	addSession: (session: TerminalSession, keepActive?: boolean) => void;
	resolveStartingSession: (startingId: string, terminalId: string) => boolean;
	removeSession: (id: string) => void;
	removeSessions: (ids: readonly string[]) => void;
	setActiveSession: (id: string | null) => void;
	setSessions: (sessions: TerminalSession[]) => void;
	renameSession: (id: string, name: string) => void;
	updateSession: (id: string, updates: Partial<TerminalSession>) => void;
	ensureEditorGroup: () => void;
	openEditorSession: (filePath: string, sshRemotePath?: string, sshTerminalId?: string) => void;
	closeEditorSession: (id: string) => void;
	openDraftSession: () => Promise<void>;
	removeDraftFile: (draftPath: string) => Promise<void>;
	restoreDraftTabs: () => Promise<void>;
	sessionDirectories: Record<string, string>;
	setSessionDirectory: (sessionId: string, path: string, options?: { skipRemoteSync?: boolean }) => void;

	// Claude Code session IDs（旧组件兼容；由统一 Agent 绑定派生）
	claudeSessionIds: Record<string, string>;
	setClaudeSessionId: (sessionId: string, claudeSessionId: string) => void;
	// 统一 Agent 会话绑定
	agentSessionBindings: Record<string, AgentSessionBinding>;
	setAgentSessionBinding: (sessionId: string, binding: AgentSessionBinding) => void;

	// Unified terminal activity. Claude Hook becomes authoritative after first valid event.
	terminalActivities: Record<string, TerminalActivityState>;
	/** 任务完成后尚未查看的会话集合：key 为 `t:<sessionId>`（终端）或 `a:<tabKey>`（原生 AI 标签），仅驻留内存。 */
	unreadTasks: Record<string, true>;
	markTaskUnread: (key: string) => void;
	markTaskRead: (key: string) => void;
	terminalWebTakeovers: Record<string, boolean>;
	setTerminalWebTakeover: (sessionId: string, active: boolean) => void;
	setTerminalFallbackWorking: (sessionId: string, working: boolean) => void;
	applyClaudeHookActivity: (sessionId: string, phase: TerminalActivityPhase, updatedAt: number, details?: TerminalActivityDetails) => boolean;
	endClaudeHookSession: (sessionId: string, updatedAt: number) => boolean;
	expireClaudeHookActivity: (sessionId: string, expectedUpdatedAt: number) => void;
	handleTerminalInputActivity: (sessionId: string) => void;
	/** 手动清除 StopFailure 长红（回到会话在场·空闲） */
	clearClaudeFailure: (sessionId: string) => void;

	// Split Screen mode
	splitMode: "off" | "2x1" | "2x2";
	splitSlots: { sessionId: string | null; enteredAt: number }[];
	terminalLayoutVersion: number;
	splitTransitionUntil: number;
	cycleSplitMode: () => void;
	closeSplitPane: (slotIndex: number) => void;
	swapSplitSlots: (i: number, j: number) => void;
	placeSessionInSplitSlot: (sessionId: string) => void;

	// Window mode (F11 cycle)
	windowMode: "normal" | "panels-hidden";
	previousPanelState: { configPanelVisible: boolean; fileTreeVisible: boolean; historyPanelVisible: boolean; enableTabNavigation: boolean } | null;
	cycleWindowMode: () => void;
	// 主动 bump 布局版本，触发 TerminalPanel 派发 TERMINAL_RESIZE_EVENT 强制 fit。
	// 用于不经过 store toggle 的布局变更（如侧栏模式切换/隐藏导航面板）。
	bumpTerminalLayout: () => void;

	// Toast (transient notifications, e.g. "split grid full")
	toast: { id: number; message: string; type: "info" | "success" | "error" } | null;
	showToast: (message: string, type?: "info" | "success" | "error") => void;
	dismissToast: (id: number) => void;

	// Settings version (incremented when settings change, triggers re-render in subscribers)
	settingsVersion: number;
	incrementSettingsVersion: () => void;

	// Internal drag paths (from FileTree to terminal)
	dragPaths: string[] | null;
	setDragPaths: (paths: string[] | null) => void;

	// 拖拽中的 profile id（ConfigNav → TabNav 启动终端）
	dragProfileId: string | null;
	setDragProfileId: (id: string | null) => void;

	// Last click region for F2 routing / statusbar context (config / tab / history / terminal)
	lastClickRegion: "config" | "tab" | "history" | "terminal" | null;
	setLastClickRegion: (region: "config" | "tab" | "history" | "terminal" | null) => void;

	// Remote file cache (per session)
	remoteFileCache: Record<string, { files: RemoteFileEntry[]; currentPath: string }>;
	setRemoteFileCache: (terminalId: string, cache: { files: RemoteFileEntry[]; currentPath: string }) => void;
	clearRemoteFileCache: (terminalId: string) => void;

	// Remote clipboard
	remoteClipboard: { items: string[]; operation: "copy" | "move" } | null;
	setRemoteClipboard: (clipboard: { items: string[]; operation: "copy" | "move" } | null) => void;

	// Server stats
	serverStats: ServerStats | null;
	setServerStats: (stats: ServerStats | null) => void;

	// Transfer state
	transfers: TransferItem[];
	addTransfer: (item: TransferItem) => void;
	updateTransferProgress: (id: string, transferred: number, total: number, percent: number) => void;
	completeTransfer: (id: string) => void;
	failTransfer: (id: string, error: string) => void;
	removeTransfer: (id: string) => void;
	clearCompletedTransfers: (terminalId: string) => void;
	clearCompletedTransfersByProfile: (profileId: string) => void;

	// Agent 启动：启动时预加载，设置变更时刷新，右键打开时直接使用内存缓存。
	agentCliEnvironment: AgentCliEnvironment | null;
	setAgentCliEnvironment: (environment: AgentCliEnvironment) => void;
	/** Agent 管理的基础启动命令（空串 = 内置默认），供项目模型启动与历史恢复继承参数。 */
	agentCommands: { claude: string; codex: string; antigravity: string };
	setAgentCommands: (commands: { claude: string; codex: string; antigravity: string }) => void;
	codexProviderState: CodexProviderState | null;
	refreshCodexLaunchTargets: () => Promise<void>;
	setCodexProviderState: (state: CodexProviderState) => void;
	antigravityAccountState: AntigravityAccountState | null;
	antigravityModelsByProvider: Record<string, { id: string; label: string; effort: string }[]>;
	antigravityCatalogLoaded: boolean;
	refreshAntigravityAccounts: () => Promise<void>;
	refreshAntigravityModels: () => Promise<void>;
	setAntigravityAccountState: (state: AntigravityAccountState) => void;
	providerSettingsTab: "claude" | "codex" | "antigravity";
	setProviderSettingsTab: (tab: "claude" | "codex" | "antigravity") => void;
	claudeLaunchTargets: LlmLaunchTarget[];
	claudeLaunchTargetsLoaded: boolean;
	refreshClaudeLaunchTargets: () => Promise<void>;
	setClaudeLaunchTargets: (targets: LlmLaunchTarget[]) => void;
}

// 各 slice 只声明自己管辖的字段（Partial<AppState>），
// spread 组合后即为完整 AppState；断言仅用于恢复全量类型。
export const useAppStore = create<AppState>((set, get) => ({
	...createProfilesSlice(set),
	...createFileTreeSlice(set, get),
	...createSessionsSlice(set, get),
	...createTabsSlice(set),
	...createTransfersSlice(set),
	...createWindowSlice(set),
	...createClaudeLaunchSlice(set),
	...createAgentChatSlice(set, get),
}) as AppState);

// Listen for app-settings-changed events and increment version to trigger re-renders
if (!(window as any).__settingsListenerRegistered) {
	(window as any).__settingsListenerRegistered = true;
	window.addEventListener("app-settings-changed", () => {
		useAppStore.getState().incrementSettingsVersion();
	});
}
