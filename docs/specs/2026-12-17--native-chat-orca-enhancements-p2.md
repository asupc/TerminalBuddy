# 原生会话体验增强二期设计（参考 Orca，不含多 Agent 编排）

> 日期：2026-12-17  
> 参考项目：[stablyai/orca](https://github.com/stablyai/orca)  
> 适用范围：TerminalBuddy 原生 AI 会话（Rust 后端 `ai_chat_service` + PC 桌面/Web 前端 `src/components/agent-chat/` + Android 客户端 `android/`）  
> 范围约束：**不包含**多 Agent 编排（Worker 池、自动派发、任务调度图等），聚焦单会话深度交互与日常研发效率。

---

## 1. 背景与目标

一期增强（[2026-12-16 规范](2026-12-16--native-chat-orca-enhancements.md)）已补齐 Todo/Plan 进度卡、子代理抽屉、系统事件分隔条、单轮改动 Diff 汇总、队列失败暂停/合并发送、三引擎模型热切换、`@` 文件搜索与附件以及 Android 端对应能力。

二期对照 Orca 的单会话高阶体验，按**投入产出比**划分为三批（Wave 1 / 2 / 3），每批可独立交付与验证，所有协议扩展保持 `#[serde(default)]` 向后兼容：

- **Wave 1（快速见效）**：Plan 模式与分级审批卡（含内联修改意见）、`file:line` 智能跳转、上下文一键压缩/清空、会话导出 Markdown（含删除前引导）、完成/审批提示音与静音开关。
- **Wave 2（核心操控）**：会话回溯（Rewind to here）、从某轮分叉新会话（Fork from this turn）、全局命令面板（`Ctrl+K` / `F1`）。
- **Wave 3（重度扩展）**：5h / 周配额状态栏与窗口自定义、语音听写（Push-to-Talk）与回复朗读、单会话 Git Worktree 隔离。

---

## 2. Wave 1 详细设计（第一批）

### 2.1 Plan 模式开关 + 分级审批卡与内联修改意见

**痛点**：当前审批卡只有「允许 / 拒绝」两档；面对 `ExitPlanMode` 等方案审批，若想让 AI 按某条意见修改方案，必须先点拒绝、再回到主输入框手打一条补充消息。

**协议扩展**：
- `AnswerAiApproval`（`src-tauri/src/models/ai_chat.rs`）：
  - 新增 `feedback: Option<String>`（`#[serde(default)]`）：拒绝或要求修订方案时附带的自然语言修改意见。
  - 新增 `mode_override: Option<String>`（`#[serde(default)]`）：审批通过时可选切换后续执行模式（如 `"auto_edit"` 批准并自动允许编辑 / `"ask_edit"` 批准但逐次确认）。
- `AiSession`（可选）：新增 `plan_mode: bool`（`#[serde(default)]`），记录当前会话是否开启 Plan 模式。

**后端要点**：
- **Plan 模式切换**：新增 `ai_session_set_plan_mode(id, enabled)`（Web：`POST /api/ai/sessions/{id}/plan-mode`）：
  - Antigravity（ACP）：直接复用 `set_config_option("mode", "plan" | "code")` 热切换。
  - Claude / Codex：写入 `session.plan_mode`，若空闲则退休常驻进程并在下轮启动参数中注入对应模式（或在发送首条消息时按引擎协议设置）。
- **审批反馈透传**：`answer()` 收到 `feedback` 时：
  - Claude Hook / `control_response`：将 `feedback` 写入 deny 的 `message` 字段，CLI 会在同一回合内直接按该意见继续修订，无需用户二次发消息。
  - Codex / ACP：若底层协议支持 `reason`/`message` 则透传，否则在拒绝后自动以 `feedback` 启动下一条续发消息。
  - 回执消息 `approvalReceipt` 的 `detail` 自动拼接用户的 `feedback` 摘要。

**前端要点（PC + Android）**：
- 输入框底部操作栏新增紧凑 `Plan` 切换胶囊（激活态高亮，支持跨引擎显示当前状态）。
- `ApprovalCard.tsx` & `AiApprovalCard`（Android）：
  - 识别 `ExitPlanMode` 或含方案正文的审批，展示 A / B / C 三档选项（`1` 批准并自动编辑、`2` 批准但逐次确认、`3` 继续完善方案）以及折叠/常驻的**内联意见输入框**（PC 支持 `Ctrl+Enter` 直接提交修订意见）。

---

### 2.2 聊天内 `file:line` 智能跳转链接（PC）

**痛点**：助手回复或工具日志经常输出 `src-tauri/src/services/ai_chat_service/session_ops.rs:412`、`README.md:10#L20`，目前只是纯文本或行内代码，需手动去文件树定位。

**设计要点**：
- 在 `AgentMessageList.tsx` 的 Markdown 渲染（行内 code 与普通文本）以及工具摘要中，增加轻量路径匹配器：
  - 匹配规则：`<相对路径或文件名>:<行号>(:<列号>)?(#L<行号>(C<列号>)?)?`，排除 `http://`、`https://`、时间戳 `12:30:45` 与纯数字。
  - 安全校验：仅解析当前 `tab.projectPath` 内的相对路径（禁止 `..` 越界）。
- 点击后触发项目文件预览/编辑器打开该文件并滚动高亮目标行（复用已有文件查看面板或调用 `open_path` 兜底）。

---

### 2.3 上下文一键压缩 / 清空按钮（PC + Android）

**痛点**：长对话上下文接近 80% 警告线时，用户需手动输入 `/compact` 或 `/clear`，手机端尤为不便。

**协议与后端**：
- 新增统一控制命令 `ai_session_command(id: String, command: "compact" | "clear") -> Result<AiSession, String>`（Web：`POST /api/ai/sessions/{id}/command`）：
  - 仅允许在 `status == "idle"` 且队列为空时触发。
  - `"compact"`：向当前会话投递 `/compact` 指令触发原生压缩（完成后自动产生一期已实现的 `compaction` 系统分隔条）。
  - `"clear"`：退休常驻 CLI 进程，清空 `thread_id`、`todos`、`agents`、`thinking` 并追加一条「已清空上下文，开启新段」系统分隔条（保留历史阅读记录但后续提问不带旧上下文）。

**前端（PC + Android）**：
- PC：在上下文用量条 popover / 头部状态区提供「压缩上下文」「清空上下文」两个按钮（清空带二次确认）。
- Android：在 `AiUsageCard` 展开区与「对话操作」底部菜单中增加「压缩上下文」「清空上下文」。

---

### 2.4 会话导出 Markdown（含删除前引导）

**设计要点**：
- 纯前端组装导出（无需额外后端状态，PC 与 Android 均可离线执行，后续也可补 CLI/REST 接口）：
  - 头部元数据：会话标题、Agent & 模型、项目路径、导出时间。
  - 正文：按顺序保留所有主线程 `user`、`assistant` 正文与 `modelSwitch` / `compaction` / `approvalReceipt` 分隔说明；工具调用仅保留单行动作摘要（过滤冗长 JSON/日志体），图片记为 `[图片: filename]`。
- **入口**：
  - PC：原生会话头部菜单新增「导出 Markdown」（触发浏览器下载 / Tauri 文件保存对话框）；删除会话确认框底部提供「先导出再删除」次按钮。
  - Android：「对话操作」菜单新增「导出 Markdown」（通过系统 Share Sheet 分享或保存 `.md`）；`AiDeleteDialog` 提供「导出并删除」入口。

---

### 2.5 完成 / 待审批提示音与静音开关（PC）

**设计要点**：
- 使用 Web Audio API 合成两段极简柔和提示音（无外部音频文件体积负担）：
  - **回合完成**：轻柔双音上升（如 C5 → E5，120ms）。
  - **等待审批**：温和提醒双脉冲（如 A4 × 2）。
- 仅在页面失焦（`document.hidden`）或非当前活跃标签完成/进入 `approval` 时播放，避免打扰正在盯屏的用户。
- 设置项存入 `appSettings`（全局开关 + 默认音量），并在原生会话头部提供单会话「静音 / 取消静音」图标按钮。

---

## 3. Wave 2 详细设计（第二批）

### 3.1 会话回溯（Rewind to here）

**交互流程**：
1. 在任意已完成的**用户消息**操作条上点击「回溯到此处」（PC 悬停条 / Android 气泡操作栏）。
2. 弹出确认框，明确展示将被移除的后续轮数；若当前项目是 Git 仓库且该轮记录了文件改动，提供可选项「同时还原该轮之后的未提交文件改动（仅限安全工作区）」。
3. 确认后：
   - 后端裁剪 `messages` 到目标用户消息之前，清空 `todos`、`agents`、`thinking`，退休常驻 CLI 进程（对 Claude/Codex 按协议截断或基于该轮前的 checkpoint 重建上下文）。
   - 前端自动把被回溯的那条用户提问（含原草稿文本、图片附件与 `@` 引用）放回输入框，方便用户改几个字立刻重发。

**协议与后端**：
- `POST /api/ai/sessions/{id}/rewind` / `ai_session_rewind(id, message_id, revert_files: bool) -> Result<AiSession, String>`
- **安全约束**：
  - 仅允许在会话空闲且无排队消息时执行。
  - `revert_files = true` 时，仅允许在每轮开始前由后端自动记录过 `git` checkpoint（如 `git write-tree` 轻量树快照，不污染提交历史）且工作区无外部冲突的前提下执行还原；否则只回溯对话并提示原因。

---

### 3.2 从某轮分叉新会话（Fork from this turn）

**交互流程**：
1. 在任意**已完成的助手回复**（或该轮结尾）上点击「从此分叉」（运行中的当前轮禁用，但允许分叉更早的已完成轮次）。
2. 后端创建一条新的 `AiSession`，记录 `forked_from: Option<AiForkOrigin>`（`{ sessionId, title, messageId }`）：
   - **Claude**：利用 CLI `--fork-session` + `--resume <parent_thread_id>`（若回溯到中间轮次则配合 `--resume-session-at`），父会话完全不受影响。
   - **Codex**：利用 `thread/fork`（或复制截止该轮的会话快照作为新线程上下文起点）。
   - **Antigravity**：复制截止该轮的消息历史与 `config_options`，新会话首轮以摘要/上下文延续。
3. PC 端自动打开新标签并切换过去，顶部副标题展示可点击的 `分叉自：<原会话标题>` 链接；Android 端直接跳转到新会话页。

**协议与后端**：
- `AiSession` 新增 `forked_from: Option<AiForkOrigin>`（`#[serde(default)]`）。
- `POST /api/ai/sessions/{id}/fork` / `ai_session_fork(id, up_to_message_id) -> Result<AiSession, String>`。

---

### 3.3 全局命令面板（Command Palette，`Ctrl+K` / `F1`）

**设计要点（PC）**：
- 顶部居中模态检索框，支持拼音/模糊子序列匹配与键盘 `↑/↓/Enter/Esc`：
  - **会话切换**：快速跳转到任意已打开或最近原生会话 / 终端。
  - **当前会话动作**：切换模型、开启/关闭 Plan 模式、压缩上下文、清空上下文、导出 Markdown、停止当前任务。
  - **工作区文件**：输入 `@` 或切换到文件分组，直接复用 `search_workspace_files` 检索项目文件并插入当前输入框或打开预览。
  - **应用导航**：打开设置、切换主题、切换远程/本地模式。

---

## 4. Wave 3 详细设计（第三批）

### 4.1 5h / 周配额状态栏与窗口自定义

**设计要点**：
- 扩展现有用量探测服务，统一结构化输出各账号/引擎的配额窗口：
  ```ts
  export interface AiQuotaWindow {
    kind: '5h' | 'weekly' | 'daily' | string;
    remainingPercent: number;
    resetsAt?: number | null;
  }
  ```
- PC 底栏与 Android 首页/用量面板展示剩余百分比与重置倒计时，并提供三种显示策略：
  - `auto`（默认）：取最紧（剩余最低）窗口并明确标注窗口标签（如 `5h 65%`、`周 44%`），消除 Orca 早期只显示裸百分比的歧义。
  - `5h`：固定显示 5 小时滚动窗口。
  - `weekly`：固定显示周配额窗口。

---

### 4.2 语音听写（Push-to-Talk）与回复朗读

**架构原则（借鉴 Orca 服务端托管模式）**：
- STT（语音转文字）服务商密钥统一保存在**服务端**（支持 OpenAI Whisper 兼容接口 / Groq Whisper / Gemini 音频转写），不向手机端下发密钥。
- **录音输入**：
  - PC：支持设置长按快捷键（Push-to-Talk）或点击输入栏麦克风按钮，松开后上传音频到 `POST /api/ai/transcribe` 返回文字并插入光标处。
  - Android：输入框旁增加麦克风按钮（短按开始/结束或长按说话），复用同一服务端接口。
- **回复朗读（优先 Android，PC 可选）**：
  - 助手回复操作栏增加「朗读 / 暂停」按钮；朗读前先经轻量 Markdown 清洗器（跳过代码块、URL 与表格分隔符），调用 Android 系统 `TextToSpeech`（PC 调用 Web Speech API），零额外模型下载体积。

---

### 4.3 单会话 Git Worktree 隔离（非多 Agent 编排）

**适用场景**：单个原生会话想让 AI 大改代码，但不想弄脏当前正在开发的主工作区。

**设计要点**：
- `CreateAiSession` 新增可选字段 `use_worktree: bool`、`worktree_branch: Option<String>`。
- 后端在 `<project>/.terminal-buddy/worktrees/<short-id>` 创建独立 `git worktree add -b tb/<slug>`，将该路径设为会话的 `project_path`，并在 `AiSession` 记录 `worktree: Option<AiWorktreeInfo> { root_repo, branch, path }`。
- 会话头部展示绿色分支徽标（点击可查看与主分支的差异或一键合并/打开目录）。
- 删除/归档会话时，后端先执行 `git status --porcelain` 安全检查：
  - 工作区干净：移除 Worktree 目录并**保留本地 Git 分支**（防止误丢代码）。
  - 存在未提交改动：明确提示用户先提交/清理，拒绝静默删除。

---

## 5. 实施顺序与验证策略

| 批次 | 包含项 | 预计改动面 | 核心验证 |
| --- | --- | --- | --- |
| **Wave 1** | 2.1 Plan 分级审批卡、2.2 `file:line` 跳转、2.3 一键压缩/清空、2.4 导出 Markdown、2.5 提示音 | Rust 模型/控制命令 + PC 组件 + Android 组件 | `cargo test` + `tsc --noEmit` + 跨引擎审批/导出回归 |
| **Wave 2** | 3.1 Rewind 回溯、3.2 Fork 分叉、3.3 全局命令面板 | Rust 会话生命周期 + Git tree checkpoint + PC/Android UI | 回溯边界单测、Claude/Codex 分叉隔离测试 |
| **Wave 3** | 4.1 配额窗口、4.2 语音听写/朗读、4.3 单会话 Worktree | 独立服务模块（配额、音频转写、Worktree 生命周期） | Worktree 脏目录保护单测、音频接口鉴权校验 |

> **向后兼容原则**：所有新增 JSON 字段均带 `#[serde(default)]` 与 Kotlin 默认值；旧版 Android/Web 客户端连接新服务端或新客户端连接旧服务端均能平稳降级。
