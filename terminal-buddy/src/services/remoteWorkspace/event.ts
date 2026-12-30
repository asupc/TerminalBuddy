import { isRemoteWorkspace, remoteProxyOrigin } from './config';
import { remoteSocketUrl } from './http';

type Callback = (event: { event: string; id: number; payload: unknown }) => void;
const listeners = new Map<string, Set<Callback>>();
let socket: WebSocket | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let retryDelayMs = 1500;
const MAX_REMOTE_EVENT_RETRY_MS = 15000;

export function emitRemoteEvent(event: string, payload: unknown): void {
  listeners.get(event)?.forEach(callback => callback({ event, id: 0, payload }));
}

function connect(): void {
  if (socket || !isRemoteWorkspace() || !remoteProxyOrigin() || listeners.size === 0) return;
  const current = new WebSocket(remoteSocketUrl('/ws/events'));
  socket = current;
  current.onopen = () => {
    if (socket !== current) return;
    retryDelayMs = 1500;
    emitRemoteEvent('web-connected', null);
    emitRemoteEvent('web-resync', null);
  };
  current.onmessage = event => {
    if (socket !== current) return;
    try {
      const message = JSON.parse(String(event.data)) as { event: string; payload: unknown };
      // 终端尺寸与输出保持同一 WebSocket 顺序，不从事件连接抢跑。
      if (message.event === 'terminal-web-resize' || message.event === 'terminal-web-takeover-ended') return;
      emitRemoteEvent(message.event, message.payload);
    } catch {
      console.warn('收到无法解析的远程服务端事件');
    }
  };
  current.onclose = () => {
    if (socket !== current) return;
    socket = null;
    if (listeners.size > 0) {
      const delay = retryDelayMs;
      retryDelayMs = Math.min(MAX_REMOTE_EVENT_RETRY_MS, retryDelayMs * 2);
      retry = setTimeout(connect, delay);
    }
  };
}

export async function listen<T>(event: string, callback: (event: { event: string; id: number; payload: T }) => void): Promise<() => void> {
  // Tauri 生命周期事件由本机窗口产生；业务事件才从远程服务端接收。
  if (event.startsWith('tauri://')) {
    const { listenNative } = await import('./native');
    return listenNative(event, callback);
  }
  let callbacks = listeners.get(event);
  if (!callbacks) {
    callbacks = new Set();
    listeners.set(event, callbacks);
  }
  const erased = callback as Callback;
  callbacks.add(erased);
  connect();
  return () => {
    callbacks?.delete(erased);
    if (callbacks && callbacks.size === 0 && listeners.get(event) === callbacks) {
      listeners.delete(event);
    }
    if (listeners.size === 0) {
      clearTimeout(retry);
      retryDelayMs = 1500;
      const current = socket;
      socket = null;
      if (current) {
        current.onopen = null;
        current.onmessage = null;
        current.onclose = null;
        current.close();
      }
    }
  };
}
