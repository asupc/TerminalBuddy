# 原生会话 UI 对标 Orca 调研与详细实施计划

> 日期：2026-12-17
> 参考基准：[stablyai/orca](https://github.com/stablyai/orca) Structured Chat UI（`src/renderer/src/components/native-chat/`）
> 目标范围：TerminalBuddy 桌面端与完整网页端原生会话 UI（`terminal-buddy/src/components/agent-chat/`）
> 关联规范：[原生会话体验增强规范](2026-12-16--native-chat-orca-enhancements.md)（后端协议与核心功能增强）；本计划聚焦**页面布局、视觉层级与交互体系全面对齐 Orca**。

---

## 一、Orca 原生会话 UI 调研总结

通过调研 `stablyai/orca` 仓库结构（`native-chat/`、`composer/`、`tools/`、Worker Dock、Subagent Sheet、Interactive Card）及实际交互设计，Orca 的原生会话 UI 具备以下核心特征：

### 1. 整体页面骨架（Three-Zone Centered Canvas）

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Minimal Header（单行紧凑：会话标题 · 状态点 · 工作区/分支 · 快捷操作）   │
├───────────────────────────────────────────────┬──────────────────────┤
│                                               │                      │
│          Centered Transcript Canvas           │   Subagent Sheet     │
│            (max-width: ~820px)                │   (按需右侧展开，     │
│                                               │    窄屏全宽覆盖)     │
│   [User Message]（支持右对齐/左对齐切换）        │                      │
│   Assistant Markdown（无外框纯文档流）          │  · 同级子代理 Tab     │
│   ▸ 已浏览 4 个文件（Read/Glob/Grep 折叠组）    │  · 初始 Prompt 折叠   │
│   $ cargo test（Bash 终端卡，配对输出）         │  · 语义化工具/消息流   │
│   ◈ Explore — 检索路由（Subagent 卡片）         │  · 实时动作与停滞提醒 │
│   ✎ 本轮改动 3 个文件 +42 -11（含行内 Diff）    │                      │
│                                               │                      │
│              [ ↓ 回到底部 ]（悬浮）             │                      │
├───────────────────────────────────────────────┴──────────────────────┤
│        ┌───────────────────────────────────────────────────┐         │
│        │ Attached Dock（紧贴卡片上沿，按需出现）：            │         │
│        │  · Todo / Plan 进度条                              │         │
│        │  · Worker Dock（活跃/近期子代理条）                 │         │
│        │  · 待处理审批/提问交互卡（Interactive Card）        │         │
│        │  · Pending Queue（排队列表 / 暂停横幅 / 合并发送）  │         │
│        │  · Reply Strip（引用回复条）                       │         │
│        ├───────────────────────────────────────────────────┤         │
│        │ Floating Card Composer（圆角卡片式输入岛）：        │         │
│        │  [图片缩略图] [@文件芯片]                           │         │
│        │  自适应高度输入区（支持 / 补全、@ 搜索、粘贴拖拽）   │         │
│        │ ───────────────────────────────────────────────── │         │
│        │ [模型 Pill] [ACP配置/Effort] [📎][@]  [上下文%][发送]│         │
│        └───────────────────────────────────────────────────┘         │
└──────────────────────────────────────────────────────────────────────┘
```

### 2. Orca 核心交互范式与现状对照

| 维度 | Orca 范式 | TerminalBuddy 现状 | 差距评估 |
| --- | --- | --- | --- |
| **顶栏 Header** | 极简单行（标题 + 状态 + 路径 + 轻量视图操作），模型选择下沉至 Composer | 双行高 Header，承载图标、标题、状态徽标、模型下拉、ACP 下拉、路径 | 顶部偏重，模型与上下文操作分散在顶栏和全局底栏 |
| **阅读栏宽** | 消息流与底部输入岛共享居中阅读宽度（~820px），视觉轴线统一 | 消息流撑满全宽、助手气泡 `max-width: 90%`、输入区通栏 `100%` | 宽屏下行长过长，视线散、缺乏现代 IDE 质感 |
| **助手消息排版** | 无边框文档流 Markdown，代码块带语言头与复制按钮，悬停操作条 | 带边框/背景色的气泡盒子；代码块无复制栏；助手消息无悬停操作条 | 视觉边框过多，层层嵌套显拥挤 |
| **用户消息对齐** | 默认右对齐精致卡片，支持切换为左对齐终端文档风（配置项） | 写死右对齐气泡 | 缺少对齐偏好设置 |
| **工具调用呈现** | **Call + Result 配对为单条生命周期卡**；按工具类型分流渲染（只读探索合并摘要、Bash 终端条、Edit/Write 直接内联 Diff）；完成态默认折叠 | 调用和结果拆成两条消息；全部渲染为灰框 `工具名 + 原始 JSON`；视觉噪音大 | **最大体验差距**，最值得优先对齐 |
| **子代理交互** | 正文紧凑 Subagent Card + 底部 Worker Dock + 右侧 Subagent Sheet（内部同样用语义化工具行），无重复内联大框 | 正文同时存在 `TaskHead` 和 `SubagentGroup` 紫色折叠框（双份重复）；抽屉内 `DrawerTool` 仍是原始 JSON | 入口重复且抽屉内可读性偏弱 |
| **Composer 输入岛** | 圆角悬浮卡片；自适应高度输入；**底栏内嵌模型/Effort/模式 Pill + 附件 + 上下文进度环 + 发送/排队/插话/停止** | 通栏 `border-top` + 固定 `rows={3}` textarea + 单独一行右对齐按钮 | 信息分散、固定高度浪费空间、缺上下文快捷入口 |
| **审批 / 提问卡** | 紧贴 Composer 上沿（或视口锁定），无论翻看哪段历史都不会错过审批 | 渲染在消息列表末尾，上翻历史时容易被滚出视口 | 审批发现性不足 |
| **滚动与导航** | 离开底部浮现「回到底部」胶囊（流式时带脉冲提示）；保留右侧快速跳转导轨；发送时支持可配滚底策略 | 有右侧导轨，但缺少「回到底部」悬浮按钮 | 长会话翻看后回底不便 |
| **空态欢迎页** | 居中 Agent 标识 + 项目上下文 + 快捷起步建议芯片 | 仅两行静态灰字 | 启动仪式感与引导不足 |

---

## 二、约束与兼容边界

按 [AGENTS.md](../../AGENTS.md) 与现有架构，重构遵守以下红线：

1. **主题与双端兼容**：全部样式基于现有 CSS 变量（`--bg-primary`、`--bg-secondary`、`--border-subtle`、`--accent`、`--text-*` 等），同时兼容 `dark` / `light` 与 `cartoon` / `starry` / `cyber` / `sakura` 装饰皮肤，以及窄屏手机浏览器（`dist-web`、`@media (max-width: 640px)`）。
2. **虚拟化性能不退化**：保留 [AgentMessageList.tsx](../../terminal-buddy/src/components/agent-chat/AgentMessageList.tsx) 的虚拟化窗口、`ResizeObserver` 高度缓存、`ChatMarkdown` 80ms 流式节流，以及子组件独立计时器（`ElapsedBadge` / `ChipClock` / `SubagentLiveBar`），不引入父组件每秒重渲染。
3. **偏好设置持久化**：新增用户偏好（如消息对齐方式、发送时是否保持滚动位置）统一写入 `AppSettings`（经 `readClientData` / `writeClientData`），**不新增用于共享数据的 `localStorage` 键**。
4. **最小后端侵入**：Phase 1–5 全部为纯前端重构与交互升级，零协议破坏；Phase 6 的可选进阶项（如聚合子代理改动进本轮 Diff、原生 Plan/Build 模式透传）单独评估并保持向后兼容。
5. **代码组织**：优先拆分为职责清晰的独立小组件（工具配对与渲染、悬浮 Composer、Subagent Card 等），避免把 [NativeChatPage.tsx](../../terminal-buddy/src/components/agent-chat/NativeChatPage.tsx) 和 [AgentMessageList.tsx](../../terminal-buddy/src/components/agent-chat/AgentMessageList.tsx) 继续膨胀。

---

## 三、分阶段详细实施计划

### Phase 1：整体布局骨架 + 极简顶栏 + Floating Card Composer

> 目标：先把整体视觉与空间骨架对齐 Orca，一打开原生会话就有显著的层次感提升。

1. **统一居中阅读轴线**
   - 在 `AgentChat-messages.css` / `AgentChat-composer.css` 引入统一变量 `--agent-canvas-max-width: 820px`（窄屏自动 100%）。
   - 消息列表内容列与底部 Composer 卡片容器共同居中对齐，取消原有的全宽通栏割裂感。
2. **极简单行 Header**
   - 将 [NativeChatPage.tsx](../../terminal-buddy/src/components/agent-chat/NativeChatPage.tsx) 顶栏精简为单行紧凑条（~38px）：
     - 左侧：Agent 图标 + 会话标题 + 状态圆点/短标签 + 紧凑路径（hover 看全路径）；
     - 右侧：轻量会话操作按钮组（如「消息对齐切换」图标按钮、「子代理列表」徽标计数按钮）。
   - 将 [ModelSwitcher.tsx](../../terminal-buddy/src/components/agent-chat/ModelSwitcher.tsx) 和 Antigravity ACP 配置下拉移出顶栏，统一收编进底部 Composer 工具栏。
3. **抽取 `ChatComposer.tsx`（Floating Card 输入岛）**
   - 从 `NativeChatPage.tsx` 拆出独立组件 `terminal-buddy/src/components/agent-chat/ChatComposer.tsx`：
     - **上沿 Attached Dock**：将 [TodoCard.tsx](../../terminal-buddy/src/components/agent-chat/TodoCard.tsx)、[AgentChips.tsx](../../terminal-buddy/src/components/agent-chat/AgentChips.tsx)（Worker Dock）、排队列表（含暂停横幅）、引用回复条组合成紧贴输入卡片上沿的圆角衔接区，无内容时完全不占高度。
     - **自适应高度输入框**：输入区 `textarea` 由固定 `rows={3}` 改为按 `scrollHeight` 自动伸缩（最小 1–2 行，最大 ~200px 后内部滚动），焦点时整张 Composer 卡片高亮描边。
     - **集成底栏（Integrated Toolbar）**：
       - 左区：`ModelSwitcher`（以紧凑 Pill 形态弹出，向上展开避免裁切）、Antigravity ACP 选项 Pill（如推理强度/模式）、`@` 文件引用图标按钮、附件图标按钮。
       - 右区：紧凑上下文占比 Pill（复用 [UsagePanel.tsx](../../terminal-buddy/src/components/agent-chat/UsagePanel.tsx) 的 `contextPercent` + 迷你环形/进度指示，点击弹出 `UsagePanel` 明细）+ 主动作按钮组：
         - 空闲态：主「发送」按钮（`Enter`）
         - 运行态：明确区分「排队（`Enter`）」/「插话（`Ctrl+Enter`）」与醒目的红色「停止」按钮。
4. **离开底部悬浮「回到底部」按钮**
   - 在 `AgentMessageList` 上报 `atBottom` 状态（已有 `stickRef`，增加轻量状态同步仅在跨越阈值时切换，不影响滚动帧率）。
   - 当 `!atBottom` 时在 Composer 上方居中浮现胶囊按钮「回到底部」（流式运行中附带柔和脉冲点提示「正在输出 · 回到底部」）。

**验收标准**：
- 宽屏（≥1280px）和窄屏（≤640px）下消息流与 Composer 视觉居中对齐、无横向溢出；
- `ModelSwitcher` 从底部向上弹出时定位准确、不被视口裁切；
- 点击 Composer 底栏上下文 Pill 可正常打开/关闭 `UsagePanel`。

---

### Phase 2：消息流排版重构（文档流助手回复 + 代码块工具栏 + 用户对齐选项）

> 目标：把“气泡聊天框”升级为 Orca 风格的“文档级编码阅读流”。

1. **助手消息去气泡化（Document-first）**
   - 去掉 `.agent-bubble.assistant` 的外边框与硬背景框，直接以清晰排版呈现在阅读轴线内（保留适当段落行高、列表缩进、表格横向滚动）。
   - 为助手消息增加轻量悬停操作条（与用户消息一致）：一键复制 Markdown 原文、引用回复。
2. **代码块增强（[ChatMarkdown.tsx](../../terminal-buddy/src/components/agent-chat/ChatMarkdown.tsx)）**
   - 为渲染后的 `<pre class="hljs">` 增加紧凑顶栏：左侧显示语言标签（如 `typescript` / `rust` / `bash`），右侧提供一键「复制代码」按钮（通过事件委托处理，保持 `ChatMarkdown` 轻量与零额外 React 节点开销）。
3. **用户消息对齐配置**
   - 在 [settings.ts](../../terminal-buddy/src/utils/settings.ts) 的 `AppSettings` 中新增字段 `agentMessageAlignment: 'right' | 'left'`（默认 `'right'`，经 `readClientData`/`writeClientData` 持久化）。
   - `'right'`：Orca 默认的精致圆角卡片右对齐；`'left'`：终端文档流左对齐微高亮块。
   - 在极简顶栏（及设置页）提供一键切换入口。
4. **空态欢迎屏**
   - 替换当前简陋的两行灰字空态，居中展示 Agent 图标、当前项目名称与路径短签，以及 3–4 个可一键填入输入框的快捷起步芯片（如「梳理当前项目架构」「检查最近的 Git 改动」「规划下一步实现方案」）。

**验收标准**：
- 长对话滚动流畅，代码块复制按钮对流式和历史消息均有效且不破坏 DOMPurify 安全策略；
- 切换左/右对齐后刷新页面可持久化恢复；
- 所有 6 套主题皮肤下对比度清晰。

---

### Phase 3：结构化工具调用与活动分组（最核心体验升级）

> 目标：彻底告别满屏 `工具名 + 原始 JSON`，对齐 Orca `native-chat/tools/` 的 Call+Result 配对与分类语义渲染。

1. **抽取纯逻辑配对与分类模块 `toolGrouping.ts`**（配套 `terminal-buddy/scripts/test-tool-grouping.mjs` 单测）
   - **Call + Result 配对**：
     - 识别主线程 `{turn}-tool-{toolUseId}` 与 `{turn}-result-{toolUseId}`（以及子代理内 `{turn}-sub-tool-{parent}-{toolUseId}` 与 `{turn}-sub-result-{parent}-{toolUseId}`），合并为一个 `PairedToolCall` 对象：`{ id, toolUseId, toolName, input, rawInput, resultText, isError, status: 'running' | 'done' | 'error', kind }`。
     - 兼容历史恢复消息（无 `toolUseId` 或独立 result 消息时优雅降级，不丢内容）。
   - **按工具类型自动归类 `ToolKind`**：
     - `explore`（只读探索）：`Read` / `Glob` / `Grep` / `LS` / `Find` / `WebSearch` / `WebFetch`
     - `command`（命令执行）：`Bash` / `执行命令`
     - `edit`（文件修改）：`Edit` / `FileEdit` / `MultiEdit` / `Write` / `FileWrite` / `文件变更`
     - `subagent`（子代理派发）：`Task` / `Agent`
     - `generic`（其他 MCP / 自定义工具）
2. **拆分语义化工具卡片组件 `ToolCallCards.tsx`**
   - **只读探索组（`ExploreActivityGroup`）**：
     - 连续的 `explore` 工具合并成一条极简时间线行：`已浏览 5 个文件 · Read NativeChatPage.tsx`（或 `搜索 "subagent" · 3 次检索`）；
     - 完成后默认折叠，点击展开逐行显示 `Read src/foo.ts` / `Grep "pattern"` 紧凑列表，再点单行看内容截断/全文。
   - **终端命令卡（`CommandToolCard`）**：
     - 标题行显示 `$ <command首行>` + 简短 `description`（若有）+ 状态徽标（运行中旋转图标 / 完成 / 错误高亮）；
     - 展开后上半区显示完整命令（带复制命令按钮），下半区为等宽终端输出面板（保留 20K 截断与展开全文）。
   - **文件编辑卡（`EditToolCard`）**：
     - 标题行显示图标 + 相对文件路径 + `+N / -M` 彩色行数统计；
     - 点击展开**直接复用 [TurnDiffCard.tsx](../../terminal-buddy/src/components/agent-chat/TurnDiffCard.tsx) 的彩色行内 Diff 渲染**（不再展示生硬的 `old_string`/`new_string` JSON）。
   - **通用工具卡（`GenericToolCard`）**：
     - 美化展示工具名、关键入参摘要、输入/输出分栏折叠查看。
3. **本轮改动文件汇总卡升级（[TurnDiffCard.tsx](../../terminal-buddy/src/components/agent-chat/TurnDiffCard.tsx)）**
   - 同步聚合该轮内子代理产生的 `Edit` / `Write` / `MultiEdit` / `文件变更` 工具调用，将主线程与子代理变更统一汇总到本轮 Changed Files 卡。
   - 样式与新的无边框文档流视觉对齐。

**验收标准**：
- 真实 Claude / Codex / Antigravity 会话中，`Read`/`Grep`/`Glob` 自动合并为紧凑摘要行，`Bash` 呈终端命令卡，`Edit`/`Write` 直接展开彩色 Diff；
- Call 与 Result 不再重复占据两条独立条目；
- 报错的工具调用醒目标红，不会被普通完成组吞掉；
- 虚拟化高度缓存仍能正确测量展开/收起后的高度变化。

---

### Phase 4：Subagent 卡片、Worker Dock 与右侧 Sheet 体验对齐

> 目标：消除主消息流中子代理的重复呈现，让子代理的观察、切换与排障体验向 Orca 看齐。

1. **消除主列表双份重复呈现**
   - 当前主消息流里既会渲染 `TaskHead`（`◈ Explore — xxx`），又会在下方把子代理消息渲染成 `SubagentGroup` 紫色折叠块。
   - 重构策略：
     - 当 `subagent` 消息已有对应 `TaskHead` / `session.agents` 时，主消息流只保留升级后的 **Subagent Card**（取代孤立的 `TaskHead` + `SubagentGroup` 双份堆叠），卡片内直接展示：状态点、代理名、模型徽标、任务描述、工具调用次数 / 回复段数、耗时、运行中实时动作行，以及完成后的首行摘要预览；
     - 点击整张 Subagent Card 打开右侧 **Subagent Sheet** 查看完整过程；
     - 若历史数据没有 `TaskHead`（仅有旧版 `subagent` 消息），仍自动回落渲染 `SubagentGroup`，保证历史消息零丢失。
2. **右侧 Subagent Sheet（[AgentDrawer.tsx](../../terminal-buddy/src/components/agent-chat/AgentDrawer.tsx)）升级**
   - **复用 Phase 3 的语义化工具组件**：抽屉内的 `DrawerTool` 替换为与主流程一致的配对 `ToolCallCards`（Bash 终端条、Edit 行内 Diff、Read 折叠行），消除抽屉里的原始 JSON。
   - **宽屏支持拖拽调宽 / 分栏停靠**：在桌面宽屏下允许左侧边缘拖拽调整抽屉宽度（默认 `440px`，范围 `340px–720px`），窄屏自动退回 `100%` 覆盖层。
   - **流式自动贴底**：运行中查看子代理抽屉时，若用户停在底部，新输出到达自动滚底；用户上翻阅读时不抢滚。
3. **Worker Dock（[AgentChips.tsx](../../terminal-buddy/src/components/agent-chat/AgentChips.tsx)）升级**
   - 作为 Composer 上沿 Attached Dock 的一层，视觉更紧凑；
   - 点击当前已打开的 chip 关闭抽屉，点击其他 chip 直接切换；已结束条目在当前轮保留清晰终态，并支持点击顶栏/Dock 快速重新打开已收起的代理。

**验收标准**：
- 主流程中每个子代理只呈现一张清晰的结构化卡片（旧无 `toolUseId` 数据不丢失）；
- 点击卡片或底部 Worker Dock 均稳定打开右侧 Sheet（无闪退），抽屉内工具调用语义化呈现；
- 抽屉内运行中流式跟随流畅，Esc 关闭焦点正常回还。

---

### Phase 5：审批交互卡停靠化与快捷键流完善

> 目标：确保用户无论滚动在长对话的哪个位置，都能第一时间感知并处理审批/提问。

1. **ApprovalCard 停靠 Composer 上沿（Docked Interactive Card）**
   - 将待处理的 `session.approvals` 从虚拟化消息列表末尾迁至 Composer 的 Attached Dock 顶部（紧贴输入框正上方、置于 Todo/Worker Dock 之上，最高视觉优先级），解决“上翻看历史代码时看不到正在等审批”的痛点。
   - 保留 `1..9` 数字快选与 `Enter` 提交；当焦点不在输入框时快捷响应，避免冲突。
   - 工具授权卡按 `Bash`（等宽命令预览）、文件修改（路径/预览）、通用工具分样式呈现。
2. **交互细节打磨**
   - 发送策略优化：用户向上滚动浏览历史时，若在输入框发送新消息，默认平滑滚回底部（可在设置中关闭“发送时自动滚底”）；
   - 快捷键速查提示：在 Composer 底部极简提示或 hover tooltip 标明 `Enter 发送/排队 · Ctrl+Enter 插话 · Shift+Enter 换行 · / 命令 · @ 文件`。

**验收标准**：
- 上滚至长会话顶部时，收到审批请求仍立即在底部 Composer 上沿可见并可直接键盘/鼠标作答；
- 提交审批后，消息流中正常追加 `approvalReceipt` 回执条；
- 多张并发审批按顺序排队展示，首张响应 `1..9` 快选无误触。

---

### Phase 6（可选进阶）：Plan / Build 模式与跨端同步评估

> 仅在 Phase 1–5 稳定后按需推进，涉及后端协议与 Android 端协同。

1. **Plan / Build 模式 Pill（Composer 底栏）**：
   - Antigravity 已支持 ACP `configOptions` 动态配置（当前已在底栏渲染）；
   - 如需为 Claude / Codex 原生会话补齐一等公民的 **Build / Plan** 模式切换 Pill，需要后端 `ai_chat_service` 同步扩展会话级 `permission_mode` / `plan_mode` 透传参数，并检查 Android 端消费兼容。
2. **文件路径点击直达内置编辑器 / 差异视图**：
   - 在 `EditToolCard`、`TurnDiffCard`、`ExploreActivityGroup` 中点击项目内文件路径时，支持直接在 TerminalBuddy 内置文件预览/编辑器标签中打开该文件。

---

## 四、文件变更规划总览

| 阶段 | 新增文件 | 主要修改文件 | 验证命令（在 `terminal-buddy/` 下） |
| --- | --- | --- | --- |
| **Phase 1** | `ChatComposer.tsx` | `NativeChatPage.tsx`、`AgentMessageList.tsx`、`ModelSwitcher.tsx`、`AgentChat.css`、`AgentChat-composer.css` | `npx tsc --noEmit` |
| **Phase 2** | — | `AgentMessageList.tsx`、`ChatMarkdown.tsx`、`AgentChat-messages.css`、`settings.ts` | `npx tsc --noEmit` |
| **Phase 3** | `toolGrouping.ts`、`ToolCallCards.tsx`、`scripts/test-tool-grouping.mjs` | `AgentMessageList.tsx`、`TurnDiffCard.tsx`、`AgentChat-messages.css` | `npx tsc --noEmit`、`node scripts/test-tool-grouping.mjs` |
| **Phase 4** | `SubagentCard.tsx` | `AgentMessageList.tsx`、`AgentDrawer.tsx`、`AgentChips.tsx`、`AgentChat-tasks.css`、`NativeChatPage.tsx` | `npx tsc --noEmit`、`node scripts/test-subagent-drawer.mjs` |
| **Phase 5** | — | `NativeChatPage.tsx`、`ChatComposer.tsx`、`ApprovalCard.tsx`、`AgentChat-messages.css` | `npx tsc --noEmit` |

---

## 五、待确认的设计决策

1. **推进节奏**：先连续实施 **Phase 1–5**，还是逐阶段交付验收？
2. **用户消息默认对齐**：默认右对齐卡片 + 顶栏可切换左对齐文档风（推荐），还是默认直接左对齐？
3. **正文子代理呈现**：主消息流仅保留单一 `SubagentCard`（点击开右侧 Sheet，旧无 `toolUseId` 数据自动降级保留，推荐），还是保留主流程内联展开的 `SubagentGroup`？
