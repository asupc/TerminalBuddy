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
  'Terminal',
  'RunCommand',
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

/** 从消息 id 解析 tool_use_id 与调用/结果角色。 */
export function parseToolMessageId(id: string): { role: 'call' | 'result' | 'other'; toolUseId: string | null } {
  // 主线程：`{turn}-tool-{toolId}` / `{turn}-result-{toolId}`
  // 子代理：`{turn}-sub-tool-{parent}-{toolId}` / `{turn}-sub-result-{parent}-{toolId}`
  const subToolIdx = id.lastIndexOf('-sub-tool-');
  if (subToolIdx >= 0) {
    const rest = id.slice(subToolIdx + '-sub-tool-'.length);
    const sep = rest.indexOf('-');
    const toolUseId = sep >= 0 ? rest.slice(sep + 1) : rest;
    return { role: 'call', toolUseId: toolUseId || null };
  }
  const subResIdx = id.lastIndexOf('-sub-result-');
  if (subResIdx >= 0) {
    const rest = id.slice(subResIdx + '-sub-result-'.length);
    const sep = rest.indexOf('-');
    const toolUseId = sep >= 0 ? rest.slice(sep + 1) : rest;
    return { role: 'result', toolUseId: toolUseId || null };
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

/**
 * 将一组工具消息中的 call 与 result 按 toolUseId 配对为结构化生命周期条目。
 * - `isTailRunning`：当该工具组位于正在执行的会话末尾时，尚无 result 的调用标记为 `running`。
 */
export function pairToolMessages(
  messages: readonly AiMessage[],
  options: { projectPath?: string; isTailRunning?: boolean } = {},
): PairedToolCall[] {
  const { projectPath, isTailRunning = false } = options;
  const result: PairedToolCall[] = [];
  const byToolId = new Map<string, PairedToolCall>();

  for (const msg of messages) {
    const parsedId = parseToolMessageId(msg.id);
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
        callMessage: msg,
        isError: isErr,
        status: isErr ? 'error' : 'done',
      });
      continue;
    }

    const newline = msg.text.indexOf('\n');
    const toolName = (newline >= 0 ? msg.text.slice(0, newline) : msg.text).trim() || '工具调用';
    const rawInput = newline >= 0 ? msg.text.slice(newline + 1) : '';
    const inputObj = tryParseJsonObject(rawInput);
    const category = classifyToolName(toolName, msg.id);
    const { summary, description } = buildSummary(toolName, category, inputObj, rawInput, projectPath);
    const isCodexInlineOutput = parsedId.role === 'other' && category === 'command' && !inputObj && rawInput.length > 0;
    const initialResult = isCodexInlineOutput ? rawInput : null;
    const isErr = detectResultError(initialResult);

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
      callMessage: msg,
      isError: isErr,
      status: isErr ? 'error' : 'done',
    };
    if (parsedId.toolUseId) {
      byToolId.set(parsedId.toolUseId, entry);
    }
    result.push(entry);
  }

  // 会话仍在执行时，尾部尚未收到 result 的非子代理/非内联输出调用标为 running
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
