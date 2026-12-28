/** 展示层解析：保留原始消息，不将委派报告当作任意 HTML/XML 执行。 */
export type DelegationMessagePart =
  | { kind: 'markdown'; text: string }
  | { kind: 'result'; taskId: string; childSessionId: string; status: string; text: string };

function fencedRanges(text: string, includeUnclosed = true): [number, number][] {
  const ranges: [number, number][] = [];
  let fence: { marker: string; length: number; start: number } | undefined;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    const marker = match[1];
    if (!fence) {
      if (marker[0] === '`' && match[2].includes('`')) continue;
      fence = { marker: marker[0], length: marker.length, start: match.index };
    } else if (marker[0] === fence.marker && marker.length >= fence.length && !match[2].trim()) {
      ranges.push([fence.start, match.index + match[0].length]);
      fence = undefined;
    }
  }
  if (fence && includeUnclosed) ranges.push([fence.start, text.length]);
  return ranges;
}

/** 仅识别完整、独立起行且带必需属性的节点；代码围栏内的示例保持 Markdown。 */
export function parseDelegationMessage(text: string): DelegationMessagePart[] | null {
  if (!text.includes('<delegation_result')) return null;
  const isCode = (offset: number) => fencedRanges(text.slice(cursor)).some(([start, end]) => offset - cursor >= start && offset - cursor < end);
  const parts: DelegationMessagePart[] = [];
  const opening = /^ {0,3}<delegation_result(?=[\s>])([^<>]*)>/gm;
  let cursor = 0;
  for (const match of text.matchAll(opening)) {
    if (match.index < cursor || isCode(match.index)) continue;
    const attrs = new Map<string, string>();
    for (const attr of match[1].matchAll(/([\w-]+)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')/g)) {
      if (attrs.has(attr[1])) { attrs.clear(); break; }
      attrs.set(attr[1], attr[2] ?? attr[3]);
    }
    const taskId = attrs.get('task_id');
    const childSessionId = attrs.get('child_session_id');
    const status = attrs.get('status');
    if (!taskId?.trim() || !childSessionId?.trim() || !status?.trim()) continue;
    const bodyStart = match.index + match[0].length;
    const bodyRanges = fencedRanges(text.slice(bodyStart), false);
    const bodyIsCode = (offset: number) => bodyRanges.some(([start, end]) => offset - bodyStart >= start && offset - bodyStart < end);
    const closing = /<\/delegation_result>[ \t]*(?=\r?$|\r?\n)/gm;
    closing.lastIndex = bodyStart;
    let end = closing.exec(text);
    while (end && bodyIsCode(end.index)) end = closing.exec(text);
    if (!end) continue;
    // 不让未闭合的早期节点吞掉后续完整回传；围栏内的示例不算嵌套节点。
    if ([...text.matchAll(opening)].some(next => next.index >= bodyStart && next.index < end.index && !bodyIsCode(next.index))) continue;
    const before = text.slice(cursor, match.index).trim();
    if (before) parts.push({ kind: 'markdown', text: before });
    parts.push({ kind: 'result', taskId, childSessionId, status, text: text.slice(bodyStart, end.index).trim() });
    cursor = end.index + end[0].length;
  }
  if (!parts.length) return null;
  const after = text.slice(cursor).trim();
  if (after) parts.push({ kind: 'markdown', text: after });
  return parts;
}

export function delegationStatusLabel(status: string): string {
  switch (status) {
    case 'completed': return '已完成';
    case 'failed': return '执行失败';
    case 'cancelled': case 'canceled': case 'stopped': case 'interrupted': return '已中断';
    default: return status;
  }
}

/** 普通输入保留富标签；显式 Markdown 使用现有安全渲染器。 */
export function hasMarkdownFormatting(text: string): boolean {
  return /(^|\n) {0,3}(#{1,6}\s|[-+*]\s|\d+[.)]\s|>\s|`{3,}|~{3,}|(?:[-*_]\s*){3,}$)|`[^`\n]+`|\*\*[^*]+\*\*|(?:^|[\s(（])__[^_\n]+__(?=$|[\s).,!?:;，。！？）])|(?:^|\s)\*[^*\n]+\*(?=\s|$|[.,!?，。！？])|\[[^\]\n]+\]\([^\n)]+\)|(^|\n)\s*\|?.+\|[^\n]*\n\s*\|?\s*:?-{3,}/m.test(text);
}

/** 代码示例中的 Agent/文件字样必须保持字面量，不生成可交互标签。 */
export function hasMarkdownCode(text: string): boolean {
  return fencedRanges(text).length > 0 || /`[^`\n]+`/.test(text);
}
