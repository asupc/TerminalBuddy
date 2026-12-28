import type { SlashCatalog } from '../../services/tauri';

export const BUILTIN_SLASH_DESCRIPTIONS: Record<string, string> = {
  goal: '长程目标模式：持续深入执行并严格验证，直到指定目标完全达成',
  plan: '规划模式：在动手执行前先制定分步实施方案',
  boost: '深度增强编排：调用多视角策略规划与严格验证处理复杂任务',
  teamwork: '多代理协作：组建自主协作的 Agent 团队处理大型工程任务',
  swarm: '并行代理集群：启动多工作代理在共享看板上并行推进任务',
  'grill-me': '方案访谈对齐：通过交互式追问厘清设计决策与边界条件',
  learn: '经验沉淀：总结近期纠偏或排障经验并固化为可复用规则或技能',
  schedule: '定时与周期任务：按计划周期或倒计时自动触发指令',
  browser: '浏览器代理：调用浏览器能力完成网页检索与交互任务',
  compact: '压缩上下文：总结历史对话以释放上下文窗口空间',
  usage: '用量与配额：查看当前会话 Token 消耗与账号额度状态',
  clear: '清空当前会话上下文并重新开始',
  model: '查看或切换当前会话使用的模型与推理等级',
  help: '查看可用斜杠命令与使用帮助',
  review: '代码审查：检查当前变更或拉取请求中的缺陷与风险',
  'security-review': '安全审查：分析当前分支改动中的潜在安全漏洞',
  'pr-comments': '读取并处理当前 GitHub PR 的评审意见',
  simplify: '精简优化：复查近期修改的代码质量、复用性与简洁度',
  init: '扫描当前仓库结构并生成项目协作规范文件',
  memory: '查看或管理项目与用户级持久记忆及指令文件',
  context: '分析当前上下文窗口各项内容的 Token 占用分布',
  cost: '查看当前会话累计 Token 用量与费用统计',
  status: '查看当前会话状态、模型、工作目录与连接信息',
  effort: '调整模型思考与推理投入等级',
  fast: '切换快速响应模式',
  mcp: '查看和管理已连接的 MCP 服务与工具状态',
  agents: '查看可用的自定义子代理配置',
  permissions: '查看或调整工具执行权限规则',
  diff: '查看当前工作区未提交的 Git 变更差异',
  btw: '旁路提问：不打断当前主任务流进行简短问答',
  export: '将当前对话导出为文本或 Markdown 文件',
  fork: '从当前对话节点分叉出独立的新会话',
};

const CODE_FILE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'rs', 'py', 'go', 'java', 'kt', 'kts',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'swift', 'rb', 'php', 'vue', 'svelte',
  'css', 'scss', 'less', 'html', 'htm', 'xml', 'svg', 'json', 'jsonc', 'yaml', 'yml',
  'toml', 'ini', 'sql', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
]);

export interface ParsedUserFileAttachment {
  key: string;
  name: string;
  path: string;
  dirHint: string;
  extBadge: string;
  isCode: boolean;
  line?: number;
  inlineText?: string;
  lineCount?: number;
  sizeLabel?: string;
  previewSnippet?: string;
}

export interface ParsedGoalInfo {
  description: string;
  summary: string;
}

export interface ParsedUserMessageContent {
  replyQuote: string | null;
  files: ParsedUserFileAttachment[];
  bodyText: string;
  goalInfo: ParsedGoalInfo | null;
}

export type UserBodySegment =
  | { kind: 'text'; text: string }
  | {
      kind: 'skill' | 'goal' | 'command';
      raw: string;
      name: string;
      description: string;
    }
  | {
      kind: 'file';
      raw: string;
      path: string;
      name: string;
      dirHint: string;
      extBadge: string;
      isCode: boolean;
      line?: number;
    }
  | {
      kind: 'agent';
      raw: string;
      agent: 'claude' | 'codex' | 'antigravity';
      model?: string;
      label: string;
      description: string;
    };

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export function splitFilePathAndLine(rawToken: string): { path: string; line?: number } {
  const match = /^(.*?):L?(\d+)(?:-L?\d+)?$/i.exec(rawToken);
  if (match && match[1] && !/^[a-zA-Z]$/.test(match[1])) {
    const lineNum = Number.parseInt(match[2], 10);
    return {
      path: match[1],
      line: Number.isFinite(lineNum) && lineNum > 0 ? lineNum : undefined,
    };
  }
  return { path: rawToken };
}

export function extractFileDisplayParts(rawPath: string): {
  path: string;
  name: string;
  dirHint: string;
  extBadge: string;
  isCode: boolean;
  line?: number;
} {
  const { path, line } = splitFilePathAndLine(rawPath);
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const slashIdx = normalized.lastIndexOf('/');
  const name = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : (normalized || path);
  const dirHint = slashIdx > 0 ? normalized.slice(0, slashIdx) : '';
  const dotIdx = name.lastIndexOf('.');
  const rawExt = dotIdx > 0 && dotIdx < name.length - 1 ? name.slice(dotIdx + 1).toLowerCase() : '';
  const extBadge = rawExt ? rawExt.toUpperCase() : '';
  const isCode = CODE_FILE_EXTENSIONS.has(rawExt);
  return { path, name, dirHint, extBadge, isCode, line };
}

export function formatImageFormatBadge(mediaType?: string, name?: string): string {
  const mime = (mediaType ?? '').trim().toLowerCase();
  if (mime.startsWith('image/')) {
    const sub = mime.slice('image/'.length).split('+')[0].split(';')[0].trim();
    if (sub === 'jpeg') return 'JPG';
    if (sub) return sub.toUpperCase();
  }
  if (name) {
    const dot = name.lastIndexOf('.');
    if (dot > 0 && dot < name.length - 1) {
      const ext = name.slice(dot + 1).toUpperCase();
      return ext === 'JPEG' ? 'JPG' : ext;
    }
  }
  return 'IMG';
}

function buildSkillsMap(catalog?: SlashCatalog | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!catalog?.skills) return map;
  for (const raw of catalog.skills) {
    const trimmed = raw.trim();
    if (trimmed) map.set(trimmed.toLowerCase(), trimmed);
  }
  return map;
}

function lookupCatalogDescription(name: string, catalog?: SlashCatalog | null): string | undefined {
  const descriptions = catalog?.descriptions;
  if (descriptions) {
    if (descriptions[name]?.trim()) return descriptions[name].trim();
    const lower = name.toLowerCase();
    for (const [key, val] of Object.entries(descriptions)) {
      if (key.toLowerCase() === lower && val?.trim()) {
        return val.trim();
      }
    }
    const colonIdx = name.lastIndexOf(':');
    if (colonIdx >= 0 && colonIdx < name.length - 1) {
      const shortName = name.slice(colonIdx + 1);
      if (descriptions[shortName]?.trim()) return descriptions[shortName].trim();
      const shortLower = shortName.toLowerCase();
      for (const [key, val] of Object.entries(descriptions)) {
        if (key.toLowerCase() === shortLower && val?.trim()) {
          return val.trim();
        }
      }
    }
  }
  return BUILTIN_SLASH_DESCRIPTIONS[name.toLowerCase()];
}

export function resolveSlashOrSkillInfo(
  rawName: string,
  forceSkill: boolean,
  catalog?: SlashCatalog | null,
): {
  kind: 'skill' | 'goal' | 'command';
  name: string;
  description: string;
  isKnownSkill: boolean;
  isKnownCommand: boolean;
} {
  const cleaned = rawName
    .trim()
    .replace(/^[\/／$]+/, '')
    .replace(/^skill:/i, '')
    .trim();
  const lower = cleaned.toLowerCase();
  if (!forceSkill && lower === 'goal') {
    const cliDesc = lookupCatalogDescription('goal', catalog);
    const defaultGoalDesc = BUILTIN_SLASH_DESCRIPTIONS.goal;
    const description = cliDesc && cliDesc !== defaultGoalDesc && !/[\u4e00-\u9fa5]/.test(cliDesc)
      ? `${defaultGoalDesc}\n${cliDesc}`
      : (cliDesc || defaultGoalDesc);
    return { kind: 'goal', name: 'goal', description, isKnownSkill: false, isKnownCommand: true };
  }

  const skillsMap = buildSkillsMap(catalog);
  const canonicalSkill = skillsMap.get(lower)
    ?? (lower.includes(':') ? skillsMap.get(lower.slice(lower.lastIndexOf(':') + 1)) : undefined);
  const isKnownSkill = Boolean(canonicalSkill);

  const cmdSet = new Set(
    (catalog?.slashCommands ?? []).map(c => c.trim().toLowerCase()).filter(Boolean),
  );
  const isKnownCommand = isKnownSkill
    || cmdSet.has(lower)
    || Boolean(BUILTIN_SLASH_DESCRIPTIONS[lower]);

  const effectiveName = canonicalSkill ?? cleaned;
  const kind: 'skill' | 'command' = (forceSkill || isKnownSkill) ? 'skill' : 'command';
  const foundDesc = lookupCatalogDescription(effectiveName, catalog);
  const description = foundDesc
    || (kind === 'skill'
      ? `已引用 Skill「${effectiveName}」`
      : `斜杠命令 /${effectiveName}`);

  return { kind, name: effectiveName, description, isKnownSkill, isKnownCommand };
}

/**
 * 解析已发送的用户消息文本：
 * - 与 `NativeChatPage.tsx` 中的 `send()` 序列化格式对称，不影响原始 `message.text`（复制与编辑回填保持 100% 原样）；
 * - 抽离引用回复、独立 `@path` 文件引用段、`[附件: name]` 内联文本附件块，并识别 `/goal` 目标模式。
 */
export function parseUserMessageContent(
  rawText: string,
  catalog?: SlashCatalog | null,
  options?: { preserveBodyMarkers?: boolean },
): ParsedUserMessageContent {
  if (!rawText) {
    return { replyQuote: null, files: [], bodyText: '', goalInfo: null };
  }
  rawText = stripTbPromptEnvelope(rawText);

  const inlineFiles: ParsedUserFileAttachment[] = [];
  const refFiles: ParsedUserFileAttachment[] = [];
  let fileIndex = 0;

  const inlineRegex = /^\[附件:\s*("(?:\\.|[^"\\])*"|[^\]\r\n]+)\]\r?\n(`{3,})\r?\n([\s\S]*?)\r?\n\2(?=\r?$|\r?\n)/gm;
  const withoutInline = rawText.replace(inlineRegex, (_match, rawName: string, _fence: string, content: string) => {
    const name = decodeQuotedFilePath(rawName.trim());
    if (!name) return _match;
    if (name) {
      const parts = extractFileDisplayParts(name);
      const lineCount = content ? content.split(/\r?\n/).length : 0;
      const bytes = new TextEncoder().encode(content).length;
      const previewLines = content
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, 4);
      inlineFiles.push({
        key: `inline-${fileIndex++}-${name}`,
        name: parts.name,
        path: parts.path,
        dirHint: parts.dirHint,
        extBadge: parts.extBadge,
        isCode: parts.isCode,
        inlineText: content,
        lineCount,
        sizeLabel: formatByteSize(bytes),
        previewSnippet: previewLines.join('\n'),
      });
    }
    return '';
  });

  const paragraphs = withoutInline
    .split(/\r?\n\r?\n/)
    .map(part => part.trim())
    .filter(Boolean);

  let replyQuote: string | null = null;
  const keptParagraphs: string[] = [];
  const seenPaths = new Set<string>();

  for (let i = 0; i < paragraphs.length; i++) {
    const para = paragraphs[i];
    if (!options?.preserveBodyMarkers && i === 0 && para.startsWith('> ') && !para.includes('\n') && (paragraphs.length > 1 || inlineFiles.length > 0)) {
      const quote = para.slice(2).trim();
      if (quote) {
        replyQuote = quote;
        continue;
      }
    }
    const tokens = tokenizeUserBodyText(para, catalog);
    if (tokens.some(token => token.kind === 'file')
      && tokens.every(token => token.kind === 'file' || (token.kind === 'text' && !token.text.trim()))) {
      for (const token of tokens) {
        if (token.kind !== 'file') continue;
        const rawPath = token.path + (token.line ? `:L${token.line}` : '');
        if (!rawPath || seenPaths.has(rawPath)) continue;
        seenPaths.add(rawPath);
        const parts = extractFileDisplayParts(rawPath);
        refFiles.push({
          key: `ref-${fileIndex++}-${rawPath}`,
          name: parts.name,
          path: parts.path,
          dirHint: parts.dirHint,
          extBadge: parts.extBadge,
          isCode: parts.isCode,
          line: parts.line,
        });
      }
      continue;
    }
    keptParagraphs.push(para);
  }

  const files = [...refFiles, ...inlineFiles];

  let bodyText = keptParagraphs.join('\n\n');
  let goalInfo: ParsedGoalInfo | null = null;
  // 仅句首的 /goal 视为开启目标模式并抽离为顶部横幅，避免与横幅或正文内联标签重复展示；
  // 句中的 /goal 仍作为普通内联标签高亮，不额外插入目标模式横幅。
  const goalMatch = /^[\/／]goal(?=$|[\s)\]）】.,;:!?，。；：！？])([\s\S]*)/i.exec(bodyText);
  if (goalMatch && !options?.preserveBodyMarkers) {
    const info = resolveSlashOrSkillInfo('goal', false, catalog);
    const afterGoal = (goalMatch[1] ?? '').trim();
    const firstLine = (afterGoal.split(/\r?\n/).find(l => l.trim()) ?? '').trim();
    goalInfo = {
      description: info.description,
      summary: firstLine.slice(0, 120),
    };
    bodyText = afterGoal;
  }

  return {
    replyQuote,
    files,
    bodyText,
    goalInfo,
  };
}

function decodeQuotedFilePath(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { return JSON.parse(raw) as string; } catch { return raw; }
  }
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  return raw;
}

export function formatUserFileReference(path: string): string {
  const quoted = /[\s,;，；()（）\[\]【】"'`]/.test(path) || !looksLikeInlineFilePath(path);
  return `@${quoted ? JSON.stringify(path) : path}`;
}

export function formatUserInlineAttachment(name: string, text: string): string {
  const runs = text.match(/`{3,}/g) ?? [];
  const fence = '`'.repeat(runs.reduce((max, run) => Math.max(max, run.length + 1), 3));
  const label = (/[\]\r\n"']/.test(name) || name !== name.trim()) ? JSON.stringify(name) : name;
  // 末尾孤立 CR 不能与追加的 LF 合并后被解析器误当作围栏分隔符吞掉。
  const closingBreak = text.endsWith('\r') ? '\r\n' : '\n';
  return `[附件: ${label}]\n${fence}\n${text}${closingBreak}${fence}`;
}

function looksLikeInlineFilePath(candidate: string): boolean {
  if (!candidate || candidate.length > 260) return false;
  const { path } = splitFilePathAndLine(candidate);
  if (!path || path.startsWith('//') || path.includes('..')) return false;
  // 显式目录引用（以 / 结尾）或 Windows 反斜杠路径
  if (path.endsWith('/') || path.includes('\\')) return true;
  if (/^(?:Makefile|Dockerfile|Jenkinsfile|Procfile|LICENSE|README|Cargo\.lock)$/i.test(path.split('/').pop() ?? '')) {
    return true;
  }
  // 要求具备文件扩展名，避免把 `@tauri-apps/api`、`@types/node` 等 npm 包名误判为工作区文件
  return /\.[a-zA-Z0-9]{1,10}$/.test(path);
}

/**
 * 将用户消息正文切分为普通文本与可交互富标签（Skill / Goal / 斜杠命令 / 内联 `@文件`）。
 * 严格按已注册清单或显式前缀匹配，杜绝把「有 skill」「如发送 skill」「send skill」「$count」「/login」等普通文字误标上颜色。
 */
/** 剥离 Antigravity 首轮编排信封（仅在结构完整且带 `[TB <16位hex>]` 签名标记时剥离）。 */
export function stripTbPromptEnvelope(text: string): string {
  const open = '<user_request>\n';
  const close = '\n</user_request>\n\n<tb_orchestration_instructions>\n';
  if (!text.startsWith(open)) return text;
  const closeIdx = text.indexOf(close);
  if (closeIdx < 0) return text;
  const trailer = text.slice(closeIdx + close.length);
  const endTag = '\n\n[TB ';
  const tagIdx = trailer.lastIndexOf(endTag);
  if (tagIdx < 0 || !trailer.endsWith(']\n</tb_orchestration_instructions>')) return text;
  const hexTag = trailer.slice(tagIdx + endTag.length, trailer.length - ']\n</tb_orchestration_instructions>'.length);
  if (!/^[0-9a-f]{16}$/.test(hexTag)) return text;
  return text.slice(open.length, closeIdx);
}

export function tokenizeUserBodyText(
  bodyText: string,
  catalog?: SlashCatalog | null,
): UserBodySegment[] {
  if (!bodyText) return [];
  bodyText = stripTbPromptEnvelope(bodyText);

  // 命名捕获组：避免新增分支改变索引；Agent 分支放在文件 `@path` 之前，文件分支最后兜底。
  const tokenRe = /(?<slashWhole>(?:^|(?<=[\s([（【，。！？：；]))[\/／](?<slashName>[a-zA-Z][\w:.-]*)(?![\w:./\\-]))|(?:\bskill:(?<skillPrefixName>[a-zA-Z0-9_.:-]+))|(?<dollarWhole>(?:^|(?<=[\s([（【，。！？：；]))\$[a-zA-Z][a-zA-Z0-9_.:-]*(?![\w:./\\{-]))|(?<wordSkillWhole>(?<![a-zA-Z0-9_.:-])(?<wordBefore>[a-zA-Z][a-zA-Z0-9_.:-]{0,48})\s+skill\b)|(?<inlineAgentWhole>(?:^|(?<=[\s([（【，。！？：；]))agent:(?<inlineAgent>claude|antigravity|codex|agy)(?![\w:.-])(?:\/(?<inlineModel>[^\s,;，；)）\]】"'`]+))?)|(?<headAgentWhole>(?:^|(?<=[\s([（【，。！？：；]))@(?<headAgent>claude|antigravity|codex)(?::(?<headModel>[^\s,;，；)）\]】"'`]+))?)(?![\w:./\\-])|(?<fileWhole>(?:^|(?<=[\s([（【，。！？：；]))@(?<filePath>"(?:\\.|[^"\\])*"|'[^'\r\n]*'|[^\s,;，；)）\]】"'`]+))/gi;

  const segments: UserBodySegment[] = [];
  let lastIndex = 0;

  const pushPlainText = (str: string) => {
    if (!str) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === 'text') {
      prev.text += str;
    } else {
      segments.push({ kind: 'text', text: str });
    }
  };

  const buildAgentSegment = (raw: string, agent: string, model?: string): UserBodySegment => {
    const canonical = (agent.toLowerCase() === 'agy' ? 'antigravity' : agent.toLowerCase()) as 'claude' | 'codex' | 'antigravity';
    const label = canonical === 'antigravity' ? 'Antigravity' : canonical === 'claude' ? 'Claude' : 'Codex';
    const modelLabel = model?.trim() || '';
    return {
      kind: 'agent',
      raw,
      agent: canonical,
      model: modelLabel || undefined,
      label: modelLabel ? `${label} · ${modelLabel}` : label,
      description: `指定由 ${label}${modelLabel ? `（模型 ${modelLabel}）` : ''} 处理的跨引擎任务标记`,
    };
  };

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(bodyText)) !== null) {
    const full = match[0];
    const start = match.index;
    if (start > lastIndex) {
      pushPlainText(bodyText.slice(lastIndex, start));
    }
    const g = match.groups ?? {};
    const dollarName = g.dollarWhole ? (g.dollarWhole.match(/\$([a-zA-Z][a-zA-Z0-9_.:-]*)/)?.[1] ?? '') : '';

    if (g.slashWhole) {
      const slashName = g.slashName;
      const info = resolveSlashOrSkillInfo(slashName, false, catalog);
      if (!info.isKnownCommand) {
        pushPlainText(full);
      } else {
        segments.push({ kind: info.kind, raw: full, name: info.name, description: info.description });
      }
    } else if (g.skillPrefixName) {
      const info = resolveSlashOrSkillInfo(g.skillPrefixName, true, catalog);
      segments.push({ kind: 'skill', raw: full, name: info.name, description: info.description });
    } else if (g.dollarWhole) {
      const info = resolveSlashOrSkillInfo(dollarName, true, catalog);
      if (!info.isKnownSkill) {
        pushPlainText(full);
      } else {
        segments.push({ kind: 'skill', raw: full, name: info.name, description: info.description });
      }
    } else if (g.wordSkillWhole) {
      const info = resolveSlashOrSkillInfo(g.wordBefore, true, catalog);
      if (!info.isKnownSkill) {
        pushPlainText(full);
      } else {
        segments.push({ kind: 'skill', raw: full, name: info.name, description: info.description });
      }
    } else if (g.inlineAgentWhole) {
      segments.push(buildAgentSegment(full, g.inlineAgent, g.inlineModel));
    } else if (g.headAgentWhole) {
      segments.push(buildAgentSegment(full, g.headAgent, g.headModel));
    } else if (g.fileWhole) {
      const explicitlyQuoted = g.filePath.startsWith('"') || g.filePath.startsWith("'");
      const rawPath = explicitlyQuoted ? g.filePath : g.filePath.replace(/[.!?。！？：]+$/u, '');
      const candidatePath = decodeQuotedFilePath(rawPath);
      if (!candidatePath || (!explicitlyQuoted && !looksLikeInlineFilePath(candidatePath))) {
        pushPlainText(full);
      } else {
        const parts = extractFileDisplayParts(candidatePath);
        segments.push({
          kind: 'file',
          raw: `@${rawPath}`,
          path: parts.path,
          name: parts.name,
          dirHint: parts.dirHint,
          extBadge: parts.extBadge,
          isCode: parts.isCode,
          line: parts.line,
        });
        pushPlainText(full.slice(rawPath.length + 1));
      }
    } else {
      pushPlainText(full);
    }

    lastIndex = start + full.length;
  }

  if (lastIndex < bodyText.length) {
    pushPlainText(bodyText.slice(lastIndex));
  }

  return segments;
}
