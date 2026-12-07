import { FC, type ReactNode } from 'react';
import { useAppStore } from '../../stores/appStore';
import { openTerminalInDir } from '../../utils/openTerminalInDir';
import { openNewAgentSession } from '../../utils/openAgentChat';
import { projectEnabledAgents, projectModelSources, type Project } from '../../types';
import { useAgentAvailability } from '../../hooks/useAgentAvailability';
import { ClaudeModelMenuSection } from './ClaudeModelMenuSection';
import { AntigravityAccountMenuSection } from './AntigravityAccountMenuSection';

export type TrackProjectAgentLaunch = (launch: () => Promise<string | undefined>) => void;

interface ProjectLaunchMenuItemsProps {
  /** 目标项目（须已配置路径）。 */
  project: Project;
  /** 任一启动项被点击后的回调，外层负责关闭菜单。 */
  onLaunched: () => void;
  onAgentLaunch?: TrackProjectAgentLaunch;
  /** 紧接命令行入口展示的菜单项。 */
  afterCommandLine?: ReactNode;
}

/**
 * 项目右键菜单的「启动」区：命令行 / Claude·Codex 模型 / Antigravity CLI。
 * 「项目与命令」面板的项目右键和会话标签栏「新建配置终端」的项目悬停菜单共用，
 * 保证两处的启动行为与菜单内容始终同步。
 * 已有的原生会话不在这里列出：聊天标签会持久化并归在项目的标签分组下。
 */
export const ProjectLaunchMenuItems: FC<ProjectLaunchMenuItemsProps> = ({ project, onLaunched, onAgentLaunch, afterCommandLine }) => {
  // 直接读取启动时加载的环境缓存；尚未确认可用时隐藏反重力入口。
  const agentAvailability = useAgentAvailability();
  const showAntigravity = projectEnabledAgents(project).antigravity && agentAvailability?.antigravity === true;

  const gotoProvidersSettings = (source: 'claude' | 'codex' | 'antigravity') => {
    useAppStore.getState().setProviderSettingsTab(source);
    useAppStore.getState().openSettingsDialog('llm-providers');
    onLaunched();
  };

  const launchAgent = (source: 'claude' | 'codex' | 'antigravity', providerId: string, modelId: string, reasoningEffort?: string) => {
    useAppStore.getState().setLastClickRegion('tab');
    onLaunched();
    const launch = async () => {
      try {
        return await openNewAgentSession(project, source, providerId, modelId, reasoningEffort);
      } catch (error) {
        const label = source === 'antigravity' ? 'Antigravity' : 'AI';
        useAppStore.getState().showToast(`创建 ${label} 会话失败：${String(error)}`, 'error');
        return undefined;
      }
    };
    if (onAgentLaunch) onAgentLaunch(launch);
    else void launch();
  };

  return (
    <>
      <div className="context-menu-item" onClick={() => {
        // 启动后焦点转到新会话：状态栏不再跟随「项目与命令」面板的选中项。
        useAppStore.getState().setLastClickRegion('tab');
        onLaunched();
        void openTerminalInDir(project.path, { groupName: project.name }).catch(console.error);
      }}>命令行</div>
      {afterCommandLine}
      {projectModelSources(project)
        .filter(source => agentAvailability?.[source] ?? true)
        .map(source => (
        <ClaudeModelMenuSection
          key={source}
          source={source}
          itemClassName="context-menu-item"
          separatorClassName="context-menu-separator"
          title={source === 'claude' ? 'Claude 模型' : 'Codex 模型'}
          onPickModel={(providerId, modelId, effort) => launchAgent(source, providerId, modelId, effort)}
          onGotoProviders={() => gotoProvidersSettings(source)}
        />
      ))}
      {showAntigravity && (
        <AntigravityAccountMenuSection
          itemClassName="context-menu-item"
          separatorClassName="context-menu-separator"
          onPickAccount={(accountId) => {
            const providerId = accountId ? `antigravity:${accountId}` : 'default:antigravity';
            launchAgent('antigravity', providerId, '');
          }}
          onManageAccounts={() => gotoProvidersSettings('antigravity')}
        />
      )}
    </>
  );
};
