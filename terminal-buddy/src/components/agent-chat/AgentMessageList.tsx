import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Bot, Check, ChevronDown, ChevronRight, ChevronUp, Copy, GitBranch, Pencil, Reply, RotateCcw, X } from 'lucide-react';
import { convertFileSrc } from './../../services/remoteWorkspace/core';
import { AgentIcon } from './AgentIcon';
import { ChatMarkdown } from './ChatMarkdown';
import { DelegationResultContent } from './DelegationResultContent';
import { parseDelegationMessage } from './delegationMessage';
import { SkillEntry } from './SkillEntry';
import { ApprovalCard } from './ApprovalCard';
import { ThinkingPanel } from './ThinkingPanel';
import { ImageLightbox } from './ImageLightbox';
import { extractTurnChanges, TurnDiffCard, type TurnFileChange } from './TurnDiffCard';
import { SessionChangedFilesCard } from './SessionChangedFilesCard';
import { PairedToolList } from './ToolCallCards';
import { SubagentCard, type SubagentPreviewStats } from './SubagentCard';
import { parseToolMessageId, type PairedToolCall } from './toolGrouping';
import { parseUserMessageContent, resolveSlashOrSkillInfo } from './userMessageRich';
import {
  UserMessageFileCards,
  UserMessageRichBlock,
  UserMessageGoalBanner,
  UserMessageImageGrid,
  UserMessageReplyStrip,
  UserRichTextBody,
} from './UserMessageRichContent';

function normalizeChangedPathKey(raw: string): string {
  const clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  return /^[A-Za-z]:\//.test(clean) ? `${clean[0].toLowerCase()}${clean.slice(1)}` : clean;
}

function toRepoRelativeChangedPath(raw: string, repoRoot: string, projectPath?: string): string {
  const clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean) return '';
  const isAbs = clean.startsWith('/') || /^[A-Za-z]:\//.test(clean);
  const full = isAbs || !projectPath ? clean : `${projectPath.replace(/\\/g, '/').replace(/\/+$/, '')}/${clean}`;
  const rootClean = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const normRoot = normalizeChangedPathKey(rootClean);
  const normFull = normalizeChangedPathKey(full);
  if (normRoot && normFull.startsWith(`${normRoot}/`)) {
    return full.slice(rootClean.length + 1);
  }
  return clean.replace(/^\/+/, '');
}

function extractChangedFileExt(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/');
  const name = clean.slice(clean.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

function buildTurnChangedFiles(
  changes: TurnFileChange[],
  repoRoot: string,
  projectPath: string | undefined,
  gitByKey: Map<string, GitChangedFile>,
): GitChangedFile[] {
  const seen = new Set<string>();
  const out: GitChangedFile[] = [];
  for (const change of changes) {
    const relPath = toRepoRelativeChangedPath(change.filePath, repoRoot, projectPath);
    const key = normalizeChangedPathKey(relPath);
    if (!relPath || seen.has(key)) continue;
    seen.add(key);
    const gitMatch = gitByKey.get(key);
    out.push(gitMatch ?? {
      path: relPath,
      extension: extractChangedFileExt(relPath),
      status: 'M',
      additions: change.added,
      deletions: change.removed,
      staged: false,
      untracked: false,
    });
  }
  return out;
}
import type { AiAgent, AiApproval, AiChatImage, AiForkOrigin, AiMessage, AiModelSwitch, AiSystemNotice, AiThinking, AiUsage, AnswerAiApproval, GitChangedFile, SlashCatalog } from '../../services/tauri';

/**
 * 虚拟化消息列表：长会话（数千条消息、超大工具输出）全量常驻 DOM 是内存暴涨的主因，
 * 这里只渲染视口附近的消息块，窗口外的块用上次测得的高度做占位。
 * 占位/真身共用同一个 wrapper div，块顺序 append-only，高度由 ResizeObserver 实测缓存。
 */

/** 视口外上下各多渲染的块数：滚动时窗口提前扩展，减少占位闪烁。 */
const ITEM_OVERSCAN = 24;
/** 初次加载锚定尾部的块数：恢复长会话时先渲染最后一屏，更早的消息滚动到时再渲染。 */
const INITIAL_TAIL = 40;
/** 未测量块的估算高度（px），测量缓存就位后自动校正。 */
const ESTIMATED_HEIGHT = 120;

export type ChatBlock =
  | { kind: 'message'; message: AiMessage }
  | { kind: 'tools'; messages: AiMessage[] }
  | { kind: 'subagent'; name: string; messages: AiMessage[] };

type RenderBlock =
  | (ChatBlock & { turnChanges?: TurnFileChange[]; turnChangedFiles?: GitChangedFile[] })
  | { kind: 'collapsedTurn'; turnId: string; count: number }
  | { kind: 'workSummary'; turnId: string; durationMs: number; stepCount: number; expanded: boolean };

export interface AgentMessageListHandle {
  /** 滚动定位到指定消息并高亮（右侧输入节点导航使用）。 */
  jumpTo: (messageId: string) => void;
  /** 滚回列表底部（例如从子代理抽屉跳回主会话审批区）。 */
  scrollToBottom: () => void;
}

interface Props {
  sessionId?: string;
  provider: string;
  blocks: ChatBlock[];
  approvals: AiApproval[];
  sessionError: string | null;
  localError: string | null;
  busy: boolean;
  busyText: string;
  /** 思考开始时刻（毫秒）：已等待秒数由内部 ElapsedBadge 自行计时渲染，
   * 避免 clock 状态住在父组件、busy 期间每秒整页重渲染（审查 V-16）。 */
  thinkingSince: number | null;
  /** 主线程当前思考的实时快照：长回合里唯一能说明「模型在推进」的信息。 */
  thinking?: AiThinking | null;
  /** 会话项目根目录：工具组标题里的绝对路径按它缩成相对路径。 */
  projectPath?: string;
  /** 会话实际工作目录（如 worktree 路径），正文文件链接解析相对路径时优先使用。 */
  workDir?: string;
  /** 斜杠命令与 Skill 目录（含 description）：用于渲染用户消息内 Skill / Goal / 命令标签与悬停详情。 */
  slashCatalog?: SlashCatalog | null;
  /** 当前会话的子代理列表（用于主消息流 SubagentCard 展示状态/耗时/模型/当前动作）。 */
  agents?: readonly AiAgent[];
  /** 当前右侧抽屉打开的子代理 toolUseId，用于高亮对应 SubagentCard。 */
  selectedToolUseId?: string | null;
  /** 按 toolUseId 预聚合的子代理消息统计（文本数、工具数、最新预览）。 */
  subagentStats?: ReadonlyMap<string, SubagentPreviewStats>;
  /** 按 toolUseId 归集的子代理工具消息，用于把子代理文件编辑统一并入本轮 TurnDiffCard。 */
  subagentToolsById?: ReadonlyMap<string, AiMessage[]>;
  /** 是否粘住底部：由父组件持有，用户上滚后置 false。 */
  stickRef: { current: boolean };
  /** 用户消息对齐方式：右对齐卡片或左对齐文档流。 */
  messageAlignment?: 'right' | 'left';
  onAnswer: (approval: AnswerAiApproval) => Promise<boolean> | void;
  /** 视口内第一个用户消息变化时上报，驱动右侧导航的当前节点高亮。 */
  onActiveUserChange: (id: string | null) => void;
  /** 是否处于列表底部变化时上报，驱动「回到底部」悬浮胶囊显隐。 */
  onAtBottomChange?: (atBottom: boolean) => void;
  /** 正文 Task 组头点击：按 tool_use_id 打开子代理抽屉（与 chip 指向同一分组）。 */
  onOpenTask?: (toolUseId: string) => void;
  /** 点击用户消息或助手消息的「引用回复」按钮。 */
  onReply?: (message: AiMessage) => void;
  /** 点击用户消息的「编辑」按钮（回填文本及图片/文件附件到输入框，由用户确认发送）。 */
  onEdit?: (message: AiMessage) => void;
  /** 点击空态快捷建议芯片时填入输入框。 */
  onPickSuggestion?: (text: string) => void;
  /** 点击用户消息的「回溯到此轮」按钮。 */
  onRewind?: (message: AiMessage) => void;
  /** 点击助手消息的「从此轮分叉新会话」按钮。 */
  onFork?: (message: AiMessage) => void;
  /** 点击聊天中的 file:line 链接。 */
  onOpenFileLink?: (filePath: string, line?: number) => void;
  /** 内置预览文件（图片/HTML/SVG/PDF/MD）。 */
  onPreviewFile?: (filePath: string) => void;
  /** 内置预览聊天中的 HTML/SVG 代码块。 */
  onPreviewCode?: (format: 'html' | 'svg', code: string) => void;
  /** 内置预览远程本地端口服务。 */
  onPreviewPort?: (port: number, path?: string) => void;
  /** 分叉来源横幅与跳转回调。 */
  forkedFrom?: AiForkOrigin | null;
  onOpenParentSession?: (sessionId: string) => void;
  /** 会话结束后的 Git 工作区变更文件汇总（Orca 风格卡片）。 */
  sessionChangedFiles?: { repoRoot: string; branch?: string; files: GitChangedFile[] } | null;
  /** 点击修改文件时直接打开 Git Diff 对比。 */
  onOpenGitDiff?: (filePath: string) => void;
  /** 会话内 Commit / Push 后通知父组件刷新 Git 变更状态。 */
  onGitMutated?: () => void;
  /** 会话标题（用作一键提交的默认 commit message 建议）。 */
  sessionTitle?: string;
  /** 最近一轮耗时信息（与 Orca 工作时长对齐）。 */
  lastTurnUsage?: AiUsage['lastTurn'] | null;
}

export function formatClock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** 思考等待计时：内部每秒 tick，只重渲染这一个徽标（审查 V-16）。 */
const ElapsedBadge = memo(function ElapsedBadge({ since }: { since: number }) {
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((clock - since) / 1000));
  if (seconds < 8) return null;
  return <span className="agent-thinking-elapsed"> 已等待 {seconds} 秒</span>;
});

function formatWorkDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 1) return '<1s';
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

function formatClockTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function maxBlockTimestamp(block: ChatBlock): number {
  if (block.kind === 'message') return block.message.createdAt || 0;
  if (block.kind === 'tools' || block.kind === 'subagent') {
    let best = 0;
    for (const m of block.messages) {
      if ((m.createdAt || 0) > best) best = m.createdAt || 0;
    }
    return best;
  }
  return 0;
}

/** 展开状态跨虚拟化卸载保留（审查 V-9）：块滚出渲染窗口后组件卸载，
 * 本地 state 会丢；模块级记录在重新挂载时恢复。 */
const toolOpenState = new Map<string, boolean>();
/** 模块级 Map 不能无界增长：超过上限时按插入顺序淘汰最旧条目（复核 #8）。 */
const TOOL_STATE_LIMIT = 2000;
function rememberToggle(map: Map<string, boolean>, key: string, value: boolean) {
  if (!map.has(key) && map.size >= TOOL_STATE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** 展开内容底部的收起入口：输出很长时不必再滚回条目顶部去点标题。
 * 只留箭头图标，不写文字——展开区域已经很长，底部再加一行字反而多占高度。 */
const CollapseRow = memo(function CollapseRow({ label = '收起', onCollapse }: {
  /** 无障碍名称：按钮没有可见文字，读屏仍需要知道它做什么。 */
  label?: string;
  onCollapse: () => void;
}) {
  return (
    <button type="button" className="agent-tool-collapse" onClick={onCollapse} title={label} aria-label={label}>
      <ChevronUp aria-hidden="true" />
    </button>
  );
});

/** 模型切换分隔线：明示从这一段开始会话换用了哪个供应商与模型。 */
const ModelSwitchDivider = memo(function ModelSwitchDivider({ at, info }: { at: number; info: AiModelSwitch }) {
  const fromProvider = info.fromProvider?.trim() || undefined;
  const toProvider = info.toProvider?.trim() || undefined;
  const sameProvider = Boolean(fromProvider && fromProvider === toProvider);
  const from = [info.fromModel?.trim(), sameProvider ? undefined : fromProvider].filter(Boolean).join(' · ') || '服务端默认';
  const to = [info.toModel?.trim(), sameProvider ? undefined : toProvider].filter(Boolean).join(' · ') || '服务端默认';
  return (
    <div className="agent-model-divider" role="separator">
      <span className="agent-model-divider-time">{formatClock(at)}</span>
      <span className="agent-model-divider-rule" />
      <span className="agent-model-divider-text" title={`${from} → ${to}`}>
        模型切换：{from} → {to}
      </span>
      <span className="agent-model-divider-rule" />
    </div>
  );
});

/** 系统事件通知：上下文压缩分隔条 / 已回答审批与提问回执卡。 */
const SystemNoticeBlock = memo(function SystemNoticeBlock({ at, notice }: { at: number; notice: AiSystemNotice }) {
  if (notice.kind === 'compaction' || notice.kind === 'delegationWake') {
    const label = notice.detail ? `${notice.title} · ${notice.detail}` : notice.title;
    return (
      <div className={`agent-model-divider${notice.kind === 'compaction' ? ' compaction' : ' delegation-wake'}`} role="separator" title={label}>
        {at > 0 && <span className="agent-model-divider-time">{formatClock(at)}</span>}
        <span className="agent-model-divider-rule" />
        <span className="agent-model-divider-text">{notice.kind === 'delegationWake' ? `⚡ ${label}` : label}</span>
        <span className="agent-model-divider-rule" />
      </div>
    );
  }
  const accepted = notice.decision !== 'decline';
  return (
    <div className={`agent-receipt-card ${accepted ? 'accept' : 'decline'}`}>
      <span className="agent-receipt-icon" aria-hidden="true">
        {accepted ? <Check /> : <X />}
      </span>
      <span className="agent-receipt-title">{notice.title}</span>
      {notice.detail && <span className="agent-receipt-detail" title={notice.detail}>{notice.detail}</span>}
      {at > 0 && <span className="agent-receipt-time">{formatClock(at)}</span>}
    </div>
  );
});

const UserBubble = memo(function UserBubble({
  message,
  slashCatalog,
  projectPath,
  workDir,
  hasResponse,
  collapsed,
  textExpanded,
  onToggleCollapse,
  onToggleTextExpand,
  onEdit,
  onReply,
  onRewind,
  onPreview,
  onOpenFileLink,
}: {
  message: AiMessage;
  slashCatalog?: SlashCatalog | null;
  projectPath?: string;
  workDir?: string;
  hasResponse: boolean;
  collapsed: boolean;
  textExpanded: boolean;
  onToggleCollapse: (turnId: string) => void;
  onToggleTextExpand: (messageId: string) => void;
  onEdit?: (message: AiMessage) => void;
  onReply?: (message: AiMessage) => void;
  onRewind?: (message: AiMessage) => void;
  /** 点击缩略图：交给上层打开预览弹窗（不再新开浏览器标签页）。 */
  onPreview?: (images: AiChatImage[], index: number) => void;
  /** 点击消息附带的工作区文件卡片或内联 @文件。 */
  onOpenFileLink?: (filePath: string, line?: number) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  const { text, images } = message;

  const delegationParts = useMemo(() => parseDelegationMessage(text || ''), [text]);
  const parsed = useMemo(
    () => parseUserMessageContent(delegationParts ? '' : text || '', slashCatalog),
    [text, slashCatalog, delegationParts],
  );
  const bodyText = parsed.bodyText;

  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || !bodyText) {
      setOverflows(false);
      return;
    }
    const measure = () => {
      if (!textExpanded) {
        setOverflows(el.scrollHeight > el.clientHeight + 2);
      } else {
        const lh = parseFloat(window.getComputedStyle(el).lineHeight) || 21;
        setOverflows(el.scrollHeight > lh * 3.4);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [bodyText, textExpanded]);

  if (message.skillName) {
    const skillDesc = resolveSlashOrSkillInfo(message.skillName, true, slashCatalog).description;
    return <SkillEntry name={message.skillName} text={message.text} description={skillDesc} />;
  }
  const hasContent = Boolean(text || (images && images.length > 0));
  const copyText = () => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  return (
    <div className="agent-bubble-row user">
      <div className="agent-bubble-user-wrap">
        <div className="agent-bubble-actions" role="toolbar" aria-label="消息操作">
          {text && (
            <button type="button" className="agent-bubble-action" onClick={copyText} title="复制消息" aria-label="复制消息">
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            </button>
          )}
          {onEdit && hasContent && (
            <button type="button" className="agent-bubble-action" onClick={() => onEdit(message)} title="编辑消息（回填到输入框，确认后再发送）" aria-label="编辑消息">
              <Pencil aria-hidden="true" />
            </button>
          )}
          {onReply && hasContent && (
            <button type="button" className="agent-bubble-action" onClick={() => onReply(message)} title="引用回复" aria-label="引用回复">
              <Reply aria-hidden="true" />
            </button>
          )}
          {onRewind && (
            <button type="button" className="agent-bubble-action" onClick={() => onRewind(message)} title="回溯到此轮（裁剪后续并回填输入框）" aria-label="回溯到此轮">
              <RotateCcw aria-hidden="true" />
            </button>
          )}
          {hasResponse && (
            <button
              type="button"
              className="agent-bubble-action"
              onClick={() => onToggleCollapse(message.id)}
              title={collapsed ? '展开本轮回复' : '折叠本轮回复'}
              aria-label={collapsed ? '展开本轮回复' : '折叠本轮回复'}
              aria-expanded={!collapsed}
            >
              {collapsed ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
            </button>
          )}
        </div>
        <div className={`agent-bubble user${parsed.goalInfo || delegationParts?.some(part => part.kind === 'markdown' && parseUserMessageContent(part.text, slashCatalog).goalInfo) ? ' has-goal' : ''}${delegationParts ? ' has-delegation' : ''}`}>
          {parsed.replyQuote && <UserMessageReplyStrip quote={parsed.replyQuote} />}
          {parsed.goalInfo && <UserMessageGoalBanner goalInfo={parsed.goalInfo} />}
          {images && images.length > 0 && (
            <UserMessageImageGrid images={images} onPreview={onPreview} />
          )}
          {parsed.files.length > 0 && (
            <UserMessageFileCards files={parsed.files} onOpenFileLink={onOpenFileLink} />
          )}
          {delegationParts && <DelegationResultContent parts={delegationParts} projectPath={projectPath} workDir={workDir} onOpenFileLink={onOpenFileLink}
            renderText={partText => <UserMessageRichBlock text={partText} projectPath={projectPath} workDir={workDir} slashCatalog={slashCatalog} onOpenFileLink={onOpenFileLink} />} />}
          {bodyText && (
            <div
              ref={textRef}
              className={textExpanded ? 'agent-bubble-text' : 'agent-bubble-text clamped'}
            >
              <UserRichTextBody
                text={bodyText}
                projectPath={projectPath}
                workDir={workDir}
                slashCatalog={slashCatalog}
                onOpenFileLink={onOpenFileLink}
              />
            </div>
          )}
          {overflows && (
            <button
              type="button"
              className="agent-bubble-expand-btn"
              onClick={() => onToggleTextExpand(message.id)}
              aria-expanded={textExpanded}
            >
              {textExpanded ? (
                <>
                  <ChevronUp aria-hidden="true" />
                  <span>收起</span>
                </>
              ) : (
                <>
                  <ChevronDown aria-hidden="true" />
                  <span>展开全部</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

/**
 * 历史兜底子代理消息组：仅用于没有对应主线程 Task/Agent 卡片的旧会话数据，
 * 避免历史子代理记录丢失；新会话统一由单一 SubagentCard + 右侧 Sheet 呈现。
 */
const SubagentGroup = memo(function SubagentGroup({ name, messages, projectPath, workDir }: {
  name: string;
  messages: AiMessage[];
  projectPath?: string;
  workDir?: string;
}) {
  const [open, setOpen] = useState(() => toolOpenState.get(`sub-${messages[0]?.id}`) ?? false);
  const toolCount = messages.filter(message => message.role === 'tool'
    && parseToolMessageId(message.id).role !== 'progress').length;
  const textCount = messages.length - messages.filter(message => message.role === 'tool').length;
  // 连续工具消息（含实时输出 progress）合并后统一配对，避免 progress 单独成卡或丢失配对。
  const segments = useMemo(() => {
    const out: Array<{ kind: 'tools'; messages: AiMessage[] } | { kind: 'text'; message: AiMessage }> = [];
    for (const message of messages) {
      if (message.role === 'tool') {
        const last = out[out.length - 1];
        if (last?.kind === 'tools') last.messages.push(message);
        else out.push({ kind: 'tools', messages: [message] });
      } else {
        out.push({ kind: 'text', message });
      }
    }
    return out;
  }, [messages]);
  const toggle = (next: boolean) => {
    setOpen(next);
    if (messages[0]) rememberToggle(toolOpenState, `sub-${messages[0].id}`, next);
  };
  return (
    <div className={`agent-tool-entry agent-subagent-entry${open ? ' open' : ''}`}>
      <button className="agent-tool-header" onClick={() => toggle(!open)} aria-expanded={open}>
        <Bot aria-hidden="true" />
        <span className="agent-tool-title">
          子代理 {name}
          <span className="agent-tool-summary"> · {textCount} 段回复 · {toolCount} 次工具</span>
        </span>
      </button>
      {open && (
        <div className="agent-subagent-body">
          {segments.map(segment => segment.kind === 'tools'
            ? <PairedToolList key={segment.messages[0].id} messages={segment.messages} projectPath={projectPath} />
            : (
              <div key={segment.message.id} className="agent-bubble-row assistant agent-subagent-row">
                <div className="agent-bubble assistant agent-subagent-bubble"><ChatMarkdown text={segment.message.text} projectPath={projectPath} workDir={workDir} /></div>
              </div>
            ))}
        </div>
      )}
      {open && <CollapseRow label="收起子代理" onCollapse={() => toggle(false)} />}
    </div>
  );
}, (prev, next) => prev.name === next.name
  && prev.projectPath === next.projectPath
  && prev.workDir === next.workDir
  && prev.messages.length === next.messages.length
  && prev.messages.every((message, index) => message === next.messages[index]));

const AssistantBubble = memo(function AssistantBubble({
  message,
  streaming,
  onReply,
  onFork,
  onOpenFileLink,
  projectPath,
  workDir,
  onPreviewFile,
  onPreviewCode,
  onPreviewPort,
  showProviderBadge = false,
}: {
  message: AiMessage;
  streaming?: boolean;
  onReply?: (message: AiMessage) => void;
  onFork?: (message: AiMessage) => void;
  onOpenFileLink?: (filePath: string, line?: number) => void;
  projectPath?: string;
  workDir?: string;
  onPreviewFile?: (filePath: string) => void;
  onPreviewCode?: (format: 'html' | 'svg', code: string) => void;
  onPreviewPort?: (port: number, path?: string) => void;
  showProviderBadge?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const copyText = () => {
    if (!message.text) return;
    void navigator.clipboard?.writeText(message.text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  const providerBadgeLabel = message.agentProvider === 'antigravity'
    ? 'Antigravity'
    : message.agentProvider === 'codex'
      ? 'Codex'
      : 'Claude';
  return (
    <div className="agent-bubble-row assistant">
      <div className="agent-bubble assistant">
        {showProviderBadge && message.agentProvider && (
          <div className={`agent-provider-badge provider-${message.agentProvider}`}>
            <AgentIcon provider={message.agentProvider} />
            <span>{providerBadgeLabel}</span>
          </div>
        )}
        <ChatMarkdown
          text={message.text}
          streaming={streaming}
          projectPath={projectPath}
          workDir={workDir}
          onOpenFileLink={onOpenFileLink}
          onPreviewFile={onPreviewFile}
          onPreviewCode={onPreviewCode}
          onPreviewPort={onPreviewPort}
        />
        {!streaming && message.text.trim() && (
          <div className="agent-assistant-actions" role="toolbar" aria-label="回复操作">
            <button type="button" className="agent-bubble-action" onClick={copyText} title="复制回复" aria-label="复制回复">
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            </button>
            {onReply && (
              <button type="button" className="agent-bubble-action" onClick={() => onReply(message)} title="引用回复" aria-label="引用回复">
                <Reply aria-hidden="true" />
              </button>
            )}
            {onFork && (
              <button
                type="button"
                className="agent-bubble-action"
                onClick={() => onFork(message)}
                title="从此轮分叉出一条新会话"
                aria-label="从此轮分叉新会话"
              >
                <GitBranch aria-hidden="true" />
              </button>
            )}
            {formatClockTime(message.createdAt) && (
              <span className="agent-assistant-time">{formatClockTime(message.createdAt)}</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

const EMPTY_SUGGESTIONS: { label: string; prompt: string }[] = [
  { label: '梳理项目结构', prompt: '请先梳理当前项目的目录结构、核心模块和入口文件。' },
  { label: '查看近期改动', prompt: '请检查最近的 Git 提交和未提交改动，并总结重点。' },
  { label: '排查问题', prompt: '帮我定位并分析一个问题：' },
  { label: '规划实现方案', prompt: '先调研相关代码，不要直接修改，给我一份详细的实现计划：' },
];

/** 折叠态工具条目的实测高度约 33px（含边距），估算值取 36 以贴近真实，
 * 减少未测量区占位虚增与滚动条跳动（审查 V-10）。 */
const TOOL_ROW_ESTIMATE = 36;

function estimateBlockHeight(block: RenderBlock): number {
  if (block.kind === 'collapsedTurn') return 32;
  if (block.kind === 'workSummary') return 28;
  if (block.kind === 'tools') return Math.max(TOOL_ROW_ESTIMATE, TOOL_ROW_ESTIMATE * block.messages.length);
  if (block.kind === 'subagent') return TOOL_ROW_ESTIMATE;
  const message = block.message;
  if (message.modelSwitch || message.systemNotice) return 36;
  if (message.role === 'user') return 64;
  if (message.role === 'assistant') return ESTIMATED_HEIGHT;
  return TOOL_ROW_ESTIMATE;
}

function blockKey(block: RenderBlock): string {
  if (block.kind === 'collapsedTurn') return `collapsed-${block.turnId}`;
  if (block.kind === 'workSummary') return `work-${block.turnId}`;
  if (block.kind === 'tools') return `tools-${block.messages[0].id}`;
  if (block.kind === 'subagent') return `sub-${block.messages[0].id}`;
  return block.message.id;
}

export const AgentMessageList = memo(function AgentMessageList({
  ref,
  sessionId,
  provider,
  blocks,
  approvals,
  sessionError,
  localError,
  busy,
  busyText,
  thinkingSince,
  thinking,
  projectPath,
  workDir,
  slashCatalog,
  agents,
  selectedToolUseId,
  subagentStats,
  subagentToolsById,
  stickRef,
  messageAlignment = 'right',
  onAnswer,
  onActiveUserChange,
  onAtBottomChange,
  onOpenTask,
  onReply,
  onEdit,
  onPickSuggestion,
  onRewind,
  onFork,
  onOpenFileLink,
  onPreviewFile,
  onPreviewCode,
  onPreviewPort,
  forkedFrom,
  onOpenParentSession,
  sessionChangedFiles,
  onOpenGitDiff,
  onGitMutated,
  sessionTitle,
  lastTurnUsage,
}: Props & { ref?: React.Ref<AgentMessageListHandle> }) {
  const effectiveRepoRoot = sessionChangedFiles?.repoRoot || projectPath || '';
  const sessionGitByKey = useMemo(() => {
    const map = new Map<string, GitChangedFile>();
    for (const file of sessionChangedFiles?.files ?? []) {
      map.set(normalizeChangedPathKey(file.path), file);
    }
    return map;
  }, [sessionChangedFiles]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastReportedAtBottomRef = useRef(true);
  const reportAtBottom = useCallback((value: boolean) => {
    if (lastReportedAtBottomRef.current === value) return;
    lastReportedAtBottomRef.current = value;
    onAtBottomChange?.(value);
  }, [onAtBottomChange]);
  const itemRefs = useRef<(HTMLDivElement | undefined)[]>([]);
  const heights = useRef(new Map<string, number>());
  const heightObserverRef = useRef<ResizeObserver | null>(null);
  const frameRef = useRef(0);
  const [range, setRange] = useState<[number, number]>([0, 0]);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [collapsedTurns, setCollapsedTurns] = useState<Set<string>>(() => new Set());
  const [expandedWorkTurns, setExpandedWorkTurns] = useState<Set<string>>(() => new Set());
  const [expandedUserMessages, setExpandedUserMessages] = useState<Set<string>>(() => new Set());
  const toggleUserMessageExpand = useCallback((messageId: string) => {
    setExpandedUserMessages(prev => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  }, []);
  const toggleWorkSteps = useCallback((turnId: string) => {
    setExpandedWorkTurns(prev => {
      const next = new Set(prev);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }, []);
  // 切换会话时重置虚拟化、展开与预览状态，防止沿用旧会话高度缓存或折叠态。
  useEffect(() => {
    setCollapsedTurns(new Set());
    setExpandedWorkTurns(new Set());
    setExpandedUserMessages(new Set());
    setPreview(null);
    setHighlight(null);
    seededRef.current = false;
    heights.current.clear();
    previousLengthRef.current = 0;
  }, [sessionId]);
  const toggleTurnCollapse = useCallback((turnId: string) => {
    setCollapsedTurns(prev => {
      const next = new Set(prev);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }, []);

  const agentsByToolId = useMemo(() => {
    const map = new Map<string, AiAgent>();
    for (const item of agents ?? []) {
      if (item.toolUseId) map.set(item.toolUseId, item);
    }
    return map;
  }, [agents]);

  const renderSubagentCard = useCallback((call: PairedToolCall) => {
    const toolUseId = call.toolUseId ?? '';
    const liveAgent = toolUseId ? agentsByToolId.get(toolUseId) ?? null : null;
    const stats = toolUseId ? subagentStats?.get(toolUseId) ?? null : null;
    return (
      <SubagentCard
        toolUseId={toolUseId}
        fallbackName={call.summary || '子代理'}
        fallbackDescription={call.description}
        agent={liveAgent}
        stats={stats}
        resultSummary={call.resultText}
        active={Boolean(toolUseId && selectedToolUseId === toolUseId)}
        onOpen={onOpenTask}
      />
    );
  }, [agentsByToolId, subagentStats, selectedToolUseId, onOpenTask]);

  // 按用户轮次归并每轮的改动文件并应用折叠态：折叠时只收起本轮回复块，保留用户气泡与底部思考态。
  const { renderBlocks, turnHasResponse } = useMemo(() => {
    const hasResp = new Set<string>();
    const result: RenderBlock[] = [];
    let i = 0;
    while (i < blocks.length) {
      const current = blocks[i];
      if (current.kind === 'message' && current.message.role === 'user' && !current.message.skillName) {
        const turnId = current.message.id;
        let j = i + 1;
        const turnToolMessages: AiMessage[] = [];
        while (j < blocks.length) {
          const next = blocks[j];
          if (next.kind === 'message' && next.message.role === 'user' && !next.message.skillName) break;
          if (next.kind === 'tools') {
            turnToolMessages.push(...next.messages);
            // 同步纳入该轮派发的子代理产生的文件改动（对齐 Orca Changed Files 聚合）。
            if (subagentToolsById && subagentToolsById.size > 0) {
              for (const msg of next.messages) {
                const parsed = parseToolMessageId(msg.id);
                if (parsed.role === 'call' && parsed.toolUseId) {
                  const subTools = subagentToolsById.get(parsed.toolUseId);
                  if (subTools) turnToolMessages.push(...subTools);
                }
              }
            }
          } else if (next.kind === 'subagent') {
            turnToolMessages.push(...next.messages);
          } else if (next.kind === 'message' && next.message.role === 'tool') {
            turnToolMessages.push(next.message);
          }
          j++;
        }
        const respCount = j - i - 1;
        if (respCount > 0) hasResp.add(turnId);
        result.push(current);
        if (respCount > 0 && collapsedTurns.has(turnId)) {
          result.push({ kind: 'collapsedTurn', turnId, count: respCount });
        } else if (respCount > 0) {
          const changes = extractTurnChanges(turnToolMessages, projectPath, true);
          const isLastTurn = j >= blocks.length;
          const isTurnComplete = !isLastTurn || !busy;
          let finalAssistantIdx = -1;
          for (let k = j - 1; k > i; k--) {
            const bk = blocks[k];
            if (bk.kind === 'message' && bk.message.role === 'assistant') {
              finalAssistantIdx = k;
              break;
            }
          }
          let durationMs = 0;
          if (isTurnComplete) {
            if (isLastTurn && lastTurnUsage?.startedAt && lastTurnUsage?.endedAt && lastTurnUsage.endedAt >= lastTurnUsage.startedAt) {
              durationMs = lastTurnUsage.endedAt - lastTurnUsage.startedAt;
            } else {
              const startTs = current.message.createdAt || 0;
              let endTs = 0;
              for (let k = i + 1; k < j; k++) {
                const ts = maxBlockTimestamp(blocks[k]);
                if (ts > endTs) endTs = ts;
              }
              if (startTs > 0 && endTs >= startTs) {
                durationMs = endTs - startTs;
              }
            }
          }
          let intermediateStepCount = 0;
          if (finalAssistantIdx > i + 1) {
            for (let k = i + 1; k < finalAssistantIdx; k++) {
              const bk = blocks[k];
              if (bk.kind === 'tools') {
                let calls = 0;
                for (const m of bk.messages) {
                  if (parseToolMessageId(m.id).role !== 'result') calls++;
                }
                intermediateStepCount += Math.max(1, calls);
              } else {
                intermediateStepCount += 1;
              }
            }
          }
          const workExpanded = expandedWorkTurns.has(turnId);
          const showWorkSummary = isTurnComplete && finalAssistantIdx >= 0 && (intermediateStepCount > 0 || durationMs >= 1000);

          if (showWorkSummary) {
            result.push({
              kind: 'workSummary',
              turnId,
              durationMs,
              stepCount: intermediateStepCount,
              expanded: workExpanded,
            });
            if (workExpanded) {
              for (let k = i + 1; k < finalAssistantIdx; k++) {
                result.push(blocks[k]);
              }
            }
            const turnChangedFiles = isTurnComplete && changes.length > 0
              ? buildTurnChangedFiles(changes, effectiveRepoRoot, projectPath, sessionGitByKey)
              : undefined;
            for (let k = finalAssistantIdx; k < j; k++) {
              if (k === j - 1 && isTurnComplete && changes.length > 0) {
                result.push({ ...blocks[k], turnChanges: changes, turnChangedFiles });
              } else {
                result.push(blocks[k]);
              }
            }
          } else {
            const turnChangedFiles = isTurnComplete && changes.length > 0
              ? buildTurnChangedFiles(changes, effectiveRepoRoot, projectPath, sessionGitByKey)
              : undefined;
            for (let k = i + 1; k < j; k++) {
              if (k === j - 1 && isTurnComplete && changes.length > 0) {
                result.push({ ...blocks[k], turnChanges: changes, turnChangedFiles });
              } else {
                result.push(blocks[k]);
              }
            }
          }
        }
        i = j;
        continue;
      }
      result.push(current);
      i++;
    }
    return { renderBlocks: result, turnHasResponse: hasResp };
  }, [blocks, busy, collapsedTurns, effectiveRepoRoot, expandedWorkTurns, lastTurnUsage, projectPath, sessionGitByKey, subagentToolsById]);
  // 图片预览：记录被点击的那组图片与下标，点击缩略图时打开弹窗而不是新开标签页。
  const [preview, setPreview] = useState<{ images: AiChatImage[]; index: number } | null>(null);
  const openPreview = useCallback((images: AiChatImage[], index: number) => setPreview({ images, index }), []);
  const previewImages = useMemo(
    () => preview?.images.map(image => {
      let url = '';
      try { url = convertFileSrc(image.path); } catch { url = ''; }
      return { url, name: image.name };
    }) ?? [],
    [preview],
  );

  // 块高实测：占位与真身共用 wrapper，观察 wrapper 即可拿到两种状态的真实高度。
  useEffect(() => {
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.vkey;
        if (!key) continue;
        heights.current.set(key, entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
      }
    });
    heightObserverRef.current = observer;
    return () => { observer.disconnect(); heightObserverRef.current = null; };
  }, []);

  // React 19 ref cleanup：卸载时 unobserve 并清理引用（审查 V-7）——
  // 此前对 null 早退，滚出窗口的块不 unobserve，ResizeObserver 强引用
  // 让 DOM 子树无法回收。
  const attachVisibleItem = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const index = Number(el.dataset.vindex);
    if (!Number.isFinite(index)) return;
    const previous = itemRefs.current[index];
    if (previous && previous !== el) {
      heightObserverRef.current?.unobserve(previous);
    }
    itemRefs.current[index] = el;
    heightObserverRef.current?.observe(el);
    return () => {
      heightObserverRef.current?.unobserve(el);
      if (itemRefs.current[index] === el) {
        itemRefs.current[index] = undefined;
      }
    };
  }, []);

  // 视口外固定高度占位块无需注册 ResizeObserver，减少长会话观察器负担。
  const attachPlaceholderItem = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const index = Number(el.dataset.vindex);
    if (!Number.isFinite(index)) return;
    itemRefs.current[index] = el;
    return () => {
      if (itemRefs.current[index] === el) {
        itemRefs.current[index] = undefined;
      }
    };
  }, []);

  /** 计算视口覆盖的块区间 → 渲染窗口 + 当前视口内的用户节点（scroll spy）。 */
  const recompute = useCallback(() => {
    const container = scrollRef.current;
    if (!container || renderBlocks.length === 0) return;
    const containerTop = container.getBoundingClientRect().top;
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;
    const positionOf = (index: number): { top: number; height: number } | null => {
      const node = itemRefs.current[index];
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return { top: rect.top - containerTop + container.scrollTop, height: rect.height };
    };
    // 文档流内块位置单调递增，二分定位第一个进入视口的块。
    let lo = 0, hi = renderBlocks.length - 1, first = renderBlocks.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const position = positionOf(mid);
      if (position && position.top + position.height >= viewTop) { first = mid; hi = mid - 1; }
      else { lo = mid + 1; }
    }
    let last = Math.max(0, first - 1);
    for (let index = first; index < renderBlocks.length; index++) {
      const position = positionOf(index);
      if (!position || position.top > viewBottom) break;
      last = index;
    }
    const start = Math.max(0, first - ITEM_OVERSCAN);
    const end = stickRef.current ? renderBlocks.length : Math.min(renderBlocks.length, last + 1 + ITEM_OVERSCAN);
    setRange(previous => (previous[0] === start && previous[1] === end ? previous : [start, end]));
    let activeId: string | null = null;
    for (let index = first; index <= last && index < renderBlocks.length; index++) {
      const block = renderBlocks[index];
      if (block.kind === 'message' && block.message.role === 'user') { activeId = block.message.id; break; }
    }
    onActiveUserChange(activeId);
  }, [renderBlocks, onActiveUserChange, stickRef]);

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    stickRef.current = atBottom;
    reportAtBottom(atBottom);
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => { frameRef.current = 0; recompute(); });
  }, [recompute, reportAtBottom, stickRef]);

  // 初次加载（或 /clear 后重来）锚定尾部：恢复长会话直接看到最新消息，更早的滚动到时再渲染。
  const seededRef = useRef(false);
  const previousLengthRef = useRef(0);
  useEffect(() => {
    const previous = previousLengthRef.current;
    previousLengthRef.current = renderBlocks.length;
    if (renderBlocks.length < previous) {
      // 历史被整段替换（/clear、resume、折叠）：高度缓存全部作效。
      heights.current.clear();
      itemRefs.current.length = renderBlocks.length;
    }
    if (renderBlocks.length === 0) {
      seededRef.current = false;
      return;
    }
    if (seededRef.current) return;
    seededRef.current = true;
    setRange([Math.max(0, renderBlocks.length - INITIAL_TAIL), renderBlocks.length]);
    // 尾部真身渲染完成后校准一次滚动位置：占位高度是估算值，直接落底可能差一截。
    requestAnimationFrame(() => {
      const element = scrollRef.current;
      if (element && stickRef.current) element.scrollTop = element.scrollHeight;
      recompute();
    });
  }, [renderBlocks.length]);

  // 流式追加时贴底跟随。两阶段校准：新块先以估算高度占位，第一帧把渲染窗口扩到尾部，
  // 第二帧真身进 DOM、总高度稳定后再贴底——使用持久 rAF 调度避免高频流式 chunk 持续取消重排。
  const recomputeRef = useRef(recompute);
  recomputeRef.current = recompute;
  const stickRafRef = useRef<{ raf1: number; raf2: number }>({ raf1: 0, raf2: 0 });
  const stickPendingRef = useRef(false);
  const stickNeedsRecomputeRef = useRef(false);
  const stickBlockCountRef = useRef(0);
  useEffect(() => () => {
    if (frameRef.current) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
    }
    cancelAnimationFrame(stickRafRef.current.raf1);
    cancelAnimationFrame(stickRafRef.current.raf2);
  }, []);
  useEffect(() => {
    if (!stickRef.current) return;
    const countChanged = renderBlocks.length !== stickBlockCountRef.current;
    stickBlockCountRef.current = renderBlocks.length;
    stickPendingRef.current = true;
    if (countChanged) stickNeedsRecomputeRef.current = true;
    if (stickRafRef.current.raf1 || stickRafRef.current.raf2) return;
    const schedule = () => {
      stickPendingRef.current = false;
      const needsRecompute = stickNeedsRecomputeRef.current;
      stickNeedsRecomputeRef.current = false;
      if (!needsRecompute) {
        // 仅末尾流式块增长时无需二分重测全表 getBoundingClientRect，单帧直接贴底。
        stickRafRef.current.raf1 = requestAnimationFrame(() => {
          stickRafRef.current.raf1 = 0;
          const element = scrollRef.current;
          if (element && stickRef.current) element.scrollTop = element.scrollHeight;
          if (stickPendingRef.current && stickRef.current) schedule();
        });
        return;
      }
      stickRafRef.current.raf1 = requestAnimationFrame(() => {
        stickRafRef.current.raf1 = 0;
        recomputeRef.current();
        stickRafRef.current.raf2 = requestAnimationFrame(() => {
          stickRafRef.current.raf2 = 0;
          const element = scrollRef.current;
          if (element && stickRef.current) element.scrollTop = element.scrollHeight;
          if (stickPendingRef.current && stickRef.current) schedule();
        });
      });
    };
    schedule();
  }, [blocks, renderBlocks.length, busy, stickRef]);

  // 容器尺寸变化（窗口缩放、侧栏开合）后重算窗口。recompute 的 identity 随
  // blocks 每帧变化（流式期间），通过 ref 引用最新实现，观察器只建一次（审查 V-13）。
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => recomputeRef.current());
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 折叠/展开轮次或工作步骤后重新计算可视窗口，避免非贴底态出现未渲染空白占位。
  useEffect(() => {
    const raf = requestAnimationFrame(() => recomputeRef.current());
    return () => cancelAnimationFrame(raf);
  }, [collapsedTurns, expandedWorkTurns]);

  // 高亮定位用最新 renderBlocks 的只读视图（不进 effect 依赖，审查 V-2）。
  const blocksRef = useRef(renderBlocks);
  blocksRef.current = renderBlocks;
  const rawBlocksRef = useRef(blocks);
  rawBlocksRef.current = blocks;
  const highlightSeqRef = useRef(0);
  const [highlightSeq, setHighlightSeq] = useState(0);

  const jumpTo = useCallback((messageId: string) => {
    let index = blocksRef.current.findIndex(block => block.kind === 'message' && block.message.id === messageId);
    if (index < 0) {
      // 目标消息位于已折叠轮次或默认收起的工作步骤中：先找到所属轮次并自动展开。
      let ownerTurnId: string | null = null;
      for (const bk of rawBlocksRef.current) {
        if (bk.kind === 'message' && bk.message.role === 'user' && !bk.message.skillName) {
          ownerTurnId = bk.message.id;
        }
        if (bk.kind === 'message' && bk.message.id === messageId) {
          break;
        }
      }
      if (!ownerTurnId) return;
      const turnToOpen = ownerTurnId;
      setCollapsedTurns(prev => {
        if (!prev.has(turnToOpen)) return prev;
        const next = new Set(prev);
        next.delete(turnToOpen);
        return next;
      });
      setExpandedWorkTurns(prev => {
        if (prev.has(turnToOpen)) return prev;
        const next = new Set(prev);
        next.add(turnToOpen);
        return next;
      });
      stickRef.current = false;
      reportAtBottom(false);
      highlightSeqRef.current += 1;
      setHighlightSeq(highlightSeqRef.current);
      setHighlight(messageId);
      return;
    }
    // 用户主动跳离底部：解除贴底跟随，否则流式贴底 effect 会立刻把视口
    // 拽回底部（审查 N-8）。
    stickRef.current = false;
    reportAtBottom(false);
    // 以目标为中心开窗（审查 V-1）：旧实现用新旧窗口并集，长会话一次跳转
    // 会把两点之间全部块挂载，直接击穿虚拟化。
    setRange([Math.max(0, index - ITEM_OVERSCAN), Math.min(blocksRef.current.length, index + 1 + ITEM_OVERSCAN)]);
    highlightSeqRef.current += 1;
    setHighlightSeq(highlightSeqRef.current);
    setHighlight(messageId);
  }, [reportAtBottom, stickRef]);

  const scrollToBottom = useCallback(() => {
    stickRef.current = true;
    reportAtBottom(true);
    const total = blocksRef.current.length;
    setRange([Math.max(0, total - INITIAL_TAIL), total]);
    requestAnimationFrame(() => {
      const element = scrollRef.current;
      if (element) element.scrollTop = element.scrollHeight;
      recomputeRef.current();
    });
  }, [reportAtBottom, stickRef]);

  useImperativeHandle(ref, () => ({ jumpTo, scrollToBottom }), [jumpTo, scrollToBottom]);

  // 目标块渲染出来后再滚动 + 高亮，几秒后自动熄灭。不依赖 blocks（审查 V-2）：
  // 依赖含 blocks 时流式期间每帧重发 scrollIntoView 并重置熄灭定时器，用户被
  // 钉死在目标消息上。
  useEffect(() => {
    if (!highlight) return;
    let attempts = 0;
    let raf = 0;
    const tryScroll = () => {
      const index = blocksRef.current.findIndex(block => block.kind === 'message' && block.message.id === highlight);
      const node = index >= 0 ? itemRefs.current[index] : undefined;
      if (node) {
        node.scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      }
      // 目标块尚未挂载（渲染窗口刚扩展），最多再等 ~500ms。
      if (attempts++ < 30) raf = requestAnimationFrame(tryScroll);
    };
    raf = requestAnimationFrame(tryScroll);
    const timer = window.setTimeout(() => setHighlight(null), 1800);
    return () => { cancelAnimationFrame(raf); window.clearTimeout(timer); };
  }, [highlight, highlightSeq]);

  // 流式尾块豁免截断（审查 V-3）：正在增长的最后一条 assistant 消息若也被
  // 字符上限截断，贴底观看时正文冻结、只剩计数在跳。
  const streamingTailId = useMemo(() => {
    if (!busy) return null;
    // 只有「最后一个块本身是 assistant 消息」才可能是正在增长的文字。
    // 若最后是 tools/subagent，说明上方 assistant 已完成、当前在跑工具，
    // 旧实现跳过工具块继续向上找，会把已完成的长回复误判为流式尾块而绕过截断。
    const last = blocks[blocks.length - 1];
    if (last?.kind === 'message' && last.message.role === 'assistant') return last.message.id;
    return null;
  }, [blocks, busy]);

  const showAgentBadges = useMemo(() => {
    const providers = new Set<string>();
    let hasSwitch = false;
    for (const block of blocks) {
      if (block.kind !== 'message') continue;
      if (block.message.modelSwitch) hasSwitch = true;
      if (block.message.role === 'assistant' && block.message.agentProvider) providers.add(block.message.agentProvider);
    }
    return hasSwitch || providers.size > 1;
  }, [blocks]);

  return (
    <div
      className={`agent-chat-messages align-${messageAlignment}`}
      ref={scrollRef}
      onScroll={onScroll}
      data-has-suggestions={onPickSuggestion ? 'true' : undefined}
    >
      {forkedFrom && (
        <div className="agent-fork-banner">
          <GitBranch aria-hidden="true" />
          <span>分叉自：{forkedFrom.sessionTitle || forkedFrom.sessionId}</span>
          {onOpenParentSession && (
            <button type="button" className="agent-btn small" onClick={() => onOpenParentSession(forkedFrom.sessionId)}>
              打开原会话
            </button>
          )}
        </div>
      )}
      {blocks.length === 0 && !localError && (
        <div className="agent-chat-empty">
          <div className="agent-empty-badge">
            <AgentIcon provider={provider} className="agent-chat-empty-logo" />
          </div>
          <div className="agent-empty-title">
            {projectPath ? projectPath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || '新对话' : '新对话'}
          </div>
          {projectPath && <div className="agent-empty-path" title={projectPath}>{projectPath}</div>}
          <div className="agent-chat-empty-hint">输入消息开始对话，输入 / 查看命令与 Skill，输入 @ 引用项目文件。</div>
          {onPickSuggestion && (
            <div className="agent-empty-suggestions">
              {EMPTY_SUGGESTIONS.map(item => (
                <button
                  key={item.label}
                  type="button"
                  className="agent-empty-suggestion"
                  onClick={() => onPickSuggestion(item.prompt)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {renderBlocks.map((block, index) => {
        // 直接在 JSX map 中渲染（审查 V-15）：不再为全部 n 块分配中间包装对象，
        // 流式期间的重渲染少一层 O(n) 对象分配。
        // 短会话（<= INITIAL_TAIL）或贴底时的末尾新块直接同步渲染，避免首条消息从 0→1 时
        // range 仍为 [0, 0] 导致空态卸载后出现 1 帧白屏闪烁。
        const key = blockKey(block);
        const visible = renderBlocks.length <= INITIAL_TAIL
          || (index >= range[0] && index < range[1])
          || (stickRef.current && index >= renderBlocks.length - 3);
        const height = visible ? undefined : heights.current.get(key) ?? estimateBlockHeight(block);
        return (
          <div
            key={key}
            data-vindex={index}
            data-vkey={key}
            ref={visible ? attachVisibleItem : attachPlaceholderItem}
            className={highlight === key ? 'agent-chat-item agent-chat-item-highlight' : 'agent-chat-item'}
            style={height == null ? undefined : { height }}
          >
            {visible ? (
              block.kind === 'workSummary' ? (
                block.stepCount > 0 ? (
                  <button
                    type="button"
                    className={`agent-work-duration-bar clickable${block.expanded ? ' open' : ''}`}
                    aria-expanded={block.expanded}
                    onClick={() => toggleWorkSteps(block.turnId)}
                    title={block.expanded ? '收起本轮工具执行过程' : `展开查看本轮 ${block.stepCount} 步执行过程`}
                  >
                    <span>
                      {block.durationMs >= 1000
                        ? `工作了 ${formatWorkDuration(block.durationMs)} · ${block.stepCount} 步`
                        : `已完成 ${block.stepCount} 步`}
                    </span>
                    {block.expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                  </button>
                ) : (
                  <div className="agent-work-duration-bar">
                    <span>工作了 {formatWorkDuration(block.durationMs)}</span>
                  </div>
                )
              ) : block.kind === 'collapsedTurn' ? (
                <button
                  type="button"
                  className="agent-collapsed-turn"
                  onClick={() => toggleTurnCollapse(block.turnId)}
                >
                  <ChevronDown aria-hidden="true" />
                  <span>已折叠本轮回复（{block.count} 项）· 点击展开</span>
                </button>
              ) : (
                <>
                  {block.kind === 'tools'
                    ? (
                      <PairedToolList
                        sessionId={sessionId}
                        messages={block.messages}
                        projectPath={projectPath}
                        isTailRunning={busy && index === renderBlocks.length - 1}
                        renderSubagent={renderSubagentCard}
                      />
                    )
                    : block.kind === 'subagent'
                      ? <SubagentGroup name={block.name} messages={block.messages} projectPath={projectPath} workDir={workDir} />
                      : (() => {
                      const message = block.message;
                      if (message.modelSwitch) {
                        return <ModelSwitchDivider at={message.createdAt} info={message.modelSwitch} />;
                      }
                      if (message.systemNotice) {
                        return <SystemNoticeBlock at={message.createdAt} notice={message.systemNotice} />;
                      }
                      if (message.role === 'user') {
                        return (
                          <UserBubble
                            projectPath={projectPath}
                            workDir={workDir}
                            message={message}
                            slashCatalog={slashCatalog}
                            hasResponse={turnHasResponse.has(message.id)}
                            collapsed={collapsedTurns.has(message.id)}
                            textExpanded={expandedUserMessages.has(message.id)}
                            onToggleCollapse={toggleTurnCollapse}
                            onToggleTextExpand={toggleUserMessageExpand}
                            onEdit={onEdit}
                            onReply={onReply}
                            onRewind={!busy ? onRewind : undefined}
                            onPreview={openPreview}
                            onOpenFileLink={onOpenFileLink}
                          />
                        );
                      }
                      if (message.role === 'assistant') {
                        return (
                          <AssistantBubble
                            message={message}
                            streaming={message.id === streamingTailId}
                            onReply={onReply}
                            onFork={!busy ? onFork : undefined}
                            onOpenFileLink={onOpenFileLink}
                            projectPath={projectPath}
                            workDir={workDir}
                            onPreviewFile={onPreviewFile}
                            onPreviewCode={onPreviewCode}
                            onPreviewPort={onPreviewPort}
                            showProviderBadge={showAgentBadges}
                          />
                        );
                      }
                      return (
                        <PairedToolList
                          messages={[message]}
                          projectPath={projectPath}
                          renderSubagent={renderSubagentCard}
                        />
                      );
                    })()}
                  {block.turnChanges && block.turnChanges.length > 0 && (
                    onOpenGitDiff ? (
                      <SessionChangedFilesCard
                        repoRoot={effectiveRepoRoot}
                        branch={sessionChangedFiles?.branch}
                        files={block.turnChangedFiles ?? []}
                        sessionTitle={sessionTitle}
                        onOpenGitDiff={onOpenGitDiff}
                        onPreviewFile={onPreviewFile}
                        onGitMutated={onGitMutated}
                      />
                    ) : (
                      <TurnDiffCard changes={block.turnChanges} onOpenGitDiff={onOpenGitDiff} />
                    )
                  )}
                </>
              )
            ) : null}
          </div>
        );
      })}
      {approvals.map((approval, index) => (
        <ApprovalCard key={approval.id} approval={approval} onAnswer={onAnswer} keyboardActive={index === 0} />
      ))}
      {busy && (
        <div className="agent-bubble-row assistant agent-thinking-row" role="status" aria-live="polite">
          {/* 带思考面板时固定宽度：折叠态那一行是 nowrap + 省略号，宽度若跟着内容走，
              思考文字每跳动一次气泡就伸缩一次，看起来像整页在抖。 */}
          <div className={`agent-bubble assistant agent-thinking-bubble${thinking ? ' has-thinking' : ''}`}>
            <span className="agent-thinking-head">
              <span>
                {busyText}…
                {thinkingSince != null && <ElapsedBadge since={thinkingSince} />}
              </span>
              <span className="agent-thinking-dots" aria-hidden="true"><span /><span /><span /></span>
            </span>
            {/* 思考内容贴在状态行下方：折叠态一行跟随最新思考，展开可看尾部全文。
                没有思考（如纯工具执行）时面板自身返回 null，不影响原有观感。 */}
            {thinking && (busyText !== '后台任务执行中' || thinking.active) && (
              <ThinkingPanel thinking={thinking} running={busyText !== '后台任务执行中' || thinking.active} />
            )}
          </div>
        </div>
      )}
      {!busy && sessionChangedFiles && sessionChangedFiles.files.length > 0 && onOpenGitDiff && (() => {
        let lastUserRenderIdx = -1;
        for (let idx = renderBlocks.length - 1; idx >= 0; idx -= 1) {
          const b = renderBlocks[idx];
          if (b.kind === 'message' && b.message.role === 'user') {
            lastUserRenderIdx = idx;
            break;
          }
        }
        const tailBlocks = lastUserRenderIdx >= 0 ? renderBlocks.slice(lastUserRenderIdx + 1) : renderBlocks;
        const alreadyShownInTurn = tailBlocks.some(b => 'turnChanges' in b && b.turnChanges && b.turnChanges.length > 0);
        if (alreadyShownInTurn) return null;
        return (
          <SessionChangedFilesCard
            repoRoot={sessionChangedFiles.repoRoot}
            branch={sessionChangedFiles.branch}
            files={sessionChangedFiles.files}
            sessionTitle={sessionTitle}
            onOpenGitDiff={onOpenGitDiff}
            onPreviewFile={onPreviewFile}
            onGitMutated={onGitMutated}
          />
        );
      })()}
      {sessionError && <div className="agent-chat-error">{sessionError}</div>}
      {localError && <div className="agent-chat-error">{localError}</div>}
      {/* 预览弹窗挂在滚动容器外层的末尾：不参与虚拟化窗口，也不会随消息块卸载。 */}
      {preview && previewImages.length > 0 && (
        <ImageLightbox
          images={previewImages}
          index={preview.index}
          onIndexChange={index => setPreview(current => (current ? { ...current, index } : current))}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
});
