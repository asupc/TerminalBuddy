import type { StoreApi } from "zustand";
import { nativeAgentTabKey, type AgentTab, type AppState } from "../appStore";
import { delegatedSessionIds } from "../../utils/delegatedNavigation";
import { debouncedSaveTabs, flushPendingSaveTabs } from "./sessionsSlice";
import { aiSessionReleaseProcess } from "../../services/tauri";
import {
	agentChatTabKey,
	appendBackgroundTab,
	recordTabActivation,
	resolveCloseTabState,
} from "../../utils/tabActivation";

/** 聊天标签的落盘：统一委托给 sessionsSlice 的序列化写队列，并遵守 _skipSaveTabs 保护。 */
const persistNow = (get: () => AppState) => {
	if (get()._skipSaveTabs) return;
	void flushPendingSaveTabs();
};
const schedulePersist = (get: () => AppState) => {
	if (get()._skipSaveTabs) return;
	debouncedSaveTabs();
};

/**
 * 会话式聊天标签：原生会话与终端接力共用一组标签，`shape` 区分形态。
 * 形态在创建时固定，不随设置变化（决策 2 / 3）。
 */
export const createAgentChatSlice = (
	set: StoreApi<AppState>["setState"],
	get: () => AppState,
): Partial<AppState> => ({
	agentTabs: [],
	activeAgentTabKey: null,
	agentSessionParents: {},
	closedAgentSessionIds: {},
	syncAgentSessionLineage: (sessions) => set(state => {
		let parents = state.agentSessionParents;
		for (const session of sessions) {
			const parentId = session.delegatedFrom?.parentSessionId;
			if (parents[session.id] === parentId) continue;
			if (parents === state.agentSessionParents) parents = { ...parents };
			if (parentId) parents[session.id] = parentId;
			else delete parents[session.id];
		}
		return parents === state.agentSessionParents ? state : { agentSessionParents: parents };
	}),
	agentDrafts: {},
	agentDraftSelections: {},
	setAgentDraftSelections: (key, selections) => set(state => ({ agentDraftSelections: { ...state.agentDraftSelections, [key]: selections } })),
	agentDraftImages: {},
	// 只活在内存里：刷新页面后不需要再补焦点。
	pendingAgentInputFocusKey: null,

	openAgentTab: (tab) => {
		set((state) => {
			const exists = state.agentTabs.some((item) => item.key === tab.key);
			const agentTabs = exists
				? state.agentTabs.map((item) => (item.key === tab.key ? ({ ...item, ...tab } as AgentTab) : item))
				: [...state.agentTabs, tab];
			const unreadKey = `a:${tab.key}`;
			let unreadTasks = state.unreadTasks;
			if (unreadTasks?.[unreadKey]) {
				unreadTasks = { ...unreadTasks };
				delete unreadTasks[unreadKey];
			}
			return {
				agentTabs,
				closedAgentSessionIds: tab.shape === 'native'
					? Object.fromEntries(Object.entries(state.closedAgentSessionIds).filter(([id]) => id !== tab.sessionId))
					: state.closedAgentSessionIds,
				activeAgentTabKey: tab.key,
				activeSpecialTab: "agent-chat",
				tabActivationHistory: recordTabActivation(state.tabActivationHistory, agentChatTabKey(tab.key)),
				unreadTasks,
			};
		});
		persistNow(get);
	},

	// 其他端（如手机 App）新建会话时在标签栏补开标签，但不打断电脑端当前操作：
	// activeAgentTabKey / activeSpecialTab 一律不动。
	addAgentTab: (tab) => {
		set((state) => {
			if (state.agentTabs.some((item) => item.key === tab.key)) return state;
			return {
				agentTabs: [...state.agentTabs, tab],
				closedAgentSessionIds: tab.shape === 'native'
					? Object.fromEntries(Object.entries(state.closedAgentSessionIds).filter(([id]) => id !== tab.sessionId))
					: state.closedAgentSessionIds,
				tabActivationHistory: appendBackgroundTab(state.tabActivationHistory, agentChatTabKey(tab.key)),
			};
		});
		persistNow(get);
	},

	closeAgentTab: (key) => {
		const before = get();
		const closing = before.agentTabs.find(item => item.key === key);
		const rootId = closing?.shape === 'native' ? closing.sessionId
			: !closing ? Object.keys(before.agentSessionParents).find(id => nativeAgentTabKey(id) === key) : undefined;
		if (!closing && !rootId) return;
		// 同一会话仍有其他标签引用时，仅关闭当前标签；最后一个引用关闭才连同子树关闭。
		const hasOtherReference = closing?.shape === 'native' && before.agentTabs.some(item =>
			item.key !== key && item.shape === 'native' && item.sessionId === rootId);
		const sessionIds = rootId && !hasOtherReference ? delegatedSessionIds(rootId, before.agentSessionParents) : new Set<string>();
		const closingTabs = before.agentTabs.filter(item => item.key === key || item.shape === 'native' && sessionIds.has(item.sessionId));
		const keys = new Set([...closingTabs.map(item => item.key), ...Array.from(sessionIds, nativeAgentTabKey)]);
		const omit = <T,>(record: Record<string, T>, removed: Set<string>): Record<string, T> =>
			Object.fromEntries(Object.entries(record).filter(([id]) => !removed.has(id)));
		set(state => {
			const agentTabs = state.agentTabs.filter(item => !keys.has(item.key));
			const closeUpdate = resolveCloseTabState(state, { agentTabs }, Array.from(keys, agentChatTabKey));
			const closedAgentSessionIds = { ...state.closedAgentSessionIds };
			for (const id of sessionIds) closedAgentSessionIds[id] = true;
			return {
				agentTabs,
				...closeUpdate,
				closedAgentSessionIds,
				agentDrafts: omit(state.agentDrafts, keys),
				agentDraftSelections: omit(state.agentDraftSelections, keys),
				agentDraftImages: omit(state.agentDraftImages, keys),
				unreadTasks: omit(state.unreadTasks, new Set(Array.from(keys, key => `a:${key}`))),
				pendingAgentInputFocusKey: state.pendingAgentInputFocusKey && keys.has(state.pendingAgentInputFocusKey)
					? null : state.pendingAgentInputFocusKey,
			};
		});
		// 自动展示但未打开过标签的子行也有后台 CLI，必须一并请求回收。
		// 完成/审批/排队状态由服务端在锁内校验，不依赖可能滞后的前端 status；运行中任务不会被停止。
		const releaseIds = new Set(sessionIds);
		for (const tab of closingTabs) if (tab.shape === 'native') releaseIds.add(tab.sessionId);
		for (const id of releaseIds) {
			if (get().agentTabs.some(item => item.shape === 'native' && item.sessionId === id)) continue;
			void aiSessionReleaseProcess(id).catch(() => {});
		}
		persistNow(get);
	},

	setAgentDraft: (key, text) => {
		set((state) => {
			if (state.agentDrafts[key] === text) return state;
			return { agentDrafts: { ...state.agentDrafts, [key]: text } };
		});
	},

	setAgentDraftImages: (key, images) => {
		set((state) => {
			if (state.agentDraftImages[key] === images) return state;
			return { agentDraftImages: { ...state.agentDraftImages, [key]: images } };
		});
	},

	requestAgentInputFocus: (key) => {
		set({ pendingAgentInputFocusKey: key });
	},

	consumeAgentInputFocus: (key) => {
		// 用 getState 而非闭包里的 state：调用方通常在 effect 里读，必须拿最新值。
		if (get().pendingAgentInputFocusKey !== key) return false;
		set({ pendingAgentInputFocusKey: null });
		return true;
	},

	updateAgentTab: (key, patch) => {
		let changed = false;
		set((state) => {
			const index = state.agentTabs.findIndex((item) => item.key === key);
			if (index < 0) return state;
			const target = state.agentTabs[index];
			const targetRecord = target as unknown as Record<string, unknown>;
			const patchRecord = patch as Record<string, unknown>;
			const keys = Object.keys(patchRecord);
			if (keys.every((k) => targetRecord[k] === patchRecord[k])) {
				return state;
			}
			changed = true;
			const next = state.agentTabs.slice();
			next[index] = { ...target, ...patch } as AgentTab;
			return { agentTabs: next };
		});
		if (changed) {
			schedulePersist(get);
		}
	},

	setActiveAgentTab: (key) => {
		let switched = false;
		set((state) => {
			if (!state.agentTabs.some((item) => item.key === key)) return state;
			switched = true;
			const unreadKey = `a:${key}`;
			let unreadTasks = state.unreadTasks;
			if (unreadTasks?.[unreadKey]) {
				unreadTasks = { ...unreadTasks };
				delete unreadTasks[unreadKey];
			}
			return {
				activeAgentTabKey: key,
				activeSpecialTab: "agent-chat",
				tabActivationHistory: recordTabActivation(state.tabActivationHistory, agentChatTabKey(key)),
				unreadTasks,
			};
		});
		if (switched) {
			schedulePersist(get);
		}
	},
});
