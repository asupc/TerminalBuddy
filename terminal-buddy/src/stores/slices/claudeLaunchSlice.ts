import type { StoreApi } from "zustand";
import type { AppState } from "../appStore";
import {
	aiCatalog,
	getAntigravityAccountState,
	getCodexProviderState,
	listClaudeLaunchTargets,
	type LlmLaunchTarget,
} from "../../services/tauri";

const extractAntigravityModels = (catalog: Awaited<ReturnType<typeof aiCatalog>>) => {
	const map: Record<string, { id: string; label: string; effort: string }[]> = {};
	for (const provider of catalog.providers ?? []) {
		if (provider.agent === 'antigravity') {
			map[provider.id] = provider.models ?? [];
		}
	}
	return map;
};

export const createClaudeLaunchSlice = (
	set: StoreApi<AppState>["setState"],
): Partial<AppState> => ({
	agentCliEnvironment: null,
	setAgentCliEnvironment: (environment) => set({ agentCliEnvironment: environment }),
	/** Agent 管理的基础启动命令（空串 = 内置默认），供项目模型启动与历史恢复继承参数。 */
	agentCommands: { claude: '', codex: '', antigravity: '' },
	setAgentCommands: (commands) => set({ agentCommands: commands }),
	codexProviderState: null,
	antigravityAccountState: null,
	antigravityModelsByProvider: {},
	antigravityCatalogLoaded: false,
	providerSettingsTab: 'claude',
	setProviderSettingsTab: (tab) => set({ providerSettingsTab: tab }),
	setCodexProviderState: (state) => set({ codexProviderState: state }),
	refreshCodexLaunchTargets: async () => {
		try { set({ codexProviderState: await getCodexProviderState() }); }
		catch { /* 加载失败时保留菜单缓存，可从供应商页面重试。 */ }
	},
	setAntigravityAccountState: (state) => set({ antigravityAccountState: state }),
	refreshAntigravityModels: async () => {
		try {
			const catalog = await aiCatalog();
			set({
				antigravityModelsByProvider: extractAntigravityModels(catalog),
				antigravityCatalogLoaded: true,
			});
		} catch {
			// 右键菜单用缓存降级：加载失败保留旧值。
			set({ antigravityCatalogLoaded: true });
		}
	},
	refreshAntigravityAccounts: async () => {
		try {
			const [accountState, catalog] = await Promise.all([
				getAntigravityAccountState(),
				aiCatalog().catch(() => null),
			]);
			if (catalog) {
				set({
					antigravityAccountState: accountState,
					antigravityModelsByProvider: extractAntigravityModels(catalog),
					antigravityCatalogLoaded: true,
				});
			} else {
				set({ antigravityAccountState: accountState });
			}
		}
		catch { /* 加载失败时保留菜单缓存，可从账号设置页重试。 */ }
	},
	claudeLaunchTargets: [],
	claudeLaunchTargetsLoaded: false,
	refreshClaudeLaunchTargets: async () => {
		try {
			const targets = await listClaudeLaunchTargets();
			set({ claudeLaunchTargets: targets, claudeLaunchTargetsLoaded: true });
		} catch {
			// 右键菜单用缓存降级：加载失败保留旧值，不打断菜单渲染。
			set({ claudeLaunchTargetsLoaded: true });
		}
	},
	setClaudeLaunchTargets: (targets: LlmLaunchTarget[]) => {
		set({ claudeLaunchTargets: targets, claudeLaunchTargetsLoaded: true });
	},
});
