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

interface MenuItemProps {
  itemClassName: string;
  iconClassName: string;
  labelClassName: string;
  hintClassName: string;
  icon: LucideIcon;
  label: string;
  hint?: string;
  danger?: boolean;
  onClick: () => void;
}

const ContextMenuRow: FC<MenuItemProps> = ({
  itemClassName,
  iconClassName,
  labelClassName,
  hintClassName,
  icon: Icon,
  label,
  hint,
  danger,
  onClick,
}) => (
  <div className={`${itemClassName}${danger ? ' danger' : ''}`} onClick={onClick}>
    <span className={iconClassName}>
      <Icon size={14} strokeWidth={1.6} />
    </span>
    <span className={labelClassName}>{label}</span>
    {hint && <span className={hintClassName}>{hint}</span>}
  </div>
);

export interface SessionContextMenuItemsProps {
  provider: SessionHistoryProvider;
  item: ClaudeSessionItem;
  /** 样式前缀：HistoryPanel 传 'claude-hist'，AgentHistoryPopover 传 'agent-history' */
  classPrefix: 'claude-hist' | 'agent-history';
  /** 恢复对话主按钮文案（如“恢复会话”） */
  resumeLabel?: string;
  resumeHint?: string;
  onCloseMenu: () => void;
  /** 点击“管理模型/账号”跳转设置前额外关闭外层浮层 */
  onBeforeOpenSettings?: () => void;
  onResume: (item: ClaudeSessionItem) => void;
  onResumeWithModel: (item: ClaudeSessionItem, vendor: ClaudeVendorRef) => void;
  onResumeAntigravityWithAccount: (item: ClaudeSessionItem, accountId: string) => void;
  onReplay: (item: ClaudeSessionItem) => void;
  onExport: (item: ClaudeSessionItem) => void;
  onStartRename: (item: ClaudeSessionItem) => void;
  onToggleFlag: (item: ClaudeSessionItem, flags: { starred?: boolean; archived?: boolean }) => void;
  onDelete: (item: ClaudeSessionItem) => void;
}

/**
 * 侧边栏会话历史与底部状态栏历史浮层共用的单条会话右键菜单项。
 * 保持两个入口菜单功能 100% 一致，消除双份维护。
 */
export const SessionContextMenuItems: FC<SessionContextMenuItemsProps> = ({
  provider,
  item,
  classPrefix,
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
  const itemClass = `${classPrefix}-context-item`;
  const iconClass = `${classPrefix}-context-icon`;
  const labelClass = `${classPrefix}-context-label`;
  const hintClass = `${classPrefix}-context-hint`;
  const sepClass = `${classPrefix}-context-sep`;
  const submenuClass = classPrefix === 'agent-history' ? 'agent-history-model-submenu' : undefined;

  const openProviderSettings = (tab: SessionHistoryProvider) => {
    onCloseMenu();
    onBeforeOpenSettings?.();
    const store = useAppStore.getState();
    store.setProviderSettingsTab(tab);
    store.openSettingsDialog('llm-providers');
  };

  return (
    <>
      <ContextMenuRow
        itemClassName={itemClass}
        iconClassName={iconClass}
        labelClassName={labelClass}
        hintClassName={hintClass}
        icon={Play}
        label={resumeLabel}
        hint={resumeHint}
        onClick={() => {
          onCloseMenu();
          onResume(item);
        }}
      />
      {provider !== 'antigravity' && (
        <ClaudeModelMenuSection
          source={provider}
          itemClassName={itemClass}
          separatorClassName={sepClass}
          submenuClassName={submenuClass}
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
          itemClassName={itemClass}
          separatorClassName={sepClass}
          title="指定账号恢复"
          onPickAccount={(accountId) => {
            onCloseMenu();
            onResumeAntigravityWithAccount(item, accountId);
          }}
          onManageAccounts={() => openProviderSettings('antigravity')}
        />
      )}
      <ContextMenuRow
        itemClassName={itemClass}
        iconClassName={iconClass}
        labelClassName={labelClass}
        hintClassName={hintClass}
        icon={Eye}
        label="查看详情 / 回放"
        onClick={() => {
          onCloseMenu();
          onReplay(item);
        }}
      />
      <ContextMenuRow
        itemClassName={itemClass}
        iconClassName={iconClass}
        labelClassName={labelClass}
        hintClassName={hintClass}
        icon={Download}
        label="导出…"
        onClick={() => {
          onExport(item);
          onCloseMenu();
        }}
      />
      <div className={sepClass} />
      <ContextMenuRow
        itemClassName={itemClass}
        iconClassName={iconClass}
        labelClassName={labelClass}
        hintClassName={hintClass}
        icon={Pencil}
        label="重命名…"
        onClick={() => {
          onStartRename(item);
          onCloseMenu();
        }}
      />
      <ContextMenuRow
        itemClassName={itemClass}
        iconClassName={iconClass}
        labelClassName={labelClass}
        hintClassName={hintClass}
        icon={item.starred ? StarOff : Star}
        label={item.starred ? '取消收藏' : '收藏'}
        onClick={() => {
          onToggleFlag(item, { starred: !item.starred });
          onCloseMenu();
        }}
      />
      <ContextMenuRow
        itemClassName={itemClass}
        iconClassName={iconClass}
        labelClassName={labelClass}
        hintClassName={hintClass}
        icon={item.archived ? ArchiveRestore : Archive}
        label={item.archived ? '取消归档' : '归档'}
        onClick={() => {
          onToggleFlag(item, { archived: !item.archived });
          onCloseMenu();
        }}
      />
      <ContextMenuRow
        itemClassName={itemClass}
        iconClassName={iconClass}
        labelClassName={labelClass}
        hintClassName={hintClass}
        icon={Trash2}
        label="删除记录…"
        danger
        onClick={() => {
          onDelete(item);
          onCloseMenu();
        }}
      />
      <div className={sepClass} />
      <ContextMenuRow
        itemClassName={itemClass}
        iconClassName={iconClass}
        labelClassName={labelClass}
        hintClassName={hintClass}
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
        <ContextMenuRow
          itemClassName={itemClass}
          iconClassName={iconClass}
          labelClassName={labelClass}
          hintClassName={hintClass}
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
