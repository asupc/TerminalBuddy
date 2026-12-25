import { type FC } from 'react';
import { Copy, Eye, EyeOff, FolderOpen, Layers, Pencil, Pin, Plus, Trash2 } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { openInExplorer, saveProjects } from '../../services/tauri';
import { supportsSystemExplorerOpen } from '../../services/platform';
import type { Profile } from '../../types';
import { setProjectHidden } from '../../utils/settings';
import { useHiddenProjectNames } from '../../hooks/useHiddenProjectNames';
import { ProjectLaunchMenuItems, type TrackProjectAgentLaunch } from './ProjectLaunchMenuItems';
import {
  AppContextMenu,
  AppContextMenuItem,
  AppContextMenuSeparator,
} from './context-menu';

const PROFILE_TYPE_ICONS: Record<string, string> = {
  powershell: 'PS', pwsh: 'PS7', cmd: 'CMD', ssh: 'SSH', docker: 'DK', k8s: 'K8S', mstsc: 'RDP',
};

interface ProjectContextMenuProps {
  x: number;
  y: number;
  /** 分组名（已登记项目名或旧式配置分组名）。 */
  groupName: string;
  onStartTerminal: (profile: Profile) => void;
  onAddProfile: (groupName: string) => void;
  onEditProject: (groupName: string) => void;
  onDeleteProject: (groupName: string) => void;
  onClose: () => void;
  onAgentLaunch?: TrackProjectAgentLaunch;
  onTogglePin?: (groupName: string) => void;
}

/**
 * 项目 / 配置分组右键菜单（「项目与命令」与会话标签栏分组共用）。
 * 默认供应商模型一级平铺快速启动；账号与项目配置收子菜单；销毁操作沉底标红。
 */
export const ProjectContextMenu: FC<ProjectContextMenuProps> = ({
  x,
  y,
  groupName,
  onStartTerminal,
  onAddProfile,
  onEditProject,
  onDeleteProject,
  onClose,
  onAgentLaunch,
  onTogglePin,
}) => {
  const projects = useAppStore(s => s.projects);
  const profiles = useAppStore(s => s.profiles);
  const hiddenProjects = useHiddenProjectNames();

  const project = projects.find(item => item.name === groupName);
  const projectPath = project?.path;
  const hasLaunch = Boolean(project && projectPath);
  const groupProfiles = profiles.filter(p => (p.group || '默认') === groupName);
  // 有配置时不允许直接删除项目：改为常显禁用并说明原因，避免菜单高度忽大忽小。
  const hasProfiles = groupProfiles.length > 0;

  const handleTogglePin = async () => {
    if (onTogglePin) {
      onTogglePin(groupName);
      return;
    }
    if (!project?.path.trim()) return;
    const currentProjects = useAppStore.getState().projects;
    const updated = currentProjects.map(item => (
      item.name === groupName ? { ...item, pinned: !item.pinned } : item
    ));
    try {
      await saveProjects(updated.filter(item => item.path.trim()));
      useAppStore.getState().setProjects(updated);
    } catch (error) {
      useAppStore.getState().showToast(`保存项目置顶状态失败：${String(error)}`, 'error');
    }
  };

  return (
    <AppContextMenu x={x} y={y} onClose={onClose} ariaLabel="项目菜单">
      {project && projectPath && (
        <ProjectLaunchMenuItems
          project={project}
          onLaunched={onClose}
          onAgentLaunch={onAgentLaunch}
        />
      )}
      {groupProfiles.length > 0 && (
        <>
          <AppContextMenuSeparator />
          <AppContextMenuItem
            icon={<Layers size={14} strokeWidth={1.6} />}
            submenu={groupProfiles.map(profile => {
              const typeLabel = PROFILE_TYPE_ICONS[profile.terminalType] || profile.terminalType.toUpperCase();
              return (
                <AppContextMenuItem
                  key={profile.id}
                  typeBadge={typeLabel}
                  title={profile.startupCommands?.filter(Boolean).join(' && ') || profile.name}
                  onClick={() => {
                    useAppStore.getState().setLastClickRegion('tab');
                    onStartTerminal(profile);
                  }}
                >
                  {profile.name}
                </AppContextMenuItem>
              );
            })}
          >
            启动项目配置
          </AppContextMenuItem>
        </>
      )}
      {hasLaunch && projectPath && (
        <>
          <AppContextMenuSeparator />
          {supportsSystemExplorerOpen() && (
            <AppContextMenuItem icon={<FolderOpen size={14} strokeWidth={1.6} />} onClick={async () => {
              try { await openInExplorer(projectPath); }
              catch (err) { console.error(err); }
            }}>
              在资源管理器中显示
            </AppContextMenuItem>
          )}
          <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
            navigator.clipboard.writeText(projectPath).catch(() => {});
          }}>
            复制项目路径
          </AppContextMenuItem>
          <AppContextMenuItem icon={<Pin size={14} strokeWidth={1.6} />} onClick={() => { void handleTogglePin(); }}>
            {project?.pinned ? '取消置顶' : '置顶'}
          </AppContextMenuItem>
        </>
      )}
      <AppContextMenuSeparator />
      <AppContextMenuItem icon={<Plus size={14} strokeWidth={1.6} />} onClick={() => onAddProfile(groupName)}>
        添加配置…
      </AppContextMenuItem>
      <AppContextMenuItem icon={<Pencil size={14} strokeWidth={1.6} />} onClick={() => onEditProject(groupName)}>
        编辑项目…
      </AppContextMenuItem>
      <AppContextMenuItem
        icon={hiddenProjects.has(groupName)
          ? <Eye size={14} strokeWidth={1.6} />
          : <EyeOff size={14} strokeWidth={1.6} />}
        onClick={() => {
          setProjectHidden(groupName, !hiddenProjects.has(groupName));
          onClose();
        }}
      >
        {hiddenProjects.has(groupName) ? '显示项目' : '隐藏项目'}
      </AppContextMenuItem>
      <AppContextMenuSeparator />
      <AppContextMenuItem
        icon={<Trash2 size={14} strokeWidth={1.6} />}
        danger
        disabled={hasProfiles}
        title={hasProfiles ? '请先移除分组内的配置后再删除项目' : undefined}
        onClick={() => {
          if (hasProfiles) return;
          onDeleteProject(groupName);
          onClose();
        }}
      >
        删除项目…
      </AppContextMenuItem>
    </AppContextMenu>
  );
};
