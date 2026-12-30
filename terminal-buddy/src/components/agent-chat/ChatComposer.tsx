import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ClipboardEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  AtSign,
  ChevronDown,
  CircleStop,
  Compass,
  CornerDownLeft,
  FileText,
  Layers,
  Paperclip,
  Pencil,
  Play,
  Reply,
  Send,
  Shield,
  Sparkles,
  ShieldAlert,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import type {
  AiConfigOption,
  AiContextUsage,
  PendingInput,
  SlashCatalog,
  AgentSelection,
  AiCatalog,
} from '../../services/tauri';
import type { AgentDraftImage } from '../../stores/appStore';
import { TodoCard } from './TodoCard';
import { PendingItem } from './PendingItem';
import { ModelSwitcher } from './ModelSwitcher';
import { AcpConfigDropdown } from './AcpConfigDropdown';
import { SlashCompletions, type SlashCommandItem } from './SlashCompletions';
import { MentionCompletions, type ActiveMention, type MentionCandidate } from './MentionCompletions';
import { AgentIcon } from './AgentIcon';
import { AgentMentionLabel } from './AgentMentionLabel';
import { AGENT_DISPLAY_NAMES, type DraftAgentMode } from './agentDispatchDraft';
import type { DispatchTemplate } from './dispatchTemplates';
import { continueComposerList, deleteComposerKeywordAtCursor, tokenizeComposerDraft } from './composerDraft';
import { agentMentionSpans, type AgentMentionSpan } from './agentSelection';
import { AgentSelectionEditor } from './AgentSelectionEditor';
import { compact, contextPercent, contextSummary } from './UsagePanel';
import { getAppSettings, saveAppSettings } from '../../utils/settings';

export interface DraftFileAttachment {
  id: string;
  name: string;
  /** 项目相对路径或文件名（@引用形式） */
  path: string;
  /** 非工作区文本/代码文件时内联其正文内容 */
  inlineText?: string;
}

interface ChatComposerProps {
  sessionId: string;
  provider: 'claude' | 'codex' | 'antigravity';
  sessionReady: boolean;
  providerId?: string | null;
  providerName?: string | null;
  model?: string | null;
  configOptions?: AiConfigOption[];
  probingModels: boolean;
  onProbeModels?: (force?: boolean) => void;
  onSetConfigOption?: (configId: string, value: string) => void;
  onSwitchModel: (providerId: string, model: string) => void;
  onHandoffProvider?: (targetAgent: 'claude' | 'codex' | 'antigravity', providerId: string, model: string) => void;
  planMode?: boolean;
  onTogglePlanMode?: () => void;
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | null;
  onChangePermissionMode?: (mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | null) => void;
  /** Claude 回合结束后预测的下一步提示词（prompt_suggestion），点击填入输入框。 */
  promptSuggestion?: string | null;
  dragOver?: boolean;
  todos: NonNullable<import('../../services/tauri').AiSession['todos']>;
  pending: PendingInput[];
  queuePaused: boolean;
  onResumeQueue: () => void;
  onFlushAll: () => void;
  onEditPending: (requestId: string, text: string) => Promise<boolean>;
  onFlushPending: (requestId: string) => void;
  onDeletePending: (requestId: string) => void;
  replyTo: { id: string; preview: string } | null;
  onJumpToReply: (id: string) => void;
  onClearReply: () => void;
  editingMessage?: { id: string; preview: string } | null;
  onJumpToEditing?: (id: string) => void;
  onCancelEdit?: () => void;
  agentSelections?: AgentSelection[];
  agentCatalog?: AiCatalog | null;
  onLoadAgentCatalog?: () => void;
  onAgentSelectionChange?: (selection: AgentSelection, mode: 'handoff' | 'delegate', mention?: AgentMentionSpan) => void;
  slashCatalog?: SlashCatalog | null;
  slashItems: SlashCommandItem[];
  slashIndex: number;
  onPickSlash: (command: string) => void;
  activeMention: ActiveMention | null;
  mentionItems: MentionCandidate[];
  mentionLoading: boolean;
  mentionIndex: number;
  onPickMention: (item: MentionCandidate) => void;
  draftAgentMode?: DraftAgentMode;
  onDismissHandoffMention?: () => void;
  onConvertHandoffToInline?: () => void;
  attachedFiles: DraftFileAttachment[];
  onRemoveAttachedFile: (id: string) => void;
  draftImages: AgentDraftImage[];
  onRemoveDraftImage: (id: string) => void;
  onAddAttachments: (files: File[]) => void;
  draft: string;
  onDraftChange: (nextVal: string, cursor: number) => void;
  onInputCursorChange: (val: string, cursor: number) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onTriggerAtMention: () => void;
  dispatchTemplates?: DispatchTemplate[];
  onPickDispatchTemplate?: (prompt: string) => void;
  onSaveDispatchTemplate?: (name: string) => Promise<void> | void;
  onSend: (steer?: boolean) => void;
  onSteerFirstPending: () => void;
  onStop: () => void;
  running: boolean;
  busy: boolean;
  sending: boolean;
  contextUsage?: AiContextUsage | null;
  onOpenUsage: () => void;
  atBottom: boolean;
  onScrollToBottom: () => void;
  approvalsSlot?: ReactNode;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
}

const MAX_TEXTAREA_HEIGHT = 200;
const MIN_TEXTAREA_HEIGHT = 38;

type ComposerResizeMode = 'width-left' | 'width-right' | 'height' | 'both';

/** 迷你环形上下文进度指示：直观传达占用比例，超过 80% 转琥珀色、92% 转告警红。 */
function ContextRing({ percent }: { percent: number | null }) {
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const clamped = percent == null ? 0 : Math.min(100, Math.max(0, percent));
  const offset = circumference * (1 - clamped / 100);
  const level = clamped >= 92 ? 'critical' : clamped >= 80 ? 'warn' : '';
  return (
    <svg className={`agent-context-ring${level ? ` ${level}` : ''}`} viewBox="0 0 16 16" aria-hidden="true">
      <circle className="agent-context-ring-track" cx="8" cy="8" r={radius} />
      {percent != null && (
        <circle
          className="agent-context-ring-fill"
          cx="8"
          cy="8"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
        />
      )}
    </svg>
  );
}


type PermissionModeValue = 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | null;

const PERMISSION_OPTIONS: { value: PermissionModeValue; label: string; desc: string }[] = [
  { value: null, label: '默认权限', desc: '沿用 Agent 管理中的全局默认设置' },
  { value: 'default', label: '每次询问', desc: '写文件与执行命令前均需人工确认' },
  { value: 'acceptEdits', label: '自动编辑', desc: '自动允许编辑文件，高危命令仍需确认' },
  { value: 'bypassPermissions', label: '完全放行', desc: '跳过所有工具审批确认，全自动执行' },
];

const CLAUDE_PERMISSION_OPTIONS: { value: PermissionModeValue; label: string; desc: string }[] = [
  PERMISSION_OPTIONS[0],
  PERMISSION_OPTIONS[1],
  PERMISSION_OPTIONS[2],
  { value: 'auto', label: '智能审批', desc: 'Claude auto 模式：分类器自动批准低风险操作，高危操作仍询问' },
  PERMISSION_OPTIONS[3],
];

function PermissionModeDropdown({
  value,
  disabled,
  planMode,
  provider,
  onChange,
}: {
  value: PermissionModeValue;
  disabled: boolean;
  planMode: boolean;
  provider: 'claude' | 'codex' | 'antigravity';
  onChange: (mode: PermissionModeValue) => void;
}) {
  const options = provider === 'claude' ? CLAUDE_PERMISSION_OPTIONS : PERMISSION_OPTIONS;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  const [defaultPerm, setDefaultPerm] = useState<PermissionModeValue>(() => getAppSettings().defaultAgentPermissionMode ?? null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sync = () => setDefaultPerm(getAppSettings().defaultAgentPermissionMode ?? null);
    window.addEventListener('app-settings-changed', sync);
    return () => window.removeEventListener('app-settings-changed', sync);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const close = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  const current = options.find(opt => opt.value === value) ?? options[0];
  const Icon = value === 'bypassPermissions'
    ? ShieldAlert
    : value === 'acceptEdits' || value === 'auto'
      ? ShieldCheck
      : Shield;

  const toggleMenu = () => {
    if (open) { setOpen(false); return; }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 248));
      setPos({ left, bottom: Math.max(8, window.innerHeight - rect.top + 6) });
    }
    setOpen(true);
  };

  return (
    <div className="agent-perm-switcher">
      <button
        type="button"
        ref={triggerRef}
        className={`agent-perm-trigger${value ? ` mode-${value}` : ''}`}
        disabled={disabled}
        title={planMode ? `当前处于 Plan 只读模式；退出 Plan 后将按「${current.label}」执行` : `执行权限：${current.label}（${current.desc}）`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={toggleMenu}
      >
        <Icon size={13} aria-hidden="true" />
        <span>{current.label}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open && pos && createPortal(
        <div
          ref={menuRef}
          className="agent-model-menu agent-perm-menu"
          role="listbox"
          style={{ left: pos.left, bottom: pos.bottom, width: 240 }}
        >
          <div className="agent-model-group-title">执行权限（与 Plan 模式独立）</div>
          {options.map(opt => {
            const active = opt.value === value;
            return (
              <button
                key={opt.value ?? 'inherit-default'}
                type="button"
                role="option"
                aria-selected={active}
                className={`agent-model-option agent-perm-option${active ? ' active' : ''}`}
                onClick={() => {
                  setOpen(false);
                  if (!active) onChange(opt.value);
                }}
              >
                <span className="agent-perm-opt-head">
                  <span className="agent-perm-opt-title">{opt.label}</span>
                  {opt.value === defaultPerm && <span className="agent-perm-default-tag">新会话默认</span>}
                </span>
                <span className="agent-perm-opt-desc">{opt.desc}</span>
              </button>
            );
          })}
          <div className="agent-perm-default-footer" onMouseDown={e => e.stopPropagation()}>
            <span className="agent-perm-default-label">新会话默认权限</span>
            <select
              className="agent-perm-default-select"
              aria-label="新会话默认权限"
              value={defaultPerm ?? ''}
              onChange={e => {
                const next = (e.target.value || null) as 'default' | 'acceptEdits' | 'bypassPermissions' | null;
                setDefaultPerm(next);
                saveAppSettings({ ...getAppSettings(), defaultAgentPermissionMode: next });
              }}
            >
              <option value="">默认权限（全局）</option>
              <option value="default">每次询问</option>
              <option value="acceptEdits">自动编辑</option>
              <option value="bypassPermissions">完全放行</option>
            </select>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

/**
 * Orca 风格 Floating Card Composer：
 * - 居中阅读宽度与消息流保持同一轴线；
 * - 上沿 Attached Dock 紧贴卡片承载审批卡、任务清单、子代理 Worker Dock、排队队列与引用条；
 * - 中部自适应高度输入区；
 * - 底栏集成模型切换、ACP 动态选项、@ 文件、附件、上下文占比与发送/插话/停止动作。
 */
export const ChatComposer = memo(function ChatComposer({
  sessionId,
  provider,
  sessionReady,
  providerId,
  providerName,
  model,
  configOptions,
  probingModels,
  onProbeModels,
  onSetConfigOption,
  onSwitchModel,
  onHandoffProvider,
  planMode = false,
  onTogglePlanMode,
  permissionMode = null,
  onChangePermissionMode,
  promptSuggestion = null,
  dragOver = false,
  todos,
  pending,
  queuePaused,
  onResumeQueue,
  onFlushAll,
  onEditPending,
  onFlushPending,
  onDeletePending,
  replyTo,
  onJumpToReply,
  onClearReply,
  editingMessage,
  onJumpToEditing,
  onCancelEdit,
  agentSelections = [],
  agentCatalog,
  onLoadAgentCatalog,
  onAgentSelectionChange,
  slashCatalog,
  slashItems,
  slashIndex,
  onPickSlash,
  activeMention,
  mentionItems,
  mentionLoading,
  mentionIndex,
  onPickMention,
  draftAgentMode,
  onDismissHandoffMention,
  onConvertHandoffToInline,
  attachedFiles,
  onRemoveAttachedFile,
  draftImages,
  onRemoveDraftImage,
  onAddAttachments,
  draft,
  onDraftChange,

  onInputCursorChange,
  onKeyDown,
  onPaste,
  onCompositionStart,
  onCompositionEnd,
  onTriggerAtMention,
  dispatchTemplates = [],
  onPickDispatchTemplate,
  onSaveDispatchTemplate,
  onSend,
  onSteerFirstPending,
  onStop,
  running,
  busy,
  sending,
  contextUsage,
  onOpenUsage,
  atBottom,
  onScrollToBottom,
  approvalsSlot,
  inputRef,
  fileInputRef,
}: ChatComposerProps) {
  const [editingAgent, setEditingAgent] = useState<AgentMentionSpan | null>(null);
  const mentions = useMemo(() => agentMentionSpans(draft), [draft]);
  const closeAgentEditor = useCallback(() => setEditingAgent(null), []);
  const openAgentEditor = (mention: AgentMentionSpan) => { setEditingAgent(mention); onLoadAgentCatalog?.(); };
  const draftSegments = useMemo(() => {
    let offset = 0;
    return tokenizeComposerDraft(draft, slashCatalog).map(segment => {
      const start = offset;
      offset += segment.kind === 'text' ? segment.text.length : segment.raw.length;
      return { segment, start };
    });
  }, [draft, slashCatalog]);
  const highlightRef = useRef<HTMLDivElement>(null);
  const highlightTextRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const syncDraftHighlight = useCallback(() => {
    const input = inputRef.current;
    const highlight = highlightRef.current;
    const content = highlightTextRef.current;
    if (!input || !highlight || !content) return;
    const style = window.getComputedStyle(input);
    // 排除滚动条宽度，确保长文本折行、光标和背景标记始终对齐。
    content.style.width = `${Math.max(0, input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight))}px`;
    // 保留原始词元的排版占位：先批量测量几何尺寸再批量写样式，避免循环内读写交替触发同步重排。
    const measurements: Array<{ slot: HTMLElement; badge: HTMLElement; fitsLine: boolean; scaleX: number }> = [];
    for (const slot of content.querySelectorAll<HTMLElement>('.agent-draft-agent-slot')) {
      const raw = slot.querySelector<HTMLElement>('.agent-draft-agent-raw');
      const badge = slot.querySelector<HTMLElement>('.agent-draft-agent-badge');
      if (!raw || !badge) continue;
      const rects = raw.getClientRects();
      const fitsLine = rects.length === 1 && rects[0].width > 0;
      const scaleX = fitsLine ? Math.min(1, rects[0].width / Math.max(1, badge.offsetWidth)) : 1;
      measurements.push({ slot, badge, fitsLine, scaleX });
    }
    for (const { slot, badge, fitsLine, scaleX } of measurements) {
      slot.classList.toggle('is-badge', fitsLine);
      if (fitsLine) {
        badge.style.transform = `translateY(-50%) scaleX(${scaleX})`;
      }
    }
    highlight.scrollTop = input.scrollTop;
    highlight.scrollLeft = input.scrollLeft;
  }, [inputRef]);

  const handleDraftKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    onKeyDown(event);
    if (event.defaultPrevented || composingRef.current || event.nativeEvent.isComposing
      || event.nativeEvent.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
    const input = event.currentTarget;
    if (event.key === 'Backspace' && !event.shiftKey) {
      const next = deleteComposerKeywordAtCursor(input.value, input.selectionStart, input.selectionEnd, slashCatalog);
      if (!next) return;
      event.preventDefault();
      onDraftChange(next.text, next.cursor);
      window.requestAnimationFrame(() => inputRef.current?.setSelectionRange(next.cursor, next.cursor));
      return;
    }
    if (event.key !== 'Enter' || !event.shiftKey) return;
    const next = continueComposerList(input.value, input.selectionStart, input.selectionEnd);
    if (!next) return;
    event.preventDefault();
    onDraftChange(next.text, next.cursor);
    window.requestAnimationFrame(() => inputRef.current?.setSelectionRange(next.cursor, next.cursor));
  }, [inputRef, onDraftChange, onKeyDown, slashCatalog]);

  const [dismissedSuggestion, setDismissedSuggestion] = useState<string | null>(null);
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false);
  const [templateSaveName, setTemplateSaveName] = useState('');
  const templateAnchorRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setEditingAgent(null);
    setTemplateMenuOpen(false);
    setDismissedSuggestion(null);
  }, [sessionId]);

  useEffect(() => {
    if (!templateMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (templateAnchorRef.current?.contains(event.target as Node)) return;
      setTemplateMenuOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setTemplateMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [templateMenuOpen]);
  // 自适应输入高度：单行起步，随草稿自然撑高并在 MAX_TEXTAREA_HEIGHT 后内部滚动；
  // 用户手动拖拽设定 inputHeight 后固定为该高度，仅调整输入框部分。
  const [composerWidth, setComposerWidth] = useState<number | null>(
    () => getAppSettings().agentComposerWidth,
  );
  const [inputHeight, setInputHeight] = useState<number | null>(
    () => getAppSettings().agentComposerHeight,
  );
  const shellRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const resizeActiveRef = useRef(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const sync = () => {
      if (resizeActiveRef.current) return;
      const settings = getAppSettings();
      setComposerWidth(settings.agentComposerWidth);
      setInputHeight(settings.agentComposerHeight);
    };
    window.addEventListener('app-settings-changed', sync);
    return () => window.removeEventListener('app-settings-changed', sync);
  }, []);

  useEffect(() => () => resizeCleanupRef.current?.(), []);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (inputHeight != null) {
      el.style.maxHeight = 'none';
      el.style.height = `${inputHeight}px`;
      el.style.overflowY = el.scrollHeight > inputHeight ? 'auto' : 'hidden';
    } else {
      el.style.maxHeight = '';
      el.style.height = 'auto';
      const next = Math.min(MAX_TEXTAREA_HEIGHT, Math.max(MIN_TEXTAREA_HEIGHT, el.scrollHeight));
      el.style.height = `${next}px`;
      el.style.overflowY = el.scrollHeight > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden';
    }
    syncDraftHighlight();
  }, [draft, inputRef, inputHeight, syncDraftHighlight]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const observer = new ResizeObserver(syncDraftHighlight);
    observer.observe(input);
    return () => observer.disconnect();
  }, [inputRef, syncDraftHighlight]);

  const persistComposerSize = useCallback((width: number | null, height: number | null) => {
    const current = getAppSettings();
    saveAppSettings({ ...current, agentComposerWidth: width, agentComposerHeight: height });
  }, []);

  const resetComposerWidth = useCallback(() => {
    setComposerWidth(null);
    persistComposerSize(null, getAppSettings().agentComposerHeight);
  }, [persistComposerSize]);

  const resetInputHeight = useCallback(() => {
    setInputHeight(null);
    persistComposerSize(getAppSettings().agentComposerWidth, null);
  }, [persistComposerSize]);

  const startResize = useCallback((mode: ComposerResizeMode, event: ReactPointerEvent<HTMLSpanElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const card = cardRef.current;
    const shell = shellRef.current;
    const textarea = inputRef.current;
    if (!card || !shell || !textarea) return;

    resizeCleanupRef.current?.();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = shell.getBoundingClientRect().width;
    const startHeight = textarea.getBoundingClientRect().height || MIN_TEXTAREA_HEIGHT;
    const footer = card.closest('.agent-chat-composer') as HTMLElement | null;
    const footerStyle = footer ? window.getComputedStyle(footer) : null;
    const footerInnerWidth = footer
      ? footer.clientWidth
        - (parseFloat(footerStyle?.paddingLeft || '0') || 0)
        - (parseFloat(footerStyle?.paddingRight || '0') || 0)
      : window.innerWidth - 32;
    const maxWidth = Math.max(280, footerInnerWidth);
    const minWidth = Math.min(360, maxWidth);
    const maxHeight = Math.max(260, Math.min(900, Math.round(window.innerHeight * 0.65)));
    const changesWidth = mode === 'width-left' || mode === 'width-right' || mode === 'both';
    const changesHeight = mode === 'height' || mode === 'both';

    let latestWidth = startWidth;
    let latestHeight = startHeight;
    let latestClient = { x: startX, y: startY };
    let frame: number | null = null;
    resizeActiveRef.current = true;

    const applySize = () => {
      frame = null;
      const dx = latestClient.x - startX;
      const dy = latestClient.y - startY;
      if (changesWidth) {
        // 卡片始终横向居中，右缘位移 dx 对应宽度变化 2*dx，手柄始终跟随指针。
        const rawWidth = mode === 'width-left' ? startWidth - 2 * dx : startWidth + 2 * dx;
        latestWidth = Math.round(Math.min(maxWidth, Math.max(minWidth, rawWidth)));
        setComposerWidth(latestWidth);
      }
      if (changesHeight) {
        // 底部固定、向上撑高卡片，顶部手柄位移 -dy 与输入框高度增量一致。
        latestHeight = Math.round(Math.min(maxHeight, Math.max(MIN_TEXTAREA_HEIGHT, startHeight - dy)));
        setInputHeight(latestHeight);
      }
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      latestClient = { x: moveEvent.clientX, y: moveEvent.clientY };
      if (frame === null) frame = requestAnimationFrame(applySize);
    };

    const cleanup = () => {
      if (frame !== null) {
        cancelAnimationFrame(frame);
        applySize();
      }
      document.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('pointerup', handlePointerEnd);
      document.removeEventListener('pointercancel', handlePointerEnd);
      window.removeEventListener('blur', cleanup);
      document.body.style.userSelect = previousUserSelect;
      resizeActiveRef.current = false;
      resizeCleanupRef.current = null;
      persistComposerSize(changesWidth ? latestWidth : getAppSettings().agentComposerWidth, changesHeight ? latestHeight : getAppSettings().agentComposerHeight);
    };

    const handlePointerEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId === pointerId) cleanup();
    };

    const previousUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    document.addEventListener('pointermove', handlePointerMove, { passive: true });
    document.addEventListener('pointerup', handlePointerEnd);
    document.addEventListener('pointercancel', handlePointerEnd);
    window.addEventListener('blur', cleanup);
    resizeCleanupRef.current = cleanup;
  }, [inputRef, persistComposerSize]);

  const shellStyle: CSSProperties | undefined = composerWidth != null
    ? { width: `${composerWidth}px`, maxWidth: '100%', marginLeft: 'auto', marginRight: 'auto' }
    : undefined;

  const hasContent = Boolean(draft.trim() || draftImages.length > 0 || attachedFiles.length > 0);
  const canSteer = running && (hasContent || pending.length > 0);
  const percent = contextPercent(contextUsage);
  const contextShort = percent != null
    ? `${percent}%`
    : contextUsage?.usedTokens
      ? compact(contextUsage.usedTokens)
      : contextUsage?.windowTokens
        ? compact(contextUsage.windowTokens)
        : null;
  const nonModelConfigs = (configOptions ?? []).filter(opt => opt.category !== 'model' && opt.id !== 'model');
  const modelDisabled = !sessionReady;
  const deferNextMessage = busy || pending.length > 0;

  return (
    <footer className="agent-chat-composer">
      <div className="agent-composer-shell" ref={shellRef} style={shellStyle}>
        {!atBottom && (
          <button
            type="button"
            className={`agent-scroll-bottom-pill${busy ? ' streaming' : ''}`}
            onClick={onScrollToBottom}
            aria-label="滚动到底部"
          >
            {busy && <span className="agent-scroll-bottom-dot" aria-hidden="true" />}
            <ArrowDown aria-hidden="true" />
            <span>{busy ? '正在输出 · 回到底部' : '回到底部'}</span>
          </button>
        )}

        <div className="agent-composer-dock">
          {approvalsSlot}
          <TodoCard todos={todos} sessionId={sessionId} running={running} />
          {pending.length > 0 && (
            <div className="agent-pending-list">
              {queuePaused && (
                <div className="agent-queue-paused" role="alert">
                  <AlertTriangle aria-hidden="true" />
                  <span>上一轮执行异常，排队消息已暂停自动发送</span>
                  <div className="agent-queue-paused-actions">
                    <button type="button" className="agent-btn small primary" onClick={onResumeQueue}>
                      <Play aria-hidden="true" />继续执行
                    </button>
                    {pending.length >= 2 && (
                      <button type="button" className="agent-btn small" onClick={onFlushAll}>
                        <Layers aria-hidden="true" />全部合并发送
                      </button>
                    )}
                  </div>
                </div>
              )}
              <div className="agent-pending-header">
                <div className="agent-pending-title">{pending.length} 条排队中</div>
                {pending.length >= 2 && !queuePaused && (
                  <button
                    type="button"
                    className="agent-btn small"
                    onClick={onFlushAll}
                    title="将全部排队消息合并为一条立即发送"
                  >
                    <Layers aria-hidden="true" />全部合并发送
                  </button>
                )}
              </div>
              {pending.map(item => (
                <PendingItem
                  key={item.requestId}
                  item={item}
                  onSave={onEditPending}
                  onFlush={onFlushPending}
                  onDelete={onDeletePending}
                />
              ))}
            </div>
          )}
        </div>

        <div className={`agent-composer-card${dragOver ? ' is-drag-over' : ''}`} ref={cardRef}>
          <span
            className="agent-composer-resize-handle left"
            role="separator"
            aria-orientation="vertical"
            title="左右拖动调整输入区宽度（保持横向居中），双击恢复默认宽度"
            onPointerDown={event => startResize('width-left', event)}
            onDoubleClick={resetComposerWidth}
          />
          <span
            className="agent-composer-resize-handle right"
            role="separator"
            aria-orientation="vertical"
            title="左右拖动调整输入区宽度（保持横向居中），双击恢复默认宽度"
            onPointerDown={event => startResize('width-right', event)}
            onDoubleClick={resetComposerWidth}
          />
          <span
            className="agent-composer-resize-handle top"
            role="separator"
            aria-orientation="horizontal"
            title="上下拖动调整输入框高度，双击恢复自适应高度"
            onPointerDown={event => startResize('height', event)}
            onDoubleClick={resetInputHeight}
          >
            <span className="agent-composer-resize-grip" aria-hidden="true" />
          </span>
          <span
            className="agent-composer-resize-handle corner"
            title="拖动同时调整输入区宽度和输入框高度，双击恢复默认"
            onPointerDown={event => startResize('both', event)}
            onDoubleClick={() => {
              setComposerWidth(null);
              setInputHeight(null);
              persistComposerSize(null, null);
            }}
          />
          {dragOver && (
            <div className="agent-composer-drop-hint" aria-live="polite">
              <Upload size={15} aria-hidden="true" />
              <span>松开鼠标以添加文件引用或图片附件</span>
            </div>
          )}
          {slashItems.length > 0 && (
            <SlashCompletions items={slashItems} activeIndex={slashIndex} onPick={onPickSlash} />
          )}
          {activeMention && slashItems.length === 0 && (
            <MentionCompletions
              items={mentionItems}
              loading={mentionLoading}
              activeIndex={mentionIndex}
              onPick={onPickMention}
            />
          )}

          {draftAgentMode?.mode === 'handoff' && (
            <div className="agent-mode-banner handoff" role="status">
              <span className="agent-mode-banner-main">
                <ArrowLeftRight size={13} aria-hidden="true" />
                <span>
                  发送时将自动交接至 <b>{AGENT_DISPLAY_NAMES[draftAgentMode.target.agent]}{draftAgentMode.target.model ? ` · ${draftAgentMode.target.model}` : ''}</b>
                  （保留当前引擎原线程）
                </span>
              </span>
              <span className="agent-mode-banner-actions">
                <button type="button" className="agent-mode-banner-btn" onClick={onConvertHandoffToInline}>改为句中派发</button>
                <button type="button" className="agent-mode-banner-btn subtle" onClick={onDismissHandoffMention}>仅作为文本提及</button>
              </span>
            </div>
          )}
          {draftAgentMode?.mode === 'delegate' && (
            <div className="agent-mode-banner delegate" role="status">
              <span className="agent-mode-banner-main wrap">
                <Sparkles size={13} aria-hidden="true" />
                <span>主控自主派发：</span>
                {draftAgentMode.targets.map(target => (
                  <span key={target} className={`agent-mode-chip agent-${target}`}>
                    <AgentIcon provider={target} />
                    <span>{AGENT_DISPLAY_NAMES[target]}</span>
                  </span>
                ))}
                <span className="agent-mode-banner-hint">完成后自动唤醒主会话</span>
                {planMode && (
                  <span className="agent-mode-banner-warn">当前为 Plan 只读规划模式，实施类写入任务需退出 Plan 后再派发</span>
                )}
              </span>
            </div>
          )}

          {editingMessage && (
            <div className="agent-edit-strip" role="status" aria-live="polite">
              <button
                type="button"
                className="agent-reply-jump"
                onClick={() => onJumpToEditing?.(editingMessage.id)}
                title={`点击跳转到原消息：${editingMessage.preview}`}
              >
                <Pencil aria-hidden="true" />
                <span className="agent-reply-preview">
                  正在编辑已发送消息：{editingMessage.preview}
                </span>
              </button>
              <button
                type="button"
                className="agent-edit-cancel"
                title="取消编辑并恢复原草稿 (Esc)"
                aria-label="取消编辑"
                onClick={onCancelEdit}
              >
                取消
              </button>
            </div>
          )}

          {promptSuggestion && !draft.trim() && promptSuggestion !== dismissedSuggestion && (
            <div className="agent-reply-strip">
              <button
                type="button"
                className="agent-reply-jump"
                onClick={() => { onDraftChange(promptSuggestion, promptSuggestion.length); }}
                title={`填入输入框（可编辑后发送）：${promptSuggestion}`}
              >
                <Sparkles aria-hidden="true" />
                <span className="agent-reply-preview">建议下一句：{promptSuggestion}</span>
              </button>
              <button
                type="button"
                className="agent-reply-close"
                title="忽略此建议"
                aria-label="忽略提示词建议"
                onClick={() => setDismissedSuggestion(promptSuggestion)}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          )}

          {replyTo && (
            <div className="agent-reply-strip">
              <button
                type="button"
                className="agent-reply-jump"
                onClick={() => onJumpToReply(replyTo.id)}
                title={`点击跳转到原消息：${replyTo.preview}`}
              >
                <Reply aria-hidden="true" />
                <span className="agent-reply-preview">回复：{replyTo.preview}</span>
              </button>
              <button
                type="button"
                className="agent-reply-close"
                title="取消引用 (Esc)"
                aria-label="取消引用"
                onClick={onClearReply}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          )}

          {attachedFiles.length > 0 && (
            <div className="agent-file-chips" aria-label="待发送文件附件">
              {attachedFiles.map(file => (
                <span className="agent-file-chip" key={file.id} title={file.path}>
                  <FileText aria-hidden="true" />
                  <span className="agent-file-chip-name">{file.inlineText != null ? file.name : `@${file.path}`}</span>
                  <button
                    type="button"
                    className="agent-file-chip-remove"
                    title="移除附件"
                    aria-label="移除附件"
                    onClick={() => onRemoveAttachedFile(file.id)}
                  >
                    <X aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {draftImages.length > 0 && (
            <div className="agent-attachments" aria-label="待发送图片">
              {draftImages.map(image => (
                <div className="agent-attachment" key={image.id}>
                  <img src={image.dataUrl} alt={image.name} title={image.name} />
                  <button
                    type="button"
                    className="agent-attachment-remove"
                    title="移除图片"
                    aria-label="移除图片"
                    onClick={() => onRemoveDraftImage(image.id)}
                  >
                    <X aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="agent-image-input"
            onChange={event => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              onAddAttachments(files);
            }}
          />

          <div className="agent-composer-editor">
            <div ref={highlightRef} className="agent-composer-highlight" aria-hidden="true">
              <div ref={highlightTextRef}>
                {draftSegments.map(({ segment, start }, index) => segment.kind === 'text'
                  ? <span key={index}>{segment.text}</span>
                  : segment.kind === 'agent'
                    ? <span key={index} data-agent-start={start} className={`agent-draft-agent-slot agent-${segment.agent}`}>
                        <span className="agent-draft-agent-raw">{segment.raw}</span>
                        <span className={`agent-user-agent-tag agent-${segment.agent} agent-draft-agent-badge`}>
                          <AgentMentionLabel agent={segment.agent} label={segment.label} />
                        </span>
                      </span>
                    : <span key={index} className={`agent-draft-token kind-${segment.kind}`}>{segment.raw}</span>)}
                {draft.endsWith('\n') ? '\u200b' : null}
              </div>
            </div>
            <textarea
              ref={inputRef}
              className="agent-input"
              aria-label="消息输入"
              onScroll={syncDraftHighlight}
              value={draft}
              rows={1}
              placeholder={running
                ? '输入下一条指令（Enter 排队，Ctrl+Enter 立即插话，输入 @ 引用文件）'
                : '向 AI 提问或交代任务（Enter 发送，Shift+Enter 换行，/ 命令，@ 文件）'}
              onChange={event => {
                const nextVal = event.target.value;
                onDraftChange(nextVal, event.target.selectionStart ?? nextVal.length);
              }}
              onClick={event => {
                const target = event.currentTarget;
                const cursor = target.selectionStart ?? target.value.length;
                onInputCursorChange(target.value, cursor);
                if (!composingRef.current && onAgentSelectionChange && target.selectionStart === target.selectionEnd) {
                  // 命中文字的实际区域才打开设置，点击行尾空白仍可正常落下光标。
                  const token = [...(highlightTextRef.current?.querySelectorAll<HTMLElement>('[data-agent-start]') ?? [])]
                    .find(node => [...node.getClientRects()].some(rect => event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom));
                  const mention = mentions.find(m => m.start === Number(token?.dataset.agentStart));
                  if (token && mention) openAgentEditor(mention);
                }
              }}
              onKeyUp={event => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  const target = event.currentTarget;
                  onInputCursorChange(target.value, target.selectionStart ?? target.value.length);
                }
              }}
              onKeyDown={handleDraftKeyDown}
              onPaste={onPaste}
              onDragOver={event => {
                if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
              }}
              onDrop={event => {
                const files = Array.from(event.dataTransfer?.files ?? []);
                if (files.length === 0) return;
                event.preventDefault();
                onAddAttachments(files);
              }}
              onCompositionStart={() => { composingRef.current = true; onCompositionStart(); }}
              onCompositionEnd={() => { composingRef.current = false; onCompositionEnd(); }}
            />
          </div>

          {onAgentSelectionChange && mentions.length > 0 && <div className="agent-target-chips" aria-label="本条消息的 Agent 配置">
            {mentions.filter((m, i) => mentions.findIndex(other => other.agent === m.agent && (other.model ?? '') === (m.model ?? '')) === i).map(m => {
              const selected = agentSelections.find(s => s.agent === m.agent && (s.model ?? '') === (m.model ?? ''));
              const supplier = agentCatalog?.providers.find(p => p.id === selected?.providerId);
              return <button key={`${m.agent}:${m.model ?? ''}`} type="button" className="agent-target-chip" onClick={() => openAgentEditor(m)} aria-label={`配置 ${AGENT_DISPLAY_NAMES[m.agent]}`}>
                <AgentIcon provider={m.agent} />{AGENT_DISPLAY_NAMES[m.agent]} · {supplier?.name ?? (selected?.providerId ? '所选供应商' : '默认供应商')} · {selected?.model || m.model || '默认模型'}{selected?.reasoningEffort ? ` · ${selected.reasoningEffort}` : ''}
              </button>;
            })}
          </div>}
          {editingAgent && onAgentSelectionChange && <AgentSelectionEditor key={`${editingAgent.agent}:${editingAgent.start}`} agent={editingAgent.agent}
            initial={agentSelections.find(s => s.agent === editingAgent.agent && (s.model ?? '') === (editingAgent.model ?? '')) ?? { agent: editingAgent.agent, model: editingAgent.model }}
            initialMode={mentions.length === 1 ? editingAgent.mode : 'delegate'} canHandoff={mentions.length === 1 && !draft.slice(0, editingAgent.start).trim()}
            sessionId={sessionId} catalog={agentCatalog} onClose={closeAgentEditor} onApply={(selection, mode) => {
              onAgentSelectionChange(selection, mode, editingAgent); closeAgentEditor();
              window.requestAnimationFrame(() => { const input = inputRef.current; input?.focus({ preventScroll: true }); input?.setSelectionRange(input.value.length, input.value.length); });
            }} />}

          <div className="agent-composer-toolbar">
            <div className="agent-composer-toolbar-left">
              <ModelSwitcher
                agent={provider}
                providerId={providerId}
                providerName={providerName}
                model={model}
                configOptions={provider === 'antigravity' ? configOptions : undefined}
                probing={probingModels}
                onProbe={onProbeModels}
                onPickConfigOption={onSetConfigOption}
                disabled={modelDisabled}
                running={deferNextMessage}
                disabledReason="会话尚未就绪"
                onPick={onSwitchModel}
                onHandoff={onHandoffProvider}
                placement="up"
              />
              {onTogglePlanMode && (
                <button
                  type="button"
                  className={`agent-mode-pill${planMode ? ' active-plan' : ''}`}
                  disabled={!sessionReady}
                  title={planMode ? '交互模式：Plan 只读规划（点击切回普通执行模式）' : '交互模式：普通执行（点击切换为 Plan 只读规划模式）'}
                  onClick={onTogglePlanMode}
                >
                  <Compass size={13} aria-hidden="true" />
                  <span>{planMode ? 'Plan' : '普通'}</span>
                </button>
              )}
              {onChangePermissionMode && provider !== 'antigravity' && (
                <PermissionModeDropdown
                  value={permissionMode}
                  disabled={!sessionReady}
                  planMode={planMode}
                  provider={provider}
                  onChange={onChangePermissionMode}
                />
              )}
              {nonModelConfigs.length > 0 && (
                <span className="agent-acp-configs">
                  {nonModelConfigs.map(opt => (
                    <AcpConfigDropdown
                      key={opt.id}
                      option={opt}
                      disabled={!sessionReady}
                      running={deferNextMessage}
                      placement="up"
                      onSelect={(configId, value) => { onSetConfigOption?.(configId, value); }}
                    />
                  ))}
                </span>
              )}
              <button
                type="button"
                className="agent-composer-icon-btn"
                title="引用项目文件 (@)"
                aria-label="引用项目文件"
                disabled={sending}
                onClick={onTriggerAtMention}
              >
                <AtSign aria-hidden="true" />
              </button>
              <span className="agent-dispatch-template-anchor" ref={templateAnchorRef}>
                <button
                  type="button"
                  className={`agent-composer-icon-btn${templateMenuOpen ? ' active' : ''}`}
                  title="多 Agent 编排模板（一键填入规划 / 实施 / 审核标准流程）"
                  aria-label="多 Agent 编排模板"
                  aria-expanded={templateMenuOpen}
                  onClick={() => setTemplateMenuOpen(open => !open)}
                >
                  <Layers aria-hidden="true" />
                </button>
                {templateMenuOpen && (
                  <div className="agent-dispatch-template-menu" role="menu" aria-label="编排模板列表">
                    <div className="agent-dispatch-template-head">快捷编排模板</div>
                    {dispatchTemplates.map(tpl => (
                      <button
                        key={tpl.name}
                        type="button"
                        role="menuitem"
                        className="agent-dispatch-template-item"
                        onClick={() => {
                          onPickDispatchTemplate?.(tpl.prompt);
                          setTemplateMenuOpen(false);
                        }}
                      >
                        <span className="agent-dispatch-template-name">/{tpl.name} · {tpl.label}</span>
                        <span className="agent-dispatch-template-desc">{tpl.description}</span>
                      </button>
                    ))}
                    {onSaveDispatchTemplate && draft.trim() && (
                      <div className="agent-dispatch-template-save" onClick={event => event.stopPropagation()}>
                        <input
                          type="text"
                          value={templateSaveName}
                          placeholder="自定义模板名（英文/数字）"
                          aria-label="自定义模板名称"
                          onChange={event => setTemplateSaveName(event.target.value)}
                        />
                        <button
                          type="button"
                          disabled={!templateSaveName.trim()}
                          onClick={() => {
                            const name = templateSaveName.trim();
                            if (!name) return;
                            void Promise.resolve(onSaveDispatchTemplate(name)).then(() => {
                              setTemplateSaveName('');
                              setTemplateMenuOpen(false);
                            });
                          }}
                        >
                          存草稿为模板
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </span>
              <button
                type="button"
                className="agent-composer-icon-btn"
                title="添加图片或文本附件"
                aria-label="添加附件"
                disabled={sending}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip aria-hidden="true" />
              </button>
            </div>

            <div className="agent-composer-toolbar-right">
              {sessionReady && (
                <button
                  type="button"
                  className="agent-context-pill"
                  onClick={onOpenUsage}
                  title={`${contextSummary(contextUsage)}（点击查看上下文与 Token 明细）`}
                  aria-label="查看上下文与 Token 明细"
                >
                  <ContextRing percent={percent} />
                  <span>{contextShort ?? '上下文'}</span>
                </button>
              )}

              {running && (
                <>
                  <button
                    type="button"
                    className="agent-btn small agent-steer-btn"
                    disabled={sending || !canSteer}
                    title={hasContent ? '立即插话到当前回合 (Ctrl+Enter)' : '将队首消息立即插话到当前回合 (Ctrl+Enter)'}
                    onClick={() => (hasContent ? onSend(true) : onSteerFirstPending())}
                  >
                    <CornerDownLeft aria-hidden="true" />
                    <span>插话</span>
                  </button>
                  <button
                    type="button"
                    className="agent-composer-stop-btn"
                    title="中断当前任务"
                    aria-label="中断当前任务"
                    onClick={onStop}
                  >
                    <CircleStop aria-hidden="true" />
                    <span>停止</span>
                  </button>
                </>
              )}

              <button
                type="button"
                className="agent-composer-send-btn"
                disabled={sending || !hasContent}
                title={running ? '加入排队队列 (Enter)' : '发送消息 (Enter)'}
                aria-label={running ? '排队发送' : '发送消息'}
                onClick={() => onSend(false)}
              >
                <Send aria-hidden="true" />
                <span>{running ? '排队' : '发送'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
});
