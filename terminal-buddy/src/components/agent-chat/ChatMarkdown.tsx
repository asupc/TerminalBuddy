import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, ExternalLink, Eye, FileCode2, FolderOpen, Globe } from 'lucide-react';
import DOMPurify from 'dompurify';
import hljs from '../../utils/hljs';
import MarkdownIt from 'markdown-it';
import { convertFileSrc } from '../../services/remoteWorkspace/core';
import {
  getFileBaseName,
  isPreviewableFilePath,
  parseLocalhostUrl,
  resolveSessionFilePath,
} from '../../services/preview';
import { openInExplorer, openPath, openUrl } from '../../services/tauri';
import { isBinaryFile } from '../../utils/fileExtensions';
import { supportsSystemExplorerOpen } from '../../services/platform';
import { AppContextMenu, AppContextMenuItem, AppContextMenuSeparator } from '../shared/context-menu';
import { useAppStore } from '../../stores/appStore';
import {
  buildFileLinkTooltip,
  enhanceChatMarkdownLinks,
  escapeHtml,
  isMacPlatform,
  parseMarkdownLocalHref,
} from './chatMarkdownLinks';
import { resolveChatFileTarget, type ResolvedChatTarget } from './chatFileOpen';

/** 聊天消息专用的轻量 Markdown 渲染：无滚动同步，仅做安全 HTML，并支持文件路径高亮/右键菜单、URL Ctrl+左键打开、图片/HTML/远程端口预览入口。 */
const markdown = new MarkdownIt({
  html: false,
  linkify: false,
  breaks: true,
  highlight(code: string, language: string): string {
    const langLabel = language.trim().toLowerCase();
    let highlighted = escapeHtml(code);
    if (langLabel && hljs.getLanguage(langLabel)) {
      try {
        highlighted = hljs.highlight(code, { language: langLabel, ignoreIllegals: true }).value;
      } catch {
        // 高亮失败时退回纯文本块。
      }
    }
    const previewFormat = langLabel === 'html' || langLabel === 'htm'
      ? 'html'
      : langLabel === 'svg'
        ? 'svg'
        : '';
    const previewBtn = previewFormat
      ? `<button type="button" class="agent-code-preview" data-preview-format="${previewFormat}">预览</button>`
      : '';
    const header = `<div class="agent-code-head"><span class="agent-code-lang">${escapeHtml(langLabel || 'code')}</span><div class="agent-code-head-actions">${previewBtn}<button type="button" class="agent-code-copy">复制</button></div></div>`;
    return `<div class="agent-code-block">${header}<pre class="hljs"><code>${highlighted}</code></pre></div>`;
  },
});

// markdown-it 默认在 highlight 返回非 `<pre>` 开头的字符串时会再套一层 `<pre><code>`，
// 重写 fence 渲染器直接输出 highlight 结果，避免嵌套双重 `<pre>`。
markdown.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const info = token.info ? markdown.utils.unescapeAll(token.info).trim() : '';
  const langName = info ? info.split(/\s+/g)[0] : '';
  return markdown.options.highlight?.(token.content, langName, '') ?? `<pre class="hljs"><code>${escapeHtml(token.content)}</code></pre>`;
};

function safeConvertFileSrc(path: string): string {
  try {
    return convertFileSrc(path);
  } catch {
    return '';
  }
}

function unescapeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

// 允许解析 Markdown 中的 `[name](file:///...)` 本地文件链接（仍拦截 javascript:/vbscript:/data:）。
const defaultValidateLink = markdown.validateLink.bind(markdown);
markdown.validateLink = (url: string): boolean => {
  if (/^file:\/\//i.test(url.trim())) return true;
  return defaultValidateLink(url);
};

// 将 Markdown 中的 `![alt](file:///...)` 在消毒前转为可被 rewriteInlineImages 安全解析的本地路径，避免 DOMPurify 剥离 file: src。
const defaultImageRender = markdown.renderer.rules.image
  ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

markdown.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const rawSrc = token.attrGet('src') ?? '';
  if (/^file:\/\//i.test(rawSrc.trim())) {
    const parsed = parseMarkdownLocalHref(rawSrc);
    if (parsed?.filePath) {
      token.attrSet('src', parsed.filePath);
    }
  }
  return defaultImageRender(tokens, idx, options, env, self);
};

// 将 Markdown 的 `file:///` 链接在消毒前转为安全的 `agent-file-link` 锚点，避免 DOMPurify 丢弃 file: 协议。
const defaultLinkOpenRender = markdown.renderer.rules.link_open
  ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

markdown.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const rawHref = token.attrGet('href') ?? '';
  // 支持 file:///、相对路径（src/a.ts）、盘符绝对路径等本地文件链接，统一走点击时的真实路径解析与存在性校验。
  const parsed = parseMarkdownLocalHref(rawHref);
  if (parsed) {
    const previewable = !parsed.line && isPreviewableFilePath(parsed.filePath);
    token.attrSet('href', '#');
    token.attrJoin('class', previewable ? 'agent-file-link is-previewable' : 'agent-file-link');
    token.attrSet('data-file-path', parsed.filePath);
    token.attrSet('data-file-line', parsed.line ?? '');
    if (parsed.endLine) {
      token.attrSet('data-file-end-line', parsed.endLine);
    }
    if (previewable) {
      token.attrSet('data-previewable', '1');
    }
    token.attrSet('title', buildFileLinkTooltip(parsed.filePath, parsed.line, parsed.endLine));
  }
  return defaultLinkOpenRender(tokens, idx, options, env, self);
};

// 纯文本 URL 统一交给 enhanceChatMarkdownLinks 识别，避免 linkify-it 吞掉中文标点（如 `）`、`。`）或漏掉紧贴中文的网址。

/** 单条消息正文的渲染上限：超长回复（巨型代码块/日志）整段渲染会带来海量 DOM 节点。 */
const MARKDOWN_RENDER_LIMIT = 24000;

/** 截断点回退到最近的空行（审查 V-12）：直接按字符数硬切可能切在代码围栏、
 * 表格或列表中间，渲染出残破的尾部；回退到段落边界可避免绝大多数残破。
 * 若截断后围栏仍未闭合（``` 计数为奇数），补一个闭合围栏保证渲染完整。 */
function truncateForRender(text: string): string {
  let cut = text.slice(0, MARKDOWN_RENDER_LIMIT);
  const lastBlank = cut.lastIndexOf('\n\n');
  if (lastBlank > MARKDOWN_RENDER_LIMIT / 2) {
    cut = cut.slice(0, lastBlank);
  }
  const fenceCount = (cut.match(/^```/gm) ?? []).length;
  if (fenceCount % 2 === 1) {
    cut += '\n```\n';
  }
  return cut;
}

/** 流式文本渲染节流间隔（ms）：避免每个 token chunk 都触发 O(L²) 全量 Markdown 解析与消毒。 */
const STREAM_THROTTLE_MS = 80;

/** 将 Markdown 中的本地/远程文件路径图片转为可加载的缩略图，点击可直接拉起内置预览。 */
function rewriteInlineImages(html: string, baseDir?: string): string {
  return html.replace(/<img\b([^>]*?)src="([^"]+)"([^>]*)>/gi, (full, before: string, rawSrc: string, after: string) => {
    const trimmed = unescapeHtmlEntities(rawSrc).trim();
    if (
      !trimmed
      || trimmed.startsWith('http://')
      || trimmed.startsWith('https://')
      || trimmed.startsWith('data:')
      || trimmed.startsWith('blob:')
      || trimmed.startsWith('/api/')
      || trimmed.startsWith('/__tb_remote/')
      || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)
    ) {
      return full;
    }
    const resolved = resolveSessionFilePath(trimmed, baseDir);
    if (!resolved) return full;
    const rawAsset = safeConvertFileSrc(resolved);
    if (!rawAsset) return full;
    const assetSrc = escapeHtml(rawAsset);
    const safeOrig = escapeHtml(resolved);
    const hasTitle = /\btitle\s*=/i.test(`${before} ${after}`);
    const titleAttr = hasTitle ? '' : ` title="点击放大预览 ${safeOrig}"`;
    return `<img${before}src="${assetSrc}" class="agent-inline-preview-img" data-preview-image-path="${safeOrig}"${titleAttr}${after}>`;
  });
}

/** 为 http://localhost:PORT / 127.0.0.1:PORT 链接附加「远程预览」快捷按钮。 */
function enhanceLocalhostLinks(html: string): string {
  return html.replace(/<a\b([^>]*?)href="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/gi, (full, _before: string, href: string) => {
    const parsed = parseLocalhostUrl(unescapeHtmlEntities(href));
    if (!parsed) return full;
    const safePath = escapeHtml(parsed.path);
    return `${full}<button type="button" class="agent-port-preview-btn" data-preview-port="${parsed.port}" data-preview-path="${safePath}" title="通过远程服务代理内置预览 127.0.0.1:${parsed.port}${safePath}">内置预览</button>`;
  });
}

type LinkContextMenuState =
  | {
    kind: 'file';
    x: number;
    y: number;
    rawPath: string;
    fullPath: string;
    name: string;
    line?: string;
    canPreview: boolean;
  }
  | {
    kind: 'url';
    x: number;
    y: number;
    url: string;
  };

async function copyTextWithToast(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    useAppStore.getState().showToast(`已复制${label}`, 'success');
  } catch (err) {
    useAppStore.getState().showToast(`复制${label}失败：${String(err)}`, 'error');
  }
}

/** memo：流式期间只有正在增长的消息文本变化，历史消息按 text 引用直接跳过重渲染。 */
export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  streaming,
  projectPath,
  workDir,
  onOpenFileLink,
  onPreviewFile,
  onPreviewCode,
  onPreviewPort,
}: {
  text: string;
  streaming?: boolean;
  projectPath?: string;
  /** 会话实际工作目录（如 worktree 路径），解析相对路径时优先于 projectPath。 */
  workDir?: string;
  onOpenFileLink?: (filePath: string, line?: number) => void;
  onPreviewFile?: (filePath: string) => void;
  onPreviewCode?: (format: 'html' | 'svg', code: string) => void;
  onPreviewPort?: (port: number, path?: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [throttledText, setThrottledText] = useState(text);
  const [ctxMenu, setCtxMenu] = useState<LinkContextMenuState | null>(null);
  const lastRenderAtRef = useRef(0);

  useEffect(() => {
    if (!streaming) {
      lastRenderAtRef.current = performance.now();
      setThrottledText(text);
      return;
    }
    // 随流式正文增长自适应放宽节流间隔，避免长回复每 80ms 阻塞主线程。
    const throttleMs = text.length > 24_000 ? 320 : text.length > 8_000 ? 180 : STREAM_THROTTLE_MS;
    const elapsed = performance.now() - lastRenderAtRef.current;
    if (elapsed >= throttleMs) {
      lastRenderAtRef.current = performance.now();
      setThrottledText(text);
      return;
    }
    const timer = window.setTimeout(() => {
      lastRenderAtRef.current = performance.now();
      setThrottledText(text);
    }, throttleMs - elapsed);
    return () => window.clearTimeout(timer);
  }, [text, streaming]);

  const activeText = streaming ? throttledText : text;
  // 流式尾块豁免截断（审查 V-3）：正在增长的消息被截断时，贴底观看的正文
  // 会冻结、只剩字符计数在跳，等流结束再截断。
  const truncated = !expanded && !streaming && activeText.length > MARKDOWN_RENDER_LIMIT;
  const source = truncated ? truncateForRender(activeText) : activeText;
  const prefixCacheRef = useRef<{ prefix: string; html: string; envKey: string } | null>(null);
  const html = useMemo(() => {
    const renderSegment = (segment: string) => {
      let clean = DOMPurify.sanitize(markdown.render(segment), {
        ADD_ATTR: [
          'data-preview-format',
          'data-file-path',
          'data-file-line',
          'data-file-end-line',
          'data-previewable',
          'data-external-url',
        ],
      });
      clean = rewriteInlineImages(clean, workDir || projectPath);
      clean = enhanceChatMarkdownLinks(clean);
      if (onPreviewPort) {
        clean = enhanceLocalhostLinks(clean);
      }
      return clean;
    };
    if (!streaming || source.length < 2048) {
      prefixCacheRef.current = null;
      return renderSegment(source);
    }
    // 若包含引用式链接定义（如文末 `[ref]: https://...`），整段渲染以保持跨块链接解析正确。
    if (/^[ ]{0,3}\[[^\]]+\]:/m.test(source)) {
      prefixCacheRef.current = null;
      return renderSegment(source);
    }
    // 流式长正文按 CommonMark 规则追踪围栏代码块，并仅在非列表/非引用/非缩进续行的顶层空行处切分前缀缓存。
    const envKey = `${workDir ?? ''}|${projectPath ?? ''}|${onPreviewPort ? 1 : 0}`;
    let fence: { marker: '`' | '~'; len: number } | null = null;
    let splitAt = -1;
    let pos = 0;
    const isContinuationOrCompoundStart = (offset: number): boolean => {
      let cur = offset;
      while (cur < source.length) {
        const nextNl = source.indexOf('\n', cur);
        const end = nextNl === -1 ? source.length : nextNl;
        const line = source.slice(cur, end);
        if (line.trim().length > 0) {
          // 列表项、引用块或缩进续行均可能依赖前段上下文（如连续有序列表编号），不在此空行切分。
          return /^(?: {0,3}(?:[-+*]|\d{1,9}[.)])\s| {0,3}>| {2,}\S|\t)/.test(line);
        }
        if (nextNl === -1) break;
        cur = nextNl + 1;
      }
      return false;
    };
    while (pos < source.length) {
      const nl = source.indexOf('\n', pos);
      const lineEnd = nl === -1 ? source.length : nl;
      const line = source.slice(pos, lineEnd);
      if (fence) {
        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (closeMatch && closeMatch[1][0] === fence.marker && closeMatch[1].length >= fence.len) {
          fence = null;
        }
      } else {
        const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (openMatch) {
          const marker = openMatch[1][0] as '`' | '~';
          // CommonMark 规定反引号围栏的 info string 不能包含反引号。
          if (marker === '~' || !openMatch[2].includes('`')) {
            fence = { marker, len: openMatch[1].length };
          }
        } else if (line.trim().length === 0 && nl !== -1 && !isContinuationOrCompoundStart(nl + 1)) {
          splitAt = nl + 1;
        }
      }
      if (nl === -1) break;
      pos = nl + 1;
    }
    if (splitAt > 0 && splitAt < source.length) {
      const prefix = source.slice(0, splitAt);
      const tail = source.slice(splitAt);
      const cached = prefixCacheRef.current;
      let prefixHtml: string;
      if (cached && cached.envKey === envKey && cached.prefix === prefix) {
        prefixHtml = cached.html;
      } else if (cached && cached.envKey === envKey && prefix.startsWith(cached.prefix)) {
        prefixHtml = cached.html + renderSegment(prefix.slice(cached.prefix.length));
        prefixCacheRef.current = { prefix, html: prefixHtml, envKey };
      } else {
        prefixHtml = renderSegment(prefix);
        prefixCacheRef.current = { prefix, html: prefixHtml, envKey };
      }
      return prefixHtml + renderSegment(tail);
    }
    prefixCacheRef.current = null;
    return renderSegment(source);
  }, [source, streaming, workDir, projectPath, onPreviewPort]);

  const openExternalUrl = (url: string) => {
    void openUrl(url).catch(err => {
      useAppStore.getState().showToast(`打开网址失败：${String(err)}`, 'error');
    });
  };

  const openBuiltInEditor = (fullPath: string) => {
    useAppStore.getState().openEditorSession(fullPath);
  };

  const openSystemPath = (fullPath: string) => {
    void openPath(fullPath).catch(err => {
      useAppStore.getState().showToast(`打开文件失败：${String(err)}`, 'error');
    });
  };

  const resolveBases = useMemo(
    () => [workDir, projectPath].filter((v): v is string => Boolean(v && v.trim())),
    [workDir, projectPath],
  );

  const resolveOrToast = async (rawPath: string): Promise<ResolvedChatTarget | null> => {
    const resolved = await resolveChatFileTarget(rawPath, resolveBases);
    if (!resolved) {
      useAppStore.getState().showToast(`未找到该文件，无法打开：${rawPath}`, 'error');
      return null;
    }
    return resolved;
  };

  type FileOpenMode = 'default' | 'editor' | 'preview' | 'system' | 'reveal';
  const openResolvedFile = (rawPath: string, lineRaw: string | undefined, mode: FileOpenMode) => {
    void resolveOrToast(rawPath).then(target => {
      if (!target) return;
      const { path: fullPath, isDir } = target;
      if (isDir) {
        // 目录绝不交给文本编辑器或预览器：在资源管理器/系统中打开所在文件夹
        if (mode === 'reveal') revealInExplorer(fullPath);
        else openSystemPath(fullPath);
        return;
      }
      const line = lineRaw ? Number(lineRaw) : undefined;
      const binary = isBinaryFile(fullPath);
      if (mode === 'reveal') {
        revealInExplorer(fullPath);
      } else if (mode === 'system') {
        openSystemPath(fullPath);
      } else if (mode === 'editor') {
        if (line && onOpenFileLink) onOpenFileLink(fullPath, line);
        else openBuiltInEditor(fullPath);
      } else if (mode === 'preview') {
        if (onPreviewFile) onPreviewFile(fullPath);
        else openSystemPath(fullPath);
      } else if (!binary) {
        // 文本类文件优先用内置文本编辑器打开（已确认磁盘上存在且为文件）
        if (onOpenFileLink) onOpenFileLink(fullPath, line);
        else openBuiltInEditor(fullPath);
      } else if (onPreviewFile && (!lineRaw && isPreviewableFilePath(rawPath))) {
        onPreviewFile(fullPath);
      } else if (onOpenFileLink) {
        onOpenFileLink(fullPath, line);
      } else {
        openSystemPath(fullPath);
      }
    });
  };

  const revealInExplorer = (fullPath: string) => {
    void openInExplorer(fullPath).catch(err => {
      useAppStore.getState().showToast(`在文件管理器中查看失败：${String(err)}`, 'error');
    });
  };

  const handleMarkdownClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const el = event.target as HTMLElement | null;
    if (!el) return;

    const copyBtn = el.closest<HTMLButtonElement>('.agent-code-copy');
    if (copyBtn) {
      const code = copyBtn.closest('.agent-code-block')?.querySelector('pre code')?.textContent ?? '';
      if (!code) return;
      void navigator.clipboard?.writeText(code).then(() => {
        copyBtn.textContent = '已复制';
        copyBtn.classList.add('copied');
        window.setTimeout(() => {
          if (!copyBtn.isConnected) return;
          copyBtn.textContent = '复制';
          copyBtn.classList.remove('copied');
        }, 1500);
      }).catch(() => {});
      return;
    }

    const previewCodeBtn = el.closest<HTMLButtonElement>('.agent-code-preview');
    if (previewCodeBtn && onPreviewCode) {
      const code = previewCodeBtn.closest('.agent-code-block')?.querySelector('pre code')?.textContent ?? '';
      const fmt = previewCodeBtn.dataset.previewFormat === 'svg' ? 'svg' : 'html';
      if (code.trim()) {
        onPreviewCode(fmt, code);
      }
      return;
    }

    const portBtn = el.closest<HTMLButtonElement>('.agent-port-preview-btn');
    if (portBtn && onPreviewPort) {
      event.preventDefault();
      const port = Number(portBtn.dataset.previewPort);
      const path = portBtn.dataset.previewPath || '/';
      if (Number.isInteger(port) && port > 0) {
        onPreviewPort(port, path);
      }
      return;
    }

    const previewImg = el.closest<HTMLImageElement>('img.agent-inline-preview-img');
    if (previewImg && onPreviewFile) {
      const imgPath = previewImg.dataset.previewImagePath;
      if (imgPath) {
        event.preventDefault();
        onPreviewFile(imgPath);
        return;
      }
    }

    const urlAnchor = el.closest<HTMLAnchorElement>('a.agent-url-link');
    if (urlAnchor) {
      event.preventDefault();
      const url = urlAnchor.dataset.externalUrl || urlAnchor.getAttribute('href') || '';
      if (!url) return;
      if (event.ctrlKey || event.metaKey) {
        openExternalUrl(url);
        return;
      }
      if (!window.getSelection()?.toString()) {
        const mod = isMacPlatform() ? '⌘' : 'Ctrl';
        useAppStore.getState().showToast(`按住 ${mod} + 鼠标左键打开网址`, 'info');
      }
      return;
    }

    const anchor = el.closest<HTMLAnchorElement>('a.agent-file-link');
    if (anchor) {
      event.preventDefault();
      if (window.getSelection()?.toString()) return;
      const filePath = anchor.dataset.filePath;
      if (!filePath) return;
      openResolvedFile(filePath, anchor.dataset.fileLine, 'default');
      return;
    }
    // 其他未链接化的本地 <a> 禁止默认跳转，避免 WebView / 浏览器跳转到不存在的地址
    if (el.closest<HTMLAnchorElement>('a')) {
      event.preventDefault();
    }
  };

  const handleMarkdownContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const el = event.target as HTMLElement | null;
    if (!el) return;

    const fileAnchor = el.closest<HTMLAnchorElement>('a.agent-file-link');
    if (fileAnchor) {
      const rawPath = fileAnchor.dataset.filePath;
      if (!rawPath) return;
      event.preventDefault();
      event.stopPropagation();
      const fullPath = resolveSessionFilePath(rawPath, workDir || projectPath) || rawPath;
      const name = getFileBaseName(fullPath);
      const canPreview = Boolean(onPreviewFile && isPreviewableFilePath(fullPath));
      setCtxMenu({
        kind: 'file',
        x: event.clientX,
        y: event.clientY,
        rawPath,
        fullPath,
        name,
        line: fileAnchor.dataset.fileLine || undefined,
        canPreview,
      });
      return;
    }

    const urlAnchor = el.closest<HTMLAnchorElement>('a.agent-url-link');
    if (urlAnchor) {
      const url = urlAnchor.dataset.externalUrl || urlAnchor.getAttribute('href') || '';
      if (!url) return;
      event.preventDefault();
      event.stopPropagation();
      setCtxMenu({
        kind: 'url',
        x: event.clientX,
        y: event.clientY,
        url,
      });
    }
  };

  return (
    <>
      <div
        className="agent-chat-markdown"
        onClick={handleMarkdownClick}
        onContextMenu={handleMarkdownContextMenu}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {truncated && (
        <button type="button" className="agent-btn small agent-expand-full" onClick={() => setExpanded(true)}>
          展开全部（{text.length} 字符）
        </button>
      )}
      {ctxMenu && (
        <AppContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)} minWidth={200} ariaLabel="链接菜单">
          {ctxMenu.kind === 'file' ? (
            <>
              {!isBinaryFile(ctxMenu.fullPath) && (
                <AppContextMenuItem icon={<FileCode2 size={14} strokeWidth={1.6} />} onClick={() => openResolvedFile(ctxMenu.rawPath, ctxMenu.line, 'editor')}>
                  内置编辑器打开
                </AppContextMenuItem>
              )}
              {ctxMenu.canPreview && (
                <AppContextMenuItem icon={<Eye size={14} strokeWidth={1.6} />} onClick={() => openResolvedFile(ctxMenu.rawPath, undefined, 'preview')}>
                  内置预览
                </AppContextMenuItem>
              )}
              <AppContextMenuItem icon={<ExternalLink size={14} strokeWidth={1.6} />} onClick={() => openResolvedFile(ctxMenu.rawPath, undefined, 'system')}>
                系统默认程序打开
              </AppContextMenuItem>
              {supportsSystemExplorerOpen() && (
                <AppContextMenuItem icon={<FolderOpen size={14} strokeWidth={1.6} />} onClick={() => openResolvedFile(ctxMenu.rawPath, undefined, 'reveal')}>
                  在资源管理器中显示
                </AppContextMenuItem>
              )}
              <AppContextMenuSeparator />
              {ctxMenu.name && ctxMenu.name !== ctxMenu.fullPath ? (
                <AppContextMenuItem
                  icon={<Copy size={14} strokeWidth={1.6} />}
                  submenu={(
                    <>
                      <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => void copyTextWithToast(ctxMenu.fullPath, '路径')}>完整路径</AppContextMenuItem>
                      <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => void copyTextWithToast(ctxMenu.name, '文件名')}>文件名</AppContextMenuItem>
                    </>
                  )}
                >
                  复制
                </AppContextMenuItem>
              ) : (
                <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => void copyTextWithToast(ctxMenu.fullPath, '路径')}>
                  复制路径
                </AppContextMenuItem>
              )}
            </>
          ) : (
            <>
              <AppContextMenuItem icon={<Globe size={14} strokeWidth={1.6} />} onClick={() => openExternalUrl(ctxMenu.url)}>
                在默认浏览器中打开
              </AppContextMenuItem>
              <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => void copyTextWithToast(ctxMenu.url, '链接地址')}>
                复制链接地址
              </AppContextMenuItem>
            </>
          )}
        </AppContextMenu>
      )}
    </>
  );
});
