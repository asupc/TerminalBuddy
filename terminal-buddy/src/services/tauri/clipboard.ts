import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '../platform';
import * as workspace from '../remoteWorkspace/core';

/** 写入客户端的剪贴板，远程工作区也直接调用本机 Tauri。 */
export async function writeDesktopClipboardText(text: string): Promise<void> {
  if (import.meta.env.MODE === 'browser-demo' || !isTauriRuntime() || !/\bWindows\b/.test(navigator.userAgent)) {
    await navigator.clipboard.writeText(text);
    return;
  }
  await invoke('write_clipboard_text', { text });
}

// Clipboard Commands
export async function readClipboardFilePaths(): Promise<string[]> {
  return workspace.invoke('read_clipboard_file_paths');
}

export async function readClipboardImageAsFile(): Promise<string> {
  return workspace.invoke('read_clipboard_image_as_file');
}

/** 剪贴板图片存入 dataPath/ClientData/claude-images（供 @path 引用，Claude 之后仍可读） */
export async function saveClipboardImageToClaudeCache(): Promise<string> {
  return workspace.invoke('save_clipboard_image_to_claude_cache');
}
