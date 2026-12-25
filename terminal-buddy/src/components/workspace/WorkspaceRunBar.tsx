import { FC, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Folder, PanelRightClose, PanelRightOpen, Play, Plus, Terminal } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { terminalDisplayTitle, useTaskSummaryStore } from '../../stores/taskSummaryStore';
import { projectForDirectory } from '../../utils/projectPath';
import { openTerminalInDir } from '../../utils/openTerminalInDir';
import {
  getIndicatorClassName,
  getIndicatorColor,
  getIndicatorLight,
  getNativeAgentLight,
} from '../../utils/claudeIndicator';
import type { ExtraParamMode, Profile } from '../../types';
import './WorkspaceRunBar.css';

interface WorkspaceRunBarProps {
  onStartTerminal: (profile: Profile, extraParams?: string, tabName?: string, extraParamMode?: ExtraParamMode) => void;
  onAddProfile: (defaultGroup?: string) => void;
  rightHistoryPinned?: boolean;
  onToggleRightHistory?: () => void;
}

export const WorkspaceRunBar: FC<WorkspaceRunBarProps> = ({
  onStartTerminal,
  onAddProfile,
  rightHistoryPinned = false,
  onToggleRightHistory,
}) => {
  const projects = useAppStore(s => s.projects);
  const profiles = useAppStore(s => s.profiles);
  const sessions = useAppStore(s => s.sessions);
  const agentTabs = useAppStore(s => s.agentTabs);
  const activeSessionId = useAppStore(s => s.activeSessionId);
  const activeAgentTabKey = useAppStore(s => s.activeAgentTabKey);
  const activeSpecialTab = useAppStore(s => s.activeSpecialTab);
  const gitChangesTab = useAppStore(s => s.gitChangesTab);
  const gitHistoryTab = useAppStore(s => s.gitHistoryTab);
  const claudeReplayTab = useAppStore(s => s.claudeReplayTab);
  const terminalActivities = useAppStore(s => s.terminalActivities);
  const taskSummaries = useTaskSummaryStore(s => s.summaries);

  const [selectedProfileIdByProject, setSelectedProfileIdByProject] = useState<Record<string, string>>({});
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [dropdownPos, setDropdownPos] = useState<{ left: number; top: number; width: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Resolve active project + active session breadcrumb
  const activeContext = useMemo(() => {
    if (activeSpecialTab === 'agent-chat' && activeAgentTabKey) {
      const tab = agentTabs.find(t => t.key === activeAgentTabKey);
      if (tab) {
        const project = tab.shape === 'native' ? projectForDirectory(projects, tab.projectPath) : undefined;
        const light = tab.shape === 'native' ? getNativeAgentLight(tab.status) : 'none';
        return {
          projectName: project?.name || projects[0]?.name || '工作区',
          projectPath: project?.path || (tab.shape === 'native' ? tab.projectPath : undefined),
          sessionTitle: tab.title,
          light,
          tabColor: null as string | null,
        };
      }
    }
    if (activeSpecialTab === 'git-changes' && gitChangesTab) {
      const project = projectForDirectory(projects, gitChangesTab.repoRoot);
      return {
        projectName: project?.name || 'Git',
        projectPath: project?.path || gitChangesTab.repoRoot,
        sessionTitle: '未提交变更',
        light: 'none' as const,
        tabColor: null as string | null,
      };
    }
    if (activeSpecialTab === 'git-history' && gitHistoryTab) {
      const project = projectForDirectory(projects, gitHistoryTab.repoRoot);
      return {
        projectName: project?.name || 'Git',
        projectPath: project?.path || gitHistoryTab.repoRoot,
        sessionTitle: 'Git 历史记录',
        light: 'none' as const,
        tabColor: null as string | null,
      };
    }
    if (activeSpecialTab === 'claude-replay' && claudeReplayTab) {
      return {
        projectName: '历史回放',
        projectPath: undefined,
        sessionTitle: claudeReplayTab.title || '会话回放',
        light: 'none' as const,
        tabColor: null as string | null,
      };
    }
    if (activeSpecialTab === 'scheduled-tasks') {
      return {
        projectName: '工作区',
        projectPath: undefined,
        sessionTitle: '定时任务',
        light: 'none' as const,
        tabColor: null as string | null,
      };
    }
    if (activeSessionId) {
      const session = sessions.find(s => s.id === activeSessionId);
      if (session) {
        const profile = profiles.find(p => p.id === session.profileId);
        const groupName = session.groupName || profile?.group || projects[0]?.name || '默认';
        const project = projects.find(p => p.name === groupName);
        const title = session.sessionType === 'editor'
          ? session.profileName
          : terminalDisplayTitle(session.profileName, taskSummaries[session.id], session.manualTitle);
        return {
          projectName: groupName,
          projectPath: project?.path,
          sessionTitle: title,
          light: getIndicatorLight(terminalActivities[session.id]),
          tabColor: session.tabColor || null,
        };
      }
    }
    return {
      projectName: projects[0]?.name || '工作区',
      projectPath: projects[0]?.path,
      sessionTitle: '',
      light: 'none' as const,
      tabColor: null as string | null,
    };
  }, [
    activeSpecialTab,
    activeAgentTabKey,
    agentTabs,
    gitChangesTab,
    gitHistoryTab,
    claudeReplayTab,
    activeSessionId,
    sessions,
    profiles,
    projects,
    taskSummaries,
    terminalActivities,
  ]);

  const projectProfiles = useMemo(() => {
    const matched = profiles.filter(p => (p.group || '默认') === activeContext.projectName);
    return matched.length > 0 ? matched : profiles;
  }, [profiles, activeContext.projectName]);

  const selectedProfile = useMemo(() => {
    const remembered = selectedProfileIdByProject[activeContext.projectName];
    if (remembered) {
      const found = projectProfiles.find(p => p.id === remembered);
      if (found) return found;
    }
    return projectProfiles[0] || null;
  }, [projectProfiles, selectedProfileIdByProject, activeContext.projectName]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (triggerRef.current?.contains(e.target as Node)) return;
      if (menuRef.current?.contains(e.target as Node)) return;
      setDropdownOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDropdownOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [dropdownOpen]);

  const handleToggleDropdown = () => {
    if (dropdownOpen) {
      setDropdownOpen(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const width = Math.max(rect.width, 200);
      const left = Math.min(rect.left, window.innerWidth - width - 10);
      setDropdownPos({ left: Math.max(8, left), top: rect.bottom + 4, width });
    }
    setDropdownOpen(true);
  };

  return (
    <div className="workspace-run-bar" aria-label="快捷运行栏">
      {/* Left breadcrumb */}
      <div className="wrb-breadcrumb">
        <Folder size={13} className="wrb-project-icon" aria-hidden="true" />
        <span className="wrb-project-name" title={activeContext.projectPath || activeContext.projectName}>
          {activeContext.projectName}
        </span>
        {activeContext.sessionTitle && (
          <>
            <span className="wrb-sep">/</span>
            {activeContext.light !== 'none' && (
              <span
                className={`wrb-status-dot${getIndicatorClassName(activeContext.light)}`}
                style={{ background: getIndicatorColor(activeContext.light, activeContext.tabColor) }}
              />
            )}
            <span className="wrb-session-name" title={activeContext.sessionTitle}>
              {activeContext.sessionTitle}
            </span>
          </>
        )}
      </div>

      {/* Right JetBrains-style quick run capsule */}
      <div className="wrb-actions">
        <div className="wrb-run-capsule">
          <button
            ref={triggerRef}
            type="button"
            className="wrb-select-btn"
            onClick={handleToggleDropdown}
            title={selectedProfile ? `选择快捷命令（当前：${selectedProfile.name}）` : '暂无快捷命令'}
          >
            <span className="wrb-select-label">
              {selectedProfile ? selectedProfile.name : '暂无快捷命令'}
            </span>
            <ChevronDown size={12} className="wrb-caret" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="wrb-play-btn"
            disabled={!selectedProfile}
            title={selectedProfile ? `立即运行 ${selectedProfile.name}` : '请先添加快捷命令'}
            onClick={() => {
              if (selectedProfile) onStartTerminal(selectedProfile);
            }}
          >
            <Play size={11} fill="currentColor" aria-hidden="true" />
            <span>运行</span>
          </button>
        </div>

        <button
          type="button"
          className="wrb-icon-btn"
          title={`在 ${activeContext.projectName} 打开终端`}
          aria-label="打开终端"
          onClick={() => {
            useAppStore.getState().setLastClickRegion('tab');
            void openTerminalInDir(activeContext.projectPath || undefined, {
              groupName: activeContext.projectName,
            }).catch(console.error);
          }}
        >
          <Terminal size={13} />
        </button>

        <button
          type="button"
          className="wrb-icon-btn"
          title="添加快捷命令"
          aria-label="添加快捷命令"
          onClick={() => onAddProfile(activeContext.projectName)}
        >
          <Plus size={14} />
        </button>

        {onToggleRightHistory && (
          <button
            type="button"
            className={`wrb-icon-btn${rightHistoryPinned ? ' active' : ''}`}
            title={rightHistoryPinned ? '隐藏上下文检查器（历史 / 变更 / 遥测）' : '显示上下文检查器（历史 / 变更 / 遥测）'}
            aria-label={rightHistoryPinned ? '隐藏上下文检查器' : '显示上下文检查器'}
            aria-pressed={rightHistoryPinned}
            onClick={onToggleRightHistory}
          >
            {rightHistoryPinned ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
          </button>
        )}
      </div>

      {dropdownOpen && dropdownPos && createPortal(
        <div
          ref={menuRef}
          className="wrb-dropdown"
          style={{ left: dropdownPos.left, top: dropdownPos.top, minWidth: dropdownPos.width }}
        >
          <div className="wrb-dropdown-head">{activeContext.projectName} · 快捷命令</div>
          {projectProfiles.length === 0 ? (
            <div className="wrb-dropdown-empty">暂无快捷命令</div>
          ) : (
            projectProfiles.map(profile => {
              const isSelected = selectedProfile?.id === profile.id;
              return (
                <button
                  key={profile.id}
                  type="button"
                  className={`wrb-dropdown-item${isSelected ? ' selected' : ''}`}
                  onClick={() => {
                    setSelectedProfileIdByProject(prev => ({
                      ...prev,
                      [activeContext.projectName]: profile.id,
                    }));
                    setDropdownOpen(false);
                  }}
                >
                  <span className="wrb-dropdown-name">{profile.name}</span>
                  <span
                    className="wrb-dropdown-run"
                    title={`立即运行 ${profile.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedProfileIdByProject(prev => ({
                        ...prev,
                        [activeContext.projectName]: profile.id,
                      }));
                      setDropdownOpen(false);
                      onStartTerminal(profile);
                    }}
                  >
                    <Play size={10} fill="currentColor" />
                  </span>
                </button>
              );
            })
          )}
          <div className="wrb-dropdown-sep" />
          <button
            type="button"
            className="wrb-dropdown-item wrb-dropdown-add"
            onClick={() => {
              setDropdownOpen(false);
              onAddProfile(activeContext.projectName);
            }}
          >
            <Plus size={12} />
            <span>新建快捷命令</span>
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
};
