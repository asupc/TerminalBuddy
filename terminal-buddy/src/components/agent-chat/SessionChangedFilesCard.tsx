import { memo, useState } from 'react';
import { ChevronDown, ChevronRight, Eye, FileCode2 } from 'lucide-react';
import type { GitChangedFile } from '../../services/tauri';
import { isPreviewableFilePath } from '../../services/preview';

interface SessionChangedFilesCardProps {
  repoRoot: string;
  files: GitChangedFile[];
  onOpenGitDiff: (filePath: string) => void;
  onPreviewFile?: (filePath: string) => void;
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

/**
 * Orca 风格会话结束「已更改的文件」汇总卡片：
 * 展示工作区 Git 变更文件与增删行数，点击文件打开 Git 变更对比；可预览文件（HTML/图片/SVG/PDF/MD）支持一键内置预览。
 */
export const SessionChangedFilesCard = memo(function SessionChangedFilesCard({
  repoRoot,
  files,
  onOpenGitDiff,
  onPreviewFile,
}: SessionChangedFilesCardProps) {
  const [expanded, setExpanded] = useState(true);
  if (files.length === 0) return null;

  const totalAdded = files.reduce((sum, item) => sum + (item.additions ?? 0), 0);
  const totalRemoved = files.reduce((sum, item) => sum + (item.deletions ?? 0), 0);

  return (
    <div className={`agent-session-changed-card${expanded ? ' open' : ''}`} aria-label="本次会话已更改的文件">
      <button
        type="button"
        className="agent-session-changed-head"
        aria-expanded={expanded}
        onClick={() => setExpanded(v => !v)}
      >
        <span className="agent-session-changed-title">{files.length} 个已更改的文件</span>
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
          {files.map(file => {
            const { name, dirDisplay, ext } = splitFileDisplay(repoRoot, file.path);
            const canPreview = Boolean(onPreviewFile && isPreviewableFilePath(file.path));
            const fullPath = `${repoRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${file.path.replace(/\\/g, '/').replace(/^\/+/, '')}`;
            return (
              <div key={file.path} className="agent-session-changed-row-wrap">
                <button
                  type="button"
                  className="agent-session-changed-row"
                  title={`点击使用 Git 对比 ${file.path}`}
                  onClick={() => onOpenGitDiff(file.path)}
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
    </div>
  );
});
