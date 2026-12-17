import { memo, useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import hljs from '../../utils/hljs';
import MarkdownIt from 'markdown-it';

/** 聊天消息专用的轻量 Markdown 渲染：无文件路径、无滚动同步，仅做安全 HTML。 */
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
    const header = `<div class="agent-code-head"><span class="agent-code-lang">${escapeHtml(langLabel || 'code')}</span><button type="button" class="agent-code-copy">复制</button></div>`;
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

const FILE_REF_RE = /(?:^|[\s(`'"])([A-Za-z0-9_.\-/\]+?\.(?:ts|tsx|js|jsx|mjs|cjs|rs|kt|kts|java|py|go|css|scss|html|json|toml|yaml|yml|md|sh|sql|vue|svelte|c|cpp|h|hpp))(?::(\d+)(?::(\d+))?|#L(\d+))(?=[\s)`'",.;:!?]|$)/g;

/** 把正文中安全的 `path/to/file.ext:line` 转为可点击的文件跳转锚点（排除 URL 与 `..` 越界）。 */
function linkifyFileRefs(html: string): string {
  // 跳过 <pre>...</pre> 与已有 <a>...</a> 内部
  const parts = html.split(/(<pre[\s\S]*?<\/pre>|<a[\s\S]*?<\/a>)/gi);
  return parts.map((part, idx) => {
    if (idx % 2 === 1) return part;
    return part.replace(FILE_REF_RE, (full, filePath: string, line1?: string, _col?: string, line2?: string) => {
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
  }).join('');
}

/** memo：流式期间只有正在增长的消息文本变化，历史消息按 text 引用直接跳过重渲染。 */
export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  streaming,
  onOpenFileLink,
}: {
  text: string;
  streaming?: boolean;
  onOpenFileLink?: (filePath: string, line?: number) => void;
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
    const clean = DOMPurify.sanitize(markdown.render(source))
      // 聊天里的外链不在当前页面跳走（Tauri WebView 里尤其危险）：统一新窗口打开。
      .replace(/<a href=/g, '<a target="_blank" rel="noopener noreferrer" href=');
    return onOpenFileLink ? linkifyFileRefs(clean) : clean;
  }, [source, onOpenFileLink]);
  const handleMarkdownClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('.agent-code-copy');
    if (target) {
      const code = target.closest('.agent-code-block')?.querySelector('pre code')?.textContent ?? '';
      if (!code) return;
      void navigator.clipboard?.writeText(code).then(() => {
        target.textContent = '已复制';
        target.classList.add('copied');
        window.setTimeout(() => {
          target.textContent = '复制';
          target.classList.remove('copied');
        }, 1500);
      }).catch(() => {});
      return;
    }
    if (!onOpenFileLink) return;
    const anchor = (event.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a.agent-file-link');
    if (!anchor) return;
    event.preventDefault();
    const filePath = anchor.dataset.filePath;
    const lineRaw = anchor.dataset.fileLine;
    if (filePath) {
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
