/**
 * 文件浏览器向原生 AI 会话发送文件引用的轻量总线：
 * 若目标会话页当前尚未挂载（例如刚切换过去），先暂存队列，待 NativeChatPage 挂载订阅时立即消费。
 */
type AttachHandler = (paths: string[]) => void;

const listeners = new Map<string, Set<AttachHandler>>();
const pendingQueue = new Map<string, string[]>();

export function enqueueAgentChatPaths(tabKey: string, paths: string[]): void {
  const cleaned = paths.map(p => p.trim()).filter(Boolean);
  if (cleaned.length === 0) return;
  const handlers = listeners.get(tabKey);
  if (handlers && handlers.size > 0) {
    handlers.forEach(fn => fn(cleaned));
    return;
  }
  const existing = pendingQueue.get(tabKey) ?? [];
  pendingQueue.set(tabKey, [...existing, ...cleaned]);
}

export function subscribeAgentChatPaths(tabKey: string, handler: AttachHandler): () => void {
  let set = listeners.get(tabKey);
  if (!set) {
    set = new Set();
    listeners.set(tabKey, set);
  }
  set.add(handler);

  const pending = pendingQueue.get(tabKey);
  if (pending && pending.length > 0) {
    pendingQueue.delete(tabKey);
    handler(pending);
  }

  return () => {
    const current = listeners.get(tabKey);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) listeners.delete(tabKey);
  };
}
