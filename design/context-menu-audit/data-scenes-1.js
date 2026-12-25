/* 场景 1-6：终端画布、横向标签、会话节点、原生 AI 会话、项目分组、侧栏空白 */
(function () {
  const C = window.CM_CORE;
  const { L, sep, item, tRenamed, tGrouped, tFixed, tNew, modelBefore, agyBefore, modelSubItems, agySubItems } = C;

  window.CM_SCENES = window.CM_SCENES || [];
  const S = window.CM_SCENES;

  // 1. 终端画布
  S.push({
    id: 'term-canvas', module: 'shell', title: '终端画布右键菜单',
    trigger: '终端区域右键：桌面端「有选区」或「未开启右键直接粘贴」时弹出；开启右键粘贴且无选区时直接粘贴不弹菜单；网页端走浏览器原生菜单。',
    source: 'TerminalOverlays.tsx:88-116 · terminalInputHandlers.ts:254-294 · TerminalInstance.css:53-88',
    skin: 'term', skinLabel: '.terminal-context-menu（独立容器）',
    issues: [
      '容器独立为 .terminal-context-menu，极光皮肤(14px)与仪器皮肤(6px)对 .context-menu 的圆角覆盖全部失效。',
      'TerminalInstance.css:67 裸写 .context-menu-item { padding:6px 16px }，污染其他所有右键菜单的左右内边距（与第 80 行注释自相矛盾）。',
      '无图标、无快捷键、无分隔线；「粘贴图片…」的含义藏在 title 里（剪贴板图片转为 @路径 引用）。',
      '只读终端下「粘贴图片…」置灰了，「粘贴」却没置灰——点击后只关菜单不执行（TerminalInstance.tsx:795）。',
    ],
    fixes: [
      '并入统一菜单容器（吃皮肤圆角），去掉全局泄漏样式。',
      '补齐图标与右侧快捷键列（Ctrl+C / Ctrl+V）；「粘贴图片…」改更自解释的名称（保留 title 详细说明）。',
      '只读态下「粘贴」「粘贴图片为路径…」统一禁用，不再静默失败。',
      '补充终端高频的「全选」（xterm selectAll 原生支持），标为建议新增项，可在顶部开关隐藏。',
    ],
    variants: [
      {
        label: '桌面 · 有选区',
        before: [
          item('复制'),
          item('粘贴'),
          item('粘贴图片…'),
        ],
        after: [
          item('复制', 'copy', { hint: 'Ctrl+C' }),
          item('粘贴', 'clipboard', { hint: 'Ctrl+V' }),
          item('粘贴图片为路径…', 'file', Object.assign({ title: '剪贴板图片转为 @路径 引用（Claude Code）' }, tRenamed('文案明确'))),
          sep(),
          item('全选', 'selectAll', Object.assign({ hint: 'Ctrl+Shift+A' }, tNew())),
        ],
      },
      {
        label: '桌面 · 只读模式',
        before: [
          item('复制', null, { disabled: true }),
          item('粘贴'),
          item('粘贴图片…', null, { disabled: true }),
        ],
        after: [
          item('复制', 'copy', { hint: 'Ctrl+C' }),
          item('粘贴', 'clipboard', Object.assign({ hint: 'Ctrl+V', disabled: true }, tFixed('补禁用'))),
          item('粘贴图片为路径…', 'file', { disabled: true }),
          sep(),
          item('全选', 'selectAll', Object.assign({ hint: 'Ctrl+Shift+A' }, tNew())),
        ],
        extraAfterNote: '只读下复制仍可点（右端会话无本地输出选区时的兜底处理）。',
      },
      {
        label: '桌面 · 无选区',
        before: [
          item('复制', null, { disabled: true }),
          item('粘贴'),
          item('粘贴图片…'),
        ],
        after: [
          item('复制', 'copy', { hint: 'Ctrl+C', disabled: true }),
          item('粘贴', 'clipboard', { hint: 'Ctrl+V' }),
          item('粘贴图片为路径…', 'file'),
          sep(),
          item('全选', 'selectAll', Object.assign({ hint: 'Ctrl+Shift+A' }, tNew())),
        ],
      },
    ],
  });

  // 2. 横向标签栏普通标签
  S.push({
    id: 'term-tabs', module: 'shell', title: '横向标签栏 · 普通终端 / 编辑器标签',
    trigger: '顶部横向标签栏终端或编辑器标签右键。注：同栏的「定时任务 / 未提交变更 / Git 历史 / 会话回放 / 终端接力」标签均无 onContextMenu，右键无任何反应。',
    source: 'TerminalTabBar.tsx:75-78, 460-517 · TerminalTabBar.tsx:322-326, 454-459',
    skin: '', skinLabel: '.context-menu（无视口修正）',
    issues: [
      '「切换为纵向会话标签」是全局视图偏好，插在「重命名」和「批量关闭」之间，导致「关闭」与「关闭左侧/其他」被分隔线强行拆开。',
      '「关闭」标红放在底部，但上面刚有一条分隔线把视图切换和关闭隔开，视觉重心反而落在视图切换上。',
      '靠近窗口右侧右键时菜单直接溢出（未调用 fitContextMenuToViewport）。',
      '特殊标签（回放、定时任务、Git）右键完全不弹菜单。',
    ],
    fixes: [
      '重排为标准三段：重命名 → 关闭组（关闭左侧/右侧/其他/关闭，全部普通色）→ 视图组（切换布局置底）。',
      '把侧栏空白右键里的「关闭所有选项卡」迁入此处并改名为「关闭全部标签…」，手滑误触风险远离侧栏空白处（联动第 6 张卡片）。',
      '纳入统一菜单自动做视口钳制；建议后续给 Git/回放等特殊标签也挂统一的「标签管理菜单」（重命名视类型、关闭、关闭其他）。',
    ],
    variants: [
      {
        label: '中间位置的标签',
        before: [
          item('重命名'),
          item('关闭左侧'),
          item('关闭右侧'),
          item('关闭其他'),
          item('切换为纵向会话标签'),
          sep(),
          item('关闭', null, { danger: true }),
        ],
        after: [
          item('重命名', 'pencil'),
          sep(),
          item('关闭左侧', 'chevronsLeft'),
          item('关闭右侧', 'chevronsRight'),
          item('关闭其他', 'xCircle', tFixed('去红统一')),
          item('关闭全部标签…', 'xCircle', Object.assign({ danger: true }, tGrouped('自空白迁入'), tFixed('集中管理'))),
          item('关闭', 'x', Object.assign({}, tFixed('去红'))),
          sep(),
          item('切换为纵向会话标签', 'panelLeft', tRenamed('归入视图组')),
        ],
      },
      {
        label: '首个标签（禁用态演示）',
        before: [
          item('重命名'),
          item('关闭左侧', null, { disabled: true }),
          item('关闭右侧'),
          item('关闭其他'),
          item('切换为纵向会话标签'),
          sep(),
          item('关闭', null, { danger: true }),
        ],
        after: [
          item('重命名', 'pencil'),
          sep(),
          item('关闭左侧', 'chevronsLeft', { disabled: true }),
          item('关闭右侧', 'chevronsRight'),
          item('关闭其他', 'xCircle'),
          item('关闭全部标签…', 'xCircle', Object.assign({ danger: true }, tGrouped('自空白迁入'))),
          item('关闭', 'x'),
          sep(),
          item('切换为纵向会话标签', 'panelLeft'),
        ],
      },
    ],
  });

  // 3. TabContextMenu
  S.push({
    id: 'tab-session', module: 'shell', title: '会话树 / 工作区 / 任务页 · 终端与编辑器会话',
    trigger: '复用 TabContextMenu 的 4 个宿主：纵向会话侧栏 TabNav、项目与命令 UnifiedWorkspaceNav、项目与任务 ProjectTasksView、横向标签旁的编辑器节点。',
    source: 'TabContextMenu.tsx:257-358 · TabNav.tsx:799-833 · UnifiedWorkspaceNav.tsx:1097-1125 · ProjectTasksView.tsx:827-872',
    skin: '', skinLabel: '.context-menu（跨宿主参数不一致）',
    issues: [
      '【高危】「关闭」红字排第一，「关闭其它」排其后且无分隔线；同一项在 TabNav 只关其他编辑器，在 UnifiedWorkspaceNav 却关闭全部非当前会话（含运行中的终端）。',
      '编辑器节点右键只剩 3 项：重命名 / 关闭(红) / 关闭其它，没有「复制文件路径」「在资源管理器中显示」。',
      '「切换模型恢复」区块把默认供应商模型全部平铺，前后各有一条分隔线（模型区自带前导 + 调用方再补一条尾部）。',
      '「复制配置名 / 打开目录 / 复制启动路径」无图标平铺；打开目录与复制路径前无分隔线。',
      'bash/sh/zsh 会话不会显示「打开目录 / 复制启动路径」，尽管判断启动路径的 isProjectSession 包含它们（TabContextMenu.tsx:325 vs 73）。',
    ],
    fixes: [
      '统一修复 onCloseOthers：无论在哪个宿主，「关闭其他」都只针对同类会话（编辑器只关其他编辑器），文案改「关闭其他编辑器」。',
      '「关闭」改普通色并放在所有关闭项最后，与删除彻底解绑红色。',
      '模型切换整块收进「切换模型恢复 ›」单个子菜单（内部仍保留当前模型打勾与供应商分组）。',
      '「接管到原生会话」与原生会话菜单的「接管到终端」形成对仗词；路径复制收进「复制 ›」（配置名 / 启动路径）；补齐各宿主置顶回调；修正非 Windows 本地 shell 路径条件。',
    ],
    variants: [
      {
        label: 'Claude 终端会话（本地有路径）',
        before: [
          item('重命名'),
          item('在原生会话中接管'),
          item('以此配置新建终端'),
          ...modelBefore('切换模型恢复', { currentSummary: true, withCurrent: true, models: [
            { id: 'claude-sonnet-4-5', effort: 'high' },
            { id: 'claude-opus-4-6', effort: 'max' },
          ] }),
          sep(),
          item('复制配置名'),
          item('打开目录'),
          item('复制启动路径'),
          item('关闭', null, { danger: true }),
        ],
        after: [
          item('重命名', 'pencil'),
          item('接管到原生会话', 'swap', tRenamed('对仗命名')),
          item('以此配置新建终端', 'terminalPlus'),
          sep(),
          item('切换模型恢复', 'cpu', Object.assign({ sub: modelSubItems() }, tGrouped('平铺→子菜单'))),
          sep(),
          item('置顶', 'pin', Object.assign({}, tFixed('补全宿主回调'))),
          item('在资源管理器中显示', 'folderOpen', tRenamed('统一词表')),
          item('复制', 'copy', Object.assign({
            sub: [item('配置名', 'copy'), item('启动路径', 'copy')],
          }, tGrouped('复制项收纳'))),
          sep(),
          item('关闭', 'x'),
        ],
      },
      {
        label: '编辑器会话（「关闭其它」陷阱）',
        before: [
          item('重命名'),
          item('关闭', null, { danger: true }),
          item('关闭其它'),
        ],
        after: [
          item('重命名', 'pencil'),
          item('在资源管理器中显示', 'folderOpen', tNew()),
          item('复制文件路径', 'copy', tNew()),
          sep(),
          item('关闭其他编辑器', 'xCircle', tFixed('修复误关终端')),
          item('关闭', 'x'),
        ],
        extraAfterNote: 'before 是 TabNav / UnifiedWorkspaceNav / ProjectTasksView 共同的原始渲染（只此 3 项）；after 中「关闭其他编辑器」在所有宿主统一只关其他编辑器。',
      },
    ],
  });

  // 4. 原生 AI 会话菜单
  S.push({
    id: 'tab-agent', module: 'shell', title: '原生 AI 会话标签 / 会话树节点',
    trigger: '横向标签栏原生会话标签、TabNav 会话树 Agent 叶子、UnifiedWorkspaceNav 会话行、ProjectTasksView Agent 叶子（4 处复用同一组件，但置顶回调仅 1 处传入）。',
    source: 'AgentTabContextMenu.tsx:71-124 · TerminalTabBar.tsx:518-529 · TabNav.tsx:834-845',
    skin: '', skinLabel: '.context-menu（无 Portal 外定位修正）',
    issues: [
      '「关闭标签 / 先导出再删除 / 删除会话」挤在同一组且只有一条分隔线在上方：危险操作夹在普通项里。',
      '「先导出再删除」会真实删除后端会话却没加 danger 红字；它与「删除会话」都点击即删、无确认弹窗。',
      '组件自身不调用 fitContextMenuToViewport，也不拦截菜单内右键冒泡（只给 overlay 处理了右键关闭）。',
      '「置顶」只存在于 ProjectTasksView 调用处；「在 CLI 终端中继续此会话」与终端侧的「在原生会话中接管」措辞不对仗。',
    ],
    fixes: [
      '删除类只保留一个沉底红字入口「删除会话…」并强制弹确认框；把「先导出再删除」做成确认框内的默认勾选「删除前导出 Markdown 备份」。',
      '「置顶」由组件内部读取 store 或四个宿主统一传回调，保证所有入口一致。',
      '命名对仗：「接管到终端」（tooltip 写全「在 CLI 终端中继续此会话」）；「导出为 Markdown…」将扩展名放右侧弱提示；组件内置视口修正。',
    ],
    variants: [
      {
        label: '常规会话',
        before: [
          { head: 'DeepSeek（Claude Code）', rawHead: true },
          item('打开会话'),
          item('在 CLI 终端中继续此会话'),
          { label: '以此配置新建终端', notePill: '基础命令' },
          item('复制项目路径'),
          item('导出为 Markdown (.md)'),
          sep(),
          item('关闭标签'),
          item('先导出再删除'),
          item('删除会话', null, { danger: true }),
        ],
        after: [
          { head: 'Claude Code · DeepSeek', cleanHead: true },
          item('打开会话', 'messageSquare'),
          item('接管到终端', 'terminal', Object.assign({ title: '在 CLI 终端中继续此会话（无损接管）' }, tRenamed('对仗命名'))),
          { label: '以此配置新建终端', icon: 'terminalPlus', badge: '基础命令' },
          sep(),
          item('置顶', 'pin', tFixed('全入口补齐')),
          item('复制项目路径', 'copy'),
          item('导出为 Markdown…', 'download', Object.assign({ hint: '.md' }, tRenamed('后缀入 hint'))),
          sep(),
          item('关闭标签', 'x'),
          sep(),
          item('删除会话…', 'trash', Object.assign({ danger: true }, tFixed('确认+合并导出'))),
        ],
        extraAfterNote: '点击「删除会话…」弹出 ConfirmDialog：正文附复选框「删除前导出为 Markdown 备份」（原「先导出再删除」的功能完整保留）。',
      },
    ],
  });

  // 5. 项目右键菜单
  S.push({
    id: 'project-group', module: 'shell', title: '项目 / 配置分组右键菜单',
    trigger: '项目与命令分组头、TabNav 会话树分组头（「文本编辑」分组除外——它被特判不弹任何菜单）、ConfigNav 分组/项目头。',
    source: 'ProjectContextMenu.tsx:85-156 · ProjectLaunchMenuItems.tsx:55-89 · TabNav.tsx:781-784',
    skin: '', skinLabel: '.context-menu（严重超高 + 三级嵌套）',
    issues: [
      '典型已登记项目菜单把「命令行 + Claude 模型平铺 + Codex 模型平铺 + Antigravity 账号平铺 + 项目配置平铺」全部堆在一级，示例自然高度即达 ~790px，真实多模型/多配置场景轻松破千像素，必须滚动才能摸到底部。',
      '「置顶」插在「命令行」后面（afterCommandLine），且仅实验模式传入，导致菜单位置漂移、多数宿主看不到。',
      '「打开目录 / 复制启动路径」与「添加配置 / 编辑项目」直接连排无分组；未登记旧分组没有启动区，「编辑项目」文案却依然叫「编辑项目」。',
      '「删除项目」在有配置时直接消失（而非禁用说明原因），分组内配置一多一少菜单底部就会跳动；Antigravity 的 planTier/默认标签因缺 CSS 类样式挤成裸文本。',
    ],
    fixes: [
      '保留高频快速启动：默认供应商模型继续在一级菜单平铺（点击一次直接启动），优化为统一 16px 图标槽（去掉裸字符 ▶）＋ 右侧等宽推理强度徽标；非默认供应商收进紧邻的「其他供应商 ›」子菜单（含供应商子组与底部「配置模型供应商…」）。',
      '腾出纵向空间靠另外两块：「Antigravity 账号」和「启动项目配置」改为各 1 个子菜单行（原来平铺的账号列表与项目配置列表移入其中），而不是去动默认模型的位置。',
      '「命令行」改名「在终端中打开」保持一级直达；「置顶」固定放到管理组并在所有宿主开启；「打开目录 / 复制启动路径」统一为「在资源管理器中显示 / 复制项目路径」并归入路径组；「添加配置… / 编辑项目…」归入管理组并补省略号。',
      '「删除项目…」常显：有配置时禁用并通过 title 提示原因，不再忽隐忽现。注：ProjectLaunchMenuItems 同时被「新建配置终端 ›」悬停项目菜单复用，因此默认模型平铺在两边自动保持一致。',
    ],
    variants: [
      {
        label: '已登记项目（Claude + Codex + Antigravity + 4 配置）',
        before: [
          item('命令行'),
          ...modelBefore('Claude 模型', { models: [
            { id: 'claude-sonnet-4-5', effort: 'high' },
            { id: 'claude-opus-4-6', effort: 'max' },
            { id: 'deepseek-chat', effort: '默认' },
          ] }),
          ...modelBefore('Codex 模型', { defaultName: 'Codex 官方', models: [
            { id: 'gpt-5.2-codex', effort: 'high' },
            { id: 'gpt-5.2-codex', effort: 'medium' },
          ] }),
          ...agyBefore('Antigravity (agy)'),
          sep(),
          { head: '项目配置', plainHead: true },
          { label: '生产构建', typeBadge: 'PS' },
          { label: '远程开发机', typeBadge: 'SSH' },
          { label: 'K8s 日志', typeBadge: 'K8S' },
          { label: 'cmd 调试', typeBadge: 'CMD' },
          sep(),
          item('打开目录'),
          item('复制启动路径'),
          item('添加配置'),
          item('编辑项目'),
          // 原逻辑：hasProfiles 为 true 时「删除项目」不显示
        ],
        after: [
          item('在终端中打开', 'terminal', tRenamed('原「命令行」')),
          item('启动项目配置', 'layers', Object.assign({
            sub: [
              item('生产构建', 'terminal', { badge: 'PowerShell' }),
              item('远程开发机', 'terminal', { badge: 'SSH' }),
              item('K8s 日志', 'terminal', { badge: 'K8S' }),
              item('cmd 调试', 'terminal', { badge: 'CMD' }),
            ],
          }, tGrouped('配置列表收纳'))),
          sep(),
          { head: 'Claude · DeepSeek（默认）', plainHead: true },
          item('claude-sonnet-4-5', 'sparkles', { mono: true, hint: 'high', tag: tFixed('一键直达').tag }),
          item('claude-opus-4-6', 'sparkles', { mono: true, hint: 'max' }),
          item('deepseek-chat', 'sparkles', { mono: true, hint: '默认' }),
          item('其他供应商 / 模型', 'cpu', Object.assign({
            sub: [
              { head: '智谱 GLM · 4 个可用模型', plainHead: true },
              item('glm-4.7', 'sparkles', { mono: true, hint: '默认' }),
              item('glm-4.5-air', 'sparkles', { mono: true, hint: '默认' }),
              sep(),
              { head: 'OpenRouter', plainHead: true },
              item('deepseek/deepseek-v3.2', 'sparkles', { mono: true }),
              item('google/gemini-3-pro', 'sparkles', { mono: true }),
              sep(),
              item('配置 Claude 模型供应商…', 'serverCog'),
            ],
          }, tGrouped('仅非默认收纳'))),
          { head: 'Codex · Codex 官方（默认）', plainHead: true },
          item('gpt-5.2-codex', 'sparkles', { mono: true, hint: 'high' }),
          item('gpt-5.2-codex', 'sparkles', { mono: true, hint: 'medium' }),
          item('其他供应商 / 启动项', 'cpu', Object.assign({
            sub: [
              { head: 'OpenAI 兼容供应商 · 3 个启动项', plainHead: true },
              item('gpt-5-mini', 'sparkles', { mono: true, hint: '默认' }),
              item('o4-mini', 'sparkles', { mono: true, hint: '默认' }),
              sep(),
              item('配置 Codex 模型供应商…', 'serverCog'),
            ],
          }, tGrouped('仅非默认收纳'))),
          item('Antigravity 账号', 'sparkles', Object.assign({
            sub: agySubItems(),
          }, tGrouped('账号列表收纳'))),
          sep(),
          item('在资源管理器中显示', 'folderOpen'),
          item('复制项目路径', 'copy', tRenamed('统一项目路径')),
          item('置顶', 'pin', tFixed('全入口补齐')),
          sep(),
          item('添加配置…', 'plus', tRenamed('补省略号')),
          item('编辑项目…', 'edit', tRenamed('补省略号')),
          sep(),
          item('删除项目…', 'trash', Object.assign({ danger: true, disabled: true, title: '请先移除分组内的 4 条配置后再删除项目' }, tFixed('常显禁用替代隐藏'))),
        ],
      },
      {
        label: '未登记旧分组（无项目路径）',
        before: [
          { label: 'PowerShell 日常', typeBadge: 'PS' },
          { label: '编译发布', typeBadge: 'CMD' },
          sep(),
          item('添加配置'),
          item('编辑项目'),
        ],
        after: [
          item('启动项目配置', 'layers', {
            sub: [
              item('PowerShell 日常', 'terminal', { badge: 'PowerShell' }),
              item('编译发布', 'terminal', { badge: 'CMD' }),
            ],
          }, tGrouped('配置列表收纳')),
          sep(),
          item('添加配置…', 'plus'),
          item('编辑项目…', 'edit'),
          item('配置项目路径…', 'folderOpen', Object.assign({ title: '为当前分组登记项目路径，开启终端与 AI 启动能力' }, tNew())),
        ],
      },
    ],
  });

  // 6. 侧栏空白右键
  S.push({
    id: 'sidebar-blank', module: 'shell', title: '侧栏空白处右键（新建终端 / 配置面板空白）',
    trigger: '纵向会话面板 TabNav 内容区空白右键（NewTerminalMenu）；配置导航 ConfigNav 列表空白右键。注意 TabNav 非 .tab-nav-item 的行（如工具行）也可能命中。',
    source: 'NewTerminalMenu.tsx:40-318 · TabNav.tsx:564-571, 864-888 · ConfigNav.tsx:570-576, 734-797',
    skin: '', skinLabel: '.context-menu + TreeView 多级子树（无视口修正）',
    issues: [
      '根菜单里「新建」与「关闭所有选项卡(红)」「切换为横向会话标签」三种职责混杂，靠两条分隔线切成三段；在空白处右键极易手滑误关全部会话。',
      '非 Windows 服务端下第二项叫「Shell」但实际启动的是 sh，与第一项「Bash」并列语义重叠（Bash 与 Shell 指向不明），命名只按 serverUsesWindowsPaths 切了两套静态文案。',
      '「新建配置终端 ›」内嵌一棵 TreeView 可折叠树（树图标被 CSS 隐藏），悬停项目分组再弹出三级「项目启动菜单」（含命令行+模型平铺+账号平铺），再点模型供应商是四级——鼠标轨迹极易断链。',
      'TabNav 空白与 ConfigNav 空白是两套菜单：一个只有终端+关闭全部，一个有添加配置/添加项目；NewTerminalMenu 根菜单不做视口修正。',
    ],
    fixes: [
      '统一「侧栏空白 = 新建与视图」职责：所有新建入口集中第一组；「添加配置… / 添加项目…」集中第二组；「切换横向/纵向标签」固定最后普通组。',
      '把「关闭所有选项卡 / 关闭所有会话」移出空白右键（迁入横向标签右键菜单，见第 2 张），消除误关全部会话风险。',
      '「新建配置终端 ›」子菜单改为按分组标题分节的扁平列表（替代可折叠 TreeView），配置直接点击启动，彻底去掉第三级悬停浮层（模型启动归入「新建 AI 会话 ›」子菜单）。',
      '非 Win 的第二项标签用真实 shell 名（bash/zsh/sh 环境显示对应名，去掉含糊的「Shell」）。',
    ],
    variants: [
      {
        label: '会话侧栏空白（TabNav）',
        before: [
          item('PowerShell'),
          item('CMD'),
          item('文本编辑器'),
          item('新建配置终端', null, { chevron: true }),
          sep(),
          item('关闭所有选项卡', null, { danger: true }),
          sep(),
          item('切换为横向会话标签'),
        ],
        after: [
          item('PowerShell', 'terminal'),
          item('CMD', 'terminal'),
          item('新建配置终端', 'terminalPlus', Object.assign({
            sub: [
              { head: '置顶', plainHead: true },
              item('日常开发环境', 'terminal'),
              { head: 'terminal-buddy', plainHead: true },
              item('Windows 打包调试', 'terminal'),
              item('前端 Vite 热更新', 'terminal'),
              { head: '运维工具', plainHead: true },
              item('SSH 跳板机', 'terminal', { badge: 'SSH' }),
            ],
          }, tGrouped('去 TreeView 与三级浮层'))),
          item('文本编辑器', 'fileCode'),
          sep(),
          item('新建 AI 会话', 'sparkles', Object.assign({
            sub: [
              item('Claude 会话（默认模型）', 'sparkles'),
              item('指定模型 / 供应商…', 'cpu', { sub: modelSubItems() }),
              item('Codex 会话', 'sparkles'),
              item('Antigravity 会话', 'sparkles'),
            ],
          }, tNew())),
          item('添加配置…', 'plus', tFixed('对齐 ConfigNav 空白')),
          item('添加项目…', 'folderPlus', tFixed('对齐 ConfigNav 空白')),
          sep(),
          item('切换为横向会话标签', 'panelTop'),
        ],
      },
      {
        label: '配置面板空白（ConfigNav，普通模式）',
        before: [
          item('添加配置'),
          item('添加项目'),
        ],
        after: [
          item('PowerShell', 'terminal', tFixed('统一两套空白')),
          item('CMD', 'terminal'),
          item('新建配置终端', 'terminalPlus', {
            sub: [
              { head: 'terminal-buddy', plainHead: true },
              item('Windows 打包调试', 'terminal'),
              item('前端 Vite 热更新', 'terminal'),
            ],
          }),
          item('文本编辑器', 'fileCode'),
          sep(),
          item('添加配置…', 'plus'),
          item('添加项目…', 'folderPlus'),
        ],
      },
      {
        label: '配置面板空白（实验模式，含关闭会话）',
        before: [
          item('添加配置'),
          item('添加项目'),
          sep(),
          item('PowerShell'),
          item('CMD'),
          item('文本编辑器'),
          item('新建配置终端', null, { chevron: true }),
          sep(),
          item('关闭所有会话', null, { danger: true }),
        ],
        after: [
          item('PowerShell', 'terminal'),
          item('CMD', 'terminal'),
          item('新建配置终端', 'terminalPlus', {
            sub: [
              { head: 'terminal-buddy', plainHead: true },
              item('Windows 打包调试', 'terminal'),
            ],
          }),
          item('文本编辑器', 'fileCode'),
          sep(),
          item('添加配置…', 'plus'),
          item('添加项目…', 'folderPlus'),
          sep(),
          item('切换为横向会话标签', 'panelTop', tFixed('替代红色关闭项')),
        ],
      },
    ],
  });
})();
