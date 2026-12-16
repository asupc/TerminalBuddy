# 原生会话体验增强设计（参考 Orca）

> 日期：2026-12-16
> 参考项目：[stablyai/orca](https://github.com/stablyai/orca)（Structured Chat UI）
> 适用范围：TerminalBuddy 原生 AI 会话（Rust 后端 `ai_chat_service` + 桌面/完整网页前端 `src/components/agent-chat/`）

## 1. 背景与目标

TerminalBuddy 原生会话已具备结构化流式消息、`TodoWrite`/`Task*` 任务清单卡、顶层子代理 chip 带与右侧抽屉、实时思考快照、服务端排队与 `steer` 原生插话等核心能力。对照 Orca 的 Structured Chat UI 实践，本次优化聚焦四个高感知短板：

1. **Todo / Plan 跨引擎统一**：Codex 的 `turn/plan/updated` 尚未接入 `AiSession.todos`，导致 Codex 会话缺失底部任务进度卡。
2. **Subagent 过程可见性**：子代理抽屉缺少初始派发 Prompt、当前实时动作、停滞感知、同级切换及主会话等待审批时的状态联动。
3. **消息流阅读与代码审查闭环**：缺少单轮改动文件汇总与内联 Diff 预览、已回答审批的结构化回执卡、上下文压缩分隔条及按轮折叠超长回复。
4. **排队防呆与输入流效率**：回合失败后缺少队列自动暂停与多条合并发送（`Send all`）；缺少 `Ctrl+Enter` 快捷插话、空输入框 `↑/↓` 历史召回、引用回复与审批卡数字键快选。

## 2. 数据协议扩展（向后兼容）

所有新增字段均使用 `#[serde(default, skip_serializing_if = ...)]`，旧会话 JSON 与旧版客户端无破坏性变更。

### 2.1 `AiAgent`（子代理状态）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `prompt` | `Option<String>` | 主线程 `Task`/`Agent` 工具派发时的初始 Prompt；首次捕获后持久化，resume 续跑时不覆盖，实时帧截断至 2000 字符 |
| `currentAction` | `Option<String>` | 子代理最近一次执行的工具动作短行（如 `Read src/App.tsx`），进入终态后清空 |
| `lastActivityAt` | `Option<i64>` | 子代理最近一次产生消息或工具事件的时间戳（毫秒），前端据此区分活跃推进与长时间无输出 |

### 2.2 `AiMessage.systemNotice`（系统事件与回执）

```ts
export interface AiSystemNotice {
  kind: 'compaction' | 'approvalReceipt' | string;
  title: string;
  detail?: string | null;
  decision?: 'accept' | 'decline' | string | null;
}
```

- `kind = "compaction"`：Claude `compact_boundary` 或 Codex `thread/compacted` 触发时写入 `role = "system"` 消息，前端渲染为居中系统分隔条。
- `kind = "approvalReceipt"`：用户提交工具授权或 `AskUserQuestion` 回答后写入 `role = "system"` 消息，前端渲染为紧凑结构化回执卡，保留提问标题、决定状态与所选答案摘要。

### 2.3 `AiSession.queuePaused`（队列失败暂停）

- `queuePaused?: boolean`：当某回合以 `error` 或 `interrupted` 结束且 `pendingInputs` 非空时置为 `true`。
- `take_pending_if_idle` 在 `queuePaused == true` 时不自动出队，避免后续排队消息继续撞入同一失败状态。
- 用户点击「继续执行」（`ai_session_flush`）、「全部合并发送」（`ai_session_flush_all`）或发送新消息成功启动回合时自动清除 `queuePaused = false`。

### 2.4 新增命令与路由

- Tauri 命令：`ai_session_flush_all(id: String) -> Result<AiSession, String>`
- Web API：`POST /api/ai/sessions/{id}/flush-all`
- 浏览器分发：`desktop_dispatch.rs` 注册 `"ai_session_flush_all"`
- 语义：将当前 `pending_inputs` 中的全部消息按队序合并为一条消息（文本以 `\n\n` 拼接、图片顺序合并）立即交付或启动新回合，并清除 `queue_paused`。

## 3. 后端实施要点

1. **Codex Plan 映射（`providers.rs`）**：监听 `turn/plan/updated` 通知（兼容 `params.plan` 数组），将每项 `{ step, status }` 映射为 `AiTodo { content, status, active_form }`（`inProgress` → `in_progress`），直接更新 `data.todos`。
2. **子代理初始 Prompt 与实时动作（`stream_events.rs`）**：
   - 在主线程解析 `Task` / `Agent` tool_use 时提取 `input.prompt`，缓存 `tool_use_id -> prompt` 并回填到对应 `AiAgent.prompt`。
   - 子代理消息或工具块到达时，更新对应 `AiAgent.last_activity_at` 与 `current_action`；终态时清空 `current_action`。
3. **审批回执写入（`session_ops.rs` / `providers.rs` / `helpers.rs`）**：提取问题摘要或工具名与用户的选择结果，在移除待审批项后追加 `approvalReceipt` 系统消息。
4. **压缩边界分隔条（`ai_chat_usage.rs`）**：`compactions` 自增时同步追加一条 `compaction` 系统消息（按当前压缩序号生成稳定 ID 避免重复）。
5. **队列暂停与合并发送（`runtime.rs` / `session_ops.rs`）**：`finish` 落入 `error` / `interrupted` 且队列非空时置 `queue_paused = true`；实现 `flush_all` 与对应测试。

## 4. 前端实施要点

1. **子代理抽屉与 Chip（`AgentDrawer.tsx` / `AgentChips.tsx`）**：
   - 抽屉顶部增加同级子代理切换条（多代理时一键切换）、主会话等待审批横幅（点击关闭抽屉并跳回主对话审批区）。
   - 展示初始 Prompt 折叠卡、运行中实时动作行与 >30s 无活动提示。
   - Chip hover 展示当前动作，主会话处于 `approval` 时对运行中 chip 增加等待态视觉区分。
2. **消息流阅读与改动汇总（`AgentMessageList.tsx`）**：
   - 渲染 `compaction` 分隔条与 `approvalReceipt` 回执卡。
   - 每条用户消息增加悬停操作条（复制 / 引用回复 / 折叠或展开本轮回复），折叠态常驻提示条且绝不隐藏待处理的审批卡。
   - 从每轮的 `Edit` / `Write` / `MultiEdit` 工具调用自动聚合唯一改动文件列表与 `+增 / -删` 统计，生成单轮改动汇总卡，点击文件就地展开彩色行内 Diff 并支持一键复制补丁。
3. **审批卡键盘提速（`ApprovalCard.tsx`）**：为选项增加 `1..9` 序号徽标，焦点不在输入框时支持数字键直接点选。
4. **Composer 增强（`NativeChatPage.tsx`）**：
   - 队列暂停横幅 +「继续执行」按钮；2 条以上排队显示「全部合并发送」按钮。
   - 运行中 `Ctrl+Enter` / `Cmd+Enter` 原生插话（空输入框时直接插话队首）。
   - 空输入框按 `↑` / `↓` 召回本会话已发历史提示词。
   - 引用回复条（Reply Strip）支持点击跳转与 `Esc` 取消。
   - 同一会话重连时不清空已渲染消息，避免闪白。

## 5. 验证清单

- `npx tsc --noEmit`（前端类型检查零错误）
- `python3 scripts/check-invoke-coverage.py`（新增 Tauri 命令注册完整覆盖）
- `cd src-tauri && cargo check`（Windows/桌面 feature 检查）
- `cd src-tauri && cargo check --no-default-features --features server`（服务端 feature 检查）
- `cd src-tauri && cargo test --lib`（Rust 全量单测含新增用例全部通过）
