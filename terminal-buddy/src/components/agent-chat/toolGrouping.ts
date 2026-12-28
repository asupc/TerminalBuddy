import type { AiMessage } from '../../services/tauri';

export type ToolCategory = 'explore' | 'command' | 'edit' | 'subagent' | 'generic';

export interface PairedToolCall {
  /** 稳定 React key（优先调用消息 id）。 */
  id: string;
  toolUseId: string | null;
  toolName: string;
  category: ToolCategory;
  /** 单行可读摘要（文件路径、命令首行、检索词、描述等，已缩短项目前缀）。 */
  summary: string;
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
  /** 执行状态：running 仅用于活跃会话末尾尚未收到结果的调用。 */
  status: 'running' | 'done' | 'error';
}

export type ToolDisplayItem =
  | { kind: 'exploreGroup'; id: string; items: PairedToolCall[] }
  | { kind: 'single'; item: PairedToolCall };

const EXPLORE_TOOLS = new Set([
  'Read',
  'FileRead',
  'Glob',
  'Grep',
  'LS',
  'ListDir',
  'Find',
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
  'NotebookEdit',
  '文件变更',
]);

const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/');
}

export function shortenProjectPath(text: string, projectPath?: string): string {
  if (!projectPath || !text) return text;
  const normProj = normalizeSlashes(projectPath).replace(/\/+$/, '');
  if (!normProj) return text;
  const normText = normalizeSlashes(text);
  const lowerProj = normProj.toLowerCase();
  const lowerText = normText.toLowerCase();
  const idx = lowerText.indexOf(`${lowerProj}/`);
  if (idx >= 0) {
    return `${normText.slice(0, idx)}${normText.slice(idx + normProj.length + 1)}`;
  }
  return text;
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

export function classifyToolName(toolName: string, messageId: string): ToolCategory {
  if (SUBAGENT_TOOLS.has(toolName)) return 'subagent';
  if (EXPLORE_TOOLS.has(toolName)) return 'explore';
  if (EDIT_TOOLS.has(toolName)) return 'edit';
  if (COMMAND_TOOLS.has(toolName)) return 'command';
  // Codex 命令执行消息 id 形如 `{turn}-item-{id}`，标题即命令本身
  if (messageId.includes('-item-') && !toolName.startsWith('协作任务')) return 'command';
  return 'generic';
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

function buildSummary(
  toolName: string,
  category: ToolCategory,
  inputObj: Record<string, unknown> | null,
  rawInput: string,
  projectPath?: string,
): { summary: string; description: string } {
  const description = pickStr(inputObj, ['description']);
  if (category === 'subagent') {
    const name = pickStr(inputObj, ['subagent_type', 'name']) || '子代理';
    return { summary: name, description };
  }
  if (category === 'command') {
    const cmd = pickStr(inputObj, ['command']) || (toolName !== 'Bash' && toolName !== '执行命令' ? toolName : '');
    const firstLine = (cmd || rawInput.split('\n')[0] || '').trim();
    return {
      summary: shortenProjectPath(firstLine, projectPath).slice(0, 160),
      description,
    };
  }
  if (category === 'edit') {
    const path = pickStr(inputObj, ['file_path', 'path']);
    if (path) {
      return { summary: shortenProjectPath(path, projectPath), description };
    }
    // Codex 文件变更：rawInput 为数组 JSON
    if (toolName === '文件变更' && rawInput.trim().startsWith('[')) {
      try {
        const arr = JSON.parse(rawInput) as { path?: string; filePath?: string }[];
        const paths = arr.map(item => item.path || item.filePath || '').filter(Boolean);
        if (paths.length === 1) return { summary: shortenProjectPath(paths[0], projectPath), description };
        if (paths.length > 1) return { summary: `${shortenProjectPath(paths[0], projectPath)} 等 ${paths.length} 个文件`, description };
      } catch {
        // 忽略解析失败
      }
    }
    return { summary: toolName, description };
  }
  if (category === 'explore') {
    const primary = pickStr(inputObj, ['file_path', 'path', 'pattern', 'query', 'url']);
    const secondary = primary && inputObj && typeof inputObj.path === 'string' && primary !== inputObj.path
      ? shortenProjectPath(inputObj.path, projectPath)
      : '';
    const shortPrimary = shortenProjectPath(primary, projectPath);
    return {
      summary: secondary ? `${shortPrimary} · ${secondary}` : shortPrimary,
      description,
    };
  }
  const fallback = pickStr(inputObj, ['file_path', 'path', 'command', 'pattern', 'query', 'url', 'prompt'])
    || description;
  return {
    summary: shortenProjectPath(fallback, projectPath).slice(0, 160),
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
        summary: firstLine,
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
    const rawToolName = (newline >= 0 ? msg.text.slice(0, newline) : msg.text).trim() || '工具调用';
    const rawInput = newline >= 0 ? msg.text.slice(newline + 1) : '';
    const inputObj = tryParseJsonObject(rawInput);
    const isAcpTool = msg.id.includes(':tool:') || /（(?:等待中|执行中|已完成|失败)）$/.test(rawToolName);

    if (isAcpTool) {
      const acp = parseAcpToolText(rawToolName, rawInput);
      let category = classifyToolName(acp.title, msg.id);
      if (acp.command && category === 'generic') category = 'command';
      const effectiveInput: Record<string, unknown> | null = acp.command
        ? { ...(inputObj ?? {}), command: acp.command }
        : inputObj;
      const { summary, description } = buildSummary(
        acp.title,
        category,
        effectiveInput,
        acp.command ? '' : rawInput,
        projectPath,
      );
      const running = Boolean(msg.toolRunning);
      const isErr = acp.failed || (!running && detectResultError(acp.output || null));
      const entry: PairedToolCall = {
        id: msg.id,
        toolUseId: parsedId.toolUseId,
        toolName: acp.title,
        category,
        summary,
        description,
        inputObj: effectiveInput,
        rawInput: acp.command ? '' : rawInput,
        // 已完成但无输出的 ACP 调用保留空串：非 null 可避免被尾部 isTailRunning 误判为执行中。
        resultText: running ? null : acp.output,
        liveOutput: running ? acp.output || null : null,
        commandText: category === 'command' ? (acp.command || summary) : null,
        callMessage: msg,
        isError: isErr,
        status: isErr ? 'error' : (running ? 'running' : 'done'),
      };
      if (parsedId.toolUseId) byToolId.set(parsedId.toolUseId, entry);
      result.push(entry);
      continue;
    }

    const toolName = rawToolName;
    const category = classifyToolName(toolName, msg.id);
    const { summary, description } = buildSummary(toolName, category, inputObj, rawInput, projectPath);
    const isCodexInlineOutput = parsedId.role === 'other' && category === 'command' && !inputObj && rawInput.length > 0;
    const initialResult = isCodexInlineOutput ? rawInput : null;
    const isErr = !msg.toolRunning && detectResultError(initialResult);
    const fullCommand = category === 'command'
      ? (fullCommandFromInput(inputObj) || summary)
      : null;

    const entry: PairedToolCall = {
      id: msg.id,
      toolUseId: parsedId.toolUseId,
      toolName,
      category,
      summary,
      description,
      inputObj,
      rawInput: isCodexInlineOutput ? '' : rawInput,
      resultText: initialResult,
      liveOutput: null,
      commandText: fullCommand,
      callMessage: msg,
      isError: isErr,
      status: isErr ? 'error' : (msg.toolRunning ? 'running' : 'done'),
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

  // 会话仍在执行时，尾部尚未收到 result 的非子代理调用标为 running
  if (isTailRunning && result.length > 0) {
    for (let i = result.length - 1; i >= 0; i--) {
      const item = result[i];
      if (item.resultText == null && item.toolUseId && item.category !== 'subagent') {
        item.status = 'running';
      } else if (item.resultText != null) {
        break;
      }
    }
  }

  return result;
}

/**
 * 将配对后的工具调用按语义归并展示项：
 * - 连续相邻的、无错误的只读探索类工具（Read/Glob/Grep/LS/Web*）聚合成一条紧凑 `exploreGroup`；
 * - Bash 命令、文件编辑、子代理派发、报错调用和其他工具保持各自独立卡片。
 */
export function groupPairedToolCalls(calls: readonly PairedToolCall[]): ToolDisplayItem[] {
  const output: ToolDisplayItem[] = [];
  for (const call of calls) {
    const canFoldExplore = call.category === 'explore' && !call.isError;
    if (canFoldExplore) {
      const last = output[output.length - 1];
      if (last?.kind === 'exploreGroup') {
        last.items.push(call);
        continue;
      }
      output.push({ kind: 'exploreGroup', id: `explore-${call.id}`, items: [call] });
      continue;
    }
    output.push({ kind: 'single', item: call });
  }
  return output;
}

/** 为一组只读探索工具生成简洁可读的标题（如「已浏览 4 个文件」「已执行 3 次检索」）。 */
export function formatExploreGroupLabel(items: readonly PairedToolCall[]): string {
  const reads = items.filter(i => i.toolName === 'Read' || i.toolName === 'FileRead').length;
  const searches = items.filter(i => i.toolName === 'Grep' || i.toolName === 'Glob' || i.toolName === 'Find' || i.toolName === 'WebSearch').length;
  const isRunning = items.some(i => i.status === 'running');
  if (items.length === 1) {
    const only = items[0];
    if (only.toolName === 'Read' || only.toolName === 'FileRead') {
      return isRunning ? `正在读取 ${only.summary || '文件'}` : `读取 ${only.summary || '文件'}`;
    }
    if (only.toolName === 'Grep') {
      return isRunning ? `正在搜索 ${only.summary}` : `搜索 ${only.summary}`;
    }
    if (only.toolName === 'Glob' || only.toolName === 'Find') {
      return isRunning ? `正在查找 ${only.summary}` : `查找 ${only.summary}`;
    }
    return `${only.toolName}${only.summary ? ` · ${only.summary}` : ''}`;
  }
  const parts: string[] = [];
  if (reads > 0) parts.push(`读取 ${reads} 个文件`);
  if (searches > 0) parts.push(`${searches} 次检索`);
  const rest = items.length - reads - searches;
  if (rest > 0) parts.push(`${rest} 项浏览`);
  const prefix = isRunning ? '正在探索：' : '已探索：';
  return `${prefix}${parts.join('、')}`;
}
