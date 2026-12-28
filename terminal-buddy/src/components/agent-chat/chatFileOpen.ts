import { getFileMeta, searchWorkspaceFiles } from '../../services/tauri';
import type { WorkspaceFileMatch } from '../../services/tauri/fs';

export interface ResolveChatFileDeps {
  statPath?: (fullPath: string) => Promise<{ isDir: boolean } | null>;
  searchFiles?: (rootDir: string, query: string, limit: number) => Promise<WorkspaceFileMatch[]>;
}

export interface ResolvedChatTarget {
  path: string;
  isDir: boolean;
}

const defaultDeps: Required<ResolveChatFileDeps> = {
  statPath: path => getFileMeta(path).then(meta => ({ isDir: Boolean(meta.isDir) }), () => null),
  searchFiles: (root, query, limit) => searchWorkspaceFiles(root, query, limit).catch(() => []),
};

export function isAbsoluteFsPath(p: string): boolean {
  const s = p.replace(/\\/g, '/');
  return s.startsWith('/') || /^[A-Za-z]:\//.test(s);
}

/** 规范化路径分隔符并消解 `.` / `..` 段（不产生 `..` 残留在已规范化的路径中，除非相对路径越界到根之上）。 */
export function normalizeFsPath(raw: string): string {
  const s = raw.replace(/\\/g, '/');
  const driveMatch = s.match(/^([A-Za-z]:)(\/|$)/);
  const drive = driveMatch ? driveMatch[1] : '';
  const unc = s.startsWith('//');
  const hasRoot = Boolean(drive) || s.startsWith('/');
  const rest = drive ? s.slice(drive.length) : s;
  const segments = rest.split('/');
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') {
        // UNC 路径保留前两段（服务器/共享名）不被 .. 弹出
        if (unc && out.length <= 2) continue;
        out.pop();
      } else if (!hasRoot) {
        out.push('..');
      }
      continue;
    }
    out.push(seg);
  }
  if (drive) return `${drive}/${out.join('/')}` || `${drive}/`;
  if (unc) return `//${out.join('/')}`;
  if (hasRoot) return `/${out.join('/')}`;
  return out.join('/');
}

function dedupeBases(bases: Array<string | undefined | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of bases) {
    const trimmed = (raw || '').trim();
    if (!trimmed || !isAbsoluteFsPath(trimmed)) continue;
    const normalized = normalizeFsPath(trimmed);
    const norm = normalized === '/' ? '/' : normalized.replace(/\/+$/, '');
    if (!norm || seen.has(norm.toLowerCase())) continue;
    seen.add(norm.toLowerCase());
    out.push(norm);
  }
  return out;
}

/** 构造按优先级排列的直接候选绝对路径：先工作目录再项目根，处理相对路径基于错误根目录的情况。 */
export function buildDirectCandidates(rawPath: string, bases: Array<string | undefined | null>): string[] {
  const clean = rawPath.trim().replace(/\\/g, '/').replace(/^["']+|["']+$/g, '');
  if (!clean) return [];
  if (isAbsoluteFsPath(clean)) return [normalizeFsPath(clean)];
  const out: string[] = [];
  for (const base of dedupeBases(bases)) {
    out.push(normalizeFsPath(`${base}/${clean.replace(/^(\.\/)+/, '')}`));
  }
  return out;
}

function pathSegmentsLower(path: string): string[] {
  return path
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:/, '')
    .split('/')
    .map(seg => seg.toLowerCase())
    .filter(seg => seg && seg !== '.');
}

/**
 * 从工作区搜索命中里挑出与输入路径最匹配的文件：
 * - 文件名（最后一段）必须完全一致（大小写不敏感）且非目录；
 * - 按输入路径与命中相对路径的尾部公共目录段数打分（如 `src/components/a.ts` 能命中 `pkg/src/components/a.ts`）；
 * - 同分时取路径更短、字典序更靠前者；绝对路径兜底要求至少 2 段匹配，避免同名误开。
 */
export function pickBestWorkspaceMatch(rawPath: string, matches: WorkspaceFileMatch[]): WorkspaceFileMatch | null {
  const qSegs = pathSegmentsLower(rawPath.trim().replace(/\\/g, '/')).filter(seg => seg !== '..');
  if (qSegs.length === 0) return null;
  const baseName = qSegs[qSegs.length - 1];
  const isAbs = isAbsoluteFsPath(rawPath);

  let best: { match: WorkspaceFileMatch; score: number } | null = null;
  for (const match of matches) {
    if (match.isDir || match.name.toLowerCase() !== baseName) continue;
    const relSegs = pathSegmentsLower(match.path);
    let score = 0;
    while (
      score < qSegs.length
      && score < relSegs.length
      && qSegs[qSegs.length - 1 - score] === relSegs[relSegs.length - 1 - score]
    ) {
      score += 1;
    }
    if (isAbs && score < Math.min(2, qSegs.length)) continue;
    if (
      !best
      || score > best.score
      || (score === best.score && match.path.length < best.match.path.length)
      || (score === best.score && match.path.length === best.match.path.length && match.path.localeCompare(best.match.path) < 0)
    ) {
      best = { match, score };
    }
  }
  return best?.match ?? null;
}

/**
 * 解析聊天中的文件/目录引用为磁盘上真实存在的绝对路径（区分文件与目录）：
 * 1. 依次检查工作目录/项目根拼接的候选绝对路径（或原绝对路径）是否存在（含目录，目录由调用方在资源管理器打开）；
 * 2. 直接拼接不存在时（如 AI 省略了子包前缀、只写了文件名、或相对的是子目录 cwd），
 *    在工作区内按文件名搜索并挑选尾部路径最匹配的「文件」结果；
 * 3. 找不到返回 null，调用方不得打开内置编辑器或内置预览。
 */
export async function resolveChatFileTarget(
  rawPath: string,
  bases: Array<string | undefined | null>,
  deps: ResolveChatFileDeps = {},
): Promise<ResolvedChatTarget | null> {
  const statPath = deps.statPath ?? defaultDeps.statPath;
  const search = deps.searchFiles ?? defaultDeps.searchFiles;

  const candidates = buildDirectCandidates(rawPath, bases);
  for (const candidate of candidates) {
    const stat = await statPath(candidate);
    if (stat) return { path: candidate, isDir: stat.isDir };
  }

  const clean = rawPath.trim().replace(/\\/g, '/').replace(/^["']+|["']+$/g, '');
  const baseRoots = dedupeBases(bases);
  if (!clean || baseRoots.length === 0) return null;

  const qSegs = pathSegmentsLower(clean).filter(seg => seg !== '..');
  const fileName = qSegs[qSegs.length - 1];
  if (!fileName || fileName.length < 2) return null;

  for (const root of baseRoots) {
    const matches = await search(root, fileName, 100);
    const best = pickBestWorkspaceMatch(clean, matches);
    if (best) {
      const fullPath = normalizeFsPath(`${root}/${best.path}`);
      const stat = await statPath(fullPath);
      if (stat && !stat.isDir) return { path: fullPath, isDir: false };
    }
  }
  return null;
}
