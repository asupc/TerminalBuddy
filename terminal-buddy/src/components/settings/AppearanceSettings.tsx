import { setTaskSummaryEnabled, useTaskSummaryStore } from '../../stores/taskSummaryStore';
import { FC, useEffect, useRef, useState } from 'react';
import { BREATHING_LIGHT_COLORS } from '../../types';
import { BarChart3, Check, Cloud, Columns2, Info, Palette, PanelRightOpen, RefreshCw, type LucideIcon } from 'lucide-react';
import {
  applyTheme,
  getTitlebarButtons,
  isAuroraSkin,
  isInstrumentSkin,
  saveTheme,
  type AppSettings,
  type AuroraHue,
  type InstrumentAccent,
  type BreathingLightColorMode,
  type DeckLayout,
  type TitlebarButtonsVisibility,
  type WorkbenchMode,
  type WorkspaceLayoutMode,
} from '../../utils/settings';

const AURORA_HUE_OPTIONS: ReadonlyArray<{ id: AuroraHue; label: string; desc: string; swatch: string }> = [
  { id: 'aurora', label: '极光青紫', desc: '冰青、蓝紫与柔粉光晕', swatch: 'linear-gradient(135deg, #38BDF8, #818CF8, #C084FC)' },
  { id: 'sunset', label: '日落霞光', desc: '暖橙、绯红与晚霞紫', swatch: 'linear-gradient(135deg, #FB923C, #F43F5E, #C084FC)' },
  { id: 'emerald', label: '翡翠秘境', desc: '薄荷绿、青碧与天蓝', swatch: 'linear-gradient(135deg, #34D399, #2DD4BF, #38BDF8)' },
  { id: 'glacier', label: '冰川蓝调', desc: '清透冰蓝与冷白光感', swatch: 'linear-gradient(135deg, #60A5FA, #38BDF8, #67E8F9)' },
];

interface AppearanceSettingsProps {
  settings: AppSettings;
  updateSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
}


type LayoutSchemeOption = WorkspaceLayoutMode | 'project-tasks';

const LayoutSchemeThumbnail: FC<{ mode: LayoutSchemeOption }> = ({ mode }) => {
  if (mode === 'unified') {
    return (
      <svg className="layout-scheme-svg" viewBox="0 0 220 118" fill="none" aria-hidden="true">
        {/* Window frame */}
        <rect x="1" y="1" width="218" height="116" rx="7" className="lst-bg" />
        {/* Top titlebar with settings button on right */}
        <rect x="1" y="1" width="218" height="14" rx="7" className="lst-chrome" />
        <rect x="1" y="9" width="218" height="6" className="lst-chrome" />
        <circle cx="10" cy="8" r="2.2" className="lst-dot-muted" />
        <rect x="17" y="5.5" width="7" height="5" rx="1.5" className="lst-accent" />
        <circle cx="195" cy="8" r="2.4" className="lst-accent" />
        <circle cx="204" cy="8" r="2" className="lst-dot-muted" />
        <circle cx="211" cy="8" r="2" className="lst-dot-muted" />
        {/* Unified Project Tree Sidebar (no extra ActivityBar) */}
        <rect x="1" y="15" width="86" height="102" className="lst-sidebar" />
        {/* Search & filter pills */}
        <rect x="7" y="20" width="74" height="7" rx="2" className="lst-input" />
        <rect x="7" y="30" width="22" height="5" rx="2.5" className="lst-accent-soft" />
        <rect x="32" y="30" width="23" height="5" rx="2.5" className="lst-muted" />
        <rect x="58" y="30" width="23" height="5" rx="2.5" className="lst-muted" />
        {/* Project 1 header */}
        <rect x="7" y="41" width="48" height="5.5" rx="1.5" className="lst-text-strong" />
        <rect x="64" y="41" width="17" height="5.5" rx="2" className="lst-accent-soft" />
        {/* Active sessions under Project 1 */}
        <rect x="9" y="50" width="72" height="11" rx="3" className="lst-selected" />
        <circle cx="15" cy="55.5" r="2.2" className="lst-dot-green" />
        <rect x="21" y="53.5" width="44" height="4" rx="1.5" className="lst-text-bright" />
        <circle cx="15" cy="67" r="2.2" className="lst-dot-amber" />
        <rect x="21" y="65" width="40" height="4" rx="1.5" className="lst-text-dim" />
        {/* Collapsible Quick Commands row */}
        <rect x="10" y="75" width="70" height="9" rx="2.5" className="lst-cmd-row" />
        <polygon points="15,77.5 19,79.5 15,81.5" className="lst-accent" />
        <rect x="23" y="77.8" width="36" height="3.5" rx="1.5" className="lst-text-dim" />
        {/* Project 2 header */}
        <rect x="7" y="90" width="42" height="5.5" rx="1.5" className="lst-text-strong" />
        <circle cx="15" cy="101.5" r="2.2" className="lst-dot-green" />
        <rect x="21" y="99.5" width="42" height="4" rx="1.5" className="lst-text-dim" />
        {/* Main content area */}
        <line x1="87" y1="15" x2="87" y2="117" className="lst-divider" />
        {/* Top-right Run Bar */}
        <rect x="88" y="15" width="131" height="16" className="lst-topbar" />
        <rect x="94" y="21" width="46" height="4.5" rx="1.5" className="lst-text-dim" />
        <rect x="155" y="18.5" width="36" height="9" rx="3" className="lst-input" />
        <rect x="194" y="18.5" width="20" height="9" rx="3" className="lst-accent" />
        <polygon points="202,21 207,23 202,25" fill="#ffffff" />
        <line x1="88" y1="31" x2="219" y2="31" className="lst-divider" />
        {/* Workspace canvas lines */}
        <rect x="98" y="40" width="84" height="6" rx="2" className="lst-text-strong" />
        <rect x="98" y="51" width="108" height="4.5" rx="1.5" className="lst-text-dim" />
        <rect x="98" y="59" width="96" height="4.5" rx="1.5" className="lst-text-dim" />
        <rect x="98" y="70" width="108" height="20" rx="4" className="lst-code-card" />
        <rect x="98" y="97" width="108" height="12" rx="4" className="lst-input" />
      </svg>
    );
  }

  if (mode === 'project-tasks') {
    return (
      <svg className="layout-scheme-svg" viewBox="0 0 220 118" fill="none" aria-hidden="true">
        {/* Window frame */}
        <rect x="1" y="1" width="218" height="116" rx="7" className="lst-bg" />
        {/* Top titlebar */}
        <rect x="1" y="1" width="218" height="14" rx="7" className="lst-chrome" />
        <rect x="1" y="9" width="218" height="6" className="lst-chrome" />
        <circle cx="10" cy="8" r="2.2" className="lst-dot-muted" />
        <circle cx="17" cy="8" r="2.2" className="lst-dot-muted" />
        <circle cx="24" cy="8" r="2.2" className="lst-dot-muted" />
        {/* Single merged sidebar: 项目与任务 */}
        <rect x="1" y="15" width="76" height="102" className="lst-sidebar" />
        <rect x="7" y="21" width="44" height="5" rx="1.5" className="lst-text-strong" />
        <rect x="57" y="20.5" width="14" height="6" rx="2" className="lst-accent-soft" />
        {/* Project 1 with grouped sessions */}
        <rect x="7" y="32" width="42" height="5" rx="1.5" className="lst-text-strong" />
        <rect x="9" y="41" width="60" height="11" rx="3" className="lst-selected" />
        <circle cx="15" cy="46.5" r="2.2" className="lst-dot-green" />
        <rect x="21" y="44.5" width="40" height="4" rx="1.5" className="lst-text-bright" />
        <circle cx="15" cy="58" r="2.2" className="lst-dot-amber" />
        <rect x="21" y="56" width="36" height="4" rx="1.5" className="lst-text-dim" />
        {/* Optional configs group */}
        <rect x="11" y="67" width="32" height="3.5" rx="1.5" className="lst-muted" />
        {/* Project 2 */}
        <rect x="7" y="79" width="38" height="5" rx="1.5" className="lst-text-strong" />
        <circle cx="15" cy="90" r="2.2" className="lst-dot-green" />
        <rect x="21" y="88" width="38" height="4" rx="1.5" className="lst-text-dim" />
        <line x1="77" y1="15" x2="77" y2="117" className="lst-divider" />
        {/* Main terminal area */}
        <rect x="87" y="24" width="84" height="5.5" rx="2" className="lst-text-strong" />
        <rect x="87" y="35" width="112" height="4.5" rx="1.5" className="lst-text-dim" />
        <rect x="87" y="43" width="98" height="4.5" rx="1.5" className="lst-text-dim" />
        <rect x="87" y="56" width="116" height="24" rx="4" className="lst-code-card" />
        <rect x="87" y="88" width="116" height="12" rx="4" className="lst-input" />
      </svg>
    );
  }

  return (
    <svg className="layout-scheme-svg" viewBox="0 0 220 118" fill="none" aria-hidden="true">
      {/* Window frame */}
      <rect x="1" y="1" width="218" height="116" rx="7" className="lst-bg" />
      {/* Top titlebar */}
      <rect x="1" y="1" width="218" height="14" rx="7" className="lst-chrome" />
      <rect x="1" y="9" width="218" height="6" className="lst-chrome" />
      <circle cx="10" cy="8" r="2.2" className="lst-dot-muted" />
      <circle cx="17" cy="8" r="2.2" className="lst-dot-muted" />
      <circle cx="24" cy="8" r="2.2" className="lst-dot-muted" />
      {/* Panel 1: ConfigNav (项目与命令) */}
      <rect x="1" y="15" width="52" height="102" className="lst-sidebar" />
      <rect x="6" y="20" width="30" height="4.5" rx="1.5" className="lst-text-strong" />
      <rect x="6" y="29" width="40" height="4" rx="1.5" className="lst-text-dim" />
      <rect x="10" y="37" width="34" height="4" rx="1.5" className="lst-muted" />
      <rect x="10" y="45" width="30" height="4" rx="1.5" className="lst-muted" />
      <rect x="6" y="56" width="36" height="4" rx="1.5" className="lst-text-dim" />
      <rect x="10" y="64" width="32" height="4" rx="1.5" className="lst-muted" />
      <line x1="53" y1="15" x2="53" y2="117" className="lst-divider" />
      {/* Panel 2: TabNav (独立会话标签栏) */}
      <rect x="54" y="15" width="52" height="102" className="lst-rail" />
      <rect x="59" y="20" width="28" height="4.5" rx="1.5" className="lst-text-strong" />
      <rect x="58" y="29" width="44" height="11" rx="3" className="lst-selected" />
      <circle cx="63" cy="34.5" r="2" className="lst-dot-green" />
      <rect x="68" y="32.5" width="28" height="4" rx="1.5" className="lst-text-bright" />
      <circle cx="63" cy="46.5" r="2" className="lst-dot-amber" />
      <rect x="68" y="44.5" width="26" height="4" rx="1.5" className="lst-text-dim" />
      <circle cx="63" cy="56.5" r="2" className="lst-dot-muted" />
      <rect x="68" y="54.5" width="24" height="4" rx="1.5" className="lst-text-dim" />
      <line x1="106" y1="15" x2="106" y2="117" className="lst-divider" />
      {/* Main terminal area */}
      <rect x="115" y="24" width="72" height="5.5" rx="2" className="lst-text-strong" />
      <rect x="115" y="35" width="90" height="4.5" rx="1.5" className="lst-text-dim" />
      <rect x="115" y="43" width="78" height="4.5" rx="1.5" className="lst-text-dim" />
      <rect x="115" y="55" width="92" height="24" rx="4" className="lst-code-card" />
      <rect x="115" y="87" width="92" height="12" rx="4" className="lst-input" />
    </svg>
  );
};

const INSTRUMENT_ACCENT_OPTIONS: ReadonlyArray<{ id: InstrumentAccent; label: string; desc: string; swatch: string }> = [
  { id: 'cyan', label: '冰青仪表', desc: '标准示波器冰青，状态色无干扰', swatch: '#4CC9E0' },
  { id: 'cobalt', label: '钴蓝信号', desc: '冷峻钴蓝交互强调与焦点环', swatch: '#3B82F6' },
  { id: 'phosphor', label: '磷光绿辉', desc: 'CRT 磷光绿，低面积点缀', swatch: '#22C55E' },
  { id: 'amber', label: '琥珀校准', desc: '校准琥珀黄，运行绿语义不变', swatch: '#F59E0B' },
];

export const AppearanceSettings: FC<AppearanceSettingsProps> = ({ settings, updateSetting }) => {
  const [effectiveSkinAttr, setEffectiveSkinAttr] = useState<string | null>(() => document.documentElement.getAttribute('data-skin'));
  useEffect(() => {
    const syncSkin = () => setEffectiveSkinAttr(document.documentElement.getAttribute('data-skin'));
    window.addEventListener('app-theme-changed', syncSkin);
    return () => window.removeEventListener('app-theme-changed', syncSkin);
  }, []);
  const auroraActive = isAuroraSkin(effectiveSkinAttr);
  const instrumentActive = isInstrumentSkin(effectiveSkinAttr);
  // 自定义列表选中色的文本框允许输入中间态，但失焦时必须回退到最近一次合法颜色，
  // 否则非法值会直接写进设置并被 CSS 静默忽略。
  const lastValidColors = useRef({
    listSelectionBg: settings.listSelectionBg,
    listSelectionFg: settings.listSelectionFg,
    listSelectionBorderColor: settings.listSelectionBorderColor,
  });
  const isValidColor = (value: string) => /^#[0-9a-fA-F]{6}$/.test(value) || /^#[0-9a-fA-F]{3}$/.test(value);
  const updateColorText = (
    key: 'listSelectionBg' | 'listSelectionFg' | 'listSelectionBorderColor',
    value: string,
    commit: boolean,
  ) => {
    if (isValidColor(value)) {
      lastValidColors.current[key] = value;
      updateSetting(key, value);
    } else if (commit) {
      updateSetting(key, lastValidColors.current[key]);
    } else {
      updateSetting(key, value);
    }
  };
  const summaryEnabled = useTaskSummaryStore(state => state.enabled);
  const summarySaving = useTaskSummaryStore(state => state.saving);
  const summaryError = useTaskSummaryStore(state => state.error);
  return (
    <div className="settings-general">
      {/* 卡片组 1: 界面布局与主题 */}
      <div className="settings-card-group">
        <div className="card-group-header">
          <span className="card-group-title">界面布局与主题</span>
        </div>

        <div className="settings-row settings-row--column">
          <div className="settings-row-info">
            <div className="settings-row-title">工作区界面方案</div>
            <p className="settings-row-desc">自由切换「项目一体树」「项目与任务视图」与「经典分栏模式」，切换后立即生效，原有配置与会话保持不变。</p>
          </div>
          <div className="layout-scheme-grid" role="radiogroup" aria-label="工作区界面方案">
            {([
              {
                id: 'unified' as const,
                title: '项目一体树（新版）',
                badge: '推荐',
                desc: '以项目为中心整合激活会话与折叠快捷命令，移除多余导航栏，设置保留在标题栏，右上角常驻一键运行栏。',
              },
              {
                id: 'project-tasks' as const,
                title: '项目与任务视图',
                badge: '实验',
                desc: '隐藏独立的会话标签导航，将「项目与命令」切换为「项目与任务」，已打开的会话直接归类到对应项目下。',
              },
              {
                id: 'classic' as const,
                title: '经典分栏模式',
                badge: '原有 UI',
                desc: '保留独立的项目与命令栏、会话标签栏，以及默认 / 侧边栏样式切换。',
              },
            ]).map(item => {
              const currentScheme: LayoutSchemeOption = settings.workspaceLayoutMode === 'unified'
                ? 'unified'
                : settings.experimentalProjectTasks
                  ? 'project-tasks'
                  : 'classic';
              const active = currentScheme === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`layout-scheme-card${active ? ' active' : ''}`}
                  onClick={() => {
                    if (item.id === 'unified') {
                      updateSetting('workspaceLayoutMode', 'unified');
                    } else if (item.id === 'project-tasks') {
                      updateSetting('workspaceLayoutMode', 'classic');
                      updateSetting('experimentalProjectTasks', true);
                    } else {
                      updateSetting('workspaceLayoutMode', 'classic');
                      updateSetting('experimentalProjectTasks', false);
                    }
                  }}
                >
                  <div className="layout-scheme-thumb">
                    <LayoutSchemeThumbnail mode={item.id} />
                  </div>
                  <div className="layout-scheme-meta">
                    <div className="layout-scheme-head">
                      <span className="layout-scheme-title">{item.title}</span>
                      <span className={`layout-scheme-badge${active ? ' active' : ''}`}>
                        {active ? (
                          <>
                            <Check size={11} strokeWidth={2.5} aria-hidden="true" />
                            <span>当前使用</span>
                          </>
                        ) : item.badge}
                      </span>
                    </div>
                    <p className="layout-scheme-desc">{item.desc}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {settings.workspaceLayoutMode === 'classic' && settings.experimentalProjectTasks && (
          <div className="settings-row">
            <div className="settings-row-info">
              <div className="settings-row-title">是否在项目下展示配置</div>
              <p className="settings-row-desc">
                仅在「项目与任务」视图中生效。开启后，项目展开时会显示「配置」分组。
              </p>
            </div>
            <div className="settings-row-ctrl">
              <label className="settings-toggle">
                <input
                  type="checkbox"
                  checked={settings.showProjectConfigs}
                  onChange={(e) => updateSetting('showProjectConfigs', e.target.checked)}
                />
                <span className="settings-sr-only">是否在项目下展示配置</span>
              </label>
            </div>
          </div>
        )}

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">显示任务摘要</div>
            <p className="settings-row-desc">在窗口标题和会话标签中显示当前 Claude / Codex 会话摘要，方便区分同一项目的多个任务。默认关闭；尚无摘要时显示原名称。</p>
            {summaryError && <p className="settings-row-desc" role="alert">{summaryError}</p>}
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input type="checkbox" checked={summaryEnabled} disabled={summarySaving}
                onChange={event => { void setTaskSummaryEnabled(event.target.checked); }} />
              <span className="settings-sr-only">显示任务摘要</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">显示底部状态栏</div>
            <p className="settings-row-desc">在窗口底部常驻显示当前会话、工作目录、Git 与 Web 服务状态；按 F11 全屏时自动隐藏。</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                aria-label="显示底部状态栏"
                checked={settings.showStatusBar}
                onChange={event => updateSetting('showStatusBar', event.target.checked)}
              />
            </label>
          </div>
        </div>


        <div className="settings-row settings-row-titlebar-icons">
          <div className="settings-row-info">
            <div className="settings-row-title">标题栏快捷图标</div>
            <p className="settings-row-desc">控制窗口右上角标题栏中各个功能图标的显示或隐藏，默认全部显示。</p>
          </div>
          <div className="titlebar-icons-grid">
            {([
              ['workspaceSwitcher', '本地/远程切换', Cloud],
              ['checkUpdate', '检查更新', RefreshCw],
              ['aiUsage', 'AI 用量', BarChart3],
              ['splitMode', '分屏', Columns2],
              ['rightHistory', '会话历史', PanelRightOpen],
              ['themePicker', '皮肤设置', Palette],
              ['about', '关于', Info],
            ] as ReadonlyArray<[keyof TitlebarButtonsVisibility, string, LucideIcon]>).map(([key, label, Icon]) => {
              const current = getTitlebarButtons(settings);
              const checked = current[key];
              return (
                <div key={key} className={`titlebar-icon-toggle-card${checked ? ' active' : ''}`}>
                  <span className="titlebar-icon-toggle-meta">
                    <Icon size={14} aria-hidden="true" />
                    <span>{label}</span>
                  </span>
                  <label className="settings-toggle">
                    <input
                      type="checkbox"
                      aria-label={`显示${label}`}
                      checked={checked}
                      onChange={event => updateSetting('titlebarButtons', {
                        ...current,
                        [key]: event.target.checked,
                      })}
                    />
                  </label>
                </div>
              );
            })}
          </div>
        </div>

        {settings.workspaceLayoutMode === 'classic' && (
        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">经典模式 UI 样式</div>
            <p className="settings-row-desc">侧边栏样式参考 VS Code，将项目与命令、文件与 Git、会话标签、Claude Code 会话和设置入口集中到左侧</p>
          </div>
          <div className="settings-row-ctrl">
            <div className="breathing-light-mode-options ui-style-options" role="radiogroup" aria-label="UI 样式">
              <label className={`breathing-light-mode ${settings.uiStyle === 'default' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="uiStyle"
                  value="default"
                  checked={settings.uiStyle === 'default'}
                  onChange={() => updateSetting('uiStyle', 'default')}
                />
                <span>默认</span>
              </label>
              <label className={`breathing-light-mode ${settings.uiStyle === 'sidebar' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="uiStyle"
                  value="sidebar"
                  checked={settings.uiStyle === 'sidebar'}
                  onChange={() => updateSetting('uiStyle', 'sidebar')}
                />
                <span>侧边栏</span>
              </label>
            </div>
          </div>
        </div>
        )}

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">终端跟随应用主题</div>
            <p className="settings-row-desc">开启后终端配色随应用主题切换（浅色模式→浅色底）；在连接配置里单独选择了其他配色的连接不受影响</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.terminalFollowAppTheme}
                onChange={(e) => updateSetting('terminalFollowAppTheme', e.target.checked)}
              />
              <span className="settings-sr-only">终端跟随应用主题</span>
            </label>
          </div>
        </div>
      </div>

      {/* 卡片组: 极光浮岛（Aurora）专属氛围与性能 */}
      <div className="settings-card-group aurora-appearance-group">
        <div className="card-group-header">
          <span className="card-group-title">极光浮岛（Aurora）专属氛围</span>
        </div>
        <div className="settings-row settings-row--column">
          <div className="settings-row-info">
            <div className="settings-row-title">极光环境色氛围</div>
            <p className="settings-row-desc">
              仅对「极光浮岛 · 深空」与「极光浮岛 · 晨雾」皮肤生效。调整背景极光光斑色与选中胶囊色彩，按钮始终使用高对比深色渐变。
            </p>
            {!auroraActive && (
              <p className="settings-row-desc" style={{ color: 'var(--accent)', marginTop: 4 }}>
                当前未启用极光浮岛皮肤，设置已保存；可在标题栏皮肤图标中切换，或点击下方按钮立即试用。
              </p>
            )}
          </div>
          <div className="aurora-hue-grid" role="radiogroup" aria-label="极光环境色氛围">
            {AURORA_HUE_OPTIONS.map(option => {
              const active = (settings.auroraHue ?? 'aurora') === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`aurora-hue-card${active ? ' active' : ''}`}
                  onClick={() => updateSetting('auroraHue', option.id)}
                >
                  <span className="aurora-hue-swatch" style={{ background: option.swatch }} aria-hidden="true" />
                  <span className="aurora-hue-meta">
                    <span className="aurora-hue-label">{option.label}</span>
                    {active && <Check size={13} aria-hidden="true" />}
                  </span>
                  <span className="aurora-hue-desc">{option.desc}</span>
                </button>
              );
            })}
          </div>
          {!isAuroraSkin(document.documentElement.getAttribute('data-skin')) && (
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <button
                type="button"
                className="btn-secondary"
                style={{ minHeight: 28, fontSize: 12, borderRadius: 999, padding: '0 14px' }}
                onClick={() => {
                  saveTheme('aurora');
                  applyTheme('aurora');
                }}
              >
                立即启用极光浮岛 · 深空
              </button>
              <button
                type="button"
                className="btn-secondary"
                style={{ minHeight: 28, fontSize: 12, borderRadius: 999, padding: '0 14px' }}
                onClick={() => {
                  saveTheme('aurora-light');
                  applyTheme('aurora-light');
                }}
              >
                立即启用极光浮岛 · 晨雾
              </button>
            </div>
          )}
        </div>
        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">低负载纯色模式（省电）</div>
            <p className="settings-row-desc">
              关闭浮岛毛玻璃模糊并提高背板不透明度，适合远程桌面、集显或高负载场景；界面浮岛几何与胶囊样式保持不变。
            </p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                aria-label="极光浮岛低负载纯色模式"
                checked={Boolean(settings.auroraLowPerf)}
                onChange={e => updateSetting('auroraLowPerf', e.target.checked)}
              />
            </label>
          </div>
        </div>
      </div>

      {/* 卡片组: 精密仪器（Instrument）校准 */}
      <div className="settings-card-group instrument-appearance-group">
        <div className="card-group-header">
          <span className="card-group-title">精密仪器（Instrument）校准</span>
        </div>
        <div className="settings-row settings-row--column">
          <div className="settings-row-info">
            <div className="settings-row-title">强调色校准</div>
            <p className="settings-row-desc">
              仅对「精密仪器 · 暗室」与「精密仪器 · 白昼」皮肤生效。只调整交互强调色与焦点环，运行绿、审批琥珀、危险红等状态语义保持固定。终端测量屏始终为实色暗屏。
            </p>
            {!instrumentActive && (
              <p className="settings-row-desc" style={{ color: 'var(--accent)', marginTop: 4 }}>
                当前未启用精密仪器皮肤，设置已保存；可点击下方按钮立即切换体验。
              </p>
            )}
          </div>
          <div className="instrument-accent-grid" role="radiogroup" aria-label="精密仪器强调色校准">
            {INSTRUMENT_ACCENT_OPTIONS.map(option => {
              const active = (settings.instrumentAccent ?? 'cyan') === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`instrument-accent-card${active ? ' active' : ''}`}
                  onClick={() => updateSetting('instrumentAccent', option.id)}
                >
                  <span className="instrument-accent-swatch" style={{ background: option.swatch }} aria-hidden="true" />
                  <span className="instrument-accent-meta">
                    <span className="instrument-accent-label">{option.label}</span>
                    {active && <Check size={13} aria-hidden="true" />}
                  </span>
                  <span className="instrument-accent-desc">{option.desc}</span>
                </button>
              );
            })}
          </div>
          {!instrumentActive && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary instrument-enable-btn"
                onClick={() => {
                  saveTheme('instrument');
                  applyTheme('instrument');
                }}
              >
                立即启用精密仪器 · 暗室
              </button>
              <button
                type="button"
                className="btn-secondary instrument-enable-btn"
                onClick={() => {
                  saveTheme('instrument-light');
                  applyTheme('instrument-light');
                }}
              >
                立即启用精密仪器 · 白昼
              </button>
            </div>
          )}
        </div>
        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">紧凑读数密度</div>
            <p className="settings-row-desc">收窄左导航宽度、压缩会话行内边距并降低标签与运行栏高度，在单屏内呈现更多并行读数。</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                aria-label="精密仪器紧凑读数密度"
                checked={Boolean(settings.instrumentCompact)}
                onChange={e => updateSetting('instrumentCompact', e.target.checked)}
              />
            </label>
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">右侧上下文检查器</div>
            <p className="settings-row-desc">在精密仪器皮肤下于右侧显示「变更 / 历史 / 遥测」常驻检查器，方便随时核对未提交改动、历史会话与上下文用量。</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                aria-label="显示上下文检查器"
                checked={settings.instrumentInspector !== false}
                onChange={e => updateSetting('instrumentInspector', e.target.checked)}
              />
            </label>
          </div>
        </div>
      </div>

      {/* 卡片组: 并行指挥舱（Command Deck）工作台 */}
      <div className="settings-card-group command-deck-appearance-group">
        <div className="card-group-header">
          <span className="card-group-title">并行指挥舱（Command Deck）工作台</span>
        </div>
        <div className="settings-row settings-row--column">
          <div className="settings-row-info">
            <div className="settings-row-title">工作台模式</div>
            <p className="settings-row-desc">
              并行指挥舱提供跨项目 Bento 看板、全局审批收件箱与专注单会话三栏。它与配色皮肤解耦，切换工作台不会重启终端或丢失对话。
            </p>
          </div>
          <div className="pd-setting-grid" role="radiogroup" aria-label="工作台模式">
            {([
              { id: 'standard' as WorkbenchMode, title: '经典工作台', desc: '保留当前导航树、标签与终端/对话布局，适合单线深度操作。' },
              { id: 'parallel-deck' as WorkbenchMode, title: '并行指挥舱', desc: '跨会话审批聚合、Bento 多卡态势、专注三栏与手机审批 Tab。' },
            ]).map(opt => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={(settings.workbenchMode ?? 'standard') === opt.id}
                className={`pd-setting-card${(settings.workbenchMode ?? 'standard') === opt.id ? ' active' : ''}`}
                onClick={() => updateSetting('workbenchMode', opt.id)}
              >
                <strong>{(settings.workbenchMode ?? 'standard') === opt.id && <Check size={13} />}{opt.title}</strong>
                <span>{opt.desc}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="settings-row settings-row--column">
          <div className="settings-row-info">
            <div className="settings-row-title">看板默认布局预设</div>
            <p className="settings-row-desc">进入并行指挥舱「看板」视图时默认采用的卡片排布，也可在看板头部随时切换。</p>
          </div>
          <div className="pd-setting-grid cols-3" role="radiogroup" aria-label="看板默认布局预设">
            {([
              { id: 'bento' as DeckLayout, title: '标准 Bento', desc: '主会话卡 + 收件箱 + 终端实况 + 变更摘要均衡排布。' },
              { id: 'inbox' as DeckLayout, title: '审批优先', desc: '审批收件箱放大为主区域，适合集中清审批队列。' },
              { id: 'wall' as DeckLayout, title: '监控墙', desc: '多卡片紧凑并列，方便同时观察多条并行线路。' },
            ]).map(opt => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={(settings.deckLayout ?? 'bento') === opt.id}
                className={`pd-setting-card${(settings.deckLayout ?? 'bento') === opt.id ? ' active' : ''}`}
                onClick={() => updateSetting('deckLayout', opt.id)}
              >
                <strong>{(settings.deckLayout ?? 'bento') === opt.id && <Check size={13} />}{opt.title}</strong>
                <span>{opt.desc}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">指挥舱紧凑卡片密度</div>
            <p className="settings-row-desc">收窄卡片内边距与行间距，在单屏内同时显示更多审批项与卡片。</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                aria-label="指挥舱紧凑卡片密度"
                checked={(settings.deckDensity ?? 'standard') === 'compact'}
                onChange={e => updateSetting('deckDensity', e.target.checked ? 'compact' : 'standard')}
              />
            </label>
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">指挥舱配色皮肤</div>
            <p className="settings-row-desc">夜幕指挥舱（深紫哑光）与日光作战室（浅紫白卡片）可独立使用，无需切换工作台模式。</p>
          </div>
          <div className="settings-row-ctrl" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-secondary instrument-enable-btn"
              onClick={() => {
                saveTheme('command-deck');
                applyTheme('command-deck');
              }}
            >
              启用夜幕指挥舱
            </button>
            <button
              type="button"
              className="btn-secondary instrument-enable-btn"
              onClick={() => {
                saveTheme('command-deck-light');
                applyTheme('command-deck-light');
              }}
            >
              启用日光作战室
            </button>
          </div>
        </div>
      </div>

      {/* 卡片组 2: 指示灯与色彩 */}
      <div className="settings-card-group">
        <div className="card-group-header">
          <span className="card-group-title">活动指示灯与色彩</span>
        </div>

        <div className="settings-row settings-row--wrap-ctrl" style={{ alignItems: 'flex-start' }}>
          <div className="settings-row-info">
            <div className="settings-row-title">活动指示灯颜色</div>
            <p className="settings-row-desc">终端执行命令时指示灯使用的颜色</p>
          </div>
          <div className="settings-row-ctrl" style={{ flexDirection: 'column', alignItems: 'flex-end', gap: 8 }}>
            <div className="breathing-light-mode-options">
              <label className={`breathing-light-mode ${settings.breathingLightColorMode === 'tab' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="breathingLightColorMode"
                  checked={settings.breathingLightColorMode === 'tab'}
                  onChange={() => updateSetting('breathingLightColorMode', 'tab' as BreathingLightColorMode)}
                />
                <span>跟随选项卡颜色</span>
              </label>
              <label className={`breathing-light-mode ${settings.breathingLightColorMode === 'custom' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="breathingLightColorMode"
                  checked={settings.breathingLightColorMode === 'custom'}
                  onChange={() => updateSetting('breathingLightColorMode', 'custom' as BreathingLightColorMode)}
                />
                <span>自定义颜色</span>
              </label>
            </div>
            {settings.breathingLightColorMode === 'custom' && (
              <div className="tab-color-options">
                {BREATHING_LIGHT_COLORS.map((c) => (
                  <label
                    key={c.id}
                    className={`tab-color-chip ${settings.breathingLightCustomColor === c.color ? 'active' : ''}`}
                  >
                    <input
                      type="radio"
                      name="breathingLightCustomColor"
                      checked={settings.breathingLightCustomColor === c.color}
                      onChange={() => updateSetting('breathingLightCustomColor', c.color)}
                    />
                    <span className="tab-color-swatch" style={{ background: c.color }} />
                    {c.name}
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 卡片组 3: 列表选中与字号 */}
      <div className="settings-card-group">
        <div className="card-group-header">
          <span className="card-group-title">列表样式与字号</span>
        </div>

        <div className="settings-row settings-row--wrap-ctrl" style={{ alignItems: 'flex-start' }}>
          <div className="settings-row-info">
            <div className="settings-row-title">列表选中样式</div>
            <p className="settings-row-desc">项目与命令、文件与 Git 面板中被选中列表条目的配色</p>
            <div className="selection-preview-wrap">
              <div
                className="selection-preview-pill"
                style={{
                  background: 'var(--list-active-bg)',
                  color: 'var(--list-active-fg)',
                  boxShadow: 'inset 0 0 0 var(--list-active-border-width) var(--list-active-border-color)',
                }}
              >
                <span style={{ fontWeight: 600 }}>SSH</span>
                <span>示例选中条目（实时预览）</span>
              </div>
            </div>
          </div>
          <div className="settings-row-ctrl" style={{ flexDirection: 'column', alignItems: 'flex-end', gap: 8 }}>
            <div className="breathing-light-mode-options">
              <label className={`breathing-light-mode ${settings.listSelectionStyle === 'default' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="listSelectionStyle"
                  checked={settings.listSelectionStyle === 'default'}
                  onChange={() => updateSetting('listSelectionStyle', 'default')}
                />
                <span>默认样式（灰）</span>
              </label>
              <label className={`breathing-light-mode ${settings.listSelectionStyle === 'idea' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="listSelectionStyle"
                  checked={settings.listSelectionStyle === 'idea'}
                  onChange={() => updateSetting('listSelectionStyle', 'idea')}
                />
                <span>IDEA样式（蓝）</span>
              </label>
              <label className={`breathing-light-mode ${settings.listSelectionStyle === 'custom' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="listSelectionStyle"
                  checked={settings.listSelectionStyle === 'custom'}
                  onChange={() => updateSetting('listSelectionStyle', 'custom')}
                />
                <span>自定义</span>
              </label>
            </div>

            {settings.listSelectionStyle === 'custom' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                <div className="color-slot">
                  <label>背景色</label>
                  <div className="color-input-wrap">
                    <input
                      type="color"
                      value={settings.listSelectionBg}
                      onChange={(e) => updateSetting('listSelectionBg', e.target.value)}
                    />
                    <input
                      type="text"
                      value={settings.listSelectionBg}
                      onChange={(e) => updateColorText('listSelectionBg', e.target.value, false)}
                      onBlur={(e) => updateColorText('listSelectionBg', e.target.value, true)}
                    />
                  </div>
                </div>
                <div className="color-slot">
                  <label>字体色</label>
                  <div className="color-input-wrap">
                    <input
                      type="color"
                      value={settings.listSelectionFg}
                      onChange={(e) => updateSetting('listSelectionFg', e.target.value)}
                    />
                    <input
                      type="text"
                      value={settings.listSelectionFg}
                      onChange={(e) => updateColorText('listSelectionFg', e.target.value, false)}
                      onBlur={(e) => updateColorText('listSelectionFg', e.target.value, true)}
                    />
                  </div>
                </div>
                <div className="color-slot">
                  <label>边框色</label>
                  <div className="color-input-wrap">
                    <input
                      type="color"
                      value={settings.listSelectionBorderColor}
                      onChange={(e) => updateSetting('listSelectionBorderColor', e.target.value)}
                    />
                    <input
                      type="text"
                      value={settings.listSelectionBorderColor}
                      onChange={(e) => updateColorText('listSelectionBorderColor', e.target.value, false)}
                      onBlur={(e) => updateColorText('listSelectionBorderColor', e.target.value, true)}
                    />
                  </div>
                </div>
                <div className="color-slot">
                  <label>边框宽度</label>
                  <input
                    type="number"
                    min={0}
                    max={10}
                    step={1}
                    value={settings.listSelectionBorderWidth}
                    onChange={(e) => updateSetting('listSelectionBorderWidth', Math.max(0, Number(e.target.value) || 0))}
                    style={{ width: 60 }}
                  />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)', marginLeft: 4 }}>px</span>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">终端字号</div>
            <p className="settings-row-desc">
              单屏 / 一分二 / 四分屏三种模式下使用的 xterm 字号（默认 14 / 12 / 11 px）
            </p>
          </div>
          <div className="settings-row-ctrl">
            <div className="settings-font-size-list">
              {(
                [
                  { key: 'terminalFontSizeOff', label: '单屏', defaultValue: 14 },
                  { key: 'terminalFontSize2x1', label: '一分二', defaultValue: 12 },
                  { key: 'terminalFontSize2x2', label: '四分屏', defaultValue: 11 },
                ] as const
              ).map((row) => {
                const value = settings[row.key];
                return (
                  <div key={row.key} className="settings-number-row" style={{ gap: 6 }}>
                    <span className="settings-number-label" style={{ flex: '0 0 56px' }}>{row.label}</span>
                    <input
                      className="tb-input"
                      type="number"
                      min={8}
                      max={32}
                      step={1}
                      value={value}
                      style={{ width: 58, textAlign: 'center' }}
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        if (raw === '' || raw === '-') {
                          updateSetting(row.key, row.defaultValue);
                          return;
                        }
                        const num = Number(raw);
                        const next = Number.isFinite(num) && num > 0
                          ? Math.max(8, Math.min(32, Math.round(num)))
                          : row.defaultValue;
                        updateSetting(row.key, next);
                      }}
                    />
                    <span className="settings-number-unit">px</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
