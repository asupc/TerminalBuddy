import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Code2,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  Globe,
  Grid,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Tablet,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  getFileBaseName,
  resolveFilePreview,
  resolvePortPreview,
  type PreviewFileKind,
  type PreviewTarget,
} from '../../services/preview';
import { MarkdownPreview } from '../text-editor/MarkdownPreview';
import './ArtifactPreviewPanel.css';

type ViewportPreset = 'desktop' | 'tablet' | 'mobile';

const VIEWPORT_WIDTHS: Record<ViewportPreset, string> = {
  desktop: '100%',
  tablet: '768px',
  mobile: '375px',
};

interface ArtifactPreviewPanelProps {
  target: PreviewTarget;
  mode?: 'drawer' | 'modal';
  onClose: () => void;
  onChangeTarget?: (next: PreviewTarget) => void;
}

export function ArtifactPreviewPanel({
  target,
  mode = 'drawer',
  onClose,
  onChangeTarget,
}: ArtifactPreviewPanelProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [fileKind, setFileKind] = useState<PreviewFileKind | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [textContent, setTextContent] = useState<string>('');
  const [displayTitle, setDisplayTitle] = useState<string>('预览');

  const [viewMode, setViewMode] = useState<'render' | 'source'>('render');
  const [viewport, setViewport] = useState<ViewportPreset>('desktop');
  const [zoom, setZoom] = useState<number>(1);
  const [checkerboard, setCheckerboard] = useState<boolean>(true);
  const [expanded, setExpanded] = useState<boolean>(false);
  const [reloadSeq, setReloadSeq] = useState<number>(0);

  // 端口快捷输入栏（仅 port 模式展示）
  const [portInput, setPortInput] = useState<string>(target.kind === 'port' ? String(target.port) : '5173');
  const [portPathInput, setPortPathInput] = useState<string>(target.kind === 'port' ? (target.path || '/') : '/');

  // 抽屉拖拽调宽
  const [drawerWidth, setDrawerWidth] = useState<number>(560);
  const draggingRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const requestIdRef = useRef<number>(0);
  const imageStageRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  // 关闭预览或切换目标时主动清空 iframe，帮助 WebView2 尽快回收沙箱渲染进程。
  useEffect(() => {
    return () => {
      const frame = iframeRef.current;
      if (frame) {
        try {
          frame.src = 'about:blank';
          frame.srcdoc = '';
        } catch {}
      }
    };
  }, [target]);

  useEffect(() => {
    if (target.kind === 'port') {
      setPortInput(String(target.port));
      setPortPathInput(target.path || '/');
    }
  }, [target]);

  const loadPreview = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError('');
    setViewMode('render');
    setZoom(1);
    try {
      if (target.kind === 'inline') {
        setFileKind(target.format === 'svg' ? 'svg' : 'html');
        setTextContent(target.code);
        setPreviewUrl('');
        setDisplayTitle(target.title || (target.format === 'svg' ? 'SVG 实时预览' : 'HTML 实时预览'));
      } else if (target.kind === 'port') {
        const resolved = await resolvePortPreview(target.port, target.path || '/');
        if (requestIdRef.current !== requestId) return;
        setFileKind(null);
        setPreviewUrl(resolved.previewUrl);
        setTextContent('');
        setDisplayTitle(target.title || `远程端口 :${resolved.port}`);
      } else {
        const resolved = await resolveFilePreview(target.path, target.rootDir);
        if (requestIdRef.current !== requestId) return;
        setFileKind(resolved.fileKind);
        setPreviewUrl(resolved.previewUrl ?? '');
        setTextContent(resolved.textContent ?? '');
        setDisplayTitle(target.title || resolved.fileName || getFileBaseName(target.path));
      }
    } catch (err) {
      if (requestIdRef.current !== requestId) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestIdRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [target]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview, reloadSeq]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleResizePointerDown = (event: React.MouseEvent<HTMLDivElement>) => {
    if (mode !== 'drawer') return;
    event.preventDefault();
    resizeCleanupRef.current?.();
    draggingRef.current = { startX: event.clientX, startWidth: drawerWidth };
    const onMove = (moveEvent: MouseEvent) => {
      if (!draggingRef.current) return;
      const delta = draggingRef.current.startX - moveEvent.clientX;
      const maxW = Math.max(420, Math.floor(window.innerWidth * 0.78));
      setDrawerWidth(Math.min(maxW, Math.max(360, draggingRef.current.startWidth + delta)));
    };
    const cleanup = () => {
      draggingRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      window.removeEventListener('blur', cleanup);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
    window.addEventListener('blur', cleanup);
  };

  useEffect(() => () => {
    resizeCleanupRef.current?.();
  }, []);

  useEffect(() => {
    const stage = imageStageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(z => {
        const next = z + (e.deltaY < 0 ? 0.15 : -0.15);
        return Math.min(4, Math.max(0.2, Number(next.toFixed(2))));
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [loading, error, viewMode, fileKind]);

  const handlePortSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const port = Number(portInput.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError('请输入有效的端口号（1–65535）');
      return;
    }
    const nextPath = portPathInput.trim() || '/';
    if (onChangeTarget) {
      onChangeTarget({ kind: 'port', port, path: nextPath, title: `远程端口 :${port}` });
    } else {
      setReloadSeq(v => v + 1);
    }
  };

  const handleOpenExternal = () => {
    if (!previewUrl) return;
    window.open(previewUrl, '_blank', 'noopener,noreferrer');
  };

  const handleDownload = () => {
    if (!previewUrl) return;
    const anchor = document.createElement('a');
    anchor.href = previewUrl;
    anchor.download = displayTitle;
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  const isHtmlLike = target.kind === 'port' || fileKind === 'html';
  const isImageLike = fileKind === 'image' || fileKind === 'svg';
  const canToggleSource =
    (fileKind === 'html' || fileKind === 'svg') && Boolean(textContent);

  const iframeSrc = previewUrl
    ? `${previewUrl}${previewUrl.includes('?') ? '&' : '?'}__tb_r=${reloadSeq}`
    : '';

  const subtitle =
    target.kind === 'file'
      ? target.path
      : target.kind === 'port'
        ? `127.0.0.1:${target.port}${target.path || '/'}`
        : '聊天内联代码';

  const panelClass = [
    'artifact-preview-panel',
    mode === 'modal' ? 'is-modal' : 'is-drawer',
    expanded ? 'is-expanded' : '',
  ].filter(Boolean).join(' ');

  const panelStyle = mode === 'drawer' && !expanded ? { width: `${drawerWidth}px` } : undefined;

  const content = (
    <div className={panelClass} style={panelStyle} role="region" aria-label="内置预览">
      {mode === 'drawer' && !expanded && (
        <div
          className="artifact-preview-resizer"
          onMouseDown={handleResizePointerDown}
          title="拖拽调整预览宽度"
        />
      )}

      <div className="artifact-preview-header">
        <div className="artifact-preview-title-group">
          <span className="artifact-preview-icon" aria-hidden="true">
            {target.kind === 'port' ? (
              <Globe size={15} />
            ) : isImageLike ? (
              <ImageIcon size={15} />
            ) : (
              <FileCode2 size={15} />
            )}
          </span>
          <div className="artifact-preview-titles">
            <div className="artifact-preview-title" title={displayTitle}>{displayTitle}</div>
            <div className="artifact-preview-subtitle" title={subtitle}>{subtitle}</div>
          </div>
        </div>

        <div className="artifact-preview-actions">
          {canToggleSource && (
            <button
              type="button"
              className={`artifact-preview-btn${viewMode === 'source' ? ' active' : ''}`}
              onClick={() => setViewMode(m => (m === 'render' ? 'source' : 'render'))}
              title={viewMode === 'render' ? '查看源码' : '返回渲染预览'}
            >
              {viewMode === 'render' ? <Code2 size={14} /> : <Eye size={14} />}
              <span>{viewMode === 'render' ? '源码' : '预览'}</span>
            </button>
          )}

          {isHtmlLike && viewMode === 'render' && (
            <div className="artifact-preview-seg" role="group" aria-label="视口尺寸">
              <button
                type="button"
                className={viewport === 'desktop' ? 'active' : ''}
                onClick={() => setViewport('desktop')}
                title="桌面视口（100%）"
              >
                <Monitor size={13} />
              </button>
              <button
                type="button"
                className={viewport === 'tablet' ? 'active' : ''}
                onClick={() => setViewport('tablet')}
                title="平板视口（768px）"
              >
                <Tablet size={13} />
              </button>
              <button
                type="button"
                className={viewport === 'mobile' ? 'active' : ''}
                onClick={() => setViewport('mobile')}
                title="手机视口（375px）"
              >
                <Smartphone size={13} />
              </button>
            </div>
          )}

          {isImageLike && viewMode === 'render' && (
            <div className="artifact-preview-seg" role="group" aria-label="缩放控制">
              <button
                type="button"
                onClick={() => setZoom(z => Math.max(0.2, Number((z - 0.25).toFixed(2))))}
                title="缩小"
              >
                <ZoomOut size={13} />
              </button>
              <button
                type="button"
                className="artifact-preview-zoom-label"
                onClick={() => setZoom(1)}
                title="重置 100%"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setZoom(z => Math.min(4, Number((z + 0.25).toFixed(2))))}
                title="放大"
              >
                <ZoomIn size={13} />
              </button>
              <button
                type="button"
                className={checkerboard ? 'active' : ''}
                onClick={() => setCheckerboard(v => !v)}
                title="切换透明棋盘格底纹"
              >
                <Grid size={13} />
              </button>
            </div>
          )}

          <button
            type="button"
            className="artifact-preview-icon-btn"
            onClick={() => setReloadSeq(v => v + 1)}
            title="刷新预览"
          >
            <RefreshCw size={14} />
          </button>

          {previewUrl && isImageLike && (
            <button
              type="button"
              className="artifact-preview-icon-btn"
              onClick={handleDownload}
              title="下载文件"
            >
              <Download size={14} />
            </button>
          )}

          {previewUrl && (
            <button
              type="button"
              className="artifact-preview-icon-btn"
              onClick={handleOpenExternal}
              title="在新浏览器标签页打开"
            >
              <ExternalLink size={14} />
            </button>
          )}

          {mode === 'drawer' && (
            <button
              type="button"
              className="artifact-preview-icon-btn"
              onClick={() => setExpanded(v => !v)}
              title={expanded ? '恢复侧边分屏' : '宽屏展开'}
            >
              {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          )}

          <button
            type="button"
            className="artifact-preview-icon-btn"
            onClick={onClose}
            title="关闭预览（Esc）"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {target.kind === 'port' && (
        <form className="artifact-preview-port-bar" onSubmit={handlePortSubmit}>
          <span className="artifact-preview-port-prefix">127.0.0.1 :</span>
          <input
            type="number"
            min={1}
            max={65535}
            className="artifact-preview-port-input"
            value={portInput}
            onChange={e => setPortInput(e.target.value)}
            placeholder="5173"
            aria-label="远程端口号"
          />
          <input
            type="text"
            className="artifact-preview-path-input"
            value={portPathInput}
            onChange={e => setPortPathInput(e.target.value)}
            placeholder="/"
            aria-label="路径"
          />
          <button type="submit" className="artifact-preview-btn primary">访问</button>
        </form>
      )}

      <div className="artifact-preview-body">
        {loading && (
          <div className="artifact-preview-state">正在加载预览…</div>
        )}

        {!loading && error && (
          <div className="artifact-preview-state is-error">
            <div>{error}</div>
            <button
              type="button"
              className="artifact-preview-btn"
              onClick={() => setReloadSeq(v => v + 1)}
            >
              <RotateCcw size={13} />
              <span>重试</span>
            </button>
          </div>
        )}

        {!loading && !error && viewMode === 'source' && (
          <pre className="artifact-preview-source"><code>{textContent}</code></pre>
        )}

        {!loading && !error && viewMode === 'render' && fileKind === 'markdown' && (
          <div className="artifact-preview-markdown">
            <MarkdownPreview content={textContent} filePath={target.kind === 'file' ? target.path : ''} />
          </div>
        )}

        {!loading && !error && viewMode === 'render' && fileKind === 'image' && (
          <div
            ref={imageStageRef}
            className={`artifact-preview-image-stage${checkerboard ? ' is-checkerboard' : ''}`}
          >
            <img
              src={iframeSrc || previewUrl}
              alt={displayTitle}
              className="artifact-preview-image"
              style={{ transform: `scale(${zoom})` }}
              draggable={false}
            />
          </div>
        )}

        {!loading && !error && viewMode === 'render' && fileKind === 'svg' && (
          <div className={`artifact-preview-image-stage${checkerboard ? ' is-checkerboard' : ''}`}>
            {previewUrl ? (
              <img
                src={iframeSrc}
                alt={displayTitle}
                className="artifact-preview-image"
                style={{ transform: `scale(${zoom})` }}
                draggable={false}
              />
            ) : (
              <iframe
                ref={iframeRef}
                key={`svg-${reloadSeq}`}
                title={displayTitle}
                className="artifact-preview-svg-frame"
                sandbox=""
                srcDoc={`<!doctype html><html><body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:transparent;">${textContent}</body></html>`}
                style={{ transform: `scale(${zoom})` }}
              />
            )}
          </div>
        )}

        {!loading && !error && viewMode === 'render' && fileKind === 'pdf' && previewUrl && (
          <iframe
            ref={iframeRef}
            key={`pdf-${reloadSeq}`}
            title={displayTitle}
            className="artifact-preview-iframe"
            src={iframeSrc}
          />
        )}

        {!loading && !error && viewMode === 'render' && isHtmlLike && (
          <div className={`artifact-preview-frame-shell viewport-${viewport}`}>
            <div
              className="artifact-preview-frame-container"
              style={{ width: VIEWPORT_WIDTHS[viewport] }}
            >
              {target.kind === 'inline' || (!previewUrl && textContent) ? (
                <iframe
                  ref={iframeRef}
                  key={`srcdoc-${reloadSeq}`}
                  title={displayTitle}
                  className="artifact-preview-iframe"
                  sandbox="allow-scripts allow-forms allow-popups allow-modals"
                  srcDoc={textContent}
                />
              ) : (
                <iframe
                  ref={iframeRef}
                  key={`url-${reloadSeq}-${previewUrl}`}
                  title={displayTitle}
                  className="artifact-preview-iframe"
                  sandbox="allow-scripts allow-forms allow-popups allow-modals"
                  src={iframeSrc}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  // Portal 到 body：脱离会话面板/文件树的 overflow 与局部层叠上下文（如极光浮岛的群岛浮层），
  // 保证深色遮罩覆盖整个程序窗口（含顶栏与状态栏）。
  if (mode === 'modal' || expanded) {
    return createPortal(
      <div
        className="artifact-preview-backdrop"
        onClick={e => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {content}
      </div>,
      document.body,
    );
  }

  return content;
}
