import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Eye, FileCode2 } from 'lucide-react';
import { openInExplorer, openPath, type GitChangedFile } from '../../services/tauri';
import { isPreviewableFilePath } from '../../services/preview';
import { supportsSystemExplorerOpen } from '../../services/platform';
import { isBinaryFile } from '../../utils/fileExtensions';
import { fitContextMenuToViewport } from '../../utils/contextMenu';
import { useAppStore } from '../../stores/appStore';

interface SessionChangedFilesCardProps {
  repoRoot: string;
  files: GitChangedFile[];
  onOpenGitDiff: (filePath: string) => void;
  onPreviewFile?: (filePath: string) => void;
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
  files,
  onOpenGitDiff,
  onPreviewFile,
}: SessionChangedFilesCardProps) {
  const [expanded, setExpanded] = useState(true);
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

  return (
    <div className={`agent-session-changed-card${expanded ? ' open' : ''}`} aria-label="本次会话已更改的文件">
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
