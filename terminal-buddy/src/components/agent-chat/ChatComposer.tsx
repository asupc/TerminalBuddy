import { useEffect, type ClipboardEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  AtSign,
  CircleStop,
  CornerDownLeft,
  FileText,
  Layers,
  Paperclip,
  Pencil,
  Play,
  Reply,
  Send,
  X,
} from 'lucide-react';
import type {
  AiAgent,
  AiConfigOption,
  AiContextUsage,
  PendingInput,
  WorkspaceFileMatch,
} from '../../services/tauri';
import type { AgentDraftImage } from '../../stores/appStore';
import { TodoCard } from './TodoCard';
import { AgentChips } from './AgentChips';
import { PendingItem } from './PendingItem';
import { ModelSwitcher } from './ModelSwitcher';
import { AcpConfigDropdown } from './AcpConfigDropdown';
import { SlashCompletions, type SlashCommandItem } from './SlashCompletions';
import { MentionCompletions, type ActiveMention } from './MentionCompletions';
import { compact, contextPercent, contextSummary } from './UsagePanel';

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
  onProbeModels?: () => void;
  onSetConfigOption?: (configId: string, value: string) => void;
  onSwitchModel: (providerId: string, model: string) => void;
  todos: NonNullable<import('../../services/tauri').AiSession['todos']>;
  agents: AiAgent[];
  selectedTaskId: string | null;
  selectedToolUseId: string | null;
  onSelectAgent: (agent: AiAgent) => void;
  parentNeedsApproval: boolean;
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
  slashItems: SlashCommandItem[];
  slashIndex: number;
  onPickSlash: (command: string) => void;
  activeMention: ActiveMention | null;
  mentionItems: WorkspaceFileMatch[];
  mentionLoading: boolean;
  mentionIndex: number;
  onPickMention: (item: WorkspaceFileMatch) => void;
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

/**
 * Orca 风格 Floating Card Composer：
 * - 居中阅读宽度与消息流保持同一轴线；
 * - 上沿 Attached Dock 紧贴卡片承载审批卡、任务清单、子代理 Worker Dock、排队队列与引用条；
 * - 中部自适应高度输入区；
 * - 底栏集成模型切换、ACP 动态选项、@ 文件、附件、上下文占比与发送/插话/停止动作。
 */
export function ChatComposer({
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
  todos,
  agents,
  selectedTaskId,
  selectedToolUseId,
  onSelectAgent,
  parentNeedsApproval,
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
  slashItems,
  slashIndex,
  onPickSlash,
  activeMention,
  mentionItems,
  mentionLoading,
  mentionIndex,
  onPickMention,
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
  // 自适应输入高度：单行起步，随草稿自然撑高并在 MAX_TEXTAREA_HEIGHT 后内部滚动。
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(MAX_TEXTAREA_HEIGHT, Math.max(38, el.scrollHeight));
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden';
  }, [draft, inputRef]);

  const hasContent = Boolean(draft.trim() || draftImages.length > 0 || attachedFiles.length > 0);
  const canSteer = running && (hasContent || pending.length > 0);
  const percent = contextPercent(contextUsage);
  const contextShort = percent != null
    ? `${percent}%`
    : contextUsage?.usedTokens
      ? compact(contextUsage.usedTokens)
      : null;
  const nonModelConfigs = (configOptions ?? []).filter(opt => opt.category !== 'model' && opt.id !== 'model');
  const modelDisabled = !sessionReady;
  const deferNextMessage = busy || pending.length > 0;

  return (
    <footer className="agent-chat-composer">
      <div className="agent-composer-shell">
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
          <AgentChips
            agents={agents}
            selectedTaskId={selectedTaskId}
            selectedKey={selectedToolUseId}
            onSelect={onSelectAgent}
            sessionId={sessionId}
            parentWaitingApproval={parentNeedsApproval}
          />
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

        <div className="agent-composer-card">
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

          <textarea
            ref={inputRef}
            className="agent-input"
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
              onInputCursorChange(target.value, target.selectionStart ?? target.value.length);
            }}
            onKeyUp={event => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                const target = event.currentTarget;
                onInputCursorChange(target.value, target.selectionStart ?? target.value.length);
              }
            }}
            onKeyDown={onKeyDown}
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
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
          />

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
                placement="up"
              />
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
}
