import { isPreviewableFilePath } from '../../services/preview';

export const escapeHtml = (value: string): string => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const unescapeHtmlEntities = (value: string): string => value
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'");

export const isMacPlatform = (): boolean =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

export const getUrlOpenHint = (url: string): string => {
  const mod = isMacPlatform() ? '⌘' : 'Ctrl';
  return `${mod}+左键打开网址：${url}`;
};

export interface ParsedFileRef {
  filePath: string;
  line?: string;
  endLine?: string;
}

/** 解析 `file:///...` URI，兼容 Windows 盘符、UNC 路径、URL 编码字符以及 `#L704-L725` / `:42` 行号后缀。 */
export function parseFileUri(rawHref: string): ParsedFileRef | null {
  const trimmed = rawHref.trim();
  if (!/^file:\/\//i.test(trimmed)) return null;
  let rest = trimmed.slice('file://'.length);
  let hash = '';
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    hash = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
  }
  const queryIdx = rest.indexOf('?');
  if (queryIdx >= 0) {
    rest = rest.slice(0, queryIdx);
  }
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // 编码不规范时保留原串。
  }
  if (rest.toLowerCase().startsWith('localhost/')) {
    rest = rest.slice('localhost'.length);
  }
  let filePath = rest;
  if (/^\/[A-Za-z]:[\\/]/.test(filePath)) {
    filePath = filePath.slice(1);
  } else if (!filePath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(filePath)) {
    filePath = `//${filePath}`;
  }
  filePath = filePath.replace(/\\/g, '/');
  if (!filePath || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(filePath)) return null;

  let line: string | undefined;
  let endLine: string | undefined;
  const lineMatch = hash.match(/^L(\d+)(?:-L?(\d+))?$/i);
  if (lineMatch) {
    line = lineMatch[1];
    endLine = lineMatch[2];
  } else {
    const colonMatch = filePath.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch) {
      line = colonMatch[1];
      filePath = filePath.slice(0, filePath.length - colonMatch[0].length);
    }
  }
  return { filePath, line, endLine };
}

/** 从普通文件路径末尾提取可选的 `:line[:col]` 或 `#Lline[-Lend]` 定位信息。 */
function splitPathAndLine(raw: string): ParsedFileRef {
  const hashMatch = raw.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    return {
      filePath: raw.slice(0, raw.length - hashMatch[0].length),
      line: hashMatch[1],
      endLine: hashMatch[2],
    };
  }
  // 避免把 Windows 盘符 `D:` 当成行号
  const colonMatch = raw.match(/^(.+?):(\d+)(?::\d+)?$/);
  if (colonMatch && !/^[A-Za-z]$/.test(colonMatch[1])) {
    return {
      filePath: colonMatch[1],
      line: colonMatch[2],
    };
  }
  return { filePath: raw };
}

export function buildFileLinkTooltip(filePath: string, line?: string, endLine?: string): string {
  const lineSuffix = line ? (endLine ? `#L${line}-L${endLine}` : `:${line}`) : '';
  return `${filePath}${lineSuffix}（左键打开，右键更多操作）`;
}

export function renderFileAnchorHtml(labelHtml: string, parsed: ParsedFileRef): string {
  const previewable = !parsed.line && isPreviewableFilePath(parsed.filePath);
  const safePath = escapeHtml(parsed.filePath);
  const safeLine = escapeHtml(parsed.line ?? '');
  const safeEndLine = escapeHtml(parsed.endLine ?? '');
  const title = escapeHtml(buildFileLinkTooltip(parsed.filePath, parsed.line, parsed.endLine));
  const cls = previewable ? 'agent-file-link is-previewable' : 'agent-file-link';
  const previewAttr = previewable ? ' data-previewable="1"' : '';
  const endLineAttr = safeEndLine ? ` data-file-end-line="${safeEndLine}"` : '';
  return `<a href="#" class="${cls}" data-file-path="${safePath}" data-file-line="${safeLine}"${endLineAttr}${previewAttr} title="${title}">${labelHtml}</a>`;
}

export function renderUrlAnchorHtml(labelHtml: string, rawUrl: string): string {
  const safeUrl = escapeHtml(rawUrl);
  const safeTitle = escapeHtml(getUrlOpenHint(rawUrl));
  return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="agent-url-link" data-external-url="${safeUrl}" title="${safeTitle}">${labelHtml}</a>`;
}

const KNOWN_FILE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|rs|kt|kts|java|py|go|rb|php|cs|swift|c|cc|cpp|cxx|h|hh|hpp|css|scss|less|html|htm|xml|json|jsonc|jsonl|toml|yaml|yml|ini|cfg|conf|env|md|markdown|txt|log|csv|sql|sh|bash|zsh|ps1|psm1|bat|cmd|vue|svelte|astro|exe|dll|so|dylib|msi|dmg|pkg|deb|rpm|appimage|zip|tar|gz|tgz|7z|rar|bz2|xz|pdf|png|jpg|jpeg|gif|webp|avif|bmp|ico|svg|lnk|lock|cmake|gradle|mk)$/i;
const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[\\/]|$)/i;
const DATE_LIKE_RE = /^\d{2,4}\/\d{1,2}\/\d{1,2}$/;

// 常见无扩展名文件名（含常见点配置文件，其余无扩展名路径按目录处理，避免 D:\terminal-buddy 等文件夹被当成文件）
const KNOWN_EXTENSIONLESS_FILE_RE = /^(?:dockerfile|makefile|gemfile|rakefile|procfile|license|readme|\.gitignore|\.gitattributes|\.dockerignore|\.editorconfig|\.npmrc|\.env(?:\.[a-z0-9_-]+)?|\.eslintrc(?:\.[a-z]+)?|\.prettierrc(?:\.[a-z]+)?|\.babelrc|\.nvmrc|\.browserslistrc)$/i;

function hasPlausibleFileName(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (KNOWN_EXTENSIONLESS_FILE_RE.test(base)) return true;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1;
}

// 常见命令行可执行程序名（用于区分 `node scripts/a.mjs` 这类命令与真实带空格文件路径）
const COMMAND_NAME_RE = /^(?:node|npm|npx|pnpm|yarn|bun|deno|python[0-9.]*|pip[0-9.]*|uv|cargo|rustc|go|git|gh|docker(?:-compose)?|kubectl|helm|cd|ls|dir|cat|type|echo|rm|cp|mv|mkdir|rmdir|touch|grep|rg|find|sed|awk|bash|sh|zsh|fish|powershell|pwsh|cmd|curl|wget|ssh|scp|sftp|chmod|chown|ps|kill|export|source|make|cmake|mvn|java|javac|dotnet|gradlew|gradlew\.bat|tauri|vite|vitest|jest|eslint|prettier|tsc|claude|codex|antigravity|adb|flutter|dart)(?:\.exe|\.cmd|\.ps1)?$/i;

/** 识别「程序名 + 参数」形式的命令行（如 `node scripts/test.mjs`），避免整串被当成文件路径链接化。 */
function looksLikeCommandLine(value: string): boolean {
  const trimmed = value.trim();
  if (!/\s/.test(trimmed)) return false;
  const tokens = trimmed.split(/\s+/);
  const firstToken = tokens[0].replace(/^["']|["']$/g, '');
  const firstName = firstToken.replace(/\\/g, '/').split('/').pop() || '';
  if (COMMAND_NAME_RE.test(firstToken) || COMMAND_NAME_RE.test(firstName)) return true;
  // 首段不是路径（不含分隔符/盘符）且后续带 -x / --xxx 选项，也按命令行处理
  if (!/[\\/:]/.test(firstToken) && tokens.slice(1).some(tok => /^-{1,2}[A-Za-z]/.test(tok))) {
    return true;
  }
  return false;
}

const TRAILING_PUNCT_RE = /[.,;:!?)\]'"`]+$/;
const BOUNDARY_CHARS = '([{\'"`（【「《：，；、';

/** 校验纯文本候选路径，过滤目录、越界、UUID、日期、占位符及常见误判。 */
function isValidPlainPathCandidate(raw: string, allowSpaces = false): boolean {
  // 以分隔符结尾或最后一段无文件扩展名（且无行号定位）的路径视为目录，不识别成文件链接
  if (/[\\/]$/.test(raw.trim())) return false;
  const { filePath, line } = splitPathAndLine(raw);
  if (!filePath || filePath.length < 3 || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(filePath)) return false;
  if (/^https?:\/\//i.test(filePath) || filePath.startsWith('//')) return false;
  if (/[<>|*?"]/.test(filePath)) return false;
  if (!allowSpaces && /\s/.test(filePath)) return false;
  if (allowSpaces && /\s/.test(filePath) && looksLikeCommandLine(filePath)) return false;
  if (UUID_PREFIX_RE.test(filePath) || DATE_LIKE_RE.test(filePath)) return false;
  if (!line && !hasPlausibleFileName(filePath)) return false;

  // 1. Windows 盘符绝对路径（如 D:\github\... 或 C:/Users/...）
  if (/^[A-Za-z]:[\\/][^\\/]+/.test(filePath)) {
    return true;
  }

  // 2. 显式相对路径（如 .\scripts\build.ps1 或 ./src/app.ts）
  if (/^\.[\\/][^\\/]+/.test(filePath)) {
    return true;
  }

  // 3. Unix 绝对路径（至少两段，如 /usr/local/bin/node 或 /home/user/app.rs）
  if (/^\/[A-Za-z0-9._-]+\/[^\s<>|*?"]+/.test(filePath)) {
    return true;
  }

  const hasSep = /[\\/]/.test(filePath);

  // 4. 带行号的代码文件引用（如 ChatMarkdown.tsx:42 或 src/main.rs#L10）
  if (line && KNOWN_FILE_EXT_RE.test(filePath)) {
    return true;
  }

  // 5. 可直接预览的文件（如 diagram.svg、output.pdf、report.html）
  if (isPreviewableFilePath(filePath)) {
    return true;
  }

  // 5b. 纯文件名（无分隔符但带已知扩展名，或已知无扩展名文件如 Dockerfile / package.json / ChatMarkdown.tsx）
  if (!hasSep) {
    return KNOWN_FILE_EXT_RE.test(filePath) || KNOWN_EXTENSIONLESS_FILE_RE.test(filePath);
  }

  // 6. 带路径分隔符的已知扩展名文件（如 scripts/build-windows-portable.ps1）
  if (hasSep && KNOWN_FILE_EXT_RE.test(filePath)) {
    return true;
  }

  // 7. 多级相对路径（文件名需带已知代码/文本扩展名，目录由打开时检测处理）
  if (hasSep && KNOWN_FILE_EXT_RE.test(filePath)) {
    const segments = filePath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
    if (segments.length >= 3) return true;
  }

  return false;
}

/** 剥离 URL 末尾的句子标点，同时保留成对括号（如 Wikipedia 链接）。 */
function trimUrlTrailingPunctuation(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?'"`]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const opens = (url.match(/\[/g) ?? []).length;
      const closes = (url.match(/\]/g) ?? []).length;
      if (closes > opens) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, trailing };
}

// 纯文本 URL 识别（避开 HTML 实体、空白、中英文闭合标点）
const PLAIN_URL_RE = /https?:\/\/[^\s<>"'`（）【】「」《》，。；！？、]+/gi;

// 纯文本 file:/// URI 识别
const PLAIN_FILE_URI_RE = /file:\/\/\/[^\s<>"'`（）【】「」《》，。；！？、]+/gi;

// 纯文本路径候选：
// - Windows 盘符路径：D:\... / C:/...
// - 显式相对路径：.\... / ./...
// - Unix 绝对路径：/foo/bar...
// - 相对路径或带行号/预览扩展名的文件名：build/a/b/c、src/foo.ts:12、report.pdf
const PLAIN_PATH_RE = /(?:^|[\s([{\'"`（【「《：，；、])((?:[A-Za-z]:[\\/][^\s<>"'`,;（）【】「」《》，。；：！？、]+|\.[\\/][^\s<>"'`,;（）【】「」《》，。；：！？、]+|\/[A-Za-z0-9._-]+\/[^\s<>"'`,;（）【】「」《》，。；：！？、]+|[A-Za-z0-9_.\-/\\()\u4e00-\u9fff]+(?:[\\/][A-Za-z0-9_.\-()\u4e00-\u9fff]+)+(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?|[A-Za-z0-9_.\-/\\()\u4e00-\u9fff]+\.[A-Za-z0-9]+(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)))/g;

function linkifyTextNode(escapedText: string): string {
  // 1. 先处理纯文本 http(s):// URL，避免被路径正则拆碎
  let result = escapedText.replace(PLAIN_URL_RE, (full) => {
    const rawDecoded = unescapeHtmlEntities(full);
    const { url, trailing } = trimUrlTrailingPunctuation(rawDecoded);
    if (!url || url.length < 10) return full;
    return `${renderUrlAnchorHtml(escapeHtml(url), url)}${escapeHtml(trailing)}`;
  });

  // 2. 跳过刚生成的 <a>，处理纯文本 file:/// URI 与本地文件/目录路径
  const segments = result.split(/(<a\b[\s\S]*?<\/a>)/gi);
  result = segments.map((seg, idx) => {
    if (idx % 2 === 1) return seg;

    // 2a. 裸露的 file:///... URI
    let next = seg.replace(PLAIN_FILE_URI_RE, (full) => {
      const rawDecoded = unescapeHtmlEntities(full);
      const { url, trailing } = trimUrlTrailingPunctuation(rawDecoded);
      const parsed = parseFileUri(url);
      if (!parsed) return full;
      return `${renderFileAnchorHtml(escapeHtml(url), parsed)}${escapeHtml(trailing)}`;
    });

    // 2b. 普通文件/目录路径
    const subSegments = next.split(/(<a\b[\s\S]*?<\/a>)/gi);
    next = subSegments.map((sub, subIdx) => {
      if (subIdx % 2 === 1) return sub;
      return sub.replace(PLAIN_PATH_RE, (full, candidate: string) => {
        const leadingChar = full.length > candidate.length ? full.slice(0, full.length - candidate.length) : '';
        if (leadingChar && !/\s/.test(leadingChar) && !BOUNDARY_CHARS.includes(leadingChar)) {
          return full;
        }
        // 含 HTML 实体（如 &lt;arch&gt;）时说明原文本有尖括号等非法路径字符
        if (/&(?:lt|gt|quot);/i.test(candidate)) {
          return full;
        }
        const decoded = unescapeHtmlEntities(candidate);
        const stripped = decoded.replace(TRAILING_PUNCT_RE, '');
        const trailing = decoded.slice(stripped.length);
        if (!isValidPlainPathCandidate(stripped, false)) {
          return full;
        }
        const parsed = splitPathAndLine(stripped);
        return `${leadingChar}${renderFileAnchorHtml(escapeHtml(stripped), parsed)}${escapeHtml(trailing)}`;
      });
    }).join('');

    return next;
  }).join('');

  return result;
}

/** 处理行内 `<code>...</code>`：整段为单个 URL 或文件路径（允许空格，如 Windows 目录）时高亮为可交互链接。 */
function linkifyInlineCode(codeBlockHtml: string): string {
  const match = codeBlockHtml.match(/^(<code\b[^>]*>)([\s\S]*?)(<\/code>)$/);
  if (!match) return codeBlockHtml;
  const [, openTag, innerHtml, closeTag] = match;
  if (/<[a-z]/i.test(innerHtml)) return codeBlockHtml;

  const decoded = unescapeHtmlEntities(innerHtml).trim();
  if (!decoded || decoded.includes('\n')) return codeBlockHtml;

  if (/^https?:\/\/\S+$/i.test(decoded)) {
    const { url, trailing } = trimUrlTrailingPunctuation(decoded);
    if (url.length >= 10) {
      return `${openTag}${renderUrlAnchorHtml(escapeHtml(url), url)}${escapeHtml(trailing)}${closeTag}`;
    }
  }

  if (/^file:\/\/\/\S+$/i.test(decoded)) {
    const parsed = parseFileUri(decoded);
    if (parsed) {
      return `${openTag}${renderFileAnchorHtml(escapeHtml(decoded), parsed)}${closeTag}`;
    }
  }

  if (isValidPlainPathCandidate(decoded, true)) {
    const parsed = splitPathAndLine(decoded);
    return `${openTag}${renderFileAnchorHtml(escapeHtml(decoded), parsed)}${closeTag}`;
  }

  return codeBlockHtml;
}

/**
 * 解析 Markdown `[label](href)` 中的本地文件链接目标（`file:///`、相对路径、`D:\...` 等）；
 * 外部 URL（http/mailto/锚点等）或非文件型路径返回 null。
 */
export function parseMarkdownLocalHref(rawHref: string): ParsedFileRef | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (/^file:\/\//i.test(trimmed)) return parseFileUri(trimmed);
  // 单字母盘符（如 C:/a.ts）及无目录前缀的 `文件名:行号` 不是外部协议；其余 `xxx:` 视为外部协议
  if (!/^[^/:\\]+:(?:L?\d+)(?::\d+|-L?\d+)?$/i.test(trimmed) && /^[A-Za-z][A-Za-z0-9+.-]{1,}:|^\/\//i.test(trimmed)) return null;
  let decoded = trimmed;
  try { decoded = decodeURIComponent(trimmed); } catch { /* 保留原串 */ }
  const hashMatch = decoded.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) decoded = decoded.slice(0, decoded.length - hashMatch[0].length);
  if (!isValidPlainPathCandidate(decoded, true)) return null;
  const parsed = splitPathAndLine(decoded);
  if (hashMatch) {
    parsed.line = hashMatch[1];
    parsed.endLine = hashMatch[2];
  }
  return parsed;
}

/**
 * 统一增强聊天 Markdown 的外链与文件路径：
 * - 已有 `http(s)://` 链接打上 `agent-url-link` 与 Ctrl+左键提示；
 * - 行内 `<code>` 与纯文本中的 URL、裸 `file:///`、Windows/Unix/相对文件及目录路径自动高亮（命令行除外）；
 * - 跳过 `<pre>` 代码块、`<img>` 与标签属性，避免破坏结构或误伤代码。
 */
export function enhanceChatMarkdownLinks(html: string): string {
  // 先为 markdown-it 生成的外部 http(s) <a> 统一附加 class / data-external-url / title
  const withExternalMeta = html.replace(
    /<a\b([^>]*?)href="(https?:\/\/[^"]+)"([^>]*)>/gi,
    (full, before: string, encodedHref: string, after: string) => {
      if (/\bclass="[^"]*\bagent-url-link\b/.test(full)) return full;
      const decodedUrl = unescapeHtmlEntities(encodedHref);
      const safeTitle = escapeHtml(getUrlOpenHint(decodedUrl));
      const attrs = `${before}${after}`;
      const hasClass = /\bclass="/i.test(attrs);
      const nextAttrs = hasClass
        ? attrs.replace(/\bclass="([^"]*)"/i, 'class="$1 agent-url-link"')
        : `${attrs} class="agent-url-link"`;
      const withTitle = /\btitle="/i.test(nextAttrs)
        ? nextAttrs
        : `${nextAttrs} title="${safeTitle}"`;
      return `<a target="_blank" rel="noopener noreferrer" href="${encodedHref}" data-external-url="${encodedHref}"${withTitle}>`;
    },
  );

  // 分离保护区（<pre>、<a>、<img>、行内 <code>）与普通 HTML
  const blocks = withExternalMeta.split(/(<pre[\s\S]*?<\/pre>|<a\b[\s\S]*?<\/a>|<img\b[^>]*>|<code\b[^>]*>[\s\S]*?<\/code>)/gi);
  return blocks.map((block, idx) => {
    if (idx % 2 === 1) {
      if (/^<code\b/i.test(block)) {
        return linkifyInlineCode(block);
      }
      return block;
    }
    // 普通 HTML 中仅处理标签外的纯文本节点
    const tokens = block.split(/(<[^>]+>)/g);
    return tokens.map((tok, tokIdx) => (tokIdx % 2 === 1 ? tok : linkifyTextNode(tok))).join('');
  }).join('');
}
