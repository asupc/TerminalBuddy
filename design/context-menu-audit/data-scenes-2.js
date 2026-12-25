/* 场景 7-12：配置与快捷命令、文件树、文件管理器抽屉、传输记录、Git 变更、Git 历史 */
(function () {
  const C = window.CM_CORE;
  const { L, sep, item, tRenamed, tGrouped, tFixed, tNew, modelBefore, modelSubItems } = C;
  const S = window.CM_SCENES;

  // 7. 配置与快捷命令
  S.push({
    id: 'profile-cmd', module: 'shell', title: '配置项（Profile）与快捷命令右键',
    trigger: '同一个 Profile 实体在 3 处有不同右键：ConfigNav 配置叶子、UnifiedWorkspaceNav「快捷命令」行、ProfilesSettings 连接列表行（第 17 张展示）。',
    source: 'ConfigNav.tsx:637-715 · UnifiedWorkspaceNav.tsx:1057-1077',
    skin: '', skinLabel: '.context-menu（几乎无分隔线）',
    issues: [
      'ConfigNav 配置菜单除模型区自带前导分隔线外没有任何分隔线：启动、命令行、模型平铺、添加配置、打开目录、复制路径、编辑、置顶、复制、重命名、删除(红)全部连成一片。',
      '「置顶」位置随实验开关漂移：普通模式在「编辑」之后，experimentalProjectTasks 模式却在第 2 位（「启动」和「命令行」之间）。',
      '「复制」实际是克隆配置（生成 xxx (副本)），但文案只有「复制」二字，和上方「复制启动路径」并排极易误解；「重命名」排在「编辑」和「复制」后面。',
      'UnifiedWorkspaceNav 快捷命令同一实体却叫「运行 / 编辑 / 复制 / 删除」，与 ConfigNav 的「启动 / 编辑 / 复制」用词不一致，功能也比 ConfigNav 少一半。',
    ],
    fixes: [
      '抽取统一的 buildProfileMenu(profile) 菜单构建器供 ConfigNav / UWN / Settings 共用（按宿主裁剪查看类项，名称与分组顺序完全一致）。',
      '固定分组：① 启动 + 打开终端 + 指定模型启动 ›（本地 claude/codex 配置才出现，收纳原模型平铺）→ ② 路径（在资源管理器中显示 / 复制启动路径）→ ③ 管理与状态（置顶固定在这、重命名、编辑配置…、创建副本、添加配置到此分组…）→ ④ 删除配置…（danger 沉底）。',
      '「复制」改名「创建副本」（消除剪贴板歧义，设置页连接行同步改）；「命令行」改名「在终端中打开」。',
    ],
    variants: [
      {
        label: 'ConfigNav 本地 Shell 配置（普通模式）',
        before: [
          item('启动'),
          item('命令行'),
          ...modelBefore('Claude 模型', { models: [
            { id: 'claude-sonnet-4-5', effort: 'high' },
            { id: 'claude-opus-4-6', effort: 'max' },
          ] }),
          item('添加配置'),
          item('打开目录'),
          item('复制启动路径'),
          item('编辑'),
          item('置顶'),
          item('复制'),
          item('重命名'),
          item('删除', null, { danger: true }),
        ],
        after: [
          item('启动', 'play'),
          item('在终端中打开', 'terminal', tRenamed('原「命令行」')),
          item('使用指定模型启动', 'sparkles', Object.assign({
            sub: [
              { head: 'Claude 模型', plainHead: true },
              ...modelSubItems().slice(1, 5),
              item('其他 Claude 供应商…', 'cpu', { sub: modelSubItems().slice(6) }),
            ],
          }, tGrouped('平铺模型收纳'))),
          sep(),
          item('在资源管理器中显示', 'folderOpen', tRenamed('原「打开目录」')),
          item('复制启动路径', 'copy'),
          sep(),
          item('置顶', 'pin', tFixed('位置固定')),
          item('重命名', 'pencil', tGrouped('归入管理组')),
          item('编辑配置…', 'edit', tRenamed('补对象+省略号')),
          item('创建副本', 'copy', tRenamed('原「复制」消歧')),
          item('添加配置到此分组…', 'plus', tRenamed('补全目标分组')),
          sep(),
          item('删除配置…', 'trash', Object.assign({ danger: true }, tRenamed('补对象名'))),
        ],
      },
      {
        label: 'UnifiedWorkspaceNav 快捷命令行',
        before: [
          item('运行'),
          item('编辑'),
          item('复制'),
          sep(),
          item('删除', null, { danger: true }),
        ],
        after: [
          item('启动', 'play', tRenamed('与 ConfigNav 统一')),
          item('在终端中打开', 'terminal', Object.assign({}, tNew())),
          sep(),
          item('置顶', 'pin', tNew()),
          item('重命名', 'pencil', tNew()),
          item('编辑配置…', 'edit', tRenamed('统一叫法')),
          item('创建副本', 'copy', tRenamed('原「复制」')),
          item('添加配置到此分组…', 'plus', tNew()),
          sep(),
          item('删除配置…', 'trash', Object.assign({ danger: true }, tRenamed('明确对象'))),
        ],
        extraAfterNote: '建议直接复用 buildProfileMenu(profile, { compact: true })，让快捷命令行天然继承完整菜单能力。',
      },
      {
        label: 'ConfigNav 实验模式（置顶在第 2 位）',
        before: [
          item('启动'),
          item('取消置顶'),
          item('命令行'),
          item('添加配置'),
          item('编辑'),
          item('复制'),
          item('重命名'),
          item('删除', null, { danger: true }),
        ],
        after: [
          item('启动', 'play'),
          item('在终端中打开', 'terminal', tRenamed('原「命令行」')),
          sep(),
          item('复制启动路径', 'copy', tNew()),
          sep(),
          item('取消置顶', 'pin', tFixed('不随模式移位')),
          item('重命名', 'pencil'),
          item('编辑配置…', 'edit'),
          item('创建副本', 'copy'),
          item('添加配置到此分组…', 'plus'),
          sep(),
          item('删除配置…', 'trash', { danger: true }),
        ],
      },
    ],
  });

  // 8. 侧边栏文件树 FileNav
  S.push({
    id: 'file-tree', module: 'file', title: '侧边栏「文件与 Git」树节点 / 空白右键',
    trigger: '左侧文件树：文件叶子、目录叶子、已配置根目录标题（ConfiguredFileRoot root=true）、树列表空白区。注意与文件管理器抽屉（FileManagerDialog）是两套独立菜单代码。',
    source: 'FileNav.tsx:763-855 · ConfiguredFileRoot.tsx:185 · TreeNode.tsx:229',
    skin: '', skinLabel: '.context-menu（file-nav 内联）',
    issues: [
      '目录节点把 7 个 Git 操作（刷新 Git / 切分支 / 提交 / 拉取 / 推送 / 历史 / 进度）全部平铺在一级，文件操作被挤到 10 行之后。',
      '文件节点只有「下载 / 在文件资源管理器中显示 / 内置预览 / 在系统中打开 / 重命名 / 删除」：有「内置预览」却没有「内置编辑器打开」，连最常用的「复制路径」都没有！',
      '根目录的「从文件列表中删除」标红（danger），但它只是把目录从侧栏列表移除、不删磁盘文件——错误使用危险色，反而让用户不敢点。',
      '空白处右键只有「命令行、刷新」（+Git），没有「新建文件」「新建文件夹」「粘贴/复制路径」；而文件管理器抽屉空白菜单却有新建文件/文件夹。',
    ],
    fixes: [
      '与文件管理器抽屉共用同一个 buildFileMenu(target, context) 构建器，按 capabilities（可预览/可编辑/在 Git 仓库内/是否根目录）裁剪：文件节点补齐「内置编辑器打开」「复制路径」。',
      'Git 7 项收进「Git 操作 ›」一个子菜单，保留原有禁用逻辑（进行中操作、无远端时拉取/推送禁用）与「查看进度」入口。',
      '根目录的列表移除改名「从列表中移除根目录」并改为普通色（明确不删磁盘），与真正删磁盘的「删除…」（danger）彻底区分。',
      '目录空白右键补齐「新建文件 / 新建文件夹」（复用抽屉已有后端接口与回调），「命令行」统一为「在终端中打开」。',
    ],
    variants: [
      {
        label: '文件节点（非 Git 目录）',
        before: [
          item('刷新'),
          sep(),
          item('下载'),
          item('在文件资源管理器中显示'),
          item('内置预览'),
          item('在系统中打开'),
          item('重命名'),
          item('删除', null, { danger: true }),
        ],
        after: [
          item('内置预览', 'eye'),
          item('内置编辑器打开', 'fileCode', tFixed('跨面板补齐')),
          item('系统默认程序打开', 'externalLink', tRenamed('原「在系统中打开」')),
          sep(),
          item('在资源管理器中显示', 'folderOpen'),
          item('复制路径', 'copy', tFixed('补齐常用项')),
          item('下载', 'download'),
          sep(),
          item('重命名', 'pencil'),
          item('删除…', 'trash', { danger: true }),
        ],
        extraAfterNote: 'before 中「刷新」后那条分隔线：原代码对 path 分支无条件输出分隔线（FileNav.tsx:817-819），即使 Git 组未显示也会留在「刷新」下方。',
      },
      {
        label: '目录节点（命中 Git 仓库，最全态）',
        before: [
          item('命令行'),
          item('刷新'),
          sep(),
          item('刷新 Git 状态'),
          item('切换分支…'),
          item('提交变更…'),
          item('拉取最新代码'),
          item('推送…'),
          item('Git 历史记录'),
          item('查看 Git 操作进度…'),
          sep(),
          item('下载文件夹（ZIP）'),
          item('在文件资源管理器中显示'),
          item('重命名'),
          item('删除', null, { danger: true }),
        ],
        after: [
          item('在终端中打开', 'terminal', tRenamed('原「命令行」')),
          item('在资源管理器中显示', 'folderOpen'),
          item('下载文件夹', 'download', { hint: 'ZIP', tag: tRenamed('括号改 hint').tag }),
          sep(),
          item('Git 操作', 'gitBranch', Object.assign({
            sub: [
              item('刷新 Git 状态', 'refresh'),
              item('切换分支…', 'gitBranch'),
              item('提交变更…', 'gitCommit'),
              item('拉取最新代码', 'download'),
              item('推送…', 'upload'),
              sep(),
              item('Git 历史记录', 'gitCompare'),
              item('查看 Git 操作进度…', 'eye'),
            ],
          }, tGrouped('7 项收为 1 项'))),
          sep(),
          item('刷新', 'refresh'),
          item('重命名', 'pencil'),
          sep(),
          item('删除…', 'trash', { danger: true }),
        ],
      },
      {
        label: '根目录标题（列表移除误标红）',
        before: [
          item('命令行'),
          item('刷新'),
          sep(),
          item('在文件资源管理器中显示'),
          item('下载文件夹（ZIP）'),
          sep(),
          item('从文件列表中删除', null, { danger: true }),
        ],
        after: [
          item('在终端中打开', 'terminal', tRenamed('原「命令行」')),
          item('在资源管理器中显示', 'folderOpen'),
          item('下载文件夹', 'download', { hint: 'ZIP' }),
          sep(),
          item('复制路径', 'copy', tNew()),
          item('刷新', 'refresh'),
          sep(),
          item('从列表中移除根目录', 'x', Object.assign({}, tRenamed('去红消歧'), tFixed('不删磁盘'))),
        ],
      },
      {
        label: '树列表空白处（当前缺少新建）',
        before: [
          item('命令行'),
          item('刷新'),
        ],
        after: [
          item('新建文件', 'file', tFixed('对齐文件抽屉')),
          item('新建文件夹', 'folderPlus', tFixed('对齐文件抽屉')),
          item('刷新', 'refresh'),
          sep(),
          item('在终端中打开', 'terminal', tRenamed('原「命令行」')),
          item('在资源管理器中显示', 'folderOpen', tNew()),
          item('复制当前路径', 'copy', tNew()),
        ],
      },
    ],
  });

  // 9. 文件管理器抽屉 FileManagerDialog
  S.push({
    id: 'file-drawer', module: 'file', title: '文件管理器抽屉（FileManagerDialog）',
    trigger: '文件管理器抽屉列表：单选文件、单选目录、多选文件、列表空白处。支持多选右键保留选择（点未选中行则重置单选）。',
    source: 'FileManagerDialog.tsx:1344-1360, 1574-1686',
    skin: '', skinLabel: '.context-menu.file-manager-context-menu（无图标）',
    issues: [
      '快捷键直接拼在文字括号里：「重命名 (F2)」「删除 (Del)」，多选时变成「删除（3 项） (Del)」全角括号套半角括号。',
      '单文件在桌面端「在文件资源管理器中显示」紧贴在「引用到当前 AI 会话」之后，没有任何分隔线，与上方三个「打开类」操作混在一组。',
      '「打开」（实为系统默认打开）与「在内置编辑器中打开」并列但没有说明哪个是默认；目录节点的「在此目录新建 Claude 会话 / 在此目录新建 Codex 会话」两个超长 label 平铺。',
      '目录组里「在文件资源管理器中显示」紧跟在「在此目录新建 Codex 会话」后面同样无分隔线；空白分支底部「复制当前路径」前面无分隔线。',
    ],
    fixes: [
      '快捷键一律放入右侧 hint 槽（F2 / Del / F5），批量对象显示改为「删除 3 项」（不再堆叠两层括号）。',
      '统一与文件树共用的文件菜单骨架：打开/预览组 → AI 引用与跳转组（引用到当前 AI 会话 / 在资源管理器中显示 / 下载）→ 复制与修改组（复制路径 / 重命名）→ 删除组（独立分隔线）。',
      '目录的 Claude / Codex 新建项收进「新建 AI 会话 ›」子菜单（未来加 Antigravity 也不会把一级菜单撑长）；「打开」按语义区分「系统默认程序打开」。',
    ],
    variants: [
      {
        label: '单选文件（桌面端）',
        before: [
          item('打开'),
          item('在内置编辑器中打开'),
          item('引用到当前 AI 会话'),
          item('在文件资源管理器中显示'),
          sep(),
          item('复制路径'),
          item('重命名 (F2)'),
          item('删除 (Del)', null, { danger: true }),
        ],
        after: [
          item('内置编辑器打开', 'fileCode', tRenamed('精简统一')),
          item('系统默认程序打开', 'externalLink', tRenamed('原「打开」消歧')),
          sep(),
          item('引用到当前 AI 会话', 'sparkles'),
          item('在资源管理器中显示', 'folderOpen', tGrouped('归入跳转组')),
          item('下载', 'download', tNew()),
          sep(),
          item('复制路径', 'copy'),
          item('重命名', 'pencil', { hint: 'F2', tag: tRenamed('快捷键独立').tag }),
          sep(),
          item('删除', 'trash', Object.assign({ danger: true, hint: 'Del' }, tFixed('独立红组'))),
        ],
      },
      {
        label: '单选目录',
        before: [
          item('打开'),
          item('引用到当前 AI 会话'),
          sep(),
          item('在此目录打开终端'),
          item('在此目录新建 Claude 会话'),
          item('在此目录新建 Codex 会话'),
          item('在文件资源管理器中显示'),
          item('下载文件夹（ZIP）'),
          sep(),
          item('复制路径'),
          item('重命名 (F2)'),
          item('删除 (Del)', null, { danger: true }),
        ],
        after: [
          item('在终端中打开', 'terminal', tRenamed('原「在此目录打开终端」')),
          item('系统默认程序打开', 'externalLink', tRenamed('原「打开」')),
          item('新建 AI 会话', 'sparkles', Object.assign({
            sub: [
              item('在此目录新建 Claude 会话', 'sparkles'),
              item('在此目录新建 Codex 会话', 'sparkles'),
            ],
          }, tGrouped('两个长项收为子菜单'))),
          sep(),
          item('引用到当前 AI 会话', 'sparkles'),
          item('在资源管理器中显示', 'folderOpen', tGrouped('分组对齐')),
          item('下载文件夹', 'download', { hint: 'ZIP' }),
          sep(),
          item('复制路径', 'copy'),
          item('重命名', 'pencil', { hint: 'F2' }),
          sep(),
          item('删除', 'trash', { danger: true, hint: 'Del' }),
        ],
      },
      {
        label: '多选 3 项',
        before: [
          item('引用到当前 AI 会话（3 项）'),
          sep(),
          item('复制路径（3 项）'),
          item('删除（3 项） (Del)', null, { danger: true }),
        ],
        after: [
          item('引用到当前 AI 会话', 'sparkles', { badge: '3 项', tag: tGrouped('计数入徽标').tag }),
          sep(),
          item('复制路径', 'copy'),
          sep(),
          item('删除 3 项', 'trash', { danger: true, hint: 'Del', tag: tRenamed('去括号套括号').tag }),
        ],
      },
      {
        label: '列表空白处',
        before: [
          item('新建文件'),
          item('新建文件夹'),
          item('刷新 (F5)'),
          sep(),
          item('在此目录打开终端'),
          item('在此目录新建 Claude 会话'),
          item('在此目录新建 Codex 会话'),
          item('在文件资源管理器中显示'),
          item('下载文件夹（ZIP）'),
          item('复制当前路径'),
        ],
        after: [
          item('新建文件', 'file'),
          item('新建文件夹', 'folderPlus'),
          item('刷新', 'refresh', { hint: 'F5' }),
          sep(),
          item('在终端中打开', 'terminal'),
          item('新建 AI 会话', 'sparkles', {
            sub: [
              item('在此目录新建 Claude 会话', 'sparkles'),
              item('在此目录新建 Codex 会话', 'sparkles'),
            ],
          }, tGrouped('收纳模型项')),
          sep(),
          item('在资源管理器中显示', 'folderOpen'),
          item('下载文件夹', 'download', { hint: 'ZIP' }),
          item('复制路径', 'copy', tRenamed('统一复制路径')),
        ],
      },
    ],
  });

  // 10. 传输记录
  S.push({
    id: 'transfer', module: 'file', title: '传输记录面板右键（含空菜单框缺陷）',
    trigger: '传输记录卡片 .transfer-item 右键。原代码只要右键就 preventDefault 并记录 contextMenu，但渲染容器的条件极窄（status==="completed" && direction==="download"）。',
    source: 'TransferPanel.tsx:72-80, 130-148',
    skin: '', skinLabel: '.context-menu（无 Portal、无视口修正）',
    issues: [
      '【缺陷】网页端 / 远程 WebBackend 下右键「已完成的本地下载」：外层条件通过，内层 supportsSystemExplorerOpen() 为 false，页面弹出一个没有任何菜单项的空白浮框（切到下方第 2 个变体可见真实效果）。',
      '上传完成、传输中、失败、已取消的记录右键全部被拦截系统菜单后毫无反馈。',
      '本地已完成下载也只有孤零零一项「在资源管理器中打开」（命名又与其他资源管理器入口不同）；容器无视口防出屏。',
    ],
    fixes: [
      '先构造 items 数组，items.length === 0 时不渲染菜单容器（或放宽触发条件时兜底），从根上杜绝空框。',
      '所有状态记录统一右键菜单：「在资源管理器中显示」（仅本地桌面显示）＋「复制本地路径/目标路径」＋「从列表移除该记录」（普通色，不删文件）。',
      '失败/中断记录建议补「重新传输」（标为建议新增项）；移除记录能力替代顶部的批量「清除已完成」，便于精细清理。',
    ],
    variants: [
      {
        label: '本地下载已完成（现状仅 1 项）',
        before: [
          item('在资源管理器中打开'),
        ],
        after: [
          item('在资源管理器中显示', 'folderOpen', tRenamed('统一词表')),
          item('复制本地路径', 'copy', tNew()),
          sep(),
          item('从列表移除该记录', 'x', Object.assign({}, tNew(), tFixed('普通色'))) ,
        ],
      },
      {
        label: 'WebBackend 下载已完成（现状弹空框！）',
        before: [],
        beforeEmptyBox: true,
        after: [
          item('复制本地路径', 'copy', tNew()),
          item('从列表移除该记录', 'x', tNew()),
        ],
        extraAfterNote: '无本地桌面打开能力时隐藏该项，仅保留可用动作；若将来某条件下 items 为空，则根本不挂载 .context-menu 容器。',
      },
      {
        label: '传输失败 / 上传记录（现状被拦截后无响应）',
        before: [],
        beforeNoMenu: '右键触发 preventDefault，但菜单渲染条件 status==="completed" && direction==="download" 不成立 → 屏幕上看不到任何菜单。',
        after: [
          item('重新传输', 'refresh', tNew()),
          item('复制目标路径', 'copy', tNew()),
          sep(),
          item('从列表移除该记录', 'x', tNew()),
        ],
        extraAfterNote: '「重新传输」对失败/取消的上传或下载记录显示；普通传输中记录则显示「取消传输」（对接现有取消逻辑）与复制路径。',
      },
    ],
  });

  // 11. Git 变更文件
  S.push({
    id: 'git-changes', module: 'git', title: 'Git 未提交变更页 · 文件行右键',
    trigger: '未提交变更页（列表或树视图）文件行 .git-changes-row 右键；目录分组头 .git-changes-dir 无右键处理。',
    source: 'GitChangesPage.tsx:556-560, 969-1005',
    skin: '', skinLabel: '.context-menu（无视口修正）',
    issues: [
      '第 1 项用长动词短语切换状态：「取消勾选此文件 / 勾选此文件提交」，字数多、读起来像命令描述而不是状态。',
      '危险项写「还原此文件 (Revert)…」中英括号混排；菜单项自身没有绑定 reverting 禁用（行内小还原按钮有 disabled={reverting}），连续点击可能重复触发。',
      '只有「复制相对路径」没有复制完整路径；菜单靠近窗口底部/右部时直接溢出（无视口修正）。',
    ],
    fixes: [
      '勾选状态改用 Check 勾选态表达：「包含在提交中」（带 ✓ 前缀表示当前已勾选，点击切换），与列表勾选框心智一致。',
      '「还原此文件…」右侧 hint 放 mono 字体 Revert，同步 disabled={reverting}；统一使用 fitContextMenuToViewport。',
      '「复制路径 ›」子菜单含相对路径（原项）与完整路径；并建议给目录分组头补充右键（全选/取消全选目录文件），标为后续增强。',
    ],
    variants: [
      {
        label: '已勾选文件（非还原中）',
        before: [
          item('取消勾选此文件'),
          item('复制相对路径'),
          sep(),
          item('还原此文件 (Revert)…', null, { danger: true }),
        ],
        after: [
          item('包含在提交中', 'check', Object.assign({ checked: true }, tRenamed('状态勾选化'))),
          item('复制路径', 'copy', Object.assign({
            sub: [item('相对路径', 'copy'), item('完整路径', 'copy', tNew())],
          }, tGrouped('收纳复制'))),
          sep(),
          item('还原此文件…', 'rotateCcw', Object.assign({ danger: true, hint: 'Revert' }, tRenamed('中英分区'))),
        ],
      },
      {
        label: '正在还原（reverting=true）',
        before: [
          item('勾选此文件提交'),
          item('复制相对路径'),
          sep(),
          item('还原此文件 (Revert)…', null, { danger: true }),
        ],
        after: [
          item('包含在提交中', 'square', { checked: false, title: '点击勾选纳入本次提交' }),
          item('复制路径', 'copy', { sub: [item('相对路径', 'copy'), item('完整路径', 'copy')] }),
          sep(),
          item('还原此文件…', 'rotateCcw', Object.assign({ danger: true, hint: 'Revert', disabled: true, title: '正在还原此文件，请稍候' }, tFixed('补齐禁用'))),
        ],
      },
    ],
  });

  // 12. Git 提交历史
  S.push({
    id: 'git-history', module: 'git', title: 'Git 提交历史行右键（C 系独立菜单）',
    trigger: '提交历史列表 .git-log-row 右键。Incoming / Outgoing 虚拟汇总行（isSyntheticCommit）直接 return 且不 preventDefault，可能弹出 WebView 原生菜单。',
    source: 'GitHistoryPage.tsx:73-75, 588-596, 914-975 · GitHistoryPage.css:650-726',
    skin: 'gitlog', skinLabel: '.git-history-context-menu（C 系 12px/13px 图标）',
    issues: [
      '独立 C 系样式：12px 按钮、13px 图标、--bg-primary 背景、padding 6px 8px，与应用其他菜单（13px 字、8px 圆角、--bg-elevated）格格不入；极光皮肤只覆盖了容器圆角没改按钮。',
      '文案中英混排冗长：「Cherry-Pick 拣选此提交」「Revert 撤销此提交」「Reset 当前分支到此提交…」「复制 Commit Hash」大小写风格不一。',
      '「复制 Commit Hash」放在 Reset 危险项之后的独立分隔区（共 2 条分隔线切出 3 段尾部），位置孤立。',
      '手工按固定宽高（224×216）估算钳制坐标，非实测菜单尺寸；虚拟 Incoming/Outgoing 行右键可能弹 WebView 英文原生菜单。',
    ],
    fixes: [
      '并入统一菜单容器（13px 字、14px 图标槽、皮肤自适应、实测视口修正、Portal 到 body）。',
      '中文主文案 + 右侧 mono 命令名提示，兼顾可读性与 Git 专业直觉：拣选此提交(cherry-pick)、撤销此提交(revert)、重置分支到此提交…(reset)；「撤销/重置」靠命令后缀明确区分。',
      '「复制 Commit Hash」上移到常规操作组末尾，危险项「重置分支…」独占底部 danger 分隔区（保留 actionBusy 禁用态）。',
      '虚拟 Incoming / Outgoing 行统一 preventDefault 并弹对应菜单（Incoming → 「拉取最新代码」，Outgoing → 「推送…」），标为建议新增。',
    ],
    variants: [
      {
        label: '普通提交',
        before: [
          { head: '5e1d4ee4 · 新增并行指挥舱审批聚合与极光/仪器皮肤', rawHead: true },
          item('基于此提交创建分支…', 'gitBranchPlus'),
          item('Cherry-Pick 拣选此提交', 'gitCommit'),
          item('Revert 撤销此提交', 'rotateCcw'),
          sep(),
          item('Reset 当前分支到此提交…', 'rotateCcw', { danger: true }),
          sep(),
          item('复制 Commit Hash', 'copy'),
        ],
        after: [
          { head: '5e1d4ee4 · 新增并行指挥舱审批聚合与极光/仪器皮肤', cleanHead: true },
          item('基于此提交新建分支…', 'gitBranchPlus', tRenamed('文案精简')),
          item('拣选此提交', 'gitCommit', Object.assign({ hint: 'cherry-pick' }, tRenamed('中英分区'))),
          item('撤销此提交', 'rotateCcw', Object.assign({ hint: 'revert' }, tRenamed('中英分区'))),
          item('复制 Commit Hash', 'copy', tGrouped('归入常规组')),
          sep(),
          item('重置分支到此提交…', 'rotateCcw', Object.assign({ danger: true, hint: 'reset' }, tRenamed('明确移动指针'))),
        ],
      },
      {
        label: 'Incoming / Outgoing 虚拟汇总行',
        before: [],
        beforeNoMenu: 'handleRowContextMenu 检测到 isSyntheticCommit(commit.hash) 直接 return 且不调用 preventDefault → 无自定义菜单，部分环境弹出 WebView 原生英文菜单。',
        after: [
          item('拉取最新代码', 'download', { title: '拉取 Incoming 提交到当前分支' }),
          item('在 Git 变更中查看详情', 'gitCompare', tNew()),
        ],
        extraAfterNote: 'before 不弹自定义菜单；after 为 Incoming 行示例（Outgoing 行对应首项为「推送…」），杜绝原生菜单漏出。',
      },
    ],
  });
})();
