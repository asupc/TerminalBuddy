import type { AiMessage, AiSession, AiSessionUpdateFrame } from '../services/tauri/aiChat';
import { parseToolMessageId } from '../components/agent-chat/toolGrouping';

/** 采用全量快照：同一会话且不落后于已有 revision 才替换。 */
export function adoptAiSessionSnapshot(previous: AiSession | null, snapshot: AiSession): AiSession {
  if (previous && (previous.id !== snapshot.id || previous.revision > snapshot.revision)) return previous;
  return snapshot;
}

const MERGE_TAIL_SCAN = 8;

/**
 * 合并实时增量帧：frame.session 是 metadata（messages 为空），正文在 frame.messages 增量里。
 * 若 previous 为 null 返回的仅是增量片段，调用方需先通过 aiSessionGet 拉全量快照。
 */
export function mergeAiSessionUpdate(previous: AiSession | null, frame: AiSessionUpdateFrame): AiSession {
  if (!previous) return { ...frame.session, messages: [...frame.messages] };
  if (previous.id !== frame.session.id || frame.session.revision < previous.revision) return previous;
  const removed = new Set(frame.removedMessageIds ?? []);
  const messages = removed.size > 0
    ? previous.messages.filter(message => !removed.has(message.id))
    : previous.messages.slice();
  let indexMap: Map<string, number> | null = null;
  for (const message of frame.messages) {
    let at: number | undefined;
    for (let k = 1; k <= MERGE_TAIL_SCAN; k += 1) {
      const position = messages.length - k;
      if (position >= 0 && messages[position].id === message.id) { at = position; break; }
    }
    if (at == null) {
      indexMap ??= new Map(messages.map((item, position) => [item.id, position]));
      at = indexMap.get(message.id);
    }
    if (at != null) messages[at] = message;
    else {
      indexMap?.set(message.id, messages.length);
      messages.push(message);
    }
  }
  return { ...frame.session, messages };
}

/** 统计工具调用次数：只计 tool 调用消息，排除对应的 tool result，避免一次调用记两次。 */
export function countAiToolCalls(messages: AiMessage[]): number {
  return messages.filter(m => {
    if (m.role === 'tool_use' || m.role === 'tool_result') return m.role === 'tool_use';
    return m.role === 'tool' && parseToolMessageId(m.id).role !== 'result' && parseToolMessageId(m.id).role !== 'progress';
  }).length;
}
