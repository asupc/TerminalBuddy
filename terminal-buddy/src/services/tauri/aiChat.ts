import { invoke } from './../remoteWorkspace/core';

/** 原生 AI 会话：与后端 `models/ai_chat.rs` 对应（camelCase 序列化）。 */
/** 会话消息里的图片附件：服务端已落盘，客户端只拿路径与元数据。 */
export interface AiChatImage {
  path: string;
  mediaType: string;
  name: string;
}

export interface AiMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool' | string;
  text: string;
  createdAt: number;
  /** Skill 展开的消息：Skill 名称。普通消息不携带该字段。 */
  skillName?: string;
  /** 子代理（Task 工具）产生的消息：subagent 类型名（如 "Explore"）。主线程消息不携带。 */
  subagent?: string;
  /** 子代理分组键（turn + parent_tool_use_id）：同一子代理的全部消息共享，
   * 前端据此精确分组（V-5）——名称仅作显示，同名代理不误并组。 */
  subagentKey?: string;
  /** 模型切换分段（role = system）：切换前后的供应商与模型，前端渲染为分隔线。 */
  modelSwitch?: AiModelSwitch;
  /** 用户消息附带的图片：输入框上方与消息气泡内都据此显示缩略图。 */
  images?: AiChatImage[];
  /** TodoWrite 的工具调用/结果：正文保留原始 input 供历史回填，
   * 前端分组时连同其结果一起跳过渲染（清单由底部清单卡呈现）。 */
  todo?: boolean;
  /** 命令 / 工具仍在执行中：原生会话据此展开命令卡片并实时展示命令输出过程。 */
  toolRunning?: boolean;
  /** 结构化系统事件通知（上下文压缩分隔条、已回答审批/提问回执卡）。 */
  systemNotice?: AiSystemNotice | null;
  /** 产生该助手消息的引擎：多引擎会话中渲染引擎徽章。 */
  agentProvider?: 'claude' | 'codex' | 'antigravity' | string | null;
}

/** 原生会话内的结构化系统通知。 */
export interface AiSystemNotice {
  kind: 'compaction' | 'approvalReceipt' | 'delegationWake' | string;
  title: string;
  detail?: string | null;
  decision?: 'accept' | 'decline' | string | null;
  childSessionId?: string | null;
}

/** 会话当前任务清单：TodoWrite 全量快照或 TaskCreate/TaskUpdate 增量投影。 */
export interface AiTodo {
  /** 任务真实编号（如 TaskCreate 返回的 "15"）；无独立编号时省略。 */
  id?: string | null;
  /** 命令式文案，如「修复登录跳转」。 */
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | string;
  /** 进行中文案；只用于折叠态摘要，展开列表一律显示 content。 */
  activeForm?: string | null;
  /** Mission HUD 跨 Agent 统一清单中的负责 Agent 标识。 */
  ownerAgent?: string | null;
}

/** 本轮派发过的子代理：运行态由 task_* 事件维护，结束后保留供回看。 */
export interface AiAgent {
  taskId: string;
  /** 关联的 Task tool_use id；与消息的 subagentKey（`{turn}:{parent}`）同源。 */
  toolUseId?: string | null;
  name: string;
  /** 子代理实际使用的模型（CLI 提供时显示）。 */
  model?: string | null;
  description?: string | null;
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'killed' | 'paused' | string;
  /** CLI 任务类型：`local_agent`（子代理）、`local_bash`（后台命令）等。
   * 只有代理类任务才会产生子代理消息，chip 带与抽屉据此过滤。 */
  taskType?: string | null;
  background: boolean;
  parentTaskId?: string | null;
  depth: number;
  startedAt: number;
  endedAt?: number | null;
  summary?: string | null;
  durationMs?: number | null;
  toolUses?: number | null;
  /** 主线程派发该子代理时的初始 Prompt。 */
  prompt?: string | null;
  /** 子代理当前正在执行的最新工具动作短行。 */
  currentAction?: string | null;
  /** 子代理最近一次输出或工具活动时间戳（毫秒）。 */
  lastActivityAt?: number | null;
  /** "native"（原生子代理）| "delegated"（MCP 跨引擎委托子会话）。 */
  origin?: 'native' | 'delegated' | string | null;
  provider?: 'claude' | 'codex' | 'antigravity' | string | null;
  childSessionId?: string | null;
  role?: string | null;
  hasPendingApproval?: boolean;
  worktreeIsolated?: boolean;
  /** 所属编排逻辑任务 / 尝试（仅编排派发的尝试携带）。 */
  logicalTaskId?: string | null;
  attemptId?: string | null;
  attemptNo?: number | null;
  worktreeBaseCommit?: string | null;
  worktreeStage?: string | null;
  deliveryState?: string | null;
}

/** 主线程当前思考的实时快照（Claude thinking 块）。不落盘、不进聊天记录：
 * 长回合里模型可能思考几十分钟才输出一句正文，界面靠它证明模型仍在推进。 */
export interface AiThinking {
  /** 思考正文（服务端只保留尾部若干字符）。 */
  text: string;
  startedAt: number;
  updatedAt: number;
  /** 是否仍在输出：思考块结束后为 false。 */
  active: boolean;
  /** 本回合已开始的思考段数。 */
  blocks: number;
  /** 本回合思考累计字符数（截断前统计）。 */
  totalChars: number;
}

/** 会话中途切换模型的记录；分段位置即切换发生的时间点。 */
export interface AiModelSwitch {
  fromProvider?: string | null;
  fromModel?: string | null;
  toProvider?: string | null;
  toModel?: string | null;
}

export interface AiApproval {
  id: string;
  method: string;
  details: unknown;
}

export interface PendingInput {
  text: string;
  requestId: string;
  /** 排队消息附带的图片：出队时随文本一起交给 CLI。 */
  images?: AiChatImage[];
}

export interface AiTokenUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  reasoningOutputTokens?: number | null;
}

export interface AiContextUsage {
  usedTokens?: number | null;
  windowTokens?: number | null;
  basis: string;
  usedSource?: string | null;
  windowSource?: string | null;
  updating: boolean;
}

export interface AiUsage {
  context: AiContextUsage;
  lastTurn?: (AiTokenUsage & { state: string; startedAt?: number | null; endedAt?: number | null }) | null;
  sessionTotal: AiTokenUsage & { coverage: string };
}

/** `system/init` 提供的命令清单，随会话启动刷新。Codex 无此机制。 */
/** ACP 动态配置项的可选值（模型、模式、推理强度等）。 */
export interface AiConfigOptionChoice {
  value: string;
  name: string;
  description?: string | null;
}

/** ACP 会话下发的动态配置项，前端据此渲染热切换下拉。 */
export interface AiConfigOption {
  id: string;
  name: string;
  category?: string | null;
  currentValue: string;
  options: AiConfigOptionChoice[];
}

export interface SlashCatalog {
  skills: string[];
  slashCommands: string[];
  terminalSlashCommands: string[];
  /** 斜杠命令或 Skill 的简短描述（键为不带前导 `/` 的命令名）。 */
  descriptions?: Record<string, string>;
}

export interface AiSession {
  id: string;
  title: string;
  provider: 'claude' | 'codex' | 'antigravity';
  providerId?: string | null;
  providerName?: string | null;
  projectPath: string;
  model?: string | null;
  reasoningEffort?: string | null;
  status: 'idle' | 'running' | 'approval' | 'background' | 'stopping' | 'interrupted' | 'error' | string;
  messages: AiMessage[];
  approvals: AiApproval[];
  error?: string | null;
  /** 会话创建时刻（毫秒）：底部状态栏据此显示运行时长。旧会话为 0。 */
  createdAt?: number;
  updatedAt: number;
  revision: number;
  resultRevision: number;
  usage?: AiUsage | null;
  pendingInputs?: PendingInput[];
  slashCatalog?: SlashCatalog | null;
  /** 会话当前任务清单（TodoWrite 全量快照的直接投影）。 */
  todos?: AiTodo[];
  /** 本轮派发过的子代理状态。 */
  agents?: AiAgent[];
  /** 主线程当前思考的实时快照；无思考或回合结束时为 null。 */
  thinking?: AiThinking | null;
  /** Claude 回合结束后预测的下一步提示词（prompt_suggestion 事件），可在输入框上方一键填入。 */
  promptSuggestion?: string | null;
  /** 本会话发生过的上下文压缩次数。 */
  compactions?: number;
  /** 桌面端是否正打开着该会话（服务端运行时标记，不落盘）；手机端「已打开」据此展示。 */
  desktopOpen?: boolean;
  /** ACP 动态配置项（模型、模式、推理强度等）。 */
  configOptions?: AiConfigOption[];
  /** 上一轮异常结束且仍有排队消息时暂停自动续发。 */
  queuePaused?: boolean;
  /** 底层 CLI 线程 ID（Claude / Codex / Antigravity `--resume` 使用）。 */
  threadId?: string | null;
  /** Plan 只读规划模式开关。 */
  planMode?: boolean;
  /** 会话级执行权限模式（default / acceptEdits / bypassPermissions / auto(Claude) / null=沿用全局）。 */
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | null;
  /** 分叉自其他会话时的来源信息。 */
  forkedFrom?: AiForkOrigin | null;
  /** 单会话独立 Git Worktree 信息。 */
  worktree?: AiWorktreeInfo | null;
  /** MCP 委托子会话的父会话谱系。 */
  delegatedFrom?: AiDelegationOrigin | null;
  /** 委托子会话默认折叠归入父会话下方，不独立铺开。 */
  hiddenInList?: boolean;
  /** 父会话关联的持久任务编排摘要投影。 */
  orchestration?: AiOrchestrationSummary | null;
}

export interface AiDelegationOrigin {
  parentSessionId: string;
  parentSessionTitle?: string | null;
  taskId: string;
  role: string;
  wakeMode: string;
  resultAcked?: boolean;
  clientRequestId?: string | null;
  orchestrationId?: string | null;
  logicalTaskId?: string | null;
  attemptId?: string | null;
  attemptNo?: number | null;
}

export interface AiForkOrigin {
  sessionId: string;
  sessionTitle?: string | null;
  messageId: string;
}

export interface AiWorktreeInfo {
  branch: string;
  path: string;
  originRepo: string;
  baseBranch?: string | null;
  baseCommit?: string | null;
  status?: string | null;
  dirty?: boolean | null;
  unmerged?: boolean | null;
}

// ---------- 多 Agent 持久编排 P0/P1 协议类型（与 `models/orchestration.rs` 的 camelCase 对齐） ----------

export interface AiOrchestrationSummary {
  id: string;
  status: string;
  revision: number;
  planRevision: number;
  updatedAt: number;
  taskCount: number;
  completedCount: number;
  blockedCount: number;
  waitingDecisionCount: number;
  awaitingReviewCount: number;
  runningCount: number;
}

export interface OrchestrationGateBinding {
  gateId: string;
  phase: 'before_start' | 'before_accept' | string;
  kind: string;
  prompt?: string | null;
}

export interface OrchestrationBlockReason {
  code: string;
  message: string;
}

export interface OrchestrationTask {
  id: string;
  key: string;
  title: string;
  brief: string;
  role: string;
  target: AgentSelection;
  targetExplicit: boolean;
  dependsOn: string[];
  reviewRequired: boolean;
  gates: OrchestrationGateBinding[];
  executionStatus: string;
  reviewStatus: string;
  currentAttemptId?: string | null;
  attemptIds: string[];
  latestDeliveryId?: string | null;
  acceptedDeliveryId?: string | null;
  blockReason?: OrchestrationBlockReason | null;
  reviewSubmitted: boolean;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface OrchestrationFailure {
  code: string;
  message: string;
  childSessionStatus?: string | null;
  childError?: string | null;
  at: number;
}

export interface OrchestrationLateEvent {
  eventId: string;
  childSessionId: string;
  kind: string;
  receivedAt: number;
}

export interface OrchestrationAttempt {
  id: string;
  taskId: string;
  attemptNo: number;
  idempotencyKey?: string | null;
  childSessionId?: string | null;
  agentTaskId?: string | null;
  selection: AgentSelection;
  permissionMode?: string | null;
  isolation: string;
  worktreeChoice?: string | null;
  worktreeId?: string | null;
  baselineBranch?: string | null;
  baselineCommit?: string | null;
  workspacePath?: string | null;
  status: string;
  executionOutcome?: { kind: string; code: string; message?: string | null; evidenceAt: number } | null;
  failure?: OrchestrationFailure | null;
  deliveryId?: string | null;
  startedAt: number;
  endedAt?: number | null;
  supersededBy?: string | null;
  lateEvents: OrchestrationLateEvent[];
}

export interface OrchestrationGateDecidedBy {
  owner: string;
  client: string;
  deviceLabel?: string | null;
}

export interface OrchestrationGateDecision {
  decision: string;
  feedback?: string | null;
  modifiedBrief?: string | null;
  decidedBy: OrchestrationGateDecidedBy;
  decidedAt: number;
  receiptId: string;
  requestId: string;
}

export interface OrchestrationGate {
  id: string;
  taskId: string;
  phase: string;
  kind: string;
  prompt: string;
  inputRefs: string[];
  status: string;
  revision: number;
  round: number;
  openedAt?: number | null;
  decidedAt?: number | null;
  decision?: OrchestrationGateDecision | null;
}

export interface OrchestrationDeliveryBaseline {
  baseBranch?: string | null;
  baseCommit: string;
  isolation: string;
}

export interface OrchestrationChangeRef {
  branch?: string | null;
  path: string;
  headCommit: string;
  dirty: boolean;
  diffDigest: string;
  stat: string;
}

export interface OrchestrationDeliveryTest {
  command: string;
  status: 'passed' | 'failed' | 'not_run' | string;
  excerpt?: string | null;
}

export interface OrchestrationDelivery {
  id: string;
  taskId: string;
  attemptId: string;
  round: number;
  submittedAt: number;
  baseline: OrchestrationDeliveryBaseline;
  changeRef: OrchestrationChangeRef;
  tests: OrchestrationDeliveryTest[];
  knownIssues: string[];
  summary: string;
  reportRef: { childSessionId: string; messageId?: string | null };
  previousDeliveryId?: string | null;
  changeDigest: string;
  idempotencyKey?: string | null;
}

export interface OrchestrationReview {
  id: string;
  taskId: string;
  deliveryId: string;
  reviewerTaskId: string;
  reviewerAttemptId: string;
  decision: string;
  comments: string;
  referencedChangeDigest: string;
  createdAt: number;
  receiptId: string;
  idempotencyKey?: string | null;
}

export interface OrchestrationWorktreeRecord {
  id: string;
  orchestrationId?: string | null;
  taskId?: string | null;
  attemptId?: string | null;
  sessionId?: string | null;
  originRepo: string;
  baseBranch?: string | null;
  baseCommit: string;
  sourceDirty: boolean;
  sourceStatusSummary?: string | null;
  branch: string;
  path: string;
  stage: string;
  stageError?: { stage: string; code: string; message: string } | null;
  createdAt: number;
  updatedAt: number;
  initializedAt?: number | null;
  agentStartedAt?: number | null;
  cleanupCheckedAt?: number | null;
  lastCheckedDirty?: boolean | null;
  lastCheckedUnmerged?: boolean | null;
  cleanupReason?: OrchestrationBlockReason | null;
}

export interface OrchestrationWakeOutboxItem {
  id: string;
  key: string;
  kind: string;
  parentSessionId: string;
  text: string;
  createdAt: number;
  attempts: number;
  deliveredAt?: number | null;
  requestId: string;
  gateId?: string | null;
  taskId?: string | null;
  receiptId?: string | null;
}

export interface OrchestrationInboxReceipt {
  receiptId: string;
  itemId: string;
  kind: string;
  orchestrationId: string;
  taskId?: string | null;
  attemptId?: string | null;
  childSessionId?: string | null;
  gateId?: string | null;
  deliveryId?: string | null;
  reviewId?: string | null;
  decision: string;
  feedback?: string | null;
  resolvedBy: string;
  client: string;
  resolvedAt: number;
  effectRef?: string | null;
}

export interface OrchestrationInboxDeepLink {
  sessionId: string;
  taskId?: string | null;
  attemptId?: string | null;
  focus?: string | null;
  gateId?: string | null;
  deliveryId?: string | null;
}

export interface OrchestrationInboxItem {
  id: string;
  kind: 'tool_approval' | 'business_question' | 'stage_gate' | 'task_blocked' | 'delivery_review' | string;
  status: string;
  revision: number;
  orchestrationId?: string | null;
  taskId?: string | null;
  attemptId?: string | null;
  childSessionId?: string | null;
  gateId?: string | null;
  deliveryId?: string | null;
  approvalId?: string | null;
  reviewId?: string | null;
  title: string;
  summary: string;
  projectPath: string;
  updatedAt: number;
  deepLink: OrchestrationInboxDeepLink;
  receipt?: OrchestrationInboxReceipt | null;
}

export interface OrchestrationInboxSnapshot {
  revision: number;
  items: OrchestrationInboxItem[];
  receipts: OrchestrationInboxReceipt[];
}

export interface Orchestration {
  id: string;
  schemaVersion: number;
  owner: string;
  parentSessionId: string;
  projectPath: string;
  status: string;
  revision: number;
  planRevision: number;
  createdAt: number;
  updatedAt: number;
  mainTarget: AgentSelection;
  requestedTargets: AgentSelection[];
  tasks: OrchestrationTask[];
  attempts: OrchestrationAttempt[];
  gates: OrchestrationGate[];
  deliveries: OrchestrationDelivery[];
  reviews: OrchestrationReview[];
  worktrees: OrchestrationWorktreeRecord[];
  outbox: OrchestrationWakeOutboxItem[];
  inboxReceipts: OrchestrationInboxReceipt[];
  reconciledAt?: number | null;
}

export interface GateAnswerInput {
  requestId: string;
  expectedRevision?: number | null;
  decision: 'approved' | 'rejected' | 'changes_requested';
  feedback?: string | null;
  modifiedBrief?: string | null;
  client?: string | null;
  deviceLabel?: string | null;
}

export interface GateAnswerResult {
  orchestrationId: string;
  gateId: string;
  taskId: string;
  status: string;
  decision: string;
  receiptId: string;
  gateRevision: number;
  taskStatus: string;
  revision: number;
}

export interface TaskRetryInput {
  requestId: string;
  retryOfAttemptId?: string | null;
  isolation?: string | null;
  worktreeChoice?: string | null;
  target?: AgentSelection | null;
  client?: string | null;
}

export interface TaskRetryResult {
  orchestration: Orchestration;
  attempt: OrchestrationAttempt;
  taskId: string;
  taskKey: string;
  deduplicated: boolean;
}

export interface TaskCancelInput {
  requestId?: string | null;
  reason?: string | null;
  client?: string | null;
  deviceLabel?: string | null;
}

export interface WorktreeCleanupResult {
  worktreeId: string;
  stage: string;
  removed: boolean;
  reason?: OrchestrationBlockReason | null;
  dirty?: boolean | null;
  unmerged?: boolean | null;
}

export const aiOrchestrationGet = (id: string) => invoke<Orchestration>('ai_orchestration_get', { id });
export const aiOrchestrationGateAnswer = (id: string, gateId: string, input: GateAnswerInput) =>
  invoke<GateAnswerResult>('ai_orchestration_gate_answer', { id, gateId, input });
export const aiOrchestrationTaskRetry = (id: string, taskId: string, input: TaskRetryInput) =>
  invoke<TaskRetryResult>('ai_orchestration_task_retry', { id, taskId, input });
export const aiOrchestrationTaskCancel = (id: string, taskId: string, input: TaskCancelInput) =>
  invoke<Orchestration>('ai_orchestration_task_cancel', { id, taskId, input });
export const aiOrchestrationInbox = (projectPath?: string | null, status?: string | null) =>
  invoke<OrchestrationInboxSnapshot>('ai_orchestration_inbox', { projectPath: projectPath ?? null, status: status ?? null });
export const aiOrchestrationWorktreeCleanup = (id: string, worktreeId: string) =>
  invoke<WorktreeCleanupResult>('ai_orchestration_worktree_cleanup', { id, worktreeId });

export interface AiWorktreeDiffResult {
  branch: string;
  baseBranch?: string | null;
  path: string;
  stat: string;
  diff: string;
  uncommittedLines: number;
  truncated: boolean;
}

export interface AiProviderOption {
  id: string;
  agent: 'claude' | 'codex' | 'antigravity' | string;
  name: string;
  isDefault: boolean;
  models: { id: string; label: string; effort: string }[];
  modelVariants?: AiProviderOption['models'];
}

export interface AiCatalog {
  providers: AiProviderOption[];
}

export interface CreateAiSession {
  provider: 'claude' | 'codex' | 'antigravity';
  providerId?: string | null;
  projectPath: string;
  model?: string | null;
  reasoningEffort?: string;
  /** 新会话初始执行权限；null/省略表示沿用全局默认。 */
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | null;
  /** 从 CLI 历史会话恢复：绑定历史线程并预填最近消息。 */
  resumeSessionId?: string | null;
  planMode?: boolean;
  useWorktree?: boolean;
  worktreeBranch?: string | null;
}

export interface TurnHandoffTarget {
  agent: 'claude' | 'codex' | 'antigravity';
  providerId?: string;
  model?: string;
  useDefaultSelection?: boolean;
}

export interface AgentSelection extends TurnHandoffTarget {
  reasoningEffort?: string;
}

export interface SendAiMessage {
  text: string;
  requestId: string;
  /** 原生插话：直接把消息交给运行中的 CLI 进程，由它选择合适节点接收。 */
  steer?: boolean;
  /** 随消息发送的图片（base64）：服务端落盘后转为消息里的 AiChatImage。 */
  images?: SendAiChatImage[];
  /** 模式 A：行首 `@agent` 触发时随消息原子附带的跨引擎接力目标。 */
  targetHandoff?: TurnHandoffTarget | null;
  agentSelections?: AgentSelection[];
}

/** 发送时的图片：只传 base64 正文，服务端负责校验、落盘与格式转换。 */
export interface SendAiChatImage {
  data: string;
  mediaType: string;
  name: string;
}

export interface AnswerAiApproval {
  approvalId: string;
  decision: string;
  answers?: unknown;
  feedback?: string | null;
  modeOverride?: string | null;
}


/** CLI 历史会话条目（与手机、PC 历史面板共用）。 */
export interface AgentHistoryItem {
  sessionId: string;
  projectDir: string;
  filePath: string;
  title: string;
  customTitle: string | null;
  startedAt: number | null;
  updatedAt: number;
  messageCount: number;
  inputTokens: number;
  outputTokens: number;
  model: string | null;
  starred: boolean;
  archived: boolean;
}

/** 实时推送帧：与 HTTP WS 的 `update` 帧同构。 */
export interface AiSessionUpdateFrame {
  type: 'update';
  session: AiSession;
  messages: AiMessage[];
  /** IDs removed by rewind/history replacement; omitted by older servers. */
  removedMessageIds?: string[];
}

/** 新建/恢复会话推送帧：桌面端据此在标签栏补开聊天标签（不抢焦点）。 */
export interface AiSessionCreatedFrame {
  type: 'created';
  session: AiSession;
}

export const AI_SESSION_UPDATE_EVENT = 'ai-session-update';
/** 新建或从历史恢复了一个原生会话（可能来自手机 App / 其他客户端）。 */
export const AI_SESSION_CREATED_EVENT = 'ai-session-created';
/** 桌面端当前打开的原生会话集合发生变化（服务端只在集合真变化时广播，不含会话详情）。 */
export const DESKTOP_OPEN_SESSIONS_EVENT = 'desktop-open-sessions-changed';
/** 会话被删除（可能来自其他客户端），payload 为会话 ID。 */
export const AI_SESSION_REMOVED_EVENT = 'ai-session-removed';

export const aiSessionList = () => invoke<AiSession[]>('ai_session_list');
/** 桌面端上报当前打开着的原生会话标签（整体替换）；手机「已打开」据此同步服务端。 */
export const setDesktopOpenSessions = (ids: string[]) =>
  invoke<void>('set_desktop_open_sessions', { ids });
export const aiSessionGet = (id: string) => invoke<AiSession>('ai_session_get', { id });
export const aiSessionCreate = (input: CreateAiSession) => invoke<AiSession>('ai_session_create', { input });
export const aiSessionSend = (id: string, input: SendAiMessage) => invoke<AiSession>('ai_session_send', { id, input });
export const aiSessionStop = (id: string) => invoke<void>('ai_session_stop', { id });
export const aiSessionForceStop = (id: string) => invoke<AiSession>('ai_session_force_stop', { id });
/** 空闲时切换供应商与模型（仅 Claude）；下一条消息以新配置 --resume 续接。 */
export const aiSessionSwitchModel = (id: string, providerId: string, model: string) =>
  invoke<AiSession>('ai_session_switch_model', { id, providerId, model });
/** ACP 会话内动态切换配置项（模型、模式、推理强度等），不重启进程。 */
export const aiSessionSetConfigOption = (id: string, configId: string, value: string) =>
  invoke<AiSession>('ai_session_set_config_option', { id, configId, value });

export const aiDispatchConfigOptions = (id: string, providerId: string, model: string) =>
  invoke<AiConfigOption[]>('ai_dispatch_config_options', { id, providerId, model });

export const aiSessionProbeConfigOptions = (id: string, force = false) =>
  invoke<AiSession>('ai_session_probe_config_options', { id, force });
export const aiSessionWarmup = (id: string) =>
  invoke<void>('ai_session_warmup', { id });
/** 回收空闲会话的常驻 CLI 进程（保留会话记录，下次发送自动续接）；关闭最后一个引用标签时调用。 */
export const aiSessionReleaseProcess = (id: string) =>
  invoke<void>('ai_session_release_process', { id });
export const aiSessionSetPlanMode = (id: string, enabled: boolean) =>
  invoke<AiSession>('ai_session_set_plan_mode', { id, enabled });
export const aiSessionSetPermissionMode = (
  id: string,
  mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | null,
) => invoke<AiSession>('ai_session_set_permission_mode', { id, mode });
export const aiSessionWorktreeDiff = (id: string) =>
  invoke<AiWorktreeDiffResult>('ai_session_worktree_diff', { id });
export const aiSessionWorktreeMerge = (id: string) =>
  invoke<string>('ai_session_worktree_merge', { id });
export const aiSessionHandoff = (
  id: string,
  targetAgent: 'claude' | 'codex' | 'antigravity',
  providerId: string,
  model: string,
) => invoke<AiSession>('ai_session_handoff', { id, targetAgent, providerId, model });
export const aiSessionCommand = (id: string, command: 'compact' | 'clear') =>
  invoke<AiSession>('ai_session_command', { id, command });
export const aiSessionRewind = (id: string, messageId: string, revertFiles = false) =>
  invoke<AiSession>('ai_session_rewind', { id, messageId, revertFiles });
export const aiSessionFork = (id: string, upToMessageId: string) =>
  invoke<AiSession>('ai_session_fork', { id, upToMessageId });
export const aiSessionAnswer = (id: string, input: AnswerAiApproval) => invoke<void>('ai_session_answer', { id, input });
export const aiSessionDelete = (id: string) => invoke<void>('ai_session_delete', { id });
export const aiSessionPendingUpdate = (id: string, requestId: string, text: string) =>
  invoke<AiSession>('ai_session_pending_update', { id, requestId, text });
export const aiSessionPendingDelete = (id: string, requestId: string) =>
  invoke<AiSession>('ai_session_pending_delete', { id, requestId });
export const aiSessionFlush = (id: string, requestId?: string) =>
  invoke<void>('ai_session_flush', { id, requestId: requestId ?? null });
export const aiSessionFlushAll = (id: string) =>
  invoke<AiSession>('ai_session_flush_all', { id });
export const aiCatalog = () => invoke<AiCatalog>('ai_catalog');
export const aiSessionHistory = (agent: 'claude' | 'codex' | 'antigravity', includeArchived = false, projectDir?: string) =>
  invoke<AgentHistoryItem[]>('ai_session_history', { agent, includeArchived, projectDir: projectDir ?? null });
export const aiSessionResumeHistory = (
  agent: 'claude' | 'codex' | 'antigravity',
  sessionId: string,
  providerId?: string | null,
  model?: string | null,
  reasoningEffort?: string,
) => invoke<AiSession>('ai_session_resume_history', {
  agent, sessionId, providerId: providerId ?? null, model: model ?? null, reasoningEffort: reasoningEffort ?? null,
});
