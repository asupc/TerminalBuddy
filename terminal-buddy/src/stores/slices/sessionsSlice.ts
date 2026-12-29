import { effectiveProfilePath } from '../../utils/projectPath';
import { clientTerminalOwner } from '../../services/platform';
import type { StoreApi } from "zustand";
import type { AppState, TerminalActivityPhase } from "../appStore";
import { saveTabsToStorage, useAppStore } from "../appStore";
import type { TabGroup, TerminalSession } from "../../types";
import { deletePath, ensureDir, getDataPath, readClientData, reportSessionDirectory, updateTerminalDisplayName, writeClientData, writeFileContent } from "../../services/tauri";
import { TERMINAL_SPLIT_TRANSITION_GUARD_MS } from "../../utils/terminalResizeEvent";
import {
	appendBackgroundTab,
	recordTabActivation,
	replaceTabHistoryKey,
	resolveCloseTabState,
	sessionTabKey,
} from "../../utils/tabActivation";

/** 从内存未读集合移除单个 key；不存在时返回原引用，避免多余渲染。 */
export function omitUnreadTask(unreadTasks: Record<string, true>, key: string): Record<string, true> {
	if (!unreadTasks[key]) return unreadTasks;
	const next = { ...unreadTasks };
	delete next[key];
	return next;
}

let _saveTabsTimer: ReturnType<typeof setTimeout> | null = null;
/** 进行中的写入 promise：flush 时 await 它，保证退出前最后一次保存真正落盘。 */
let _saveTabsInFlight: Promise<void> = Promise.resolve();

export function debouncedSaveTabs() {
	if (_saveTabsTimer) clearTimeout(_saveTabsTimer);
	_saveTabsTimer = setTimeout(() => {
		_saveTabsTimer = null;
		flushPendingSaveTabs();
	}, 300);
}

/**
 * 取消未触发的定时保存并立刻用**当前 store 快照**落盘。
 * 退出路径必须 await 本函数：闭包里的旧 sessions 会漏掉最后一次变更。
 */
export function flushPendingSaveTabs(): Promise<void> {
	if (_saveTabsTimer) {
		clearTimeout(_saveTabsTimer);
		_saveTabsTimer = null;
	}
	const { sessions, activeSessionId } = useAppStore.getState();
	_saveTabsInFlight = _saveTabsInFlight
		.catch(() => {})
		.then(() => saveTabsToStorage(sessions, activeSessionId))
		.catch(err => {
			console.error('Failed to save tabs:', err);
		});
	return _saveTabsInFlight;
}

/**
 * 仅在存在待写入变更时落盘。
 * 启动恢复前不能无条件调用 `flushPendingSaveTabs()`：新页面 store 还是空的，
 * 无条件写会把还留在磁盘上的旧页签覆盖成空文件。
 */
export function flushPendingSaveTabsIfAny(): Promise<void> {
	if (_saveTabsTimer) return flushPendingSaveTabs();
	return _saveTabsInFlight;
}

// --- Draft management ---

export interface DraftEntry {
	filePath: string;
	createdAt: number;
}

async function loadDraftIndex(): Promise<DraftEntry[]> {
	try {
		const raw = await readClientData("drafts_index");
		if (raw) {
			const data = JSON.parse(raw);
			return Array.isArray(data) ? data : [];
		}
	} catch {}
	return [];
}

async function saveDraftIndex(drafts: DraftEntry[]): Promise<void> {
	await writeClientData("drafts_index", JSON.stringify(drafts));
}

async function ensureDraftsDir(): Promise<string> {
	const dataPath = await getDataPath();
	const draftsDir = dataPath + "/ClientData/drafts";
	await ensureDir(draftsDir);
	return draftsDir;
}

/** 构造 editor 会话（openEditorSession / openDraftSession / restoreDraftTabs 共用）。 */
function makeEditorSession(
	id: string,
	filePath: string,
	profileName: string,
	ssh?: { sshRemotePath?: string; sshTerminalId?: string },
): TerminalSession {
	return {
		id,
		profileId: filePath,
		profileName,
		terminalType: "editor",
		colorTheme: { background: "#1e1e1e", foreground: "#d4d4d4" },
		tabColor: null,
		groupId: "editor-group",
		sessionType: "editor",
		createdAt: Date.now(),
		isDirty: false,
		sshRemotePath: ssh?.sshRemotePath,
		sshTerminalId: ssh?.sshTerminalId,
	};
}

/** 确保 editor 分组存在（不存在则追加，存在则原样返回）。 */
function withEditorGroup(groups: TabGroup[]): TabGroup[] {
	return groups.some((g) => g.id === "editor-group")
		? groups
		: [...groups, { id: "editor-group", name: "文本编辑", collapsed: false }];
}

/** 文件与 Git 面板跟随当前连接：优先用会话已记录目录，否则回退到 profile 启动目录。 */
function resolveSessionDirectory(
	state: Pick<AppState, "sessionDirectories" | "sessions" | "profiles" | "projects" | "currentDirectory">,
	id: string | null,
): string {
	if (!id) return state.currentDirectory;
	if (state.sessionDirectories?.[id]) return state.sessionDirectories[id];
	const session = state.sessions.find((s) => s.id === id);
	if (session) {
		const profile = (state.profiles ?? []).find((p) => p.id === session.profileId);
		if (profile) {
			return effectiveProfilePath(profile, state.projects ?? []);
		}
	}
	return state.currentDirectory;
}

/** 关闭会话标签后若焦点切到另一终端/编辑器，同步刷新 currentDirectory。 */
function resolveClosedCurrentDirectory(
	state: AppState,
	sessions: TerminalSession[],
	sessionDirectories: Record<string, string>,
	closeUpdate: Pick<Partial<AppState>, "activeSessionId" | "activeSpecialTab">,
): string {
	const nextSessionId = closeUpdate.activeSessionId !== undefined
		? closeUpdate.activeSessionId
		: state.activeSessionId;
	const nextSpecialTab = closeUpdate.activeSpecialTab !== undefined
		? closeUpdate.activeSpecialTab
		: state.activeSpecialTab;
	return nextSpecialTab === null && nextSessionId && nextSessionId !== state.activeSessionId
		? resolveSessionDirectory({ ...state, sessions, sessionDirectories }, nextSessionId)
		: state.currentDirectory;
}

export const createSessionsSlice = (
	set: StoreApi<AppState>["setState"],
	get: StoreApi<AppState>["getState"],
): Partial<AppState> => ({
	// Terminal Sessions
	sessions: [],
	activeSessionId: null,
	_skipSaveTabs: false,
	addSession: (session, keepActive) =>
		set((state) => {
			const s = {
				...session,
				owner: session.owner ?? clientTerminalOwner(),
				groupId: session.groupId || "default",
				createdAt: session.createdAt ?? Date.now(),
			};
			const sessions = state.sessions.some(existing => existing.id === s.id)
				? state.sessions.map(existing => existing.id === s.id ? { ...existing, ...s } : existing)
				: [...state.sessions, s];
			const tabActivationHistory = keepActive
				? appendBackgroundTab(state.tabActivationHistory, sessionTabKey(s.id))
				: recordTabActivation(state.tabActivationHistory, sessionTabKey(s.id));
			if (!state._skipSaveTabs && !s.starting) {
				debouncedSaveTabs();
			}
			return {
				sessions,
				activeSessionId: keepActive ? state.activeSessionId : s.id,
				// 其它端新建终端时不抢当前视图：保留用户正在看的特殊页签，
				// 否则手机/Web 端每建一个终端都会把桌面端的设置/文件页顶掉。
				activeSpecialTab: keepActive ? state.activeSpecialTab : null,
				tabActivationHistory,
			};
		}),
	resolveStartingSession: (startingId, terminalId) => {
		let resolved = false;
		set((state) => {
			if (!state.sessions.some((session) => session.id === startingId && session.starting)) {
				return state;
			}
			resolved = true;
			const sessions = state.sessions.filter(session => session.id !== terminalId)
				.map((session) => (session.id === startingId ? { ...session, id: terminalId, starting: false } : session));
			const activeSessionId = state.activeSessionId === startingId ? terminalId : state.activeSessionId;
			const splitSlots = state.splitSlots.map((slot) => (slot.sessionId === startingId ? { ...slot, sessionId: terminalId } : slot));
			const tabActivationHistory = replaceTabHistoryKey(
				state.tabActivationHistory,
				sessionTabKey(startingId),
				sessionTabKey(terminalId),
			);
			if (!state._skipSaveTabs) {
				debouncedSaveTabs();
			}
			return {
				sessions,
				activeSessionId,
				splitSlots,
				tabActivationHistory,
				terminalLayoutVersion: splitSlots.some((slot, index) => slot !== state.splitSlots[index]) ? state.terminalLayoutVersion + 1 : state.terminalLayoutVersion,
			};
		});
		return resolved;
	},
	removeSession: (id) => get().removeSessions([id]),
	removeSessions: (ids) =>
		set((state) => {
			const idsToRemove = new Set(ids);
			if (idsToRemove.size === 0 || !state.sessions.some((session) => idsToRemove.has(session.id))) {
				return state;
			}
			const sessions = state.sessions.filter((session) => !idsToRemove.has(session.id));
			const restCache = { ...state.remoteFileCache };
			const terminalActivities = { ...state.terminalActivities };
			const claudeSessionIds = { ...state.claudeSessionIds };
			const agentSessionBindings = { ...state.agentSessionBindings };
			const sessionDirectories = { ...state.sessionDirectories };
			const terminalWebTakeovers = { ...state.terminalWebTakeovers };
			for (const id of idsToRemove) {
				delete restCache[id];
				delete terminalActivities[id];
				delete claudeSessionIds[id];
				delete agentSessionBindings[id];
				delete sessionDirectories[id];
				delete terminalWebTakeovers[id];
			}
			// Split-slot cleanup: free any slot referencing the closed session.
			let splitSlots = state.splitSlots;
			if (state.splitMode !== "off" && splitSlots.some((slot) => slot.sessionId !== null && idsToRemove.has(slot.sessionId))) {
				splitSlots = splitSlots.map((slot) => (slot.sessionId !== null && idsToRemove.has(slot.sessionId) ? { sessionId: null, enteredAt: 0 } : slot));
			}
			const closeUpdate = resolveCloseTabState(
				state,
				{ sessions, splitSlots },
				[...idsToRemove].map(sessionTabKey),
			);
			const currentDirectory = resolveClosedCurrentDirectory(state, sessions, sessionDirectories, closeUpdate);
			// 恢复流程在 _skipSaveTabs 下清理旧会话，不能把半成品页签写盘。
			// 正常关闭会话必须立即落盘（而不是 300ms 防抖）：关闭最后一个会话后，
			// 容器重启恢复或页面刷新若读到旧页签，会把刚关掉的会话重新创建出来。
			if (!state._skipSaveTabs) queueMicrotask(() => { void flushPendingSaveTabs(); });
			return {
				sessions,
				...closeUpdate,
				currentDirectory,
				remoteFileCache: restCache,
				terminalActivities,
				terminalWebTakeovers,
				claudeSessionIds,
				agentSessionBindings,
				sessionDirectories,
				splitSlots,
				terminalLayoutVersion: splitSlots !== state.splitSlots ? state.terminalLayoutVersion + 1 : state.terminalLayoutVersion,
			};
		}),
	setSessions: (sessions) => {
		const normalized = sessions.map((s) => ({ ...s, createdAt: s.createdAt ?? Date.now() }));
		const activeSessionId = normalized[0]?.id ?? null;
		set((state) => {
			let tabActivationHistory = (state.tabActivationHistory ?? []).filter((key) => !key.startsWith("session:"));
			if (activeSessionId) {
				tabActivationHistory = recordTabActivation(tabActivationHistory, sessionTabKey(activeSessionId));
			}
			for (const session of normalized) {
				tabActivationHistory = appendBackgroundTab(tabActivationHistory, sessionTabKey(session.id));
			}
			return {
				sessions: normalized,
				activeSessionId,
				activeSpecialTab: null,
				terminalActivities: {},
				unreadTasks: {},
				terminalWebTakeovers: {},
				tabActivationHistory,
			};
		});
		if (!get()._skipSaveTabs) void flushPendingSaveTabs();
	},
	setActiveSession: (id) =>
		set((state) => {
			const currentDirectory = resolveSessionDirectory(state, id);
			const tabActivationHistory = id
				? recordTabActivation(state.tabActivationHistory, sessionTabKey(id))
				: state.tabActivationHistory;
			if (!state._skipSaveTabs) {
				debouncedSaveTabs();
			}
			return {
				activeSessionId: id,
				currentDirectory,
				activeSpecialTab: null,
				tabActivationHistory,
				unreadTasks: id ? omitUnreadTask(state.unreadTasks, `t:${id}`) : state.unreadTasks,
			};
		}),
	renameSession: (id, name) => {
		const session = get().sessions.find((item) => item.id === id);
		if (session && session.sessionType !== "editor" && !session.starting) {
			void updateTerminalDisplayName(id, name).catch((error) => {
				console.error("Failed to sync terminal display name:", error);
			});
		}
		set((state) => {
			// 重命名即手动命名：置 manualTitle，避免标签继续被任务摘要覆盖
			const newSessions = state.sessions.map((s) => (s.id === id ? { ...s, profileName: name, manualTitle: true } : s));
			debouncedSaveTabs();
			return { sessions: newSessions };
		});
	},
	updateSession: (id, updates) =>
		set((state) => {
			const newSessions = state.sessions.map((s) => (s.id === id ? { ...s, ...updates } : s));
			// 恢复期间 terminal-created 会回填会话信息，此时只改内存、由恢复末尾统一落盘。
			if (!state._skipSaveTabs) debouncedSaveTabs();
			return { sessions: newSessions };
		}),
	ensureEditorGroup: () =>
		set((state) => {
			const groups = withEditorGroup(state.groups);
			if (groups === state.groups) return state;
			return { groups };
		}),
	openEditorSession: (filePath, sshRemotePath?, sshTerminalId?) => {
		if (get().splitMode !== "off") {
			get().showToast("请先退出分屏模式再编辑文件", "info");
			return;
		}
		set((state) => {
			const existing = state.sessions.find((s) => s.sessionType === "editor" && s.profileId === filePath);
			if (existing) {
				return {
					activeSessionId: existing.id,
					activeSpecialTab: null,
					tabActivationHistory: recordTabActivation(state.tabActivationHistory, sessionTabKey(existing.id)),
				};
			}
			const fileName = filePath.split(/[\\/]/).pop() || filePath;
			const id = crypto.randomUUID();
			const session = makeEditorSession(id, filePath, fileName, { sshRemotePath, sshTerminalId });
			const sessions = [...state.sessions, session];
			return {
				sessions,
				activeSessionId: id,
				activeSpecialTab: null,
				groups: withEditorGroup(state.groups),
				tabActivationHistory: recordTabActivation(state.tabActivationHistory, sessionTabKey(id)),
			};
		});
		if (!get()._skipSaveTabs) void flushPendingSaveTabs();
	},
	closeEditorSession: (id) => {
		set((state) => {
			if (!state.sessions.some((s) => s.id === id)) return state;
			const sessions = state.sessions.filter((s) => s.id !== id);
			const closeUpdate = resolveCloseTabState(state, { sessions }, [sessionTabKey(id)]);
			const currentDirectory = resolveClosedCurrentDirectory(state, sessions, state.sessionDirectories, closeUpdate);
			return { sessions, ...closeUpdate, currentDirectory };
		});
		if (!get()._skipSaveTabs) void flushPendingSaveTabs();
	},
	openDraftSession: async () => {
		if (get().splitMode !== "off") {
			get().showToast("请先退出分屏模式再编辑文件", "info");
			return;
		}
		const draftsDir = await ensureDraftsDir();
		const draftId = `draft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
		const filePath = draftsDir + "/" + draftId + ".txt";
		await writeFileContent(filePath, "");
		const drafts = await loadDraftIndex();
		drafts.push({ filePath, createdAt: Date.now() });
		await saveDraftIndex(drafts);

		const id = crypto.randomUUID();
		const session = makeEditorSession(id, filePath, "未命名");
		set((state) => ({
			sessions: [...state.sessions, session],
			activeSessionId: id,
			activeSpecialTab: null,
			groups: withEditorGroup(state.groups),
			tabActivationHistory: recordTabActivation(state.tabActivationHistory, sessionTabKey(id)),
		}));
		if (!get()._skipSaveTabs) void flushPendingSaveTabs();
	},
	removeDraftFile: async (draftPath: string) => {
		try {
			await deletePath(draftPath);
		} catch {}
		const drafts = await loadDraftIndex();
		const next = drafts.filter((d) => d.filePath !== draftPath);
		await saveDraftIndex(next);
	},
	restoreDraftTabs: async () => {
		const drafts = await loadDraftIndex();
		if (drafts.length === 0) return;
		const existingPaths = new Set(
			get().sessions
				.filter((s) => s.sessionType === "editor")
				.map((s) => s.profileId),
		);
		const pendingDrafts = drafts.filter((draft) => !existingPaths.has(draft.filePath));
		if (pendingDrafts.length === 0) return;
		const { getFileSize } = await import("../../services/tauri");
		const checks = await Promise.all(
			pendingDrafts.map(async (draft) => {
				try {
					await getFileSize(draft.filePath);
					return { draft, exists: true };
				} catch {
					return { draft, exists: false };
				}
			}),
		);
		const missingPaths = new Set(checks.filter((c) => !c.exists).map((c) => c.draft.filePath));
		const validDrafts = checks.filter((c) => c.exists).map((c) => c.draft);
		if (validDrafts.length > 0) {
			set({ _skipSaveTabs: true });
			try {
				for (const draft of validDrafts) {
					const existing = get().sessions.find((s) => s.sessionType === "editor" && s.profileId === draft.filePath);
					if (existing) continue;
					get().ensureEditorGroup();
					const id = crypto.randomUUID();
					const session = makeEditorSession(id, draft.filePath, "未命名");
					get().addSession(session, true);
				}
			} finally {
				set({ _skipSaveTabs: false });
				void flushPendingSaveTabs();
			}
		}
		if (missingPaths.size > 0) {
			const remaining = (await loadDraftIndex()).filter((d) => !missingPaths.has(d.filePath));
			await saveDraftIndex(remaining);
		}
	},
	sessionDirectories: {},
	setSessionDirectory: (sessionId, path, options) => {
		const changed = get().sessionDirectories[sessionId] !== path;
		set((state) => {
			// 目录是重启后按原 cwd 恢复 Claude 会话的必要信息，变化时立即落盘。
			if (state.sessionDirectories[sessionId] === path) return state;
			if (!state._skipSaveTabs) debouncedSaveTabs();
			return {
				sessionDirectories: { ...state.sessionDirectories, [sessionId]: path },
				...(state.activeSessionId === sessionId ? { currentDirectory: path } : {}),
			};
		});
		if (!changed || options?.skipRemoteSync) return;
		// 上报后端存为权威值并广播：PC 与浏览器各自检测到的 cd 从此互通，
		// 文件导航/会话历史在任一端都跟随同一份目录。失败不影响本地跟随。
		reportSessionDirectory(sessionId, path).catch(() => {});
	},
	claudeSessionIds: {},
	setClaudeSessionId: (sessionId, claudeSessionId) =>
		set((state) => {
			// Docker 下没有桌面端「退出前快照」这一时机，必须在会话 ID 变化时持久化，
			// 否则容器重启后页签无法用 --resume 续接。
			const existing = state.agentSessionBindings[sessionId];
			const binding = existing?.provider === 'claude'
				? { ...existing, sessionId: claudeSessionId }
				: { provider: 'claude' as const, sessionId: claudeSessionId };
			if (state.claudeSessionIds[sessionId] === claudeSessionId
				&& existing?.provider === 'claude' && existing.sessionId === claudeSessionId) return state;
			if (!state._skipSaveTabs) debouncedSaveTabs();
			return {
				claudeSessionIds: { ...state.claudeSessionIds, [sessionId]: claudeSessionId },
				agentSessionBindings: { ...state.agentSessionBindings, [sessionId]: binding },
			};
		}),
	agentSessionBindings: {},
	setAgentSessionBinding: (sessionId, binding) =>
		set((state) => {
			const existing = state.agentSessionBindings[sessionId];
			if (existing && existing.provider === binding.provider && existing.sessionId === binding.sessionId
				&& existing.sessionFile === binding.sessionFile && existing.cwd === binding.cwd) return state;
			if (!state._skipSaveTabs) debouncedSaveTabs();
			return {
				agentSessionBindings: { ...state.agentSessionBindings, [sessionId]: binding },
				claudeSessionIds: binding.provider === 'claude'
					? { ...state.claudeSessionIds, [sessionId]: binding.sessionId }
					: state.claudeSessionIds,
			};
		}),
	terminalActivities: {},
	unreadTasks: {} as Record<string, true>,
	markTaskUnread: (key) =>
		set((state) => state.unreadTasks[key] ? state : { unreadTasks: { ...state.unreadTasks, [key]: true } }),
	markTaskRead: (key) =>
		set((state) => {
			const unreadTasks = omitUnreadTask(state.unreadTasks, key);
			return unreadTasks === state.unreadTasks ? state : { unreadTasks };
		}),
	terminalWebTakeovers: {},
	setTerminalWebTakeover: (sessionId, active) =>
		set((state) => {
			const isActive = Boolean(state.terminalWebTakeovers[sessionId]);
			if (isActive === active) return state;
			if (active) {
				return {
					terminalWebTakeovers: {
						...state.terminalWebTakeovers,
						[sessionId]: true,
					},
				};
			}
			const terminalWebTakeovers = { ...state.terminalWebTakeovers };
			delete terminalWebTakeovers[sessionId];
			return { terminalWebTakeovers };
		}),
	setTerminalFallbackWorking: (sessionId, working) =>
		set((state) => {
			const current = state.terminalActivities[sessionId];
			if (current && current.runtimeKind !== "shell") return state;
			const phase: TerminalActivityPhase = working ? "running" : "idle";
			if (current?.source === "legacy" && current.phase === phase) return state;
			return {
				terminalActivities: {
					...state.terminalActivities,
					[sessionId]: { runtimeKind: "shell", source: "legacy", phase, updatedAt: Date.now(), lastHookAt: current?.lastHookAt, lastTaskAt: current?.lastTaskAt },
				},
			};
		}),
	applyClaudeHookActivity: (sessionId, phase, updatedAt, details) => {
		let applied = false;
		set((state) => {
			const current = state.terminalActivities[sessionId];
			if (current?.lastHookAt !== undefined && current.lastHookAt >= updatedAt) return state;
			const provider = details?.provider ?? current?.provider ?? "claude";
			const previous = current?.provider === provider ? current : undefined;
			applied = true;
			// PreToolUse 的 running→running 只是心跳：只有新任务开始或任务结束才刷新 lastTaskAt，避免项目/会话排序一直跳动。
			const isNewTaskStart = phase === "running" && current?.phase !== "running";
			const isTaskEnd = phase === "completed" || phase === "failed";
			const lastTaskAt = isNewTaskStart || isTaskEnd ? updatedAt : (current?.lastTaskAt ?? updatedAt);
			return {
				terminalActivities: {
					...state.terminalActivities,
					[sessionId]: {
						runtimeKind: provider,
						provider,
						source: "hook",
						phase,
						updatedAt,
						lastTaskAt,
						lastHookAt: updatedAt,
						taskTitle: details?.taskTitle ?? previous?.taskTitle,
						summary: details?.summary ?? previous?.summary,
					},
				},
				unreadTasks: isNewTaskStart ? omitUnreadTask(state.unreadTasks, `t:${sessionId}`) : state.unreadTasks,
			};
		});
		return applied;
	},
	endClaudeHookSession: (sessionId, updatedAt) => {
		let applied = false;
		set((state) => {
			const current = state.terminalActivities[sessionId];
			if (current?.lastHookAt !== undefined && current.lastHookAt >= updatedAt) return state;
			applied = true;
			return {
				terminalActivities: {
					...state.terminalActivities,
					[sessionId]: { runtimeKind: "shell", source: "legacy", phase: "idle", updatedAt, lastHookAt: updatedAt, lastTaskAt: current?.lastTaskAt },
				},
			};
		});
		return applied;
	},
	expireClaudeHookActivity: (sessionId, expectedUpdatedAt) =>
		set((state) => {
			const current = state.terminalActivities[sessionId];
			// 30min 过期只兜底卡死的 running；failed 长红不归这里管
			if (!current || current.runtimeKind === "shell" || current.phase !== "running" || current.updatedAt !== expectedUpdatedAt) {
				return state;
			}
			return {
				terminalActivities: {
					...state.terminalActivities,
					// 保留 claude 会话在场（runtimeKind），仅退出执行中
					[sessionId]: { ...current, phase: "idle", updatedAt: Date.now() },
				},
			};
		}),
	clearClaudeFailure: (sessionId) =>
		set((state) => {
			const current = state.terminalActivities[sessionId];
			if (current?.phase !== "failed") return state;
			return {
				terminalActivities: {
					...state.terminalActivities,
					[sessionId]: { ...current, phase: "idle", updatedAt: Date.now() },
				},
			};
		}),
	handleTerminalInputActivity: (sessionId) =>
		set((state) => {
			const current = state.terminalActivities[sessionId];
			if (current && current.runtimeKind !== "shell") {
				if (current.phase !== "attention") return state;
				return {
					terminalActivities: {
						...state.terminalActivities,
						[sessionId]: { ...current, phase: "running", updatedAt: Date.now(), lastTaskAt: Date.now() },
					},
				};
			}
			const now = Date.now();
			return {
				terminalActivities: {
					...state.terminalActivities,
					[sessionId]: {
						runtimeKind: "shell",
						source: "legacy",
						phase: "running",
						updatedAt: now,
						lastHookAt: current?.lastHookAt,
						lastTaskAt: now,
					},
				},
			};
		}),

	// --- Split Screen ---
	splitMode: "off",
	splitSlots: [],
	terminalLayoutVersion: 0,
	splitTransitionUntil: 0,
	cycleSplitMode: () =>
		set((state) => {
			const nowMs = Date.now();
			const splitTransitionUntil = nowMs + TERMINAL_SPLIT_TRANSITION_GUARD_MS;
			if (state.splitTransitionUntil > nowMs) return state;

			const cur = state.splitMode;
			if (cur === "off") {
				// Entry: populate from terminal-session count (editors & web sessions excluded).
				const N = 2;
				const terms = state.sessions.filter((s) => s.sessionType !== "editor" && s.owner === clientTerminalOwner());
				const now = Date.now();
				let slots: { sessionId: string | null; enteredAt: number }[];
				if (terms.length <= N) {
					slots = terms.slice(0, N).map((s) => ({ sessionId: s.id, enteredAt: now }));
					while (slots.length < N) slots.push({ sessionId: null, enteredAt: 0 });
				} else {
					slots = new Array(N).fill(null).map(() => ({ sessionId: null, enteredAt: 0 }));
				}
				// Focus: keep current active if it ended up in a slot; else first filled slot; else unchanged.
				let activeSessionId = state.activeSessionId;
				if (activeSessionId && !slots.some((s) => s.sessionId === activeSessionId)) {
					activeSessionId = slots.find((s) => s.sessionId !== null)?.sessionId ?? activeSessionId;
				}
				const tabActivationHistory =
					(state.activeSpecialTab ?? null) === null && activeSessionId && activeSessionId !== state.activeSessionId
						? recordTabActivation(state.tabActivationHistory, sessionTabKey(activeSessionId))
						: state.tabActivationHistory;
				return {
					splitMode: "2x1" as const,
					splitSlots: slots,
					activeSessionId,
					tabActivationHistory,
					terminalLayoutVersion: state.terminalLayoutVersion + 1,
					splitTransitionUntil,
				};
			}
			if (cur === "2x1") {
				// Grow: preserve existing slot contents in place, append blank slots.
				return {
					splitMode: "2x2" as const,
					splitSlots: [...state.splitSlots, { sessionId: null, enteredAt: 0 }, { sessionId: null, enteredAt: 0 }],
					terminalLayoutVersion: state.terminalLayoutVersion + 1,
					splitTransitionUntil,
				};
			}
			// 2x2 -> off: exit. Sessions become normal tabs; activeSessionId (focused pane) stays, shown full-screen.
			return {
				splitMode: "off" as const,
				splitSlots: [],
				terminalLayoutVersion: state.terminalLayoutVersion + 1,
				splitTransitionUntil,
			};
		}),
	closeSplitPane: (slotIndex) => {
		const slot = get().splitSlots[slotIndex];
		if (slot?.sessionId) get().removeSession(slot.sessionId);
	},
	swapSplitSlots: (i, j) =>
		set((state) => {
			const slots = [...state.splitSlots];
			if (i < 0 || j < 0 || i >= slots.length || j >= slots.length) return state;
			[slots[i], slots[j]] = [slots[j], slots[i]];
			return { splitSlots: slots, terminalLayoutVersion: state.terminalLayoutVersion + 1 };
		}),
	placeSessionInSplitSlot: (sessionId) =>
		set((state) => {
			if (state.splitMode === "off") return state;
			const slots = state.splitSlots;
			let targetIdx = slots.findIndex((s) => s.sessionId === null);
			if (targetIdx === -1) {
				targetIdx = 0;
				let oldestTime = slots[0].enteredAt;
				for (let i = 1; i < slots.length; i++) {
					if (slots[i].enteredAt < oldestTime) {
						oldestTime = slots[i].enteredAt;
						targetIdx = i;
					}
				}
			}
			const splitSlots = [...slots];
			splitSlots[targetIdx] = { sessionId, enteredAt: Date.now() };
			return {
				splitSlots,
				activeSessionId: sessionId,
				activeSpecialTab: null,
				currentDirectory: resolveSessionDirectory(state, sessionId),
				tabActivationHistory: recordTabActivation(state.tabActivationHistory, sessionTabKey(sessionId)),
				terminalLayoutVersion: state.terminalLayoutVersion + 1,
				unreadTasks: omitUnreadTask(state.unreadTasks, `t:${sessionId}`),
			};
		}),
});
