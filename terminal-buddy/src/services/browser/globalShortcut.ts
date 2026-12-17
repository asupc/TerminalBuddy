import type { ShortcutHandler } from '@tauri-apps/plugin-global-shortcut';

export type { ShortcutEvent, ShortcutHandler } from '@tauri-apps/plugin-global-shortcut';

// 浏览器无法注册系统级快捷键，保留异步接口；应用内快捷键由 hotkeys.ts 监听。
export async function register(
  _shortcuts: string | string[],
  _handler: ShortcutHandler,
): Promise<void> {}

export async function unregister(_shortcuts: string | string[]): Promise<void> {}
