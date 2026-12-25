/* 场景 13-17：AI 历史会话、AI 对话内链接/文件卡片、文本编辑器、状态栏目录、设置中心 + 解剖图 */
(function () {
  const C = window.CM_CORE;
  const { L, sep, item, tRenamed, tGrouped, tFixed, tNew, modelBefore, modelSubItems, agyBefore, agySubItems } = C;
  const S = window.CM_SCENES;

  // 13. AI 历史会话菜单
  S.push({
    id: 'history-session', module: 'ai', title: 'AI 历史会话右键（历史面板 & 状态栏历史浮层）',
    trigger: '历史面板会话行 / 搜索结果标题行 / 状态栏「历史」浮层行右键，共用 SessionContextMenuItems（B 系样式）。多选时（>1 条）走 HistoryPanel 内的批量分支。',
    source: 'SessionContextMenuItems.tsx:96-184 · HistoryPanel.tsx:581-594, 986-1017 · AgentHistoryPopover.tsx:575-603',
    skin: 'hist', skinLabel: '.claude-hist-context（B 系 accent 高亮）',
    issues: [
      '主操作与模型区顺序颠倒：菜单先弹「恢复会话」，紧接着是模型区全部平铺模型，把常用动作「查看详情 / 回放」和「导出…」挤到 5~12 行模型之后，且与模型区之间无分隔线。',
      '「删除记录…」红字放在收藏/归档下面，后面又隔一条线放「复制会话 ID / 打开所在文件夹」——危险项既不沉底又把复制组切碎。',
      '行内重命名却叫「重命名…」（带省略号）；提示写「（双击）」，但代码实际支持 Enter 恢复、F2 重命名、Delete 删除（AgentHistoryPopover.tsx:498-510），右侧 hint 没写真实快捷键。',
      'HistoryPanel 定位用固定估算 210×320（HistoryPanel.tsx:585-588）不做实测重算，模型多时菜单底部出屏（状态栏浮层 AgentHistoryPopover 反而做了 ResizeObserver 校正）；B 系模型行因 gap:8px 叠加图标 margin-right:6px 双重间距错位；ModelSection 内部没传 currentModel，所以历史里「当前模型」从不打勾。',
    ],
    fixes: [
      '主操作三连置前：恢复会话（右侧 hint 显示真实快捷键 Enter）、查看详情与回放、导出…，再用「指定模型恢复 › / 指定账号恢复 ›」子菜单收纳全部模型或账号（不再平铺 5-15 行）。',
      '状态与管理组：重命名（去 …，右侧显示 F2）、收藏/取消收藏、归档/取消归档；复制与跳转组：复制会话 ID、在资源管理器中显示（原「打开所在文件夹」统一词表）。',
      '危险项「删除记录…」固定沉底独立分隔区；统一给模型子菜单传 currentModel（当前模型打勾显示），修掉图标双重间距与历史面板定位实测校正。',
      '多选菜单把「批量收藏/取消收藏/归档/取消归档」收进「整理所选 ›」（头部已写明「已选 N 条会话」，去掉重复「批量」前缀），一级只留整理 + 沉底红色「删除 N 条记录…」。',
    ],
    variants: [
      {
        label: '单条 Claude 会话',
        before: [
          { label: '恢复会话', icon: 'play', hint: '（双击）' },
          ...modelBefore('指定模型恢复', { models: [
            { id: 'claude-sonnet-4-5', effort: 'high' },
            { id: 'claude-opus-4-6', effort: 'max' },
            { id: 'claude-haiku-4-5', effort: 'low' },
          ] }),
          item('查看详情 / 回放', 'eye'),
          item('导出…', 'download'),
          sep(),
          item('重命名…', 'pencil'),
          item('收藏', 'star'),
          item('归档', 'archive'),
          item('删除记录…', 'trash', { danger: true }),
          sep(),
          item('复制会话 ID', 'copy'),
          item('打开所在文件夹', 'folderOpen'),
        ],
        after: [
          item('恢复会话', 'play', Object.assign({ hint: 'Enter' }, tFixed('替代（双击）'))),
          item('查看详情与回放', 'eye', tGrouped('主操作前置')),
          item('导出…', 'download', tGrouped('主操作前置')),
          item('指定模型恢复', 'cpu', Object.assign({ sub: modelSubItems() }, tGrouped('模型平铺收为子菜单'))),
          sep(),
          item('重命名', 'pencil', Object.assign({ hint: 'F2' }, tRenamed('去省略号'))),
          item('收藏', 'star'),
          item('归档', 'archive'),
          sep(),
          item('复制会话 ID', 'copy'),
          item('在资源管理器中显示', 'folderOpen', tRenamed('统一词表')),
          sep(),
          item('删除记录…', 'trash', Object.assign({ danger: true }, tFixed('危险沉底'))),
        ],
      },
      {
        label: '单条 Antigravity 会话（账号平铺）',
        before: [
          { label: '恢复会话', icon: 'play', hint: '（双击）' },
          ...agyBefore('指定账号恢复'),
          item('查看详情 / 回放', 'eye'),
          item('导出…', 'download'),
          sep(),
          item('重命名…', 'pencil'),
          item('收藏', 'star'),
          item('归档', 'archive'),
          item('删除记录…', 'trash', { danger: true }),
          sep(),
          item('复制会话 ID', 'copy'),
          item('打开所在文件夹', 'folderOpen'),
        ],
        after: [
          item('恢复会话', 'play', { hint: 'Enter' }),
          item('查看详情与回放', 'eye', tGrouped('主操作前置')),
          item('导出…', 'download'),
          item('指定账号恢复', 'sparkles', Object.assign({ sub: agySubItems() }, tGrouped('账号平铺收为子菜单'))),
          sep(),
          item('重命名', 'pencil', { hint: 'F2' }),
          item('收藏', 'star'),
          item('归档', 'archive'),
          sep(),
          item('复制会话 ID', 'copy'),
          item('在资源管理器中显示', 'folderOpen'),
          sep(),
          item('删除记录…', 'trash', { danger: true }),
        ],
      },
      {
        label: '多选批量（已选 5 条会话）',
        before: [
          { head: '已选 5 条会话', plainHead: true },
          item('批量收藏', 'star'),
          item('批量取消收藏', 'starOff'),
          item('批量归档', 'archive'),
          item('批量取消归档', 'archiveRestore'),
          item('批量删除…', 'trash', { danger: true }),
        ],
        after: [
          { head: '已选 5 条会话', cleanHead: true },
          item('整理所选', 'layers', Object.assign({
            sub: [
              item('收藏', 'star'),
              item('取消收藏', 'starOff'),
              item('归档', 'archive'),
              item('取消归档', 'archiveRestore'),
            ],
          }, tGrouped('4 个反向动词收为子菜单'))),
          sep(),
          item('删除 5 条记录…', 'trash', Object.assign({ danger: true }, tRenamed('明确数量与对象'))),
        ],
      },
    ],
  });

  // 14. AI 对话内右键
  S.push({
    id: 'chat-inline', module: 'ai', title: 'AI 对话内右键（文件链接 / 网址 / 已更改文件卡片）',
    trigger: 'ChatMarkdown 渲染出的 .agent-file-link / .agent-url-link，以及会话结束卡片 SessionChangedFilesCard 展开后的文件行。普通消息正文与代码块右键无自定义菜单。',
    source: 'ChatMarkdown.tsx:382-429, 435-528 · SessionChangedFilesCard.tsx:432-444, 478-567',
    skin: '', skinLabel: '.context-menu（Portal + fitContextMenu）',
    issues: [
      '文件链接首项叫「打开」，但实际调用 openSystemPath（系统默认程序打开）——用户在文件树里习惯「打开」是打开标签，这里语义不同且未说明。',
      '已更改文件卡片行「复制文件名 / 复制文件路径 / 复制相对路径」3 个复制项连续平铺（占满 3 行），底部又把「在资源管理器中打开」单独隔到最后一段。',
      '「使用系统默认方式打开」「在文件管理器中查看」等用词与文件抽屉、文件树第三度不一致；菜单项全部无图标。',
      'AI 普通正文与代码块右键无任何菜单（被 main.tsx 全局拦截）：想复制代码只能靠鼠标悬停代码块右上角的小按钮。',
    ],
    fixes: [
      '全站「文件对象」菜单遵循同一排序模板：查看/对比（内置预览 / 查看 Git 变更对比）→ 打开（内置编辑器 / 系统默认程序）→ 跳转（在资源管理器中显示 / 引用到当前 AI 会话）→ 复制 ›（≥2 个目标时收纳）→ 其他。',
      '文件链接的「打开」正名为「系统默认程序打开」；3 个复制项按规则收进「复制 ›」子菜单（子项：相对路径 / 完整路径 / 文件名），不再单独把资源管理器留到最后。',
      '网址链接两项补齐图标、主文案改为「在默认浏览器中打开」（明确外部跳转）；建议为 AI 代码块补充右键菜单（复制代码 / 插入到终端），标为建议新增。',
    ],
    variants: [
      {
        label: 'AI 消息 · 文件链接',
        before: [
          item('打开'),
          item('内置预览'),
          item('在文件管理器中查看'),
          sep(),
          item('复制路径'),
          item('复制文件名'),
        ],
        after: [
          item('内置预览', 'eye'),
          item('系统默认程序打开', 'externalLink', tRenamed('原「打开」实为系统打开')),
          item('内置编辑器打开', 'fileCode', tNew()),
          item('在资源管理器中显示', 'folderOpen', tRenamed('统一词表')),
          sep(),
          item('引用到当前 AI 会话', 'sparkles', tNew()),
          item('复制', 'copy', Object.assign({
            sub: [item('完整路径', 'copy'), item('文件名', 'copy')],
          }, tGrouped('两个复制项收纳'))),
        ],
      },
      {
        label: 'AI 消息 · 网址链接',
        before: [
          item('打开网址'),
          item('复制链接地址'),
        ],
        after: [
          item('在默认浏览器中打开', 'globe', tRenamed('明确外部打开')),
          item('复制链接地址', 'link'),
        ],
      },
      {
        label: '会话卡片 · 已更改文件行',
        before: [
          item('查看 Git 变更对比'),
          item('内置预览'),
          item('使用系统默认方式打开'),
          sep(),
          item('复制文件名'),
          item('复制文件路径'),
          item('复制相对路径'),
          sep(),
          item('在资源管理器中打开'),
        ],
        after: [
          item('查看 Git 变更对比', 'gitCompare'),
          item('内置预览', 'eye'),
          item('系统默认程序打开', 'externalLink', tRenamed('平行精简')),
          sep(),
          item('在资源管理器中显示', 'folderOpen', tGrouped('归入跳转组')),
          item('复制', 'copy', Object.assign({
            sub: [
              item('相对路径', 'copy'),
              item('完整路径', 'copy'),
              item('文件名', 'copy'),
            ],
          }, tGrouped('3 个复制项收纳'))),
        ],
      },
      {
        label: 'AI 消息代码块（现状右键无菜单）',
        before: [],
        beforeNoMenu: '代码块 <pre>/<code> 未绑定 onContextMenu，又被 main.tsx 全局 preventDefault → 右键无反应（复制必须点右上角按钮）。',
        after: [
          item('复制代码', 'copy', tNew()),
          item('插入到当前终端', 'terminal', tNew()),
          item('引用到当前 AI 会话', 'messagePlus', tNew()),
        ],
      },
    ],
  });

  // 15. 文本编辑器
  S.push({
    id: 'text-editor', module: 'other', title: '文本编辑器源码区右键',
    trigger: 'Monaco 编辑器源码区（.text-editor-source）。已显式设置 contextmenu: false 关闭 Monaco 原生菜单；但冲突对比 DiffEditor 未关闭 contextmenu（弹出 Monaco 自带菜单），Markdown 预览区右键无菜单。',
    source: 'TextEditor.tsx:16-32, 479, 605-608, 696-719, 798-813 · TextEditor.css:410-462',
    skin: 'editor', skinLabel: '.editor-ctx-menu（E 系 184px 无图标）',
    issues: [
      '11 个菜单项切了 5 条分隔线，其中「全选」单独占一段；所有项没有图标（编辑器菜单里 Monaco 图标资源本可直接复用）。',
      '完全没有 disabled 逻辑：无选区时「剪切 / 复制」照样亮着，撤销栈为空时「撤销 / 重做」也照样亮着（点了无效）。',
      '源码区是自定义中文菜单，冲突对比 DiffEditor 却是 Monaco 默认菜单（中英文、条目完全不同）；Markdown 预览区右键被全局拦截后空白无反馈。',
      'z-index 9999 高于终端和通用菜单的 1000（散落各处的特批层级：9200、10500、11000、9999 等）。',
    ],
    fixes: [
      '并入统一菜单组件与 z-index 梯度（不再靠 9999 压人）；恢复 Monaco 原生图标或统一 Lucide 图标，保留所有原有 Ctrl 快捷键提示。',
      '顺序调整为剪贴板组（剪切 / 复制 / 粘贴 / 全选 4 项合一组，省一条分隔线）→ 撤销重做组 → 查找替换组 → 格式化与注释组，连接 Monaco 状态实现剪切/复制/撤销/重做禁用。',
      'DiffEditor 关闭自带 contextmenu 并复用本菜单（Diff 场景隐藏剪切/粘贴或禁用），预览区补充「复制 Markdown 源码 / 内置编辑器打开」右键。',
    ],
    variants: [
      {
        label: '普通编辑（有选区）',
        before: [
          item('剪切', null, { hint: 'Ctrl+X' }),
          item('复制', null, { hint: 'Ctrl+C' }),
          item('粘贴', null, { hint: 'Ctrl+V' }),
          sep(),
          item('全选', null, { hint: 'Ctrl+A' }),
          sep(),
          item('撤销', null, { hint: 'Ctrl+Z' }),
          item('重做', null, { hint: 'Ctrl+Y' }),
          sep(),
          item('查找', null, { hint: 'Ctrl+F' }),
          item('替换', null, { hint: 'Ctrl+H' }),
          sep(),
          item('格式化文档', null, { hint: 'Shift+Alt+F' }),
          item('切换行注释', null, { hint: 'Ctrl+/' }),
          item('切换块注释', null, { hint: 'Shift+Alt+A' }),
        ],
        after: [
          item('剪切', 'scissors', { hint: 'Ctrl+X' }),
          item('复制', 'copy', { hint: 'Ctrl+C' }),
          item('粘贴', 'clipboard', { hint: 'Ctrl+V' }),
          item('全选', 'selectAll', Object.assign({ hint: 'Ctrl+A' }, tGrouped('并入剪贴板组'))),
          sep(),
          item('撤销', 'undo', { hint: 'Ctrl+Z' }),
          item('重做', 'redo', { hint: 'Ctrl+Y' }),
          sep(),
          item('查找', 'search', { hint: 'Ctrl+F' }),
          item('替换', 'replace', { hint: 'Ctrl+H' }),
          sep(),
          item('格式化文档', 'wand', { hint: 'Shift+Alt+F' }),
          item('切换行注释', 'comment', { hint: 'Ctrl+/' }),
          item('切换块注释', 'comment', { hint: 'Shift+Alt+A' }),
        ],
      },
      {
        label: '无选区（禁用态建议）',
        before: [
          item('剪切', null, { hint: 'Ctrl+X' }),
          item('复制', null, { hint: 'Ctrl+C' }),
          item('粘贴', null, { hint: 'Ctrl+V' }),
          sep(),
          item('全选', null, { hint: 'Ctrl+A' }),
          sep(),
          item('撤销', null, { hint: 'Ctrl+Z' }),
          item('重做', null, { hint: 'Ctrl+Y' }),
          sep(),
          item('查找', null, { hint: 'Ctrl+F' }),
          item('替换', null, { hint: 'Ctrl+H' }),
          sep(),
          item('格式化文档', null, { hint: 'Shift+Alt+F' }),
          item('切换行注释', null, { hint: 'Ctrl+/' }),
          item('切换块注释', null, { hint: 'Shift+Alt+A' }),
        ],
        after: [
          item('剪切', 'scissors', { hint: 'Ctrl+X', disabled: true }),
          item('复制', 'copy', { hint: 'Ctrl+C', disabled: true }),
          item('粘贴', 'clipboard', { hint: 'Ctrl+V' }),
          item('全选', 'selectAll', { hint: 'Ctrl+A' }),
          sep(),
          item('撤销', 'undo', Object.assign({ hint: 'Ctrl+Z', disabled: true }, tFixed('接状态禁用'))),
          item('重做', 'redo', Object.assign({ hint: 'Ctrl+Y', disabled: true }, tFixed('接状态禁用'))),
          sep(),
          item('查找', 'search', { hint: 'Ctrl+F' }),
          item('替换', 'replace', { hint: 'Ctrl+H' }),
          sep(),
          item('格式化文档', 'wand', { hint: 'Shift+Alt+F' }),
          item('切换行注释', 'comment', { hint: 'Ctrl+/' }),
          item('切换块注释', 'comment', { hint: 'Shift+Alt+A' }),
        ],
      },
    ],
  });

  // 16. 状态栏目录按钮
  S.push({
    id: 'statusbar-dir', module: 'other', title: '底部状态栏 · 当前目录按钮右键',
    trigger: '底部状态栏左侧带文件夹图标的当前目录按钮 .app-statusbar-item 右键（无目录时按钮不渲染）。左键为打开文件管理器或复制路径。',
    source: 'AppStatusBar.tsx:705-726, 775-829',
    skin: '', skinLabel: '.context-menu（内联 zIndex 10500）',
    issues: [
      '4 个菜单项无图标、无分隔线，第 1 项「打开文件浏览器」和「在系统资源管理器中打开」看起来很像同一件事（一个是内置抽屉，一个是系统 Explorer）。',
      '「打开文件浏览器」「在系统资源管理器中打开」「在此目录打开终端」在远程 SSH/容器目录下（canBrowseLocal=false）全部消失，只剩一个孤零零的「复制路径」，菜单瞬间塌成 1 行。',
      '用固定预估尺寸 190×150 做 fitContextMenuToViewport，并内联写死 zIndex:10500 压过其他浮层。',
    ],
    fixes: [
      '用词把「内置文件管理器」与「OS 资源管理器」明确区分开：「在文件管理器中打开」（原「打开文件浏览器」，配内置 FolderOpen 图标）与「在资源管理器中显示」（原「在系统资源管理器中打开」）。',
      '「在此目录打开终端」精简为统一的「在终端中打开」；加分隔线并给「复制路径」配 Copy 图标，置顶在下方便于单手操作。',
      '去掉内联 zIndex 魔法数字与固定宽高预估，交给统一组件实测定位；远程目录若仅剩「复制路径」，建议补充「复制 SSH 连接信息 / 在远程终端中 cd」或直接以左键行为替代（备注讨论）。',
    ],
    variants: [
      {
        label: '本地目录（可浏览）',
        before: [
          item('打开文件浏览器'),
          item('在系统资源管理器中打开'),
          item('在此目录打开终端'),
          item('复制路径'),
        ],
        after: [
          item('在文件管理器中打开', 'folderOpen', tRenamed('原「打开文件浏览器」')),
          item('在终端中打开', 'terminal', tRenamed('统一词表')),
          sep(),
          item('在资源管理器中显示', 'externalLink', tRenamed('与内置管理器区分')),
          item('复制路径', 'copy'),
        ],
      },
      {
        label: '远程目录（仅剩 1 项）',
        before: [
          item('复制路径'),
        ],
        after: [
          item('复制路径', 'copy'),
          item('新建同目录远程终端', 'terminal', tNew()),
        ],
        extraAfterNote: '远程场景仅「复制路径」时菜单价值低：可考虑补「在终端中打开（远程会话）」建议项（需终端类型支持），或让右键直接等同于左键行为。',
      },
    ],
  });

  // 17. 设置中心右键
  S.push({
    id: 'settings-menus', module: 'other', title: '设置中心右键（连接行 / 项目分组 / 排除规则）',
    trigger: '设置「项目与连接」页右侧连接行、左侧项目分组按钮；设置排除规则页「已启用规则」行。三处均为内联 .context-menu + .context-menu-overlay，无视口修正。',
    source: 'ProfilesSettings.tsx:254-279, 320-328, 385-447 · ExclusionSettings.tsx:53-61, 113-128',
    skin: '', skinLabel: '.context-menu（无视口修正）',
    issues: [
      '「连接行」菜单叫「编辑 / 复制 / 删除」：对象全靠脑补；「复制」又是克隆副本，跟侧栏 Profile 菜单存在一样的歧义。',
      '「分组导航」第 2 项在未登记分组叫「配置项目路径」、登记后变成「编辑项目」，名称跳变；分隔线和「删除项目」也随是否登记时有时无，菜单高度跳动明显。',
      '「排除规则行」右键弹出的菜单只有 1 个红字「删除」——它仅仅是行尾已有的「移除」按钮的重复，却要拦截系统菜单并挂全屏 overlay。',
    ],
    fixes: [
      '补齐对象名与省略号：「编辑连接…」「删除连接…」「删除规则…」「删除项目…」；「复制」统一改「创建副本」。',
      '分组菜单固定主项结构：「在此分组新建连接」→「配置项目路径…」（无论是否已配置路径，统一叫法不跳动）→「编辑项目信息…」（已登记项目才显示）→ 危险组「删除项目…」。',
      '排除规则右键要么补上有用的「复制规则文本」让菜单不重复（下方展示此方案），要么干脆移除右键、让行尾「移除」按钮独立承担（推荐二选一，避免单一项菜单）。',
    ],
    variants: [
      {
        label: '连接 / 配置行右键',
        before: [
          item('编辑'),
          item('复制'),
          sep(),
          item('删除', null, { danger: true }),
        ],
        after: [
          item('编辑连接…', 'edit', tRenamed('补对象与省略号')),
          item('创建副本', 'copy', tRenamed('原「复制」消歧')),
          item('在终端中启动', 'terminal', tNew()),
          sep(),
          item('删除连接…', 'trash', Object.assign({ danger: true }, tRenamed('补对象名'))),
        ],
      },
      {
        label: '左侧项目分组导航右键',
        before: [
          item('在此分组新建连接'),
          item('编辑项目'),
          sep(),
          item('删除项目', null, { danger: true }),
        ],
        after: [
          item('在此分组新建连接', 'plus', tGrouped('固定第 1 位')),
          item('配置项目路径…', 'folderOpen', tFixed('统一两种动态文案')),
          item('编辑项目信息…', 'edit', tRenamed('区分路径与信息')),
          sep(),
          item('删除项目…', 'trash', { danger: true }),
        ],
      },
      {
        label: '排除规则行右键（现状仅 1 项）',
        before: [
          item('删除', null, { danger: true }),
        ],
        after: [
          item('复制规则文本', 'copy', tNew()),
          sep(),
          item('删除规则…', 'trash', Object.assign({ danger: true }, tRenamed('补对象名'))),
        ],
        extraAfterNote: '若不想引入新功能，建议直接去掉该右键拦截，保留行尾「移除」按钮即可（同样标 danger 并带确认）。',
      },
    ],
  });

  window.CM_ANATOMY = [
    { head: 'codex 会话 · 5e1d4ee4 重构右键菜单', cleanHead: true },
    item('打开会话', 'play', { hint: 'Enter' }),
    item('在资源管理器中显示', 'folderOpen'),
    sep(),
    item('置顶', 'pin'),
    item('切换模型恢复', 'cpu', {
      sub: modelSubItems(),
    }),
    item('复制', 'copy', {
      sub: [item('完整路径', 'copy'), item('会话 ID', 'copy')],
    }),
    sep(),
    item('重命名', 'pencil', { hint: 'F2' }),
    item('导出…', 'download'),
    sep(),
    item('删除会话…', 'trash', { danger: true }),
  ];
})();
