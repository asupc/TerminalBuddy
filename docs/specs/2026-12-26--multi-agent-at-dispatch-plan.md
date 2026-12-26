# 同会话 `@指定 Agent` 任务派发与多 Agent 进度总览实施计划

> **文档性质**：面向研发与 AI 编码代理的权威实施规格与分阶段落地计划  
> **日期**：2026-12-26  
> **适用范围**：TerminalBuddy 原生 AI 会话（Rust 后端 `src-tauri/` + PC 桌面/完整 Web 前端 `src/components/agent-chat/` + Android 客户端 `android/`）  
> **参考原型**：[`design/multi-agent-dispatch/index.html`](../../design/multi-agent-dispatch/index.html)（静态可交互 UI 原型，不参与构建）  
> **参考调研**：借鉴 [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) 的 `@model` 提及芯片 + 内部 MCP `delegate_task` 编排与跨引擎增量交接架构，按 TerminalBuddy 的 Rust/Axum/React/Compose 栈做轻量化重构。

---

## 0. 实施前必读约束（仓库硬规范）

执行本计划的开发者或模型必须严格遵守仓库 [`AGENTS.md`](../../AGENTS.md) 与 [`docs/architecture.md`](../architecture.md)：

1. **禁止触碰退役目录**：不要改动或重新接入 `terminal-buddy/web/`；手机/桌面浏览器使用 `terminal-buddy/src/` 完整网页构建。
2. **Rust 双 Feature 互斥与兼容**：`desktop`（默认）与 `server` feature 互斥。本计划所有新增/修改后端模块必须全部放在共享路径，使用 `crate::runtime` 的 `AppHandle` / `Emitter` / `async_runtime`，禁止引入 Tauri 桌面专属依赖；提交前必须同时通过 `cargo check` 与 `cargo check --no-default-features --features server`。
3. **命令与路由同步**：新增或修改任何 Tauri 命令必须同步 `commands/` → `commands/mod.rs` → `desktop.rs::generate_handler!` → `web/handlers/desktop_dispatch.rs`（以及 Android 需要的 REST `/api/ai/...`），并运行 `python scripts/check-invoke-coverage.py` 验证覆盖率。
4. **数据安全与持久化**：数据落盘必须走 `PathService::require_data_dir()` + `atomic_file::atomic_write`，禁止用回退的 `get_data_dir()` 写入；阻塞 I/O 在命令侧走 `commands::claude_task`，在 axum handler 走 `tokio::task::spawn_blocking`。
5. **协议与 JSON 约定**：Rust/TS/Kotlin 全部新增字段使用 `camelCase`，且 Rust 端强制加 `#[serde(default, skip_serializing_if = "...")]` 保证 100% 向后兼容旧 `AiSessions/*.json` 与旧版 Android 客户端。
6. **前端规范**：UI 文案全部使用简体中文；TS 严格模式开启 `strict`、`noUnusedLocals`、`noUnusedParameters`；共享偏好走 `readClientData`/`writeClientData`，不新增用于共享状态的 `localStorage` 键。

---

## 1. 目标与核心产品契约

实现在**同一个原生 AI 会话**内通过 `@` 指定不同引擎/模型（Claude / Codex / Antigravity）协同完成复杂任务（例如：**Claude 做计划 → Antigravity 做实施 → Codex 做验证审核**），并能在同一会话内实时查看总进度与各个 Agent 的工作状态。

### 双模式交互契约（核心边界）

| 模式 | 触发条件 | 后端行为 | 典型用法 |
| --- | --- | --- | --- |
| **模式 A：行首 `@agent` 显式接力（Turn Handoff）** | 用户消息以 `@claude` / `@antigravity` / `@codex`（可选 `:model`）开头，且未切换为「句中派发」 | 后端在 `ai_chat_service::send()` 入口先原子执行跨引擎交接（复用目标引擎历史 `thread_id` + 增量上下文打包），再投递去掉前缀的正文 | 回合 1 让 Claude 写方案 → 回合 2 敲 `@antigravity 按方案实施` → 回合 3 敲 `@codex 审查本次改动` |
| **模式 B：句中 `@agent` 自主派发（MCP Delegation）** | 用户消息句中包含 `agent:<provider>(/<model>)?` 芯片（或用户点击横幅「改为句中派发」） | **不切换主会话引擎**；主控 Agent 解析目标标识，通过本机 Loopback MCP 工具 `tb_delegate_task` 启动目标引擎的独立可交互子会话；子会话结束后服务端自动唤醒主会话串联下一阶段 | 一句话驱动三阶段：“先给方案，确认后派发给 `@antigravity` 实施，完成后交给 `@codex` 审核验证” |

### 分阶段交付总览

建议拆分为 **3 个独立可合并、可验收的 PR**：
- **PR 1（Phase 1）**：模式 A 行首 `@agent` 显式接力 + `provider_threads` 多引擎原生线程留存与增量交接 + Antigravity 斜杠消毒 + `@` 补全分组与消息引擎徽章。
- **PR 2（Phase 2）**：模式 B 本机 Loopback 6 工具 MCP 编排服务 + 三引擎 MCP/指令注入 + 父子 `AiSession` 自动唤醒与权限不升级 + 顶部 Mission HUD 进度看板 + 可交互 `AgentDrawer` + Android 子会话跳转。
- **PR 3（Phase 3）**：子任务 Worktree 隔离（`isolation: "worktree"`）+ 账号级并发限流保护 + 子会话审批/提问推送上浮 + 快捷编排模板。

---

## 2. Phase 1 详细实施计划（显式 `@agent` 接力 + 增量交接）

> **验收目标**：同一会话内可连续以 `@claude` → `@antigravity` → `@codex` → `@claude` 切换引擎发送消息；切回 Claude 时复用原 Claude `thread_id` 且仅注入增量上下文；Antigravity 不会误触发历史中的 `/command`；PC/Web/Android 均正常工作。

### 2.1 Rust 模型与服务改造

#### 涉及文件
- `terminal-buddy/src-tauri/src/models/ai_chat.rs`
- `terminal-buddy/src-tauri/src/services/ai_chat_service/mod.rs`
- `terminal-buddy/src-tauri/src/services/ai_chat_service/session_ops.rs`
- `terminal-buddy/src-tauri/src/services/ai_chat_service/runtime.rs`
- `terminal-buddy/src-tauri/src/services/ai_chat_service/providers.rs`
- `terminal-buddy/src-tauri/src/web/handlers/ai_chat_handler.rs`
- `terminal-buddy/src-tauri/src/web/server.rs`

#### 1) 数据模型新增（`models/ai_chat.rs`）

```rust
/// 各引擎在当前逻辑会话中的原生线程留存状态（仅服务端持久化，不下发客户端）。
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
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnHandoffTarget {
    /// "claude" | "codex" | "antigravity"
    pub agent: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}
```

扩展现有结构：
- `AiSession` 新增：
  - `#[serde(default, skip_serializing)] pub provider_threads: std::collections::HashMap<String, ProviderThreadState>`（同步更新 `AiSession::metadata()`、`mod.rs` 持久化投影结构体以及所有初始化构造点）
- `AiMessage` 新增：
  - `#[serde(default, skip_serializing_if = "Option::is_none")] pub agent_provider: Option<String>`（仅在助手消息创建时填入当前 `data.provider`，用于前端在多引擎会话中渲染引擎徽章）
- `SendAiMessage` 新增：
  - `#[serde(default)] pub target_handoff: Option<TurnHandoffTarget>`

#### 2) 多引擎线程保留与增量交接逻辑（`session_ops.rs`）

修改 `handoff_provider()`（当前约 L1749–L1848）及辅助函数 `build_handoff_context()`（L1714–L1745）：

1. **切离旧引擎时存档游标**：
   ```rust
   data.provider_threads.insert(
       before.provider.clone(),
       ProviderThreadState {
           thread_id: before.thread_id.clone(),
           provider_id: before.provider_id.clone(),
           model: before.model.clone(),
           last_seen_msg_count: before.messages.len(),
       },
   );
   ```
2. **切入目标引擎时尝试恢复旧原生线程**：
   - 查询 `let saved = data.provider_threads.get(&target).cloned();`
   - 若 `saved` 存在有效 `thread_id` 且 `saved.last_seen_msg_count <= data.messages.len()`：
     - 恢复 `data.thread_id = saved.thread_id;`
     - `is_delta = true`，仅取 `&data.messages[saved.last_seen_msg_count..]` 构造**增量交接上下文**；若区间内无任何实质用户/助手/工具消息，则 `pending_handoff_context = None`（无需重复注入）。
   - 否则：
     - `data.thread_id = None;`
     - `is_delta = false`，按全量预算打包（原始首条需求 + 近期文件变更/工具摘要 + 最近对话）。
3. **升级 `build_handoff_context()` 内容与预算**：
   - 预算上限提升至 `MAX_TOTAL_CHARS = 14_000`（原为 6,500）。
   - 新增「近期工具操作摘要」小节：扫描范围内 `role == "tool"` 且非 `todo` 的消息，提取前 12 条去重工具动作首行（如 `Edit path/to/file.rs`、`Bash cargo test`），帮助新引擎快速知晓前任引擎改了哪些文件。
   - **Antigravity 斜杠命令消毒函数** `sanitize_slash_commands_for_acp(text: &str) -> String`：当 `target_agent == "antigravity"` 时，对交接上下文正文内位于行首或空白后的 `/<token>`（不含路径二次斜杠如 `/a/b`）插入零宽连字 `\u{2060}`（变为 `/\u{2060}<token>`），防止 `agy acp` 误把历史里的 `/compact`、`/plan` 当成当前指令执行。
4. **重置游标的边界清理**：
   - 在 `run_command("clear")` 与 `rewind()` 中必须同时清空 `data.provider_threads.clear()`，防止清理/回溯后切回旧引擎复活已撤销的历史上下文。

#### 3) 原子「行首接力 + 发送」（`ai_chat_service/mod.rs::send`）

在 `send(id, owner, input)` 开头检查 `input.target_handoff`：
- 若 `Some(target)`：
  1. 若会话当前处于运行/审批态（非 `idle | forceStopped | interrupted | error`），直接返回明确错误 `"当前回合仍在运行，请等待结束或停止后再使用 @ 切换引擎"`（避免排队消息暗中切引擎引发状态错乱）。
  2. 先调用 `handoff_provider(id, owner, &target.agent, target.provider_id.as_deref().unwrap_or(""), target.model.as_deref().unwrap_or(""))?`；若未指定 `provider_id`，自动选用该 `agent` 的默认供应商。
  3. 交接成功后再按原流程投递 `input.text` 与 `input.images`。
- 同时在 `web/server.rs` 补齐 REST 路由 `POST /api/ai/sessions/{id}/handoff`（供 Android 端直接调用，复用 `handoff_provider`，保持与桌面 `ai_session_handoff` 行为一致）。

#### 4) 助手消息打标（`runtime.rs` / `providers.rs` / `stream_events.rs`）

- 凡新建 `role == "assistant"` 的 `AiMessage`，统一写入 `agent_provider: Some(data.provider.clone())`。

---

### 2.2 PC 桌面 / 完整 Web 前端改造（Phase 1）

#### 涉及文件
- `terminal-buddy/src/services/tauri/aiChat.ts`（或导出 `AiSession`/`AiMessage`/`SendAiMessage` 的对应文件）
- `terminal-buddy/src/components/agent-chat/MentionCompletions.tsx`
- `terminal-buddy/src/components/agent-chat/ChatComposer.tsx`
- `terminal-buddy/src/components/agent-chat/NativeChatPage.tsx`
- `terminal-buddy/src/components/agent-chat/userMessageRich.ts`
- `terminal-buddy/src/components/agent-chat/UserMessageRichContent.tsx`
- `terminal-buddy/src/components/agent-chat/AgentMessageList.tsx`
- `terminal-buddy/src/components/agent-chat/AgentChat-composer.css` / `AgentChat-messages.css`

#### 实施要点
1. **TS 类型同步**：
   - `AiMessage` 新增 `agentProvider?: 'claude' | 'codex' | 'antigravity' | null;`
   - `SendAiMessage` 新增 `targetHandoff?: { agent: 'claude' | 'codex' | 'antigravity'; providerId?: string; model?: string } | null;`
2. **`MentionCompletions.tsx` 分组重构**：
   - 将单一 `items: WorkspaceFileMatch[]` 升级为区分联合项 `MentionCandidate = { kind: 'agent'; agent: 'claude' | 'codex' | 'antigravity'; providerId?: string; model?: string; label: string; subLabel: string } | { kind: 'file'; file: WorkspaceFileMatch }`。
   - **排序防噪音规则**（参考 T3 Code）：
     - `query === ""`（刚敲 `@`）：仅展示 3 个顶层引擎默认项（`Claude`、`Antigravity`、`Codex`）+ 工作区文件，避免几十个模型挤走文件补全。
     - `query.length >= 2`：从 `aiCatalog()` 缓存中按前缀/词首匹配具体供应商 + 模型（最多 6 条），支持 `:` 切词（如 `@codex:5.4`、`@agy:pro`）。
   - 渲染两个清晰分组标题：「Agent / 模型」与「项目文件」，键盘 `↑/↓/Enter/Tab/Esc` 跨分组连续导航。
3. **行首 `@agent` 识别与提示横幅（`NativeChatPage.tsx` + `ChatComposer.tsx`）**：
   - 解析草稿：若草稿以 `/^@(claude|antigravity|codex)(?::([^\s]+))?\s+/i` 开头且用户未点「仅作为文本提及」，则在输入框顶部渲染模式 A 提示横幅：
     - `⇄ 发送时将自动交接至 <目标引擎>（保留当前引擎原线程）` + `[仅作为文本提及]` 按钮。
   - 发送时：若命中模式 A，剥离行首 `@agent[:model] ` 前缀，将 `{ agent, providerId, model }` 填入 `targetHandoff` 提交给 `aiSessionSend`；同时在用户气泡展示前保留可读的引擎标记或由 `model_switch` 分隔条承接。
4. **用户消息与助手消息渲染**：
   - `userMessageRich.ts` 的 `UserBodySegment` 新增 `kind: 'agent'`，支持匹配行首 `@claude|@antigravity|@codex` 与句中 `agent:<provider>(/<model>)?`；
   - `UserMessageRichContent.tsx` 的 `RichBadgeKind` 新增 `'agent'`，复用 `RichHoverTrigger` + `AgentIcon` 渲染引擎彩色徽章；
   - `AgentMessageList.tsx`：当会话中出现过 `modelSwitch` 或存在多引擎 `agentProvider` 时，在每条助手消息头部渲染紧凑引擎徽章（`AgentIcon` + 引擎名）。

---

### 2.3 Android 端改造（Phase 1）

- `android/app/src/main/java/com/terminalbuddy/android/data/AiModels.kt`：
  - `AiMessage` 新增 `val agentProvider: String? = null`
  - 新增 `AiTurnHandoffTarget(val agent: String, val providerId: String? = null, val model: String? = null)` 并在发送请求 DTO 中新增 `val targetHandoff: AiTurnHandoffTarget? = null`
- `AiConversationScreen.kt`：
  - `@` 补全顶部增加 `Claude / Antigravity / Codex` 三项快捷芯片；
  - 检测到行首 `@agent` 时在输入框上方显示轻量接力横幅并在发送时填充 `targetHandoff`；
  - 助手消息气泡左上角复用现有 `AiAgentLogo` 展示 `agentProvider`。

---

### 2.4 Phase 1 单元测试与验收标准

- **Rust 单测（`ai_chat_service/tests.rs`）**：
  1. `handoff_preserves_provider_threads_and_builds_delta_on_return`：验证 `Claude (3 msgs) → Antigravity (2 msgs) → Claude` 恢复 Claude 原 `thread_id` 且交接上下文仅含中间 2 条增量而非重复全量。
  2. `handoff_sanitizes_slash_commands_for_antigravity`：验证目标为 `antigravity` 时 `/compact` 被转为 `/\u{2060}compact`，但文件路径 `src/a/b.rs` 不被破坏。
  3. `clear_and_rewind_reset_provider_threads`：验证 `/clear` 和 `rewind` 清空 `provider_threads`。
  4. `send_with_target_handoff_switches_atomically_and_rejects_when_busy`：验证空闲原子切换+发送，运行中返回明确错误。
- **验证命令**：
  - `terminal-buddy/src-tauri/`：`cargo test --lib ai_chat_service`、`cargo check`、`cargo check --no-default-features --features server`
  - `terminal-buddy/`：`npx tsc --noEmit`、`python scripts/check-invoke-coverage.py`
  - `android/`：`.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug`

---

## 3. Phase 2 详细实施计划（本地 6 工具 MCP + 父子自动唤醒 + Mission HUD + 可交互抽屉）

> **验收目标**：用户在 Claude 主会话内发一条含 `agent:antigravity/...` 和 `agent:codex/...` 的指令 → Claude 自动通过 MCP `tb_delegate_task` 派发 Antigravity 子会话 → 用户在顶部 Mission HUD 与右侧可交互抽屉实时查看进度、批准命令或插话 → Antigravity 完成后服务端自动唤醒 Claude → Claude 自动派发 Codex 审核 → Codex 完成后唤醒 Claude 输出最终总结。

### 3.1 Rust 父子会话谱系与子代理模型扩展

#### 涉及文件
- `terminal-buddy/src-tauri/src/models/ai_chat.rs`
- `terminal-buddy/src-tauri/src/services/ai_chat_service/mod.rs`

#### 新增结构与字段（全部 `#[serde(default, skip_serializing_if = "...")]`）

```rust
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
}
```

扩展现有结构：
- `AiSession` 新增：
  - `#[serde(default, skip_serializing_if = "Option::is_none")] pub delegated_from: Option<AiDelegationOrigin>`
  - `#[serde(default, skip_serializing_if = "is_false")] pub hidden_in_list: bool`（委托子会话默认 `true`，归组在父会话下；`AiSession::metadata()` 必须保留 `delegated_from` 与 `hidden_in_list` 供侧边栏分组渲染）
- `AiAgent` 新增：
  - `#[serde(default, skip_serializing_if = "Option::is_none")] pub origin: Option<String>`（`"native"` | `"delegated"`）
  - `#[serde(default, skip_serializing_if = "Option::is_none")] pub provider: Option<String>`（`"claude"` | `"codex"` | `"antigravity"`）
  - `#[serde(default, skip_serializing_if = "Option::is_none")] pub child_session_id: Option<String>`
  - `#[serde(default, skip_serializing_if = "Option::is_none")] pub role: Option<String>`
  - `#[serde(default, skip_serializing_if = "is_false")] pub has_pending_approval: bool`
  - `#[serde(default, skip_serializing_if = "is_false")] pub worktree_isolated: bool`
- `AiSystemNotice.kind` 扩展支持 `"delegationWake"`（除现有 `"compaction"` | `"approvalReceipt"` 外），用于父会话时间线渲染紧凑唤醒分隔条（携带 `detail` 与可选 `child_session_id` 字段）。
- `AiTodo` 新增可选字段 `#[serde(default, skip_serializing_if = "Option::is_none")] pub owner_agent: Option<String>`（用于 Mission HUD 跨 Agent 统一 Todo 清单归属展示）。

---

### 3.2 本机 Loopback MCP 服务设计

#### 新增文件
- `terminal-buddy/src-tauri/src/services/ai_orchestrator_mcp.rs`（Session Grant 注册表、权限校验、JSON-RPC 2.0 MCP 分发与 6 工具实现）
- `terminal-buddy/src-tauri/src/web/orchestrator_mcp_server.rs`（参照 `web/claude_hook_server.rs` 绑定 `127.0.0.1:<port>`，默认端口 `0` 由 OS 分配或由 `TERMINAL_BUDDY_MCP_PORT` 指定）

#### 启动与挂载点
- 在 `desktop.rs` 与 `server_main.rs` 中紧邻 `claude_hook_server` 启动 `orchestrator_mcp_server::bind()` + `tokio::spawn(orchestrator_mcp_server::run(...))`。
- 静态记录当前实际监听端口 `orchestrator_mcp_port() -> Option<u16>`。

#### 安全与鉴权（强制）
1. 仅绑定 `127.0.0.1`，绝不暴露到 `0.0.0.0`。
2. 每次原生会话 worker 启动时生成 32 字节 CSPRNG hex Token，注册 `McpSessionGrant { token, session_id, owner, project_path, depth }`；worker 退出时经 RAII guard (`Drop`) 自动注销。
3. 每次 `POST /mcp/orchestrator` 校验 `Authorization: Bearer <token>`；未授权返回 HTTP `401`。
4. **嵌套深度熔断**：`depth >= 2` 的子会话默认禁止再调用 `tb_delegate_task`（返回 `delegation_depth_exceeded` 错误），防止无限递归派发烧干额度。

#### MCP 协议实现最小集（Streamable HTTP JSON-RPC 2.0）
处理方法：
- `initialize` → 返回 `protocolVersion: "2025-06-18"`, `capabilities: { tools: {} }`, `serverInfo: { name: "terminal-buddy-orchestrator", version }`
- `notifications/initialized` → 返回 HTTP `202 Accepted`（空体）
- `tools/list` → 返回下方 6 个工具的精简 JSON Schema（**硬约束：6 个工具 JSON 总字节数必须 `< 5,000` bytes**，确保 Antigravity 等 ACP 客户端不截断！）
- `tools/call` → 在 `tokio::task::spawn_blocking` 中执行对应 handler，统一返回 MCP `CallToolResult { content: [{ type: "text", text: json_string }], isError }`

#### 6 个核心工具契约

| 工具名 | 输入 Schema（核心字段） | 返回体 | 关键行为约束 |
| --- | --- | --- | --- |
| `tb_capabilities` | `{ search?: string }` | `{ providers: [{ agent, providerId, name, isDefault, models: [{ id, label }] }] }` | 仅返回已配置可用的供应商与模型，绝不返回 API Key |
| `tb_delegate_task` | `{ task: string, target: { agent: "claude"\|"codex"\|"antigravity", providerId?: string, model?: string, reasoningEffort?: string }, title?: string, role?: "implementation"\|"research"\|"review"\|"design"\|"test"\|"general", isolation?: "shared"\|"worktree", mode?: "async"\|"wait", timeoutMs?: number, clientRequestId?: string }` | `{ taskId, childSessionId, status, summary?, hasPendingApproval, next? }` | ① 校验权限不升级；② `clientRequestId` 幂等查重；③ 创建独立子 `AiSession`（`project_path` 强制继承父会话）并在父 `AiSession.agents` 插入 `origin: "delegated"` 记录；④ `mode="async"` 立即返回 `next: "子任务完成后将自动唤醒本会话，请勿轮询，结束当前回合即可。"`；⑤ `mode="wait"` 最多等 `min(timeoutMs, 45_000)` ms，若超时或子任务进入 `approval` 状态，原子将 `wake_mode` 升级为 `"async"` 并返回当前状态 |
| `tb_task_status` | `{ taskId: string }` | `{ taskId, childSessionId, status, summary?, hasPendingApproval, next? }` | 读取到终态（`completed`/`failed`/`stopped`）时自动将 `result_acked = true` |
| `tb_task_cancel` | `{ taskId: string, reason?: string }` | `{ taskId, status: "stopped" }` | 停止子会话并级联停止其名下活跃子任务 |
| `tb_session_read` | `{ sessionId: string, offset?: number, limit?: number }` | `{ sessionId, total, messages: [{ role, text, createdAt }] }` | **安全校验**：仅允许读取同一 `owner` 且同 `project_path` 或同谱系的会话；单条正文截断至 `4,000` 字符（总返回 `< 8,000` 字节） |
| `tb_session_send` | `{ sessionId: string, text: string }` | `{ taskId, status, next }` | 仅允许向属于当前父会话的委托子会话发送续跑指令（拒绝原生只读子代理），重置 `result_acked = false` 重新挂载完成唤醒 |

#### 权限单调不升级硬校验（`assert_non_escalating`）

```rust
fn permission_rank(mode: Option<&str>) -> u8 {
    match mode {
        Some("bypassPermissions") => 3,
        Some("auto") => 2,
        Some("acceptEdits") => 1,
        _ => 0, // default / None
    }
}
```
规则：
1. 若父会话 `plan_mode == true`：
   - 子会话强制继承 `plan_mode = true`；
   - 若调用方传入 `role == Some("implementation")`，直接拒绝并返回错误：`"当前父会话处于 Plan 只读规划模式，无法派发实施类写入任务；请先请用户确认计划并退出 Plan 模式后再派发。"`
2. 子会话 `permission_mode` 强制取 `min(parent_rank, requested_rank)`，严禁高于父会话。

---

### 3.3 三引擎 MCP 注入与编排指令（`runtime.rs` + `ai_chat_acp.rs`）

#### 精简编排指令模板（`< 1,800` 字节，确保 Codex `< 4,000` 字节限制下绝不截断）

核心规则写入共享常量 `TB_ORCHESTRATION_INSTRUCTIONS`：
- 普通单引擎编码任务无需调用编排工具；同引擎轻量探索使用各自原生子代理。
- 当用户在消息中通过 `agent:<provider>/<model>` 或明确点名要求其他引擎（如 Antigravity / Codex / Claude）执行阶段任务时：
  1. 本会话首次派发前先调一次 `tb_capabilities` 确认可用模型，禁止静默换引擎或编造不存在的模型。
  2. 调用 `tb_delegate_task` 传入自包含的 `task` 任务书（子会话不继承父历史，需写清目标、方案、涉及文件与验收标准），默认 `mode: "async"`。
  3. 严禁轮询 `tb_task_status` 或 `sleep` 等待；遵循返回的 `next` 指示直接结束本回合，子任务完成后系统会自动唤醒本会话。
  4. 审核/复核默认新建 `tb_delegate_task(role: "review")`；需要让原实施子会话返工时，使用 `tb_session_send` 向其 `childSessionId` 续发。
  5. 若当前已是委托子会话，专注自己完成任务，不得再次派发子任务。

#### 各引擎注入细节

| 引擎 | 注入点 | 做法 | 清理与防护 |
| --- | --- | --- | --- |
| **Claude** | `runtime.rs` 启动分支 | ① 在临时目录生成 `tb-mcp-<session-id>-<worker-id>.json`（内容：`{"mcpServers":{"tb-orchestrator":{"type":"http","url":"http://127.0.0.1:<port>/mcp/orchestrator","headers":{"Authorization":"Bearer <token>"}}}}`），追加 `--mcp-config <path>`；② 追加 `--append-system-prompt <TB_ORCHESTRATION_INSTRUCTIONS>` | 进程退出时用 RAII guard 删除临时 JSON 文件 |
| **Codex** | `runtime.rs` 启动分支 | 追加 `-c mcp_servers.tb_orchestrator.url="http://127.0.0.1:<port>/mcp/orchestrator"`、`-c mcp_servers.tb_orchestrator.http_headers.Authorization="Bearer <token>"`、`-c developer_instructions=<TB_ORCHESTRATION_INSTRUCTIONS>` | 全程命令行覆盖，不改写用户 `~/.codex/config.toml` |
| **Antigravity (`agy acp`)** | `ai_chat_acp.rs::session_new_request` & `session_resume_request` + `runtime.rs` | ① 将 `mcpServers` 参数从 `[]` 改为传入 `[{ "type": "http", "name": "tb-orchestrator", "url": "...", "headers": [{ "name": "Authorization", "value": "Bearer ..." }] }]`；② 首轮 prompt 封装为 `<user_request>\n{prompt}\n</user_request>\n\n<tb_orchestration_instructions>\n{instructions}\n\n[TB {sha256_16}]\n</tb_orchestration_instructions>`（**`<user_request>` 必须前置**，因为 Antigravity 压缩只保留消息开头） | ① 前端/回放侧新增 `strip_tb_prompt_envelope()` 按 `[TB <sha256_16>]` 签名剥离信封；② 若实测某版本 `agy` 不支持 HTTP MCP，预留 `TERMINAL_BUDDY_ACP_MCP_BRIDGE` 开关回退本机 stdio 桥或 CLI 调用 |

---

### 3.4 父子会话生命周期、锁序与自动唤醒（新增 `ai_chat_service/delegation.rs`）

#### 严防死锁的锁序铁律（必须遵守！）
> **绝对禁止在持有父 `Cell.data` 锁期间去获取子 `Cell.data` 锁，反之亦然。**  
> 所有跨会话操作统一采用 **“锁 A 读取快照 → 释放 A → 锁 B 更新与落盘 → 释放 B → 触发 emit”** 的无嵌套锁模式。

#### 关键事件联动点
1. **子会话状态同步到父会话 `agents[]`**：
   - 在子会话状态流转（`running`、`approval`、`idle`、`error`、`interrupted`、`forceStopped`）及工具活动更新时，若 `data.delegated_from` 为 `Some(origin)`：
     - 异步/释放自身锁后更新父会话 `agents` 对应 `task_id` 的 `status`、`current_action`、`tool_uses`、`has_pending_approval`、`ended_at`、`duration_ms`、`summary` 并 `emit_update(parent_cell)`。
     - 当 `has_pending_approval` 从 `false` 变为 `true` 时，复用 `app_notification_service` 触发桌面/手机待审批通知（标题标明 `子任务「{name}」等待审批`）。
2. **子会话终态自动唤醒父会话（`on_child_settled_wake_parent`）**：
   - 触发条件：子会话进入终态（`idle` / `error` / `interrupted` / `forceStopped`）且 `origin.wake_mode == "async"` 且 `!origin.result_acked`。
   - 原子防重：先在子会话内标记 `origin.result_acked = true` 并落盘，再唤醒父会话（防止退出回调重复触发两次唤醒）。
   - 唤醒载荷构造：
     - 取子会话最后一条非空 `role == "assistant"` 正文作为 `result_text`。
     - 若 `result_text.len() <= 16_000` 字节：直接内联进唤醒 Prompt；否则截断前 1,200 字符并附 `完整结果请调用 tb_task_status({"taskId":"..."}) 或 tb_session_read({"sessionId":"..."})`。
   - 投递方式：
     - 向父会话写入一条 `AiMessage`（`role: "system"`, `system_notice: Some(AiSystemNotice { kind: "delegationWake", title, detail, decision: None })`）供前端渲染紧凑唤醒分隔条；
     - 同时调用内部 `enqueue_system_wake_input(parent_id, owner, wake_prompt)`：若父会话空闲直接拉起下一回合，若父会话正忙则排入 `pending_inputs` 队尾等待当前回合结束自动出队！
3. **级联停止与孤儿保护**：
   - `stop()` / `force_stop()` / `delete()` 在父会话调用时，遍历 `agents` 中所有 `origin == "delegated"` 且状态活跃的 `child_session_id`，级联调用子会话停止逻辑。
   - 服务端启动恢复历史会话时，若发现 `delegated_from.is_some()` 且落盘状态仍为 `running`/`approval`，按既有崩溃恢复规则收敛为 `interrupted` 并同步更新父会话 `agents` 状态。

---

### 3.5 PC 桌面 / 完整 Web UI 实施清单（Phase 2）

UI 视觉与交互完全以 [`design/multi-agent-dispatch/index.html`](../../design/multi-agent-dispatch/index.html) 为准：

#### 新增组件
1. **`terminal-buddy/src/components/agent-chat/MissionHud.tsx`** + **`AgentChat-mission.css`**：
   - **出现条件**：会话存在 `agents.some(a => a.origin === 'delegated')` 或发生过跨引擎 `modelSwitch` 时自动渲染；纯单引擎普通会话不渲染（零干扰）。
   - **折叠态（默认单行）**：横向阶段流水线步骤条（主控引擎 + 各委托子代理按开始时间排列）+ 总进度百分比进度条 + 审批告警胶囊（有 `hasPendingApproval` 时脉冲高亮）+ `展开看板 ▾` 按钮。
   - **展开态**：
     - 响应式 Agent 卡片网格（宽屏 3 列、窄屏 1 列）：每卡展示 `AgentIcon`、角色标签、状态徽章、模型名、Worktree 分支、单行实时 `currentAction`、独立进度条、耗时/工具数统计、`查看 / 去审批` 按钮。
     - 跨 Agent 统一 Todo 清单：复用会话 `todos` 与子代理任务节点，标注负责 Agent 徽章，点击跳转对应 Agent 抽屉。

#### 升级现有组件
2. **`MentionCompletions.tsx` + `ChatComposer.tsx` + `NativeChatPage.tsx`**：
   - 句中触发 `@` 选中 Agent/模型后插入 `agent:<provider>/<model> `；
   - 输入框顶部模式 B 提示横幅：`✦ 主控自主派发：` + 目标引擎芯片 + 若 `planMode === true` 时的温和提醒；
   - 模式 A 横幅提供 `[改为句中派发]` 一键切换按钮。
3. **`SubagentCard.tsx` + `AgentChips.tsx`**：
   - 当 `agent.origin === 'delegated'` 时替换左侧默认 `Bot` 图标为 `AgentIcon(agent.provider)`；
   - 新增角色标签（`规划`/`实施`/`审核`）、Worktree 图标、橙色 `待审批` 提示条；点击打开右侧抽屉对应子会话。
4. **`AgentDrawer.tsx`（升级为可交互子会话抽屉）**：
   - 保留现有左侧多子代理纵向选项卡与拖拽调宽；
   - 新增 `origin === 'delegated' && agent.childSessionId` 分支：
     - 通过 `aiSessionGet(childSessionId)` + 订阅全局 WS/Tauri 会话更新事件实时渲染子会话完整消息流、内联 `ApprovalCard`（用户可直接在抽屉内批准/拒绝并附意见！）；
     - 抽屉底部渲染精简版插话输入框（调用 `aiSessionSend(childSessionId, { text, steer: true })`）；
     - 抽屉头部新增 `[独立标签页打开]` 按钮（复用 `openExistingAgentSession`）与 `[停止]` 按钮；
   - `origin !== 'delegated'` 保持现有只读子代理视图与底部只读提示。
5. **左侧会话列表归组**：
   - 过滤 `session.hiddenInList === true && session.delegatedFrom != null` 不作为顶层独立会话铺开，而是折叠挂在 `parentSessionId` 下方作为缩进子行；任意子行 `approvals.length > 0` 时向父行冒泡橙色圆点。

---

### 3.6 Android 端适配（Phase 2）

- `AiModels.kt`：补充 `AiDelegationOrigin` 与 `AiAgent` 新可选字段（`origin`, `provider`, `childSessionId`, `role`, `hasPendingApproval`, `worktreeIsolated`）以及 `AiSession.delegatedFrom` / `hiddenInList`。
- `AiTaskAgentPanels.kt`：在子代理底部面板中，对 `origin == "delegated"` 展示对应 `AiAgentLogo`、角色标签与「待审批」橙标；点击条目直接压栈导航至现有 `AiConversationScreen(sessionId = agent.childSessionId)`，天然复用全套聊天、审批与插话 UI。
- `AiSessionsScreen.kt`：默认隐藏 `hiddenInList == true` 的子会话（或折叠归入父会话卡片下），并将子会话审批计数聚合展示在父会话卡片角标上。

---

### 3.7 Phase 2 单元测试、集成测试与验收清单

- **Rust 单测（新增 `ai_chat_service/delegation_tests.rs` + `ai_orchestrator_mcp.rs` 内测）**：
  1. `mcp_rejects_missing_or_wrong_bearer_token`：鉴权失败返回 401。
  2. `mcp_tools_list_schema_under_5kb`：断言 `tools/list` 序列化体积 `< 5,000` 字节（保护 Antigravity 兼容性）。
  3. `delegate_task_forbids_permission_and_plan_escalation`：验证 Plan 模式父会话拒绝 `implementation` 派发；`default` 父会话拒绝 `bypassPermissions` 子任务。
  4. `delegate_task_enforces_max_depth`：验证 `depth >= 2` 拒绝继续派发。
  5. `child_settlement_wakes_parent_once_and_respects_inline_cap`：验证子会话完成后准确唤醒父会话一次、重复终态回调不重复唤醒、超过 16KB 自动转为 `tb_task_status` 指针。
  6. `wait_mode_upgrades_to_async_on_timeout_or_approval`：验证 `mode: "wait"` 超时或遇审批自动升级 `wake_mode = "async"`。
  7. `parent_stop_cascades_to_active_children`：验证父会话停止级联停止子会话。
  8. `acp_envelope_roundtrip_strips_instructions_cleanly`：验证 Antigravity `<user_request>` 前置签名信封剥离正确且不误伤用户正文。
- **前端与跨端验证**：
  - `terminal-buddy/`：`npx tsc --noEmit`、`npm run build`、`npm run build:web:desktop`、`python scripts/check-invoke-coverage.py`
  - `terminal-buddy/src-tauri/`：`cargo test --lib`、`cargo check`、`cargo check --no-default-features --features server`
  - `android/`：`.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug`

---

## 4. Phase 3 规划（按需迭代 PR 3）

Phase 1 + Phase 2 完整跑通并稳定运行后，再推进以下增强：
1. **子任务 Git Worktree 隔离（`isolation: "worktree"`）**：复用现有 `CreateAiSession.use_worktree` 与 `AiWorktreeInfo` 逻辑，为委托子会话创建 `<project>/.terminal-buddy/worktrees/sub-<short-id>`，并在父会话汇总卡片中展示子分支 Diff 与一键合并入口。
2. **账号级并发限流调度**：按 `(provider, provider_id)` 限制同时运行的委托子会话并发数（默认上限 3），捕获 429/overloaded 自动退避排队，防止并行派发打爆订阅配额。
3. **子会话提问主动上浮给主控 Agent**：当子会话等待非权限类业务澄清问题时，可选先唤醒父会话尝试从原需求代答，无法推断时再转交人工。
4. **快捷多 Agent 编排模板**：内置 `/plan-impl-review` 等可定制 Slash 模板，一键填入“Claude 规划 → 人工确认 → Antigravity 实施 → Codex 审核”标准提示词。

---

## 5. 给实施模型的防踩坑检查清单（Implementation Guardrails）

在动手写代码前请逐条核对：
- [ ] **绝不嵌套持锁**：跨父子 `Cell` 读写必须先释放前一个 `MutexGuard` 再获取下一个，防止死锁。
- [ ] **Antigravity 五项防护**：① 交接历史 `/\u2060` 消毒；② `tools/list` 总 Schema `< 5KB`、单次工具返回 `< 8KB`；③ 首轮指令信封 `<user_request>` 放前面且附 SHA-256 签名；④ 绝不向 `agy` 暴露动态变更工具列表；⑤ `session/resume` 时重新传入 `mcpServers`。
- [ ] **Codex 配置隔离**：全部通过启动参数 `-c` 传入临时 MCP 与指令，严禁修改用户 `~/.codex/config.toml`，`developer_instructions` 严格 `< 3,500` 字节。
- [ ] **临时文件清理**：Claude `--mcp-config` 临时 JSON 文件必须在 worker 退出（含异常/强停）时清理，不残留含 Bearer Token 的文件。
- [ ] **Windows 兼容**：子进程启动与路径比较统一使用 `PathService::normalize_child_process_path_str`，不硬编码 POSIX 路径分隔符或 Shell 语法。
- [ ] **实时推送瘦身**：父会话实时帧绝不携带子会话 `messages` 数组；抽屉打开时才按 `childSessionId` 拉取与订阅。
- [ ] **双 Feature 编译必过**：任何 Rust 改动提交前都必须跑通 `cargo check` 与 `cargo check --no-default-features --features server`。
