import { FC, MouseEvent, RefObject } from 'react';
import { FileText, X } from 'lucide-react';
import { isDockerClient } from '../../services/platform';
import { useAppStore, type NativeAgentTab } from '../../stores/appStore';
import type { ExtraParamMode, Profile, TerminalSession } from '../../types';
import {
  getIndicatorClassName,
  getIndicatorColor,
  getIndicatorLight,
  getIndicatorTitle,
  getNativeAgentLight,
} from '../../utils/claudeIndicator';
import { formatDuration } from '../../utils/formatDuration';
import type { SessionLeaf } from '../../utils/projectTasksTree';
import { getTaskLaunchInfo } from '../../utils/taskLaunchInfo';
import { AgentIcon } from '../agent-chat/AgentIcon';
import { SessionTaskLabel } from '../shell/SessionTaskLabel';
import type { TaskSummaryProvider, TerminalTaskSummary } from '../../stores/taskSummaryStore';
import type { TerminalActivityState } from '../../stores/appStore';

const TYPE_ICONS: Record<string, string> = {
  powershell: 'PS', pwsh: 'PS7', cmd: 'CMD', ssh: 'SSH', docker: 'DK', k8s: 'K8S', mstsc: 'RDP',
};

export type TaskSection = 'projects' | 'recent' | 'pinned' | 'pinned-projects';

export interface ProfileLeafProps {
  profile: Profile;
  paddingLeft: number;
  section?: TaskSection;
  isSelected: boolean;
  isRenaming: boolean;
  renamingProfileName: string;
  onRenamingProfileChange: (value: string) => void;
  onRenamingProfileSubmit: () => void;
  onRenamingProfileCancel: () => void;
  onStartTerminal: (profile: Profile, extraParams?: string, tabName?: string, extraParamMode?: ExtraParamMode) => void;
  onProfileContextMenu: (e: MouseEvent, profileId: string) => void;
  selectProfile: (id: string | null) => void;
  setDragProfileId: (id: string | null) => void;
  onBeforeContextMenu: (section: TaskSection) => void;
}

export const ProfileLeaf: FC<ProfileLeafProps> = ({
  profile,
  paddingLeft,
  section = 'projects',
  isSelected,
  isRenaming,
  renamingProfileName,
  onRenamingProfileChange,
  onRenamingProfileSubmit,
  onRenamingProfileCancel,
  onStartTerminal,
  onProfileContextMenu,
  selectProfile,
  setDragProfileId,
  onBeforeContextMenu,
}) => (
  <div
    className={`tree-item project-tasks-profile-item${isSelected ? ' selected' : ''}`}
    style={{ paddingLeft: `${paddingLeft}px` }}
    draggable={!isRenaming}
    onDragStart={(e) => {
      setDragProfileId(profile.id);
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('text/plain', profile.id);
    }}
    onDragEnd={() => setDragProfileId(null)}
    onMouseDown={(e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      useAppStore.getState().setLastClickRegion('config');
      selectProfile(profile.id);
    }}
    onClick={() => {
      useAppStore.getState().setLastClickRegion('config');
      selectProfile(profile.id);
    }}
    onDoubleClick={() => {
      if (isRenaming) return;
      onStartTerminal(profile);
    }}
    onContextMenu={(e) => {
      e.preventDefault();
      e.stopPropagation();
      onBeforeContextMenu(section);
      useAppStore.getState().setLastClickRegion('config');
      selectProfile(profile.id);
      onProfileContextMenu(e, profile.id);
    }}
  >
    <span className="tree-icon">
      <span className="config-nav-icon-type">
        {TYPE_ICONS[profile.terminalType] || profile.terminalType.toUpperCase()}
      </span>
    </span>
    {isRenaming ? (
      <input
        className="tree-rename-input"
        value={renamingProfileName}
        onChange={(e) => onRenamingProfileChange(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') onRenamingProfileSubmit();
          if (e.key === 'Escape') onRenamingProfileCancel();
        }}
        onBlur={onRenamingProfileSubmit}
        onClick={(e) => e.stopPropagation()}
        autoFocus
      />
    ) : (
      <span className="tree-name" style={profile.tabColor ? { color: profile.tabColor } : undefined}>
        {profile.name}
      </span>
    )}
  </div>
);

export interface SessionLeafContext {
  selectionSection: TaskSection;
  lastClickRegion: string | null;
  activeSpecialTab: string | null;
  activeSessionId: string | null;
  activeAgentTabKey: string | null;
  terminalActivities: Record<string, TerminalActivityState>;
  taskSummaries: Record<string, TerminalTaskSummary>;
  taskProviders: Record<string, TaskSummaryProvider>;
  profiles: Profile[];
  terminalWebTakeovers: Record<string, boolean>;
  renamingSessionId: string | null;
  renameValue: string;
  renameInputRef: RefObject<HTMLInputElement | null>;
  setRenameValue: (v: string) => void;
  setRenamingSessionId: (id: string | null) => void;
  handleRenameSubmit: (sessionId: string) => void;
  activateTerminalSession: (sessionId: string) => void;
  onCloseSession: (sessionId: string) => void;
  closeAgentTab: (key: string) => void;
  onOpenTabContextMenu: (x: number, y: number, sessionId: string) => void;
  onOpenAgentTabMenu: (x: number, y: number, key: string) => void;
}

const focusTabRegion = (e: MouseEvent) => {
  if (e.button !== 0) return;
  e.stopPropagation();
  const store = useAppStore.getState();
  store.setLastClickRegion('tab');
  store.selectProfile(null);
};

const CloseLeafButton: FC<{ onClose: () => void }> = ({ onClose }) => (
  <span className="tree-item-end">
    <button
      type="button"
      className="tree-item-close"
      onClick={(e) => { e.stopPropagation(); onClose(); }}
      title="关闭"
    >
      <X aria-hidden="true" />
    </button>
  </span>
);

const TerminalSessionLeaf: FC<{
  session: TerminalSession;
  paddingLeft: number;
  section: TaskSection;
  ctx: SessionLeafContext;
}> = ({ session, paddingLeft, section, ctx }) => {
  const inRecent = section === 'recent';
  const active = ctx.selectionSection === section && ctx.lastClickRegion !== 'config'
    && ctx.activeSpecialTab === null && ctx.activeSessionId === session.id;

  if (session.sessionType === 'editor') {
    return (
      <div
        className={`tree-item tab-nav-item${active ? ' active' : ''}`}
        style={{ paddingLeft: `${paddingLeft}px` }}
        onMouseDown={focusTabRegion}
        onClick={() => ctx.activateTerminalSession(session.id)}
        onAuxClick={(e) => {
          if (e.button === 1) { e.preventDefault(); ctx.onCloseSession(session.id); }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          ctx.onOpenTabContextMenu(e.clientX, e.clientY, session.id);
        }}
      >
        <span className="tab-nav-file-icon">
          {session.isDirty && <span className="tab-nav-dirty-dot" />}
          <FileText aria-hidden="true" />
        </span>
        <span className="tree-name" title={session.profileName} style={session.tabColor ? { color: session.tabColor } : undefined}>
          {session.profileName}
        </span>
        <CloseLeafButton onClose={() => ctx.onCloseSession(session.id)} />
      </div>
    );
  }

  const light = getIndicatorLight(ctx.terminalActivities[session.id]);
  const activityProvider = ctx.terminalActivities[session.id]?.provider;
  const ledDot = (
    <span
      className={`tab-nav-dot${getIndicatorClassName(light)}`}
      style={{ background: getIndicatorColor(light, session.tabColor) }}
      title={getIndicatorTitle(light, activityProvider) || undefined}
      onClick={(e) => {
        if (light !== 'failed' && light !== 'attention') return;
        e.stopPropagation();
        const store = useAppStore.getState();
        if (light === 'failed') store.clearClaudeFailure(session.id);
        else store.setActiveSession(session.id);
      }}
    />
  );

  const task = ctx.taskSummaries[session.id];
  const profile = ctx.profiles.find(p => p.id === session.profileId);
  const launchInfo = getTaskLaunchInfo(session.extraParams, profile?.startupCommands, session.extraParamMode);
  const provider = task?.provider ?? ctx.taskProviders[session.id] ?? launchInfo?.provider;

  if (ctx.renamingSessionId === session.id && ctx.selectionSection === section) {
    return (
      <div className="tree-item" style={{ paddingLeft: `${paddingLeft}px` }}>
        {inRecent ? <span className="project-tasks-session-icons">{ledDot}</span> : ledDot}
        <input
          ref={ctx.renameInputRef}
          className="tree-rename-input"
          value={ctx.renameValue}
          onChange={(e) => ctx.setRenameValue(e.target.value)}
          onBlur={() => ctx.handleRenameSubmit(session.id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') ctx.handleRenameSubmit(session.id);
            else if (e.key === 'Escape') ctx.setRenamingSessionId(null);
          }}
          onClick={(e) => e.stopPropagation()}
        />
      </div>
    );
  }

  return (
    <div
      className={`tree-item tab-nav-item${active ? ' active' : ''}`}
      style={{ paddingLeft: `${paddingLeft}px` }}
      title={provider && session.createdAt ? `${session.profileName} · 运行 ${formatDuration(Date.now() - session.createdAt)}` : undefined}
      onMouseDown={focusTabRegion}
      onClick={() => ctx.activateTerminalSession(session.id)}
      onAuxClick={(e) => {
        if (e.button === 1) { e.preventDefault(); ctx.onCloseSession(session.id); }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        ctx.onOpenTabContextMenu(e.clientX, e.clientY, session.id);
      }}
    >
      {inRecent ? (
        <span className="project-tasks-session-icons">
          {ledDot}
          {provider && <AgentIcon provider={provider} className="tab-nav-agent-icon" />}
        </span>
      ) : ledDot}
      {provider ? (
        <SessionTaskLabel
          task={task}
          fallbackName={session.profileName}
          fallbackProvider={provider}
          color={session.tabColor}
          manualTitle={session.manualTitle}
          showProviderIcon={!inRecent}
        />
      ) : (
        <span className="tree-name" title={session.profileName} style={session.tabColor ? { color: session.tabColor } : undefined}>
          {session.profileName}
          {session.createdAt && (
            <span className="tab-nav-uptime"> · {formatDuration(Date.now() - session.createdAt)}</span>
          )}
        </span>
      )}
      {session.owner === 'web' && !isDockerClient() && <span className="tab-nav-owner-badge">Web</span>}
      {session.owner !== 'web' && ctx.terminalWebTakeovers[session.id] && (
        <span className="tab-nav-takeover-badge" title="当前终端正在被 Web 端接管">接管中</span>
      )}
      <CloseLeafButton onClose={() => ctx.onCloseSession(session.id)} />
    </div>
  );
};

const NativeAgentLeaf: FC<{
  tab: NativeAgentTab;
  paddingLeft: number;
  section: TaskSection;
  ctx: SessionLeafContext;
}> = ({ tab, paddingLeft, section, ctx }) => {
  const light = getNativeAgentLight(tab.status);
  const active = ctx.selectionSection === section && ctx.lastClickRegion !== 'config'
    && ctx.activeSpecialTab === 'agent-chat' && ctx.activeAgentTabKey === tab.key;
  const providerLabel = tab.provider === 'codex' ? 'Codex' : tab.provider === 'antigravity' ? 'Antigravity' : 'Claude Code';
  return (
    <div
      className={`tree-item tab-nav-item${active ? ' active' : ''}`}
      style={{ paddingLeft: `${paddingLeft}px` }}
      title={`${providerLabel} · ${tab.title}`}
      onMouseDown={focusTabRegion}
      onClick={() => {
        const store = useAppStore.getState();
        store.setLastClickRegion('tab');
        store.selectProfile(null);
        store.setActiveAgentTab(tab.key);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        ctx.onOpenAgentTabMenu(e.clientX, e.clientY, tab.key);
      }}
      onAuxClick={(e) => {
        if (e.button === 1) { e.preventDefault(); ctx.closeAgentTab(tab.key); }
      }}
    >
      <span className="project-tasks-session-icons">
        <span
          className={`tab-nav-dot${getIndicatorClassName(light)}`}
          style={{ background: getIndicatorColor(light) }}
          title={getIndicatorTitle(light, tab.provider) || undefined}
          onClick={(e) => {
            if (light === 'failed') {
              e.stopPropagation();
              useAppStore.getState().updateAgentTab(tab.key, { status: 'idle' });
            } else if (light === 'attention') {
              e.stopPropagation();
              useAppStore.getState().setActiveAgentTab(tab.key);
            }
          }}
        />
        <AgentIcon provider={tab.provider} className="tab-nav-agent-icon" />
      </span>
      <span className="tree-name" title={tab.title}>{tab.title}</span>
      <CloseLeafButton onClose={() => ctx.closeAgentTab(tab.key)} />
    </div>
  );
};

export const SessionLeafItem: FC<{
  leaf: SessionLeaf;
  paddingLeft: number;
  section?: TaskSection;
  ctx: SessionLeafContext;
}> = ({ leaf, paddingLeft, section = 'projects', ctx }) => {
  if (leaf.kind === 'terminal') {
    return <TerminalSessionLeaf session={leaf.session} paddingLeft={paddingLeft} section={section} ctx={ctx} />;
  }
  if (leaf.kind === 'agent') {
    return <NativeAgentLeaf tab={leaf.tab} paddingLeft={paddingLeft} section={section} ctx={ctx} />;
  }
  const isChanges = leaf.kind === 'git-changes';
  const label = isChanges ? '未提交变更' : 'Git 历史记录';
  const active = ctx.selectionSection === section && ctx.lastClickRegion !== 'config' && ctx.activeSpecialTab === leaf.kind;
  const close = () => {
    const store = useAppStore.getState();
    if (isChanges) store.closeGitChangesTab();
    else store.closeGitHistoryTab();
  };
  return (
    <div
      className={`tree-item tab-nav-item${active ? ' active' : ''}`}
      style={{ paddingLeft: `${paddingLeft}px` }}
      title={`${leaf.tab.repoRoot} - ${label}`}
      onMouseDown={focusTabRegion}
      onClick={() => {
        const store = useAppStore.getState();
        store.setLastClickRegion('tab');
        store.selectProfile(null);
        if (isChanges && store.gitChangesTab) store.openGitChangesTab(store.gitChangesTab);
        else if (!isChanges && store.gitHistoryTab) store.openGitHistoryTab(store.gitHistoryTab);
      }}
      onAuxClick={(e) => {
        if (e.button === 1) { e.preventDefault(); close(); }
      }}
    >
      <span className="tab-nav-dot" style={{ background: isChanges ? '#55b988' : '#e6a23c' }} />
      <span className="tree-name">{label}</span>
      <CloseLeafButton onClose={close} />
    </div>
  );
};
