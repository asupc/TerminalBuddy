/* 右键菜单对比预览：图标字典、统一词表常量、共用模型区构造器、全局诊断数据 */
(function () {
  const P = {
    terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
    terminalPlus: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="17" x2="18" y2="17"/><line x1="15" y1="14" x2="15" y2="20"/>',
    squareTerm: '<rect x="3" y="4" width="18" height="16" rx="2"/><polyline points="7 9 10 12 7 15"/><line x1="12" y1="15" x2="16" y2="15"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    folderPlus: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><line x1="12" y1="10" x2="12" y2="16"/><line x1="9" y1="13" x2="15" y2="13"/>',
    play: '<polygon points="6 4 20 12 6 20 6 4"/>',
    cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    folderOpen: '<path d="M6 14l1.5-4.5A2 2 0 0 1 9.4 8H20a1 1 0 0 1 .95 1.31L19 17H5.5A2.5 2.5 0 0 1 3 14.5V6a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1"/>',
    folderSearch: '<circle cx="12" cy="13" r="3"/><path d="M14.5 15.5L17 18"/><path d="M3 8V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    files: '<path d="M14 2H6a2 2 0 0 0-2 2v12"/><path d="M18 6h-8a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2z"/><polyline points="18 6 18 4 14 4"/>',
    fileCode: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><polyline points="10 13 8 15 10 17"/><polyline points="14 13 16 15 14 17"/>',
    fileText: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="14" y2="17"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
    pencil: '<path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
    x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    xCircle: '<circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>',
    pin: '<path d="M12 17v5"/><path d="M9 10.8V4h6v6.8l2 3.2H7z"/>',
    star: '<polygon points="12 2 15 8.5 22 9.3 17 14 18.3 21 12 17.5 5.8 21 7 14 2 9.3 9 8.5 12 2"/>',
    starOff: '<path d="M12 2l2.4 5.4 5.6.9-4 3.9M17 21l-5-3.5L7 21l1.2-6.5-4-3.9 4.2-.7"/><line x1="3" y1="3" x2="21" y2="21"/>',
    archive: '<rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><line x1="10" y1="12" x2="14" y2="12"/>',
    archiveRestore: '<rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><polyline points="10 14 12 12 14 14"/><line x1="12" y1="12" x2="12" y2="17"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
    gitBranch: '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
    gitBranchPlus: '<path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/><line x1="15" y1="14" x2="21" y2="14"/><line x1="18" y1="11" x2="18" y2="17"/>',
    gitCommit: '<circle cx="12" cy="12" r="3.5"/><line x1="2" y1="12" x2="8.5" y2="12"/><line x1="15.5" y1="12" x2="22" y2="12"/>',
    gitCompare: '<circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M6 9v6a3 3 0 0 0 3 3h6"/><path d="M18 15V9a3 3 0 0 0-3-3H9"/>',
    rotateCcw: '<polyline points="1 4 1 10 7 10"/><path d="M3.5 15a9 9 0 1 0 2.1-9.4L1 10"/>',
    undo: '<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>',
    redo: '<polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/>',
    scissors: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/>',
    clipboard: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
    selectAll: '<path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    chevronRight: '<polyline points="9 18 15 12 9 6"/>',
    externalLink: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
    messageSquare: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    messagePlus: '<path d="M21 11.5a8.4 8.4 0 0 1-9 8.5H7l-4 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/><line x1="10" y1="7" x2="16" y2="7"/><line x1="13" y1="4" x2="13" y2="10"/>',
    sparkles: '<path d="M12 3l1.8 4.8L18.5 9.6l-4.7 1.8L12 16.2l-1.8-4.8L5.5 9.6l4.7-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
    globe: '<circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a15 15 0 0 1 0 18 15 15 0 0 1 0-18z"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.5 9a9 9 0 0 1 14.8-3.4L23 10M1 14l4.7 4.4A9 9 0 0 0 20.5 15"/>',
    serverCog: '<rect x="2" y="3" width="14" height="7" rx="2"/><rect x="2" y="14" width="14" height="7" rx="2"/><circle cx="18.5" cy="17.5" r="2.5"/>',
    search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    replace: '<polyline points="17 2 21 6 17 10"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><polyline points="7 14 3 18 7 22"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>',
    wand: '<path d="M15 4V2M15 10V8M11 6H9M21 6h-2M18 3l-4.5 4.5"/><path d="M3 21L12 12l-2-2-7 7z"/>',
    comment: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="8" y1="8" x2="16" y2="8"/><line x1="8" y1="12" x2="13" y2="12"/>',
    swap: '<polyline points="17 3 21 7 17 11"/><path d="M3 7h18"/><polyline points="7 13 3 17 7 21"/><path d="M21 17H3"/>',
    panelLeft: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/>',
    panelTop: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="10" x2="21" y2="10"/>',
    chevronsLeft: '<polyline points="11 17 6 12 11 7"/><polyline points="18 17 13 12 18 7"/>',
    chevronsRight: '<polyline points="13 17 18 12 13 7"/><polyline points="6 17 11 12 6 7"/>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/>',
    cursor: '<path d="M4 3l7 18 2.5-7.5L21 11z"/>',
  };

  function svgIcon(name) {
    const body = P[name] || P.file;
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  }

  // 统一词表常量：所有「优化后」菜单引用，避免字面量漂移
  const L = {
    SYS_EXPLORER: '在资源管理器中显示',       // 操作系统 Explorer / Finder（openInExplorer）
    APP_FM: '在文件管理器中打开',             // 内置 FileManagerDialog
    IN_TERMINAL: '在终端中打开',              // 在指定目录起终端
    SYS_OPEN: '系统默认程序打开',             // openSystemPath
    BUILTIN_EDIT: '内置编辑器打开',           // TextEditor / Monaco
    PREVIEW: '内置预览',
    IN_NATIVE: '接管到原生会话',              // 终端 AI -> 原生聊天
    IN_TERMINAL_CLI: '接管到终端',            // 原生聊天 -> CLI 终端（完整说明见 title）
    CLONE: '创建副本',
    OTHER: '其他',                           // 统一「其他」不用「其它」
  };

  const sep = () => ({ sep: true });
  const item = (label, icon, extra = {}) => Object.assign({ label, icon }, extra);
  const tag = (kind, text) => ({ tag: { kind, text } });
  const tRenamed = (text = '改名') => tag('renamed', text);
  const tGrouped = (text = '收纳') => tag('grouped', text);
  const tFixed = (text = '修复/对齐') => tag('fixed', text);
  const tNew = () => ({ isNew: true, tag: { kind: 'new', text: '建议新增' } });

  // 现状：ClaudeModelMenuSection 平铺块（精确还原：分隔线 + 分组头 + 默认供应商平铺 + 非默认供应商行）
  function modelBefore(title, opts = {}) {
    const models = opts.models || [
      { id: 'claude-sonnet-4-5', effort: 'high' },
      { id: 'claude-opus-4-6', effort: 'max' },
      { id: 'claude-haiku-4-5', effort: 'low' },
    ];
    const rows = [
      sep(),
      { head: `${title}${opts.noDefault ? '' : ` · ${opts.defaultName || 'DeepSeek'}（默认）`}`, plainHead: true },
    ];
    if (opts.currentSummary) {
      rows.push({ label: `当前：DeepSeek / ${models[0].id}`, mutedSummary: true, noIcon: true });
    }
    models.forEach((m, i) => {
      const isCur = opts.withCurrent && i === 0;
      rows.push({
        modelRow: true,
        label: m.id,
        isCurrent: isCur,
        effort: m.effort,
        disabled: isCur,
      });
    });
    rows.push({ label: '智谱 GLM', icon: 'cpu', chevron: true, modelVendor: true });
    rows.push({ label: 'OpenRouter', icon: 'cpu', chevron: true, modelVendor: true });
    return rows;
  }

  // 现状：Antigravity 账号平铺块（无样式定义的标签文本也一并还原）
  function agyBefore(title = 'Antigravity (agy)') {
    return [
      sep(),
      { head: title, plainHead: true },
      { label: '个人 Plus 主号', icon: 'sparkles', trailingBadges: ['Pro', '默认'] },
      { label: '团队工作账号', icon: 'sparkles', trailingBadges: ['Ultra'] },
      { label: '备用账号', icon: 'sparkles' },
      { label: '系统默认登录', icon: 'sparkles' },
    ];
  }

  // 优化后：干净的模型/账号子菜单内容（默认供应商平铺 + 其他供应商二级嵌套）
  function modelSubItems(opts = {}) {
    return [
      { head: '默认供应商 · DeepSeek', plainHead: true },
      item('claude-sonnet-4-5', 'check', { mono: true, hint: 'high', checked: true, disabled: true, badge: '当前' }),
      item('claude-opus-4-6', 'sparkles', { mono: true, hint: 'max' }),
      item('claude-haiku-4-5', 'sparkles', { mono: true, hint: 'low' }),
      sep(),
      item('智谱 GLM', 'cpu', {
        sub: [
          item('glm-4.7', 'sparkles', { mono: true, hint: '默认' }),
          item('glm-4.5-air', 'sparkles', { mono: true, hint: '默认' }),
        ],
      }),
      item('OpenRouter', 'cpu', {
        sub: [
          item('deepseek/deepseek-v3.2', 'sparkles', { mono: true, hint: '默认' }),
          item('google/gemini-3-pro', 'sparkles', { mono: true, hint: '默认' }),
        ],
      }),
      sep(),
      item('配置模型供应商…', 'serverCog'),
    ];
  }

  function agySubItems() {
    return [
      item('个人 Plus 主号', 'sparkles', { badge: 'Pro · 默认' }),
      item('团队工作账号', 'sparkles', { badge: 'Ultra' }),
      item('备用账号', 'sparkles'),
      item('系统默认登录', 'sparkles'),
      sep(),
      item('管理 Antigravity 账号…', 'serverCog'),
    ];
  }

  const STATS = [
    { num: '17', lbl: '组场景并排对比', sub: '含 30+ 个不同变体触发形态' },
    { num: '5 套', lbl: '菜单样式体系并存', sub: '.context-menu / .claude-hist-context / .git-history-context-menu / .terminal-context-menu / .editor-ctx-menu' },
    { num: '788px', lbl: '项目菜单示例自然高度', sub: '仅 5 模型 + 4 账号 + 4 配置已超半屏（预览页自动实测），真实多模型可破千像素' },
    { num: '6 → 1', lbl: '打开目录文案收敛', sub: '另有「关闭其它/其他」「复制歧义」等一批用词分裂' },
    { num: '8 处+', lbl: '右键死角或空菜单', sub: '空框弹出、拦截后无响应、原生/自定义菜单混出' },
  ];

  const ISSUES = [
    {
      sev: 'P0', title: '同一「关闭其它」在不同面板关闭范围不同',
      body: 'TabContextMenu 仅对编辑器显示「关闭其它」：在 TabNav 与项目与任务里只关其他编辑器；在 UnifiedWorkspaceNav 里却遍历关闭所有非当前会话（连运行中的终端也一起关），且排在红色的「关闭」之后、无分隔线。',
      ref: 'TabContextMenu.tsx:350-357 · UnifiedWorkspaceNav.tsx:1120-1125',
    },
    {
      sev: 'P0', title: 'Agent 删除无确认，「先导出再删除」无红字',
      body: '原生 AI 会话菜单底部连续三项「关闭标签 / 先导出再删除 / 删除会话」：「先导出再删除」没有 danger 标红；「先导出再删除」与「删除会话」均直接执行 aiSessionDelete，不走任何确认弹窗（对比历史记录删除有 ConfirmDialog）。',
      ref: 'AgentTabContextMenu.tsx:110-119 · :51-68',
    },
    {
      sev: 'P0', title: '传输记录右键会弹出「空菜单框」，其他状态直接无响应',
      body: 'TransferPanel 外层条件为「已完成 && 下载」，内层才判断 supportsSystemExplorerOpen()：网页/远程 WebBackend 下满足外层却不满足内层，渲染出一个 0 菜单项的空框；上传、失败、进行中记录右键则被 preventDefault 吞掉。',
      ref: 'TransferPanel.tsx:72-80, 130-148',
    },
    {
      sev: 'P1', title: '模型与账号平铺 + 配置平铺，菜单高度失控',
      body: 'ClaudeModelMenuSection 把默认供应商全部模型直接平铺到一级菜单；Antigravity 账号也全平铺；ProjectContextMenu 再叠加「项目配置」列表与 Claude/Codex/Antigravity 三套区块，再嵌「配置树 → 项目悬停 → 模型供应商」多级链。',
      ref: 'ClaudeModelMenuSection.tsx:184-203 · ProjectContextMenu.tsx:85-126',
    },
    {
      sev: 'P1', title: 'CSS 未加作用域污染 + 5 套样式并行',
      body: 'TerminalInstance.css:67 写了裸 .context-menu-item{padding:6px 16px}（与自身第 80 行注释「避免污染」矛盾）；.context-menu 基础定义分散在 global.css 与 ConfigNav.css（背景一写 --bg-elevated 一写 --bg-secondary，靠加载顺序决胜负）；画布与编辑器菜单不吃极光/仪器皮肤的 .context-menu 圆角覆盖。',
      ref: 'TerminalInstance.css:67-88 · ConfigNav.css:70-99 · global.css:394-439',
    },
    {
      sev: 'P1', title: '跨入口配置漂移：「置顶」3 处缺失，「关闭其它」语义分裂',
      body: 'onTogglePin 只在 ProjectTasksView 与 ConfigNav 实验模式传入；TabNav、UnifiedWorkspaceNav、TerminalTabBar、ProjectContextMenu 常规宿主都不显示「置顶」。同一 Profile 在 ConfigNav 叫「启动/编辑/复制」，在 UnifiedWorkspaceNav 快捷命令叫「运行/编辑/复制」，在设置里又叫「编辑/复制/删除」。',
      ref: 'TabNav.tsx:799-845 · UnifiedWorkspaceNav.tsx:1057-1077 · ConfigNav.tsx:642,698',
    },
    {
      sev: 'P1', title: '状态与可用性不同步，点击静默无效',
      body: '终端只读时「粘贴」未加 disabled（点击仅关菜单不执行），同菜单的「粘贴图片…」却置灰；GitChangesPage 菜单「还原此文件」未绑定 reverting 禁用（行内按钮有禁用）；TextEditor 剪切/复制/撤销/重做均无状态禁用。',
      ref: 'TerminalOverlays.tsx:95-110 · TerminalInstance.tsx:795 · GitChangesPage.tsx:995',
    },
    {
      sev: 'P2', title: '8 处裸坐标定位无视口修正 + 历史面板估算定位偏移',
      body: 'AgentTabContextMenu、TerminalTabBar 普通标签菜单、NewTerminalMenu 根菜单、ProfilesSettings 两处、ExclusionSettings、GitChangesPage、TransferPanel 直接用 left=x/top=y，屏幕右下边缘会溢出。HistoryPanel 用固定 210×320 估算高度修正，模型一多底部出屏。',
      ref: 'contextMenu.ts:11 · HistoryPanel.tsx:585-588 · AgentTabContextMenu.tsx:78',
    },
    {
      sev: 'P2', title: '右键死角：Git 叶子、特殊标签、AI 代码块「右键没反应」',
      body: 'main.tsx 全局拦截浏览器默认菜单后，Git 特殊叶子、横向标签栏定时任务/回放/Git 标签、搜索分组行、AI 普通正文与代码块均无自定义菜单；冲突 DiffEditor 又忘关 contextmenu，弹出的是 Monaco 自带菜单（与源码区中文菜单完全两套）。「文本编辑」分组右键被提前拦截返回。',
      ref: 'main.tsx:25-31 · TextEditor.tsx:479,696 · TabContextMenu/SessionTreeItem.tsx:118-147',
    },
    {
      sev: 'P2', title: '细节毛边：B 系模型图标双重间距、Antigravity 标签裸文本',
      body: 'B 系 .claude-hist-context-item 已有 gap:8px，ClaudeModelMenuSection 内图标又带 margin-right:6px，模型行与其他行图标起点不对齐；Antigravity 的 planTier/默认标签使用类名 .claude-model-menu-tag，全仓库无 CSS 定义，直接以裸文本挤在账号名后；模型前缀用字符「▶」而非 SVG 图标。',
      ref: 'HistoryPanel.css:375 · ClaudeModelMenuSection.css:17 · AntigravityAccountMenuSection.tsx:45-50',
    },
  ];

  const VOCAB = [
    ['打开 OS 资源管理器', '打开目录 / 打开所在文件夹 / 在文件资源管理器中显示 / 在系统资源管理器中打开 / 在资源管理器中打开 / 在文件管理器中查看', L.SYS_EXPLORER, '6 种文案全部收敛到同一个函数 openInExplorer 的统一叫法'],
    ['打开内置文件管理器', '打开文件浏览器', L.APP_FM, '打开应用内 FileManagerDialog；用「文件管理器」与 OS「资源管理器」区分'],
    ['在目录起终端', '命令行 / 在此目录打开终端 / 在配置目录打开终端', L.IN_TERMINAL, '「命令行」单独看不知道是干什么的，统一动作+目标格式'],
    ['打开文件方式', '打开（实为系统打开）/ 使用系统默认方式打开 / 在系统中打开 / 在内置编辑器中打开', `${L.SYS_OPEN} / ${L.BUILTIN_EDIT} / ${L.PREVIEW}`, '三者字数与结构平行；杜绝名为「打开」却跳系统的歧义'],
    ['克隆配置/连接', '复制 / 复制配置', L.CLONE, '「复制」留给文本剪贴板；实体克隆统一「创建副本」，不用「(副本)」歧义文案'],
    ['复制路径/文本', '复制路径 / 复制文件路径 / 复制启动路径 / 复制项目路径 / 复制当前路径 / 重命名 (F2)', '1 项平铺；≥2 项收进「复制 ›」', '子菜单项直接写「完整路径 / 相对路径 / 文件名」，不重复「复制」前缀；快捷键移右侧'],
    ['双向会话切换', '在原生会话中接管 / 在 CLI 终端中继续此会话', `${L.IN_NATIVE} / ${L.IN_TERMINAL_CLI}`, '统一「接管到 + 目标」结构，左右对称，一眼看出从哪里切到哪里'],
    ['关闭类（非销毁）', '关闭（红字）/ 关闭其它 / 关闭其他 / 关闭所有选项卡 / 关闭所有会话', '关闭 / 关闭左侧 / 关闭右侧 / 关闭其他 / 关闭全部标签…', '关闭不是删除：统一普通色（批量确认仍保留）；统一用「其他」不用「其它」'],
    ['删除类（销毁）', '删除 / 删除记录… / 删除会话（无确认）/ 先导出再删除（无红字）/ 从文件列表中删除（误标红）', '删除配置… / 删除记录… / 删除会话… / 删除…', '带对象名防误读；一律 danger 沉底并弹确认；「先导出再删除」并入确认框勾选项'],
    ['省略号与快捷键', '重命名…（行内编辑）/ 重命名 / 重命名 (F2) / 删除（N 项） (Del) / （双击）', '重命名 + 右侧 F2 / 删除 N 项 + 右侧 Del / Enter', '「…」仅用于弹对话框（含确认弹窗）；行内即时动作不加；快捷键一律独立 hint 槽'],
  ];

  window.CM_CORE = {
    svgIcon, L, sep, item, tag, tRenamed, tGrouped, tFixed, tNew,
    modelBefore, agyBefore, modelSubItems, agySubItems,
    STATS, ISSUES, VOCAB,
  };
})();
