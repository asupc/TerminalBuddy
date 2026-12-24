import type { AiMessage } from '../../services/tauri';

export type ToolCategory = 'explore' | 'command' | 'edit' | 'plan' | 'subagent' | 'generic';

export type ToolActionKind = 'read' | 'search' | 'command' | 'edit' | 'plan' | 'subagent' | 'tool';

export interface PairedToolCall {
  /** 稳定 React key（优先调用消息 id）。 */
  id: string;
  toolUseId: string | null;
  /** 清洗后的工具名（已去除 ACP 状态后缀）。 */
  toolName: string;
  category: ToolCategory;
  /** 细粒度动作类型，用于语义图标与聚合摘要文案。 */
  actionKind: ToolActionKind;
  /** 单行可读摘要（文件路径、命令首行、检索词、描述等，已缩短项目前缀）。 */
  summary: string;
  /** 完整命令文本（仅命令类工具使用，供复制与展开详情）。 */
  fullCommand: string;
  /** 可选补充说明（如 Bash 的 description 或 Task 的 description）。 */
  description: string;
  /** 解析后的 JSON 入参对象（如有）。 */
  inputObj: Record<string, unknown> | null;
  /** 原始入参正文（换行之后）。 */
  rawInput: string;
  /** 配对到的 tool_result 文本（或 Codex 命令聚合输出）。 */
  resultText: string | null;
  /** 命令执行期间由 progress 事件实时推送的累计输出（结果到达后优先展示 resultText）。 */
  liveOutput: string | null;
  /** 完整命令文本（优先取入参 command，未被单行摘要截断）。 */
  commandText: string | null;
  /** 对应的原始调用消息（供提取行内 Diff 或回退展示）。 */
  callMessage: AiMessage;
  /** 是否出现明显执行错误。 */
  isError: boolean;
  /** 执行状态：running 仅用于活跃会话末尾尚未收到结果的调用或显式执行中条目。 */
  status: 'running' | 'done' | 'error';
  /** 调用耗时（毫秒，若有起止时间戳则可展示）。 */
  durationMs?: number;
}

export type ToolDisplayItem =
  | { kind: 'workLog'; id: string; items: PairedToolCall[] }
  | { kind: 'exploreGroup'; id: string; items: PairedToolCall[] }
  | { kind: 'single'; item: PairedToolCall };

const EXPLORE_READ_TOOLS = new Set([
  'Read',
  'FileRead',
  'ReadFile',
  'ViewFile',
  'OpenFile',
]);

const EXPLORE_SEARCH_TOOLS = new Set([
  'Glob',
  'Grep',
  'LS',
  'ListDir',
  'Find',
  'FindFiles',
  'Search',
  'Ripgrep',
  'WebFetch',
  'WebSearch',
]);

const COMMAND_TOOLS = new Set([
  'Bash',
  'Shell',
  'shell',
  'bash',
  'PowerShell',
  'Terminal',
  'RunCommand',
  'run_command',
  'execute_command',
  'ExecuteCommand',
  'run_shell_command',
  'exec_command',
  'BashOutput',
  '执行命令',
]);

const EDIT_TOOLS = new Set([
  'Edit',
  'FileEdit',
  'MultiEdit',
  'Write',
  'FileWrite',
  'WriteFile',
  'NotebookEdit',
  'ApplyPatch',
  'ReplaceFile',
  '文件变更',
]);

const PLAN_TOOLS = new Set([
  'TodoWrite',
  'UpdatePlan',
  'update_plan',
  'update_steps',
  'task_boundary',
]);

const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);

/** 识别 ACP 后端拼接在工具标题末尾的状态后缀（如 `（已完成）`、`（执行中）`、`（失败）`）。 */
const ACP_STATUS_SUFFIX_RE = /\s*(?:（(等待中|执行中|已完成|失败)）|\((pending|in_progress|running|completed|failed)\))\s*$/i;

/** 识别 Antigravity / PowerShell / Unix 的只读搜索或列目录命令。 */
const READONLY_SEARCH_CMD_RE = /^(?:Get-ChildItem|Select-String|rg|grep|egrep|fgrep|find|fd|ls|dir|tree|git\s+(?:status|log|diff|show|branch|grep))\b/i;

/** 识别只读文件查看命令。 */
const READONLY_FILE_CMD_RE = /^(?:Get-Content|cat|head|tail|sed\s+-n|wc)\b/i;

/** 识别常见 Shell/构建命令前缀（用于无工具名封装、直接把命令作为标题的场景）。 */
const SHELL_CMD_HEAD_RE = /^(?:cd|pushd|popd|cargo|rustc|npm|pnpm|yarn|npx|bun|node|deno|python|python3|pip|pytest|uv|go|dotnet|make|cmake|ninja|msbuild|pwsh|powershell|cmd|sh|bash|zsh|git|gh|docker|kubectl|curl|wget|tsc|vite|tauri|eslint|prettier|biome|vitest|jest|echo|export|set|env|mkdir|rm|cp|mv|chmod|chown|tar|zip|unzip|Test-Path|Set-Location|Remove-Item|Copy-Item|Move-Item|New-Item)\b/i;

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/');
}

/** 归一化 `/D:/path` 这类带前导斜杠的 Windows 绝对路径。 */
export function normalizeLeadingDriveSlash(value: string): string {
  return value.replace(/(^|[\s"'`([,])\/([A-Za-z]:[\\/])/g, '$1$2');
}

export function shortenProjectPath(text: string, projectPath?: string): string {
  if (!text) return text;
  const cleaned = normalizeLeadingDriveSlash(text);
  if (!projectPath) return cleaned;
  const normProj = normalizeLeadingDriveSlash(normalizeSlashes(projectPath)).replace(/\/+$/, '');
  if (!normProj) return cleaned;

  // 支持同一段文本里出现多次项目路径（例如 PowerShell `-Path D:\proj\a, D:\proj\b`），并兼容 `\` 和 `/`
  const escaped = normProj
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\//g, '[\\\\/]');
  const prefixRe = new RegExp(`${escaped}[\\\\/]`, 'gi');
  const shortened = cleaned.replace(prefixRe, '');
  if (shortened !== cleaned) {
    return normalizeSlashes(shortened);
  }
  return cleaned;
}

function extractAcpStatusSuffix(rawTitle: string): {
  cleanTitle: string;
  explicitStatus: PairedToolCall['status'] | null;
} {
  const match = rawTitle.match(ACP_STATUS_SUFFIX_RE);
  if (!match) return { cleanTitle: rawTitle.trim(), explicitStatus: null };
  const token = (match[1] || match[2] || '').toLowerCase();
  let explicitStatus: PairedToolCall['status'] | null = null;
  if (token === '等待中' || token === '执行中' || token === 'pending' || token === 'in_progress' || token === 'running') {
    explicitStatus = 'running';
  } else if (token === '失败' || token === 'failed') {
    explicitStatus = 'error';
  } else if (token === '已完成' || token === 'completed') {
    explicitStatus = 'done';
  }
  const cleanTitle = rawTitle.slice(0, match.index).trim();
  return { cleanTitle: cleanTitle || rawTitle.trim(), explicitStatus };
}

/** 从消息 id 解析 tool_use_id 与调用/结果/实时进度角色；可选传入 subagentKey 精确剥离含 `-` 的 parent 前缀。 */
export function parseToolMessageId(id: string, subagentKey?: string | null): { role: 'call' | 'result' | 'progress' | 'other'; toolUseId: string | null } {
  const knownParent = subagentKey && subagentKey.includes(':')
    ? subagentKey.slice(subagentKey.indexOf(':') + 1)
    : '';
  const extractSubToolId = (rest: string): string | null => {
    if (knownParent && rest.startsWith(`${knownParent}-`)) {
      return rest.slice(knownParent.length + 1) || null;
    }
    const sep = rest.indexOf('-');
    const toolUseId = sep >= 0 ? rest.slice(sep + 1) : rest;
    return toolUseId || null;
  };
  // 主线程：`{turn}-tool-{toolId}` / `{turn}-result-{toolId}` / `{turn}-progress-{toolId}`
  // 子代理：`{turn}-sub-tool-{parent}-{toolId}` / `{turn}-sub-result-{parent}-{toolId}` / `{turn}-sub-progress-{parent}-{toolId}`
  const subProgIdx = id.lastIndexOf('-sub-progress-');
  if (subProgIdx >= 0) {
    return { role: 'progress', toolUseId: extractSubToolId(id.slice(subProgIdx + '-sub-progress-'.length)) };
  }
  const subToolIdx = id.lastIndexOf('-sub-tool-');
  if (subToolIdx >= 0) {
    return { role: 'call', toolUseId: extractSubToolId(id.slice(subToolIdx + '-sub-tool-'.length)) };
  }
  const subResIdx = id.lastIndexOf('-sub-result-');
  if (subResIdx >= 0) {
    return { role: 'result', toolUseId: extractSubToolId(id.slice(subResIdx + '-sub-result-'.length)) };
  }
  const progIdx = id.lastIndexOf('-progress-');
  if (progIdx >= 0) {
    const toolUseId = id.slice(progIdx + '-progress-'.length);
    return { role: 'progress', toolUseId: toolUseId || null };
  }
  const toolIdx = id.lastIndexOf('-tool-');
  if (toolIdx >= 0) {
    const toolUseId = id.slice(toolIdx + '-tool-'.length);
    return { role: 'call', toolUseId: toolUseId || null };
  }
  const resIdx = id.lastIndexOf('-result-');
  if (resIdx >= 0) {
    const toolUseId = id.slice(resIdx + '-result-'.length);
    return { role: 'result', toolUseId: toolUseId || null };
  }
  // ACP 工具消息 id 形如 `{turn}:tool:{toolCallId}`，更新覆盖同一条消息。
  const acpIdx = id.lastIndexOf(':tool:');
  if (acpIdx > 0) {
    const toolUseId = id.slice(acpIdx + ':tool:'.length);
    return { role: 'call', toolUseId: toolUseId || null };
  }
  return { role: 'other', toolUseId: null };
}

function classifyToolDetailed(
  cleanTitle: string,
  messageId: string,
  rawInput: string,
): { category: ToolCategory; actionKind: ToolActionKind; displayName: string; inlineArg: string } {
  if (SUBAGENT_TOOLS.has(cleanTitle)) {
    return { category: 'subagent', actionKind: 'subagent', displayName: cleanTitle, inlineArg: '' };
  }
  if (PLAN_TOOLS.has(cleanTitle) || /^Run\s+(?:update_steps|update_plan|task_boundary)\b/i.test(cleanTitle)) {
    return { category: 'plan', actionKind: 'plan', displayName: '更新计划', inlineArg: '' };
  }
  if (EXPLORE_READ_TOOLS.has(cleanTitle)) {
    return { category: 'explore', actionKind: 'read', displayName: '读取', inlineArg: '' };
  }
  if (EXPLORE_SEARCH_TOOLS.has(cleanTitle)) {
    return { category: 'explore', actionKind: 'search', displayName: cleanTitle, inlineArg: '' };
  }
  if (EDIT_TOOLS.has(cleanTitle)) {
    return { category: 'edit', actionKind: 'edit', displayName: cleanTitle, inlineArg: '' };
  }
  if (COMMAND_TOOLS.has(cleanTitle)) {
    return { category: 'command', actionKind: 'command', displayName: '命令', inlineArg: '' };
  }

  // Antigravity ACP 文件读取：`File /D:/github/...` 或 `Read /D:/...` / `View /D:/...`
  const filePrefixMatch = cleanTitle.match(/^(?:File|Read|View|Open)\s+(.+)$/i);
  if (filePrefixMatch) {
    const target = filePrefixMatch[1].trim();
    if (/[\\/.]/.test(target)) {
      return { category: 'explore', actionKind: 'read', displayName: '读取', inlineArg: target };
    }
  }

  // Antigravity ACP 编辑类标题：`Edit /D:/...` / `Write /D:/...` / `Modify /D:/...` 或正文带 `修改文件：`
  const editPrefixMatch = cleanTitle.match(/^(?:Edit|Write|Create|Modify|Patch|Update File|修改文件|写入文件)\s+(.+)$/i);
  if (editPrefixMatch && /[\\/.]/.test(editPrefixMatch[1])) {
    return { category: 'edit', actionKind: 'edit', displayName: cleanTitle.split(/\s+/)[0], inlineArg: editPrefixMatch[1].trim() };
  }
  if (rawInput.includes('修改文件：')) {
    return { category: 'edit', actionKind: 'edit', displayName: '修改', inlineArg: cleanTitle };
  }

  // 只读搜索 / 列目录命令（PowerShell Get-ChildItem / Select-String 或 Unix rg / grep / find / ls）
  if (READONLY_SEARCH_CMD_RE.test(cleanTitle)) {
    return { category: 'explore', actionKind: 'search', displayName: '检索', inlineArg: cleanTitle };
  }
  if (READONLY_FILE_CMD_RE.test(cleanTitle)) {
    return { category: 'explore', actionKind: 'read', displayName: '读取', inlineArg: cleanTitle };
  }

  // Antigravity `Run <something>` 形式
  const runPrefixMatch = cleanTitle.match(/^Run\s+(.+)$/i);
  if (runPrefixMatch) {
    const target = runPrefixMatch[1].trim();
    if (READONLY_SEARCH_CMD_RE.test(target)) {
      return { category: 'explore', actionKind: 'search', displayName: '检索', inlineArg: target };
    }
    return { category: 'command', actionKind: 'command', displayName: '运行', inlineArg: target };
  }

  // 直接以 Shell/构建命令开头的标题（如 `cd D:\...; cargo --version`）或正文首行为 `$ <cmd>`
  if (SHELL_CMD_HEAD_RE.test(cleanTitle) || rawInput.trimStart().startsWith('$ ')) {
    return { category: 'command', actionKind: 'command', displayName: '命令', inlineArg: cleanTitle };
  }

  // Codex 命令执行消息 id 形如 `{turn}-item-{id}`，标题即命令本身
  if (messageId.includes('-item-') && !cleanTitle.startsWith('协作任务')) {
    return { category: 'command', actionKind: 'command', displayName: '命令', inlineArg: cleanTitle };
  }

  return { category: 'generic', actionKind: 'tool', displayName: cleanTitle, inlineArg: '' };
}

export function classifyToolName(toolName: string, messageId: string): ToolCategory {
  const { cleanTitle } = extractAcpStatusSuffix(toolName);
  return classifyToolDetailed(cleanTitle, messageId, '').category;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function pickStr(obj: Record<string, unknown> | null, keys: string[]): string {
  if (!obj) return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.replace(/\s+/g, ' ').trim();
    }
  }
  return '';
}

function detectResultError(resultText: string | null): boolean {
  if (!resultText) return false;
  const head = resultText.slice(0, 240).trim();
  return /^(Error:|Exit code [1-9]|Command failed|Permission denied|ENOENT|EACCES|<tool_use_error>)/i.test(head);
}

/** 提炼长 PowerShell / Shell 检索命令的单行可读摘要。 */
function condenseSearchCommand(cmd: string, projectPath?: string): string {
  const shortened = shortenProjectPath(cmd, projectPath).replace(/\s+/g, ' ').trim();
  // Select-String -Path <path> -Pattern '<pat>' ...
  if (/^Select-String\b/i.test(shortened)) {
    const patternMatch = shortened.match(/-Pattern\s+(?:'([^']+)'|"([^"]+)"|(\S+))/i);
    const pathMatch = shortened.match(/-Path\s+([^-\s][^|]*?)(?=\s+-|\s*\||$)/i);
    const pattern = patternMatch?.[1] || patternMatch?.[2] || patternMatch?.[3] || '';
    const pathPart = pathMatch?.[1]?.trim() || '';
    if (pattern && pathPart) return `搜索 "${pattern}" · ${pathPart}`.slice(0, 140);
    if (pattern) return `搜索 "${pattern}"`.slice(0, 140);
  }
  // Get-ChildItem -Path <path> ... | Select-String ...
  if (/^Get-ChildItem\b/i.test(shortened)) {
    const pathMatch = shortened.match(/-Path\s+([^-\s][^|]*?)(?=\s+-|\s*\||$)/i);
    const includeMatch = shortened.match(/-Include\s+([^\s|]+)/i);
    const pathPart = pathMatch?.[1]?.trim() || '';
    if (/\|\s*Select-String\b/i.test(shortened)) {
      return `递归搜索 ${pathPart || '目录'}${includeMatch ? ` (${includeMatch[1]})` : ''}`.slice(0, 140);
    }
    if (pathPart) {
      return `列出 ${pathPart}${includeMatch ? ` (${includeMatch[1]})` : ''}`.slice(0, 140);
    }
  }
  return shortened.slice(0, 140);
}

/** 清理命令前缀中多余的 `cd <项目路径>; `，只保留核心执行命令。 */
function condenseShellCommand(cmd: string, projectPath?: string): string {
  let text = shortenProjectPath(cmd, projectPath).replace(/\s+/g, ' ').trim();
  if (projectPath) {
    const normProj = normalizeLeadingDriveSlash(normalizeSlashes(projectPath)).replace(/\/+$/, '');
    if (normProj) {
      const escaped = normProj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\//g, '[\\\\/]');
      // `cd D:\proj; <rest>` -> `<rest>`
      text = text.replace(new RegExp(`^cd\\s+["']?${escaped}["']?\\s*(?:&&|;)\\s*`, 'i'), '');
    }
  }
  return text.slice(0, 160);
}

function extractAcpRawCommand(rawInput: string): string {
  const firstLine = rawInput.split('\n')[0]?.trim() || '';
  if (firstLine.startsWith('$ ')) return firstLine.slice(2).trim();
  return '';
}

function buildSummary(
  cleanTitle: string,
  displayName: string,
  inlineArg: string,
  category: ToolCategory,
  actionKind: ToolActionKind,
  inputObj: Record<string, unknown> | null,
  rawInput: string,
  projectPath?: string,
): { summary: string; fullCommand: string; description: string } {
  const description = pickStr(inputObj, ['description']);
  if (category === 'subagent') {
    const name = pickStr(inputObj, ['subagent_type', 'name']) || '子代理';
    return { summary: name, fullCommand: '', description };
  }
  if (category === 'plan') {
    const detail = pickStr(inputObj, ['summary', 'explanation', 'status']) || description;
    return { summary: detail || '同步任务步骤', fullCommand: '', description: '' };
  }
  if (category === 'command') {
    const rawCmd = pickStr(inputObj, ['command'])
      || extractAcpRawCommand(rawInput)
      || inlineArg
      || (!COMMAND_TOOLS.has(cleanTitle) ? cleanTitle : '');
    const firstLine = (rawCmd || rawInput.split('\n')[0] || '').trim();
    return {
      summary: condenseShellCommand(firstLine, projectPath),
      fullCommand: rawCmd || firstLine,
      description,
    };
  }
  if (category === 'edit') {
    const path = pickStr(inputObj, ['file_path', 'path']) || inlineArg;
    if (path) {
      return { summary: shortenProjectPath(path, projectPath), fullCommand: '', description };
    }
    // Codex 文件变更：rawInput 为数组 JSON
    if (cleanTitle === '文件变更' && rawInput.trim().startsWith('[')) {
      try {
        const arr = JSON.parse(rawInput) as { path?: string; filePath?: string }[];
        const paths = arr.map(item => item.path || item.filePath || '').filter(Boolean);
        if (paths.length === 1) return { summary: shortenProjectPath(paths[0], projectPath), fullCommand: '', description };
        if (paths.length > 1) return { summary: `${shortenProjectPath(paths[0], projectPath)} 等 ${paths.length} 个文件`, fullCommand: '', description };
      } catch {
        // 忽略解析失败
      }
    }
    const diffLine = rawInput.split('\n').find(l => l.startsWith('修改文件：'));
    if (diffLine) {
      return { summary: shortenProjectPath(diffLine.slice('修改文件：'.length).trim(), projectPath), fullCommand: '', description };
    }
    return { summary: displayName, fullCommand: '', description };
  }
  if (category === 'explore') {
    if (inlineArg) {
      if (actionKind === 'search') {
        const rawCmd = extractAcpRawCommand(rawInput) || inlineArg;
        return {
          summary: condenseSearchCommand(rawCmd, projectPath),
          fullCommand: rawCmd,
          description,
        };
      }
      return {
        summary: shortenProjectPath(inlineArg, projectPath),
        fullCommand: '',
        description,
      };
    }
    const primary = pickStr(inputObj, ['file_path', 'path', 'pattern', 'query', 'url']);
    const secondary = primary && inputObj && typeof inputObj.path === 'string' && primary !== inputObj.path
      ? shortenProjectPath(inputObj.path, projectPath)
      : '';
    const shortPrimary = shortenProjectPath(primary, projectPath);
    return {
      summary: secondary ? `${shortPrimary} · ${secondary}` : shortPrimary,
      fullCommand: '',
      description,
    };
  }
  const fallback = pickStr(inputObj, ['file_path', 'path', 'command', 'pattern', 'query', 'url', 'prompt'])
    || description;
  return {
    summary: shortenProjectPath(fallback, projectPath).slice(0, 160),
    fullCommand: '',
    description: fallback === description ? '' : description,
  };
}

function fullCommandFromInput(inputObj: Record<string, unknown> | null): string {
  if (!inputObj) return '';
  for (const key of ['command', 'cmd', 'commandLine']) {
    const val = inputObj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (Array.isArray(val)) {
      const joined = val.filter((part): part is string => typeof part === 'string').join(' ');
      if (joined.trim()) return joined.trim();
    }
  }
  return '';
}

/** 解析 ACP `format_tool_call_text` 正文：`{title}（状态）\n$ 命令\n输出…`（含历史消息兼容）。 */
function parseAcpToolText(rawToolName: string, rawInput: string): {
  title: string;
  failed: boolean;
  command: string;
  output: string;
} {
  const match = rawToolName.match(/（(等待中|执行中|已完成|失败)）$/);
  const statusLabel = match?.[1] ?? '';
  const title = (match ? rawToolName.slice(0, match.index) : rawToolName).trim() || '工具调用';
  const lines = rawInput ? rawInput.split('\n') : [];
  let command = '';
  const outputLines: string[] = [];
  for (const line of lines) {
    if (!command && line.startsWith('$ ')) {
      command = line.slice(2).trim();
    } else if (line.startsWith('路径：')) {
      continue;
    } else {
      outputLines.push(line);
    }
  }
  return {
    title,
    failed: statusLabel === '失败',
    command,
    output: outputLines.join('\n').trim(),
  };
}

/**
 * 将一组工具消息中的 call、result 与实时 progress 按 toolUseId 配对为结构化生命周期条目。
 * - `isTailRunning`：当会话仍在执行时，尚无 result 的尾部调用标记为 `running`；
 * - 后端显式携带 `toolRunning` 的调用（Codex 命令、Claude shell、ACP in_progress）不依赖 `isTailRunning`。
 */
export function pairToolMessages(
  messages: readonly AiMessage[],
  options: { projectPath?: string; isTailRunning?: boolean } = {},
): PairedToolCall[] {
  const { projectPath, isTailRunning = false } = options;
  const result: PairedToolCall[] = [];
  const byToolId = new Map<string, PairedToolCall>();
  const progressByToolId = new Map<string, string>();

  for (const msg of messages) {
    const parsedId = parseToolMessageId(msg.id);
    if (parsedId.role === 'progress') {
      if (parsedId.toolUseId) progressByToolId.set(parsedId.toolUseId, msg.text);
      continue;
    }
    if (parsedId.role === 'result' && parsedId.toolUseId) {
      const existing = byToolId.get(parsedId.toolUseId);
      if (existing) {
        existing.resultText = msg.text;
        existing.isError = detectResultError(msg.text);
        existing.status = existing.isError ? 'error' : 'done';
        if (msg.createdAt && existing.callMessage.createdAt && msg.createdAt >= existing.callMessage.createdAt) {
          existing.durationMs = msg.createdAt - existing.callMessage.createdAt;
        }
        continue;
      }
      // 孤立的 tool_result（如历史截断）：兜底为普通条目，避免丢信息
      const isErr = detectResultError(msg.text);
      const firstLine = msg.text.split('\n')[0]?.trim().slice(0, 120) || '工具输出';
      result.push({
        id: msg.id,
        toolUseId: parsedId.toolUseId,
        toolName: '工具结果',
        category: 'generic',
        actionKind: 'tool',
        summary: shortenProjectPath(firstLine, projectPath),
        fullCommand: '',
        description: '',
        inputObj: null,
        rawInput: '',
        resultText: msg.text,
        liveOutput: null,
        commandText: null,
        callMessage: msg,
        isError: isErr,
        status: isErr ? 'error' : 'done',
      });
      continue;
    }

    const newline = msg.text.indexOf('\n');
    const rawTitle = (newline >= 0 ? msg.text.slice(0, newline) : msg.text).trim() || '工具调用';
    const rawInput = newline >= 0 ? msg.text.slice(newline + 1) : '';
    const { cleanTitle, explicitStatus } = extractAcpStatusSuffix(rawTitle);
    const inputObj = tryParseJsonObject(rawInput);
    const isAcpTool = msg.id.includes(':tool:') || explicitStatus !== null;

    if (isAcpTool) {
      const acp = parseAcpToolText(rawTitle, rawInput);
      const effectiveTitle = cleanTitle || acp.title;
      const detailed = classifyToolDetailed(effectiveTitle, msg.id, acp.command ? '' : rawInput);
      const category = (acp.command && detailed.category === 'generic') ? 'command' : detailed.category;
      const actionKind = (acp.command && detailed.actionKind === 'tool') ? 'command' : detailed.actionKind;
      const effectiveInput: Record<string, unknown> | null = acp.command
        ? { ...(inputObj ?? {}), command: acp.command }
        : inputObj;
      const { summary, fullCommand, description } = buildSummary(
        effectiveTitle,
        detailed.displayName,
        detailed.inlineArg,
        category,
        actionKind,
        effectiveInput,
        acp.command ? '' : rawInput,
        projectPath,
      );
      const running = Boolean(msg.toolRunning) || explicitStatus === 'running';
      const isErr = acp.failed || explicitStatus === 'error' || (!running && detectResultError(acp.output || null));
      const entry: PairedToolCall = {
        id: msg.id,
        toolUseId: parsedId.toolUseId,
        toolName: detailed.displayName,
        category,
        actionKind,
        summary,
        fullCommand: fullCommand || acp.command || '',
        description,
        inputObj: effectiveInput,
        rawInput: acp.command ? '' : rawInput,
        // 已完成但无输出的 ACP 调用保留空串：非 null 可避免被尾部 isTailRunning 误判为执行中。
        resultText: running ? null : acp.output,
        liveOutput: running ? acp.output || null : null,
        commandText: category === 'command' ? (fullCommand || acp.command || summary) : null,
        callMessage: msg,
        isError: isErr,
        status: isErr ? 'error' : (running ? 'running' : 'done'),
      };
      if (parsedId.toolUseId) byToolId.set(parsedId.toolUseId, entry);
      result.push(entry);
      continue;
    }

    const { category, actionKind, displayName, inlineArg } = classifyToolDetailed(cleanTitle, msg.id, rawInput);
    const { summary, fullCommand, description } = buildSummary(
      cleanTitle,
      displayName,
      inlineArg,
      category,
      actionKind,
      inputObj,
      rawInput,
      projectPath,
    );
    const isCodexInlineOutput = parsedId.role === 'other' && category === 'command' && !inputObj && rawInput.length > 0;
    const initialResult = isCodexInlineOutput ? rawInput : null;
    const isErr = explicitStatus === 'error' || (!msg.toolRunning && detectResultError(initialResult));
    const initialStatus: PairedToolCall['status'] = isErr
      ? 'error'
      : (msg.toolRunning || explicitStatus === 'running')
        ? 'running'
        : 'done';

    const entry: PairedToolCall = {
      id: msg.id,
      toolUseId: parsedId.toolUseId,
      toolName: displayName,
      category,
      actionKind,
      summary,
      fullCommand,
      description,
      inputObj,
      rawInput: isCodexInlineOutput ? '' : rawInput,
      resultText: initialResult,
      liveOutput: null,
      commandText: fullCommand,
      callMessage: msg,
      isError: isErr,
      status: initialStatus,
    };
    if (parsedId.toolUseId) {
      byToolId.set(parsedId.toolUseId, entry);
    }
    result.push(entry);
  }

  // 回填实时进度输出（progress 消息独立存储，不与调用入参 JSON 冲突）
  for (const [toolUseId, entry] of byToolId) {
    const live = progressByToolId.get(toolUseId);
    if (live !== undefined) entry.liveOutput = live;
  }

  // 会话仍在执行时，尾部尚未收到 result 且未显式标为 done 的非子代理调用标为 running
  if (isTailRunning && result.length > 0) {
    for (let i = result.length - 1; i >= 0; i--) {
      const item = result[i];
      if (item.status === 'running') continue;
      const hadExplicitDone = ACP_STATUS_SUFFIX_RE.test(item.callMessage.text.split('\n')[0] || '');
      if (item.resultText == null && item.toolUseId && item.category !== 'subagent' && !hadExplicitDone) {
        item.status = 'running';
      } else if (item.resultText != null || hadExplicitDone) {
        break;
      }
    }
  }

  return result;
}

/**
 * 将配对后的工具调用按语义归并展示项（借鉴 T3 Code Work Log 与 Orca 连续步骤折叠）：
 * - 报错项、正在运行项、子代理派发、文件编辑卡片保持外露；
 * - 连续 2 条及以上已完成且无错误的非编辑/非子代理步骤（读文件、检索、命令、计划、通用工具）
 *   自动聚合成一条紧凑可展开的 `workLog`，避免长任务过程刷屏；
 * - 单条纯探索调用仍以紧凑 `exploreGroup` 呈现，单条命令/通用工具以单行呈现。
 */
export function groupPairedToolCalls(calls: readonly PairedToolCall[]): ToolDisplayItem[] {
  const output: ToolDisplayItem[] = [];
  let pendingGroup: PairedToolCall[] = [];

  const flushPending = () => {
    if (pendingGroup.length === 0) return;
    if (pendingGroup.length === 1) {
      const only = pendingGroup[0];
      if (only.category === 'explore') {
        output.push({ kind: 'exploreGroup', id: `explore-${only.id}`, items: [only] });
      } else {
        output.push({ kind: 'single', item: only });
      }
    } else {
      const allExplore = pendingGroup.every(item => item.category === 'explore');
      output.push({
        kind: allExplore ? 'exploreGroup' : 'workLog',
        id: `${allExplore ? 'explore' : 'worklog'}-${pendingGroup[0].id}`,
        items: pendingGroup,
      });
    }
    pendingGroup = [];
  };

  for (const call of calls) {
    const canFoldIntoWorkLog = !call.isError
      && call.status !== 'running'
      && call.category !== 'subagent'
      && call.category !== 'edit';
    if (canFoldIntoWorkLog) {
      pendingGroup.push(call);
      continue;
    }
    flushPending();
    output.push({ kind: 'single', item: call });
  }
  flushPending();
  return output;
}

/** 为一组只读探索工具生成简洁可读的标题（如「已探索：读取 4 个文件、检索 3 次」）。 */
export function formatExploreGroupLabel(items: readonly PairedToolCall[]): string {
  const reads = items.filter(i => i.actionKind === 'read').length;
  const searches = items.filter(i => i.actionKind === 'search').length;
  const isRunning = items.some(i => i.status === 'running');
  if (items.length === 1) {
    const only = items[0];
    if (only.actionKind === 'read') {
      return isRunning ? `正在读取 ${only.summary || '文件'}` : `读取 ${only.summary || '文件'}`;
    }
    if (only.actionKind === 'search') {
      return isRunning ? `正在检索 ${only.summary}` : `检索 ${only.summary}`;
    }
    return `${only.toolName}${only.summary ? ` · ${only.summary}` : ''}`;
  }
  const parts: string[] = [];
  if (reads > 0) parts.push(`读取 ${reads} 个文件`);
  if (searches > 0) parts.push(`检索 ${searches} 次`);
  const rest = items.length - reads - searches;
  if (rest > 0) parts.push(`${rest} 项浏览`);
  const prefix = isRunning ? '正在探索：' : '已探索：';
  return `${prefix}${parts.join(' · ')}`;
}

/** 为连续混合工作流分组生成自然语言摘要（如「已执行 24 步 · 读取 15 个文件 · 检索 4 次 · 命令 2 条」）。 */
export function formatWorkLogLabel(items: readonly PairedToolCall[]): { title: string; breakdown: string } {
  let reads = 0;
  let searches = 0;
  let commands = 0;
  let plans = 0;
  let others = 0;
  for (const item of items) {
    if (item.actionKind === 'read') reads++;
    else if (item.actionKind === 'search') searches++;
    else if (item.actionKind === 'command') commands++;
    else if (item.actionKind === 'plan') plans++;
    else others++;
  }
  const parts: string[] = [];
  if (reads > 0) parts.push(`读取 ${reads} 个文件`);
  if (searches > 0) parts.push(`检索 ${searches} 次`);
  if (commands > 0) parts.push(`命令 ${commands} 条`);
  if (plans > 0) parts.push(`更新计划 ${plans} 次`);
  if (others > 0) parts.push(`其他 ${others} 步`);
  return {
    title: `已执行 ${items.length} 步`,
    breakdown: parts.join(' · '),
  };
}
