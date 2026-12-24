/* 方案 A · 精密仪器 完整交互脚本（纯静态、零外部依赖） */
(function () {
  'use strict';
  const D = window.PR;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clone = (o) => JSON.parse(JSON.stringify(o));

  // 启动时注入静态 HTML 中的 data-ic 图标
  $$('[data-ic]').forEach((el) => { el.innerHTML = icon(el.dataset.ic, Number(el.dataset.sz || 15)); });

  const MODELS = ['Claude Sonnet 4.6', 'Claude Opus 4.6', 'GPT-5.3 Codex', 'Gemini 3 Pro'];
  const PERMS = [
    { id: 'default', label: '默认审批' },
    { id: 'acceptEdits', label: '自动编辑' },
    { id: 'plan', label: 'Plan 只读规划' },
    { id: 'bypass', label: '完全自主执行' },
  ];
  const ACCENT_LABEL = { cyan: '冰青校准', cobalt: '钴蓝校准', phosphor: '磷光绿校准', amber: '琥珀校准' };

  const state = {
    view: 'chat',
    theme: 'dark',
    accent: 'cyan',
    density: 'standard',
    size: 'desk',
    manualSize: false,
    leftOpen: true,
    rightOpen: true,
    inspTab: 'changes',
    activeTab: 's-claude',
    tabs: clone(D.tabs),
    activeFilter: 'all',
    treeQuery: '',
    openProjs: new Set(['tb']),
    openCmds: new Set(),
    approvals: clone(D.approvals),
    chats: { 's-claude': clone(D.chatClaude), 's-codex': clone(D.chatCodex) },
    perm: 'acceptEdits',
    modelIdx: 0,
    planMode: false,
    ctxPct: 38,
    split: 1,
    activePane: 0,
    termPanes: D.termSets.map((t) => ({ title: t.title, tag: t.tag, cwd: t.cwd, prompt: t.prompt, lines: clone(t.lines) })),
    gitFiles: clone(D.gitFiles),
    diffFile: D.gitFiles[0].path,
    sideBySide: false,
    tasks: clone(D.tasks),
    taskFilter: 'all',
    taskQuery: '',
    setGroup: 'appearance',
    setQuery: '',
    usageRange: '7d',
    usageCurrency: 'USD',
    stream: { active: false, timer: null, el: null, stop: false },
    paletteIdx: 0,
    paletteItems: [],
    toggles: {
      autoSave: true, confirmClose: true, restoreTabs: true, compactRows: false,
      inspDefault: true, notifyApproval: true, bellSound: false, sshKeepAlive: true,
      bridgeAuth: true, allowLan: false, kimiUsageAlert: true, autoUpdateCli: false,
    },
  };

  function nowTime() {
    const d = new Date();
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  }
  function pendingApprovals() {
    return Object.values(state.approvals).filter((a) => a.state === 'pending');
  }
  function currentChatKey() {
    return state.activeTab === 's-codex' ? 's-codex' : 's-claude';
  }

  /* ═══════════ Toast ═══════════ */
  function toast(text, type = '', ms = 2600) {
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    const ic = type === 'ok' ? 'check-circle' : type === 'warn' || type === 'err' ? 'alert' : 'info';
    el.innerHTML = `<span style="color:${type === 'warn' ? 'var(--amber)' : type === 'err' ? 'var(--red)' : type === 'ok' ? 'var(--green)' : 'var(--accent)'}">${icon(ic, 14)}</span><span>${esc(text)}</span><span class="t-time">${nowTime().slice(0, 5)}</span>`;
    $('#toastRoot').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .2s'; setTimeout(() => el.remove(), 200); }, ms);
  }

  /* ═══════════ 全局骨架与计数同步 ═══════════ */
  function applyBodyGrid() {
    const b = $('#bodyGrid');
    b.classList.toggle('no-left', !state.leftOpen);
    b.classList.toggle('no-right', !state.rightOpen);
    $('#btnLeft').classList.toggle('on', state.leftOpen);
    $('#btnRight').classList.toggle('on', state.rightOpen);
  }

  function setView(v, opts = {}) {
    if (state.stream.active && v !== 'chat') stopStream(false);
    state.view = v;
    $$('#stage .view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + v));
    $$('#rvPages button').forEach((b) => b.classList.toggle('active', b.dataset.rv === v));
    $$('.m-tab[data-mtab]').forEach((b) => b.classList.toggle('active', b.dataset.mtab === v));
    $('#appShell').classList.remove('drawer-open');

    const meta = {
      chat: [state.activeTab === 's-codex' ? '重构设置页布局' : '修复 PTY 断线重连', state.activeTab === 's-codex' ? 'GPT-5.3 Codex' : MODELS[state.modelIdx], true],
      term: ['终端与分屏阵列', 'PTY · 本地会话', false],
      diff: ['未提交变更 · Git Diff', 'feat/pty-reconnect', false],
      tasks: ['定时任务调度台', 'Cron / 工作流', false],
      settings: ['设置中心', '偏好与仪器校准', false],
      usage: ['AI 用量统计中心', 'Token / 配额', false],
    }[v] || ['工作台', '', false];
    $('#crumbTitle').textContent = meta[0];
    $('#modelChip').textContent = meta[1];
    $('#modelChip').style.display = meta[2] ? '' : 'none';

    if (opts.tabId) state.activeTab = opts.tabId;
    if (v === 'chat' || v === 'term' || v === 'diff') state.activeTab = v === 'chat' ? (opts.tabId || (state.activeTab === 's-codex' ? 's-codex' : 's-claude')) : v === 'term' ? 's-ps' : 's-git';
    renderTabs();
    renderTree();
    if (v === 'chat') renderChat();
    if (v === 'term') renderTerm();
    if (v === 'diff') renderDiff();
    if (v === 'tasks') renderTasks();
    if (v === 'settings') renderSettings();
    if (v === 'usage') renderUsage();
  }

  function renderTabs() {
    const html = state.tabs.map((t) => {
      const dotCls = t.status === 'run' ? 'run' : t.status === 'att' && hasPendingForTab(t.id) ? 'att' : t.status === 'att' ? 'run' : '';
      return `<div class="tab ${state.activeTab === t.id ? 'active' : ''}" role="tab" aria-selected="${state.activeTab === t.id}" data-tab="${t.id}" tabindex="0">
        <span class="tdot ${dotCls}"></span>
        ${t.icon === 'terminal' ? '' : ''}
        <span>${esc(t.title)}</span>
        ${t.count ? `<span class="tcnt">${t.count}</span>` : ''}
        ${hasPendingForTab(t.id) ? `<span class="tcnt" title="待审批">${pendingApprovals().filter(a => a.sessionId === t.id).length}</span>` : ''}
        ${t.closable !== false ? `<button class="tclose" data-close-tab="${t.id}" title="关闭标签" aria-label="关闭 ${esc(t.title)}">${icon('x', 12)}</button>` : ''}
      </div>`;
    }).join('');
    $('#tabBar').innerHTML = html + `<div class="tabs-actions">
      <button class="tbtn ${state.split !== 1 ? 'split-menu-btn on' : 'split-menu-btn'}" id="tabsSplitBtn" title="终端分屏（切换单屏 / 2×1）">${icon('columns', 14)}</button>
      <button class="tbtn" id="tabsAddBtn" title="新建会话标签">${icon('plus', 14)}</button>
    </div>`;

    $$('#tabBar [data-tab]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('[data-close-tab]')) return;
        activateTab(el.dataset.tab);
      });
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const id = el.dataset.tab;
        openCtxMenu(e.clientX, e.clientY, [
          { label: '在此打开标签', icon: 'eye', fn: () => activateTab(id) },
          { label: '在终端分屏打开', icon: 'columns', fn: () => { state.split = 2; setView('term'); toast('已在 2×1 分屏中打开第二个终端窗格', 'ok'); } },
          { label: '关闭其他标签', icon: 'x', fn: () => { state.tabs = state.tabs.filter((t) => t.id === id); state.activeTab = id; renderTabs(); } },
          { sep: true },
          { label: '关闭标签', icon: 'trash', danger: true, fn: () => closeTab(id) },
        ]);
      });
    });
    $$('#tabBar [data-close-tab]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); closeTab(b.dataset.closeTab); }));
    $('#tabsSplitBtn').onclick = () => toggleSplit2();
    $('#tabsAddBtn').onclick = () => { setView('chat'); toast('已准备新建 AI 会话，输入指令即可开始', 'ok'); $('#chatInput').focus(); };
  }

  function hasPendingForTab(tabId) {
    return pendingApprovals().some((a) => a.sessionId === tabId);
  }
  function closeTab(id) {
    if (state.tabs.length <= 1) { toast('至少保留一个工作标签', 'warn'); return; }
    state.tabs = state.tabs.filter((t) => t.id !== id);
    if (state.activeTab === id) { state.activeTab = state.tabs[0].id; activateTab(state.activeTab); return; }
    renderTabs();
  }
  function activateTab(id) {
    state.activeTab = id;
    const t = state.tabs.find((x) => x.id === id);
    const v = t ? t.view : 'chat';
    setView(v, { tabId: v === 'chat' ? id : undefined });
  }

  /* ═══════════ 左侧树 ═══════════ */
  function sessionMatches(s) {
    const q = state.treeQuery.trim().toLowerCase();
    if (q && !s.title.toLowerCase().includes(q) && !s.sub.toLowerCase().includes(q) && !s.name) {
      if (!s.title.toLowerCase().includes(q) && !s.sub.toLowerCase().includes(q)) return false;
    }
    if (state.activeFilter === 'attention') return s.status === 'att' && hasPendingForSession(s.id);
    if (state.activeFilter === 'running') return s.status === 'running' || s.status === 'term' || s.status === 'att';
    return true;
  }
  function hasPendingForSession(sid) {
    return pendingApprovals().some((a) => a.sessionId === sid);
  }
  function renderTree() {
    let shownAny = false;
    const out = D.projects.map((p) => {
      const sessions = p.sessions.filter(sessionMatches);
      if (state.activeFilter !== 'all' && sessions.length === 0) return '';
      shownAny = true;
      const collapsed = !state.openProjs.has(p.id);
      return `<div class="proj ${collapsed ? 'collapsed' : ''}" data-pid="${p.id}">
        <div class="proj-h" data-toggle-proj="${p.id}">
          <span class="chev">${icon('chevron-down', 13)}</span>
          <span style="color:${p.color}">${icon('folder', 14)}</span>
          <span>${esc(p.name)}</span>
          ${p.shortBranch ? `<span class="path-tag">⎇ ${esc(p.shortBranch)}</span>` : ''}
        </div>
        <div class="proj-body">
          ${sessions.map((s) => {
            const dotCls = s.status === 'att' ? (hasPendingForSession(s.id) ? 'attention' : 'running') : s.status === 'term' ? 'term' : s.status === 'done' ? 'done' : 'running';
            const att = s.status === 'att' && hasPendingForSession(s.id);
            const pendingCnt = pendingApprovals().filter((a) => a.sessionId === s.id).length;
            return `<button class="sess ${state.activeTab === s.tab && state.view !== 'tasks' && state.view !== 'settings' && state.view !== 'usage' ? 'active' : ''} ${att ? 'attention' : ''}" data-sess="${s.id}" data-stab="${s.tab}">
              <span class="s-dot ${dotCls}"></span>
              <span class="s-main"><span class="s-title">${esc(s.title)}</span><span class="s-meta">${att ? `等待审批 · ${esc(s.sub.split('·')[0].trim())}` : esc(s.sub)}</span></span>
              ${pendingCnt ? `<span class="s-badge att">${pendingCnt}</span>` : s.badge ? `<span class="s-badge">${esc(s.badge)}</span>` : ''}
            </button>`;
          }).join('')}
          ${state.activeFilter === 'all' ? `<div class="cmd-sub">
            <button class="cmd-h" data-cmd-toggle="${p.id}">${icon('chevron-right', 11)}<span>快捷命令</span><span style="margin-left:auto;font:10px var(--font-mono)">${p.commands.length}</span></button>
            <div class="cmd-list" style="display:${state.openCmds.has(p.id) ? 'block' : 'none'}" id="cmdlist-${p.id}">
              ${p.commands.map((c) => `<button class="cmd-item" data-cmd-run="${esc(c.name)}" data-cmd-type="${c.type}">${icon(c.icon, 12)}<span>${esc(c.name)}</span><span class="run">${icon('play', 11)}</span></button>`).join('')}
            </div>
          </div>` : ''}
        </div>
      </div>`;
    }).join('');
    $('#tree').innerHTML = (shownAny ? out : '<div class="tree-empty">没有匹配的会话或命令</div>');

    const segAtt = pendingApprovals().length;
    $('#segAttCnt').textContent = segAtt;
    $('#segRunCnt').textContent = String(D.projects.reduce((n, p) => n + p.sessions.filter((s) => s.status === 'term' || s.status === 'running').length, 0));

    $$('#tree [data-toggle-proj]').forEach((el) => el.addEventListener('click', () => {
      const id = el.dataset.toggleProj;
      state.openProjs.has(id) ? state.openProjs.delete(id) : state.openProjs.add(id);
      renderTree();
    }));
    $$('#tree [data-cmd-toggle]').forEach((el) => el.addEventListener('click', () => {
      const id = el.dataset.cmdToggle;
      state.openCmds.has(id) ? state.openCmds.delete(id) : state.openCmds.add(id);
      renderTree();
    }));
    $$('#tree .sess').forEach((el) => {
      el.addEventListener('click', () => {
        const tab = el.dataset.stab;
        if (el.dataset.sess === 's-codex') state.activeTab = 's-codex';
        else if (tab === 's-claude') state.activeTab = 's-claude';
        else state.activeTab = tab;
        activateTab(state.activeTab);
      });
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const s = D.projects.flatMap((p) => p.sessions).find((x) => x.id === el.dataset.sess);
        openCtxMenu(e.clientX, e.clientY, [
          { label: '打开会话', icon: 'eye', fn: () => activateTab(el.dataset.stab) },
          { label: '在分屏终端中打开', icon: 'columns', fn: () => { state.split = 2; setView('term'); } },
          hasPendingForSession(el.dataset.sess) ? { label: '前往处理审批', icon: 'clock', fn: () => { setView('chat'); highlightApproval(); } } : null,
          { sep: true },
          { label: '置顶该会话', icon: 'pin', fn: () => toast(`已置顶「${s.title}」`, 'ok') },
          { label: '从历史记录恢复', icon: 'history', fn: () => { state.rightOpen = true; setInspTab('history'); applyBodyGrid(); } },
        ].filter(Boolean));
      });
    });
    $$('#tree [data-cmd-run]').forEach((el) => el.addEventListener('click', () => {
      const name = el.dataset.cmdRun;
      if (el.dataset.cmdType === 'agent') { setView('chat'); toast(`已启动 ${name} 会话环境`, 'ok'); }
      else { setView('term'); runTermCommand(state.activePane, name); }
    }));
  }

  function highlightApproval() {
    requestAnimationFrame(() => {
      const card = $('#chatInner .approval:not(.resolved):not(.rejected)') || $('#chatInner .approval');
      if (card) { card.scrollIntoView({ behavior: 'smooth', block: 'center' }); card.style.boxShadow = '0 0 0 3px var(--amber-line)'; setTimeout(() => { card.style.boxShadow = ''; }, 1400); }
    });
  }

  /* ═══════════ 审批状态（全局唯一数据源） ═══════════ */
  function resolveApproval(id, act) {
    const ap = state.approvals[id];
    if (!ap || ap.state !== 'pending') return;
    ap.state = act === 'no' ? 'rejected' : act === 'always' ? 'always' : 'resolved';
    if (ap.state === 'rejected') ap.result = '';
    if (ap.state === 'resolved' || ap.state === 'always') { ap.result = ap.result || '命令执行完成 · exit code 0'; }
    // 两个审批都处理完后，把对应标签状态改为运行中
    if (!hasPendingForSession(ap.sessionId)) {
      const t = state.tabs.find((x) => x.id === ap.sessionId);
      if (t && t.status === 'att') t.status = 'run';
    }
    const sc = $('#chatScroll').scrollTop;
    renderChat(true);
    $('#chatScroll').scrollTop = sc;
    renderTree();
    renderInspector();
    syncApprovalChrome();
    const label = ap.state === 'rejected' ? '已拒绝执行' : ap.state === 'always' ? '已允许并加入本会话规则' : '已允许执行';
    toast(`${label}：${ap.kind}`, ap.state === 'rejected' ? 'warn' : 'ok');
  }

  function approvalHTML(ap) {
    if (!ap) return '';
    const pending = ap.state === 'pending';
    const cls = ap.state === 'rejected' ? 'rejected' : pending ? '' : 'resolved';
    const headTitle = pending ? `等待批准 · ${ap.kind} 执行请求` : ap.state === 'rejected' ? `已拒绝 · ${ap.kind}` : ap.state === 'always' ? `本会话允许 · ${ap.kind}` : `已允许并执行 · ${ap.kind}`;
    return `<div class="approval ${cls}" data-ap-card="${ap.id}">
      <div class="ap-h">
        <span>${icon(pending ? 'shield' : ap.state === 'rejected' ? 'x' : 'check-circle', 15)}</span>
        <span>${headTitle}</span>
        <span class="ap-badge">${esc(ap.provider)} · ${esc(ap.kind)}</span>
      </div>
      <div class="ap-body">
        <div class="ap-cmd"><span>$ ${esc(ap.command)}</span><span class="dim" style="font-size:10px">shell: powershell</span></div>
        ${pending ? `<div class="ap-reason">${esc(ap.reason)}</div>
          <div class="ap-actions">
            <button class="btn btn-sm btn-amber" data-ap="${ap.id}" data-act="once">允许一次</button>
            <button class="btn btn-sm" data-ap="${ap.id}" data-act="always">本会话允许</button>
            <button class="btn btn-sm btn-danger" data-ap="${ap.id}" data-act="no">拒绝</button>
            <span class="ap-kbd-hint">快捷键 <kbd>Y</kbd><kbd>A</kbd><kbd>N</kbd></span>
          </div>` : `<div style="font-size:11px;color:var(--muted)">${esc(ap.reason)}</div>`}
        ${!pending && ap.result ? `<div class="ap-result">${esc(ap.result)}</div>` : ''}
      </div>
    </div>`;
  }

  function syncApprovalChrome() {
    const n = pendingApprovals().length;
    $('#sbApprovalTxt').textContent = n ? `${n} 个会话等待审批` : '全部审批已处理';
    $('#sbApproval').classList.toggle('warn', n > 0);
    $('#bellDot').style.display = n ? '' : 'none';
    $('#mAttBadge').classList.toggle('hidden', n === 0);
    $('#mAttBadge').textContent = n;
    const gitCnt = $('#actbarGitCnt'); if (gitCnt) gitCnt.textContent = state.gitFiles.length;
    $$('.actbar .abtn').forEach((b) => { if (b.dataset.ab === 'git') { const c = b.querySelector('.cnt'); if (c) c.textContent = state.gitFiles.length; } });
  }

  /* ═══════════ 对话渲染与流式发送 ═══════════ */
  function renderChat(keepScroll = false) {
    const chat = state.chats[currentChatKey()] || state.chats['s-claude'];
    const who = currentChatKey() === 's-codex' ? 'Codex CLI' : 'Claude Code';
    const modelLabel = currentChatKey() === 's-codex' ? 'GPT-5.3 Codex' : MODELS[state.modelIdx];
    const box = $('#chatInner');
    const parts = [];
    let group = null;
    const assistantHead = (streaming) => `<div class="ai-head"><span class="ai-avatar">${icon('sparkles', 13)}</span><span>${who}</span><span class="ai-tag">${esc(modelLabel)}</span><span class="ai-time">${streaming ? '正在生成…' : '刚刚 · 思考 12s'}</span></div>`;
    const flushGroup = () => { if (group) { parts.push(`<div class="ai-block">${assistantHead(false)}${group}</div>`); group = null; } };

    chat.forEach((item) => {
      if (item.type === 'thinking') {
        if (!group) group = '';
        group += `<div style="display:flex;flex-direction:column;gap:4px"><div class="think-row" data-think="1">${icon('chevron-right', 12)}<span>${icon('brain', 13)}</span><span>思考过程 · 耗时 ${esc(item.duration)}</span><span class="dim mono" style="font-size:10px">点击${item.open ? '收起' : '展开'}</span></div>${item.open ? `<div class="think-detail">${esc(item.text)}</div>` : ''}</div>`;
      } else if (item.type === 'tools') {
        if (!group) group = '';
        group += `<div class="tools-box"><div class="tools-h" data-tools-toggle="1">${icon('sliders', 12)}<span>${esc(item.title)}</span><span class="cnt">${item.items.length} 次 · 全部成功</span><span style="margin-left:4px">${item.open ? '▾' : '▸'}</span></div>${item.open ? item.items.map((t) => `<div class="tool-row"><span class="tool-name">${esc(t.name)}</span><span class="tool-target">${esc(t.target)}</span><span class="tool-detail">${esc(t.detail)}</span><span class="tool-ok">${icon('check', 13)}</span></div>`).join('') : ''}</div>`;
      } else if (item.type === 'text') {
        if (!group) group = '';
        group += `<div class="prose">${item.html}</div>`;
      } else if (item.type === 'stream') {
        flushGroup();
        parts.push(`<div class="ai-block" id="streamBlock">${assistantHead(true)}<div class="prose" id="streamProse"></div></div>`);
      } else {
        flushGroup();
        if (item.type === 'user') parts.push(`<div class="msg-user-wrap"><div class="msg-user">${esc(item.text)}</div><div class="msg-meta-row">你 · ${esc(item.time)}</div></div>`);
        else if (item.type === 'approval') parts.push(approvalHTML(state.approvals[item.id]));
        else if (item.type === 'todo') {
          parts.push(`<div class="todo-card"><div class="todo-h">${icon('check-circle', 14)}<span>任务执行清单</span><span class="cnt">${item.done} / ${item.total} 已完成</span></div><div class="progress"><i style="width:${Math.round(item.done / item.total * 100)}%"></i></div>${item.items.map((t) => `<div class="todo-li ${t.state === 'done' ? 'done' : t.state === 'active' ? 'active' : ''}"><span class="todo-box">${t.state === 'done' ? icon('check', 10) : t.state === 'active' ? '<i></i>' : ''}</span><span>${esc(t.text)}</span></div>`).join('')}</div>`);
        } else if (item.type === 'changes') {
          const files = state.gitFiles.slice(0, 4);
          const add = files.reduce((a, f) => a + f.add, 0), del = files.reduce((a, f) => a + f.del, 0);
          parts.push(`<div class="changes-card"><div class="ch-h">${icon('git-branch', 14)}<span>本轮已更改文件</span><span class="right"><span class="stat-add">+${add}</span> <span class="stat-del">−${del}</span></span></div>${files.map((f) => `<button class="ch-file" data-open-diff="${esc(f.path)}"><span class="g-badge ${f.status === 'A' ? 'a' : ''}">${f.status}</span><span class="ch-path">${esc(f.path)}</span><span class="stat-add">+${f.add}</span><span class="stat-del">−${f.del}</span><span class="diffbar"><i class="a" style="flex:${f.add}"></i><i class="d" style="flex:${f.del}"></i></span></button>`).join('')}</div>`);
        }
      }
    });
    flushGroup();
    box.innerHTML = parts.join('');

    if (!keepScroll) $('#chatScroll').scrollTop = 0;

    $$('#chatInner [data-ap]').forEach((b) => b.addEventListener('click', () => resolveApproval(b.dataset.ap, b.dataset.act)));
    $$('#chatInner [data-open-diff]').forEach((b) => b.addEventListener('click', () => {
      const f = state.gitFiles.find((x) => x.path === b.dataset.openDiff);
      if (f) state.diffFile = f.path;
      setView('diff');
    }));
    $$('#chatInner [data-think]').forEach((b) => b.addEventListener('click', () => {
      const t = chat.find((x) => x.type === 'thinking'); if (t) { t.open = !t.open; renderChat(true); }
    }));
    $$('#chatInner [data-tools-toggle]').forEach((b) => b.addEventListener('click', () => {
      const t = chat.find((x) => x.type === 'tools'); if (t) { t.open = !t.open; renderChat(true); }
    }));
  }

  function defaultProseHTML() {
    return `<p>已完成定位与最小修复。原因与方案如下（未触碰 <code>portable-pty-patched</code> 补丁层）：</p><ol><li><code>terminal_service.rs</code> 的 <code>attach_terminal</code> 新增 <code>since_seq</code> 参数，按序号返回断线期间的增量字节。</li><li>前端 <button class="file-link" data-open-diff="src/services/sessionRestore.ts">sessionRestore.ts</button> 先拉取增量缓冲、再挂载 xterm 实例，消除竞态。</li><li>新增 <code>reconnect_replay.rs</code> 测试覆盖断线重放与并发写入。</li></ol>`;
  }

  function sendMessage() {
    const ta = $('#chatInput');
    const text = ta.value.trim();
    if (!text) { toast('请输入消息后再发送', 'warn'); ta.focus(); return; }
    if (state.view !== 'chat') setView('chat');
    if (state.stream.active) stopStream(false);
    const chat = state.chats[currentChatKey()];
    chat.push({ type: 'user', text, time: nowTime() });
    ta.value = '';
    state.ctxPct = Math.min(96, state.ctxPct + 3);
    $('#ctxPct').textContent = state.ctxPct + '%';
    $('#ctxRingFg').style.strokeDashoffset = (45.2 * (1 - state.ctxPct / 100)).toFixed(1);

    const responseHtml = `<p>收到，按当前「${PERMS.find(p => p.id === state.perm).label}」权限模式执行：${esc(text)}。</p><p>我会先检查 <code>sessionRestore.ts</code> 与 <code>terminal_service.rs</code> 的现有测试基线，保持改动范围最小；任何写入补丁层的操作都会先向你确认。正在运行 <code>cargo test --lib</code> 做回归校验。</p>`;
    chat.push({ type: 'stream' });
    renderChat();
    $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight;
    setSendStreamingUI(true);
    state.stream.active = true;
    state.stream.stop = false;

    // 用纯文本打字，最后替换为富文本 HTML，避免半截标签渲染
    const plain = '收到，按当前「' + PERMS.find(p => p.id === state.perm).label + '」权限模式执行。已定位到 sessionRestore.ts 的缓冲回放顺序，正在运行 cargo test --lib 做回归校验……';
    let i = 0;
    state.stream.timer = setInterval(() => {
      if (!state.stream.active) return;
      i = Math.min(plain.length, i + 3);
      const target = $('#streamProse');
      if (target) target.innerHTML = esc(plain.slice(0, i)) + (i < plain.length ? '<span class="stream-cursor"></span>' : '');
      $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight;
      if (i >= plain.length) {
        finishStream(responseHtml);
      }
    }, 36);
    state.stream.fullHtml = responseHtml;
  }

  function finishStream(html) {
    clearInterval(state.stream.timer);
    state.stream.active = false;
    const chat = state.chats[currentChatKey()];
    const idx = chat.findIndex((x) => x.type === 'stream');
    if (idx >= 0) chat[idx] = { type: 'text', html: html || '<p>已手动停止本次生成。</p>' };
    else chat.push({ type: 'text', html: html || '<p>已手动停止本次生成。</p>' });
    // 保持输入框内容不被打断（允许插话）
    renderChat();
    $$('#chatInner [data-open-diff]').forEach((b) => b.addEventListener('click', () => { state.diffFile = b.dataset.openDiff; setView('diff'); }));
    setSendStreamingUI(false);
    toast(html ? 'AI 回复已完成' : '已停止生成', html ? 'ok' : 'warn', 2000);
  }

  function stopStream(keepMessage = true) {
    if (!state.stream.active) return;
    clearInterval(state.stream.timer);
    if (keepMessage) {
      const cur = $('#streamProse');
      const txt = cur ? cur.textContent.replace('▍', '').trim() : '';
      finishStream(`<p>${esc(txt || '已收到插话指令，切换处理新的输入。')}</p>`);
    } else {
      state.stream.active = false;
      clearInterval(state.stream.timer);
      state.chats[currentChatKey()] = state.chats[currentChatKey()].filter((x) => x.type !== 'stream');
      setSendStreamingUI(false);
    }
  }

  function setSendStreamingUI(streaming) {
    const btn = $('#sendBtn');
    btn.classList.toggle('stop', streaming);
    btn.title = streaming ? '停止生成' : '发送';
    btn.innerHTML = streaming ? icon('square', 12) : icon('arrow-up', 16);
  }

  /* ═══════════ 输入区下拉与键盘审批 ═══════════ */
  function renderMenus() {
    $('#permMenu').innerHTML = PERMS.map((p) => `<button data-perm-opt="${p.id}" class="${state.perm === p.id ? 'sel' : ''}"><span>${p.label}</span>${state.perm === p.id ? icon('check', 12) : ''}</button>`).join('');
    $('#modelMenu').innerHTML = MODELS.map((m, i) => `<button data-model-opt="${i}" class="${state.modelIdx === i ? 'sel' : ''}"><span>${m}</span>${state.modelIdx === i ? icon('check', 12) : ''}</button>`).join('');
    $$('#permMenu [data-perm-opt]').forEach((b) => b.onclick = () => {
      state.perm = b.dataset.permOpt;
      $('#permLabel').textContent = PERMS.find((p) => p.id === state.perm).label;
      closeMenus(); renderMenus();
      toast(`权限模式切换为「${PERMS.find((p) => p.id === state.perm).label}」`, 'ok');
    });
    $$('#modelMenu [data-model-opt]').forEach((b) => b.onclick = () => {
      state.modelIdx = Number(b.dataset.modelOpt);
      $('#modelLabel').textContent = MODELS[state.modelIdx];
      $('#modelChip').textContent = MODELS[state.modelIdx];
      closeMenus(); renderMenus(); renderChat(true);
      toast(`模型已切换为 ${MODELS[state.modelIdx]}`, 'ok');
    });
  }
  function closeMenus() {
    $$('.menu.open').forEach((m) => m.classList.remove('open'));
  }

  /* ═══════════ 终端与分屏 ═══════════ */
  function renderTerm() {
    const grid = $('#termGrid');
    grid.className = 'term-grid l' + state.split;
    const count = state.split;
    grid.innerHTML = Array.from({ length: count }, (_, i) => {
      const p = state.termPanes[i];
      return `<div class="term-pane ${state.activePane === i ? 'active-pane' : ''}" data-pane="${i}">
        <div class="term-pane-hd">
          <span style="width:6px;height:6px;border-radius:50%;background:var(--term-green);display:inline-block"></span>
          <span class="tp-title">${esc(p.title)}</span>
          <div class="right"><span>${esc(p.tag)}</span><span>${i === state.activePane ? '● 聚焦' : ''}</span></div>
        </div>
        <div class="term-view" id="termView-${i}">
          <div>${p.lines.map((l) => `<div class="t-line ${clsForLine(l[0])}">${esc(l[1]) || '&nbsp;'}</div>`).join('')}</div>
          <div class="term-input-row"><span class="prompt">${esc(p.prompt)}</span><input data-term-input="${i}" aria-label="终端 ${i + 1} 命令输入" placeholder="${i === 0 ? '输入命令回车（试试 help / git log / pnpm build）' : '输入命令…'}" autocomplete="off" /></div>
        </div>
      </div>`;
    }).join('');
    $('#termStripInfo').textContent = `终端阵列 · ${count === 1 ? '单窗格' : count === 2 ? '2×1 水平分屏' : '2×2 四宫格'} · 点击窗格聚焦`;
    $$('#termGrid .term-pane').forEach((pane) => pane.addEventListener('mousedown', () => {
      const idx = Number(pane.dataset.pane);
      if (state.activePane !== idx) { state.activePane = idx; $$('#termGrid .term-pane').forEach((el, i) => { el.classList.toggle('active-pane', i === idx); const s = el.querySelector('.term-pane-hd .right span:last-child'); if (s) s.textContent = i === idx ? '● 聚焦' : ''; }); }
    }));
    $$('#termGrid [data-term-input]').forEach((inp) => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          const idx = Number(inp.dataset.termInput);
          runTermCommand(idx, inp.value.trim());
        }
      });
    });
  }
  function clsForLine(t) {
    return { cmd: 't-cmd', dim: 't-dim', ok: 't-ok', warn: 't-warn', err: 't-err', info: 't-info' }[t] || '';
  }
  function renderTermLinesOnly(idx) {
    const p = state.termPanes[idx];
    const view = $('#termView-' + idx);
    if (!view) return;
    const linesBox = view.firstElementChild;
    linesBox.innerHTML = p.lines.map((l) => `<div class="t-line ${clsForLine(l[0])}">${esc(l[1]) || '&nbsp;'}</div>`).join('');
    view.scrollTop = view.scrollHeight;
  }

  function runTermCommand(idx, cmd) {
    if (!cmd) return;
    const p = state.termPanes[idx];
    p.lines.push(['cmd', `${p.prompt} ${cmd}`]);
    const c = cmd.toLowerCase();
    if (c === 'clear') { p.lines = []; renderTermLinesOnly(idx); return; }
    if (c === 'help') {
      p.lines.push(['dim', '支持命令：git status · git log --oneline -3 · ls · pwd · pnpm build · cargo test --lib · clear']);
    } else if (c.startsWith('git status')) {
      p.lines.push(['warn', ' M src/services/sessionRestore.ts'], ['warn', ' M src-tauri/src/services/terminal_service.rs'], ['ok', '?? src-tauri/tests/reconnect_replay.rs'], ['dim', '位于分支 feat/pty-reconnect']);
    } else if (c.startsWith('git log')) {
      p.lines.push(['info', 'a91f3c2 fix(terminal): replay PTY scrollback since last_seq'], ['', '8e04b11 feat(settings): group navigation and search'], ['', '5c77d09 test(web): add session restore e2e checks']);
    } else if (c === 'ls' || c === 'dir') {
      p.lines.push(['', 'src/   src-tauri/   docs/   scripts/   package.json   Cargo.toml']);
    } else if (c === 'pwd') {
      p.lines.push(['', p.cwd]);
    } else if (c.includes('pnpm build') || c.includes('cargo test')) {
      p.lines.push(['dim', '任务已下发到 PTY，正在执行…']);
      renderTermLinesOnly(idx);
      setTimeout(() => {
        if (c.includes('pnpm build')) p.lines.push(['info', 'vite v6.3.5 building for production…'], ['ok', '✓ built in 3.18s · exit code 0']);
        else p.lines.push(['ok', 'test result: ok. 24 passed; 0 failed (1.12s) · exit code 0']);
        renderTermLinesOnly(idx);
        toast(`「${cmd}」执行完成 · exit 0`, 'ok');
      }, 900);
      const inp = $(`[data-term-input="${idx}"]`); if (inp) inp.value = '';
      return;
    } else {
      p.lines.push(['dim', `${cmd}：命令已发送到 PowerShell 会话（退出码 0）`]);
    }
    const inp = $(`[data-term-input="${idx}"]`); if (inp) inp.value = '';
    renderTermLinesOnly(idx);
  }
  function toggleSplit2() {
    state.split = state.split === 2 ? 1 : 2;
    setView('term');
  }

  /* ═══════════ Git Diff ═══════════ */
  function renderDiff() {
    const files = state.gitFiles;
    $('#stagedCountTxt').textContent = `${files.filter((f) => f.staged).length}/${files.length} 已暂存`;
    $('#diffFileList').innerHTML = files.map((f) => `<div class="df-item ${state.diffFile === f.path ? 'sel' : ''}" data-df="${esc(f.path)}" style="display:flex;align-items:center;gap:7px">
      <input type="checkbox" class="g-check" data-stage="${esc(f.path)}" ${f.staged ? 'checked' : ''} aria-label="暂存 ${esc(f.short)}" style="width:12px;height:12px;accent-color:var(--accent-solid);flex-shrink:0" />
      <span class="g-badge ${f.status === 'A' ? 'a' : ''}">${f.status}</span>
      <span class="df-name" title="${esc(f.path)}">${esc(f.short)}</span>
      <span class="mono" style="font-size:9.5px;color:var(--muted)">+${f.add}</span>
    </div>`).join('');

    $$('#diffFileList [data-df]').forEach((el) => el.addEventListener('click', (e) => {
      if (e.target.matches('input[type=checkbox]')) return;
      state.diffFile = el.dataset.df; renderDiff();
    }));
    $$('#diffFileList [data-stage]').forEach((cb) => cb.addEventListener('change', (e) => {
      e.stopPropagation();
      const f = state.gitFiles.find((x) => x.path === cb.dataset.stage); if (f) f.staged = cb.checked;
      $('#stagedCountTxt').textContent = `${files.filter((x) => x.staged).length}/${files.length} 已暂存`;
      renderInspector(); syncApprovalChrome();
    }));

    const f = state.gitFiles.find((x) => x.path === state.diffFile) || state.gitFiles[0];
    if (!f) {
      $('#diffPathTxt').textContent = '工作区干净'; $('#diffBody').innerHTML = '<div class="dim" style="padding:40px;text-align:center;font-family:var(--font)">没有未提交的变更</div>';
      return;
    }
    state.diffFile = f.path;
    $('#diffPathTxt').textContent = f.path;
    $('#diffAddTxt').textContent = '+' + f.add;
    $('#diffDelTxt').textContent = '−' + f.del;
    $('#btnDiffMode').textContent = state.sideBySide ? '行内对比' : '并排对比';
    $('#btnStageCurrent').textContent = f.staged ? '取消暂存' : '暂存文件';

    const lines = D.diffs[f.path] || D.diffs.default;
    if (!state.sideBySide) {
      let oldLn = 84, newLn = 84;
      const rows = lines.map((l) => {
        const m = l.s.match(/^@@ -(\d+),\d+ \+(\d+),/);
        if (m) { oldLn = Number(m[1]); newLn = Number(m[2]); }
        let a = '', b = '', sign = ' ', cls = l.t === 'meta' ? 'meta' : l.t;
        if (l.t === 'ctx') { a = oldLn++; b = newLn++; }
        else if (l.t === 'del') { a = oldLn++; sign = '-'; }
        else if (l.t === 'add') { b = newLn++; sign = '+'; }
        return `<div class="dl ${cls}"><span class="ln">${a}</span><span class="ln">${b}</span><span class="sign">${sign}</span><span>${esc(l.s.replace(/^[-+ ]/, ''))}</span></div>`;
      }).join('');
      $('#diffBody').innerHTML = `<div class="diff-code">${rows}</div>`;
    } else {
      const left = lines.filter((l) => l.t !== 'add').map((l) => `<div class="dl ${l.t === 'del' ? 'del' : l.t === 'meta' ? 'meta' : 'ctx'}"><span class="sign">${l.t === 'del' ? '-' : ' '}</span><span>${esc(l.s.replace(/^[-+ ]/, ''))}</span></div>`).join('');
      const right = lines.filter((l) => l.t !== 'del').map((l) => `<div class="dl ${l.t === 'add' ? 'add' : l.t === 'meta' ? 'meta' : 'ctx'}"><span class="sign">${l.t === 'add' ? '+' : ' '}</span><span>${esc(l.s.replace(/^[-+ ]/, ''))}</span></div>`).join('');
      $('#diffBody').innerHTML = `<div class="side-diff"><div class="side-col"><div class="side-col-hd">原始 · HEAD</div>${left}</div><div class="side-col"><div class="side-col-hd">修改后 · 工作区</div>${right}</div></div>`;
    }
    renderInspector(); syncApprovalChrome();
  }

  function commitStaged() {
    const staged = state.gitFiles.filter((f) => f.staged);
    if (!staged.length) { toast('请先勾选或暂存至少一个文件', 'warn'); return; }
    const msg = $('#commitMsgInput').value.trim() || `fix(terminal): ${staged[0].short} 会话恢复改进`;
    openModal({
      title: '确认提交 Git 变更',
      body: `<p>将把 <strong>${staged.length}</strong> 个已暂存文件提交到分支 <code class="mono">feat/pty-reconnect</code>：</p><div class="ap-cmd" style="margin:0;white-space:normal;word-break:break-all">${esc(msg)}</div><p style="font-size:11.5px;color:var(--muted)">提交仅在本地仓库生成 commit，不会自动 push 到远端。</p>`,
      actions: [
        { label: '取消', cls: '', fn: closeModal },
        { label: '确认提交', cls: 'btn-primary', fn: () => {
          state.gitFiles = state.gitFiles.filter((f) => !f.staged);
          state.tabs.forEach((t) => { if (t.id === 's-git') t.count = state.gitFiles.length; });
          closeModal(); renderDiff(); syncApprovalChrome(); renderTree();
          toast(`已创建本地提交（${staged.length} 个文件）`, 'ok');
        } },
      ],
    });
  }

  /* ═══════════ 定时任务 ═══════════ */
  function renderTasks() {
    const t = state.tasks;
    $('#taskKpis').innerHTML = [
      { label: '已启用任务', val: `${t.filter(x => x.enabled).length}`, small: `/ ${t.length}`, foot: 'cron 计划已注册', cls: '' },
      { label: '正在运行', val: String(t.filter(x => x.status === 'run').length), small: '', foot: '活跃 PTY 子进程', cls: 'ok' },
      { label: '今日已执行', val: '14', small: '次', foot: '成功 13 · 失败 1', cls: '' },
      { label: '最近异常', val: String(t.filter(x => x.status === 'error').length), small: '', foot: '需关注失效锚点', cls: t.some(x => x.status === 'error') ? 'warn' : '' },
    ].map((k) => `<div class="kpi-card ${k.cls}"><div class="kpi-label"><span>${k.label}</span></div><div class="kpi-val">${k.val}<small>${k.small}</small></div><div class="kpi-foot">${k.foot}</div></div>`).join('');

    $$('#taskFilterSeg button').forEach((b) => b.classList.toggle('active', b.dataset.tf === state.taskFilter));
    const q = state.taskQuery.toLowerCase();
    const list = t.filter((x) => {
      if (state.taskFilter === 'enabled' && !x.enabled) return false;
      if (state.taskFilter === 'running' && x.status !== 'run') return false;
      if (state.taskFilter === 'error' && x.status !== 'error') return false;
      if (state.taskFilter === 'paused' && x.enabled) return false;
      if (q && !(x.name + x.target + x.human).toLowerCase().includes(q)) return false;
      return true;
    });
    $('#taskListCount').textContent = `${list.length} 条记录`;
    $('#taskList').innerHTML = list.length ? list.map((x) => {
      const stMap = { run: ['run', '运行中'], ok: ['ok', '正常'], paused: ['paused', '已暂停'], error: ['error', '异常'] };
      const st = x.enabled ? stMap[x.status] : stMap.paused;
      return `<div class="task-row" data-task-row="${x.id}">
        <div class="task-ic">${icon(x.target.includes('SSH') ? 'cloud' : 'terminal', 15)}</div>
        <div class="task-main">
          <div class="task-name"><span>${esc(x.name)}</span><span class="cron-tag">${esc(x.cron)}</span><span class="st-pill ${st[0]}">${st[1]}</span></div>
          <div class="task-meta"><span>${esc(x.human)} · ${esc(x.target)}</span></div>
        </div>
        <div class="task-side"><div>下次：${esc(x.enabled ? x.next : '已暂停')}</div><small>${esc(x.last)}</small></div>
        <div class="task-actions">
          <button class="btn btn-sm" data-task-run="${x.id}" title="立即执行一次" ${x.status === 'run' && !x.enabled ? 'disabled' : ''}>${icon('play', 11)}</button>
          <button class="btn btn-sm btn-ghost" data-task-del="${x.id}" title="删除任务" aria-label="删除 ${esc(x.name)}">${icon('trash', 13)}</button>
          <button class="switch ${x.enabled ? 'on' : ''}" role="switch" aria-checked="${x.enabled}" data-task-sw="${x.id}" title="${x.enabled ? '停用任务' : '启用任务'}" aria-label="启用开关 ${esc(x.name)}"></button>
        </div>
      </div>`;
    }).join('') : '<div class="dim" style="padding:28px;text-align:center">没有符合当前筛选条件的任务</div>';

    $$('#taskList [data-task-sw]').forEach((b) => b.onclick = () => {
      const x = state.tasks.find((k) => k.id === b.dataset.taskSw);
      x.enabled = !x.enabled;
      x.status = x.enabled ? 'ok' : 'paused';
      if (x.enabled) x.next = '12 分钟后';
      renderTasks();
      toast(`${x.name} 已${x.enabled ? '启用' : '暂停'}`, x.enabled ? 'ok' : '');
    });
    $$('#taskList [data-task-run]').forEach((b) => b.onclick = () => {
      const x = state.tasks.find((k) => k.id === b.dataset.taskRun);
      if (x.status === 'run') { toast(`「${x.name}」正在运行中`, 'warn'); return; }
      x.status = 'run'; x.last = '正在执行…'; renderTasks();
      toast(`已手动触发「${x.name}」`, '');
      setTimeout(() => { x.status = 'ok'; x.last = '刚刚成功 · 2.4s'; renderTasks(); toast(`「${x.name}」执行成功`, 'ok'); }, 1400);
    });
    $$('#taskList [data-task-del]').forEach((b) => b.onclick = () => {
      const x = state.tasks.find((k) => k.id === b.dataset.taskDel);
      openModal({
        title: '删除定时任务',
        body: `<p>确定删除任务 <strong>${esc(x.name)}</strong>（${esc(x.human)}）吗？已产生的运行历史记录会保留。</p>`,
        actions: [{ label: '取消', fn: closeModal }, { label: '确认删除', cls: 'btn-danger', fn: () => { state.tasks = state.tasks.filter((k) => k.id !== x.id); closeModal(); renderTasks(); toast(`已删除「${x.name}」`, 'warn'); } }],
      });
    });
  }

  function openNewTaskModal() {
    openModal({
      title: '新建定时任务',
      body: `<div class="form-grid">
        <div class="form-row"><label for="ntName">任务名称</label><input id="ntName" value="夜间 Rust 回归测试" placeholder="输入任务名称" /></div>
        <div class="form-row"><label for="ntCron">执行计划</label><select id="ntCron"><option value="0 2 * * *|每天 02:00">每天 02:00（0 2 * * *）</option><option value="0 9 * * *|每天 09:00">每天 09:00（0 9 * * *）</option><option value="*/30 * * * *|每 30 分钟">每 30 分钟（*/30 * * * *）</option></select></div>
        <div class="form-row"><label for="ntCmd">执行命令 / 目标</label><input id="ntCmd" value="terminal-buddy · cargo test --lib" placeholder="终端命令或 AI 任务描述" /></div>
      </div>`,
      actions: [{ label: '取消', fn: closeModal }, { label: '创建任务', cls: 'btn-primary', fn: () => {
        const name = $('#ntName').value.trim() || '未命名任务';
        const [cron, human] = $('#ntCron').value.split('|');
        const target = $('#ntCmd').value.trim() || 'PowerShell 7';
        state.tasks.unshift({ id: 't' + Date.now(), name, cron, human, target, enabled: true, status: 'ok', next: '2 小时后', last: '尚未执行' });
        closeModal(); state.taskFilter = 'all'; renderTasks(); toast(`已创建定时任务「${name}」`, 'ok');
      } }],
    });
  }

  /* ═══════════ 设置中心 ═══════════ */
  function swRow(id, label, desc) {
    const on = !!state.toggles[id];
    return `<div class="setting-row"><div class="setting-info"><div class="setting-label">${label}</div><div class="setting-desc">${desc}</div></div><button class="switch ${on ? 'on' : ''}" role="switch" aria-checked="${on}" data-set-sw="${id}" aria-label="${label}"></button></div>`;
  }
  function renderSettings() {
    // 搜索过滤导航
    const q = state.setQuery.trim().toLowerCase();
    $('#setNavList').innerHTML = D.settingsGroups.map((g) => {
      const items = g.items.filter((it) => !q || it.label.toLowerCase().includes(q));
      if (!items.length) return '';
      return `<div class="set-g-label">${g.label}</div>` + items.map((it) => `<button class="set-nav-item ${state.setGroup === it.id ? 'active' : ''}" data-set-g="${it.id}">${icon(it.icon, 14)}<span>${it.label}</span></button>`).join('');
    }).join('') || '<div class="dim" style="padding:10px;font-size:11.5px">无匹配设置项</div>';

    $$('#setNavList [data-set-g]').forEach((b) => b.onclick = () => {
      state.setGroup = b.dataset.setGroup; renderSettings();
      $('#settingsLayout').classList.remove('set-nav-open');
    });

    const content = $('#setContent');
    if (state.setGroup === 'appearance') {
      const modes = [
        { id: 'dark', name: '仪器暗室', sub: '#10161F · 低光专注', bg: '#10161F', p: '#18222E', a: '#4CC9E0' },
        { id: 'light', name: '白昼实验台', sub: '#F1F4F8 · 明亮桌面', bg: '#F1F4F8', p: '#FFFFFF', a: '#0E7490' },
      ];
      const swatches = [['cyan', '#4CC9E0'], ['cobalt', '#3B82F6'], ['phosphor', '#22C55E'], ['amber', '#F59E0B']];
      content.innerHTML = `
        <div class="page-title-row"><div><div class="page-title" style="font-size:16px">外观与仪器校准</div><div class="page-sub">所有改动实时应用到当前预览，持久化使用现有 settings 通道。</div></div></div>
        <div class="card-panel"><div class="card-panel-h"><span>仪器亮度模式</span><span class="mono dim" style="font-size:10px">data-theme</span></div>
          <div style="padding:12px 14px"><div class="theme-mode-cards">${modes.map((m) => `<button class="tmc ${state.theme === m.id ? 'sel' : ''}" data-tmc-theme="${m.id}"><div class="tmc-preview" style="background:${m.bg}"><i style="width:24%;background:${m.p};border-right:1px solid rgba(120,140,170,.2)"></i><i style="flex:1;background:transparent;position:relative"><b style="display:block;height:8px;margin:10px 12px;background:${m.a};opacity:.75;border-radius:2px"></b><b style="display:block;height:20px;margin:0 12px;background:${m.p};border:1px solid rgba(120,140,170,.2);border-radius:3px"></b></i></div><div class="tmc-name">${m.name}</div><div class="tmc-sub">${m.sub}</div></button>`).join('')}</div></div>
        </div>
        <div class="card-panel"><div class="card-panel-h"><span>强调色校准（只改交互强调，不改语义状态色）</span></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">当前校准：${ACCENT_LABEL[state.accent]}</div><div class="setting-desc">运行绿、审批琥珀、危险红保持固定语义，避免色盲误读。</div></div></div>
          <div style="padding:0 14px 12px"><div class="swatch-row">${swatches.map(([k, hex]) => `<button class="swatch-btn ${state.accent === k ? 'sel' : ''}" data-swatch="${k}"><span class="swatch-dot" style="background:${hex}"></span>${ACCENT_LABEL[k]}</button>`).join('')}</div></div>
        </div>
        <div class="card-panel"><div class="card-panel-h"><span>密度与检查器</span></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">紧凑读数密度</div><div class="setting-desc">会话行内边距由 6px 降为 4px，导航与检查器宽度收窄 20px，单屏多显示约 3 条会话。</div></div><button class="switch ${state.density === 'compact' ? 'on' : ''}" data-act="density" role="switch" aria-checked="${state.density === 'compact'}" aria-label="紧凑读数密度"></button></div>
          ${swRow('inspDefault', '默认展开右侧上下文检查器', '显示 Git 变更、历史会话与当前会话遥测（CPU / 上下文占用）')}
          ${swRow('compactRows', '会话列表仅显示单行标题', '隐藏副标题元数据，将 264px 宽度留给更长会话标题')}
        </div>`;
      $$('[data-tmc-theme]', content).forEach((b) => b.onclick = () => setTheme(b.dataset.tmcTheme));
      $$('[data-swatch]', content).forEach((b) => b.onclick = () => setAccent(b.dataset.swatch));
      $('[data-act="density"]', content).onclick = (e) => setDensity(state.density === 'compact' ? 'standard' : 'compact', e.currentTarget);
      bindSettingSwitches(content);
      return;
    }

    const rows = {
      behavior: `
        <div class="card-panel"><div class="card-panel-h"><span>终端会话行为</span></div>
          ${swRow('restoreTabs', '启动时恢复上次打开的标签', '重启桌面端后按会话列表恢复 xterm 标签与布局比例')}
          ${swRow('confirmClose', '关闭运行中会话前二次确认', 'PTY 或 AI 会话仍在输出时弹出确认框，避免误杀长任务')}
          ${swRow('autoSave', '离开会话时自动保存草稿', '输入坞未发送的文本随会话 ID 独立保存')}
        </div>`,
      hotkeys: `
        <div class="card-panel"><div class="card-panel-h"><span>全局快捷键（原型已支持带 ★ 的按键）</span></div>
          ${[
            ['打开命令面板', 'Ctrl K', true], ['切换左侧工作区树', 'Ctrl B', true], ['切换右侧上下文检查器', 'Ctrl J', true],
            ['隐藏 / 显示评审导览 ★', 'H', true], ['进入设置中心', 'Ctrl ,', false], ['切换深浅主题', 'Ctrl Alt T', false],
          ].map(([l, k, ok]) => `<div class="setting-row"><div class="setting-info"><div class="setting-label">${l}</div><div class="setting-desc">${ok ? '在当前原型中可直接按键体验' : '规划中组合键（点击按钮模拟绑定）'}</div></div><div class="setting-ctrl"><kbd>${k}</kbd><button class="btn btn-sm" data-hk="${l}">修改</button></div></div>`).join('')}
        </div>`,
      data: `
        <div class="card-panel"><div class="card-panel-h"><span>数据存储与目录</span></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">数据目录</div><div class="setting-desc mono">%APPDATA%/TerminalBuddy/data</div></div><div class="setting-ctrl"><button class="btn btn-sm" data-demo-toast="已在文件管理器中打开数据目录（演示）">打开目录</button></div></div>
          ${swRow('autoSave', '原子写入配置快照', '使用 atomic_write 落盘，异常断电不损坏 settings JSON')}
          <div class="setting-row"><div class="setting-info"><div class="setting-label">导出 / 清理历史缓存</div><div class="setting-desc">导出会话 JSONL 与终端回放记录</div></div><div class="setting-ctrl"><button class="btn btn-sm" data-demo-toast="已导出 24 个会话历史（演示）">导出历史</button><button class="btn btn-sm btn-danger" data-demo-toast="已清理 128 MB 回放缓存（演示）">清理缓存</button></div></div>
        </div>`,
      profiles: `
        <div class="card-panel"><div class="card-panel-h"><span>项目与连接档案</span></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">Windows PowerShell 7</div><div class="setting-desc mono">pwsh.exe -NoLogo · D:\terminal-buddy</div></div><span class="st-pill ok">默认</span></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">生产网关 SSH</div><div class="setting-desc mono">root@10.20.0.15:22 · 密钥认证</div></div><span class="st-pill run">已连接</span></div>
          ${swRow('sshKeepAlive', 'SSH 断线自动重连并回放字节缓冲', '结合 last_seq 增量恢复断线期间的输出')}
        </div>`,
      'web-auth': `
        <div class="card-panel"><div class="card-panel-h"><span>网页端访问安全</span></div>
          ${swRow('bridgeAuth', '强制浏览器 Token 认证', '所有 HTTP/WS 请求必须携带终端会话令牌')}
          ${swRow('allowLan', '允许局域网设备访问（0.0.0.0 绑定）', '关闭时仅监听 127.0.0.1 回环地址')}
        </div>`,
      'agent-cli': `
        <div class="card-panel"><div class="card-panel-h"><span>已安装 Agent CLI</span></div>
          ${[['Claude Code CLI', '2.1.34 · ~/.local/bin/claude', 'run', '已就绪'], ['OpenAI Codex CLI', '0.62.0 · npm 全局安装', 'ok', '已就绪'], ['Antigravity CLI', '未检测到可执行文件', 'paused', '未安装']].map(([n, p, cls, st]) => `<div class="setting-row"><div class="setting-info"><div class="setting-label">${n}</div><div class="setting-desc mono">${p}</div></div><div class="setting-ctrl"><span class="st-pill ${cls}">${st}</span><button class="btn btn-sm" data-demo-toast="已重新探测 ${n} 版本（演示）">重新探测</button></div></div>`).join('')}
          ${swRow('autoUpdateCli', '后台自动更新 CLI 版本', '新版本发布后先提示，确认空闲时再升级')}
        </div>`,
      'llm-providers': `
        <div class="card-panel"><div class="card-panel-h"><span>模型供应商</span></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">Anthropic 官方直连</div><div class="setting-desc">API Key 已配置 · 密钥保存在系统凭据管理器</div></div><div class="setting-ctrl"><button class="btn btn-sm" data-test-conn="Anthropic">测试连接</button></div></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">企业中转网关（OpenAI 兼容）</div><div class="setting-desc mono">https://llm-proxy.corp.internal/v1</div></div><div class="setting-ctrl"><button class="btn btn-sm" data-test-conn="中转网关">测试连接</button></div></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">默认推理强度</div><div class="setting-desc">影响思考预算与单回合 token 消耗</div></div><div class="setting-ctrl"><select class="input-select"><option>高（均衡推荐）</option><option>中</option><option>最高（深度推理）</option></select></div></div>
        </div>`,
      'ai-usage': `
        <div class="card-panel"><div class="card-panel-h"><span>用量告警与预算</span></div>
          ${swRow('kimiUsageAlert', '配额低于 20% 时发送桌面通知', '防止长任务中途触发模型限流')}
          <div class="setting-row"><div class="setting-info"><div class="setting-label">月度软预算上限</div><div class="setting-desc">超出预算后仅告警，不强制中断正在运行的会话</div></div><div class="setting-ctrl"><select class="input-select"><option>¥ 300</option><option>¥ 600</option><option>¥ 1,200</option></select></div></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">查看完整用量报表</div><div class="setting-desc">按模型 / 项目 / 请求明细拆解</div></div><button class="btn btn-sm btn-primary" id="goUsageFromSet">打开用量中心</button></div>
        </div>`,
      'web-management': `
        <div class="card-panel"><div class="card-panel-h"><span>Web 服务与远程访问</span></div>
          <div class="setting-row"><div class="setting-info"><div class="setting-label">Web 服务端口</div><div class="setting-desc mono">http://127.0.0.1:9600 · 运行中</div></div><div class="setting-ctrl"><span class="st-pill run">正常</span><button class="btn btn-sm" data-demo-toast="已在默认浏览器打开 Web 端（演示）">打开网页端</button></div></div>
          ${swRow('bridgeAuth', 'Web 端使用终端权限 Actor=Web 校验', '敏感终端写入按 Web 身份授权，不复用 Pc 权限')}
        </div>`,
    };
    const labelMap = {};
    D.settingsGroups.forEach((g) => g.items.forEach((it) => { labelMap[it.id] = it.label; }));
    content.innerHTML = `<div class="page-title-row"><div><div class="page-title" style="font-size:16px">${esc(labelMap[state.setGroup] || '设置')}</div><div class="page-sub">设置项使用卡片面板分组，右侧为当前控件读数。</div></div></div>` + (rows[state.setGroup] || rows.behavior);
    bindSettingSwitches(content);
    $$('[data-hk]', content).forEach((b) => b.onclick = () => { b.textContent = '按下按键…'; setTimeout(() => { b.textContent = '修改'; toast(`已为「${b.dataset.hk}」保留原快捷键`, ''); }, 900); });
    $$('[data-demo-toast]', content).forEach((b) => b.onclick = () => toast(b.dataset.demoToast, 'ok'));
    $$('[data-test-conn]', content).forEach((b) => b.onclick = () => { b.textContent = '测试中…'; b.disabled = true; setTimeout(() => { b.textContent = '测试连接'; b.disabled = false; toast(`${b.dataset.testConn} 连接成功 · 延迟 186ms`, 'ok'); }, 900); });
    const goU = $('#goUsageFromSet'); if (goU) goU.onclick = () => setView('usage');
  }

  function bindSettingSwitches(root) {
    $$('[data-set-sw]', root).forEach((b) => b.onclick = () => {
      const k = b.dataset.setSw;
      state.toggles[k] = !state.toggles[k];
      b.classList.toggle('on', state.toggles[k]);
      b.setAttribute('aria-checked', state.toggles[k]);
      if (k === 'inspDefault') { state.rightOpen = state.toggles[k]; applyBodyGrid(); }
      if (k === 'compactRows') {
        document.documentElement.style.setProperty('--row-py', state.toggles[k] ? '3px' : '');
      }
    });
  }

  /* ═══════════ 用量中心 ═══════════ */
  function renderUsage() {
    const factor = state.usageCurrency === 'USD' ? 1 : 7.2;
    const sym = state.usageCurrency === 'USD' ? '$' : '¥';
    const mult = state.usageRange === 'today' ? 0.36 : state.usageRange === '30d' ? 3.9 : 1;
    const totalTok = (15.8 * mult).toFixed(1);
    const cost = (48.62 * mult * factor).toFixed(2);
    $$('#usageRangeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.ur === state.usageRange));
    $('#btnCurrency').textContent = state.usageCurrency === 'USD' ? 'USD $' : 'CNY ¥';

    $('#usageKpis').innerHTML = [
      { label: '累计 Token 消耗', val: `${totalTok}`, small: 'M', foot: '输入占比 78% · 缓存命中 91%', cls: '' },
      { label: `折算费用（${state.usageCurrency}）`, val: `${sym}${cost}`, small: '', foot: '按公开牌价实时估算', cls: '' },
      { label: '平均首字延迟 TTFT', val: '0.84', small: 's', foot: 'P95 首字 1.62s', cls: 'ok' },
      { label: '请求成功率', val: '99.4', small: '%', foot: `共 ${Math.round(342 * mult)} 次请求`, cls: 'ok' },
    ].map((k) => `<div class="kpi-card ${k.cls}"><div class="kpi-label"><span>${k.label}</span></div><div class="kpi-val">${k.val}<small>${k.small}</small></div><div class="kpi-foot">${k.foot}</div></div>`).join('');

    const S = D.usageSeries;
    const totals = S.values[0].map((_, i) => S.values.reduce((acc, row) => acc + row[i], 0));
    const maxTotal = Math.max(...totals);
    $('#usageBarChart').innerHTML = totals.map((tot, i) => {
      const h = Math.round((tot / maxTotal) * 120);
      const segs = S.values.map((row, r) => `<i style="height:${Math.max(2, Math.round(row[i] / maxTotal * 120))}px;background:${S.colors[r]}" title="${S.labels[r]}：${row[i].toFixed(1)}M"></i>`).join('');
      return `<div class="bar-col" title="${D.usageDays[i]}：共 ${tot.toFixed(1)}M tokens"><div class="bar-stack" style="height:${h}px">${segs}</div><span class="bar-day ${i === 6 ? 'today' : ''}">${D.usageDays[i]}</span></div>`;
    }).join('');
    $('#usageLegend').innerHTML = S.labels.map((l, i) => `<span><i class="legend-dot" style="background:${S.colors[i]}"></i>${l}</span>`).join('');
    $('#modelShareList').innerHTML = D.modelsShare.map((m) => `<div class="model-share-row"><span style="width:120px;flex-shrink:0;font-size:11.5px">${m.name}</span><div class="ms-bar"><i style="width:${m.pct}%;background:${m.color}"></i></div><span class="mono" style="width:36px;text-align:right;font-size:11px">${m.pct}%</span></div>`).join('');

    $('#quotaList').innerHTML = [
      ['Claude 5 小时窗口额度', 72, '已用 28%', '每 5 小时滚动重置'],
      ['Claude 每周总额度', 41, '已用 59%', '周四 02:00 重置'],
      ['Codex 周配额', 34, '余量充足', '下周一 08:00 重置'],
    ].map(([label, used, rightTxt, reset]) => `<div class="quota-item"><div class="quota-top"><span>${label}</span><span>${100 - used}% 剩余</span></div><div class="progress" style="margin:0"><i style="width:${used}%"></i></div><div class="quota-scale"><span>${reset}</span><span>${rightTxt}</span></div></div>`).join('');

    $('#reqTable').innerHTML = `<thead><tr><th>时间</th><th>模型</th><th>输入 / 输出</th><th>耗时</th><th>费用</th><th>状态</th></tr></thead><tbody>${[
      ['14:32:08', 'Claude Sonnet 4.6', '48.2k / 3.1k', '4.82s', '$0.094', 'ok'],
      ['14:31:52', 'Claude Sonnet 4.6', '45.6k / 1.8k', '2.61s', '$0.071', 'ok'],
      ['14:10:19', 'GPT-5.3 Codex', '32.4k / 5.6k', '8.14s', '$0.118', 'ok'],
      ['14:09:44', 'GPT-5.3 Codex', '28.1k / 1.2k', '1.98s', '$0.042', 'ok'],
      ['11:45:03', 'Gemini 3 Pro', '19.2k / 2.4k', '3.40s', '$0.031', 'ok'],
    ].map((r) => `<tr>${r.slice(0, 5).map((c) => `<td>${c}</td>`).join('')}<td><span class="st-pill run">200 OK</span></td></tr>`).join('')}</tbody>`;
  }

  /* ═══════════ 右侧上下文检查器 ═══════════ */
  function setInspTab(p) {
    state.inspTab = p;
    $$('#inspTabs .insp-tab').forEach((b) => b.classList.toggle('active', b.dataset.p === p));
    $$('.insp-pane').forEach((el) => el.classList.toggle('active', el.id === 'insp-' + p));
    renderInspector();
  }
  function renderInspector() {
    const files = state.gitFiles;
    $('#insp-changes').innerHTML = `
      <div class="insp-sec"><span>feat/pty-reconnect → master</span><span><span class="stat-add">+${files.reduce((a, f) => a + f.add, 0)}</span> <span class="stat-del">−${files.reduce((a, f) => a + f.del, 0)}</span></span></div>
      <div style="display:flex;gap:5px;margin:0 4px 10px"><input id="inspCommitInput" placeholder="提交说明…" aria-label="检查器提交说明" style="flex:1;min-width:0;height:26px;background:var(--inset);border:1px solid var(--line);border-radius:4px;padding:0 7px;font-size:11px;color:var(--text)" /><button class="btn btn-primary btn-sm" id="inspCommitBtn">提交</button></div>
      ${files.length ? files.map((f) => `<div class="g-file ${state.diffFile === f.path && state.view === 'diff' ? 'sel' : ''}" data-gfile="${esc(f.path)}" style="display:flex;align-items:center">
        <input type="checkbox" class="g-check" data-gcheck="${esc(f.path)}" ${f.staged ? 'checked' : ''} aria-label="暂存 ${esc(f.short)}" />
        <span class="g-badge ${f.status === 'A' ? 'a' : ''}">${f.status}</span>
        <span class="g-name">${esc(f.short)}</span>
        <span class="g-stat"><span class="stat-add">+${f.add}</span><span class="stat-del">−${f.del}</span></span>
      </div>`).join('') : '<div class="dim" style="padding:20px;text-align:center;font-size:11.5px">工作区已干净</div>'}
      <div class="insp-sec" style="margin-top:12px"><span>暂存进度</span><span>${files.filter(f => f.staged).length} / ${files.length}</span></div>
      <div class="tele-box" style="margin-top:4px"><div class="tele-label"><span>目标远端</span><span>origin (GitHub)</span></div><div class="kv"><span>领先 / 落后</span><span>↑2 ↓0</span></div><div class="kv" style="border:none"><span>未跟踪文件</span><span>${files.filter(f => f.status === 'A').length}</span></div></div>`;
    $$('#insp-changes [data-gfile]').forEach((el) => el.addEventListener('click', (e) => {
      if (e.target.matches('input[type=checkbox]')) return;
      state.diffFile = el.dataset.gfile; setView('diff');
    }));
    $$('#insp-changes [data-gcheck]').forEach((cb) => cb.addEventListener('change', () => {
      const f = state.gitFiles.find((x) => x.path === cb.dataset.gcheck); if (f) f.staged = cb.checked;
      renderInspector();
    }));
    $('#inspCommitBtn').onclick = () => {
      const v = $('#inspCommitInput').value.trim();
      if (v) $('#commitMsgInput').value = v;
      commitStaged();
    };

    $('#insp-history').innerHTML = D.history.map((g) => `<div class="insp-sec"><span>${g.group}</span></div>` + g.items.map((it) => `<button class="h-item" data-hitem="${esc(it.title)}"><span class="ai-avatar" style="width:20px;height:20px;font-size:10px">${it.provider.slice(0, 1)}</span><span style="flex:1;min-width:0"><span class="t" style="display:block">${esc(it.title)}</span><span class="m" style="display:block">${esc(it.provider)} · ${it.time} · ${it.tokens} tok</span></span></button>`).join('')).join('');
    $$('#insp-history [data-hitem]').forEach((b) => b.onclick = () => { setView('chat'); toast(`已恢复历史会话「${b.dataset.hitem}」上下文`, 'ok'); });

    $('#insp-detail').innerHTML = `
      <div class="insp-sec"><span>当前会话遥测</span><span style="color:var(--green)">● 实时</span></div>
      <div class="kv"><span>引擎</span><span>Claude Code</span></div>
      <div class="kv"><span>模型</span><span>${esc(MODELS[state.modelIdx])}</span></div>
      <div class="kv"><span>权限模式</span><span>${esc(PERMS.find(p => p.id === state.perm).label)}</span></div>
      <div class="kv"><span>工作目录</span><span title="D:\terminal-buddy">D:\terminal-buddy</span></div>
      <div class="kv"><span>会话 ID</span><span>7f3a…9c21</span></div>
      <div class="tele-box">
        <div class="tele-label"><span>上下文窗口</span><span>${(state.ctxPct * 2).toFixed(1)}k / 200k</span></div>
        <div class="progress"><i style="width:${state.ctxPct}%"></i></div>
        <div style="display:flex;justify-content:space-between;font:10px var(--font-mono);color:var(--muted);margin-top:6px"><span>缓存命中 91%</span><span>¥ 0.42 本轮</span></div>
      </div>
      <div class="tele-box">
        <div class="tele-label"><span>工具调用统计</span><span>14 次</span></div>
        ${[['Read / Grep', 9, 64], ['Edit', 3, 21], ['Bash', 2, 14]].map(([n, c, w]) => `<div class="bar-row"><span>${n}</span><span class="mono">${c}</span></div><div class="mini-hbar"><i style="width:${w}%"></i></div>`).join('')}
      </div>
      <div class="tele-box">
        <div class="tele-label"><span>PTY 吞吐（过去 60s）</span><span>2.4 KB/s</span></div>
        <svg viewBox="0 0 220 44" style="width:100%;height:40px;display:block"><polyline points="0,38 14,34 28,36 42,28 56,31 70,20 84,24 98,14 112,18 126,8 140,16 154,11 168,19 182,9 196,14 210,6 220,8" fill="none" stroke="var(--accent)" stroke-width="1.6"/><polyline points="0,44 14,44 28,44 42,44 56,44 70,44 84,44 98,44 112,44 126,44 140,44 154,44 168,44 182,44 196,44 210,44 220,44" stroke="var(--line-strong)" stroke-width="1"/></svg>
      </div>`;
  }

  /* ═══════════ 全局浮层：右键菜单 / 模态 / 命令面板 ═══════════ */
  function openCtxMenu(x, y, items) {
    const m = $('#ctxMenu');
    m.innerHTML = items.map((it, i) => it.sep ? '<div class="ctx-sep"></div>' : `<button class="ctx-item ${it.danger ? 'danger' : ''}" data-ctx="${i}">${icon(it.icon || 'chevron-right', 13)}<span>${esc(it.label)}</span>${it.kbd ? `<kbd>${it.kbd}</kbd>` : ''}</button>`).join('');
    m.classList.add('open');
    m.style.left = '0px'; m.style.top = '0px';
    const r = m.getBoundingClientRect();
    const left = Math.max(6, Math.min(x, window.innerWidth - r.width - 8));
    const top = Math.max(6, Math.min(y, window.innerHeight - r.height - 8));
    m.style.left = left + 'px'; m.style.top = top + 'px';
    $$('#ctxMenu [data-ctx]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); closeCtxMenu(); items[Number(b.dataset.ctx)].fn(); });
  }
  function closeCtxMenu() { $('#ctxMenu').classList.remove('open'); }

  function openModal({ title, body, actions = [] }) {
    closeMenus(); closeCtxMenu();
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = body;
    $('#modalFoot').innerHTML = '';
    actions.forEach((a, i) => {
      const b = document.createElement('button');
      b.className = 'btn ' + (a.cls || '');
      b.textContent = a.label;
      b.onclick = () => a.fn();
      b.dataset.modalBtn = i;
      $('#modalFoot').appendChild(b);
    });
    $('#modalFoot').style.display = actions.length ? '' : 'none';
    $('#modalMask').classList.add('open');
  }
  function closeModal() { $('#modalMask').classList.remove('open'); }

  function openSpecimensModal() {
    const sampleItems = [
      { label: '在新标签打开', icon: 'eye' }, { label: '向右分屏', icon: 'columns', kbd: 'Ctrl \\' }, { sep: true }, { label: '关闭会话', icon: 'trash', danger: true },
    ];
    const menuHTML = sampleItems.map((it) => it.sep ? '<div class="ctx-sep"></div>' : `<div class="ctx-item ${it.danger ? 'danger' : ''}">${icon(it.icon, 13)}<span>${it.label}</span>${it.kbd ? `<kbd style="margin-left:auto">${it.kbd}</kbd>` : ''}</div>`).join('');
    openModal({
      title: '浮层标本（全部 Portal 到 document.body）',
      body: `<div class="spec-grid">
        <div class="spec-cell"><h4>右键菜单 / 下拉菜单（不透明 --elev + 硬阴影）</h4><div class="static-menu">${menuHTML}</div></div>
        <div class="spec-cell"><h4>快捷键键帽与状态标签</h4><div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center"><kbd>Ctrl K</kbd><kbd>Enter</kbd><kbd>Shift Enter</kbd><span class="st-pill run">运行中</span><span class="st-pill error">异常</span></div><h4 style="margin-top:14px">开关与开关组</h4><div style="display:flex;gap:10px;align-items:center"><button class="switch on" onclick="this.classList.toggle('on')" aria-label="演示开关1"></button><button class="switch" onclick="this.classList.toggle('on')" aria-label="演示开关2"></button><span class="dim" style="font-size:11px">点击可切换</span></div></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">
        <button class="btn btn-sm btn-primary" id="specOpenPalette">打开命令面板（Ctrl+K）</button>
        <button class="btn btn-sm" id="specOpenCtx">模拟右键菜单</button>
        <button class="btn btn-sm btn-green" id="specToast">触发 Toast</button>
      </div>`,
      actions: [{ label: '关闭', cls: 'btn-primary', fn: closeModal }],
    });
    $('#specOpenPalette').onclick = () => { closeModal(); openPalette(); };
    $('#specOpenCtx').onclick = () => { closeModal(); openCtxMenu(Math.round(window.innerWidth / 2) - 80, Math.round(window.innerHeight / 2), [
      { label: '打开 AI 对话', icon: 'sparkles', fn: () => setView('chat') },
      { label: '切换到终端分屏', icon: 'columns', fn: () => { state.split = 2; setView('term'); } },
      { label: '切换浅色主题', icon: 'sun', fn: () => setTheme(state.theme === 'dark' ? 'light' : 'dark') },
    ]); };
    $('#specToast').onclick = () => toast('浮层 Portal 定位正常 · 不受父级 overflow 影响', 'ok');
  }

  function paletteCommands() {
    return [
      { title: '打开 AI 对话视图', group: '视图导航', meta: 'chat', run: () => setView('chat') },
      { title: '打开终端与分屏阵列', group: '视图导航', meta: 'terminal', run: () => setView('term') },
      { title: '打开 Git Diff 变更视图', group: '视图导航', meta: 'diff', run: () => setView('diff') },
      { title: '打开定时任务调度台', group: '视图导航', meta: 'cron', run: () => setView('tasks') },
      { title: '打开设置中心', group: '视图导航', meta: 'Ctrl ,', run: () => setView('settings') },
      { title: '打开 AI 用量统计中心', group: '视图导航', meta: 'usage', run: () => setView('usage') },
      { title: '切换主题：仪器暗室 ↔ 白昼实验台', group: '界面控制', meta: state.theme === 'dark' ? '当前暗色' : '当前浅色', run: () => setTheme(state.theme === 'dark' ? 'light' : 'dark') },
      { title: '切换左侧工作区导航树', group: '界面控制', meta: 'Ctrl B', run: () => { state.leftOpen = !state.leftOpen; applyBodyGrid(); } },
      { title: '切换右侧上下文检查器', group: '界面控制', meta: 'Ctrl J', run: () => { state.rightOpen = !state.rightOpen; applyBodyGrid(); } },
      { title: '终端切换为 2×1 水平分屏', group: '终端', meta: '2 窗格', run: () => { state.split = 2; setView('term'); } },
      { title: '终端切换为 2×2 四宫格', group: '终端', meta: '4 窗格', run: () => { state.split = 4; setView('term'); } },
      { title: '全部允许当前待审批请求', group: '审批', meta: `${pendingApprovals().length} 待处理`, run: () => { pendingApprovals().forEach((a) => resolveApproval(a.id, 'once')); toast('已批量允许所有待审批项', 'ok'); } },
      { title: '跳转会话：重构设置页布局', group: '会话', meta: 'Codex', run: () => { state.activeTab = 's-codex'; if (!state.tabs.some(t => t.id === 's-codex')) state.tabs.splice(1, 0, clone(D.tabs.find(t => t.id === 's-codex'))); setView('chat', { tabId: 's-codex' }); } },
      { title: '重置演示数据与审批队列', group: '演示', meta: 'reset', run: () => resetDemo() },
    ];
  }
  function openPalette() {
    closeModal(); closeMenus(); closeCtxMenu();
    $('#paletteInput').value = '';
    $('#paletteMask').classList.add('open');
    renderPalette('');
    setTimeout(() => $('#paletteInput').focus(), 10);
  }
  function closePalette() { $('#paletteMask').classList.remove('open'); }
  function renderPalette(q) {
    const all = paletteCommands();
    const s = q.trim().toLowerCase();
    const list = all.filter((c) => !s || c.title.toLowerCase().includes(s) || c.meta.toLowerCase().includes(s) || c.group.toLowerCase().includes(s));
    state.paletteItems = list;
    state.paletteIdx = Math.min(state.paletteIdx, Math.max(0, list.length - 1));
    let lastGroup = '';
    $('#paletteList').innerHTML = list.length ? list.map((c, i) => {
      const g = c.group !== lastGroup ? `<div class="palette-group">${c.group}</div>` : '';
      lastGroup = c.group;
      return g + `<button class="p-item ${i === state.paletteIdx ? 'active' : ''}" data-pi="${i}">${icon('chevron-right', 13)}<span>${esc(c.title)}</span><span class="p-meta">${esc(c.meta)}</span></button>`;
    }).join('') : '<div class="dim" style="padding:22px;text-align:center">未找到匹配的命令</div>';
    $$('#paletteList [data-pi]').forEach((b) => {
      b.onclick = () => { const it = state.paletteItems[Number(b.dataset.pi)]; closePalette(); it.run(); };
      b.onmouseenter = () => { state.paletteIdx = Number(b.dataset.pi); $$('#paletteList .p-item').forEach((el, i) => el.classList.toggle('active', i === state.paletteIdx)); };
    });
  }

  /* ═══════════ 外观 / 尺寸 / 重置 ═══════════ */
  function setTheme(t) {
    state.theme = t;
    document.body.dataset.theme = t;
    $$('#rvTheme button').forEach((b) => b.classList.toggle('active', b.dataset.themeBtn === t));
    $('#themeQuickBtn').textContent = t === 'dark' ? '仪器暗室' : '白昼实验台';
    if (state.view === 'settings') renderSettings();
  }
  function setAccent(a) {
    state.accent = a;
    document.body.dataset.accent = a;
    $('#rvAccent').value = a;
    if (state.view === 'settings') renderSettings();
  }
  function setDensity(d, el) {
    state.density = d;
    document.body.dataset.density = d;
    if (el) { el.classList.toggle('on', d === 'compact'); el.setAttribute('aria-checked', d === 'compact'); }
  }

  function setSize(size, manual = true) {
    state.size = size;
    if (manual) state.manualSize = true;
    document.body.dataset.size = size;
    const dw = $('#deviceWrap');
    dw.classList.toggle('frame-box', size !== 'desk');
    dw.classList.toggle('compact-frame', size === 'compact');
    dw.classList.toggle('phone-frame', size === 'phone');
    document.body.classList.toggle('phone-mode', size === 'phone');
    if (size !== 'phone') $('#appShell').classList.remove('drawer-open');
    $$('#rvSize button').forEach((b) => b.classList.toggle('active', b.dataset.size === size));
    if (size === 'phone' && state.view === 'settings') renderSettings();
  }

  function resetDemo() {
    state.approvals = clone(D.approvals);
    state.chats = { 's-claude': clone(D.chatClaude), 's-codex': clone(D.chatCodex) };
    state.gitFiles = clone(D.gitFiles);
    state.diffFile = D.gitFiles[0].path;
    state.tabs = clone(D.tabs);
    state.tasks = clone(D.tasks);
    state.activeTab = 's-claude';
    state.leftOpen = true; state.rightOpen = true;
    state.split = 1; state.activePane = 0;
    state.perm = 'acceptEdits'; state.modelIdx = 0; state.planMode = false; state.ctxPct = 38;
    state.termPanes = D.termSets.map((t) => ({ title: t.title, tag: t.tag, cwd: t.cwd, prompt: t.prompt, lines: clone(t.lines) }));
    $('#planBtn').classList.remove('plan-on');
    $('#permLabel').textContent = '自动编辑'; $('#modelLabel').textContent = MODELS[0]; $('#ctxPct').textContent = '38%';
    $('#ctxRingFg').style.strokeDashoffset = '28';
    setTheme('dark'); setAccent('cyan'); setDensity('standard'); setSize('desk', false);
    closeModal(); closePalette(); closeCtxMenu(); closeMenus();
    applyBodyGrid(); syncApprovalChrome(); renderMenus(); renderInspector();
    setView('chat');
    toast('已重置为初始演示状态', 'ok');
  }

  /* ═══════════ 事件绑定 ═══════════ */
  function bindEvents() {
    $$('#rvPages button').forEach((b) => b.onclick = () => {
      if (b.dataset.rv === 'chat') state.activeTab = state.activeTab === 's-codex' ? 's-claude' : state.activeTab;
      setView(b.dataset.rv);
    });
    $$('#rvTheme button').forEach((b) => b.onclick = () => setTheme(b.dataset.themeBtn));
    $('#rvAccent').onchange = (e) => setAccent(e.target.value);
    $$('#rvSize button').forEach((b) => b.onclick = () => setSize(b.dataset.size, true));
    $('#btnReset').onclick = () => resetDemo();
    $('#btnHideTour').onclick = () => { document.body.classList.add('tour-hidden'); toast('已隐藏评审导览条，按 H 恢复显示', ''); };
    $('#rvOverlays').onclick = () => openSpecimensModal();

    $('#btnLeft').onclick = () => { state.leftOpen = !state.leftOpen; applyBodyGrid(); };
    $('#btnRight').onclick = () => { state.rightOpen = !state.rightOpen; applyBodyGrid(); };
    $('#themeQuickBtn').onclick = () => setTheme(state.theme === 'dark' ? 'light' : 'dark');
    $('#btnActivityFiles').onclick = () => setView('diff');
    $('#btnActivityHistory').onclick = () => { state.rightOpen = true; applyBodyGrid(); setInspTab('history'); };
    $('#btnSplitTop').onclick = () => toggleSplit2();
    $('#btnUsageTop').onclick = () => setView('usage');
    $('#sbUsage').onclick = () => setView('usage');
    $('#btnSettingsTop').onclick = () => setView('settings');
    $('#btnPaletteTheme').onclick = () => {
      const order = ['cyan', 'cobalt', 'phosphor', 'amber'];
      setAccent(order[(order.indexOf(state.accent) + 1) % order.length]);
      toast(`强调色切换为 ${ACCENT_LABEL[state.accent]}`, 'ok', 1800);
    };
    $('#btnBell').onclick = () => {
      const list = pendingApprovals();
      openCtxMenu(window.innerWidth - 260, 34, list.length ? list.map((a) => ({ label: `${a.sessTitle} · ${a.kind} 待审批`, icon: 'clock', fn: () => {
        state.activeTab = a.sessionId === 's-codex' ? 's-codex' : 's-claude';
        if (!state.tabs.some((t) => t.id === state.activeTab)) state.tabs.push(clone(D.tabs.find((t) => t.id === state.activeTab)));
        setView('chat', { tabId: state.activeTab }); highlightApproval();
      } })) : [{ label: '当前没有待审批请求', icon: 'check-circle', fn: () => {} }]);
    };
    $('#btnMaxWin').onclick = () => toast('最大化 / 还原窗口（原型演示）', '', 1500);
    $('#btnCloseWin').onclick = () => openModal({
      title: '退出 TerminalBuddy',
      body: `<p>仍有 <strong>${state.tabs.filter((t) => t.status === 'run').length} 个活跃终端 / Agent 会话</strong>正在运行。退出桌面端会终止本地子进程；远程 SSH 会话保持断开重连能力。</p>`,
      actions: [{ label: '最小化到托盘', fn: () => { closeModal(); toast('已最小化到系统托盘', ''); } }, { label: '取消', cls: 'btn-primary', fn: closeModal }],
    });

    // 活动栏
    $$('.actbar .abtn').forEach((b) => b.onclick = () => {
      const k = b.dataset.ab;
      $$('.actbar .abtn').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      if (k === 'work') { state.leftOpen = true; applyBodyGrid(); setView('chat'); }
      if (k === 'git') setView('diff');
      if (k === 'history') { state.rightOpen = true; applyBodyGrid(); setInspTab('history'); }
      if (k === 'tasks') setView('tasks');
      if (k === 'insp') { state.rightOpen = !state.rightOpen; applyBodyGrid(); }
      if (k === 'settings') setView('settings');
    });

    // 左树
    $('#treeFilter').addEventListener('input', (e) => { state.treeQuery = e.target.value; renderTree(); });
    $$('#statusSeg button').forEach((b) => b.onclick = () => { state.activeFilter = b.dataset.f; $$('#statusSeg button').forEach((x) => x.classList.toggle('active', x === b)); renderTree(); });
    $('#btnCollapseAll').onclick = () => { if (state.openProjs.size) state.openProjs.clear(); else state.openProjs = new Set(D.projects.map((p) => p.id)); renderTree(); };
    $('#btnNewProject').onclick = () => toast('请选择本地文件夹以添加项目工作区（演示）', '', 2200);
    $('#btnNewAi').onclick = () => { setView('chat'); toast('新建 AI 会话已就绪（在当前会话输入即可发送）', 'ok'); $('#chatInput').focus(); };
    $('#btnNewTerm').onclick = () => setView('term');

    // 检查器 tabs
    $$('#inspTabs .insp-tab').forEach((b) => b.onclick = () => setInspTab(b.dataset.p));

    // 输入区菜单
    $('#permBtn').onclick = (e) => { e.stopPropagation(); const open = $('#permMenu').classList.contains('open'); closeMenus(); if (!open) $('#permMenu').classList.add('open'); };
    $('#modelBtn').onclick = (e) => { e.stopPropagation(); const open = $('#modelMenu').classList.contains('open'); closeMenus(); if (!open) $('#modelMenu').classList.add('open'); };
    $('#planBtn').onclick = () => {
      state.planMode = !state.planMode;
      $('#planBtn').classList.toggle('plan-on', state.planMode);
      if (state.planMode) { state.perm = 'plan'; $('#permLabel').textContent = 'Plan 只读规划'; }
      else { state.perm = 'acceptEdits'; $('#permLabel').textContent = '自动编辑'; }
      renderMenus();
      toast(state.planMode ? '已进入 Plan 模式：仅生成方案，不改文件' : '已退出 Plan 模式', '');
    };
    $('#compPlusBtn').onclick = () => toast('可添加文件引用、截图或技能（Skills）', '', 2000);
    $('#compAttachBtn').onclick = () => toast('打开文件选择器（演示）', '', 1600);
    $('[data-remove-chip]').onclick = (e) => { e.currentTarget.closest('.fchip').style.display = 'none'; toast('已移除文件引用 @terminal_service.rs', '', 1600); };
    $('#cmdBtn').onclick = () => openPalette();
    $('#sendBtn').onclick = () => { if (state.stream.active) stopStream(true); else sendMessage(); };
    $('#chatInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
    });

    // 状态栏
    $('#sbApproval').onclick = () => { setView('chat'); state.activeTab = 's-claude'; activateTab('s-claude'); highlightApproval(); };
    $('#sbBranch').onclick = () => { setView('diff'); toast('当前分支 feat/pty-reconnect（演示）', ''); };
    $('#btnQuickRun').onclick = () => { setView('term'); runTermCommand(0, $('#quickRunSelect').value); };

    // 终端分屏
    $$('.term-layout-btns [data-split]').forEach((b) => b.onclick = () => { state.split = Number(b.dataset.split); if (state.activePane >= state.split) state.activePane = 0; renderTerm(); });
    $('#btnTermRunBuild').onclick = () => { runTermCommand(state.activePane, 'pnpm build'); };

    // Diff
    $('#btnDiffMode').onclick = () => { state.sideBySide = !state.sideBySide; renderDiff(); };
    $('#btnStageCurrent').onclick = () => { const f = state.gitFiles.find((x) => x.path === state.diffFile); if (f) { f.staged = !f.staged; renderDiff(); } };
    $('#btnCommit').onclick = () => commitStaged();
    $('#btnCommit2').onclick = () => commitStaged();

    // 任务页
    $$('#taskFilterSeg button').forEach((b) => b.onclick = () => { state.taskFilter = b.dataset.tf; renderTasks(); });
    $('#taskSearch').addEventListener('input', (e) => { state.taskQuery = e.target.value; renderTasks(); });
    $('#btnNewTask').onclick = () => openNewTaskModal();
    $('#btnPauseAll').onclick = () => { state.tasks.forEach((t) => { t.enabled = false; t.status = 'paused'; }); renderTasks(); toast('已暂停全部定时任务', 'warn'); };

    // 设置搜索
    $('#setSearch').addEventListener('input', (e) => { state.setQuery = e.target.value; renderSettings(); });

    // 用量
    $$('#usageRangeSeg button').forEach((b) => b.onclick = () => { state.usageRange = b.dataset.ur; renderUsage(); });
    $('#btnCurrency').onclick = () => { state.usageCurrency = state.usageCurrency === 'USD' ? 'CNY' : 'USD'; renderUsage(); };
    $('#btnUsageRefresh').onclick = (e) => { const btn = e.currentTarget; btn.disabled = true; setTimeout(() => { btn.disabled = false; toast('用量数据已同步至最新（延迟 0.2s）', 'ok'); }, 600); };

    // 手机导航与抽屉
    $('#mMenuBtn').onclick = () => $('#appShell').classList.toggle('drawer-open');
    $('#phoneScrim').onclick = () => $('#appShell').classList.remove('drawer-open');
    $$('.m-tab').forEach((b) => b.onclick = () => {
      const k = b.dataset.mtab;
      if (k === 'nav') { $('#appShell').classList.toggle('drawer-open'); return; }
      setView(k);
    });

    // 浮层遮罩与键盘
    $('#modalClose').onclick = closeModal;
    $('#modalMask').addEventListener('mousedown', (e) => { if (e.target === e.currentTarget) closeModal(); });
    $('#paletteMask').addEventListener('mousedown', (e) => { if (e.target === e.currentTarget) closePalette(); });
    $('#paletteInput').addEventListener('input', (e) => { state.paletteIdx = 0; renderPalette(e.target.value); });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu') && !e.target.closest('#permBtn') && !e.target.closest('#modelBtn')) closeMenus();
      if (!e.target.closest('#ctxMenu')) closeCtxMenu();
      const setIconBtn = e.target.closest('.settings-layout .m-open-set');
      if (setIconBtn) $('#settingsLayout').classList.toggle('set-nav-open');
    });
    window.addEventListener('resize', () => { closeCtxMenu(); closeMenus(); });

    document.addEventListener('keydown', (e) => {
      const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#paletteMask').classList.contains('open') ? closePalette() : openPalette(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); state.leftOpen = !state.leftOpen; applyBodyGrid(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') { e.preventDefault(); state.rightOpen = !state.rightOpen; applyBodyGrid(); return; }

      if ($('#paletteMask').classList.contains('open')) {
        if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const n = state.paletteItems.length;
          if (n) { state.paletteIdx = (state.paletteIdx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; renderPalette($('#paletteInput').value); }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const it = state.paletteItems[state.paletteIdx];
          if (it) { closePalette(); it.run(); }
        }
        return;
      }
      if (e.key === 'Escape') {
        if ($('#modalMask').classList.contains('open')) closeModal();
        else if ($('#ctxMenu').classList.contains('open')) closeCtxMenu();
        else if ($('.menu.open')) closeMenus();
        else if (state.stream.active) stopStream(true);
        else $('#appShell').classList.remove('drawer-open');
        return;
      }
      if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'h' || e.key === 'H') {
        document.body.classList.toggle('tour-hidden');
      }
      // 审批快捷键：对话页无审批输入框聚焦时按 Y / A / N 处理最近一条待审批
      if (state.view === 'chat' && $('#modalMask').classList.contains('open') === false) {
        const list = pendingApprovals().filter((a) => a.sessionId === currentChatKey());
        if (list.length) {
          const k = e.key.toLowerCase();
          if (k === 'y') { resolveApproval(list[0].id, 'once'); e.preventDefault(); }
          if (k === 'a') { resolveApproval(list[0].id, 'always'); e.preventDefault(); }
          if (k === 'n') { resolveApproval(list[0].id, 'no'); e.preventDefault(); }
        }
      }
    });

    // 手机设置页加导航按钮（插入到设置内容顶部）
    if (!$('#mSetNavBtn')) {
      // 每次设置渲染由 renderSettings 后在 phone 模式下由 CSS 控制，这里给 setContent 顶部加按钮
      const origRender = renderSettings;
      renderSettings = function () {
        origRender();
        if (document.body.classList.contains('phone-mode')) {
          const bar = document.createElement('button');
          bar.className = 'btn btn-sm m-open-set';
          bar.id = 'mSetNavBtn';
          bar.style.cssText = 'align-self:flex-start;margin-bottom:-4px';
          bar.textContent = '☰ 设置分组';
          bar.onclick = () => $('#settingsLayout').classList.toggle('set-nav-open');
          $('#setContent').prepend(bar);
        }
      };
    }
  }

  /* ═══════════ 启动与 URL 参数 ═══════════ */
  function initFromUrl() {
    const q = new URLSearchParams(location.search);
    const theme = q.get('theme') || q.get('mode');
    if (theme === 'light' || theme === 'mist') setTheme('light');
    else setTheme('dark');
    if (q.get('accent')) setAccent(q.get('accent'));
    if (q.get('density') === 'compact') setDensity('compact');
    const size = q.get('size');
    if (size === 'phone' || size === 'compact' || size === 'desk') setSize(size, true);
    else setSize(window.innerWidth <= 760 ? 'phone' : 'desk', false);
    const insp = q.get('insp');
    if (insp && ['changes', 'history', 'detail'].includes(insp)) { state.rightOpen = true; setInspTab(insp); }
    if (q.get('hideLeft') === '1') state.leftOpen = false;
    if (q.get('hideRight') === '1') state.rightOpen = false;
    const sp = q.get('split');
    if (sp && ['1', '2', '4'].includes(sp)) state.split = Number(sp);
    const st = q.get('sel');
    if (st) state.setGroup = st;
    const v = q.get('view');
    const validViews = ['chat', 'term', 'diff', 'tasks', 'settings', 'usage'];
    applyBodyGrid(); syncApprovalChrome(); renderMenus(); renderInspector(); renderTerm(); renderDiff(); renderUsage(); renderTasks();
    state.setGroup = st || 'appearance';
    setView(validViews.includes(v) ? v : 'chat');
    $('#ctxRingFg').style.strokeDasharray = '45.2';
    $('#ctxRingFg').style.strokeDashoffset = String(45.2 * (1 - state.ctxPct / 100));
    if (q.get('tour') === '0' || q.get('embed') === '1') document.body.classList.add('tour-hidden');
    if (q.get('open') === 'palette') openPalette();
    if (q.get('open') === 'overlays') openSpecimensModal();
  }

  window.addEventListener('resize', () => {
    if (!state.manualSize) setSize(window.innerWidth <= 760 ? 'phone' : 'desk', false);
  });

  bindEvents();
  initFromUrl();
  // 暴露测试钩子（便于自动化断言读取内部状态）
  window.__PR_DEBUG = { state, pendingApprovals, setView, setTheme, setSize };
})();
