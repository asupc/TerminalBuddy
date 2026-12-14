import type { Terminal } from '@xterm/xterm';

// 区分用户提示符与回复正文、列表符号及缩进。`>` 后也要求空白，避免匹配重定向等内容。
const USER_PROMPT_RE = /^\s*(?:[│┃║]\s*)?(?:[❯›]\s*|>\s+)/;

interface MessageTurn {
  index: number;
  userText: string;
}

interface PromptRow {
  row: number;
  text: string;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function compact(text: string): string {
  return text.replace(/\s+/g, '');
}

function collectPromptRows(lines: string[]): PromptRow[] {
  const prompts: PromptRow[] = [];
  lines.forEach((line, row) => {
    const prefix = line.match(USER_PROMPT_RE)?.[0];
    if (prefix) prompts.push({ row, text: normalize(line.slice(prefix.length)) });
  });
  return prompts;
}

function matchesPrompt(lines: string[], prompts: PromptRow[], position: number, text: string): boolean {
  const { row, text: first } = prompts[position];
  if (first === text) return true;
  // 只在跨行时忽略空格，以兼容中文折行及英文单词从中间折断；不能把单行的相似消息当成同一条。
  const target = compact(text);
  let joined = compact(first);
  const end = prompts[position + 1]?.row ?? lines.length;
  for (let i = row + 1; i < end && joined.length < target.length && target.startsWith(joined); i++) {
    joined += compact(lines[i]);
    if (joined === target) return true;
  }
  return false;
}

/** 查找目标轮次，而不是查找任意包含消息文字的终端行。 */
export function findTurnRow(lines: string[], turns: MessageTurn[], targetIndex: number): number {
  const offset = turns.findIndex((turn) => turn.index === targetIndex);
  return findTurnRowInPrompts(lines, collectPromptRows(lines), turns.map((turn) => normalize(turn.userText)), offset);
}

function findTurnRowInPrompts(lines: string[], prompts: PromptRow[], texts: string[], offset: number): number {
  const target = texts[offset];
  if (!target) return -1;

  // 折行后可能无法区分仅空格不同的消息，也按重复消息处理，不能仅按文本认领轮次。
  const sameText = texts.map(compact);
  const duplicates = sameText.flatMap((text, i) => text === sameText[offset] ? [i] : []);
  const longerTexts = texts.filter((text, i) => text.length > target.length && sameText[i].startsWith(sameText[offset]));
  const isNeighbor = (position: number, neighborText: string | undefined) => (
    !!neighborText && position >= 0 && position < prompts.length
    && matchesPrompt(lines, prompts, position, neighborText)
  );

  for (let position = prompts.length - 1; position >= 0; position--) {
    if (!matchesPrompt(lines, prompts, position, target)) continue;
    if (longerTexts.some((text) => matchesPrompt(lines, prompts, position, text))) continue;
    if (duplicates.length === 1) return prompts[position].row;

    // 相同文本只有在可见的相邻用户提示能唯一确定其轮次时才命中。
    const before = isNeighbor(position - 1, texts[offset - 1]);
    const after = isNeighbor(position + 1, texts[offset + 1]);
    if ((before || after) && duplicates.every((other) => other === offset
      || (before && sameText[other - 1] !== sameText[offset - 1])
      || (after && sameText[other + 1] !== sameText[offset + 1]))) {
      return prompts[position].row;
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

/** 在 normal buffer 中保留行序查找，以正确处理折行。 */
export function jumpInNormalBuffer(term: Terminal, turns: MessageTurn[], targetIndex: number): boolean {
  const buf = term.buffer.normal;
  const lines = Array.from({ length: buf.length }, (_, i) => buf.getLine(i)?.translateToString(true) ?? '');
  const row = findTurnRow(lines, turns, targetIndex);
  if (row < 0) return false;
  term.scrollToLine(Math.max(0, row - 2));
  return true;
}

/** 仅用能确定轮次的可见用户提示推断滚动方向。 */
export function inferAltScrollDirection(
  visibleLines: string[],
  turns: MessageTurn[],
  targetIndex: number,
): 'up' | 'down' | null {
  const prompts = collectPromptRows(visibleLines);
  const texts = turns.map((turn) => normalize(turn.userText));
  let direction: 'up' | 'down' | null = null;
  for (const [offset, turn] of turns.entries()) {
    if (turn.index === targetIndex || findTurnRowInPrompts(visibleLines, prompts, texts, offset) < 0) continue;
    const next = targetIndex < turn.index ? 'up' : 'down';
    if (direction && direction !== next) return null;
    direction = next;
  }
  return direction;
}
