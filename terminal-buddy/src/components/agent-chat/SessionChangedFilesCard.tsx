import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Eye, FileCode2, GitCommitHorizontal, Upload } from 'lucide-react';
import {
  getGitRepositoryStatus,
  gitCommitPaths,
  gitGetChangedFiles,
  gitPushWithOptions,
  openInExplorer,
  openPath,
  type GitChangedFile,
} from '../../services/tauri';
import { loadGitRepositoryStatus, subscribeGitRepositoryStatus } from '../../services/gitStatusCache';
import { isPreviewableFilePath } from '../../services/preview';
import { supportsSystemExplorerOpen } from '../../services/platform';
import { isBinaryFile } from '../../utils/fileExtensions';
import { fitContextMenuToViewport } from '../../utils/contextMenu';
import { useAppStore } from '../../stores/appStore';

interface SessionChangedFilesCardProps {
  repoRoot: string;
  branch?: string;
  sessionTitle?: string;
  files: GitChangedFile[];
  onOpenGitDiff: (filePath: string) => void;
  onPreviewFile?: (filePath: string) => void;
  onGitMutated?: () => void;
}

interface FileContextMenuState {
  x: number;
  y: number;
  name: string;
  relPath: string;
  fullPath: string;
  isBinary: boolean;
  canPreview: boolean;
}

function splitFileDisplay(repoRoot: string, relPath: string): { name: string; dirDisplay: string; ext: string } {
  const normalized = relPath.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const dirPart = slash >= 0 ? normalized.slice(0, slash) : '';
  const rootClean = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const dirDisplay = dirPart ? `${rootClean}/${dirPart}` : rootClean;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : '';
  return { name, dirDisplay, ext };
}

function normalizeChangedKey(rawPath: string): string {
  const clean = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(clean) ? `${clean[0].toLowerCase()}${clean.slice(1)}` : clean;
}

/** git 在没有可提交内容时退出码为 1，这类提示不应把已提交状态误报为失败。 */
function isNothingToCommitError(err: unknown): boolean {
  const text = String(err ?? '');
  return text.includes('nothing added to commit')
    || text.includes('nothing to commit')
    || text.includes('no changes added to commit');
}

async function copyTextWithToast(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    useAppStore.getState().showToast(`已复制${label}`, 'success');
  } catch (err) {
    useAppStore.getState().showToast(`复制${label}失败：${String(err)}`, 'error');
  }
}

/**
 * Orca 风格会话结束「已更改的文件」汇总卡片：
 * - 仅展示文件（自动过滤目录条目）；
 * - 文本文件点击打开 Git 变更对比，二进制文件点击使用系统默认方式打开；
 * - 可预览文件（HTML/图片/SVG/PDF/MD）支持一键内置预览；
 * - 右键菜单支持复制文件名、复制文件路径、复制相对路径、系统默认打开、在资源管理器中打开等操作。
 */
export const SessionChangedFilesCard = memo(function SessionChangedFilesCard({
  repoRoot,
  branch,
  sessionTitle,
  files,
  onOpenGitDiff,
  onPreviewFile,
  onGitMutated,
}: SessionChangedFilesCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMsg, setCommitMsg] = useState('');
  const [gitBusy, setGitBusy] = useState<'commit' | 'commit-push' | 'push' | null>(null);
  // null 表示首次真实状态尚未返回；返回后与 Git 工作区实时对齐，已提交的文件不再显示为可提交。
  const [liveDirtyPaths, setLiveDirtyPaths] = useState<Set<string> | null>(null);
  const [branchAhead, setBranchAhead] = useState<number | null>(null);
  const refreshSeqRef = useRef(0);
  const refreshRunningRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const [ctxMenu, setCtxMenu] = useState<FileContextMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const visibleFiles = useMemo(
    () => files.filter(file => {
      const p = file.path.trim();
      if (!p || p.endsWith('/') || p.endsWith('\\')) return false;
      const { name } = splitFileDisplay(repoRoot, p);
      return name.length > 0;
    }),
    [files, repoRoot],
  );

  const refreshLiveGitState = useCallback(async (syncCache = false) => {
    if (refreshRunningRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    refreshRunningRef.current = true;
    const seq = ++refreshSeqRef.current;
    try {
      const [dirtyFiles, status] = await Promise.all([
        gitGetChangedFiles(repoRoot),
        getGitRepositoryStatus(repoRoot).catch(() => null),
      ]);
      if (seq === refreshSeqRef.current) {
        setLiveDirtyPaths(new Set(dirtyFiles.map(f => normalizeChangedKey(f.path))));
        setBranchAhead(status ? status.ahead : null);
      }
      if (syncCache) {
        void loadGitRepositoryStatus(repoRoot, { force: true, exact: true }).catch(() => {});
      }
    } catch {
      // 查询失败时保持上一次已知状态，避免把卡片误切为全部已提交。
    } finally {
      refreshRunningRef.current = false;
      if (refreshQueuedRef.current) {
        refreshQueuedRef.current = false;
        void refreshLiveGitState();
      }
    }
  }, [repoRoot]);

  useEffect(() => {
    setLiveDirtyPaths(null);
    void refreshLiveGitState();
    const unsubscribe = subscribeGitRepositoryStatus(() => {
      void refreshLiveGitState();
    });
    const onFocus = () => { void refreshLiveGitState(); };
    window.addEventListener('focus', onFocus);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', onFocus);
    };
  }, [refreshLiveGitState]);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('click', close);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('wheel', close, { passive: true });
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('wheel', close);
    };
  }, [ctxMenu]);

  const adjustMenuPosition = useCallback(() => {
    const menu = menuRef.current;
    if (!menu || !ctxMenu) return;
    const { width, height } = menu.getBoundingClientRect();
    const next = fitContextMenuToViewport(ctxMenu.x, ctxMenu.y, width, height);
    if (next.x !== ctxMenu.x || next.y !== ctxMenu.y) {
      setCtxMenu(prev => (prev ? { ...prev, ...next } : prev));
    }
  }, [ctxMenu]);

  useLayoutEffect(() => {
    if (ctxMenu) adjustMenuPosition();
  }, [ctxMenu, adjustMenuPosition]);

  const uncommittedCount = liveDirtyPaths
    ? visibleFiles.reduce((sum, file) => sum + (liveDirtyPaths.has(normalizeChangedKey(file.path)) ? 1 : 0), 0)
    : visibleFiles.length;
  const allCommitted = liveDirtyPaths !== null && visibleFiles.length > 0 && uncommittedCount === 0;

  useEffect(() => {
    if (allCommitted) setCommitOpen(false);
  }, [allCommitted]);

  if (visibleFiles.length === 0) return null;

  const totalAdded = visibleFiles.reduce((sum, item) => sum + (item.additions ?? 0), 0);
  const totalRemoved = visibleFiles.reduce((sum, item) => sum + (item.deletions ?? 0), 0);

  const openWithSystemDefault = (fullPath: string) => {
    void openPath(fullPath).catch(err => {
      useAppStore.getState().showToast(`打开文件失败：${String(err)}`, 'error');
    });
  };

  const revealInExplorer = (fullPath: string) => {
    void openInExplorer(fullPath).catch(err => {
      useAppStore.getState().showToast(`在资源管理器中打开失败：${String(err)}`, 'error');
    });
  };

  const suggestCommitMessage = () => {
    const cleanTitle = (sessionTitle ?? '').trim().replace(/\s+/g, ' ');
    if (cleanTitle && cleanTitle.length <= 60 && !['新会话', 'Claude Code', 'Codex', 'Antigravity'].includes(cleanTitle)) {
      return `feat: ${cleanTitle}`;
    }
    const names = visibleFiles.slice(0, 2).map(f => splitFileDisplay(repoRoot, f.path).name);
    const suffix = visibleFiles.length > 2 ? ` 等 ${visibleFiles.length} 个文件` : '';
    return `chore: update ${names.join(', ')}${suffix}`;
  };

  const runPush = async () => {
    const status = await getGitRepositoryStatus(repoRoot);
    const localBranch = status?.branch || branch || '';
    if (!localBranch || localBranch === 'HEAD') {
      throw new Error('当前处于游离 HEAD，无法自动推送');
    }
    const upstream = status?.upstream ?? '';
    const slash = upstream.indexOf('/');
    const remote = slash > 0 ? upstream.slice(0, slash) : 'origin';
    const remoteBranch = slash > 0 ? upstream.slice(slash + 1) : localBranch;
    await gitPushWithOptions({
      path: repoRoot,
      remote,
      localBranch,
      remoteBranch,
      setUpstream: !upstream,
      followTags: false,
      forceWithLease: false,
    });
  };

  const handleQuickCommit = async (andPush: boolean) => {
    const msg = commitMsg.trim();
    setGitBusy(andPush ? 'commit-push' : 'commit');
    try {
      // 提交前实时查询 Git 脏文件，只提交本轮记录中仍未提交的子集，避免重复提交报错。
      const dirtySet = await gitGetChangedFiles(repoRoot)
        .then(list => new Set(list.map(f => normalizeChangedKey(f.path))))
        .catch(() => liveDirtyPaths);
      const dirtyTargets = (dirtySet
        ? visibleFiles.filter(f => dirtySet.has(normalizeChangedKey(f.path)))
        : visibleFiles).map(f => f.path);

      if (dirtyTargets.length > 0 && !msg.trim()) {
        useAppStore.getState().showToast('请输入提交信息', 'info');
        return;
      }

      let committedCount = 0;
      if (dirtyTargets.length > 0) {
        try {
          await gitCommitPaths(repoRoot, msg.trim(), dirtyTargets);
          committedCount = dirtyTargets.length;
        } catch (commitErr) {
          // 并发或外部已提交导致“nothing to commit”时视为已提交，继续执行推送。
          if (!isNothingToCommitError(commitErr)) throw commitErr;
        }
      } else if (!andPush) {
        setCommitMsg('');
        setCommitOpen(false);
        await loadGitRepositoryStatus(repoRoot, { force: true, exact: true }).catch(() => null);
        await refreshLiveGitState(true);
        useAppStore.getState().showToast('本轮文件均已提交，没有可提交的更改', 'info');
        onGitMutated?.();
        return;
      }

      if (andPush) {
        await runPush();
        useAppStore.getState().showToast(
          committedCount > 0 ? '已提交并推送到远端' : '本轮文件均已提交，已同步到远端',
          'success',
        );
      } else {
        useAppStore.getState().showToast(`已提交 ${committedCount} 个文件`, 'success');
      }
      setCommitMsg('');
      setCommitOpen(false);
      await loadGitRepositoryStatus(repoRoot, { force: true, exact: true }).catch(() => null);
      await refreshLiveGitState(true);
      onGitMutated?.();
    } catch (err) {
      void loadGitRepositoryStatus(repoRoot, { force: true, exact: true }).catch(() => {});
      void refreshLiveGitState();
      useAppStore.getState().showToast(`${andPush ? '提交或推送' : '提交'}失败：${String(err)}`, 'error');
    } finally {
      setGitBusy(null);
    }
  };

  const handleQuickPush = async () => {
    setGitBusy('push');
    try {
      await runPush();
      useAppStore.getState().showToast('已推送到远端', 'success');
      await loadGitRepositoryStatus(repoRoot, { force: true, exact: true }).catch(() => null);
      await refreshLiveGitState(true);
      onGitMutated?.();
    } catch (err) {
      useAppStore.getState().showToast(`推送失败：${String(err)}`, 'error');
    } finally {
      setGitBusy(null);
    }
  };

  return (
    <div className={`agent-session-changed-card${expanded ? ' open' : ''}`} aria-label="本轮已更改的文件">
      <div className="agent-session-changed-head-row">
        <button
          type="button"
          className="agent-session-changed-head"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          <span className="agent-session-changed-title">{visibleFiles.length} 个已更改的文件</span>
          <span className="agent-diff-stats">
            {totalAdded > 0 && <span className="agent-diff-add">+{totalAdded}</span>}
            {totalRemoved > 0 && <span className="agent-diff-del">-{totalRemoved}</span>}
          </span>
          {allCommitted && (
            <span className="agent-session-changed-clean-tag" title="本轮更改的文件均已提交到本地 Git">
              均已提交
            </span>
          )}
          <span className="agent-session-changed-toggle" aria-hidden="true">
            {expanded ? <ChevronDown /> : <ChevronRight />}
          </span>
        </button>
        <div className="agent-session-changed-git-actions">
          <button
            type="button"
            className={`agent-session-git-btn${commitOpen ? ' active' : ''}`}
            disabled={gitBusy !== null || uncommittedCount === 0}
            title={uncommittedCount === 0
              ? '本轮文件均已提交，没有待提交的更改'
              : `一键提交本轮尚未提交的 ${uncommittedCount} 个更改文件`}
            onClick={() => {
              setCommitOpen(prev => {
                const next = !prev;
                if (next && !commitMsg.trim()) setCommitMsg(suggestCommitMessage());
                return next;
              });
            }}
          >
            <GitCommitHorizontal size={13} aria-hidden="true" />
            <span>Commit</span>
          </button>
          <button
            type="button"
            className="agent-session-git-btn"
            disabled={gitBusy !== null}
            title={branchAhead != null && branchAhead > 0
              ? `推送当前分支到远端（${branchAhead} 个未推送提交）`
              : '推送当前分支到远端'}
            onClick={() => { void handleQuickPush(); }}
          >
            <Upload size={13} aria-hidden="true" />
            <span>{gitBusy === 'push' ? '推送中…' : 'Push'}</span>
          </button>
        </div>
      </div>
      {commitOpen && (
        <div className="agent-session-commit-bar">
          <input
            type="text"
            className="agent-session-commit-input"
            value={commitMsg}
            disabled={gitBusy !== null}
            placeholder="输入提交信息（Enter 提交）"
            onChange={e => setCommitMsg(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleQuickCommit(false);
              } else if (e.key === 'Escape') {
                setCommitOpen(false);
              }
            }}
          />
          <button
            type="button"
            className="agent-btn small primary"
            disabled={gitBusy !== null || !commitMsg.trim()}
            onClick={() => { void handleQuickCommit(false); }}
          >
            {gitBusy === 'commit' ? '提交中…' : '提交'}
          </button>
          <button
            type="button"
            className="agent-btn small"
            disabled={gitBusy !== null || !commitMsg.trim()}
            onClick={() => { void handleQuickCommit(true); }}
          >
            {gitBusy === 'commit-push' ? '处理中…' : '提交并推送'}
          </button>
        </div>
      )}
      {expanded && (
        <div className="agent-session-changed-list">
          {visibleFiles.map(file => {
            const { name, dirDisplay, ext } = splitFileDisplay(repoRoot, file.path);
            const binary = isBinaryFile(file.path);
            const canPreview = Boolean(onPreviewFile && isPreviewableFilePath(file.path));
            const fullPath = `${repoRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${file.path.replace(/\\/g, '/').replace(/^\/+/, '')}`;
            const isCommitted = liveDirtyPaths !== null && !liveDirtyPaths.has(normalizeChangedKey(file.path));
            return (
              <div key={file.path} className="agent-session-changed-row-wrap">
                <button
                  type="button"
                  className="agent-session-changed-row"
                  title={isCommitted
                    ? `${file.path}（已提交到本地）`
                    : binary
                      ? `点击使用系统默认方式打开 ${file.path}`
                      : `点击使用 Git 对比 ${file.path}`}
                  onClick={() => {
                    if (binary) openWithSystemDefault(fullPath);
                    else onOpenGitDiff(file.path);
                  }}
                  onContextMenu={event => {
                    event.preventDefault();
                    event.stopPropagation();
                    setCtxMenu({
                      x: event.clientX,
                      y: event.clientY,
                      name,
                      relPath: file.path,
                      fullPath,
                      isBinary: binary,
                      canPreview,
                    });
                  }}
                >
                  <FileCode2 className="agent-session-changed-icon" aria-hidden="true" />
                  <span className="agent-session-changed-name">{name}</span>
                  <span className="agent-session-changed-dir">{dirDisplay}</span>
                  <span className="agent-session-changed-meta">
                    {(file.additions ?? 0) > 0 && <span className="agent-diff-add">+{file.additions}</span>}
                    {(file.deletions ?? 0) > 0 && <span className="agent-diff-del">-{file.deletions}</span>}
                    {isCommitted
                      ? <span className="agent-session-changed-clean-tag compact">已提交</span>
                      : ext && <span className="agent-session-changed-ext">· {ext}</span>}
                  </span>
                  <ChevronRight className="agent-session-changed-arrow" aria-hidden="true" />
                </button>
                {canPreview && (
                  <button
                    type="button"
                    className="agent-session-changed-preview-btn"
                    title={`内置预览 ${name}`}
                    aria-label={`内置预览 ${name}`}
                    onClick={event => {
                      event.stopPropagation();
                      onPreviewFile?.(fullPath);
                    }}
                  >
                    <Eye size={14} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {ctxMenu && createPortal(
        <div
          ref={menuRef}
          className="context-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={event => event.stopPropagation()}
        >
          {!ctxMenu.isBinary && (
            <div
              className="context-menu-item"
              onClick={() => {
                const rel = ctxMenu.relPath;
                setCtxMenu(null);
                onOpenGitDiff(rel);
              }}
            >
              查看 Git 变更对比
            </div>
          )}
          {ctxMenu.canPreview && (
            <div
              className="context-menu-item"
              onClick={() => {
                const full = ctxMenu.fullPath;
                setCtxMenu(null);
                onPreviewFile?.(full);
              }}
            >
              内置预览
            </div>
          )}
          <div
            className="context-menu-item"
            onClick={() => {
              const full = ctxMenu.fullPath;
              setCtxMenu(null);
              openWithSystemDefault(full);
            }}
          >
            使用系统默认方式打开
          </div>
          <div className="context-menu-separator" />
          <div
            className="context-menu-item"
            onClick={() => {
              const name = ctxMenu.name;
              setCtxMenu(null);
              void copyTextWithToast(name, '文件名');
            }}
          >
            复制文件名
          </div>
          <div
            className="context-menu-item"
            onClick={() => {
              const full = ctxMenu.fullPath;
              setCtxMenu(null);
              void copyTextWithToast(full, '文件路径');
            }}
          >
            复制文件路径
          </div>
          <div
            className="context-menu-item"
            onClick={() => {
              const rel = ctxMenu.relPath;
              setCtxMenu(null);
              void copyTextWithToast(rel, '相对路径');
            }}
          >
            复制相对路径
          </div>
          {supportsSystemExplorerOpen() && (
            <>
              <div className="context-menu-separator" />
              <div
                className="context-menu-item"
                onClick={() => {
                  const full = ctxMenu.fullPath;
                  setCtxMenu(null);
                  revealInExplorer(full);
                }}
              >
                在资源管理器中打开
              </div>
            </>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
});
