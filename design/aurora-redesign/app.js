/* Aurora Islands · 交互逻辑（所有浮层统一挂载 #overlayRoot，等价于生产中的 createPortal 到 body） */
(function () {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const overlayRoot = $('#overlayRoot');

  const MODELS = ['Claude Sonnet 4.6', 'Claude Opus 4.5', 'GPT-5.3 Codex', 'Gemini 3 Pro'];
  const PERMS = [
    { label: '每次询问', desc: '写文件与执行命令前均需人工确认' },
    { label: '自动编辑', desc: '自动允许编辑文件，高危命令仍需确认' },
    { label: '完全放行', desc: '跳过工具审批确认，全自动执行' },
  ];

  const S = {
    mode: 'night', hue: 'aurora', size: 'desk',
    activeTab: 's-claude',
    tabs: JSON.parse(JSON.stringify(AU.tabs)),
    tasksTabOpen: false,
    navOpen: true, sideOpen: true, compactDrawer: null,
    splitMode: 'off', filledBlank: false, focusedPane: 0,
    treeFilter: 'all', treeQ: '', sideTab: 'history',
    permIdx: 1, modelIdx: 0, planMode: false, busy: false, streamTimer: null,
    approvals: {
      claude: { tool: 'Bash', cmd: 'cargo test --lib services::terminal', why: '编译并运行 Rust 单元测试，验证重连增量回放逻辑（约 30–60 秒）', state: 'pending', out: '' },
      codex: { tool: 'Edit', cmd: 'Write src/components/settings/SettingsPage.tsx (+186 −240)', why: '将设置中心改为左侧分组导航，涉及 3 个子组件引用路径调整', state: 'pending', out: '' },
    },
    diffFile: AU.gitFiles[0].path,
    settingSection: 'appearance', settingQ: '',
    alpha: 64, blur: 26, lowPerf: false, drift: true, chatMaxW: 820,
    tasks: JSON.parse(JSON.stringify(AU.tasks)),
    expandedTaskRuns: new Set(),
    mTab: 'chat',
    curProj: 'terminal-buddy',
  };

  /* ── Toast ── */
  function toast(type, title, msg) {
    const stack = $('#toastStack');
    const map = { ok: ['check-circle', 'var(--green)', 'var(--green-dim)'], info: ['sparkles', 'var(--accent)', 'var(--blue-dim)'], warn: ['alert', 'var(--amber-text)', 'var(--amber-dim)'] };
    const [ic, fg, bg] = map[type] || map.info;
    const el = document.createElement('div');
    el.className = 'toast glass-float';
    el.innerHTML = `<span class="toast-ic" style="color:${fg};background:${bg}">${icon(ic, 14)}</span>
      <div style="flex:1;min-width:0"><div class="toast-t">${esc(title)}</div>${msg ? `<div class="toast-m">${esc(msg)}</div>` : ''}</div>
      <button style="color:var(--text-3);padding:2px" aria-label="关闭通知">${icon('x', 13)}</button>`;
    stack.appendChild(el);
    const kill = () => { el.classList.add('out'); setTimeout(() => el.remove(), 220); };
    el.querySelector('button').onclick = kill;
    setTimeout(kill, 4200);
  }

  /* ── 主题与外观变量 ── */
  function applyLook() {
    document.body.dataset.mode = S.mode;
    document.body.dataset.hue = S.hue;
    document.body.style.setProperty('--glass-alpha', (S.alpha / 100).toFixed(2));
    document.body.style.setProperty('--glass-blur', S.blur + 'px');
    document.body.classList.toggle('no-drift', !S.drift);
    document.documentElement.style.setProperty('--aur-chat-w', S.chatMaxW + 'px');
    $('#chatFlow').style.maxWidth = S.chatMaxW + 'px';
    $('#skinBtnLabel').textContent = S.mode === 'night' ? '极光浮岛 · 深空' : '极光浮岛 · 晨雾';
    $('#topModelTxt').textContent = MODELS[S.modelIdx];
    $('#modelTxt').textContent = MODELS[S.modelIdx];
    $('#permTxt').textContent = PERMS[S.permIdx].label;
    $$('#rvMode [data-mode-btn]').forEach(b => b.classList.toggle('active', b.dataset.modeBtn === S.mode));
    $('#rvHue').value = S.hue;
  }

  function setMode(m) {
    S.mode = m;
    applyLook();
    if ($('#settingsModalRoot')) renderSettingsNavAndPanel();
  }
  function setHue(h) { S.hue = h; applyLook(); if ($('#settingsModalRoot')) renderSettingsNavAndPanel(); }

  /* ── 审批状态与全局角标 ── */
  function pendingCount() {
    return (S.approvals.claude.state === 'pending' ? 1 : 0) + (S.approvals.codex.state === 'pending' ? 1 : 0);
  }
  function updateBadges() {
    const n = pendingCount();
    $('#attChipN').textContent = n;
    $('#sbAttTxt').textContent = n > 0 ? `${n} 个会话等待审批` : '所有审批已处理';
    $('#sbAttBtn').style.color = n > 0 ? '' : 'var(--green)';
    $$('.tab-pill').forEach(el => {
      const id = el.dataset.tid;
      const dot = el.querySelector('.t-dot');
      if (!dot) return;
      dot.className = 't-dot';
      if ((id === 's-claude' && S.approvals.claude.state === 'pending') || (id === 's-codex' && S.approvals.codex.state === 'pending')) dot.classList.add('att');
      else dot.classList.add('run');
    });
  }

  /* ── 左侧工作区树 ── */
  function renderTree() {
    const q = S.treeQ.toLowerCase();
    const html = AU.projects.map(p => {
      const isCur = p.name === S.curProj;
      const list = p.sessions.filter(s => {
        if (S.treeFilter === 'run' && s.status === 'none') return false;
        if (S.treeFilter === 'att') {
          const att = (s.id === 's-claude' && S.approvals.claude.state === 'pending') || (s.id === 's-codex' && S.approvals.codex.state === 'pending');
          if (!att) return false;
        }
        if (q && !s.title.toLowerCase().includes(q) && !s.sub.toLowerCase().includes(q)) return false;
        return true;
      });
      if ((S.treeFilter !== 'all' || q) && list.length === 0) return '';
      return `<div class="proj-group" data-pgroup="${p.id}">
        <div class="pg-head" data-ctx-proj="${p.name}">
          ${icon('chevron-down', 13)}<span class="pg-dot" style="background:${p.color}"></span><span>${p.name}</span><span class="pg-cnt">${list.length}</span>
        </div>
        <div>
          ${list.map(s => {
            const att = (s.id === 's-claude' && S.approvals.claude.state === 'pending') || (s.id === 's-codex' && S.approvals.codex.state === 'pending');
            const cls = att ? 'att' : s.status;
            return `<button class="sess-item ${s.tab === S.activeTab && isCur ? 'active' : ''} ${att ? 'attn' : ''}" data-sitem="${s.id}" data-stab="${s.tab}" data-ctx-sess="${s.id}">
              <span class="ind ${cls}"></span>
              <div style="flex:1;min-width:0"><div class="sess-name">${s.title}</div><div class="sess-sub">${att ? '等待审批 · 点击处理' : s.sub}</div></div>
              ${s.badge ? `<span class="badge-mini">${s.badge}</span>` : ''}
            </button>`;
          }).join('')}
          ${!q && S.treeFilter === 'all' ? `
            <button class="pg-head" style="font-weight:600;font-size:11.5px;padding:4px 8px;color:var(--text-3)" data-cmdexp="${p.id}">
              ${icon('chevron-right', 12)}<span>快捷命令</span><span class="pg-cnt">${p.commands.length}</span>
            </button>
            <div id="cmds-${p.id}" style="display:none">
              ${p.commands.map(c => `<button class="cmd-row" data-cmdname="${c.name}">${icon(c.icon, 12)}<span>${c.name}</span>${icon('play', 11)}</button>`).join('')}
            </div>
            ${p.tasks.map(t => `<button class="sess-item" data-open-tasks="1">
              <span class="ind run" style="background:var(--purple)"></span>
              <div style="flex:1"><div class="sess-name">${t.title}</div><div class="sess-sub">${t.sub}</div></div>
            </button>`).join('')}
          ` : ''}
        </div>
      </div>`;
    }).join('');
    $('#treeArea').innerHTML = html || `<div style="padding:24px 10px;text-align:center;color:var(--text-3);font-size:12px">没有匹配的会话<br><button class="btn sm" style="margin-top:10px" id="clearTreeFilter">清除筛选</button></div>`;
    const clr = $('#clearTreeFilter'); if (clr) clr.onclick = () => { S.treeFilter = 'all'; S.treeQ = ''; $('#treeSearch').value = ''; $$('#treeFilters .pill-chip').forEach(b => b.classList.toggle('active', b.dataset.tf === 'all')); renderTree(); };

    $$('#treeArea [data-cmdexp]').forEach(b => b.onclick = () => {
      const box = $('#cmds-' + b.dataset.cmdexp);
      const open = box.style.display !== 'none';
      box.style.display = open ? 'none' : 'block';
      b.querySelector('svg').style.transform = open ? '' : 'rotate(90deg)';
    });
    $$('#treeArea .cmd-row').forEach(b => b.onclick = () => {
      const name = b.dataset.cmdname;
      if (name.includes('Claude') || name.includes('Codex')) { switchTab('s-claude'); toast('info', '已启动新会话', `已打开 ${name} 会话窗口`); }
      else { switchTab('s-ps'); termEcho(`PS D:\\terminal-buddy\\terminal-buddy> ${name}`, 'cmd'); termEcho('命令已在终端中执行（演示输出）', 'ok'); }
    });
    $$('#treeArea [data-open-tasks]').forEach(b => b.onclick = () => openTasksTab());
    $$('#treeArea [data-sitem]').forEach(el => {
      el.onclick = () => {
        if (S.size === 'phone' && $('#phoneScreen').classList.contains('m-tab-work')) switchMobileTab('chat');
        switchTab(el.dataset.stab);
        if (el.dataset.stab === 's-ps' && el.dataset.sitem === 's-ssh') renderSingleTerm('ssh');
      };
      el.addEventListener('contextmenu', e => {
        e.preventDefault();
        openContextMenu(e.clientX, e.clientY, sessionMenuItems(el.dataset.sitem, el.dataset.stab));
      });
    });
    $$('#treeArea [data-ctx-proj]').forEach(el => el.addEventListener('contextmenu', e => {
      e.preventDefault();
      openContextMenu(e.clientX, e.clientY, [
        { icon: 'plus', label: '在此项目新建 Claude 会话', fn: () => { switchTab('s-claude'); toast('ok', '已新建会话', '已在当前项目目录启动 Claude Code'); } },
        { icon: 'terminal', label: '在此目录打开终端', fn: () => switchTab('s-ps') },
        { icon: 'folder', label: '在系统资源管理器中打开', fn: () => toast('info', '打开目录', 'D:\\' + el.dataset.ctxProj) },
        { sep: true },
        { icon: 'settings', label: '编辑项目与命令配置…', fn: () => openSettings('profiles') },
        { icon: 'trash', label: '移除项目…', danger: true, fn: () => openConfirm('移除项目？', `将从列表移除「${el.dataset.ctxProj}」，不会删除磁盘文件。`, '移除', true, () => toast('ok', '已移除项目', el.dataset.ctxProj)) },
      ]);
    }));
  }

  function sessionMenuItems(sid, tabId) {
    return [
      { icon: 'arrow-up', label: '在新标签打开', fn: () => switchTab(tabId) },
      { icon: 'pin', label: '固定标签', fn: () => toast('ok', '已固定标签', '固定后关闭其他标签时不会关闭它') },
      { icon: 'edit', label: '重命名会话…', fn: () => openPromptDialog('重命名会话', '输入新的会话显示名称', '修复 PTY 断线重连', v => toast('ok', '已重命名', v)) },
      { sep: true },
      { icon: 'terminal', label: '在分屏中查看', fn: () => { switchTab('s-ps'); setSplit('2x1'); } },
      { icon: 'files', label: '导出会话为 Markdown', fn: () => toast('ok', '导出成功', '会话记录已导出到桌面 markdown 文件') },
      { sep: true },
      { icon: 'x', label: '关闭会话标签', danger: true, fn: () => toast('info', '已关闭会话', '后台 PTY 会话将在空闲回收后自动结束') },
    ];
  }

  /* ── 标签栏与视图切换 ── */
  function renderTabs() {
    let tabs = S.tabs.slice();
    if (S.tasksTabOpen) tabs.push({ id: 'tab-tasks', kind: 'tasks', icon: 'clock', title: '定时任务', count: 0 });
    $('#tabTrack').innerHTML = tabs.map(t => {
      const att = (t.id === 's-claude' && S.approvals.claude.state === 'pending') || (t.id === 's-codex' && S.approvals.codex.state === 'pending');
      const dotCls = att ? 'att' : 'run';
      return `<div class="tab-pill ${t.id === S.activeTab ? 'active' : ''}" data-tid="${t.id}" role="tab" aria-selected="${t.id === S.activeTab}" tabindex="0">
        ${t.kind === 'chat' ? `<span class="t-dot ${dotCls}"></span>` : icon(t.icon, 12)}
        <span>${t.title}</span>
        ${t.count ? `<span class="cnt">${t.count}</span>` : ''}
        <button class="tx" title="关闭标签" data-close="${t.id}">${icon('x', 11)}</button>
      </div>`;
    }).join('') + `<button class="tab-pill" id="tabPlusBtn" title="新建标签">${icon('plus', 13)}</button>`;

    $$('#tabTrack .tab-pill[data-tid]').forEach(el => {
      el.onclick = e => { if (e.target.closest('[data-close]')) return; switchTab(el.dataset.tid); };
      el.oncontextmenu = e => {
        e.preventDefault();
        openContextMenu(e.clientX, e.clientY, [
          { icon: 'pin', label: '固定标签', fn: () => toast('ok', '标签已固定') },
          { icon: 'columns', label: '在分屏中打开', fn: () => { switchTab('s-ps'); setSplit('2x1'); } },
          { sep: true },
          { icon: 'x', label: '关闭标签', fn: () => closeTab(el.dataset.tid) },
          { icon: 'x', label: '关闭其他标签', fn: () => closeOtherTabs(el.dataset.tid) },
        ]);
      };
    });
    $$('#tabTrack [data-close]').forEach(b => b.onclick = e => { e.stopPropagation(); closeTab(b.dataset.close); });
    $('#tabPlusBtn').onclick = () => switchTab('s-ps');
  }

  function closeTab(id) {
    if (id === 'tab-tasks') { S.tasksTabOpen = false; if (S.activeTab === id) switchTab('s-claude'); else renderTabs(); return; }
    if (S.tabs.length <= 1) { toast('warn', '至少保留一个标签'); return; }
    S.tabs = S.tabs.filter(t => t.id !== id);
    if (S.activeTab === id) switchTab(S.tabs[0].id);
    else renderTabs();
  }
  function closeOtherTabs(id) {
    const keep = S.tabs.find(t => t.id === id);
    if (!keep) return;
    S.tabs = [keep];
    switchTab(id);
  }

  function switchTab(id) {
    S.activeTab = id;
    if (id === 'tab-tasks') {
      showView('tasks');
      $('#crumbSession').textContent = '定时任务';
      $('#runBar').style.display = '';
    } else {
      const t = S.tabs.find(x => x.id === id);
      if (!t) { switchTab('s-claude'); return; }
      $('#crumbSession').textContent = t.title;
      $('#runBar').style.display = t.kind === 'chat' ? '' : 'none';
      if (t.kind === 'chat') { showView('chat'); renderChat(id === 's-codex' ? 'codex' : 'claude'); }
      else if (t.kind === 'term') { showView('term'); renderSingleTerm('ps'); renderSplitIfNeeded(); }
      else if (t.kind === 'diff') { showView('diff'); renderDiff(); }
    }
    $('#topModelBtn').style.display = S.size === 'phone' ? 'none' : (id.startsWith('s-claude') || id === 's-codex' || id === 's-ps' ? '' : 'none');
    renderTabs();
    renderTree();
  }
  function showView(name) {
    ['chat', 'term', 'diff', 'tasks', 'mine'].forEach(v => $('#v-' + v).classList.toggle('active', v === name));
    const isSubPage = name === 'mine';
    $('#mainTop').style.display = isSubPage ? 'none' : '';
  }

  function openTasksTab() {
    S.tasksTabOpen = true;
    switchTab('tab-tasks');
    renderTasksPage();
  }

  /* ── 对话内容 ── */
  function approvalHTML(key) {
    const a = S.approvals[key];
    const cls = a.state === 'approved' ? 'ok' : a.state === 'rejected' ? 'rej' : '';
    const head = a.state === 'pending' ? `${a.tool} · 请求你的许可` : a.state === 'approved' ? `${a.tool} · 已允许执行` : `${a.tool} · 已拒绝`;
    return `<div class="ap-card ${cls}" id="ap-${key}">
      <div class="ap-hd"><span class="ap-ic">${icon(a.state === 'pending' ? 'zap' : a.state === 'approved' ? 'check' : 'x', 15)}</span><span>${head}</span>${a.state === 'pending' ? '<span class="ap-st-tag">等待确认</span>' : ''}</div>
      <div class="ap-cmd"><span>$ ${esc(a.cmd)}</span><button class="icon-btn" style="width:24px;height:24px" data-copy-cmd="${esc(a.cmd)}" title="复制命令">${icon('copy', 12)}</button></div>
      ${a.state === 'pending' ? `<div class="ap-why">${a.why}</div>
        <div class="ap-btns">
          <button class="btn sm primary" data-ap="${key}" data-act="ok">允许一次</button>
          <button class="btn sm" data-ap="${key}" data-act="all">本会话不再询问</button>
          <button class="btn sm danger" data-ap="${key}" data-act="no">拒绝</button>
          <span class="ap-kbd-hint" style="margin-left:auto;font-size:11px;color:var(--text-3)">快捷键 Alt+A 允许</span>
        </div>` : a.state === 'approved' ? `<div class="ap-out">${a.out}</div>` : `<div style="font-size:12px;color:var(--text-2)">已拒绝该操作。Agent 将调整方案或向你询问替代命令。</div>`}
    </div>`;
  }

  function bindApproval(scope) {
    $$('[data-ap]', scope).forEach(b => b.onclick = () => {
      const a = S.approvals[b.dataset.ap];
      if (a.state !== 'pending') return;
      if (b.dataset.act === 'no') {
        a.state = 'rejected';
        toast('warn', '已拒绝工具调用', 'Agent 将换一种方式继续');
      } else {
        a.state = 'approved';
        a.out = a.tool === 'Bash'
          ? 'Compiling terminal-buddy v1.4.2 ...\n    test terminal::replay_after_reconnect ... ok\n    test terminal::concurrent_write_seq ... ok\ntest result: ok. 24 passed; 0 failed (1.84s)'
          : '✓ 已写入 SettingsPage.tsx 等 3 个文件（+186 −240）\n✓ tsc --noEmit 类型检查通过';
        toast('ok', '已授权执行', a.tool === 'Bash' ? 'cargo test 运行完成：24 个测试全部通过' : '文件已写入，类型检查通过');
      }
      renderChat(b.dataset.ap);
      $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight;
      renderTree(); updateBadges(); renderTabs();
    });
    $$('[data-copy-cmd]', scope).forEach(b => b.onclick = () => { try { navigator.clipboard.writeText(b.dataset.copyCmd); } catch (_) {} toast('info', '已复制命令'); });
  }

  function renderChat(mode) {
    const flow = $('#chatFlow');
    flow.style.maxWidth = S.chatMaxW + 'px';
    if (mode === 'codex') {
      flow.innerHTML = `
        <div class="msg-user">把设置中心改成左侧分组导航，保留原有的所有配置项和搜索过滤，样式简洁一点。</div>
        <div class="ai-block">
          <div class="ai-head"><span class="ai-orb">${icon('bot', 14)}</span>Codex<span class="ai-model">GPT-5.3 Codex</span><span class="ai-time">14:10</span></div>
          <div class="tools-card">
            <div class="tc-head">${icon('code', 13)}<span>读取 SettingsPage.tsx 与样式表</span><span class="tc-time">2 个工具</span></div>
            <div class="tool-row"><span class="t-badge">Read</span><span class="t-path">src/components/settings/SettingsPage.tsx</span><span class="t-res">460 行</span><span class="t-ok">${icon('check', 12)}</span></div>
            <div class="tool-row"><span class="t-badge">Grep</span><span class="t-path">settings-sections.css · settings-layout</span><span class="t-res">8 处匹配</span><span class="t-ok">${icon('check', 12)}</span></div>
          </div>
          <div class="prose"><p>已确认全部 <strong>8 个配置分组</strong>。我会把弹窗宽度从 760px 调整为 920px，左侧加入分组锚点导航，右侧保持滚动定位与搜索高亮。接下来需要写入主布局文件：</p></div>
          ${approvalHTML('codex')}
        </div>`;
    } else {
      flow.innerHTML = `
        <div class="msg-user">Windows 下 SSH 断开再重连后，原来的 claude 会话会丢输出。帮我看下 sessionRestore 和 terminal_service 这块，不要改 portable-pty-patched 补丁层，先给出最小修复并跑测试验证。</div>
        <div class="ai-block">
          <div class="ai-head"><span class="ai-orb">✦</span>Claude Code<span class="ai-model">${MODELS[S.modelIdx]} · 自动编辑</span><span class="ai-time">14:32:08</span></div>
          <div class="think-pill" id="thinkPill">${icon('sparkles', 12)}<span>已深度思考 12 秒 · 阅读了 4 个相关文件</span>${icon('chevron-down', 12)}</div>
          <div class="think-body" id="thinkBody">对比 reconcileBackendSessions 与 attach_terminal 调用顺序：WebSocket 重连回调直接覆盖了 PTY 句柄，但未携带 lastSeq 请求后端环形缓冲的增量字节；同时前端在 xterm 挂载完成前就把 starting 置为 false，导致早期字节被丢弃。属于时序与游标缺失问题，无需改动 PTY 补丁层。</div>

          <div class="tools-card" id="toolsCard">
            <div class="tc-head" id="toolsHead">${icon('code', 13)}<span>执行了 3 个工具</span><span class="tag purple" style="margin-left:4px">Read ×2 · Edit ×1</span><span class="tc-time">耗时 4.2s</span></div>
            <div id="toolsRows">
              <div class="tool-row"><span class="t-badge">Read</span><span class="t-path">src/services/sessionRestore.ts</span><span class="t-res">读取 214 行</span><span class="t-ok">${icon('check', 12)}</span></div>
              <div class="tool-row"><span class="t-badge">Grep</span><span class="t-path">reconnect | scrollback | buffer</span><span class="t-res">12 处匹配</span><span class="t-ok">${icon('check', 12)}</span></div>
              <div class="tool-row"><span class="t-badge">Edit</span><span class="t-path">src-tauri/src/services/terminal_service.rs</span><span class="st-a">+54</span><span class="st-d">−12</span><span class="t-ok">${icon('check', 12)}</span></div>
            </div>
          </div>

          <div class="prose">
            <p><strong>根因找到了：</strong>重连时 <code>reconcileBackendSessions</code> 覆盖了会话句柄，但前端恢复标签时漏掉了后端环形缓冲区的增量回放。</p>
            <ol>
              <li><code>attach_terminal</code> 增加 <code>since_seq</code> 入参并返回增量字节（见下方改动片段）。</li>
              <li><span class="flink" data-open-diff="src/services/sessionRestore.ts">sessionRestore.ts</span> 先挂载 xterm 再按序回放缓冲，最后清除 <code>starting</code> 标记。</li>
              <li>补一个断线重连场景的 Rust 单元测试。</li>
            </ol>
          </div>

          <div class="code-card">
            <div class="cc-head"><span>sessionRestore.ts · 关键片段</span><button id="copyCodeBtn">${icon('copy', 12)}复制</button></div>
            <div class="cc-pre"><span class="c-kw">const</span> replayMap = <span class="c-kw">await</span> <span class="c-fn">fetchTerminalReplayBatch</span>(
  savedTabs.map((t) =&gt; ({ id: t.id, lastSeq: t.lastSeq ?? <span class="c-str">0</span> })),
);</div>
          </div>

          <div class="todo-card">
            <div class="td-hd"><span>任务清单</span><span>已完成 2 / 3</span></div>
            <div class="td-bar"><i style="width:66%"></i></div>
            <div class="td-li done"><span class="ck">✓</span>定位重连后增量输出丢失的根因</div>
            <div class="td-li done"><span class="ck">✓</span>实现 attach 增量回放与前端时序对齐</div>
            <div class="td-li now"><span class="ck"></span>运行 cargo test 验证重连与并发写入</div>
          </div>

          ${approvalHTML('claude')}

          <div class="ch-card">
            <div class="ch-hd">${icon('diff', 14)}本轮已修改 2 个文件<span class="st-a">+96</span><span class="st-d">−18</span><button class="btn sm soft-accent" style="margin-left:auto" id="viewAllDiffBtn">查看全部变更 →</button></div>
            <div class="ch-row" data-open-diff="src/services/sessionRestore.ts">${icon('file', 13)}<span class="p">src/services/sessionRestore.ts</span><span class="st-a">+42</span><span class="st-d">−6</span><span class="mini-diffbar"><i class="a" style="flex:7"></i><i class="d" style="flex:1"></i></span></div>
            <div class="ch-row" data-open-diff="src-tauri/src/services/terminal_service.rs">${icon('file', 13)}<span class="p">src-tauri/src/services/terminal_service.rs</span><span class="st-a">+54</span><span class="st-d">−12</span><span class="mini-diffbar"><i class="a" style="flex:4.5"></i><i class="d" style="flex:1"></i></span></div>
          </div>
        </div>`;
      $('#thinkPill').onclick = () => {
        const b = $('#thinkBody');
        const open = b.classList.toggle('open');
        $('#thinkPill').querySelector('.ic:last-child').style.transform = open ? 'rotate(180deg)' : '';
      };
      $('#toolsHead').onclick = () => { const r = $('#toolsRows'); r.style.display = r.style.display === 'none' ? '' : 'none'; };
      $('#copyCodeBtn').onclick = () => toast('ok', '代码已复制到剪贴板');
      $('#viewAllDiffBtn').onclick = () => switchTab('s-git');
      $$('#chatFlow [data-open-diff]').forEach(el => el.onclick = () => openDiffFile(el.dataset.openDiff));
    }
    bindApproval(flow);
    updateBadges();
    requestAnimationFrame(() => { const sc = $('#chatScroll'); sc.scrollTop = sc.scrollHeight; });
  }

  function scrollChatToApproval() {
    const key = S.approvals.claude.state === 'pending' ? 'ap-claude' : S.approvals.codex.state === 'pending' ? 'ap-codex' : null;
    if (key && $('#' + key)) $('#' + key).scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  $('#sbAttBtn').onclick = () => {
    switchMobileTabSafe('chat');
    switchTab(S.approvals.claude.state === 'pending' ? 's-claude' : 's-codex');
    setTimeout(scrollChatToApproval, 80);
  };

  /* 发送消息与流式回复 */
  function sendChatMessage() {
    const inp = $('#chatInput');
    const text = inp.value.trim();
    if (!text) return;
    if (S.activeTab === 's-codex' || !S.activeTab.startsWith('s-claude')) switchTab('s-claude');
    inp.value = '';
    const flow = $('#chatFlow');
    flow.insertAdjacentHTML('beforeend', `<div class="msg-user">${esc(text)}</div>`);
    const id = 'stream-' + Date.now();
    flow.insertAdjacentHTML('beforeend', `<div class="ai-block" id="${id}"><div class="ai-head"><span class="ai-orb">✦</span>Claude Code<span class="ai-model">${MODELS[S.modelIdx]}</span></div><div class="prose" id="${id}-p"></div></div>`);
    S.busy = true;
    renderComposerRight();
    const full = S.planMode
      ? `已收到。当前处于 Plan 模式，我会先给出实施计划供你确认：\n1. 梳理「${text.slice(0, 18)}」相关的调用链与现有测试；\n2. 列出最小改动文件与风险点；\n3. 等你确认后再修改代码并运行验证。`
      : `收到！我会先检查当前未提交改动，把「${text.slice(0, 24)}」纳入修复范围，补充对应的边界测试后执行 cargo test --lib 验证，完成后在这里汇总结果。`;
    const p = document.getElementById(id + '-p');
    let i = 0;
    clearInterval(S.streamTimer);
    S.streamTimer = setInterval(() => {
      i += 2;
      p.textContent = full.slice(0, i) + (i < full.length ? '▍' : '');
      $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight;
      if (i >= full.length) { clearInterval(S.streamTimer); S.busy = false; renderComposerRight(); }
    }, 28);
    $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight;
  }
  function stopStream() {
    clearInterval(S.streamTimer);
    S.busy = false;
    renderComposerRight();
    $$('#chatFlow .prose').forEach(p => { if (p.textContent.endsWith('▍')) p.textContent = p.textContent.slice(0, -1) + '（已停止生成）'; });
    toast('warn', '已停止生成');
  }
  function renderComposerRight() {
    const r = $('#composerRight');
    r.innerHTML = `<span class="ctx-pill" title="上下文窗口 76.4k / 200k"><svg class="ring-mini" viewBox="0 0 18 18"><circle cx="9" cy="9" r="7" stroke="var(--fill-active)"/><circle cx="9" cy="9" r="7" stroke="var(--accent)" stroke-dasharray="44" stroke-dashoffset="27" stroke-linecap="round"/></svg>38%</span>` +
      (S.busy
        ? `<button class="btn sm" id="steerBtn" title="不打断当前输出，补充一句指令">${icon('zap', 12)}插话</button><button class="d-stop" id="stopBtn">${icon('square', 12)}停止</button>`
        : `<button class="d-send" id="sendMsgBtn" title="发送">${icon('arrow-up', 17)}</button>`);
    const sb = $('#sendMsgBtn'); if (sb) sb.onclick = sendChatMessage;
    const st = $('#stopBtn'); if (st) st.onclick = stopStream;
    const sw = $('#steerBtn'); if (sw) sw.onclick = () => {
      const inp = $('#chatInput');
      if (!inp.value.trim()) { inp.focus(); toast('info', '插话模式', '输入补充说明后按 Enter，Agent 会在当前步骤后采纳'); return; }
      const t = inp.value.trim(); inp.value = '';
      $('#chatFlow').insertAdjacentHTML('beforeend', `<div class="tag blue" style="align-self:flex-end;padding:4px 11px">⚡ 插话已排队：${esc(t)}</div>`);
      $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight;
    };
  }
  $('#sendMsgBtn').onclick = sendChatMessage;
  $('#chatInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChatMessage(); }
  });
  $('#chatInput').addEventListener('input', e => {
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(160, Math.max(44, e.target.scrollHeight)) + 'px';
  });
  $('#planToggleBtn').onclick = () => {
    S.planMode = !S.planMode;
    $('#planToggleBtn').classList.toggle('plan-on', S.planMode);
    $('#planToggleBtn').innerHTML = (S.planMode ? '✦ Plan 模式' : 'Plan');
  };
  document.querySelector('[data-rm-chip]').onclick = (e) => { e.target.closest('.f-chip').remove(); };
  const sc = $('#chatScroll');
  sc.addEventListener('scroll', () => {
    const far = sc.scrollHeight - sc.scrollTop - sc.clientHeight > 180;
    $('#scrollBottomBtn').classList.toggle('show', far);
  });
  $('#scrollBottomBtn').onclick = () => { sc.scrollTo({ top: sc.scrollHeight, behavior: 'smooth' }); };
  // 拖拽悬停视觉演示
  $('#composerDock').addEventListener('dragover', e => { e.preventDefault(); $('#composerDock').classList.add('drag-over'); });
  $('#composerDock').addEventListener('dragleave', () => $('#composerDock').classList.remove('drag-over'));
  $('#composerDock').addEventListener('drop', e => { e.preventDefault(); $('#composerDock').classList.remove('drag-over'); toast('ok', '已添加文件引用'); });

  /* ── 终端与分屏 ── */
  function lineRow(pair) {
    const cls = { cmd: 'cmd', dim: 'dim', ok: 'ok', warn: 'warn', info: 'info', err: 'err', '': '' }[pair[0]] || '';
    return `<div class="tl ${cls}">${esc(pair[1]) || '&nbsp;'}</div>`;
  }
  function renderSingleTerm(kind) {
    if (kind !== 'ssh' && $('#termLinesBox').dataset.kind === 'ssh') {
      // 切回本地 PowerShell 时恢复本地输出
    }
    $('#termLinesBox').dataset.kind = kind;
    $('#termLinesBox').innerHTML = (kind === 'ssh' ? AU.termSSH : AU.termMain).map(lineRow).join('');
    $('#termTitleTxt').textContent = kind === 'ssh' ? 'SSH · root@10.20.0.15:22 · api-gateway' : 'PowerShell 7 · D:\\terminal-buddy';
    $('#termInputMain').parentElement.firstElementChild.textContent = kind === 'ssh' ? 'root@prod-gw-01:~#' : 'PS D:\\terminal-buddy>';
    $('#termSingle').scrollTop = 99999;
  }
  function termEcho(text, cls) {
    $('#termLinesBox').insertAdjacentHTML('beforeend', `<div class="tl ${cls || ''}">${esc(text)}</div>`);
    $('#termSingle').scrollTop = 99999;
  }
  $('#termInputMain').addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !e.target.value.trim()) return;
    const cmd = e.target.value.trim(); e.target.value = '';
    const isSSH = $('#termLinesBox').dataset.kind === 'ssh';
    termEcho((isSSH ? 'root@prod-gw-01:~# ' : 'PS D:\\terminal-buddy\\terminal-buddy> ') + cmd, 'cmd');
    if (cmd.startsWith('git log')) {
      termEcho('8d06ff94 chore: update ai_chat.rs, ai_catalog_service.rs 等 16 个文件', 'warn');
      termEcho('e26e7ef5 chore: update SessionChangedFilesCard.tsx 等 5 个文件', 'warn');
      termEcho('97c32605 feat(chat): add terminal handoff, cross-engine handoff, diff review feedback', 'warn');
    } else if (cmd.startsWith('git status')) {
      ['位于分支 feat/pty-reconnect', '尚未暂存以备提交的变更：', '    修改：     src/services/sessionRestore.ts', '    修改：     src-tauri/src/services/terminal_service.rs'].forEach((l, i) => termEcho(l, i < 2 ? '' : 'warn'));
    } else if (cmd.startsWith('cargo test')) {
      termEcho('test result: ok. 128 passed; 0 failed; finished in 2.31s', 'ok');
    } else if (cmd.startsWith('ls') || cmd === 'dir') {
      termEcho('AGENTS.md  android  DEPLOY_README.md  design  docs  scripts  terminal-buddy  xcj', 'info');
    } else {
      termEcho(`已执行命令（演示环境模拟输出，退出码 0）`, 'ok');
    }
  });

  function renderSplitIfNeeded() {
    if (S.splitMode === 'off') return;
    const g = $('#termSplit');
    g.className = 'split-grid ' + (S.splitMode === '2x1' ? 'g2' : 'g4');
    const cells = [
      { title: 'PS 7 · 本地构建 · 聚焦中', data: AU.termMain.slice(4, 13) },
      { title: 'SSH · root@10.20.0.15', data: AU.termSSH.slice(2) },
      { title: 'Codex CLI · 重构设置页', data: AU.termCodex },
      { title: 'Docker · gateway-dev 日志', data: AU.termDocker },
    ];
    const count = S.splitMode === '2x1' ? 2 : 4;
    let html = '';
    for (let i = 0; i < count; i++) {
      if (i === 3 && !S.filledBlank) {
        html += `<div class="split-blank" id="fillBlankSlot"><span style="width:34px;height:34px;border-radius:50%;background:var(--fill-active);display:grid;place-items:center">${icon('plus', 18)}</span><span>空分屏格 · 点击放入会话</span><span style="font-size:11px;color:var(--text-3)">拖入标签或选择正在运行的会话</span></div>`;
        continue;
      }
      const c = cells[i];
      html += `<div class="pane-cell ${S.focusedPane === i ? 'focused' : ''}" data-pane="${i}">
        <div class="pc-head"><span class="ind ${i === 0 ? 'run' : 'term'}" style="margin-top:0"></span><span>${c.title}</span><button class="x icon-btn" style="width:20px;height:20px" title="退出分屏格">${icon('x', 11)}</button></div>
        <div class="pc-body">${c.data.map(lineRow).join('')}</div>
      </div>`;
    }
    g.innerHTML = html;
    $$('.pane-cell', g).forEach(el => el.onclick = () => { S.focusedPane = +el.dataset.pane; renderSplitIfNeeded(); });
    const fb = $('#fillBlankSlot'); if (fb) fb.onclick = () => { S.filledBlank = true; renderSplitIfNeeded(); toast('ok', '已放入会话', 'Docker · gateway-dev 实时日志已加入第 4 分屏格'); };
  }
  function setSplit(mode) {
    S.splitMode = mode;
    $$('[data-split]').forEach(b => b.classList.toggle('active', b.dataset.split === mode));
    $('#termSingle').style.display = mode === 'off' ? '' : 'none';
    $('#termSplit').style.display = mode === 'off' ? 'none' : '';
    if (mode !== 'off') renderSplitIfNeeded();
  }
  $$('[data-split]').forEach(b => b.onclick = () => setSplit(b.dataset.split));
  $('#btnSplitQuick').onclick = () => {
    switchTab('s-ps');
    setSplit(S.splitMode === 'off' ? '2x1' : S.splitMode === '2x1' ? '2x2' : 'off');
  };
  $('#quickRunBtn').onclick = () => {
    switchTab('s-ps');
    setSplit('off');
    const cmd = $('#quickCmd').value;
    termEcho('PS D:\\terminal-buddy\\terminal-buddy> ' + cmd, 'cmd');
    termEcho('> 正在启动 ' + cmd + ' …', 'info');
    setTimeout(() => termEcho('✓ 进程已就绪，监听 http://127.0.0.1:1450（演示）', 'ok'), 700);
  };

  /* ── Git Diff ── */
  function openDiffFile(path) {
    S.diffFile = path;
    if (S.activeTab !== 's-git') switchTab('s-git');
    else renderDiff();
  }
  function renderDiff() {
    $('#diffFilesList').innerHTML = `<div class="df-hd"><span>更改 · ${AU.gitFiles.length}</span><span>+128 −34</span></div>` + AU.gitFiles.map(f => `
      <div class="df-row ${f.path === S.diffFile ? 'active' : ''}" data-df="${f.path}">
        <input type="checkbox" ${f.staged ? 'checked' : ''} data-stg="${f.path}" title="暂存此文件" style="accent-color:var(--accent)"/>
        <span class="df-name">${f.short}</span><span class="st-a" style="font-size:10px">+${f.add}</span><span class="st-d" style="font-size:10px">−${f.del}</span>
      </div>`).join('') + `<div class="df-hd" style="margin-top:10px"><span>已暂存</span></div>`;
    $$('#diffFilesList .df-row').forEach(row => row.onclick = e => {
      if (e.target.tagName === 'INPUT') return;
      S.diffFile = row.dataset.df;
      renderDiff();
    });
    $$('#diffFilesList [data-stg]').forEach(cb => cb.onchange = () => {
      const f = AU.gitFiles.find(x => x.path === cb.dataset.stg);
      if (f) f.staged = cb.checked;
    });
    const f = AU.gitFiles.find(x => x.path === S.diffFile) || AU.gitFiles[0];
    $('#diffFileTitle').textContent = f.path;
    $('#diffStatA').textContent = '+' + f.add;
    $('#diffStatD').textContent = '−' + f.del;
    const lines = AU.diffs[f.path] || AU.diffs.default;
    let oldL = 84, newL = 84;
    $('#diffCodeBody').innerHTML = lines.map(l => {
      const cls = l.t === 'add' ? 'add' : l.t === 'del' ? 'del' : l.t === 'meta' ? 'meta' : 'ctx';
      const sgn = l.t === 'add' ? '+' : l.t === 'del' ? '−' : ' ';
      let ln = '';
      if (l.t !== 'meta') { ln = l.t === 'add' ? String(newL) : String(oldL); }
      if (l.t === 'ctx' || l.t === 'del') oldL++;
      if (l.t === 'ctx' || l.t === 'add') newL++;
      return `<div class="dl ${cls}"><span class="ln">${ln}</span><span class="sg">${l.t === 'meta' ? '' : sgn}</span><span>${esc(l.s)}</span></div>`;
    }).join('');
  }
  $('#aiReviewDiffBtn').onclick = () => { const b = $('#aiReviewBox'); b.style.display = b.style.display === 'none' ? 'block' : 'none'; };
  $('#genCommitBtn').onclick = () => { $('#commitInput').value = 'fix(terminal): replay incremental scrollback on SSH reconnect by lastSeq'; toast('ok', '已生成提交说明', '基于当前 5 个变更文件自动生成'); };
  $('#doCommitBtn').onclick = () => toast('ok', '提交成功', '已提交到本地分支 feat/pty-reconnect');
  $('#doPushBtn').onclick = () => toast('ok', '已推送到远端', 'origin/feat/pty-reconnect 已更新（演示）');
  $('#openInTermBtn').onclick = () => switchTab('s-ps');

  /* ── 右侧历史与文件 ── */
  function renderSide() {
    const box = $('#sideContent');
    if (S.sideTab === 'history') {
      box.innerHTML = `<div style="display:flex;gap:5px;margin-bottom:8px">${['全部', 'Claude', 'Codex', 'Antigravity'].map((x, i) => `<button class="pill-chip ${i === 0 ? 'active' : ''}" style="font-size:11px;padding:3px 9px">${x}</button>`).join('')}</div>` +
        AU.history.map(g => `<div class="r-label">${g.group}</div>` + g.items.map(h => `
          <div class="h-card ${h.active ? 'active' : ''}" data-hist="${h.provider}">
            <div class="t">${h.title}</div>
            <div class="m">${h.name} · ${h.time} · ${h.tokens}</div>
          </div>`).join('')).join('') +
        `<div class="tele-card"><div class="ring-row">
          <svg class="ring-lg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="19" stroke="var(--fill-active)"/><circle cx="24" cy="24" r="19" stroke="var(--accent)" stroke-dasharray="119" stroke-dashoffset="74" stroke-linecap="round"/></svg>
          <div><div style="font-weight:700;font-size:13px">上下文已用 38%</div><div style="font-size:11px;color:var(--text-3)">76.4k / 200k tokens · 缓存命中 91%</div></div>
        </div></div>`;
      $$('#sideContent .pill-chip').forEach(b => b.onclick = () => { $$('#sideContent .pill-chip').forEach(x => x.classList.remove('active')); b.classList.add('active'); toast('info', '历史筛选', '按 ' + b.textContent + ' 过滤历史会话'); });
      $$('#sideContent [data-hist]').forEach(el => el.onclick = () => { switchTab(el.dataset.hist === 'codex' ? 's-codex' : 's-claude'); toast('info', '已恢复到该历史会话'); });
    } else {
      box.innerHTML = `<div class="r-label" style="margin-top:2px">项目文件树</div>` +
        AU.filesTree.map(f => `<div style="padding:5px 8px;padding-left:${8 + (f.depth || 0) * 12}px;font-size:12px;color:var(--text-2);display:flex;align-items:center;gap:6px;border-radius:8px" class="ft-row">
          ${icon(f.type === 'dir' ? 'folder' : 'file', 12)}<span class="mono" style="font-size:11.5px;flex:1">${f.name}</span>${f.changed ? `<span class="st-a" style="font-size:10px">${f.changed}</span>` : ''}</div>`).join('') +
        `<div class="r-label">未提交变更 (${AU.gitFiles.length})</div>` +
        AU.gitFiles.map(f => `<div class="h-card" data-gf="${f.path}" style="padding:8px 10px;display:flex;align-items:center;gap:7px">
          <span style="font:700 10px var(--mono);color:${f.status === 'A' ? 'var(--green)' : 'var(--amber-text)'}">${f.status}</span><span class="mono" style="font-size:11px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${f.short}</span><span class="st-a" style="font-size:10px">+${f.add}</span></div>`).join('');
      $$('#sideContent [data-gf]').forEach(el => el.onclick = () => openDiffFile(el.dataset.gf));
      $$('#sideContent .ft-row').forEach(el => el.onclick = () => toast('info', '在编辑器打开', '文件预览标签已在工作区打开'));
    }
  }
  $$('#sideSeg button').forEach(b => b.onclick = () => {
    S.sideTab = b.dataset.sp;
    $$('#sideSeg button').forEach(x => x.classList.toggle('active', x === b));
    renderSide();
  });

  /* ── 定时任务页 ── */
  function renderTasksPage() {
    const box = $('#tasksPageBox');
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;flex-wrap:wrap;gap:10px">
        <div><div style="font-size:18px;font-weight:800;letter-spacing:-.3px">定时任务</div><div style="font-size:12px;color:var(--text-3)">按 Cron 计划在指定终端或 AI 会话中自动执行任务，应用最小化到托盘时也会运行</div></div>
        <div style="display:flex;gap:8px"><button class="btn" id="taskFilterBtn">筛选：全部 ▾</button><button class="btn primary" id="newTaskBtn">${icon('plus', 14)}新建定时任务</button></div>
      </div>
      <div class="kpi-row">
        <div class="kpi-card"><div class="kpi-l"><span>已启用任务</span>${icon('clock', 14)}</div><div class="kpi-v">${S.tasks.filter(t => t.status !== 'paused').length}<span style="font-size:13px;color:var(--text-3);font-weight:500"> / ${S.tasks.length}</span></div><div class="kpi-s">含 1 个暂停中的周任务</div></div>
        <div class="kpi-card"><div class="kpi-l"><span>当前活动</span><span class="ind run" style="margin:0"></span></div><div class="kpi-v">2</div><div class="kpi-s" style="color:var(--green)">正在后台会话中执行</div></div>
        <div class="kpi-card"><div class="kpi-l"><span>今日已执行</span>${icon('check-circle', 14)}</div><div class="kpi-v">18</div><div class="kpi-s">成功率 94.4% · 17 成功 1 失败</div></div>
        <div class="kpi-card"><div class="kpi-l"><span>最近下次触发</span>${icon('zap', 14)}</div><div class="kpi-v" style="font-size:22px">3 分钟后</div><div class="kpi-s">开发服务器健康检查</div></div>
      </div>
      <div class="task-grid">
        ${S.tasks.map((t, i) => {
          const tagMap = { running: ['green', '运行正常'], ok: ['blue', '已启用'], paused: ['gray', '已暂停'], error: ['amber', '上次失败'] };
          const [tc, tl] = tagMap[t.status] || tagMap.ok;
          return `<div class="task-card">
            <div class="tk-hd"><span class="tag ${tc}">${tl}</span><span class="tk-title">${t.name}</span><button class="switch ${t.status !== 'paused' ? 'on' : ''}" data-task-toggle="${i}" title="启用/暂停"></button></div>
            <div class="tk-meta"><span class="cron-pill">${t.cron}</span><span>${t.human}</span></div>
            <div style="font-size:12px;color:var(--text-2)">${icon('terminal', 12)} 执行目标：${t.target}</div>
            ${S.expandedTaskRuns.has(i) ? `<div style="border-radius:11px;background:var(--inset-bg);padding:8px 11px;font:11px/1.7 var(--mono);color:var(--text-2)"><div style="color:var(--green)">✓ 14:25:00 exit 0 · 耗时 12.4s</div><div style="color:var(--green)">✓ 14:20:00 exit 0 · 耗时 11.8s</div><div style="color:var(--red)">✕ 14:10:00 exit 1 · 1 处错误</div></div>` : ''}
            <div class="tk-ft"><span class="tk-next">${t.last} · 下次 ${t.next}</span><div class="tk-btns"><button class="btn tiny" data-task-runs="${i}">记录</button><button class="btn tiny soft-accent" data-task-run="${i}">${icon('play', 10)}立即运行</button></div></div>
          </div>`;
        }).join('')}
      </div>`;
    $('#newTaskBtn').onclick = openNewTaskDialog;
    $('#taskFilterBtn').onclick = (e) => openMenu(e.currentTarget, `<div class="pm-title">筛选定时任务</div><button class="pm-item selected">全部任务<span class="sub">${S.tasks.length}</span></button><button class="pm-item">仅运行正常</button><button class="pm-item">仅已暂停</button><button class="pm-item">上次执行失败</button>`, m => { m.querySelectorAll('.pm-item').forEach(b => b.onclick = () => { $('#taskFilterBtn').textContent = '筛选：' + b.textContent.replace(/\d+$/, '') + ' ▾'; closeMenus(); }); });
    $$('[data-task-toggle]', box).forEach(b => b.onclick = () => {
      const t = S.tasks[+b.dataset.taskToggle];
      t.status = t.status === 'paused' ? 'ok' : 'paused';
      renderTasksPage();
      toast(t.status === 'paused' ? 'warn' : 'ok', t.status === 'paused' ? '任务已暂停' : '任务已启用', t.name);
    });
    $$('[data-task-runs]', box).forEach(b => b.onclick = () => {
      const i = +b.dataset.taskRuns;
      S.expandedTaskRuns.has(i) ? S.expandedTaskRuns.delete(i) : S.expandedTaskRuns.add(i);
      renderTasksPage();
    });
    $$('[data-task-run]', box).forEach(b => b.onclick = () => {
      const t = S.tasks[+b.dataset.taskRun];
      toast('info', '正在后台执行', t.name + ' 已开始运行，完成后会推送通知');
      setTimeout(() => toast('ok', '定时任务执行完成', t.name + ' · 退出码 0'), 1800);
    });
  }

  function openNewTaskDialog() {
    openModalCard(`<div class="dialog-title">新建定时任务</div>
      <div style="display:flex;flex-direction:column;gap:12px;margin:14px 0 20px">
        <div><label style="font-size:12px;color:var(--text-2)">任务名称</label><input class="text-in" id="ntName" value="夜间依赖安装与构建" style="margin-top:5px"/></div>
        <div>
          <label style="font-size:12px;color:var(--text-2)">执行频率</label>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0" id="ntPresets">
            <button class="pill-chip" data-cron="*/5 * * * *">每 5 分钟</button>
            <button class="pill-chip" data-cron="0 * * * *">每小时</button>
            <button class="pill-chip active" data-cron="0 2 * * *">每天 02:00</button>
            <button class="pill-chip" data-cron="0 9 * * 1">每周一 09:00</button>
          </div>
          <input class="text-in mono" id="ntCron" value="0 2 * * *" />
        </div>
        <div><label style="font-size:12px;color:var(--text-2)">目标会话与命令</label><input class="text-in" value="PowerShell 7 · pnpm install && pnpm build" style="margin-top:5px"/></div>
      </div>`, '创建定时任务', () => {
        const cron = $('#ntCron').value || '0 2 * * *';
        S.tasks.unshift({ name: $('#ntName').value || '未命名任务', cron, human: '自定义 Cron', target: 'PowerShell 7 · pnpm install && pnpm build', status: 'ok', next: '明天 02:00', last: '尚未执行' });
        renderTasksPage();
        toast('ok', '定时任务已创建', `将按 ${cron} 计划自动执行`);
      });
  }

  /* ── 设置中心（岛中岛） ── */
  function openSettings(section) {
    if (section) S.settingSection = section;
    closeModals();
    overlayRoot.insertAdjacentHTML('beforeend', `<div class="modal-backdrop" data-close-modal="1"></div><div class="settings-modal glass-float" id="settingsModalRoot"></div>`);
    renderSettingsNavAndPanel();
  }
  function renderSettingsNavAndPanel() {
    const root = $('#settingsModalRoot');
    if (!root) return;
    const q = S.settingQ.toLowerCase();
    const groupsHTML = AU.settingsGroups.map(g => {
      const items = g.items.filter(it => !q || it.label.toLowerCase().includes(q));
      if (!items.length) return '';
      return `<div class="sn-group-t"><span>${g.label}</span><span>${items.length}</span></div>` +
        items.map(it => `<button class="sn-item ${it.id === S.settingSection ? 'active' : ''}" data-ssec="${it.id}">${icon(it.icon, 15)}<span>${it.label}</span></button>`).join('');
    }).join('');
    root.innerHTML = `
      <div class="sm-top">
        <span class="sm-title">${icon('settings', 17)}设置中心 <span class="tag blue" style="margin-left:4px">极光浮岛风格</span></span>
        <div style="display:flex;align-items:center;gap:8px"><span style="font-size:11.5px;color:var(--text-3)" class="model-hide-m">Esc 关闭 · 所有更改自动保存</span><button class="icon-btn" id="closeSettingsBtn" title="关闭设置">${icon('x', 16)}</button></div>
      </div>
      <div class="sm-grid">
        <div class="sm-card settings-nav-card">
          <div class="sn-search nav-search" style="margin:0 2px 10px">${icon('search', 12)}<input id="smSearch" placeholder="搜索设置项…" value="${esc(S.settingQ)}"/></div>
          <div style="overflow-y:auto;flex:1" id="smNavList">${groupsHTML || '<div style="padding:20px;font-size:12px;color:var(--text-3)">未找到相关设置</div>'}</div>
        </div>
        <div class="sm-card settings-content-card"><div class="settings-scroll" id="smContentBox"><div class="sc-inner" id="smContent"></div></div></div>
      </div>`;
    $('#closeSettingsBtn').onclick = closeModals;
    $$('[data-close-modal]', overlayRoot).forEach(b => b.onclick = closeModals);
    const ss = $('#smSearch');
    ss.oninput = () => { S.settingQ = ss.value; const pos = ss.selectionStart; renderSettingsNavAndPanel(); const n = $('#smSearch'); n.focus(); n.setSelectionRange(pos, pos); };
    $$('#smNavList [data-ssec]').forEach(b => b.onclick = () => { S.settingSection = b.dataset.ssec; renderSettingsNavAndPanel(); });
    renderSettingPanel(S.settingSection);
  }

  function renderSettingPanel(id) {
    const box = $('#smContent');
    if (!box) return;
    const row = (t, d, ctrl) => `<div class="sc-row"><div><div class="sc-rt">${t}</div>${d ? `<div class="sc-rd">${d}</div>` : ''}</div>${ctrl}</div>`;
    const sw = (key, on) => `<button class="switch ${on ? 'on' : ''}" data-sw-key="${key}"></button>`;

    if (id === 'appearance') {
      box.innerHTML = `
        <div class="sc-title">外观设置</div><div class="sc-desc">主题、浮岛材质、极光氛围与性能降级选项 · 调整后实时作用于整个应用</div>
        <div class="sc-card">
          <div class="sc-row"><div><div class="sc-rt">极光皮肤模式</div><div class="sc-rd">对应皮肤 ID：aurora（深空暗夜）与 aurora-light（晨雾浅色）</div></div>
            <div style="display:flex;gap:6px"><button class="btn sm ${S.mode === 'night' ? 'soft-accent' : ''}" data-set-mode="night">${icon('moon', 13)}深空暗夜</button><button class="btn sm ${S.mode === 'mist' ? 'soft-accent' : ''}" data-set-mode="mist">${icon('sun', 13)}晨雾浅色</button></div>
          </div>
          <div class="hue-grid">
            ${[['aurora', '极光青紫', 'linear-gradient(135deg,#38BDF8,#818CF8,#C084FC)'], ['sunset', '日落霞光', 'linear-gradient(135deg,#FB923C,#F43F5E,#C084FC)'], ['emerald', '翡翠秘境', 'linear-gradient(135deg,#34D399,#2DD4BF,#38BDF8)'], ['glacier', '冰川蓝调', 'linear-gradient(135deg,#60A5FA,#38BDF8,#67E8F9)']].map(([k, name, g]) => `
              <div class="hue-card ${S.hue === k ? 'active' : ''}" data-set-hue="${k}"><div class="hue-swatch" style="background:${g}"></div><div class="hue-name">${name}</div></div>`).join('')}
          </div>
        </div>
        <div class="sc-card">
          <div class="sc-rt" style="padding-top:12px">浮岛玻璃质感</div>
          <div class="sc-row"><div style="flex:1;padding-right:14px"><div class="sc-rt" id="alphaValLabel">浮岛不透明度 · ${S.alpha}%</div><div class="sc-rd">值越低越通透；低于 58% 时建议配合 20px 以上模糊保证文字对比度</div><div style="margin-top:8px"><input type="range" id="alphaRange" min="45" max="96" value="${S.alpha}"/></div></div></div>
          <div class="sc-row"><div style="flex:1;padding-right:14px"><div class="sc-rt" id="blurValLabel">背景模糊半径 · ${S.blur}px</div><div class="sc-rd">只作用于 3–4 个外层浮岛，内部卡片叠加半透明底色，避免 GPU 合成层过载</div><div style="margin-top:8px"><input type="range" id="blurRange" min="0" max="34" value="${S.blur}"/></div></div></div>
          ${row('背景极光缓慢漂移', '开启后环境色块每 30 秒缓慢呼吸漂移；关闭或系统开启减少动态效果时静止', sw('drift', S.drift))}
          ${row('低负载纯色模式（省电）', '关闭 backdrop-filter 模糊并将浮岛不透明度提升至 95%，适合远程桌面或集显设备', sw('lowPerf', S.lowPerf))}
        </div>
        <div class="sc-card">
          <div class="sc-rt" style="padding-top:12px">布局与工作区</div>
          <div class="radio-cards">
            <div class="radio-card active"><div class="rc-preview"><i style="left:6px;top:6px;width:34px;height:44px;border-radius:6px;background:var(--fill-active)"></i><i style="left:46px;top:6px;right:6px;height:44px;border-radius:6px;background:var(--active-grad);border:1px solid var(--stroke-1)"></i></div><div class="rc-t">统一工作区群岛（推荐）</div><div class="rc-d">项目会话树 + 胶囊标签主岛 + 右侧上下文岛</div></div>
            <div class="radio-card" id="classicSchemeCard"><div class="rc-preview"><i style="left:6px;top:6px;bottom:6px;width:14px;border-radius:4px;background:var(--fill-active)"></i><i style="left:24px;top:6px;width:28px;bottom:6px;border-radius:4px;background:var(--fill-soft)"></i><i style="left:56px;top:6px;right:6px;bottom:6px;border-radius:4px;background:var(--active-grad)"></i></div><div class="rc-t">经典多栏模式</div><div class="rc-d">保留活动栏 + 文件/Git/历史并列面板</div></div>
          </div>
        </div>`;
      $$('[data-set-mode]', box).forEach(b => b.onclick = () => { setMode(b.dataset.setMode); renderSettingPanel('appearance'); });
      $$('[data-set-hue]', box).forEach(b => b.onclick = () => { setHue(b.dataset.setHue); renderSettingPanel('appearance'); });
      $('#alphaRange').oninput = e => { S.alpha = +e.target.value; applyLook(); $('#alphaValLabel').textContent = `浮岛不透明度 · ${S.alpha}%`; };
      $('#blurRange').oninput = e => { S.blur = +e.target.value; applyLook(); $('#blurValLabel').textContent = `背景模糊半径 · ${S.blur}px`; };
      $('#classicSchemeCard').onclick = () => toast('info', '经典布局兼容', '保留原有 workspaceLayoutMode=classic 分支，样式令牌同步复用');
    } else if (id === 'behavior') {
      box.innerHTML = `<div class="sc-title">行为设置</div><div class="sc-desc">启动恢复、窗口关闭行为与对话阅读宽度</div>
        <div class="sc-card">
          ${row('启动时恢复上次标签会话', '重新打开应用时恢复未关闭的终端标签、分屏布局与 AI 会话', sw('resume', true))}
          ${row('关闭窗口时最小化到托盘', '后台终端与定时任务保持运行；托盘不可用时自动提示', `<select class="select-in"><option>最小化到系统托盘</option><option>直接退出并关闭会话</option><option>每次询问</option></select>`)}
          ${row('定时任务错过补跑', '应用未运行期间错过的定时任务，在下次启动时提示是否补跑', sw('catchup', true))}
        </div>
        <div class="sc-card">
          ${row('对话内容最大宽度', '调整消息流与悬浮输入坞的最大宽度，宽屏显示器下避免行过长', `<select class="select-in" id="chatWSelect"><option value="820">标准（820px）</option><option value="960">宽松（960px）</option><option value="1120">宽幅（1120px）</option></select>`)}
          ${row('分屏满格时新会话策略', '分屏槽位已满时打开新终端的行为', `<select class="select-in"><option>替换最早未聚焦槽位</option><option>退出分屏并打开</option><option>提示分屏已满</option></select>`)}
        </div>`;
      $('#chatWSelect').value = String(S.chatMaxW);
      $('#chatWSelect').onchange = e => { S.chatMaxW = +e.target.value; applyLook(); toast('ok', '已调整对话宽度', S.chatMaxW + 'px'); };
    } else if (id === 'hotkeys') {
      const keys = [['命令面板', 'Ctrl + K'], ['新建终端', 'Ctrl + T'], ['左右分屏', 'Ctrl + Shift + D'], ['允许当前审批', 'Alt + A'], ['关闭当前标签', 'Ctrl + W'], ['打开设置中心', 'Ctrl + ,']];
      box.innerHTML = `<div class="sc-title">快捷键设置</div><div class="sc-desc">点击「修改」后按下新的按键组合（演示环境同样支持录制）</div><div class="sc-card">
        ${keys.map((k, i) => row(k[0], '应用内快捷键', `<div style="display:flex;align-items:center;gap:8px"><kbd class="key-cap" id="hk-${i}">${k[1]}</kbd><button class="btn tiny" data-hk-edit="${i}">修改</button></div>`)).join('')}
      </div>`;
      $$('[data-hk-edit]', box).forEach(b => b.onclick = () => {
        const cap = $('#hk-' + b.dataset.hkEdit);
        cap.textContent = '请按下快捷键…'; cap.style.color = 'var(--accent)';
        const fn = e => { e.preventDefault(); e.stopPropagation(); cap.textContent = (e.ctrlKey ? 'Ctrl + ' : '') + (e.altKey ? 'Alt + ' : '') + (e.key.toUpperCase()); cap.style.color = ''; window.removeEventListener('keydown', fn, true); toast('ok', '快捷键已更新', k0(b.dataset.hkEdit) + ' → ' + cap.textContent); };
        const k0 = (i) => keys[+i][0];
        setTimeout(() => window.addEventListener('keydown', fn, true), 50);
      });
    } else if (id === 'agent-cli') {
      const agents = [['Claude Code', 'v2.1.9 · 已安装 · 当前默认引擎', 'ok'], ['Codex CLI', 'v0.62.0 · 已安装', 'ok'], ['Antigravity CLI', '未安装 · 可从官网下载安装', 'off']];
      box.innerHTML = `<div class="sc-title">Agent 管理</div><div class="sc-desc">管理 Claude Code、Codex CLI 与 Antigravity CLI 的安装与默认权限</div><div class="sc-card">
        ${agents.map(a => row(a[0], a[1], a[2] === 'ok' ? `<span class="tag green">运行正常</span>` : `<button class="btn sm primary" id="installAgyBtn">安装 CLI</button>`)).join('')}
        ${row('新会话默认权限', '未单独指定权限的新 AI 会话默认采用此模式', `<select class="select-in"><option>默认权限</option><option selected>自动编辑</option><option>每次询问</option></select>`)}
      </div>`;
      const ins = $('#installAgyBtn'); if (ins) ins.onclick = () => toast('info', '开始安装 Antigravity CLI', '正在后台下载安装包…（演示）');
    } else if (id === 'llm-providers') {
      box.innerHTML = `<div class="sc-title">模型供应商</div><div class="sc-desc">配置 Anthropic / Claude 与 OpenAI / Codex 供应商凭证与自定义兼容接口</div><div class="sc-card">
        ${row('Anthropic 官方订阅', 'Claude Pro / Max 订阅授权已连接 · 支持 1M 上下文模型', '<span class="tag green">已连接</span>')}
        <div style="padding:8px 0 14px;display:grid;gap:8px"><input class="text-in" value="sk-ant-••••••••••••••••••••4f2a" readonly/><div style="display:flex;gap:8px"><input class="text-in" value="https://api.anthropic.com" readonly/><button class="btn sm" id="testProvBtn">测试连接</button></div></div>
        ${row('自定义兼容接口（OpenAI Compatible）', '用于 DeepSeek、GLM 或本地 Ollama 网关', '<button class="btn sm">添加供应商</button>')}
      </div>`;
      $('#testProvBtn').onclick = e => { const b = e.currentTarget; b.textContent = '测试中…'; setTimeout(() => { b.textContent = '测试连接'; toast('ok', '连接成功', 'Anthropic API 延迟 182 ms，模型列表拉取正常'); }, 800); };
    } else {
      const names = { data: ['数据管理', '数据目录位于 %APPDATA%\\terminal-buddy，自定义目录不可用时拒绝写入。'], profiles: ['项目与连接', '按项目与分组管理本地终端、启动命令脚本、SSH、Docker、K8s 与远程桌面连接。'], 'web-auth': ['网页认证', '配置局域网 / Docker 网页访问的登录密码与主页标题。'], 'ai-usage': ['AI 用量', '配置各厂商控制台 API Key 或 Cookie 用于查询套餐余量。'], 'web-management': ['Web 管理', '启用局域网 Web 服务后，手机或平板浏览器可直接访问完整工作台。'] }[id] || ['设置', ''];
      box.innerHTML = `<div class="sc-title">${names[0]}</div><div class="sc-desc">${names[1]}</div><div class="sc-card">
        ${row('配置项示例 · 开机自启', '跟随系统启动时静默启动到托盘', sw('autostart', false))}
        ${row('访问端口', '局域网 Web 服务监听端口（重启服务后生效）', '<input class="text-in mono" style="width:110px" value="9600"/>')}
        ${row('自动备份配置', '每周将项目与快捷键配置备份到数据目录', sw('backup', true))}
      </div>`;
    }
    $$('[data-sw-key]', box).forEach(b => b.onclick = () => {
      b.classList.toggle('on');
      const on = b.classList.contains('on');
      if (b.dataset.swKey === 'drift') { S.drift = on; applyLook(); }
      if (b.dataset.swKey === 'lowPerf') { S.lowPerf = on; if (on) { S.blur = 0; S.alpha = 95; } else { S.blur = 26; S.alpha = 64; } applyLook(); renderSettingPanel('appearance'); }
    });
  }

  /* ── AI 用量中心弹窗 ── */
  function openUsage() {
    closeModals();
    overlayRoot.insertAdjacentHTML('beforeend', `<div class="modal-backdrop" data-close-modal="1"></div>
      <div class="usage-modal glass-float">
        <div class="um-hd"><div><div style="font-weight:800;font-size:16px">AI 用量统计中心</div><div style="font-size:12px;color:var(--text-3)">统计本地终端与原生会话的 Token 消耗及各供应商配额余量</div></div><div style="display:flex;gap:8px;align-items:center"><button class="btn sm">近 7 天 ▾</button><button class="icon-btn" id="closeUsageBtn">${icon('x', 17)}</button></div></div>
        <div class="um-bd">
          <div class="kpi-row" style="margin-bottom:0">
            <div class="kpi-card"><div class="kpi-l">今日消耗 Tokens</div><div class="kpi-v">2.4M</div><div class="kpi-s" style="color:var(--green)">较昨日 ↓ 18%</div></div>
            <div class="kpi-card"><div class="kpi-l">本月估算成本</div><div class="kpi-v">¥128.4</div><div class="kpi-s">含缓存读取节省约 ¥46.2</div></div>
            <div class="kpi-card"><div class="kpi-l">提示词缓存命中率</div><div class="kpi-v">91.2%</div><div class="kpi-s">Claude 会话表现最佳</div></div>
            <div class="kpi-card"><div class="kpi-l">套餐配额剩余</div><div class="kpi-v" style="color:var(--accent)">68%</div><div class="kpi-s">Claude Pro 周额度充足</div></div>
          </div>
          <div style="display:grid;grid-template-columns:1.5fr 1fr;gap:14px">
            <div class="kpi-card"><div class="kpi-l" style="font-weight:700;font-size:13px;color:var(--text-1)">近 7 日 Token 用量（百万）</div>
              <div class="chart-box">${AU.usageBars.map(b => `<div class="bar-col"><span class="bar-val">${b.v}</span><div class="bar-fill ${b.today ? '' : 'dim'}" style="height:${b.h}%"></div><span class="bar-lbl">${b.day}</span></div>`).join('')}</div>
            </div>
            <div class="kpi-card"><div class="kpi-l" style="font-weight:700;font-size:13px;color:var(--text-1);margin-bottom:14px">按模型分布</div>
              ${AU.modelsShare.map(m => `<div class="meter-row"><div class="meter-top"><span>${m.name}</span><span class="mono">${m.pct}%</span></div><div class="nu-bar"><i style="width:${m.pct}%;background:${m.color}"></i></div></div>`).join('')}
            </div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px">
            ${[['Claude Code · 周配额', '68% 剩余', 68, '2 天 4 小时后重置', 'var(--accent)'], ['Codex · 5 小时窗口', '42% 剩余', 42, '1 小时 40 分后重置', 'var(--green)'], ['Antigravity · Google 账号', '81% 剩余', 81, '今日 24:00 重置', 'var(--purple)']].map(q => `<div class="kpi-card"><div class="meter-top" style="font-weight:700;font-size:12.5px"><span>${q[0]}</span><span style="color:${q[4]}">${q[1]}</span></div><div class="nu-bar" style="margin:9px 0 6px"><i style="width:${q[2]}%;background:${q[4]}"></i></div><div class="kpi-s">${q[3]}</div></div>`).join('')}
          </div>
        </div>
      </div>`);
    $('#closeUsageBtn').onclick = closeModals;
    bindModalBackdrop();
  }

  /* ── 通用模态 / 确认框 / 输入框 ── */
  function openModalCard(bodyHTML, okText, onOk, danger) {
    closeModals();
    overlayRoot.insertAdjacentHTML('beforeend', `<div class="modal-backdrop" data-close-modal="1"></div>
      <div class="dialog-card glass-float" id="modalCardBox">
        <div id="mcBody">${bodyHTML}</div>
        <div style="display:flex;justify-content:flex-end;gap:8px"><button class="btn" id="mcCancel">取消</button><button class="btn ${danger ? 'danger' : 'primary'}" id="mcOk">${okText}</button></div>
      </div>`);
    $('#mcCancel').onclick = closeModals;
    $('#mcOk').onclick = () => { closeModals(); if (onOk) onOk(); };
    bindModalBackdrop();
  }
  function openConfirm(title, msg, okText, danger, onOk) {
    openModalCard(`<div class="dialog-title">${esc(title)}</div><div class="dialog-body">${esc(msg)}</div>`, okText, onOk, danger);
  }
  function openPromptDialog(title, label, defVal, onOk) {
    openModalCard(`<div class="dialog-title">${esc(title)}</div><label style="font-size:12px;color:var(--text-3)">${esc(label)}</label><input class="text-in" id="promptIn" style="margin:8px 0 18px" value="${esc(defVal)}"/>`, '保存', () => onOk($('#promptIn') ? $('#promptIn').value : defVal));
    // 关闭前先读取值的包装
    const box = $('#modalCardBox');
    $('#mcOk').onclick = () => { const v = $('#promptIn').value; closeModals(); onOk(v); };
  }
  function closeModals() { overlayRoot.innerHTML = ''; }
  function bindModalBackdrop() { $$('[data-close-modal]', overlayRoot).forEach(b => b.onclick = closeModals); }

  // 关闭窗口拦截演示
  $('.win-ctrls .close').onclick = () => openConfirm('确认退出', '当前有 5 个终端会话正在运行（其中 2 个 AI 会话正在输出）。确定要退出吗？', '退出应用', true, () => toast('info', '原型提示', '正式应用将按「关闭时行为」设置最小化到托盘或退出'));
  $$('.win-ctrls button:not(.close)').forEach(b => b.onclick = () => toast('info', b.title + '（原型演示）'));

  /* ── 下拉菜单与右键菜单（portal 到 overlayRoot） ── */
  let activeMenu = null;
  function closeMenus() { if (activeMenu) { activeMenu.remove(); activeMenu = null; } }
  function openMenu(anchor, html, onMount) {
    closeMenus();
    closeMenus(); closeMenusIfBackdropClick();
    const m = document.createElement('div');
    m.className = 'pop-menu glass-float';
    m.innerHTML = html;
    overlayRoot.appendChild(m);
    const r = anchor.getBoundingClientRect();
    const mw = m.offsetWidth, mh = m.offsetHeight;
    let x = r.left, y = r.bottom + 7;
    if (y + mh > window.innerHeight - 10) y = Math.max(10, r.top - mh - 7);
    if (x + mw > window.innerWidth - 10) x = Math.max(10, window.innerWidth - mw - 10);
    m.style.left = x + 'px'; m.style.top = y + 'px';
    activeMenu = m;
    if (onMount) onMount(m);
    setTimeout(() => document.addEventListener('mousedown', outsideClose, true), 0);
  }
  function closeMenusIfBackdropClick() {}
  function outsideClose(e) {
    if (activeMenu && !activeMenu.contains(e.target)) {
      closeMenus();
      document.removeEventListener('mousedown', outsideClose, true);
    }
  }
  function openContextMenu(x, y, items) {
    closeMenus();
    const m = document.createElement('div');
    m.className = 'pop-menu glass-float';
    m.innerHTML = items.map((it, i) => it.sep ? '<div class="pm-sep"></div>' : `<button class="pm-item ${it.danger ? 'danger' : ''}" data-mi="${i}">${icon(it.icon || 'chevron-right', 13)}<span>${esc(it.label)}</span></button>`).join('');
    overlayRoot.appendChild(m);
    m.style.left = Math.min(x, window.innerWidth - m.offsetWidth - 12) + 'px';
    m.style.top = Math.min(y, window.innerHeight - m.offsetHeight - 12) + 'px';
    activeMenu = m;
    $$('[data-mi]', m).forEach(b => b.onclick = () => { const it = items[+b.dataset.mi]; closeMenus(); it.fn && it.fn(); });
    setTimeout(() => document.addEventListener('mousedown', outsideClose, true), 0);
  }

  // 权限 / 模型 / 皮肤 / 项目 下拉
  function showPermMenu(anchor) {
    openMenu(anchor, `<div class="pm-title">新会话工具权限</div>` + PERMS.map((p, i) => `<button class="pm-item ${i === S.permIdx ? 'selected' : ''}" data-pi="${i}"><div style="text-align:left"><div>${p.label}</div><div style="font-size:11px;color:var(--text-3);font-weight:400">${p.desc}</div></div>${i === S.permIdx ? `<span class="sub">✓</span>` : ''}</button>`).join(''), m => {
      $$('[data-pi]', m).forEach(b => b.onclick = () => { S.permIdx = +b.dataset.pi; applyLook(); closeMenus(); renderChat('claude'); toast('info', '权限模式已切换', PERMS[S.permIdx].label + ' · ' + PERMS[S.permIdx].desc); });
    });
  }
  function showModelMenu(anchor) {
    openMenu(anchor, `<div class="pm-title">选择对话模型</div>` + MODELS.map((m, i) => `<button class="pm-item ${i === S.modelIdx ? 'selected' : ''}" data-mi="${i}">${icon('sparkles', 13)}<span>${m}</span>${i === S.modelIdx ? '<span class="sub">当前</span>' : ''}</button>`).join('') + `<div class="pm-sep"></div><button class="pm-item" id="gotoProviderCfg">${icon('settings', 13)}<span>管理模型供应商…</span></button>`, m => {
      $$('[data-mi]', m).forEach(b => b.onclick = () => { S.modelIdx = +b.dataset.mi; applyLook(); closeMenus(); if (S.activeTab === 's-claude') renderChat('claude'); toast('ok', '已切换模型', MODELS[S.modelIdx]); });
      $('#gotoProviderCfg', m).onclick = () => { closeMenus(); openSettings('llm-providers'); };
    });
  }
  $('#permDropdownBtn').onclick = e => { e.stopPropagation(); showPermMenu(e.currentTarget); };
  $('#modelDropdownBtn').onclick = e => { e.stopPropagation(); showModelMenu(e.currentTarget); };
  $('#topModelBtn').onclick = e => { e.stopPropagation(); showModelMenu(e.currentTarget); };

  $('#skinBtn').onclick = e => {
    e.stopPropagation();
    openMenu(e.currentTarget, `<div class="pm-title">选择应用皮肤</div>
      <button class="pm-item ${S.mode === 'night' ? 'selected' : ''}" data-sk="night">${icon('moon', 13)}<span>极光浮岛 · 深空暗夜</span>${S.mode === 'night' ? '<span class="sub">当前</span>' : ''}</button>
      <button class="pm-item ${S.mode === 'mist' ? 'selected' : ''}" data-sk="mist">${icon('sun', 13)}<span>极光浮岛 · 晨雾浅色</span>${S.mode === 'mist' ? '<span class="sub">当前</span>' : ''}</button>
      <div class="pm-sep"></div>
      <div class="pm-title">已有皮肤（保留原样式，不受影响）</div>
      <button class="pm-item" data-other="深色模式">${icon('moon', 13)}<span>深色模式</span></button>
      <button class="pm-item" data-other="霓虹赛博">${icon('zap', 13)}<span>霓虹赛博</span></button>
      <div class="pm-sep"></div>
      <button class="pm-item" id="skinMoreApp">${icon('sliders', 13)}<span>玻璃不透明度与模糊设置…</span></button>`, m => {
        $$('[data-sk]', m).forEach(b => b.onclick = () => { setMode(b.dataset.sk); closeMenus(); toast('ok', '皮肤已切换', b.textContent.trim()); });
        $$('[data-other]', m).forEach(b => b.onclick = () => { closeMenus(); toast('info', b.dataset.other, '切换非 Aurora 皮肤时，自动恢复经典扁平几何与实色面板'); });
        $('#skinMoreApp', m).onclick = () => { closeMenus(); openSettings('appearance'); };
      });
  };
  $('#projSwitchBtn').onclick = e => {
    e.stopPropagation();
    openMenu(e.currentTarget, `<div class="pm-title">切换项目上下文</div>` + AU.projects.map(p => `<button class="pm-item ${p.name === S.curProj ? 'selected' : ''}" data-pj="${p.name}"><span class="pg-dot" style="background:${p.color}"></span><span>${p.name}</span><span class="sub">${p.branch}</span></button>`).join('') + `<div class="pm-sep"></div><button class="pm-item" id="addProjMenu">${icon('plus', 13)}<span>添加新项目…</span></button>`, m => {
      $$('[data-pj]', m).forEach(b => b.onclick = () => {
        S.curProj = b.dataset.pj;
        $('#curProjName').textContent = S.curProj;
        $('.crumb-proj').textContent = S.curProj;
        closeMenus(); renderTree();
        toast('info', '项目上下文已切换', S.curProj);
      });
      $('#addProjMenu', m).onclick = () => { closeMenus(); openPromptDialog('添加项目', '输入项目名称与路径', 'my-new-project', v => toast('ok', '已添加项目', v)); };
    });
  };
  $('#newSessionBtn').onclick = e => {
    e.stopPropagation();
    openMenu(e.currentTarget, `<div class="pm-title">新建会话 / 连接</div>
      <button class="pm-item" data-ns="claude">${icon('sparkles', 14)}<span>Claude Code 会话</span></button>
      <button class="pm-item" data-ns="codex">${icon('bot', 14)}<span>Codex 会话</span></button>
      <button class="pm-item" data-ns="ps">${icon('terminal', 14)}<span>PowerShell 7 终端</span></button>
      <button class="pm-item" data-ns="ssh">${icon('globe', 14)}<span>SSH 生产服务器</span></button>
      <div class="pm-sep"></div>
      <button class="pm-item" id="nsCfg">${icon('plus', 14)}<span>新建项目与命令配置…</span></button>`, m => {
      $$('[data-ns]', m).forEach(b => b.onclick = () => {
        const k = b.dataset.ns; closeMenus();
        if (k === 'codex') switchTab('s-codex');
        else if (k === 'ssh') { switchTab('s-ps'); renderSingleTerm('ssh'); }
        else switchTab(k === 'claude' ? 's-claude' : 's-ps');
        toast('ok', '已新建会话', b.textContent.trim());
      });
      $('#nsCfg', m).onclick = () => { closeMenus(); openSettings('profiles'); };
    });
  };

  /* ── 命令面板（可真实执行命令） ── */
  let palItems = [], palSel = 0;
  function paletteActions() {
    return [
      { g: '会话与启动', icon: 'sparkles', t: '新建 Claude Code 会话', s: '在当前项目目录启动 AI 对话', k: 'Ctrl+Shift+C', fn: () => { switchTab('s-claude'); toast('ok', '已启动 Claude Code'); } },
      { g: '会话与启动', icon: 'bot', t: '打开 Codex 会话：重构设置页布局', s: 'Codex · 等待审批中', k: '', fn: () => switchTab('s-codex') },
      { g: '会话与启动', icon: 'terminal', t: '打开 PowerShell 7 终端', s: '本地终端 · D:\\terminal-buddy', k: 'Ctrl+T', fn: () => switchTab('s-ps') },
      { g: '视图与导航', icon: 'columns', t: '切换到左右 2 分屏', s: '将当前终端与 SSH 并排显示', k: 'Ctrl+Shift+D', fn: () => { switchTab('s-ps'); setSplit('2x1'); } },
      { g: '视图与导航', icon: 'git-branch', t: '查看未提交变更（5 个文件）', s: 'Git Diff 审阅与提交', k: '', fn: () => switchTab('s-git') },
      { g: '视图与导航', icon: 'clock', t: '打开定时任务工作区', s: 'Cron 定时任务与运行记录', k: '', fn: () => openTasksTab() },
      { g: '视图与导航', icon: 'zap', t: '打开 AI 用量统计中心', s: 'Token 消耗与套餐配额余量', k: '', fn: () => openUsage() },
      { g: '外观与设置', icon: S.mode === 'night' ? 'sun' : 'moon', t: S.mode === 'night' ? '切换为晨雾浅色主题' : '切换为深空暗夜主题', s: '极光浮岛双模式即时切换', k: '', fn: () => setMode(S.mode === 'night' ? 'mist' : 'night') },
      { g: '外观与设置', icon: 'palette', t: '切换极光氛围为「日落霞光」', s: '改变环境极光色与主强调色', k: '', fn: () => { setHue('sunset'); toast('ok', '已切换极光氛围', '日落霞光'); } },
      { g: '外观与设置', icon: 'settings', t: '打开设置中心：外观设置', s: '皮肤、玻璃质感与布局', k: 'Ctrl+,', fn: () => openSettings('appearance') },
    ];
  }
  function openPalette() {
    closeModals(); closeMenus();
    overlayRoot.insertAdjacentHTML('beforeend', `<div class="modal-backdrop" data-close-modal="1"></div>
      <div class="cmd-palette glass-float" role="dialog" aria-label="命令面板">
        <div class="cp-in-row">${icon('search', 19)}<input id="palInput" placeholder="输入命令、搜索会话或跳转页面…" autocomplete="off"/><kbd class="key-cap">Esc</kbd></div>
        <div class="cp-list" id="palList"></div>
        <div class="cp-foot"><span><kbd class="key-cap">↑↓</kbd> 选择 · <kbd class="key-cap">Enter</kbd> 执行 · <kbd class="key-cap">Esc</kbd> 关闭</span><span>全局命令面板</span></div>
      </div>`);
    bindModalBackdrop();
    const inp = $('#palInput');
    const all = paletteActions();
    const draw = () => {
      const q = inp.value.toLowerCase();
      palItems = all.filter(a => !q || a.t.toLowerCase().includes(q) || a.s.toLowerCase().includes(q));
      palSel = Math.min(palSel, Math.max(0, palItems.length - 1));
      let lastG = '';
      $('#palList').innerHTML = palItems.length ? palItems.map((a, i) => {
        const gh = a.g !== lastG ? `<div class="pm-title" style="margin-top:${i === 0 ? 0 : 6}px">${a.g}</div>` : '';
        lastG = a.g;
        return gh + `<div class="cp-item ${i === palSel ? 'active' : ''}" data-pal="${i}"><span class="c-ic" style="color:var(--accent);display:flex">${icon(a.icon, 16)}</span><div style="flex:1"><div class="t">${a.t}</div><div class="s">${a.s}</div></div>${a.k ? `<kbd>${a.k}</kbd>` : ''}</div>`;
      }).join('') : `<div style="padding:30px;text-align:center;color:var(--text-3)">未找到匹配「${esc(q)}」的命令</div>`;
      $$('#palList [data-pal]').forEach(el => el.onclick = () => runPal(+el.dataset.pal));
    };
    const runPal = (i) => { const act = palItems[i]; if (!act) return; closeModals(); act.fn(); };
    inp.oninput = () => { palSel = 0; draw(); };
    inp.onkeydown = e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); palSel = Math.min(palItems.length - 1, palSel + 1); draw(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); palSel = Math.max(0, palSel - 1); draw(); }
      else if (e.key === 'Enter') { e.preventDefault(); runPal(palSel); }
    };
    draw();
    setTimeout(() => inp.focus(), 30);
  }
  $('#openPaletteBtn').onclick = openPalette;
  $('#btnSettingsOpen').onclick = () => openSettings('appearance');
  $('#navUsageCard').onclick = openUsage;
  $('#sbUsageBtn').onclick = openUsage;
  $('#sbCpuBtn').onclick = e => openMenu(e.currentTarget, `<div class="pm-title">系统资源占用趋势</div><div style="padding:6px 10px;width:230px"><div style="display:flex;justify-content:space-between;font-size:12px"><span>CPU 占用</span><b style="color:var(--accent)">12.4%</b></div><div class="nu-bar" style="margin:6px 0 12px"><i style="width:12%"></i></div><div style="display:flex;justify-content:space-between;font-size:12px"><span>内存占用</span><b>486 MB / 32 GB</b></div><div class="nu-bar" style="margin:6px 0 12px"><i style="width:32%"></i></div><div style="font-size:11px;color:var(--text-3)">PTY 进程 5 个 · 后端缓冲占用 18 MB</div></div>`);
  $('#sbWebBtn').onclick = () => toast('info', 'Web 服务运行中', '局域网访问地址 http://192.168.1.12:9600 · 支持扫码连接');
  $('#sbCopyPath').onclick = () => { try { navigator.clipboard.writeText('D:\\terminal-buddy'); } catch (_) {} toast('ok', '已复制路径', 'D:\\terminal-buddy'); };

  // 面板折叠按钮
  function syncArchi() {
    const a = $('#archi');
    if (S.size === 'compact') {
      a.classList.remove('hide-nav', 'hide-side');
      a.classList.toggle('drawer-nav', S.compactDrawer === 'nav');
      a.classList.toggle('drawer-side', S.compactDrawer === 'side');
    } else {
      a.classList.remove('drawer-nav', 'drawer-side');
      a.classList.toggle('hide-nav', !S.navOpen);
      a.classList.toggle('hide-side', !S.sideOpen);
    }
    $('#btnToggleNav').classList.toggle('on', S.size === 'compact' ? S.compactDrawer === 'nav' : S.navOpen);
    $('#btnToggleSide').classList.toggle('on', S.size === 'compact' ? S.compactDrawer === 'side' : S.sideOpen);
  }
  $('#btnToggleNav').onclick = () => {
    if (S.size === 'compact') S.compactDrawer = S.compactDrawer === 'nav' ? null : 'nav';
    else S.navOpen = !S.navOpen;
    syncArchi();
  };
  $('#btnToggleSide').onclick = () => {
    if (S.size === 'compact') S.compactDrawer = S.compactDrawer === 'side' ? null : 'side';
    else S.sideOpen = !S.sideOpen;
    syncArchi();
  };

  /* ── 窗口尺寸模式：桌面 / 紧凑 / 手机 ── */
  function setSize(size) {
    S.size = size;
    document.body.classList.toggle('win-compact', size === 'compact');
    document.body.classList.toggle('phone-mode', size === 'phone');
    document.body.classList.toggle('phone-frame-mode', size === 'phone');
    $('#stageHost').classList.toggle('fit-phone', size === 'phone');
    $('#deviceWrap').classList.toggle('phone-frame', size === 'phone');
    $('#phoneScreen').classList.toggle('m-tab-work', false);
    S.compactDrawer = null;
    S.navOpen = true; S.sideOpen = true;
    $$('#rvSize [data-size]').forEach(b => b.classList.toggle('active', b.dataset.size === size));
    syncArchi();
    if (size === 'phone') {
      S.mTab = 'chat';
      switchMobileTab('chat');
    } else {
      showView(S.activeTab === 'tab-tasks' ? 'tasks' : (S.tabs.find(t => t.id === S.activeTab)?.kind || 'chat'));
      $('#mainTop').style.display = '';
      if (S.activeTab === 's-claude' || S.activeTab === 's-codex') showView('chat');
      else if (S.activeTab === 's-ps') showView('term');
      else if (S.activeTab === 's-git') showView('diff');
      $('#runBar').style.display = $('#v-chat').classList.contains('active') ? '' : 'none';
      $('#topModelBtn').style.display = '';
    }
  }
  function switchMobileTabSafe(t) { if (S.size === 'phone') switchMobileTab(t); }
  function switchMobileTab(tab) {
    S.mTab = tab;
    $$('#mobileDock [data-mtab]').forEach(b => b.classList.toggle('active', b.dataset.mtab === tab));
    const ps = $('#phoneScreen');
    ps.classList.toggle('m-tab-work', tab === 'work');
    if (tab === 'work') { renderTree(); return; }
    if (tab === 'mine') {
      showView('mine');
      $('#runBar').style.display = 'none';
      $('#minePageBox').innerHTML = `<div style="font-size:17px;font-weight:800;margin-bottom:12px">我的与快捷设置</div>
        <div class="sc-card" style="margin-bottom:12px">
          ${[['极光皮肤模式', S.mode === 'night' ? '深空暗夜' : '晨雾浅色', 'mToggleMode'], ['Web 远程服务', '已开启 · :9600', 'mWebToast'], ['AI 用量统计', '今日 2.4M tokens', 'mUsage']].map(r => `<div class="sc-row" style="cursor:pointer" id="${r[2]}"><div><div class="sc-rt">${r[0]}</div><div class="sc-rd">${r[1]}</div></div><span style="color:var(--text-3)">›</span></div>`).join('')}
        </div>
        <button class="btn primary" style="width:100%" id="mOpenSettingsFull">打开完整设置中心</button>`;
      $('#mToggleMode').onclick = () => { setMode(S.mode === 'night' ? 'mist' : 'night'); switchMobileTab('mine'); };
      $('#mWebToast').onclick = () => toast('info', 'Web 服务', 'http://192.168.1.12:9600');
      $('#mUsage').onclick = openUsage;
      $('#mOpenSettingsFull').onclick = () => openSettings('appearance');
    } else if (tab === 'term') {
      switchTab('s-ps');
    } else {
      switchTab(S.tabs.find(t => t.kind === 'chat')?.id || 's-claude');
    }
  }
  $$('#mobileDock [data-mtab]').forEach(b => b.onclick = () => switchMobileTab(b.dataset.mtab));
  $('#mMenuBtn').onclick = () => {
    const ps = $('#phoneScreen');
    const work = !ps.classList.contains('m-tab-work');
    ps.classList.toggle('m-tab-work', work);
    if (work) { S.mTab = 'work'; $$('#mobileDock [data-mtab]').forEach(b => b.classList.toggle('active', b.dataset.mtab === 'work')); }
  };

  /* ── 评审导览条逻辑 ── */
  function setReviewActive(key) {
    $$('#rvPages button').forEach(b => b.classList.toggle('active', b.dataset.rv === key));
  }
  $$('#rvPages button').forEach(b => b.onclick = () => {
    const k = b.dataset.rv;
    setReviewActive(k);
    closeModals(); closeMenus();
    if (S.size === 'phone') setSize('desk');
    if (k === 'chat') switchTab('s-claude');
    else if (k === 'term') { switchTab('s-ps'); setSplit('2x1'); }
    else if (k === 'diff') switchTab('s-git');
    else if (k === 'tasks') openTasksTab();
    else if (k === 'settings') { switchTab('s-claude'); openSettings('appearance'); }
    else if (k === 'usage') { switchTab('s-claude'); openUsage(); }
  });
  $$('#rvMode [data-mode-btn]').forEach(b => b.onclick = () => setMode(b.dataset.modeBtn));
  $('#rvHue').onchange = e => setHue(e.target.value);
  $$('#rvSize [data-size]').forEach(b => b.onclick = () => setSize(b.dataset.size));
  $('#btnHideTour').onclick = () => document.body.classList.add('tour-hidden');
  $('#btnReset').onclick = () => location.reload();

  $('#rvOverlays').onclick = () => {
    setReviewActive('');
    closeModals(); closeMenus();
    if (S.size !== 'desk') setSize('desk');
    switchTab('s-claude');
    toast('ok', '会话已恢复', '已从启动恢复列表还原 5 个终端会话');
    toast('info', '后台任务通知', '定时任务「每日构建巡检」已完成');
    toast('warn', '2 个会话等待审批', '点击底部琥珀色胶囊可快速跳转处理');
    setTimeout(() => {
      openContextMenu(310, 300, [
        { icon: 'info', label: '右键菜单示例（浮岛玻璃材质）' },
        { icon: 'pin', label: '固定会话标签', fn: () => toast('ok', '已固定') },
        { icon: 'export' in {} ? '' : 'files', label: '导出会话为 Markdown', fn: () => toast('ok', '已导出') },
        { sep: true },
        { icon: 'trash', label: '关闭会话', danger: true, fn: () => openConfirm('关闭会话？', '关闭后终端进程将被终止。', '关闭', true, () => toast('warn', '会话已关闭')) },
      ]);
    }, 120);
  };

  // 全局键盘快捷键
  window.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
    if (e.key === 'Escape') {
      if (activeMenu) { closeMenus(); return; }
      if (overlayRoot.children.length) { closeModals(); return; }
      if (document.body.classList.contains('tour-hidden')) { document.body.classList.remove('tour-hidden'); return; }
    }
    if (!e.ctrlKey && !e.altKey && !e.metaKey && e.target.tagName !== 'INPUT' && e.target.tagName !== 'TEXTAREA' && e.key.toLowerCase() === 'h') {
      document.body.classList.toggle('tour-hidden');
    }
    if (e.altKey && e.key.toLowerCase() === 'a') {
      if (S.approvals.claude.state === 'pending') { switchTab('s-claude'); document.querySelector('[data-ap="claude"][data-act="ok"]')?.click(); }
    }
  });

  // URL 参数支持（嵌入与直接跳转特定场景）
  function initFromQuery() {
    const p = new URLSearchParams(location.search);
    if (p.get('tour') === '0' || p.get('embed') === '1') document.body.classList.add('tour-hidden');
    if (p.get('mode')) setMode(p.get('mode') === 'mist' ? 'mist' : 'night');
    if (p.get('hue')) S.hue = p.get('hue');
    if (p.get('size')) S.size = p.get('size');
    applyLook();

    // 初始渲染
    renderTree(); renderTabs(); renderChat('claude'); renderSingleTerm('ps'); renderSide(); renderTasksPage(); renderDiff(); renderComposerRight();
    syncArchi();

    const view = p.get('view');
    if (view === 'diff') switchTab('s-git');
    else if (view === 'term') { switchTab('s-ps'); if (p.get('split')) setSplit(p.get('split')); }
    else if (view === 'tasks') openTasksTab();
    else if (view === 'settings') openSettings(p.get('sec') || 'appearance');
    else if (view === 'usage') openUsage();
    else if (view === 'palette') openPalette();
    const sz = p.get('size');
    if (p.get('mtab') && sz === 'phone') setTimeout(() => switchMobileTab(p.get('mtab')), 30);
    if (sz && ['desk', 'compact', 'phone'].includes(sz)) setSize(sz);
  }
  initFromQuery();
})();
