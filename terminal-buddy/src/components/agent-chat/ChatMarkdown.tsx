import { memo, useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import hljs from '../../utils/hljs';
import MarkdownIt from 'markdown-it';
import { convertFileSrc } from '../../services/runtimeBridge/core';
import {
  isPreviewableFilePath,
  parseLocalhostUrl,
  resolveSessionFilePath,
} from '../../services/preview';

/** 聊天消息专用的轻量 Markdown 渲染：无滚动同步，仅做安全 HTML，并支持文件/图片/HTML/远程端口预览入口。 */
const escapeHtml = (value: string): string => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const markdown = new MarkdownIt({
  html: false,
  linkify: true,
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

// `.md` 是有效国家顶级域名：fuzzy link 会把 AGENTS.md 之类的文件名识别成网址并跳转。
// 只保留带协议（http://、https:// 等）的显式链接。
markdown.linkify.set({ fuzzyLink: false });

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

// 代码文件需带 :行号 或 #L行号；图片 / HTML / SVG / PDF 可直接按路径识别并一键预览。
const CODE_FILE_REF_RE = /(?:^|[\s(`'"])([A-Za-z0-9_.\-/\\]+?\.(?:ts|tsx|js|jsx|mjs|cjs|rs|kt|kts|java|py|go|css|scss|html|htm|json|toml|yaml|yml|md|sh|sql|vue|svelte|c|cpp|h|hpp))(?::(\d+)(?::(\d+))?|#L(\d+))(?=[\s)`'",.;:!?]|$)/g;
const PREVIEW_FILE_REF_RE = /(?:^|[\s(`'"])((?:[A-Za-z]:)?[A-Za-z0-9_.\-/\\]+?\.(?:html|htm|png|jpg|jpeg|gif|webp|avif|svg|pdf))(?=[\s)`'",.;:!?]|$)/gi;

/** 把正文中安全的 `path/to/file.ext:line` 与可预览文件路径转为可点击锚点（排除 URL 与 `..` 越界）。 */
function linkifyFileRefs(html: string): string {
  // 跳过 <pre>...</pre>、<img> 与已有 <a>...</a> 内部
  const parts = html.split(/(<pre[\s\S]*?<\/pre>|<a\b[\s\S]*?<\/a>|<img\b[^>]*>)/gi);
  return parts.map((part, idx) => {
    if (idx % 2 === 1) return part;
    let next = part.replace(CODE_FILE_REF_RE, (full, filePath: string, line1?: string, _col?: string, line2?: string) => {
      if (filePath.includes('..') || filePath.startsWith('http://') || filePath.startsWith('https://')) {
        return full;
      }
      const line = line1 || line2 || '';
      const prefixLen = full.indexOf(filePath);
      const prefix = prefixLen > 0 ? full.slice(0, prefixLen) : '';
      const label = full.slice(prefixLen);
      const safePath = escapeHtml(filePath);
      const safeLine = escapeHtml(line);
      return `${prefix}<a href="#" class="agent-file-link" data-file-path="${safePath}" data-file-line="${safeLine}" title="打开 ${safePath}${safeLine ? `:${safeLine}` : ''}">${escapeHtml(label)}</a>`;
    });
    // 第二轮跳过刚生成的 <a>
    const subParts = next.split(/(<a\b[\s\S]*?<\/a>)/gi);
    next = subParts.map((sub, subIdx) => {
      if (subIdx % 2 === 1) return sub;
      return sub.replace(PREVIEW_FILE_REF_RE, (full, filePath: string) => {
        if (
          filePath.includes('..')
          || filePath.startsWith('http://')
          || filePath.startsWith('https://')
          || filePath.startsWith('//')
        ) {
          return full;
        }
        const prefixLen = full.indexOf(filePath);
        const prefix = prefixLen > 0 ? full.slice(0, prefixLen) : '';
        const safePath = escapeHtml(filePath);
        return `${prefix}<a href="#" class="agent-file-link is-previewable" data-file-path="${safePath}" data-previewable="1" title="内置预览 ${safePath}">${safePath}</a>`;
      });
    }).join('');
    return next;
  }).join('');
}

/** 将 Markdown 中的本地/远程文件路径图片转为可加载的缩略图，点击可直接拉起内置预览。 */
function rewriteInlineImages(html: string, projectPath?: string): string {
  return html.replace(/<img\b([^>]*?)src="([^"]+)"([^>]*)>/gi, (full, before: string, rawSrc: string, after: string) => {
    const trimmed = rawSrc.trim();
    if (
      !trimmed
      || trimmed.startsWith('http://')
      || trimmed.startsWith('https://')
      || trimmed.startsWith('data:')
      || trimmed.startsWith('blob:')
      || trimmed.startsWith('/api/')
      || trimmed.startsWith('/__tb_remote/')
      || trimmed.includes('..')
    ) {
      return full;
    }
    const resolved = resolveSessionFilePath(trimmed, projectPath);
    if (!resolved) return full;
    const assetSrc = escapeHtml(convertFileSrc(resolved));
    const safeOrig = escapeHtml(resolved);
    return `<img${before}src="${assetSrc}" class="agent-inline-preview-img" data-preview-image-path="${safeOrig}" title="点击放大预览 ${safeOrig}"${after}>`;
  });
}

/** 为 http://localhost:PORT / 127.0.0.1:PORT 链接附加「远程预览」快捷按钮。 */
function enhanceLocalhostLinks(html: string): string {
  return html.replace(/<a\b([^>]*?)href="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/gi, (full, _before: string, href: string) => {
    const parsed = parseLocalhostUrl(href);
    if (!parsed) return full;
    const safePath = escapeHtml(parsed.path);
    return `${full}<button type="button" class="agent-port-preview-btn" data-preview-port="${parsed.port}" data-preview-path="${safePath}" title="通过远程服务代理内置预览 127.0.0.1:${parsed.port}${safePath}">内置预览</button>`;
  });
}

/** memo：流式期间只有正在增长的消息文本变化，历史消息按 text 引用直接跳过重渲染。 */
export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  streaming,
  projectPath,
  onOpenFileLink,
  onPreviewFile,
  onPreviewCode,
  onPreviewPort,
}: {
  text: string;
  streaming?: boolean;
  projectPath?: string;
  onOpenFileLink?: (filePath: string, line?: number) => void;
  onPreviewFile?: (filePath: string) => void;
  onPreviewCode?: (format: 'html' | 'svg', code: string) => void;
  onPreviewPort?: (port: number, path?: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [throttledText, setThrottledText] = useState(text);
  const lastRenderAtRef = useRef(0);
  useEffect(() => {
    if (!streaming) {
      lastRenderAtRef.current = performance.now();
      setThrottledText(text);
      return;
    }
    const elapsed = performance.now() - lastRenderAtRef.current;
    if (elapsed >= STREAM_THROTTLE_MS) {
      lastRenderAtRef.current = performance.now();
      setThrottledText(text);
      return;
    }
    const timer = window.setTimeout(() => {
      lastRenderAtRef.current = performance.now();
      setThrottledText(text);
    }, STREAM_THROTTLE_MS - elapsed);
    return () => window.clearTimeout(timer);
  }, [text, streaming]);
  const activeText = streaming ? throttledText : text;
  // 流式尾块豁免截断（审查 V-3）：正在增长的消息被截断时，贴底观看的正文
  // 会冻结、只剩字符计数在跳，等流结束再截断。
  const truncated = !expanded && !streaming && activeText.length > MARKDOWN_RENDER_LIMIT;
  const source = truncated ? truncateForRender(activeText) : activeText;
  const html = useMemo(() => {
    let clean = DOMPurify.sanitize(markdown.render(source), {
      ADD_ATTR: ['data-preview-format'],
    })
      // 聊天里的外链不在当前页面跳走（Tauri WebView 里尤其危险）：统一新窗口打开。
      .replace(/<a href=/g, '<a target="_blank" rel="noopener noreferrer" href=');
    clean = rewriteInlineImages(clean, projectPath);
    if (onPreviewPort) {
      clean = enhanceLocalhostLinks(clean);
    }
    if (onOpenFileLink || onPreviewFile) {
      clean = linkifyFileRefs(clean);
    }
    return clean;
  }, [source, projectPath, onOpenFileLink, onPreviewFile, onPreviewPort]);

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

    const anchor = el.closest<HTMLAnchorElement>('a.agent-file-link');
    if (!anchor) return;
    event.preventDefault();
    const filePath = anchor.dataset.filePath;
    const lineRaw = anchor.dataset.fileLine;
    if (!filePath) return;
    if (onPreviewFile && (anchor.dataset.previewable === '1' || (!lineRaw && isPreviewableFilePath(filePath)))) {
      onPreviewFile(filePath);
      return;
    }
    if (onOpenFileLink) {
      onOpenFileLink(filePath, lineRaw ? Number(lineRaw) : undefined);
    }
  };

  return (
    <>
      <div
        className="agent-chat-markdown"
        onClick={handleMarkdownClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {truncated && (
        <button type="button" className="agent-btn small agent-expand-full" onClick={() => setExpanded(true)}>
          展开全部（{text.length} 字符）
        </button>
      )}
    </>
  );
});
