import { memo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, FileDiff } from 'lucide-react';
import type { AiMessage } from '../../services/tauri';

export interface DiffHunk {
  oldText: string;
  newText: string;
}

export interface TurnFileChange {
  filePath: string;
  displayPath: string;
  added: number;
  removed: number;
  hunks: DiffHunk[];
}

function shortenPath(path: string, projectPath?: string): string {
  if (!projectPath) return path;
  const normalizedProj = projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedPath = path.replace(/\\/g, '/');
  if (normalizedPath.startsWith(`${normalizedProj}/`)) {
    return normalizedPath.slice(normalizedProj.length + 1);
  }
  return path;
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split('\n').length;
}

function computeLineDelta(oldText: string, newText: string): { added: number; removed: number } {
  if (!oldText && !newText) return { added: 0, removed: 0 };
  if (!oldText) return { added: countLines(newText), removed: 0 };
  if (!newText) return { added: 0, removed: countLines(oldText) };
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }
  return {
    removed: Math.max(0, oldEnd - prefix + 1),
    added: Math.max(0, newEnd - prefix + 1),
  };
}

/** 从本轮工具消息里提取文件改动（Claude Edit/MultiEdit/Write 与 Codex 文件变更）。 */
export function extractTurnChanges(messages: AiMessage[], projectPath?: string): TurnFileChange[] {
  const byPath = new Map<string, TurnFileChange>();
  const addHunk = (rawPath: string, oldText: string, newText: string) => {
    const filePath = rawPath.trim();
    if (!filePath) return;
    const { added, removed } = computeLineDelta(oldText, newText);
    const existing = byPath.get(filePath);
    if (existing) {
      existing.added += added;
      existing.removed += removed;
      existing.hunks.push({ oldText, newText });
    } else {
      byPath.set(filePath, {
        filePath,
        displayPath: shortenPath(filePath, projectPath),
        added,
        removed,
        hunks: [{ oldText, newText }],
      });
    }
  };

  for (const message of messages) {
    if (message.role !== 'tool' || message.subagent) continue;
    const newline = message.text.indexOf('\n');
    if (newline < 0) continue;
    const toolName = message.text.slice(0, newline).trim();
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
        if (path) addHunk(path, '', diff);
      }
    }
  }

  return Array.from(byPath.values());
}

function formatUnifiedPatch(change: TurnFileChange): string {
  const lines: string[] = [`--- a/${change.displayPath}`, `+++ b/${change.displayPath}`];
  for (const hunk of change.hunks) {
    lines.push('@@');
    if (hunk.oldText) {
      for (const line of hunk.oldText.split('\n')) lines.push(`-${line}`);
    }
    if (hunk.newText) {
      for (const line of hunk.newText.split('\n')) lines.push(`+${line}`);
    }
  }
  return lines.join('\n');
}

const MAX_DIFF_LINES_PER_SIDE = 120;

const DiffFileRow = memo(function DiffFileRow({ change }: { change: TurnFileChange }) {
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
          onClick={() => setOpen(v => !v)}
          title={change.filePath}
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
      {open && (
        <div className="agent-diff-hunks">
          {change.hunks.map((hunk, idx) => {
            const oldLines = hunk.oldText ? hunk.oldText.split('\n') : [];
            const newLines = hunk.newText ? hunk.newText.split('\n') : [];
            const oldTrunc = oldLines.length > MAX_DIFF_LINES_PER_SIDE;
            const newTrunc = newLines.length > MAX_DIFF_LINES_PER_SIDE;
            return (
              <pre key={idx} className="agent-diff-code">
                {oldLines.slice(0, MAX_DIFF_LINES_PER_SIDE).map((line, i) => (
                  <div key={`o-${i}`} className="agent-diff-line del">- {line}</div>
                ))}
                {oldTrunc && <div className="agent-diff-line meta">… 省略其余 {oldLines.length - MAX_DIFF_LINES_PER_SIDE} 行删除</div>}
                {newLines.slice(0, MAX_DIFF_LINES_PER_SIDE).map((line, i) => (
                  <div key={`n-${i}`} className="agent-diff-line add">+ {line}</div>
                ))}
                {newTrunc && <div className="agent-diff-line meta">… 省略其余 {newLines.length - MAX_DIFF_LINES_PER_SIDE} 行新增</div>}
              </pre>
            );
          })}
        </div>
      )}
    </div>
  );
});

export const TurnDiffCard = memo(function TurnDiffCard({ changes }: { changes: TurnFileChange[] }) {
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
          {changes.map(change => <DiffFileRow key={change.filePath} change={change} />)}
        </div>
      )}
    </div>
  );
});
