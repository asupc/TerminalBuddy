import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Eye, FileCode2, GitCommitHorizontal, Upload } from 'lucide-react';
import {
  getGitRepositoryStatus,
  gitCommitPaths,
  gitPushWithOptions,
  openInExplorer,
  openPath,
  type GitChangedFile,
} from '../../services/tauri';
import { loadGitRepositoryStatus } from '../../services/gitStatusCache';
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
  const [expanded, setExpanded] = useState(true);
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMsg, setCommitMsg] = useState('');
  const [gitBusy, setGitBusy] = useState<'commit' | 'commit-push' | 'push' | null>(null);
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
    if (!msg) {
      useAppStore.getState().showToast('请输入提交信息', 'info');
      return;
    }
    setGitBusy(andPush ? 'commit-push' : 'commit');
    try {
      const paths = visibleFiles.map(f => f.path);
      await gitCommitPaths(repoRoot, msg, paths);
      if (andPush) {
        await runPush();
        useAppStore.getState().showToast('已提交并推送到远端', 'success');
      } else {
        useAppStore.getState().showToast(`已提交 ${paths.length} 个文件`, 'success');
      }
      setCommitMsg('');
      setCommitOpen(false);
      void loadGitRepositoryStatus(repoRoot, { force: true }).catch(() => {});
      onGitMutated?.();
    } catch (err) {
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
      void loadGitRepositoryStatus(repoRoot, { force: true }).catch(() => {});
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
          <span className="agent-session-changed-toggle" aria-hidden="true">
            {expanded ? <ChevronDown /> : <ChevronRight />}
          </span>
        </button>
        <div className="agent-session-changed-git-actions">
          <button
            type="button"
            className={`agent-session-git-btn${commitOpen ? ' active' : ''}`}
            disabled={gitBusy !== null}
            title="一键提交本轮更改的文件"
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
            title="推送当前分支到远端"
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
            return (
              <div key={file.path} className="agent-session-changed-row-wrap">
                <button
                  type="button"
                  className="agent-session-changed-row"
                  title={binary ? `点击使用系统默认方式打开 ${file.path}` : `点击使用 Git 对比 ${file.path}`}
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
                    {ext && <span className="agent-session-changed-ext">· {ext}</span>}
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
