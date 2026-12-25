import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronRight,
  ClipboardCopy,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileCode,
  FileCode2,
  FileImage,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Search,
  Sparkles,
  SquarePen,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '../shared/Dialog';
import {
  deletePath,
  ensureDir,
  listDirectory,
  openInExplorer,
  openPath,
  readFileContent,
  renamePath,
  writeFileBytes,
  writeFileContent,
  type FileNode,
} from '../../services/tauri';
import { convertFileSrc } from '../../services/remoteWorkspace/core';
import { canDownloadToBrowser, downloadToBrowser } from '../../services/fileDownload';
import { supportsSystemExplorerOpen } from '../../services/platform';
import { openTerminalInDir } from '../../utils/openTerminalInDir';
import { openNewAgentSession } from '../../utils/openAgentChat';
import { enqueueAgentChatPaths } from '../../utils/agentChatAttachBus';
import { formatErrorMessage } from '../../utils/asyncAction';
import { isBinaryFile } from '../../utils/fileExtensions';
import { AppContextMenu, AppContextMenuItem, AppContextMenuSeparator } from '../shared/context-menu';
import { normalizeConfiguredPath } from './file-utils';
import { useAppStore } from '../../stores/appStore';
import './FileManagerDialog.css';

type SortBy = 'name' | 'modified' | 'size' | 'type';
type SortDir = 'asc' | 'desc';

/** 导航历史上限，避免长时间浏览后无限增长。 */
const HISTORY_LIMIT = 100;
const ROW_HEIGHT = 28;
const VIRTUAL_THRESHOLD = 80;
const VIRTUAL_OVERSCAN = 15;
const MAX_PREVIEW_BYTES = 512 * 1024;
const DRAWER_WIDTH_STORAGE_KEY = 'tb.fileManagerDrawerWidth';
const DEFAULT_DRAWER_WIDTH = 820;
const MIN_DRAWER_WIDTH = 460;

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif']);
const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'html', 'htm', 'css', 'scss', 'less',
  'rs', 'py', 'go', 'java', 'kt', 'kts', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'swift',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'yaml', 'yml', 'toml', 'xml', 'vue', 'svelte',
]);
const TEXT_EXTENSIONS = new Set(['txt', 'md', 'markdown', 'log', 'ini', 'conf', 'env', 'gitignore', 'lock']);

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  if (index <= 0 || index === name.length - 1) return '';
  return name.slice(index + 1).toLowerCase();
}

function fileIcon(node: FileNode) {
  if (node.is_directory) return Folder;
  const extension = extensionOf(node.name);
  if (IMAGE_EXTENSIONS.has(extension)) return FileImage;
  if (CODE_EXTENSIONS.has(extension)) return FileCode2;
  if (TEXT_EXTENSIONS.has(extension)) return FileText;
  return File;
}

function typeLabel(node: FileNode): string {
  if (node.is_directory) return '文件夹';
  const extension = extensionOf(node.name);
  return extension ? `${extension.toUpperCase()} 文件` : '文件';
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${index === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function formatModified(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function joinChildPath(baseDir: string, name: string): string {
  const sep = baseDir.includes('\\') ? '\\' : '/';
  const cleaned = /[\\/]$/.test(baseDir) ? baseDir : `${baseDir}${sep}`;
  return `${cleaned}${name}`;
}

function directoryLeafName(path: string): string {
  const cleaned = path.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

/**
 * 取上一个目录；已经是文件系统根（POSIX `/`、Windows 盘符根、UNC 共享根）时返回 null。
 */
export function parentDirectoryOf(path: string): string | null {
  const normalized = normalizeConfiguredPath(path);
  if (!normalized) return null;
  if (normalized.includes('\\')) {
    if (/^[a-zA-Z]:\\?$/.test(normalized)) return null;
    if (/^\\\\[^\\]+\\[^\\]+\\?$/.test(normalized)) return null;
    const separator = normalized.lastIndexOf('\\');
    if (separator <= 0) return null;
    if (separator === 2 && /^[a-zA-Z]:\\/.test(normalized)) return normalized.slice(0, 3);
    return normalized.slice(0, separator);
  }
  if (normalized === '/') return null;
  const separator = normalized.lastIndexOf('/');
  if (separator <= 0) return '/';
  return normalized.slice(0, separator);
}

interface BreadcrumbSegment {
  label: string;
  path: string;
}

function buildBreadcrumbs(rawPath: string): BreadcrumbSegment[] {
  const normalized = normalizeConfiguredPath(rawPath) || rawPath.trim();
  if (!normalized) return [];

  // Windows 盘符路径：C:\a\b
  const winDrive = normalized.match(/^([a-zA-Z]:)(?:\\(.*))?$/);
  if (winDrive) {
    const drive = `${winDrive[1]}\\`;
    const segments: BreadcrumbSegment[] = [{ label: drive, path: drive }];
    const rest = (winDrive[2] ?? '').split('\\').filter(Boolean);
    let acc = drive;
    for (const part of rest) {
      acc = acc.endsWith('\\') ? `${acc}${part}` : `${acc}\\${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }

  // UNC 路径：\\server\share\a
  const uncMatch = normalized.match(/^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/);
  if (uncMatch) {
    const root = uncMatch[1];
    const segments: BreadcrumbSegment[] = [{ label: root, path: root }];
    const rest = (uncMatch[2] ?? '').split('\\').filter(Boolean);
    let acc = root;
    for (const part of rest) {
      acc = `${acc}\\${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }

  // POSIX 路径：/a/b
  if (normalized.startsWith('/')) {
    const segments: BreadcrumbSegment[] = [{ label: '/', path: '/' }];
    const rest = normalized.split('/').filter(Boolean);
    let acc = '';
    for (const part of rest) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }

  return [{ label: normalized, path: normalized }];
}

function compareEntries(a: FileNode, b: FileNode, sortBy: SortBy, sortDir: SortDir): number {
  if (a.is_directory !== b.is_directory) return a.is_directory ? -1 : 1;
  const direction = sortDir === 'asc' ? 1 : -1;
  if (sortBy === 'modified') {
    if (a.last_modified !== b.last_modified) return (a.last_modified - b.last_modified) * direction;
  } else if (sortBy === 'size') {
    const sizeA = a.is_directory ? 0 : a.size;
    const sizeB = b.is_directory ? 0 : b.size;
    if (sizeA !== sizeB) return (sizeA - sizeB) * direction;
  } else if (sortBy === 'type') {
    const typeA = a.is_directory ? '' : extensionOf(a.name);
    const typeB = b.is_directory ? '' : extensionOf(b.name);
    const result = typeA.localeCompare(typeB, 'zh-CN');
    if (result !== 0) return result * direction;
  }
  return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }) * direction;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      if (comma < 0) {
        reject(new Error(`读取文件「${file.name}」失败`));
        return;
      }
      resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(new Error(`读取文件「${file.name}」失败`));
    reader.readAsDataURL(file);
  });
}

function loadSavedDrawerWidth(): number {
  try {
    const raw = Number(localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= MIN_DRAWER_WIDTH) {
      return Math.min(raw, Math.floor(window.innerWidth * 0.92));
    }
  } catch { /* ignore */ }
  return Math.min(DEFAULT_DRAWER_WIDTH, Math.floor(window.innerWidth * 0.78));
}

export interface FileManagerDialogProps {
  open: boolean;
  initialPath: string;
  onClose: () => void;
}

interface PreviewState {
  path: string;
  kind: 'image' | 'text' | 'meta';
  loading: boolean;
  content?: string;
  imageUrl?: string;
  error?: string;
}

/**
 * 应用内文件浏览器（右侧可调宽抽屉）：
 * 支持面包屑导航、快捷位置侧栏、多选与批量操作、行内新建/重命名、轻量预览栏、拖拽上传、虚拟滚动与 AI 会话联动。
 */
export function FileManagerDialog({ open, initialPath, onClose }: FileManagerDialogProps) {
  const [nav, setNav] = useState<{ stack: string[]; index: number }>({ stack: [], index: -1 });
  const [entries, setEntries] = useState<FileNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 地址栏：默认面包屑，点击空白或 Ctrl+L 切入编辑态
  const [editingAddress, setEditingAddress] = useState(false);
  const [addressDraft, setAddressDraft] = useState('');
  const [filterQuery, setFilterQuery] = useState('');
  const [showHidden, setShowHidden] = useState(true);

  // 多选与焦点
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const anchorPathRef = useRef<string | null>(null);

  // 排序
  const [sortBy, setSortBy] = useState<SortBy>('name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');

  // 抽屉布局与面板开关
  const [drawerWidth, setDrawerWidth] = useState<number>(loadSavedDrawerWidth);
  const [resizingDrawer, setResizingDrawer] = useState(false);
  const [showPlaces, setShowPlaces] = useState(false);
  const [showPreview, setShowPreview] = useState(false);

  // 交互状态：右键菜单、行内重命名、行内新建、批量删除确认、拖拽上传
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; node: FileNode | null } | null>(null);
  const [confirmDeleteNodes, setConfirmDeleteNodes] = useState<FileNode[] | null>(null);
  const [renaming, setRenaming] = useState<{ node: FileNode; value: string } | null>(null);
  const [creating, setCreating] = useState<{ kind: 'file' | 'folder'; value: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);

  // 预览栏数据
  const [preview, setPreview] = useState<PreviewState | null>(null);

  // 虚拟滚动
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);

  // 导航记忆：每个目录保存滚动位置与上次选中项
  const navMemoryRef = useRef<Map<string, { scrollTop: number; selectedPath: string | null }>>(new Map());
  const pendingRestoreRef = useRef<{ scrollTop?: number; selectedPath?: string | null } | null>(null);

  const loadTokenRef = useRef(0);
  const wasOpenRef = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);

  const showToast = useAppStore(s => s.showToast);
  const projects = useAppStore(s => s.projects);
  const agentTabs = useAppStore(s => s.agentTabs);
  const activeAgentTabKey = useAppStore(s => s.activeAgentTabKey);
  const setActiveAgentTab = useAppStore(s => s.setActiveAgentTab);
  const openEditorSession = useAppStore(s => s.openEditorSession);

  const currentPath = nav.stack[nav.index] ?? '';
  const parentPath = useMemo(() => (currentPath ? parentDirectoryOf(currentPath) : null), [currentPath]);
  const breadcrumbs = useMemo(() => buildBreadcrumbs(currentPath), [currentPath]);

  const activeNativeAgentTab = useMemo(() => {
    const active = activeAgentTabKey
      ? agentTabs.find(t => t.shape === 'native' && t.key === activeAgentTabKey)
      : undefined;
    if (active) return active;
    const natives = agentTabs.filter(t => t.shape === 'native');
    return natives[natives.length - 1] ?? null;
  }, [agentTabs, activeAgentTabKey]);

  const saveCurrentDirectoryMemory = useCallback(() => {
    if (!currentPath) return;
    navMemoryRef.current.set(currentPath, {
      scrollTop: listRef.current?.scrollTop ?? 0,
      selectedPath: focusedPath,
    });
  }, [currentPath, focusedPath]);

  const loadDirectory = useCallback(async (target: string) => {
    const token = ++loadTokenRef.current;
    setLoading(true);
    setError(null);
    try {
      const list = await listDirectory(target, []);
      if (token !== loadTokenRef.current) return;
      setEntries(list);
    } catch (err) {
      if (token !== loadTokenRef.current) return;
      setEntries([]);
      const message = formatErrorMessage(err);
      setError(message || '无法读取该目录');
    } finally {
      if (token === loadTokenRef.current) setLoading(false);
    }
  }, []);

  // 打开抽屉时初始化目录
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      const start = normalizeConfiguredPath(initialPath) || initialPath;
      setNav({ stack: [start], index: 0 });
      setAddressDraft(start);
      setEditingAddress(false);
      setFilterQuery('');
      setSelectedPaths(new Set());
      setFocusedPath(null);
      anchorPathRef.current = null;
      setRenaming(null);
      setCreating(null);
      setError(null);
      setEntries([]);
      setScrollTop(0);
      void loadDirectory(start);
      const frame = requestAnimationFrame(() => listRef.current?.focus());
      const timer = window.setTimeout(() => listRef.current?.focus(), 200);
      return () => {
        cancelAnimationFrame(frame);
        window.clearTimeout(timer);
      };
    }
    if (!open) wasOpenRef.current = false;
  }, [open, initialPath, loadDirectory]);

  // 监测列表容器高度供虚拟滚动计算
  useEffect(() => {
    if (!open) return;
    const el = listRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight || 480);
    const observer = new ResizeObserver(() => {
      setViewportHeight(el.clientHeight || 480);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);

  // 地址栏切入编辑态时自动全选
  useEffect(() => {
    if (!editingAddress) return;
    const frame = requestAnimationFrame(() => {
      addressRef.current?.focus();
      addressRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [editingAddress]);

  // 行内重命名时自动聚焦并仅选中主文件名（不含扩展名）
  useEffect(() => {
    if (!renaming) return;
    const frame = requestAnimationFrame(() => {
      const input = renameInputRef.current;
      if (!input) return;
      input.focus();
      const name = renaming.node.name;
      const dotIndex = renaming.node.is_directory ? -1 : name.lastIndexOf('.');
      if (dotIndex > 0) {
        input.setSelectionRange(0, dotIndex);
      } else {
        input.select();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [renaming?.node.path]);

  // 行内新建时自动聚焦
  useEffect(() => {
    if (!creating) return;
    const frame = requestAnimationFrame(() => {
      createInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [creating?.kind]);

  const goTo = useCallback((target: string, restore?: { scrollTop?: number; selectedPath?: string | null }) => {
    setSelectedPaths(new Set());
    setFocusedPath(null);
    anchorPathRef.current = null;
    setFilterQuery('');
    setEditingAddress(false);
    setRenaming(null);
    setCreating(null);
    setAddressDraft(target);
    pendingRestoreRef.current = restore ?? null;
    void loadDirectory(target);
  }, [loadDirectory]);

  const navigate = useCallback((target: string, restore?: { scrollTop?: number; selectedPath?: string | null }) => {
    const next = normalizeConfiguredPath(target) || target.trim();
    if (!next) return;
    saveCurrentDirectoryMemory();
    setNav(prev => {
      const stack = prev.stack.slice(0, prev.index + 1);
      if (stack[stack.length - 1] === next) return prev;
      stack.push(next);
      if (stack.length > HISTORY_LIMIT) stack.shift();
      return { stack, index: stack.length - 1 };
    });
    goTo(next, restore);
  }, [goTo, saveCurrentDirectoryMemory]);

  const goBack = useCallback(() => {
    if (nav.index <= 0) return;
    saveCurrentDirectoryMemory();
    const target = nav.stack[nav.index - 1];
    setNav({ stack: nav.stack, index: nav.index - 1 });
    goTo(target, navMemoryRef.current.get(target));
  }, [nav, goTo, saveCurrentDirectoryMemory]);

  const goForward = useCallback(() => {
    if (nav.index >= nav.stack.length - 1) return;
    saveCurrentDirectoryMemory();
    const target = nav.stack[nav.index + 1];
    setNav({ stack: nav.stack, index: nav.index + 1 });
    goTo(target, navMemoryRef.current.get(target));
  }, [nav, goTo, saveCurrentDirectoryMemory]);

  const goUp = useCallback(() => {
    if (!parentPath) return;
    const leavingPath = currentPath;
    const saved = navMemoryRef.current.get(parentPath);
    // 返回上级时默认高亮刚才退出的子文件夹，方便定位。
    navigate(parentPath, { scrollTop: saved?.scrollTop, selectedPath: leavingPath });
  }, [parentPath, currentPath, navigate]);

  const refresh = useCallback(() => {
    if (!currentPath) return;
    pendingRestoreRef.current = {
      scrollTop: listRef.current?.scrollTop ?? 0,
      selectedPath: focusedPath,
    };
    void loadDirectory(currentPath);
  }, [currentPath, focusedPath, loadDirectory]);

  const visibleEntries = useMemo(() => {
    const keyword = filterQuery.trim().toLowerCase();
    const filtered = entries.filter(entry => {
      if (!showHidden && entry.name.startsWith('.')) return false;
      if (keyword && !entry.name.toLowerCase().includes(keyword)) return false;
      return true;
    });
    return [...filtered].sort((a, b) => compareEntries(a, b, sortBy, sortDir));
  }, [entries, filterQuery, showHidden, sortBy, sortDir]);

  // 目录加载完成后恢复导航记忆的选中项与滚动位置
  useEffect(() => {
    if (loading || !pendingRestoreRef.current) return;
    const restore = pendingRestoreRef.current;
    pendingRestoreRef.current = null;
    if (restore.selectedPath) {
      const idx = visibleEntries.findIndex(e => e.path === restore.selectedPath);
      if (idx >= 0) {
        setSelectedPaths(new Set([restore.selectedPath]));
        setFocusedPath(restore.selectedPath);
        anchorPathRef.current = restore.selectedPath;
        requestAnimationFrame(() => {
          const el = listRef.current;
          if (!el) return;
          if (typeof restore.scrollTop === 'number' && restore.scrollTop > 0) {
            el.scrollTop = restore.scrollTop;
            setScrollTop(restore.scrollTop);
          } else {
            const targetTop = Math.max(0, idx * ROW_HEIGHT - Math.floor(el.clientHeight / 3));
            el.scrollTop = targetTop;
            setScrollTop(targetTop);
          }
        });
        return;
      }
    }
    requestAnimationFrame(() => {
      const el = listRef.current;
      if (!el) return;
      const nextTop = restore.scrollTop ?? 0;
      el.scrollTop = nextTop;
      setScrollTop(nextTop);
    });
  }, [loading, visibleEntries]);

  const focusedEntry = useMemo(
    () => (focusedPath ? visibleEntries.find(e => e.path === focusedPath) ?? null : null),
    [focusedPath, visibleEntries],
  );

  const selectedEntries = useMemo(
    () => visibleEntries.filter(e => selectedPaths.has(e.path)),
    [visibleEntries, selectedPaths],
  );

  const selectedTotalSize = useMemo(
    () => selectedEntries.reduce((sum, item) => sum + (item.is_directory ? 0 : item.size), 0),
    [selectedEntries],
  );

  // 预览栏内容加载
  useEffect(() => {
    if (!open || !showPreview || !focusedEntry) {
      setPreview(null);
      return;
    }
    const target = focusedEntry;
    if (target.is_directory) {
      setPreview({ path: target.path, kind: 'meta', loading: false });
      return;
    }
    const ext = extensionOf(target.name);
    if (IMAGE_EXTENSIONS.has(ext)) {
      try {
        setPreview({ path: target.path, kind: 'image', loading: false, imageUrl: convertFileSrc(target.path) });
      } catch (err) {
        setPreview({ path: target.path, kind: 'meta', loading: false, error: formatErrorMessage(err) });
      }
      return;
    }
    if (isBinaryFile(target.name) || target.size > MAX_PREVIEW_BYTES) {
      setPreview({ path: target.path, kind: 'meta', loading: false });
      return;
    }
    let cancelled = false;
    setPreview({ path: target.path, kind: 'text', loading: true });
    void readFileContent(target.path)
      .then(content => {
        if (!cancelled) setPreview({ path: target.path, kind: 'text', loading: false, content });
      })
      .catch(err => {
        if (!cancelled) setPreview({ path: target.path, kind: 'meta', loading: false, error: formatErrorMessage(err) });
      });
    return () => { cancelled = true; };
  }, [open, showPreview, focusedEntry]);

  // 左边缘拖拽调整抽屉宽度
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    resizeCleanupRef.current?.();
  }, []);

  const startResizeDrawer = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    resizeCleanupRef.current?.();
    setResizingDrawer(true);
    const startX = event.clientX;
    const startWidth = drawerWidth;
    let latestWidth = startWidth;
    const handleMove = (ev: MouseEvent) => {
      const maxWidth = Math.floor(window.innerWidth * 0.92);
      const next = Math.max(MIN_DRAWER_WIDTH, Math.min(maxWidth, startWidth + (startX - ev.clientX)));
      latestWidth = next;
      setDrawerWidth(next);
    };
    const cleanup = () => {
      setResizingDrawer(false);
      document.removeEventListener('mousemove', handleMove);
      document.removeEventListener('mouseup', cleanup);
      window.removeEventListener('blur', cleanup);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
      try {
        localStorage.setItem(DRAWER_WIDTH_STORAGE_KEY, String(latestWidth));
      } catch { /* ignore */ }
    };
    resizeCleanupRef.current = cleanup;
    document.addEventListener('mousemove', handleMove);
    document.addEventListener('mouseup', cleanup);
    window.addEventListener('blur', cleanup);
  }, [drawerWidth]);

  useEffect(() => {
    if (resizingDrawer) return;
    try {
      localStorage.setItem(DRAWER_WIDTH_STORAGE_KEY, String(drawerWidth));
    } catch { /* ignore */ }
  }, [drawerWidth, resizingDrawer]);

  const copyTextToClipboard = useCallback(async (text: string, label = '已复制路径') => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label, 'success');
    } catch {
      showToast(`内容：${text.slice(0, 80)}`, 'info');
    }
  }, [showToast]);

  const revealPath = useCallback(async (path: string) => {
    setCtxMenu(null);
    try {
      await openInExplorer(path);
    } catch (err) {
      showToast(`无法打开系统文件管理器：${formatErrorMessage(err)}`, 'error');
    }
  }, [showToast]);

  const activate = useCallback(async (node: FileNode) => {
    if (node.is_directory) {
      navigate(node.path);
      return;
    }
    if (!supportsSystemExplorerOpen() && !isBinaryFile(node.name)) {
      openEditorSession(node.path);
      onClose();
      return;
    }
    try {
      await openPath(node.path);
    } catch (err) {
      showToast(`无法打开文件：${formatErrorMessage(err)}`, 'error');
    }
  }, [navigate, openEditorSession, onClose, showToast]);

  const openInBuiltInEditor = useCallback((node: FileNode) => {
    setCtxMenu(null);
    openEditorSession(node.path);
    onClose();
  }, [openEditorSession, onClose]);

  const openTerminalAt = useCallback(async (dir: string) => {
    setCtxMenu(null);
    try {
      await openTerminalInDir(dir);
    } catch (err) {
      showToast(`无法打开终端：${formatErrorMessage(err)}`, 'error');
    }
  }, [showToast]);

  const launchAgentInDir = useCallback(async (dir: string, provider: 'claude' | 'codex') => {
    setCtxMenu(null);
    try {
      const existingProject = projects.find(p => normalizeConfiguredPath(p.path).toLowerCase() === normalizeConfiguredPath(dir).toLowerCase());
      const project = existingProject ?? { name: directoryLeafName(dir), path: dir };
      await openNewAgentSession(project, provider, '', '');
      onClose();
    } catch (err) {
      showToast(`启动会话失败：${formatErrorMessage(err)}`, 'error');
    }
  }, [projects, onClose, showToast]);

  const sendPathsToAiChat = useCallback((paths: string[]) => {
    setCtxMenu(null);
    if (paths.length === 0) return;
    if (!activeNativeAgentTab) {
      showToast('当前没有已打开的原生 AI 会话', 'info');
      return;
    }
    enqueueAgentChatPaths(activeNativeAgentTab.key, paths);
    setActiveAgentTab(activeNativeAgentTab.key);
    showToast(`已引用 ${paths.length} 个路径到「${activeNativeAgentTab.title}」`, 'success');
    onClose();
  }, [activeNativeAgentTab, setActiveAgentTab, showToast, onClose]);

  const startRename = useCallback((node: FileNode) => {
    setCtxMenu(null);
    setCreating(null);
    setRenaming({ node, value: node.name });
  }, []);

  const submitRename = useCallback(async () => {
    if (!renaming) return;
    const name = renaming.value.trim();
    if (!name || name === renaming.node.name) {
      setRenaming(null);
      listRef.current?.focus();
      return;
    }
    try {
      await renamePath(renaming.node.path, name);
      const nextPath = joinChildPath(currentPath, name);
      setRenaming(null);
      pendingRestoreRef.current = { scrollTop: listRef.current?.scrollTop ?? 0, selectedPath: nextPath };
      void loadDirectory(currentPath);
      listRef.current?.focus();
    } catch (err) {
      showToast(`重命名失败：${formatErrorMessage(err)}`, 'error');
    }
  }, [currentPath, loadDirectory, renaming, showToast]);

  const startCreate = useCallback((kind: 'file' | 'folder') => {
    setCtxMenu(null);
    setRenaming(null);
    setCreating({ kind, value: '' });
    if (listRef.current) {
      listRef.current.scrollTop = 0;
      setScrollTop(0);
    }
  }, []);

  const submitCreate = useCallback(async () => {
    if (!creating) return;
    const name = creating.value.trim();
    if (!name) {
      setCreating(null);
      listRef.current?.focus();
      return;
    }
    if (/[\\/]/.test(name)) {
      showToast('名称不能包含路径分隔符', 'error');
      return;
    }
    const targetPath = joinChildPath(currentPath, name);
    try {
      if (creating.kind === 'folder') {
        await ensureDir(targetPath);
      } else {
        await writeFileContent(targetPath, '');
      }
      setCreating(null);
      pendingRestoreRef.current = { scrollTop: 0, selectedPath: targetPath };
      void loadDirectory(currentPath);
      listRef.current?.focus();
    } catch (err) {
      showToast(`新建失败：${formatErrorMessage(err)}`, 'error');
    }
  }, [creating, currentPath, loadDirectory, showToast]);

  const executeDeleteNodes = useCallback(async () => {
    if (!confirmDeleteNodes || confirmDeleteNodes.length === 0) return;
    const targets = confirmDeleteNodes;
    setConfirmDeleteNodes(null);
    const failed: string[] = [];
    for (const node of targets) {
      try {
        await deletePath(node.path);
      } catch (err) {
        failed.push(`${node.name}（${formatErrorMessage(err)}）`);
      }
    }
    if (failed.length > 0) {
      showToast(`部分删除失败：${failed[0]}`, 'error');
    } else if (targets.length > 1) {
      showToast(`已删除 ${targets.length} 个项目`, 'success');
    }
    setSelectedPaths(new Set());
    setFocusedPath(null);
    refresh();
  }, [confirmDeleteNodes, refresh, showToast]);

  // 拖拽上传文件到当前目录
  const handleDropFiles = useCallback(async (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragCounterRef.current = 0;
    setDragOver(false);
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length === 0 || !currentPath) return;
    setUploading(true);
    let successCount = 0;
    let lastError = '';
    for (const file of dropped) {
      try {
        const base64 = await readFileAsBase64(file);
        const dest = joinChildPath(currentPath, file.name);
        await writeFileBytes(dest, base64);
        successCount += 1;
      } catch (err) {
        lastError = formatErrorMessage(err);
      }
    }
    setUploading(false);
    if (successCount > 0) {
      showToast(`已保存 ${successCount} 个文件到当前目录`, 'success');
      refresh();
    }
    if (lastError) {
      showToast(`部分文件保存失败：${lastError}`, 'error');
    }
  }, [currentPath, refresh, showToast]);

  // Esc 关闭抽屉（仅在没有二级弹窗/重命名/新建/菜单时）
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (confirmDeleteNodes || renaming || creating || editingAddress) return;
      if (ctxMenu) {
        setCtxMenu(null);
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, confirmDeleteNodes, renaming, creating, editingAddress, ctxMenu, onClose]);

  const toggleSort = useCallback((next: SortBy) => {
    if (next === sortBy) {
      setSortDir(direction => (direction === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortBy(next);
    setSortDir('asc');
  }, [sortBy]);

  const scrollIndexIntoView = useCallback((index: number) => {
    const el = listRef.current;
    if (!el || index < 0) return;
    const top = index * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    if (top < el.scrollTop) {
      el.scrollTop = top;
      setScrollTop(top);
    } else if (bottom > el.scrollTop + el.clientHeight) {
      const nextTop = bottom - el.clientHeight;
      el.scrollTop = nextTop;
      setScrollTop(nextTop);
    }
  }, []);

  const handleRowClick = useCallback((node: FileNode, event: ReactMouseEvent<HTMLDivElement>) => {
    if (renaming?.node.path === node.path) return;
    if (event.shiftKey && anchorPathRef.current) {
      const startIdx = visibleEntries.findIndex(e => e.path === anchorPathRef.current);
      const endIdx = visibleEntries.findIndex(e => e.path === node.path);
      if (startIdx >= 0 && endIdx >= 0) {
        const [from, to] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
        const next = new Set(visibleEntries.slice(from, to + 1).map(e => e.path));
        setSelectedPaths(next);
        setFocusedPath(node.path);
        listRef.current?.focus();
        return;
      }
    }
    if (event.ctrlKey || event.metaKey) {
      setSelectedPaths(prev => {
        const next = new Set(prev);
        if (next.has(node.path)) next.delete(node.path);
        else next.add(node.path);
        return next;
      });
      setFocusedPath(node.path);
      anchorPathRef.current = node.path;
      listRef.current?.focus();
      return;
    }
    setSelectedPaths(new Set([node.path]));
    setFocusedPath(node.path);
    anchorPathRef.current = node.path;
    listRef.current?.focus();
  }, [renaming?.node.path, visibleEntries]);

  const handleListKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (renaming || creating) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (focusedEntry) void activate(focusedEntry);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (visibleEntries.length === 0) return;
      event.preventDefault();
      const currentIndex = visibleEntries.findIndex(entry => entry.path === focusedPath);
      const nextIndex = event.key === 'ArrowDown'
        ? Math.min(currentIndex + 1, visibleEntries.length - 1)
        : Math.max(currentIndex <= 0 ? 0 : currentIndex - 1, 0);
      const target = visibleEntries[nextIndex];
      if (!target) return;
      if (event.shiftKey && anchorPathRef.current) {
        const anchorIndex = visibleEntries.findIndex(e => e.path === anchorPathRef.current);
        if (anchorIndex >= 0) {
          const [from, to] = anchorIndex <= nextIndex ? [anchorIndex, nextIndex] : [nextIndex, anchorIndex];
          setSelectedPaths(new Set(visibleEntries.slice(from, to + 1).map(e => e.path)));
        }
      } else {
        setSelectedPaths(new Set([target.path]));
        anchorPathRef.current = target.path;
      }
      setFocusedPath(target.path);
      scrollIndexIntoView(nextIndex);
      return;
    }
    if (event.key === 'F2') {
      if (focusedEntry) {
        event.preventDefault();
        startRename(focusedEntry);
      }
      return;
    }
    if (event.key === 'Delete') {
      if (selectedEntries.length > 0) {
        event.preventDefault();
        setConfirmDeleteNodes(selectedEntries);
      }
      return;
    }
    if (event.key === 'Backspace') {
      event.preventDefault();
      goUp();
      return;
    }
    if (event.key === 'F5') {
      event.preventDefault();
      refresh();
      return;
    }
    if (event.altKey && event.key === 'ArrowUp') {
      event.preventDefault();
      goUp();
      return;
    }
    if (event.altKey && event.key === 'ArrowLeft') {
      event.preventDefault();
      goBack();
      return;
    }
    if (event.altKey && event.key === 'ArrowRight') {
      event.preventDefault();
      goForward();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      setEditingAddress(true);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      setSelectedPaths(new Set(visibleEntries.map(e => e.path)));
      if (!focusedPath && visibleEntries[0]) setFocusedPath(visibleEntries[0].path);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
      event.preventDefault();
      const target = selectedEntries.length > 0
        ? selectedEntries.map(e => e.path).join('\n')
        : currentPath;
      if (target) {
        void copyTextToClipboard(
          target,
          selectedEntries.length > 1 ? `已复制 ${selectedEntries.length} 个路径` : '已复制路径',
        );
      }
    }
  }, [
    renaming, creating, focusedEntry, activate, visibleEntries, focusedPath,
    scrollIndexIntoView, startRename, selectedEntries, goUp, refresh, goBack,
    goForward, currentPath, copyTextToClipboard,
  ]);

  // 虚拟滚动切片计算
  const useVirtual = visibleEntries.length > VIRTUAL_THRESHOLD;
  const startIndex = useVirtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - VIRTUAL_OVERSCAN) : 0;
  const endIndex = useVirtual
    ? Math.min(visibleEntries.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + VIRTUAL_OVERSCAN)
    : visibleEntries.length;
  const renderedEntries = visibleEntries.slice(startIndex, endIndex);
  const topSpacerHeight = startIndex * ROW_HEIGHT;
  const bottomSpacerHeight = Math.max(0, (visibleEntries.length - endIndex) * ROW_HEIGHT);

  const sortIndicator = (column: SortBy) => (sortBy === column ? (sortDir === 'asc' ? '↑' : '↓') : '');
  const ctxMenuNode = ctxMenu?.node ?? null;
  const ctxTargets = ctxMenuNode
    ? (selectedPaths.has(ctxMenuNode.path) && selectedEntries.length > 1 ? selectedEntries : [ctxMenuNode])
    : [];

  if (!open) return null;

  return createPortal(
    <>
      <div
        className="file-manager-drawer-backdrop"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className={`file-manager-drawer${resizingDrawer ? ' resizing' : ''}`}
        style={{ width: drawerWidth }}
        role="dialog"
        aria-label="文件浏览器"
      >
        <div
          className="file-manager-drawer-resizer"
          onMouseDown={startResizeDrawer}
          title="拖拽调整宽度"
          aria-hidden="true"
        />

        <div className="file-manager-drawer-header">
          <div className="file-manager-drawer-title">
            <FolderOpen className="file-manager-drawer-title-icon" aria-hidden="true" />
            <span>文件浏览器</span>
            {currentPath && (
              <span className="file-manager-drawer-subtitle" title={currentPath}>
                {directoryLeafName(currentPath)}
              </span>
            )}
          </div>
          <div className="file-manager-drawer-header-actions">
            <button
              type="button"
              className={`file-manager-tool${showPlaces ? ' active' : ''}`}
              onClick={() => setShowPlaces(v => !v)}
              title={showPlaces ? '隐藏快捷位置栏' : '显示快捷位置栏'}
            >
              <PanelLeft aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`file-manager-tool${showPreview ? ' active' : ''}`}
              onClick={() => setShowPreview(v => !v)}
              title={showPreview ? '隐藏右侧预览栏' : '显示右侧预览栏'}
            >
              <PanelRight aria-hidden="true" />
            </button>
            <button
              type="button"
              className="file-manager-tool"
              onClick={onClose}
              title="关闭文件浏览器 (Esc)"
              aria-label="关闭文件浏览器"
            >
              <X aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="file-manager">
          <div className="file-manager-toolbar">
            <button type="button" className="file-manager-tool" onClick={goBack} disabled={nav.index <= 0} title="后退 (Alt+←)">
              <ArrowLeft aria-hidden="true" />
            </button>
            <button type="button" className="file-manager-tool" onClick={goForward} disabled={nav.index >= nav.stack.length - 1} title="前进 (Alt+→)">
              <ArrowRight aria-hidden="true" />
            </button>
            <button type="button" className="file-manager-tool" onClick={goUp} disabled={!parentPath} title="上一级 (Alt+↑ / Backspace)">
              <ArrowUp aria-hidden="true" />
            </button>
            <button type="button" className="file-manager-tool" onClick={refresh} title="刷新 (F5)">
              <RefreshCw aria-hidden="true" />
            </button>

            <div
              className="file-manager-address"
              onClick={event => {
                if (!editingAddress && event.target === event.currentTarget) {
                  setEditingAddress(true);
                }
              }}
            >
              <FolderOpen className="file-manager-address-icon" aria-hidden="true" />
              {editingAddress ? (
                <input
                  ref={addressRef}
                  className="file-manager-address-input"
                  value={addressDraft}
                  onChange={event => setAddressDraft(event.target.value)}
                  onBlur={() => {
                    setEditingAddress(false);
                    setAddressDraft(currentPath);
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      setEditingAddress(false);
                      navigate(addressDraft);
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      setEditingAddress(false);
                      setAddressDraft(currentPath);
                      listRef.current?.focus();
                    }
                  }}
                  placeholder="输入路径后回车跳转"
                  spellCheck={false}
                  aria-label="当前路径"
                />
              ) : (
                <div
                  className="file-manager-breadcrumbs"
                  onClick={event => {
                    if (event.target === event.currentTarget) setEditingAddress(true);
                  }}
                  title="点击面包屑跳转，点击空白处或按 Ctrl+L 编辑路径"
                >
                  {breadcrumbs.map((seg, idx) => (
                    <span className="file-manager-crumb-wrap" key={seg.path}>
                      {idx > 0 && <ChevronRight className="file-manager-crumb-sep" aria-hidden="true" />}
                      <button
                        type="button"
                        className={`file-manager-crumb${idx === breadcrumbs.length - 1 ? ' current' : ''}`}
                        onClick={() => navigate(seg.path)}
                      >
                        {seg.label}
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <button
                type="button"
                className="file-manager-address-action"
                onClick={() => void copyTextToClipboard(currentPath)}
                title="复制当前路径"
              >
                <ClipboardCopy aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="file-manager-toolbar file-manager-toolbar-secondary">
            <label className="file-manager-search">
              <Search className="file-manager-search-icon" aria-hidden="true" />
              <input
                ref={searchRef}
                value={filterQuery}
                onChange={event => setFilterQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Escape') {
                    event.stopPropagation();
                    if (filterQuery) setFilterQuery('');
                    else listRef.current?.focus();
                  }
                }}
                placeholder="筛选当前目录 (Ctrl+F)"
                spellCheck={false}
                aria-label="筛选当前目录"
              />
              {filterQuery && (
                <button type="button" className="file-manager-search-clear" onClick={() => setFilterQuery('')} title="清空搜索">
                  <X aria-hidden="true" />
                </button>
              )}
            </label>

            <div className="file-manager-toolbar-actions">
              <button type="button" className="file-manager-tool" onClick={() => startCreate('file')} title="新建文件">
                <FilePlus aria-hidden="true" />
              </button>
              <button type="button" className="file-manager-tool" onClick={() => startCreate('folder')} title="新建文件夹">
                <FolderPlus aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`file-manager-tool${!showHidden ? ' active' : ''}`}
                onClick={() => setShowHidden(v => !v)}
                title={showHidden ? '隐藏以 . 开头的隐藏文件' : '显示以 . 开头的隐藏文件'}
              >
                {showHidden ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
              </button>
              {supportsSystemExplorerOpen() && (
                <button type="button" className="file-manager-text-button" onClick={() => void revealPath(currentPath)} title="在系统文件管理器中打开">
                  <ExternalLink aria-hidden="true" />
                  <span>资源管理器</span>
                </button>
              )}
            </div>
          </div>

          <div className="file-manager-body">
            {showPlaces && (
              <div className="file-manager-places" aria-label="快捷位置">
                <div className="file-manager-places-section">当前会话</div>
                <button
                  type="button"
                  className={`file-manager-place-item${normalizeConfiguredPath(currentPath).toLowerCase() === normalizeConfiguredPath(initialPath).toLowerCase() ? ' active' : ''}`}
                  onClick={() => navigate(initialPath)}
                  title={initialPath}
                >
                  <Folder className="file-manager-place-icon" aria-hidden="true" />
                  <span className="file-manager-place-name">{directoryLeafName(initialPath)}</span>
                </button>
                {projects.length > 0 && (
                  <>
                    <div className="file-manager-places-section">项目目录</div>
                    {projects.filter(p => p.path?.trim()).map(project => {
                      const active = normalizeConfiguredPath(currentPath).toLowerCase() === normalizeConfiguredPath(project.path).toLowerCase();
                      return (
                        <button
                          key={project.name}
                          type="button"
                          className={`file-manager-place-item${active ? ' active' : ''}`}
                          onClick={() => navigate(project.path)}
                          title={project.path}
                        >
                          <Folder className="file-manager-place-icon" aria-hidden="true" />
                          <span className="file-manager-place-name">{project.name}</span>
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            )}

            <div
              className="file-manager-main"
              onDragEnter={event => {
                if (!event.dataTransfer?.types.includes('Files')) return;
                event.preventDefault();
                dragCounterRef.current += 1;
                setDragOver(true);
              }}
              onDragOver={event => {
                if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
              }}
              onDragLeave={() => {
                dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
                if (dragCounterRef.current === 0) setDragOver(false);
              }}
              onDrop={event => void handleDropFiles(event)}
            >
              <div className="file-manager-columns" role="presentation">
                <button type="button" className="file-manager-column file-manager-column-name" onClick={() => toggleSort('name')}>
                  名称<span className="file-manager-sort">{sortIndicator('name')}</span>
                </button>
                <button type="button" className="file-manager-column file-manager-column-modified" onClick={() => toggleSort('modified')}>
                  修改时间<span className="file-manager-sort">{sortIndicator('modified')}</span>
                </button>
                <button type="button" className="file-manager-column file-manager-column-type" onClick={() => toggleSort('type')}>
                  类型<span className="file-manager-sort">{sortIndicator('type')}</span>
                </button>
                <button type="button" className="file-manager-column file-manager-column-size" onClick={() => toggleSort('size')}>
                  大小<span className="file-manager-sort">{sortIndicator('size')}</span>
                </button>
              </div>

              <div
                ref={listRef}
                className="file-manager-list"
                tabIndex={0}
                role="listbox"
                aria-multiselectable="true"
                aria-label="文件列表"
                onScroll={event => setScrollTop(event.currentTarget.scrollTop)}
                onKeyDown={handleListKeyDown}
                onClick={event => {
                  if (event.target === event.currentTarget) {
                    setSelectedPaths(new Set());
                    setFocusedPath(null);
                  }
                }}
                onContextMenu={event => {
                  event.preventDefault();
                  const row = (event.target as HTMLElement).closest<HTMLElement>('[data-file-path]');
                  const path = row?.dataset.filePath;
                  const node = path ? visibleEntries.find(entry => entry.path === path) ?? null : null;
                  if (node) {
                    if (!selectedPaths.has(node.path)) {
                      setSelectedPaths(new Set([node.path]));
                      setFocusedPath(node.path);
                      anchorPathRef.current = node.path;
                    }
                  } else {
                    setSelectedPaths(new Set());
                    setFocusedPath(null);
                  }
                  setCtxMenu({ x: event.clientX, y: event.clientY, node });
                }}
              >
                {creating && (
                  <div className="file-manager-row file-manager-inline-edit-row">
                    <span className="file-manager-name">
                      {creating.kind === 'folder'
                        ? <Folder className="file-manager-file-icon folder" aria-hidden="true" />
                        : <File className="file-manager-file-icon" aria-hidden="true" />}
                      <input
                        ref={createInputRef}
                        className="file-manager-inline-input"
                        value={creating.value}
                        placeholder={creating.kind === 'folder' ? '输入新文件夹名称…' : '输入新文件名…'}
                        onChange={event => setCreating(c => (c ? { ...c, value: event.target.value } : null))}
                        onBlur={() => void submitCreate()}
                        onKeyDown={event => {
                          event.stopPropagation();
                          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            void submitCreate();
                          } else if (event.key === 'Escape') {
                            event.preventDefault();
                            setCreating(null);
                            listRef.current?.focus();
                          }
                        }}
                      />
                    </span>
                    <span className="file-manager-cell file-manager-column-modified">—</span>
                    <span className="file-manager-cell file-manager-column-type">{creating.kind === 'folder' ? '新建文件夹' : '新建文件'}</span>
                    <span className="file-manager-cell file-manager-column-size">—</span>
                  </div>
                )}

                {loading && entries.length === 0 ? (
                  <div className="file-manager-state">
                    <Loader2 className="file-manager-spinner" aria-hidden="true" />
                    <span>正在读取…</span>
                  </div>
                ) : error ? (
                  <div className="file-manager-state file-manager-state-error">{error}</div>
                ) : visibleEntries.length === 0 && !creating ? (
                  <div className="file-manager-state">
                    {filterQuery.trim() ? '没有匹配的文件' : '此文件夹为空'}
                  </div>
                ) : (
                  <>
                    {topSpacerHeight > 0 && <div style={{ height: topSpacerHeight }} aria-hidden="true" />}
                    {renderedEntries.map(node => {
                      const Icon = fileIcon(node);
                      const isSelected = selectedPaths.has(node.path);
                      const isRenaming = renaming?.node.path === node.path;
                      return (
                        <div
                          key={node.path}
                          role="option"
                          aria-selected={isSelected}
                          data-file-path={node.path}
                          className={`file-manager-row${isSelected ? ' selected' : ''}${node.path === focusedPath ? ' focused' : ''}`}
                          onClick={event => handleRowClick(node, event)}
                          onDoubleClick={() => { if (!isRenaming) void activate(node); }}
                        >
                          <span className="file-manager-name">
                            <Icon
                              className={`file-manager-file-icon${node.is_directory ? ' folder' : ''}`}
                              aria-hidden="true"
                            />
                            {isRenaming ? (
                              <input
                                ref={renameInputRef}
                                className="file-manager-inline-input"
                                value={renaming.value}
                                onClick={event => event.stopPropagation()}
                                onDoubleClick={event => event.stopPropagation()}
                                onChange={event => setRenaming(c => (c ? { ...c, value: event.target.value } : null))}
                                onBlur={() => void submitRename()}
                                onKeyDown={event => {
                                  event.stopPropagation();
                                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                                  if (event.key === 'Enter') {
                                    event.preventDefault();
                                    void submitRename();
                                  } else if (event.key === 'Escape') {
                                    event.preventDefault();
                                    setRenaming(null);
                                    listRef.current?.focus();
                                  }
                                }}
                              />
                            ) : (
                              <span className="file-manager-name-text" title={node.name}>{node.name}</span>
                            )}
                          </span>
                          <span className="file-manager-cell file-manager-column-modified">{formatModified(node.last_modified)}</span>
                          <span className="file-manager-cell file-manager-column-type">{typeLabel(node)}</span>
                          <span className="file-manager-cell file-manager-column-size">
                            {node.is_directory ? '—' : formatSize(node.size)}
                          </span>
                        </div>
                      );
                    })}
                    {bottomSpacerHeight > 0 && <div style={{ height: bottomSpacerHeight }} aria-hidden="true" />}
                  </>
                )}
              </div>

              {(dragOver || uploading) && (
                <div className="file-manager-drop-overlay">
                  {uploading ? (
                    <>
                      <Loader2 className="file-manager-spinner" aria-hidden="true" />
                      <span>正在保存文件到当前目录…</span>
                    </>
                  ) : (
                    <>
                      <Upload aria-hidden="true" />
                      <span>松开鼠标将文件保存到当前目录</span>
                    </>
                  )}
                </div>
              )}
            </div>

            {showPreview && (
              <div className="file-manager-preview" aria-label="文件预览">
                {!focusedEntry ? (
                  <div className="file-manager-preview-empty">选中一个文件以预览内容</div>
                ) : (
                  <>
                    <div className="file-manager-preview-header">
                      <span className="file-manager-preview-name" title={focusedEntry.name}>{focusedEntry.name}</span>
                      <div className="file-manager-preview-actions">
                        {!focusedEntry.is_directory && !isBinaryFile(focusedEntry.name) && (
                          <button
                            type="button"
                            className="file-manager-tool"
                            title="在内置编辑器中打开"
                            onClick={() => openInBuiltInEditor(focusedEntry)}
                          >
                            <Code2 aria-hidden="true" />
                          </button>
                        )}
                        {activeNativeAgentTab && (
                          <button
                            type="button"
                            className="file-manager-tool"
                            title="引用到当前 AI 会话"
                            onClick={() => sendPathsToAiChat([focusedEntry.path])}
                          >
                            <Sparkles aria-hidden="true" />
                          </button>
                        )}
                        {preview?.kind === 'text' && preview.content != null && (
                          <button
                            type="button"
                            className="file-manager-tool"
                            title="复制文件内容"
                            onClick={() => void copyTextToClipboard(preview.content ?? '', '已复制文件内容')}
                          >
                            <ClipboardCopy aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="file-manager-preview-body">
                      {preview?.loading ? (
                        <div className="file-manager-state">
                          <Loader2 className="file-manager-spinner" aria-hidden="true" />
                          <span>正在加载预览…</span>
                        </div>
                      ) : preview?.kind === 'image' && preview.imageUrl ? (
                        <div className="file-manager-preview-image-wrap">
                          <img src={preview.imageUrl} alt={focusedEntry.name} className="file-manager-preview-image" />
                        </div>
                      ) : preview?.kind === 'text' && preview.content != null ? (
                        <pre className="file-manager-preview-code">{preview.content}</pre>
                      ) : (
                        <div className="file-manager-preview-meta">
                          <div><span>类型</span><strong>{typeLabel(focusedEntry)}</strong></div>
                          {!focusedEntry.is_directory && (
                            <div><span>大小</span><strong>{formatSize(focusedEntry.size)}</strong></div>
                          )}
                          <div><span>修改时间</span><strong>{formatModified(focusedEntry.last_modified)}</strong></div>
                          {preview?.error && <div className="file-manager-preview-error">{preview.error}</div>}
                          {!focusedEntry.is_directory && focusedEntry.size > MAX_PREVIEW_BYTES && (
                            <div className="file-manager-preview-tip">文件超过 512KB，暂不内联预览</div>
                          )}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="file-manager-footer">
            <span>{visibleEntries.length} 个项目</span>
            {selectedEntries.length > 1 ? (
              <span className="file-manager-footer-selected">
                已选 {selectedEntries.length} 项{selectedTotalSize > 0 ? ` · ${formatSize(selectedTotalSize)}` : ''}
              </span>
            ) : focusedEntry ? (
              <span className="file-manager-footer-selected" title={focusedEntry.name}>
                {focusedEntry.name}{!focusedEntry.is_directory ? ` · ${formatSize(focusedEntry.size)}` : ''}
              </span>
            ) : null}
            <span className="file-manager-footer-hint">F2 重命名 · Del 删除 · Ctrl+L 路径 · 拖入文件可保存</span>
          </div>
        </div>
      </aside>

      {ctxMenu && (() => {
        const first = ctxTargets[0];
        const newAgentItems = (dir: string) => (
          <>
            <AppContextMenuItem icon={<Sparkles size={14} strokeWidth={1.6} />} onClick={() => void launchAgentInDir(dir, 'claude')}>
              新建 Claude 会话
            </AppContextMenuItem>
            <AppContextMenuItem icon={<Sparkles size={14} strokeWidth={1.6} />} onClick={() => void launchAgentInDir(dir, 'codex')}>
              新建 Codex 会话
            </AppContextMenuItem>
          </>
        );
        return (
          <AppContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)} zIndex={11000} ariaLabel="文件管理器菜单">
            {ctxTargets.length > 0 ? (
              <>
                {ctxTargets.length === 1 && (
                  <AppContextMenuItem icon={first.is_directory ? <FolderOpen size={14} strokeWidth={1.6} /> : <ExternalLink size={14} strokeWidth={1.6} />} onClick={() => void activate(first)}>
                    打开
                  </AppContextMenuItem>
                )}
                {ctxTargets.length === 1 && !first.is_directory && !isBinaryFile(first.name) && (
                  <AppContextMenuItem icon={<FileCode size={14} strokeWidth={1.6} />} onClick={() => openInBuiltInEditor(first)}>
                    内置编辑器打开
                  </AppContextMenuItem>
                )}
                {(activeNativeAgentTab || (ctxTargets.length === 1 && first.is_directory)) && <AppContextMenuSeparator />}
                {activeNativeAgentTab && (
                  <AppContextMenuItem
                    icon={<Sparkles size={14} strokeWidth={1.6} />}
                    badge={ctxTargets.length > 1 ? `${ctxTargets.length} 项` : undefined}
                    onClick={() => sendPathsToAiChat(ctxTargets.map(n => n.path))}
                  >
                    引用到当前 AI 会话
                  </AppContextMenuItem>
                )}
                {ctxTargets.length === 1 && first.is_directory && (
                  <>
                    <AppContextMenuItem icon={<Terminal size={14} strokeWidth={1.6} />} onClick={() => void openTerminalAt(first.path)}>
                      在终端中打开
                    </AppContextMenuItem>
                    <AppContextMenuItem icon={<Sparkles size={14} strokeWidth={1.6} />} submenu={newAgentItems(first.path)}>
                      新建 AI 会话
                    </AppContextMenuItem>
                  </>
                )}
                <AppContextMenuSeparator />
                {ctxTargets.length === 1 && supportsSystemExplorerOpen() && (
                  <AppContextMenuItem icon={<FolderOpen size={14} strokeWidth={1.6} />} onClick={() => void revealPath(first.path)}>
                    在资源管理器中显示
                  </AppContextMenuItem>
                )}
                {ctxTargets.length === 1 && canDownloadToBrowser() && (
                  <AppContextMenuItem
                    icon={<Download size={14} strokeWidth={1.6} />}
                    hint={first.is_directory ? 'ZIP' : undefined}
                    onClick={() => downloadToBrowser(first.path)}
                  >
                    {first.is_directory ? '下载文件夹' : '下载'}
                  </AppContextMenuItem>
                )}
                <AppContextMenuItem
                  icon={<Copy size={14} strokeWidth={1.6} />}
                  badge={ctxTargets.length > 1 ? `${ctxTargets.length} 项` : undefined}
                  onClick={() => {
                    void copyTextToClipboard(
                      ctxTargets.map(n => n.path).join('\n'),
                      ctxTargets.length > 1 ? `已复制 ${ctxTargets.length} 个路径` : '已复制路径',
                    );
                  }}
                >
                  复制路径
                </AppContextMenuItem>
                {ctxTargets.length === 1 && (
                  <AppContextMenuItem icon={<SquarePen size={14} strokeWidth={1.6} />} hint="F2" onClick={() => startRename(first)}>
                    重命名
                  </AppContextMenuItem>
                )}
                <AppContextMenuSeparator />
                <AppContextMenuItem
                  icon={<Trash2 size={14} strokeWidth={1.6} />}
                  danger
                  hint="Del"
                  onClick={() => setConfirmDeleteNodes(ctxTargets)}
                >
                  {ctxTargets.length > 1 ? `删除 ${ctxTargets.length} 项` : '删除…'}
                </AppContextMenuItem>
              </>
            ) : (
              <>
                <AppContextMenuItem icon={<File size={14} strokeWidth={1.6} />} onClick={() => startCreate('file')}>新建文件</AppContextMenuItem>
                <AppContextMenuItem icon={<FolderPlus size={14} strokeWidth={1.6} />} onClick={() => startCreate('folder')}>新建文件夹</AppContextMenuItem>
                <AppContextMenuItem icon={<RefreshCw size={14} strokeWidth={1.6} />} hint="F5" onClick={() => refresh()}>刷新</AppContextMenuItem>
                <AppContextMenuSeparator />
                <AppContextMenuItem icon={<Terminal size={14} strokeWidth={1.6} />} onClick={() => void openTerminalAt(currentPath)}>
                  在终端中打开
                </AppContextMenuItem>
                <AppContextMenuItem icon={<Sparkles size={14} strokeWidth={1.6} />} submenu={newAgentItems(currentPath)}>
                  新建 AI 会话
                </AppContextMenuItem>
                <AppContextMenuSeparator />
                {supportsSystemExplorerOpen() && (
                  <AppContextMenuItem icon={<FolderOpen size={14} strokeWidth={1.6} />} onClick={() => void revealPath(currentPath)}>
                    在资源管理器中显示
                  </AppContextMenuItem>
                )}
                {canDownloadToBrowser() && (
                  <AppContextMenuItem icon={<Download size={14} strokeWidth={1.6} />} hint="ZIP" onClick={() => downloadToBrowser(currentPath)}>
                    下载文件夹
                  </AppContextMenuItem>
                )}
                <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => void copyTextToClipboard(currentPath, '已复制当前路径')}>
                  复制路径
                </AppContextMenuItem>
              </>
            )}
          </AppContextMenu>
        );
      })()}

      {confirmDeleteNodes && confirmDeleteNodes.length > 0 && (
        <ConfirmDialog
          title="确认删除"
          message={confirmDeleteNodes.length === 1
            ? `确定删除 "${confirmDeleteNodes[0].path}" 吗？此操作不可撤销。`
            : `确定删除选中的 ${confirmDeleteNodes.length} 个项目吗？此操作不可撤销。`}
          onClose={() => setConfirmDeleteNodes(null)}
          onConfirm={() => void executeDeleteNodes()}
        />
      )}
    </>,
    document.body,
  );
}
