// 这些静态导入始终指向真实 Tauri 模块，不受浏览器模式的 Vite 别名影响。
import { invoke } from '@tauri-apps/api/core';
import { listen, type Event, type UnlistenFn } from '@tauri-apps/api/event';

export interface RemoteConnectionInfo {
  id: string;
  name: string;
  server: string;
  username: string;
  platform: string;
  isDocker: boolean;
}

export interface RemoteWorkspaceState {
  active: boolean;
  /** 当前选中的连接（可能尚未进入远程工作区）。 */
  connection: RemoteConnectionInfo | null;
  /** 已保存的全部远程连接，供工作区切换列表展示。 */
  connections: RemoteConnectionInfo[];
}

export function nativeInvoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  return invoke<T>(command, args);
}

export async function listenNative<T>(event: string, callback: (event: Event<T>) => void): Promise<UnlistenFn> {
  return listen<T>(event, callback);
}

export function getRemoteWorkspaceState(): Promise<RemoteWorkspaceState> {
  return nativeInvoke<RemoteWorkspaceState>('get_remote_workspace_state');
}

export function getRemoteWorkspaceProxy(): Promise<string> {
  return nativeInvoke<string>('get_remote_workspace_proxy');
}

export function connectRemoteWorkspace(input: {
  name?: string;
  server: string;
  username: string;
  password: string;
}): Promise<RemoteWorkspaceState> {
  return nativeInvoke('connect_remote_workspace', { input });
}

export function authenticateRemoteWorkspace(input: {
  /** 省略时 Rust 侧沿用已保存账号。 */
  username?: string;
  password: string;
  setup?: boolean;
  confirmPassword?: string;
}): Promise<RemoteWorkspaceState> {
  return nativeInvoke('authenticate_remote_workspace', { input });
}

export function disconnectRemoteWorkspace(): Promise<void> {
  return nativeInvoke('disconnect_remote_workspace');
}

/** 从列表删除一个已保存的远程连接。 */
export function removeRemoteWorkspaceConnection(id: string): Promise<RemoteWorkspaceState> {
  return nativeInvoke('remove_remote_workspace_connection', { id });
}

export function getRemoteWorkspaceQuickAccessUrl(): Promise<string> {
  return nativeInvoke('get_remote_workspace_quick_access_url');
}

export interface RemoteWorkspaceUploadProgress {
  totalBytes: number;
  uploadedBytes: number;
}

export async function uploadRemoteWorkspaceFiles(
  paths: string[],
  onProgress?: (progress: RemoteWorkspaceUploadProgress) => void,
): Promise<string[]> {
  const transferId = crypto.randomUUID();
  // 必须先监听再发起上传，避免小文件在监听就绪前已经完成。
  const unlisten = onProgress
    ? await listenNative<RemoteWorkspaceUploadProgress & { transferId: string }>(
      'remote-workspace-upload-progress',
      event => {
        if (event.payload.transferId === transferId) {
          onProgress({ totalBytes: event.payload.totalBytes, uploadedBytes: event.payload.uploadedBytes });
        }
      },
    )
    : undefined;
  try {
    return await nativeInvoke('upload_remote_workspace_files', { paths, transferId });
  } finally {
    unlisten?.();
  }
}

export function downloadRemoteWorkspaceFile(path: string, destination: string): Promise<void> {
  return nativeInvoke('download_remote_workspace_file', { path, destination });
}
