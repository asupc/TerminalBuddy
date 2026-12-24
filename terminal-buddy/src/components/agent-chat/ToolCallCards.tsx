import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  Layers,
  ListChecks,
  Loader2,
  Search,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { AiMessage } from '../../services/tauri';
import { DiffHunkList, extractTurnChanges, formatUnifiedPatch } from './TurnDiffCard';
import {
  formatExploreGroupLabel,
  formatWorkLogLabel,
  groupPairedToolCalls,
  pairToolMessages,
  type PairedToolCall,
  type ToolActionKind,
} from './toolGrouping';

const BODY_LIMIT = 20000;
const STATE_LIMIT = 2000;
const cardOpenState = new Map<string, boolean>();
const cardFullState = new Map<string, boolean>();

function rememberState(map: Map<string, boolean>, key: string, value: boolean) {
  if (!map.has(key) && map.size >= STATE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function formatStepDuration(ms?: number): string | null {
  if (!ms || ms < 200) return null;
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`;
}

function ActionIcon({ kind, className }: { kind: ToolActionKind; className: string }) {
  switch (kind) {
    case 'read':
      return <FileText className={className} aria-hidden="true" />;
    case 'search':
      return <Search className={className} aria-hidden="true" />;
    case 'command':
      return <Terminal className={className} aria-hidden="true" />;
    case 'edit':
      return <FileCode2 className={className} aria-hidden="true" />;
    case 'plan':
      return <ListChecks className={className} aria-hidden="true" />;
    default:
      return <Wrench className={className} aria-hidden="true" />;
  }
}

function StatusGlyph({ status }: { status: PairedToolCall['status'] }) {
  if (status === 'running') return <Loader2 className="agent-tool-status running" aria-hidden="true" />;
  if (status === 'error') return <AlertCircle className="agent-tool-status error" aria-hidden="true" />;
  return <Check className="agent-tool-status done" aria-hidden="true" />;
}

const OutputPre = memo(function OutputPre({ id, text, className, autoScroll = false }: {
  id: string;
  text: string;
  className?: string;
  autoScroll?: boolean;
}) {
  const [full, setFull] = useState(() => cardFullState.get(id) ?? false);
  const preRef = useRef<HTMLPreElement | null>(null);
  const followBottomRef = useRef(true);
  const truncated = !full && text.length > BODY_LIMIT;
  useEffect(() => {
    if (!autoScroll) return;
    const el = preRef.current;
    if (el && followBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [text, autoScroll, full, truncated]);
  return (
    <div className="agent-tool-body-wrap">
      <pre
        ref={preRef}
        className={className ?? 'agent-tool-output'}
        onScroll={autoScroll ? (event) => {
          const el = event.currentTarget;
          followBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
        } : undefined}
      >
        {truncated ? text.slice(0, BODY_LIMIT) : text}
      </pre>
      {truncated && (
        <button
          type="button"
          className="agent-btn small agent-expand-full"
          onClick={() => {
            setFull(true);
            rememberState(cardFullState, id, true);
          }}
        >
          展开全部（{text.length} 字符）
        </button>
      )}
    </div>
  );
});

const TimelineStepRow = memo(function TimelineStepRow({ item, keyPrefix }: { item: PairedToolCall; keyPrefix: string }) {
  const storageKey = `${keyPrefix}step-${item.id}`;
  const [open, setOpen] = useState(() => cardOpenState.get(storageKey) ?? false);
  const hasCommandDetail = Boolean(item.fullCommand && item.fullCommand !== item.summary);
  const displayOutput = (item.resultText != null && item.resultText.trim().length > 0)
    ? item.resultText
    : (item.liveOutput != null && item.liveOutput.trim().length > 0 ? item.liveOutput : item.resultText);
  const hasDetail = Boolean(displayOutput || item.rawInput || hasCommandDetail);
  const durationLabel = formatStepDuration(item.durationMs);
  const toggle = () => {
    if (!hasDetail) return;
    const next = !open;
    setOpen(next);
    rememberState(cardOpenState, storageKey, next);
  };
  return (
    <div className={`agent-explore-item${open ? ' open' : ''}`}>
      <button
        type="button"
        className="agent-explore-item-head"
        aria-expanded={hasDetail ? open : undefined}
        onClick={toggle}
        disabled={!hasDetail}
        title={item.fullCommand || item.summary || item.toolName}
      >
        <ActionIcon kind={item.actionKind} className={`agent-explore-item-icon kind-${item.actionKind}`} />
        <span className="agent-explore-item-tool">{item.toolName}</span>
        <span className="agent-explore-item-summary">
          {item.actionKind === 'command' && item.summary ? `$ ${item.summary}` : (item.summary || item.description)}
        </span>
        {durationLabel && <span className="agent-explore-item-dur">{durationLabel}</span>}
        <StatusGlyph status={item.status} />
      </button>
      {open && hasDetail && (
        <div className="agent-explore-item-detail">
          {hasCommandDetail && (
            <pre className="agent-tool-cmd-full">{item.fullCommand}</pre>
          )}
          {displayOutput
            ? <OutputPre id={`${keyPrefix}step-res-${item.id}`} text={displayOutput} className={item.isError ? 'agent-tool-output error' : 'agent-tool-output'} autoScroll={item.status === 'running'} />
            : item.rawInput
              ? <OutputPre id={`${keyPrefix}step-in-${item.id}`} text={item.rawInput} />
              : null}
        </div>
      )}
    </div>
  );
});

const WorkLogGroup = memo(function WorkLogGroup({ id, items, keyPrefix }: {
  id: string;
  items: PairedToolCall[];
  keyPrefix: string;
}) {
  const storageKey = `${keyPrefix}${id}`;
  const [open, setOpen] = useState(() => cardOpenState.get(storageKey) ?? false);
  const isRunning = items.some(item => item.status === 'running');
  const { title, breakdown } = formatWorkLogLabel(items);
  const latest = items[items.length - 1];
  const toggle = () => {
    const next = !open;
    setOpen(next);
    rememberState(cardOpenState, storageKey, next);
  };
  return (
    <div className={`agent-tcard worklog${open ? ' open' : ''}${isRunning ? ' running' : ''}`}>
      <button type="button" className="agent-tcard-head" aria-expanded={open} onClick={toggle}>
        <span className="agent-tcard-chev" aria-hidden="true">
          {open ? <ChevronDown /> : <ChevronRight />}
        </span>
        <Layers className="agent-tcard-icon" aria-hidden="true" />
        <span className="agent-tcard-title">{title}</span>
        {breakdown && <span className="agent-tcard-breakdown">{breakdown}</span>}
        {!open && latest?.summary && (
          <span className="agent-tcard-sub" title={latest.fullCommand || latest.summary}>
            · {latest.summary}
          </span>
        )}
        <StatusGlyph status={isRunning ? 'running' : 'done'} />
      </button>
      {open && (
        <div className="agent-explore-list agent-worklog-list">
          {items.map(item => <TimelineStepRow key={item.id} item={item} keyPrefix={keyPrefix} />)}
        </div>
      )}
    </div>
  );
});

const ExploreActivityGroup = memo(function ExploreActivityGroup({ id, items, keyPrefix }: {
  id: string;
  items: PairedToolCall[];
  keyPrefix: string;
}) {
  const storageKey = `${keyPrefix}${id}`;
  const [open, setOpen] = useState(() => cardOpenState.get(storageKey) ?? false);
  const isRunning = items.some(item => item.status === 'running');
  const label = formatExploreGroupLabel(items);
  const latest = items.length > 1 ? items[items.length - 1] : null;
  const singleKind = items.length === 1 ? items[0].actionKind : 'search';
  const toggle = () => {
    const next = !open;
    setOpen(next);
    rememberState(cardOpenState, storageKey, next);
  };
  return (
    <div className={`agent-tcard explore${open ? ' open' : ''}${isRunning ? ' running' : ''}`}>
      <button type="button" className="agent-tcard-head" aria-expanded={open} onClick={toggle}>
        <span className="agent-tcard-chev" aria-hidden="true">
          {open ? <ChevronDown /> : <ChevronRight />}
        </span>
        <ActionIcon kind={singleKind} className="agent-tcard-icon" />
        <span className="agent-tcard-title">{label}</span>
        {!open && latest && latest.summary && (
          <span className="agent-tcard-sub" title={latest.fullCommand || latest.summary}>· {latest.summary}</span>
        )}
        <StatusGlyph status={isRunning ? 'running' : 'done'} />
      </button>
      {open && (
        <div className="agent-explore-list">
          {items.map(item => <TimelineStepRow key={item.id} item={item} keyPrefix={keyPrefix} />)}
        </div>
      )}
    </div>
  );
});

const CommandToolCard = memo(function CommandToolCard({ item, keyPrefix }: { item: PairedToolCall; keyPrefix: string }) {
  const storageKey = `${keyPrefix}cmd-${item.id}`;
  const [open, setOpen] = useState(() => cardOpenState.get(storageKey) ?? false);
  const [copied, setCopied] = useState(false);
  const isRunning = item.status === 'running';
  const commandText = item.fullCommand || item.commandText
    || (typeof item.inputObj?.command === 'string' ? item.inputObj.command : (item.summary || item.toolName));
  const durationLabel = formatStepDuration(item.durationMs);
  // 执行期间优先展示实时进度输出；结束后展示最终结果（最终结果为空时回退到最后一次进度快照）。
  const displayOutput = (item.resultText != null && item.resultText.trim().length > 0)
    ? item.resultText
    : (item.liveOutput != null && item.liveOutput.trim().length > 0 ? item.liveOutput : item.resultText);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    rememberState(cardOpenState, storageKey, next);
  };
  const copyCommand = (event: React.MouseEvent) => {
    event.stopPropagation();
    void navigator.clipboard?.writeText(commandText).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  return (
    <div className={`agent-tcard command${open ? ' open' : ''}${item.isError ? ' error' : ''}${isRunning ? ' running' : ''}`}>
      <div className="agent-tcard-head-row">
        <button type="button" className="agent-tcard-head" aria-expanded={open} onClick={toggle} title={commandText}>
          <span className="agent-tcard-chev" aria-hidden="true">
            {open ? <ChevronDown /> : <ChevronRight />}
          </span>
          <Terminal className="agent-tcard-icon" aria-hidden="true" />
          <code className="agent-tcard-cmd">$ {item.summary || commandText}</code>
          {item.description && <span className="agent-tcard-sub">— {item.description}</span>}
          {isRunning && <span className="agent-tcard-running-label">执行中</span>}
          {!isRunning && durationLabel && <span className="agent-explore-item-dur">{durationLabel}</span>}
          <StatusGlyph status={item.status} />
        </button>
        <button
          type="button"
          className="agent-tcard-copy"
          onClick={copyCommand}
          title="复制命令"
          aria-label="复制命令"
        >
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </button>
      </div>
      {open && (
        <div className="agent-tcard-body">
          {(commandText.includes('\n') || commandText !== item.summary || commandText.length > 80) && (
            <pre className="agent-tool-cmd-full">{commandText}</pre>
          )}
          {displayOutput != null && displayOutput.trim().length > 0 ? (
            <OutputPre
              id={`${keyPrefix}cmd-out-${item.id}`}
              text={displayOutput}
              className={item.isError ? 'agent-tool-output error' : 'agent-tool-output'}
              autoScroll={isRunning}
            />
          ) : isRunning ? (
            <div className="agent-tcard-empty">正在执行命令，等待输出…</div>
          ) : (
            <div className="agent-tcard-empty">无输出</div>
          )}
        </div>
      )}
    </div>
  );
});

const EditToolCard = memo(function EditToolCard({ item, projectPath, keyPrefix }: {
  item: PairedToolCall;
  projectPath?: string;
  keyPrefix: string;
}) {
  const storageKey = `${keyPrefix}edit-${item.id}`;
  const [open, setOpen] = useState(() => cardOpenState.get(storageKey) ?? false);
  const [copied, setCopied] = useState(false);
  const changes = useMemo(
    () => extractTurnChanges([item.callMessage], projectPath, true),
    [item.callMessage, projectPath],
  );
  const totalAdded = changes.reduce((sum, c) => sum + c.added, 0);
  const totalRemoved = changes.reduce((sum, c) => sum + c.removed, 0);
  const primaryChange = changes[0] ?? null;

  const toggle = () => {
    const next = !open;
    setOpen(next);
    rememberState(cardOpenState, storageKey, next);
  };
  const copyPatch = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!primaryChange) return;
    const text = changes.map(formatUnifiedPatch).join('\n\n');
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  const verb = item.toolName === 'Write' || item.toolName === 'FileWrite' || item.toolName === 'WriteFile' ? '写入' : '修改';
  return (
    <div className={`agent-tcard edit${open ? ' open' : ''}${item.isError ? ' error' : ''}${item.status === 'running' ? ' running' : ''}`}>
      <div className="agent-tcard-head-row">
        <button type="button" className="agent-tcard-head" aria-expanded={open} onClick={toggle} title={primaryChange?.filePath ?? item.summary}>
          <span className="agent-tcard-chev" aria-hidden="true">
            {open ? <ChevronDown /> : <ChevronRight />}
          </span>
          <FileCode2 className="agent-tcard-icon" aria-hidden="true" />
          <span className="agent-tcard-verb">{verb}</span>
          <span className="agent-tcard-path">{primaryChange?.displayPath ?? (item.summary || item.toolName)}</span>
          {(totalAdded > 0 || totalRemoved > 0) && (
            <span className="agent-diff-stats">
              {totalAdded > 0 && <span className="agent-diff-add">+{totalAdded}</span>}
              {totalRemoved > 0 && <span className="agent-diff-del">-{totalRemoved}</span>}
            </span>
          )}
          <StatusGlyph status={item.status} />
        </button>
        {primaryChange && (
          <button
            type="button"
            className="agent-tcard-copy"
            onClick={copyPatch}
            title="复制补丁"
            aria-label="复制补丁"
          >
            {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          </button>
        )}
      </div>
      {open && (
        <div className="agent-tcard-body">
          {changes.length > 0 ? (
            changes.map(change => (
              <div key={change.filePath} className="agent-tcard-diff-block">
                {changes.length > 1 && <div className="agent-tcard-diff-file">{change.displayPath}</div>}
                <DiffHunkList hunks={change.hunks} />
              </div>
            ))
          ) : (
            item.rawInput && <OutputPre id={`edit-in-${item.id}`} text={item.rawInput} />
          )}
          {item.isError && item.resultText && (
            <OutputPre id={`edit-err-${item.id}`} text={item.resultText} className="agent-tool-output error" />
          )}
        </div>
      )}
    </div>
  );
});

const GenericToolCard = memo(function GenericToolCard({ item, keyPrefix }: { item: PairedToolCall; keyPrefix: string }) {
  const storageKey = `${keyPrefix}gen-${item.id}`;
  const [open, setOpen] = useState(() => cardOpenState.get(storageKey) ?? false);
  const hasDetail = Boolean(item.rawInput || item.resultText);
  const durationLabel = formatStepDuration(item.durationMs);
  const toggle = () => {
    if (!hasDetail) return;
    const next = !open;
    setOpen(next);
    rememberState(cardOpenState, storageKey, next);
  };
  return (
    <div className={`agent-tcard ${item.category === 'plan' ? 'plan' : 'generic'}${open ? ' open' : ''}${item.isError ? ' error' : ''}${item.status === 'running' ? ' running' : ''}`}>
      <button type="button" className="agent-tcard-head" aria-expanded={hasDetail ? open : undefined} onClick={toggle} disabled={!hasDetail}>
        <span className="agent-tcard-chev" aria-hidden="true">
          {hasDetail ? (open ? <ChevronDown /> : <ChevronRight />) : null}
        </span>
        <ActionIcon kind={item.actionKind} className="agent-tcard-icon" />
        <span className="agent-tcard-title">{item.toolName}</span>
        {item.summary && <span className="agent-tcard-sub" title={item.summary}>· {item.summary}</span>}
        {durationLabel && <span className="agent-explore-item-dur">{durationLabel}</span>}
        <StatusGlyph status={item.status} />
      </button>
      {open && hasDetail && (
        <div className="agent-tcard-body">
          {item.rawInput && (
            <div className="agent-tcard-section">
              <div className="agent-tcard-section-label">参数</div>
              <OutputPre id={`gen-in-${item.id}`} text={item.rawInput} />
            </div>
          )}
          {item.resultText && (
            <div className="agent-tcard-section">
              <div className="agent-tcard-section-label">输出</div>
              <OutputPre
                id={`gen-out-${item.id}`}
                text={item.resultText}
                className={item.isError ? 'agent-tool-output error' : 'agent-tool-output'}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
});

/**
 * 结构化工具调用列表：将 call/result 配对并按语义归类渲染，供主消息流和右侧子代理抽屉共用。
 */
export const PairedToolList = memo(function PairedToolList({
  sessionId,
  messages,
  projectPath,
  isTailRunning = false,
  renderSubagent,
}: {
  sessionId?: string;
  messages: readonly AiMessage[];
  projectPath?: string;
  isTailRunning?: boolean;
  renderSubagent?: (call: PairedToolCall) => ReactNode;
}) {
  const keyPrefix = sessionId ? `${sessionId}:` : '';
  const displayItems = useMemo(() => {
    const paired = pairToolMessages(messages, { projectPath, isTailRunning });
    return groupPairedToolCalls(paired);
  }, [messages, projectPath, isTailRunning]);

  return (
    <div className="agent-tcard-stack">
      {displayItems.map(entry => {
        if (entry.kind === 'workLog') {
          return <WorkLogGroup key={entry.id} id={entry.id} items={entry.items} keyPrefix={keyPrefix} />;
        }
        if (entry.kind === 'exploreGroup') {
          return <ExploreActivityGroup key={entry.id} id={entry.id} items={entry.items} keyPrefix={keyPrefix} />;
        }
        const { item } = entry;
        if (item.category === 'subagent' && renderSubagent) {
          return <div key={item.id}>{renderSubagent(item)}</div>;
        }
        if (item.category === 'command') {
          return <CommandToolCard key={item.id} item={item} keyPrefix={keyPrefix} />;
        }
        if (item.category === 'edit') {
          return <EditToolCard key={item.id} item={item} projectPath={projectPath} keyPrefix={keyPrefix} />;
        }
        return <GenericToolCard key={item.id} item={item} keyPrefix={keyPrefix} />;
      })}
    </div>
  );
}, (prev, next) => prev.sessionId === next.sessionId
  && prev.messages.length === next.messages.length
  && prev.projectPath === next.projectPath
  && prev.isTailRunning === next.isTailRunning
  && prev.renderSubagent === next.renderSubagent
  && prev.messages.every((m, idx) => m === next.messages[idx]));
