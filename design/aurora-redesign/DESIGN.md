# Aurora Islands · 极光浮岛 UI 设计规范

> 状态：**设计方案提案（待落地实施）**，方向已由评审确认。原型入口：[index.html](index.html)（浏览器直接打开即可，无需构建）。
> 落地后如成为正式现行界面规范，按仓库「单一权威位置」原则迁入 `docs/specs/` 并在本文件改为链接，不保留两份副本。

| 资产 | 路径 / 说明 |
| --- | --- |
| 完整交互设计原型 | [`index.html`](index.html) — 顶部有「设计导览条」，可切页面、主题、极光氛围、窗口尺寸；按 `H` 隐藏导览看纯产品效果 |
| 设计令牌层（可直接作为落地 CSS 参考） | [`tokens.css`](tokens.css) — 与本文第 2 章令牌表一一对应 |
| 组件样式实现参考 | [`aurora.css`](aurora.css) — 所有选择器为独立低优先级类名，避免互相覆盖 |
| 页面与交互逻辑参考 | [`app.js`](app.js) — 演示弹层统一挂载到 `#overlayRoot`，对应生产中的 `createPortal(…, document.body)` |
| 纯净产品预览截图（无导览条） | [`screenshots/`](screenshots/) — 深空对话、晨雾对话、终端四宫格、设置中心、手机形态 |

![深空暗夜主工作台](screenshots/preview-night-chat.png)

---

## 1. 设计定位与核心原则

### 1.1 解决的问题
现有皮肤（`dark`、`light`、`cartoon`、`starry`、`cyber`、`sakura`）主要是**配色与透明度替换**，布局骨架不变：硬边通栏分割、状态分散在顶栏与通栏底栏、多 AI 会话等待人工审批时注意力分散。Aurora 在保留全部现有业务能力的前提下，提供一套**空间与材质也一起升级**的主题皮肤。

### 1.2 四条设计原则
1. **群岛空间模型（Archipelago）**：顶栏、左工作区、中央主工作区、右上下文区、悬浮输入坞是彼此独立的圆角浮岛，用「12px 间距 + 背景极光」分层，代替贯穿全屏的 1px 硬黑线。内层卡片不再叠毛玻璃，只用半透明叠色（`--fill-soft`）。
2. **光做状态，色不喧哗**：全屏最亮的颜色只出现在三类地方——当前聚焦/选中态（极光渐变）、正在运行的会话（青蓝呼吸光点）、**需要人拍板的审批**（琥珀柔光）。普通 AI 回复不套重边框大气泡，直接排版在玻璃背板上。
3. **审批优先、处处可拍板**：审批卡是消息流里视觉权重最高的卡片；底部常驻琥珀色「待审批胶囊」聚合数量，点击直接跳到待处理审批卡并滚动居中；支持 `Alt+A` 一键允许一次。
4. **沉浸优先于装饰**：背景极光只给极低频、小幅度的漂移（34–40s 周期），且支持关闭；消息列表不做逐项弹跳入场；终端和 Diff 代码区内部保持高对比实色/深色背板，不发光、不模糊，长时间阅读不累眼。

---

## 2. 设计令牌（Design Tokens）

落地文件建议为 `terminal-buddy/src/styles/auroraSkin.css`（与现有 `cartoonAnime1.css` 平级，在 `main.tsx` 中引入）。

### 2.1 皮肤 ID 决策：两个皮肤 ID，复用现有 mode 判断

`terminal-buddy/src/utils/settings.ts` 中 `applyTheme()` 用以下逻辑决定 `data-theme`：

```ts
const mode = skin === 'dark' || skin === 'starry' || skin === 'cyber' ? 'dark' : 'light';
root.setAttribute('data-theme', mode);
if (skin !== 'dark' && skin !== 'light') root.setAttribute('data-skin', skin);
```

因此推荐 **Aurora 注册为两个装饰皮肤 ID**（加入 `ThemeSkin`、`DecorativeThemeSkin`、`DECORATIVE_THEME_SKINS`）：

| 皮肤 ID | 名称 | `data-theme` | `data-skin` | 说明 |
| --- | --- | --- | --- | --- |
| `aurora` | 极光浮岛 · 深空 | `dark` | `aurora` | 把 `'aurora'` 加进 `applyTheme` 的 dark 分支判断（一行改动），与 `starry`/`cyber` 同理 |
| `aurora-light` | 极光浮岛 · 晨雾 | `light` | `aurora-light` | 命中现有 `else` 分支（`light`），无需改 `mode` 判断 |

- 两者同属 `DecorativeThemeSkin`，直接复用现有 `--skin-app-opacity` / `--skin-surface-blur` 计算（`applyAppOpacityValue`）与皮肤选择器透明度滑块 UI。
- 额外新增两个 Aurora 专属设置项（存于现有 `AppSettings`，经 `readClientData`/`writeClientData` 持久化，**不新增 localStorage 键**）：
  - `auroraHue?: 'aurora' | 'sunset' | 'emerald' | 'glacier'`（默认 `'aurora'`），映射为 `body` / `:root` 上的 `data-aurora-hue`。
  - `auroraLowPerf?: boolean`（默认 `false`），开启后关闭模糊并提高面板不透明度（见 6.3）。

### 2.2 语义色彩令牌

| 令牌 / 现有变量映射 | 深空暗夜 `aurora` | 晨雾浅色 `aurora-light` | 用途 |
| --- | --- | --- | --- |
| `--bg-base`（背景画布） | `#0A1020` | `#EDF2FB` | 窗口最底层底色（被极光光晕覆盖） |
| `--surface-rgb`（浮岛底色通道） | `23 32 56`（#172038） | `255 255 255` | 与 `rgb(var(--surface-rgb) / var(--glass-alpha))` 组合 |
| 映射 `--bg-primary` | `var(--bg-base)` | `var(--bg-base)` | 兼容全局背景引用 |
| 映射 `--bg-secondary` | `rgb(23 32 56 / var(--glass-alpha))` | `rgb(255 255 255 / var(--glass-alpha))` | 浮岛外壳表面 |
| 映射 `--bg-tertiary` | `rgba(255,255,255,.05)` | `rgba(236,241,252,.78)` | 输入框、内层卡等控件面 |
| `--inset-bg`（内凹实色区） | `rgba(6, 10, 24, .56)` | `rgba(244, 247, 255, .92)`（终端内用 `#182034`） | 命令框、代码块、Diff、终端屏幕 |
| 映射 `--text-primary` | `#EEF3FF` | `#131D36` | 正文、标题 |
| 映射 `--text-secondary` | `#B3C0DE` | `#3D4B69` | 次级文本、未选中标签 |
| 映射 `--text-tertiary` | `#8290B2` | `#667594` | 时间、元信息、占位符 |
| `--accent`（文字级强调色） | `#56C8F5` | `#0369A1` | 内联代码、链接、激活图标文字（**浅色下必须加深，见 2.7**） |
| `--accent-2` | `#A78BFA` | `#7C3AED` | 渐变的第二色、思考/Plan 强调 |
| 状态绿 `--green` | `#34D399` | `#059669` | 已完成、测试通过、连接正常 |
| 状态琥珀 `--amber` / 琥珀文字 | `#FBBF24` / `#FCD34D` | `#B45309` / `#B45309` | 待审批、警告（浅色下用深琥珀保证对比度） |
| 状态红 `--red` | `#FB7185` | `#E11D48` | 危险操作、失败、拒绝 |
| `--stroke-1`（岛外描边） | `rgba(255,255,255,.12)` | `rgba(255,255,255,.95)`（配浅色外发光） | 浮岛外沿 1px 边 |
| `--stroke-2`（岛内分隔线） | `rgba(255,255,255,.08)` | `rgba(110,130,180,.14)` | 卡片内分隔、Hunk 线 |

### 2.3 材质与透明度（玻璃三档预设）

所有浮岛基础公式：`background: rgb(var(--surface-rgb) / var(--glass-alpha)); backdrop-filter: blur(var(--glass-blur)) saturate(155%);`。

| 材质预设 | `--glass-alpha` | `--glass-blur` | 适用场景 |
| --- | --- | --- | --- |
| 通透 | 52%（0.52） | 28px | 大屏高分屏、追求极光透色效果；仅建议正文区域使用高 `--glass-alpha` 背板补偿 |
| **标准（默认）** | **64%（0.64）** | **26px** | 默认开箱效果，氛围与可读性平衡 |
| 均衡（系统低性能或浏览器低端渲染） | 78%（0.78） | 12px | 浏览器网页模式/远程桌面自动建议 |
| 低负载纯色（`auroraLowPerf=true`） | 95%（0.95） | 0px（完全不调用 backdrop-filter） | 集显、老旧笔记本、RDP 远程会话，保证零模糊开销与最高对比度 |

映射现有皮肤透明度设置：Aurora 浮岛 `--glass-alpha` 可由现有外观设置的「应用不透明度」滑块派生（滑块 0–100% 映射到 `0.45–0.96`，默认值落在 64% 附近），`--skin-surface-blur` 派生 `--glass-blur`。

### 2.4 极光氛围色（4 组环境光与按钮渐变）

背景由 4 个固定定位的 `radial` 光斑（`filter: blur(92px)`）组成，对应 `.o1`–`.o4`。环境光可以鲜艳，但**按钮必须单独使用深一档的 `--grad-btn`** 以保证白字对比度：

| 氛围 key | 名称 | 光斑主色（o1 / o2 / o3） | 按钮渐变 `--grad-btn`（135°） | 白字在各色标上的对比度 |
| --- | --- | --- | --- | --- |
| `aurora`（默认） | 极光青紫 | `rgba(56,189,248,.30)` / `rgba(139,92,246,.28)` / `rgba(236,72,153,.16)` | `#0369A1 → #4338CA → #6D28D9` | 5.93 / 7.90 / 7.10（全部 ≥ 4.5） |
| `sunset` | 日落霞光 | `rgba(251,146,60,.28)` / `rgba(244,63,94,.24)` / `rgba(168,85,247,.20)` | `#C2410C → #E11D48 → #9333EA` | 5.18 / 4.70 / 5.38（全部 ≥ 4.5） |
| `emerald` | 翡翠秘境 | `rgba(16,185,129,.28)` / `rgba(45,212,191,.24)` / `rgba(132,204,22,.14)` | `#047857 → #0F766E → #0369A1` | 5.48 / 5.47 / 5.93（全部 ≥ 4.5） |
| `glacier` | 冰川蓝调 | `rgba(59,130,246,.28)` / `rgba(56,189,248,.26)` / `rgba(103,232,249,.16)` | `#1D4ED8 → #0369A1 → #0E7490` | 6.70 / 5.93 / 5.36（全部 ≥ 4.5） |

装饰性渐变 `--grad-accent`（进度条、选中态细光、Logo 底）保留亮色 `#38BDF8 → #818CF8 → #C084FC` 等原色，但**凡承载白字的按钮、圆形发送键、+ 号按钮统一使用 `--grad-btn`**。

### 2.5 字体刻度

字体族（纯系统栈优先，离线桌面不依赖联网字体）：
- UI：`"Plus Jakarta Sans", "Inter", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif`
- 等宽 / 终端 / Diff：`"JetBrains Mono", "Cascadia Code", "Cascadia Mono", Consolas, "Sarasa Mono SC", "Microsoft YaHei", monospace`

| 角色 | 字号 / 行高 | 字重 | 附加规则 |
| --- | --- | --- | --- |
| 模态/页面大标题（设置页标题） | 20px / 1.3 | 800 | `letter-spacing: -0.4px` |
| 卡片标题 / 区块标题 | 13–13.5px / 1.45 | 700 | — |
| 正文 / AI 回复正文 | 14px / 1.8 | 400 | 行宽控制（见 `--aur-chat-w`） |
| 会话行标题 / 标签文字 | 12.5px / 1.4 | 600 | 单行省略 `text-overflow: ellipsis` |
| 辅助元信息（模型名、时间） | 11.5px / 1.45 | 500 | 颜色用 `--text-3` |
| 徽标 / 标签胶囊 / 底栏 | 11px / 1.4 | 600 | 禁止用全大写英文做普通标签；中文保持正常字重层次 |
| 大指标数字（KPI、tokens 数） | 24–26px / 1.2 | 800 | `font-variant-numeric: tabular-nums; letter-spacing: -0.8px` |
| 终端 / Diff / 命令框 | 12–12.5px / 1.6–1.65 | 400–500 | `font-variant-ligatures: none` 避免符号粘连误解 |

### 2.6 圆角、间距、尺寸、阴影与动效

| 类别 | 令牌 | 值 | 用途 |
| --- | --- | --- | --- |
| 圆角 | `--r-pill` | `999px` | 标签胶囊、状态筛选、工具胶囊、发送按钮（圆） |
| | `--r-xs` / `--r-sm` | `7px` / `10px` | 工具徽标 / 小按钮 |
| | `--r-md` | `13px` | 会话行胶囊、内嵌列表项 |
| | `--r-lg` | `16px` | 岛内卡片（Todo、变更、工具卡、KPI 卡） |
| | `--r-xl` | `20px` | 审批卡（视觉权重最高，曲率更大） |
| | `--r-isle` / `--r-topbar` | `22px` / `18px` | 中央主岛与侧岛 / 顶栏胶囊岛 |
| | `--r-dock` | `24px` | 悬浮输入坞 |
| 间距（4px 基准） | `--sp-1..8` | `4 / 6 / 8 / 12 / 16 / 20 / 24 / 32px` | — |
| 空间骨架 | `--isle-gap` / `--stage-pad` | `12px` / `10–12px` | 岛间距、窗口内边距 |
| 尺寸 | `--top-isle-h` | `52px` | 顶栏浮岛高 |
| | `--nav-isle-w` / `--side-isle-w` | `264px` / `256px` | 左、右岛默认宽（左岛可拖 220–360px，沿用 `saveConfigNavWidth`） |
| 阴影（深空） | `--shadow-isle` | `0 20px 48px rgba(2,6,20,.42)` + 内高光 `inset 0 1px 0 rgba(255,255,255,.09)` | 浮岛外阴影 + 顶部玻璃内反光 |
| 阴影（晨雾） | `--shadow-isle` | `0 20px 48px rgba(76,100,168,.14), 0 2px 6px rgba(76,100,168,.06)` | 用蓝紫环境色投影代替灰黑脏阴影 |
| 动效 | `--t-fast / --t-med / --t-slow` | `120ms / 180ms / 260ms` | 悬停微交互 / 浮层弹出与切换 / 侧栏抽屉滑动 |
| | 缓动 | `cubic-bezier(.2,.8,.2,1)` | 只用于 transform / opacity / background，不对 blur 半径做高频过渡 |

### 2.7 对比度实测（WCAG 2.1，脚本按相对亮度公式计算）

下表基于标准预设（深空 `--glass-alpha: 0.64` 叠在 `#141C33` 画布上、晨雾 `0.82` 叠在 `#E8EEF9` 上）的实际合成底色计算：

| 文本角色 | 深空对比度 | 晨雾对比度 | WCAG 结论 |
| --- | --- | --- | --- |
| 一级正文 `--text-1` | **14.78 : 1** | **16.27 : 1** | AAA（≥7） |
| 二级文本 `--text-2` | **9.00 : 1** | **8.49 : 1** | AAA |
| 三级元信息 `--text-3` | **5.15 : 1** | **4.51 : 1** | AA（≥4.5） |
| 文字强调 `--accent`（深空 `#56C8F5` / 晨雾 `#0369A1`） | **8.58 : 1** | **≈ 5.8 : 1** | AA |
| 主按钮白字（`--grad-btn` 四组各色标） | ≥ 4.70 : 1 | ≥ 4.70 : 1 | AA |

> 规则：晨雾浅色下 `--accent` 专门设为深青 `#0369A1` 用于小字号文字（链接、代码、标签文字），图标/大按钮才用更亮的品牌渐变。若用户把不透明度滑块拉到 45% 以下，提示「低透明度下将降低模糊同时加深背板文字衬底」或自动启用正文区局部背板增强。

---

## 3. 空间架构与响应式规格

### 3.1 桌面标准形态（≥ 1180px，推荐 `workspaceLayoutMode = 'unified'`）

```text
┌─ 环境极光画布（fixed，z-index 0，不参与滚动） ───────────────────────────────┐
│  ┌─ 顶栏浮岛 52px（圆角 18px）：Logo · 项目胶囊 · ⌘K搜索 · 皮肤/分屏/历史/设置 ─┐ │
│  │  左岛 264px  │  中央主工作岛（自适应，圆角 22px）      │  右岛 256px（可收）  │ │
│  │  工作区标题  │  [胶囊标签轨道          ] [模型胶囊] │  [历史会话|文件与变更]│ │
│  │  筛选搜索    │  快捷运行胶囊行                     │  历史时间线卡片     │ │
│  │  项目会话树  │  ── 消息流 / 终端 / Diff / 定时任务 ──│  上下文用量环卡     │ │
│  │  快捷命令组  │  ┌─ 悬浮输入坞（圆角 24px） ─────────┐ │                    │ │
│  │  今日用量卡  │  └──────────────────────────────────┘ │                    │ │
│  └─ 底部悬浮状态胶囊群（30px 高，透明底，各自独立胶囊，非通栏实色条）──────────┘ │
└──────────────────────────────────────────────────────────────────────────────┘
```

- 窗口内边距：左右 12px、上 10px、下 8px；主岛之间的 gap 固定 12px。
- 左、右岛展开/收起：点击顶栏 `panel-left` / `panel-right` 图标，宽度在 260ms 内过渡到 0，`opacity` 同步淡出，主岛平滑扩展。记住用户展开状态（`appStore` 现有 `configPanelVisible` / `agentRightHistoryPinned` 或新增状态）。
- 底部状态胶囊群：高 32px 透明容器，不画贯穿左右的背景色块。左侧：Git 分支胶囊（带未提交数 `*5`）、目录胶囊（点击复制路径）；右侧：琥珀待审批胶囊、CPU/内存胶囊、Web 服务端口胶囊、配额环胶囊。

### 3.2 紧凑桌面形态（960px – 1180px）

- 右侧「上下文岛」默认隐藏，点击顶栏右侧图标变为 **270px 宽的悬浮抽屉岛**（绝对定位覆盖在主岛右侧上方，`z-index: 20`）。
- 左侧「工作区岛」同样收起为悬浮抽屉，点左上角面板按钮呼出；抽屉打开时点击外部区域关闭。
- 顶栏隐藏品牌文字（保留 Logo）与搜索框宽缩至 190px；隐藏 CPU、Web 等非必要状态胶囊。

### 3.3 经典布局兼容（`workspaceLayoutMode = 'classic'`）

Aurora 皮肤启用时不强制改写用户的 `workspaceLayoutMode`：
- 令牌层（色彩、材质、圆角、胶囊选中态）照常作用于 `ConfigNav`、`ActivityBar`、`FileNav`、`HistoryPanel`、`TabNav`。
- 主工作岛圆角与底栏胶囊群照常生效；活动栏在 Aurora 下由直角竖条改为 44px 宽的悬浮圆角图标岛（`border-radius: 16px; margin: 8px 0 8px 10px`），图标按钮保持 36px 圆角胶囊。
- 外观设置中保留「工作区界面方案」切换（统一工作区群岛 / 经典多栏），改动仍写回 `workspaceLayoutMode`。

### 3.4 窄屏与手机网页形态（≤ 760px，面向手机浏览器使用完整网页构建）

项目已明确「手机浏览器用 `terminal-buddy/src/` 的完整网页构建」，因此 Aurora 直接在该 React 工程内提供移动响应式（与 Android 原生端视觉令牌一致）：

![手机竖屏形态](screenshots/preview-mobile.png)

- **外框与尺寸**：基准设计宽度 390px（320–430px 自适应），左右安全边距 8px。
- **顶部精简岛**（48px 高）：左侧菜单按钮（呼出工作区树）+ Logo + 项目切换胶囊；右侧只保留设置齿轮与必要的会话动作。隐藏搜索胶囊（搜索收进命令面板入口或工作区树搜索）、窗口控制按钮与皮肤文字按钮。
- **底部胶囊导航坞**（58px 高，毛玻璃圆角 22px）：固定 4 个一级 Tab —— `对话` / `工作区` / `终端` / `我的`，触控热区 ≥ 44×44px。选中项为渐变浅底胶囊 + 强调色文字图标。
  - `对话`：标签轨道保留横向滑动切换会话（隐藏关闭 × 直到长按/滑动操作），消息气泡最大宽 88%，内边距缩至 12px；输入坞紧凑单行工具栏（`+` / `Plan` / 权限胶囊 / 发送圆钮），隐藏模型文字胶囊与上下文百分比文字（模型选择放入顶部或 `我的` 快捷设置）。
  - `工作区`：全屏工作区树岛（搜索、状态筛选、项目会话与定时任务入口），点击任一会话立即跳回「对话」或「终端」并同步底部高亮。
  - `终端`：单窗格终端视图（手机上不提供 2×2 四宫格，分屏按钮在窄屏收为「切换会话」下拉）；终端输入框横向 flex `min-width:0` 防止提示符挤压换行。
  - `我的`：主题深浅切换、极光氛围、Web 远程服务入口、用量中心入口与「打开完整设置中心」按钮；进入该视图时隐藏工作区标签轨道，不保留空占位。
- 软键盘适配：输入坞聚焦时监听 `visualViewport` 高度变化，将输入坞固定在可视区域底部、紧贴手机软键盘上方，不让底部坞遮挡光标。

---

## 4. 核心组件视觉与状态规范

### 4.1 顶栏浮岛与皮肤菜单
- 容器：`52px` 高、圆角 `18px`、标准玻璃背板。
- 皮肤菜单（点击「极光浮岛 · 深空 ▾」）：列出 `极光浮岛 · 深空暗夜` 与 `极光浮岛 · 晨雾浅色`（带当前 ✓ 标记），分隔线下保留现有 6 款皮肤入口（切换非 Aurora 皮肤时完全恢复现有样式，不写脏 Aurora 专属变量），底部「玻璃不透明度与模糊设置…」直达 `SettingsPage` 的外观分组。

### 4.2 左工作区岛（会话行与指示灯语义）
每个会话行（`.sess-item`）为圆角 13px 卡片，垂直内边距 9px，结构 = `7px 状态光点` + `标题(12.5px/600)` + `次行状态/摘要(11px)` + 可选右侧类型徽标（`PS7` / `SSH` / `5`）。

状态与颜色编码**全应用统一**（同一状态在树、标签、底栏、状态栏里颜色一致）：

| 状态 | 光点颜色与动效 | 行背景 | 文案示例 |
| --- | --- | --- | --- |
| AI 待审批 / 命令失败需处理 | 琥珀 `#FBBF24` 呼吸（1.4s，配 3px 半透明外晕） | 琥珀淡底 `rgba(251,191,36,.10)`；选中时仍用琥珀调激活框 | `等待审批 · 点击处理`（文字色 `--amber-text`） |
| AI 运行中 / 正在输出 | 强调青 `--accent` 呼吸（2.4s） | 透明，hover `--fill-soft` | `正在执行 Bash · 刚刚` |
| 已完成 / 空闲 | 绿 `#34D399` 静态点（完成）或灰 `--text-3`（空闲） | 透明 | `已完成 · 18 分钟前` |
| 终端会话（PTY） | 紫 `--purple` 光点（配 `PS7`/`SSH` 徽标区分本地/远程） | 透明 | `本地 · pnpm build` |

- 选中行：背景 `--active-grad`（从 `--accent` 20% 到 `--accent-2` 16% 的横向渐变）+ 1px `--active-border` 描边，文字转 `--text-1`。
- 筛选胶囊：`全部` / `活跃` / `待审批 N`（琥珀色文字带计数，计数为 0 时数字置灰不闪烁）。
- 右键菜单：由 `onContextMenu` 触发，渲染到 `document.body` 的浮层 Portal（详见 4.12 菜单通用规范）。

### 4.3 胶囊标签轨道（`.tab-track`）
- 外轨道：`padding:4px; border-radius:999px; background:var(--fill-soft); border:1px solid var(--stroke-1); overflow-x:auto`。
- **重要工程约束（沿自现有踩坑经验）**：`.terminal-tab-bar` 或 `.tab-track` 这类**可横向滚动的容器本身禁止加 `backdrop-filter`**。`cartoonAnime1.css` 已有注释说明：`backdrop-filter` 会让滚动元素成为内部 `position:fixed` 右键菜单的包含块，导致菜单被裁剪错位。Aurora 的模糊只加在最外层 `.main-isle` 外壳，标签轨道内部只画半透明底色；所有标签右键菜单 `createPortal` 到 `document.body`。
- 标签胶囊（`.tab-pill`）高度约 30px：
  - 默认：`color: var(--text-2)`，`border: 1px solid transparent`。
  - Hover：`background: var(--fill-soft)`，显示右侧关闭 `×`。
  - 激活：`background: var(--fill-active)`、`border-color: var(--stroke-strong)`、`box-shadow: 0 4px 12px rgba(0,0,0,.12)` + 内顶高光，文字 `--text-1`。
  - 状态点：AI 会话左侧 6px 光点（待审批琥珀发光、运行青蓝）；终端/Git/任务用 12px 线条图标代替光点；变更数角标（如 `5`）用琥珀色等宽数字。

### 4.4 消息流与卡片族

| 组件 | 视觉与结构规格 | 状态与交互 |
| --- | --- | --- |
| 用户消息 | 右对齐，最大宽 76%（手机 88%），圆角 `20px 20px 6px 20px`，背景为 `--accent` 22% → `--accent-2` 26% 渐变薄底 + `--accent` 28% 边，字号 13.5px 行高 1.7 | 悬停显示时间戳与复制/引用操作；点击引用块可定位原文 |
| AI 回复主体 | 左侧 25px 圆角 9px 渐变头像块（`✦` 或引擎图标）+ `引擎名(13px/700)` + 浅灰模型胶囊文字 + 右侧等宽时间；正文直接排在玻璃岛上不套外框 | 流式输出时末尾显示 `▍` 光标；底部工具区切换为「插话」+「停止」 |
| 思考折叠条 | 胶囊形浅底按钮：火花图标 + `已深度思考 12 秒 · 阅读了 N 个相关文件` + 下箭头 | 点击展开圆角 13px 内嵌卡片（`--fill-soft` 背景、12.5px `--text-2` 字），箭头旋转 180° |
| 工具调用卡 | 圆角 16px `--fill-soft` 卡；头部显示总次数与类型摘要胶囊（如 `Read ×2 · Edit ×1`）及耗时；每行：`46px` 等宽工具名紫徽标 + 等宽文件路径 + 右侧结果数/`+54 −12` 统计 + 绿 ✓ | 点击头部折叠/展开行列表；文件路径点击可跳 Diff 或编辑器；失败时徽标转红、行尾显错误摘要 |
| 代码片段卡 | 圆角 16px、`--inset-bg` 内凹背板；顶部细条左侧语言/文件名、右侧复制按钮（`font:11px mono`） | 代码区独立横向滚动，内部不设模糊；复制后按钮文案短暂变为「已复制 ✓」并触发 Toast |
| Todo 任务清单 | 最大宽 580px 圆角 16px 卡：标题行（左「任务清单」右 `已完成 2 / 3`）+ 4px 渐变进度条 + 列表 | 已完成：渐变实心圆白勾 + 删除线 + `--text-3`；当前进行：强调色圆环 + 3px 外发光 + `--text-1` |
| **审批卡（重点）** | 圆角 20px，琥珀渐变浅底 + `1px --amber-line` 描边 + 柔和琥珀外发光（`0 12px 32px rgba(251,191,36,.09)`）。头部：琥珀圆角方图标 + `工具名 · 请求你的许可` + 右侧「等待确认」胶囊；命令放在 `--inset-bg` 圆角代码框（右侧复制键） | **三态**：① pending：显示原因说明 + `允许一次`(渐变实心白字) / `本会话不再询问`(玻璃胶囊) / `拒绝`(柔红胶囊)；② approved：卡转普通玻璃、左边框/图标转绿、标题「已允许执行」并内嵌执行结果终端块；③ rejected：柔红边框与图标、标题「已拒绝」、说明文字。快捷键 `Alt+A` 允许一次；键盘焦点默认落在「允许一次」但需显式回车防误触（Enter 不全局裸绑定） |
| 变更文件卡 | 最大宽 660px 圆角 16px 卡：标题行 `本轮已修改 N 个文件 +A −D` + 右侧 `查看全部变更 →` 柔强调按钮；每行文件路径等宽 + `+add −del` + 52px 红绿比例细条 | 点击文件行直接在中央打开对应文件的 Git Diff 视图并选中该文件 |
| 回到底部浮钮 | 位于输入坞上方 14px 居中悬浮的玻璃胶囊（`↓ 回到底部` / 运行中 `正在输出 · 回到底部`） | 仅当滚动区距底部 > 180px 时出现；用户手动上滚时不强制拉回底部，有新消息只显示该提示钮 |

文案语气规范（遵循全局简体中文约定）：
- 按钮直接写动作结果：「允许一次」「拒绝」「查看全部变更」「提交并推送」，不写「提交一下」「确定吗宝」。
- 错误提示说明**发生了什么 + 怎么修**，不道歉不含糊，例如：「无法恢复标签：后端终端进程已退出。可点击「新建终端」重新打开。」

### 4.5 悬浮输入坞（`.dock`）
- 结构：与对话流同宽（默认最大 820px，随「对话内容最大宽度」设置联动），圆角 `24px`，`--dock-alpha: 0.86`（比主岛更高的不透明度，保证打字时对比度），毛玻璃 `blur(var(--glass-blur))`。
- 聚焦态：边框变为 `color-mix(in srgb, var(--accent) 50%, transparent)`，外发光 `0 0 0 4px color-mix(in srgb, var(--accent) 14%, transparent)`，过渡 180ms。
- 引用与附件区：文件 chip 用 `--accent` 14% 底 + 11px 等宽字（`@terminal_service.rs ×`）；支持图片缩略图（64px 圆角 12px）；未拖拽时输入框内边距收紧。
- 拖拽悬停态：边框变虚线强调色 + 底变浅渐变，提示「松开鼠标以添加文件引用或图片附件」（对应现有 `agent-composer-drop-hint`）。
- 底部工具栏：左 `+`、`📎`、`Plan`（开启后转 `--purple-dim` 紫底胶囊并显示 `✦ Plan 模式`）、权限胶囊（弹出三层权限菜单，文案与 `ChatComposer.tsx` 现有定义完全一致：`每次询问` / `自动编辑` / `完全放行` 及对应 desc）、模型胶囊；右上下文进度环（SVG 18px，`stroke-dasharray` 按百分比计算）+ 圆形发送键（34px，`--grad-btn` 底白箭头）。
- 原有可拖拽调整宽度/高度的手柄：视觉上去掉突兀的灰条，只保留右下/左右边缘 6px 宽的隐形热区（`cursor: ew-resize / ns-resize`），hover 时显示一条细高光亮线提示可拖。

### 4.6 终端与分屏

![终端四宫格](screenshots/preview-terminal-split.png)

- 分屏模式与现有 `splitMode: 'off' | '2x1' | '2x2'` 一一对应，工具胶囊行放：单窗格 / 左右 2 分屏 / 2×2 四宫格，当前项为激活胶囊。
- **分屏格间距 12px**（岛式间隙透出底层极光薄光），每个格子 `.split-cell` 圆角 `16px`，内部终端背板 `--inset-bg`（深空下深 navy、晨雾下也用深 slate `#182034` 保证 ANSI 彩色字符对比度，除非用户开启「终端跟随应用主题」或配置自定义终端配色）。
- 每格顶部有 28px 轻量窗格头（状态点 + `PS 7 · 本地构建` / `SSH · root@10.20.0.15` 等标题 + 关闭格按钮）；**当前聚焦格**有 `--accent` 60% 边框 + 3px 外发光环（聚焦是输入落点的唯一依据，必须明显）。
- 空分屏占位格（`.split-blank`）：`1.5px` 虚线 `--stroke-strong` 圆角卡，中央圆形 `+` 按钮 + 「空分屏格 · 点击放入会话 / 拖入标签或选择正在运行的会话」，点击弹出会话选择浮层或自动放入下一个未展示会话。
- 性能注意：xterm.js canvas/WebGL 画布之上不要再叠 `backdrop-filter` 层；发光边框画在外壳 `.split-cell` 上，终端 canvas 直接放在实色/半透明背板上。

### 4.7 Git 变更与 Diff 视图
- 顶部提交栏：圆角 16px `--fill-soft` 容器，提交说明输入框占主宽 + `AI 生成`（sparkles 图标胶囊，点击根据变更生成 commit message）+ `提交`（渐变主按钮）+ `提交并推送`（次按钮）。
- 主体左右 12px 间隙分栏：左 224px 文件列表（每行暂存 checkbox 用强调色 `accent-color`、文件短名等宽、`+add −del` 彩色数字，选中行用 `--active-grad`），右侧 Diff 代码卡（`--inset-bg` 背板）。
- Diff 行规范：行号列宽 44px 右对齐 `--text-3`；符号列宽 16px；新增行 `--diff-add-bg`（深空 11% 绿透明度）配 `--diff-add-fg`；删除行 `--diff-del-bg` 配 `--diff-del-fg`；`@@` hunk 头用 `--accent` 9% 底 + `--accent` 字重 600。行号分别维护旧行游标与新行游标递增，删除行不占用新行号。
- `AI 审查变更`：点击后在 Diff 顶部展开紫色浅底建议卡（不遮挡代码，可收起），给出具体风险点与修改建议，支持把意见作为回复指令发回当前会话（复用现有 diff review feedback 能力）。

### 4.8 右岛（历史会话 / 文件与变更）
- 顶部胶囊分段控件 `历史会话 | 文件与变更`（替代额外工具按钮，避免多一层标题栏）。
- 历史会话：顶部引擎筛选小胶囊（全部 / Claude / Codex / Antigravity），按「今天 / 昨天 / 更早」分组；卡片 `.h-card` 为圆角 13px `--fill-soft`，标题 12.5px + 元信息（引擎 · 时间 · tokens）。点击恢复到对应会话标签。底部固定一张「上下文窗口」卡片（48px SVG 圆环 + `76.4k / 200k tokens`）。
- 文件与变更：上半部只读文件树（缩进 12px/层，文件图标 12px，变更标记 M 用绿/琥珀等宽字母），下半部「未提交变更」列表，点击直接切到 Diff 标签对应文件。

### 4.9 底部悬浮状态胶囊群与点击行为
每个胶囊高 29px、圆角 `999px`、半透明模糊底 `rgb(var(--surface-rgb) / .55)`（底栏位置不是长文本区，用 14px blur 足够轻）：

| 胶囊 | 点击 / 悬停行为 |
| --- | --- |
| `⎇ feat/pty-reconnect *5` | 点击打开 Git 未提交变更标签；悬停显示当前分支与领先/落后提交数 |
| `D:\terminal-buddy` | 点击复制路径并弹 Toast「已复制路径」；右键菜单提供「在资源管理器中打开」「在此目录打开终端」 |
| 琥珀胶囊 `◐ 2 个会话等待审批` | **仅在有待审批（或失败）会话时以琥珀样式显示**；否则变绿/灰显示「所有审批已处理」。点击跳到第一个待审批会话并 `scrollIntoView` 居中其审批卡 |
| `CPU 12% · 内存 486M` | 点击弹出资源趋势小浮层（230px 宽玻璃菜单卡，显示 CPU/内存进度条、PTY 进程数、缓冲占用），对应现有 `ResourceTrendPopover` |
| `Web :9600` | 点击弹出 Web 管理入口浮层（局域网地址、扫码、打开 Web 管理设置），对应 `WebManageDialog` |
| 配额环 `配额 68%` | 点击打开 `UsageAnalyticsModal`（AI 用量统计中心） |

### 4.10 定时任务工作区（作为工作区标签打开）
与现状一致：从左侧项目树「定时任务」节点或命令面板打开，作为一个标签页（`定时任务`）出现在中央主岛标签轨道中。

- 页头：标题 + 说明文案 + 右侧「筛选」胶囊与「新建定时任务」渐变主按钮。
- KPI 四胶囊卡：已启用任务（`5 / 6`）、当前活动（`2`，带青蓝运行光点）、今日已执行（`18` 与成功率）、最近下次触发（`3 分钟后`）。数字 26px/800，卡片圆角 16px。
- 任务卡双列网格（`gap: 12px`，窄屏转单列）：每张卡包含状态胶囊（运行正常=绿、已启用=蓝、已暂停=灰、上次失败=琥珀）、任务名、`启用开关`、等宽 Cron 胶囊 + 中文人类可读频率（`0 9 * * *` 配 `每天 09:00`）、执行目标、上次执行摘要与下次倒计时、底部「记录」和「立即运行」按钮。
- 「记录」点击在卡内就地展开最近 3 次运行记录（等宽日志样式，成功绿、失败红），不弹窗打断上下文。
- 新建定时任务弹窗：任务名输入 + 频率快捷胶囊（每 5 分钟 / 每小时 / 每天 02:00 / 每周一 09:00，点击同步写入 Cron 输入框，手动改 Cron 也合法）+ 目标会话与命令输入 + 确认创建。

### 4.11 设置中心「岛中岛」与用量中心

![设置中心](screenshots/preview-settings.png)

**设置中心（`settingsDialogOpen`，与现状一致为模态弹窗）**：
- 外层：`width: min(1180px, 95vw)`、`height: min(790px, 88vh)`、圆角 `26px` 的毛玻璃主岛，背景遮罩 `rgba(6,10,24,.38)` + `blur(6px)`。
- 内层「岛中岛」：**外岛负责 `backdrop-filter`，内部两张卡片（左导航岛 248px、右内容岛）只用 `background: var(--fill-soft)` 半透明叠色 + 18px 圆角，绝不叠加第二层 `backdrop-filter`**（避免双层模糊嵌套导致边缘浑浊与 GPU 开销翻倍）。
- 左导航岛：搜索框（按名称实时过滤分组项）+ 分组标题（保留 `SettingsPage.tsx` 真实分组：`常规与偏好`、`终端与连接`、`Agent & LLM`、`扩展与服务` 及各子项名称）+ 选中胶囊行。
- 右内容岛：标题 20px/800 + 描述 12.5px `--text-2` + 若干张 `--r-lg` 分组表单卡（`.sc-card`）。表单行为：
  - 开关用 36×21 胶囊滑块（开启为 `--grad-btn` 渐变、圆球右移 15px），不使用原生 checkbox 大蓝框。
  - 滑块（不透明度、模糊半径）上方显示实时数值标签，拖动时**实时改根变量**立即预览，不需要点保存（沿用现有「所有更改自动保存」约定）。
  - 快捷键录制：点击「修改」后对应键帽变为「请按下快捷键…」并转强调色，捕获下一次组合键写入（`Ctrl + P` 格式带空格显示）。
  - 外观设置包含：深空/晨雾模式切换、4 组极光氛围色卡、不透明度滑块（45–96%）、模糊滑块（0–34px）、背景漂移动画开关、**低负载纯色模式（省电）开关**、经典/统一工作区方案切换卡。
  - 其他分组（行为设置中的「对话内容最大宽度」等）同样真实生效，对应现有 `SettingsPage` 已支持或易于扩展的字段；未在原型中逐个画细的分组（如数据管理、网页认证）在落地时保持其业务逻辑不变、仅套 `.sc-card` 容器与 `.sc-row` 行布局。

**AI 用量中心（`usageCenterOpen` → `UsageAnalyticsModal`）**：
- 尺寸 `min(940px, 94vw) × min(680px, 86vh)` 浮岛模态。
- 顶部 4 KPI 卡；中部左「近 7 日 Token 用量」渐变圆角柱状图（历史日 32% 透明度、今天实色渐变高亮，上方标数值，下方标星期），右侧「按模型分布」水平进度条；底部三张配额余量卡（Claude 周配额、Codex 5 小时窗口、Antigravity 日额度），每张带剩余百分比彩色文字、细进度条与重置倒计时。

### 4.12 全局浮层规范（全部 Portal 到 `document.body`）

所有下拉、右键菜单、对话框、命令面板、Toast 都必须 `createPortal(..., document.body)`，**绝不渲染在带 `backdrop-filter` 或 `transform` 的浮岛 DOM 内部**。

| 浮层 | 尺寸 / 位置 | 视觉与行为 |
| --- | --- | --- |
| 下拉 / 右键菜单 `.pop-menu` | `min-width: 196px`，圆角 16px，`--dock-alpha` 高背板 + `blur(var(--glass-blur))` | 菜单项 12.5px，padding `8px 10px` 圆角 10px；危险项红字 hover 红浅底；分隔线 1px `--stroke-2`；靠近窗口右/下边缘时自动翻转（`x = min(x, innerWidth - w - 10)`，`y` 不足时弹到锚点上方）。打开时外部 mousedown 或 `Esc` 关闭；二级菜单支持键盘方向键 |
| 命令面板 `.cmd-palette` | `width: min(640px, 92vw)`，固定在 `top: 11vh` 居中（不随滚动移动），圆角 `22px` | `Ctrl+K`（mac 为 `Cmd+K`）唤起；顶部输入框 15px（自带焦点时不画内部方框 outline，由外框发光环负责）；列表按组分类（会话与启动 / 视图与导航 / 外观与设置），选中行用 `--active-grad`；底部提示条 `↑↓ 选择 · Enter 执行 · Esc 关闭`。支持键盘上下选择 + Enter 立即执行并关闭面板；无结果显示空态文案「未找到匹配「…」的命令」 |
| 确认对话框 `.dialog-card` | `width: min(420px, 90vw)` 居中，圆角 `20px`，`padding: 22px` | 标题 16px/700 + 正文 13px `--text-2`（明确说明影响范围，如「当前有 5 个终端会话正在运行…」）+ 右对齐「取消」与主/危险按钮。危险操作用 `.btn.danger`（柔红玻璃），确认后执行动作并弹结果 Toast |
| Toast `.toast-stack` | 桌面固定右上角 `top: 20px; right: 20px`（有导览工具条时偏移），最小宽 270px 最大 360px | 圆角 16px 玻璃卡，左侧 24px 圆角色块图标（成功绿 `check-circle`、信息青 `sparkles`、警告琥珀 `alert`），标题 12.5px/700 + 可选正文 12px，右侧关闭 `×`。从右滑入 260ms，默认 4.2s 自动淡出；**最多同屏堆叠 4 条**，超出时最旧的一条提前收起；用 `aria-live="polite"` 播报 |

### 4.13 z-index 梯度表（全应用唯一规范）

| 层级 Token | 数值 | 用途 |
| --- | --- | --- |
| `--z-scene` | `0` | 固定极光背景层（`pointer-events: none`） |
| `--z-isle` | `1` | 所有普通浮岛（顶栏、左岛、主岛、右岛、内嵌悬浮坞） |
| `--z-isle-float` | `20` | 紧凑窗口下展开的左右抽屉浮岛（位于主岛之上、全局浮层之下） |
| `--z-dropdown` | `1200` | Portal 到 body 的下拉菜单、右键菜单、资源趋势 Popover（兼容仓库现有 `z-index` 体系前需核对 `global.css` 是否有更高值，统一收敛） |
| `--z-modal-backdrop` | `2000` | 模态遮罩（设置中心、用量中心、确认框共用同一层或成对递增） |
| `--z-modal` | `2010` | 模态主体与命令面板；嵌套确认框打开时递增 20（如 2030） |
| `--z-toast` | `3000` | Toast 栈（始终在最上层不被模态遮挡） |

---

## 5. 动效、可访问性与键盘流

### 5.1 动效白名单与黑名单
- **允许**：浮层出现 `180ms`（`opacity 0→1` + `translateY(4px)→0` + `scale(.98)→1`）、抽屉 `260ms` 平移、开关圆球 `180ms` 平移、按钮 `scale(.98)` 按压（100ms 回弹）、选中胶囊背景色过渡 `180ms`、状态光点低频呼吸。
- **禁止**：消息气泡逐条 `fade-up` 入场动画（聊天流更新频繁，会造成抖动与眩晕）；标签切换全屏过渡；旋转 loading 以外的持续装饰动画；对 `backdrop-filter` 的 blur 半径做连续补间（触发每帧全屏重模糊，掉帧明显——滑块预览模糊时可实时改，但松手后才持久化）。
- 尊重系统 `prefers-reduced-motion: reduce`：关闭光斑漂移、光点呼吸与所有过渡动画（CSS 媒体查询统一兜底）。

### 5.2 键盘与屏幕阅读器
- 可见焦点：`:focus-visible` 使用 `2px` 强调色外描边（`outline-offset: 2px`），深空与晨雾均清晰；胶囊标签和菜单项必须可用 Tab / 方向键到达。
- 快捷键：
  - `Ctrl+K`：命令面板
  - `Alt+A`：允许当前前台会话的待审批命令（审批卡按钮上显示提示文字）
  - `Ctrl+1..9`：切换对应序号的标签（沿用/接入现有 `initAppHotkeys` 体系，快捷键说明在设置页展示真实注册表值，不写死与后端冲突的键位）
  - `Esc`：按「菜单 → 命令面板 → 模态弹窗」顺序逐层关闭最上层浮层，一次性 Esc 只关一层
- 图标按钮必须有中文 `title` 与 `aria-label`（如 `aria-label="显示 / 隐藏工作区岛"`）；纯装饰光点与背景光斑 `aria-hidden="true"`。

---

## 6. 性能预算、工程防坑与降级

### 6.1 毛玻璃使用纪律（最重要）
1. **同屏开启 `backdrop-filter` 的元素控制在 5 个以内**（标准桌面：顶栏岛、左岛、中央主岛、右岛 = 4 个；悬浮输入坞在视觉上嵌入主岛下沿，可复用主岛背板或作为第 5 个）。打开设置/用量模态时，主岛可暂时保留但内层卡绝不加模糊。
2. **模糊只加在「叶子级外壳容器」**：内部卡片、列表项、聊天气泡、标签轨道、Todo 行等一律只用 `rgba` / `color-mix` 半透明底色叠在父级已经模糊过的背板上。视觉上差异极小，但 GPU 合成层数量从几百个降到 4 个。
3. **Portal 规避定位劫持**：`backdrop-filter`、`filter`、`transform` 都会让元素成为后代 `position: fixed` 元素的包含块。所有菜单/弹窗/Toast 一律 Portal 到 `body`。
4. **滚动容器禁用模糊**：横向滚动标签栏（`.terminal-tab-bar`）与聊天滚动容器（`.chat-scroll`）自身不设 `backdrop-filter`，模糊由它们的祖先 `.main-isle` 承担（祖先不在滚动位移链上）。
5. **WebGL 终端避让**：xterm canvas 区域不加模糊滤镜层；分屏发光画在外壳 border/shadow 上。

### 6.2 背板回退（Backdrop-filter 不可用时）
对不支持或禁用了 `backdrop-filter` 的环境（部分 Linux WebKitGTK 合成器、老旧浏览器），使用 `@supports not (backdrop-filter: blur(1px))`：
- 自动把 `--glass-alpha` 提到 `0.96`、`--dock-alpha` 提到 `0.98`，保证岛仍然是半透微光实色卡而不是透明到看不清字。

### 6.3 低负载纯色模式（`auroraLowPerf`）
用户在外观设置开启或 RDP 环境检测建议开启时：
- 给根节点加 `data-aurora-perf="low"`，CSS 中 `[data-aurora-perf="low"] .isle { backdrop-filter: none !important; background: var(--surface-solid) !important; }`，背景极光光斑 `filter: blur` 也关闭并改为静态径向渐变背景（省去大尺寸 blur 计算）。

---

## 7. 与现有源码的落地映射

### 7.1 皮肤注册与主题链路（精确到文件）

| 改动点 | 文件 | 具体做法 |
| --- | --- | --- |
| 扩展皮肤类型与列表 | `terminal-buddy/src/utils/settings.ts` | `ThemeSkin` 与 `DecorativeThemeSkin` 增加 `'aurora' \| 'aurora-light'`；加入 `DECORATIVE_THEME_SKINS`；`applyTheme()` 第 479 行 dark 分支判断加 `skin === 'aurora'`；`getAppOpacity` 等自动走 `DecorativeThemeSkin` 分支；`skinPalette`（行 496 附近给终端配默认色的映射）为两款 Aurora 各加一组合适的终端底色/字色（深空 `#0B1122`/`#D6E2F7`，晨雾终端若跟随主题用 `#F6F8FD`/`#1E293B`） |
| 新增样式文件并引入 | 新建 `terminal-buddy/src/styles/auroraSkin.css`；修改 `terminal-buddy/src/main.tsx` | 在 `import './styles/cartoonAnime1.css';` 后加 `import './styles/auroraSkin.css';`。只写 `[data-skin="aurora"], [data-skin="aurora-light"]` 作用域选择器，不污染其他皮肤 |
| 顶栏皮肤选择器 | `terminal-buddy/src/components/shell/TitleBar.tsx` | 现有皮肤数组（第 92 行附近：`dark`、`light`、`cartoon`、`starry`、`cyber`、`sakura`）加入两项 `{ id: 'aurora', label: '极光浮岛 · 深空', icon: Sparkles }` 与 `{ id: 'aurora-light', label: '极光浮岛 · 晨雾', icon: Sun }`；透明度滑块自动生效（因为属于 `DecorativeThemeSkin`） |
| 外观设置页 | `terminal-buddy/src/components/settings/AppearanceSettings.tsx` | 在工作区界面方案与「皮肤设置」开关附近增加 Aurora 专属区块：4 组 `auroraHue` 色卡（写入 `AppSettings.auroraHue` 并在根节点设置 `data-aurora-hue`）与「低负载纯色模式」开关 `auroraLowPerf`；非 Aurora 皮肤激活时该区可折叠或隐藏 |
| 令牌覆盖 | `auroraSkin.css` | 在 `[data-skin="aurora"]`（深空）与 `[data-skin="aurora-light"]`（晨雾）下按本文 2.2 节覆盖 `global.css` 中的 `--bg-primary`、`--bg-secondary`、`--bg-tertiary`、`--bg-elevated`、`--text-primary`、`--text-secondary`、`--text-tertiary`、`--accent`、`--accent-hover`、`--accent-contrast`、`--border`、`--border-subtle`、`--list-active-bg` 等全局变量（见 `src/styles/global.css` 第 12–89 行定义），让存量按钮/输入框/卡片先自动换色 |

### 7.2 布局与组件类名映射（在 `auroraSkin.css` 中仅当 `data-skin` 为 Aurora 时生效）

| Aurora 设计模块 | 现有 React 组件与关键类名 | Aurora 覆盖规则要点 |
| --- | --- | --- |
| 顶栏胶囊岛 | `components/shell/TitleBar.tsx`（`.titlebar`） | `margin: 10px 12px 0; height: 52px; border-radius: var(--r-topbar); background: rgb(var(--surface-rgb) / var(--glass-alpha)); backdrop-filter: blur(var(--glass-blur)) saturate(155%); border: 1px solid var(--stroke-1);` 原 `.titlebar` 下边框线取消；窗口按钮改圆形 hover |
| 外圈群岛网格 | `App.tsx`（`.app-container`、`.main-content`）与 `UnifiedWorkspaceNav`（`.unified-workspace-nav` 容器） | `.app-container` 背景用 `--skin-canvas`（固定极光多层 radial-gradient 背景，`background-attachment` 用 fixed 伪元素绘制），`.main-content` 设 `gap: 12px; padding: 10px 12px 6px; background: transparent;`；左导航岛 `.unified-workspace-nav` 设 `border-radius: 22px; border: 1px solid var(--stroke-1)`，自带玻璃背板；`.nav-panel-slot` 外边距归零由 gap 控制 |
| 会话树行与指示灯 | `UnifiedWorkspaceNav.tsx` / `UnifiedWorkspaceNav.css` | 会话叶子行圆角改 `13px`、padding `8px 10px`，选中态 `background: var(--active-grad); border-color: var(--active-border)`；现有指示灯 class 接入 `.ind.run/.ind.att/.ind.done` 光晕与 `breathe` 动画；筛选 tab 改胶囊 `.pill-chip` |
| 中央主工作岛 | `components/terminal/TerminalPanel.tsx`（`.terminal-panel`、`.terminal-content`） | `.terminal-panel` 作为中央主岛外壳：`margin: 0; border-radius: 22px; background: rgb(var(--surface-rgb) / var(--glass-alpha)); backdrop-filter: blur(...); border: 1px solid var(--stroke-1); overflow: hidden`（内部 `.terminal-content` 与消息背景透明以透出玻璃，消息内部卡用自己的 `--fill-soft`） |
| 胶囊标签轨道 | `components/terminal/TerminalTabBar.tsx`（`.terminal-tab-bar`、`.terminal-tab`）与 Agent 标签样式 | `.terminal-tab-bar` 背景透明、`backdrop-filter: none`、外边距 `10px 14px 6px`、圆角 `999px`、`padding: 4px`、`background: var(--fill-soft)`；`.terminal-tab` 改 `border-radius: 999px`、激活态 `--fill-active` + 细描边，去掉传统底部 2px 方角线条 |
| 快捷运行栏 | `components/workspace/WorkspaceRunBar.tsx`（`.workspace-run-bar`） | 作为中央岛内嵌横条，背景透明、下方只留 `1px var(--stroke-2)` 细分隔线；左侧项目路径面包屑 + 右侧 `.qrun` 胶囊下拉与运行键 |
| 对话流与卡片 | `components/agent-chat/AgentChat.css`、`AgentChat-messages.css`、`AgentChat-composer.css` | AI 外层消息容器去边框/去背景（或仅 `--fill-soft` 内层卡）；`.approval-card`（`ApprovalCard.tsx`）套审批三态 `.ap-card` 琥珀玻璃与 `.ok`/`.rej` 态；`TodoCard`、变更文件卡（`SessionChangedFilesCard.tsx`）套圆角 16px `--fill-soft`；`.file-link` / Markdown 链接色用 `var(--accent)` |
| 悬浮输入坞 | `components/agent-chat/ChatComposer.tsx`（`.agent-composer-card`） | `.agent-composer-card` 圆角 `24px`、`max-width` 跟随对话宽度、`background: rgb(var(--surface-rgb) / var(--dock-alpha))`、聚焦加 `box-shadow: 0 0 0 4px ...` 发光环；底部 `.agent-composer-toolbar` 按钮全部改胶囊 `.d-pill`；隐藏突兀拖拽手柄改为热区高亮 |
| 终端分屏 | `TerminalPanel.tsx`（`.split-grid`、`.split-cell`、`.split-blank`） | `.split-grid` 设 `gap: 12px; padding: 4px 12px 12px`；`.split-cell` 圆角 `16px`、`overflow: hidden`、`background: var(--inset-bg)`，聚焦格加 `.focused` 发光边；`.split-blank` 改虚线圆角占位卡 |
| 右侧上下文岛 | `HistoryPanel`（`dockSide="right"`）与文件/变更面板 | 右侧面板改浮动玻璃岛 `border-radius: 22px; margin: 0 12px 0 0; border: 1px solid var(--stroke-1)`；内部历史项套 `.h-card` 圆角卡片 |
| 底部状态胶囊群 | `components/shell/AppStatusBar.tsx`（`.app-statusbar` 及 `.app-statusbar-item`） | 容器背景设 `transparent`、`border-top: none`、`padding: 0 2px`、`height: 32px`、左右分组 `display: flex; gap: 7px`；`.app-statusbar-item` 各自独立胶囊化（`height: 29px; border-radius: 999px; background: rgb(var(--surface-rgb)/.55); border: 1px solid var(--stroke-1)`），待审批项保留琥珀胶囊底。所有 Popover 保持现有 Portal/定位逻辑不变 |
| 设置 / 用量 / 定时任务 / Git | `SettingsPage.tsx`（`.settings-*`）、`UsageAnalyticsModal.tsx`、`ScheduledTasksPage.tsx`、Git 相关页 | 设置弹窗外层 `.settings-modal` 套 26px 主岛玻璃，内层左导航与右内容卡用 `--fill-soft`（不加二次模糊），保留现有搜索过滤与分组渲染逻辑；定时任务 KPI 与任务卡改 `--r-lg` 玻璃内卡；Git Diff 行色映射到 `--diff-add-bg`/`--diff-add-fg` 等令牌 |

### 7.3 设置项存储合规
- 新增的 `auroraHue`、`auroraLowPerf` 放入现有 `AppSettings`（`settings.ts` 的 `AppSettings` 接口与 `DEFAULT_SETTINGS`），通过 `readClientData` / `writeClientData` 持久化（与现行设置一致），**严禁新增 localStorage 键**（遵循 AGENTS.md 规则）。

---

## 8. 分阶段落地计划与验证

| 阶段 | 目标范围 | 交付内容 |
| --- | --- | --- |
| **P0 · 令牌与双皮肤骨架** | 能完整切换皮肤且不破坏现有 6 款皮肤 | `settings.ts` 两个皮肤 ID 与 `auroraHue`/`auroraLowPerf` 字段；`TitleBar` 皮肤项；新建 `auroraSkin.css` 令牌层与外层玻璃背板（先复用现有布局尺寸，仅加圆角、透明与背景极光）；`@supports not (backdrop-filter)` 回退 |
| **P1 · 群岛几何与导航外壳** | 顶栏岛、左工作区岛、中央主岛、右岛、胶囊标签轨道、底部状态胶囊群成形 | `App.tsx` / `.main-content` 间距骨架、`.terminal-panel` 主岛化、`TerminalTabBar` 胶囊轨道、`AppStatusBar` 胶囊群（保持其 Popover 逻辑不变）、经典 `classic` 布局兼容规则 |
| **P2 · 对话卡片与输入坞深化** | AI 对话核心体验完全贴合规范 | 审批卡三态与琥珀视觉、Todo/变更/工具卡玻璃内层、代码块内凹卡、`.agent-composer-card` 悬浮坞与 Plan/权限/模型胶囊菜单、上下文发光环、分屏格 12px 间隙与空槽占位、Git Diff 令牌 |
| **P3 · 设置/用量/定时任务 + 窄屏手机坞 + 打磨** | 全页面一致、移动浏览器与低负载可用 | 设置中心「岛中岛」样式、用量中心图表卡、定时任务 KPI/任务卡、设置页 Aurora 专属控件；`≤1180px` 抽屉与 `≤760px` 手机底部四 Tab 坞；`auroraLowPerf` 省电模式；对比度与 `prefers-reduced-motion` 核查 |

### 本地验证清单（落地改码时执行；不要把部署脚本当验证）
- `terminal-buddy/` 下：
  - `npx tsc --noEmit`（TS strict、`noUnusedLocals`、`noUnusedParameters`）
  - 按涉及模块运行对应的 `node scripts/test-*.mjs`（尤其主题/设置持久化、会话树、布局与快捷键相关脚本）
  - `python scripts/check-invoke-coverage.py`（若新增或改动了 Tauri `invoke()`；纯前端皮肤样式不涉及命令增删时可说明无需变动）
  - `npm run dev:web:demo` 或 `npm run dev` + `node scripts/smoke-web-server.mjs` 验证网页形态（深浅切换、手机视口模拟、Ctrl+K、右键菜单不被裁剪）
- 视觉回归要点：逐一切换全部 8 个皮肤（原 6 个 + 新增 2 个）确认无样式串扰；`workspaceLayoutMode` 为 `unified` 与 `classic` 各截一次图；终端分屏 `2x1`/`2x2` 在开关右岛后 xterm 尺寸正常 resize（调用现有 `notifyTerminalPanelResize` 时机检查）。

---

## 9. 原型使用指南与直达链接参数

直接双击 `index.html` 打开。顶部黑色条是「设计评审导览」（不是产品 UI），按 `H` 或点「全屏看效果 H」隐藏，`Esc` 可恢复。

支持的 URL 查询参数（方便直接定位某个设计场景评审）：

| 参数 | 可选值 | 示例与效果 |
| --- | --- | --- |
| `tour` | `0` | `index.html?tour=0` 直接以无导览条纯净模式打开 |
| `mode` | `night` / `mist` | `?tour=0&mode=mist` 晨雾浅色主工作台 |
| `hue` | `aurora` / `sunset` / `emerald` / `glacier` | `?mode=mist&hue=sunset` 晨雾浅色 + 日落霞光氛围 |
| `view` | `chat`（默认）/ `term` / `diff` / `tasks` / `settings` / `usage` / `palette` | `?view=settings`、`?view=usage`、`?view=palette` 直达对应页面或浮层 |
| `split` | `off` / `2x1` / `2x2`（配合 `view=term`） | `?view=term&split=2x2` 四宫格与空分屏占位 |
| `sec` | 设置分组 id（如 `appearance`、`hotkeys`、`agent-cli`） | `?view=settings&sec=agent-cli` 设置中心直达 Agent 管理 |
| `size` | `desk` / `compact` / `phone` | `?size=phone` 390 手机形态；可叠加 `mtab=chat/work/term/mine` 指定手机底部 Tab |
| `embed` | `1` | 等价 `tour=0`，供嵌入 iframe 预览时隐藏导览条 |

原型内已验证可交互的功能：
- AI 对话：审批允许/本会话允许/拒绝三态联动底部审批胶囊、标签光点与左树计数；发送消息后流式打字机输出 + 插话/停止切换；思考折叠、工具组折叠、复制代码、点击文件跳 Diff。
- 终端：单窗格输入命令回车（支持 `git log`、`git status`、`cargo test`、`ls` 等模拟输出）；左右 2 分屏 / 2×2 四宫格切换、聚焦格光环、空分屏格点击填入 Docker 会话；顶栏快捷命令 `运行`。
- Git Diff：文件切换、暂存勾选、AI 生成提交说明、提交/推送 Toast、AI 审查意见展开。
- 设置中心：搜索过滤设置项、深空/晨雾切换、4 组极光色实时切换、不透明度与模糊滑块实时生效、低负载纯色开关、快捷键录制、模型供应商测试连接、对话宽度调整。
- 全局：`Ctrl+K` 命令面板（键盘 ↑↓ 与 Enter 执行真实命令）、右键会话/标签弹出玻璃菜单、点击右上角关闭窗口弹出现有「确认退出」确认框（不会真关闭浏览器标签）、Toast 栈与「浮层组件演示」。

---

## 10. 真实代码落地记录（分支 `feat/aurora-skin`）

原型之后，极光浮岛已作为皮肤接入 `terminal-buddy/src/` 真实 React 应用。本节记录实际落点与有意的实现差异，供后续维护核对。

### 接入文件与根节点属性契约
| 文件 | 落地内容 |
| --- | --- |
| `src/utils/settings.ts` | `ThemeSkin` / `DecorativeThemeSkin` 新增 `'aurora'`（深空，`data-theme="dark"`）与 `'aurora-light'`（晨雾，`data-theme="light"`）；`AppSettings` 新增 `auroraHue`（`'aurora' \| 'sunset' \| 'emerald' \| 'glacier'`）与 `auroraLowPerf`（boolean），默认 `appOpacityBySkin` 分别为 64 / 78；`applyAuroraSkinAttributes()` 在 `<html>` 写入 `data-aurora-hue`，低负载时写 `data-aurora-perf="low"`（否则移除）。 |
| `src/styles/auroraSkin.css` | 全部皮肤规则以 `:is([data-skin="aurora"], [data-skin="aurora-light"])` / 单皮肤属性选择器限定，不污染原 6 款皮肤；在 `main.tsx` 中于 `cartoonAnime1.css` 之后导入。 |
| `src/components/shell/TitleBar.tsx` / `.css` | 皮肤弹窗 8 项（深空极光与晨雾极光排在深色、浅色之后），自带各皮肤不透明度滑块与专属缩略图预览，键盘上下按 2 列步进。 |
| `src/components/settings/AppearanceSettings.tsx` | 新增「极光浮岛外观」卡片：4 组色卡（`auroraHue`）、未启用时的一键启用按钮、低负载纯色开关（`auroraLowPerf`）。持久化统一走 `saveAppSettings` → `writeClientData('settings', ...)`，未新增 `localStorage` 键。 |
| `src/utils/terminalTheme.ts` | 新增 `AURORA_DARK_COLORS`（`#131C30` 底）与 `AURORA_LIGHT_COLORS`（继承 GitHub Light 高对比表并 `lightOptimized: true`），并在 `DECORATIVE_THEME_BACKGROUND_RGB` 注册对应背景色。 |

### 与原型有意的实现差异及原因
1. **玻璃模糊放在浮岛 `::before` 伪元素上**：`TerminalTabBar`、`HistoryPanel` 等右键菜单未用 `createPortal`（内联 `position: fixed`）。若直接在容器上加 `backdrop-filter`，会成为这些菜单的定位包含块并被 `overflow: hidden` 裁剪。因此外岛容器本身 `background: transparent !important` 且无 `backdrop-filter`，毛玻璃底色与 `blur(26px) saturate(1.55)` 放在 `::before`（`z-index: -1`）；`data-aurora-perf="low"` 与 `@supports not (backdrop-filter)` 兜底时伪元素直接切换为不透明的 `--aur-surface-solid`。
2. **终端画布使用不透明实色底，不随浮岛透明度变透明**：装饰皮肤的 `withAppOpacity` 会把终端背景包成 `rgba(...)`，进而让 xterm 画布透明、按「黑底」计算 `minimumContrastRatio`，导致浅黄/浅蓝 truecolor 在白底发虚。Aurora 在 `resolveTerminalColors()` 中跳过后景透明度包装，始终返回实色 hex（深空 `#131C30`、晨雾 `#FFFFFF`），终端文字对比度在会话中途切换皮肤时也能实时正确重算。
3. **窄屏/手机浏览器采用悬浮抽屉侧栏，而非改造真实底部四 Tab DOM**：原型里的手机四 Tab 坞是交互演示导航；真实应用已有成熟的顶栏「隐藏/显示工作区」开关与页面路由。为避免侵入真实路由和组件状态，在 `≤760px` 下将 `.uwn-sidebar` 改为 `position: absolute` 的 300px 悬浮玻璃抽屉（盖在全宽 `.terminal-panel` 上而非把终端挤压成窄条），配合原有开关按钮收起/展开。`≤1180px` 同步收紧群岛间距与底栏次要胶囊。
4. **内嵌 Git Diff 的 Monaco 保留 `vs-dark`**：仓库 `GitHistoryDiffPreview` / `GitChangesPage` / `TextEditor` 的 Monaco 主题均为全局硬编码 `theme="vs-dark"`（内置 `light` 皮肤亦然）。Aurora 不强行覆盖 Monaco 内部语法色，而是在晨雾/深空中将其外框（`.git-history-diff` / `.git-history-diff-editor`）做成带圆角与间距的「深色代码岛」嵌入玻璃卡中。
5. **浮层统一不透明 `--bg-elevated`**：除 `.context-menu` 外，额外覆盖自身使用 `--bg-primary` / `--bg-secondary` 的 `.git-popover`、`.git-history-context-menu`、`.new-terminal-project-menu`、`.agent-slash-menu`、`.resource-trend-tooltip`，防止 portal 到 `body` 后透出底层终端/对话文字；Aurora 下 Git 状态栏浮层宽度设为 256px 避免「变更与提交」按钮折行。
