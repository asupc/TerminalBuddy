import {
  FC,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  Copy,
  Crosshair,
  GitBranchPlus,
  GitCommitVertical,
  RefreshCw,
  RotateCcw,
  Search,
  Undo2,
  X,
} from 'lucide-react';
import {
  gitCherryPick,
  gitGetHistory,
  gitGetHistoryFileDiff,
  gitGetHistoryFiles,
  gitRevertCommit,
  type GitCommit,
  type GitHistoryFile,
  type GitHistoryFileDiff,
  type GitHistoryRef,
  type GitHistoryResult,
} from '../../services/tauri';
import { loadGitRepositoryStatus } from '../../services/gitStatusCache';
import { showAlert, showConfirm } from '../../services/dialog';
import { useAppStore } from '../../stores/appStore';
import { GitCreateBranchDialog, GitResetDialog } from './GitTortoiseDialogs';
import { HistoryGraphSvg } from './HistoryGraphSvg';
import {
  INCOMING_HISTORY_ITEM_ID,
  OUTGOING_HISTORY_ITEM_ID,
  SWIMLANE_WIDTH,
  buildHistoryGraph,
  getHistoryItemIndex,
  sortHistoryRefs,
  type HistoryGraphViewModel,
} from './gitHistoryGraph';
import './GitHistoryPage.css';

const GitHistoryDiffPreview = lazy(() =>
  import('./GitHistoryDiffPreview').then((module) => ({ default: module.GitHistoryDiffPreview })),
);

interface GitHistoryPageProps {
  repoRoot: string;
  branch: string;
}

interface HistoryRange {
  key: string;
  fromRevision: string | null;
  toRevision: string;
}

interface HistoryFilesState {
  loading: boolean;
  error: string;
  files: GitHistoryFile[];
}

function isSyntheticCommit(hash: string): boolean {
  return hash === OUTGOING_HISTORY_ITEM_ID || hash === INCOMING_HISTORY_ITEM_ID;
}

function refBadgeClass(ref: GitHistoryRef): string {
  if (ref.isCurrent) return 'current';
  if (ref.isUpstream) return 'upstream';
  if (ref.kind === 'remote') return 'remote';
  if (ref.kind === 'tag') return 'tag';
  if (ref.kind === 'base') return 'base';
  return 'local';
}

function refDisplayLabel(ref: GitHistoryRef): string {
  if (ref.isCurrent) return `HEAD → ${ref.name}`;
  return ref.name;
}

function historyRowTitle(commit: GitCommit, refs: GitHistoryRef[]): string {
  const parts = [`${commit.shortHash ? `${commit.shortHash} ` : ''}${commit.subject}`];
  if (commit.author) parts.push(`作者：${commit.author}`);
  if (commit.date) parts.push(`时间：${commit.date}`);
  if (refs.length > 0) parts.push(`引用：${refs.map((ref) => ref.name).join(', ')}`);
  return parts.join('\n');
}

function historyRangeForCommit(commit: GitCommit, result: GitHistoryResult | null): HistoryRange | null {
  if (commit.hash === OUTGOING_HISTORY_ITEM_ID) {
    if (!result?.mergeBase || !result.currentRef?.revision) return null;
    return { key: OUTGOING_HISTORY_ITEM_ID, fromRevision: result.mergeBase, toRevision: result.currentRef.revision };
  }

  if (commit.hash === INCOMING_HISTORY_ITEM_ID) {
    if (!result?.mergeBase || !result.upstreamRef?.revision) return null;
    return { key: INCOMING_HISTORY_ITEM_ID, fromRevision: result.mergeBase, toRevision: result.upstreamRef.revision };
  }

  return {
    key: `${commit.parents[0] ?? 'root'}..${commit.hash}`,
    fromRevision: commit.parents[0] ?? null,
    toRevision: commit.hash,
  };
}

function splitFilePath(fullPath: string): { name: string; dir: string } {
  const normalized = fullPath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { name: normalized, dir: '' };
  return { name: normalized.slice(idx + 1), dir: normalized };
}

interface GitLogRowProps {
  viewModel: HistoryGraphViewModel;
  refs: GitHistoryRef[];
  graphColWidth: number;
  isSelected: boolean;
  isCompareTarget: boolean;
  onRowClick: (event: ReactMouseEvent<HTMLDivElement>, commit: GitCommit) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLDivElement>, commit: GitCommit) => void;
}

const GitLogRow = memo(function GitLogRow({
  viewModel,
  refs,
  graphColWidth,
  isSelected,
  isCompareTarget,
  onRowClick,
  onContextMenu,
}: GitLogRowProps) {
  const { commit } = viewModel;
  const visibleRefs = refs.slice(0, 4);
  const hiddenCount = refs.length - visibleRefs.length;

  const rowClassName = [
    'git-log-row',
    viewModel.kind,
    isSelected ? 'selected' : '',
    isCompareTarget ? 'compare-target' : '',
    commit.parents.length > 1 ? 'merge' : '',
  ].filter(Boolean).join(' ');

  return (
    <div
      className={rowClassName}
      data-commit-hash={commit.hash}
      onClick={(event) => onRowClick(event, commit)}
      onContextMenu={(event) => onContextMenu(event, commit)}
      title={historyRowTitle(commit, refs)}
    >
      <div className="git-log-col-graph" style={{ width: graphColWidth, flexBasis: graphColWidth }}>
        <HistoryGraphSvg viewModel={viewModel} />
      </div>
      <div className="git-log-col-subject">
        {visibleRefs.map((ref) => (
          <span
            key={`${ref.fullName}:${ref.revision}`}
            className={`git-log-ref ${refBadgeClass(ref)}`}
            title={`${ref.fullName}\n${ref.revision}`}
          >
            {refDisplayLabel(ref)}
          </span>
        ))}
        {hiddenCount > 0 && <span className="git-log-ref more">+{hiddenCount}</span>}
        <span className="git-log-subject-text">{commit.subject}</span>
      </div>
      <div className="git-log-col-author" title={commit.author || undefined}>
        {commit.author || '—'}
      </div>
      <div className="git-log-col-date" title={commit.date || undefined}>
        {commit.date || '—'}
      </div>
      <div className="git-log-col-hash">
        {commit.shortHash || '—'}
      </div>
    </div>
  );
});

export const GitHistoryPage: FC<GitHistoryPageProps> = ({ repoRoot, branch }) => {
  const showToast = useAppStore((s) => s.showToast);
  const [historyResult, setHistoryResult] = useState<GitHistoryResult | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [compareHash, setCompareHash] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyHasMore, setHistoryHasMore] = useState(true);

  const [historySearch, setHistorySearch] = useState('');
  const [onlyMyCommits, setOnlyMyCommits] = useState(false);

  const [filesByKey, setFilesByKey] = useState<Record<string, HistoryFilesState>>({});
  const [selectedFile, setSelectedFile] = useState<GitHistoryFile | null>(null);
  const [historyDiff, setHistoryDiff] = useState<GitHistoryFileDiff | null>(null);
  const [historyDiffLoading, setHistoryDiffLoading] = useState(false);
  const [historyDiffError, setHistoryDiffError] = useState('');
  const [sideBySide, setSideBySide] = useState(true);

  // 三栏尺寸拖拽：上下分割（下方面板高度）+ 下方左右分割（文件列表宽度）
  const [lowerHeight, setLowerHeight] = useState(310);
  const [filesPaneWidth, setFilesPaneWidth] = useState(300);
  const [draggingSplit, setDraggingSplit] = useState<'horizontal' | 'vertical' | null>(null);
  const dragStartRef = useRef({ x: 0, y: 0, width: 300, height: 310 });

  // 右键菜单与 TortoiseGit 操作弹窗
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; commit: GitCommit } | null>(null);
  const [branchDialogCommit, setBranchDialogCommit] = useState<GitCommit | null>(null);
  const [resetDialogCommit, setResetDialogCommit] = useState<GitCommit | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const pageBodyRef = useRef<HTMLDivElement>(null);
  const tableBodyRef = useRef<HTMLDivElement>(null);
  const lowerPaneRef = useRef<HTMLDivElement>(null);
  const filesByKeyRef = useRef(filesByKey);
  filesByKeyRef.current = filesByKey;
  const historyLoadRequestRef = useRef(0);
  const rangeRequestRef = useRef(0);
  const lastAutoSelectedRangeKeyRef = useRef<string | null>(null);
  const historyDiffRequestRef = useRef('');

  const loadHistory = useCallback(async () => {
    const requestId = ++historyLoadRequestRef.current;
    rangeRequestRef.current += 1;
    lastAutoSelectedRangeKeyRef.current = null;
    filesByKeyRef.current = {};
    setHistoryLoading(true);
    setHistoryError('');
    setFilesByKey({});
    setSelectedFile(null);
    setCompareHash(null);
    setHistoryDiff(null);
    setHistoryDiffError('');
    setHistoryDiffLoading(false);
    setHistoryLoadingMore(false);
    setHistoryHasMore(true);

    try {
      const result = await gitGetHistory(repoRoot, 200);
      if (historyLoadRequestRef.current !== requestId) return;
      setHistoryResult(result);
      setHistoryHasMore(result.commits.length >= 200);
      setSelectedHash(result.currentRef?.revision ?? result.commits[0]?.hash ?? null);
    } catch (err) {
      if (historyLoadRequestRef.current !== requestId) return;
      setHistoryError(`读取历史记录失败：${String(err)}`);
      setHistoryResult(null);
      setSelectedHash(null);
    } finally {
      if (historyLoadRequestRef.current === requestId) setHistoryLoading(false);
    }
  }, [repoRoot]);

  const loadMoreHistory = useCallback(async () => {
    if (!historyResult || historyLoading || historyLoadingMore || !historyHasMore) return;

    const skip = historyResult.commits.length;
    const requestId = historyLoadRequestRef.current;
    setHistoryLoadingMore(true);
    try {
      const result = await gitGetHistory(repoRoot, 200, skip);
      if (historyLoadRequestRef.current !== requestId) return;
      if (result.commits.length === 0) {
        setHistoryHasMore(false);
        return;
      }
      setHistoryResult((current) => {
        if (!current) return current;
        const existing = new Set(current.commits.map((commit) => commit.hash));
        const appended = result.commits.filter((commit) => !existing.has(commit.hash));
        if (appended.length === 0) return current;
        return { ...current, commits: [...current.commits, ...appended] };
      });
      setHistoryHasMore(result.commits.length >= 200);
    } catch (err) {
      if (historyLoadRequestRef.current === requestId) {
        setHistoryError(`加载更多历史记录失败：${String(err)}`);
      }
    } finally {
      if (historyLoadRequestRef.current === requestId) setHistoryLoadingMore(false);
    }
  }, [historyResult, historyLoading, historyLoadingMore, historyHasMore, repoRoot]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    const element = tableBodyRef.current;
    if (!element) return;
    const handleScroll = () => {
      if (element.scrollTop + element.clientHeight >= element.scrollHeight - 80) {
        void loadMoreHistory();
      }
    };
    element.addEventListener('scroll', handleScroll, { passive: true });
    return () => element.removeEventListener('scroll', handleScroll);
  }, [loadMoreHistory]);

  const historyGraph = useMemo(() => buildHistoryGraph(historyResult), [historyResult]);

  // 推断当前用户的作者名（优先 HEAD 提交作者）
  const myAuthorName = useMemo(() => {
    const headHash = historyResult?.currentRef?.revision;
    const headCommit = headHash
      ? historyResult?.commits.find((c) => c.hash === headHash)
      : historyResult?.commits[0];
    return headCommit?.author?.trim() || '';
  }, [historyResult]);

  const historyRows = useMemo(
    () => historyGraph.viewModels.map((viewModel) => ({
      viewModel,
      refs: sortHistoryRefs(viewModel.commit.refs),
    })),
    [historyGraph],
  );

  const graphColWidth = useMemo(() => {
    let maxLanes = 2;
    for (const { viewModel } of historyRows) {
      const lanes = Math.max(
        viewModel.inputSwimlanes.length,
        viewModel.outputSwimlanes.length,
        getHistoryItemIndex(viewModel) + 1,
      );
      if (lanes > maxLanes) maxLanes = lanes;
    }
    return Math.min(200, Math.max(76, 20 + maxLanes * SWIMLANE_WIDTH));
  }, [historyRows]);

  const filteredRows = useMemo(() => {
    const query = historySearch.trim().toLowerCase();
    return historyRows.filter(({ viewModel, refs }) => {
      const { commit } = viewModel;
      if (onlyMyCommits && myAuthorName) {
        if (isSyntheticCommit(commit.hash) || commit.author.trim().toLowerCase() !== myAuthorName.toLowerCase()) {
          return false;
        }
      }
      if (!query) return true;
      return (
        commit.subject.toLowerCase().includes(query)
        || commit.author.toLowerCase().includes(query)
        || commit.shortHash.toLowerCase().includes(query)
        || commit.hash.toLowerCase().includes(query)
        || refs.some((ref) => ref.name.toLowerCase().includes(query))
      );
    });
  }, [historyRows, historySearch, myAuthorName, onlyMyCommits]);

  const commitByHash = useMemo(() => {
    const map = new Map<string, GitCommit>();
    for (const { viewModel } of historyRows) {
      map.set(viewModel.commit.hash, viewModel.commit);
    }
    return map;
  }, [historyRows]);

  const selectedCommit = selectedHash ? commitByHash.get(selectedHash) ?? null : null;
  const compareCommit = compareHash ? commitByHash.get(compareHash) ?? null : null;

  // 计算当前下方详情区要展示的对比区间（单提交 或 Ctrl+点击跨版本对比）
  const activeRange = useMemo<HistoryRange | null>(() => {
    if (!selectedCommit) return null;
    if (compareCommit && !isSyntheticCommit(selectedCommit.hash) && !isSyntheticCommit(compareCommit.hash)) {
      const idxA = historyResult?.commits.findIndex((c) => c.hash === selectedCommit.hash) ?? -1;
      const idxB = historyResult?.commits.findIndex((c) => c.hash === compareCommit.hash) ?? -1;
      // 列表中索引更大的是更旧的提交，作为 fromRevision
      const older = idxA > idxB ? selectedCommit : compareCommit;
      const newer = idxA > idxB ? compareCommit : selectedCommit;
      return {
        key: `${older.hash}..${newer.hash}`,
        fromRevision: older.hash,
        toRevision: newer.hash,
      };
    }
    return historyRangeForCommit(selectedCommit, historyResult);
  }, [compareCommit, historyResult, selectedCommit]);

  const activeFileState = activeRange ? filesByKey[activeRange.key] : undefined;

  // 加载差异内容
  const loadFileDiff = useCallback(async (range: HistoryRange, file: GitHistoryFile) => {
    const requestKey = `${range.key}:${file.oldPath ?? ''}:${file.path}`;
    historyDiffRequestRef.current = requestKey;
    setSelectedFile(file);
    setHistoryDiff(null);
    setHistoryDiffError('');

    if (file.binary) {
      setHistoryDiff({
        path: file.path,
        oldPath: file.oldPath,
        status: file.status,
        statusCode: file.statusCode,
        oldRevision: range.fromRevision ?? '',
        newRevision: range.toRevision,
        oldContent: '',
        newContent: '',
        binary: true,
      });
      setHistoryDiffLoading(false);
      return;
    }

    setHistoryDiffLoading(true);
    try {
      const diff = await gitGetHistoryFileDiff(
        repoRoot,
        range.fromRevision,
        range.toRevision,
        file.path,
        file.oldPath,
        file.statusCode,
        file.binary,
      );
      if (historyDiffRequestRef.current === requestKey) {
        setHistoryDiff(diff);
        setHistoryDiffError('');
      }
    } catch (err) {
      if (historyDiffRequestRef.current === requestKey) {
        setHistoryDiff(null);
        setHistoryDiffError(String(err));
      }
    } finally {
      if (historyDiffRequestRef.current === requestKey) setHistoryDiffLoading(false);
    }
  }, [repoRoot]);

  const fetchRangeFiles = useCallback((targetRange: HistoryRange, isCancelled?: () => boolean) => {
    const requestId = historyLoadRequestRef.current;
    const rangeRequestId = ++rangeRequestRef.current;
    lastAutoSelectedRangeKeyRef.current = targetRange.key;
    setSelectedFile(null);
    setHistoryDiff(null);
    setHistoryDiffError('');
    setFilesByKey((current) => ({
      ...current,
      [targetRange.key]: { loading: true, error: '', files: current[targetRange.key]?.files ?? [] },
    }));

    gitGetHistoryFiles(repoRoot, targetRange.fromRevision, targetRange.toRevision)
      .then((files) => {
        if (historyLoadRequestRef.current !== requestId) return;
        setFilesByKey((current) => ({
          ...current,
          [targetRange.key]: { loading: false, error: '', files },
        }));
        if (isCancelled?.() || rangeRequestRef.current !== rangeRequestId) return;
        if (files.length > 0) {
          void loadFileDiff(targetRange, files[0]);
        }
      })
      .catch((err) => {
        if (historyLoadRequestRef.current !== requestId) return;
        setFilesByKey((current) => ({
          ...current,
          [targetRange.key]: { loading: false, error: String(err), files: [] },
        }));
      });
  }, [loadFileDiff, repoRoot]);

  // 选中提交或跨版本区间变化时，自动拉取变更文件列表并默认预览第一个文件
  useEffect(() => {
    if (!activeRange) {
      lastAutoSelectedRangeKeyRef.current = null;
      setSelectedFile(null);
      setHistoryDiff(null);
      setHistoryDiffError('');
      return;
    }

    const rangeChanged = lastAutoSelectedRangeKeyRef.current !== activeRange.key;
    const existing = filesByKeyRef.current[activeRange.key];
    if (existing?.loading) return;
    if (existing?.error) {
      if (rangeChanged) {
        lastAutoSelectedRangeKeyRef.current = activeRange.key;
        setSelectedFile(null);
        setHistoryDiff(null);
        setHistoryDiffError('');
      }
      return;
    }
    if (existing && !existing.loading && !existing.error) {
      if (rangeChanged) {
        lastAutoSelectedRangeKeyRef.current = activeRange.key;
        const first = existing.files[0] ?? null;
        if (first) {
          void loadFileDiff(activeRange, first);
        } else {
          setSelectedFile(null);
          setHistoryDiff(null);
          setHistoryDiffError('');
        }
      }
      return;
    }

    let cancelled = false;
    fetchRangeFiles(activeRange, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [activeRange, fetchRangeFiles, loadFileDiff]);

  // 分割条拖拽逻辑
  useEffect(() => {
    if (!draggingSplit) return;
    const onMouseMove = (event: MouseEvent) => {
      if (draggingSplit === 'horizontal') {
        const body = pageBodyRef.current;
        if (!body) return;
        const deltaY = dragStartRef.current.y - event.clientY;
        const maxLower = Math.max(180, body.clientHeight - 160);
        setLowerHeight(Math.max(160, Math.min(maxLower, dragStartRef.current.height + deltaY)));
      } else {
        const lower = lowerPaneRef.current;
        if (!lower) return;
        const deltaX = event.clientX - dragStartRef.current.x;
        const maxWidth = Math.max(220, lower.clientWidth - 320);
        setFilesPaneWidth(Math.max(200, Math.min(maxWidth, dragStartRef.current.width + deltaX)));
      }
    };
    const onMouseUp = () => setDraggingSplit(null);
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    return () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };
  }, [draggingSplit]);

  const startHorizontalDrag = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragStartRef.current = { x: event.clientX, y: event.clientY, width: filesPaneWidth, height: lowerHeight };
    setDraggingSplit('horizontal');
  }, [filesPaneWidth, lowerHeight]);

  const startVerticalDrag = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragStartRef.current = { x: event.clientX, y: event.clientY, width: filesPaneWidth, height: lowerHeight };
    setDraggingSplit('vertical');
  }, [filesPaneWidth, lowerHeight]);

  // 关闭右键菜单
  useEffect(() => {
    if (!contextMenu) return;
    const dismiss = () => setContextMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('click', dismiss);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('click', dismiss);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [contextMenu]);

  const handleRowClick = useCallback((event: ReactMouseEvent<HTMLDivElement>, commit: GitCommit) => {
    if ((event.ctrlKey || event.metaKey) && selectedHash && selectedHash !== commit.hash) {
      if (!isSyntheticCommit(selectedHash) && !isSyntheticCommit(commit.hash)) {
        setCompareHash((prev) => (prev === commit.hash ? null : commit.hash));
        return;
      }
    }
    setSelectedHash(commit.hash);
    setCompareHash(null);
  }, [selectedHash]);

  const handleRowContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>, commit: GitCommit) => {
    if (isSyntheticCommit(commit.hash)) return;
    event.preventDefault();
    setSelectedHash(commit.hash);
    setCompareHash(null);
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - 224));
    const y = Math.max(8, Math.min(event.clientY, window.innerHeight - 216));
    setContextMenu({ x, y, commit });
  }, []);

  const locateCurrentHistory = useCallback(() => {
    const targetHash = historyResult?.currentRef?.revision ?? historyResult?.commits[0]?.hash;
    if (!targetHash) return;
    setSelectedHash(targetHash);
    setCompareHash(null);
    window.requestAnimationFrame(() => {
      tableBodyRef.current
        ?.querySelector<HTMLElement>(`[data-commit-hash="${targetHash}"]`)
        ?.scrollIntoView({ block: 'center' });
    });
  }, [historyResult]);

  const refreshAfterMutation = useCallback(async () => {
    await Promise.all([
      loadHistory(),
      loadGitRepositoryStatus(repoRoot, { force: true, exact: true }),
    ]);
  }, [loadHistory, repoRoot]);

  const handleCherryPick = useCallback(async (commit: GitCommit) => {
    setContextMenu(null);
    const ok = await showConfirm(
      `确定将提交 ${commit.shortHash}（${commit.subject}）拣选 (Cherry-Pick) 到当前分支「${branch}」吗？`,
      { title: 'Cherry-Pick 拣选提交', confirmText: '执行 Cherry-Pick', cancelText: '取消' },
    );
    if (!ok) return;
    setActionBusy(true);
    try {
      await gitCherryPick(repoRoot, commit.hash);
      showToast(`已拣选提交 ${commit.shortHash}`, 'success');
      await refreshAfterMutation();
    } catch (err) {
      void showAlert(`Cherry-Pick 失败：${String(err)}`, 'Cherry-Pick 失败');
    } finally {
      setActionBusy(false);
    }
  }, [branch, refreshAfterMutation, repoRoot, showToast]);

  const handleRevertCommit = useCallback(async (commit: GitCommit) => {
    setContextMenu(null);
    const ok = await showConfirm(
      `确定在当前分支「${branch}」创建一个反向提交以撤销 ${commit.shortHash}（${commit.subject}）吗？`,
      { title: 'Revert 撤销提交', confirmText: '执行 Revert', cancelText: '取消' },
    );
    if (!ok) return;
    setActionBusy(true);
    try {
      await gitRevertCommit(repoRoot, commit.hash);
      showToast(`已生成撤销提交（Revert ${commit.shortHash}）`, 'success');
      await refreshAfterMutation();
    } catch (err) {
      void showAlert(`Revert 提交失败：${String(err)}`, 'Revert 失败');
    } finally {
      setActionBusy(false);
    }
  }, [branch, refreshAfterMutation, repoRoot, showToast]);

  const handleCopyHash = useCallback(async (commit: GitCommit) => {
    setContextMenu(null);
    try {
      await navigator.clipboard.writeText(commit.hash);
      showToast(`已复制提交哈希 ${commit.shortHash}`, 'success');
    } catch (err) {
      void showAlert(`复制失败：${String(err)}`, '复制失败');
    }
  }, [showToast]);

  return (
    <div className="git-history-page" aria-label="Git 提交日志">
      {/* 顶部过滤与操作工具栏 */}
      <div className="git-log-toolbar">
        <div className="git-log-toolbar-left">
          <div className="git-history-search">
            <Search className="git-history-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="git-history-search-input"
              placeholder="搜索提交信息 / 作者 / Hash / 分支…"
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
            />
            {historySearch && (
              <button
                type="button"
                className="git-history-search-clear"
                onClick={() => setHistorySearch('')}
                title="清除搜索"
                aria-label="清除搜索"
              >
                <X size={12} />
              </button>
            )}
          </div>
          {myAuthorName && (
            <label className="git-log-filter-check" title={`仅显示作者为 ${myAuthorName} 的提交`}>
              <input
                type="checkbox"
                checked={onlyMyCommits}
                onChange={(e) => setOnlyMyCommits(e.target.checked)}
              />
              <span>仅看我的提交</span>
            </label>
          )}
        </div>
        <div className="git-log-toolbar-right">
          <span className="git-log-hint">Ctrl+点击两条可跨版本对比 · 右键支持 Reset / Cherry-Pick</span>
          <button
            type="button"
            className="git-log-icon-btn"
            onClick={locateCurrentHistory}
            disabled={historyLoading || historyGraph.viewModels.length === 0}
            title="定位当前 HEAD"
            aria-label="定位当前 HEAD"
          >
            <Crosshair size={14} />
          </button>
          <button
            type="button"
            className="git-log-icon-btn"
            onClick={() => void loadHistory()}
            disabled={historyLoading}
            title="刷新提交日志"
            aria-label="刷新提交日志"
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {/* 主体：上方提交表格 + 可拖拽分割线 + 下方文件与差异对比 */}
      <div className="git-log-main" ref={pageBodyRef}>
        <div className="git-log-upper">
          <div className="git-log-table-header">
            <div className="git-log-col-graph" style={{ width: graphColWidth, flexBasis: graphColWidth }}>分支图</div>
            <div className="git-log-col-subject">提交说明</div>
            <div className="git-log-col-author">作者</div>
            <div className="git-log-col-date">时间</div>
            <div className="git-log-col-hash">Hash</div>
          </div>

          <div className="git-log-table-body" ref={tableBodyRef}>
            {historyLoading && <div className="git-history-empty">加载提交日志中…</div>}
            {!historyLoading && historyError && <div className="git-history-empty error">{historyError}</div>}
            {!historyLoading && !historyError && historyRows.length === 0 && (
              <div className="git-history-empty">暂无历史提交</div>
            )}
            {!historyLoading && !historyError && historyRows.length > 0 && filteredRows.length === 0 && (
              <div className="git-history-empty">没有符合当前筛选条件的提交</div>
            )}
            {!historyLoading && !historyError && filteredRows.map(({ viewModel, refs }) => (
              <GitLogRow
                key={viewModel.commit.hash}
                viewModel={viewModel}
                refs={refs}
                graphColWidth={graphColWidth}
                isSelected={selectedHash === viewModel.commit.hash}
                isCompareTarget={compareHash === viewModel.commit.hash}
                onRowClick={handleRowClick}
                onContextMenu={handleRowContextMenu}
              />
            ))}
            {!historyLoading && !historyError && filteredRows.length > 0 && (
              <div className="git-history-load-more">
                {historyLoadingMore ? '加载更多提交中…' : historyHasMore ? '向下滚动加载更多' : `已加载全部 ${historyResult?.commits.length ?? 0} 条提交`}
              </div>
            )}
          </div>
        </div>

        {/* 上下分割条 */}
        <div
          className={`git-log-h-splitter${draggingSplit === 'horizontal' ? ' dragging' : ''}`}
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整提交列表与详情区域高度"
          onMouseDown={startHorizontalDrag}
        />

        {/* 下方 TortoiseGit 风格提交详情区：左文件列表 + 右差异预览 */}
        <div
          className="git-log-lower"
          ref={lowerPaneRef}
          style={{ height: lowerHeight, flexBasis: lowerHeight }}
        >
          <div className="git-log-files-pane" style={{ width: filesPaneWidth, flexBasis: filesPaneWidth }}>
            <div className="git-log-detail-header">
              {compareCommit && selectedCommit ? (
                <>
                  <div className="git-log-detail-title-row">
                    <span className="git-log-compare-pill">跨版本对比</span>
                    <span className="git-log-detail-title">
                      {activeRange?.fromRevision?.slice(0, 8)} → {activeRange?.toRevision.slice(0, 8)}
                    </span>
                    <button
                      type="button"
                      className="git-log-clear-compare"
                      onClick={() => setCompareHash(null)}
                      title="退出跨版本对比"
                    >
                      退出
                    </button>
                  </div>
                  <div className="git-log-detail-meta">
                    {activeFileState && !activeFileState.loading ? `${activeFileState.files.length} 个变更文件` : '加载中…'}
                  </div>
                </>
              ) : selectedCommit ? (
                <>
                  <div className="git-log-detail-title" title={selectedCommit.subject}>
                    {selectedCommit.subject}
                  </div>
                  <div className="git-log-detail-meta">
                    {selectedCommit.shortHash && <code>{selectedCommit.shortHash}</code>}
                    {selectedCommit.author && <span>· {selectedCommit.author}</span>}
                    {selectedCommit.date && <span>· {selectedCommit.date}</span>}
                    {activeFileState && !activeFileState.loading && (
                      <span>· {activeFileState.files.length} 个文件</span>
                    )}
                  </div>
                </>
              ) : (
                <div className="git-log-detail-meta">选择一条提交以查看变更文件与差异</div>
              )}
            </div>

            <div className="git-log-files-list">
              {activeFileState?.loading && <div className="git-log-files-empty">加载文件列表…</div>}
              {activeFileState?.error && (
                <div className="git-log-files-empty error">
                  <div>{activeFileState.error}</div>
                  {activeRange && (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => fetchRangeFiles(activeRange)}
                    >
                      重试
                    </button>
                  )}
                </div>
              )}
              {activeFileState && !activeFileState.loading && !activeFileState.error && activeFileState.files.length === 0 && (
                <div className="git-log-files-empty">此提交没有文件变更</div>
              )}
              {activeRange && activeFileState?.files.map((file) => {
                const isFileSelected = selectedFile !== null
                  && selectedFile.path === file.path
                  && selectedFile.oldPath === file.oldPath;
                const { name, dir } = splitFilePath(file.path);
                return (
                  <button
                    key={`${file.oldPath ?? ''}:${file.path}:${file.statusCode}`}
                    type="button"
                    className={`git-log-file-item${isFileSelected ? ' selected' : ''}`}
                    onClick={() => void loadFileDiff(activeRange, file)}
                    title={file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path}
                  >
                    <span className={`git-history-file-status ${file.statusCode}`}>{file.statusCode}</span>
                    <div className="git-log-file-text">
                      <div className="git-log-file-name">{name}</div>
                      {dir !== name && <div className="git-log-file-dir">{dir}</div>}
                    </div>
                    <div className="git-log-file-stats">
                      {file.binary ? (
                        <span className="bin">二进制</span>
                      ) : (
                        <>
                          {file.additions > 0 && <span className="add">+{file.additions}</span>}
                          {file.deletions > 0 && <span className="del">-{file.deletions}</span>}
                        </>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div
            className={`git-log-v-splitter${draggingSplit === 'vertical' ? ' dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整变更文件列表与差异预览宽度"
            onMouseDown={startVerticalDrag}
          />

          <div className="git-log-diff-pane">
            <Suspense fallback={<div className="git-history-diff-empty">加载差异视图…</div>}>
              <GitHistoryDiffPreview
                selectedFile={selectedFile}
                diff={historyDiff}
                loading={historyDiffLoading}
                error={historyDiffError}
                sideBySide={sideBySide}
                onToggleSideBySide={() => setSideBySide((prev) => !prev)}
              />
            </Suspense>
          </div>
        </div>
      </div>

      {/* 底部状态条 */}
      <div className="git-history-footer">
        <span>
          {historySearch.trim() || onlyMyCommits
            ? `匹配 ${filteredRows.length} / ${historyResult?.commits.length ?? 0} 个提交`
            : `${repoRoot} · 共 ${historyResult?.commits.length ?? 0} 个提交`}
        </span>
        <span>
          {historyResult
            ? `${branch}${historyResult.ahead > 0 ? ` ↑${historyResult.ahead}` : ''}${historyResult.behind > 0 ? ` ↓${historyResult.behind}` : ''}`
            : branch}
        </span>
      </div>

      {/* 右键菜单 */}
      {contextMenu && (
        <div
          className="git-history-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="git-history-context-header">
            <code>{contextMenu.commit.shortHash}</code>
            <span>{contextMenu.commit.subject}</span>
          </div>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => {
              const target = contextMenu.commit;
              setContextMenu(null);
              setBranchDialogCommit(target);
            }}
          >
            <GitBranchPlus size={13} />
            <span>基于此提交创建分支…</span>
          </button>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void handleCherryPick(contextMenu.commit)}
          >
            <GitCommitVertical size={13} />
            <span>Cherry-Pick 拣选此提交</span>
          </button>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void handleRevertCommit(contextMenu.commit)}
          >
            <Undo2 size={13} />
            <span>Revert 撤销此提交</span>
          </button>
          <div className="git-history-context-sep" />
          <button
            type="button"
            className="danger"
            disabled={actionBusy}
            onClick={() => {
              const target = contextMenu.commit;
              setContextMenu(null);
              setResetDialogCommit(target);
            }}
          >
            <RotateCcw size={13} />
            <span>Reset 当前分支到此提交…</span>
          </button>
          <div className="git-history-context-sep" />
          <button
            type="button"
            onClick={() => void handleCopyHash(contextMenu.commit)}
          >
            <Copy size={13} />
            <span>复制 Commit Hash</span>
          </button>
        </div>
      )}

      {branchDialogCommit && (
        <GitCreateBranchDialog
          repoRoot={repoRoot}
          startPoint={branchDialogCommit.hash}
          startLabel={branchDialogCommit.shortHash}
          onCreated={() => void refreshAfterMutation()}
          onClose={() => setBranchDialogCommit(null)}
        />
      )}

      {resetDialogCommit && (
        <GitResetDialog
          repoRoot={repoRoot}
          branch={branch}
          revision={resetDialogCommit.hash}
          shortHash={resetDialogCommit.shortHash}
          subject={resetDialogCommit.subject}
          onResetDone={() => void refreshAfterMutation()}
          onClose={() => setResetDialogCommit(null)}
        />
      )}
    </div>
  );
};
