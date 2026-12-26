import { FileCode2, Folder } from 'lucide-react';
import type { WorkspaceFileMatch } from '../../services/tauri';
import { AgentIcon } from './AgentIcon';
import type { AgentMentionCandidate } from './agentDispatchDraft';

export interface ActiveMention {
  /** `@` 符号在草稿中的起始下标 */
  start: number;
  /** 光标结束下标 */
  end: number;
  /** `@` 之后的检索关键词 */
  query: string;
}

export type MentionCandidate =
  | AgentMentionCandidate
  | { kind: 'file'; file: WorkspaceFileMatch };

export type { AgentMentionCandidate };

/** 检测光标位置前是否正在输入 `@<query>` 文件或 Agent 引用。 */
export function detectActiveMention(text: string, cursor: number): ActiveMention | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const prefix = text.slice(0, safeCursor);
  const atIndex = prefix.lastIndexOf('@');
  if (atIndex < 0) return null;
  // `@` 必须在行首或空白/标点之后，避免邮箱地址（foo@bar）误触发。
  if (atIndex > 0 && !/[\s([{"'`，。、：；]/.test(prefix[atIndex - 1])) return null;
  const query = prefix.slice(atIndex + 1);
  if (/\s/.test(query)) return null;
  return { start: atIndex, end: safeCursor, query };
}

export function MentionCompletions({
  items,
  loading,
  activeIndex,
  onPick,
}: {
  items: MentionCandidate[];
  loading: boolean;
  activeIndex: number;
  onPick: (item: MentionCandidate) => void;
}) {
  if (!loading && items.length === 0) return null;
  const hasAgents = items.some(item => item.kind === 'agent');
  const hasFiles = items.some(item => item.kind === 'file');
  let lastKind: 'agent' | 'file' | null = null;

  return (
    <div className="agent-slash-menu agent-mention-menu" role="listbox" aria-label="Agent 或项目文件引用">
      {loading && items.length === 0 && (
        <div className="agent-mention-empty">正在搜索项目文件…</div>
      )}
      {items.map((item, index) => {
        const showGroup = item.kind !== lastKind;
        lastKind = item.kind;
        return (
          <div key={item.kind === 'agent' ? `agent-${item.providerId ?? ''}-${item.agent}-${item.model ?? ''}-${index}` : `file-${item.file.path}`} className="agent-mention-row-group">
            {showGroup && item.kind === 'agent' && hasAgents && (
              <div className="agent-mention-group-label">Agent / 模型（行首交接 · 句中派发）</div>
            )}
            {showGroup && item.kind === 'file' && hasFiles && (
              <div className="agent-mention-group-label">项目文件</div>
            )}
            <button
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              className={`agent-slash-item agent-mention-item${index === activeIndex ? ' active' : ''}`}
              onMouseDown={event => { event.preventDefault(); onPick(item); }}
            >
              {item.kind === 'agent' ? (
                <>
                  <AgentIcon provider={item.agent} className="agent-mention-agent-logo" />
                  <span className="agent-mention-name">{item.label}</span>
                  <span className="agent-mention-path" title={item.subLabel}>{item.subLabel}</span>
                </>
              ) : (
                <>
                  {item.file.isDir
                    ? <Folder className="agent-mention-icon dir" aria-hidden="true" />
                    : <FileCode2 className="agent-mention-icon" aria-hidden="true" />}
                  <span className="agent-mention-name">{item.file.name}</span>
                  <span className="agent-mention-path" title={item.file.path}>{item.file.path}</span>
                </>
              )}
            </button>
          </div>
        );
      })}
    </div>
  );
}
