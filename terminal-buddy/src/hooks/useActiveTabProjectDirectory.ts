import { useMemo } from 'react';
import { useAppStore } from '../stores/appStore';
import { effectiveProfilePath, projectForDirectory } from '../utils/projectPath';

/** The project root associated with the selected project/profile in navigation, or the active workspace tab. */
export function useActiveTabProjectDirectory(): string | undefined {
  const configPanelVisible = useAppStore(state => state.configPanelVisible);
  const lastClickRegion = useAppStore(state => state.lastClickRegion);
  const selectedProfileId = useAppStore(state => state.selectedProfileId);
  const activeSpecialTab = useAppStore(state => state.activeSpecialTab);
  const gitHistoryTab = useAppStore(state => state.gitHistoryTab);
  const gitChangesTab = useAppStore(state => state.gitChangesTab);
  const claudeReplayTab = useAppStore(state => state.claudeReplayTab);
  const activeAgentTabKey = useAppStore(state => state.activeAgentTabKey);
  const agentTabs = useAppStore(state => state.agentTabs);
  const activeSessionId = useAppStore(state => state.activeSessionId);
  const sessions = useAppStore(state => state.sessions);
  const profiles = useAppStore(state => state.profiles);
  const projects = useAppStore(state => state.projects);
  const sessionDirectories = useAppStore(state => state.sessionDirectories);

  return useMemo(() => {
    // 项目导航选中项目或命令时优先跟随选中项（点击右侧历史面板期间保持选中上下文）。
    if (
      configPanelVisible
      && (lastClickRegion === 'config' || lastClickRegion === 'history')
      && selectedProfileId
    ) {
      const selectedProject = projects.find(item => item.name === selectedProfileId);
      if (selectedProject) {
        return selectedProject.path.trim() || undefined;
      }
      const selectedProfile = profiles.find(item => item.id === selectedProfileId);
      if (selectedProfile) {
        const assignedProject = projects.find(item => item.name === selectedProfile.group);
        if (assignedProject?.path.trim()) return assignedProject.path;
        const path = effectiveProfilePath(selectedProfile, projects);
        return path ? projectForDirectory(projects, path)?.path ?? path : undefined;
      }
    }

    const activeAgentTab = activeSpecialTab === 'agent-chat'
      ? agentTabs.find(tab => tab.key === activeAgentTabKey)
      : undefined;
    // 终端接力的目录跟随原终端会话；原生会话直接用创建时绑定的项目路径。
    const agentDirectory = activeAgentTab
      ? activeAgentTab.shape === 'native'
        ? activeAgentTab.projectPath
        : (sessionDirectories[activeAgentTab.terminalId]
          || sessions.find(item => item.id === activeAgentTab.terminalId)?.startupPath)
      : undefined;
    const directory = activeSpecialTab === 'git-history'
      ? gitHistoryTab?.repoRoot
      : activeSpecialTab === 'git-changes'
        ? gitChangesTab?.repoRoot
        : activeSpecialTab === 'claude-replay'
          ? claudeReplayTab?.projectDir
          : activeSpecialTab === 'agent-chat'
            ? agentDirectory
            : undefined;
    if (activeSpecialTab) {
      return directory ? projectForDirectory(projects, directory)?.path ?? directory : undefined;
    }

    const session = sessions.find(item => item.id === activeSessionId);
    if (!session) return undefined;
    if (session.sessionType === 'editor') {
      return projectForDirectory(projects, session.profileId)?.path;
    }

    const profile = profiles.find(item => item.id === session.profileId);
    const assignedProject = profile && projects.find(item => item.name === profile.group);
    if (assignedProject?.path.trim()) return assignedProject.path;
    const path = sessionDirectories[session.id] || (profile && effectiveProfilePath(profile, projects));
    return path ? projectForDirectory(projects, path)?.path ?? path : undefined;
  }, [
    configPanelVisible,
    lastClickRegion,
    selectedProfileId,
    activeSpecialTab,
    gitHistoryTab,
    gitChangesTab,
    claudeReplayTab,
    activeAgentTabKey,
    agentTabs,
    activeSessionId,
    sessions,
    profiles,
    projects,
    sessionDirectories,
  ]);
}
