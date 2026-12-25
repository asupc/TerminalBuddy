import { FC, useEffect } from 'react';
import { ArrowLeftRight, Copy, FolderOpen, Pencil, Pin, SquareTerminal, X, XCircle } from 'lucide-react';
import { isTerminalWorking, useAppStore } from '../../stores/appStore';
import { showConfirm } from '../../services/dialog';
import { useTaskSummaryStore } from '../../stores/taskSummaryStore';
import { effectiveProfilePath } from '../../utils/projectPath';
import { openTerminalInDir } from '../../utils/openTerminalInDir';
import { withoutResumeArgs } from '../../utils/commandParams';
import { inheritableClaudeArgs, isClaudeCommand, isClaudeLaunchProfile, isModelRefLocalType, parseClaudeRef } from '../../utils/claudeLaunch';
import { getTaskLaunchInfo } from '../../utils/taskLaunchInfo';
import { currentClaudeCommand } from '../../utils/agentCommands';
import {
  buildClaudeRefCommand,
  closeTerminal,
  getAgentSessionsForTerminals,
  openInExplorer,
} from '../../services/tauri';
import type { ExtraParamMode, Profile, TerminalSession } from '../../types';
import { supportsSystemExplorerOpen } from '../../services/platform';
import { ClaudeModelMenuSection } from '../shared/ClaudeModelMenuSection';
import { resumeClaudeSession } from '../claude-history/resumeClaudeSession';
import { resumedCodexSessionId } from '../../utils/codexLaunch';
import { resumedAntigravitySessionId } from '../../utils/antigravityLaunch';
import { handoffTerminalToNativeSession } from '../../utils/agentTerminalHandoff';
import { AppContextMenu, AppContextMenuItem, AppContextMenuSeparator } from '../shared/context-menu';

interface TabContextMenuProps {
  x: number;
  y: number;
  sessionId: string;
  sessions: TerminalSession[];
  profiles: Profile[];
  onStartTerminal: (profile: Profile, extraParams?: string, tabName?: string, extraParamMode?: ExtraParamMode) => void;
  onClose: () => void;
  onRename: (session: TerminalSession | undefined) => void;
  onCloseSession: (sessionId: string) => void;
  onCloseOthers: (sessionId: string) => void;
  onTogglePin?: (session: TerminalSession) => void;
}

/** 选项卡右键菜单：重命名 / 以此配置新建 / 切换 Claude 模型恢复 / 复制配置名 / 打开目录 / 关闭。 */
export const TabContextMenu: FC<TabContextMenuProps> = ({
  x,
  y,
  sessionId,
  sessions,
  profiles,
  onStartTerminal,
  onClose,
  onRename,
  onCloseSession,
  onCloseOthers,
  onTogglePin,
}) => {
  const session = sessions.find(s => s.id === sessionId);
  const claudeSessionId = useAppStore(s => s.claudeSessionIds[sessionId]);
  const agentBinding = useAppStore(s => s.agentSessionBindings[sessionId]);
  const terminalActivity = useAppStore(s => s.terminalActivities[sessionId]);
  const claudeLaunchTargetsLoaded = useAppStore(s => s.claudeLaunchTargetsLoaded);
  const refreshClaudeLaunchTargets = useAppStore(s => s.refreshClaudeLaunchTargets);
  const taskSummary = useTaskSummaryStore(s => s.summaries[sessionId]);
  const taskProvider = useTaskSummaryStore(s => s.providers[sessionId]);

  const profile = session && session.sessionType !== 'editor'
    ? profiles.find(p => p.id === session.profileId)
    : undefined;
  // 项目空白终端会话：无 profileId 但挂靠项目分组。桌面端默认 PowerShell，
  // Docker/远程网页端默认 Bash，因此不能只认 powershell，否则 Docker 版本的
  // 项目会话右键菜单会缺少「以此配置新建终端」。
  const isProjectSession = !!session && session.sessionType !== 'editor'
    && !session.profileId && !!session.groupName
    && (session.terminalType === 'powershell' || session.terminalType === 'pwsh'
      || session.terminalType === 'cmd' || session.terminalType === 'bash'
      || session.terminalType === 'sh' || session.terminalType === 'zsh');

  const isOtherAgent = agentBinding?.provider === 'codex'
    || agentBinding?.provider === 'antigravity'
    || taskSummary?.provider === 'codex'
    || taskSummary?.provider === 'antigravity'
    || taskProvider === 'codex'
    || taskProvider === 'antigravity'
    || terminalActivity?.runtimeKind === 'codex'
    || terminalActivity?.runtimeKind === 'antigravity';

  const isClaudeSession = !!session
    && session.sessionType !== 'editor'
    && !isOtherAgent
    && (
      Boolean(claudeSessionId)
      || agentBinding?.provider === 'claude'
      || taskSummary?.provider === 'claude'
      || taskProvider === 'claude'
      || terminalActivity?.runtimeKind === 'claude'
      || Boolean(session.extraParams && isClaudeCommand(session.extraParams))
      || Boolean(profile && isClaudeLaunchProfile(profile))
    );

  const parsedClaudeRef = (session?.extraParams ? parseClaudeRef(session.extraParams) : null)
    ?? (session?.extraParamMode !== 'independent' && profile
      ? profile.startupCommands.map(parseClaudeRef).find((ref): ref is { providerId: string; modelId: string } => ref !== null) ?? null
      : null);
  const launchInfo = session && session.sessionType !== 'editor'
    ? getTaskLaunchInfo(session.extraParams, profile?.startupCommands, session.extraParamMode)
    : undefined;
  const currentClaudeModel = isClaudeSession
    ? {
        providerId: parsedClaudeRef?.providerId ?? null,
        modelId: taskSummary?.model?.trim()
          || parsedClaudeRef?.modelId
          || (launchInfo?.provider === 'claude' ? launchInfo.model : undefined)
          || null,
      }
    : undefined;

  useEffect(() => {
    if (isClaudeSession && !claudeLaunchTargetsLoaded) {
      void refreshClaudeLaunchTargets();
    }
  }, [isClaudeSession, claudeLaunchTargetsLoaded, refreshClaudeLaunchTargets]);

  const closeReplacedTerminal = () => {
    if (!session) return;
    useAppStore.getState().removeSession(sessionId);
    if (!session.starting) {
      void closeTerminal(sessionId).catch(err => console.error('关闭原 Claude 终端失败:', err));
    }
  };

  const switchClaudeSessionModel = async (providerId: string, modelId: string) => {
    if (!session || session.sessionType === 'editor') return;
    const state = useAppStore.getState();
    if (isTerminalWorking(state.terminalActivities[sessionId])) {
      const confirmed = await showConfirm(
        `会话「${session.profileName}」当前正在执行任务，切换至模型「${modelId}」将关闭当前终端并重新恢复会话，确定继续吗？`,
        {
          title: 'Agent 正在执行任务',
          confirmText: '继续切换',
          cancelText: '取消',
          danger: true,
        },
      );
      if (!confirmed) return;
    }
    state.setLastClickRegion('tab');

    let targetClaudeId = state.claudeSessionIds[sessionId]
      || (state.agentSessionBindings[sessionId]?.provider === 'claude'
        ? state.agentSessionBindings[sessionId].sessionId
        : undefined)
      || (taskSummary?.provider === 'claude' ? taskSummary.sessionId : undefined);

    if (!targetClaudeId && !session.starting) {
      try {
        const fetched = await getAgentSessionsForTerminals([sessionId]);
        if (fetched[sessionId]?.provider === 'claude') {
          targetClaudeId = fetched[sessionId].sessionId;
        }
      } catch {
        // 探测失败时退回按新模型重新启动
      }
    }

    const project = state.projects.find(item => item.name === session.groupName);
    const projectDir = (profile && effectiveProfilePath(profile, state.projects))
      || session.startupPath
      || state.sessionDirectories[sessionId]
      || project?.path
      || '';
    const title = session.manualTitle
      ? session.profileName
      : (taskSummary?.summary?.trim() || session.profileName || 'Claude 会话');

    if (targetClaudeId) {
      await resumeClaudeSession(
        {
          sessionId: targetClaudeId,
          title,
          projectDir,
        },
        { providerId, modelId },
        {
          forceNew: true,
          groupName: session.groupName || profile?.group || undefined,
          preferredProfileId: profile?.id,
          onStarted: () => closeReplacedTerminal(),
        },
      );
      return;
    }

    // 尚未产生 Claude 会话 ID（刚打开未发首条消息）：用新模型打开一个新会话并关闭当前会话。
    const inheritArgs = inheritableClaudeArgs(profile?.startupCommands, currentClaudeCommand());
    const cmd = buildClaudeRefCommand(providerId, modelId, inheritArgs);
    if (profile && isModelRefLocalType(profile.terminalType)) {
      onStartTerminal(profile, cmd, session.profileName, 'independent');
      closeReplacedTerminal();
      return;
    }
    try {
      await openTerminalInDir(projectDir || undefined, {
        command: cmd,
        name: session.profileName,
        groupName: session.groupName || profile?.group || undefined,
      });
      closeReplacedTerminal();
    } catch (error) {
      useAppStore.getState().showToast('切换模型启动终端失败：' + String(error), 'error');
    }
  };

  const detectedAgentProvider: 'claude' | 'codex' | 'antigravity' | null = isClaudeSession
    ? 'claude'
    : (agentBinding?.provider === 'codex' || taskSummary?.provider === 'codex' || taskProvider === 'codex' || terminalActivity?.runtimeKind === 'codex')
      ? 'codex'
      : (agentBinding?.provider === 'antigravity' || taskSummary?.provider === 'antigravity' || taskProvider === 'antigravity' || terminalActivity?.runtimeKind === 'antigravity')
        ? 'antigravity'
        : null;

  const openInNativeChat = async () => {
    if (!session || !detectedAgentProvider) return;
    const state = useAppStore.getState();
    let cliId = (detectedAgentProvider === 'claude' ? state.claudeSessionIds[sessionId] : undefined)
      || (state.agentSessionBindings[sessionId]?.provider === detectedAgentProvider
        ? state.agentSessionBindings[sessionId].sessionId
        : undefined)
      || (taskSummary?.provider === detectedAgentProvider ? taskSummary.sessionId : undefined)
      || (detectedAgentProvider === 'codex' ? resumedCodexSessionId(session.extraParams) ?? undefined : undefined)
      || (detectedAgentProvider === 'antigravity' ? resumedAntigravitySessionId(session.extraParams) ?? undefined : undefined);

    if (!cliId && !session.starting) {
      try {
        const fetched = await getAgentSessionsForTerminals([sessionId]);
        if (fetched[sessionId]?.provider === detectedAgentProvider && fetched[sessionId]?.sessionId) {
          cliId = fetched[sessionId].sessionId;
        }
      } catch {
        // 忽略探测异常
      }
    }
    try {
      await handoffTerminalToNativeSession(detectedAgentProvider, cliId ?? '', session.profileName);
    } catch (error) {
      useAppStore.getState().showToast(`转入原生会话失败：${String(error)}`, 'error');
    }
  };

  const isEditor = session?.sessionType === 'editor';
  const isLocalShell = isModelRefLocalType(profile?.terminalType || session?.terminalType || '');
  const rawPath = isEditor
    ? (session && /^([a-zA-Z]:[\\/]|\/|\\\\)/.test(session.profileId) ? session.profileId : '')
    : ((profile && effectiveProfilePath(profile, useAppStore.getState().projects))
      || useAppStore.getState().sessionDirectories[sessionId]
      || session?.startupPath
      || '');
  const launchPath = !isEditor && isLocalShell ? rawPath : '';
  const editorPath = isEditor ? rawPath : '';

  const handleTogglePin = (target: TerminalSession) => {
    if (onTogglePin) onTogglePin(target);
    else useAppStore.getState().updateSession(target.id, { pinned: !target.pinned });
  };

  return (
    <AppContextMenu x={x} y={y} onClose={onClose} ariaLabel="会话菜单">
      <AppContextMenuItem icon={<Pencil size={14} strokeWidth={1.6} />} onClick={() => { onRename(session); onClose(); }}>
        重命名
      </AppContextMenuItem>
      {detectedAgentProvider && !isEditor && (
        <AppContextMenuItem
          icon={<ArrowLeftRight size={14} strokeWidth={1.6} />}
          title="将当前终端中的 AI 会话无损切换到原生聊天界面继续"
          onClick={() => { onClose(); void openInNativeChat(); }}
        >
          接管到原生会话
        </AppContextMenuItem>
      )}
      {session && !isEditor && (profile || isProjectSession) && (
        <AppContextMenuItem icon={<SquareTerminal size={14} strokeWidth={1.6} />} onClick={() => {
          if (profile) {
            onStartTerminal(
              profile,
              // 从历史恢复的会话 extraParams 含 --resume，新建终端必须剥除，避免续接旧会话。
              withoutResumeArgs(session.extraParams),
              session.profileName,
              session.extraParamMode,
            );
          } else {
            const state = useAppStore.getState();
            // 兼容尚未记录启动快照的旧项目会话，优先使用会话保存的命令和目录。
            const project = state.projects.find(item => item.name === session.groupName);
            const path = session.startupPath ?? (project?.path || state.sessionDirectories[sessionId]);
            const command = withoutResumeArgs(session.extraParams);
            void openTerminalInDir(path, {
              command,
              name: session.profileName,
              groupName: session.groupName,
            }).catch(error => useAppStore.getState().showToast('启动终端失败：' + String(error), 'error'));
          }
          onClose();
        }}>
          以此配置新建终端
        </AppContextMenuItem>
      )}
      {isClaudeSession && (
        <>
          <AppContextMenuSeparator />
          <ClaudeModelMenuSection
            source="claude"
            mode="submenu"
            title="切换模型恢复"
            currentModel={currentClaudeModel}
            onPickModel={(providerId, modelId) => {
              onClose();
              void switchClaudeSessionModel(providerId, modelId);
            }}
            onGotoProviders={() => {
              useAppStore.getState().setProviderSettingsTab('claude');
              useAppStore.getState().openSettingsDialog('llm-providers');
              onClose();
            }}
          />
        </>
      )}
      <AppContextMenuSeparator />
      {session && (
        <AppContextMenuItem icon={<Pin size={14} strokeWidth={1.6} />} onClick={() => { handleTogglePin(session); onClose(); }}>
          {session.pinned ? '取消置顶' : '置顶'}
        </AppContextMenuItem>
      )}
      {launchPath && supportsSystemExplorerOpen() && (
        <AppContextMenuItem icon={<FolderOpen size={14} strokeWidth={1.6} />} onClick={async () => {
          try { await openInExplorer(launchPath); }
          catch (err) { console.error(err); }
        }}>
          在资源管理器中显示
        </AppContextMenuItem>
      )}
      {editorPath && (
        <>
          {supportsSystemExplorerOpen() && (
            <AppContextMenuItem icon={<FolderOpen size={14} strokeWidth={1.6} />} onClick={async () => {
              try { await openInExplorer(editorPath); }
              catch (err) { console.error(err); }
            }}>
              在资源管理器中显示
            </AppContextMenuItem>
          )}
          <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
            navigator.clipboard.writeText(editorPath).catch(() => {});
          }}>
            复制文件路径
          </AppContextMenuItem>
        </>
      )}
      {!isEditor && session && (
        launchPath ? (
          <AppContextMenuItem
            icon={<Copy size={14} strokeWidth={1.6} />}
            submenu={(
              <>
                <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
                  navigator.clipboard.writeText(session.profileName).catch(() => {});
                }}>配置名</AppContextMenuItem>
                <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
                  navigator.clipboard.writeText(launchPath).catch(() => {});
                }}>启动路径</AppContextMenuItem>
              </>
            )}
          >
            复制
          </AppContextMenuItem>
        ) : (
          <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
            navigator.clipboard.writeText(session.profileName).catch(() => {});
          }}>复制配置名</AppContextMenuItem>
        )
      )}
      <AppContextMenuSeparator />
      {isEditor && (
        <AppContextMenuItem icon={<XCircle size={14} strokeWidth={1.6} />} onClick={() => { onCloseOthers(sessionId); onClose(); }}>
          关闭其他编辑器
        </AppContextMenuItem>
      )}
      <AppContextMenuItem icon={<X size={14} strokeWidth={1.6} />} onClick={() => { onCloseSession(sessionId); onClose(); }}>
        关闭
      </AppContextMenuItem>
    </AppContextMenu>
  );
};
