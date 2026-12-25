import { FC, useEffect, useState } from 'react';
import { isBrowserClient } from '../../services/platform';
import { saveCloseBehavior, saveEnableTabNavigation, saveSingleInstance, saveLaunchAtLogin, saveLaunchWindowMode, saveTerminalLoadingMode, saveNativeChatSessions, saveAgentAutoArchive, saveAgentIdleRecycle, getDefaultTerminalStatus, setDefaultTerminalEnabled, getWebApiStatus, type VsCodeTerminalSupport, type DefaultTerminalStatus } from '../../services/tauri';
import { useAppStore } from '../../stores/appStore';
import { showAlert } from '../../services/dialog';
import { AGENT_CHAT_WIDTH_MAX, AGENT_CHAT_WIDTH_MIN, AGENT_CHAT_WIDTH_PRESETS, NATIVE_CHAT_FONT_SIZE_MAX, NATIVE_CHAT_FONT_SIZE_MIN, NATIVE_CHAT_FONT_SIZE_PRESETS, clampAgentChatWidth, clampNativeChatFontSize, type AppSettings } from '../../utils/settings';
import './SettingsAccessibility.css';

interface BehaviorSettingsProps {
  settings: AppSettings;
  updateSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  vsCodeSupport: VsCodeTerminalSupport | null;
}

const MARKDOWN_VIEW_MODE_OPTIONS: { value: AppSettings['markdownDefaultViewMode']; label: string; title: string }[] = [
  { value: 'source', label: '源码', title: '打开时只显示 Markdown 源文本' },
  { value: 'split', label: '分屏', title: '打开时源码与预览并排显示' },
  { value: 'preview', label: '预览', title: '打开时只显示渲染后的预览' },
];



export const BehaviorSettings: FC<BehaviorSettingsProps> = ({ settings, updateSetting, vsCodeSupport }) => {
  const vsCodeAvailable = vsCodeSupport?.available === true;
  const showToast = useAppStore(s => s.showToast);
  // 天数输入先存草稿，失焦/回车时才提交，避免逐字符触发后端归档任务。
  const [autoArchiveDays, setAutoArchiveDays] = useState(String(settings.agentAutoArchiveDays));
  useEffect(() => {
    setAutoArchiveDays(String(settings.agentAutoArchiveDays));
  }, [settings.agentAutoArchiveDays]);
  const reportArchive = (result: { claude: number; codex: number }, justEnabled: boolean) => {
    const total = result.claude + result.codex;
    if (total > 0) showToast(`已自动归档 ${total} 个会话`, 'success');
    else if (justEnabled) showToast('已开启自动归档，当前没有需要归档的会话', 'success');
  };
  const toggleAutoArchive = (enabled: boolean) => {
    updateSetting('agentAutoArchiveEnabled', enabled);
    saveAgentAutoArchive(enabled, settings.agentAutoArchiveDays)
      .then(result => reportArchive(result, enabled))
      .catch(error => showToast(`保存自动归档设置失败：${String(error)}`, 'error'));
  };
  const commitAutoArchiveDays = (raw: string) => {
    const parsed = Number(raw);
    const days = raw.trim() !== '' && Number.isFinite(parsed)
      ? Math.min(3650, Math.max(1, Math.round(parsed)))
      : settings.agentAutoArchiveDays;
    setAutoArchiveDays(String(days));
    if (days === settings.agentAutoArchiveDays) return;
    updateSetting('agentAutoArchiveDays', days);
    saveAgentAutoArchive(settings.agentAutoArchiveEnabled, days)
      .then(result => reportArchive(result, false))
      .catch(error => showToast(`保存自动归档设置失败：${String(error)}`, 'error'));
  };
  const [idleRecycleHours, setIdleRecycleHours] = useState(String(settings.agentIdleRecycleHours));
  const [savingIdleRecycle, setSavingIdleRecycle] = useState(false);
  useEffect(() => {
    setIdleRecycleHours(String(settings.agentIdleRecycleHours));
  }, [settings.agentIdleRecycleHours]);
  const saveIdleRecycle = async (enabled: boolean, hours: number) => {
    setSavingIdleRecycle(true);
    try {
      await saveAgentIdleRecycle(enabled, hours);
      updateSetting('agentIdleRecycleEnabled', enabled);
      updateSetting('agentIdleRecycleHours', hours);
    } catch (error) {
      setIdleRecycleHours(String(settings.agentIdleRecycleHours));
      showToast(`保存空闲进程回收设置失败：${String(error)}`, 'error');
    } finally {
      setSavingIdleRecycle(false);
    }
  };
  const commitIdleRecycleHours = (raw: string) => {
    const parsed = Number(raw);
    const hours = raw.trim() !== '' && Number.isFinite(parsed)
      ? Math.min(24, Math.max(1, Math.round(parsed)))
      : settings.agentIdleRecycleHours;
    setIdleRecycleHours(String(hours));
    if (hours !== settings.agentIdleRecycleHours) {
      void saveIdleRecycle(settings.agentIdleRecycleEnabled, hours);
    }
  };
  // 默认终端状态自管（不进 localStorage 镜像）：注册表是唯一权威来源。
  const [defaultTerminal, setDefaultTerminal] = useState<DefaultTerminalStatus | null>(null);
  // Web API 默认开启，但没有密码时 HTTP 服务不会启动：首次使用给出明确引导。
  const [webApiStatus, setWebApiStatus] = useState<{ enabled: boolean; hasPassword: boolean } | null>(null);
  useEffect(() => {
    getDefaultTerminalStatus().then(setDefaultTerminal).catch(console.error);
    getWebApiStatus().then(setWebApiStatus).catch(() => {});
  }, []);
  const toggleDefaultTerminal = async (value: boolean) => {
    try {
      setDefaultTerminal(await setDefaultTerminalEnabled(value));
    } catch (error) {
      await showAlert(String(error), '默认终端');
      // 开关写入失败：重新拉真实状态回滚 UI
      getDefaultTerminalStatus().then(setDefaultTerminal).catch(console.error);
    }
  };
  return (
    <div className="settings-general">
      {/* 卡片组 1: 终端加载与系统接管 */}
      <div className="settings-card-group">
        <div className="card-group-header">
          <span className="card-group-title">终端内核与加载</span>
          {vsCodeSupport !== null && (
            <span className={`s-status-chip ${vsCodeSupport.available ? 'ok' : 'muted'}`}>
              {vsCodeSupport.available
                ? (vsCodeSupport.nodeVersion ? `Node ${vsCodeSupport.nodeVersion} 可用` : 'Node 可用')
                : 'VS Code 宿主不可用'}
            </span>
          )}
        </div>
        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">终端加载方案</div>
            <p className={`settings-row-desc terminal-loading-support ${vsCodeSupport?.available ? 'available' : 'unavailable'}`}>
              {vsCodeSupport === null
                ? '正在检测系统 Node.js 和 VS Code 终端插件...'
                : vsCodeSupport.available
                  ? `${vsCodeSupport.reason}，可以启用 VS Code 模式。`
                  : `VS Code 模式不可用：${vsCodeSupport.reason}`}
            </p>
          </div>
          <div className="settings-row-ctrl">
            <div className="breathing-light-mode-options" role="radiogroup" aria-label="终端加载方案">
              <label className={`breathing-light-mode ${settings.terminalLoadingMode === 'default' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="terminalLoadingMode"
                  checked={settings.terminalLoadingMode === 'default'}
                  onChange={() => {
                    updateSetting('terminalLoadingMode', 'default');
                    saveTerminalLoadingMode('default').catch(console.error);
                  }}
                />
                <span>默认</span>
              </label>
              <label
                className={`breathing-light-mode ${settings.terminalLoadingMode === 'vsCode' ? 'active' : ''} ${vsCodeAvailable ? '' : 'disabled'}`}
                title={vsCodeSupport?.reason || '正在检测系统 Node.js'}
              >
                <input
                  type="radio"
                  name="terminalLoadingMode"
                  checked={settings.terminalLoadingMode === 'vsCode'}
                  disabled={!vsCodeAvailable}
                  onChange={() => {
                    updateSetting('terminalLoadingMode', 'vsCode');
                    saveTerminalLoadingMode('vsCode').catch(console.error);
                  }}
                />
                <span>VS Code</span>
              </label>
            </div>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">
              默认终端（实验）
              {defaultTerminal && (
                <span className={`s-status-chip ${defaultTerminal.enabled ? 'ok' : 'muted'}`}>
                  {defaultTerminal.enabled ? '已接管' : '未接管'}
                </span>
              )}
            </div>
            <p className="settings-row-desc">
              开启后，双击 .bat、Win+R 运行 cmd 等新的控制台程序将在 TerminalBuddy 新标签页中打开。
              当前状态：{defaultTerminal?.description ?? '检测中…'}
            </p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={defaultTerminal?.enabled ?? false}
                disabled={isBrowserClient()}
                onChange={(e) => {
                  toggleDefaultTerminal(e.target.checked);
                }}
              />
              <span className="settings-sr-only">默认终端</span>
            </label>
          </div>
        </div>
      </div>

      {/* 卡片组 2: 新会话形态 */}
      <div className="settings-card-group">
        <div className="card-group-header">
          <span className="card-group-title">AI 会话</span>
        </div>
        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">新会话形态</div>
            <p className="settings-row-desc">
              只影响之后新建的会话：原生会话是独立 CLI 进程，支持斜杠命令、Skill、审批卡与排队插话；
              终端接力在真实终端里运行 Agent，只提供只读镜像与受限回复，与手机共用同一 PTY。
            </p>
          </div>
          <div className="settings-row-ctrl">
            <div className="breathing-light-mode-options" role="radiogroup" aria-label="新会话形态">
              <label className={`breathing-light-mode ${settings.nativeChatSessions ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="nativeChatSessions"
                  checked={settings.nativeChatSessions}
                  onChange={() => {
                    updateSetting('nativeChatSessions', true);
                    saveNativeChatSessions(true).catch(console.error);
                  }}
                />
                <span>原生会话</span>
              </label>
              <label className={`breathing-light-mode ${settings.nativeChatSessions ? '' : 'active'}`}>
                <input
                  type="radio"
                  name="nativeChatSessions"
                  checked={!settings.nativeChatSessions}
                  onChange={() => {
                    updateSetting('nativeChatSessions', false);
                    saveNativeChatSessions(false).catch(console.error);
                  }}
                />
                <span>终端接力</span>
              </label>
            </div>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">对话内容宽度</div>
            <p className="settings-row-desc">
              调整原生 AI 会话消息正文与输入框的宽度，100% 时直接左右两边对齐；也可在会话右上角随时切换。
            </p>
          </div>
          <div className="settings-row-ctrl">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <input
                type="range"
                min={AGENT_CHAT_WIDTH_MIN}
                max={AGENT_CHAT_WIDTH_MAX}
                step={1}
                value={clampAgentChatWidth(settings.agentChatWidth)}
                aria-label="对话内容宽度百分比"
                onChange={e => updateSetting('agentChatWidth', clampAgentChatWidth(Number(e.target.value)))}
                style={{ width: 150, accentColor: 'var(--accent)', cursor: 'pointer' }}
              />
              <span style={{ minWidth: 40, fontFamily: 'var(--font-mono, monospace)', fontSize: 12, color: 'var(--text-primary)' }}>
                {clampAgentChatWidth(settings.agentChatWidth)}%
              </span>
              <div className="breathing-light-mode-options">
                {AGENT_CHAT_WIDTH_PRESETS.map(val => (
                  <button
                    key={val}
                    type="button"
                    className={`breathing-light-mode ${settings.agentChatWidth === val ? 'active' : ''}`}
                    onClick={() => updateSetting('agentChatWidth', val)}
                  >
                    <span>{val}%</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">原生会话字号</div>
            <p className="settings-row-desc">
              调整原生会话的用户消息、AI 回复、标题与代码块字号，输入框字号同步缩放（默认 14px）；也可在会话顶栏快速调整。
            </p>
          </div>
          <div className="settings-row-ctrl">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <input
                type="range"
                min={NATIVE_CHAT_FONT_SIZE_MIN}
                max={NATIVE_CHAT_FONT_SIZE_MAX}
                step={1}
                value={clampNativeChatFontSize(settings.nativeChatFontSize)}
                aria-label="原生会话字号"
                onChange={e => updateSetting('nativeChatFontSize', clampNativeChatFontSize(Number(e.target.value)))}
                style={{ width: 150, accentColor: 'var(--accent)', cursor: 'pointer' }}
              />
              <span style={{ minWidth: 40, fontFamily: 'var(--font-mono, monospace)', fontSize: 12, color: 'var(--text-primary)' }}>
                {clampNativeChatFontSize(settings.nativeChatFontSize)}px
              </span>
              <div className="breathing-light-mode-options">
                {NATIVE_CHAT_FONT_SIZE_PRESETS.map(val => (
                  <button
                    key={val}
                    type="button"
                    className={`breathing-light-mode ${clampNativeChatFontSize(settings.nativeChatFontSize) === val ? 'active' : ''}`}
                    onClick={() => updateSetting('nativeChatFontSize', val)}
                  >
                    <span>{val}px</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">用户消息快捷定位</div>
            <p className="settings-row-desc">
              在原生会话与 AI 终端右侧显示用户消息导轨，悬停预览每轮问答，点击直接在窗口内滚动定位到该条用户消息。
            </p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.messageQuickJump}
                onChange={e => updateSetting('messageQuickJump', e.target.checked)}
              />
              <span className="settings-sr-only">用户消息快捷定位</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">右侧常驻上下文检查器（含会话历史）</div>
            <p className="settings-row-desc">
              所有皮肤与布局通用：在工作区右侧常驻显示上下文检查器，内含「变更 / 历史 / 遥测」三个 Tab，其中「历史」与完整会话历史功能合一（多 Agent 聚合、全文检索、归档与恢复）。可通过顶栏 / 运行栏按钮或快捷键（默认 Ctrl+Shift+H）随时开关。
            </p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.agentRightHistoryPinned}
                onChange={e => updateSetting('agentRightHistoryPinned', e.target.checked)}
              />
              <span className="settings-sr-only">右侧常驻上下文检查器</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">会话自动归档</div>
            <p className="settings-row-desc">
              开启后，超过设定天数未使用的 Claude / Codex 历史会话会自动标记为已归档；
              收藏的会话不受影响，手动取消归档的会话也不会立即被重新归档。
            </p>
          </div>
          <div className="settings-row-ctrl">
            <div className="settings-number-row" style={{ gap: 10 }}>
              <input
                className="tb-input"
                type="number"
                min={1}
                max={3650}
                step={1}
                value={autoArchiveDays}
                onChange={e => setAutoArchiveDays(e.target.value)}
                onBlur={e => commitAutoArchiveDays(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
                style={{ width: 68, textAlign: 'center' }}
                aria-label="自动归档天数"
              />
              <span className="settings-number-unit">天未使用</span>
              <label className="settings-toggle">
                <input
                  type="checkbox"
                  checked={settings.agentAutoArchiveEnabled}
                  onChange={e => toggleAutoArchive(e.target.checked)}
                />
                <span className="settings-sr-only">会话自动归档</span>
              </label>
            </div>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">空闲会话进程自动回收</div>
            <p className="settings-row-desc">
              自动释放完全空闲的 Claude / Codex 原生会话进程，执行中、后台任务或待审批的会话不受影响。
              会话标签和聊天记录保留，再次发送消息时自动恢复。
            </p>
          </div>
          <div className="settings-row-ctrl">
            <div className="settings-number-row" style={{ gap: 10 }}>
              <input
                className="tb-input"
                type="number"
                min={1}
                max={24}
                step={1}
                value={idleRecycleHours}
                disabled={savingIdleRecycle}
                onChange={e => setIdleRecycleHours(e.target.value)}
                onBlur={e => commitIdleRecycleHours(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
                style={{ width: 68, textAlign: 'center' }}
                aria-label="空闲会话进程回收小时数"
              />
              <span className="settings-number-unit">小时空闲</span>
              <label className="settings-toggle">
                <input
                  type="checkbox"
                  checked={settings.agentIdleRecycleEnabled}
                  disabled={savingIdleRecycle}
                  onChange={e => { void saveIdleRecycle(e.target.checked, settings.agentIdleRecycleHours); }}
                />
                <span className="settings-sr-only">空闲会话进程自动回收</span>
              </label>
            </div>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">等待处理通知</div>
            <p className="settings-row-desc">等待确认、提问或需要处理时立即通知；正在查看的终端不重复提醒</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.claudeDecisionNotifications}
                onChange={e => updateSetting('claudeDecisionNotifications', e.target.checked)}
              />
              <span className="settings-sr-only">等待处理通知</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">任务结束通知</div>
            <p className="settings-row-desc">任务完成或失败时立即通知；正在查看的终端不重复提醒</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.claudeCompletionNotifications}
                onChange={e => updateSetting('claudeCompletionNotifications', e.target.checked)}
              />
              <span className="settings-sr-only">任务结束通知</span>
            </label>
          </div>
        </div>

        {!isBrowserClient() && (
        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">网页与手机访问</div>
            <p className="settings-row-desc">
              {webApiStatus === null
                ? '正在读取 Web API 状态…'
                : webApiStatus.hasPassword
                  ? '已设置登录密码，浏览器模式与手机远程访问可以正常连接。'
                  : 'Web API 已开启但尚未设置登录密码，HTTP 服务不会启动（无对外监听）。设置密码后浏览器模式与手机才能连接。'}
            </p>
          </div>
          <div className="settings-row-ctrl">
            <button className="btn-secondary" onClick={() => useAppStore.getState().openSettingsDialog('web-management')}>
              {webApiStatus?.hasPassword ? '管理访问' : '设置登录密码'}
            </button>
          </div>
        </div>
        )}
      </div>

      {/* 卡片组 3: 启动与窗口行为 */}
      <div className="settings-card-group">
        <div className="card-group-header">
          <span className="card-group-title">启动与窗口行为</span>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">启动窗口模式</div>
            <p className="settings-row-desc">下次启动时直接按所选模式显示，不会先最大化再切回窗口</p>
          </div>
          <div className="settings-row-ctrl">
            <div className="breathing-light-mode-options">
              <label className={`breathing-light-mode ${settings.launchWindowMode === 'windowed' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="launchWindowMode"
                  disabled={isBrowserClient()}
                  checked={settings.launchWindowMode === 'windowed'}
                  onChange={() => {
                    updateSetting('launchWindowMode', 'windowed');
                    saveLaunchWindowMode('windowed').catch(console.error);
                  }}
                />
                <span>窗口模式</span>
              </label>
              <label className={`breathing-light-mode ${settings.launchWindowMode === 'maximized' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="launchWindowMode"
                  disabled={isBrowserClient()}
                  checked={settings.launchWindowMode === 'maximized'}
                  onChange={() => {
                    updateSetting('launchWindowMode', 'maximized');
                    saveLaunchWindowMode('maximized').catch(console.error);
                  }}
                />
                <span>最大化启动</span>
              </label>
            </div>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">开机自动启动</div>
            <p className="settings-row-desc">登录 Windows 时自动启动 TerminalBuddy</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.launchAtLogin}
                disabled={isBrowserClient()}
                onChange={(e) => {
                  const value = e.target.checked;
                  updateSetting('launchAtLogin', value);
                  saveLaunchAtLogin(value).catch(console.error);
                }}
              />
              <span className="settings-sr-only">开机自动启动</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">关闭时最小化到托盘</div>
            <p className="settings-row-desc">关闭窗口时应用将隐藏到系统托盘，双击托盘图标或右键选择“打开窗口”可重新显示</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.closeBehavior === 'tray'}
                disabled={isBrowserClient()}
                onChange={(e) => {
                  const value = e.target.checked ? 'tray' : 'exit';
                  updateSetting('closeBehavior', value);
                  saveCloseBehavior(value).catch(console.error);
                }}
              />
              <span className="settings-sr-only">关闭时最小化到托盘</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">仅单窗口运行</div>
            <p className="settings-row-desc">重复启动时激活已有窗口，而非打开新窗口。需重启生效</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.singleInstance}
                disabled={isBrowserClient()}
                onChange={(e) => {
                  const value = e.target.checked;
                  updateSetting('singleInstance', value);
                  saveSingleInstance(value).catch(console.error);
                }}
              />
              <span className="settings-sr-only">仅单窗口运行</span>
            </label>
          </div>
        </div>
      </div>

      {/* 卡片组 3: 会话与面板自动展开 */}
      <div className="settings-card-group">
        <div className="card-group-header">
          <span className="card-group-title">会话恢复与启动布局</span>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">启动时恢复选项卡</div>
            <p className="settings-row-desc">关闭程序时自动保存打开的终端选项卡，下次启动时自动恢复</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.restoreTabsOnStartup}
                onChange={(e) => updateSetting('restoreTabsOnStartup', e.target.checked)}
              />
              <span className="settings-sr-only">启动时恢复选项卡</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">自动恢复 Claude Code 会话</div>
            <p className="settings-row-desc">启动时自动恢复上次的 Claude Code 会话（通过 claude --resume 继续对话）</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.autoResumeClaudeSession}
                onChange={(e) => updateSetting('autoResumeClaudeSession', e.target.checked)}
              />
              <span className="settings-sr-only">自动恢复 Claude Code 会话</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">
              {settings.experimentalProjectTasks ? '启动时展开项目与任务面板' : '启动时展开项目与命令面板'}
            </div>
            <p className="settings-row-desc">
              {settings.experimentalProjectTasks ? '启动时自动展开左侧项目与任务面板' : '启动时自动展开左侧项目与命令面板'}
            </p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.configPanelAutoExpand}
                onChange={(e) => updateSetting('configPanelAutoExpand', e.target.checked)}
              />
              <span className="settings-sr-only">
                {settings.experimentalProjectTasks ? '启动时展开项目与任务面板' : '启动时展开项目与命令面板'}
              </span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">启动时展开文件与 Git 面板</div>
            <p className="settings-row-desc">启动时自动展开左侧文件与 Git 面板</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.fileTreeAutoExpand}
                onChange={(e) => updateSetting('fileTreeAutoExpand', e.target.checked)}
              />
              <span className="settings-sr-only">启动时展开文件与 Git 面板</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">启动时展开 Claude Code / Codex 会话面板</div>
            <p className="settings-row-desc">默认风格下启动即显示 Claude Code / Codex 会话列，标题栏按钮可随时切换</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.historyPanelAutoExpand}
                onChange={(e) => updateSetting('historyPanelAutoExpand', e.target.checked)}
              />
              <span className="settings-sr-only">启动时展开 Claude Code / Codex 会话面板</span>
            </label>
          </div>
        </div>
      </div>

      {/* 卡片组 4: 终端交互细节 */}
      <div className="settings-card-group">
        <div className="card-group-header">
          <span className="card-group-title">交互细节与布局</span>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">纵向会话标签</div>
            <p className="settings-row-desc">
              {settings.experimentalProjectTasks
                ? '已开启「项目与任务」实验性模式，独立会话标签导航已隐藏。'
                : '勾选时会话标签显示在左侧面板（纵向），未勾选时显示在终端上方（横向）'}
            </p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.enableTabNavigation}
                disabled={settings.experimentalProjectTasks}
                onChange={(e) => {
                  const value = e.target.checked;
                  updateSetting('enableTabNavigation', value);
                  saveEnableTabNavigation(value).catch(console.error);
                  window.dispatchEvent(new CustomEvent('tab-navigation-changed'));
                }}
              />
              <span className="settings-sr-only">纵向会话标签</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">右键粘贴</div>
            <p className="settings-row-desc">右键时若无选中文本，直接粘贴剪贴板内容到终端</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.rightClickPaste}
                onChange={(e) => {
                  updateSetting('rightClickPaste', e.target.checked);
                }}
              />
              <span className="settings-sr-only">右键粘贴</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">双击运行 .bat 文件</div>
            <p className="settings-row-desc">开启后，在“文件与 Git”面板中双击 .bat 文件将直接运行；关闭时双击在编辑器中打开</p>
          </div>
          <div className="settings-row-ctrl">
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={settings.doubleClickRunBat}
                onChange={(e) => {
                  updateSetting('doubleClickRunBat', e.target.checked);
                }}
              />
              <span className="settings-sr-only">双击运行 .bat 文件</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <div className="settings-row-title">Markdown 默认打开方式</div>
            <p className="settings-row-desc">
              打开 .md 等 Markdown 文档时默认使用的视图，仅影响之后打开的文件；编辑器右上角可随时切换。
            </p>
          </div>
          <div className="settings-row-ctrl">
            <div className="breathing-light-mode-options" role="radiogroup" aria-label="Markdown 默认打开方式">
              {MARKDOWN_VIEW_MODE_OPTIONS.map(({ value, label, title }) => (
                <label
                  key={value}
                  className={`breathing-light-mode ${settings.markdownDefaultViewMode === value ? 'active' : ''}`}
                  title={title}
                >
                  <input
                    type="radio"
                    name="markdownDefaultViewMode"
                    checked={settings.markdownDefaultViewMode === value}
                    onChange={() => updateSetting('markdownDefaultViewMode', value)}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>
        </div>
      </div>

    </div>
  );
};
