import { FC, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { DiffEditor, type DiffOnMount } from '@monaco-editor/react';
import type { editor as MonacoEditor } from 'monaco-editor';
import { attachSafeDiffModelDisposal } from '../../utils/monacoLoader';
import { AppContextMenu, AppContextMenuItem, AppContextMenuSeparator } from '../shared/context-menu';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Folder,
  FolderOpen,
  List,
  ListTree,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  Rows2,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import {
  gitCommitPathsWithOptions,
  gitGetChangedFiles,
  gitGetWorktreeFileDiff,
  gitPushWithOptions,
  type GitChangedFile,
  type GitWorktreeFileDiff,
  gitRevertPaths,
} from '../../services/tauri';
import {
  getCachedGitRepositoryStatus,
  loadGitRepositoryStatus,
  subscribeGitRepositoryStatus,
} from '../../services/gitStatusCache';
import { gitRepositoryKey } from '../../services/gitOperationState';
import { getMonacoLanguage } from '../../utils/fileExtensions';
import { useResizablePanel } from '../../hooks/useResizablePanel';
import { showConfirm } from '../../services/dialog';
import { useAppStore } from '../../stores/appStore';
import {
  formatDiffReviewPrompt,
  getCommentsForRepo,
  useDiffReviewStore,
} from '../../stores/diffReviewStore';
import './GitChangesPage.css';

const LIST_WIDTH_KEY = 'gitChanges.listWidth';
const RECENT_COMMIT_MESSAGES_KEY = 'tb_git_recent_commit_msgs_v1';
const DEFAULT_LIST_WIDTH = 420;
const COMMIT_PREFIXES = ['feat: ', 'fix: ', 'ui: ', 'refactor: '] as const;



/** 文件导航宽度按浏览器本地偏好保存；非法值回落到默认宽度。 */
function readListWidth(): number {
  try {
    const stored = Number(localStorage.getItem(LIST_WIDTH_KEY));
    return Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_LIST_WIDTH;
  } catch {
    return DEFAULT_LIST_WIDTH;
  }
}

function readRecentCommitMessages(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_COMMIT_MESSAGES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 12) : [];
  } catch {
    return [];
  }
}

function saveRecentCommitMessage(message: string): string[] {
  const trimmed = message.trim();
  if (!trimmed) return readRecentCommitMessages();
  const next = [trimmed, ...readRecentCommitMessages().filter((item) => item !== trimmed)].slice(0, 12);
  try {
    localStorage.setItem(RECENT_COMMIT_MESSAGES_KEY, JSON.stringify(next));
  } catch {
    // 隐私模式忽略
  }
  return next;
}

interface GitChangesPageProps {
  repoRoot: string;
  branch: string;
  initialFilePath?: string;
  selectSeq?: number;
}

function matchInitialGitFile(files: GitChangedFile[], target?: string): GitChangedFile | undefined {
  if (!target) return undefined;
  const norm = target.replace(/\\/g, '/').replace(/^\.?\/+/, '');
  const lower = norm.toLowerCase();
  return (
    files.find((f) => f.path.replace(/\\/g, '/') === norm)
    ?? files.find((f) => f.path.replace(/\\/g, '/').toLowerCase() === lower)
    ?? files.find((f) => {
      const fp = f.path.replace(/\\/g, '/').toLowerCase();
      return fp.endsWith(`/${lower}`) || lower.endsWith(`/${fp}`);
    })
  );
}

type StatusFilter = 'all' | 'M' | 'A' | 'D';

type GitChangeTreeNode =
  | { kind: 'dir'; name: string; path: string; children: GitChangeTreeNode[] }
  | { kind: 'file'; name: string; path: string; file: GitChangedFile };

/** 把 Git 返回的仓库内相对路径按 `/`（兼容 `\`）拆开，构建成文件夹树。 */
function buildGitChangeTree(files: GitChangedFile[]): GitChangeTreeNode[] {
  const roots: GitChangeTreeNode[] = [];
  const directories = new Map<string, Extract<GitChangeTreeNode, { kind: 'dir' }>>();

  for (const file of files) {
    const segments = file.path.split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0) continue;
    let children = roots;
    let prefix = '';
    for (let index = 0; index < segments.length - 1; index += 1) {
      prefix = prefix ? `${prefix}/${segments[index]}` : segments[index];
      let directory = directories.get(prefix);
      if (!directory) {
        directory = { kind: 'dir', name: segments[index], path: prefix, children: [] };
        directories.set(prefix, directory);
        children.push(directory);
      }
      children = directory.children;
    }
    children.push({
      kind: 'file',
      name: segments[segments.length - 1],
      path: file.path,
      file,
    });
  }

  const sortNodes = (nodes: GitChangeTreeNode[]) => {
    nodes.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'dir' ? -1 : 1;
      return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' });
    });
    for (const node of nodes) {
      if (node.kind === 'dir') sortNodes(node.children);
    }
  };
  sortNodes(roots);
  return roots;
}

/** 由中文状态标签推导单字母状态码，与历史页的状态徽标保持同一套配色。 */
function statusCodeOf(file: GitChangedFile): string {
  if (file.untracked) return 'A';
  switch (file.status) {
    case '冲突': return 'U';
    case '已添加': return 'A';
    case '已删除': return 'D';
    case '已重命名': return 'R';
    case '已复制': return 'C';
    default: return 'M';
  }
}

function statusTitle(file: GitChangedFile): string {
  const staged = file.untracked ? '' : file.staged ? ' · 已暂存' : ' · 未暂存';
  return `${file.status}${staged}\n${file.path}`;
}

/**
 * 变更与提交一体化工作台（TortoiseGit 风格）：
 * 左侧支持勾选文件、树形/平铺切换、按状态过滤、右键还原，底部直接集成提交区（模板、历史消息、Amend、提交并推送）；
 * 右侧使用 Monaco DiffEditor 实时对比 HEAD 与工作区，支持并排/行内切换。
 */
export const GitChangesPage: FC<GitChangesPageProps> = ({ repoRoot, branch, initialFilePath, selectSeq }) => {
  const showToast = useAppStore((s) => s.showToast);
  const [files, setFiles] = useState<GitChangedFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [checkedPaths, setCheckedPaths] = useState<Set<string>>(() => new Set());
  const [treeMode, setTreeMode] = useState(true);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const commentsByRepo = useDiffReviewStore((st) => st.commentsByRepo);
  const addReviewComment = useDiffReviewStore((st) => st.addComment);
  const removeReviewComment = useDiffReviewStore((st) => st.removeComment);
  const clearReviewComments = useDiffReviewStore((st) => st.clearComments);
  const dispatchFeedbackToAgent = useDiffReviewStore((st) => st.dispatchFeedbackToAgent);
  const reviewComments = useMemo(
    () => getCommentsForRepo(commentsByRepo, repoRoot),
    [commentsByRepo, repoRoot],
  );
  const diffEditorRef = useRef<MonacoEditor.IStandaloneDiffEditor | null>(null);
  const [cursorSelection, setCursorSelection] = useState<{ startLine: number; endLine: number; snippet: string }>({
    startLine: 1,
    endLine: 1,
    snippet: '',
  });
  const [commentComposerOpen, setCommentComposerOpen] = useState(false);
  const [commentDraft, setCommentDraft] = useState('');
  const selectedPathRef = useRef<string | null>(null);
  selectedPathRef.current = selectedPath;

  const handleDiffMount: DiffOnMount = useCallback((diffEditor) => {
    attachSafeDiffModelDisposal(diffEditor);
    diffEditorRef.current = diffEditor;
    const modified = diffEditor.getModifiedEditor();
    const syncSelection = () => {
      const sel = modified.getSelection();
      const model = modified.getModel();
      if (!sel || !model) return;
      const startLine = Math.max(1, sel.startLineNumber);
      const endLine = Math.max(startLine, sel.endLineNumber);
      const maxLine = Math.min(endLine, startLine + 5, model.getLineCount());
      const lines: string[] = [];
      for (let ln = startLine; ln <= maxLine; ln += 1) {
        lines.push(model.getLineContent(ln));
      }
      setCursorSelection({ startLine, endLine, snippet: lines.join('\n') });
    };
    syncSelection();
    modified.onDidChangeCursorSelection(syncSelection);
    modified.addAction({
      id: 'tb.addDiffReviewComment',
      label: '添加行内批注给 Agent 修复',
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 1.5,
      run: () => {
        syncSelection();
        setCommentComposerOpen(true);
      },
    });
  }, []);

  const handleAddReviewComment = useCallback(() => {
    const text = commentDraft.trim();
    const filePath = selectedPathRef.current;
    if (!text || !filePath) return;
    addReviewComment(repoRoot, {
      filePath,
      startLine: cursorSelection.startLine,
      endLine: cursorSelection.endLine,
      codeSnippet: cursorSelection.snippet,
      comment: text,
    });
    setCommentDraft('');
    setCommentComposerOpen(false);
    showToast(`已添加批注：${filePath}:${cursorSelection.startLine}`, 'success');
  }, [addReviewComment, commentDraft, cursorSelection, repoRoot, showToast]);

  const handleSendReviewToAgent = useCallback(() => {
    if (reviewComments.length === 0) return;
    const prompt = formatDiffReviewPrompt(reviewComments);
    const store = useAppStore.getState();
    const normRoot = repoRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const nativeTabs = store.agentTabs.filter((t) => t.shape === 'native');
    const matchedTab = nativeTabs.find((t) => {
      const p = t.projectPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      return p === normRoot || p.startsWith(`${normRoot}/`) || normRoot.startsWith(`${p}/`);
    }) ?? nativeTabs[0];
    if (!matchedTab) {
      void navigator.clipboard?.writeText(prompt).catch(() => {});
      showToast('当前未打开原生会话，已将批注内容复制到剪贴板', 'info');
      return;
    }
    dispatchFeedbackToAgent(repoRoot, prompt, matchedTab.sessionId);
    clearReviewComments(repoRoot);
    store.setActiveAgentTab(matchedTab.key);
    showToast(`已将 ${reviewComments.length} 条 Diff 批注发送到原生会话`, 'success');
  }, [clearReviewComments, dispatchFeedbackToAgent, repoRoot, reviewComments, showToast]);
  const [sideBySide, setSideBySide] = useState(true);
  const [diff, setDiff] = useState<GitWorktreeFileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [commitMessage, setCommitMessage] = useState('');
  const [amendLast, setAmendLast] = useState(false);
  const [recentMessages, setRecentMessages] = useState<string[]>(readRecentCommitMessages);
  const [submitting, setSubmitting] = useState(false);
  const [reverting, setReverting] = useState(false);
  const [fileContextMenu, setFileContextMenu] = useState<{ x: number; y: number; file: GitChangedFile } | null>(null);
  const [initialListWidth] = useState(readListWidth);

  const { width: listWidth, isResizing, resizeHandleProps } = useResizablePanel({
    defaultWidth: initialListWidth,
    minWidth: 280,
    maxWidth: 760,
    onResizeEnd: (width) => {
      try {
        localStorage.setItem(LIST_WIDTH_KEY, String(width));
      } catch {
        // 隐私模式下写入失败不影响本次会话。
      }
    },
  });

  const diffOptions = useMemo<MonacoEditor.IDiffEditorConstructionOptions>(() => ({
    readOnly: true,
    originalEditable: false,
    automaticLayout: true,
    renderSideBySide: sideBySide,
    minimap: { enabled: false },
    renderOverviewRuler: false,
  }), [sideBySide]);

  const loadSeqRef = useRef(0);
  const lastCachedStatusRef = useRef(getCachedGitRepositoryStatus(repoRoot, { exact: true }));
  const initializedSelectionRef = useRef(false);
  const pendingInitialFileRef = useRef<string | undefined>(initialFilePath);

  useEffect(() => () => {
    loadSeqRef.current += 1;
  }, []);

  const loadFiles = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const next = await gitGetChangedFiles(repoRoot);
      if (seq !== loadSeqRef.current) return;
      setFiles(next);
      setCheckedPaths((prev) => {
        const validSet = new Set(next.map((f) => f.path));
        if (!initializedSelectionRef.current) {
          initializedSelectionRef.current = true;
          // 首次打开默认勾选已跟踪的变更文件，未跟踪文件保持勾选以便快速提交
          return new Set(next.map((f) => f.path));
        }
        const retained = new Set<string>();
        for (const p of prev) {
          if (validSet.has(p)) retained.add(p);
        }
        return retained;
      });
      const requested = matchInitialGitFile(next, pendingInitialFileRef.current);
      if (requested) {
        pendingInitialFileRef.current = undefined;
        setSelectedPath(requested.path);
      } else {
        setSelectedPath((current) => (
          current && next.some((file) => file.path === current) ? current : next[0]?.path ?? null
        ));
      }
      setRefreshVersion((version) => version + 1);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(String(err));
      setFiles([]);
      setSelectedPath(null);
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [repoRoot]);

  useEffect(() => {
    initializedSelectionRef.current = false;
    pendingInitialFileRef.current = initialFilePath;
    lastCachedStatusRef.current = getCachedGitRepositoryStatus(repoRoot, { exact: true });
    void loadFiles();
  }, [loadFiles, repoRoot]);

  useEffect(() => {
    if (!initialFilePath && selectSeq == null) return;
    pendingInitialFileRef.current = initialFilePath;
    void loadFiles();
  }, [initialFilePath, selectSeq, loadFiles]);

  useEffect(() => {
    const unsubscribe = subscribeGitRepositoryStatus(() => {
      const cached = getCachedGitRepositoryStatus(repoRoot, { exact: true });
      const prev = lastCachedStatusRef.current;
      if (
        cached?.status
        && gitRepositoryKey(cached.status.repoRoot) === gitRepositoryKey(repoRoot)
        && (cached.updatedAt !== prev?.updatedAt || cached.status !== prev?.status)
      ) {
        lastCachedStatusRef.current = cached;
        void loadFiles();
      }
    });
    return unsubscribe;
  }, [loadFiles, repoRoot]);

  useEffect(() => {
    if (!selectedPath) {
      setDiff(null);
      setDiffError('');
      setDiffLoading(false);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError('');
    setDiff(null);
    gitGetWorktreeFileDiff(repoRoot, selectedPath, null)
      .then((next) => { if (!cancelled) setDiff(next); })
      .catch((err) => { if (!cancelled) setDiffError(String(err)); })
      .finally(() => { if (!cancelled) setDiffLoading(false); });
    return () => { cancelled = true; };
  }, [repoRoot, selectedPath, refreshVersion]);

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return files.filter((file) => {
      const code = statusCodeOf(file);
      if (statusFilter !== 'all' && code !== statusFilter) return false;
      if (q && !file.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [files, statusFilter, searchQuery]);

  const totals = useMemo(() => files.reduce(
    (acc, file) => ({
      count: acc.count + 1,
      additions: acc.additions + file.additions,
      deletions: acc.deletions + file.deletions,
    }),
    { count: 0, additions: 0, deletions: 0 },
  ), [files]);

  const visibleCheckedPaths = useMemo(
    () => filteredFiles.filter((f) => checkedPaths.has(f.path)).map((f) => f.path),
    [filteredFiles, checkedPaths],
  );
  const allVisibleChecked = filteredFiles.length > 0 && visibleCheckedPaths.length === filteredFiles.length;

  const tree = useMemo(() => buildGitChangeTree(filteredFiles), [filteredFiles]);

  const toggleDirectory = useCallback((path: string) => {
    setCollapsedDirs((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const toggleFileCheck = useCallback((path: string) => {
    setCheckedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const toggleSelectAllVisible = useCallback(() => {
    setCheckedPaths((prev) => {
      const next = new Set(prev);
      if (allVisibleChecked) {
        for (const f of filteredFiles) next.delete(f.path);
      } else {
        for (const f of filteredFiles) next.add(f.path);
      }
      return next;
    });
  }, [allVisibleChecked, filteredFiles]);

  const handleRevertPaths = useCallback(async (paths: string[]) => {
    if (paths.length === 0 || reverting) return;
    const preview = paths.slice(0, 6).join('\n') + (paths.length > 6 ? `\n…等共 ${paths.length} 个文件` : '');
    const confirmed = await showConfirm(
      `确定还原以下 ${paths.length} 个文件的未提交修改吗？（未跟踪文件将被删除，操作不可撤销）\n\n${preview}`,
      { title: '还原工作区修改 (Revert)', confirmText: '确认还原', cancelText: '取消', danger: true },
    );
    if (!confirmed) return;
    setReverting(true);
    try {
      const msg = await gitRevertPaths(repoRoot, paths);
      showToast(msg || `已还原 ${paths.length} 个文件`, 'success');
      await loadGitRepositoryStatus(repoRoot, { force: true, exact: true }).catch(() => null);
      await loadFiles();
    } catch (err) {
      showToast(`还原失败：${String(err)}`, 'error');
    } finally {
      setReverting(false);
    }
  }, [repoRoot, reverting, showToast, loadFiles]);

  const handleCommit = useCallback(async (andPush: boolean) => {
    const trimmed = commitMessage.trim();
    const selectedToCommit = files.filter((f) => checkedPaths.has(f.path)).map((f) => f.path);
    if (!trimmed) {
      showToast('请输入提交说明', 'error');
      return;
    }
    if (selectedToCommit.length === 0 && !amendLast) {
      showToast('请至少勾选一个要提交的文件', 'error');
      return;
    }
    setSubmitting(true);
    try {
      await gitCommitPathsWithOptions(repoRoot, trimmed, selectedToCommit, amendLast);
      setRecentMessages(saveRecentCommitMessage(trimmed));
      setCommitMessage('');
      setAmendLast(false);
      showToast(amendLast ? '已修改上次提交' : `已提交 ${selectedToCommit.length} 个文件`, 'success');

      if (andPush) {
        const status = await loadGitRepositoryStatus(repoRoot, { force: true, exact: true }).catch(() => null);
        const upstream = status?.upstream ?? '';
        const slashIdx = upstream.indexOf('/');
        const remote = slashIdx > 0 ? upstream.slice(0, slashIdx) : 'origin';
        const remoteBranch = slashIdx > 0 ? upstream.slice(slashIdx + 1) : (status?.branch || branch);
        await gitPushWithOptions({
          path: repoRoot,
          remote,
          localBranch: status?.branch || branch,
          remoteBranch,
          setUpstream: !status?.upstream,
          followTags: false,
          forceWithLease: amendLast,
          operationId: null,
        });
        showToast(`已推送至 ${remote}/${remoteBranch}`, 'success');
      }

      await loadGitRepositoryStatus(repoRoot, { force: true, exact: true }).catch(() => null);
      await loadFiles();
    } catch (err) {
      showToast(`${andPush ? '提交或推送' : '提交'}失败：${String(err)}`, 'error');
    } finally {
      setSubmitting(false);
    }
  }, [commitMessage, files, checkedPaths, amendLast, repoRoot, branch, showToast, loadFiles]);

  const renderFileRow = (file: GitChangedFile, displayName: string, indent: number, showDirPath: boolean) => {
    const code = statusCodeOf(file);
    const checked = checkedPaths.has(file.path);
    const dirPart = showDirPath && file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
    return (
      <div
        key={`file:${file.path}`}
        className={`git-changes-row${file.path === selectedPath ? ' selected' : ''}`}
        style={{ paddingLeft: indent }}
        onClick={() => setSelectedPath(file.path)}
        onContextMenu={(e) => {
          e.preventDefault();
          setSelectedPath(file.path);
          setFileContextMenu({ x: e.clientX, y: e.clientY, file });
        }}
        title={statusTitle(file)}
      >
        <input
          type="checkbox"
          className="git-changes-checkbox"
          checked={checked}
          onChange={() => toggleFileCheck(file.path)}
          onClick={(e) => e.stopPropagation()}
          aria-label={`选择提交 ${file.path}`}
        />
        <span className={`git-changes-status ${code}`}>{code}</span>
        <span className="git-changes-path-wrap">
          <span className="git-changes-path">{displayName}</span>
          {dirPart && <span className="git-changes-subpath">{dirPart}</span>}
        </span>
        <span className="git-changes-counts">
          {file.additions > 0 && <span className="add">+{file.additions}</span>}
          {file.deletions > 0 && <span className="del">-{file.deletions}</span>}
        </span>
        <button
          type="button"
          className="git-changes-row-revert"
          title="还原此文件 (Revert)"
          disabled={reverting}
          onClick={(e) => {
            e.stopPropagation();
            void handleRevertPaths([file.path]);
          }}
        >
          <RotateCcw size={12} aria-hidden="true" />
        </button>
      </div>
    );
  };

  const renderNodes = (nodes: GitChangeTreeNode[], depth: number): ReactElement[] => nodes.map((node) => {
    const indent = 10 + depth * 14;
    if (node.kind === 'dir') {
      const collapsed = collapsedDirs.has(node.path);
      return (
        <div key={`dir:${node.path}`} className="git-changes-tree-group">
          <button
            type="button"
            className="git-changes-dir"
            style={{ paddingLeft: indent }}
            onClick={() => toggleDirectory(node.path)}
            title={node.path}
            aria-expanded={!collapsed}
          >
            {collapsed
              ? <ChevronRight className="git-changes-dir-chevron" aria-hidden="true" />
              : <ChevronDown className="git-changes-dir-chevron" aria-hidden="true" />}
            {collapsed
              ? <Folder className="git-changes-dir-icon" aria-hidden="true" />
              : <FolderOpen className="git-changes-dir-icon" aria-hidden="true" />}
            <span className="git-changes-dir-name">{node.name}</span>
          </button>
          {!collapsed && renderNodes(node.children, depth + 1)}
        </div>
      );
    }
    return renderFileRow(node.file, node.name, indent, false);
  });

  const activeFile = files.find((f) => f.path === selectedPath) ?? null;

  return (
    <div className="git-changes-page" aria-label="Git 变更与提交">
      <div className="git-changes-titlebar">
        <div className="git-changes-title" title={repoRoot}>
          <span className="git-changes-branch" title="当前分支">{branch}</span>
          <span>{repoRoot} · 变更与提交</span>
          <span className="git-changes-meta-inline">
            {totals.count} 个文件
            {totals.additions > 0 && <span className="add"> +{totals.additions}</span>}
            {totals.deletions > 0 && <span className="del"> -{totals.deletions}</span>}
          </span>
        </div>
        <div className="git-changes-actions">
          <button
            type="button"
            onClick={() => setSideBySide((v) => !v)}
            title={sideBySide ? '切换为行内对比' : '切换为并排对比'}
            aria-label={sideBySide ? '切换为行内对比' : '切换为并排对比'}
          >
            {sideBySide ? <Columns2 aria-hidden="true" /> : <Rows2 aria-hidden="true" />}
          </button>
          {activeFile && (
            <button
              type="button"
              onClick={() => void handleRevertPaths([activeFile.path])}
              disabled={reverting}
              title={`还原当前文件：${activeFile.path}`}
              aria-label="还原当前文件"
            >
              <RotateCcw aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadFiles()}
            disabled={loading}
            title="刷新变更列表"
            aria-label="刷新变更列表"
          >
            <RefreshCw aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="git-changes-body">
        <div className="git-changes-left" style={{ width: listWidth, flexBasis: listWidth }}>
          <div className="git-changes-toolbar">
            <label className="git-changes-select-all">
              <input
                type="checkbox"
                className="git-changes-checkbox"
                checked={allVisibleChecked}
                onChange={toggleSelectAllVisible}
              />
              <span>已选 {visibleCheckedPaths.length} / {filteredFiles.length}</span>
            </label>
            <div className="git-changes-toolbar-right">
              <button
                type="button"
                className="git-changes-mini-btn"
                onClick={() => setTreeMode((v) => !v)}
                title={treeMode ? '切换为平铺列表' : '切换为树形目录'}
              >
                {treeMode ? <ListTree size={13} aria-hidden="true" /> : <List size={13} aria-hidden="true" />}
                <span>{treeMode ? '树形' : '平铺'}</span>
              </button>
              <button
                type="button"
                className="git-changes-mini-btn danger"
                disabled={visibleCheckedPaths.length === 0 || reverting}
                onClick={() => void handleRevertPaths(visibleCheckedPaths)}
                title="还原已勾选的变更文件"
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>还原选中</span>
              </button>
            </div>
          </div>

          <div className="git-changes-filterbar">
            <div className="git-changes-chips">
              {([['all', '全部'], ['M', '修改'], ['A', '新增'], ['D', '删除']] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`git-changes-chip${statusFilter === key ? ' active' : ''}`}
                  onClick={() => setStatusFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              type="text"
              className="git-changes-search"
              placeholder="过滤路径…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <div className="git-changes-list">
            {loading && files.length === 0 && <div className="git-changes-empty">加载中...</div>}
            {!loading && error && <div className="git-changes-empty error">{error}</div>}
            {!loading && !error && filteredFiles.length === 0 && (
              <div className="git-changes-empty">
                {files.length === 0 ? '工作区没有未提交变更' : '没有符合过滤条件的变更文件'}
              </div>
            )}
            {treeMode
              ? renderNodes(tree, 0)
              : filteredFiles.map((f) => renderFileRow(f, f.path.split(/[\\/]/).pop() || f.path, 10, true))}
          </div>

          <div className="git-changes-commit-box">
            <div className="git-changes-commit-head">
              <div className="git-changes-prefixes">
                {COMMIT_PREFIXES.map((prefix) => (
                  <button
                    key={prefix}
                    type="button"
                    className="git-changes-prefix-btn"
                    onClick={() => {
                      setCommitMessage((prev) => prefix + prev.replace(/^(feat|fix|ui|refactor|docs|chore):\s*/i, ''));
                    }}
                  >
                    {prefix.trim()}
                  </button>
                ))}
              </div>
              {recentMessages.length > 0 && (
                <select
                  className="git-changes-recent-select"
                  value=""
                  onChange={(e) => {
                    if (e.target.value) setCommitMessage(e.target.value);
                  }}
                  title="复用历史提交信息"
                >
                  <option value="">历史消息</option>
                  {recentMessages.map((msg) => (
                    <option key={msg} value={msg}>
                      {msg.length > 36 ? `${msg.slice(0, 36)}…` : msg}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <textarea
              className="git-changes-commit-input"
              placeholder="输入提交说明（Ctrl+Enter 快速提交）…"
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleCommit(false);
                }
              }}
              disabled={submitting}
            />
            <div className="git-changes-commit-options">
              <label className="git-changes-select-all" title="修改最近一次提交（git commit --amend）">
                <input
                  type="checkbox"
                  className="git-changes-checkbox"
                  checked={amendLast}
                  onChange={(e) => setAmendLast(e.target.checked)}
                  disabled={submitting}
                />
                <span>Amend 修改上次提交</span>
              </label>
              <span className="git-changes-char-count">{commitMessage.trim().length} 字</span>
            </div>
            <div className="git-changes-commit-actions">
              <button
                type="button"
                className="git-changes-commit-btn primary"
                disabled={submitting || (!amendLast && visibleCheckedPaths.length === 0 && checkedPaths.size === 0)}
                onClick={() => void handleCommit(false)}
              >
                {submitting ? '提交中…' : '提交 (Commit)'}
              </button>
              <button
                type="button"
                className="git-changes-commit-btn"
                disabled={submitting || (!amendLast && checkedPaths.size === 0)}
                onClick={() => void handleCommit(true)}
              >
                提交并推送
              </button>
            </div>
          </div>
        </div>

        <div
          className={`git-changes-resize${isResizing ? ' active' : ''}`}
          {...resizeHandleProps}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整文件导航宽度"
          title="拖动调整文件导航宽度"
        />

        <div className="git-changes-diff">
          {((selectedPath && !diffLoading && !diffError && diff && !diff.binary) || reviewComments.length > 0) && (
            <div className="git-review-panel">
              <div className="git-review-bar">
                {selectedPath && diff && !diff.binary && (
                  <button
                    type="button"
                    className={`git-review-btn${commentComposerOpen ? ' active' : ''}`}
                    title="对当前选中代码行添加评审意见，稍后一键发回 Agent 修复"
                    onClick={() => setCommentComposerOpen((v) => !v)}
                  >
                    <MessageSquarePlus size={13} aria-hidden="true" />
                    <span>
                      批注 L{cursorSelection.startLine}
                      {cursorSelection.endLine > cursorSelection.startLine ? `-${cursorSelection.endLine}` : ''}
                    </span>
                  </button>
                )}
                {reviewComments.length > 0 && (
                  <>
                    <span className="git-review-count">已暂存 {reviewComments.length} 条批注</span>
                    <button
                      type="button"
                      className="git-review-btn primary"
                      title="汇总全部行内批注并一键发送到当前项目的原生会话让 Agent 修复"
                      onClick={handleSendReviewToAgent}
                    >
                      <Send size={13} aria-hidden="true" />
                      <span>发送到 Agent 修复 ({reviewComments.length})</span>
                    </button>
                    <button
                      type="button"
                      className="git-review-btn ghost"
                      title="清空所有暂存批注"
                      onClick={() => clearReviewComments(repoRoot)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
              {commentComposerOpen && selectedPath && (
                <div className="git-review-composer">
                  <span className="git-review-loc">
                    {selectedPath}:L{cursorSelection.startLine}
                    {cursorSelection.endLine > cursorSelection.startLine ? `-${cursorSelection.endLine}` : ''}
                  </span>
                  <input
                    type="text"
                    className="git-review-input"
                    autoFocus
                    value={commentDraft}
                    placeholder="输入评审意见或修改要求（Enter 添加，Esc 取消）…"
                    onChange={(e) => setCommentDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        handleAddReviewComment();
                      } else if (e.key === 'Escape') {
                        setCommentComposerOpen(false);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="git-review-btn primary"
                    disabled={!commentDraft.trim()}
                    onClick={handleAddReviewComment}
                  >
                    添加
                  </button>
                  <button
                    type="button"
                    className="git-review-btn ghost"
                    onClick={() => setCommentComposerOpen(false)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              )}
              {reviewComments.length > 0 && (
                <div className="git-review-list">
                  {reviewComments.map((item) => (
                    <div key={item.id} className="git-review-item">
                      <button
                        type="button"
                        className="git-review-item-loc"
                        title="点击跳转到该文件与行号"
                        onClick={() => {
                          setSelectedPath(item.filePath);
                          window.setTimeout(() => {
                            diffEditorRef.current?.getModifiedEditor()?.revealLineInCenter(item.startLine);
                          }, 80);
                        }}
                      >
                        {item.filePath}:{item.startLine}
                        {item.endLine > item.startLine ? `-${item.endLine}` : ''}
                      </button>
                      <span className="git-review-item-text">{item.comment}</span>
                      <button
                        type="button"
                        className="git-review-item-del"
                        title="删除此批注"
                        onClick={() => removeReviewComment(repoRoot, item.id)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          {!selectedPath && <div className="git-changes-empty">选择左侧文件查看变更</div>}
          {selectedPath && diffLoading && <div className="git-changes-empty">加载中...</div>}
          {selectedPath && !diffLoading && diffError && (
            <div className="git-changes-empty error">{diffError}</div>
          )}
          {selectedPath && !diffLoading && !diffError && diff?.binary && (
            <div className="git-changes-empty">二进制文件暂不支持文本预览。</div>
          )}
          {selectedPath && !diffLoading && !diffError && diff && !diff.binary && (
            <DiffEditor
              height="100%"
              language={getMonacoLanguage(diff.path)}
              original={diff.oldContent}
              modified={diff.newContent}
              keepCurrentOriginalModel
              keepCurrentModifiedModel
              onMount={handleDiffMount}
              theme="vs-dark"
              loading={<div className="git-changes-empty">加载编辑器...</div>}
              options={diffOptions}
            />
          )}
        </div>
      </div>

      {fileContextMenu && (() => {
        const isChecked = checkedPaths.has(fileContextMenu.file.path);
        return (
          <AppContextMenu x={fileContextMenu.x} y={fileContextMenu.y} onClose={() => setFileContextMenu(null)} minWidth={200} ariaLabel="变更文件菜单">
            <AppContextMenuItem
              icon={<Check size={14} strokeWidth={1.6} />}
              checked={isChecked}
              onClick={() => toggleFileCheck(fileContextMenu.file.path)}
            >
              包含在提交中
            </AppContextMenuItem>
            <AppContextMenuItem
              icon={<Copy size={14} strokeWidth={1.6} />}
              submenu={(
                <>
                  <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
                    const rel = fileContextMenu.file.path;
                    void navigator.clipboard.writeText(rel).then(() => showToast(`已复制路径：${rel}`, 'info'));
                  }}>相对路径</AppContextMenuItem>
                  <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
                    const cleanRoot = repoRoot ? repoRoot.replace(/[\\/]$/, '') : '';
                    const cleanRel = fileContextMenu.file.path.replace(/^[\\/]/, '');
                    const abs = cleanRoot ? `${cleanRoot}/${cleanRel}` : fileContextMenu.file.path;
                    void navigator.clipboard.writeText(abs).then(() => showToast(`已复制路径：${abs}`, 'info'));
                  }}>完整路径</AppContextMenuItem>
                </>
              )}
            >
              复制路径
            </AppContextMenuItem>
            <AppContextMenuSeparator />
            <AppContextMenuItem
              icon={<RotateCcw size={14} strokeWidth={1.6} />}
              danger
              hint="Revert"
              disabled={reverting}
              title={reverting ? '正在还原文件，请稍候' : undefined}
              onClick={() => {
                const target = fileContextMenu.file.path;
                setFileContextMenu(null);
                void handleRevertPaths([target]);
              }}
            >
              还原此文件…
            </AppContextMenuItem>
          </AppContextMenu>
        );
      })()}
    </div>
  );
};
