import {
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileCode2,
  FileText,
  ImageOff,
  Reply,
  Sparkles,
  Target,
  Terminal,
  ZoomIn,
} from 'lucide-react';
import { convertFileSrc } from '../../services/remoteWorkspace/core';
import type { AiChatImage, SlashCatalog } from '../../services/tauri';
import { AgentIcon } from './AgentIcon';
import { ChatMarkdown } from './ChatMarkdown';
import { hasMarkdownCode, hasMarkdownFormatting } from './delegationMessage';
import { AgentMentionLabel } from './AgentMentionLabel';
import {
  formatImageFormatBadge,
  type ParsedUserFileAttachment,
  type ParsedUserMessageContent,
  tokenizeUserBodyText,
  parseUserMessageContent,
} from './userMessageRich';

export type RichBadgeKind = 'skill' | 'goal' | 'command' | 'file' | 'agent';

interface HoverCardPosition {
  left: number;
  top: number;
  placement: 'above' | 'below';
}

const POPOVER_MAX_WIDTH = 340;
const VIEWPORT_MARGIN = 12;

function computePopoverPosition(anchor: HTMLElement): HoverCardPosition {
  const rect = anchor.getBoundingClientRect();
  const centerX = rect.left + rect.width / 2;
  const halfWidth = POPOVER_MAX_WIDTH / 2;
  const clampedCenter = Math.max(
    VIEWPORT_MARGIN + halfWidth,
    Math.min(window.innerWidth - VIEWPORT_MARGIN - halfWidth, centerX),
  );
  const placement: 'above' | 'below' = rect.top < 128 ? 'below' : 'above';
  const top = placement === 'above' ? rect.top - 8 : rect.bottom + 8;
  return {
    left: clampedCenter,
    top,
    placement,
  };
}

/**
 * Portal 到 `document.body` 的悬浮说明卡：
 * 不受消息气泡 `overflow: hidden` 或 3 行折叠截断影响，支持悬停展示 Skill / Goal / 命令 / 文件详情。
 */
export const RichHoverTrigger = memo(function RichHoverTrigger({
  kind,
  badgeLabel,
  title,
  description,
  meta,
  agentProvider,
  className,
  onClick,
  children,
}: {
  kind: RichBadgeKind;
  badgeLabel: string;
  title: string;
  description?: string | null;
  meta?: string | null;
  agentProvider?: 'claude' | 'codex' | 'antigravity';
  className?: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  const anchorRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const [pos, setPos] = useState<HoverCardPosition | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const showPopover = useCallback(() => {
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      const el = anchorRef.current;
      if (!el || !el.isConnected) return;
      setPos(computePopoverPosition(el));
    }, 80);
  }, [clearTimer]);

  const hidePopover = useCallback(() => {
    clearTimer();
    setPos(null);
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (!pos) return;
    const handleViewportChange = () => setPos(null);
    window.addEventListener('scroll', handleViewportChange, true);
    window.addEventListener('resize', handleViewportChange);
    return () => {
      window.removeEventListener('scroll', handleViewportChange, true);
      window.removeEventListener('resize', handleViewportChange);
    };
  }, [pos]);

  const hasTooltipContent = Boolean(description?.trim() || meta?.trim());

  const badgeIcon = kind === 'skill'
    ? <Sparkles size={11} aria-hidden="true" />
    : kind === 'goal'
      ? <Target size={11} aria-hidden="true" />
      : kind === 'file'
        ? <FileCode2 size={11} aria-hidden="true" />
        : kind === 'agent'
          ? null
          : <Terminal size={11} aria-hidden="true" />;

  const popoverNode = pos && hasTooltipContent && typeof document !== 'undefined'
    ? createPortal(
        <div
          className={`agent-rich-hover-card kind-${kind} place-${pos.placement}`}
          role="tooltip"
          style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
        >
          <div className="agent-rich-hover-head">
            <span className={`agent-rich-hover-badge kind-${kind}`}>
              {kind === 'agent' ? <AgentIcon provider={agentProvider ?? (title.toLowerCase().includes('antigravity') ? 'antigravity' : title.toLowerCase().includes('codex') ? 'codex' : 'claude')} /> : badgeIcon}
              <span>{badgeLabel}</span>
            </span>
            <span className="agent-rich-hover-title">{title}</span>
          </div>
          {description && (
            <div className="agent-rich-hover-desc">{description}</div>
          )}
          {meta && (
            <div className="agent-rich-hover-meta">{meta}</div>
          )}
        </div>,
        document.body,
      )
    : null;

  if (onClick) {
    return (
      <>
        <button
          ref={node => { anchorRef.current = node; }}
          type="button"
          className={className}
          onClick={onClick}
          onMouseEnter={showPopover}
          onMouseLeave={hidePopover}
          onFocus={showPopover}
          onBlur={hidePopover}
        >
          {children}
        </button>
        {popoverNode}
      </>
    );
  }

  return (
    <>
      <span
        ref={node => { anchorRef.current = node; }}
        className={className}
        tabIndex={hasTooltipContent ? 0 : undefined}
        onMouseEnter={showPopover}
        onMouseLeave={hidePopover}
        onFocus={showPopover}
        onBlur={hidePopover}
      >
        {children}
      </span>
      {popoverNode}
    </>
  );
});

const MessageImageTile = memo(function MessageImageTile({
  image,
  index,
  onClick,
}: {
  image: AiChatImage;
  index: number;
  onClick: () => void;
}) {
  const [broken, setBroken] = useState(false);
  const displayName = image.name?.trim() || `图片 ${index + 1}`;
  const formatBadge = formatImageFormatBadge(image.mediaType, image.name);
  let imageSrc = '';
  if (!broken) {
    try { imageSrc = convertFileSrc(image.path); } catch { imageSrc = ''; }
  }
  const showBroken = broken || !imageSrc;

  return (
    <RichHoverTrigger
      kind="file"
      badgeLabel={`图片 · ${formatBadge}`}
      title={displayName}
      description={showBroken ? '本地缓存图片文件已不可用' : '点击打开大图预览（支持缩放与切换）'}
      meta={image.mediaType || undefined}
      className={`agent-message-image-card${showBroken ? ' is-broken' : ''}`}
      onClick={showBroken ? undefined : onClick}
    >
      {showBroken ? (
        <span className="agent-message-image-fallback">
          <ImageOff size={18} aria-hidden="true" />
          <span className="agent-message-image-fallback-name">{displayName}</span>
        </span>
      ) : (
        <>
          <img
            src={imageSrc}
            alt={displayName}
            loading="lazy"
            onError={() => setBroken(true)}
          />
          <span className="agent-message-image-overlay" aria-hidden="true">
            <span className="agent-message-image-caption">{displayName}</span>
            <span className="agent-message-image-badge">{formatBadge}</span>
            <ZoomIn size={12} className="agent-message-image-zoom" />
          </span>
        </>
      )}
    </RichHoverTrigger>
  );
});

export const UserMessageImageGrid = memo(function UserMessageImageGrid({
  images,
  onPreview,
}: {
  images: AiChatImage[];
  onPreview?: (images: AiChatImage[], index: number) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div className={`agent-message-images${images.length > 1 ? ' is-grid' : ''}`}>
      {images.map((image, index) => (
        <MessageImageTile
          key={`${image.path}-${index}`}
          image={image}
          index={index}
          onClick={() => onPreview?.(images, index)}
        />
      ))}
    </div>
  );
});

const InlineAttachmentPreview = memo(function InlineAttachmentPreview({
  file,
}: {
  file: ParsedUserFileAttachment;
}) {
  const [copied, setCopied] = useState(false);
  const copyContent = () => {
    if (!file.inlineText) return;
    void navigator.clipboard?.writeText(file.inlineText).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  return (
    <div className="agent-user-inline-file-drawer">
      <div className="agent-user-inline-file-head">
        <span className="agent-user-inline-file-title">{file.name}</span>
        <span className="agent-user-inline-file-stats">
          {file.lineCount != null ? `${file.lineCount} 行` : ''}
          {file.lineCount != null && file.sizeLabel ? ' · ' : ''}
          {file.sizeLabel ?? ''}
        </span>
        <button
          type="button"
          className="agent-user-inline-file-copy"
          onClick={copyContent}
          title="复制附件内容"
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="agent-user-inline-file-pre">
        <code>{file.inlineText}</code>
      </pre>
    </div>
  );
});

export const UserMessageFileCards = memo(function UserMessageFileCards({
  files,
  onOpenFileLink,
}: {
  files: ParsedUserFileAttachment[];
  onOpenFileLink?: (filePath: string, line?: number) => void;
}) {
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());

  const toggleExpand = useCallback((key: string) => {
    setExpandedKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  if (files.length === 0) return null;

  const expandedFiles = files.filter(f => f.inlineText != null && expandedKeys.has(f.key));

  return (
    <div className="agent-user-files-block">
      <div className="agent-user-file-chips" aria-label="消息附带文件">
        {files.map(file => {
          const isInline = file.inlineText != null;
          const isExpanded = isInline && expandedKeys.has(file.key);
          const Icon = file.isCode ? FileCode2 : FileText;
          const displayTitle = file.line ? `${file.name}:L${file.line}` : file.name;
          const subMeta = isInline
            ? [file.lineCount != null ? `${file.lineCount} 行` : '', file.sizeLabel ?? ''].filter(Boolean).join(' · ')
            : (file.dirHint || file.extBadge);
          const hoverDesc = isInline
            ? (file.previewSnippet ? `内容预览：\n${file.previewSnippet}` : '内联文本附件')
            : `路径：${file.path}${file.line ? ` (第 ${file.line} 行)` : ''}`;
          const hoverMeta = isInline
            ? `${subMeta} · 点击${isExpanded ? '收起' : '展开'}附件全文`
            : (onOpenFileLink ? '点击打开或预览该文件' : undefined);

          const handleClick = isInline
            ? () => toggleExpand(file.key)
            : (onOpenFileLink ? () => onOpenFileLink(file.path, file.line) : undefined);

          return (
            <RichHoverTrigger
              key={file.key}
              kind="file"
              badgeLabel={isInline ? '内联附件' : (file.extBadge ? `文件 · ${file.extBadge}` : '文件引用')}
              title={displayTitle}
              description={hoverDesc}
              meta={hoverMeta}
              className={`agent-user-file-card${isExpanded ? ' expanded' : ''}${handleClick ? ' clickable' : ''}`}
              onClick={handleClick}
            >
              <Icon size={13} className="agent-user-file-icon" aria-hidden="true" />
              <span className="agent-user-file-name">{displayTitle}</span>
              {file.extBadge && !isInline && (
                <span className="agent-user-file-ext">{file.extBadge}</span>
              )}
              {isInline && subMeta && (
                <span className="agent-user-file-size">{subMeta}</span>
              )}
              {isInline && (
                isExpanded
                  ? <ChevronUp size={12} className="agent-user-file-chevron" aria-hidden="true" />
                  : <ChevronDown size={12} className="agent-user-file-chevron" aria-hidden="true" />
              )}
            </RichHoverTrigger>
          );
        })}
      </div>
      {expandedFiles.map(file => (
        <InlineAttachmentPreview key={`${file.key}-preview`} file={file} />
      ))}
    </div>
  );
});

export const UserMessageGoalBanner = memo(function UserMessageGoalBanner({
  goalInfo,
}: {
  goalInfo: NonNullable<ParsedUserMessageContent['goalInfo']>;
}) {
  return (
    <RichHoverTrigger
      kind="goal"
      badgeLabel="GOAL · 目标模式"
      title="/goal"
      description={goalInfo.description}
      className="agent-user-goal-banner"
    >
      <Target size={12} className="agent-user-goal-banner-icon" aria-hidden="true" />
      <span className="agent-user-goal-banner-label">目标模式</span>
    </RichHoverTrigger>
  );
});

export const UserMessageReplyStrip = memo(function UserMessageReplyStrip({
  quote,
}: {
  quote: string;
}) {
  return (
    <div className="agent-user-reply-quote" title={quote}>
      <Reply size={12} aria-hidden="true" />
      <span>{quote}</span>
    </div>
  );
});

export const UserRichTextBody = memo(function UserRichTextBody({
  text,
  projectPath,
  workDir,
  slashCatalog,
  onOpenFileLink,
}: {
  text: string;
  projectPath?: string;
  workDir?: string;
  slashCatalog?: SlashCatalog | null;
  onOpenFileLink?: (filePath: string, line?: number) => void;
}) {
  const segments = useMemo(
    () => tokenizeUserBodyText(text, slashCatalog),
    [text, slashCatalog],
  );

  if (hasMarkdownFormatting(text) && (hasMarkdownCode(text) || segments.every(seg => seg.kind === 'text'))) {
    return <ChatMarkdown text={text} projectPath={projectPath} workDir={workDir} onOpenFileLink={onOpenFileLink} />;
  }

  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') {
          return <span key={idx}>{seg.text}</span>;
        }
        if (seg.kind === 'skill') {
          return (
            <RichHoverTrigger
              key={idx}
              kind="skill"
              badgeLabel="SKILL"
              title={seg.name}
              description={seg.description}
              className="agent-user-skill-tag"
            >
              <Sparkles size={11} className="agent-user-tag-icon" aria-hidden="true" />
              <span>{seg.raw}</span>
            </RichHoverTrigger>
          );
        }
        if (seg.kind === 'goal') {
          return (
            <RichHoverTrigger
              key={idx}
              kind="goal"
              badgeLabel="GOAL · 目标模式"
              title="/goal"
              description={seg.description}
              className="agent-user-goal-tag"
            >
              <Target size={11} className="agent-user-tag-icon" aria-hidden="true" />
              <span>{seg.raw}</span>
            </RichHoverTrigger>
          );
        }
        if (seg.kind === 'agent') {
          return (
            <RichHoverTrigger
              key={idx}
              kind="agent"
              agentProvider={seg.agent}
              badgeLabel="指定 AGENT"
              title={seg.label}
              description={seg.description}
              className={`agent-user-agent-tag agent-${seg.agent}`}
            >
              <AgentMentionLabel agent={seg.agent} label={seg.label} />
            </RichHoverTrigger>
          );
        }
        if (seg.kind !== 'file') {
          return (
            <RichHoverTrigger
              key={idx}
              kind="command"
              badgeLabel="斜杠命令"
              title={`/${seg.name}`}
              description={seg.description}
              className="agent-user-cmd-tag"
            >
              <span>{seg.raw}</span>
            </RichHoverTrigger>
          );
        }
        const displayFile = seg.line ? `${seg.name}:L${seg.line}` : seg.name;
        return (
          <RichHoverTrigger
            key={idx}
            kind="file"
            badgeLabel={seg.extBadge ? `文件 · ${seg.extBadge}` : '文件引用'}
            title={displayFile}
            description={`路径：${seg.path}${seg.line ? ` (第 ${seg.line} 行)` : ''}`}
            meta={onOpenFileLink ? '点击打开或预览该文件' : undefined}
            className={`agent-user-inline-file-tag${onOpenFileLink ? ' clickable' : ''}`}
            onClick={onOpenFileLink ? () => onOpenFileLink(seg.path, seg.line) : undefined}
          >
            {seg.isCode
              ? <FileCode2 size={11} className="agent-user-tag-icon" aria-hidden="true" />
              : <FileText size={11} className="agent-user-tag-icon" aria-hidden="true" />}
            <span>@{displayFile}</span>
          </RichHoverTrigger>
        );
      })}
    </>
  );
});

/** 委派回传外的普通排队消息依然使用引用、附件、Goal 与富标签解析。 */
export const UserMessageRichBlock = memo(function UserMessageRichBlock(props: {
  text: string; projectPath?: string; workDir?: string; slashCatalog?: SlashCatalog | null;
  onOpenFileLink?: (filePath: string, line?: number) => void;
}) {
  const parsed = useMemo(() => parseUserMessageContent(props.text, props.slashCatalog), [props.text, props.slashCatalog]);
  return <>
    {parsed.replyQuote && <UserMessageReplyStrip quote={parsed.replyQuote} />}
    {parsed.goalInfo && <UserMessageGoalBanner goalInfo={parsed.goalInfo} />}
    {parsed.files.length > 0 && <UserMessageFileCards files={parsed.files} onOpenFileLink={props.onOpenFileLink} />}
    {parsed.bodyText && <div className="agent-bubble-text"><UserRichTextBody {...props} text={parsed.bodyText} /></div>}
  </>;
});
