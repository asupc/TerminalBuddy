import type { FC } from 'react';
import {
  Archive,
  ArchiveRestore,
  Copy,
  Download,
  Eye,
  FolderOpen,
  Pencil,
  Play,
  Star,
  StarOff,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import { ClaudeModelMenuSection } from '../shared/ClaudeModelMenuSection';
import { AntigravityAccountMenuSection } from '../shared/AntigravityAccountMenuSection';
import { openInExplorer, type ClaudeSessionItem } from '../../services/tauri';
import { supportsSystemExplorerOpen } from '../../services/platform';
import { useAppStore } from '../../stores/appStore';
import { runWithToast } from '../../utils/asyncAction';
import type { SessionHistoryProvider } from '../../types';
import type { ClaudeVendorRef } from './resumeClaudeSession';
import './HistoryPanel.css';

export interface SessionContextMenuRowProps {
  icon: LucideIcon;
  label: string;
  hint?: string;
  danger?: boolean;
  onClick: () => void;
}

export const SessionContextMenuRow: FC<SessionContextMenuRowProps> = ({
  icon: Icon,
  label,
  hint,
  danger,
  onClick,
}) => (
  <div className={`claude-hist-context-item${danger ? ' danger' : ''}`} onClick={onClick}>
    <span className="claude-hist-context-icon">
      <Icon size={14} strokeWidth={1.6} />
    </span>
    <span className="claude-hist-context-label">{label}</span>
    {hint && <span className="claude-hist-context-hint">{hint}</span>}
  </div>
);

export interface SessionContextMenuItemsProps {
  provider: SessionHistoryProvider;
  item: ClaudeSessionItem;
  submenuClassName?: string;
  resumeLabel?: string;
  resumeHint?: string;
  onCloseMenu: () => void;
  onBeforeOpenSettings?: () => void;
  onResume: (item: ClaudeSessionItem) => void;
  onResumeWithModel: (item: ClaudeSessionItem, vendor: ClaudeVendorRef) => void;
  onResumeAntigravityWithAccount: (item: ClaudeSessionItem, accountId: string | null) => void;
  onReplay: (item: ClaudeSessionItem) => void;
  onExport: (item: ClaudeSessionItem) => void;
  onStartRename: (item: ClaudeSessionItem) => void;
  onToggleFlag: (item: ClaudeSessionItem, flags: { starred?: boolean; archived?: boolean }) => void;
  onDelete: (item: ClaudeSessionItem) => void;
}

/**
 * 侧边栏会话历史与底部状态栏历史浮层共用的单条会话右键菜单项。
 */
export const SessionContextMenuItems: FC<SessionContextMenuItemsProps> = ({
  provider,
  item,
  submenuClassName,
  resumeLabel = '恢复会话',
  resumeHint = '（双击）',
  onCloseMenu,
  onBeforeOpenSettings,
  onResume,
  onResumeWithModel,
  onResumeAntigravityWithAccount,
  onReplay,
  onExport,
  onStartRename,
  onToggleFlag,
  onDelete,
}) => {
  const openProviderSettings = (tab: SessionHistoryProvider) => {
    onCloseMenu();
    onBeforeOpenSettings?.();
    const store = useAppStore.getState();
    store.setProviderSettingsTab(tab);
    store.openSettingsDialog('llm-providers');
  };

  return (
    <>
      <SessionContextMenuRow
        icon={Play}
        label={resumeLabel}
        hint={resumeHint}
        onClick={() => { onCloseMenu(); onResume(item); }}
      />
      {provider !== 'antigravity' && (
        <ClaudeModelMenuSection
          source={provider}
          itemClassName="claude-hist-context-item"
          separatorClassName="claude-hist-context-sep"
          submenuClassName={submenuClassName}
          title="指定模型恢复"
          onPickModel={(providerId, modelId, reasoningEffort) => {
            onCloseMenu();
            onResumeWithModel(item, { providerId, modelId, reasoningEffort });
          }}
          onGotoProviders={() => openProviderSettings(provider)}
        />
      )}
      {provider === 'antigravity' && (
        <AntigravityAccountMenuSection
          itemClassName="claude-hist-context-item"
          separatorClassName="claude-hist-context-sep"
          title="指定账号恢复"
          onPickAccount={(accountId) => {
            onCloseMenu();
            onResumeAntigravityWithAccount(item, accountId);
          }}
          onManageAccounts={() => openProviderSettings('antigravity')}
        />
      )}
      <SessionContextMenuRow
        icon={Eye}
        label="查看详情 / 回放"
        onClick={() => { onCloseMenu(); onReplay(item); }}
      />
      <SessionContextMenuRow
        icon={Download}
        label="导出…"
        onClick={() => { onExport(item); onCloseMenu(); }}
      />
      <div className="claude-hist-context-sep" />
      <SessionContextMenuRow
        icon={Pencil}
        label="重命名…"
        onClick={() => { onStartRename(item); onCloseMenu(); }}
      />
      <SessionContextMenuRow
        icon={item.starred ? StarOff : Star}
        label={item.starred ? '取消收藏' : '收藏'}
        onClick={() => { onToggleFlag(item, { starred: !item.starred }); onCloseMenu(); }}
      />
      <SessionContextMenuRow
        icon={item.archived ? ArchiveRestore : Archive}
        label={item.archived ? '取消归档' : '归档'}
        onClick={() => { onToggleFlag(item, { archived: !item.archived }); onCloseMenu(); }}
      />
      <SessionContextMenuRow
        icon={Trash2}
        label="删除记录…"
        danger
        onClick={() => { onDelete(item); onCloseMenu(); }}
      />
      <div className="claude-hist-context-sep" />
      <SessionContextMenuRow
        icon={Copy}
        label="复制会话 ID"
        onClick={() => {
          void runWithToast(() => navigator.clipboard.writeText(item.sessionId), {
            success: '会话 ID 已复制',
            errorPrefix: '复制失败',
          });
          onCloseMenu();
        }}
      />
      {supportsSystemExplorerOpen() && (
        <SessionContextMenuRow
          icon={FolderOpen}
          label="打开所在文件夹"
          onClick={() => {
            void runWithToast(() => openInExplorer(item.filePath));
            onCloseMenu();
          }}
        />
      )}
    </>
  );
};
