import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, AtSign, CircleStop, FileText, Layers, Paperclip, Play, Reply, Send, X } from 'lucide-react';
import { AgentIcon } from './AgentIcon';
import { ChatNodeRail, type ChatNode } from './ChatNodeRail';
import { ModelSwitcher } from './ModelSwitcher';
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
  searchWorkspaceFiles,
  listenTauri,
  type WorkspaceFileMatch,
  type AiAgent,
  type AiMessage,
  type AiSession,
  type AiSessionUpdateFrame,
  type AnswerAiApproval,
  type SlashCatalog,
} from '../../services/tauri';
import { useAppStore, type AgentDraftImage, type NativeAgentTab } from '../../stores/appStore';
import { AgentMessageList, type AgentMessageListHandle, type ChatBlock } from './AgentMessageList';
import { TodoCard } from './TodoCard';
import { AgentChips } from './AgentChips';
import { AgentDrawer } from './AgentDrawer';
import { PendingItem } from './PendingItem';
import { filterSlashCommands, SlashCompletions } from './SlashCompletions';
import { detectActiveMention, MentionCompletions, type ActiveMention } from './MentionCompletions';
import { getAppSettings } from '../../utils/settings';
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

/** 增量帧合并：流式期间的帧几乎只更新/追加尾部消息，先在尾部小窗口内定位，
 * 命中不到再退回全量索引 Map，避免每帧 O(n) 重建 Map（审查 V-17）。 */
const MERGE_TAIL_SCAN = 8;
function mergeSession(previous: AiSession | null, frame: AiSessionUpdateFrame): AiSession {
  if (!previous || frame.session.revision >= previous.revision) {
    if (!previous) return { ...frame.session, messages: [...frame.messages] };
    const messages = previous.messages.slice();
    let indexMap: Map<string, number> | null = null;
    for (const message of frame.messages) {
      let at: number | undefined;
      for (let k = 1; k <= MERGE_TAIL_SCAN; k++) {
        const position = messages.length - k;
        if (position >= 0 && messages[position].id === message.id) { at = position; break; }
      }
      if (at == null) {
        indexMap ??= new Map(messages.map((item, position) => [item.id, position]));
        at = indexMap.get(message.id);
      }
      if (at != null) messages[at] = message;
      else {
        indexMap?.set(message.id, messages.length);
        messages.push(message);
      }
    }
    return { ...frame.session, messages };
  }
  return previous;
}

/**
 * 斜杠命令清单缓存：新会话要等第一次发送启动 CLI 后才有 system/init，
 * 这段时间先借用同一客户端最近一次拿到的清单，避免输入 / 没有补全。
 * 清单含项目级 skill（`.claude/skills`），因此缓存必须按项目隔离：
 * 只按 provider 存会让 B 项目的新会话拿到 A 项目的清单，看起来像没加载项目级 skill。
 */
const SLASH_CATALOG_CACHE_KEY = 'agent-slash-catalog-v2';

const slashCatalogCacheKey = (provider: string, projectPath: string) => `${provider}\u0000${projectPath}`;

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

/** 由 Task 的 tool_use_id 找子代理分组键：消息的 subagentKey 是 `{turn}:{parent}`，
 * 后缀即 tool_use_id（与后端 `format!("{turn}:{parent}")` 同源）。 */
function subagentKeyFor(messages: { subagentKey?: string }[], toolUseId: string): string | null {
  const match = messages.find(message => message.subagentKey?.endsWith(`:${toolUseId}`));
  return match?.subagentKey ?? null;
}

/** 输入框上方待发送的图片：dataUrl 用于即时预览，data 是交给服务端的 base64。 */
const MAX_DRAFT_IMAGES = 8;
const MAX_DRAFT_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DRAFT_FILE_BYTES = 256 * 1024;

interface DraftFileAttachment {
  id: string;
  name: string;
  /** 项目相对路径或文件名（@引用形式） */
  path: string;
  /** 非工作区文本/代码文件时内联其正文内容 */
  inlineText?: string;
}

function normalizeRelativePath(filePath: string, projectPath: string): string {
  const normFile = filePath.replace(/\\/g, '/');
  const normProj = projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normProj && normFile.toLowerCase().startsWith(`${normProj.toLowerCase()}/`)) {
    return normFile.slice(normProj.length + 1);
  }
  return normFile;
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
/** 无图片时复用同一空数组，避免每次取 store 都生成新引用触发重渲染。 */
const EMPTY_DRAFT_IMAGES: AgentDraftImage[] = [];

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
  const [sending, setSending] = useState(false);
  const [replyTo, setReplyTo] = useState<{ id: string; preview: string } | null>(null);
  const [attachedFiles, setAttachedFiles] = useState<DraftFileAttachment[]>([]);
  const [activeMention, setActiveMention] = useState<ActiveMention | null>(null);
  const [mentionItems, setMentionItems] = useState<WorkspaceFileMatch[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [probingModels, setProbingModels] = useState(false);
  const probedSessionRef = useRef<string | null>(null);
  const historyIndexRef = useRef<number>(-1);
  const loadedSessionIdRef = useRef<string | null>(null);
  // 待发送图片与文本草稿同存 store：切换标签导致本页重挂载时不丢图。
  const draftImages = useAppStore(state => state.agentDraftImages[tab.key] ?? EMPTY_DRAFT_IMAGES);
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
  const [messageQuickJump, setMessageQuickJump] = useState(() => getAppSettings().messageQuickJump);
  useEffect(() => {
    const sync = () => setMessageQuickJump(getAppSettings().messageQuickJump);
    window.addEventListener('app-settings-changed', sync);
    return () => window.removeEventListener('app-settings-changed', sync);
  }, []);
  // 子代理抽屉：记录选中的 (agent, subagentKey)。抽屉只读 messages，不影响主列表虚拟化。
  const [selected, setSelected] = useState<{ agent: AiAgent; key: string | null } | null>(null);
  // 关闭抽屉后把焦点还给触发它的 chip（按 taskId 找回；chip 可能已被淘汰，找不到就算了）。
  const restoreFocus = useRef<string | null>(null);
  // 回调里需要读到最新的消息与选中项，但又不能因此重新绑定回调。
  const messagesRef = useRef<AiMessage[]>([]);
  const selectedRef = useRef<typeof selected>(null);
  const sessionRef = useRef<AiSession | null>(null);
  const lastEventAtRef = useRef(0);

  useEffect(() => {
    let disposed = false;
    // 同会话重连时保留当前已渲染消息，避免闪烁或白屏；切换会话时才清空。
    if (loadedSessionIdRef.current !== tab.sessionId) {
      loadedSessionIdRef.current = tab.sessionId;
      answeredApprovalsRef.current.clear();
      previousStatus.current = null;
      setSession(null);
      setReplyTo(null);
      setAttachedFiles([]);
      setActiveMention(null);
      setMentionItems([]);
      historyIndexRef.current = -1;
    }
    setError(null);
    lastEventAtRef.current = 0;
    aiSessionGet(tab.sessionId)
      .then(value => {
        if (disposed) return;
        setSession(previous => (
          previous && previous.id === value.id && previous.revision > value.revision
            ? previous
            : stripAnswered(value)
        ));
      })
      .catch(reason => { if (!disposed) setError(String(reason)); });
    const unlisten = listenTauri<AiSessionUpdateFrame>(AI_SESSION_UPDATE_EVENT, frame => {
      if (disposed || frame.session.id !== tab.sessionId) return;
      lastEventAtRef.current = Date.now();
      setSession(previous => stripAnswered(mergeSession(previous, frame)));
    });
    // 其他客户端删除会话时同步关闭标签。
    const unlistenRemoved = listenTauri<string>(AI_SESSION_REMOVED_EVENT, id => {
      if (id === tab.sessionId) closeAgentTab(tab.key);
    });
    return () => {
      disposed = true;
      void unlisten.then(off => off());
      void unlistenRemoved.then(off => off());
    };
  }, [tab.sessionId, tab.key, closeAgentTab]);

  // 标题与状态回写标签栏，标签始终反映会话当前状态。
  useEffect(() => {
    if (!session) return;
    updateAgentTab(tab.key, { title: session.title, status: session.status, model: session.model });
  }, [session?.title, session?.status, session?.model, tab.key, updateAgentTab]);

  // 回合结束后重新拉取全量快照：/clear、/compact、/model 等命令不产生正文，
  // 只靠增量帧会让本地消息或模型显示滞后。
  useEffect(() => {
    if (!session) return;
    const previous = previousStatus.current;
    previousStatus.current = session.status;
    if (previous && previous !== 'idle' && session.status === 'idle') {
      let cancelled = false;
      aiSessionGet(tab.sessionId).then(fresh => { if (!cancelled) setSession(stripAnswered(fresh)); }).catch(() => {});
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

  const messages = session?.messages ?? [];
  const messageCount = messages.length;
  const running = session != null && ['running', 'approval', 'background', 'stopping'].includes(session.status);

  // 新会话的 CLI 还没启动时没有 system/init：先用本项目缓存或最近一次同项目会话的清单补全。
  const [fallbackCatalog, setFallbackCatalog] = useState<SlashCatalog | null>(
    () => readCachedCatalog(tab.provider, tab.projectPath),
  );
  const cachedCatalogJson = useRef<string | null>(null);
  useEffect(() => {
    const own = session?.slashCatalog;
    if (own) {
      const json = JSON.stringify(own);
      if (json !== cachedCatalogJson.current) {
        cachedCatalogJson.current = json;
        writeCachedCatalog(tab.provider, tab.projectPath, own);
      }
      setFallbackCatalog(previous => (previous === own ? previous : own));
      return;
    }
    if (fallbackCatalog) return;
    let disposed = false;
    aiSessionList()
      .then(list => {
        if (disposed) return;
        const catalogs = list.filter(item => item.provider === tab.provider && item.slashCatalog);
        // 优先同项目：项目级 skill 随 cwd 变化，跨项目借用会显示错误的清单。
        const recent = catalogs.find(item => item.projectPath === tab.projectPath)
          ?? catalogs.sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (recent?.slashCatalog) setFallbackCatalog(recent.slashCatalog);
      })
      .catch(() => {});
    return () => { disposed = true; };
  }, [session?.slashCatalog, tab.provider, tab.projectPath, fallbackCatalog]);
  const slashCatalog = session?.slashCatalog ?? fallbackCatalog;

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
  // 正文 Task 组头：按 tool_use_id 找到对应 agent 并开同一个抽屉；agent 尚未登记时
  // （旧会话 / 事件缺失）也允许打开，抽屉按消息分组键筛选内容。
  const openAgentByToolUseId = useCallback((toolUseId: string) => {
    const agent = sessionRef.current?.agents?.find(item => item.toolUseId === toolUseId);
    if (agent) { openAgent(agent); return; }
    const key = subagentKeyFor(messagesRef.current, toolUseId);
    if (!key) return;
    // 没有 agent 记录时用该组消息里的子代理名，避免把分组键（turn:tool_use_id）当名字显示。
    const groupName = messagesRef.current.find(message => message.subagentKey === key)?.subagent ?? '子代理';
    setSelected(current => (current?.key === key ? null : {
      agent: {
        taskId: key, toolUseId, name: groupName, status: 'completed',
        background: false, depth: 1, startedAt: 0,
      },
      key,
    }));
  }, [openAgent]);
  // 会话切换、/clear 之后选中的子代理已不存在：自动收起，避免悬空抽屉。
  // 依赖只看消息条数：流式期间内容每帧变化，但组是否存在的结论不会变。
  useEffect(() => {
    if (!selected) return;
    const key = selected.key;
    const exists = messagesRef.current.some(message =>
      (key ? message.subagentKey === key : message.subagent === selected.agent.name));
    if (!exists && !running) setSelected(null);
  }, [messageCount, running, selected]);
  messagesRef.current = messages;
  selectedRef.current = selected;
  sessionRef.current = session;
  // 焦点回还：抽屉关闭且 chip 仍在 DOM 里时聚焦它。
  useEffect(() => {
    if (selected || !restoreFocus.current) return;
    const taskId = restoreFocus.current;
    restoreFocus.current = null;
    requestAnimationFrame(() => {
      const chip = document.querySelector<HTMLButtonElement>(`.agent-chip[data-task-id="${taskId}"]`);
      chip?.focus();
    });
  }, [selected]);

  // 连续工具调用合并为一个块；子代理消息按 subagentKey（turn + parent_tool_use_id，
  // 审查 V-5）精确分组——同名代理不误并组、同一代理被主线程消息隔开也不拆组，
  // 组位置取首次出现处；用户/助手消息保持原顺序。旧会话无 subagentKey 时回落
  // 按名称相邻合并（兼容历史数据）。
  const blocks = useMemo<ChatBlock[]>(() => {
    const result: ChatBlock[] = [];
    const groupIndex = new Map<string, number>();
    for (const message of messages) {
      // TodoWrite 的工具调用与结果由底部清单卡统一呈现，正文不重复显示。
      if (message.todo) continue;
      if (message.subagent) {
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
    return result;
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
    if (!draft.startsWith('/') || /\s/.test(draft)) return [];
    return filterSlashCommands(slashCatalog, draft.slice(1)).slice(0, 12);
  }, [draft, slashCatalog]);

  useEffect(() => { setSlashIndex(0); }, [draft]);

  const pickSlash = useCallback((command: string) => {
    setDraft(`/${command} `);
  }, [setDraft]);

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

  const onPaste = useCallback((event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.items ?? [])
      .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter((file): file is File => file != null);
    // 只有确实带图片时才拦截，普通文本粘贴保持浏览器默认行为。
    if (files.length === 0) return;
    event.preventDefault();
    void addImages(files);
  }, [addImages]);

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
        if (nativePath && tab.projectPath) {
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

  const removeAttachedFile = useCallback((id: string) => {
    setAttachedFiles(prev => prev.filter(item => item.id !== id));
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

  const pickMention = useCallback((item: WorkspaceFileMatch) => {
    if (!activeMention) return;
    const mentionToken = `@${item.path} `;
    const nextDraft = `${draft.slice(0, activeMention.start)}${mentionToken}${draft.slice(activeMention.end)}`;
    const nextCursor = activeMention.start + mentionToken.length;
    setDraft(nextDraft);
    setActiveMention(null);
    setMentionItems([]);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }, [activeMention, draft, setDraft]);

  const triggerAtMention = useCallback(() => {
    const el = inputRef.current;
    const start = el?.selectionStart ?? draft.length;
    const end = el?.selectionEnd ?? draft.length;
    const needSpace = start > 0 && !/\s/.test(draft[start - 1]);
    const insert = needSpace ? ' @' : '@';
    const nextDraft = `${draft.slice(0, start)}${insert}${draft.slice(end)}`;
    const nextCursor = start + insert.length;
    setDraft(nextDraft);
    setActiveMention({ start: nextCursor - 1, end: nextCursor, query: '' });
    window.requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }, [draft, setDraft]);

  const probeConfigOptions = useCallback(async () => {
    if (tab.provider !== 'antigravity' || probingModels) return;
    setProbingModels(true);
    try {
      const snapshot = await aiSessionProbeConfigOptions(tab.sessionId);
      setSession(previous => (previous && previous.revision > snapshot.revision ? previous : stripAnswered(snapshot)));
    } catch {
      // 探测失败不打断聊天，首条消息启动 ACP 后仍会自动下发 configOptions。
    } finally {
      setProbingModels(false);
    }
  }, [tab.provider, tab.sessionId, probingModels, stripAnswered]);

  // 新建的 Antigravity 会话尚无 configOptions 时，后台自动探测一次可用模型（借鉴 Orca）。
  useEffect(() => {
    if (tab.provider !== 'antigravity' || !session) return;
    if ((session.configOptions?.length ?? 0) > 0) return;
    if (probedSessionRef.current === tab.sessionId) return;
    probedSessionRef.current = tab.sessionId;
    void probeConfigOptions();
  }, [tab.provider, tab.sessionId, session?.id, session?.configOptions?.length, probeConfigOptions]);

  const send = useCallback(async (steer = false) => {
    const rawText = draft.trim();
    const images = draftImages;
    const files = attachedFiles;
    if ((!rawText && images.length === 0 && files.length === 0) || sending) return;
    const activeReply = replyTo;
    const parts: string[] = [];
    if (activeReply) parts.push(`> ${activeReply.preview}`);
    const refPaths = files.filter(f => !f.inlineText).map(f => `@${f.path}`);
    if (refPaths.length > 0) parts.push(refPaths.join(' '));
    const inlineFiles = files.filter(f => f.inlineText != null);
    for (const file of inlineFiles) {
      parts.push(`[附件: ${file.name}]\n\`\`\`\n${file.inlineText}\n\`\`\``);
    }
    if (rawText) parts.push(rawText);
    const text = parts.join('\n\n');
    setSending(true);
    setError(null);
    setDraft('');
    setDraftImages([]);
    setAttachedFiles([]);
    setActiveMention(null);
    setMentionItems([]);
    setReplyTo(null);
    historyIndexRef.current = -1;
    stickToBottom.current = true;
    try {
      const snapshot = await aiSessionSend(tab.sessionId, {
        text,
        requestId: crypto.randomUUID(),
        steer: steer || undefined,
        images: images.map(image => ({ data: image.data, mediaType: image.mediaType, name: image.name })),
      });
      setSession(previous => (previous && previous.revision > snapshot.revision ? previous : stripAnswered(snapshot)));
    } catch (reason) {
      setError(String(reason));
      setDraft(rawText);
      setDraftImages(images);
      setAttachedFiles(files);
      setReplyTo(activeReply);
    } finally {
      setSending(false);
    }
  }, [draft, draftImages, attachedFiles, replyTo, sending, tab.sessionId, setDraft, setDraftImages, stripAnswered]);

  const flushAll = useCallback(() => {
    void aiSessionFlushAll(tab.sessionId)
      .then(snapshot => setSession(previous => (previous && previous.revision > snapshot.revision ? previous : stripAnswered(snapshot))))
      .catch(reason => setError(String(reason)));
  }, [tab.sessionId, stripAnswered]);

  const answer = useCallback(async (approval: AnswerAiApproval): Promise<boolean> => {
    try {
      await aiSessionAnswer(tab.sessionId, approval);
      answeredApprovalsRef.current.add(approval.approvalId);
      setSession(previous => previous
        ? { ...previous, approvals: previous.approvals.filter(item => item.id !== approval.approvalId) }
        : previous);
      return true;
    } catch (reason) {
      setError(String(reason));
      return false;
    }
  }, [tab.sessionId]);

  // 编辑排队消息：只改队列里的文本，不影响已在执行的本回合。
  // 返回布尔值而不是抛错——失败提示显示在那一行里，不把整页错误条拉出来。
  const editPending = useCallback(async (requestId: string, text: string): Promise<boolean> => {
    try {
      const snapshot = await aiSessionPendingUpdate(tab.sessionId, requestId, text);
      setSession(previous => (previous && previous.revision > snapshot.revision ? previous : stripAnswered(snapshot)));
      return true;
    } catch (reason) {
      setError(String(reason));
      return false;
    }
  }, [tab.sessionId, stripAnswered]);

  // 空闲时切换供应商与模型：后端结束常驻进程并写入切换分段，下一条消息以新配置 --resume 续接。
  const setConfigOption = useCallback(async (configId: string, value: string) => {
    setError(null);
    try {
      const snapshot = await aiSessionSetConfigOption(tab.sessionId, configId, value);
      setSession(stripAnswered(snapshot));
    } catch (reason) {
      setError(String(reason));
    }
  }, [tab.sessionId, stripAnswered]);

  const switchModel = useCallback(async (providerId: string, model: string) => {
    setError(null);
    try {
      const snapshot = await aiSessionSwitchModel(tab.sessionId, providerId, model);
      setSession(previous => (previous && previous.revision > snapshot.revision ? previous : stripAnswered(snapshot)));
    } catch (reason) {
      setError(String(reason));
    }
  }, [tab.sessionId]);

  const stop = useCallback(() => {
    aiSessionStop(tab.sessionId).catch(reason => setError(String(reason)));
  }, [tab.sessionId]);

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing) return;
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
        setDraft('');
        return;
      }
    }
    if (activeMention && mentionItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMentionIndex(index => (index + 1) % mentionItems.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMentionIndex(index => (index - 1 + mentionItems.length) % mentionItems.length);
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault();
        pickMention(mentionItems[mentionIndex] ?? mentionItems[0]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setActiveMention(null);
        setMentionItems([]);
        return;
      }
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
      if (draft.trim() || draftImages.length > 0) {
        void send(true);
      } else {
        const firstPending = sessionRef.current?.pendingInputs?.[0];
        if (firstPending) {
          void aiSessionFlush(tab.sessionId, firstPending.requestId).catch(reason => setError(String(reason)));
        }
      }
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void send(false);
    }
  }, [activeMention, draft, draftImages.length, mentionIndex, mentionItems, pickMention, pickSlash, replyTo, send, setDraft, slashIndex, slashItems, tab.sessionId, userPrompts]);

  const pending = session?.pendingInputs ?? [];
  // 发送中或 Agent 正在执行且不在等用户确认：显示「AI 正在思考中」，长时间无正文时也能看出进程仍在跑。
  const busy = sending || (running && session?.status !== 'approval');
  const [thinkingSince, setThinkingSince] = useState<number | null>(null);
  useEffect(() => {
    setThinkingSince(previous => busy ? (previous ?? Date.now()) : null);
  }, [busy]);
  // 事件通道丢帧时兜底拉一次快照：若近期刚收到事件或窗口隐藏则跳过，版本号未严格前进时不触发重渲染。
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => {
      if (document.hidden || Date.now() - lastEventAtRef.current < 5000) return;
      aiSessionGet(tab.sessionId)
        .then(fresh => setSession(previous => {
          if (previous && fresh.revision <= previous.revision) return previous;
          return stripAnswered(fresh);
        }))
        .catch(() => {});
    }, 6000);
    return () => window.clearInterval(timer);
  }, [busy, tab.sessionId]);
  // 已等待秒数由 AgentMessageList 内部的 ElapsedBadge 自行计时渲染（V-16）：
  // clock 状态住在父组件时，busy 期间每秒整页重渲染。
  const busyText = session?.status === 'stopping'
    ? '正在中断'
    : session?.status === 'background' ? '后台任务执行中' : 'AI 正在思考中';

  // 抽屉里的 agent 用会话中的最新版本：实时帧更新状态/耗时时抽屉要跟着变，
  // 而不是停在打开那一刻的快照上。
  const drawerAgent = useMemo(() => {
    if (!selected) return null;
    const live = selected.agent.toolUseId
      ? session?.agents?.find(item => item.toolUseId === selected.agent.toolUseId)
      : session?.agents?.find(item => item.taskId === selected.agent.taskId);
    return live ?? selected.agent;
  }, [selected, session?.agents]);

  // 打开尚未产生输出的运行中子代理时，首条消息到达后按 toolUseId 实时补齐分组键。
  const drawerKey = useMemo(() => {
    if (!selected) return null;
    if (selected.key) return selected.key;
    const toolUseId = drawerAgent?.toolUseId ?? selected.agent.toolUseId;
    return toolUseId ? subagentKeyFor(messages, toolUseId) : null;
  }, [selected, drawerAgent?.toolUseId, messages]);

  const drawerSiblings = useMemo(
    () => (session?.agents ?? EMPTY_AGENTS).filter(a => a.depth === 1 && a.taskType !== 'local_bash' && a.taskType !== 'background_shell'),
    [session?.agents],
  );
  const parentNeedsApproval = session?.status === 'approval' && (session?.approvals?.length ?? 0) > 0;
  const jumpToApproval = useCallback(() => {
    setSelected(null);
    listRef.current?.scrollToBottom();
  }, []);

  return (
    <div className="agent-chat-page">
      <header className="agent-chat-header">        <div className="agent-chat-heading">
          <AgentIcon provider={tab.provider} className="agent-chat-icon" />
          <div className="agent-chat-titles">
            <div className="agent-chat-title">{session?.title ?? tab.title}</div>
            <div className="agent-chat-subtitle">
              <span className={`agent-status-badge ${session?.status ?? 'idle'}`}>
                {STATUS_LABEL[session?.status ?? 'idle'] ?? session?.status}
              </span>
              <ModelSwitcher
                agent={tab.provider}
                providerId={session?.providerId}
                providerName={session?.providerName}
                model={session?.model}
                configOptions={tab.provider === 'antigravity' ? session?.configOptions : undefined}
                probing={probingModels}
                onProbe={tab.provider === 'antigravity' ? () => { void probeConfigOptions(); } : undefined}
                onPickConfigOption={tab.provider === 'antigravity' ? (configId, value) => { void setConfigOption(configId, value); } : undefined}
                disabled={busy || (session?.pendingInputs?.length ?? 0) > 0 || session == null}
                disabledReason={busy ? '执行中无法切换模型，请等待完成或先中断' : '有排队消息，请等待发出后再切换'}
                onPick={(providerId, model) => { void switchModel(providerId, model); }}
              />
              {tab.provider === 'antigravity' && session?.configOptions && session.configOptions.some(opt => opt.category !== 'model' && opt.id !== 'model') && (
                <span className="agent-acp-configs">
                  {session.configOptions
                    .filter(opt => opt.category !== 'model' && opt.id !== 'model')
                    .map(opt => (
                      <select
                        key={opt.id}
                        className="agent-acp-config-select"
                        aria-label={opt.name}
                        title={`${opt.name}（ACP 热切换）`}
                        value={opt.currentValue}
                        disabled={session == null}
                        onChange={event => { void setConfigOption(opt.id, event.target.value); }}
                      >
                        {opt.options.map(choice => (
                          <option key={choice.value} value={choice.value}>{choice.name}</option>
                        ))}
                      </select>
                    ))}
                </span>
              )}
              <span className="agent-chat-meta agent-chat-path" title={tab.projectPath}>{tab.projectPath}</span>
            </div>
          </div>
        </div>
      </header>

      <div className="agent-chat-body">
        <AgentMessageList
          ref={listRef}
          sessionId={tab.sessionId}
          provider={tab.provider}
          blocks={blocks}
          approvals={session?.approvals ?? EMPTY_APPROVALS}
          sessionError={session?.error ?? null}
          localError={error}
          busy={busy}
          busyText={busyText}
          thinkingSince={thinkingSince}
          thinking={session?.thinking ?? null}
          projectPath={tab.projectPath}
          stickRef={stickToBottom}
          onAnswer={answer}
          onActiveUserChange={setActiveNodeId}
          onOpenTask={openAgentByToolUseId}
          onReply={handleReply}
        />
        {messageQuickJump && (
          <ChatNodeRail
            nodes={outlineNodes}
            activeId={activeNodeId}
            onJump={jumpToNode}
          />
        )}
        {selected && drawerAgent && (
          <AgentDrawer
            agent={drawerAgent}
            subagentKey={drawerKey}
            messages={messages}
            onClose={closeDrawer}
            siblings={drawerSiblings}
            onSwitchAgent={switchDrawerAgent}
            parentNeedsApproval={parentNeedsApproval}
            onJumpToApproval={jumpToApproval}
          />
        )}
      </div>

      <footer className="agent-chat-composer">
        <TodoCard todos={session?.todos ?? EMPTY_TODOS} sessionId={tab.sessionId} running={running} />
        <AgentChips
          agents={session?.agents ?? EMPTY_AGENTS}
          selectedKey={selected?.agent.toolUseId ?? null}
          onSelect={openAgent}
          sessionId={tab.sessionId}
          parentWaitingApproval={parentNeedsApproval}
        />
        {pending.length > 0 && (
          <div className="agent-pending-list">
            {session?.queuePaused && (
              <div className="agent-queue-paused" role="alert">
                <AlertTriangle aria-hidden="true" />
                <span>上一轮执行异常，排队消息已暂停自动发送</span>
                <div className="agent-queue-paused-actions">
                  <button
                    type="button"
                    className="agent-btn small primary"
                    onClick={() => { void aiSessionFlush(tab.sessionId).catch(reason => setError(String(reason))); }}
                  >
                    <Play aria-hidden="true" />继续执行
                  </button>
                  {pending.length >= 2 && (
                    <button type="button" className="agent-btn small" onClick={flushAll}>
                      <Layers aria-hidden="true" />全部合并发送
                    </button>
                  )}
                </div>
              </div>
            )}
            <div className="agent-pending-header">
              <div className="agent-pending-title">{pending.length} 条排队中</div>
              {pending.length >= 2 && !session?.queuePaused && (
                <button type="button" className="agent-btn small" onClick={flushAll} title="将全部排队消息合并为一条立即发送">
                  <Layers aria-hidden="true" />全部合并发送
                </button>
              )}
            </div>
            {pending.map(item => (
              <PendingItem
                key={item.requestId}
                item={item}
                onSave={editPending}
                onFlush={requestId => { void aiSessionFlush(tab.sessionId, requestId).catch(reason => setError(String(reason))); }}
                onDelete={requestId => { void aiSessionPendingDelete(tab.sessionId, requestId).catch(reason => setError(String(reason))); }}
              />
            ))}
          </div>
        )}
        <div className="agent-input-wrap">
          {replyTo && (
            <div className="agent-reply-strip">
              <button
                type="button"
                className="agent-reply-jump"
                onClick={() => jumpToNode(replyTo.id)}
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
                onClick={() => setReplyTo(null)}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          )}
          {slashItems.length > 0 && (
            <SlashCompletions items={slashItems} activeIndex={slashIndex} onPick={pickSlash} />
          )}
          {activeMention && slashItems.length === 0 && (
            <MentionCompletions
              items={mentionItems}
              loading={mentionLoading}
              activeIndex={mentionIndex}
              onPick={pickMention}
            />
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
                    onClick={() => removeAttachedFile(file.id)}
                  >
                    <X aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          )}
          {/* 与 ZCode 一致的附件区：粘贴/选择后的图片缩略图排在输入框上方，可逐张移除。 */}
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
                    onClick={() => removeDraftImage(image.id)}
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
              // 清空值，连续选择同一文件也能再次触发 change。
              event.target.value = '';
              void addAttachments(files);
            }}
          />
          <textarea
            ref={inputRef}
            className="agent-input"
            value={draft}
            rows={3}
            placeholder="Enter 发送，Ctrl+Enter 插话，Shift+Enter 换行，输入 @ 搜索项目文件"
            onChange={event => {
              historyIndexRef.current = -1;
              const nextVal = event.target.value;
              setDraft(nextVal);
              setActiveMention(detectActiveMention(nextVal, event.target.selectionStart ?? nextVal.length));
            }}
            onClick={event => {
              const target = event.currentTarget;
              setActiveMention(detectActiveMention(target.value, target.selectionStart ?? target.value.length));
            }}
            onKeyUp={event => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                const target = event.currentTarget;
                setActiveMention(detectActiveMention(target.value, target.selectionStart ?? target.value.length));
              }
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onDragOver={event => {
              // 只有拖动文件时才接管，普通文本拖拽保持浏览器默认行为。
              if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
            }}
            onDrop={event => {
              const files = Array.from(event.dataTransfer?.files ?? []);
              if (files.length === 0) return;
              event.preventDefault();
              void addAttachments(files);
            }}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
          />
          <div className="agent-input-bar">
            <div className="agent-input-actions">
              <button
                type="button"
                className="agent-btn"
                title="引用项目文件 (@)"
                aria-label="引用项目文件"
                disabled={sending}
                onClick={triggerAtMention}
              >
                <AtSign aria-hidden="true" />文件
              </button>
              <button
                type="button"
                className="agent-btn"
                title="添加图片或文本附件"
                aria-label="添加附件"
                disabled={sending}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip aria-hidden="true" />附件
              </button>
              <button
                className="agent-btn primary"
                disabled={sending || (!draft.trim() && draftImages.length === 0 && attachedFiles.length === 0)}
                onClick={() => { void send(); }}
              >
                <Send aria-hidden="true" />发送
              </button>
              {/* 运行中的停止按钮紧跟发送按钮，不用再去顶部找中断入口。 */}
              {running && (
                <button className="agent-btn danger agent-stop-btn" title="中断当前任务" onClick={stop}>
                  <CircleStop aria-hidden="true" />停止
                </button>
              )}
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
