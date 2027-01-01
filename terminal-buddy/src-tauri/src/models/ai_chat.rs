//! 原生客户端消费的 AI 会话消息，与 PTY/ANSI 输出协议分离。
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiMessage {
    pub id: String,
    pub role: String,
    pub text: String,
    pub created_at: i64,
    /// Skill 展开的消息：Skill 名称（如 "code-review"）。普通消息为 None。
    /// 前端据此渲染为可展开的 skill:名称 条目，而非普通气泡。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_name: Option<String>,
    /// 子代理（Task 工具启动）产生的消息：subagent 类型名（如 "Explore"）。
    /// 主线程消息为 None；前端据此把连续的同名子代理消息合并为一个可折叠条目。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent: Option<String>,
    /// 子代理分组键（turn + parent_tool_use_id 派生）：同一子代理的全部消息
    /// 共享同一键，前端据此精确分组——同名代理不误并组、同一代理被主线程
    /// 消息隔开也不拆组（审查 V-5；名称仅作显示）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_key: Option<String>,
    /// 模型切换分段：role = "system" 时携带切换前后的配置，前端渲染为分隔线。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_switch: Option<ModelSwitch>,
    /// 用户消息附带的图片：客户端据此展示缩略图，CLI 侧转成多模态内容块。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<AiImage>,
    /// TodoWrite 工具消息标记：正文保留 `TodoWrite\n{完整 input}` 供历史恢复回填清单，
    /// 前端分组时连同其 tool_result 一起跳过渲染（清单由底部清单卡呈现）。
    #[serde(default, skip_serializing_if = "is_false")]
    pub todo: bool,
    /// 命令 / 工具仍在执行中：原生会话据此展开命令卡片并展示实时输出与运行态。
    /// 非执行中不序列化；收到 tool_result 或进程退出收尾时清零。
    #[serde(default, skip_serializing_if = "is_false")]
    pub tool_running: bool,
    /// 系统事件通知（上下文压缩分隔条、已回答审批回执卡等）；普通消息为 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_notice: Option<AiSystemNotice>,
    /// 产生该助手消息的引擎（"claude" | "codex" | "antigravity"）：多引擎会话渲染引擎徽章。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_provider: Option<String>,
}

/// 原生会话内的结构化系统通知（压缩分隔条、审批/提问回执卡、委托唤醒分隔条）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiSystemNotice {
    /// "compaction" | "approvalReceipt" | "delegationWake" | ...
    pub kind: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// 审批回执决定："accept" | "decline"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    /// 关联的委托子会话 ID（delegationWake 等通知点击跳转）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_session_id: Option<String>,
}

fn is_false(value: &bool) -> bool { !*value }

/// 主线程当前的思考内容（Claude 的 thinking 块）。
///
/// 长回合里模型可能连续思考几十分钟才输出第一句正文（实测一个会话里 164 段思考、
/// 42 万字，前 28 分钟一条正文都没有）。这段过程过去被后端直接丢弃，界面上只剩
/// 一个「已等待 N 秒」的呼吸灯，看起来像卡死；终端里反而能实时看到。
///
/// 这里只保留**当前一段**思考的尾部若干字符作为实时状态，不写进 `messages`：
/// 思考不是聊天记录（不该进历史回放、也不该让安卓端按消息渲染），
/// 前端在「AI 正在思考中」气泡里滚动显示最新一行，点开可看全文。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiThinking {
    /// 思考正文（只保留尾部，前端展开时显示这一段）。
    pub text: String,
    /// 本段思考开始的时刻。
    pub started_at: i64,
    pub updated_at: i64,
    /// 是否仍在输出：思考块结束后为 false，正文/工具开始后前端淡出。
    pub active: bool,
    /// 本回合已经开始的思考段数（过程量，折叠态展示「第 N 段思考」）。
    #[serde(default)]
    pub blocks: u32,
    /// 本回合思考累计字符数（截断前统计，用来说明模型在有效工作）。
    #[serde(default)]
    pub total_chars: u64,
}

/// 会话当前任务清单：`TodoWrite` 全量快照或 `TaskCreate`/`TaskUpdate` 增量投影。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiTodo {
    /// 任务真实编号（如 Claude CLI `TaskCreate`/`TaskList` 返回的 `"15"`）；无独立编号时为 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// 命令式文案，如「修复登录跳转」。
    pub content: String,
    /// pending | in_progress | completed
    pub status: String,
    /// 进行中文案，如「正在修复登录跳转」；只用于折叠态摘要。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_form: Option<String>,
    /// Mission HUD 跨 Agent 统一清单中的负责 Agent 标识（可选）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_agent: Option<String>,
}

/// 本轮派发过的子代理：运行态由 `task_*` 系列事件维护，结束后保留供回看。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiAgent {
    pub task_id: String,
    /// 关联的 Task tool_use id；与消息的 subagentKey（`{turn}:{parent}`）同源。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    /// subagent_type，缺失时回落 description 或 "subagent"。
    pub name: String,
    /// 子代理实际使用的模型（CLI task 事件提供时展示）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// running | completed | failed | stopped | killed | paused
    pub status: String,
    /// CLI 的任务类型：`local_agent`（子代理）、`local_bash`（后台命令）等。
    /// 只有代理类任务才会产生子代理消息，前端据此区分 chip 与空抽屉。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_type: Option<String>,
    #[serde(default)]
    pub background: bool,
    /// 嵌套子代理的父任务 id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
    #[serde(default)]
    pub depth: u32,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_uses: Option<i64>,
    /// 主线程派发该子代理时的初始 Prompt（resume 续跑时保留不覆盖）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// 子代理当前正在执行的最新工具动作短行（终态时清空）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    /// 子代理最近一次输出或工具活动的时间戳（毫秒），用于区分活跃与停滞。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<i64>,
    /// "native"（CLI 原生子代理）| "delegated"（MCP 跨引擎委托子会话）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// 委托子会话的引擎："claude" | "codex" | "antigravity"。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// 委托子会话的 AiSession ID（抽屉/安卓据此拉取与交互）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_session_id: Option<String>,
    /// 委托角色："implementation" | "research" | "review" | "design" | "test" | "general"。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub has_pending_approval: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub worktree_isolated: bool,
    /// 所属编排逻辑任务（仅编排派发的尝试携带）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_no: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_base_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_state: Option<String>,
}

/// 已落盘的图片附件。消息与排队项只保存元数据，不内嵌 base64，
/// 避免会话 JSON 与实时推送帧被大图撑爆。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiImage {
    /// 服务端绝对路径（位于 dataPath/ClientData/ai-images）。
    pub path: String,
    /// MIME 类型（image/png、image/jpeg 等）。
    pub media_type: String,
    /// 原始文件名，仅用于展示。
    #[serde(default)]
    pub name: String,
}

/// 发送时客户端提交的图片：base64 正文，服务端解码落盘后替换为 [AiImage]。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendAiImage {
    /// base64 编码的图片数据；兼容带 `data:<mime>;base64,` 前缀的写法。
    pub data: String,
    pub media_type: String,
    #[serde(default)]
    pub name: String,
}

/// 会话中途切换供应商或模型的记录：从哪一段开始由 `createdAt` 标定。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct ModelSwitch {
    pub from_provider: Option<String>,
    pub from_model: Option<String>,
    pub to_provider: Option<String>,
    pub to_model: Option<String>,
}

/// ACP 动态配置项的可选值（模型、模式、推理强度等）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigOptionChoice {
    pub value: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// ACP 会话下发的动态配置项，客户端据此渲染热切换下拉。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigOption {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub current_value: String,
    #[serde(default)]
    pub options: Vec<AiConfigOptionChoice>,
}

/// 会话内通过 ACP `session/set_config_option` 热更新配置项。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetAiConfigOption {
    pub config_id: String,
    pub value: String,
}

/// `system/init` 提供的命令清单，随会话启动刷新。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct SlashCatalog {
    /// 已安装的 Skill（含插件带来的）；是 slash_commands 的子集。
    pub skills: Vec<String>,
    /// 内建命令 ∪ 全部 Skill。
    pub slash_commands: Vec<String>,
    /// 纯 TUI 命令（doctor / color / focus / reload-plugins），对话中不可用。
    pub terminal_slash_commands: Vec<String>,
    /// 斜杠命令与 Skill 的描述映射（键为不带前导 `/` 的命令名）。
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub descriptions: std::collections::BTreeMap<String, String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiApproval {
    pub id: String,
    pub method: String,
    pub details: serde_json::Value,
}

/// 回合进行中收到的排队消息：当前回合结束后按序自动发送（与 PC 终端排队一致）。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingInput {
    pub text: String,
    pub request_id: String,
    /// 排队期间保留图片附件，出队时与文本一起交给 CLI。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<AiImage>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSession {
    pub id: String,
    pub title: String,
    pub provider: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub provider_name: Option<String>,
    pub project_path: String,
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub status: String,
    pub messages: Vec<AiMessage>,
    pub approvals: Vec<AiApproval>,
    pub error: Option<String>,
    /// 会话创建时刻（毫秒）：底部状态栏据此显示运行时长。旧会话缺省为 0。
    #[serde(default)]
    pub created_at: i64,
    pub updated_at: i64,
    pub revision: u64,
    /// 最近一次任务结束的版本；客户端断线后仍能识别已经错过的完整回合。
    #[serde(default)]
    pub result_revision: u64,
    #[serde(default)]
    pub usage: Option<AiUsage>,
    /// Codex 累计快照的恢复基线，只在私有会话文件中保存。
    #[serde(default, skip_serializing)]
    pub usage_checkpoint: Option<AiTokenUsage>,
    // 不向客户端暴露内部线程、账户归属和请求去重信息。
    #[serde(default, skip_serializing)]
    pub owner: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing)]
    pub request_ids: Vec<String>,
    #[serde(default, skip_serializing)]
    pub agent_selection_requests: std::collections::HashMap<String, Vec<AgentSelection>>,
    /// 私有派发交接快照：主会话按 requestId、执行子会话按 taskId 索引，不发送给客户端。
    #[serde(default, skip_serializing)]
    pub delegation_contexts: std::collections::HashMap<String, AiDelegationContext>,
    /// 排队待发消息（非空时对客户端可见，手机端据此显示「N 条排队中」）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_inputs: Vec<PendingInput>,
    /// 回合失败或中断后自动暂停排队出队，等待用户点击继续、合并发送或发新消息解除。
    #[serde(default, skip_serializing_if = "is_false")]
    pub queue_paused: bool,
    /// `/` 补全清单，来自 `system/init`，随会话启动自动刷新。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slash_catalog: Option<SlashCatalog>,
    /// 会话当前任务清单（TodoWrite 全量快照的直接投影）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub todos: Vec<AiTodo>,
    /// 本轮派发过的子代理状态（`task_started` / `task_updated` / `task_notification`）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agents: Vec<AiAgent>,
    /// 主线程当前思考的实时快照（不落盘、不入聊天记录）：见 [`AiThinking`]。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<AiThinking>,
    /// Claude 在回合结束后预测的下一步提示词（`prompt_suggestion` 事件）：前端展示为可点击建议。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_suggestion: Option<String>,
    /// 本会话发生过的上下文压缩次数（Claude compact / Codex thread compact）。
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub compactions: u32,
    /// 桌面端是否正打开着该会话（运行时状态，不落盘）：手机「已打开」据此同步服务端。
    /// 生产路径由 `ai_chat_service::list` / `get` 按桌面端上报的集合实时填充。
    #[serde(default)]
    pub desktop_open: bool,
    /// ACP 动态配置项（模型、模式、推理强度等），非 ACP 会话为空。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config_options: Vec<AiConfigOption>,
    /// Plan 只读规划模式开关（Claude `--permission-mode plan` / ACP mode 热切）。
    #[serde(default, skip_serializing_if = "is_false")]
    pub plan_mode: bool,
    /// 会话级执行权限覆盖（`default` / `acceptEdits` / `bypassPermissions`；None 表示沿用全局默认）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    /// 跨引擎交接（Mid-thread Handoff）待注入给新引擎的上下文摘要，首轮发送后自动消费清空。
    #[serde(default, skip_serializing)]
    pub pending_handoff_context: Option<String>,
    /// 从其它会话某轮分叉而来时的来源元信息。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<AiForkOrigin>,
    /// 单会话独立 Git Worktree 隔离信息（非多 Agent 编排）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<AiWorktreeInfo>,
    /// 分叉自父会话时的父 CLI 线程 ID：首轮使用 `--resume <id> --fork-session`，之后清空。
    #[serde(default, skip_serializing)]
    pub fork_from_thread_id: Option<String>,
    /// 每轮用户消息发送前记录的 Git tree 哈希（message_id -> tree_hash），供 Rewind 可选恢复文件。
    #[serde(default, skip_serializing)]
    pub turn_checkpoints: std::collections::HashMap<String, String>,
    /// 各引擎在当前逻辑会话中的原生线程留存（仅服务端持久化，不下发客户端）。
    #[serde(default, skip_serializing)]
    pub provider_threads: std::collections::HashMap<String, ProviderThreadState>,
    /// 本 session 是由哪个父会话通过 MCP 委托创建的子会话。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegated_from: Option<AiDelegationOrigin>,
    /// 委托子会话默认不在顶层会话列表铺开，归组在父会话下方。
    #[serde(default, skip_serializing_if = "is_false")]
    pub hidden_in_list: bool,
    /// 父会话关联的持久任务编排摘要投影（无编排的旧会话缺省）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orchestration: Option<crate::models::orchestration::AiOrchestrationSummary>,
}

/// 各引擎在当前逻辑会话中的原生线程留存状态。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderThreadState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// 该引擎最后一次看到的主线程 messages 长度游标，用于切回时计算增量上下文。
    #[serde(default)]
    pub last_seen_msg_count: usize,
}

/// 模式 A：随发送消息原子附带的跨引擎接力目标。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnHandoffTarget {
    /// "claude" | "codex" | "antigravity"
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub use_default_selection: bool,
}

/// 单条消息中的一组派发配置；同一引擎可有多个不同模型的配置并行派发，相同引擎和模型的提及共用一项。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSelection {
    pub agent: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// 冻结首次派发时的主会话配置与原始需求，供结果回流后的新阶段交接。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiDelegationContext {
    pub main_target: AgentSelection,
    /// 原始用户显式选择优先于主控默认配置，跨阶段保留。
    #[serde(default)]
    pub requested_targets: Vec<AgentSelection>,
    pub original_request: Option<PendingInput>,
    #[serde(default)]
    pub predecessor_session_ids: Vec<String>,
    #[serde(default)]
    pub predecessor_worktrees: std::collections::HashMap<String, AiWorktreeInfo>,
}

/// 委托子会话的父子谱系信息。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiDelegationOrigin {
    pub parent_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_title: Option<String>,
    /// 对应父会话 `AiAgent.task_id`
    pub task_id: String,
    /// "implementation" | "research" | "review" | "design" | "test" | "general"
    pub role: String,
    /// "async" | "wait"（wait 超时或遇审批时升级为 "async"）
    pub wake_mode: String,
    /// 防重复唤醒确认位
    #[serde(default)]
    pub result_acked: bool,
    /// 幂等派发去重键
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_request_id: Option<String>,
    /// 持久编排聚合引用（旧委托缺省）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orchestration_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_no: Option<u32>,
}

/// 分叉来源元数据：前端据此在顶部展示可点击的「分叉自：…」跳转链接。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiForkOrigin {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
    pub message_id: String,
}

/// 单会话 Git Worktree 隔离信息。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiWorktreeInfo {
    pub branch: String,
    pub path: String,
    pub origin_repo: String,
    /// 创建 Worktree 时主仓库所在基线分支，供一键合并前校验主仓库未切错分支。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    /// 创建前显式解析的起始提交 SHA（旧数据缺省，只读回退 baseBranch/HEAD）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    /// 准备阶段：created | initialized | agent_started | active | cleanup_blocked ...
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unmerged: Option<bool>,
}

fn is_zero_u32(value: &u32) -> bool { *value == 0 }

/// 实时帧里子代理摘要只保留的预览字符数。完整摘要是子代理的长篇任务结果
/// （常见几十 KB），而实时帧按流式节奏反复下发；全量重发会让单帧膨胀到
/// 几十 KB，在 Tauri `eval` 投递链路上堆积成 GB 级的内存。完整摘要仍可从
/// `get` / 历史会话快照读取，界面只在 chip 的 title 里用它的开头。
const AGENT_SUMMARY_PREVIEW_CHARS: usize = 240;
const AGENT_PROMPT_PREVIEW_CHARS: usize = 2000;

fn trim_preview(slot: &mut Option<String>, limit: usize) {
    let Some(text) = slot.as_ref() else { return };
    let mut chars = text.chars();
    let preview: String = chars.by_ref().take(limit).collect();
    if chars.next().is_some() {
        *slot = Some(format!("{preview}…"));
    }
}

impl AiSession {
    /// 剥离实时帧不需要的大字段：子代理 `summary` 与 `prompt` 限制在预览长度内。
    /// 流式更新（Tauri emit / WS update / 会话列表）统一走这里，完整快照保持原样。
    pub fn trim_realtime_payload(&mut self) {
        for agent in &mut self.agents {
            trim_preview(&mut agent.summary, AGENT_SUMMARY_PREVIEW_CHARS);
            trim_preview(&mut agent.prompt, AGENT_PROMPT_PREVIEW_CHARS);
        }
    }

    /// 剥离账号级通知与精简列表不需要的大字段，仅保留任务提醒与列表展示所需元数据，
    /// 避免后台长连接和轮询在夜间待机时消耗大量流量。
    pub fn trim_notification_payload(&mut self) {
        self.slash_catalog = None;
        self.config_options.clear();
        self.todos.clear();
        self.agents.clear();
        self.thinking = None;
        self.prompt_suggestion = None;
        self.pending_inputs.clear();
    }

    /// 通知连接只读取元数据，不复制或传输整段对话历史。
    pub fn metadata(&self) -> Self {
        Self {
            id: self.id.clone(), title: self.title.clone(), provider: self.provider.clone(),
            provider_id: self.provider_id.clone(), provider_name: self.provider_name.clone(),
            project_path: self.project_path.clone(), model: self.model.clone(),
            reasoning_effort: self.reasoning_effort.clone(), status: self.status.clone(),
            messages: Vec::new(), approvals: self.approvals.clone(), error: self.error.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at, revision: self.revision, result_revision: self.result_revision,
            usage: self.usage.clone(), usage_checkpoint: None, owner: self.owner.clone(),
            thread_id: None, request_ids: Vec::new(), agent_selection_requests: Default::default(), delegation_contexts: Default::default(),
            // 排队消息是客户端可见的元数据：实时帧需要它来刷新「N 条排队中」。
            pending_inputs: self.pending_inputs.clone(), queue_paused: self.queue_paused,
            slash_catalog: self.slash_catalog.clone(),
            // 任务清单与子代理状态是底部面板的实时数据源，必须随每一帧下发；
            // 思考快照同理（流式中每秒都在变，长回合靠它判断模型仍在推进）。
            todos: self.todos.clone(),
            agents: self.agents.clone(),
            thinking: self.thinking.clone(),
            prompt_suggestion: self.prompt_suggestion.clone(),
            compactions: self.compactions,
            desktop_open: self.desktop_open,
            config_options: self.config_options.clone(),
            plan_mode: self.plan_mode,
            permission_mode: self.permission_mode.clone(),
            pending_handoff_context: None,
            forked_from: self.forked_from.clone(),
            worktree: self.worktree.clone(),
            fork_from_thread_id: None,
            turn_checkpoints: std::collections::HashMap::new(),
            provider_threads: std::collections::HashMap::new(),
            delegated_from: self.delegated_from.clone(),
            hidden_in_list: self.hidden_in_list,
            orchestration: self.orchestration.clone(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAiSession {
    pub provider: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    pub project_path: String,
    pub model: Option<String>,
    /// Codex 启动项指定的推理档位，省略时沿用供应商配置。
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    /// 从 CLI 历史会话恢复：绑定历史线程并预填最近消息，项目以历史会话所在目录为准。
    #[serde(default)]
    pub resume_session_id: Option<String>,
    /// 是否以 Plan 只读规划模式启动会话。
    #[serde(default)]
    pub plan_mode: bool,
    /// 是否为本会话创建独立的 Git Worktree 工作副本。
    #[serde(default)]
    pub use_worktree: bool,
    /// 自定义 Worktree 分支名（省略时自动生成 `tb/<short-id>`）。
    #[serde(default)]
    pub worktree_branch: Option<String>,
    /// 新会话初始执行权限（default / acceptEdits / bypassPermissions），省略沿用全局默认。
    #[serde(default)]
    pub permission_mode: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendAiMessage {
    pub text: String,
    pub request_id: String,
    /// 原生插话：直接把消息交给运行中的 CLI 进程，由它选择合适节点接收；
    /// 默认排队，等当前回合任务全部完成后由服务端写入同一个 CLI 进程。
    #[serde(default)]
    pub steer: bool,
    /// 随消息发送的图片（base64）：服务端落盘后转为 [AiImage]。
    #[serde(default)]
    pub images: Vec<SendAiImage>,
    /// 模式 A：行首 `@agent` 触发时随消息原子附带的跨引擎接力目标。
    #[serde(default)]
    pub target_handoff: Option<TurnHandoffTarget>,
    #[serde(default)]
    pub agent_selections: Vec<AgentSelection>,
}

/// 发送确认：精简模式仅携带会话元数据与请求标识，正文通过 WS 与 GET 同步。
/// 未选择精简模式的旧客户端仍收到完整会话。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendAiMessageResult {
    #[serde(flatten)]
    pub session: AiSession,
    pub request_id: String,
}

/// 把指定排队消息立即插话到当前回合（worker 已退出时按选中消息启动新回合）。
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FlushAiQueue {
    pub request_id: Option<String>,
}

/// 只修改尚未出队的消息，保留请求标识与排队顺序。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAiPendingInput {
    pub text: String,
}

/// 历史来源由服务端索引决定，客户端只选择继续对话所用的供应商和模型。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeCodexHistory {
    #[serde(default)]
    pub provider_id: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerAiApproval {
    pub approval_id: String,
    pub decision: String,
    #[serde(default)]
    pub answers: serde_json::Value,
    /// 拒绝或要求修改规划时的内联文字反馈。
    #[serde(default)]
    pub feedback: Option<String>,
    /// 审批时顺带切换的模式覆盖（如 "acceptEdits" / "default" / "plan"）。
    #[serde(default)]
    pub mode_override: Option<String>,
}

/// 切换 Plan 模式请求体。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetAiPlanMode {
    pub enabled: bool,
}

/// 会话级快捷指令（compact / clear）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSessionCommand {
    pub command: String,
}

/// 会话回溯到某条消息之前。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindAiSession {
    pub message_id: String,
    #[serde(default)]
    pub revert_files: bool,
}

/// 从指定消息处分叉新会话。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkAiSession {
    pub up_to_message_id: String,
}


/// 手机首页可用的供应商/模型目录，绝不包含密钥与 API 凭据。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiCatalog { pub providers: Vec<AiProviderOption> }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderOption {
    pub id: String,
    pub agent: String,
    pub name: String,
    pub is_default: bool,
    pub models: Vec<AiModelOption>,
    /// Codex 启动项；旧客户端继续使用每个模型只包含默认档位的 models。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub model_variants: Vec<AiModelOption>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModelOption {
    pub id: String,
    pub label: String,
    pub effort: String,
}

/// 对外输入量统一包含缓存；缓存与推理是组成部分，不能再叠加到总数上。
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiTokenUsage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_read_input_tokens: Option<u64>,
    pub cache_creation_input_tokens: Option<u64>,
    pub reasoning_output_tokens: Option<u64>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiContextUsage {
    pub used_tokens: Option<u64>,
    pub window_tokens: Option<u64>,
    pub basis: String,
    pub used_source: Option<String>,
    pub window_source: Option<String>,
    pub updating: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiTurnUsage {
    #[serde(flatten)]
    pub tokens: AiTokenUsage,
    pub state: String,
    /// 本轮开始与结束时刻（毫秒）。结束时刻只有在本轮真正收尾后才写入，
    /// 前端据此计算平均输出速度；运行中不显示速度。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiSessionUsage {
    #[serde(flatten)]
    pub tokens: AiTokenUsage,
    pub coverage: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiUsage {
    pub context: AiContextUsage,
    pub last_turn: Option<AiTurnUsage>,
    pub session_total: AiSessionUsage,
}
