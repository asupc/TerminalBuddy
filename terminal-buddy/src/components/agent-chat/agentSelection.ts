import type { AgentSelection } from '../../services/tauri';
import type { AgentKind } from './agentDispatchDraft';

function maskCodeSegments(text: string): string {
  if (!text.includes('`')) return text;
  const out = text.split('');
  let i = 0;
  while (i < text.length) {
    if (text[i] === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const isFence = ticks >= 3 && (i === 0 || text[i - 1] === '\n');
      const j = i + ticks;
      if (isFence) {
        const closeRe = new RegExp(`(?:^|\\n)\`{${ticks},}(?=[^\`\\n]*\\r?(?:\\n|$))`, 'g');
        closeRe.lastIndex = j;
        const m = closeRe.exec(text);
        const end = m ? m.index + m[0].length : text.length;
        for (let k = i; k < end; k += 1) {
          if (out[k] !== '\n') out[k] = ' ';
        }
        i = end;
        continue;
      }
      const closeIdx = text.indexOf('`'.repeat(ticks), j);
      if (closeIdx >= 0 && !text.slice(j, closeIdx).includes('\n')) {
        const end = closeIdx + ticks;
        for (let k = i; k < end; k += 1) out[k] = ' ';
        i = end;
        continue;
      }
      i += ticks;
      continue;
    }
    i += 1;
  }
  return out.join('');
}

export interface AgentMentionSpan { agent: AgentKind; model?: string; start: number; end: number; mode: 'handoff' | 'delegate' }
export function agentMentionSpans(text: string): AgentMentionSpan[] {
  const masked = maskCodeSegments(text);
  const re = /(?:^|(?<=[\s([（【，。！？：；]))(?:(@)(claude|codex|antigravity)(?::([^\s,;，；。！？：)）\]】"'`]+))?|agent:(claude|codex|antigravity|agy)(?:\/([^\s,;，；。！？：)）\]】"'`]+))?)(?![\w:./\\-])/gi;
  return [...masked.matchAll(re)].map(m => ({ agent: (m[4]?.toLowerCase() === 'agy' ? 'antigravity' : (m[2] ?? m[4]).toLowerCase()) as AgentKind,
    model: m[3] || m[5] || undefined, start: m.index!, end: m.index! + m[0].length,
    mode: m[1] && !masked.slice(0, m.index).trim() ? 'handoff' : 'delegate' }));
}
export function reconcileAgentSelections(text: string, selections: AgentSelection[]): AgentSelection[] {
  const mentions = agentMentionSpans(text);
  return selections.filter(s => {
    const matches = mentions.filter(m => m.agent === s.agent);
    return matches.length > 0 && matches.every(m => (m.model ?? '') === (s.model ?? ''));
  });
}
export function replaceAgentSelection(text: string, selection: AgentSelection, mode: 'handoff' | 'delegate'): string {
  const mentions = agentMentionSpans(text);
  const first = mentions.find(m => m.agent === selection.agent);
  if (!first) return text;
  if (mode === 'handoff' && (mentions.length !== 1 || text.slice(0, first.start).trim())) throw new Error('仅行首的单个 Agent 可以设置为交接');
  let next = text;
  for (const mention of mentions.filter(m => m.agent === selection.agent).reverse()) {
    const handoff = mention === first && mode === 'handoff';
    const token = handoff ? `@${selection.agent}${selection.model ? `:${selection.model}` : ''}` : `agent:${selection.agent}${selection.model ? `/${selection.model}` : ''}`;
    next = next.slice(0, mention.start) + token + next.slice(mention.end);
  }
  return next;
}
export function selectionsForSend(text: string, selections: AgentSelection[], textOnlyLeading = false, forceInlineMode = false): AgentSelection[] {
  const allMentions = agentMentionSpans(text);
  const mentions = allMentions.filter(m => m.mode === 'delegate' || ((allMentions.length > 1 || forceInlineMode) && !textOnlyLeading));
  const agents = [...new Set(mentions.map(m => m.agent))];
  return agents.map(agent => {
    const models = [...new Set(mentions.filter(m => m.agent === agent).map(m => m.model ?? ''))];
    if (models.length > 1) throw new Error(`同一引擎 ${agent} 的提及共用一份配置，请点击标签统一模型`);
    return selections.find(s => s.agent === agent && (s.model ?? '') === models[0]) ?? { agent, model: models[0] || undefined };
  });
}
