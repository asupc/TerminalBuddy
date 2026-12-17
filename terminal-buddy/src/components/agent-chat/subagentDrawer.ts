import type { AiAgent, AiMessage } from '../../services/tauri';

export interface SelectedSubagent {
  agent: AiAgent;
  key: string | null;
}

/**
 * 由 Task/Agent 的 tool_use_id 查找子代理分组键：消息的 subagentKey 是 `{turn}:{parent}`，
 * 后缀即 tool_use_id（与后端 `format!("{turn}:{parent}")` 同源）。
 */
export function subagentKeyFor(messages: readonly { subagentKey?: string }[], toolUseId: string): string | null {
  const match = messages.find(message => message.subagentKey?.endsWith(`:${toolUseId}`));
  return match?.subagentKey ?? null;
}

/** 在当前会话的 agents 列表中匹配选中子代理的最新状态（优先按 taskId，回落按 toolUseId）。 */
export function findLiveSubagent(agents: readonly AiAgent[] | undefined, target: AiAgent): AiAgent | null {
  if (!agents || agents.length === 0) return null;
  const byTaskId = agents.find(item => item.taskId === target.taskId);
  if (byTaskId) return byTaskId;
  if (target.toolUseId) {
    return agents.find(item => item.toolUseId === target.toolUseId) ?? null;
  }
  return null;
}

/**
 * 判断已打开的子代理抽屉是否应保持打开。
 *
 * 自动收起仅用于 `/clear` 或历史整段替换导致目标子代理彻底消失的场景：
 * 1. 会话仍在运行中时始终保持打开（子代理可能尚未产出首条消息）；
 * 2. 只要 `session.agents` 中仍存在对应子代理记录（即便该子代理未产出带 `subagentKey` 的流式子消息，
 *    或仅包含 prompt/summary/元信息），抽屉必须保持打开，不能在点开后立即被收起；
 * 3. 若该抽屉来自历史轮次的 `TaskHead`（当前轮 `session.agents` 已清空），则看最新 `drawerKey`、
 *    对应的主线程工具消息或旧会话回落 `subagent` 名称是否仍在 `messages` 中。
 */
export function shouldKeepSubagentDrawerOpen(params: {
  selected: SelectedSubagent;
  drawerKey: string | null;
  agents: readonly AiAgent[] | undefined;
  messages: readonly AiMessage[];
  running: boolean;
}): boolean {
  const { selected, drawerKey, agents, messages, running } = params;
  if (running) return true;
  if (findLiveSubagent(agents, selected.agent)) return true;
  const key = drawerKey ?? selected.key;
  if (key) {
    return messages.some(message => message.subagentKey === key);
  }
  if (selected.agent.toolUseId) {
    const toolSuffix = `-tool-${selected.agent.toolUseId}`;
    if (messages.some(message => message.id.endsWith(toolSuffix))) return true;
  }
  return messages.some(message => message.subagent === selected.agent.name);
}
