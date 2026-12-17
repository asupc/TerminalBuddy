import { memo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, FileDiff } from 'lucide-react';
import type { AiMessage } from '../../services/tauri';

export interface DiffHunk {
  oldText: string;
  newText: string;
  /** 已是 unified diff 格式（如 Codex 文件变更）：逐行按 +/-/@@/上下文 渲染。 */
  rawDiff?: string;
}

export interface TurnFileChange {
  filePath: string;
  displayPath: string;
  added: number;
  removed: number;
  hunks: DiffHunk[];
}

interface RenderedDiffLine {
  kind: 'add' | 'del' | 'ctx' | 'hunk';
  text: string;
}

const DIFF_TOOL_NAMES = new Set(['Edit', 'FileEdit', 'MultiEdit', 'Write', 'FileWrite', '文件变更']);

function normalizePathKey(path: string): string {
  const slashes = path.trim().replace(/\\/g, '/');
  // Windows 盘符大小写归一化，避免 D:/a.ts 与 d:\a.ts 拆成两行。
  return /^[A-Za-z]:\//.test(slashes) ? `${slashes[0].toLowerCase()}${slashes.slice(1)}` : slashes;
}

function shortenPath(path: string, projectPath?: string): string {
  if (!projectPath) return path;
  const normalizedProj = normalizePathKey(projectPath).replace(/\/+$/, '');
  const normalizedPath = normalizePathKey(path);
  if (normalizedPath.startsWith(`${normalizedProj}/`)) {
    return path.replace(/\\/g, '/').slice(normalizedProj.length + 1);
  }
  return path;
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split('\n').length;
}

function splitEditHunk(oldText: string, newText: string): {
  prefix: string[];
  removed: string[];
  added: string[];
  suffix: string[];
} {
  if (!oldText && !newText) return { prefix: [], removed: [], added: [], suffix: [] };
  if (!oldText) return { prefix: [], removed: [], added: newText.split('\n'), suffix: [] };
  if (!newText) return { prefix: [], removed: oldText.split('\n'), added: [], suffix: [] };
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  let prefixLen = 0;
  while (prefixLen < oldLines.length && prefixLen < newLines.length && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen++;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefixLen && newEnd >= prefixLen && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }
  return {
    prefix: oldLines.slice(0, prefixLen),
    removed: oldLines.slice(prefixLen, oldEnd + 1),
    added: newLines.slice(prefixLen, newEnd + 1),
    suffix: oldLines.slice(oldEnd + 1),
  };
}

function computeLineDelta(oldText: string, newText: string): { added: number; removed: number } {
  if (!oldText && !newText) return { added: 0, removed: 0 };
  if (!oldText) return { added: countLines(newText), removed: 0 };
  if (!newText) return { added: 0, removed: countLines(oldText) };
  const { added, removed } = splitEditHunk(oldText, newText);
  return { added: added.length, removed: removed.length };
}

function computeUnifiedDiffDelta(rawDiff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of rawDiff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

function buildHunkLines(hunk: DiffHunk): RenderedDiffLine[] {
  if (hunk.rawDiff != null) {
    return hunk.rawDiff.split('\n').map(line => {
      if (line.startsWith('@@') || line.startsWith('+++') || line.startsWith('---')) {
        return { kind: 'hunk', text: line };
      }
      if (line.startsWith('+')) return { kind: 'add', text: `+ ${line.slice(1)}` };
      if (line.startsWith('-')) return { kind: 'del', text: `- ${line.slice(1)}` };
      return { kind: 'ctx', text: line.startsWith(' ') ? `  ${line.slice(1)}` : `  ${line}` };
    });
  }
  const { prefix, removed, added, suffix } = splitEditHunk(hunk.oldText, hunk.newText);
  const CONTEXT_LINES = 2;
  const shownPrefix = prefix.slice(-CONTEXT_LINES);
  const shownSuffix = suffix.slice(0, CONTEXT_LINES);
  const lines: RenderedDiffLine[] = [];
  for (const line of shownPrefix) lines.push({ kind: 'ctx', text: `  ${line}` });
  for (const line of removed) lines.push({ kind: 'del', text: `- ${line}` });
  for (const line of added) lines.push({ kind: 'add', text: `+ ${line}` });
  for (const line of shownSuffix) lines.push({ kind: 'ctx', text: `  ${line}` });
  return lines;
}

/** 从本轮工具消息里提取文件改动（Claude Edit/MultiEdit/Write 与 Codex 文件变更，含子代理改动）。 */
export function extractTurnChanges(
  messages: readonly AiMessage[],
  projectPath?: string,
  includeSubagents = true,
): TurnFileChange[] {
  const byPath = new Map<string, TurnFileChange>();
  const addEntry = (rawPath: string, hunk: DiffHunk, added: number, removed: number) => {
    const filePath = rawPath.trim();
    if (!filePath) return;
    const key = normalizePathKey(filePath);
    const existing = byPath.get(key);
    if (existing) {
      existing.added += added;
      existing.removed += removed;
      existing.hunks.push(hunk);
    } else {
      byPath.set(key, {
        filePath,
        displayPath: shortenPath(filePath, projectPath),
        added,
        removed,
        hunks: [hunk],
      });
    }
  };
  const addHunk = (rawPath: string, oldText: string, newText: string) => {
    const { added, removed } = computeLineDelta(oldText, newText);
    addEntry(rawPath, { oldText, newText }, added, removed);
  };

  for (const message of messages) {
    if (message.role !== 'tool') continue;
    if (!includeSubagents && message.subagent) continue;
    const newline = message.text.indexOf('\n');
    if (newline < 0) continue;
    const toolName = message.text.slice(0, newline).trim();
    if (!DIFF_TOOL_NAMES.has(toolName)) continue;
    const rawBody = message.text.slice(newline + 1).trim();
    if (!rawBody.startsWith('{') && !rawBody.startsWith('[')) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      continue;
    }

    if ((toolName === 'Edit' || toolName === 'FileEdit') && payload && typeof payload === 'object') {
      const obj = payload as Record<string, unknown>;
      const path = typeof obj.file_path === 'string' ? obj.file_path : (typeof obj.path === 'string' ? obj.path : '');
      const oldStr = typeof obj.old_string === 'string' ? obj.old_string : '';
      const newStr = typeof obj.new_string === 'string' ? obj.new_string : '';
      if (path && (oldStr || newStr)) addHunk(path, oldStr, newStr);
    } else if (toolName === 'MultiEdit' && payload && typeof payload === 'object') {
      const obj = payload as Record<string, unknown>;
      const path = typeof obj.file_path === 'string' ? obj.file_path : (typeof obj.path === 'string' ? obj.path : '');
      const edits = Array.isArray(obj.edits) ? obj.edits : [];
      for (const edit of edits) {
        if (!edit || typeof edit !== 'object') continue;
        const item = edit as Record<string, unknown>;
        const oldStr = typeof item.old_string === 'string' ? item.old_string : '';
        const newStr = typeof item.new_string === 'string' ? item.new_string : '';
        if (path && (oldStr || newStr)) addHunk(path, oldStr, newStr);
      }
    } else if ((toolName === 'Write' || toolName === 'FileWrite') && payload && typeof payload === 'object') {
      const obj = payload as Record<string, unknown>;
      const path = typeof obj.file_path === 'string' ? obj.file_path : (typeof obj.path === 'string' ? obj.path : '');
      const content = typeof obj.content === 'string' ? obj.content : '';
      if (path && content) addHunk(path, '', content);
    } else if (toolName === '文件变更' && Array.isArray(payload)) {
      for (const item of payload) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const path = typeof rec.path === 'string' ? rec.path : (typeof rec.filePath === 'string' ? rec.filePath : '');
        const diff = typeof rec.diff === 'string' ? rec.diff : '';
        if (!path) continue;
        const looksUnified = diff.includes('\n+') || diff.includes('\n-') || diff.startsWith('@@') || diff.startsWith('---') || diff.startsWith('+') || diff.startsWith('-');
        if (looksUnified) {
          const { added, removed } = computeUnifiedDiffDelta(diff);
          addEntry(path, { oldText: '', newText: '', rawDiff: diff }, added, removed);
        } else {
          addHunk(path, '', diff);
        }
      }
    }
  }

  return Array.from(byPath.values());
}

export function formatUnifiedPatch(change: TurnFileChange): string {
  const lines: string[] = [`--- a/${change.displayPath}`, `+++ b/${change.displayPath}`];
  for (const hunk of change.hunks) {
    if (hunk.rawDiff != null) {
      lines.push(hunk.rawDiff);
      continue;
    }
    lines.push('@@');
    const { prefix, removed, added, suffix } = splitEditHunk(hunk.oldText, hunk.newText);
    for (const line of prefix.slice(-2)) lines.push(` ${line}`);
    for (const line of removed) lines.push(`-${line}`);
    for (const line of added) lines.push(`+${line}`);
    for (const line of suffix.slice(0, 2)) lines.push(` ${line}`);
  }
  return lines.join('\n');
}

const MAX_DIFF_LINES_PER_HUNK = 240;

/** 单个文件改动的内联彩色 Diff 渲染器：供本轮汇总卡与单条 Edit/Write 工具卡复用。 */
export const DiffHunkList = memo(function DiffHunkList({ hunks }: { hunks: DiffHunk[] }) {
  return (
    <div className="agent-diff-hunks">
      {hunks.map((hunk, idx) => {
        const rendered = buildHunkLines(hunk);
        const truncated = rendered.length > MAX_DIFF_LINES_PER_HUNK;
        return (
          <pre key={idx} className="agent-diff-code">
            {rendered.slice(0, MAX_DIFF_LINES_PER_HUNK).map((line, i) => (
              <div key={i} className={`agent-diff-line ${line.kind}`}>{line.text}</div>
            ))}
            {truncated && (
              <div className="agent-diff-line meta">… 省略其余 {rendered.length - MAX_DIFF_LINES_PER_HUNK} 行</div>
            )}
          </pre>
        );
      })}
    </div>
  );
});

const DiffFileRow = memo(function DiffFileRow({ change, onOpenGitDiff }: { change: TurnFileChange; onOpenGitDiff?: (filePath: string) => void }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const copyPatch = () => {
    void navigator.clipboard?.writeText(formatUnifiedPatch(change)).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  return (
    <div className={`agent-diff-file${open ? ' open' : ''}`}>
      <div className="agent-diff-file-head">
        <button
          type="button"
          className="agent-diff-file-toggle"
          aria-expanded={open}
          onClick={() => (onOpenGitDiff ? onOpenGitDiff(change.filePath) : setOpen(v => !v))}
          title={onOpenGitDiff ? `点击使用 Git 对比 ${change.filePath}` : change.filePath}
        >
          {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
          <span className="agent-diff-file-path">{change.displayPath}</span>
          <span className="agent-diff-stats">
            {change.added > 0 && <span className="agent-diff-add">+{change.added}</span>}
            {change.removed > 0 && <span className="agent-diff-del">-{change.removed}</span>}
          </span>
        </button>
        <button
          type="button"
          className="agent-diff-copy"
          onClick={copyPatch}
          title="复制补丁"
          aria-label={`复制 ${change.displayPath} 的补丁`}
        >
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </button>
      </div>
      {open && <DiffHunkList hunks={change.hunks} />}
    </div>
  );
});

export const TurnDiffCard = memo(function TurnDiffCard({ changes, onOpenGitDiff }: { changes: TurnFileChange[]; onOpenGitDiff?: (filePath: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  if (changes.length === 0) return null;
  const totalAdded = changes.reduce((sum, item) => sum + item.added, 0);
  const totalRemoved = changes.reduce((sum, item) => sum + item.removed, 0);

  return (
    <div className={`agent-turn-diff${expanded ? ' open' : ''}`}>
      <button
        type="button"
        className="agent-turn-diff-head"
        aria-expanded={expanded}
        onClick={() => setExpanded(v => !v)}
      >
        <FileDiff aria-hidden="true" />
        <span className="agent-turn-diff-title">本轮改动 {changes.length} 个文件</span>
        <span className="agent-diff-stats">
          {totalAdded > 0 && <span className="agent-diff-add">+{totalAdded}</span>}
          {totalRemoved > 0 && <span className="agent-diff-del">-{totalRemoved}</span>}
        </span>
        <span className="agent-turn-diff-chev" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div className="agent-turn-diff-list">
          {changes.map(change => <DiffFileRow key={change.filePath} change={change} onOpenGitDiff={onOpenGitDiff} />)}
        </div>
      )}
    </div>
  );
});
