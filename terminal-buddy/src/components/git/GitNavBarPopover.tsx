import { FC, RefObject } from 'react';
import {
  Archive,
  ArrowDownToLine,
  ArrowUpFromLine,
  CircleSlash2,
  CloudDownload,
  FileDiff,
  GitBranch as GitBranchIcon,
  History as HistoryIcon,
  Plus,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
} from 'lucide-react';
import type { GitBranch, GitRepositoryStatus } from '../../services/tauri';
import { GitToolbarIcon, type GitAction, type PushDialogState } from './navbar-utils';

export const GitPushCommitPreview: FC<{ pushDialog: PushDialogState; compact?: boolean }> = ({
  pushDialog,
  compact = false,
}) => {
  const commits = pushDialog.result?.outgoingCommits ?? pushDialog.preview?.commits ?? [];
  const loading = pushDialog.phase === 'form' && pushDialog.previewLoading;
  const error = pushDialog.phase === 'form' ? pushDialog.previewError : '';
  const warning = pushDialog.preview?.warning;

  return (
    <div className={`git-push-preview ${compact ? 'compact' : ''}`}>
      <div className="git-push-preview-title">
        <span>待推送提交</span>
        <strong>{loading ? '计算中...' : `${commits.length} 个`}</strong>
      </div>
      {error && <div className="git-push-preview-message error">{error}</div>}
      {!error && warning && <div className="git-push-preview-message">{warning}</div>}
      {!loading && !error && commits.length === 0 && (
        <div className="git-push-preview-empty">没有待推送提交。</div>
      )}
      {!error && commits.length > 0 && (
        <div className="git-push-preview-table-wrap">
          <table className="git-push-preview-table">
            <thead>
              <tr>
                <th>提交</th>
                <th>作者</th>
                <th>日期</th>
                <th>消息</th>
              </tr>
            </thead>
            <tbody>
              {commits.map((commit) => (
                <tr key={commit.hash} title={commit.hash}>
                  <td>{commit.shortHash}</td>
                  <td>{commit.author}</td>
                  <td>{commit.date}</td>
                  <td>{commit.subject}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

interface GitBranchPopoverProps {
  popoverRef: RefObject<HTMLDivElement | null>;
  isStatusBar: boolean;
  popoverAnchor: { left: number; bottom: number } | null;
  status: GitRepositoryStatus;
  syncLabel: string;
  busy: boolean;
  hasChanges: boolean;
  branches: GitBranch[];
  branchesLoading: boolean;
  onRefreshStatus: () => void;
  onOpenChangesTab: () => void;
  onLoadHistory: () => void;
  onOpenPullOptions: () => void;
  onOpenPushDialog: () => void;
  onFetch: () => void;
  onOpenStashDialog: () => void;
  onOpenCreateBranch: () => void;
  onCheckoutBranch: (branch: GitBranch) => void;
  onRevertAll: () => void;
}

export const GitBranchPopover: FC<GitBranchPopoverProps> = ({
  popoverRef,
  isStatusBar,
  popoverAnchor,
  status,
  syncLabel,
  busy,
  hasChanges,
  branches,
  branchesLoading,
  onRefreshStatus,
  onOpenChangesTab,
  onLoadHistory,
  onOpenPullOptions,
  onOpenPushDialog,
  onFetch,
  onOpenStashDialog,
  onOpenCreateBranch,
  onCheckoutBranch,
  onRevertAll,
}) => {
  const branchList = (
    <div className={`git-popover-list${isStatusBar ? ' git-hub-branches' : ''}`}>
      {branchesLoading && <div className="git-empty">加载中...</div>}
      {!branchesLoading && branches.length === 0 && <div className="git-empty">无分支</div>}
      {!branchesLoading && branches.map((branch) => (
        <button
          key={`${branch.isRemote ? 'remote' : 'local'}:${branch.name}`}
          className={`git-list-row ${branch.isCurrent ? 'current' : ''}`}
          onClick={() => onCheckoutBranch(branch)}
          disabled={busy}
          title={branch.upstream ? `${branch.name} → ${branch.upstream}` : branch.name}
        >
          <span className="git-list-name">{branch.isCurrent ? `✓ ${branch.name}` : branch.name}</span>
          <span className="git-list-meta">{branch.isRemote ? '远程' : '本地'}</span>
        </button>
      ))}
    </div>
  );

  return (
    <div
      ref={popoverRef}
      className={`git-popover${isStatusBar ? ' git-popover-floating git-hub-popover' : ''}`}
      style={isStatusBar && popoverAnchor
        ? { position: 'fixed', left: popoverAnchor.left, bottom: popoverAnchor.bottom }
        : undefined}
    >
      {isStatusBar ? (
        <>
          <div className="git-hub-header">
            <div className="git-hub-header-main">
              <GitBranchIcon className="git-hub-header-icon" aria-hidden="true" />
              <span className="git-hub-header-branch" title={status.branch}>{status.branch}</span>
              {syncLabel && <span className="git-hub-header-sync">{syncLabel}</span>}
            </div>
            <button
              type="button"
              className="git-hub-icon-btn"
              onClick={onRefreshStatus}
              disabled={busy}
              title="刷新 Git 状态"
            >
              <RefreshCw size={13} />
            </button>
          </div>

          <div className="git-hub-grid">
            <button type="button" className="git-hub-tile commit" disabled={busy} onClick={onOpenChangesTab}>
              <FileDiff size={15} />
              <span>变更与提交</span>
              {hasChanges && <em className="git-hub-badge warn">{status.changedCount}</em>}
            </button>
            <button type="button" className="git-hub-tile history" disabled={busy} onClick={onLoadHistory}>
              <HistoryIcon size={15} />
              <span>提交日志</span>
            </button>
            <button
              type="button"
              className="git-hub-tile pull"
              disabled={busy || !status.hasRemote}
              onClick={onOpenPullOptions}
            >
              <ArrowDownToLine size={15} />
              <span>拉取 Pull</span>
              {status.behind > 0 && <em className="git-hub-badge info">↓{status.behind}</em>}
            </button>
            <button
              type="button"
              className="git-hub-tile push"
              disabled={busy || !status.hasRemote}
              onClick={onOpenPushDialog}
            >
              <ArrowUpFromLine size={15} />
              <span>推送 Push</span>
              {status.ahead > 0 && <em className="git-hub-badge ok">↑{status.ahead}</em>}
            </button>
            <button
              type="button"
              className="git-hub-tile fetch"
              disabled={busy || !status.hasRemote}
              onClick={onFetch}
            >
              <CloudDownload size={15} />
              <span>获取 Fetch</span>
            </button>
            <button type="button" className="git-hub-tile stash" disabled={busy} onClick={onOpenStashDialog}>
              <Archive size={15} />
              <span>贮藏 Stash</span>
            </button>
          </div>

          <div className="git-hub-section-bar">
            <span>分支切换</span>
            <button type="button" className="git-hub-new-branch" disabled={busy} onClick={onOpenCreateBranch}>
              <Plus size={12} />
              <span>新建分支</span>
            </button>
          </div>
          {branchList}

          {hasChanges && (
            <div className="git-hub-footer">
              <button type="button" className="git-hub-danger-btn" disabled={busy} onClick={onRevertAll}>
                <RotateCcw size={12} />
                <span>还原全部未提交变更 ({status.changedCount})…</span>
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="git-popover-header git-popover-header-flex">
            <span>分支</span>
            <button type="button" className="git-hub-new-branch" disabled={busy} onClick={onOpenCreateBranch}>
              <Plus size={12} />
              <span>新建</span>
            </button>
          </div>
          {branchList}
        </>
      )}
    </div>
  );
};

export const GitNavBarEmptyState: FC<{
  rootRef: RefObject<HTMLDivElement | null>;
  currentDirectory?: string | null;
  loadError: string;
  statusResolved: boolean;
}> = ({ rootRef, currentDirectory, loadError, statusResolved }) => {
  const state = !currentDirectory
    ? { kind: 'empty', label: '请选择目录以检查 Git 仓库', icon: CircleSlash2 }
    : loadError
      ? { kind: 'error', label: 'Git 信息加载失败', icon: TriangleAlert }
      : statusResolved
        ? { kind: 'empty', label: '当前目录不是 Git 仓库', icon: GitBranchIcon }
        : { kind: 'pending', label: 'Git', icon: GitBranchIcon };
  const StateIcon = state.icon;
  return (
    <div
      ref={rootRef}
      className={`git-nav-bar git-nav-state ${state.kind}`}
      role="status"
      aria-live="polite"
      title={loadError || currentDirectory || undefined}
    >
      <StateIcon className="git-nav-state-icon" aria-hidden="true" />
      <span>{state.label}</span>
    </div>
  );
};

export const GitNavBarActions: FC<{
  isStatusBar: boolean;
  status: GitRepositoryStatus;
  busy: boolean;
  onRefreshStatus: () => void;
  onOpenPullOptions: () => void;
  onStartPull: () => void;
  onOpenChangesTab: () => void;
  onOpenCommitDialog: () => void;
  onOpenPushDialog: () => void;
  onLoadHistory: () => void;
}> = ({
  isStatusBar,
  status,
  busy,
  onRefreshStatus,
  onOpenPullOptions,
  onStartPull,
  onOpenChangesTab,
  onOpenCommitDialog,
  onOpenPushDialog,
  onLoadHistory,
}) => (
  <div className="git-actions">
    {isStatusBar && (
      <button className="git-icon-btn refresh" onClick={onRefreshStatus} disabled={busy} title="刷新 Git 状态">
        <RefreshCw className="git-toolbar-icon" aria-hidden="true" />
      </button>
    )}
    <button
      className="git-icon-btn pull"
      onClick={isStatusBar ? onOpenPullOptions : onStartPull}
      disabled={busy || !status.hasRemote}
      title={isStatusBar ? '拉取选项 (Rebase / Autostash / Prune)' : '拉取最新代码'}
    >
      <GitToolbarIcon name="pull" />
    </button>
    <button
      className="git-icon-btn commit"
      onClick={isStatusBar ? onOpenChangesTab : onOpenCommitDialog}
      disabled={busy}
      title={isStatusBar ? '打开变更与提交工作台' : '提交（打开后重新检测变更）'}
    >
      <GitToolbarIcon name="commit" />
    </button>
    <button
      className="git-icon-btn push"
      onClick={onOpenPushDialog}
      disabled={busy || !status.hasRemote}
      title={status.hasRemote ? '推送' : '未配置远端仓库'}
    >
      <GitToolbarIcon name="push" />
    </button>
    <button className="git-icon-btn history" onClick={onLoadHistory} disabled={busy} title="历史记录">
      <GitToolbarIcon name="history" />
    </button>
  </div>
);

export const GIT_ACTION_LABELS: Record<Exclude<GitAction, null>, string> = {
  pull: '拉取',
  push: '推送',
  commit: '提交',
  checkout: '切换',
  fetch: '获取',
  revert: '还原',
};
