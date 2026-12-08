import { FC, useMemo } from 'react';
import { DiffEditor, type DiffOnMount } from '@monaco-editor/react';
import type { editor as MonacoEditor } from 'monaco-editor';
import { attachSafeDiffModelDisposal } from '../../utils/monacoLoader';
import type { GitHistoryFile, GitHistoryFileDiff } from '../../services/tauri';
import { getMonacoLanguage } from '../../utils/fileExtensions';

const BASE_HISTORY_DIFF_OPTIONS: MonacoEditor.IDiffEditorConstructionOptions = {
  readOnly: true,
  originalEditable: false,
  automaticLayout: true,
  minimap: { enabled: false },
  // 同未提交变更页：关掉 Monaco 默认 30px 宽的 diff overview，避免右侧出现一根过粗的“滚动条”。
  renderOverviewRuler: false,
  scrollBeyondLastLine: false,
  wordWrap: 'off',
  folding: true,
  renderWhitespace: 'selection',
};

const handleDiffMount: DiffOnMount = (diffEditor) => {
  attachSafeDiffModelDisposal(diffEditor);
};

interface GitHistoryDiffPreviewProps {
  selectedFile: GitHistoryFile | null;
  diff: GitHistoryFileDiff | null;
  loading: boolean;
  error: string;
  sideBySide?: boolean;
  onToggleSideBySide?: () => void;
}

function shortRevision(revision?: string): string {
  return revision ? revision.slice(0, 8) : '-';
}

export const GitHistoryDiffPreview: FC<GitHistoryDiffPreviewProps> = ({
  selectedFile,
  diff,
  loading,
  error,
  sideBySide = true,
  onToggleSideBySide,
}) => {
  const diffOptions = useMemo<MonacoEditor.IDiffEditorConstructionOptions>(
    () => ({ ...BASE_HISTORY_DIFF_OPTIONS, renderSideBySide: sideBySide }),
    [sideBySide],
  );

  if (!selectedFile) {
    return <div className="git-history-diff-empty">点击左侧变更文件查看差异</div>;
  }

  const title = selectedFile.oldPath && selectedFile.oldPath !== selectedFile.path
    ? `${selectedFile.oldPath} -> ${selectedFile.path}`
    : selectedFile.path;

  return (
    <div className="git-history-diff">
      <div className="git-history-diff-header">
        <div className="git-history-diff-title" title={title}>
          <span className={`git-history-file-status ${selectedFile.statusCode}`}>{selectedFile.statusCode}</span>
          <span>{title}</span>
        </div>
        <div className="git-history-diff-actions">
          <span className="git-history-diff-meta">
            {diff ? `${shortRevision(diff.oldRevision)} → ${shortRevision(diff.newRevision)}` : selectedFile.status}
          </span>
          {onToggleSideBySide && (
            <button
              type="button"
              className="git-history-diff-mode-btn"
              onClick={onToggleSideBySide}
              title={sideBySide ? '切换为行内对比' : '切换为并排对比'}
            >
              {sideBySide ? '并排对比' : '行内对比'}
            </button>
          )}
        </div>
      </div>

      {loading && <div className="git-history-diff-empty">加载差异中…</div>}
      {!loading && error && <div className="git-history-diff-empty error">{error}</div>}
      {!loading && !error && diff?.binary && (
        <div className="git-history-diff-empty">二进制文件暂不支持文本预览。</div>
      )}
      {!loading && !error && diff && !diff.binary && (
        <div className="git-history-diff-editor">
          <DiffEditor
            height="100%"
            language={getMonacoLanguage(diff.path)}
            modified={diff.newContent}
            original={diff.oldContent}
            keepCurrentOriginalModel
            keepCurrentModifiedModel
            onMount={handleDiffMount}
            theme="vs-dark"
            options={diffOptions}
          />
        </div>
      )}
    </div>
  );
};
