import type { SlashCatalog } from '../../services/tauri';
import { tokenizeUserBodyText, type UserBodySegment } from './userMessageRich';

export type ComposerDraftSegment = UserBodySegment | { kind: 'number'; raw: string };

/** 草稿的标记只改展示，不抽离 /goal、路径或消息头，也不改写用户输入。 */
export function tokenizeComposerDraft(text: string, catalog?: SlashCatalog | null): ComposerDraftSegment[] {
  const tokens = tokenizeUserBodyText(text, catalog);
  if (tokens.map(token => token.kind === 'text' ? token.text : token.raw).join('') !== text) {
    return [{ kind: 'text', text }];
  }
  const result: ComposerDraftSegment[] = [];
  let lineStart = true;
  for (const token of tokens) {
    if (token.kind !== 'text') {
      result.push(token);
      lineStart = false;
      continue;
    }
    const lines = token.text.split('\n');
    lines.forEach((line, index) => {
      if (index > 0) { result.push({ kind: 'text', text: '\n' }); lineStart = true; }
      const marker = lineStart ? /^([ \t]*)(\d{1,9}[.)、])(?=[ \t])/.exec(line) : null;
      if (marker) {
        if (marker[1]) result.push({ kind: 'text', text: marker[1] });
        result.push({ kind: 'number', raw: marker[2] });
        if (line.length > marker[0].length) result.push({ kind: 'text', text: line.slice(marker[0].length) });
      } else if (line) { result.push({ kind: 'text', text: line }); }
      if (line) lineStart = false;
    });
  }
  return result;
}

/** Shift+Enter 续写列表；普通 Enter 的发送与补全优先级由现有键盘处理器保留。 */
export function continueComposerList(text: string, start: number, end = start): { text: string; cursor: number } | null {
  const before = text.slice(0, start);
  const lineStart = before.lastIndexOf('\n') + 1;
  // 围栏代码内的数字属于代码，不自动续号。
  let fence: { char: string; length: number } | null = null;
  for (const line of before.slice(0, lineStart).split('\n')) {
    const match = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    if (!fence) fence = { char: match[1][0], length: match[1].length };
    else if (match[1][0] === fence.char && match[1].length >= fence.length && !match[2].trim()) fence = null;
  }
  if (fence) return null;
  const line = before.slice(lineStart);
  const marker = /^([ \t]*)(?:(\d{1,9})([.)、])|([-+*]))([ \t]+)(?:\[[ xX]\]([ \t]+))?/.exec(line);
  if (!marker) return null;
  const after = text.slice(end);
  const restOfLine = after.split('\n', 1)[0];
  if (!line.slice(marker[0].length).trim() && !restOfLine.trim()) {
    return { text: text.slice(0, lineStart) + after, cursor: lineStart };
  }
  const nextMarker = marker[2] ? `${Number(marker[2]) + 1}${marker[3]}` : marker[4];
  const prefix = `${marker[1]}${nextMarker}${marker[5]}${marker[6] ? `[ ]${marker[6]}` : ''}`;
  const insertion = `\n${prefix}`;
  return { text: before + insertion + after, cursor: before.length + insertion.length };
}

const WHOLE_DELETE_KEYWORD_KINDS = new Set<UserBodySegment['kind']>(['skill', 'goal', 'command', 'agent']);

/**
 * 光标紧贴关键词末尾按退格键（删除最后一个字符）时，将整段关键词一并删除（排除文件引用与普通文本）。
 * 覆盖 skill、/goal、已注册斜杠命令与 @agent / agent:xxx。
 */
export function deleteComposerKeywordAtCursor(
  text: string,
  start: number,
  end = start,
  catalog?: SlashCatalog | null,
): { text: string; cursor: number } | null {
  if (start !== end || start <= 0 || start > text.length) return null;
  const tokens = tokenizeUserBodyText(text, catalog);
  if (tokens.map(token => token.kind === 'text' ? token.text : token.raw).join('') !== text) {
    return null;
  }
  let offset = 0;
  for (const token of tokens) {
    const raw = token.kind === 'text' ? token.text : token.raw;
    const segStart = offset;
    const segEnd = offset + raw.length;
    offset = segEnd;
    if (segEnd === start && WHOLE_DELETE_KEYWORD_KINDS.has(token.kind)) {
      return {
        text: text.slice(0, segStart) + text.slice(segEnd),
        cursor: segStart,
      };
    }
  }
  return null;
}
