import type { AiCatalog } from '../../services/tauri';

export type AgentKind = 'claude' | 'codex' | 'antigravity';

export const AGENT_DISPLAY_NAMES: Record<AgentKind, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

export const AGENT_BRAND_SHORT: Record<AgentKind, string> = {
  claude: 'C',
  antigravity: 'A',
  codex: 'X',
};

const AGENT_ALIASES: Record<AgentKind, string[]> = {
  claude: ['claude', 'claude-code', 'cc'],
  antigravity: ['antigravity', 'agy'],
  codex: ['codex', 'cx'],
};

export function parseAgentKind(raw: string): AgentKind | null {
  const lower = raw.trim().toLowerCase();
  if (lower === 'agy') return 'antigravity';
  if (lower === 'claude' || lower === 'codex' || lower === 'antigravity') return lower;
  return null;
}

export interface AgentMentionCandidate {
  kind: 'agent';
  agent: AgentKind;
  providerId?: string;
  model?: string;
  label: string;
  subLabel: string;
}

export interface LeadingHandoffMatch {
  agent: AgentKind;
  model?: string;
  /** 剥离行首 `@agent[:model]` 后的正文（已去掉前导空白） */
  body: string;
  prefixLength: number;
}

const LEADING_AGENT_RE = /^@(claude|antigravity|codex)(?::([^\s,;，；。！？：)）\]】"'`]+))?(?:[\s,;，；。！？：]+([\s\S]*))?$/i;
const INLINE_AGENT_RE = /(?:^|(?<=[\s([（【，。！？：；]))agent:(claude|antigravity|codex|agy)(?![\w:.-])(?:\/([^\s,;，；)）\]】]+))?/gi;

/** 将 Markdown 代码围栏与行内反引号替换为等长空格，防止扫描 @agent / agent:xxx 时误命中代码或日志片段。 */
export function maskMarkdownCodeSegments(text: string): string {
  if (!text.includes('`')) return text;
  const out = text.split('');
  let i = 0;
  while (i < text.length) {
    if (text[i] === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const isFence = ticks >= 3 && (i === 0 || text[i - 1] === '\n');
      let j = i + ticks;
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

/** 解析行首 `@agent[:model]` 显式接力目标；未命中返回 null。 */
export function parseLeadingHandoff(text: string): LeadingHandoffMatch | null {
  const m = LEADING_AGENT_RE.exec(text.trimStart());
  if (!m) return null;
  const agent = parseAgentKind(m[1] ?? '');
  if (!agent) return null;
  const model = m[2]?.trim() || undefined;
  const rawBody = m[3] ?? '';
  const body = rawBody.trim();
  return { agent, model, body, prefixLength: m[0].length - rawBody.length };
}

/** 把行首 `@agent[:model] 正文` 改写为句中派发 `agent:agent/model 正文`。 */
export function convertLeadingHandoffToInline(text: string): string | null {
  const match = parseLeadingHandoff(text);
  if (!match) return null;
  const trimmedStart = text.trimStart();
  const rest = trimmedStart.slice(match.prefixLength).trim();
  const inlineToken = `agent:${match.agent}${match.model ? `/${match.model}` : ''}`;
  return `${inlineToken} ${rest}`.trimEnd();
}

/** 提取正文中所有 `agent:<provider>(/<model>)?` 提及的引擎集合（按首次出现顺序去重）。 */
export function extractInlineAgentTargets(text: string): AgentKind[] {
  const masked = maskMarkdownCodeSegments(text);
  const seen = new Set<AgentKind>();
  const midAt = /(?:^|(?<=[\s(\[（【，。！？：；]))@(claude|codex|antigravity)(?::([^\s,;，；)）\]】"'`]+))?(?![\w:./\\-])/gi;
  const matches = [...masked.matchAll(INLINE_AGENT_RE), ...[...masked.matchAll(midAt)].filter(m => masked.slice(0, m.index).trim())].sort((a, b) => a.index! - b.index!);
  for (const m of matches) {
    const agent = parseAgentKind(m[1] ?? '');
    if (agent) seen.add(agent);
  }
  return [...seen];
}

export type DraftAgentMode =
  | { mode: 'handoff'; target: { agent: AgentKind; model?: string } }
  | { mode: 'delegate'; targets: AgentKind[] }
  | null;

/** 解析草稿的双模式意图：行首显式接力（模式 A）或句中/改写后自主派发（模式 B）。 */
export function parseDraftAgentMode(
  text: string,
  forceInlineMode: boolean,
  textMentionOnly: boolean,
): DraftAgentMode {
  if (!text.trim()) return null;
  const leading = parseLeadingHandoff(text);
  const inlineTargets = extractInlineAgentTargets(text);
  if (leading && !forceInlineMode && !textMentionOnly && inlineTargets.length === 0) {
    return { mode: 'handoff', target: { agent: leading.agent, model: leading.model } };
  }
  const all = new Set<AgentKind>(inlineTargets);
  if (leading && (forceInlineMode || textMentionOnly || inlineTargets.length > 0)) {
    if (!textMentionOnly) all.add(leading.agent);
  }
  if (all.size > 0) return { mode: 'delegate', targets: [...all] };
  return null;
}

function matchesModelQuery(haystack: string, query: string): boolean {
  const lower = haystack.toLowerCase();
  if (lower.includes(query)) return true;
  const tokens = lower.split(/[\s/:._-]+/).filter(Boolean);
  return tokens.some(token => token.startsWith(query));
}

/** `@` 补全的 Agent/模型候选：
 * - query 为空：仅 3 个顶层引擎默认项，避免几十个模型挤走文件补全；
 * - query 长度 >= 2：从目录匹配具体供应商 + 模型（最多 6 条），支持 `codex:5.4`、`agy:pro` 等写法。
 */
export function buildMentionAgentCandidates(
  rawQuery: string,
  catalog: AiCatalog | null,
): AgentMentionCandidate[] {
  const query = rawQuery.trim().toLowerCase();
  const defaults: AgentMentionCandidate[] = (['claude', 'antigravity', 'codex'] as AgentKind[]).map(agent => ({
    kind: 'agent',
    agent,
    label: AGENT_DISPLAY_NAMES[agent],
    subLabel: '引擎默认 · 行首接力 / 句中派发',
  }));
  if (!query) return defaults;

  const matchedDefaults = defaults.filter(item => {
    if (item.label.toLowerCase().includes(query)) return true;
    return AGENT_ALIASES[item.agent].some(alias => alias.startsWith(query));
  });
  if (query.length < 2) return matchedDefaults;

  const sepIdx = query.search(/[:/]/);
  const headPart = sepIdx >= 0 ? query.slice(0, sepIdx) : query;
  const modelPart = sepIdx >= 0 ? query.slice(sepIdx + 1).trim() : '';
  const scopedAgent = (() => {
    for (const kind of ['claude', 'antigravity', 'codex'] as AgentKind[]) {
      if (AGENT_ALIASES[kind].some(alias => alias === headPart || alias.startsWith(headPart))) return kind;
    }
    return null;
  })();

  const modelItems: AgentMentionCandidate[] = [];
  const seen = new Set<string>();
  for (const provider of catalog?.providers ?? []) {
    const kind = parseAgentKind(String(provider.agent));
    if (!kind) continue;
    if (sepIdx >= 0 && scopedAgent && kind !== scopedAgent) continue;
    if (sepIdx >= 0 && !scopedAgent) {
      const provText = `${provider.name} ${provider.id}`.toLowerCase();
      if (!provText.includes(headPart)) continue;
    }
    const models = [...(provider.models ?? []), ...(provider.modelVariants ?? [])];
    for (const model of models) {
      const modelId = model.id?.trim();
      if (!modelId) continue;
      const key = `${provider.id}::${modelId}`;
      if (seen.has(key)) continue;
      if (sepIdx >= 0) {
        if (modelPart && !matchesModelQuery(`${modelId} ${model.label}`, modelPart)) continue;
      } else if (!matchesModelQuery(`${provider.name} ${modelId} ${model.label}`, query)
        && !AGENT_ALIASES[kind].some(alias => alias.includes(query))) {
        continue;
      }
      seen.add(key);
      modelItems.push({
        kind: 'agent',
        agent: kind,
        providerId: provider.id,
        model: modelId,
        label: `${AGENT_DISPLAY_NAMES[kind]} · ${model.label || modelId}`,
        subLabel: `${provider.name}${provider.isDefault ? ' · 默认供应商' : ''}`,
      });
      if (modelItems.length >= 6) break;
    }
    if (modelItems.length >= 6) break;
  }
  return [...matchedDefaults, ...modelItems].slice(0, 9);
}

export const DELEGATION_ROLE_LABELS: Record<string, string> = {
  implementation: '实施',
  research: '调研',
  review: '审核',
  design: '设计',
  test: '测试',
  general: '通用',
};

export function delegationRoleLabel(role?: string | null): string {
  if (!role) return '通用';
  return DELEGATION_ROLE_LABELS[role] ?? role;
}
