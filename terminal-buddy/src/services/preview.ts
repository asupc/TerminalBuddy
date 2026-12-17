import { convertFileSrc } from './runtimeBridge/core';
import { getToken } from './browser/connection';
import { isBrowserClient, isRemoteWorkspace, isWebBackend } from './platform';
import { remoteRequest, remoteRequestUrl } from './remoteWorkspace/http';
import { readFileContent } from './tauri/fs';

export type PreviewFileKind = 'image' | 'svg' | 'html' | 'pdf' | 'markdown';

export type PreviewTarget =
  | { kind: 'file'; path: string; rootDir?: string; title?: string }
  | { kind: 'inline'; format: 'html' | 'svg'; code: string; title?: string }
  | { kind: 'port'; port: number; path?: string; title?: string };

export interface ResolvedFilePreview {
  fileKind: PreviewFileKind;
  previewUrl?: string;
  textContent?: string;
  fileName: string;
  mimeType: string;
}

export interface ResolvedPortPreview {
  previewUrl: string;
  port: number;
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico']);
const HTML_EXTS = new Set(['html', 'htm']);
const MD_EXTS = new Set(['md', 'markdown']);

export function getFileExtension(filePath: string): string {
  const clean = filePath.split(/[?#]/)[0].replace(/\\/g, '/');
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function getFileBaseName(filePath: string): string {
  const clean = filePath.split(/[?#]/)[0].replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function detectPreviewFileKind(filePath: string): PreviewFileKind | null {
  const ext = getFileExtension(filePath);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'svg') return 'svg';
  if (HTML_EXTS.has(ext)) return 'html';
  if (ext === 'pdf') return 'pdf';
  if (MD_EXTS.has(ext)) return 'markdown';
  return null;
}

export function isPreviewableFilePath(filePath: string): boolean {
  return detectPreviewFileKind(filePath) !== null;
}

/** 识别 http(s)://localhost:PORT 或 127.0.0.1:PORT / 0.0.0.0:PORT 链接。 */
export function parseLocalhostUrl(rawUrl: string): { port: number; path: string } | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '0.0.0.0' && host !== '[::1]') {
      return null;
    }
    const port = parsed.port
      ? Number(parsed.port)
      : (parsed.protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const path = `${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`;
    return { port, path };
  } catch {
    return null;
  }
}

interface MountApiResponse {
  mountId: string;
  previewUrl: string;
  entryPath: string;
  rootDir: string;
  fileName: string;
  mimeType: string;
  expiresInSec: number;
}

interface PortMountApiResponse {
  mountId: string;
  previewUrl: string;
  port: number;
  expiresInSec: number;
}

async function postWebPreviewApi<T>(endpoint: string, payload: unknown): Promise<T> {
  if (isRemoteWorkspace()) {
    return remoteRequest<T>(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }
  const token = getToken();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const type = response.headers.get('content-type') ?? '';
    const msg = type.includes('application/json')
      ? (await response.json().catch(() => null) as { message?: string } | null)?.message
      : await response.text().catch(() => '');
    throw new Error(msg || `创建预览失败（HTTP ${response.status}）`);
  }
  return response.json() as Promise<T>;
}

function toClientPreviewUrl(serverRelativeUrl: string): string {
  if (isRemoteWorkspace()) {
    return remoteRequestUrl(serverRelativeUrl);
  }
  return serverRelativeUrl;
}

/** 为远程或本地文件解析可直接渲染的预览地址 / 文本内容。 */
export async function resolveFilePreview(
  fullPath: string,
  rootDir?: string,
): Promise<ResolvedFilePreview> {
  const fileKind = detectPreviewFileKind(fullPath) ?? 'html';
  const fileName = getFileBaseName(fullPath) || 'preview';

  if (fileKind === 'markdown') {
    const content = await readFileContent(fullPath);
    return {
      fileKind,
      textContent: content,
      fileName,
      mimeType: 'text/markdown',
    };
  }

  if (isWebBackend() || isBrowserClient()) {
    const mount = await postWebPreviewApi<MountApiResponse>('/api/preview/mounts', {
      path: fullPath,
      rootDir: rootDir || undefined,
    });
    const previewUrl = toClientPreviewUrl(mount.previewUrl);
    let textContent: string | undefined;
    if (fileKind === 'svg' || fileKind === 'html') {
      textContent = await readFileContent(fullPath).catch(() => undefined);
    }
    return {
      fileKind,
      previewUrl,
      textContent,
      fileName: mount.fileName || fileName,
      mimeType: mount.mimeType,
    };
  }

  // 本机桌面模式：图片/PDF 走 Tauri asset 协议；HTML/SVG 读取源码用于安全 srcdoc / 源码切换。
  const assetUrl = convertFileSrc(fullPath);
  let textContent: string | undefined;
  if (fileKind === 'html' || fileKind === 'svg') {
    textContent = await readFileContent(fullPath);
  }
  return {
    fileKind,
    previewUrl: assetUrl,
    textContent,
    fileName,
    mimeType: fileKind === 'html' ? 'text/html' : fileKind === 'svg' ? 'image/svg+xml' : 'application/octet-stream',
  };
}

/** 为远程服务器 `127.0.0.1:{port}` 创建预览代理挂载；本机模式直接指向本机端口。 */
export async function resolvePortPreview(port: number, path = '/'): Promise<ResolvedPortPreview> {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  if (isWebBackend() || isBrowserClient()) {
    const mount = await postWebPreviewApi<PortMountApiResponse>('/api/preview/ports', {
      port,
      path: normalizedPath,
    });
    return {
      previewUrl: toClientPreviewUrl(mount.previewUrl),
      port: mount.port,
    };
  }
  return {
    previewUrl: `http://127.0.0.1:${port}${normalizedPath}`,
    port,
  };
}

/** 将会话中的相对或绝对路径解析为完整文件路径。 */
export function resolveSessionFilePath(rawPath: string, projectPath?: string): string {
  const clean = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean) return '';
  const isAbsolute = clean.startsWith('/') || /^[A-Za-z]:\//.test(clean);
  if (isAbsolute || !projectPath) return clean;
  const base = projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return `${base}/${clean}`;
}
