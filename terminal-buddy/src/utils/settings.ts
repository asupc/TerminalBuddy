import { readClientData, writeClientData } from '../services/tauri';
import type { HotkeyActionId } from '../services/hotkeys';

export type ThemeSkin = 'dark' | 'light' | 'cartoon' | 'starry' | 'cyber' | 'sakura' | 'aurora' | 'aurora-light' | 'instrument' | 'instrument-light' | 'command-deck' | 'command-deck-light';
export type ThemeMode = ThemeSkin | 'system';
export type DecorativeThemeSkin = 'cartoon' | 'starry' | 'cyber' | 'sakura' | 'aurora' | 'aurora-light';
export type AuroraHue = 'aurora' | 'sunset' | 'emerald' | 'glacier';
export type InstrumentAccent = 'cyan' | 'cobalt' | 'phosphor' | 'amber';
export type WorkbenchMode = 'standard' | 'parallel-deck';
export type DeckLayout = 'bento' | 'inbox' | 'wall';
export type DeckDensity = 'standard' | 'compact';

export const AURORA_SKINS: ReadonlyArray<DecorativeThemeSkin> = ['aurora', 'aurora-light'];

export const DECORATIVE_THEME_SKINS: ReadonlyArray<DecorativeThemeSkin> = [
  'cartoon',
  'starry',
  'cyber',
  'sakura',
  'aurora',
  'aurora-light',
];

export const isDecorativeThemeSkin = (value: ThemeSkin): value is DecorativeThemeSkin => (
  value === 'cartoon' || value === 'starry' || value === 'cyber' || value === 'sakura'
  || value === 'aurora' || value === 'aurora-light'
);

export const isAuroraSkin = (value: unknown): value is DecorativeThemeSkin => (
  value === 'aurora' || value === 'aurora-light'
);

export const isAuroraHue = (value: unknown): value is AuroraHue => (
  value === 'aurora' || value === 'sunset' || value === 'emerald' || value === 'glacier'
);

export const isInstrumentSkin = (value: unknown): value is 'instrument' | 'instrument-light' => (
  value === 'instrument' || value === 'instrument-light'
);

export const isInstrumentAccent = (value: unknown): value is InstrumentAccent => (
  value === 'cyan' || value === 'cobalt' || value === 'phosphor' || value === 'amber'
);

export const isCommandDeckSkin = (value: unknown): value is 'command-deck' | 'command-deck-light' => (
  value === 'command-deck' || value === 'command-deck-light'
);

export const isWorkbenchMode = (value: unknown): value is WorkbenchMode => (
  value === 'standard' || value === 'parallel-deck'
);

export const isDeckLayout = (value: unknown): value is DeckLayout => (
  value === 'bento' || value === 'inbox' || value === 'wall'
);

export const isDeckDensity = (value: unknown): value is DeckDensity => (
  value === 'standard' || value === 'compact'
);

export const isThemeSkin = (value: unknown): value is ThemeSkin => (
  value === 'dark'
  || value === 'light'
  || value === 'cartoon'
  || value === 'starry'
  || value === 'cyber'
  || value === 'sakura'
  || value === 'aurora'
  || value === 'aurora-light'
  || value === 'instrument'
  || value === 'instrument-light'
  || value === 'command-deck'
  || value === 'command-deck-light'
);

const normalizeThemeMode = (value: unknown): ThemeMode => (
  value === 'system' || isThemeSkin(value) ? value : 'dark'
);

export interface ThemeChangeDetail {
  mode: 'dark' | 'light';
  skin: ThemeSkin;
}

export const APP_OPACITY_PREVIEW_EVENT = 'app-opacity-preview';
export const MAX_APP_OPACITY = 80;

export interface AppOpacityPreviewDetail {
  skin: DecorativeThemeSkin;
  opacity: number;
}

export type BreathingLightColorMode = 'tab' | 'custom';
export type LaunchWindowMode = 'windowed' | 'maximized';
export type TerminalLoadingMode = 'default' | 'vsCode';
export type UiStyle = 'default' | 'sidebar';
/** 主界面布局方案：unified = 项目一体树（新版方案 A），classic = 经典分栏模式（原有 UI）。 */
export type WorkspaceLayoutMode = 'unified' | 'classic';

export const isWorkspaceLayoutMode = (value: unknown): value is WorkspaceLayoutMode => (
  value === 'unified' || value === 'classic'
);
/** Markdown 文档默认打开方式：源码 / 分屏 / 预览。 */
export type MarkdownDefaultViewMode = 'source' | 'split' | 'preview';
/** 原生会话用户消息对齐方式：右对齐卡片（默认）或左对齐文档风。 */
export type AgentMessageAlignment = 'right' | 'left';
/** 原生会话内容宽度百分比：50%–100% 任意整数（默认 80%，100% 时左右两边对齐）。 */
export type AgentChatWidth = number;
/** 原生新会话默认执行权限：null 沿用 Agent 管理全局设置。 */
export type AgentDefaultPermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | null;

export const normalizeAgentDefaultPermissionMode = (value: unknown): AgentDefaultPermissionMode => (
  value === 'default' || value === 'acceptEdits' || value === 'bypassPermissions' ? value : null
);

export const getDefaultAgentPermissionMode = (): AgentDefaultPermissionMode =>
  normalizeAgentDefaultPermissionMode(getAppSettings().defaultAgentPermissionMode);

export const AGENT_CHAT_WIDTH_MIN = 50;
export const AGENT_CHAT_WIDTH_MAX = 100;
export const AGENT_CHAT_WIDTH_PRESETS: ReadonlyArray<number> = [50, 65, 80, 100];
export const AGENT_CHAT_WIDTH_OPTIONS: ReadonlyArray<number> = AGENT_CHAT_WIDTH_PRESETS;

export const NATIVE_CHAT_FONT_SIZE_MIN = 11;
export const NATIVE_CHAT_FONT_SIZE_MAX = 24;
export const NATIVE_CHAT_FONT_SIZE_DEFAULT = 14;
export const NATIVE_CHAT_FONT_SIZE_PRESETS: ReadonlyArray<number> = [12, 14, 16, 18];

export const clampNativeChatFontSize = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return NATIVE_CHAT_FONT_SIZE_DEFAULT;
  return Math.min(NATIVE_CHAT_FONT_SIZE_MAX, Math.max(NATIVE_CHAT_FONT_SIZE_MIN, Math.round(value)));
};

export const CONTEXT_INSPECTOR_WIDTH_MIN = 220;
export const CONTEXT_INSPECTOR_WIDTH_MAX = 720;
/** 右侧上下文检查器自定义宽度（px）；null 表示跟随皮肤默认宽度。 */
export const clampContextInspectorWidth = (value: unknown): number | null => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(CONTEXT_INSPECTOR_WIDTH_MAX, Math.max(CONTEXT_INSPECTOR_WIDTH_MIN, Math.round(value)));
};

export const clampAgentChatWidth = (value: unknown): AgentChatWidth => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 80;
  return Math.min(AGENT_CHAT_WIDTH_MAX, Math.max(AGENT_CHAT_WIDTH_MIN, Math.round(value)));
};

export const isAgentChatWidth = (value: unknown): value is AgentChatWidth => (
  typeof value === 'number' && Number.isFinite(value) && value >= AGENT_CHAT_WIDTH_MIN && value <= AGENT_CHAT_WIDTH_MAX
);

export const isMarkdownDefaultViewMode = (value: unknown): value is MarkdownDefaultViewMode => (
  value === 'source' || value === 'split' || value === 'preview'
);

/** 读取 Markdown 默认打开方式，非法或缺失时回退为源码模式。 */
export const getMarkdownDefaultViewMode = (): MarkdownDefaultViewMode => {
  const value = getAppSettings().markdownDefaultViewMode;
  return isMarkdownDefaultViewMode(value) ? value : 'source';
};

export interface TitlebarButtonsVisibility {
  workspaceSwitcher: boolean;
  checkUpdate: boolean;
  aiUsage: boolean;
  splitMode: boolean;
  rightHistory: boolean;
  themePicker: boolean;
  about: boolean;
}

export const DEFAULT_TITLEBAR_BUTTONS: TitlebarButtonsVisibility = {
  workspaceSwitcher: true,
  checkUpdate: true,
  aiUsage: true,
  splitMode: true,
  rightHistory: true,
  themePicker: true,
  about: true,
};

export interface AppSettings {
  workspaceLayoutMode: WorkspaceLayoutMode;
  uiStyle: UiStyle;
  /** 侧栏风格下上次选中的面板，null 表示全部收起。 */
  sidebarPanel: 'config' | 'files' | 'tabs' | 'history' | null;
  showStatusBar: boolean;
  /** 顶部标题栏右侧快捷图标显隐开关（默认全部显示）。 */
  titlebarButtons: TitlebarButtonsVisibility;
  restoreTabsOnStartup: boolean;
  configPanelAutoExpand: boolean;
  fileTreeAutoExpand: boolean;
  historyPanelAutoExpand: boolean;
  closeBehavior: 'exit' | 'tray';
  launchWindowMode: LaunchWindowMode;
  terminalLoadingMode: TerminalLoadingMode;
  enableTabNavigation: boolean;
  singleInstance: boolean;
  rightClickPaste: boolean;
  doubleClickRunBat: boolean;
  /** Markdown 文档打开时的默认视图：源码 / 分屏 / 预览。 */
  markdownDefaultViewMode: MarkdownDefaultViewMode;
  hotkeys: Partial<Record<HotkeyActionId, string>>;
  zhipuApiKey: string;
  qianfanCookie: string;
  deepseekApiKey: string;
  minimaxApiKey: string;
  arkCookie: string;
  webApiEnabled: boolean;
  webApiPort: number;
  webApiUsername: string;
  breathingLightColorMode: BreathingLightColorMode;
  breathingLightCustomColor: string;
  webApiShareSessions: boolean;
  /** 新会话形态：true = 原生会话，false = 终端接力（默认）。只影响之后新建的会话。 */
  nativeChatSessions: boolean;
  /** 原生新会话默认执行权限：null 沿用 Agent 管理中的全局默认设置。 */
  defaultAgentPermissionMode: AgentDefaultPermissionMode;
  /** 用户消息快捷定位：在原生会话与 TUI 终端右侧显示用户消息导轨（默认开启）。 */
  messageQuickJump: boolean;
  /** 右侧常驻上下文检查器（历史 / 变更 / 遥测）展开状态，全皮肤通用。 */
  agentRightHistoryPinned: boolean;
  /** 上下文检查器自定义宽度（px，220–720）；null 表示跟随皮肤默认宽度。 */
  contextInspectorWidth: number | null;
  /** 原生会话用户消息对齐方式：right = 右对齐卡片（默认），left = 左对齐文档风。 */
  agentMessageAlignment: AgentMessageAlignment;
  /** 原生会话内容宽度百分比档位：50 / 80（默认）/ 100（两边对齐）。 */
  agentChatWidth: AgentChatWidth;
  /** 原生会话正文字号（px，范围 11–24，默认 14）。 */
  nativeChatFontSize: number;
  /** 原生会话输入卡片自定义宽度（px，始终横向居中）；null 表示跟随对话内容宽度。 */
  agentComposerWidth: number | null;
  /** 原生会话输入框自定义高度（px，仅作用于输入框）；null 表示随内容自适应。 */
  agentComposerHeight: number | null;
  /** Agent 历史会话自动归档：开启后把超过 N 天未使用的会话标记为已归档。 */
  agentAutoArchiveEnabled: boolean;
  agentAutoArchiveDays: number;
  /** 原生会话进程空闲自动回收，时长范围 1–24 小时。 */
  agentIdleRecycleEnabled: boolean;
  agentIdleRecycleHours: number;
  launchAtLogin: boolean;
  terminalFollowAppTheme: boolean;
  autoResumeClaudeSession: boolean;
  claudeCodeNotifications: boolean;
  claudeDecisionNotifications: boolean;
  claudeCompletionNotifications: boolean;
  listSelectionStyle: 'default' | 'idea' | 'custom';
  listSelectionBg: string;
  listSelectionFg: string;
  listSelectionBorderColor: string;
  listSelectionBorderWidth: number;
  terminalFontSizeOff: number;
  terminalFontSize2x1: number;
  terminalFontSize2x2: number;
  /** 实验性功能：隐藏独立会话标签导航，在「项目与任务」树中直接展示已打开会话。 */
  experimentalProjectTasks: boolean;
  showProjectConfigs: boolean;
  /** 在工作区 / 项目与命令等导航中隐藏的项目（或旧式配置分组）名称；设置页仍可查看并恢复。 */
  hiddenProjects: string[];
  /** 整体界面表面不透明度百分比：0 为完全透明，最大值为 80。 */
  appOpacityBySkin: Record<DecorativeThemeSkin, number>;
  /** 极光浮岛环境光氛围色（仅 aurora / aurora-light 皮肤下生效）。 */
  auroraHue: AuroraHue;
  /** 极光浮岛低负载纯色模式：关闭 backdrop-filter 模糊并提高背板不透明度。 */
  auroraLowPerf: boolean;
  /** 精密仪器强调色校准（仅 instrument / instrument-light 皮肤下生效）。 */
  instrumentAccent: InstrumentAccent;
  /** 精密仪器紧凑读数密度：收窄导航与标签轨道高度。 */
  instrumentCompact: boolean;
  /** @deprecated 仅保留兼容旧存档；右侧检查器已全皮肤通用，展开状态统一用 agentRightHistoryPinned。 */
  instrumentInspector: boolean;
  /** 工作台形态：现有经典/统一工作台 或 并行指挥舱工作台。 */
  workbenchMode: WorkbenchMode;
  /** 并行指挥舱看板布局预设：标准 Bento / 审批优先 / 监控墙。 */
  deckLayout: DeckLayout;
  /** 并行指挥舱卡片信息密度。 */
  deckDensity: DeckDensity;
}

const DEFAULT_SETTINGS: AppSettings = {
  workspaceLayoutMode: 'unified',
  uiStyle: 'default',
  sidebarPanel: 'config',
  showStatusBar: true,
  titlebarButtons: { ...DEFAULT_TITLEBAR_BUTTONS },
  restoreTabsOnStartup: true,
  configPanelAutoExpand: true,
  fileTreeAutoExpand: false,
  historyPanelAutoExpand: false,
  closeBehavior: 'exit',
  launchWindowMode: 'windowed',
  terminalLoadingMode: 'default',
  enableTabNavigation: true,
  singleInstance: true,
  rightClickPaste: false,
  doubleClickRunBat: false,
  markdownDefaultViewMode: 'source',
  hotkeys: {},
  zhipuApiKey: '',
  qianfanCookie: '',
  deepseekApiKey: '',
  minimaxApiKey: '',
  arkCookie: '',
  webApiEnabled: false,
  webApiPort: 9600,
  webApiUsername: 'admin',
  breathingLightColorMode: 'tab',
  breathingLightCustomColor: '#FFC107',
  webApiShareSessions: false,
  nativeChatSessions: false,
  defaultAgentPermissionMode: null,
  messageQuickJump: true,
  agentRightHistoryPinned: false,
  contextInspectorWidth: null,
  agentMessageAlignment: 'right',
  agentChatWidth: 80,
  nativeChatFontSize: NATIVE_CHAT_FONT_SIZE_DEFAULT,
  agentComposerWidth: null,
  agentComposerHeight: null,
  agentAutoArchiveEnabled: false,
  agentAutoArchiveDays: 30,
  agentIdleRecycleEnabled: true,
  agentIdleRecycleHours: 5,
  launchAtLogin: false,
  terminalFollowAppTheme: true,
  autoResumeClaudeSession: true,
  claudeCodeNotifications: true,
  claudeDecisionNotifications: true,
  claudeCompletionNotifications: true,
  listSelectionStyle: 'idea',
  listSelectionBg: '#4d7db9',
  listSelectionFg: '#ffffff',
  listSelectionBorderColor: '#ffffff',
  listSelectionBorderWidth: 0,
  terminalFontSizeOff: 14,
  terminalFontSize2x1: 12,
  terminalFontSize2x2: 11,
  experimentalProjectTasks: false,
  showProjectConfigs: false,
  hiddenProjects: [],
  appOpacityBySkin: {
    cartoon: 0,
    starry: 0,
    cyber: 0,
    sakura: 0,
    aurora: 64,
    'aurora-light': 78,
  },
  auroraHue: 'aurora',
  auroraLowPerf: false,
  instrumentAccent: 'cyan',
  instrumentCompact: false,
  instrumentInspector: true,
  workbenchMode: 'standard',
  deckLayout: 'bento',
  deckDensity: 'standard',
};

let _cachedSettings: AppSettings | null = null;
let _pendingSettingsSave: Promise<void> = Promise.resolve();

/** 切换工作区或退出前等待设置落盘，避免整页重载丢失最后一次面板操作。 */
export const flushPendingAppSettings = (): Promise<void> => _pendingSettingsSave;

export const getAppSettings = (): AppSettings => {
  if (_cachedSettings) return { ...DEFAULT_SETTINGS, ..._cachedSettings };
  return { ...DEFAULT_SETTINGS };
};

export const normalizeAppOpacity = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(MAX_APP_OPACITY, Math.max(0, Math.round(value)));
};

export const getTitlebarButtons = (
  settings: Pick<AppSettings, 'titlebarButtons'> | Partial<AppSettings>,
): TitlebarButtonsVisibility => {
  const stored = settings.titlebarButtons;
  return {
    workspaceSwitcher: stored?.workspaceSwitcher !== false,
    checkUpdate: stored?.checkUpdate !== false,
    aiUsage: stored?.aiUsage !== false,
    splitMode: stored?.splitMode !== false,
    rightHistory: stored?.rightHistory !== false,
    themePicker: stored?.themePicker !== false,
    about: stored?.about !== false,
  };
};

export const getAppOpacities = (
  settings: AppSettings,
): Record<DecorativeThemeSkin, number> => {
  const stored = settings.appOpacityBySkin;
  return {
    cartoon: normalizeAppOpacity(stored?.cartoon),
    starry: normalizeAppOpacity(stored?.starry),
    cyber: normalizeAppOpacity(stored?.cyber),
    sakura: normalizeAppOpacity(stored?.sakura),
    // 老配置缺少 Aurora 字段时回退到各自的玻璃默认不透明度，而非 0% 全透明。
    aurora: stored?.aurora === undefined ? DEFAULT_SETTINGS.appOpacityBySkin.aurora : normalizeAppOpacity(stored.aurora),
    'aurora-light': stored?.['aurora-light'] === undefined ? DEFAULT_SETTINGS.appOpacityBySkin['aurora-light'] : normalizeAppOpacity(stored['aurora-light']),
  };
};

export const getAppOpacity = (
  settings: AppSettings,
  skin: ThemeSkin,
): number => (
  isDecorativeThemeSkin(skin) ? getAppOpacities(settings)[skin] : 0
);

const applyAppOpacityValue = (skin: ThemeSkin, opacity: number) => {
  const root = document.documentElement;
  if (!isDecorativeThemeSkin(skin)) {
    root.style.removeProperty('--skin-app-opacity');
    root.style.removeProperty('--skin-surface-blur');
    return;
  }
  const normalized = normalizeAppOpacity(opacity);
  root.style.setProperty('--skin-app-opacity', String(normalized / 100));
  root.style.setProperty('--skin-surface-blur', `${normalized / 10}px`);
};

export const applyAppOpacity = (settings: AppSettings, skin: ThemeSkin = getEffectiveThemeSkin()) => {
  applyAppOpacityValue(skin, getAppOpacity(settings, skin));
};

/** 同步 Aurora 专属外观属性到根节点（非 Aurora 皮肤下保留属性但样式不命中，切回时无需重算）。 */
export const applyAuroraSkinAttributes = (settings: AppSettings) => {
  const root = document.documentElement;
  const hue = isAuroraHue(settings.auroraHue) ? settings.auroraHue : DEFAULT_SETTINGS.auroraHue;
  root.setAttribute('data-aurora-hue', hue);
  if (settings.auroraLowPerf) root.setAttribute('data-aurora-perf', 'low');
  else root.removeAttribute('data-aurora-perf');
};

/** 同步精密仪器外观校准属性到根节点（非精密仪器皮肤下样式不命中，切回即恢复）。 */
export const applyInstrumentSkinAttributes = (settings: AppSettings) => {
  const root = document.documentElement;
  const accent = isInstrumentAccent(settings.instrumentAccent) ? settings.instrumentAccent : DEFAULT_SETTINGS.instrumentAccent;
  root.setAttribute('data-instrument-accent', accent);
  if (settings.instrumentCompact) root.setAttribute('data-instrument-density', 'compact');
  else root.removeAttribute('data-instrument-density');
};

export const previewAppOpacity = (skin: DecorativeThemeSkin, opacity: number) => {
  if (getEffectiveThemeSkin() === skin) applyAppOpacityValue(skin, opacity);
};

/** 客户端设置是否已从后端加载完成；web-resync 可能在启动初始化之前到达。 */
let _appSettingsInitialized = false;
export const isAppSettingsInitialized = (): boolean => _appSettingsInitialized;

export const initAppSettings = async (): Promise<void> => {
  try {
    const raw = await readClientData('settings');
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppSettings> & {
        terminalBackgroundOpacityBySkin?: Record<DecorativeThemeSkin, number>;
      };
      // 兼容短暂使用过的“仅终端透明度”字段，将用户已调数值迁移为整体界面透明度。
      if (!parsed.appOpacityBySkin && parsed.terminalBackgroundOpacityBySkin) {
        parsed.appOpacityBySkin = parsed.terminalBackgroundOpacityBySkin;
      }
      delete parsed.terminalBackgroundOpacityBySkin;
      parsed.appOpacityBySkin = getAppOpacities({ ...DEFAULT_SETTINGS, ...parsed } as AppSettings);
      parsed.titlebarButtons = getTitlebarButtons(parsed);
      // 兼容旧版总开关：升级后保留用户此前关闭通知的选择。
      if (parsed.claudeCodeNotifications === false && parsed.claudeDecisionNotifications === undefined) {
        parsed.claudeDecisionNotifications = false;
        parsed.claudeCompletionNotifications = false;
      }
      if (parsed.sidebarPanel !== null
        && parsed.sidebarPanel !== 'config'
        && parsed.sidebarPanel !== 'files'
        && parsed.sidebarPanel !== 'tabs'
        && parsed.sidebarPanel !== 'history') {
        parsed.sidebarPanel = DEFAULT_SETTINGS.sidebarPanel;
      }
      if (!isWorkspaceLayoutMode(parsed.workspaceLayoutMode)) {
        parsed.workspaceLayoutMode = DEFAULT_SETTINGS.workspaceLayoutMode;
      }
      if (parsed.agentMessageAlignment !== 'left' && parsed.agentMessageAlignment !== 'right') {
        parsed.agentMessageAlignment = DEFAULT_SETTINGS.agentMessageAlignment;
      }
      parsed.agentChatWidth = isAgentChatWidth(parsed.agentChatWidth)
        ? clampAgentChatWidth(parsed.agentChatWidth)
        : DEFAULT_SETTINGS.agentChatWidth;
      parsed.nativeChatFontSize = clampNativeChatFontSize(parsed.nativeChatFontSize);
      parsed.contextInspectorWidth = clampContextInspectorWidth(parsed.contextInspectorWidth);
      parsed.agentComposerWidth = typeof parsed.agentComposerWidth === 'number'
        && Number.isFinite(parsed.agentComposerWidth)
        && parsed.agentComposerWidth >= 200
        ? Math.round(parsed.agentComposerWidth)
        : null;
      parsed.agentComposerHeight = typeof parsed.agentComposerHeight === 'number'
        && Number.isFinite(parsed.agentComposerHeight)
        && parsed.agentComposerHeight >= 32
        ? Math.round(parsed.agentComposerHeight)
        : null;
      parsed.defaultAgentPermissionMode = normalizeAgentDefaultPermissionMode(parsed.defaultAgentPermissionMode);
      if (!isWorkbenchMode(parsed.workbenchMode)) parsed.workbenchMode = DEFAULT_SETTINGS.workbenchMode;
      if (!isDeckLayout(parsed.deckLayout)) parsed.deckLayout = DEFAULT_SETTINGS.deckLayout;
      if (!isDeckDensity(parsed.deckDensity)) parsed.deckDensity = DEFAULT_SETTINGS.deckDensity;
      parsed.hiddenProjects = Array.isArray(parsed.hiddenProjects)
        ? Array.from(new Set(parsed.hiddenProjects.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))))
        : [];
      _cachedSettings = parsed as AppSettings;
      applyAppOpacity(getAppSettings());
      applyAuroraSkinAttributes(getAppSettings());
      applyInstrumentSkinAttributes(getAppSettings());
      window.dispatchEvent(new CustomEvent('app-settings-changed'));
    }
  } catch {
    // 读取失败时继续使用默认值，与启动恢复的既有行为一致。
  } finally {
    _appSettingsInitialized = true;
  }
};

export const saveAppSettings = (settings: AppSettings) => {
  const normalizedSettings: AppSettings = {
    ...settings,
    nativeChatFontSize: clampNativeChatFontSize(settings.nativeChatFontSize),
    contextInspectorWidth: clampContextInspectorWidth(settings.contextInspectorWidth),
    appOpacityBySkin: getAppOpacities(settings),
    titlebarButtons: getTitlebarButtons(settings),
  };
  _cachedSettings = normalizedSettings;
  applyAppOpacity(normalizedSettings);
  applyAuroraSkinAttributes(normalizedSettings);
  applyInstrumentSkinAttributes(normalizedSettings);
  // 串行写入，避免快速切换面板时较早的请求最后完成、覆盖最新布局。
  const content = JSON.stringify(normalizedSettings);
  _pendingSettingsSave = _pendingSettingsSave.catch(() => {})
    .then(() => writeClientData('settings', content));
  void _pendingSettingsSave.catch(() => {});
  window.dispatchEvent(new CustomEvent('app-settings-changed'));
};

/** 设置某项目（或旧式配置分组）在导航中的隐藏状态；落盘与通知复用 saveAppSettings。 */
export const setProjectHidden = (projectName: string, hidden: boolean): void => {
  const name = projectName.trim();
  if (!name) return;
  const current = getAppSettings();
  const next = new Set(current.hiddenProjects);
  if (hidden) next.add(name);
  else next.delete(name);
  saveAppSettings({ ...current, hiddenProjects: Array.from(next) });
};

// --- 快捷键格式化与匹配 ---

// 统一按键显示名：空格显示为 Space，单个字母大写，其余按键原样（如 /、F2）
const normalizeHotkeyKey = (key: string): string => {
  if (key === ' ') return 'Space';
  if (/^[a-z]$/.test(key)) return key.toUpperCase();
  return key;
};

// 将按键事件格式化为快捷键字符串（如 'Alt+/'）；裸修饰键或无修饰键组合返回 null
export const formatHotkey = (e: KeyboardEvent): string | null => {
  if (e.key === 'Control' || e.key === 'Alt' || e.key === 'Shift' || e.key === 'Meta') return null;
  if (!e.ctrlKey && !e.altKey && !e.shiftKey) return null;
  const parts = [
    e.ctrlKey ? 'Ctrl' : null,
    e.altKey ? 'Alt' : null,
    e.shiftKey ? 'Shift' : null,
    normalizeHotkeyKey(e.key),
  ].filter(Boolean) as string[];
  return parts.join('+');
};

// 判断按键事件是否命中已保存的快捷键字符串
export const matchesHotkey = (e: KeyboardEvent, hotkey: string): boolean => {
  if (!hotkey) return false;
  const parts = hotkey.split('+');
  const mods = parts.slice(0, -1);
  const key = parts[parts.length - 1];
  return normalizeHotkeyKey(e.key) === key
    && e.ctrlKey === mods.includes('Ctrl')
    && e.altKey === mods.includes('Alt')
    && e.shiftKey === mods.includes('Shift')
    && !e.metaKey;
};

let _cachedTheme: ThemeMode | null = null;

export const getStoredTheme = (): ThemeMode => {
  return _cachedTheme || 'dark';
};

export const saveTheme = (theme: ThemeMode) => {
  _cachedTheme = theme;
  // 后端 client_data_service.write 要求 content 为合法 JSON，裸主题字符串会被拒绝，
  // 故用 JSON.stringify 包成 "light"；读取时 initTheme 用 JSON.parse 还原。
  writeClientData('theme', JSON.stringify(theme)).catch(e => console.error('Failed to save theme:', e));
};

export const initTheme = async (): Promise<ThemeMode> => {
  try {
    const raw = await readClientData('theme');
    if (raw) _cachedTheme = normalizeThemeMode(JSON.parse(raw));
  } catch {}
  return _cachedTheme || 'dark';
};

// 读取当前生效的明暗主题，供终端对比度修正等既有逻辑复用。
export const getEffectiveThemeMode = (): 'dark' | 'light' => {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
};

export const getEffectiveThemeSkin = (): ThemeSkin => {
  const skin = document.documentElement.getAttribute('data-skin');
  return isThemeSkin(skin) ? skin : getEffectiveThemeMode();
};

export const applyTheme = (theme: ThemeMode) => {
  const root = document.documentElement;
  let skin: ThemeSkin;
  if (theme === 'system') {
    skin = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } else {
    skin = theme;
  }

  const mode = skin === 'dark' || skin === 'starry' || skin === 'cyber' || skin === 'aurora' || skin === 'instrument' || skin === 'command-deck' ? 'dark' : 'light';
  root.setAttribute('data-theme', mode);
  if (skin !== 'dark' && skin !== 'light') root.setAttribute('data-skin', skin);
  else root.removeAttribute('data-skin');
  applyAppOpacity(getAppSettings(), skin);
  applyAuroraSkinAttributes(getAppSettings());
  applyInstrumentSkinAttributes(getAppSettings());

  // 广播当前生效主题，供终端等组件跟随应用主题切换
  window.dispatchEvent(new CustomEvent<ThemeChangeDetail>('app-theme-changed', { detail: { mode, skin } }));
};

/**
 * 根据设置应用列表选中样式（“项目与命令” / “文件与 Git”面板的 .tree-item.selected 背景与文字色）。
 * 内置样式随当前主题切换；自定义样式始终使用用户指定的配色。
 */
export const applyListSelectionStyle = (s: AppSettings) => {
  const root = document.documentElement;
  const skin = getEffectiveThemeSkin();
  const skinPalette: Record<ThemeSkin, { ideaBg: string; ideaFg: string; defaultBg: string; defaultFg: string }> = {
    dark: { ideaBg: '#4d7db9', ideaFg: '#ffffff', defaultBg: '#37373d', defaultFg: '#ffffff' },
    light: { ideaBg: 'rgba(0, 120, 212, 0.15)', ideaFg: '#005a9e', defaultBg: '#e8e8e8', defaultFg: '#333333' },
    cartoon: { ideaBg: 'rgba(239, 111, 155, 0.18)', ideaFg: '#9f3f62', defaultBg: '#fff0f5', defaultFg: '#8b4a64' },
    starry: { ideaBg: 'rgba(192, 138, 255, 0.24)', ideaFg: '#fff9ff', defaultBg: '#373477', defaultFg: '#fff9ff' },
    cyber: { ideaBg: 'rgba(255, 45, 186, 0.2)', ideaFg: '#f8e9ff', defaultBg: '#321332', defaultFg: '#f8e9ff' },
    sakura: { ideaBg: 'rgba(228, 85, 104, 0.18)', ideaFg: '#873742', defaultBg: '#f9dfd3', defaultFg: '#74383e' },
    aurora: { ideaBg: 'rgba(56, 189, 248, 0.20)', ideaFg: '#eef3ff', defaultBg: '#1f2e4d', defaultFg: '#eef3ff' },
    'aurora-light': { ideaBg: 'rgba(3, 105, 161, 0.14)', ideaFg: '#075985', defaultBg: '#dde8f8', defaultFg: '#131d36' },
    instrument: { ideaBg: 'rgba(76, 201, 224, 0.14)', ideaFg: '#DCE6F2', defaultBg: '#213044', defaultFg: '#DCE6F2' },
    'instrument-light': { ideaBg: 'rgba(14, 116, 144, 0.10)', ideaFg: '#0B5C73', defaultBg: '#E5ECF5', defaultFg: '#162334' },
    'command-deck': { ideaBg: 'rgba(167, 157, 255, 0.18)', ideaFg: '#E9EEF7', defaultBg: '#232C3C', defaultFg: '#E9EEF7' },
    'command-deck-light': { ideaBg: 'rgba(109, 40, 217, 0.10)', ideaFg: '#5B21B6', defaultBg: '#E7ECF7', defaultFg: '#161D31' },
  };
  const palette = skinPalette[skin];
  let bg = palette.ideaBg;
  let fg = palette.ideaFg;
  // 默认 / IDEA 样式：边框透明 + 0 宽度（即无边框）；自定义：读用户设置
  let borderColor = 'transparent';
  let borderWidth = '0px';
  if (s.listSelectionStyle === 'default') {
    bg = palette.defaultBg;
    fg = palette.defaultFg;
  } else if (s.listSelectionStyle === 'custom') {
    bg = s.listSelectionBg || '#4d7db9';
    fg = s.listSelectionFg || '#ffffff';
    borderColor = s.listSelectionBorderColor || 'transparent';
    borderWidth = `${s.listSelectionBorderWidth || 0}px`;
  }
  root.style.setProperty('--list-active-bg', bg);
  root.style.setProperty('--list-active-fg', fg);
  root.style.setProperty('--list-active-border-color', borderColor);
  root.style.setProperty('--list-active-border-width', borderWidth);
};
