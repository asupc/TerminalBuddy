# 多 Agent 持久任务编排与审阅闭环 P0/P1 实施计划

> **文档性质**：面向实施与独立校验代理的权威实施规格与分步落地计划（当前阶段仅规划，不含产品源码改动）。
> **日期**：2027-01-01
> **范围**：Terminal Buddy 原生 AI 会话的多 Agent 编排 P0/P1 六项能力，复用现有委托回流、审批、Worktree、React 桌面/完整 Web 与 Android 原生客户端；不包含 P2 流程脚本、跨主机编排和原生会话体验清单。
> **基线文档**：[AGENTS.md](../../AGENTS.md)、[架构地图](../architecture.md)、[原生 AI 会话 API](../guides/原生AI会话API.md)、[同会话 `@指定 Agent` 派发计划](2026-12-26--multi-agent-at-dispatch-plan.md)。
> **明确排除**：[原生会话体验增强二期](2026-12-17--native-chat-orca-enhancements-p2.md) 中的体验项、P2 工作流脚本、跨主机调度、旧手机 SPA `terminal-buddy/web/`。

---

## 0. 实施前硬约束与当前基线

### 0.1 仓库硬约束（实现阶段必须逐条满足）

1. **不触碰退役目录**：禁止改动或重新接入 `terminal-buddy/web/`。
2. **Rust 双 Feature 互斥**：共享代码仅使用 `crate::runtime` 的 `AppHandle` / `Emitter` / `async_runtime`；不得在共享模块引入桌面专属依赖。每个改动完成必须同时通过 `cargo check` 与 `cargo check --no-default-features --features server`（以及对应 feature 的 `--lib` 测试）。
3. **命令与路由同步**：新增或修改 Tauri 命令须沿 `commands/` 定义 → `commands/mod.rs` 重导出 → `desktop.rs::generate_handler!` → `web/handlers/desktop_dispatch.rs` 注册；网页/Android 使用的还须在 `web/server.rs` 补 REST/WS 路由；运行 `python scripts/check-invoke-coverage.py`。
4. **项目范围与权限**：原生 AI 会话、工作区 Git、历史导出等项目操作走现有项目范围校验（HTTP 侧 `web/handlers/mod.rs::ensure_project_scope`，会话资源按 owner 校验）；浏览器显式使用 Web 身份，不把按 `Pc` 身份实现的命令原样暴露给浏览器。权限只允许单调不升（现有 `ai_orchestrator_mcp.rs::assert_non_escalating` 及未提交改动中的有效权限解析是基线）。
5. **持久化约束**：写入走 `PathService::require_data_dir()`，原子落盘用 `atomic_file`（AI 会话沿用 `atomic_write_private`）；禁止回退的 `get_data_dir()`。阻塞 I/O / Git 在命令侧走 `commands::claude_task` 或 `runtime::async_runtime::spawn_blocking`，axum handler 走 `tokio::task::spawn_blocking`。
6. **协议兼容**：Rust/TS/Kotlin 新字段全部 `camelCase`；Rust 新可选字段加 `#[serde(default, skip_serializing_if = "...")]`；旧 `AiSessions/*.json`、旧 Android/网页客户端、普通聊天和传统委托必须继续工作。旧客户端不能因未知字段失败。
7. **跨端规则**：UI 文案简体中文；TS `strict`、`noUnusedLocals`、`noUnusedParameters`；共享数据走 `readClientData`/`writeClientData`，不新增共享状态 `localStorage` 键。Android 与 React 同时消费同一服务端事实。
8. **编排职责边界**：主控保留拆分、派发与用户沟通职责；服务端是任务图、尝试、决策门、交付/审阅和 Worktree 状态的事实来源。主控不通过提示词声明状态，状态只由服务端根据受校验的工具调用、人类决策和子会话事件推进。普通聊天与传统委托路径不变；运行时中不得新增轮询，也不把停止/超时当作已停止。
9. **权限不升与显式选择**：阶段决策门、收件箱作答、重试和 Worktree 清理都不能改变会话权限上限；派发与重试必须保持用户显式选择的引擎/供应商/模型/思考档位（`AgentSelection`），目录失效报错而不是静默替换。
10. **文档**：文档只维护一个权威位置。本计划为多 Agent P0/P1 的唯一实施规格；本期不改索引文件，实施期如需在 `docs/README.md` 增加入口，仅在获得允许时加一行链接。

### 0.2 当前真实链路基线（2027-01-01 现场核对）

| 能力 | 当前实现位置与行为 | 与目标差距（摘要） |
| --- | --- | --- |
| 委托创建 | [delegation.rs](../../terminal-buddy/src-tauri/src/services/ai_chat_service/delegation.rs) `create_delegated_child`：每次调用新建独立子 `AiSession`，父会话 `agents[]` 记录 `AiAgent`；`clientRequestId` 幂等；`create_lock` 串行 | 没有独立“逻辑任务/尝试”实体；重试=另建独立子会话，旧尝试与失败原因不进入统一模型 |
| 依赖与调度 | 依赖完全靠主控提示词与 `delegation_contexts` 中的 `predecessor_session_ids`/`predecessor_worktrees` 文本交接 | 无服务端 DAG、无并行汇合/就绪判定、无循环拒绝、无服务端事实来源 |
| 结果回流 | `on_delegated_session_event` → `wake_parent_once`：子会话终态先把 `result_acked=true` 落盘，再向父会话 `send` `<delegation_result>`；父会话离线/忙碌则排队 | 单层委托唤醒；没有“只有当前尝试能推进流程”的围栏；`acked` 后发送失败存在丢唤醒窗口；业务提问经 `forward_business_question_once` 直接 `send` 唤醒主控 |
| 重试 | 仅 `schedule_rate_limit_retry` 对 429/overloaded 做最多 2 次文本续跑；其余需主控重新 `tb_delegate_task` | 无按逻辑任务重试、无尝试序号/围栏、无结构化失败原因与 Worktree 选择记录；断连/超时与停止语义未区分 |
| 阶段决策 | 工具审批走子会话 `approvals: Vec<AiApproval>` + `POST /api/ai/sessions/{id}/approvals`（`ai_session_answer`）；`ExitPlanMode` 批准可带 `modeOverride`；终端决策走 `/api/notifications/decisions` | 没有挂在任务节点上的方案/审核决策门；没有独立于工具审批的跨端任务级决策与回执 |
| 结构化交付/审阅 | 只有子会话最后一条 assistant 文本经 `<delegation_result>` 回流；`role: "review"` 只是提示词角色 | 无基线/变更引用/测试证据/已知问题结构；执行完成与审核通过未分离；无“引用同一变更”的审阅与退回 |
| 审批收件箱 | React [ApprovalInbox.tsx](../../terminal-buddy/src/components/deck/ApprovalInbox.tsx) + [useGlobalApprovals.ts](../../terminal-buddy/src/components/deck/useGlobalApprovals.ts) 聚合会话 `approvals`（`aiSessionList` + `ai-session-update` + 8s 兜底）；Android [AiApprovalCard.kt](../../android/app/src/main/java/com/terminalbuddy/android/ui/AiApprovalCard.kt)、[ServerDecisionHost.kt](../../android/app/src/main/java/com/terminalbuddy/android/ui/ServerDecisionHost.kt) | 只有工具审批/问答，无业务提问/任务阻塞/结果待审统一条目与持久处理回执，无任务节点直达；进度/审批通知仍较分散 |
| 通知 | [app_notification_service.rs](../../terminal-buddy/src-tauri/src/services/app_notification_service.rs) 内存事件 + `publish_delegation_approval`；[app_notification_handler.rs](../../terminal-buddy/src-tauri/src/web/handlers/app_notification_handler.rs) `/api/notifications/decisions*` 与 `/ws/notifications` | 待决策仅内存保存；无编排收件箱快照/回执；重启后仅靠会话状态恢复 |
| Worktree | [session_ops.rs](../../terminal-buddy/src-tauri/src/services/ai_chat_service/session_ops.rs) `create_session_worktree`（`git worktree add -b <branch> <path>`，默认从当前 HEAD）；`merge_worktree_into_origin` 校验脏工作区与主仓库分支；`ensure_worktree_clean_and_remove` 仅拦脏工作区 | 未显式记录起始提交与主工作区未提交改动边界；创建/初始化/Agent 启动阶段不可区分；清理未拦“未合并提交”；状态不跨端可见 |
| 持久化 | `AiSessions/<uuid>.json` 经 `atomic_write_private` 单文件保存；`normalize_loaded_session` 重启把 `running/approval/background/stopping` 收敛为 `interrupted` 并清审批/队列；`AiDelegationContext`/`provider_threads` 等私有字段 `skip_serializing` | 无独立编排聚合；跨会话状态无显式事务/outbox；收件箱无持久回执 |
| 回归测试 | `delegation_tests.rs`、`lifecycle_tests.rs`、`tests.rs`、`upgrade_protocol_tests.rs`；MCP `mcp_tools_list_schema_under_5kb`；前端 `scripts/test-*.mjs`；Android `app/src/test` | 需新增编排图、重试围栏、决策门、交付审阅、收件箱回执、Worktree 阶段/清理保护及贯穿场景测试 |

### 0.3 当前工作区状态（重点保护，不能覆盖或提交）

现场 `git status --short`（2027-01-01，分支 `dev`）存在以下用户未提交改动，必须视为实施基线的一部分，绝不能 `stash`、`checkout`、`reset`、`clean` 或代替用户提交：

- 已修改（16 个文件，约 +1064/-72）：
  - `android/app/build.gradle.kts`
  - `android/app/src/main/java/com/terminalbuddy/android/ui/AiApprovalCard.kt`（新增“完全放行”`bypassPermissions` 选项）
  - `terminal-buddy/src-tauri/src/services/ai_chat_approval.rs`（MCP 无参工具 `input` 为 null 的容错）
  - `terminal-buddy/src-tauri/src/services/ai_chat_service/delegation.rs`（`cross_provider_permission_mode`）
  - `terminal-buddy/src-tauri/src/services/ai_chat_service/helpers.rs`
  - `terminal-buddy/src-tauri/src/services/ai_chat_service/mod.rs`
  - `terminal-buddy/src-tauri/src/services/ai_chat_service/providers.rs`
  - `terminal-buddy/src-tauri/src/services/ai_chat_service/runtime.rs`
  - `terminal-buddy/src-tauri/src/services/ai_chat_service/session_ops.rs`
  - `terminal-buddy/src-tauri/src/services/ai_chat_service/stream_events.rs`
  - `terminal-buddy/src-tauri/src/services/ai_chat_service/tests.rs`
  - `terminal-buddy/src-tauri/src/services/ai_chat_service/upgrade_protocol_tests.rs`
  - `terminal-buddy/src-tauri/src/services/ai_orchestrator_mcp.rs`（父会话有效权限解析、`dontAsk`/`auto` 继承与相关测试）
  - `terminal-buddy/src-tauri/src/services/ai_permission_service.rs`
  - `terminal-buddy/src-tauri/src/services/database_service.rs`（单测连接池清理）
  - `terminal-buddy/src/components/agent-chat/ApprovalCard.tsx`（“批准并完全放行”）
- 未跟踪（1 个文件）：`terminal-buddy/scripts/e2e-native-permissions.py`（用户实验脚本，不删除、不改写、不纳入提交）。

**冲突敏感文件**：本计划将修改 `delegation.rs`、`ai_chat_service/mod.rs`、`session_ops.rs`、`ai_orchestrator_mcp.rs`、`models/ai_chat.rs`、`ApprovalCard.tsx`、`AiApprovalCard.kt` 等，与上述未提交改动高度重叠。实施必须基于包含这些未提交改动的快照（见第 11 节），不得以 `HEAD` 覆盖它们；新增权限相关断言要纳入当前未提交的权限测试基线。

---

## 1. 总体设计

### 1.1 事实来源与存储划分

新增一个独立的**编排聚合（Orchestration）**，以父会话为入口、以文件原子持久化保存：

- 新增目录 `<dataDir>/Orchestrations/<orchestrationId>.json`，经 `PathService::require_data_dir()` 解析与 `atomic_file::atomic_write_private`（或 `atomic_write`）落盘；带 `schemaVersion` 与单调递增 `revision`，按 `orchestrationId` 维护进程内注册表与互斥锁，写盘采用“修订号单调 + 临时文件原子替换”，禁止旧快照覆盖新快照。
- **不把图作为服务端唯一真相塞进父会话消息**；父会话 `AiSession` 仅保存可选摘要投影（`orchestration: Option<AiOrchestrationSummary>` 或等价私有+投影字段）与指向 `orchestrationId` 的引用；`AiSessions/*.json` 继续是聊天记录与子会话运行事实，编排文件持有任务/尝试/决策门/交付/审阅/Worktree/回执/唤醒 outbox。
- **不新增 SQLite 表**（当前 `terminal_buddy.db` 只做历史索引与 `app_documents`，AI 会话本就是文件持久化）。若实现评估需要索引，只能走 `DatabaseService::run_migration` 的 `schema_migrations` 迁移模式，禁止私建另一套数据库或回退目录。
- 会话与编排的跨文件写入没有分布式事务，采用“**先持久化意图（intent/outbox）→ 再执行外部效果（创建子会话、发送消息、唤醒）→ 最后标记完成**”的幂等补偿模式；每一步重试都以持久化的幂等键去重。

### 1.2 锁序与跨模块边界

- 延续 [delegation.rs](../../terminal-buddy/src-tauri/src/services/ai_chat_service/delegation.rs) 的锁序铁律：**绝不嵌套持有两个会话/编排的锁**。跨对象操作一律“锁 A 读快照 → 释放 A → 锁 B 校验并落盘 → 释放 B → emit/发送”。
- 编排服务模块内部：`OrchCell.state` 互斥锁只负责内存状态与落盘序列化；调用 `ai_chat_service::{load, send, stop, force_stop, delete}` 或 Git 子进程前必须先释放该锁。`ai_chat_service::emit_update` 的 `on_delegated_session_event` 已先释放子会话锁再操作父会话；编排通知钩子只接收无锁快照，禁止在持有任一 `Cell.data`/`Cell.control` 时获取编排锁。
- 新增 `services/orchestration_service/`（`mod.rs`、`store.rs`、`graph.rs`、`attempts.rs`、`gates.rs`、`deliveries.rs`、`worktrees.rs`、`inbox.rs`、`wake.rs`、`tests.rs`），只调用现有公共能力，不复制 PTY/CLI 逻辑。`models/mod.rs`、`services/mod.rs` 注册模块；`ai_chat_service` 通过薄钩子把“子会话状态变化/终止/审批变化”以快照形式交给编排服务，避免循环锁或大面积改写运行器。

### 1.3 领域模型（均为 `camelCase` 序列化；新字段可缺省）

```text
Orchestration
  id: orch-<12hex>; schemaVersion=1; owner; parentSessionId; projectPath
  status: active | waiting_human | blocked | completed | cancelled | failed
  revision; planRevision; createdAt; updatedAt
  mainTarget: AgentSelection; requestedTargets: Vec<AgentSelection>
  originalRequest: Option<PendingInput>        // 与现有 AiDelegationContext 同源冻结
  tasks: Vec<LogicalTask>; gates: Vec<StageGate>
  deliveries: Vec<Delivery>; reviews: Vec<Review>
  worktrees: Vec<WorktreeRecord>
  outbox: Vec<WakeOutboxItem>                   // 持久化待送达唤醒/通知意图
  inboxReceipts: Vec<InboxReceipt>              // 已处理收件箱条目的持久回执

LogicalTask
  id: task-<12hex>; key: String（编排内唯一、主控可见稳定键）
  title; brief（自包含目标/约束/验收）; role: research|design|implementation|review|test|general
  target: AgentSelection（冻结解析后的 agent/providerId/model/reasoningEffort）
  dependsOn: Vec<taskId>（无环 DAG）
  reviewRequired: bool
  gates: Vec<GateBinding { gateId, phase: before_start | before_accept, kind }>
  executionStatus: pending | running | completed | failed | interrupted
  reviewStatus: not_required | pending | changes_requested | approved
  status（投影/派生，不独立落盘）：pending | waiting_decision | ready | running |
      awaiting_review | changes_requested | blocked | completed | cancelled | failed
  currentAttemptId: Option<attemptId>; attemptIds: Vec<attemptId>（保留全部历史）
  latestDeliveryId: Option<deliveryId>; acceptedDeliveryId: Option<deliveryId>
  blockReason: Option<{ code, message }>; revision

TaskAttempt
  id: att-<12hex>; taskId; attemptNo（从 1 递增）; idempotencyKey
  childSessionId; agentTaskId（父会话 agents[] 中的 task_id，继续 deleg- 前缀）
  selection: AgentSelection（冻结）; permissionMode; isolation: shared | worktree
  worktreeId: Option<wtId>
  status: created | dispatched | running | waiting_approval | waiting_input |
          completed | failed | cancelled | interrupted | needs_reconciliation
  executionOutcome: Option<{ kind, code, message, evidenceAt }>
  deliveryId: Option<deliveryId>; startedAt; endedAt; supersededBy: Option<attemptId>
  lateEvents: Vec<LateEventAudit>（有界，如最多 20 条：eventId、childSessionId、kind、receivedAt）

StageGate
  id: gate-<12hex>; taskId; phase: before_start | before_accept
  kind: plan_approval | review_approval | custom
  prompt; inputRefs（前置 deliveryId/attemptId/摘要快照，不复制完整正文）
  status: pending | open | approved | rejected | changes_requested | superseded | cancelled
  revision; openedAt; decidedAt
  decision: Option<{ decision, feedback, modifiedBrief/artifactRef, decidedBy{owner, client, deviceLabel?}, decidedAt, receiptId }>

Delivery（不可变，提交一次生成一条）
  id: deliv-<12hex>; taskId; attemptId; round; submittedAt
  baseline: { baseBranch, baseCommit, isolation }
  changeRef: { branch, path, headCommit, dirty, diffDigest, stat }
  tests: Vec<{ command, status: passed|failed|not_run, excerpt? }>
  knownIssues: Vec<String>; summary; reportRef { childSessionId, messageId? }
  previousDeliveryId: Option<deliveryId>
  changeDigest（服务端计算：baseCommit + headCommit/工作树差异指纹）

Review
  id: rev-<12hex>; taskId; deliveryId; reviewerTaskId; reviewerAttemptId
  decision: approved | changes_requested | rejected
  comments; referencedChangeDigest（必须等于目标 Delivery.changeDigest）
  createdAt; receiptId

WorktreeRecord
  id: wt-<12hex>; orchestrationId?; taskId?; attemptId?; sessionId?
  originRepo; baseBranch: Option<String>; baseCommit（创建前解析的显式 HEAD SHA）
  sourceDirty: bool; sourceStatusSummary?（仅记录边界，不搬运/不 stash 主工作区改动）
  branch; path
  stage: planned | creating | created | initializing | initialized | agent_starting |
         agent_started | active | cleanup_pending | merged | cleaned | retained | cleanup_blocked | failed
  stageError: Option<{ stage, code, message }>; timestamps; lastCheckedDirty/unmerged

InboxItem（服务端投影，不独立作为事实副本）
  id; kind: tool_approval | business_question | stage_gate | task_blocked | delivery_review
  status: open | resolved; revision; orchestrationId; taskId; attemptId; childSessionId
  gateId / deliveryId / approvalId / reviewId; title; summary; projectPath; updatedAt
  deepLink: { sessionId, taskId?, attemptId?, focus? }
  receipt: Option<InboxReceipt { receiptId, resolvedBy, client, decision, resolvedAt, effectRef }>
```

**兼容映射**：现有 `AiDelegationOrigin` 追加可选 `orchestrationId`、`logicalTaskId`、`attemptId`、`attemptNo`；`AiAgent` 追加可选 `logicalTaskId`、`attemptId`、`attemptNo`、`worktreeBaseCommit`、`worktreeStage`、`deliveryState`；`AiWorktreeInfo` 追加可选 `baseCommit`、`status`、`dirty`、`unmerged`（单会话 Worktree 同样受益且旧数据缺省兼容）。旧代码/旧客户端的 `taskId`、`childSessionId`、`status`、`summary` 语义保持；每个执行尝试仍拥有独立 `AiAgent.task_id`（`deleg-...`）与独立子会话，`logicalTaskId` 仅用于分组和编排。

### 1.4 关键状态机与转移规则

#### 1.4.1 逻辑任务状态（执行与审核分离）

| 事件 | 前置状态 | 后置状态 | 约束 |
| --- | --- | --- | --- |
| 声明任务（依赖未满足） | — | `pending` | 入图校验通过 |
| 全部依赖 `completed`（执行完成且审阅通过/无需审阅） | `pending` | `waiting_decision` 或 `ready` | 若存在 `before_start` 决策门未批准则 `waiting_decision` |
| 主控派发尝试 | `ready` | `running` | 仅 `executionStatus=running`、`currentAttemptId` 指向新尝试 |
| 子会话执行结束且有效交付已提交 | `running` | `awaiting_review`（`reviewRequired=true`）或 `completed`（无需审阅且接受交付） | 执行结束但无有效交付 → `blocked`（`delivery_missing`），不推进后继 |
| 执行失败/中断/取消 | `running` | `failed` / `interrupted` / `cancelled` | 不自动重试；后继保持 `pending`/`blocked` |
| 审阅 `changes_requested` | `awaiting_review` | `changes_requested`（可重试状态） | 退回意见写入任务，后继仍锁定 |
| 审阅 `approved` 或 `before_accept` 决策门批准 | `awaiting_review` / `waiting_decision` | `completed` | 仅此时后继可变为就绪 |
| 显式重试 | `failed` / `interrupted` / `changes_requested` | `running`（新尝试） | 先校验旧尝试已确认终态；新 `attemptNo+1` |
| 显式取消任务 | 任意非终态 | `cancelled` | 停止当前尝试、关闭/作废该任务决策门、后继 `blocked`，保留历史与 Worktree |

#### 1.4.2 执行尝试与围栏（放行/退回/取消/恢复/迟到）

- 尝试合法终态：`completed`、`failed`、`cancelled`、`interrupted`；`needs_reconciliation` 表示无法读取子会话/服务重启后尚未对账，**不等于已停止**。
- **当前尝试围栏**：编排服务对任何来自子会话的报告、工具结果、终态、审阅或唤醒，先按 `childSessionId` 查 `TaskAttempt`，再校验 `task.currentAttemptId == attempt.id && attempt.status ∈ 活动态 && attempt.supersededBy.is_none()`。不满足者只记入 `lateEvents`（有界）并返回 `stale_attempt`，**不得改变任务状态、不得解锁后继、不得再次唤醒主控、不得覆盖当前 `AiAgent` 卡片状态**。
- 重复事件：同一 `eventId`/同一尝试终态重复到达按幂等忽略；每个终端回流有持久事件 id 与确定性 `requestId`。
- 断连/超时不等于停止：WebSocket/Tauri 客户端断连只影响推送订阅；`mode: "wait"` 超时沿用现有升级为 async，不停止子会话；尝试保持 `running`/`waiting_*`；只有子会话权威终态或显式取消才进入终态。
- 重启恢复：服务重启后 `normalize_loaded_session` 把活跃会话收敛为 `interrupted`（现有行为）。编排恢复按“快照 → 释放锁 → 校验 → 落盘”对账：活动尝试若对应子会话为 `interrupted`/`forceStopped`，尝试转 `interrupted`（原因如 `restart_interrupted`，保留 `failure`/证据），任务转 `interrupted`/`blocked`，**不自动重试、不自动清理 Worktree**；开放决策门保持 `open`；`ready` 任务保持 `ready` 等主控/用户继续；outbox 中未确认送达的唤醒按同一 `requestId` 重放一次，已入队或已 ack 的不重复。
- 迟到结果：旧尝试在重试/取消/任务完成后到达 → 记审计，不改状态、不解锁、不覆盖新尝试、不重复唤醒。

#### 1.4.3 决策门（不同路径）

- 开：任务到达门相位（`before_start` 或 `before_accept`）且输入就绪 → 门 `open`，任务 `waiting_decision`，收件箱产生 `stage_gate` 条目（仅提醒用户，不因普通进度唤醒主控）。
- 放行（`approved`）：记录决策人/端/时间与回执；任务进入下一允许状态（`ready` 或 `completed`）；仅重算该任务及后继可达集合；如需要主控派发受影响就绪任务，向主控投递一次带 `gateId/taskId` 的定向唤醒（并行中的其他尝试不受影响）；普通并行进度不唤醒。
- 退回（`rejected`）：任务 `cancelled`（并阻断其后继）；原输入与尝试保留；回执持久化。
- 修改（`changes_requested` + `feedback`/可选 `modifiedBrief`）：保存新输入修订（门 `revision+1` 或新门实例，旧门 `superseded`），受影响任务回到可重试/重新规划，后继保持锁定；只唤醒受影响步骤。
- 取消/作废：任务取消、编排取消或门被新修订替代时，门置 `cancelled`/`superseded`，处理中的并发作答返回 `409 gate_superseded`。
- 并发与幂等：作答携带 `requestId` 与 `expectedRevision`；首次合法决策落盘后生成回执；相同 `requestId`/相同决策重放返回同一结果与回执；不同决策基于旧修订返回 `409 gate_already_decided`，不覆盖先到决策。

#### 1.4.4 交付与审阅

- 子代理执行结束前通过结构化工具提交 `Delivery`（服务端计算基线/变更摘要，不信任自报）；尝试执行结束但没有对应当前尝试的有效交付 → 任务 `blocked`（`delivery_missing`），不进入 `awaiting_review`。
- 审阅必须引用同一 `deliveryId` 与 `changeDigest`；服务端在审阅提交时重新计算目标 Worktree/基线差异摘要并校验一致；若交付后代码又变化 → `409 delivery_stale`，要求重新交付。审阅尝试非当前尝试、非目标任务、超时迟到 → 记 `stale_attempt`，不生效。
- 审阅通过只改变任务 `reviewStatus=approved` 并解锁后继；审阅退回使任务 `changes_requested`，需新尝试重新交付（新 `round`，保留旧交付与旧审阅）。

#### 1.4.5 收件箱、回执与唤醒策略

| 事件 | 收件箱 | 唤醒主控 | 说明 |
| --- | --- | --- | --- |
| 普通进度/工具执行 | 不新增 | **否** | 现有 `on_delegated_session_event` 只在状态变化时更新父 `agents[]`；不 `send` |
| 工具权限审批（`AiApproval`） | 复用 `tool_approval` 投影 | 否 | 仍走 `/approvals` / `ai_session_answer`；作答后生成回执 |
| 业务提问（结构化 `questions`） | `business_question` | 否（仅人工作答后子会话自行恢复） | 不再用 `forward_business_question_once` 直接唤醒主控；若需主控知情，由受影响步骤完成后统一回流 |
| 任务阻塞/失败/中断/待对账 | `task_blocked` | 不因阻塞本身唤醒；失败/中断的显式回流或定向事件按编排规则一次 | 深链直达父/子会话对应节点 |
| 阶段决策门打开 | `stage_gate` | 否 | 等待人类决策；不阻塞并行分支 |
| 阶段决策门已决定 | 对应条目转 `resolved` + 回执 | 仅当受影响任务需要主控派发/返工时，定向唤醒一次 | 并行步骤不受影响 |
| 交付待审 | `delivery_review` | 可提示审阅步骤就绪（由主控派发审阅任务或按编排推进） | 执行完成与审核通过分离 |
| 审阅结果/重试/清理完成 | 收件箱相应更新/回执 | 仅审核通过解锁后继且需要主控派发时一次 | 普通状态变化不唤醒 |

### 1.5 幂等与最小兼容迁移

- **幂等键**：`tb_plan_tasks` 以 `planId + clientRequestId` 去重；`tb_delegate_task` 继续用 `clientRequestId`（同时作为尝试 `idempotencyKey`，重复调用返回已有尝试/子会话，不重复建 Worktree/发消息）；决策门用 `requestId + expectedRevision`；重试用新 `requestId` 且要求 `retryOfAttemptId` 精确匹配当前尝试；交付/审阅用 `attemptId + clientRequestId`；收件箱作答复用对应接口幂等键，回执由同一决策 id 派生。
- **最小迁移**：不重写任何旧 `AiSessions/*.json`；新增字段全部可选/default；旧委托（未使用编排参数）继续走原 `create_delegated_child` / `wake_parent_once` 路径，行为不变；新编排文件仅在新流程产生。`schemaVersion` 不符时拒绝写入并报错（不静默降级）；读取缺失字段用默认值。旧客户端不认识新字段仍可展示会话与工具审批；未知 `InboxItem.kind` 被旧客户端忽略。
- **MCP 兼容与体积**：保留现有 6 个工具及其字段语义；新增/扩展 schema 后 `mcp_tools_list_schema_under_5kb` 必须继续 `< 5,000` 字节（当前测试在 [ai_orchestrator_mcp.rs](../../terminal-buddy/src-tauri/src/services/ai_orchestrator_mcp.rs)）；单次工具返回继续 < 8KB（`tb_session_read` 的 7,800 字节循环保护不得回退）。若新增工具导致超限，优先压缩描述/合并为紧凑 action 工具，不能放宽 5KB 限制或删减 Antigravity 防护。

### 1.6 通用接口规划

- **MCP**：新增 `tb_plan_tasks`（声明/修订任务图，校验 DAG、角色、目标、`reviewRequired`、门）与 `tb_task_report`（执行子代理提交 `delivery`，审阅子代理提交 `review`，服务端校验尝试身份与变更摘要）；扩展 `tb_delegate_task`（可选 `planId`、`taskKey`、`retryOfAttemptId`；无编排参数走旧路径；重试要求显式确认旧尝试终态）；扩展 `tb_task_status`/`tb_task_cancel` 返回逻辑任务/尝试/决策门/交付/Worktree 摘要（`next` 保持不轮询语义）；`tb_session_read`/`tb_session_send` 边界不变。执行子代理指令允许调用 `tb_task_report`，仍禁止再派发。
- **Tauri / REST**（均注册双端，阻塞 I/O 走 `claude_task` / `spawn_blocking`）：
  - `ai_orchestration_get` / `GET /api/ai/orchestrations/{id}`（按 owner 与项目范围校验）
  - `ai_orchestration_gate_answer` / `POST /api/ai/orchestrations/{id}/gates/{gateId}/answer`（`requestId`、`expectedRevision`、`decision`、`feedback?`、`modifiedBrief?`）
  - `ai_orchestration_task_retry` / `POST /api/ai/orchestrations/{id}/tasks/{taskId}/retry`（`requestId`、`isolation?`、`worktreeChoice?`、仅无显式用户配置绑定时的显式 `target` 覆盖）
  - `ai_orchestration_task_cancel` / `POST /api/ai/orchestrations/{id}/tasks/{taskId}/cancel`
  - `ai_orchestration_inbox` / `GET /api/ai/orchestrations/inbox`（按项目/状态筛选，返回条目 + 回执；服务端从持久状态投影）
  - `ai_orchestration_worktree_cleanup` / `POST /api/ai/orchestrations/{id}/worktrees/{worktreeId}/cleanup`（受保护校验，失败返回结构化原因）
  - 现有工具审批/业务提问继续用 `ai_session_answer` / `POST /api/ai/sessions/{id}/approvals`；终端决策接口 `/api/notifications/decisions*` 语义不变。
- **实时同步**：编排变更递增 `revision` 并在父会话元数据投影中带 `orchestration` 摘要（必要时 `touch` 父会话并 `emit_update`），复用 `/ws/ai`、`/ws/ai/{id}`、`ai-session-update`、`/ws/notifications` 既有事件通道；收件箱/回执事件从持久状态计算快照，客户端重连以 `revision` 对齐。不得把完整图/子会话消息塞进每帧。

---

## 2. P0-① 持久化任务依赖图

### 2.1 已实现 / 缺口

- 已实现：独立子会话创建与父子关联（`delegated_from`、`agents[]`）、`clientRequestId` 幂等、`delegation_contexts` 私有交接快照、`tb_session_read` 谱系读取边界、重启把活跃会话收敛为 `interrupted`、多引擎显式选择冻结与 `enforce_agent_selection`、`wait` 超时升级 async。
- 缺口：无服务端任务图/逻辑任务/尝试实体；无依赖汇合、就绪计算、循环拒绝、图修订；重启无法恢复图状态；主控只能靠提示词记住依赖；前端只显示平铺 `AiAgent`。

### 2.2 纳入与非目标

- 纳入：编排聚合持久化；DAG 声明/修订与循环/未知依赖拒绝；并行前置汇合；依赖就绪计算；逻辑任务/尝试/子会话分离；主控保留拆分派发；服务端事实来源投影与跨端读取；重启对账与幂等恢复。
- 非目标：P2 工作流脚本/模板 DSL、跨主机分布式调度、自动替主控拆分/猜任务、原生会话体验清单项、改动退役 `terminal-buddy/web/`。

### 2.3 领域规则与关键转移

- 图校验（`graph.rs`）：声明/修订时做 DFS 三色判环与拓扑排序；自依赖、未知依赖、重复 `key`、跨任务修改已完成/运行中节点、删除仍被依赖的节点 → 返回结构化错误（`dependency_cycle`、`unknown_dependency`、`task_not_editable` 等），整次请求不落盘（先校验后构造新快照）。
- 就绪：`dependsOn` 全部 `completed` 才允许进入 `ready`/`waiting_decision`；汇合任务必须等所有并行前置完成；单个分支失败/取消/等待决策只阻断其后继，其他并行分支继续。
- 主控职责：服务端只记录主控通过 `tb_plan_tasks` 声明/修订的图，并在 `tb_delegate_task` 带 `taskKey` 时校验“任务就绪、目标匹配、无活动尝试”后创建尝试；服务端不自行生成新任务；推送回流/定向事件只告诉主控事实与受影响任务，下一步拆分与派发仍由主控发起。
- 状态转移见 1.4.1、1.4.2；取消/恢复/迟到见对应条目。

### 2.4 幂等、迁移与重启

- 幂等：`planId + clientRequestId`；`tb_delegate_task` 的 `clientRequestId` 同时落入 `TaskAttempt.idempotencyKey` 并保留在子会话 `AiDelegationOrigin.client_request_id`，重复调用返回既有 `attemptId/childSessionId` 且不重复启动；图修订带 `basePlanRevision`，并发修订返回 409。
- 迁移：旧会话无 `orchestration` 字段照常读写；旧委托事件不进入编排服务；`PersistedAiSession` 同步保存新增可选字段，`AiSession::metadata()` 保留投影，`trim_realtime_payload` 不裁掉编排摘要。
- 重启：按 1.4.2 对账；开放图与决策门保留；活动尝试转 `interrupted`/待人工重试；不自动派发；outbox 重放一次。断连/`wait` 超时不影响任务图与尝试活性。

### 2.5 计划修改文件与测试

- 新增：`terminal-buddy/src-tauri/src/models/orchestration.rs`、`terminal-buddy/src-tauri/src/services/orchestration_service/{mod,store,graph,attempts,wake,inbox,tests}.rs`（按阶段补齐其余子模块）。
- 修改：`models/mod.rs`、`services/mod.rs`、`models/ai_chat.rs`、`services/ai_chat_service/{mod,delegation,session_ops}.rs`、`services/ai_orchestrator_mcp.rs`、`services/ai_chat_service/delegation_tests.rs`（覆盖旧路径回归）、`web/handlers/{ai_chat_handler,desktop_dispatch}.rs`、`commands/{ai_chat,mod}.rs`、`desktop.rs`、`web/server.rs`。
- 前端/Android：`terminal-buddy/src/services/tauri/aiChat.ts`（类型 + 命令封装）、`src/components/agent-chat/{MissionHud,AgentDrawer,NativeChatPage}.tsx`；`android/.../data/{AiModels,AiRepository}.kt`、`ui/AiTaskAgentPanels.kt`、`ui/AiConversationScreen.kt`（具体见 2.6）。
- 测试（Rust 单测，命名示例）：`graph_rejects_cycle_self_dependency_and_unknown_dep_without_mutation`、`parallel_join_waits_all_prerequisites_and_unblocks_successors`、`ready_task_dispatch_is_idempotent_and_preserves_explicit_selection`、`restart_reconciles_active_attempts_without_auto_retry_or_duplicate_dispatch`、`legacy_delegation_without_plan_keeps_original_wake_and_ack_behavior`。后端采用现有临时数据目录 + 假 worker 夹具（参考 `delegation_tests.rs` 的 `attach_fake_worker`/`delegate_test_env`）。

### 2.6 React 桌面/Web 与 Android 消费路径

- React 桌面与完整 Web（同一套 `src/`）：`aiChat.ts` 增加 `AiOrchestrationSummary`/`AiOrchestration` 类型与 `aiOrchestrationGet`、`aiOrchestrationTaskRetry/Cancel`、`aiOrchestrationGateAnswer`、`aiOrchestrationInbox` 封装（经 `invoke` 桥接，网页走 `/api/desktop/invoke` 或同构 REST，双端都注册）。`MissionHud.tsx` 优先按逻辑任务分组显示依赖状态、并行汇合与尝试序号，旧 `agents[]` 平铺视图作为无编排时的兼容回退；`AgentDrawer.tsx` 在子会话头部显示所属逻辑任务/尝试/前序依赖；`NativeChatPage.tsx` 从编排摘要/深链聚焦节点。
- Android：`AiModels.kt` 增加 `AiOrchestrationSummary` 与任务/尝试可选字段及 `AiAgent`/`AiDelegationOrigin` 新字段（kotlinx.serialization 默认值兼容旧服务端）；`AiRepository.kt` 增加 REST `GET /api/ai/orchestrations/{id}` 等封装；`AiTaskAgentPanels.kt`/`AiConversationScreen.kt` 显示逻辑任务分组、尝试历史与依赖状态，并支持从父会话进入子尝试。

### 2.7 独立通过条件与命令

- 通过条件：循环/自依赖/未知依赖被拒且编排文件 revision 不变；A/B 并行汇合任务仅在两者完成后就绪；重复 `tb_delegate_task` 同一 `clientRequestId` 不新建子会话；重启模拟后图保留、活动尝试 `interrupted` 且无自动重试；旧委托与普通聊天测试全过。
- 命令：`terminal-buddy/src-tauri/` 下 `cargo test --lib orchestration`、`cargo test --lib ai_chat_service`、`cargo check`、`cargo check --no-default-features --features server`；`terminal-buddy/` 下 `npx tsc --noEmit`、`python scripts/check-invoke-coverage.py`；`android/` 下 `.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug`。

---

## 3. P0-② 按逻辑任务重试与尝试围栏

### 3.1 已实现 / 缺口

- 已实现：子会话 `result_acked` 防重复唤醒、`create_delegated_child` 创建锁与 `clientRequestId` 幂等、限流自动退避（最多 2 次）、显式多引擎配置校验（`agent_selection.rs`）、`wait` 超时升级 async、迟到 worker 事件在单会话层不能覆盖已删会话（现有会话测试）。
- 缺口：重试只是新建独立子会话，无法归并到同一逻辑任务；无尝试记录/失败原因/Worktree 选择；旧尝试迟到终态仍可能触发旧式唤醒或影响父会话卡片；断连/超时/未确认状态与已停止未区分；无“仅当前尝试推进”围栏。

### 3.2 纳入与非目标

- 纳入：逻辑任务下多尝试历史；结构化失败原因；Worktree 选择随尝试持久化；当前尝试围栏（迟到/重复/旧尝试结果不解锁）；显式重试动作与前置确认；显式引擎/模型/供应商/档位保持；断连/超时模型。
- 非目标：自动无限重试、按错误类型偷偷换模型/供应商、P2 重试策略脚本、自动删除失败尝试的 Worktree/历史。

### 3.3 重试与围栏规则

- 重试入口：`ai_orchestration_task_retry` / `tb_delegate_task`（带 `planId`、`taskKey`、`retryOfAttemptId`）。仅当任务 `failed`/`interrupted`/`changes_requested` 且 `retryOfAttemptId == task.currentAttemptId` 时创建 `attemptNo+1`；当前尝试仍活动返回 `attempt_still_active`（要求先显式取消/停止）；状态不明（`needs_reconciliation`）返回 `attempt_status_unknown`，需先对账或显式“停止并确认”后重试。绝不因为 `wait` 超时、WS 断开或浏览器关闭而重试。
- 新尝试持久化顺序：先写 `TaskAttempt(status=created)` + outbox 意图 → 创建 Worktree（如需，写入 `WorktreeRecord` 阶段）→ 创建子会话（`useWorktree` 复用准备好的 Worktree）→ 发送任务书（成功转 `dispatched/running`；失败转 `failed` 并写 `failure`，按 7 节安全回滚）。失败不触碰旧尝试记录。
- 失败原因结构：`failure = { code, message, childSessionStatus?, childError?, at }`；至少区分 `spawn_failed`、`worktree_failed`、`agent_error`、`provider_unavailable`、`rate_limit_exhausted`、`user_stopped`、`restart_interrupted`、`delivery_missing`、`delivery_invalid`。保留最后一条 assistant/错误摘要引用，不覆盖子会话历史。
- 配置保持：`LogicalTask.target` 在创建任务时按 `requested_targets`/用户显式选择解析并冻结；尝试复制同一 `selection` 与 `permissionMode`（不升权）；重试不再解析默认项或跟随主控当前切换。目录中供应商/模型不可用 → `target_unavailable` 报错；只有任务未绑定任何用户显式目标且重试请求显式提供新目标时才允许变更并记录原因。`reasoningEffort` 随 `AgentSelection` 保留。
- Worktree 选择：尝试记录 `isolation` 与 `worktreeChoice`（`new`、`shared`、`reuseAttempt:<id>`）；默认沿用任务上次选择策略；复用旧尝试 Worktree 仅当旧尝试已确认终态、Worktree 无未提交改动且属于同一基线；否则拒绝并给原因；不静默丢弃或重置。
- 围栏与迟到：见 1.4.2；父会话 `agents[]` 每个尝试独立卡片，旧尝试事件只更新自己的卡片（终态记录），不得覆盖当前尝试卡片的状态/摘要；移除 `on_delegated_session_event` 中旧尝试可触发 `wake_parent_once` 的路径（改编排路径优先查尝试，旧委托保持旧逻辑）。
- 取消：任务取消/编排取消/删除父会话触发当前尝试 `cancel`/`cascade_stop_children_of`，尝试标 `cancelled`，之后到达的终态记 `lateEvents`。

### 3.4 幂等、迁移与重启/断连

- 重试请求 `requestId` 幂等：同键重放返回已创建尝试；不同键但当前已有活动尝试被拒；`retryOfAttemptId` 不匹配返回 `stale_attempt`。
- 迁移：旧子会话 `AiDelegationOrigin` 无 `attemptId` 时按旧路径；新字段可选。旧 `schedule_rate_limit_retry` 在编排尝试中改为“记录失败 + 按策略通知/等待显式重试或受控退避”，不再直接文本续跑旧子会话；旧委托路径保留现有行为。
- 重启/断连：活动尝试随会话收敛为 `interrupted`；`needs_reconciliation` 不自动终态、不自动重试；客户端重连只读快照；迟到事件按围栏处理。

### 3.5 计划修改文件与测试

- 修改/新增：`services/orchestration_service/{attempts,store}.rs`、`services/ai_chat_service/{delegation,mod,session_ops}.rs`（子会话事件钩子、Worktree 预创建接口、旧路径隔离）、`models/{ai_chat,orchestration}.rs`、`services/ai_orchestrator_mcp.rs`、命令/路由与前端/Android 尝试与重试 UI（见 2.6 同一批组件）。
- 测试：`retry_creates_new_attempt_without_deleting_history_and_keeps_explicit_selection`、`stale_attempt_result_cannot_unlock_successors_or_overwrite_current_agent`、`duplicate_or_late_wake_is_fenced_once`、`retry_rejected_while_attempt_active_or_unconfirmed_unknown`、`disconnect_and_wait_timeout_do_not_stop_or_duplicate_attempt`、`retry_preserves_worktree_choice_and_rejects_dirty_reuse`、`legacy_rate_limit_and_wait_paths_unchanged`。

### 3.6 React/Web 与 Android 消费

- React：`MissionHud.tsx` 任务卡显示尝试列表（序号/状态/失败原因/Worktree 分支与起始提交/重试与取消按钮，带确认）；`AgentDrawer.tsx` 显示尝试身份与失败原因，子会话续跑提示明确不再续用旧会话；`NativeChatPage.tsx` 展示旧尝试迟到回执（系统通知，不改变当前状态）。
- Android：`AiModels.kt` 增加尝试/重试 DTO；`AiRepository.kt` 增加 retry/cancel REST；`AiTaskAgentPanels.kt`/`AiConversationScreen.kt` 显示尝试历史、失败原因、Worktree 选择与重试确认；通知深链聚焦具体尝试。

### 3.7 独立通过条件与命令

- 通过条件：失败后显式重试生成 `attemptNo+1` 且保留旧尝试、失败原因、配置与 Worktree 记录；旧尝试迟到/重复结果不解锁后继、不改当前任务/卡片、不重复唤醒；活动/未确认尝试不能盲目重试；断连/超时不标停止；显式选择在重试中逐字段保持一致。
- 命令同 2.7（Rust 定向测试 + 双 feature check + `npx tsc --noEmit` + Android 单测/构建）。

---

## 4. P0-③ 阶段决策门（任务节点方案/审核决策）

### 4.1 已实现 / 缺口

- 已实现：子会话工具权限审批（`AiApproval`、`AnswerAiApproval`、`ExitPlanMode` + `modeOverride`、`ai_session_answer`、`/api/ai/sessions/{id}/approvals`）、React `ApprovalCard`、Android `AiApprovalCard`、终端决策 `/api/notifications/decisions` 与 `/ws/notifications`、业务提问结构化识别 `business_question_summary`。
- 缺口：没有挂在逻辑任务节点上的方案/审核决策门；无法区分“工具是否允许”与“方案/阶段是否放行”；没有跨端统一决策提交/回执/修订校验；没有“仅影响受影响步骤、不阻塞并行、不因进度唤醒主控”的唤醒策略。

### 4.2 纳入与非目标

- 纳入：任务节点 `before_start`/`before_accept` 决策门（`plan_approval`/`review_approval`/`custom`）；人类在桌面/完整 Web/Android 的真实决策；批准/拒绝/要求修改路径；决策回执与幂等；定向唤醒与并行隔离；决策门与工具审批严格分离。
- 非目标：用决策门替代工具审批/绕过权限；跨主机审批；P2 流程脚本化审批链；把阶段决策塞进原生 `AiApproval` 或终端决策接口。

### 4.3 领域规则与关键转移

- 分离：工具权限审批仍存在于子会话 `approvals[]` 并通过既有审批接口答复，不改其语义与权限模式（保留当前未提交的“完全放行”改动作为用户选择项，不扩大默认权限）；阶段决策门属于编排聚合，使用独立 `gateId` 与接口，不写入子会话 `approvals`。
- 开启：任务到达门相位且前置输入（如方案交付、变更摘要、测试证据）生成门快照 `inputRefs`；`open` 后收件箱出现 `stage_gate` 条目并带 `gateId/taskId/attemptId/childSessionId` 深链；不因开门唤醒主控。
- 放行/退回/修改/取消/恢复/迟到：按 1.4.3；放行只重算该任务可达后继并只在需要主控派发时投递一次定向事件（含 `gateId/taskId/decision/receiptId`，outbox 幂等）；退回/修改不阻塞其他并行分支；修改可携带 `modifiedBrief`/产物引用，保存为新修订并使旧门 `superseded`；取消/编排取消使门 `cancelled`；恢复重启时开放门保留并重新投影到收件箱，已决策回执保留；迟到/重复作答按幂等与 409 规则处理。
- 跨端一致：三端调用同一服务函数（Tauri 命令与 REST 共享实现），校验 owner、项目范围与 `expectedRevision`；服务端写入回执后通过现有 `ai-session-update` 与 `/ws/notifications` 通知所有在线端；离线端重连读取快照/收件箱补齐。

### 4.4 幂等、迁移与重启/断连

- 幂等：`requestId` + `gateRevision`；重复同一请求返回同一回执；冲突返回当前门状态与回执（409）；`decidedBy` 记录端类型/账号，不记录凭据/Token。
- 迁移：旧会话/旧委托无决策门；新增 `StageGate` 字段仅存在于编排文件；客户端 DTO 可选。
- 重启/断连：门状态持久化；重启后开放门仍在快照；客户端断连不改变门；`wait` 超时不代替决策。

### 4.5 计划修改文件与测试

- 修改/新增：`models/orchestration.rs`、`services/orchestration_service/{gates,inbox,wake,store}.rs`、`services/ai_chat_service/delegation.rs`（移除编排路径下以业务提问/普通进度唤醒主控，保留旧委托兼容）、`commands/ai_chat.rs`、`commands/mod.rs`、`desktop.rs`、`web/handlers/{ai_chat_handler,desktop_dispatch}.rs`、`web/server.rs`、`models/ai_chat.rs`（`AiSystemNotice.kind` 可选扩展）、`services/app_notification_service.rs`（编排事件种类，保持旧事件不变）。
- 前端新增/修改：`terminal-buddy/src/services/tauri/aiChat.ts`、新增 `src/components/agent-chat/StageGateCard.tsx`、`src/components/agent-chat/{MissionHud,AgentDrawer,NativeChatPage,AgentMessageList}.tsx`、`src/components/deck/{ApprovalInbox,useGlobalApprovals,ParallelDeckShell}.tsx`（阶段门作为任务节点卡片和收件箱条目呈现，不新建看板）。
- Android：`data/AiModels.kt`、`data/AiRepository.kt`、`ServerDecisionViewModel.kt`、`ui/ServerDecisionHost.kt`（或复用同一决策面板承载门决策）、`ui/StageGateCard.kt`（新，嵌入会话/任务面板）、`ui/{AiConversationScreen,AiTaskAgentPanels}.kt`、`notifications/{AiTaskNotifications,AiTaskMonitor}.kt`。
- 测试：`gate_open_blocks_only_task_and_successors_not_parallel_branches`、`gate_decision_is_idempotent_and_rejects_stale_conflicting_revision`、`gate_approve_unlocks_affected_step_and_wakes_coordinator_once`、`gate_reject_or_request_changes_keeps_downstream_blocked_and_supports_modified_path`、`ordinary_progress_and_business_question_do_not_wake_coordinator_in_orchestration`、`stage_gate_is_separate_from_tool_permission_approvals`、`gate_and_receipts_survive_restart_and_reconnect`、`web_and_command_gate_handlers_share_validation_and_project_scope`。

### 4.6 React 桌面/Web 与 Android 消费路径

- React：`NativeChatPage`/`AgentDrawer` 在任务节点内联渲染 `StageGateCard`（方案摘要、输入证据、批准/退回/要求修改 + 反馈/修改内容、提交后回执与禁用态、并发冲突提示）；`MissionHud` 节点显示门状态；`ParallelDeckShell` 的 `ApprovalInbox` 纳入 `stage_gate` 条目，点击直达对应会话/抽屉/节点；桌面 `invoke` 与浏览器 REST 同构。
- Android：会话/任务面板内联 `StageGateCard`（Compose，简体中文），通过 `AiRepository` REST 提交并带 `requestId/expectedRevision`；通知/决策面板展示门条目与回执，点击深链到对应会话与任务节点；断连后由 `AiTaskSyncWorker`/快照补偿同步。

### 4.7 独立通过条件与命令

- 通过条件：阶段门与工具审批互不混用；三端可对同一门作答且仅首次生效；重启/断线后门与回执一致；并行分支不受门阻塞；门决策不触发普通进度唤醒；拒绝与修改路径保持后继锁定并可恢复；无权限提升。命令同 2.7（另跑现有 `scripts/test-approval-risk.mjs` 与新增前端门/收件箱脚本）。

---

## 5. P1-④ 结构化交付与审阅闭环

### 5.1 已实现 / 缺口

- 已实现：子会话最终助手文本回流（`build_wake_prompt` 包裹 `<delegation_result>`）、`role: "review"` 角色、`tb_session_read` 读取前置报告、`worktree_diff_detail` 可读 Diff/未提交行数、`merge_worktree_into_origin` 合并与清理。
- 缺口：无结构化交付字段（基线/变更引用/测试证据/已知问题）；执行完成即被视为完成；没有引用同一变更的审阅、退回与再交付；无法验证审阅对象是否仍是当前代码/交付。

### 5.2 纳入与非目标

- 纳入：不可变结构化 `Delivery`；服务端计算基线/变更引用/`changeDigest`；测试证据与已知问题；执行状态与审阅状态分离；审阅任务/尝试引用同一交付与变更摘要；退回→重做→再次交付→通过；迟到/过期交付拒绝；跨端展示。
- 非目标：自动合并/自动修复冲突、CI 平台集成、P2 发布流水线/脚本、把审阅结果当作合并许可（合并仍是现有显式 Worktree 合并动作）。

### 5.3 领域规则与关键转移

- 交付提交：执行子代理在结束回合前调用 `tb_task_report(kind="delivery", ...)`，携带摘要、测试证据（命令/状态/可选节选）、已知问题；服务端校验调用者 grant 是当前尝试对应子会话，自动读取 `WorktreeRecord`/Git 计算 `baseline`、`changeRef`、`changeDigest`（共享隔离则基于尝试开始时记录的基线快照计算并标注 `isolation=shared` 风险）；同尝试重复提交同 `requestId` 幂等，后续新提交生成新 `round`/`deliveryId`（旧交付不可变，新交付可带 `previousDeliveryId`）。校验失败（缺字段、测试命令无效、变更摘要不可计算）返回结构化错误，尝试仍可修正后再次提交。
- 与执行完成分离：尝试执行终态只决定 `executionStatus`；任务进入 `awaiting_review` 必须以“当前尝试有有效交付”为前提；无交付 → 任务 `blocked(delivery_missing)`；`reviewRequired=false` 任务也须显式接受交付才可 `completed`。
- 审阅：由主控派发 `role: review` 的逻辑任务/尝试（或对同一交付发起的审阅任务）调用 `tb_task_report(kind="review", deliveryId, decision, comments)`；服务端校验审阅者是当前审阅尝试、目标 `Delivery` 属于其依赖任务且 `delivery.changeDigest == 当前计算摘要`；通过 → 原任务 `reviewStatus=approved` 且仅在执行完成时 `completed`；`changes_requested`/`rejected` → `reviewStatus=changes_requested`（`rejected` 可由显式任务取消/重开策略映射），后继保持锁定；退回意见保存供新尝试任务书引用。
- 退回后再次交付：原任务新尝试（attemptNo+1，preserve 选择与 Worktree 策略）提交新 `Delivery`（round+1，引用旧交付）；旧审阅只绑定旧交付/旧摘要，不能批准新交付；新审阅必须引用新交付与新摘要。
- 迟到/重复：旧尝试/旧交付的审阅结果记 `stale_attempt`/`delivery_stale`，不改当前状态、不重复回执/唤醒。取消任务/编排时未完成交付与审阅保留历史，任务 `cancelled`。
- 重启/断连：交付/审阅持久化在编排文件；重启后子会话中断不产生伪交付；已提交交付与审阅保留；待审条目不自动通过；客户端断连不改变交付/审阅状态。

### 5.4 幂等与迁移

- `tb_task_report` 以 `attemptId + clientRequestId` 幂等；交付 id/摘要由服务端生成；审阅幂等键含 `deliveryId`；重复提交同决策返回同一 `Review`/回执。
- 旧会话/旧委托没有 `Delivery`/`Review`，继续走旧 `<delegation_result>` 回流；迁移仅新增可选字段；旧客户端忽略新字段或按摘要显示。

### 5.5 计划修改文件与测试

- 修改/新增：`models/orchestration.rs`、`services/orchestration_service/{deliveries,attempts,wake,inbox,store}.rs`、`services/orchestration_service/worktrees.rs`（摘要计算）、`services/ai_orchestrator_mcp.rs`（`tb_task_report` 工具与 schema 预算）、`services/ai_chat_service/{delegation,mod}.rs`（编排路径终态不再直接当作完成）、`commands`/`web` 路由与投影、`models/ai_chat.rs`（`AiSystemNotice` 可选扩展）。
- 前端：`MissionHud.tsx`/`AgentDrawer.tsx` 显示交付基线/变更引用/测试证据/已知问题/审阅轮次与退回意见；新增或复用交付卡组件渲染于子会话/节点（非新看板）；`AgentMessageList.tsx` 支持交付/审阅系统通知；`aiChat.ts` 类型。
- Android：`data/AiModels.kt`、`data/AiRepository.kt`、`ui/AiDelegationResultContent.kt`（结构化交付/审阅展示）、`ui/AiTaskAgentPanels.kt`/`AiConversationScreen.kt`、`notifications` 深链。
- 测试：`delivery_requires_current_attempt_and_computes_baseline_change_digest`、`execution_completion_without_delivery_blocks_task`、`review_must_reference_same_change_digest_and_rejects_stale_delivery`、`changes_requested_requires_new_delivery_and_preserves_old_history`、`approved_review_unlocks_successors_only_after_execution_completed`、`duplicate_delivery_and_review_are_idempotent_and_late_review_fenced`、`delivery_review_state_survives_restart`。

### 5.6 独立通过条件与命令

- 通过条件：交付不可变且摘要由服务端计算；执行完成≠审核通过；审阅必须引用同一变更摘要；退回后新交付/新审阅闭环成立；旧交付/迟到审阅不影响当前任务与后继；重启/断连不丢状态。命令同 2.7（另加结构化交付相关前端脚本）。

---

## 6. P1-⑤ 指挥舱审批收件箱扩展（业务提问 / 任务阻塞 / 结果待审 / 处理回执）

### 6.1 已实现 / 缺口

- 已实现：React `ApprovalInbox` + `useGlobalApprovals` 聚合会话工具审批（全部/本项目筛选、批量放行常规项、高风险单独确认、`onOpenSession` 跳转）；`ParallelDeckShell` 桌面/移动四 Tab；Android `AiApprovalCard`、`ServerDecisionHost`/`ServerDecisionViewModel`、`AiTaskNotifications`/`AiTaskMonitor`/`AiTaskSyncWorker` 前台连接 + WorkManager 补偿；服务端 `/api/notifications/decisions*` 与 `/ws/notifications`（snapshot/event/heartbeat）；`publish_delegation_approval`。
- 缺口：收件箱只有工具审批/问答，不含业务提问、任务阻塞、结果待审、阶段门，也没有持久处理回执与任务节点深链；服务端待决策仅内存；Android 缺少对应条目与回执；“直达节点”只能跳会话不能聚焦任务/尝试。

### 6.2 纳入与非目标

- 纳入：服务端统一 `InboxItem` 投影（复用工具审批/业务提问/阶段门/任务阻塞/结果待审），持久回执；React 指挥舱审批收件箱扩展条目类型、筛选、直达节点与回执展示；Android 通知/决策面板同步扩展与深链；断线快照与重启恢复；普通进度不唤醒主控。
- 非目标：另造新看板/新页面替代指挥舱；修改 `/api/notifications/decisions` 的终端决策语义；P2 通知策略编排；改动退役旧 SPA。

### 6.3 领域规则与投影

- `InboxItem` 来源：
  - `tool_approval`：来自子会话 `approvals[]`（含提问类仍按 `business_question` 归并显示，但答复接口不变）；
  - `business_question`：结构化提问审批（排除 `ExitPlanMode`/URL 授权）；不再通过 `forward_business_question_once` 直接 `send` 唤醒主控，只进收件箱与子会话卡片；作答由人完成，子会话继续，结果再按编排回流；
  - `stage_gate`：P0-③ 决策门；
  - `task_blocked`：任务失败/中断/依赖阻塞/决策门阻塞/对账不明（带原因与重试/取消/查看动作）；
  - `delivery_review`：交付待审/审阅退回待处理（深链到交付/任务节点与审阅步骤）；
  - 处理回执 `InboxReceipt`：任何条目被处理（工具审批答复、业务提问答复、阶段门决策、任务重试/取消、交付接受或审阅完成）均由服务端生成并持久化，包含条目 id、处理人/端（不记录凭据）、决策、时间、生效状态引用；重复提交同一决策返回同一回执。
- 状态：`open` ↔ `resolved`（已处理），条目随底层状态变化自动投影（例如子会话审批移除/阶段门关闭 → resolved；任务恢复运行 → task_blocked 自动关闭并产生回执）。状态不在收件箱里独立写，避免与事实来源分叉。
- 直达节点：条目 `deepLink` 携带 `sessionId`（父或子会话）、`taskId`、`attemptId`、`focus`（task/attempt/gate/delivery/review），React 打开对应会话并在 `MissionHud`/`AgentDrawer` 聚焦；Android 打开 `AiConversationScreen` 并聚焦任务/尝试/门。
- 普通进度：子会话运行中工具活动、流式文本、token 更新不创建收件箱条目、不唤醒主控；收件箱快照合并工具审批、编排条目与回执时以 `revision` 去重。
- 权限：工具审批仍走现有 `ai_session_answer`/`/approvals` 权限与风险分类（保留 `approvalRisk.ts` 与当前未提交的“完全放行”按钮语义，不扩大自动批量范围）；阶段门走 P0-③ 接口；收件箱只做投影与深链，不提供绕过接口。

### 6.4 接口、同步、幂等与重启

- 服务端：
  - `GET /api/ai/orchestrations/inbox` 与 Tauri `ai_orchestration_inbox`：返回 `{ revision, items: [...], receipts: [...] }`（按 owner 与登记项目范围过滤；旧客户端不调用则无影响）；
  - `/ws/notifications` 继续发送 `snapshot`/`event`/`heartbeat`，新增编排事件 kind（如 `orchestration_inbox`、`orchestration_receipt`）与既有 `delegation_approval` 并存；快照从持久编排/会话状态实时投影，不依赖内存 `pending()`（旧终端决策 pending 保持原逻辑）；
  - React 的 `useGlobalApprovals` 合并现有会话审批与编排收件箱接口/实时事件（保留 8s 兜底但不得新增轮询主控任务要求；优先事件 + 重连快照）；`ApprovalInbox` 增加类别筛选/标签、回执展示、深链与动作回调；`ParallelDeckShell` 接线到 `openExistingAgentSession`/聚焦节点；`NativeChatPage`、`MissionHud`、`AgentDrawer` 接收 focus 参数。
  - Android：`ServerNotificationModels.kt` 为 `ServerNotificationEvent` 增加可选 kind（新事件忽略未知字段兼容）；`AiRepository.kt` 增加收件箱拉取与动作封装；`AiTaskNotifications.kt`/`AiTaskMonitor.kt`/`AiTaskSyncWorker.kt` 同步条目、回执与去重（保留现有前台连接 + WorkManager 补偿模型，不新增轮询）；`ServerDecisionViewModel.kt`/`ServerDecisionHost.kt` 扩展编排条目与回执展示；`AiConversationScreen.kt` 支持深链 focus；`AiApprovalCard.kt` 保留工具审批职责。
- 重启/断连：收件箱投影从持久编排文件 + 会话文件重建；回执持久在编排文件；客户端断连/重连以 snapshot revision 对齐；不重复提醒已处理条目。

### 6.5 计划修改文件与测试

- 修改/新增：`services/orchestration_service/{inbox,store,wake}.rs`、`services/ai_chat_service/{delegation,mod}.rs`（取消编排路径业务提问直接唤醒；保留旧委托行为）、`services/app_notification_service.rs`、`web/handlers/{app_notification_handler,ai_chat_handler,desktop_dispatch}.rs`、`web/server.rs`、`commands/{ai_chat,mod}.rs`、`desktop.rs`、`models/{ai_chat,orchestration}.rs`。
- React：`src/services/tauri/aiChat.ts`、`src/components/deck/{ApprovalInbox,useGlobalApprovals,ParallelDeckShell}.tsx`、`src/components/agent-chat/{NativeChatPage,MissionHud,AgentDrawer,AgentMessageList}.tsx`、相关 CSS（`AgentChat-mission.css`/deck 样式）。
- Android：`data/{ServerNotificationModels,AiModels,AiRepository}.kt`、`ServerDecisionViewModel.kt`、`ui/{ServerDecisionHost,AiConversationScreen,AiTaskAgentPanels}.kt`、`notifications/{AiTaskNotifications,AiTaskMonitor,AiTaskSyncWorker}.kt`、对应单测。
- 测试：Rust `inbox_projects_business_question_blocked_gate_and_review_items_with_deep_links`、`inbox_receipt_is_persisted_and_idempotent_across_restart`、`ordinary_progress_never_creates_inbox_item_or_wakes_coordinator`、`inbox_snapshot_recovers_after_disconnect_and_restart`；前端新增 `scripts/test-orchestration-inbox.mjs`（收件箱投影/回执/深链/筛选）并回归 `test-approval-risk.mjs`、`test-delegated-navigation.mjs`、`test-subagent-drawer.mjs`；Android `AiOrchestrationModelsTest.kt`/通知映射测试。

### 6.6 独立通过条件与命令

- 通过条件：四类条目 + 阶段门 + 回执在桌面、完整 Web、Android 一致展示并深链到具体任务/尝试/门/子会话；作答/决策/取消/重试都生成一次回执并在重启后保留；普通进度不产生条目、不唤醒主控；旧终端决策接口与既有审批风险分类回归通过；双端命令/路由覆盖检查通过。
- 命令同 2.7，另执行：`node scripts/test-orchestration-inbox.mjs`、`node scripts/test-approval-risk.mjs`、`node scripts/test-delegated-navigation.mjs`、`node scripts/test-subagent-drawer.mjs`、`node scripts/test-native-ai-session.mjs`。

---

## 7. P1-⑥ Worktree 准备与清理可见化

### 7.1 已实现 / 缺口

- 已实现：`create_session_worktree` 在 `<repo>/.terminal-buddy/worktrees/<short-id>` 创建分支与工作副本，记录 `branch/path/originRepo/baseBranch`；`worktree_diff_detail` 返回相对基线的 stat/diff/未提交行数；`merge_worktree_into_origin` 校验子会话不活跃、Worktree 无未提交修改、主仓库当前分支与基线一致、无未完成 merge，冲突回滚；`delete` 前 `ensure_worktree_clean_and_remove` 阻止删除有未提交修改的 Worktree（保留本地分支）；发送失败回滚删除孤立子会话与 Worktree。
- 缺口：未记录创建前显式起始提交（`baseCommit`），未记录主工作区未提交改动边界（当前 `git worktree add -b` 只基于仓库当前检出，不携带主工作区脏改动，但无可见说明）；创建/初始化/Agent 启动三段不可区分；清理只拦脏工作区，未拦未合并提交；失败/清理状态不跨端可见；删除父/子会话与 Worktree 清理交互不完整。

### 7.2 纳入与非目标

- 纳入：Worktree 记录含分支/起始提交/主工作区改动边界；分阶段状态与错误可见；创建/初始化/Agent 启动可区分；清理保护未合并分支与脏工作区并返回结构化原因；失败回滚与审计；三端展示；单会话 Worktree 兼容。
- 非目标：自动 stash/搬运主工作区改动、自动强制清理/`--force` 删除、自动合并分支（合并仍显式）、P2 多主机工作区同步。

### 7.3 领域规则与关键转移

- 创建（`worktrees.rs`，复用并扩展 `create_session_worktree`）：
  1. 记录 `planned`；
  2. 读取 `originRepo`、`baseBranch`（分离 HEAD 时允许为空但 `baseCommit` 必须有），执行 `git rev-parse HEAD` 得 `baseCommit`，读取主工作区 `git status --porcelain` 得 `sourceDirty`（只做边界记录，绝不 `stash`/`checkout`/搬运/修改主工作区）；
  3. 标记 `creating`，执行 `git worktree add -b <branch> <path> <baseCommit>`（显式起始提交，避免创建期间主分支移动导致基线漂移）；
  4. `created` → `initializing`（准备会话目录/所需初始化；当前无自定义初始化脚本也要显式经历并记录 `initializedAt`）→ `initialized`；
  5. 创建子会话（将其 `AiWorktreeInfo.baseCommit` 等写入并持久化）→ `agent_starting` → `send` 成功 worker 接受后 `agent_started`/`active`；任一步失败记录 `stageError{stage, code, message}` 并转 `failed`，按顺序清理仅限干净且未启动/未合并的副本（脏则保留并标 `cleanup_blocked`）。
- 失败回滚：`send` 失败时先释放子会话进程、再按清理保护判断移除工作副本；不删除有改动的工作副本或分支；父会话尝试记录失败原因。
- 清理保护（`cleanup_pending`/显式清理接口/删除会话/合并路径共用校验）：
  - 活跃会话（`running/approval/background/stopping`）拒绝；
  - `git status --porcelain` 非空（含未跟踪）→ `worktree_dirty`，返回计数与样例，不传 `--force`；
  - 分支包含未合并到目标/基线分支的提交（`git merge-base --is-ancestor <branchTip> <targetTip>` 失败或目标不存在）→ `worktree_unmerged`，保留分支与工作副本并提示先合并/提交；
  - 主仓库分支不匹配/存在未完成 merge/合并冲突 → 现有保护保持；
  - 成功合并或确认已合并且干净 → `git worktree remove`（不带 `--force`）→ `cleaned`（保留或按现有约定删除本地分支需明确策略，默认保留分支以便追溯，合并成功后当前行为移除工作副本保留分支）；仅分支已合并且工作区干净才自动清理。
  - 删除会话：`ensure_worktree_clean_and_remove` 升级为共用保护（脏 + 未合并都拒绝），删除失败时会话不删除、返回原因；禁止 `--force` 静默清理。
- 迟到/取消/重启：取消/重启不自动清理 Worktree；重启后 Worktree 记录与阶段从编排/会话文件恢复（文件存在性、脏/未合并状态在按需查询时重算并写回 `lastChecked*`）；迟到事件不改变已清理状态的历史记录（保留 `cleaned` 记录而非抹除）。

### 7.4 幂等与迁移

- 同一 `worktreeId` 清理操作按幂等键去重；重复清理已 `cleaned` 返回现状；并发清理串行（复用 `Cell.merging` 类似互斥或编排锁）。
- `AiWorktreeInfo` 新增字段可选/default；旧会话 Worktree 无 `baseCommit` 时回退 `baseBranch`/HEAD 并标注 `legacy` 读取（不回写破坏旧文件）；新创建记录显式写入。单会话 `use_worktree` 也使用显式 `baseCommit` 与阶段记录（保持现有测试 `worktree_isolation_diff_and_merge_roundtrip` 通过）。

### 7.5 计划修改文件与测试

- 修改/新增：`terminal-buddy/src-tauri/src/services/ai_chat_service/session_ops.rs`（`create_session_worktree` 返回/写入 `baseCommit`、阶段回调；`ensure_worktree_clean_and_remove` 增未合并保护）、`services/ai_chat_service/{mod,delegation}.rs`（预创建 Worktree / 绑定尝试 / 失败回滚）、`models/ai_chat.rs`（`AiWorktreeInfo`、`AiAgent` 可选字段）、`services/orchestration_service/{worktrees,attempts,store}.rs`、`commands/ai_chat.rs`、`web/handlers/{ai_chat_handler,desktop_dispatch}.rs`、`web/server.rs`。
- React：`MissionHud.tsx`（分支/起始提交短 SHA/阶段/脏与未合并状态/清理按钮与禁用原因）、`AgentDrawer.tsx`、`NativeChatPage.tsx`、`aiChat.ts` 类型与命令；Android：`AiModels.kt`、`AiRepository.kt`、`AiTaskAgentPanels.kt`/`AiConversationScreen.kt` 展示与清理动作/原因。
- 测试：`worktree_records_explicit_base_commit_and_main_checkout_dirty_boundary`、`worktree_stages_distinguish_create_initialize_and_agent_start_failures`、`worktree_cleanup_refuses_dirty_and_unmerged_and_never_force_removes`、`cancel_or_restart_never_cleans_dirty_or_unmerged_worktree`、`delete_and_merge_paths_share_cleanup_guard`、`single_session_worktree_roundtrip_unchanged`。

### 7.6 独立通过条件与命令

- 通过条件：每个 Worktree 可见分支/起始提交/主工作区脏边界；创建、初始化、Agent 启动失败可区分；脏或未合并 Worktree 的清理/删除/取消都被拒绝并给出结构化原因且不执行 `--force`；干净已合并可清理；旧会话与单会话 Worktree 回归通过。命令同 2.7（另跑 `cargo test --lib ai_chat_service` 中 Worktree 相关测试与现有 `scripts/test-git-operation-state.mjs`（若前端改动涉及））。

---

## 8. P0 → P1 分步实施顺序与独立验收

每一步都可独立合并/回滚，前一步不依赖后一步；每步完成后执行该步测试并保留旧回归。

| 步骤 | 内容 | 前置 | 独立交付与通过条件 |
| --- | --- | --- | --- |
| Step 1（P0-①） | 编排模型、存储、DAG 校验、逻辑任务/尝试/子会话关联、`tb_plan_tasks` 与 `tb_delegate_task` 编排分支、摘要投影、重启对账、命令/路由/客户端读取 | 基线快照 | 2.7 全部通过；旧委托与普通聊天测试不变 |
| Step 2（P0-②） | 尝试重试、失败原因、Worktree 选择记录、尝试围栏、迟到/重复事件审计、断连/超时模型、重试/取消接口与 UI | Step 1 | 3.7 全部通过；旧 `wait`/限流/委托测试不变 |
| Step 3（P0-③） | 阶段决策门、三端真实决策与回执、定向唤醒/并行隔离、不再因业务提问/进度唤醒主控（编排路径） | Step 1（尝试围栏可选并行 Step 2 但建议顺序） | 4.7 全部通过；工具审批与权限测试不变 |
| Step 4（P1-④） | 结构化交付、变更摘要校验、执行/审阅状态分离、审阅/退回/再交付、`tb_task_report` | Step 1–3 | 5.6 全部通过；旧 `<delegation_result>` 兼容 |
| Step 5（P1-⑤） | 收件箱统一投影、四类条目 + 阶段门、持久回执、React 指挥舱扩展、Android 通知/决策扩展、深链 | Step 3、Step 4（可先接阶段门/阻塞，再补交付待审） | 6.6 全部通过；旧 `/api/notifications/decisions` 回归 |
| Step 6（P1-⑥） | Worktree 起始提交/脏边界、阶段可见、清理保护未合并/脏、跨端展示与失败回滚 | Step 1（与 Step 2 的 Worktree 选择衔接） | 7.6 全部通过；单会话 Worktree 与现有合并测试通过 |

**跨步约束**：P0 三步完成后再推进 P1；每步都需同时更新 `models/ai_chat.rs` 兼容测试（旧 JSON 反序列化）、`check-invoke-coverage.py`、MCP schema `<5KB` 与 `tb_session_read <8KB` 测试；涉及 UI 时同步 React 与 Android 类型/展示，不留下单端未知字段崩溃。

---

## 9. 贯穿验收场景（端到端）

场景名称：**调研 A/B 并行汇合 → 方案人工确认 → 实现失败后重试 → 审阅退回 → 再次交付 → 通过**，并叠加重启、并行不中断、迟到结果与脏 Worktree 保护。

| 阶段 | 操作（主控/用户/系统） | 服务端事实状态 | 断言/验证点 |
| --- | --- | --- | --- |
| 0. 建图 | 用户在父会话发起多阶段需求并显式选择配置（如研究 Claude、方案/审阅 Codex、实现 Antigravity 指定模型/档位）；主控调 `tb_plan_tasks` 声明任务 A/B（调研，无依赖、`reviewRequired=false`）、C（方案，依赖 A+B）、D（实现，依赖 C 且 `before_start` 门 `plan_approval`）、E（审阅，依赖 D，`role=review`） | `Orchestration.active`；任务 A/B `ready`，C/D/E `pending`；D 绑定 `before_start` 门；所有 `target` 已按显式选择冻结；校验无环；重复声明同 `clientRequestId` 返回同图 | 图持久化到 `Orchestrations/<id>.json`；旧委托/普通会话无变化；显式选择逐字段一致 |
| 1. 并行调研 | 主控分别 `tb_delegate_task(planId, taskKey=A/B)`；服务端创建尝试 A1/B1、子会话、共享或 Worktree 按选择 | A/B `running`（独立子会话）；C 仍 `pending` | A/B 并发不受彼此影响；同一 `clientRequestId` 重复派发不新建；普通进度只更新各自卡片、不唤醒主控 |
| 2. 汇合与方案 | A1 先完成并提交结构化交付（或按无审阅任务交付）；B1 仍在运行 | A `completed`；C 仍 `pending`（等待 B）；B `running` | 汇合必须等全部前置；A 完成不放行 C；B1 进度事件不唤醒主控 |
| 3. 方案与决策门 | B1 完成 → C 变 `ready`；主控派发 C1 → C1 提交方案交付 → C 完成就绪；D 因 `before_start` 门开启进入 `waiting_decision`（收件箱 `stage_gate`） | C `completed`；D `waiting_decision`；门 `open`；C1 交付保存 baseline/changeRef/证据/已知问题 | D 及后继锁定；并行分支（如另派 F）继续运行不受门影响；开门不唤醒主控；重启模拟：门仍 open、收件箱快照重建 |
| 4. 跨端决策 | 用户经 Android（或 Web）提交门决策 `approved`（带 `requestId/expectedRevision`）；若同时从桌面重放同请求/旧修订 | 门 `approved` + 持久回执；D `ready`；仅一次定向唤醒主控；重复/冲突请求按幂等/409 处理 | 三端看到一致决策与回执；并行任务未中断；后续普通进度不唤醒主控 |
| 5. 实现失败与重试 | 主控派发 D1（尝试 1，按冻结选择与 Worktree 选择）；D1 因 Agent 错误失败（如 CLI 报错/进程退出），记录失败原因；D1 的 Worktree 保持可见；用户/主控显式重试（`retryOfAttemptId=D1`，选择沿用/显式选择 Worktree 策略）→ D2 | D1 `failed`（原因持久）；D `failed`→新尝试 D2 `running`；旧尝试/Worktree 记录保留；任务配置未变 | 活动/未确认尝试重试被拒；D2 保留显式引擎/模型/供应商/档位；D1 迟到终态若到达只记 `lateEvents`、不解锁 E、不覆盖 D2 卡片、不重复唤醒 |
| 6. 中途重启/断连 | 在 D2 运行中模拟服务重启（或客户端断连/`wait` 超时）；重启后对账；客户端重连拉快照 | D2 对应子会话收敛 `interrupted`；D2 `interrupted`（不自动重试/不自动清理）；图、门、回执、收件箱保留；`needs_reconciliation`/超时不等于停止；outbox 只重放未送达事件一次 | 无重复派发、无重复回执/唤醒；断连期间任务继续（不因断连停止）；重启后需显式重试/恢复 |
| 7. 再次实现与交付 | 显式重试生成 D3（沿用配置与 Worktree 选择，若复用旧 Worktree 需干净且同基线）；D3 成功提交 `Delivery` round | D3 `completed`（执行）+ 有效交付；D `awaiting_review`（非完成）；E 可变 `ready` 由主控派发审阅 E1 | 执行完成与审核通过分离；交付摘要服务端计算；缺交付则 D `blocked` 而非完成 |
| 8. 审阅退回 | E1 调用 `tb_task_report(kind=review, decision=changes_requested, deliveryId, changeDigest)` 指明问题；服务端核对 E1 为当前审阅尝试且摘要一致 | E1 完成；D `reviewStatus=changes_requested`；E 完成或需下一轮；D 后继锁定；退回意见关联旧交付（不可变） | 审阅必须引用同一变更；旧审阅迟到/重复不生效；退回不自动解锁；收件箱/回执记录 |
| 9. 再次交付与通过 | 主控对 D 显式重试（新尝试 D4，带退回意见）→ D4 提交新 `Delivery`（round+1，引用旧交付）→ 新审阅 E2 引用新交付与摘要 `approved` | D `executionStatus=completed` + `reviewStatus=approved` → `completed`；后继放行；旧交付/旧审阅保留；回执持久 | 旧交付审阅不能批准新交付；新审阅通过后才解锁后继；迟到/重启不改变结论 |
| 10. 脏/未合并 Worktree 保护 | 对某失败/完成尝试的 Worktree 制造未提交改动或未合并提交，触发清理/删除/合并前清理/取消流程 | 清理返回 `worktree_dirty` 或 `worktree_unmerged`；不执行 `--force`；Worktree 路径、分支与内容保留；记录 `cleanup_blocked` 原因 | 清理保护对脏工作区与未合并分支均生效；已合并且干净才可移除；重启/取消不自动清脏 Worktree；三端可见原因 |
| 11. 收尾断言 | 检查最终图、尝试历史、交付/审阅、回执、收件箱与 Worktree 记录 | 所有状态与操作历史可追溯；旧会话文件未被破坏 | 旧普通聊天、传统委托、工具审批/权限测试全部回归；双 feature、React、Android 检查通过 |

**自动化落地**：Rust 在 `orchestration_service/tests.rs` 增加一个使用临时数据目录与假 worker 的贯穿单测（模拟重启通过卸载/重载 `Cell` 与调用 `normalize_loaded_session` 对账；不启动真实 Agent CLI），并拆分断言到上述各点的单元测试；前端 `scripts/test-orchestration-inbox.mjs` 用夹具验证收件箱投影/回执/深链/门卡/尝试围栏显示；Android 新增 DTO/通知映射与门决策单测；真实模型联调仅在隔离环境按 [原生 AI 会话 API：真实 CLI 联调必须隔离](../guides/原生AI会话API.md#真实-cli-联调必须隔离) 另行显式执行，不作为默认单测。

---

## 10. 验证命令与通过条件

> 以下为实施完成后的验证命令，本规划阶段不执行产品验证，也不声称已通过。

| 层 | 命令（在指定目录执行） | 通过条件 |
| --- | --- | --- |
| Rust 桌面/共享 | `cd terminal-buddy/src-tauri && cargo check`、`cargo test --lib` | 编译通过；新增编排测试、`delegation_tests`、`lifecycle_tests`、`upgrade_protocol_tests`、MCP schema `<5KB` 与 `tb_session_read <8KB` 全过；旧 JSON 兼容测试通过 |
| Rust server feature | `cargo check --no-default-features --features server`、`cargo test --no-default-features --features server --lib` | 共享模块、运行时、Web API 无桌面依赖；路由/工作流在无头 feature 下通过 |
| 前端类型与脚本 | `cd terminal-buddy && npx tsc --noEmit`、`node scripts/test-orchestration-inbox.mjs`、`node scripts/test-approval-risk.mjs`、`node scripts/test-delegated-navigation.mjs`、`node scripts/test-subagent-drawer.mjs`、`node scripts/test-delegation-message.mjs`、`node scripts/test-native-ai-session.mjs` | 严格 TS 无错误；收件箱/回执/深链/阶段门/尝试与旧回归脚本全过 |
| 命令覆盖 | `cd terminal-buddy && python scripts/check-invoke-coverage.py` | 新增 `invoke()` 与 Tauri/Web 路由/桌面注册全覆盖 |
| Android | `cd android && .\gradlew.bat :app:testDebugUnitTest :app:assembleDebug` | 新增编排/收件箱/门/Worktree DTO 与通知映射单测通过，Debug 构建成功 |
| 文档与差异 | `git diff --check`；对本计划做链接/锚点检查；实施分支 `git diff --check` | 无空白/冲突标记；所有 Markdown 相对链接存在、锚点有效；用户未提交改动未被覆盖 |
| 可选真实联调 | 按隔离数据目录/工作区/密码文件与独立端口启动 `npm run server:dev`，显式 `--allow-live` 运行 `node scripts/smoke-ai-chat.mjs`（仅限明确授权） | 不默认执行、不使用生产凭据、不影响用户实例；仅作为真实模型补充验证，不能替代单测/夹具 |

**实施阶段命令说明**：不使用部署、更新或发布脚本作为本地验证；Windows 上路径比较/子进程沿用 `PathService::normalize_child_process_path_str`；阻塞 Git/文件/编排 I/O 遵守 `claude_task`/`spawn_blocking`。

---

## 11. 实施隔离方案与受保护改动

### 11.1 保护目标

- 用户当前 `dev` 工作区的 16 个已修改文件 + 1 个未跟踪脚本（0.3 节）不得被覆盖、清理、暂存、提交或删除。
- 新实施必须在包含上述改动的代码基线上进行：尤其是 `ai_orchestrator_mcp.rs` 的有效权限逻辑、`delegation.rs` 的跨供应商权限模式、`ApprovalCard.tsx`/`AiApprovalCard.kt` 的“完全放行”按钮与 `database_service.rs` 单测清理。
- 不把用户 WIP 脚本 `terminal-buddy/scripts/e2e-native-permissions.py` 纳入提交或执行。

### 11.2 推荐隔离流程（实施阶段由新 Claude 执行）

1. **只读记录基线**：记录 `git status --porcelain=v2`、`git diff --binary` 校验摘要与未跟踪文件列表到仓库外临时目录（例如 `%TEMP%`），不写入仓库、不改用户工作区；记录当前 `git rev-parse HEAD`。
2. **创建基于当前工作区快照的隔离工作树**（不移动 `dev` 分支、不改主工作区索引/文件）：
   - 用 `git stash create`（或等价的不改工作区的快照对象，如 `git commit-tree` 写入临时对象）生成包含用户已跟踪改动的快照提交；未跟踪脚本不参与产品构建，保持在原处不动。
   - 例如 `git worktree add --detach ../terminal-buddy-orch-impl <snapshot-commit>`（或 `.claude/worktrees/...` 之外的独立目录），在新工作树内创建实施分支 `feat/multi-agent-durable-orchestration`。若环境不允许创建临时对象/工作树，则改在独立克隆中应用 `git diff` 补丁，绝不在原工作区切换分支或清理。
3. **只改隔离工作树**：所有产品源码/测试修改、构建与测试都在隔离目录完成；不修改用户主工作区的任何文件；如需查看未跟踪脚本仅只读。
4. **提交/交接**：实施代理在隔离分支按阶段提交（不推送到远端、不合并进 `dev`）；交付给 Codex 校验时提供：基线快照提交、实施分支/提交、变更列表、测试命令与真实输出、仍需人工合并的说明。Codex 使用全新工作树/检出（从实施分支）独立运行校验命令并复核用户改动摘要未变；不得在原 `dev` 工作区覆盖用户文件。
5. **与用户改动合并**：待用户审阅后，由用户决定将实施分支 rebase/cherry-pick/合并到其工作区；因实施快照已包含用户改动，合并冲突集中在共同修改的意图合并而非基线丢失。若实施期间用户主工作区继续变化，合并前重新比对基线摘要并报告差异。

### 11.3 校验区分策略

- **基线保护校验**：每次实施阶段开始/结束及 Codex 校验时重算用户修改文件摘要与未跟踪文件清单，确认主工作区 `dev` 未被改动；`git diff --check` 同时检查隔离分支与主工作区状态。
- **实现与校验分离**：Codex `gpt-6.2-sol` 独立校验不得只看实施代理自述；必须从实施分支（或导出补丁）在隔离工作树重新执行第 10 节命令与第 9 节贯穿测试，重点复核：权限不升、显式选择保持、迟到结果不解锁、重启/断连语义、清理不 `--force`、跨端协议 camelCase/可选字段、双 feature、MCP `<5KB`。
- **文档校验**：本计划文档链接/锚点与 `git diff --check` 单独验证；文档不包含产品验证结论。

---

## 12. 风险、未决项与交接清单

### 12.1 主要风险与缓解

1. **锁与跨文件原子性**：编排文件 + 会话文件 + Git 无常驻事务；用“意图/outbox 先落盘 + 幂等键 + 修订号单调 + 无嵌套锁”缓解；新增测试必须覆盖发送失败回滚与重启重放。
2. **MCP Schema 5KB / 返回 8KB 上限**：新增工具/字段可能超限；实施前先测 `tools_list_value()` 字节并压缩描述/合并紧凑 action 工具，保持 `<5000`；不得放宽 Antigravity 防护。`tb_task_report`/状态返回亦需裁剪。
3. **重启语义变化**：现有 `normalize_loaded_session` 把活跃会话一律 `interrupted`，可能丢失运行中阶段细节；编排对账必须区分 `interrupted` 与 `needs_reconciliation`，不自动重试/清理，保留可追溯失败原因。
4. **旧路径回归**：编排钩子若侵入旧 `wake_parent_once`/限流重试/业务提问唤醒会破坏传统委托；必须保留“无编排参数走旧路径”的隔离分支与回归测试。
5. **协议投影膨胀**：禁止把完整图/子会话消息放入每帧会话更新；仅下发摘要/revision，详情按需拉取；`trim_realtime_payload` 与 `/ws/ai` 负载测试覆盖。
6. **Worktree 保护与用户数据**：清理保护不得执行 `--force`，不得移动/暂存主工作区改动；起始提交与脏边界只读记录；失败回滚仅在确认干净且未启动/未合并时移除副本。
7. **权限与阶段门混淆**：阶段门不得替代/放宽工具审批或 `permission_mode`；保留当前未提交的权限/审批改动（含 `dontAsk`/`auto`/完全放行按钮）不回归。
8. **Android 后台同步与重复通知**：扩展收件箱/回执时保持前台连接 + WorkManager 补偿与去重；旧服务端缺字段/未知字段兼容。
9. **未提交改动冲突**：16 个修改文件和 1 个未跟踪脚本与实施文件高度重叠；严格按第 11 节隔离快照与摘要校验，禁止清理/提交用户改动。

### 12.2 未决项（实施前可安全默认，无需等待用户确认）

- 编排文档存储选择 JSON 原子文件（与 `AiSessions` 一致）而非 SQLite：如实施发现需要索引，必须另走 `DatabaseService` 迁移模式并补充计划说明。
- `tb_plan_tasks`/`tb_task_report` 工具命名与字段精确形态以实施时 Schema 5KB 实测为准；语义契约（声明图、提交交付/审阅、幂等、服务端校验、不轮询）不可削减。
- 阶段门动作的具体 UI 布局在现有 `StageGateCard`/收件箱/任务面板内决定，不新增独立看板或路由；React 桌面与完整 Web 共用组件，Android 使用等价 Compose 卡。
- 业务提问在编排路径下默认只进收件箱、不唤醒主控；若后续产品要求主控必须同步知情，应以“受影响步骤定向事件”扩展而非恢复普通进度 `send`。
- 旧 `AiWorktreeInfo` 无 `baseCommit` 的历史 Worktree 只读回退显示（不回写旧文件）；其清理仍执行新增脏/未合并保护。
- 真实 CLI 联调范围与额度授权由用户显式决定；默认以隔离夹具/单测验收，不以协议夹具冒充真实模型验证。

### 12.3 交给新 Claude 实施会话的启动清单

1. 只读核对 [AGENTS.md](../../AGENTS.md)、[原生 AI 会话 API](../guides/原生AI会话API.md)、本计划、当前 `git status` 与未提交差异快照；确认 `dev` 工作区改动清单与摘要。
2. 按第 11 节创建隔离工作树（包含用户当前改动快照），记录基线；不提交/不改写用户主工作区。
3. 按第 8 节 Step 1→Step 6 实施，每步先写/更新受影响的旧回归测试再改实现；同步双 feature、Tauri 命令/Web 路由/desktop_dispatch 注册、React 桌面/Web 与 Android 消费路径、MCP schema 体积测试。
4. 用第 9 节贯穿场景和第 10 节命令自验；如实记录失败与限制，不把部署/发布脚本当本地验证。
5. 完成实现后交由 Codex `gpt-6.2-sol` 在独立环境按第 11.3 节校验；报告基线保护结果、实施提交/补丁、测试输出与未决问题。
