import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AlignLeft, AlignRight, Bell, BellOff, Bot, Command, Compass, TerminalSquare, Download, Eraser, GitBranch, Minimize2, MoveHorizontal, Globe, Type } from 'lucide-react';
import { convertFileSrc } from '../../services/remoteWorkspace/core';
import { AgentIcon } from './AgentIcon';
import { adoptAiSessionSnapshot as adoptSessionSnapshot, mergeAiSessionUpdate as mergeSession } from '../../utils/aiSessionMerge';
import { ChatNodeRail, type ChatNode } from './ChatNodeRail';
import {
  AI_SESSION_REMOVED_EVENT,
  AI_SESSION_UPDATE_EVENT,
  aiSessionAnswer,
  aiSessionFlush,
  aiSessionFlushAll,
  aiSessionGet,
  aiSessionList,
  aiSessionPendingDelete,
  aiSessionPendingUpdate,
  aiSessionSend,
  aiSessionStop,
  aiSessionSwitchModel,
  aiSessionSetConfigOption,
  aiSessionProbeConfigOptions,
  aiSessionWarmup,
  aiSessionHandoff,
  aiCatalog,
  readClientData,
  writeClientData,
  aiSessionSetPermissionMode,
  aiSessionSetPlanMode,
  aiSessionCommand,
  aiSessionRewind,
  aiSessionFork,
  gitGetChangedFiles,
  openPath,
  readClipboardFilePaths,
  readFileBase64,
  searchWorkspaceFiles,
  type GitChangedFile,
  listenTauri,
  type WorkspaceFileMatch,
  type AiAgent,
  type AiChatImage,
  type AiMessage,
  type AiSession,
  type AiSessionUpdateFrame,
  type AiCatalog,
  type AnswerAiApproval,
  type SlashCatalog,
  type AgentSelection,
} from '../../services/tauri';
import { useAppStore, type AgentDraftImage, type NativeAgentTab } from '../../stores/appStore';
import { useDiffReviewStore } from '../../stores/diffReviewStore';
import { handoffNativeSessionToTerminal } from '../../utils/agentTerminalHandoff';
import { AgentMessageList, type AgentMessageListHandle, type ChatBlock } from './AgentMessageList';
import { AgentDrawer } from './AgentDrawer';
import { MissionHud } from './MissionHud';
import { consumeOrchestrationFocus, subscribeOrchestrationFocus } from './orchestrationUi';
import {
  BUILTIN_DISPATCH_TEMPLATES,
  DISPATCH_TEMPLATES_STORAGE_KEY,
  extractCustomTemplates,
  matchDispatchTemplateSlash,
  mergeCustomTemplates,
  sanitizeTemplateName,
  type DispatchTemplate,
} from './dispatchTemplates';
import { ArtifactPreviewPanel } from '../preview/ArtifactPreviewPanel';
import { detectPreviewFileKind, isPreviewableFilePath, resolveSessionFilePath, type PreviewTarget } from '../../services/preview';
import { resolveChatFileTarget } from './chatFileOpen';
import { ApprovalCard } from './ApprovalCard';
import { ChatComposer, type DraftFileAttachment } from './ChatComposer';
import { reconcileAgentSelections, replaceAgentSelection, selectionsForSend } from './agentSelection';
import { formatUserFileReference, formatUserInlineAttachment, parseUserMessageContent } from './userMessageRich';
import { UsagePanel } from './UsagePanel';
import { parseToolMessageId } from './toolGrouping';
import { extractTurnChanges } from './TurnDiffCard';
import type { SubagentPreviewStats } from './SubagentCard';
import {
  findLiveSubagent,
  shouldKeepSubagentDrawerOpen,
  subagentKeyFor,
  type SelectedSubagent,
} from './subagentDrawer';
import { detectActiveSlash, filterSlashCommands, type ActiveSlashCommand } from './SlashCompletions';
import { detectActiveMention, type ActiveMention, type MentionCandidate } from './MentionCompletions';
import {
  buildMentionAgentCandidates,
  convertLeadingHandoffToInline,
  parseDraftAgentMode,
  parseLeadingHandoff,
} from './agentDispatchDraft';

let mentionCatalogCache: AiCatalog | null = null;
const EMPTY_AGENT_SELECTIONS: AgentSelection[] = [];
import { downloadSessionMarkdown } from './ChatExport';
import { isSessionMuted, playApprovalSound, playTurnCompleteSound, toggleSessionMute } from './ChatSound';
import { QuotaBadge } from './QuotaBadge';
import { CommandPalette, type PaletteAction } from './CommandPalette';
import {
  AGENT_CHAT_WIDTH_MAX,
  AGENT_CHAT_WIDTH_MIN,
  AGENT_CHAT_WIDTH_PRESETS,
  NATIVE_CHAT_FONT_SIZE_MAX,
  NATIVE_CHAT_FONT_SIZE_MIN,
  NATIVE_CHAT_FONT_SIZE_PRESETS,
  clampAgentChatWidth,
  clampNativeChatFontSize,
  getAppSettings,
  saveAppSettings,
  type AgentChatWidth,
  type AgentMessageAlignment,
} from '../../utils/settings';
import { openExistingAgentSession } from '../../utils/openAgentChat';
import { isBinaryFile } from '../../utils/fileExtensions';
import { isTauriRuntime } from '../../services/platform';
import { isRemoteWorkspace } from '../../services/remoteWorkspace/config';
import { uploadRemoteWorkspaceFiles } from '../../services/remoteWorkspace/native';
import { subscribeAgentChatPaths } from '../../utils/agentChatAttachBus';
import { loadGitRepositoryStatus } from '../../services/gitStatusCache';
import './AgentChat.css';

const STATUS_LABEL: Record<string, string> = {
  running: '执行中',
  approval: '等待确认',
  background: '后台任务执行中',
  stopping: '正在中断',
  idle: '已完成',
  interrupted: '已中断',
  error: '出错',
};

const EMPTY_APPROVALS: AiSession['approvals'] = [];
const EMPTY_TODOS: NonNullable<AiSession['todos']> = [];
const EMPTY_AGENTS: NonNullable<AiSession['agents']> = [];



/**
 * 斜杠命令清单缓存：新会话要等第一次发送启动 CLI 后才有 system/init，
 * 这段时间先借用同一客户端最近一次拿到的清单，避免输入 / 没有补全。
 * 清单含项目级 skill（`.claude/skills`），因此缓存必须按项目隔离：
 * 只按 provider 存会让 B 项目的新会话拿到 A 项目的清单，看起来像没加载项目级 skill。
 */
const SLASH_CATALOG_CACHE_KEY = 'agent-slash-catalog-v3';

const slashCatalogCacheKey = (provider: string, projectPath: string) => `${provider}\u0000${projectPath}`;

const DEFAULT_SLASH_CATALOGS: Record<string, SlashCatalog> = {
  claude: {
    skills: [],
    slashCommands: [
      'compact', 'clear', 'plan', 'review', 'security-review', 'pr-comments',
      'simplify', 'init', 'memory', 'context', 'cost', 'status', 'model',
      'effort', 'fast', 'mcp', 'agents', 'permissions', 'diff', 'btw', 'export', 'help',
    ],
    terminalSlashCommands: ['doctor', 'color', 'focus', 'reload-plugins'],
    descriptions: {
      compact: '压缩上下文：总结历史对话以释放上下文窗口空间',
      clear: '清空当前会话上下文并重新开始',
      plan: '规划模式：先分析代码并制定可执行方案，确认后再修改',
      review: '代码审查：检查当前变更或拉取请求中的缺陷与风险',
      'security-review': '安全审查：分析当前分支改动中的潜在安全漏洞',
      'pr-comments': '读取并处理当前 GitHub PR 的评审意见',
      simplify: '精简优化：复查近期修改的代码质量、复用性与简洁度',
      init: '扫描当前仓库结构并生成或更新 CLAUDE.md 项目指引',
      memory: '查看或管理项目与用户级持久记忆及指令文件',
      context: '分析当前上下文窗口各项内容的 Token 占用分布',
      cost: '查看当前会话累计 Token 用量与费用统计',
      status: '查看当前会话状态、模型、账号与连接信息',
      model: '查看或切换当前会话的模型与推理强度',
      effort: '调整模型思考与推理投入等级',
      fast: '切换快速响应模式',
      mcp: '查看和管理已连接的 MCP 服务与工具状态',
      agents: '查看可用的自定义子代理配置',
      permissions: '查看或调整工具执行权限规则',
      diff: '查看当前工作区未提交的 Git 变更差异',
      btw: '旁路提问：不打断当前主任务流进行简短问答',
      export: '将当前对话导出为文本或 Markdown 文件',
      help: '查看可用斜杠命令与帮助说明',
    },
  },
  codex: {
    skills: [],
    slashCommands: ['review', 'plan', 'compact', 'clear', 'diff', 'status', 'init', 'model', 'mcp', 'fork', 'fast', 'help'],
    terminalSlashCommands: [],
    descriptions: {
      review: '代码审查：分析当前工作区或分支提交中的问题与改进点',
      plan: '规划模式：先输出结构化执行计划再开始编码',
      compact: '压缩上下文：总结历史对话以释放上下文窗口',
      clear: '清空当前会话上下文并重新开始',
      diff: '查看当前 Git 工作区与暂存区的改动差异',
      status: '查看当前会话配置、模型、工作目录与 Token 状态',
      init: '分析代码库并生成 AGENTS.md 项目协作规范',
      model: '切换当前会话使用的模型与推理等级',
      mcp: '查看当前已配置的 MCP 工具服务',
      fork: '从当前对话节点分叉出独立的新会话',
      fast: '切换快速输出模式',
      help: '查看可用斜杠命令与帮助信息',
    },
  },
  antigravity: {
    skills: [],
    slashCommands: [
      'goal', 'plan', 'boost', 'teamwork', 'swarm', 'grill-me', 'learn',
      'schedule', 'browser', 'compact', 'usage', 'clear', 'model', 'help',
    ],
    terminalSlashCommands: [],
    descriptions: {
      goal: '长程目标模式：持续深入执行并严格验证，直到指定目标完全达成',
      plan: '规划模式：在动手执行前先制定分步实施方案',
      boost: '深度增强编排：调用多视角策略规划与严格验证处理复杂任务',
      teamwork: '多代理协作：组建自主协作的 Agent 团队处理大型工程任务',
      swarm: '并行代理集群：启动多工作代理在共享看板上并行推进任务',
      'grill-me': '方案访谈对齐：通过交互式追问厘清设计决策与边界条件',
      learn: '经验沉淀：总结近期纠偏或排障经验并固化为可复用规则或技能',
      schedule: '定时与周期任务：按计划周期或倒计时自动触发指令',
      browser: '浏览器代理：调用浏览器能力完成网页检索与交互任务',
      compact: '压缩上下文：总结历史对话以释放上下文窗口空间',
      usage: '用量与配额：查看当前会话 Token 消耗与账号额度状态',
      clear: '清空当前会话上下文并重新开始',
      model: '查看或切换当前会话使用的模型',
      help: '查看可用斜杠命令与使用帮助',
    },
  },
};

function mergeSlashCatalogs(primary: SlashCatalog | null | undefined, fallback: SlashCatalog | null | undefined): SlashCatalog | null {
  if (!primary) return fallback ?? null;
  if (!fallback) return primary;
  const dedup = (items: string[]) => Array.from(new Set(items.map(s => s.trim()).filter(Boolean)));
  const skills = dedup([...primary.skills, ...fallback.skills]);
  const slashCommands = dedup([...primary.slashCommands, ...fallback.slashCommands, ...skills]);
  const terminalSlashCommands = dedup([...primary.terminalSlashCommands, ...fallback.terminalSlashCommands]);
  const descriptions: Record<string, string> = {
    ...(fallback.descriptions ?? {}),
    ...(primary.descriptions ?? {}),
  };
  return { skills, slashCommands, terminalSlashCommands, descriptions };
}

function readCachedCatalog(provider: string, projectPath: string): SlashCatalog | null {
  try {
    const raw = localStorage.getItem(SLASH_CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, SlashCatalog | undefined>;
    return parsed[slashCatalogCacheKey(provider, projectPath)] ?? null;
  } catch {
    return null;
  }
}

function writeCachedCatalog(provider: string, projectPath: string, catalog: SlashCatalog): void {
  try {
    const raw = localStorage.getItem(SLASH_CATALOG_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) as Record<string, SlashCatalog> : {};
    parsed[slashCatalogCacheKey(provider, projectPath)] = catalog;
    localStorage.setItem(SLASH_CATALOG_CACHE_KEY, JSON.stringify(parsed));
  } catch {
    // 缓存失败不影响补全：会话自有 init 到达后仍会更新。
  }
}

/** 导航条目摘要：取首个非空行的开头，过长截断。 */
function outlineLabel(text: string): string {
  const firstLine = text.split('\n').find(line => line.trim()) ?? '';
  return firstLine.trim().slice(0, 48);
}

/** 输入框上方待发送的图片：dataUrl 用于即时预览，data 是交给服务端的 base64。 */
const MAX_DRAFT_IMAGES = 8;
const MAX_DRAFT_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DRAFT_FILE_BYTES = 256 * 1024;

function normalizeRelativePath(filePath: string, projectPath: string): string {
  const normFile = filePath.replace(/\\/g, '/');
  const normProj = projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normProj && normFile.toLowerCase().startsWith(`${normProj.toLowerCase()}/`)) {
    return normFile.slice(normProj.length + 1);
  }
  return normFile;
}

function fileBaseName(filePath: string): string {
  const cleaned = filePath.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

/**
 * 将已发送消息中的序列化正文反向解析回草稿文本与文件附件芯片，
 * 与 send() 的序列化格式对称：
 *   - `[附件: <name>]\n```\n<inlineText>\n```` -> inlineText 文件附件
 *   - 独立的 `@path1 @path2` 段落 -> 工作区路径引用附件
 *   - 其余段落保留为草稿正文
 */
function parseSentMessageForEdit(rawText: string): { draftText: string; files: DraftFileAttachment[] } {
  const parsed = parseUserMessageContent(rawText, undefined, { preserveBodyMarkers: true });
  return {
    draftText: parsed.bodyText,
    files: parsed.files.map(file => ({
      id: crypto.randomUUID(),
      name: file.name,
      path: file.path + (file.line ? `:L${file.line}` : ''),
      inlineText: file.inlineText,
    })),
  };
}

/** 将已发送消息持久化的图片路径重新读取为输入框可用的 AgentDraftImage。 */
async function restoreAiImagesToDraft(
  images: AiChatImage[],
): Promise<{ restored: AgentDraftImage[]; failedNames: string[] }> {
  const restored: AgentDraftImage[] = [];
  const failedNames: string[] = [];

  const readViaFetch = async (url: string): Promise<string> => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const comma = result.indexOf(',');
        if (comma < 0) reject(new Error('invalid data url'));
        else resolve(result.slice(comma + 1));
      };
      reader.onerror = () => reject(reader.error ?? new Error('read failed'));
      reader.readAsDataURL(blob);
    });
  };

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const mediaType = img.mediaType || 'image/png';
    const name = img.name || fileBaseName(img.path) || `图片 ${i + 1}`;
    try {
      if (img.path.startsWith('data:')) {
        const comma = img.path.indexOf(',');
        if (comma > 0) {
          restored.push({
            id: crypto.randomUUID(),
            dataUrl: img.path,
            data: img.path.slice(comma + 1),
            mediaType,
            name,
          });
          continue;
        }
      }
      let base64 = '';
      try {
        base64 = await readFileBase64(img.path);
      } catch {
        base64 = await readViaFetch(convertFileSrc(img.path));
      }
      if (!base64) throw new Error('empty image');
      restored.push({
        id: crypto.randomUUID(),
        dataUrl: `data:${mediaType};base64,${base64}`,
        data: base64,
        mediaType,
        name,
      });
    } catch {
      failedNames.push(name);
    }
  }

  return { restored, failedNames };
}

function readTextFileAttachment(file: File): Promise<DraftFileAttachment> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_DRAFT_FILE_BYTES) {
      reject(new Error(`文件「${file.name}」超过 256KB，请改用 @ 引用项目内路径`));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      resolve({
        id: crypto.randomUUID(),
        name: file.name,
        path: file.name,
        inlineText: String(reader.result ?? ''),
      });
    };
    reader.onerror = () => reject(new Error(`读取文件「${file.name}」失败`));
    reader.readAsText(file);
  });
}
/** 无图片/消息时复用同一空数组，避免每次渲染生成新引用破坏下游 memo。 */
const EMPTY_DRAFT_IMAGES: AgentDraftImage[] = [];
const EMPTY_MESSAGES: AiMessage[] = [];

function readDraftImage(file: File): Promise<AgentDraftImage> {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) { reject(new Error('仅支持图片文件')); return; }
    if (file.size > MAX_DRAFT_IMAGE_BYTES) { reject(new Error('单张图片不能超过 10MB')); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      const comma = dataUrl.indexOf(',');
      if (comma < 0) { reject(new Error('图片读取失败')); return; }
      resolve({
        id: crypto.randomUUID(),
        dataUrl,
        // 发送时只带 base64 正文，服务端会校验格式并落盘。
        data: dataUrl.slice(comma + 1),
        mediaType: file.type || 'image/png',
        name: file.name || '粘贴图片.png',
      });
    };
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
}

export function NativeChatPage({ tab }: { tab: NativeAgentTab }) {
  const updateAgentTab = useAppStore(state => state.updateAgentTab);
  const closeAgentTab = useAppStore(state => state.closeAgentTab);
  const [session, setSession] = useState<AiSession | null>(null);
  // 本地已作答的审批 id：answer() 乐观移除后，增量帧与六秒兜底快照会整壳
  // 替换 session 把卡片带回（后端已拒绝二次作答，复活只会误导），统一过滤
  // （审查 V-6 / N-7）。
  const answeredApprovalsRef = useRef<Set<string>>(new Set());
  const stripAnswered = useCallback((value: AiSession): AiSession => {
    const answered = answeredApprovalsRef.current;
    if (answered.size === 0 || !value.approvals?.length) return value;
    const approvals = value.approvals.filter(item => !answered.has(item.id));
    return approvals.length === value.approvals.length ? value : { ...value, approvals };
  }, []);
  const [error, setError] = useState<string | null>(null);
  // 草稿存在 store 里：切换到其它会话/标签时本页会被卸载，组件内 state 会丢字。
  const draft = useAppStore(state => state.agentDrafts[tab.key] ?? '');
  const setAgentDraft = useAppStore(state => state.setAgentDraft);
  const setDraft = useCallback((text: string) => setAgentDraft(tab.key, text), [setAgentDraft, tab.key]);
  const agentSelections = useAppStore(state => state.agentDraftSelections[tab.key]) ?? EMPTY_AGENT_SELECTIONS;
  const setAgentDraftSelections = useAppStore(state => state.setAgentDraftSelections);
  const setAgentSelections = useCallback((items: AgentSelection[]) => setAgentDraftSelections(tab.key, items), [setAgentDraftSelections, tab.key]);
  useEffect(() => {
    const next = reconcileAgentSelections(draft, agentSelections);
    if (next.length !== agentSelections.length) setAgentSelections(next);
  }, [draft, agentSelections, setAgentSelections]);
  const [sending, setSending] = useState(false);
  const [replyTo, setReplyTo] = useState<{ id: string; preview: string } | null>(null);
  const [editingMessage, setEditingMessage] = useState<{ id: string; preview: string } | null>(null);
  const previousComposerRef = useRef<{
    draft: string;
    attachedFiles: DraftFileAttachment[];
    draftImages: AgentDraftImage[];
    replyTo: { id: string; preview: string } | null;
  } | null>(null);
  const [attachedFiles, setAttachedFiles] = useState<DraftFileAttachment[]>([]);
  const [activeSlash, setActiveSlash] = useState<ActiveSlashCommand | null>(null);
  const [activeMention, setActiveMention] = useState<ActiveMention | null>(null);
  const [mentionItems, setMentionItems] = useState<WorkspaceFileMatch[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionCatalog, setMentionCatalog] = useState<AiCatalog | null>(() => mentionCatalogCache);
  const [dispatchTemplates, setDispatchTemplates] = useState<DispatchTemplate[]>(() => [...BUILTIN_DISPATCH_TEMPLATES]);
  const [textMentionOnly, setTextMentionOnly] = useState(false);
  const [forceInlineMention, setForceInlineMention] = useState(false);
  const [probingModels, setProbingModels] = useState(false);
  const probedSessionRef = useRef<string | null>(null);
  const warmedSessionRef = useRef<string | null>(null);
  const historyIndexRef = useRef<number>(-1);
  const loadedSessionIdRef = useRef<string | null>(null);
  // 待发送图片与文本草稿同存 store：切换标签导致本页重挂载时不丢图。
  const draftImages = useAppStore(state => state.agentDraftImages[tab.key] ?? EMPTY_DRAFT_IMAGES);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const attachedFilesRef = useRef(attachedFiles);
  attachedFilesRef.current = attachedFiles;
  const draftImagesRef = useRef(draftImages);
  draftImagesRef.current = draftImages;
  const replyToRef = useRef(replyTo);
  replyToRef.current = replyTo;
  const editingMessageRef = useRef(editingMessage);
  editingMessageRef.current = editingMessage;
  const setAgentDraftImages = useAppStore(state => state.setAgentDraftImages);
  const setDraftImages = useCallback((images: AgentDraftImage[]) => setAgentDraftImages(tab.key, images), [setAgentDraftImages, tab.key]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const consumeAgentInputFocus = useAppStore(state => state.consumeAgentInputFocus);
  const [slashIndex, setSlashIndex] = useState(0);
  const composing = useRef(false);
  const stickToBottom = useRef(true);
  const previousStatus = useRef<string | null>(null);
  const listRef = useRef<AgentMessageListHandle>(null);
  // 右侧输入节点导轨：当前视口内的用户输入（scroll spy 驱动高亮）。
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [usageOpen, setUsageOpen] = useState(false);
  const [messageQuickJump, setMessageQuickJump] = useState(() => getAppSettings().messageQuickJump);
  const [messageAlignment, setMessageAlignment] = useState<AgentMessageAlignment>(
    () => getAppSettings().agentMessageAlignment,
  );
  const [chatWidth, setChatWidth] = useState<AgentChatWidth>(
    () => clampAgentChatWidth(getAppSettings().agentChatWidth),
  );
  const [chatFontSize, setChatFontSize] = useState<number>(
    () => clampNativeChatFontSize(getAppSettings().nativeChatFontSize),
  );
  const [widthPopoverOpen, setWidthPopoverOpen] = useState(false);
  const [fontPopoverOpen, setFontPopoverOpen] = useState(false);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const widthPopoverRef = useRef<HTMLDivElement>(null);
  const widthBtnRef = useRef<HTMLButtonElement>(null);
  const fontPopoverRef = useRef<HTMLDivElement>(null);
  const fontBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const sync = () => {
      const next = getAppSettings();
      setMessageQuickJump(next.messageQuickJump);
      setMessageAlignment(next.agentMessageAlignment);
      setChatWidth(next.agentChatWidth);
      setChatFontSize(clampNativeChatFontSize(next.nativeChatFontSize));
    };
    window.addEventListener('app-settings-changed', sync);
    return () => window.removeEventListener('app-settings-changed', sync);
  }, []);
  const toggleMessageAlignment = useCallback(() => {
    const current = getAppSettings();
    const nextAlignment: AgentMessageAlignment = current.agentMessageAlignment === 'left' ? 'right' : 'left';
    setMessageAlignment(nextAlignment);
    saveAppSettings({ ...current, agentMessageAlignment: nextAlignment });
  }, []);
  const updateChatWidth = useCallback((raw: number) => {
    const nextWidth = clampAgentChatWidth(raw);
    setChatWidth(nextWidth);
    const current = getAppSettings();
    if (current.agentChatWidth !== nextWidth) {
      saveAppSettings({ ...current, agentChatWidth: nextWidth });
    }
  }, []);
  const updateChatFontSize = useCallback((raw: number) => {
    const nextSize = clampNativeChatFontSize(raw);
    setChatFontSize(nextSize);
    const current = getAppSettings();
    if (current.nativeChatFontSize !== nextSize) {
      saveAppSettings({ ...current, nativeChatFontSize: nextSize });
    }
  }, []);

  useEffect(() => {
    if (!widthPopoverOpen && !fontPopoverOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (widthPopoverOpen && !widthPopoverRef.current?.contains(target) && !widthBtnRef.current?.contains(target)) {
        setWidthPopoverOpen(false);
      }
      if (fontPopoverOpen && !fontPopoverRef.current?.contains(target) && !fontBtnRef.current?.contains(target)) {
        setFontPopoverOpen(false);
      }
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setWidthPopoverOpen(false);
        setFontPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [widthPopoverOpen, fontPopoverOpen]);
  // 子代理抽屉：记录选中的 (agent, subagentKey)。抽屉只读 messages，不影响主列表虚拟化。
  const [selected, setSelected] = useState<SelectedSubagent | null>(null);
  // 关闭抽屉后把焦点还给触发它的 chip（按 taskId 找回；chip 可能已被淘汰，找不到就算了）。
  const restoreFocus = useRef<string | null>(null);
  // 回调里需要读到最新的消息与选中项，但又不能因此重新绑定回调。
  const messagesRef = useRef<AiMessage[]>([]);
  const selectedRef = useRef<typeof selected>(null);
  const sessionRef = useRef<AiSession | null>(null);
  const lastEventAtRef = useRef(0);
  const mountedRef = useRef(true);
  const hydratedSessionIdRef = useRef<string | null>(null);
  const pendingFramesRef = useRef<AiSessionUpdateFrame[]>([]);
  const pendingFramesOverflowRef = useRef(false);
  const sendingRef = useRef(false);
  const sendingRequestIdRef = useRef<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const isTabStillOpen = useCallback(
    () => mountedRef.current && useAppStore.getState().agentTabs.some(item => item.key === tab.key),
    [tab.key],
  );
  const activeProvider: NativeAgentTab['provider'] = (session?.provider as NativeAgentTab['provider'] | undefined) ?? tab.provider;

  useEffect(() => {
    let disposed = false;
    let resyncTimer: number | null = null;
    // 同会话重连时保留当前已渲染消息，避免闪烁或白屏；切换会话时才清空。
    if (loadedSessionIdRef.current !== tab.sessionId) {
      loadedSessionIdRef.current = tab.sessionId;
      hydratedSessionIdRef.current = null;
      pendingFramesRef.current = [];
      pendingFramesOverflowRef.current = false;
      answeredApprovalsRef.current.clear();
      previousStatus.current = null;
      restoreFocus.current = null;
      setSession(null);
      setSelected(null);
      setReplyTo(null);
      setEditingMessage(null);
      previousComposerRef.current = null;
      setSessionGitChanges(null);
      setPreviewTarget(null);
      setAttachedFiles([]);
      setActiveSlash(null);
      setActiveMention(null);
      setMentionItems([]);
      setTextMentionOnly(false);
      setForceInlineMention(false);
      historyIndexRef.current = -1;
    }
    setError(null);
    lastEventAtRef.current = 0;

    const hydrateFromFullSnapshot = (value: AiSession) => {
      if (disposed || value.id !== tab.sessionId) return;
      hydratedSessionIdRef.current = tab.sessionId;
      const buffered = pendingFramesRef.current;
      const overflowed = pendingFramesOverflowRef.current;
      pendingFramesRef.current = [];
      pendingFramesOverflowRef.current = false;
      setSession(previous => {
        let base = adoptSessionSnapshot(previous, stripAnswered(value));
        if (previous && previous.id === value.id && value.revision >= previous.revision) {
          base = stripAnswered(value);
        }
        for (const frame of buffered) {
          if (frame.session.id === tab.sessionId && frame.session.revision >= base.revision) {
            base = stripAnswered(mergeSession(base, frame));
          }
        }
        return base;
      });
      if (overflowed) {
        aiSessionGet(tab.sessionId)
          .then(fresh => {
            if (disposed || fresh.id !== tab.sessionId) return;
            setSession(previous => adoptSessionSnapshot(previous, stripAnswered(fresh)));
          })
          .catch(() => {});
      }
    };

    const scheduleResync = () => {
      if (disposed) return;
      if (resyncTimer !== null) window.clearTimeout(resyncTimer);
      resyncTimer = window.setTimeout(() => {
        resyncTimer = null;
        if (disposed) return;
        aiSessionGet(tab.sessionId)
          .then(fresh => {
            if (disposed || fresh.id !== tab.sessionId) return;
            hydratedSessionIdRef.current = tab.sessionId;
            setSession(previous => {
              const cleaned = stripAnswered(fresh);
              if (!previous || previous.id !== cleaned.id || cleaned.revision >= previous.revision) {
                return cleaned;
              }
              // 若 Lagged 后已收到更高 revision 的增量帧但中间缺消息，用全量快照补齐缺失历史并保留更新尾部；
              // 同时跳过晚于当前尾部时间戳的旧快照消息，避免把已回溯裁剪的尾部消息复活。
              const existingIds = new Set(previous.messages.map(m => m.id));
              const lastPrevAt = previous.messages[previous.messages.length - 1]?.createdAt ?? Number.POSITIVE_INFINITY;
              const eligibleCleaned = cleaned.messages.filter(m => existingIds.has(m.id) || m.createdAt <= lastPrevAt);
              if (eligibleCleaned.some(m => !existingIds.has(m.id))) {
                const byId = new Map(previous.messages.map(m => [m.id, m]));
                const cleanedIds = new Set(eligibleCleaned.map(m => m.id));
                const merged = eligibleCleaned.map(m => byId.get(m.id) ?? m);
                for (const m of previous.messages) {
                  if (!cleanedIds.has(m.id)) merged.push(m);
                }
                return { ...previous, messages: merged };
              }
              return previous;
            });
          })
          .catch(() => {});
      }, 200);
    };

    aiSessionGet(tab.sessionId)
      .then(hydrateFromFullSnapshot)
      .catch(reason => { if (!disposed) setError(String(reason)); });
    const unlisten = listenTauri<AiSessionUpdateFrame>(AI_SESSION_UPDATE_EVENT, frame => {
      if (disposed || frame.session.id !== tab.sessionId) return;
      lastEventAtRef.current = Date.now();
      if (hydratedSessionIdRef.current !== tab.sessionId) {
        if (pendingFramesRef.current.length < 128) {
          pendingFramesRef.current.push(frame);
        } else {
          pendingFramesOverflowRef.current = true;
        }
        return;
      }
      setSession(previous => stripAnswered(mergeSession(previous, frame)));
    });
    const unlistenResync = listenTauri('web-resync', scheduleResync);
    const unlistenConnected = listenTauri('web-connected', scheduleResync);
    // 其他客户端删除会话时同步关闭标签。
    const unlistenRemoved = listenTauri<string>(AI_SESSION_REMOVED_EVENT, id => {
      if (disposed) return;
      if (id === tab.sessionId) closeAgentTab(tab.key);
    });
    return () => {
      disposed = true;
      if (resyncTimer !== null) window.clearTimeout(resyncTimer);
      void unlisten.then(off => off()).catch(() => {});
      void unlistenResync.then(off => off()).catch(() => {});
      void unlistenConnected.then(off => off()).catch(() => {});
      void unlistenRemoved.then(off => off()).catch(() => {});
    };
  }, [tab.sessionId, tab.key, closeAgentTab]);

  // 标题、引擎与状态回写标签栏，标签始终反映会话当前状态。
  useEffect(() => {
    if (!session) return;
    updateAgentTab(tab.key, {
      title: session.title,
      status: session.status,
      model: session.model,
      provider: session.provider as NativeAgentTab['provider'],
    });
  }, [session?.title, session?.status, session?.model, session?.provider, tab.key, updateAgentTab]);

  // 回合结束后重新拉取全量快照：/clear、/compact、/model 等命令不产生正文，
  // 只靠增量帧会让本地消息或模型显示滞后。
  useEffect(() => {
    if (!session) return;
    const previous = previousStatus.current;
    previousStatus.current = session.status;
    if (previous && previous !== 'idle' && session.status === 'idle') {
      let cancelled = false;
      aiSessionGet(tab.sessionId).then(fresh => { if (!cancelled) setSession(previous => adoptSessionSnapshot(previous, stripAnswered(fresh))); }).catch(() => {});
      return () => { cancelled = true; };
    }
    return undefined;
  }, [session?.status, tab.sessionId]);

  // 新建会话后自动聚焦输入框：openNewAgentSession 写入的一次性标记，消费即清空。
  // 用 ref 记住结论，React StrictMode 下 effect 会跑两次，第二次不能再消费（已被清空）。
  const wantsInputFocus = useRef<boolean | null>(null);
  useEffect(() => {
    wantsInputFocus.current ??= consumeAgentInputFocus(tab.key);
    if (!wantsInputFocus.current) return;
    // 等首帧布局落定再聚焦，避免随后的渲染把焦点重置掉；期间用户若切走标签就不抢。
    const frame = requestAnimationFrame(() => {
      if (useAppStore.getState().activeAgentTabKey !== tab.key) return;
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [consumeAgentInputFocus, tab.key]);

  const messages = session?.messages ?? EMPTY_MESSAGES;
  const messageCount = messages.length;
  const running = session != null && ['running', 'approval', 'background', 'stopping'].includes(session.status);

  // 新会话的 CLI 还没启动时没有 system/init：先用本项目缓存或最近一次同项目会话的清单补全。
  const [fallbackCatalog, setFallbackCatalog] = useState<SlashCatalog | null>(
    () => readCachedCatalog(activeProvider, tab.projectPath),
  );
  const cachedCatalogJson = useRef<string | null>(null);
  useEffect(() => {
    cachedCatalogJson.current = null;
    setFallbackCatalog(readCachedCatalog(activeProvider, tab.projectPath));
  }, [activeProvider, tab.projectPath]);
  useEffect(() => {
    const own = session?.slashCatalog;
    if (own) {
      const json = JSON.stringify(own);
      if (json !== cachedCatalogJson.current) {
        cachedCatalogJson.current = json;
        writeCachedCatalog(activeProvider, tab.projectPath, own);
      }
      setFallbackCatalog(previous => (previous === own ? previous : own));
      return;
    }
    if (fallbackCatalog) return;
    let disposed = false;
    aiSessionList()
      .then(list => {
        if (disposed) return;
        const catalogs = list.filter(item => item.provider === activeProvider && item.slashCatalog);
        // 优先同项目：项目级 skill 随 cwd 变化，跨项目借用会显示错误的清单。
        const recent = catalogs.find(item => item.projectPath === tab.projectPath)
          ?? catalogs.sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (recent?.slashCatalog) setFallbackCatalog(recent.slashCatalog);
      })
      .catch(() => {});
    return () => { disposed = true; };
  }, [session?.slashCatalog, activeProvider, tab.projectPath, fallbackCatalog]);
  const slashCatalog = useMemo(
    () => mergeSlashCatalogs(session?.slashCatalog ?? fallbackCatalog, DEFAULT_SLASH_CATALOGS[activeProvider]),
    [session?.slashCatalog, fallbackCatalog, activeProvider],
  );

  // 子代理 chip 与正文 Task 组头共用同一个抽屉：点击同一个已选中的 chip 关闭。
  const openAgent = useCallback((agent: AiAgent) => {
    const key = agent.toolUseId ? subagentKeyFor(messagesRef.current, agent.toolUseId) : null;
    setSelected(current => {
      if (current?.agent.taskId === agent.taskId) {
        restoreFocus.current = agent.taskId;
        return null;
      }
      return { agent, key };
    });
  }, []);
  const switchDrawerAgent = useCallback((agent: AiAgent) => {
    const key = agent.toolUseId ? subagentKeyFor(messagesRef.current, agent.toolUseId) : null;
    setSelected({ agent, key });
  }, []);
  const closeDrawer = useCallback(() => {
    restoreFocus.current = selectedRef.current?.agent.taskId ?? null;
    setSelected(null);
  }, []);
  // 编排收件箱/任务卡深链：聚焦对应逻辑任务或尝试，必要时直接打开对应尝试的抽屉。
  const [orchestrationFocus, setOrchestrationFocus] = useState<{
    taskId?: string | null; attemptId?: string | null; gateId?: string | null; deliveryId?: string | null; focus?: string | null;
  } | null>(null);
  useEffect(() => {
    const sid = tab.sessionId;
    const apply = (focus: {
      sessionId: string; taskId?: string | null; attemptId?: string | null; gateId?: string | null; deliveryId?: string | null; focus?: string | null;
    }) => {
      if (focus.sessionId !== sid) return;
      setOrchestrationFocus({
        taskId: focus.taskId ?? null, attemptId: focus.attemptId ?? null,
        gateId: focus.gateId ?? null, deliveryId: focus.deliveryId ?? null, focus: focus.focus ?? null,
      });
      const agents = sessionRef.current?.agents ?? [];
      const target = focus.attemptId ? agents.find(item => item.attemptId === focus.attemptId) : undefined;
      if (target) switchDrawerAgent(target);
    };
    const queued = consumeOrchestrationFocus(sid);
    if (queued) apply(queued);
    return subscribeOrchestrationFocus(apply);
  }, [tab.sessionId, switchDrawerAgent]);
  // 正文 SubagentCard：按 tool_use_id 找到对应 agent 并开同一个抽屉；agent 尚未登记时
  // （旧会话 / 历史轮次 / 事件缺失）也允许打开，抽屉按消息分组键或主线程 Task 工具参数/结果展示内容。
  const openAgentByToolUseId = useCallback((toolUseId: string) => {
    const agent = sessionRef.current?.agents?.find(item => item.toolUseId === toolUseId);
    if (agent) { openAgent(agent); return; }
    const key = subagentKeyFor(messagesRef.current, toolUseId);
    const toolSuffix = `-tool-${toolUseId}`;
    const resultSuffix = `-result-${toolUseId}`;
    const callMsg = messagesRef.current.find(message => message.id.endsWith(toolSuffix));
    const resultMsg = messagesRef.current.find(message => message.id.endsWith(resultSuffix));
    if (!key && !callMsg) return;
    let parsedName = '';
    let parsedDesc = '';
    let parsedPrompt = '';
    if (callMsg) {
      const nl = callMsg.text.indexOf('\n');
      if (nl >= 0) {
        try {
          const input = JSON.parse(callMsg.text.slice(nl + 1)) as {
            subagent_type?: string;
            description?: string;
            prompt?: string;
          };
          parsedName = input.subagent_type?.trim() ?? '';
          parsedDesc = input.description?.trim() ?? '';
          parsedPrompt = input.prompt?.trim() ?? '';
        } catch {
          // 忽略非 JSON 入参
        }
      }
    }
    const groupName = parsedName
      || (key ? messagesRef.current.find(message => message.subagentKey === key)?.subagent : undefined)
      || '子代理';
    const syntheticId = key ?? `tool:${toolUseId}`;
    setSelected(current => (current?.agent.taskId === syntheticId || (key && current?.key === key) ? null : {
      agent: {
        taskId: syntheticId,
        toolUseId,
        name: groupName,
        description: parsedDesc || undefined,
        prompt: parsedPrompt || undefined,
        summary: !key && resultMsg?.text ? resultMsg.text : undefined,
        status: 'completed',
        background: false,
        depth: 1,
        startedAt: callMsg?.createdAt ?? 0,
        endedAt: resultMsg?.createdAt ?? null,
      },
      key,
    }));
  }, [openAgent]);
  messagesRef.current = messages;
  selectedRef.current = selected;
  sessionRef.current = session;
  // 焦点回还：抽屉关闭且 chip 仍在 DOM 里时聚焦它。
  useEffect(() => {
    if (selected || !restoreFocus.current) return;
    const taskId = restoreFocus.current;
    restoreFocus.current = null;
    requestAnimationFrame(() => {
      const chip = document.querySelector<HTMLButtonElement>(`.agent-chip[data-task-id="${CSS.escape(taskId)}"]`);
      chip?.focus();
    });
  }, [selected]);

  // 连续工具调用合并为一个块；正文仅通过单一 SubagentCard 呈现已有主线程 Task/Agent 调用的子代理，
  // 不再同时渲染重复的紫色 SubagentGroup 折叠块（旧无 TaskHead 历史会话自动降级保留 SubagentGroup）。
  const { blocks, subagentStats, subagentToolsById } = useMemo(() => {
    const taskToolIds = new Set<string>();
    for (const message of messages) {
      if (message.role === 'tool' && !message.subagent
        && (message.text.startsWith('Task\n') || message.text.startsWith('Agent\n'))) {
        const parsed = parseToolMessageId(message.id);
        if (parsed.role === 'call' && parsed.toolUseId) {
          taskToolIds.add(parsed.toolUseId);
        }
      }
    }

    const statsMap = new Map<string, SubagentPreviewStats>();
    const subToolsMap = new Map<string, AiMessage[]>();
    const result: ChatBlock[] = [];
    const groupIndex = new Map<string, number>();

    for (const message of messages) {
      // TodoWrite 的工具调用与结果由底部清单卡统一呈现，正文不重复显示。
      if (message.todo) continue;
      if (message.subagent) {
        const colonIdx = message.subagentKey ? message.subagentKey.indexOf(':') : -1;
        const parentToolId = colonIdx >= 0 ? message.subagentKey!.slice(colonIdx + 1) : '';
        if (parentToolId) {
          let stats = statsMap.get(parentToolId);
          if (!stats) {
            stats = { textCount: 0, toolCount: 0, latestPreview: '' };
            statsMap.set(parentToolId, stats);
          }
          if (message.role === 'tool') {
            const parsed = parseToolMessageId(message.id);
            if (parsed.role !== 'result' && parsed.role !== 'progress') stats.toolCount += 1;
            let list = subToolsMap.get(parentToolId);
            if (!list) {
              list = [];
              subToolsMap.set(parentToolId, list);
            }
            list.push(message);
          } else {
            stats.textCount += 1;
            const firstLine = message.text.split('\n').find(line => line.trim())?.trim() ?? '';
            if (firstLine) stats.latestPreview = firstLine;
          }
          // 主线程已有对应 SubagentCard 入口：不再于主流程重复渲染 SubagentGroup。
          if (taskToolIds.has(parentToolId)) continue;
        }
        const groupKey = message.subagentKey ?? `name:${message.subagent}`;
        const at = message.subagentKey ? groupIndex.get(groupKey) : undefined;
        if (at != null) {
          const block = result[at];
          if (block.kind === 'subagent') { block.messages.push(message); continue; }
        }
        const last = result[result.length - 1];
        if (!message.subagentKey && last?.kind === 'subagent' && last.name === message.subagent) {
          last.messages.push(message);
          continue;
        }
        groupIndex.set(groupKey, result.length);
        result.push({ kind: 'subagent', name: message.subagent, messages: [message] });
        continue;
      }
      if (message.role !== 'tool') {
        result.push({ kind: 'message', message });
        continue;
      }
      const last = result[result.length - 1];
      if (last?.kind === 'tools') last.messages.push(message);
      else result.push({ kind: 'tools', messages: [message] });
    }
    return { blocks: result, subagentStats: statsMap, subagentToolsById: subToolsMap };
  }, [messages]);

  // 右侧输入节点导轨：每条用户输入一根横线（含 Skill 展开），悬停看输入与回复摘要、点击定位。
  const outlineNodes = useMemo<ChatNode[]>(() => {
    const nodes: ChatNode[] = [];
    for (const block of blocks) {
      if (block.kind !== 'message') continue;
      const message = block.message;
      if (message.role === 'user') {
        const label = outlineLabel(message.text)
          || (message.images?.length ? `[${message.images.length} 张图片]` : message.skillName ? `skill:${message.skillName}` : '（空消息）');
        nodes.push({
          id: message.id,
          label,
          userText: message.text,
        });
        continue;
      }
      // 浮层第二段展示该轮助手的文字回复（与 ZCode 一致，取本轮第一条有正文的助手消息）。
      if (message.role === 'assistant' && nodes.length > 0) {
        const current = nodes[nodes.length - 1];
        if (current.assistantText == null && message.text.trim()) {
          current.assistantText = message.text;
        }
      }
    }
    return nodes;
  }, [blocks]);

  const slashItems = useMemo(() => {
    if (!activeSlash) return [];
    const base = filterSlashCommands(slashCatalog, activeSlash.query);
    const q = activeSlash.query.trim().toLowerCase();
    const templateItems = dispatchTemplates
      .filter(tpl => !q || tpl.name.toLowerCase().includes(q) || tpl.label.toLowerCase().includes(q))
      .filter(tpl => !base.some(item => item.name.toLowerCase() === tpl.name.toLowerCase()))
      .map(tpl => ({ name: tpl.name, group: 'template' as const, description: `【编排模板】${tpl.label}` }));
    return [...templateItems, ...base];
  }, [activeSlash, slashCatalog, dispatchTemplates]);

  useEffect(() => { setSlashIndex(0); }, [activeSlash?.query, activeSlash?.start]);

  const pickSlash = useCallback((command: string) => {
    const tpl = dispatchTemplates.find(item => item.name.toLowerCase() === command.toLowerCase());
    if (tpl) {
      setDraft(tpl.prompt);
      setActiveSlash(null);
      setActiveMention(null);
      window.requestAnimationFrame(() => {
        const el = inputRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(tpl.prompt.length, tpl.prompt.length);
        }
      });
      return;
    }
    const slashToken = `/${command} `;
    const range = activeSlash ?? detectActiveSlash(draft, draft.length);
    const nextDraft = range
      ? `${draft.slice(0, range.start)}${slashToken}${draft.slice(range.end)}`
      : slashToken;
    const nextCursor = (range ? range.start : 0) + slashToken.length;
    setDraft(nextDraft);
    setActiveSlash(null);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }, [activeSlash, draft, setDraft, dispatchTemplates]);

  /** 粘贴 / 选择图片后先在输入框上方预览，发送时再随消息一起提交。 */
  const addImages = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    setError(null);
    try {
      const images = await Promise.all(files.map(readDraftImage));
      const current = useAppStore.getState().agentDraftImages[tab.key] ?? EMPTY_DRAFT_IMAGES;
      const room = Math.max(0, MAX_DRAFT_IMAGES - current.length);
      if (images.length > room) setError(`一次最多发送 ${MAX_DRAFT_IMAGES} 张图片`);
      if (room > 0) setDraftImages([...current, ...images.slice(0, room)]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [tab.key, setDraftImages]);

  const jumpToNode = useCallback((id: string) => {
    listRef.current?.jumpTo(id);
  }, []);

  const removeDraftImage = useCallback((id: string) => {
    setDraftImages(draftImages.filter(image => image.id !== id));
  }, [draftImages, setDraftImages]);

  const addFilePathAttachments = useCallback(async (paths: string[]) => {
    const uniquePaths = Array.from(new Set(paths.map(p => p.trim()).filter(Boolean)));
    if (uniquePaths.length === 0) return;
    setError(null);
    try {
      const resolvedPaths = isTauriRuntime() && isRemoteWorkspace()
        ? await uploadRemoteWorkspaceFiles(uniquePaths)
        : uniquePaths;
      const next: DraftFileAttachment[] = resolvedPaths.map(rawPath => ({
        id: crypto.randomUUID(),
        name: fileBaseName(rawPath),
        path: normalizeRelativePath(rawPath, tab.projectPath),
      }));
      if (next.length > 0) {
        setAttachedFiles(prev => {
          const existing = new Set(prev.map(item => item.path));
          return [...prev, ...next.filter(item => !existing.has(item.path))];
        });
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [tab.projectPath]);

  const addAttachments = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    const imageFiles = files.filter(file => file.type.startsWith('image/'));
    const otherFiles = files.filter(file => !file.type.startsWith('image/'));
    if (imageFiles.length > 0) {
      await addImages(imageFiles);
    }
    if (otherFiles.length > 0) {
      setError(null);
      const next: DraftFileAttachment[] = [];
      for (const file of otherFiles) {
        // Tauri 桌面端拖拽或选择的 File 可能带有 path 属性；若在项目目录内直接转为 @相对路径 引用。
        const nativePath = (file as File & { path?: string }).path;
        if (nativePath) {
          const rel = normalizeRelativePath(nativePath, tab.projectPath);
          next.push({ id: crypto.randomUUID(), name: file.name, path: rel });
          continue;
        }
        try {
          next.push(await readTextFileAttachment(file));
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      }
      if (next.length > 0) {
        setAttachedFiles(prev => {
          const existing = new Set(prev.map(item => item.path));
          return [...prev, ...next.filter(item => !existing.has(item.path))];
        });
      }
    }
  }, [addImages, tab.projectPath]);

  const onPaste = useCallback((event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const clipboardData = event.clipboardData;
    const itemFiles = Array.from(clipboardData?.items ?? [])
      .filter(item => item.kind === 'file')
      .map(item => item.getAsFile())
      .filter((file): file is File => file != null);
    const allFiles = itemFiles.length > 0
      ? itemFiles
      : Array.from(clipboardData?.files ?? []);

    if (allFiles.length > 0) {
      event.preventDefault();
      const imageFiles = allFiles.filter(file => file.type.startsWith('image/'));
      const otherFiles = allFiles.filter(file => !file.type.startsWith('image/'));
      if (imageFiles.length > 0) {
        void addImages(imageFiles);
      }
      if (otherFiles.length > 0) {
        void (async () => {
          // 桌面端优先读取系统剪贴板真实路径（如资源管理器 Ctrl+C 的 CF_HDROP），
          // 二进制或大文件直接作为 @路径 引用，不受 256KB 文本读取限制。
          if (isTauriRuntime()) {
            try {
              const osPaths = await readClipboardFilePaths();
              if (osPaths.length > 0) {
                const handledImageNames = new Set(imageFiles.map(f => f.name.toLowerCase()));
                const nonImagePaths = imageFiles.length > 0
                  ? osPaths.filter(p => !handledImageNames.has(fileBaseName(p).toLowerCase()))
                  : osPaths;
                if (nonImagePaths.length > 0) {
                  await addFilePathAttachments(nonImagePaths);
                  return;
                }
              }
            } catch {
              // 剪贴板无系统文件列表或非 Windows 平台时回退到 File 对象读取。
            }
          }
          await addAttachments(otherFiles);
        })();
      }
      return;
    }

    // 普通文本粘贴保持浏览器默认行为，不拦截。
    const plainText = clipboardData?.getData('text/plain') ?? '';
    if (plainText) return;

    // Windows WebView2 从资源管理器 Ctrl+C 复制文件/文件夹时，
    // clipboardData.items 和 text/plain 可能同时为空，兜底读取系统剪贴板 CF_HDROP 路径。
    if (isTauriRuntime()) {
      void readClipboardFilePaths()
        .then(async paths => {
          if (paths.length === 0) return;
          await addFilePathAttachments(paths);
        })
        .catch(() => {
          // 剪贴板无文件时静默忽略。
        });
    }
  }, [addImages, addAttachments, addFilePathAttachments]);

  const userPrompts = useMemo(
    () => messages.filter(m => m.role === 'user' && !m.skillName && m.text.trim()).map(m => m.text),
    [messages],
  );

  const handleReply = useCallback((message: AiMessage) => {
    const firstLine = message.text.split('\n').find(line => line.trim())?.trim() ?? '';
    const preview = firstLine.slice(0, 120) || (message.images?.length ? `[${message.images.length} 张图片]` : '');
    if (!preview) return;
    setReplyTo({ id: message.id, preview });
    inputRef.current?.focus();
  }, []);

  const restoreMessageToComposer = useCallback(async (message: AiMessage, preserveEditing = false) => {
    const parsed = parseSentMessageForEdit(message.text || '');
    setDraft(parsed.draftText);
    setAttachedFiles(parsed.files);
    setActiveSlash(null);
    setActiveMention(null);
    setMentionItems([]);
    setReplyTo(null);
    if (!preserveEditing) {
      setEditingMessage(null);
      previousComposerRef.current = null;
    }
    historyIndexRef.current = -1;

    if (message.images && message.images.length > 0) {
      const { restored, failedNames } = await restoreAiImagesToDraft(message.images);
      if (!isTabStillOpen()) return;
      setDraftImages(restored);
      if (failedNames.length > 0) {
        setError(`部分原图片已无法读取，未能回填：${failedNames.join('、')}`);
      } else {
        setError(null);
      }
    } else {
      setDraftImages([]);
      setError(null);
    }

    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        const end = el.value.length;
        el.setSelectionRange(end, end);
      }
    });
  }, [setDraft, setDraftImages]);

  const handleEditMessage = useCallback(async (message: AiMessage) => {
    // 仅在首次进入编辑态时备份原未发送草稿，避免连续点击多条消息编辑时覆盖最初草稿。
    if (!editingMessageRef.current) {
      previousComposerRef.current = {
        draft: draftRef.current,
        attachedFiles: attachedFilesRef.current,
        draftImages: draftImagesRef.current,
        replyTo: replyToRef.current,
      };
    }
    const raw = (message.text || '').replace(/\s+/g, ' ').trim();
    const preview = raw
      ? (raw.length > 80 ? `${raw.slice(0, 80)}…` : raw)
      : (message.images && message.images.length > 0 ? `[${message.images.length} 张图片]` : '[附件消息]');
    setEditingMessage({ id: message.id, preview });
    await restoreMessageToComposer(message, true);
  }, [restoreMessageToComposer]);

  const handleEditMessageStable = useCallback((message: AiMessage) => {
    void handleEditMessage(message);
  }, [handleEditMessage]);

  const cancelEditMessage = useCallback(() => {
    setEditingMessage(null);
    const saved = previousComposerRef.current;
    previousComposerRef.current = null;
    if (saved) {
      setDraft(saved.draft);
      setAttachedFiles(saved.attachedFiles);
      setDraftImages(saved.draftImages);
      setReplyTo(saved.replyTo);
    }
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [setDraft, setDraftImages]);

  const removeAttachedFile = useCallback((id: string) => {
    setAttachedFiles(prev => prev.filter(item => item.id !== id));
  }, []);

  // 接收来自文件浏览器的「引用到当前 AI 会话」路径并聚焦输入框。
  useEffect(() => (
    subscribeAgentChatPaths(tab.key, paths => {
      void addFilePathAttachments(paths);
      window.requestAnimationFrame(() => inputRef.current?.focus());
    })
  ), [tab.key, addFilePathAttachments]);

  // 加载自定义编排模板（与内置模板合并，持久化走 ClientData 而非 localStorage）。
  useEffect(() => {
    let cancelled = false;
    readClientData(DISPATCH_TEMPLATES_STORAGE_KEY)
      .then(raw => { if (!cancelled) setDispatchTemplates(mergeCustomTemplates(raw)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // 加载供应商/模型目录用于 `@` Agent/模型补全（模块级缓存，多标签共享一次请求）。
  useEffect(() => {
    if (mentionCatalogCache) {
      setMentionCatalog(mentionCatalogCache);
      return;
    }
    let cancelled = false;
    aiCatalog()
      .then(catalog => {
        mentionCatalogCache = catalog;
        if (!cancelled) setMentionCatalog(catalog);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // @ 文件引用防抖检索
  useEffect(() => {
    if (!activeMention || !tab.projectPath) {
      setMentionItems([]);
      setMentionLoading(false);
      return;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      searchWorkspaceFiles(tab.projectPath, activeMention.query, 25)
        .then(results => {
          if (!cancelled) {
            setMentionItems(results);
            setMentionIndex(0);
          }
        })
        .catch(() => {
          if (!cancelled) setMentionItems([]);
        })
        .finally(() => {
          if (!cancelled) setMentionLoading(false);
        });
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeMention?.query, tab.projectPath]);

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!activeMention) return [];
    const agents: MentionCandidate[] = buildMentionAgentCandidates(activeMention.query, mentionCatalog);
    const files: MentionCandidate[] = mentionItems.map(file => ({ kind: 'file', file }));
    return [...agents, ...files];
  }, [activeMention, mentionCatalog, mentionItems]);

  const pickMention = useCallback((item: MentionCandidate) => {
    if (!activeMention) return;
    const isAtStart = draft.slice(0, activeMention.start).trim() === '';
    let mentionToken: string;
    if (item.kind === 'file') {
      mentionToken = `${formatUserFileReference(item.file.path)} `;
    } else if (isAtStart && !forceInlineMention) {
      mentionToken = `@${item.agent}${item.model ? `:${item.model}` : ''} `;
      setTextMentionOnly(false);
    } else {
      mentionToken = `agent:${item.agent}${item.model ? `/${item.model}` : ''} `;
    }
    const nextDraft = `${draft.slice(0, activeMention.start)}${mentionToken}${draft.slice(activeMention.end)}`;
    const nextCursor = activeMention.start + mentionToken.length;
    setDraft(nextDraft);
    if (item.kind === 'agent') {
      const rest = agentSelections.filter(s => !(s.agent === item.agent && (s.model ?? '') === (item.model ?? '')));
      if (item.providerId || item.model) {
        setAgentSelections([...rest, { agent: item.agent, providerId: item.providerId, model: item.model }]);
      } else if (rest.length !== agentSelections.length) {
        setAgentSelections(rest);
      }
    }
    setActiveMention(null);
    setMentionItems([]);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }, [activeMention, draft, forceInlineMention, setDraft, agentSelections, setAgentSelections]);

  const triggerAtMention = useCallback(() => {
    const currentDraft = draftRef.current;
    const el = inputRef.current;
    const start = el?.selectionStart ?? currentDraft.length;
    const end = el?.selectionEnd ?? currentDraft.length;
    const needSpace = start > 0 && !/\s/.test(currentDraft[start - 1]);
    const insert = needSpace ? ' @' : '@';
    const nextDraft = `${currentDraft.slice(0, start)}${insert}${currentDraft.slice(end)}`;
    const nextCursor = start + insert.length;
    setDraft(nextDraft);
    setActiveMention({ start: nextCursor - 1, end: nextCursor, query: '' });
    window.requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }, [setDraft]);

  const probeConfigOptions = useCallback(async (force = false) => {
    if (activeProvider !== 'antigravity' || probingModels) return;
    const targetSessionId = tab.sessionId;
    setProbingModels(true);
    try {
      const snapshot = await aiSessionProbeConfigOptions(targetSessionId, force);
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId && snapshot.id === targetSessionId) {
        setSession(previous => adoptSessionSnapshot(previous, stripAnswered(snapshot)));
        const hasModels = (snapshot.configOptions ?? []).some(
          opt => (opt.category === 'model' || opt.id === 'model') && opt.options.length > 0,
        );
        if (hasModels) {
          void useAppStore.getState().refreshAntigravityModels();
        }
      }
    } catch {
      // 探测失败不打断聊天，首条消息启动 ACP 后仍会自动下发 configOptions。
    } finally {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) {
        setProbingModels(false);
      }
    }
  }, [activeProvider, tab.sessionId, probingModels, stripAnswered]);

  // 原生会话 UI 渲染后立即在后台线程预热 CLI 进程（agy / codex / claude），
  // 用户思考和输入首条消息期间并发完成进程拉起与会话握手，避免发送时才卡顿等待。
  useEffect(() => {
    if (!session || session.status !== 'idle') return;
    if (warmedSessionRef.current === tab.sessionId) return;
    warmedSessionRef.current = tab.sessionId;
    void aiSessionWarmup(tab.sessionId).catch(() => {});
  }, [tab.sessionId, session?.id, session?.status]);

  // 新建的 Antigravity 会话尚无 configOptions 时，优先从持久化缓存补齐；
  // 真实模型列表也会由后台预热的 agy acp 握手完成后自动回写。
  useEffect(() => {
    if (activeProvider !== 'antigravity' || !session) return;
    if ((session.configOptions?.length ?? 0) > 0) return;
    if (probedSessionRef.current === tab.sessionId) return;
    probedSessionRef.current = tab.sessionId;
    void probeConfigOptions(false);
  }, [activeProvider, tab.sessionId, session?.id, session?.configOptions?.length, probeConfigOptions]);

  const send = useCallback(async (steer = false) => {
    const rawText = (matchDispatchTemplateSlash(draft, dispatchTemplates) ?? draft).trim();
    const images = draftImages;
    const files = attachedFiles;
    if ((!rawText && images.length === 0 && files.length === 0) || sending) return;
    const activeReply = replyTo;
    const activeEditing = editingMessage;
    const savedPrevComposer = previousComposerRef.current;
    const activeDraftMode = parseDraftAgentMode(draft, forceInlineMention, textMentionOnly);
    const handoffTarget = activeDraftMode?.mode === 'handoff' && parseLeadingHandoff(draft)?.body ? activeDraftMode.target : null;
    const handoffLeading = handoffTarget ? parseLeadingHandoff(draft) : null;
    const bodyDraft = handoffLeading && handoffLeading.body ? handoffLeading.body : rawText;
    const targetHandoff = handoffTarget
      ? {
          agent: handoffTarget.agent,
          providerId: agentSelections.find(s => s.agent === handoffTarget.agent && (s.model ?? '') === (handoffTarget.model ?? ''))?.providerId,
          model: handoffTarget.model,
          useDefaultSelection: agentSelections.some(s => s.agent === handoffTarget.agent && (s.model ?? '') === (handoffTarget.model ?? '') && s.useDefaultSelection === true),
        }
      : undefined;
    let dispatchSelections: AgentSelection[];
    try { dispatchSelections = targetHandoff ? [] : (selectionsForSend as (d: string, s: AgentSelection[], t: boolean, f?: boolean) => AgentSelection[])(draft, agentSelections, textMentionOnly, forceInlineMention); }
    catch (reason) { setError(String(reason)); return; }
    const savedAgentSelections = agentSelections;
    const parts: string[] = [];
    if (activeReply) parts.push(`> ${activeReply.preview}`);
    const refPaths = files.filter(f => f.inlineText == null).map(f => formatUserFileReference(f.path));
    if (refPaths.length > 0) parts.push(refPaths.join(' '));
    const inlineFiles = files.filter(f => f.inlineText != null);
    for (const file of inlineFiles) {
      parts.push(formatUserInlineAttachment(file.name, file.inlineText ?? ''));
    }
    if (bodyDraft) parts.push(bodyDraft);
    const text = parts.join('\n\n');
    const requestId = crypto.randomUUID();
    sendingRef.current = true;
    sendingRequestIdRef.current = requestId;
    setSending(true);
    setError(null);
    setDraft('');
    setAgentSelections([]);
    setDraftImages([]);
    setAttachedFiles([]);
    setActiveSlash(null);
    setActiveMention(null);
    setMentionItems([]);
    setReplyTo(null);
    setEditingMessage(null);
    previousComposerRef.current = null;
    historyIndexRef.current = -1;
    stickToBottom.current = true;
    const canOptimistic = !targetHandoff && !steer && images.length === 0 && session != null && session.status === 'idle' && (session.pendingInputs?.length ?? 0) === 0;
    const optimisticSnapshot = canOptimistic ? session : null;
    if (canOptimistic) {
      setSession(previous => {
        if (!previous || previous.id !== tab.sessionId || previous.status !== 'idle') return previous;
        if (previous.messages.some(m => m.id === requestId)) return previous;
        return {
          ...previous,
          status: 'running',
          messages: [
            ...previous.messages,
            { id: requestId, role: 'user', text, createdAt: Date.now() },
          ],
        };
      });
    }
    try {
      const snapshot = await aiSessionSend(tab.sessionId, {
        text,
        requestId,
        steer: steer || undefined,
        images: images.map(image => ({ data: image.data, mediaType: image.mediaType, name: image.name })),
        targetHandoff,
        agentSelections: dispatchSelections,
      });
      if (mountedRef.current && loadedSessionIdRef.current === tab.sessionId) {
        setSession(previous => adoptSessionSnapshot(previous, stripAnswered(snapshot)));
        if (targetHandoff) {
          useAppStore.getState().updateAgentTab(tab.key, {
            provider: snapshot.provider as NativeAgentTab['provider'],
            model: snapshot.model ?? undefined,
          });
        }
        setTextMentionOnly(false);
        setForceInlineMention(false);
      }
    } catch (reason) {
      if (optimisticSnapshot && mountedRef.current && loadedSessionIdRef.current === tab.sessionId) {
        setSession(previous => {
          if (!previous || previous.id !== tab.sessionId) return previous;
          // 若实时流已推回更高版本号（消息已落盘），绝不误删真实消息。
          if (previous.revision > optimisticSnapshot.revision) return previous;
          const messages = previous.messages.filter(m => m.id !== requestId);
          return {
            ...previous,
            status: optimisticSnapshot.status,
            messages,
          };
        });
      }
      if (isTabStillOpen() && mountedRef.current && loadedSessionIdRef.current === tab.sessionId) {
        setError(String(reason));
        const storeState = useAppStore.getState();
        const currentDraft = storeState.agentDrafts[tab.key] ?? '';
        const currentSelections = storeState.agentDraftSelections[tab.key] ?? [];
        const currentImages = storeState.agentDraftImages[tab.key] ?? [];
        if (!currentDraft) {
          setDraft(draft);
          if (currentSelections.length === 0) setAgentSelections(savedAgentSelections);
          if (currentImages.length === 0) setDraftImages(images);
          setAttachedFiles(prev => prev.length > 0 ? prev : files);
          setReplyTo(prev => prev ?? activeReply);
          setEditingMessage(prev => prev ?? activeEditing);
          previousComposerRef.current = savedPrevComposer;
        }
      }
    } finally {
      if (sendingRequestIdRef.current === requestId) {
        sendingRequestIdRef.current = null;
        sendingRef.current = false;
        if (mountedRef.current) setSending(false);
      }
    }
  }, [draft, draftImages, attachedFiles, replyTo, editingMessage, sending, session, tab.sessionId, tab.key, forceInlineMention, textMentionOnly, agentSelections, setAgentSelections, dispatchTemplates, setDraft, setDraftImages, stripAnswered]);

  const flushAll = useCallback(() => {
    const targetSessionId = tab.sessionId;
    void aiSessionFlushAll(targetSessionId)
      .then(snapshot => {
        if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return;
        setSession(previous => adoptSessionSnapshot(previous, stripAnswered(snapshot)));
      })
      .catch(reason => {
        if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return;
        setError(String(reason));
      });
  }, [tab.sessionId, stripAnswered]);

  const answer = useCallback(async (approval: AnswerAiApproval): Promise<boolean> => {
    const targetSessionId = tab.sessionId;
    try {
      await aiSessionAnswer(targetSessionId, approval);
      if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return true;
      answeredApprovalsRef.current.add(approval.approvalId);
      setSession(previous => previous && previous.id === targetSessionId
        ? { ...previous, approvals: previous.approvals.filter(item => item.id !== approval.approvalId) }
        : previous);
      return true;
    } catch (reason) {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
      return false;
    }
  }, [tab.sessionId]);

  // 编辑排队消息：只改队列里的文本，不影响已在执行的本回合。
  // 返回布尔值而不是抛错——失败提示显示在那一行里，不把整页错误条拉出来。
  const editPending = useCallback(async (requestId: string, text: string): Promise<boolean> => {
    const targetSessionId = tab.sessionId;
    try {
      const snapshot = await aiSessionPendingUpdate(targetSessionId, requestId, text);
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) {
        setSession(previous => adoptSessionSnapshot(previous, stripAnswered(snapshot)));
      }
      return true;
    } catch (reason) {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
      return false;
    }
  }, [tab.sessionId, stripAnswered]);

  // 空闲时切换供应商与模型：后端结束常驻进程并写入切换分段，下一条消息以新配置 --resume 续接。
  const setConfigOption = useCallback(async (configId: string, value: string) => {
    const targetSessionId = tab.sessionId;
    setError(null);
    try {
      const snapshot = await aiSessionSetConfigOption(targetSessionId, configId, value);
      if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return;
      setSession(previous => adoptSessionSnapshot(previous, stripAnswered(snapshot)));
      if (snapshot.status !== 'idle' || (snapshot.pendingInputs?.length ?? 0) > 0) {
        useAppStore.getState().showToast('已更新配置，将在下一次发送消息时生效');
      }
    } catch (reason) {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
    }
  }, [tab.sessionId, stripAnswered]);

  const switchModel = useCallback(async (providerId: string, model: string) => {
    const targetSessionId = tab.sessionId;
    setError(null);
    try {
      const snapshot = await aiSessionSwitchModel(targetSessionId, providerId, model);
      if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return;
      setSession(previous => adoptSessionSnapshot(previous, stripAnswered(snapshot)));
      if (snapshot.status !== 'idle' || (snapshot.pendingInputs?.length ?? 0) > 0) {
        useAppStore.getState().showToast('已切换模型，将在下一次发送消息时生效');
      }
    } catch (reason) {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
    }
  }, [tab.sessionId, stripAnswered]);

  const stop = useCallback(() => {
    aiSessionStop(tab.sessionId).catch(reason => setError(String(reason)));
  }, [tab.sessionId]);

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (slashItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSlashIndex(index => (index + 1) % slashItems.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSlashIndex(index => (index - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault();
        pickSlash(slashItems[slashIndex]?.name ?? slashItems[0].name);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setActiveSlash(null);
        return;
      }
    }
    if (activeMention && mentionCandidates.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMentionIndex(index => (index + 1) % mentionCandidates.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMentionIndex(index => (index - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault();
        pickMention(mentionCandidates[mentionIndex] ?? mentionCandidates[0]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setActiveMention(null);
        setMentionItems([]);
        return;
      }
    }
    if (event.key === 'Escape' && editingMessage) {
      event.preventDefault();
      cancelEditMessage();
      return;
    }
    if (event.key === 'Escape' && replyTo) {
      event.preventDefault();
      setReplyTo(null);
      return;
    }
    // 空输入框或历史回溯态：↑ / ↓ 回溯历史提问。
    if (event.key === 'ArrowUp' && userPrompts.length > 0 && (draft === '' || historyIndexRef.current >= 0)) {
      event.preventDefault();
      const nextIdx = Math.min(userPrompts.length - 1, historyIndexRef.current + 1);
      historyIndexRef.current = nextIdx;
      setDraft(userPrompts[userPrompts.length - 1 - nextIdx]);
      return;
    }
    if (event.key === 'ArrowDown' && historyIndexRef.current >= 0) {
      event.preventDefault();
      const nextIdx = historyIndexRef.current - 1;
      historyIndexRef.current = nextIdx;
      setDraft(nextIdx < 0 ? '' : userPrompts[userPrompts.length - 1 - nextIdx]);
      return;
    }
    // Ctrl+Enter / Cmd+Enter：原生插话（有草稿时插话发送，空草稿且有排队时插话队首）。
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (draft.trim() || draftImages.length > 0 || attachedFiles.length > 0) {
        void send(true);
      } else {
        const firstPending = sessionRef.current?.pendingInputs?.[0];
        if (firstPending) {
          const targetSessionId = tab.sessionId;
          void aiSessionFlush(targetSessionId, firstPending.requestId).catch(reason => {
            if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
          });
        }
      }
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void send(false);
    }
  }, [activeMention, attachedFiles.length, cancelEditMessage, draft, draftImages.length, editingMessage, mentionIndex, mentionCandidates, pickMention, pickSlash, replyTo, send, setDraft, slashIndex, slashItems, tab.sessionId, userPrompts]);

  const pending = session?.pendingInputs ?? [];
  // 发送中或 Agent 正在执行且不在等用户确认：显示「AI 正在思考中」，长时间无正文时也能看出进程仍在跑。
  const busy = sending || (running && session?.status !== 'approval');
  const [thinkingSince, setThinkingSince] = useState<number | null>(null);
  useEffect(() => {
    setThinkingSince(previous => busy ? (previous ?? Date.now()) : null);
  }, [busy]);
  // 事件通道丢帧时兜底拉一次快照：若近期刚收到事件、窗口隐藏或正在发送乐观消息则跳过，版本号未严格前进时不触发重渲染。
  useEffect(() => {
    if (!busy) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (cancelled || document.hidden || sendingRef.current || Date.now() - lastEventAtRef.current < 5000) return;
      aiSessionGet(tab.sessionId)
        .then(fresh => {
          if (cancelled || sendingRef.current || fresh.id !== tab.sessionId || hydratedSessionIdRef.current !== tab.sessionId) return;
          setSession(previous => {
            if (previous && (previous.id !== fresh.id || fresh.revision < previous.revision)) return previous;
            if (previous && fresh.revision === previous.revision && fresh.status === previous.status) return previous;
            return stripAnswered(fresh);
          });
        })
        .catch(() => {});
    }, 6000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [busy, tab.sessionId, stripAnswered]);
  // 已等待秒数由 AgentMessageList 内部的 ElapsedBadge 自行计时渲染（V-16）：
  // clock 状态住在父组件时，busy 期间每秒整页重渲染。
  const busyText = session?.status === 'stopping'
    ? '正在中断'
    : session?.status === 'background' ? '后台任务执行中' : 'AI 正在思考中';

  // 抽屉里的 agent 用会话中的最新版本：实时帧更新状态/耗时时抽屉要跟着变，
  // 而不是停在打开那一刻的快照上。
  const drawerAgent = useMemo(() => {
    if (!selected) return null;
    return findLiveSubagent(session?.agents, selected.agent) ?? selected.agent;
  }, [selected, session?.agents]);

  // 打开尚未产生输出的运行中子代理时，首条消息到达后按 toolUseId 实时补齐分组键。
  const drawerKey = useMemo(() => {
    if (!selected) return null;
    if (selected.key) return selected.key;
    const toolUseId = drawerAgent?.toolUseId ?? selected.agent.toolUseId;
    return toolUseId ? subagentKeyFor(messages, toolUseId) : null;
  }, [selected, drawerAgent?.toolUseId, messages]);

  // /clear 或历史替换之后选中的子代理已彻底不存在：自动收起，避免悬空抽屉。
  // 只要子代理仍存在于 session.agents 或对应消息中，就保持打开（含无流式子消息的已完成子代理）。
  useEffect(() => {
    if (!selected || !session) return;
    const keep = shouldKeepSubagentDrawerOpen({
      selected,
      drawerKey,
      agents: session.agents,
      messages: messagesRef.current,
      running,
    });
    if (!keep) setSelected(null);
  }, [messageCount, session?.agents, drawerKey, running, selected, session?.id]);

  const drawerSiblings = useMemo(
    () => (session?.agents ?? EMPTY_AGENTS).filter(a => a.depth === 1 && a.taskType !== 'local_bash' && a.taskType !== 'background_shell'),
    [session?.agents],
  );
  const parentNeedsApproval = session?.status === 'approval' && (session?.approvals?.length ?? 0) > 0;
  const jumpToApproval = useCallback(() => {
    setSelected(null);
  }, []);

  const scrollToBottom = useCallback(() => {
    setAtBottom(true);
    listRef.current?.scrollToBottom();
  }, []);

  const toggleSubagentSheet = useCallback(() => {
    if (selected) {
      closeDrawer();
      return;
    }
    const target = drawerSiblings.find(item => item.status === 'running') ?? drawerSiblings[drawerSiblings.length - 1];
    if (target) openAgent(target);
  }, [selected, closeDrawer, drawerSiblings, openAgent]);

  const draftAgentMode = useMemo(
    () => parseDraftAgentMode(draft, forceInlineMention, textMentionOnly),
    [draft, forceInlineMention, textMentionOnly],
  );
  const dismissHandoffMention = useCallback(() => {
    setTextMentionOnly(true);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, []);
  const convertHandoffToInline = useCallback(() => {
    const next = convertLeadingHandoffToInline(draft);
    if (next == null) return;
    setDraft(next);
    setForceInlineMention(true);
    setTextMentionOnly(false);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.length, next.length);
      }
    });
  }, [draft, setDraft]);

  const pickDispatchTemplate = useCallback((promptText: string) => {
    setDraft(promptText);
    setActiveSlash(null);
    setActiveMention(null);
    setTextMentionOnly(false);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(promptText.length, promptText.length);
      }
    });
  }, [setDraft]);

  const saveDispatchTemplate = useCallback(async (rawName: string) => {
    const name = sanitizeTemplateName(rawName);
    if (!name) return;
    const promptText = draft.trim();
    if (!promptText) return;
    let prevCustomRaw: string | null = null;
    try { prevCustomRaw = await readClientData(DISPATCH_TEMPLATES_STORAGE_KEY); } catch { prevCustomRaw = null; }
    const all = mergeCustomTemplates(prevCustomRaw);
    const custom = extractCustomTemplates(all).filter(t => t.name !== name);
    custom.push({ name, label: rawName.trim(), description: '自定义多 Agent 编排模板', prompt: promptText });
    const payload = JSON.stringify(custom);
    await writeClientData(DISPATCH_TEMPLATES_STORAGE_KEY, payload);
    setDispatchTemplates(mergeCustomTemplates(payload));
    useAppStore.getState().showToast(`已保存编排模板 /${name}`, 'success');
  }, [draft]);

  const handleDraftChange = useCallback((nextVal: string, cursor: number) => {
    historyIndexRef.current = -1;
    setForceInlineMention(false);
    setDraft(nextVal);
    setActiveSlash(detectActiveSlash(nextVal, cursor));
    setActiveMention(detectActiveMention(nextVal, cursor));
  }, [setDraft]);

  const handleInputCursorChange = useCallback((val: string, cursor: number) => {
    setActiveSlash(detectActiveSlash(val, cursor));
    setActiveMention(detectActiveMention(val, cursor));
  }, []);

  const handleSteerFirstPending = useCallback(() => {
    const firstPending = sessionRef.current?.pendingInputs?.[0];
    if (firstPending) {
      const targetSessionId = tab.sessionId;
      void aiSessionFlush(targetSessionId, firstPending.requestId).catch(reason => {
        if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
      });
    }
  }, [tab.sessionId]);

  const applyPromptSuggestion = useCallback((promptText: string) => {
    setDraft(promptText);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(promptText.length, promptText.length);
      }
    });
  }, [setDraft]);

  const shortProjectPath = useMemo(() => {
    const normalized = tab.projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = normalized.split('/').filter(Boolean);
    return parts.length >= 2 ? parts.slice(-2).join('/') : (normalized || tab.projectPath);
  }, [tab.projectPath]);

  const activeSubagentCount = useMemo(
    () => drawerSiblings.filter(item => item.status === 'running' || item.status === 'pending' || item.status === 'paused').length,
    [drawerSiblings],
  );

  const usageModelLabel = useMemo(() => {
    const modelName = session?.model || '服务端默认模型';
    return session?.providerName ? `${modelName} · ${session.providerName}` : modelName;
  }, [session?.model, session?.providerName]);

  const effectiveConfigOptions = useMemo(() => {
    if (session?.configOptions && session.configOptions.length > 0) {
      return session.configOptions;
    }
    if (activeProvider === 'codex') {
      return [{
        id: 'reasoning_effort',
        name: '思考等级',
        category: 'thought_level',
        currentValue: session?.reasoningEffort || 'default',
        options: [
          { value: 'default', name: '默认' },
          { value: 'none', name: '关闭' },
          { value: 'minimal', name: '极简' },
          { value: 'low', name: '低' },
          { value: 'medium', name: '中' },
          { value: 'high', name: '高' },
          { value: 'xhigh', name: '极高' },
          { value: 'max', name: '最高' },
          { value: 'ultra', name: '终极' },
        ],
      }];
    }
    if (activeProvider === 'claude') {
      return [{
        id: 'reasoning_effort',
        name: '思考等级',
        category: 'thought_level',
        currentValue: session?.reasoningEffort || 'default',
        options: [
          { value: 'default', name: '默认' },
          { value: 'low', name: '低' },
          { value: 'medium', name: '中' },
          { value: 'high', name: '高' },
          { value: 'xhigh', name: '极高' },
          { value: 'max', name: '最高' },
        ],
      }];
    }
    return session?.configOptions;
  }, [activeProvider, session?.configOptions, session?.reasoningEffort]);

  const usageEffortLabel = useMemo(() => {
    const opt = effectiveConfigOptions?.find(item =>
      item.category === 'thought_level'
      || item.id.toLowerCase().includes('effort')
      || item.id.toLowerCase().includes('reason'));
    if (opt) {
      return opt.options.find(choice => choice.value === opt.currentValue)?.name ?? opt.currentValue;
    }
    return session?.reasoningEffort || '跟随默认';
  }, [effectiveConfigOptions, session?.reasoningEffort]);

  // Wave 1-3: 静音开关、命令面板、语音听写、Plan 模式、压缩/清空、回溯、分叉、导出、file:line 跳转
  const [muted, setMuted] = useState(() => isSessionMuted(tab.sessionId));
  const [paletteOpen, setPaletteOpen] = useState(false);
  const prevStatusRef = useRef<string | undefined>(undefined);
  const prevApprovalCountRef = useRef<number>(0);

  useEffect(() => {
    setMuted(isSessionMuted(tab.sessionId));
  }, [tab.sessionId]);

  // 回合完成与待审批提示音（后台/非聚焦时触发）
  useEffect(() => {
    const status = session?.status;
    const approvalCount = session?.approvals?.length ?? 0;
    if (prevStatusRef.current === 'running' && status === 'idle') {
      playTurnCompleteSound(tab.sessionId);
    }
    if (prevApprovalCountRef.current === 0 && approvalCount > 0) {
      playApprovalSound(tab.sessionId);
    }
    prevStatusRef.current = status;
    prevApprovalCountRef.current = approvalCount;
  }, [session?.status, session?.approvals?.length, tab.sessionId]);

  const toggleMute = useCallback(() => {
    setMuted(toggleSessionMute(tab.sessionId));
  }, [tab.sessionId]);

  const pageRootRef = useRef<HTMLDivElement>(null);
  const [internalDragOver, setInternalDragOver] = useState(false);
  const [nativeDragOver, setNativeDragOver] = useState(false);
  const activeAgentTabKey = useAppStore(state => state.activeAgentTabKey);
  const isActiveNativeTabRef = useRef(false);
  isActiveNativeTabRef.current = activeAgentTabKey === tab.key;

  // 接收来自 Git Diff 视图的行内批注反馈，自动填入输入框并聚焦。
  const pendingDiffFeedback = useDiffReviewStore(state => state.pendingFeedback);
  const consumeDiffFeedback = useDiffReviewStore(state => state.consumeFeedback);
  useEffect(() => {
    if (!pendingDiffFeedback) return;
    const norm = (v: string) => v.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const matchesTarget = pendingDiffFeedback.targetSessionId
      ? pendingDiffFeedback.targetSessionId === tab.sessionId
      : (() => {
          const cur = norm(session?.worktree?.path || tab.projectPath);
          const repo = norm(pendingDiffFeedback.repoRoot);
          return cur === repo || cur.startsWith(`${repo}/`) || repo.startsWith(`${cur}/`);
        })();
    if (!matchesTarget) return;
    consumeDiffFeedback(pendingDiffFeedback.seq);
    const nextText = draft.trim()
      ? `${draft.trimEnd()}\n\n${pendingDiffFeedback.prompt}`
      : pendingDiffFeedback.prompt;
    setDraft(nextText);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, [pendingDiffFeedback, consumeDiffFeedback, tab.sessionId, tab.projectPath, session?.worktree?.path, draft, setDraft]);

  // 接收文件树内部拖拽（dragPaths）与系统资源管理器/桌面原生拖放（onDragDropEvent）。
  const addDroppedPaths = useCallback(async (paths: string[]) => {
    if (!paths || paths.length === 0) return;
    const baseDir = (session?.worktree?.path || tab.projectPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const baseLower = baseDir.toLowerCase();
    const imageExts = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif']);
    const mimeByExt: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      bmp: 'image/bmp',
      avif: 'image/avif',
    };
    const existingImages = useAppStore.getState().agentDraftImages[tab.key] ?? EMPTY_DRAFT_IMAGES;
    let remainingImageSlots = Math.max(0, MAX_DRAFT_IMAGES - existingImages.length);
    const nextFiles: DraftFileAttachment[] = [];
    const nextImages: AgentDraftImage[] = [];
    const dropErrors: string[] = [];
    for (const raw of paths) {
      const normalized = raw.trim().replace(/\\/g, '/');
      if (!normalized) continue;
      const baseName = normalized.slice(normalized.lastIndexOf('/') + 1) || normalized;
      const dot = baseName.lastIndexOf('.');
      const ext = dot > 0 ? baseName.slice(dot + 1).toLowerCase() : '';
      if (imageExts.has(ext)) {
        if (remainingImageSlots <= 0) {
          dropErrors.push(`单条消息最多附带 ${MAX_DRAFT_IMAGES} 张图片`);
          continue;
        }
        try {
          const b64 = await readFileBase64(raw);
          const estimatedBytes = Math.floor((b64.length * 3) / 4);
          if (estimatedBytes > MAX_DRAFT_IMAGE_BYTES) {
            dropErrors.push(`图片「${baseName}」超过 10MB 限制`);
            continue;
          }
          const mediaType = mimeByExt[ext] || 'image/png';
          const dataUrl = `data:${mediaType};base64,${b64}`;
          nextImages.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: baseName,
            mediaType,
            data: b64,
            dataUrl,
          });
          remainingImageSlots -= 1;
          continue;
        } catch {
          // 图片读取失败时退回按路径引用。
        }
      }
      let displayPath = normalized;
      if (baseDir && normalized.toLowerCase().startsWith(`${baseLower}/`)) {
        displayPath = normalized.slice(baseDir.length + 1);
      }
      nextFiles.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: baseName,
        path: displayPath,
      });
    }
    if (!isTabStillOpen()) return;
    if (nextImages.length > 0) {
      const latestImages = useAppStore.getState().agentDraftImages[tab.key] ?? EMPTY_DRAFT_IMAGES;
      setDraftImages([...latestImages, ...nextImages].slice(0, MAX_DRAFT_IMAGES));
    }
    if (dropErrors.length > 0) {
      setError(Array.from(new Set(dropErrors)).join('；'));
    }
    if (nextFiles.length > 0) {
      setAttachedFiles(prev => {
        const existing = new Set(prev.map(item => item.path));
        const deduped = nextFiles.filter(item => !existing.has(item.path));
        return deduped.length > 0 ? [...prev, ...deduped] : prev;
      });
    }
    inputRef.current?.focus();
  }, [session?.worktree?.path, setDraftImages, tab.key, tab.projectPath]);

  const addDroppedPathsRef = useRef(addDroppedPaths);
  addDroppedPathsRef.current = addDroppedPaths;

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void import('../../services/remoteWorkspace/nativeWebview')
      .then(({ getCurrentWebview }) => getCurrentWebview().onDragDropEvent((event) => {
        if (cancelled) return;
        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          if (isActiveNativeTabRef.current) setNativeDragOver(true);
        } else if (event.payload.type === 'drop') {
          setNativeDragOver(false);
          if (!isActiveNativeTabRef.current) return;
          const dropped = event.payload.paths;
          if (dropped && dropped.length > 0) {
            void addDroppedPathsRef.current(dropped);
          }
        } else {
          setNativeDragOver(false);
        }
      }))
      .then(fn => {
        if (cancelled) { fn(); return; }
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const hasDragPaths = useAppStore(state => state.dragPaths !== null);

  useEffect(() => {
    if (!hasDragPaths) {
      setInternalDragOver(false);
      return;
    }
    const el = pageRootRef.current;
    if (!el) return;
    const handleMouseMove = (event: MouseEvent) => {
      const paths = useAppStore.getState().dragPaths;
      if (!paths || !isActiveNativeTabRef.current) {
        setInternalDragOver(false);
        return;
      }
      const rect = el.getBoundingClientRect();
      const inside = event.clientX >= rect.left && event.clientX <= rect.right
        && event.clientY >= rect.top && event.clientY <= rect.bottom;
      setInternalDragOver(inside);
    };
    const handleMouseUp = (event: MouseEvent) => {
      const paths = useAppStore.getState().dragPaths;
      if (!paths || !isActiveNativeTabRef.current) return;
      const rect = el.getBoundingClientRect();
      const inside = event.clientX >= rect.left && event.clientX <= rect.right
        && event.clientY >= rect.top && event.clientY <= rect.bottom;
      setInternalDragOver(false);
      if (!inside) return;
      useAppStore.getState().setDragPaths(null);
      void addDroppedPathsRef.current(paths);
    };
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [hasDragPaths]);

  const changePermissionMode = useCallback(async (mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | null) => {
    if (!session) return;
    const targetSessionId = tab.sessionId;
    setError(null);
    try {
      const updated = await aiSessionSetPermissionMode(targetSessionId, mode);
      if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return;
      setSession(previous => adoptSessionSnapshot(previous, stripAnswered(updated)));
    } catch (reason) {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
    }
  }, [session, stripAnswered, tab.sessionId]);

  const handoffProvider = useCallback(async (
    targetAgent: 'claude' | 'codex' | 'antigravity',
    providerId: string,
    model: string,
  ) => {
    if (!session) return;
    const targetSessionId = tab.sessionId;
    setError(null);
    try {
      const updated = await aiSessionHandoff(targetSessionId, targetAgent, providerId, model);
      if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return;
      setSession(previous => adoptSessionSnapshot(previous, stripAnswered(updated)));
      useAppStore.getState().updateAgentTab(tab.key, {
        provider: updated.provider,
        model: updated.model ?? undefined,
      });
      useAppStore.getState().showToast(`已跨引擎交接至 ${updated.provider.toUpperCase()}`, 'success');
    } catch (reason) {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
      useAppStore.getState().showToast(`跨引擎交接失败：${String(reason)}`, 'error');
    }
  }, [session, stripAnswered, tab.key, tab.sessionId]);

  const handleHandoffToTerminal = useCallback(async () => {
    try {
      await handoffNativeSessionToTerminal(tab, session);
    } catch (reason) {
      setError(String(reason));
      useAppStore.getState().showToast(`切换至终端失败：${String(reason)}`, 'error');
    }
  }, [session, tab]);

  const togglePlanMode = useCallback(async () => {
    if (!session) return;
    const targetSessionId = tab.sessionId;
    try {
      const updated = await aiSessionSetPlanMode(targetSessionId, !session.planMode);
      if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return;
      setSession(previous => adoptSessionSnapshot(previous, stripAnswered(updated)));
    } catch (reason) {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
    }
  }, [session, stripAnswered, tab.sessionId]);

  const runSessionCommand = useCallback(async (cmd: 'compact' | 'clear') => {
    if (cmd === 'clear' && !window.confirm('清空底层模型上下文？（屏幕历史仍会保留，下一条消息将开启全新上下文）')) {
      return;
    }
    const targetSessionId = tab.sessionId;
    try {
      const updated = await aiSessionCommand(targetSessionId, cmd);
      if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return;
      setSession(previous => adoptSessionSnapshot(previous, stripAnswered(updated)));
    } catch (reason) {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
    }
  }, [stripAnswered, tab.sessionId]);

  const hasCrossEngineSwitch = useMemo(() => messages.some(message => Boolean(message.modelSwitch)), [messages]);

  const handleExportMarkdown = useCallback(() => {
    if (!session) return;
    downloadSessionMarkdown(session);
  }, [session]);

  const handleRewind = useCallback(async (message: AiMessage) => {
    if (busy) return;
    const confirmed = window.confirm('回溯到此轮之前？将裁剪本轮及后续消息，并将原提示词回填到输入框。');
    if (!confirmed) return;
    const revertFiles = window.confirm('是否同时尝试恢复该轮发送前的 Git 文件快照？（点“取消”仅回溯对话记录）');
    const targetSessionId = tab.sessionId;
    try {
      const updated = await aiSessionRewind(targetSessionId, message.id, revertFiles);
      if (!mountedRef.current || loadedSessionIdRef.current !== targetSessionId) return;
      setSession(previous => adoptSessionSnapshot(previous, stripAnswered(updated)));
      setEditingMessage(null);
      previousComposerRef.current = null;
      await restoreMessageToComposer(message);
    } catch (reason) {
      if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
    }
  }, [busy, restoreMessageToComposer, stripAnswered, tab.sessionId]);

  const handleFork = useCallback(async (message: AiMessage) => {
    try {
      const forked = await aiSessionFork(tab.sessionId, message.id);
      openExistingAgentSession(forked);
    } catch (reason) {
      setError(String(reason));
    }
  }, [tab.sessionId]);

  const handleOpenParentSession = useCallback(async (parentId: string) => {
    const store = useAppStore.getState();
    const existing = store.agentTabs.find(t => t.shape === 'native' && t.sessionId === parentId);
    if (existing) {
      store.setActiveAgentTab(existing.key);
      return;
    }
    try {
      const parent = await aiSessionGet(parentId);
      openExistingAgentSession(parent);
    } catch (reason) {
      setError(String(reason));
    }
  }, []);

  const [sessionGitChanges, setSessionGitChanges] = useState<{ repoRoot: string; branch: string; files: GitChangedFile[] } | null>(null);
  const [gitRefreshSeq, setGitRefreshSeq] = useState(0);
  const handleGitMutated = useCallback(() => { setGitRefreshSeq(n => n + 1); }, []);
  const effectiveWorkDir = session?.worktree?.path || tab.projectPath;
  // 仅统计当前最新任务轮次（最后一条用户消息之后）中工具实际修改的文件，
  // 避免直接展示整个 Git 仓库所有未提交改动（含历史脏文件或外部修改）。
  const currentTurnMessages = useMemo(() => {
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    return lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages;
  }, [messages]);

  const currentTurnChanges = useMemo(
    () => extractTurnChanges(currentTurnMessages, effectiveWorkDir, true),
    [currentTurnMessages, effectiveWorkDir],
  );

  // Antigravity (ACP) 工具消息不含结构化 Edit/Write JSON，或代理通过终端命令改文件时，
  // extractTurnChanges 会返回空数组；只要本轮存在工具调用活动，就回退查询 Git 变更列表。
  const currentTurnHasToolActivity = useMemo(
    () => currentTurnMessages.some(m => m.role === 'tool'),
    [currentTurnMessages],
  );

  useEffect(() => {
    if (busy) return;
    if (!effectiveWorkDir || (currentTurnChanges.length === 0 && !currentTurnHasToolActivity)) {
      setSessionGitChanges(null);
      return;
    }
    let cancelled = false;
    const normalizeKey = (raw: string) => {
      const clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      return /^[A-Za-z]:\//.test(clean) ? `${clean[0].toLowerCase()}${clean.slice(1)}` : clean;
    };
    const toRelPath = (raw: string, repoRoot: string) => {
      const resolved = resolveSessionFilePath(raw, effectiveWorkDir || repoRoot);
      const normRoot = normalizeKey(repoRoot).replace(/\/+$/, '');
      const normResolved = normalizeKey(resolved);
      if (normRoot && normResolved.startsWith(`${normRoot}/`)) {
        return resolved.slice(normRoot.length + 1);
      }
      return resolved.replace(/^\/+/, '');
    };
    const toExtension = (filePath: string) => {
      const clean = filePath.replace(/\\/g, '/');
      const name = clean.slice(clean.lastIndexOf('/') + 1);
      const dot = name.lastIndexOf('.');
      return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
    };
    const synthesizeFile = (filePath: string, additions: number, deletions: number): GitChangedFile => ({
      path: filePath,
      extension: toExtension(filePath),
      status: 'M',
      additions,
      deletions,
      staged: false,
      untracked: false,
    });
    void (async () => {
      try {
        const status = await loadGitRepositoryStatus(effectiveWorkDir, { force: true });
        if (cancelled) return;
        const repoRoot = status?.repoRoot || effectiveWorkDir;
        const branch = status?.branch || 'HEAD';
        let gitByKey = new Map<string, GitChangedFile>();
        if (status?.repoRoot) {
          try {
            const gitFiles = await gitGetChangedFiles(status.repoRoot);
            if (cancelled) return;
            gitByKey = new Map(gitFiles.map(file => [normalizeKey(file.path), file]));
          } catch {
            // Git 列表拉取失败时退回使用本轮工具记录的变更统计
          }
        }
        let matched: GitChangedFile[];
        if (currentTurnChanges.length > 0) {
          const seen = new Set<string>();
          matched = [];
          for (const change of currentTurnChanges) {
            const relPath = toRelPath(change.filePath, repoRoot);
            const key = normalizeKey(relPath);
            if (!relPath || seen.has(key)) continue;
            seen.add(key);
            const gitMatch = gitByKey.get(key);
            matched.push(gitMatch ?? synthesizeFile(relPath, change.added, change.removed));
          }
        } else {
          // 工具消息无结构化 diff（如 Antigravity ACP 或 Shell 命令改文件）：展示 Git 变更作为兜底。
          matched = Array.from(gitByKey.values());
        }
        if (!cancelled) {
          setSessionGitChanges(matched.length > 0 ? { repoRoot, branch, files: matched } : null);
        }
      } catch {
        if (!cancelled) {
          const fallbackFiles = currentTurnChanges.map(change => {
            const relPath = toRelPath(change.filePath, effectiveWorkDir);
            return synthesizeFile(relPath, change.added, change.removed);
          }).filter(item => item.path.length > 0);
          setSessionGitChanges(fallbackFiles.length > 0 ? { repoRoot: effectiveWorkDir, branch: 'HEAD', files: fallbackFiles } : null);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [busy, effectiveWorkDir, currentTurnChanges, currentTurnHasToolActivity, gitRefreshSeq]);

  const handleOpenFileLink = useCallback((relPath: string, line?: number) => {
    const bases = [effectiveWorkDir, tab.projectPath].filter(Boolean);
    void resolveChatFileTarget(relPath, bases).then(target => {
      if (!target) {
        useAppStore.getState().showToast(`未找到该文件，无法打开：${relPath}`, 'error');
        return;
      }
      const fullPath = target.path;
      if (target.isDir) {
        void openPath(fullPath).catch(reason => setError(`打开文件夹失败：${String(reason)}`));
        return;
      }
      // 文本类文件交给内置文本编辑器；图片 / PDF 等二进制预览文件保持内置预览。
      if (!isBinaryFile(fullPath)) {
        useAppStore.getState().openEditorSession(fullPath);
        return;
      }
      if (!line && isPreviewableFilePath(fullPath)) {
        setPreviewTarget({
          kind: 'file',
          path: fullPath,
          rootDir: effectiveWorkDir || tab.projectPath,
        });
        return;
      }
      void openPath(fullPath).catch(reason => setError(`打开文件失败：${String(reason)}`));
    });
  }, [effectiveWorkDir, tab.projectPath]);

  const handleOpenGitDiff = useCallback((filePath: string) => {
    if (isBinaryFile(filePath)) {
      const baseDir = sessionGitChanges?.repoRoot || effectiveWorkDir || tab.projectPath;
      const fullPath = resolveSessionFilePath(filePath, baseDir);
      if (fullPath && !fullPath.includes('..')) {
        void openPath(fullPath).catch(reason => setError(`打开文件失败：${String(reason)}`));
      }
      return;
    }
    const openForRepo = (repoRoot: string, branch: string) => {
      const normRoot = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
      const normFile = filePath.replace(/\\/g, '/');
      let rel = normFile;
      if (normFile.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
        rel = normFile.slice(normRoot.length + 1);
      } else {
        rel = normFile.replace(/^\.\//, '');
      }
      useAppStore.getState().openGitChangesTab({
        repoRoot,
        branch: branch || 'HEAD',
        initialFilePath: rel,
        selectSeq: Date.now(),
      });
    };
    if (sessionGitChanges?.repoRoot) {
      openForRepo(sessionGitChanges.repoRoot, sessionGitChanges.branch);
      return;
    }
    if (!effectiveWorkDir) return;
    void loadGitRepositoryStatus(effectiveWorkDir, { force: true })
      .then(status => {
        if (status?.repoRoot) {
          openForRepo(status.repoRoot, status.branch || 'HEAD');
        } else {
          handleOpenFileLink(filePath);
        }
      })
      .catch(() => { handleOpenFileLink(filePath); });
  }, [effectiveWorkDir, handleOpenFileLink, sessionGitChanges, tab.projectPath]);

  const handlePreviewFile = useCallback((rawPath: string) => {
    const bases = [effectiveWorkDir, tab.projectPath].filter(Boolean);
    void resolveChatFileTarget(rawPath, bases).then(target => {
      if (!target || target.isDir) {
        useAppStore.getState().showToast(`未找到可预览的文件：${rawPath}`, 'error');
        return;
      }
      setPreviewTarget({
        kind: 'file',
        path: target.path,
        rootDir: effectiveWorkDir || tab.projectPath,
      });
    });
  }, [effectiveWorkDir, tab.projectPath]);

  const handlePreviewCode = useCallback((format: 'html' | 'svg', code: string) => {
    setPreviewTarget({
      kind: 'inline',
      format,
      code,
      title: format === 'svg' ? 'SVG 实时预览' : 'HTML 实时预览',
    });
  }, []);

  const handlePreviewPort = useCallback((port: number, path = '/') => {
    setPreviewTarget({
      kind: 'port',
      port,
      path,
      title: `远程端口 :${port}`,
    });
  }, []);


  // 全局 Ctrl+K / F1 打开命令面板
  useEffect(() => {
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isActiveNativeTabRef.current) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen(v => !v);
      } else if (event.key === 'F1') {
        event.preventDefault();
        setPaletteOpen(v => !v);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, []);

  const paletteActions = useMemo<PaletteAction[]>(() => {
    const store = useAppStore.getState();
    const sessionSwitches: PaletteAction[] = store.agentTabs
      .filter((t): t is NativeAgentTab => t.shape === 'native' && t.sessionId !== tab.sessionId)
      .map(t => ({
        id: `switch-${t.sessionId}`,
        category: '切换会话',
        label: t.title,
        description: `${t.provider} · ${t.projectPath}`,
        onSelect: () => store.setActiveAgentTab(t.key),
      }));
    return [
      {
        id: 'toggle-plan',
        category: '模式',
        label: session?.planMode ? '关闭 Plan 规划模式' : '开启 Plan 规划模式（只读）',
        description: '规划先行，不直接修改文件',
        onSelect: () => { void togglePlanMode(); },
      },
      {
        id: 'cmd-compact',
        category: '上下文',
        label: '压缩上下文 (/compact)',
        description: '总结历史以释放上下文窗口',
        disabled: busy,
        onSelect: () => { void runSessionCommand('compact'); },
      },
      {
        id: 'cmd-clear',
        category: '上下文',
        label: '清空底层上下文',
        description: '重置模型线程，保留屏幕记录',
        disabled: busy,
        onSelect: () => { void runSessionCommand('clear'); },
      },
      {
        id: 'export-md',
        category: '导出',
        label: '导出会话为 Markdown (.md)',
        description: '导出干净对话记录（自动过滤嘈杂工具载荷）',
        disabled: !session,
        onSelect: handleExportMarkdown,
      },
      {
        id: 'toggle-mute',
        category: '通知',
        label: muted ? '开启本会话提示音' : '静音本会话提示音',
        description: '控制完成与待审批声音提醒',
        onSelect: toggleMute,
      },
      {
        id: 'mention-file',
        category: '文件',
        label: '引用项目文件 (@)',
        description: '搜索工作区文件并插入 @ 路径',
        onSelect: triggerAtMention,
      },
      ...sessionSwitches,
    ];
  }, [busy, handleExportMarkdown, muted, paletteOpen, runSessionCommand, session, tab.sessionId, toggleMute, togglePlanMode, triggerAtMention]);

  return (
    <div
      ref={pageRootRef}
      className="agent-chat-page native"
      data-content-width={chatWidth}
      data-native-font-size={chatFontSize}
      data-has-rail={messageQuickJump && outlineNodes.length > 0 ? 'true' : 'false'}
      style={{ '--agent-content-width-pct': `${chatWidth}%`, '--native-chat-font-size': `${chatFontSize}px` } as CSSProperties}
    >
      <header className="agent-chat-header">
        <div className="agent-chat-heading">
          <AgentIcon provider={activeProvider} className="agent-chat-icon" />
          <div className="agent-chat-title" title={session?.title ?? tab.title}>
            {session?.title ?? tab.title}
          </div>
          <span className={`agent-status-badge ${session?.status ?? 'idle'}`}>
            {STATUS_LABEL[session?.status ?? 'idle'] ?? session?.status}
          </span>
          {session?.worktree && (
            <span className="agent-worktree-badge" title={`Worktree 路径：${session.worktree.path}`}>
              <GitBranch aria-hidden="true" />
              <span>{session.worktree.branch}</span>
            </span>
          )}
          <QuotaBadge usage={session?.usage} compactions={session?.compactions} />
          {tab.projectPath && (
            <span className="agent-chat-meta agent-chat-path" title={tab.projectPath}>
              {shortProjectPath}
            </span>
          )}
        </div>
        <div className="agent-chat-header-actions">
          {drawerSiblings.length > 0 && (
            <button
              type="button"
              className={`agent-header-icon-btn${selected ? ' active' : ''}`}
              onClick={toggleSubagentSheet}
              title={selected ? '收起子代理面板' : `查看子代理（${drawerSiblings.length} 个）`}
              aria-label="切换子代理面板"
              aria-pressed={Boolean(selected)}
            >
              <Bot aria-hidden="true" />
              <span className="agent-header-count">
                {activeSubagentCount > 0 ? `${activeSubagentCount}/${drawerSiblings.length}` : drawerSiblings.length}
              </span>
            </button>
          )}
          <button
            type="button"
            className={`agent-header-icon-btn${previewTarget?.kind === 'port' ? ' active' : ''}`}
            onClick={() => setPreviewTarget(cur => (cur?.kind === 'port' ? null : { kind: 'port', port: 5173, path: '/', title: '远程端口 :5173' }))}
            title="内置预览远程本地端口（如 5173 / 3000 / 8000）"
            aria-label="远程端口预览"
            aria-pressed={previewTarget?.kind === 'port'}
          >
            <Globe aria-hidden="true" />
          </button>
          <div className="agent-width-control">
            <button
              ref={widthBtnRef}
              type="button"
              className={`agent-header-icon-btn${widthPopoverOpen ? ' active' : ''}`}
              onClick={() => setWidthPopoverOpen(v => !v)}
              title={`对话内容宽度：${chatWidth}%（点击拖动调整 50%–100%）`}
              aria-label={`调整对话内容宽度，当前 ${chatWidth}%`}
              aria-expanded={widthPopoverOpen}
            >
              <MoveHorizontal aria-hidden="true" />
              <span className="agent-header-count">{chatWidth}%</span>
            </button>
            {widthPopoverOpen && (
              <div ref={widthPopoverRef} className="agent-width-popover" role="dialog" aria-label="调整会话内容宽度">
                <div className="agent-width-popover-head">
                  <span>内容宽度</span>
                  <span className="agent-width-popover-val">{chatWidth}%</span>
                </div>
                <input
                  type="range"
                  className="agent-width-slider"
                  min={AGENT_CHAT_WIDTH_MIN}
                  max={AGENT_CHAT_WIDTH_MAX}
                  step={1}
                  value={chatWidth}
                  aria-label="会话内容宽度百分比"
                  onChange={e => updateChatWidth(Number(e.target.value))}
                />
                <div className="agent-width-presets">
                  {AGENT_CHAT_WIDTH_PRESETS.map(val => (
                    <button
                      key={val}
                      type="button"
                      className={`agent-width-preset${chatWidth === val ? ' active' : ''}`}
                      onClick={() => updateChatWidth(val)}
                    >
                      {val}%
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <div className="agent-width-control">
            <button
              ref={fontBtnRef}
              type="button"
              className={`agent-header-icon-btn${fontPopoverOpen ? ' active' : ''}`}
              onClick={() => setFontPopoverOpen(v => !v)}
              title={`会话字号：${chatFontSize}px（点击调整 11–24px）`}
              aria-label={`调整会话字号，当前 ${chatFontSize}px`}
              aria-expanded={fontPopoverOpen}
            >
              <Type aria-hidden="true" />
              <span className="agent-header-count">{chatFontSize}px</span>
            </button>
            {fontPopoverOpen && (
              <div ref={fontPopoverRef} className="agent-width-popover" role="dialog" aria-label="调整会话字号">
                <div className="agent-width-popover-head">
                  <span>会话字号</span>
                  <span className="agent-width-popover-val">{chatFontSize}px</span>
                </div>
                <input
                  type="range"
                  className="agent-width-slider"
                  min={NATIVE_CHAT_FONT_SIZE_MIN}
                  max={NATIVE_CHAT_FONT_SIZE_MAX}
                  step={1}
                  value={chatFontSize}
                  aria-label="会话字号像素值"
                  onChange={e => updateChatFontSize(Number(e.target.value))}
                />
                <div className="agent-width-presets">
                  {NATIVE_CHAT_FONT_SIZE_PRESETS.map(val => (
                    <button
                      key={val}
                      type="button"
                      className={`agent-width-preset${chatFontSize === val ? ' active' : ''}`}
                      onClick={() => updateChatFontSize(val)}
                    >
                      {val}px
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <button
            type="button"
            className={`agent-header-icon-btn${messageAlignment === 'left' ? ' active' : ''}`}
            onClick={toggleMessageAlignment}
            title={messageAlignment === 'left' ? '当前为左对齐文档流，点击切换为右对齐卡片' : '当前为右对齐卡片，点击切换为左对齐文档流'}
            aria-label="切换用户消息对齐方式"
            aria-pressed={messageAlignment === 'left'}
          >
            {messageAlignment === 'left' ? <AlignLeft aria-hidden="true" /> : <AlignRight aria-hidden="true" />}
          </button>
        </div>
        <div className="agent-header-actions" role="toolbar" aria-label="会话快捷操作">
          <button
            type="button"
            className="agent-btn small"
            disabled={!session}
            title="在原始 CLI 终端中继续此会话（--resume 无损接管）"
            onClick={() => { void handleHandoffToTerminal(); }}
          >
            <TerminalSquare aria-hidden="true" />转终端
          </button>
          <button
            type="button"
            className={`agent-btn small${session?.planMode ? ' active-plan' : ''}`}
            disabled={!session}
            title={session?.planMode ? '已开启 Plan 只读规划模式（点击关闭）' : '开启 Plan 只读规划模式'}
            onClick={() => { void togglePlanMode(); }}
          >
            <Compass aria-hidden="true" />Plan
          </button>
          <button
            type="button"
            className="agent-btn small"
            disabled={busy || !session}
            title="一键压缩上下文 (/compact)"
            onClick={() => { void runSessionCommand('compact'); }}
          >
            <Minimize2 aria-hidden="true" />压缩
          </button>
          <button
            type="button"
            className="agent-btn small"
            disabled={busy || !session}
            title="清空底层模型上下文"
            onClick={() => { void runSessionCommand('clear'); }}
          >
            <Eraser aria-hidden="true" />清空
          </button>
          <button
            type="button"
            className="agent-btn small"
            disabled={!session}
            title="导出为 Markdown (.md)"
            onClick={handleExportMarkdown}
          >
            <Download aria-hidden="true" />导出
          </button>
          <button
            type="button"
            className="agent-btn small"
            title={muted ? '本会话已静音（点击恢复提示音）' : '静音本会话提示音'}
            aria-label={muted ? '恢复提示音' : '静音提示音'}
            onClick={toggleMute}
          >
            {muted ? <BellOff aria-hidden="true" /> : <Bell aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="agent-btn small"
            title="打开命令面板 (Ctrl+K / F1)"
            aria-label="打开命令面板"
            onClick={() => setPaletteOpen(true)}
          >
            <Command aria-hidden="true" />
          </button>
        </div>
      </header>

      <MissionHud
        provider={session?.provider ?? tab.provider}
        model={session?.model}
        sessionStatus={session?.status ?? 'idle'}
        agents={session?.agents ?? EMPTY_AGENTS}
        todos={session?.todos ?? EMPTY_TODOS}
        hasCrossEngineSwitch={hasCrossEngineSwitch}
        selectedTaskId={selected?.agent.taskId ?? null}
        onOpenAgent={switchDrawerAgent}
        sessionId={tab.sessionId}
        orchestrationSummary={session?.orchestration ?? null}
        focusTaskId={orchestrationFocus?.taskId ?? null}
        focusAttemptId={orchestrationFocus?.attemptId ?? null}
        focusGateId={orchestrationFocus?.gateId ?? null}
        focusDeliveryId={orchestrationFocus?.deliveryId ?? null}
      />

      <div className="agent-chat-body">
        <AgentMessageList
          ref={listRef}
          sessionId={tab.sessionId}
          provider={activeProvider}
          blocks={blocks}
          approvals={EMPTY_APPROVALS}
          sessionError={session?.error ?? null}
          localError={error}
          busy={busy}
          busyText={busyText}
          thinkingSince={thinkingSince}
          thinking={session?.thinking ?? null}
          projectPath={tab.projectPath}
          workDir={effectiveWorkDir}
          slashCatalog={slashCatalog}
          agents={session?.agents ?? EMPTY_AGENTS}
          selectedToolUseId={selected?.agent.toolUseId ?? null}
          subagentStats={subagentStats}
          subagentToolsById={subagentToolsById}
          stickRef={stickToBottom}
          messageAlignment={messageAlignment}
          onAnswer={answer}
          onActiveUserChange={setActiveNodeId}
          onAtBottomChange={setAtBottom}
          onOpenTask={openAgentByToolUseId}
          onReply={handleReply}
          onEdit={handleEditMessageStable}
          onPickSuggestion={applyPromptSuggestion}
          onRewind={handleRewind}
          onFork={handleFork}
          onOpenFileLink={handleOpenFileLink}
          onPreviewFile={handlePreviewFile}
          onPreviewCode={handlePreviewCode}
          onPreviewPort={handlePreviewPort}
          forkedFrom={session?.forkedFrom}
          onOpenParentSession={handleOpenParentSession}
          sessionChangedFiles={sessionGitChanges}
          onOpenGitDiff={handleOpenGitDiff}
          onGitMutated={handleGitMutated}
          sessionTitle={session?.title ?? tab.title}
          lastTurnUsage={session?.usage?.lastTurn}
        />
        {messageQuickJump && (
          <ChatNodeRail
            nodes={outlineNodes}
            activeId={activeNodeId}
            onJump={jumpToNode}
          />
        )}
        {previewTarget && (
          <ArtifactPreviewPanel
            mode={previewTarget.kind === 'file' && ['image', 'svg'].includes(detectPreviewFileKind(previewTarget.path) ?? '') ? 'modal' : 'drawer'}
            target={previewTarget}
            onClose={() => setPreviewTarget(null)}
            onChangeTarget={setPreviewTarget}
          />
        )}
      </div>

      <ChatComposer
        sessionId={tab.sessionId}
        provider={session?.provider ?? tab.provider}
        sessionReady={session != null}
        providerId={session?.providerId}
        providerName={session?.providerName}
        model={session?.model}
        configOptions={effectiveConfigOptions}
        probingModels={probingModels}
        onProbeModels={activeProvider === 'antigravity' ? (force?: boolean) => { void probeConfigOptions(Boolean(force)); } : undefined}
        onSetConfigOption={(configId, value) => { void setConfigOption(configId, value); }}
        onSwitchModel={(providerId, model) => { void switchModel(providerId, model); }}
        onHandoffProvider={(targetAgent, providerId, model) => { void handoffProvider(targetAgent, providerId, model); }}
        planMode={Boolean(session?.planMode)}
        onTogglePlanMode={() => { void togglePlanMode(); }}
        permissionMode={session?.permissionMode ?? null}
        onChangePermissionMode={(mode) => { void changePermissionMode(mode); }}
        promptSuggestion={session?.promptSuggestion ?? null}
        dragOver={internalDragOver || nativeDragOver}
        todos={session?.todos ?? EMPTY_TODOS}
        pending={pending}
        queuePaused={Boolean(session?.queuePaused)}
        onResumeQueue={() => {
          const targetSessionId = tab.sessionId;
          void aiSessionFlush(targetSessionId).catch(reason => {
            if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
          });
        }}
        onFlushAll={flushAll}
        onEditPending={editPending}
        onFlushPending={requestId => {
          const targetSessionId = tab.sessionId;
          return aiSessionFlush(targetSessionId, requestId).catch(reason => {
            if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
          });
        }}
        onDeletePending={requestId => {
          const targetSessionId = tab.sessionId;
          return aiSessionPendingDelete(targetSessionId, requestId)
            .then(snapshot => {
              if (mountedRef.current && loadedSessionIdRef.current === targetSessionId && snapshot && snapshot.id === targetSessionId) {
                setSession(previous => adoptSessionSnapshot(previous, stripAnswered(snapshot)));
              }
            })
            .catch(reason => {
              if (mountedRef.current && loadedSessionIdRef.current === targetSessionId) setError(String(reason));
            });
        }}
        replyTo={replyTo}
        onJumpToReply={jumpToNode}
        onClearReply={() => setReplyTo(null)}
        editingMessage={editingMessage}
        onJumpToEditing={jumpToNode}
        onCancelEdit={cancelEditMessage}
        agentSelections={agentSelections}
        agentCatalog={mentionCatalog}
        onLoadAgentCatalog={() => { void aiCatalog().then(catalog => { mentionCatalogCache = catalog; setMentionCatalog(catalog); }).catch(reason => setError(String(reason))); }}
        onAgentSelectionChange={(selection, mode, mention) => {
          const previousModel = mention?.model ?? '';
          setDraft(replaceAgentSelection(draft, selection, mode, mention?.start));
          setAgentSelections([
            ...agentSelections.filter(s => !(
              (mention ? s.agent === mention.agent && (s.model ?? '') === previousModel : s.agent === selection.agent)
              || (s.agent === selection.agent && (s.model ?? '') === (selection.model ?? ''))
            )),
            selection,
          ]);
          setTextMentionOnly(false); setForceInlineMention(mode === 'delegate');
        }}
        slashCatalog={slashCatalog}
        slashItems={slashItems}
        slashIndex={slashIndex}
        onPickSlash={pickSlash}
        activeMention={activeMention}
        mentionItems={mentionCandidates}
        mentionLoading={mentionLoading}
        mentionIndex={mentionIndex}
        onPickMention={pickMention}
        draftAgentMode={draftAgentMode}
        onDismissHandoffMention={dismissHandoffMention}
        onConvertHandoffToInline={convertHandoffToInline}
        attachedFiles={attachedFiles}
        onRemoveAttachedFile={removeAttachedFile}
        draftImages={draftImages}
        onRemoveDraftImage={removeDraftImage}
        onAddAttachments={files => { void addAttachments(files); }}
        draft={draft}
        onDraftChange={handleDraftChange}
        onInputCursorChange={handleInputCursorChange}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onTriggerAtMention={triggerAtMention}
        dispatchTemplates={dispatchTemplates}
        onPickDispatchTemplate={pickDispatchTemplate}
        onSaveDispatchTemplate={saveDispatchTemplate}
        onSend={steer => { void send(steer); }}
        onSteerFirstPending={handleSteerFirstPending}
        onStop={stop}
        running={running}
        busy={busy}
        sending={sending}
        contextUsage={session?.usage?.context}
        onOpenUsage={() => setUsageOpen(true)}
        atBottom={atBottom}
        onScrollToBottom={scrollToBottom}
        approvalsSlot={(session?.approvals?.length ?? 0) > 0 ? (
          <div className="agent-docked-approvals" role="region" aria-label="待处理的确认请求">
            {(session?.approvals ?? EMPTY_APPROVALS).map((approval, index) => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                onAnswer={answer}
                keyboardActive={index === 0}
              />
            ))}
          </div>
        ) : null}
        inputRef={inputRef}
        fileInputRef={fileInputRef}
      />

      {selected && drawerAgent && (
        <AgentDrawer
          agent={drawerAgent}
          subagentKey={drawerKey}
          messages={messages}
          projectPath={tab.projectPath}
          onClose={closeDrawer}
          siblings={drawerSiblings}
          onSwitchAgent={switchDrawerAgent}
          parentNeedsApproval={parentNeedsApproval}
          onJumpToApproval={jumpToApproval}
        />
      )}

      {usageOpen && (
        <UsagePanel
          usage={session?.usage}
          modelLabel={usageModelLabel}
          effortLabel={usageEffortLabel}
          running={running}
          onClose={() => setUsageOpen(false)}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        actions={paletteActions}
        onClose={() => setPaletteOpen(false)}
      />
    </div>
  );
}
