# 方案 A · 精密仪器（Precision Instrument）UI 设计规范

> 版本：v1.0（详细设计定稿） · 上位概念稿：[`../ui-redesign-concepts/style-a-instrument.html`](../ui-redesign-concepts/style-a-instrument.html) · 配套原型：[`index.html`](index.html)（直接双击即可离线打开，无需构建）
>
> 本文件是「方案 A · 精密仪器」落地到 `terminal-buddy/` 的唯一权威设计说明。视觉令牌、组件状态、对比度数值、源码映射与验收口径均以本文件为准；预览图见 `screenshots/`。

---

## 目录

1. [设计定位与核心原则](#1-设计定位与核心原则)
2. [设计令牌（Design Tokens）](#2-设计令牌design-tokens)
3. [空间架构与响应式规格](#3-空间架构与响应式规格)
4. [核心组件视觉与状态规范](#4-核心组件视觉与状态规范)
5. [全局浮层规范与 z-index 梯度](#5-全局浮层规范与-z-index-梯度)
6. [动效、键盘流与无障碍](#6-动效键盘流与无障碍)
7. [性能预算与工程防坑](#7-性能预算与工程防坑)
8. [与现有源码的落地映射](#8-与现有源码的落地映射)
9. [分阶段落地计划与验收清单](#9-分阶段落地计划与验收清单)
10. [原型使用指南与直达参数](#10-原型使用指南与直达参数)

---

## 1. 设计定位与核心原则

### 1.1 解决的问题

TerminalBuddy 是一个「终端 + 多 Agent 会话 + Git 工作流」的桌面级工程工具，核心用户是开发者、运维与重度终端用户。方案 A 回应这类用户的三个高频痛点：

1. **信息密度与一眼定位**：用户需要在一屏内同时看清「哪个项目下有哪几个会话在跑、哪几个卡在审批、当前改动涉及哪些文件、终端构建结果是什么」。浮岛化、大圆角、玻璃模糊会降低边缘可读性，精密仪器采用 **紧凑网格 + 1px 细刻度线 + 等宽读数** 来强化秩序。
2. **上下文与遥测随手可查**：会话上下文占用多少、调用过哪些工具、当前未提交改动有哪些文件，不应该藏在层层弹窗里，而是放在常驻的 **右侧上下文检查器（Context Inspector）** 中。
3. **强调色与状态语义严格分离**：工程工具里绿色=运行正常、琥珀=等待人工、红色=错误/危险，是约定俗成的信号语义。如果像消费级主题一样让强调色随意染绿染红，用户会产生误判。方案 A 允许「强调色校准」，但 **只允许改交互强调色（青/蓝/磷光绿/琥珀黄）**——实际上选磷光绿/琥珀黄时仍是低面积点缀，运行绿/错误红的主状态标识保持固定。

### 1.2 四条设计原则

| 原则 | 含义 | 反面（本方案明确禁止） |
| --- | --- | --- |
| **哑光实面、细线分区** | 所有面板为不透明实色（`--panel` / `--panel-2` / `--chrome`），用 1px 细线与明度差划分层级 | 毛玻璃模糊、背景光斑穿透文字区、多层彩色渐变 |
| **读数优先、等宽对齐** | 计数、路径、token 数、时间、PID、cron 一律使用等宽字体并开启 `tabular-nums` | 用比例字体对齐 `+42 −6` 导致表格错位、数字跳动 |
| **状态信号独立于主题强调** | 强调色只负责选中态、焦点环、主按钮；状态色固定为绿（运行）/琥珀（审批）/红（错误） | 切强调色时把运行指示灯、错误徽标也一起变色 |
| **显式反馈、可预期位置** | 按钮尺寸、右侧面板宽度、分屏把手位置固定可预期，点击反馈在 120ms 内完成 | 弹性大回弹动画、无边框幽灵按钮看不出可点击 |

### 1.3 相对概念稿的修正

概念稿 `style-a-instrument.html` 中 `--muted: #62748C` 在面板底 `#141C26` 上的对比度仅约 **3.4:1**，11px 元数据在长会话列表里会发虚。详细规范将其上调为暗色 `#7D8FA8`（实测 **5.20:1**）、浅色 `#5B6E86`（在 `#FFFFFF` 上 **5.22:1**），全部正文/元数据达到 WCAG 2.1 AA（≥4.5:1）。

---

## 2. 设计令牌（Design Tokens）

### 2.1 皮肤注册与明暗双态决策

与已落地的极光浮岛一致，复用现有 `settings.ts` 的 `ThemeSkin` 体系，避免新写一套模式判断：

- 暗色注册为 `instrument`（`data-skin="instrument"`，`data-theme="dark"`）；
- 浅色注册为 `instrument-light`（`data-skin="instrument-light"`，`data-theme="light"`）；
- 两者均加入 `DecorativeThemeSkin` 或普通 `ThemeSkin` 均可，但 **精密仪器不支持毛玻璃透明度滑块**（`--skin-app-opacity` 不应用于面板透明度），建议不放进 `DECORATIVE_THEME_SKINS`，以免顶栏皮肤弹窗自动给它们渲染「背景不透明度」滑块；浅色作为独立皮肤 ID 后，`applyTheme()` 的 `mode` 计算只需保持「不在 dark 列表即为 light」分支即可。

> 原型 HTML 中的属性对应关系：`<body data-theme="dark|light" data-accent="cyan|cobalt|phosphor|amber" data-density="standard|compact">`。

### 2.2 语义色彩令牌（双主题完整表）

| 令牌 | 仪器暗室（dark） | 白昼实验台（light） | 用途说明 |
| --- | --- | --- | --- |
| `--bg` | `#10161F` | `#F1F4F8` | 中央舞台底色、激活标签页底色 |
| `--chrome` | `#0C1219` | `#E7ECF3` | 顶栏、活动栏、标签轨道、底部状态栏 |
| `--panel` | `#141C26` | `#FFFFFF` | 左导航树、右侧检查器、卡片面板 |
| `--panel-2` | `#18222E` | `#F7F9FC` | 用户气泡、输入控制台、卡头背景 |
| `--elev` | `#1D2938` | `#EBF1F8` | 右键菜单、下拉浮层、分段器激活块 |
| `--hover` | `#213044` | `#E5ECF5` | 行/按钮悬停背景 |
| `--inset` | `#0B1118` | `#F1F5FA` | 搜索框、命令显示屏、代码内嵌底（内凹感） |
| `--line` | `rgba(148,178,210,.12)` | `rgba(22,42,70,.11)` | 常规 1px 分隔线 |
| `--line-strong` | `rgba(148,178,210,.22)` | `rgba(22,42,70,.20)` | 卡片外框、按钮描边 |
| `--line-faint` | `rgba(148,178,210,.065)` | `rgba(22,42,70,.06)` | 表格行间极细分隔线 |
| `--text` | `#DCE6F2` | `#162334` | 主文本 |
| `--text-2` | `#9CB0C8` | `#3B4E66` | 次级文本、标签、非激活按钮 |
| `--muted` | `#7D8FA8` | `#5B6E86` | 元数据、时间戳、占位符（已修正至 AA） |
| `--accent` | `#56CDE4`（冰青） | `#0E7490` | 强调文字、描边、指示条、图标 |
| `--accent-solid` | `#4CC9E0` | `#0E7490` | 实心主按钮背景 |
| `--accent-ink` | `#062129` | `#FFFFFF` | 主按钮上的文字/图标色 |
| `--accent-dim` | `rgba(76,201,224,.12)` | `rgba(14,116,144,.09)` | 激活态浅底 |

### 2.3 语义状态色（不随强调色变化）

| 状态 | 暗色令牌 / 值 | 浅色令牌 / 值 | 使用位置与语义 |
| --- | --- | --- | --- |
| 运行正常 | `--green: #3DDC97` | `--green: #15803D` | 运行 LED、运行中分段计数、构建成功勾选、Diff 新增 |
| 等待审批 / 警告 | `--amber: #FFB224`（文字浅金 `#FFD066`） | `--amber: #B45309`（标题 `#92400E`） | 审批卡左导轨、待审批 LED、琥珀计数徽标、底栏审批项 |
| 错误 / 拒绝 | `--red: #FF6B6B` | `--red: #DC2626` | 拒绝按钮、删除按钮、停止流式按钮、Diff 删除行 |
| 工具类型标识 | `--purple: #B8A4FF` | `--purple: #6D28D9` | 工具账本第一列 `Read / Grep / Edit` 工具名、Plan 模式按钮 |

> 浅色 `--green` 实心勾叉徽标上的文字使用 `--green-ink: #FFFFFF`（5.02:1）；暗色实心勾选方块上的勾使用 `#052418`（深墨绿，避免白勾在亮绿上对比不足）。审批主按钮「允许一次」采用实心琥珀底 + `--amber-ink`（暗色 `#231500`、浅色白字在 `--amber` 上，实际规范浅色实心琥珀应使用 `#B45309` + 白字）。原型中 `.btn-amber` 浅色用的也是 `--amber`（`#B45309`）白字，实测 5.02:1。

### 2.4 强调色校准预设（4 组，实测全部通过 AA）

强调色只影响：选中态底色/左导轨、标签激活顶部线、焦点环、链接与内联 `code`、主按钮。预设定义在 `tokens.css` 的 `[data-accent="..."]`：

| 预设 ID | 名称 | 暗色 `--accent` / `--accent-solid` | 浅色 `--accent` / `--accent-solid` | 设计定位 |
| --- | --- | --- | --- | --- |
| `cyan`（默认） | 冰青校准 | `#56CDE4` / `#4CC9E0` | `#0E7490` / `#0E7490` | 默认精密测量仪器主色 |
| `cobalt` | 钴蓝校准 | `#60A5FA` / `#2563EB` | `#1D4ED8` / `#1D4ED8` | 接近传统 IDE 的蓝调 |
| `phosphor` | 磷光绿校准 | `#4ADE80` / `#22C55E` | `#15803D` / `#15803D` | 偏终端示波器的绿色荧光（用户明确选择时使用） |
| `amber` | 琥珀校准 | `#FBBF24` / `#F59E0B` | `#B45309` / `#B45309` | 暖色仪器面板（审批琥珀 `amber` 字色单独走 `--amber-soft` 浅金，避免与强调色混淆） |

> 选 `phosphor` 或 `amber` 强调色时，运行状态 `green` 依然是 `#3DDC97 / #15803D`，审批 LED 依然是琥珀色；规范允许「用户显式选择同色强调」时给运行 LED 增加外圈光环以区分静态描边。为降低误读，正式实现建议把 `phosphor`、`amber` 放在「高级强调色」二级分组并加说明文案。

### 2.5 终端测量暗屏令牌（双主题恒为深色）

把终端区域定义为仪器的「测量显示屏」，即使在「白昼实验台」浅色模式下也保持深色底（原型已统一使用 `--term-*` 令牌）：

| 令牌 | 值 | 在 `#0A1017` 屏底上的对比度 |
| --- | --- | --- |
| `--term-bg` | `#0A1017` | —（基准底色） |
| `--term-head` | `#0E1620` | 窗格标题条底色 |
| `--term-text` | `#C9D6E8` | **12.98:1** |
| `--term-strong` | `#F0F6FC` | 16.5:1（命令回显） |
| `--term-dim` | `#7E91A8` | **5.91:1**（次要行/提示） |
| `--term-accent` | `#56CDE4` | **10.23:1**（提示符、路径） |
| `--term-green` | `#3DDC97` | **10.81:1**（成功输出） |
| `--term-amber` | `#FFB224` | **10.59:1**（警告行） |
| `--term-red` | `#FF6B6B` | **6.88:1**（错误行） |

### 2.6 字体刻度与排版规范

- **字体族**：`--font-sans: "Inter", "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif`；`--font-mono: "JetBrains Mono", "Cascadia Code", Consolas, monospace`。所有数字容器默认开启 `font-variant-numeric: tabular-nums`，避免计时器/计数刷新时抖动。
- **刻度表**：

| 令牌 | 大小 | 行高 | 典型用途 |
| --- | --- | --- | --- |
| `--fs-10` | 10px | 16px | 徽标数字、`kbd` 键帽、`cron` 标签、极小 mono 元信息 |
| `--fs-11` | 11px | 1.5 | 元信息副标题、卡片副标题、底栏状态项、表格次级列 |
| `--fs-12` | 12px | 1.5 | 会话标题、标签页标题、按钮文字、工具账本行 |
| `--fs-13` | 13px | 1.5（全局基准） | 导航正文、输入框正文 |
| `--fs-14` | 14px | 1.55 | 审批卡标题（12.5–13px 加粗）、强调段落 |
| `--fs-16` | 16px | 1.35 | 页面标题（设置 / 任务页） |
| `--fs-20` / `--fs-24` | 20–24px | 1.2 | 用量/任务 KPI 等宽大数字（`--font-mono`，`letter-spacing: -.5px`） |

- **排版规则**：AI 正文行高 `1.75`（13.5px），比 UI 外壳宽松，形成「外壳紧凑、正文舒展」的层次；中文与英文数字混排不额外加空格由浏览器处理；内联 `code` 使用 `--code-bg` 浅青底 + `--accent-line` 细边 + `var(--on-accent-text)` 文字色，圆角 4px。

### 2.7 圆角、间距、尺寸、阴影与动效

- **圆角**：`--r-xs: 3px`、`--r-sm: 4px`（按钮/输入框/kbd）、`--r-md: 5px`（菜单项/会话行）、`--r-lg: 6px`（卡片/面板）、`--r-xl: 8px`（输入控制台/弹窗）、`--r-pill: 99px`（仅开关拨杆与圆形灯珠）。不使用 16px 以上大圆角。
- **间距**：严格按 4px 网格（`--sp-1..8` = 4/8/12/16/20/24/32px）。会话行默认 `padding: 6px 7px`，紧凑密度 `4px 7px`。
- **结构尺寸**：顶栏 36px、状态栏 26px、标签栏 36px、运行栏 34px、活动栏 46px、左导航 264px、右检查器 268px。
- **阴影（哑光硬阴影，不用发光扩散）**：
  - 卡片：`0 1px 2px rgba(0,0,0,.22)`（暗）/ `0 1px 2px rgba(20,40,70,.05)`（浅）；
  - 浮层菜单：`0 10px 28px rgba(0,0,0,.42)` + 外描边；
  - 模态框：`0 24px 64px rgba(0,0,0,.55)`；
  - 焦点环：不使用模糊外发光，使用 `box-shadow: 0 0 0 2px var(--accent-dim)` 的 2px 实色扩散环 + `1px solid var(--accent-line)` 描边。
- **动效**：时长 `120ms`（悬停/按钮）与 `160ms`（面板显隐）；缓动 `cubic-bezier(.2,.7,.3,1)`。仅允许：颜色/背景过渡、不透明度渐变、抽屉位移 `translateX`、折叠 chevron 旋转、审批灯呼吸（1.6s，`opacity .4`）。禁止位移动画里的弹性回弹、毛玻璃 blur 半径插值。

### 2.8 对比度实测（WCAG 2.1 相对亮度公式，脚本实测）

测试方法：Playwright 读取 `tokens.css` 解析后的真实 RGB 值，按 WCAG 2.1 相对亮度公式 `L = 0.2126R + 0.7152G + 0.0722B` 计算比值（完整断言已跑通 8 种主题×强调组合，全部 ≥4.5:1）：

**基础令牌（`--panel` 面板底）**

| 文本 / 场景 | 仪器暗室对比度 | 白昼实验台对比度 | 结论 |
| --- | --- | --- | --- |
| 主文本 `--text` / `--panel` | **13.60:1** | **15.86:1** | AAA（>7:1） |
| 次级文本 `--text-2` / `--panel` | **7.73:1** | **8.51:1** | AAA |
| 元数据 `--muted` / `--panel` | **5.20:1** | **5.22:1** | AA 通过 |
| 状态绿 `--green` / `--panel` | **9.71:1** | **5.02:1** | AA+ |
| 状态红 `--red` / `--panel` | **6.18:1** | **4.83:1** | AA 通过 |
| 工具紫 `--purple` / `--panel` | **8.00:1** | **7.10:1** | AA+ |
| 审批标题浅金/深琥珀 / 面板底 | `#FFD066` → **11.82:1** | `#92400E` → **>7:1**（浅琥珀底 6.40:1） | AA+ |

**4 组强调色 × 深浅主题（`--bg` 上的强调文字色、`--accent-solid` 上的按钮字色）**

| 强调色 | 暗色 `--accent`/`--bg` | 暗色按钮 `--accent-ink`/`--accent-solid` | 浅色 `--accent`/`--bg` | 浅色按钮 `--accent-ink`/`--accent-solid` |
| --- | --- | --- | --- | --- |
| `cyan` 冰青 | 9.73:1 | 8.54:1 | 4.86:1 | 5.36:1 |
| `cobalt` 钴蓝 | 7.14:1 | 5.17:1 | 6.07:1 | 6.70:1 |
| `phosphor` 磷光绿 | 10.42:1 | 6.54:1 | 4.55:1 | 5.02:1 |
| `amber` 琥珀 | 10.88:1 | 8.49:1 | 4.55:1 | 5.02:1 |

**终端测量屏与 Diff 行**

| 组合 | 实测对比度 | 结论 |
| --- | --- | --- |
| 终端正文 `#C9D6E8` / `#0A1017` | 12.98:1 | AAA |
| 终端提示符青 `#56CDE4` / `#0A1017` | 10.23:1 | AAA |
| 终端次要灰 `#7E91A8` / `#0A1017` | 5.91:1 | AA |
| Diff 新增字 `#A8F0CE` / 增行底色混合 `#122622` | 12.08:1 | AAA |
| Diff 删除字 `#FFB3B3` / 删行底色混合 `#251A1E` | 9.92:1 | AAA |

> Diff 增删行文字色在浅色主题下若直接沿用 `#A8F0CE` 会看不见，因此落地 CSS 必须使用 `[data-theme="light"]` 作用域改写为 `#047857` / `#B91C1C`（原型 Diff 屏恒为深色 `--term-bg`，因此原型内浅色模式 Diff 依然深底浅字、对比度不变——这是有意设计）。

---

## 3. 空间架构与响应式规格

### 3.1 桌面标准形态（≥1180px）

应用外壳为 **3 行网格**：

```
grid-template-rows: 36px minmax(0, 1fr) 26px;   /* 顶栏 / 主体 / 状态栏 */
```

主体 `.body` 为 **4 列网格**（`workspaceLayoutMode` 建议在 classic 语义的骨架上扩展）：

```
grid-template-columns: 46px 264px minmax(0, 1fr) 268px;
/*                      活动栏  左导航  中央舞台（最小0防撑宽）  右上下文检查器 */
```

- 收起左导航时（`.no-left`）或收起右检查器时（`.no-right`），对应列宽变为 `0`，且对应面板 `overflow: hidden; border-width: 0; opacity: 0; pointer-events: none`，动画只过渡 `opacity`，不对 `grid-template-columns` 做逐帧重排（性能更稳；原型中的列宽 0 切换为即时生效）。
- 中央舞台内部纵向为：`36px` 标签页轨道 → `34px` 运行栏（面包屑 / 模型芯片 / 分支芯片 / 快捷运行 / 检查器开关）→ `minmax(0,1fr)` 视图区。
- 视图区共 6 个页面视图（互斥 `.view.active`）：AI 对话、终端与分屏、Git Diff、定时任务、设置中心、用量中心。从标签页点击或左侧树点击切换时只切视图与选中标签，不重建应用外壳（保持侧栏滚动位置与面板状态）。

### 3.2 紧凑桌面形态（960px–1180px，或原型 `size=compact`）

- 左导航宽缩至 `232px`（原型紧凑框 `228px`），右检查器缩至 `236px`（原型 `232px`）。
- 隐藏次级信息（`.hide-mid`：分支芯片、左树之外的环境路径、部分状态栏项）；顶栏搜索框宽由 340px 缩至 230px。
- 聊天区左右内边距由 24px 降为 16px；审批卡的快捷键提示（`<kbd>Y/A/N</kbd>`）在空间不足时隐藏，按钮始终完整保留。
- 右检查器仍默认展开；若用户手动收起，中央区立即吃满释放出的宽度。

### 3.3 与 `workspaceLayoutMode`（unified / classic）的关系

- 本方案天然对应 **多面板经典骨架**：活动栏 + 左树 + 中央标签页 + 右检查器。
- 若用户当前是 `unified`（默认布局，`UnifiedWorkspaceNav` 内嵌 `.main-content`），落地有两种策略：
  - **方案 A1（推荐，低风险）**：A 作为皮肤只重绘现有 DOM 外观与尺寸，左侧复用 `.uwn-sidebar`（宽 264px）、右侧复用现有右侧历史/文件面板容器作为「上下文检查器」外壳（新增 3 个 Tab 的组件包装），活动栏在有 `.activity-bar` 的布局下显示，不新增平级第四列 DOM。
  - **方案 A2（完整还原原型四列）**：新增布局模式 `instrument`（扩展 `workspaceLayoutMode` 枚举），在该模式下挂载轻量 `.actbar` 导航轨与 `ContextInspectorPanel`。改动集中在布局层，不与皮肤 CSS 耦合。

### 3.4 窄屏与手机网页形态（≤760px）

手机模式**必须**通过给 `<body>`（或根容器）加 `phone-mode` class 来驱动样式（原型中 `body.phone-mode`），由 `matchMedia('(max-width: 760px)')` 或用户手动切换尺寸驱动。**不要把所有手机规则只写在 `@media (max-width: 760px)` 里**，否则桌面浏览器中模拟 390px 手机外框时媒体查询不触发，布局不会切换。

手机模式布局规格（全部样式以 `body.phone-mode ...` 开头限定）：

- 外壳行改为 `44px minmax(0,1fr) 50px`：44px 紧凑顶栏（左侧汉堡抽屉按钮 + 品牌缩写 + 主题切换 + 设置）、中间主视图、50px 底部四 Tab 导航（对话 / 终端 / 变更 / 工作区）。
- 隐藏：46px 活动栏、左导航常驻列、右检查器、底部 26px 状态栏、横向多标签栏、桌面窗口三键。
- 左导航 `.nav` 变为绝对定位抽屉（宽 `min(286px, 84%)`，顶 44px 底 50px，`transform: translateX(-103%)` → `0`），配半透明遮罩 `.phone-scrim`，点击遮罩或选中任一会话后自动收起。
- 底部四 Tab 带语义角标：「对话」右上角琥珀数字徽标显示当前全局待审批数；「变更」进入 Git Diff（手机下隐藏左侧 Diff 文件列，改为工具栏下拉或先选文件列表——原型手机直接单栏 Diff，提供底部/工具栏切换文件入口说明）。
- 终端分屏在手机上自动降级：`.l2` / `.l4` 的多余窗格隐藏，只显示当前激活窗格（保留分屏状态，回桌面自动恢复）。
- 设置中心在手机上左侧分组导航也变为抽屉（`196px` 宽），内容由「☰ 设置分组」按钮打开。

---

## 4. 核心组件视觉与状态规范

### 4.1 顶栏（36px）

- 左侧：品牌方块（20×20px，`--accent-solid` 底 + 深色粗体 `⌁`）+ 名称 + mono 版本号小方牌 `v1.4.2` + 分隔竖线 + 左树开关 + 文件/历史图标按钮 + 「仪器暗室 / 白昼实验台」mono 文字小胶囊按钮。
- 中间：`Ctrl K` 命令入口胶囊（高 24px，宽 340px，`--inset` 底 + 1px 细线，右侧 `kbd`）。
- 右侧：分屏、用量、带琥珀圆点的通知铃铛、强调色校准（快速循环切换 4 色）、设置、窗口三键（最小化/最大化/关闭，关闭悬停 `#E81123` 红底白字）。

### 4.2 活动栏（46px）

- 图标按钮 34×34px，圆角 6px，默认 `--muted` 图标色，悬停 `--panel-2` 底。
- 激活态：`--accent-dim` 底 + `--accent` 图标 + 左外侧 2.5px 实心指示条（`left: -5px`，不超出 46px 轨道外边界）。
- 计数角标 `.cnt` 贴在按钮右下角：普通数字用 `--panel` 底 + 1px 描边，告警数字用实心琥珀底 + 深墨字。

### 4.3 左工作区树（264px）

- 顶部：标题「工作区 + 项目数 mono 小字」+ 折叠全部 / 新建项目图标按钮；搜索框高 27px；分段筛选器「全部 / 运行中 N / 审批 N」（运行中显示 `--green` 数字语义，审批数字用 `--amber`）。
- 项目头行：chevron（收起旋转 -90°）+ 彩色文件夹图标（项目标识色仅此处使用）+ 项目名 + 右侧 mono 分支短名（如 `⎇ feat`）。
- 会话行状态灯 `.s-dot` 语义表：

| 灯色与形态 | 含义 | 行文字颜色变化 |
| --- | --- | --- |
| 绿色实心 + 3px 半透明绿晕（`--green`） | 运行中（Agent 输出中或普通命令执行中） | 标题 `--text-2`，悬停/选中变 `--text` |
| 琥珀色 + 呼吸动画（1.6s 透明度脉冲） | **有待审批项** | 副标题变为「等待审批 · 模型」，颜色 `--amber`；右侧出实心琥珀数字徽标 |
| 青色（`--accent`） | 空闲终端 PTY 会话 | 标题与副标题常规色，右侧 mono 徽标 `PS7` / `SSH` / `CRON` |
| 灰色（`--muted`） | 已完成 / 历史空闲会话 | 副标题 `--muted` |

- 选中会话行：`--accent-dim` 背景 + 左侧 2px 竖向导轨（顶部/底部各留 6px 内缩，精致刻度感），而非整行边框高亮。
- 快捷命令子组：与会话列表以 1px **虚线**分隔，组头显示命令数量，默认折叠（原型中「快捷命令」行可展开；行项 hover 才在右侧出现青色 ▶ 运行图标）。
- 底部固定操作区：左侧 `+ 新建 AI 会话` 主按钮（占满剩余宽度）+ 右侧方形终端按钮。

### 4.4 文件夹式标签轨道与运行栏

- 标签页高 30px，贴在 36px 轨道底部，圆角 `6px 6px 0 0`；激活标签底色与下方舞台 `--bg` **完全一致**，两侧和上沿有 `--line` 描边、底部无缝衔接（经典文件夹标签手法），顶部内侧压 2px `--accent` 色条。
- 标签状态点：6px 小圆点（绿=运行/已恢复，琥珀=待审批）+ 未读/待审批 mono 小数字徽标；关闭按钮默认隐藏，hover 或激活时显现。
- 标签右键菜单：在此打开 / 在终端分屏打开 / 关闭其他标签 / 关闭标签（危险红字）。
- 运行栏左：`项目 / 会话标题` 面包屑 + 模型芯片（`--accent` 描边浅底）；右：分支芯片、快捷命令组合框（下拉选择 `pnpm dev:web` 等 + 绿底 ▶ 运行按钮）、右检查器开关。

### 4.5 消息流组件族（仪器账本风格）

- **用户消息**：右对齐，最大宽 78%，`--panel-2` 底 + 1px 外框 + **左侧 2px `--accent` 竖条**，圆角 6px；下方一行 mono 10.5px 时间戳 `你 · 14:28:06`。与 AI 的「无框文档流」形成清晰的发言方区分，但不使用大面积气泡色块。
- **AI 回复块（`.ai-block`）**：块级结构依次为：
  1. 回复头：22×22px 描边小方块图标 + `Claude Code` 名称 + mono 模型标签（`Claude Sonnet 4.6`）+ 右侧等宽时间戳/耗时（`刚刚 · 思考 12s`）。
  2. **思考折叠条**：浅底细边小横条，内含大脑图标 + `思考过程 · 耗时 12.4s` + 「点击展开」；展开后下方显示虚线边框浅底说明盒，不用毛玻璃。
  3. **工具调用账本（`.tools-box`）**：表格化设计——卡头显示图标、`工具调用记录`、右侧 `4 次 · 全部成功` 与折叠箭头；表内每行固定列：第 1 列 46px 宽紫色 mono 工具名（`Read` / `Grep` / `Edit`），第 2 列青色 mono 目标路径（超长省略），第 3 列右对齐灰色元数据（行数 / `+42 −6`），最右绿色对勾。
  4. **正文排版**：13.5px / 1.75 行高，内联 `code` 青底细边，文件链接使用青色等宽 + 底部虚线，点击直接打开对应文件的 Diff 视图。
- **审批卡（本方案的视觉重心，`.approval`）**：
  - 外形：`--amber` 左 3px 导轨 + 1px `--amber-line` 边框 + 淡琥珀底 `--amber-dim`，圆角 6px（不发光）。
  - 标题行：盾牌/对勾图标 + 标题「等待批准 · Bash 执行请求」+ 右侧 `provider · kind` 标签（`Claude · Bash`）。
  - **命令内凹显示屏**：`--inset` 深色底（浅色模式下也是接近白偏冷的 `#F1F5FA` 内凹盒，若强调终端屏风格也可统一 `#0A1017` 暗屏，但需同步改字色为 `--term-text`）+ 等宽命令 `$ cargo test ...` + 右侧 `shell: powershell` 小字。
  - 按钮组：主按钮 `允许一次` 实心琥珀（或当前强调色——原型采用实心琥珀保证审批语义醒目）、次按钮 `本会话允许` 细边实底、危险按钮 `拒绝`（红字浅红底）；最右侧 `<kbd>Y</kbd><kbd>A</kbd><kbd>N</kbd>` 快捷键提示。
  - **三态状态机**（同一数据源）：
    - `pending`：上述完整操作态；
    - `resolved`（允许一次 / 本会话允许）：左导轨与标题转绿色，标题变「已允许并执行 / 本会话允许」，按钮组替换为只读原因说明 + 绿色细边执行结果框（`test result: ok. 24 passed...`）；
    - `rejected`：左导轨与标题转红色，无执行结果框。
  - 全局联动：内联审批卡状态变更后，同步刷新左树琥珀灯与计数徽标、分段器「审批」计数、标签页角标、底栏琥珀审批项（归零时底栏变为普通色「全部审批已处理」）。
- **Todo 进度卡**：最大宽 580px，白字标题 + mono `3 / 4 已完成`，3px 细进度条（`--accent` 填充），列表用方形小勾选框（完成=实心绿方块白/深勾 + 删除线文字；进行中=青色描边内嵌小方块）。
- **本轮变更文件卡**：卡头总增删统计，每行含 `M/A` 字母徽标（A 为绿、M 为琥珀）、mono 文件全路径、`+add −del` 数字，以及 **48×5px 微型增删比例条（`.diffbar`）**（绿段与红段按行数 flex 比例分配，直观显示改动构成）。

### 4.6 输入控制台（`.composer`）

- 位于中央列底部，最大宽 880px 居中，`--panel-2` 底 + 8px 圆角 + 1px 细边；聚焦时边框变 `--accent-line` 外加 2px `--accent-dim` 实色扩散环（不用模糊阴影）。
- 顶部引用芯片区：文件引用为青色描边 mono 小方块芯片（带 × 移除按钮），旁边浅灰提示文案。
- 底部工具行（全部 25px 高紧凑控件）：
  - 左：`＋`、`回形针`、`Plan`（激活时紫底紫字细边框）、权限下拉（`盾牌 + 自动编辑 ▾`：默认审批 / 自动编辑 / Plan 只读规划 / 完全自主执行）、模型下拉（`Sparkles + 模型名 ▾`）。
  - 右：**SVG 圆环上下文仪表**（17×17px 圆环，`stroke-dasharray: 45.2`，按剩余/已用百分比设置 `stroke-dashoffset`）+ mono 百分比（`38%`）+ 30×28px 实心方形发送按钮（`--accent-solid` 底 + `--accent-ink` 箭头）。
- 流式生成态：发送按钮变为红色方块「停止」按钮；AI 回复区追加打字机文本与闪烁光标；点击停止立即保留已生成部分并结束；生成中再次发送视为「插话」——中断旧流并基于新输入重新生成。
- 下拉菜单：相对触发按钮向上弹出（`bottom: 30px`），`--elev` 不透明实底 + 细边框 + 硬阴影，当前选中项青色 + 对勾。

### 4.7 终端与分屏视图

- 顶部阵列工具条：左侧 mono 状态说明（`终端阵列 · 2×2 四宫格 · 点击窗格聚焦`），右侧 `单窗格 / 2×1 分屏 / 2×2 四宫格` 切换按钮 + 绿色 `▶ 运行构建` 快捷动作。
- 分屏网格：`.term-grid` 用 `gap: 1px; background: var(--line-strong)` 形成 **1px 物理刻度分割线**（外圈零缝隙贴合舞台），2×2 同时设置行列各 `minmax(0,1fr)`。
- 每个窗格结构：25px 深色标题条（绿 LED + 会话名 + 右侧 mono `PID 24816` / `SSH 22` 标签 + 聚焦文字）+ 可滚动终端输出区 + 底部输入行（`--term-accent` 提示符 + 等宽输入框）。
- 当前聚焦窗格有 `inset 0 0 0 1px var(--accent-line)` 内描边标识；点击任意窗格即转移焦点并同步标题条聚焦态。
- 支持真实命令模拟（原型内建 `help`、`git status`、`git log`、`ls/dir`、`pwd`、`clear`、`pnpm build`、`cargo test --lib`），异步命令有延迟输出与完成 Toast，贴近真实 PTY 体验。

### 4.8 Git Diff 视图

- 左 228px 文件列：标题行 `变更文件` + 右侧 mono `N/M 已暂存`；每行含暂存复选框、`M/A` 状态徽标、mono 文件名、`+add` 数；底部固定提交说明输入框 + `提交已暂存更改` 主按钮。
- 右侧 Diff 主体：工具栏显示完整路径、`+42`、`−6`，右侧 `并排对比 / 行内对比` 切换、`暂存文件 / 取消暂存` 切换、`提交更改` 按钮。
- 行内模式：双行号列（各 40px 右对齐灰色）+ 14px 符号列（`+`/`-`）+ 代码列；`@@` hunk 头用 `--term-accent` 浅底高亮块；增删行分别叠 `rgba(61,220,151,.11)` / `rgba(255,107,107,.12)` 深屏底色。
- 并排模式：左右两栏各带吸顶小标题（`原始 · HEAD` / `修改后 · 工作区`），中间 1px 分隔线。
- 提交交互：弹确认对话框显示文件数、目标分支与 commit message，确认后本地移除已暂存项并同步减少标签页计数徽标、树徽标与检查器列表（不模拟 push）。

### 4.9 定时任务视图（调度台）

- 页头：时钟图标 + `定时任务` + 绿色 `● 调度器运行中` 胶囊，右侧 `全部暂停` + `+ 新建任务` 主按钮。
- KPI 四卡：等宽 24px 大数字（启用任务 `4/6`、正在运行数（绿色）、今日已执行、最近异常数（异常>0 时琥珀色））+ mono 底部注释。
- 筛选分段器（全部 / 已启用 / 运行中 / 最近异常 / 已暂停）+ 右侧搜索框。
- 任务行：32px 图标方盒 + 名称行（任务名 + mono `cron` 标签块 + 状态小标签）+ 目标说明行 + 右侧 `下次 / 上次执行` 时间读数 + 操作区（立即执行 ▶、删除垃圾桶、拨动开关）。
- 拨动开关 `.switch`：32×18px 胶囊轨道（实色，禁用态灰边、开启态 `--accent-solid`），拨珠 12px 圆形；切换即时更新启用状态与下次触发时间。
- 新建任务弹窗：任务名、执行计划下拉（自动解析 cron 表达式与人类可读文案）、执行命令输入；创建后插入列表顶部并 Toast 确认。

### 4.10 设置中心与外观校准卡

- 布局：左 224px 分组导航（顶部搜索框实时过滤设置项标题，分组标题用 mono 10px 字距拉开）+ 右侧最大宽 780px 卡片流内容区。
- 卡片样式统一为 `.card-panel`（`--panel` 底、`--line` 1px 边、6px 圆角，卡头 `--panel-2` 底 + 底边线），内部设置行 `.setting-row`（左：12.5px 标题 + 11px 描述；右：开关/下拉/按钮）。
- 「外观与仪器校准」卡（本皮肤特有设置组）：
  - **亮度模式双卡**：暗室卡（深色缩略结构图）与实验台卡（白色缩略结构图），点击切换 `data-theme`，选中卡带强调色边框 + 2px 外环；
  - **强调色校准色卡**：4 个带真实色块的选项按钮，附说明「只改交互强调，不改语义状态色」；
  - **密度与检查器开关**：紧凑读数密度（直接切换 `data-density="compact"`，实时压缩行高与侧栏宽度）、默认展开右侧检查器、单行会话列表开关。

### 4.11 用量统计中心

- 顶栏筛选：时间范围分段器（今日 / 近 7 天 / 近 30 天，切换后 KPI 数值实时换算）+ 币种切换按钮（`USD $` ↔ `CNY ¥`，按 1 USD = 7.2 CNY 折算）+ 刷新按钮（600ms 禁用加载反馈 + 同步成功 Toast）。
- KPI 四卡：累计 Token（M）、折算费用、平均首字延迟 TTFT（s）、请求成功率（%）。
- 左宽卡：按模型堆叠的 CSS 柱状图（柱高按总量归一化像素高度，柱内三段分别为三个模型份额色；今日标签用强调色高亮）+ 图例行 + 下方「模型份额」横向比例条列表。
- 右窄卡：Claude 5h 窗口额度 / 周额度 / Codex 配额三条进度条，底部带 mono 重置时间与刻度小字。
- 底部请求明细表：`th` 用 mono 10.5px 灰字，`td` 全部等宽数字（时间、输入/输出 token、耗时、费用），末列固定绿色 `200 OK` 状态小标签。

### 4.12 右侧上下文检查器（268px，本方案标志性面板）

- 三 Tab 切换：`变更 N`（带数量）/ `历史` / `遥测`，激活 Tab 底部压 2px `--accent` 线。
- **变更 Tab**：分支目标行（`feat/pty-reconnect → master` + 总 `+add −del`）、快速提交输入框 + 提交按钮、文件勾选列表（行点击打开该文件的 Diff 页，复选框点击只切换暂存不跳转）、底部「暂存进度 / 目标远端 origin / 领先落后 ↑2 ↓0」信息块。
- **历史 Tab**：按「今天 / 昨天」分组的会话历史卡（首字母方形头像 + 标题 + `provider · 时间 · tokens` mono 元数据），点击恢复会话到对话视图并 Toast 反馈。
- **遥测 Tab**：当前会话键值对列表（引擎、模型、权限模式、工作目录、会话短 ID，值全部 mono 右对齐省略保护）+ 三块仪表盒：
  1. 上下文窗口用量条（实时跟随对话发送增加百分比，`xx.xk / 200k` + 缓存命中率 + 本轮费用）；
  2. 工具调用统计（`Read/Grep 9`、`Edit 3`、`Bash 2` 横向比例条）；
  3. **PTY 吞吐 sparkline**（SVG 折线 + 基准线，展示过去 60 秒字节吞吐趋势，纯 SVG 无 canvas 开销）。

### 4.13 底部状态栏（26px）

- 左侧：青色 `本机桌面`、分支按钮（带琥珀 `*N` 未提交数，点击跳 Diff 视图）、工作目录路径。
- 右侧：琥珀高亮审批项（有审批时显示 `N 个会话等待审批` 并跳回对应会话审批卡；归零后变普通色 `全部审批已处理`）、`CPU 12%`（绿色图标）、`MEM 486 MB`、绿点 `Web :9600`、今日 token 用量（点击进用量中心）。

---

## 5. 全局浮层规范与 z-index 梯度

### 5.1 挂载与防裁剪规则

- 所有右键菜单、下拉菜单、命令面板、模态对话框、Toast **统一挂载到 `document.body` 下的独立浮层根节点**（原型为 `#overlayRoot` 与 `#toastRoot`），禁止嵌在带有 `overflow: hidden/auto` 或 `transform` 的树行、标签轨道、卡片里。
- 精密仪器不需要也不使用 `backdrop-filter`，因此浮层菜单即使在滚动容器附近也不存在「毛玻璃劫持 `position: fixed` 包含块」的问题（这是相对玻璃皮肤最大的工程优势之一）。
- 右键菜单越界保护：菜单先以 `(0,0)` 显示测量自身宽高，再计算 `left = clamp(6, x, innerWidth - width - 8)`、`top = clamp(6, y, innerHeight - height - 8)`，保证靠近右下角点击时菜单完整留在视口内。
- 遮罩与关闭优先级（`Esc` 与点击外部时按此顺序只关最上层一个）：
  1. 命令面板（`Ctrl+K` 或 `Esc`）
  2. 模态确认框 / 新建任务弹窗（`Esc`、点遮罩、右上 ×）
  3. 右键菜单（`Esc`、全局任意点击、窗口 resize）
  4. 输入区下拉菜单（权限 / 模型）
  5. 正在进行的流式生成（停止生成）
  6. 手机端抽屉

### 5.2 z-index 梯度表

| 层级 token | 值 | 使用对象 |
| --- | --- | --- |
| `--z-chrome` | 10 | 顶栏、活动栏、底部状态栏（常规文档流内层级） |
| `--z-drawer` | 60 | 手机模式左侧抽屉侧栏 |
| `--z-popover` | 200 | 输入坞权限/模型下拉菜单 |
| `--z-context` | 240 | 全局右键菜单 |
| `--z-modal` | 300 | 模态确认框、新建任务弹窗、浮层标本弹窗 |
| `--z-palette` | 320 | `Ctrl+K` 命令面板 |
| `--z-toast` | 400 | Toast 通知栈（右下角固定，`pointer-events: none` 容器只放行子卡点击） |

---

## 6. 动效、键盘流与无障碍

### 6.1 键盘快捷键与流

| 按键 | 作用域 | 行为 | 原型是否已实现 |
| --- | --- | --- | --- |
| `Ctrl/Cmd + K` | 全局 | 打开/关闭命令面板（支持中文关键词过滤、↑↓ 循环选择、Enter 执行并关闭） | ✅ 已实现 |
| `Ctrl/Cmd + B` | 全局 | 折叠/展开左侧工作区树 | ✅ 已实现 |
| `Ctrl/Cmd + J` | 全局 | 折叠/展开右侧上下文检查器 | ✅ 已实现 |
| `H` | 无输入框聚焦时 | 隐藏/显示原型评审导览条（真实产品中不存在该键，仅原型导览用） | ✅ 已实现 |
| `Y` / `A` / `N` | 对话页且无输入框/弹窗聚焦时 | 允许一次 / 本会话允许 / 拒绝 当前会话最近一条待审批 | ✅ 已实现 |
| `Esc` | 全局 | 按 5.1 优先级逐级关闭最上层浮层或停止流式 | ✅ 已实现 |
| `Enter` / `Shift+Enter` | 对话输入框 | 发送 / 换行 | ✅ 已实现 |

### 6.2 无障碍要求

- 所有纯图标按钮必须有 `title` 或 `aria-label`（原型内关闭标签、开关等均已标注中文 `aria-label`）。
- 开关使用 `role="switch"` + `aria-checked="true|false"` 并同步键盘可达；皮肤/模式卡片、分段筛选按钮可补充 `role="radio"` / `aria-pressed`。
- 焦点可见性：`:focus-visible` 使用 `1.5px solid var(--accent)` 外描边（`outline-offset: 1px`），深色浅色下均清晰可见；键盘 Tab 顺序与视觉阅读顺序一致（顶栏 → 活动栏 → 左树 → 标签栏 → 对话流/输入框 → 右检查器 → 状态栏）。
- 色彩不作为唯一状态通道：状态灯配合「运行中 / 等待审批 / 已完成」文字副标题，Diff 增删行同时带 `+` / `-` 符号与双行号，色弱用户可区分。
- `prefers-reduced-motion: reduce` 时关闭呼吸灯动画、所有过渡与平滑滚动（原型 CSS 末尾已内置媒体查询兜底）。

---

## 7. 性能预算与工程防坑

1. **零毛玻璃**：不添加任何 `backdrop-filter` / `filter: blur()`，大量会话与终端并行时不会触发 GPU 合成层爆炸；这一点也使本方案成为低功耗/远程桌面/Web 端的稳妥默认风格。
2. **静态背景与零大面积重绘**：会话行选中态只改 `background-color` 和 `::before` 伪元素宽度/颜色；列表计数更新使用细粒度 DOM 文本替换，不整棵树重绘导致滚动位置丢失（原型每次操作保持输入框引用与侧栏状态）。
3. **面板宽度切换**：正式实现中折叠左/右面板推荐「立即改 `grid-template-columns` + 面板 `opacity` 150ms 过渡」，而不是逐帧改宽度触发 Monaco / xterm resize；xterm 的 `fit()` 只在过渡结束后防抖调用一次（复用仓库 `notifyTerminalPanelResize` 逻辑）。
4. **等宽字体回退**：Windows 无 JetBrains Mono 时回退 Cascadia Code / Consolas，二者都是等宽且支持中文对齐良好；不要在线程中动态下载大体积中文字体，中文始终走系统 `PingFang SC` / `Microsoft YaHei`。
5. **图标内联 SVG**：使用仓库或本包统一的 1.8px 线条 SVG（59 个图标内联无外部请求），`flex-shrink: 0` 防止窄行挤压变形。

---

## 8. 与现有源码的落地映射

### 8.1 皮肤与设置链路

| 目标文件 | 修改内容 |
| --- | --- |
| `src/utils/settings.ts` | `ThemeSkin` 增加 `'instrument' | 'instrument-light'`；`applyTheme()` 中 `mode` 判定把 `instrument` 归入 dark 分支；`AppSettings` 增加 `instrumentAccent: 'cyan' \| 'cobalt' \| 'phosphor' \| 'amber'`（默认 `'cyan'`）与 `instrumentCompact: boolean`（默认 `false`），持久化走 `saveAppSettings` / `readClientData`；根节点写 `data-instrument-accent`、`data-instrument-density="compact"`。 |
| `src/main.tsx` | 新增 `src/styles/instrumentSkin.css`，在现有 `cartoonAnime1.css` 之后导入。 |
| `src/components/shell/TitleBar.tsx` / `.css` | `THEME_SKINS` 增加「精密仪器 · 暗室」（`Wrench` 或 `SlidersHorizontal` 图标）与「精密仪器 · 白昼」两项；因未加入 `DecorativeThemeSkin`，皮肤弹窗不显示不透明度滑块（符合哑光设计）。 |
| `src/components/settings/AppearanceSettings.tsx` | 新增「精密仪器外观」组：暗室/白昼切换卡、4 组强调色校准卡、紧凑读数密度开关、默认展开上下文检查器开关。 |
| `src/utils/terminalTheme.ts` | 在 `resolveTerminalColors()` 中为 `instrument` 返回终端测量暗屏 ANSI 调色板（背景 `#0A1017`、前景 `#C9D6E8`、光标 `#56CDE4` 等），**不包 `withAppOpacity`**；`instrument-light` 返回同一套深色测量屏或独立亮色 ANSI 表（本规范推荐恒深屏，与原型一致）。 |
| 主题 CSS 变量 | 在 `instrumentSkin.css` 中复用现有 `--bg-*`、`--text-*`、`--border*`、`--accent`、`--accent-contrast` 等变量名（本表中的 `--accent-ink` 映射到项目现有 `--accent-contrast`），让未显式覆盖的对话框、表单自动继承仪器色板。 |

> 命名对照提醒：现有项目用 `--accent-contrast` 表示强调色按钮上的对比文字色（Aurora 已沿用该名），原型里的 `--accent-ink` 在落地时等价映射为 `--accent-contrast`，不要新增第三套同义变量名。

### 8.2 布局与组件类名映射

| 原型选择器 / 区域 | 真实组件与现有 DOM / 类名 | 改造方式 |
| --- | --- | --- |
| 36px `.tb` | `.titlebar`（`src/components/shell/TitleBar.tsx`） | CSS 改高 36px、`--chrome` 底、1px 细边、按钮圆角 4px、去胶囊大圆角。 |
| 46px `.actbar` | 现有 `.activity-bar`（活动栏布局分支） | 仅在显示活动栏的布局模式下挂载；unified 默认布局若要常驻活动栏，按 3.3 节方案 A2 新增窄轨组件。 |
| 264px `.nav` 树 | `.uwn-sidebar`（`UnifiedWorkspaceNav.tsx`）与 classic `.config-nav` / `.tree-item` | 覆写 `.uwn-session-row`（或现有行类名）为 5px 圆角、左侧 2px `::before` 激活导轨；分段器 `.seg` 外观覆盖现有筛选胶囊组；把现有「快捷命令」折叠组样式化为 `.cmd-sub` 虚线子组。 |
| 标签轨道 `.tabs` | `.terminal-tab-bar` 与 `.terminal-tab`（classic）或 `WorkspaceRunBar` 标签区 | 去胶囊轨道、改文件夹页签（`border-radius: 6px 6px 0 0`、激活 `background: var(--bg)` + 顶部 2px 线）。**继续遵守滚动容器不加 `backdrop-filter` 的原则**（本皮肤本就无 blur）。 |
| `.runbar` | `.workspace-run-bar` | 34px 高、--panel 底、mono 芯片 4px 圆角。 |
| `.approval` 审批卡 | `.agent-approval-card`（`ApprovalCard.tsx` / `AgentChat-messages.css`） | 覆盖为琥珀左 3px 导轨、6px 圆角、内凹命令块 `.agent-approval-command`；按钮覆盖 `.agent-btn.primary`（注意选择器优先级需 ≥ 原 Orca 样式，建议以 `:is([data-skin="instrument"], [data-skin="instrument-light"]) .agent-chat-page.native .agent-approval-card` 作用域编写）。 |
| 工具账本 / Todo / 变更卡 | `.agent-tcard`（`ToolCallCards.tsx`）、`.agent-todo-card`、`.agent-session-changed-card` | 用 1px `--line` 卡片覆盖原大圆角样式；**切勿用 `[class*="session-changed"]` 通配改内部行背景**（Aurora 实施时已踩过该坑，应精确写卡片根类名）。 |
| `.composer` 输入控制台 | `.agent-composer-card` / `.agent-composer-send-btn`（`ChatComposer.tsx`） | 覆盖为 8px 圆角、2px 实色焦点环、30×28px 直角发送键；上下文圆环复用现有上下文用量组件或加 `svg` 样式。 |
| 右 `.inspector` | 现有右侧历史/文件面板（`.claude-hist` / 右侧面板容器） | 以「上下文检查器」外壳包装（新增 `ContextInspectorTabs` 组件，3 个子 Tab：变更（复用 Git 状态 store + 提交 action）、历史（复用历史列表）、遥测（读取会话 context 用量 / 工具计数））。 |
| `.statusbar` | `.app-statusbar`（`AppStatusBar.tsx`） | 26px 高、0 圆角、无胶囊间距、1px 顶线，保留全部现有 Popover 逻辑。 |
| 右键菜单 / Dialog | `.context-menu` / `.tb-dialog-surface` | `--elev` 不透明底 + `shadow-pop` + `border-radius: 6px`，Portal 到 body 不变。 |

### 8.3 持久化合规

- 所有新增偏好字段放入现有 `AppSettings`，经 `saveAppSettings`（内部 `writeClientData('settings', ...)`）持久化；**禁止新增 `localStorage` 键**。
- UI 文案全部简体中文（`Plan` / `Git` / `SSH` / `PID` / `Diff` 等专业名词保留通行英文缩写）。

---

## 9. 分阶段落地计划与验收清单

| 阶段 | 范围 | 交付与验收标准 |
| --- | --- | --- |
| **P0 · 皮肤注册与令牌层** | `settings.ts` 两个皮肤 ID、`instrumentAccent` / `instrumentCompact` 设置、TitleBar 皮肤项、`instrumentSkin.css` 令牌与双主题 | `npx tsc --noEmit` 通过；8 款皮肤互切 `data-skin` 与 `data-theme` 无残留；深色/浅色主按钮文字对比度实测 ≥4.5:1。 |
| **P1 · 骨架尺寸与导航外壳** | 36/26px 顶底栏、标签文件夹页签化、左树行与状态灯、右检查器外壳（复用现有右栏容器）、运行栏 34px | `classic` 与 `unified` 两种 `workspaceLayoutMode` 下均无横向滚动、无固定菜单裁剪；右检查器三个 Tab 切换不销毁终端。 |
| **P2 · 对话组件与输入台** | 审批卡琥珀三态与全局角标同步、工具账本、Todo/变更卡 6px 细边化、输入控制台与方形发送键、流式停止态 | 完成一次允许后左树计数/标签角标/底栏同步递减；内联代码与文件链接对比度达标。 |
| **P3 · 终端/任务/用量/设置与校准** | 终端测量暗屏（不受装饰透明度影响）、分屏 1px 细线、任务/用量/设置页覆盖、强调色与密度实时切换 | 4 组强调色在深浅两态切换均通过 AA；紧凑密度下侧栏行高稳定无文字裁切。 |
| **P4 · 手机网页与收尾验证** | `phone-mode` 抽屉与底部四 Tab、右键菜单视口夹取、键盘快捷键与 ARIA | 390×844 视口 `scrollWidth === innerWidth`；开启 `prefers-reduced-motion` 动画归零。 |

### 本地验证命令（不要用部署脚本做本地验证）

- `cd terminal-buddy && npx tsc --noEmit`
- 相关测试脚本：`node scripts/test-configured-terminal-menu.mjs`、`node scripts/test-tab-activation.mjs`、`node scripts/test-project-session-menu.mjs`
- 未改动 `invoke()` 时 `check-invoke-coverage.py` 可跑可说明；Rust 仅改映射时跑 `cargo check`（本方案纯前端皮肤基本不涉及 Rust）。
- 视觉验收：`npm run dev:web:demo`（或 `npm run tauri dev`）下 Playwright 分别截取暗室/白昼 × 对话/终端分屏/Diff/设置/手机，核对控制台 0 `pageerror`。

---

## 10. 原型使用指南与直达参数

直接双击 `design/precision-redesign/index.html` 即可离线运行（全部 CSS/JS/图标本地化，联网仅影响 Google Fonts 字体加载，断网时自动回退 Inter/Cascadia/微软雅黑）。

### 10.1 评审导览条（非产品 UI）

顶部黑色导览条提供：6 个页面直达、浮层标本演示弹窗、仪器暗室 / 白昼实验台切换、4 组强调色校准下拉、桌面 / 紧凑 1080 / 手机 390 三档尺寸切换、打开本规范文档链接、重置演示状态、隐藏导览（快捷键 `H`，再按 `H` 恢复）。

### 10.2 URL 查询参数表（用于无导览条纯净截图或分享指定场景）

| 参数 | 可选值 | 示例与效果 |
| --- | --- | --- |
| `tour` | `0`（或 `embed=1`） | 隐藏评审导览条，进入纯净产品界面 |
| `theme` | `dark`（默认）/ `light` | 仪器暗室 / 白昼实验台（`mode=light` 也兼容） |
| `accent` | `cyan` / `cobalt` / `phosphor` / `amber` | 强调色校准预设 |
| `density` | `standard`（默认）/ `compact` | 紧凑读数密度 |
| `view` | `chat`（默认）/ `term` / `diff` / `tasks` / `settings` / `usage` | 指定初始主视图 |
| `split` | `1` / `2` / `4` | 终端窗格数（配合 `view=term`） |
| `size` | `desk`（默认）/ `compact` / `phone` | `compact` 渲染在 1080×720 带框预览内；`phone` 渲染 390×844 手机框并触发 `body.phone-mode` |
| `insp` | `changes`（默认）/ `history` / `detail` | 右侧上下文检查器激活 Tab（`detail` 即遥测） |
| `sel` | 设置分组 id（如 `appearance`、`hotkeys`、`llm-providers`） | 设置中心初始选中的分组（`view=settings` 时生效） |
| `hideLeft` / `hideRight` | `1` | 初始收起左树 / 右检查器 |
| `open` | `palette` / `overlays` | 初始直接打开命令面板 / 浮层标本弹窗（用于浮层评审截图） |

常用直达示例：

- 纯净暗室对话：`index.html?tour=0`
- 白昼实验台 + 钴蓝：`index.html?tour=0&theme=light&accent=cobalt`
- 终端四宫格分屏：`index.html?tour=0&view=term&split=4`
- Git Diff 并排对比：先打开 `index.html?tour=0&view=diff`，再点「并排对比」
- 手机端对话（抽屉收起）：`index.html?tour=0&size=phone`
- 遥测检查器特写：`index.html?tour=0&insp=detail`

### 10.3 本包已通过的原型自检

自动化 Playwright 验证（30 项断言全部通过，0 未捕获 `pageerror`）覆盖：首屏用户提问与审批卡完整同屏、审批允许/键盘 N 拒绝三态与全局计数同步、流式生成启动与点击停止、2×1 / 2×2 分屏与窗格内 `git status` 命令输入、Diff 并排切换与暂存提交流程、任务开关与新建任务入列、外观校准卡切换主题与强调色、`Ctrl+K` 命令面板过滤与 Enter 执行、右键菜单视口内定位、`size=phone` 下抽屉开关、底部 Tab 切换与无横向溢出，以及 8 组主题×强调色组合 5 类关键配色的 WCAG 对比度 ≥4.5:1。

---

## 11. 真实代码落地记录（已实现于 `feat/instrument-deck` 工作区）

方案 A 已按推荐 **A1 低风险策略** 落地到 `terminal-buddy/src/`（未 commit），真实应用渲染截图见 `screenshots/impl-*.png`。

| 范围 | 真实落点 |
| --- | --- |
| 双皮肤 ID 与设置字段 | `src/utils/settings.ts`：`ThemeSkin` 新增 `instrument` / `instrument-light`（未加入 `DecorativeThemeSkin`，无透明度滑块）；`instrumentAccent`（默认 `'cyan'`）、`instrumentCompact`（默认 `false`）、`instrumentInspector`（默认 `true`）经 `saveAppSettings` / `readClientData('settings')` 持久化；`applyInstrumentSkinAttributes` 写 `data-instrument-accent` 与 `data-instrument-density="compact"`；`skinPalette` 补齐两项；`applyTheme` 中 `instrument` 归 `dark`。 |
| 终端测量暗屏 | `src/utils/terminalTheme.ts`：新增 `INSTRUMENT_DARK_COLORS`（`#0A1017` 实色底、`#56CDE4` 光标、完整高对比 ANSI），`instrument` 与 `instrument-light` 跟随分支均返回恒深屏，且不走 `withAppOpacity`。 |
| 皮肤入口与缩略图 | `src/components/shell/TitleBar.tsx` / `.css`：新增「精密仪器 · 暗室」「精密仪器 · 白昼」两项与文件夹标签预览样式（弹窗沿用既有 `max-height` 滚动）。 |
| 外观校准卡 | `src/components/settings/AppearanceSettings.tsx`：新增「精密仪器（Instrument）校准」组（4 组强调色、紧凑密度开关、检查器开关、立即启用按钮）。 |
| 全套样式 | `src/styles/instrumentSkin.css`（`main.tsx` 在 `auroraSkin.css` 后导入）：全部规则限定 `:is([data-skin="instrument"], [data-skin="instrument-light"])` 或 `.instrument-accent-*` 前缀；零 `backdrop-filter`；36px 顶栏、34px 运行栏、26px 状态栏、264/244px 左导航、琥珀左 3px 审批导轨、精确卡片类名覆盖；含 960–1180px 响应式收窄。 |
| 右侧上下文检查器 | `src/components/shell/ContextInspectorPanel.tsx`（导出 `ContextInspectorPanel` 与自治宿主 `ContextInspectorHost`），在 `App.tsx` `.main-content` 内挂载为全皮肤通用基础面板：「变更（`getGitRepositoryStatus`/`gitGetChangedFiles`，点击直达变更页 Diff）/ 历史（通过 `embedded` 模式内嵌完整的 `HistoryPanel`，多 Agent 聚合、检索、归档、恢复能力不缩水）/ 遥测（上下文 Token 占用、状态、审批数、任务进度与全局概览）」三个 Tab 合并在一个面板里。 |

**与原型的有意差异**：
1. 检查器不再限定 instrument 皮肤，而是所有皮肤共享的基础右侧检查器（基础样式在 `ContextInspectorPanel.css` 走全局主题令牌，instrument / aurora 皮肤仅做令牌与圆角覆盖）；原独立右侧 `HistoryPanel` 已并入其「历史」Tab，不再并排出现两块历史面板。
2. 展开状态统一持久化为 `agentRightHistoryPinned`（旧 `instrumentInspector` 字段仅保留兼容），由标题栏 / 运行栏右侧按钮、行为设置常驻开关或快捷键 `Ctrl+Shift+H`（默认）控制；首次展开后才挂载，收起后保留组件与 Tab 状态但暂停 Git/遥测读取。
3. 强调色实心态按钮对比色复用项目 `--accent-contrast`（对应原型 `--accent-ink`）。
