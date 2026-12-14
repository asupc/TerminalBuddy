import type { Terminal } from '@xterm/xterm';

/** 去掉常见 TUI/Shell 用户输入行前缀符号（如 Claude Code 的 `❯`、`>`、框线等），便于精准匹配短消息。 */
const PROMPT_PREFIX_RE = /^[\s│┃┆┇┊┋║|•·❯›>$#%→➜]+/;

function normalizeSpaces(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export interface MessageMatcher {
  /** 主匹配串（首行规范化后最多 28 字符） */
  needle: string;
  /** 紧凑匹配串（去空格，用于中文/无空格折行匹配） */
  compactNeedle: string;
  /** 是否为短消息（< 8 字符，优先按行首/整行匹配以减少误命中） */
  isShort: boolean;
  /** 完整首行规范化文本（用于短消息精确比对） */
  fullFirstLine: string;
}

export function buildMessageMatcher(userText: string): MessageMatcher | null {
  const firstLine = userText
    .split(/\r?\n/)
    .map((l) => normalizeSpaces(l))
    .find((l) => l.length > 0);
  if (!firstLine) return null;

  const needle = firstLine.slice(0, 28);
  const compactNeedle = firstLine.replace(/\s+/g, '').slice(0, 24);
  if (compactNeedle.length === 0) return null;

  return {
    needle,
    compactNeedle,
    isShort: compactNeedle.length < 8,
    fullFirstLine: firstLine,
  };
}

/**
 * 在给定的终端行数组中查找用户消息所在行索引（0-based）。
 * 支持英文空格折行与中文无空格折行；短消息优先匹配去掉提示符后的整行内容。
 */
export function findMessageRowInLines(lines: string[], matcher: MessageMatcher): number {
  const normalized = lines.map((l) => normalizeSpaces(l));

  if (matcher.isShort) {
    // 1. 优先匹配去掉提示符前缀后与整条短消息一致的行（如 `❯ 优化`、`> ok`）
    for (let i = 0; i < normalized.length; i += 1) {
      const stripped = normalized[i].replace(PROMPT_PREFIX_RE, '').trim();
      if (!stripped) continue;
      if (stripped === matcher.fullFirstLine) return i;
    }
    // 2. 次选：以提示符开头且紧跟该短消息
    for (let i = 0; i < normalized.length; i += 1) {
      if (!PROMPT_PREFIX_RE.test(lines[i])) continue;
      const stripped = normalized[i].replace(PROMPT_PREFIX_RE, '').trim();
      if (stripped.startsWith(matcher.fullFirstLine)) return i;
    }
    return -1;
  }

  // 长消息：先逐行匹配，再跨相邻两行拼接匹配（应对终端自动折行）
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i].includes(matcher.needle)) return i;
    if (matcher.compactNeedle.length >= 6) {
      const compactRow = normalized[i].replace(/\s+/g, '');
      if (compactRow.includes(matcher.compactNeedle)) return i;
    }
  }

  for (let i = 0; i < normalized.length - 1; i += 1) {
    const joinedSpace = `${normalized[i]} ${normalized[i + 1]}`;
    if (joinedSpace.includes(matcher.needle)) return i;
    if (matcher.compactNeedle.length >= 6) {
      const joinedCompact = `${normalized[i]}${normalized[i + 1]}`.replace(/\s+/g, '');
      if (joinedCompact.includes(matcher.compactNeedle)) return i;
    }
  }

  return -1;
}

/** 读取当前可见视口的所有文本行（normal / alternate 缓冲区通用）。 */
export function readVisibleScreenLines(term: Terminal): string[] {
  const buf = term.buffer.active;
  const lines: string[] = [];
  for (let r = 0; r < term.rows; r += 1) {
    lines.push(buf.getLine(buf.viewportY + r)?.translateToString(true) ?? '');
  }
  return lines;
}

/** 在 normal buffer 的全量回滚历史中从后往前查找用户消息并滚动到位。 */
export function jumpInNormalBuffer(term: Terminal, userText: string): boolean {
  const matcher = buildMessageMatcher(userText);
  if (!matcher) return false;
  const buf = term.buffer.normal;
  const total = buf.length;
  const lines: string[] = new Array(total);
  for (let i = 0; i < total; i += 1) {
    lines[i] = buf.getLine(i)?.translateToString(true) ?? '';
  }

  // 从最新往最旧扫描，避免旧重复命令抢先命中
  const reversed = [...lines].reverse();
  const revHit = findMessageRowInLines(reversed, matcher);
  if (revHit < 0) return false;
  const matchedLine = total - 1 - revHit;
  term.scrollToLine(Math.max(0, matchedLine - 2));
  return true;
}

/**
 * 结合当前 TUI 屏幕里已经可见的轮次，推断目标轮次在当前视口的上方还是下方。
 * 返回 'up' | 'down' | null（无法判断时由调用方按上一次定位或默认方向决定）。
 */
export function inferAltScrollDirection(
  visibleLines: string[],
  turns: Array<{ index: number; userText: string }>,
  targetIndex: number,
): 'up' | 'down' | null {
  for (const turn of turns) {
    if (turn.index === targetIndex) continue;
    const matcher = buildMessageMatcher(turn.userText);
    if (!matcher) continue;
    if (findMessageRowInLines(visibleLines, matcher) >= 0) {
      return targetIndex < turn.index ? 'up' : 'down';
    }
  }
  return null;
}
