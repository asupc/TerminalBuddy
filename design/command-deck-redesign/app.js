/* 方案 E · 并行指挥舱 完整交互脚本（纯静态、零外部依赖） */
(function () {
  'use strict';
  const D = window.ED;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clone = (o) => JSON.parse(JSON.stringify(o));

  $$('[data-ic]').forEach((el) => { el.innerHTML = icon(el.dataset.ic, Number(el.dataset.sz || 15)); });

  const state = {
    theme: 'dark',
    size: 'desk',
    manualSize: false,
    density: 'standard',
    view: 'deck',
    modeGroup: 'deck', // deck | focus（顶栏模式按钮高亮组）
    mTab: 'deck',      // 手机底栏：deck | approvals | session | settings
    proj: 'tb',
    deckSessId: 's-claude',
    layout: 'bento',
    focusTabId: 's-claude',
    fSubView: 'chat',
    inboxScope: 'all',
    queue: clone(D.approvals),
    extra: {}, // sessionId -> [{ role:'user'|'ai', text, streaming?, full? }]
    streams: new Map(), // streamMsg -> timer
    perm: '自动编辑',
    planMode: false,
    modelLabel: 'Claude Sonnet 4.6',
    ctxPct: 38,
    gitFiles: clone(D.gitFiles),
    diffFile: D.gitFiles[0].path,
    sideBySide: false,
    fDiffFile: D.gitFiles[0].path,
    termLines: D.terminalFeeds[0].lines.map((l) => [l[0], l[1]]),
    tasks: clone(D.tasks),
    taskFilter: 'all',
    setGroup: 'appearance',
    currency: 'USD',
    toggles: { riskBadge: true, batchSafeOnly: true, notifySound: true, focusQueuePin: true, desktopToast: true, autoCompactDeck: false },
    paletteIdx: 0,
    paletteItems: [],
  };

  function nowHM() {
    const d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function projById(id) { return D.projects.find((p) => p.id === id) || D.projects[0]; }
  function sessById(id) { return D.projects.flatMap((p) => p.sessions).find((s) => s.id === id); }
  function pendingAll() { return state.queue.filter((q) => q.state === 'pending'); }
  function pendingForProj(pid) { return pendingAll().filter((q) => q.projId === pid); }
  function chatCtxFor(sessId) {
    if (D.sessionsChat[sessId]) return D.sessionsChat[sessId];
    const s = sessById(sessId);
    return {
      title: s ? s.title : '会话',
      user: s && s.kind === 'term' ? '查看当前终端最近输出，并总结是否有异常。' : '帮我继续推进这个任务。',
      ai: s && s.kind === 'term' ? '该会话是终端会话，已为你切换到「终端」子视图查看实时输出。' : '这是一个并行会话占位上下文，点击左侧会话列表可切换回带审批的演示会话（如「修复 PTY 断线重连」「排查 502 网关超时」）。',
      tools: [['Read', 1]],
      files: [{ short: 'sessionRestore.ts', full: 'src/services/sessionRestore.ts', stat: '+42 −6' }],
      apId: null,
      todo: { done: 1, total: 2, cur: '等待下一步指令' },
    };
  }

  function toast(text, type = '', ms = 2500) {
    const el = document.createElement('div');
    el.className = 'toast ' + (type === 'ok' ? 'ok' : type === 'warn' ? 'warn' : '');
    const ic = type === 'ok' ? 'check-circle' : type === 'warn' ? 'alert' : 'sparkles';
    el.innerHTML = `<span style="color:${type === 'ok' ? 'var(--mint)' : type === 'warn' ? 'var(--amber)' : 'var(--purple)'}">${icon(ic, 15)}</span><span>${esc(text)}</span>`;
    $('#toastRoot').appendChild(el);
    const root = $('#toastRoot');
    while (root.children.length > 3) root.firstElementChild.remove();
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .2s'; setTimeout(() => el.remove(), 200); }, ms);
  }

  /* ═══════════ 视图切换与顶栏状态 ═══════════ */
  function applyViewVisibility() {
    const isPhone = document.body.classList.contains('phone-mode');
    const phoneInbox = isPhone && state.mTab === 'approvals';
    const map = { deck: 'view-deck', focus: 'view-focus', diff: 'view-diff', tasks: 'view-tasks', settings: 'view-settings', usage: 'view-usage' };
    Object.entries(map).forEach(([k, id]) => {
      document.getElementById(id).classList.toggle('active', !phoneInbox && state.view === k);
    });
    $('#mApprovalsPage').classList.toggle('active', phoneInbox);

    // 顶栏模式按钮高亮
    $('#mDeckBtn').classList.toggle('active', state.modeGroup === 'deck');
    $('#mDeckBtn').setAttribute('aria-selected', state.modeGroup === 'deck');
    $('#mFocusBtn').classList.toggle('active', state.modeGroup === 'focus');
    $('#mFocusBtn').setAttribute('aria-selected', state.modeGroup === 'focus');

    // 导览条高亮
    $$('#rvPages button').forEach((b) => b.classList.toggle('active', b.dataset.rv === state.view));

    // 手机底栏高亮
    const mt = isPhone ? state.mTab : '';
    $('#appShell').dataset.mtab = mt;
    $$('.m-tab').forEach((b) => b.classList.toggle('active', b.dataset.mtab === mt));
  }

  function setView(v, opts = {}) {
    state.view = v;
    if (v === 'deck') state.modeGroup = 'deck';
    if (v === 'focus') state.modeGroup = 'focus';
    if (opts.mTab) state.mTab = opts.mTab;
    else if (document.body.classList.contains('phone-mode')) {
      if (v === 'deck') state.mTab = 'deck';
      else if (v === 'focus') state.mTab = 'session';
      else if (v === 'settings') state.mTab = 'settings';
    }
    applyViewVisibility();
    if (v === 'deck') renderDeck();
    if (v === 'focus') { renderFocusAll(); }
    if (v === 'diff') renderDiffPage();
    if (v === 'tasks') renderTasks();
    if (v === 'settings') renderSettings();
    if (v === 'usage') renderUsage();
    renderBadges();
  }

  /* ═══════════ 项目轨与徽标 ═══════════ */
  function renderRail() {
    $('#projRail').innerHTML = D.projects.map((p) => {
      const n = pendingForProj(p.id).length;
      return `<div style="display:flex;flex-direction:column;align-items:center">
        <button class="r-item ${state.proj === p.id ? 'active' : ''}" data-proj="${p.id}" title="${esc(p.name)}（${n} 个待审批）" aria-label="项目 ${esc(p.name)}">${p.code}${n ? `<span class="r-badge">${n}</span>` : ''}</button>
        <span class="r-label">${esc(p.label)}</span>
      </div>`;
    }).join('') + `
      <button class="r-item" id="railAddProj" title="添加项目" style="background:transparent;border-style:dashed">${icon('plus', 16)}</button>
      <div class="rail-sp"></div>
      <button class="r-item" id="railUsageBtn" title="本机资源与用量">${icon('cpu', 17)}</button>`;

    $$('#projRail [data-proj]').forEach((b) => {
      b.onclick = () => switchProject(b.dataset.proj);
      b.oncontextmenu = (e) => {
        e.preventDefault();
        const p = projById(b.dataset.proj);
        openCtxMenu(e.clientX, e.clientY, [
          { label: `在指挥舱查看 ${p.name}`, icon: 'grid', fn: () => { switchProject(p.id); setView('deck'); } },
          { label: '只看该项目待审批', icon: 'bell', fn: () => { switchProject(p.id); state.inboxScope = 'proj'; setView('deck'); syncScopeButtons(); } },
          { label: '进入该项目专注模式', icon: 'layout', fn: () => { const s = p.sessions.find((x) => x.kind === 'chat') || p.sessions[0]; openFocus(s.id, 'chat'); } },
        ]);
      };
    });
    $('#railAddProj').onclick = () => toast('选择本地目录添加新项目到指挥舱（演示）', '', 2200);
    $('#railUsageBtn').onclick = () => setView('usage');

    $('#mProjStrip').innerHTML = D.projects.map((p) => `<button class="m-proj-chip ${state.proj === p.id ? 'active' : ''}" data-mproj="${p.id}">${p.code} ${esc(p.label)}${pendingForProj(p.id).length ? ` · ${pendingForProj(p.id).length}` : ''}</button>`).join('');
    $$('#mProjStrip [data-mproj]').forEach((b) => b.onclick = () => switchProject(b.dataset.mproj));
  }

  function switchProject(pid) {
    state.proj = pid;
    const p = projById(pid);
    const firstChat = p.sessions.find((s) => s.kind === 'chat') || p.sessions[0];
    state.deckSessId = firstChat.id;
    if (state.view === 'focus' || document.body.classList.contains('phone-mode') && state.mTab === 'session') {
      state.focusTabId = firstChat.id;
    }
    renderRail();
    if (state.view === 'deck') renderDeck();
    if (state.view === 'focus') renderFocusAll();
    syncScopeButtons();
  }

  function renderBadges() {
    const allPend = pendingAll();
    const n = allPend.length;
    $('#topAttTxt').textContent = n ? `${n} 待审批` : '无待审批';
    $('#topRunTxt').textContent = '5 运行中';
    $('#sbAttTxt').textContent = n ? `${n} 待审批` : '审批已清零';
    $('#sbApprovalBtn').style.color = n ? 'var(--amber)' : 'var(--mint)';
    $('#mAttBadge').textContent = n;
    $('#mAttBadge').style.display = n ? 'grid' : 'none';
    $('#inboxTag').textContent = `${n} 待处理`;
    $('#fInboxTag').textContent = n;
    $('#wallAttTag').textContent = n;
    $('#mApproveSafeBtn').style.display = pendingVisible().some((q) => q.safe) ? '' : 'none';
    const safeVis = pendingVisible().filter((q) => q.safe).length;
    $('#approveSafeBtn').style.display = safeVis > 0 ? '' : 'none';
    $('#approveSafeBtn').textContent = `放行常规${safeVis ? `(${safeVis})` : ''}`;
  }

  /* ═══════════ 审批队列（全局唯一数据源，多表面同步） ═══════════ */
  function pendingVisible() {
    return state.inboxScope === 'proj' ? pendingForProj(state.proj) : pendingAll();
  }
  function syncScopeButtons() {
    $$('#inboxScopeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.scope === state.inboxScope));
    $('#inboxSub').textContent = state.inboxScope === 'proj' ? `仅显示当前项目「${projById(state.proj).name}」的待审批` : '跨项目汇总所有 Agent 的人工确认';
  }

  function inboxCardsHTML(items) {
    if (!items.length) {
      return `<div class="inbox-empty"><div class="ok-orb">✓</div><div style="font-weight:700;color:var(--text);font-size:12.5px">${state.inboxScope === 'proj' ? '当前项目暂无待审批' : '全部处理完毕'}</div><div style="font-size:11.5px">${pendingAll().length && state.inboxScope === 'proj' ? '其他项目仍有待审批，可切回「全部项目」处理' : '所有 Agent 正在顺畅运行，没有等待你的操作。'}</div></div>`;
    }
    return items.map((q) => {
      const pTag = q.provider === 'Codex' ? 'run' : q.provider === 'Antigravity' ? 'sky' : 'pur';
      const risk = !q.safe && state.toggles.riskBadge;
      return `<div class="q-item" data-qcard="${q.id}" style="${risk ? 'border-color:var(--coral-line)' : ''}">
        <div class="q-top">
          <span class="c-tag ${pTag}" style="font-size:10px;padding:1px 6px">${q.provider}</span>
          <span class="q-sess" data-focus-q="${q.id}" title="在专注模式打开该会话查看完整上下文">${esc(q.sessTitle)}</span>
        </div>
        <div class="q-kind" style="color:${risk ? 'var(--coral)' : 'var(--amber)'}">${risk ? `⚠ ${esc(q.riskLabel || '高风险操作')}` : `${esc(q.kind)} · 常规可批量`} <span class="q-proj" style="float:right">${esc(projById(q.projId).name)}</span></div>
        <div class="q-cmd">${q.kind === 'Bash' ? '$ ' : ''}${esc(q.command)}</div>
        <div class="q-actions">
          <button class="btn sm mint" data-q="${q.id}" data-act="ok">允许</button>
          <button class="btn sm" data-q="${q.id}" data-act="all" title="本会话内同类操作不再询问">本会话</button>
          <button class="btn sm ghost-red" data-q="${q.id}" data-act="no" aria-label="拒绝 ${esc(q.sessTitle)} 的请求">拒绝</button>
        </div>
      </div>`;
    }).join('');
  }

  function miniApprovalCard(apId) {
    const q = state.queue.find((x) => x.id === apId);
    if (!q) return '';
    if (q.state === 'pending') {
      return `<div class="m-appr" style="${!q.safe ? 'border-color:var(--coral-line)' : ''}">
        <div class="ma-hd" style="${!q.safe ? 'color:var(--coral)' : ''}">${q.safe ? '⚡' : '⚠'} 等待你的批准 · ${esc(q.kind)}${!q.safe ? ' · 需单独确认' : ''}</div>
        <div class="ma-cmd">$ ${esc(q.command)}</div>
        <div class="ma-actions">
          <button class="btn sm mint" data-q="${q.id}" data-act="ok">允许一次</button>
          <button class="btn sm" data-q="${q.id}" data-act="all">本会话允许</button>
          <button class="btn sm ghost-red" data-q="${q.id}" data-act="no">拒绝</button>
          <span class="dim" style="margin-left:auto;font-size:10.5px">也可在审批收件箱集中处理</span>
        </div>
      </div>`;
    }
    if (q.state === 'no') {
      return `<div class="m-appr done rej"><div class="ma-hd" style="margin-bottom:0">✕ 已拒绝 · ${esc(q.kind)}</div></div>`;
    }
    return `<div class="m-appr done"><div class="ma-hd" style="margin-bottom:6px">✓ 已允许执行${q.state === 'all' ? '（本会话同类免确认）' : ''} · ${esc(q.kind)}</div><div class="mono" style="font-size:11px;color:var(--mint)">${esc(q.result)}</div></div>`;
  }

  function bindQueueButtons(root) {
    $$('[data-q]', root).forEach((b) => b.onclick = (e) => { e.stopPropagation(); resolveQueue(b.dataset.q, b.dataset.act); });
    $$('[data-focus-q]', root).forEach((el) => el.onclick = (e) => {
      e.stopPropagation();
      const q = state.queue.find((x) => x.id === el.dataset.focusQ);
      if (q) openFocus(q.sessId, 'chat');
    });
  }

  function renderInboxLists(animateIds = []) {
    const visKeep = pendingVisible().filter((q) => !animateIds.includes(q.id));
    const allKeep = pendingAll().filter((q) => !animateIds.includes(q.id));
    $('#inboxList').innerHTML = inboxCardsHTML(visKeep);
    $('#wallInboxList').innerHTML = inboxCardsHTML(visKeep);
    $('#fInboxList').innerHTML = inboxCardsHTML(pendingAll().filter((q) => !animateIds.includes(q.id)));
    $('#mInboxList').innerHTML = inboxCardsHTML(pendingAll().filter((q) => !animateIds.includes(q.id)));
    bindQueueButtons($('#inboxList'));
    bindQueueButtons($('#wallInboxList'));
    bindQueueButtons($('#fInboxList'));
    bindQueueButtons($('#mInboxList'));
  }

  function renderQueueSurfaces(animateIds = []) {
    renderInboxLists(animateIds);
    renderDeckStream();
    renderFocusChat();
    renderBadges();
  }

  function resolveQueue(id, act, silent = false) {
    const q = state.queue.find((x) => x.id === id);
    if (!q || q.state !== 'pending') return;
    q.state = act === 'no' ? 'no' : act === 'all' ? 'all' : 'ok';
    renderQueueSurfaces([id]);
    if (!silent) toast(`${act === 'no' ? '已拒绝' : act === 'all' ? '已允许并加入本会话白名单' : '已允许执行'}：${q.sessTitle} 的 ${q.kind} 请求`, act === 'no' ? 'warn' : 'ok', 2300);
  }

  function approveSafeBatch() {
    const targets = pendingVisible().filter((q) => q.safe);
    if (!targets.length) { toast('当前范围内没有可批量放行的常规审批项', 'warn'); return; }
    const riskyLeft = pendingVisible().filter((q) => !q.safe).length;
    targets.forEach((q, i) => {
      setTimeout(() => {
        q.state = 'ok';
        renderQueueSurfaces([]);
        if (i === targets.length - 1) {
          toast(riskyLeft ? `已批量放行 ${targets.length} 个常规项；剩余 ${riskyLeft} 个高危项需逐条确认` : `已批量放行全部 ${targets.length} 个常规项`, riskyLeft ? 'warn' : 'ok', 3400);
        }
      }, i * 170);
    });
  }

  function resetApprovals() {
    state.queue = clone(D.approvals);
    renderRail();
    renderQueueSurfaces();
    renderDeck();
    renderFocusAll();
    toast('已恢复初始审批队列（4 个待处理，含 1 个高危项）', 'ok');
  }

  /* ═══════════ 主会话与对话内容渲染 ═══════════ */
  function sessionStreamHTML(sessId, showTodo = true) {
    const info = chatCtxFor(sessId);
    const s = sessById(sessId);
    const model = s && s.model ? s.model : state.modelLabel;
    const prov = s ? s.provider : 'Claude';
    const extra = state.extra[sessId] || [];
    const toolsHTML = `<div class="tool-chips">${(info.tools || []).map(([n, c]) => `<span class="t-chip"><b>${esc(n)}</b>×${c} ✓</span>`).join('')}<span class="t-chip" style="color:var(--mint)">已修改 ${info.files.length} 个文件</span></div>`;
    let html = `
      <div class="m-user">${esc(info.user)}</div>
      <div>
        <div class="ai-row-head"><span class="c-ic" style="width:22px;height:22px;border-radius:7px;background:var(--purple-dim);color:var(--purple)">✦</span>${esc(prov)}<span class="t">${esc(model)} · 刚刚</span></div>
        ${toolsHTML}
        <div class="m-ai-txt">${info.ai}</div>
      </div>`;
    if (info.apId) html += miniApprovalCard(info.apId);
    if (showTodo && info.todo) {
      const pct = Math.round(info.todo.done / info.todo.total * 100);
      html += `<div class="todo-mini"><div class="tm-top"><span>当前执行清单</span><span>${info.todo.done}/${info.todo.total}</span></div><div class="tm-bar"><i style="width:${pct}%"></i></div><div class="tm-cur">${info.todo.done === info.todo.total ? '✓ ' : '◐ '}${esc(info.todo.cur)}</div></div>`;
    }
    html += `<div class="m-chg">${info.files.map((f) => `<button data-open-fdiff="${esc(f.full)}" title="打开 ${esc(f.full)} 的 Diff">${esc(f.short)} (${esc(f.stat)})</button>`).join('')}</div>`;

    extra.forEach((m) => {
      if (m.role === 'user') html += `<div class="m-user">${esc(m.text)}</div>`;
      else html += `<div class="m-ai-txt"><div class="ai-row-head" style="margin-top:2px"><span class="c-ic" style="width:20px;height:20px;border-radius:6px;background:var(--purple-dim);color:var(--purple)">✦</span>${esc(prov)}</div><div class="stream-target" data-stream-id="${m.id}" style="padding-left:28px">${esc(m.text)}${m.streaming ? '<span class="cursor-blink"></span>' : ''}</div></div>`;
    });
    return html;
  }

  function bindStreamFileLinks(root) {
    $$('[data-open-fdiff]', root).forEach((b) => b.onclick = () => {
      state.diffFile = b.dataset.openFdiff;
      state.fDiffFile = b.dataset.openFdiff;
      if (state.view === 'focus') { state.fSubView = 'diff'; renderFocusViewSwitch(); renderFocusSubDiff(); }
      else setView('diff');
    });
    bindQueueButtons(root);
  }

  function renderDeckStream(keepScroll = true) {
    const info = chatCtxFor(state.deckSessId);
    $('#mainCardTitle').textContent = info.title;
    const s = sessById(state.deckSessId);
    $('#mainCardSub').textContent = `${s && s.kind === 'term' ? '终端 PTY' : s ? s.provider + ' Code' : 'Claude Code'} · ${s && s.model ? s.model : 'Claude Sonnet 4.6'}`;
    const prevScroll = $('#deckStream').scrollTop;
    $('#deckStream').innerHTML = sessionStreamHTML(state.deckSessId, true);
    bindStreamFileLinks($('#deckStream'));
    if (keepScroll) $('#deckStream').scrollTop = Math.max(prevScroll, $('#deckStream').scrollHeight - 600);
  }

  function renderDeck() {
    const p = projById(state.proj);
    $('#deckProjName').textContent = p.name;
    const pPend = pendingForProj(p.id).length;
    $('#deckProjPath').textContent = `${p.path} · ${p.sessions.length} 个会话${pPend ? `，${pPend} 个需要你拍板` : '，运行顺畅'}`;

    // 布局切换
    const isWall = state.layout === 'wall';
    $('#bentoGrid').classList.toggle('hidden', isWall);
    $('#wallWrap').classList.toggle('hidden', !isWall);
    $('#bentoGrid').classList.toggle('layout-bento', state.layout === 'bento');
    $('#bentoGrid').classList.toggle('layout-inbox', state.layout === 'inbox');
    $$('#layoutSeg button').forEach((b) => b.classList.toggle('active', b.dataset.layout === state.layout));

    renderDeckStream(true);
    renderInboxLists();
    syncScopeButtons();

    // 终端实况 mini-term
    const feed = D.terminalFeeds[0];
    $('#miniTerm').innerHTML = feed.lines.map((l) => `<div class="mt-line" style="color:${l[0] === 'ok' ? 'var(--mint)' : l[0] === 'warn' ? 'var(--amber)' : '#A9B8CE'}">${esc(l[1])}</div>`).join('') + `<div class="mt-line" style="color:var(--mint);margin-top:3px">PS D:\terminal-buddy&gt; <span class="cursor-blink"></span></div>`;

    renderMiniGit();
    bindQueueButtons($('#inboxList'));

    if (isWall) renderWall();
  }

  function renderMiniGit() {
    const f = state.gitFiles;
    const add = f.reduce((a, x) => a + x.add, 0), del = f.reduce((a, x) => a + x.del, 0);
    $('#gitBigCnt').textContent = f.length;
    $('#gitAddSum').textContent = '+' + add;
    $('#gitDelSum').textContent = '−' + del;
    $('#gitStackBar').innerHTML = `<i style="flex:${add}"></i><i style="flex:${del}"></i>`;
    $('#gitMiniFiles').innerHTML = f.slice(0, 3).map((x) => `<button class="gf-row" data-mini-diff="${esc(x.path)}"><span style="overflow:hidden;text-overflow:ellipsis">${esc(x.short)}</span><span style="color:var(--mint)">+${x.add}</span></button>`).join('');
    $$('#gitMiniFiles [data-mini-diff]').forEach((b) => b.onclick = () => { state.diffFile = b.dataset.miniDiff; setView('diff'); });
  }

  function renderWall() {
    $('#wallTopRow').innerHTML = D.terminalFeeds.slice(0, 3).map((f, i) => `
      <article class="wall-term">
        <div class="c-hd" style="min-height:46px;padding:9px 12px">
          <span class="c-ic" style="width:26px;height:26px;background:var(--purple-dim);color:var(--purple)">${icon('terminal', 14)}</span>
          <div style="min-width:0"><div class="c-title" style="font-size:12px">${esc(f.title)}</div></div>
          <div class="right"><span class="c-tag ${i === 1 ? 'amb' : 'run'}">${i === 1 ? '诊断中' : esc(f.exit)}</span><button class="ico-btn" style="width:25px;height:25px" data-wall-expand="${i}" title="放大此终端">${icon('maximize', 12)}</button></div>
        </div>
        <div class="mini-term" style="margin:8px 10px 6px">${f.lines.map((l) => `<div class="mt-line" style="color:${l[0] === 'ok' ? 'var(--mint)' : l[0] === 'warn' ? 'var(--amber)' : l[0] === 'err' ? 'var(--coral)' : '#A9B8CE'}">${esc(l[1])}</div>`).join('')}<div class="mt-line" style="color:var(--mint)">▸ <span class="cursor-blink"></span></div></div>
        <div class="mini-foot" style="padding:0 12px 9px;font-size:10.5px"><span>${esc(f.foot)}</span><span class="mono">${esc(f.tag)}</span></div>
      </article>`).join('');
    $$('#wallTopRow [data-wall-expand]').forEach((b) => b.onclick = () => {
      state.focusTermFeedIdx = Number(b.dataset.wallExpand);
      openFocus('s-ps', 'term');
    });
    $('#wallGitCard').innerHTML = `
      <div class="c-hd" style="min-height:44px;padding:8px 12px"><span class="c-title">变更与自动化速览</span><button class="btn sm" id="wallDiffBtn" style="margin-left:auto">打开 Diff</button></div>
      <div style="padding:12px 14px;display:flex;align-items:center;gap:14px"><span style="font-size:28px;font-weight:800">${state.gitFiles.length}</span><span class="dim" style="font-size:12px">个变更文件<br/><span style="color:var(--mint)" class="mono">+${state.gitFiles.reduce((a, f) => a + f.add, 0)}</span> <span style="color:var(--coral)" class="mono">−${state.gitFiles.reduce((a, f) => a + f.del, 0)}</span></span><span class="stat-pill" style="margin-left:auto"><i class="dot mint"></i>每日巡检 明早 09:00</span></div>`;
    $('#wallDiffBtn').onclick = () => setView('diff');
  }

  /* ═══════════ 专注单会话模式 ═══════════ */
  function openFocus(sessId, subView) {
    const s = sessById(sessId) || D.projects[0].sessions[0];
    const owner = D.projects.find((p) => p.sessions.some((x) => x.id === s.id));
    if (owner) state.proj = owner.id;
    state.focusTabId = s.id;
    state.fSubView = subView || (s.kind === 'term' ? 'term' : s.kind === 'diff' ? 'diff' : 'chat');
    state.view = 'focus';
    state.modeGroup = 'focus';
    renderRail();
    applyViewVisibility();
    renderFocusAll();
  }

  function renderFocusAll() {
    renderFocusTree();
    renderFocusChat();
    renderFocusTerm();
    renderFocusSubDiff();
    renderFocusViewSwitch();
    $('#fInboxList').innerHTML = inboxCardsHTML(pendingAll());
    bindQueueButtons($('#fInboxList'));
    $('#fCtxBody').innerHTML = `
      <div class="ctx-kv"><span>权限模式</span><span>${esc(state.perm)}</span></div>
      <div class="ctx-kv"><span>上下文占用</span><span>${state.ctxPct}%</span></div>
      <div style="padding:0 13px 10px"><div class="progress" style="height:5px;background:var(--inset);border-radius:99px;overflow:hidden"><i style="display:block;height:100%;background:var(--purple);width:${state.ctxPct}%"></i></div></div>
      <div class="ctx-kv"><span>工作分支</span><span>${esc(projById(state.proj).branch)}</span></div>
      <div class="ctx-kv"><span>未提交变更</span><span>${state.gitFiles.length} 个文件</span></div>`;
    renderBadges();
  }

  function renderFocusTree() {
    const p = projById(state.proj);
    $('#fTreeList').innerHTML = p.sessions.map((s) => {
      const ic = s.kind === 'term' ? 'terminal' : s.kind === 'diff' ? 'git-branch' : s.provider === 'Codex' ? 'bot' : 'sparkles';
      const col = s.kind === 'term' ? 'var(--mint)' : pendingAll().some((q) => q.sessId === s.id) ? 'var(--amber)' : 'var(--purple)';
      const sub = pendingAll().some((q) => q.sessId === s.id) ? '等待审批' : s.sub;
      return `<button class="f-sess ${s.id === state.focusTabId ? 'active' : ''}" data-fsid="${s.id}">
        <span style="margin-top:2px;color:${col}">${icon(ic, 14)}</span>
        <div style="min-width:0"><div class="t">${esc(s.title)}</div><div class="m">${esc(sub)}</div></div>
      </button>`;
    }).join('');
    $$('#fTreeList [data-fsid]').forEach((el) => {
      el.onclick = () => {
        state.focusTabId = el.dataset.fsid;
        const s = sessById(state.focusTabId);
        state.fSubView = s && s.kind === 'term' ? 'term' : s && s.kind === 'diff' ? 'diff' : 'chat';
        renderFocusAll();
      };
      el.oncontextmenu = (e) => {
        e.preventDefault();
        const sid = el.dataset.fsid;
        openCtxMenu(e.clientX, e.clientY, [
          { label: '在对话视图中打开', icon: 'sparkles', fn: () => { state.focusTabId = sid; state.fSubView = 'chat'; renderFocusAll(); } },
          { label: '放回指挥舱主会话卡', icon: 'grid', fn: () => { state.deckSessId = sid; setView('deck'); } },
          { sep: true },
          { label: '置顶会话', icon: 'pin', fn: () => toast('已置顶该会话（演示）', 'ok') },
        ]);
      };
    });
    $('#mSessSelect').innerHTML = p.sessions.map((s) => `<option value="${s.id}" ${s.id === state.focusTabId ? 'selected' : ''}>${esc(s.title)}</option>`).join('');
  }

  function renderFocusChat() {
    const info = chatCtxFor(state.focusTabId);
    $('#fChatTitle').textContent = info.title;
    $('#fModelTag').textContent = state.modelLabel;
    const inner = $('#fInner');
    if (!inner) return;
    const prev = $('#fStream').scrollTop;
    inner.innerHTML = sessionStreamHTML(state.focusTabId, true);
    bindStreamFileLinks(inner);
    $('#fModelBtn').textContent = '模型：' + state.modelLabel;
    $('#fPermBtn').textContent = '权限：' + state.perm;
    $('#fCompMeta').textContent = `上下文 ${state.ctxPct}% · ${state.streamBusy ? '正在生成，可插话打断' : 'Enter 发送'}`;
    if (prev > 40) $('#fStream').scrollTop = prev;
    else $('#fStream').scrollTop = $('#fStream').scrollHeight;
  }

  function renderFocusViewSwitch() {
    $$('#view-focus .view-sub').forEach((v) => v.classList.remove('active'));
    $('#fv-' + state.fSubView).classList.add('active');
    $$('#fSubSeg button').forEach((b) => b.classList.toggle('active', b.dataset.fsub === state.fSubView));
  }

  function renderFocusTerm() {
    $('#fTermLines').innerHTML = state.termLines.map((l) => `<div style="color:${l[0] === 'cmd' ? '#fff' : l[0] === 'ok' ? 'var(--mint)' : l[0] === 'warn' ? 'var(--amber)' : l[0] === 'err' ? 'var(--coral)' : '#A9B8CE'};white-space:pre-wrap">${esc(l[1])}</div>`).join('');
    const tb = $('#fTermBox'); tb.scrollTop = tb.scrollHeight;
  }

  function runFocusTerm(cmd) {
    if (!cmd) return;
    const c = cmd.toLowerCase();
    if (c === 'clear') state.termLines = [];
    else {
      state.termLines.push(['cmd', `PS D:\\terminal-buddy> ${cmd}`]);
      if (c.startsWith('git status')) state.termLines.push(['warn', ' M src/services/sessionRestore.ts'], ['warn', ' M src-tauri/src/services/terminal_service.rs'], ['ok', '?? src-tauri/tests/reconnect_replay.rs']);
      else if (c === 'ls' || c === 'dir') state.termLines.push(['dim', 'src/  src-tauri/  docs/  scripts/  package.json']);
      else if (c === 'help') state.termLines.push(['dim', '支持：git status · ls · help · clear · 任意命令回显']);
      else state.termLines.push(['ok', `已执行 ${cmd} · 退出码 0`]);
    }
    renderFocusTerm();
  }

  function renderFocusSubDiff() {
    $('#fDiffBar').innerHTML = state.gitFiles.map((f) => `<button class="f-diff-chip ${state.fDiffFile === f.path ? 'active' : ''}" data-fdchip="${esc(f.path)}">${esc(f.short)} +${f.add}−${f.del}</button>`).join('');
    $$('#fDiffBar [data-fdchip]').forEach((b) => b.onclick = () => { state.fDiffFile = b.dataset.fdchip; renderFocusSubDiff(); });
    $('#fDiffBox').innerHTML = diffLinesHTML(state.fDiffFile);
  }

  function diffLinesHTML(path) {
    const lines = D.diffs[path] || D.diffs.default;
    return lines.map((l) => `<div class="dl ${l.t === 'add' ? 'add' : l.t === 'del' ? 'del' : l.t === 'meta' ? 'meta' : ''}">${l.t === 'meta' ? esc(l.s) : (l.t === 'add' ? '+ ' : l.t === 'del' ? '- ' : '  ') + esc(l.s.replace(/^[-+ ]/, ''))}</div>`).join('');
  }

  /* ═══════════ 发送消息与流式生成（支持指挥舱/专注双处同步显示） ═══════════ */
  function sendToSession(sessId, inputEl) {
    const text = inputEl.value.trim();
    if (!text) { toast('请输入消息后再发送', 'warn'); inputEl.focus(); return; }
    inputEl.value = '';
    if (!state.extra[sessId]) state.extra[sessId] = [];
    const arr = state.extra[sessId];
    arr.push({ role: 'user', text });
    const msg = { id: 'sm-' + Date.now(), role: 'ai', text: '', full: '收到，按当前「' + state.perm + '」权限模式继续推进。我会先跑现有测试基线确认改动范围，涉及外发或生产变更的操作仍会单独弹审批卡片请你拍板。', streaming: true };
    arr.push(msg);
    state.ctxPct = Math.min(95, state.ctxPct + 2);
    if (state.view === 'deck') renderDeckStream();
    if (state.view === 'focus') { renderFocusChat(); renderFocusAll(); }

    state.streams.forEach((t) => clearInterval(t));
    state.streams.clear();
    let i = 0;
    const timer = setInterval(() => {
      i = Math.min(msg.full.length, i + 3);
      msg.text = msg.full.slice(0, i);
      $$(`[data-stream-id="${msg.id}"]`).forEach((el) => { el.innerHTML = esc(msg.text) + (msg.streaming ? '<span class="cursor-blink"></span>' : ''); });
      if (i >= msg.full.length) {
        clearInterval(timer);
        state.streams.delete(timer);
        msg.streaming = false;
        if (state.view === 'deck') renderDeckStream();
        if (state.view === 'focus') { renderFocusChat(); renderFocusAll(); }
        toast('Agent 已回复当前指令', 'ok', 1800);
      }
    }, 32);
    state.streams.set(timer, timer);
  }

  /* ═══════════ Git Diff 页 ═══════════ */
  function renderDiffPage() {
    const files = state.gitFiles;
    $('#diffPageStaged').textContent = `${files.filter((f) => f.staged).length} 已暂存`;
    $('#diffPageFiles').innerHTML = files.length ? files.map((f) => `<div class="df-item ${state.diffFile === f.path ? 'sel' : ''}" data-pdf="${esc(f.path)}" style="display:flex;align-items:center;gap:8px">
      <input type="checkbox" data-pstage="${esc(f.path)}" ${f.staged ? 'checked' : ''} style="accent-color:var(--purple-solid)" aria-label="暂存 ${esc(f.short)}" />
      <span class="mono" style="color:${f.status === 'A' ? 'var(--mint)' : 'var(--amber)'};font-weight:700;font-size:11px">${f.status}</span>
      <span class="df-name" title="${esc(f.path)}">${esc(f.short)}</span>
      <span class="mono" style="font-size:10.5px;color:var(--mint)">+${f.add}</span>
    </div>`).join('') : '<div class="dim" style="padding:24px;text-align:center">工作区已干净</div>';

    $$('#diffPageFiles [data-pdf]').forEach((el) => el.onclick = (e) => {
      if (e.target.matches('input')) return;
      state.diffFile = el.dataset.pdf; renderDiffPage();
    });
    $$('#diffPageFiles [data-pstage]').forEach((cb) => cb.onchange = (e) => {
      e.stopPropagation();
      const f = state.gitFiles.find((x) => x.path === cb.dataset.pstage); if (f) f.staged = cb.checked;
      $('#diffPageStaged').textContent = `${files.filter((x) => x.staged).length} 已暂存`;
      renderMiniGit();
    });

    const f = state.gitFiles.find((x) => x.path === state.diffFile);
    $('#diffPagePath').textContent = f ? f.path : '无变更';
    $('#diffPageAdd').textContent = f ? '+' + f.add : '';
    $('#diffPageAdd').style.color = 'var(--mint)';
    $('#diffPageDel').textContent = f ? '−' + f.del : '';
    $('#diffPageDel').style.color = 'var(--coral)';
    $('#diffPageDel').style.marginLeft = '6px';
    $('#btnPageDiffMode').textContent = state.sideBySide ? '行内对比' : '并排对比';

    if (!f) { $('#diffPageBody').innerHTML = '<div class="dim" style="padding:30px;text-align:center">无差异内容</div>'; return; }
    if (!state.sideBySide) {
      $('#diffPageBody').innerHTML = diffLinesHTML(f.path);
    } else {
      const lines = D.diffs[f.path] || D.diffs.default;
      const l = lines.filter((x) => x.t !== 'add').map((x) => `<div class="dl ${x.t === 'del' ? 'del' : x.t === 'meta' ? 'meta' : ''}">${x.t === 'del' ? '- ' : '  '}${esc(x.s.replace(/^[-+ ]/, ''))}</div>`).join('');
      const r = lines.filter((x) => x.t !== 'del').map((x) => `<div class="dl ${x.t === 'add' ? 'add' : x.t === 'meta' ? 'meta' : ''}">${x.t === 'add' ? '+ ' : '  '}${esc(x.s.replace(/^[-+ ]/, ''))}</div>`).join('');
      $('#diffPageBody').innerHTML = `<div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)"><div style="border-right:1px solid var(--line-2);overflow-x:auto">${l}</div><div style="overflow-x:auto">${r}</div></div>`;
    }
  }

  function openCommitModal() {
    const staged = state.gitFiles.filter((f) => f.staged);
    if (!staged.length) { toast('请先勾选或暂存至少一个文件', 'warn'); return; }
    openModal({
      title: '提交已暂存的变更',
      body: `<p>将把 <strong>${staged.length}</strong> 个已暂存文件提交到本地分支 <code class="mono">feat/pty-reconnect</code>（不自动 push）。</p><div class="form-row"><label>Commit Message</label><input id="cmMsg" value="fix(terminal): replay PTY incremental bytes on reconnect" /></div>`,
      actions: [
        { label: '取消', fn: closeModal },
        { label: '确认提交', cls: 'primary', fn: () => {
          state.gitFiles = state.gitFiles.filter((f) => !f.staged);
          closeModal(); renderDiffPage(); renderMiniGit(); renderFocusAll();
          toast(`已提交 ${staged.length} 个文件到本地仓库`, 'ok');
        } },
      ],
    });
  }

  /* ═══════════ 定时任务页 ═══════════ */
  function renderTasks() {
    const t = state.tasks;
    $('#taskKpis').innerHTML = [
      ['已启用任务', `${t.filter((x) => x.enabled).length}<small>/ ${t.length}</small>`, 'cron 计划已注册', 'var(--text)'],
      ['正在运行', String(t.filter((x) => x.status === 'run').length), '活跃 PTY 子进程', 'var(--mint)'],
      ['今日成功执行', '13', '失败 1 次（Android Lint）', 'var(--text)'],
      ['最近异常', String(t.filter((x) => x.status === 'error').length), '点击查看异常任务', 'var(--amber)'],
    ].map(([l, v, f, c]) => `<div class="kpi-card"><div class="kpi-label">${l}</div><div class="kpi-val" style="color:${c}">${v}</div><div class="kpi-foot">${f}</div></div>`).join('');

    $$('#taskFilterSeg button').forEach((b) => b.classList.toggle('active', b.dataset.tf === state.taskFilter));
    const list = t.filter((x) => {
      if (state.taskFilter === 'run') return x.status === 'run';
      if (state.taskFilter === 'error') return x.status === 'error';
      if (state.taskFilter === 'paused') return !x.enabled;
      return true;
    });
    $('#taskList').innerHTML = list.map((x) => `<div class="task-row">
      <span class="c-ic" style="background:var(--purple-dim);color:var(--purple)">${icon(x.target.includes('SSH') ? 'cloud' : 'terminal', 15)}</span>
      <div class="task-main"><div class="task-name">${esc(x.name)}<span class="cron-tag">${esc(x.cron)}</span><span class="c-tag ${x.enabled ? (x.status === 'error' ? 'amb' : 'run') : 'pur'}" style="${x.status === 'error' ? 'background:var(--coral-dim);color:var(--coral)' : ''}">${!x.enabled ? '已暂停' : x.status === 'run' ? '运行中' : x.status === 'error' ? '上次异常' : '已启用'}</span></div><div class="task-meta"><span>${esc(x.human)} · ${esc(x.target)}</span><span>上次：${esc(x.last)}</span></div></div>
      <span class="dim mono" style="font-size:11.5px">下次：${x.enabled ? esc(x.next) : '—'}</span>
      <button class="btn sm" data-trun="${x.id}" title="立即运行">${icon('play', 12)}</button>
      <button class="switch ${x.enabled ? 'on' : ''}" data-tsw="${x.id}" role="switch" aria-checked="${x.enabled}" aria-label="启用任务 ${esc(x.name)}"></button>
    </div>`).join('') || '<div class="dim" style="padding:26px;text-align:center">当前筛选下没有任务</div>';

    $$('#taskList [data-tsw]').forEach((b) => b.onclick = () => {
      const x = state.tasks.find((k) => k.id === b.dataset.tsw); x.enabled = !x.enabled;
      x.status = x.enabled ? 'ok' : 'paused'; renderTasks();
    });
    $$('#taskList [data-trun]').forEach((b) => b.onclick = () => {
      const x = state.tasks.find((k) => k.id === b.dataset.trun); x.status = 'run'; renderTasks();
      toast(`已触发「${x.name}」`, 'ok');
      setTimeout(() => { x.status = 'ok'; renderTasks(); }, 1300);
    });
  }

  function openNewTaskModal() {
    openModal({
      title: '新建自动化任务',
      body: `<div style="display:flex;flex-direction:column;gap:10px">
        <div class="form-row"><label>任务名称</label><input id="ntName" value="夜间依赖更新检查" /></div>
        <div class="form-row"><label>执行频率</label><select id="ntCron"><option value="0 2 * * *|每天 02:00">每天 02:00</option><option value="0 9 * * *|每天 09:00">每天 09:00</option><option value="*/30 * * * *|每 30 分钟">每 30 分钟</option></select></div>
        <div class="form-row"><label>派发目标</label><input id="ntTarget" value="Claude Code · 检查依赖更新并汇总" /></div>
      </div>`,
      actions: [
        { label: '取消', fn: closeModal },
        { label: '创建', cls: 'primary', fn: () => {
          const [cron, human] = $('#ntCron').value.split('|');
          state.tasks.unshift({ id: 't' + Date.now(), name: $('#ntName').value.trim() || '新任务', cron, human, target: $('#ntTarget').value, enabled: true, status: 'ok', next: '2 小时后', last: '尚未执行' });
          closeModal(); state.taskFilter = 'all'; renderTasks(); toast('自动化任务已创建', 'ok');
        } },
      ],
    });
  }

  /* ═══════════ 设置中心 ═══════════ */
  const SET_ITEMS = [
    ['appearance', '外观与看板布局', 'palette'],
    ['safety', '审批安全策略', 'shield'],
    ['perm', 'Agent 默认权限', 'sliders'],
    ['notify', '通知与声音', 'bell'],
    ['hotkeys', '键盘与效率快捷键', 'keyboard'],
  ];

  function swRowE(id, label, desc, locked = false) {
    const on = !!state.toggles[id];
    return `<div class="setting-row"><div><div class="setting-label">${label}</div><div class="setting-desc">${desc}</div></div><button class="switch ${on ? 'on' : ''}" data-esw="${id}" role="switch" aria-checked="${on}" aria-label="${label}" ${locked ? 'disabled' : ''}></button></div>`;
  }

  function renderSettings() {
    $('#setNav').innerHTML = SET_ITEMS.map(([id, label, ic]) => `<button class="set-nav-item ${state.setGroup === id ? 'active' : ''}" data-eg="${id}">${icon(ic, 15)}<span>${label}</span></button>`).join('');
    $$('#setNav [data-eg]').forEach((b) => b.onclick = () => { state.setGroup = b.dataset.eg; renderSettings(); });

    const c = $('#setContent');
    if (state.setGroup === 'appearance') {
      c.innerHTML = `
        <article class="card"><div class="c-hd" style="min-height:44px"><span class="c-title">界面主题模式</span></div>
          <div class="theme-cards">
            <button class="tmc ${state.theme === 'dark' ? 'sel' : ''}" data-eth="dark"><div class="tmc-pv" style="background:#10141B"><i style="background:#171D27;border:1px solid rgba(139,124,255,.4)"></i><i style="background:#1D2532"></i></div><div class="setting-label">夜幕指挥舱（暗色）</div><div class="setting-desc mono">#10141B · 紫罗兰信号色</div></button>
            <button class="tmc ${state.theme === 'light' ? 'sel' : ''}" data-eth="light"><div class="tmc-pv" style="background:#F2F4FA"><i style="background:#FFFFFF;border:1px solid rgba(109,40,217,.35)"></i><i style="background:#EEF1F8"></i></div><div class="setting-label">日光作战室（浅色）</div><div class="setting-desc mono">#F2F4FA · 深紫高对比</div></button>
          </div>
        </article>
        <article class="card"><div class="c-hd" style="min-height:44px"><span class="c-title">并行看板偏好</span></div>
          <div class="setting-row"><div><div class="setting-label">默认进入模式</div><div class="setting-desc">打开 TerminalBuddy 时默认进入并行指挥舱还是上次专注会话</div></div><div class="setting-ctrl"><select id="defModeSel"><option value="deck" ${state.modeGroup === 'deck' ? 'selected' : ''}>并行指挥舱</option><option value="focus" ${state.modeGroup === 'focus' ? 'selected' : ''}>专注单会话</option></select></div></div>
          <div class="setting-row"><div><div class="setting-label">默认看板布局预设</div><div class="setting-desc">控制多卡片 Bento 排布：标准四宫 / 审批收件箱全高 / 终端监控墙</div></div><div class="setting-ctrl"><select id="defLayoutSel"><option value="bento" ${state.layout === 'bento' ? 'selected' : ''}>标准 Bento</option><option value="inbox" ${state.layout === 'inbox' ? 'selected' : ''}>审批优先</option><option value="wall" ${state.layout === 'wall' ? 'selected' : ''}>监控墙</option></select></div></div>
          <div class="setting-row"><div><div class="setting-label">紧凑卡片密度</div><div class="setting-desc">收紧卡片头部高度与网格间距（默认 Bento 间距 12px → 9px）</div></div><button class="switch ${state.density === 'compact' ? 'on' : ''}" id="densSw" role="switch" aria-checked="${state.density === 'compact'}" aria-label="紧凑卡片密度"></button></div>
        </article>`;
      $$('[data-eth]', c).forEach((b) => b.onclick = () => setTheme(b.dataset.eth));
      $('#defModeSel').onchange = (e) => { e.target.value === 'deck' ? setView('deck') : openFocus(state.focusTabId); };
      $('#defLayoutSel').onchange = (e) => { state.layout = e.target.value; toast(`默认布局已设为 ${e.target.selectedOptions[0].text}`, 'ok'); };
      $('#densSw').onclick = (e) => { state.density = state.density === 'compact' ? 'standard' : 'compact'; document.body.dataset.density = state.density; e.currentTarget.classList.toggle('on'); };
      return;
    }

    let body = '';
    if (state.setGroup === 'safety') {
      body = `<article class="card"><div class="c-hd" style="min-height:44px"><span class="c-title">批量审批安全红线</span></div>
        <div class="setting-row"><div><div class="setting-label">「放行常规项」严格跳过生产变更与 Git 推送</div><div class="setting-desc">涉及生产重启、数据库变更、外发推送、删除文件等操作标记为 <code class="mono">safe: false</code>，无论批量按钮按多少次都必须单独点击确认。</div></div><button class="switch on" disabled aria-label="安全红线强制开启"></button></div>
        ${swRowE('riskBadge', '高危审批卡片显示珊瑚红描边与 ⚠ 标记', '在收件箱和对话内联审批卡同时突出高危项，关闭后仅保留文字标签')}
        ${swRowE('focusQueuePin', '专注模式下右栏常驻待办审批列表', '专注单个 Agent 对话时仍可瞥见并处理其他会话的审批请求')}
      </article>`;
    } else if (state.setGroup === 'perm') {
      body = `<article class="card"><div class="c-hd" style="min-height:44px"><span class="c-title">新会话默认 Agent 权限</span></div>
        <div class="setting-row"><div><div class="setting-label">文件编辑权限</div><div class="setting-desc">新启动的 Agent 对项目内文件写入的默认授权级别</div></div><div class="setting-ctrl"><select><option>自动编辑（推荐）</option><option>每次询问</option><option>Plan 只读规划</option></select></div></div>
        <div class="setting-row"><div><div class="setting-label">Shell 命令权限</div><div class="setting-desc">Bash / PowerShell 命令默认需要人工批准，白名单命令除外</div></div><span class="c-tag amb">需审批</span></div>
        ${swRowE('batchSafeOnly', '「本会话允许」按命令前缀匹配白名单', '例如允许一次 cargo test 后，本会话内 cargo test * 自动放行')}
      </article>`;
    } else if (state.setGroup === 'notify') {
      body = `<article class="card"><div class="c-hd" style="min-height:44px"><span class="c-title">审批到达与完成提醒</span></div>
        ${swRowE('notifySound', '有 Agent 进入待审批状态时播放提示音', '多个会话同时请求审批时合并为一次提醒，避免连续蜂鸣')}
        ${swRowE('desktopToast', '后台标签页有新审批时显示桌面通知', '点击系统通知直接聚焦对应会话的审批卡片')}
      </article>`;
    } else {
      body = `<article class="card"><div class="c-hd" style="min-height:44px"><span class="c-title">指挥舱专用快捷键</span></div>
        ${[['全局搜索 / 命令面板', 'Ctrl K'], ['在指挥舱与专注模式间切换', 'Ctrl Shift M'], ['打开审批收件箱', 'Ctrl Shift A'], ['全部放行常规审批项', 'Ctrl Alt Y'], ['重置审批演示', 'Reset']].map(([l, k]) => `<div class="setting-row"><div class="setting-label">${l}</div><kbd>${k}</kbd></div>`).join('')}
      </article>`;
    }
    c.innerHTML = body;
    $$('[data-esw]', c).forEach((b) => b.onclick = () => {
      const k = b.dataset.esw; state.toggles[k] = !state.toggles[k];
      b.classList.toggle('on', state.toggles[k]); b.setAttribute('aria-checked', state.toggles[k]);
      renderQueueSurfaces();
    });
  }

  /* ═══════════ 用量中心 ═══════════ */
  function renderUsage() {
    const factor = state.currency === 'USD' ? 1 : 7.2;
    const sym = state.currency === 'USD' ? '$' : '¥';
    $('#btnCurToggle').textContent = state.currency === 'USD' ? 'USD $' : 'CNY ¥';
    $('#usageKpis').innerHTML = [
      ['7 日并行 Token 总量', '26.4<small>M</small>', '较上周 +18%（并行会话增多）', 'var(--text)'],
      ['7 日并行会话总费用', `${sym}${(34.8 * factor).toFixed(1)}`, `缓存命中率 89%`, 'var(--text)'],
      ['本月配额剩余', '68<small>%</small>', '预计可支撑至下月 5 日', 'var(--mint)'],
      ['自动化节省人工时长', '6.2<small>h</small>', '定时巡检累计 42 次', 'var(--purple)'],
    ].map(([l, v, f, col]) => `<div class="kpi-card"><div class="kpi-label">${l}</div><div class="kpi-val" style="color:${col}">${v}</div><div class="kpi-foot">${f}</div></div>`).join('');

    const S = D.usageSeries;
    const totals = S.values[0].map((_, i) => S.values.reduce((acc, row) => acc + row[i], 0));
    const max = Math.max(...totals);
    $('#usageBars').innerHTML = totals.map((tot, i) => `<div class="bar-col" title="${D.usageDays[i]}：${tot.toFixed(1)}M tokens"><div class="bar-stack" style="height:${Math.round(tot / max * 122)}px">${S.values.map((row, r) => `<i style="height:${Math.max(2, Math.round(row[i] / max * 122))}px;background:${S.colors[r]}"></i>`).join('')}</div><span class="bar-day" style="${i === 6 ? 'color:var(--purple);font-weight:700' : ''}">${D.usageDays[i]}</span></div>`).join('');
    $('#usageLegend').innerHTML = S.labels.map((l, i) => `<span style="display:inline-flex;align-items:center;gap:5px"><i style="width:9px;height:9px;border-radius:3px;background:${S.colors[i]};display:inline-block"></i>${l}</span>`).join('');

    $('#quotaList').innerHTML = [
      ['Claude 5 小时滚动额度', 32, '剩余 68%'],
      ['Claude 周额度', 58, '剩余 42%'],
      ['Codex 周配额', 34, '剩余 66%'],
    ].map(([l, u, r]) => `<div style="padding:11px 15px;border-bottom:1px solid var(--line)"><div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:7px"><span>${l}</span><span class="mono" style="color:var(--purple)">${r}</span></div><div style="height:7px;border-radius:99px;background:var(--inset);overflow:hidden"><i style="display:block;height:100%;border-radius:99px;background:var(--purple);width:${u}%"></i></div></div>`).join('');

    $('#agentRankList').innerHTML = D.agentUsage.map((a, i) => {
      const cost = (a.costUsd * factor).toFixed(2);
      const sMatch = D.projects.flatMap((p) => p.sessions).find((s) => s.title === a.sess || s.title.startsWith(a.sess.slice(0, 4)));
      return `<div class="agent-rank-row" ${sMatch ? `data-rank-sess="${sMatch.id}" style="cursor:pointer"` : ''}>
        <span class="mono" style="width:20px;color:var(--muted);font-weight:700">#${i + 1}</span>
        <div style="width:190px;min-width:0;flex-shrink:0"><div style="font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(a.sess)}</div><div style="font-size:10.5px;color:var(--muted)">${esc(a.proj)} · ${esc(a.model)}</div></div>
        <div style="flex:1;height:7px;background:var(--inset);border-radius:99px;overflow:hidden"><i style="display:block;height:100%;border-radius:99px;width:${a.pct}%;background:var(--purple-grad)"></i></div>
        <span class="mono" style="width:58px;text-align:right;font-size:11.5px">${a.tok}</span>
        <span class="mono" style="width:64px;text-align:right;font-weight:700;color:var(--purple)">${sym}${cost}</span>
      </div>`;
    }).join('');
    $$('#agentRankList [data-rank-sess]').forEach((el) => el.onclick = () => openFocus(el.dataset.rankSess, 'chat'));
  }

  /* ═══════════ 启动 Agent 弹窗 ═══════════ */
  function openLaunchModal() {
    openModal({
      title: '启动新的并行 Agent 会话',
      body: `<div style="display:flex;flex-direction:column;gap:11px">
        <div class="form-row"><label>所属项目</label><select id="laProj">${D.projects.map((p) => `<option value="${p.id}" ${p.id === state.proj ? 'selected' : ''}>${esc(p.name)}（${esc(p.path)}）</option>`).join('')}</select></div>
        <div class="form-row"><label>执行引擎</label><select id="laProv"><option value="Claude">Claude Code · Sonnet 4.6</option><option value="Codex">Codex CLI · GPT-5.3 Codex</option></select></div>
        <div class="form-row"><label>初始任务指令</label><textarea id="laPrompt" placeholder="给新 Agent 交代任务，例如：补充订单导出接口的单测">梳理当前分支新增的接口变更并补充单元测试，遇到写入配置先请求审批。</textarea></div>
      </div>`,
      actions: [
        { label: '取消', fn: closeModal },
        { label: '立即启动', cls: 'primary', fn: () => {
          const pid = $('#laProj').value;
          const prov = $('#laProv').value;
          const p = projById(pid);
          const id = 's-new-' + Date.now();
          const sess = { id, kind: 'chat', provider: prov, model: prov === 'Codex' ? 'GPT-5.3 Codex' : 'Claude Sonnet 4.6', title: prov === 'Codex' ? 'Codex · 新并行任务' : '新并行 Agent 任务', sub: '刚刚启动 · 运行中', status: 'run' };
          p.sessions.unshift(sess);
          D.sessionsChat[id] = { title: sess.title, user: $('#laPrompt').value, ai: `新的 ${prov} 会话已在后台 PTY 启动，开始读取项目上下文并执行你的指令。你可以随时回到「并行指挥舱」继续处理其他审批，或点「专注」深入当前会话。`, tools: [['Read', 1]], files: [], apId: null, todo: { done: 0, total: 3, cur: '扫描项目结构与测试基线' } };
          closeModal();
          switchProject(pid);
          state.deckSessId = id;
          openFocus(id, 'chat');
          toast(`已启动新的并行 Agent（当前项目共 ${p.sessions.length} 个会话）`, 'ok');
        } },
      ],
    });
  }

  /* ═══════════ 浮层：右键 / 模态 / 命令面板 ═══════════ */
  function openCtxMenu(x, y, items) {
    const m = $('#ctxMenu');
    m.innerHTML = items.map((it, i) => it.sep ? '<div class="ctx-sep"></div>' : `<button class="ctx-item ${it.danger ? 'danger' : ''}" data-ci="${i}">${icon(it.icon || 'chevron-right', 14)}<span>${esc(it.label)}</span>${it.kbd ? `<kbd>${it.kbd}</kbd>` : ''}</button>`).join('');
    m.classList.add('open');
    m.style.left = '0px'; m.style.top = '0px';
    const r = m.getBoundingClientRect();
    m.style.left = Math.max(6, Math.min(x, window.innerWidth - r.width - 8)) + 'px';
    m.style.top = Math.max(6, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
    $$('#ctxMenu [data-ci]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); closeCtxMenu(); items[Number(b.dataset.ci)].fn(); });
  }
  function closeCtxMenu() { $('#ctxMenu').classList.remove('open'); }

  function openModal({ title, body, actions = [] }) {
    closeCtxMenu();
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = body;
    $('#modalFoot').innerHTML = '';
    actions.forEach((a, i) => {
      const b = document.createElement('button');
      b.className = 'btn ' + (a.cls || '');
      b.textContent = a.label; b.onclick = a.fn; b.dataset.mb = i;
      $('#modalFoot').appendChild(b);
    });
    $('#modalFoot').style.display = actions.length ? '' : 'none';
    $('#modalMask').classList.add('open');
  }
  function closeModal() { $('#modalMask').classList.remove('open'); }

  function openSpecimensModal() {
    openModal({
      title: '浮层标本（Portal 到 document.body · 实色背板）',
      body: `<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px" class="spec-2col">
        <div style="background:var(--inset);border:1px dashed var(--line-2);border-radius:12px;padding:11px"><div style="font-size:11px;color:var(--muted);font-weight:600;margin-bottom:8px">右键菜单（14px 外圆角）</div><div style="background:var(--card);border:1px solid var(--line-2);border-radius:12px;padding:5px"><div class="ctx-item">${icon('sparkles', 13)}专注会话</div><div class="ctx-item">${icon('bell', 13)}只看该项目审批</div><div class="ctx-sep"></div><div class="ctx-item danger">${icon('x', 13)}关闭并终止 PTY</div></div></div>
        <div style="background:var(--inset);border:1px dashed var(--line-2);border-radius:12px;padding:11px"><div style="font-size:11px;color:var(--muted);font-weight:600;margin-bottom:8px">信号标签与拨动开关</div><div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px"><span class="c-tag run">运行中</span><span class="c-tag amb">待审批</span><span class="c-tag pur">Claude</span><span class="c-tag" style="background:var(--coral-dim);color:var(--coral)">高危需确认</span></div><div style="display:flex;gap:10px;align-items:center"><button class="switch on" onclick="this.classList.toggle('on')" aria-label="演示开关"></button><span class="dim" style="font-size:11.5px">点击拨动</span></div></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn sm primary" id="spPal">命令面板 Ctrl+K</button><button class="btn sm" id="spCtx">模拟右键菜单</button><button class="btn sm mint" id="spToast">触发 Toast</button></div>`,
      actions: [{ label: '关闭', cls: 'primary', fn: closeModal }],
    });
    $('#spPal').onclick = () => { closeModal(); openPalette(); };
    $('#spCtx').onclick = () => { closeModal(); openCtxMenu(Math.round(innerWidth / 2) - 90, Math.round(innerHeight / 2), [
      { label: '切到审批优先布局', icon: 'bell', fn: () => { state.layout = 'inbox'; setView('deck'); } },
      { label: '放行常规审批项', icon: 'check', fn: approveSafeBatch },
      { label: '切换日光作战室', icon: 'sun', fn: () => setTheme(state.theme === 'dark' ? 'light' : 'dark') },
    ]); };
    $('#spToast').onclick = () => toast('指挥舱浮层背板为不透明实色，保证读数清晰', 'ok');
  }

  function paletteItems(q) {
    const cmds = [
      { group: '操作与导航', title: '进入并行指挥舱（Bento 看板）', meta: 'deck', run: () => setView('deck') },
      { group: '操作与导航', title: '进入专注单会话模式', meta: 'focus', run: () => openFocus(state.focusTabId) },
      { group: '操作与导航', title: '打开 Git Diff 变更页', meta: 'diff', run: () => setView('diff') },
      { group: '操作与导航', title: '打开定时任务与自动化', meta: 'cron', run: () => setView('tasks') },
      { group: '操作与导航', title: '打开设置中心', meta: 'settings', run: () => setView('settings') },
      { group: '操作与导航', title: '打开舰队用量与资源负载', meta: 'usage', run: () => setView('usage') },
      { group: '看板与主题', title: '看板布局切换为标准 Bento', meta: '布局', run: () => { state.layout = 'bento'; setView('deck'); } },
      { group: '看板与主题', title: '看板布局切换为审批优先', meta: '布局', run: () => { state.layout = 'inbox'; setView('deck'); } },
      { group: '看板与主题', title: '看板布局切换为终端监控墙', meta: '布局', run: () => { state.layout = 'wall'; setView('deck'); } },
      { group: '看板与主题', title: '切换主题（夜幕指挥舱 ↔ 日光作战室）', meta: state.theme === 'dark' ? '当前暗色' : '当前浅色', run: () => setTheme(state.theme === 'dark' ? 'light' : 'dark') },
      { group: '审批', title: '放行全部常规审批项（保留高危项）', meta: '安全批量', run: () => approveSafeBatch() },
      { group: '审批', title: '启动新的并行 Agent', meta: 'Ctrl+N 演示', run: () => openLaunchModal() },
    ];
    const sessItems = D.projects.flatMap((p) => p.sessions.filter((s) => s.kind === 'chat').map((s) => ({
      group: '会话直达（跨项目搜索）', title: s.title, meta: `${p.name} · ${s.provider}`, run: () => openFocus(s.id, 'chat'),
    })));
    const all = [...sessItems, ...cmds];
    const s = q.trim().toLowerCase();
    return all.filter((c) => !s || c.title.toLowerCase().includes(s) || c.meta.toLowerCase().includes(s));
  }
  function openPalette() {
    closeModal(); closeCtxMenu();
    $('#paletteInput').value = '';
    state.paletteIdx = 0;
    $('#paletteMask').classList.add('open');
    renderPaletteList('');
    setTimeout(() => $('#paletteInput').focus(), 10);
  }
  function closePalette() { $('#paletteMask').classList.remove('open'); }
  function renderPaletteList(q) {
    const list = paletteItems(q);
    state.paletteItems = list;
    state.paletteIdx = Math.min(state.paletteIdx, Math.max(0, list.length - 1));
    let g0 = '';
    $('#paletteList').innerHTML = list.length ? list.map((c, i) => {
      const g = c.group !== g0 ? `<div class="palette-group">${esc(c.group)}</div>` : '';
      g0 = c.group;
      return `${g}<button class="p-item ${i === state.paletteIdx ? 'active' : ''}" data-pi="${i}">${icon('chevron-right', 13)}<span>${esc(c.title)}</span><span class="p-meta">${esc(c.meta)}</span></button>`;
    }).join('') : '<div class="dim" style="padding:24px;text-align:center">没有匹配的会话或命令</div>';
    $$('#paletteList [data-pi]').forEach((b) => b.onclick = () => { const it = state.paletteItems[Number(b.dataset.pi)]; closePalette(); it.run(); });
  }

  /* ═══════════ 外观与尺寸 ═══════════ */
  function setTheme(t) {
    state.theme = t;
    document.body.dataset.theme = t;
    $$('#rvTheme button').forEach((b) => b.classList.toggle('active', b.dataset.themeBtn === t));
    if (state.view === 'settings') renderSettings();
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
    $$('#rvSize button').forEach((b) => b.classList.toggle('active', b.dataset.size === size));
    applyViewVisibility();
    if (state.view === 'deck') renderDeck();
  }

  function resetDemo() {
    state.queue = clone(D.approvals);
    state.extra = {};
    state.gitFiles = clone(D.gitFiles);
    state.tasks = clone(D.tasks);
    state.proj = 'tb'; state.deckSessId = 's-claude'; state.focusTabId = 's-claude';
    state.inboxScope = 'all'; state.layout = 'bento'; state.modeGroup = 'deck'; state.mTab = 'deck';
    state.ctxPct = 38; state.perm = '自动编辑'; state.modelLabel = 'Claude Sonnet 4.6';
    setTheme('dark'); setSize('desk', false);
    document.body.dataset.density = 'standard'; state.density = 'standard';
    closeModal(); closePalette(); closeCtxMenu();
    syncScopeButtons();
    setView('deck');
    toast('已重置为初始演示状态', 'ok');
  }

  /* ═══════════ 事件绑定 ═══════════ */
  function bindEvents() {
    $$('#rvPages button').forEach((b) => b.onclick = () => {
      const v = b.dataset.rv;
      if (v === 'focus') openFocus(state.focusTabId || 's-claude', 'chat');
      else setView(v);
    });
    $$('#rvTheme button').forEach((b) => b.onclick = () => setTheme(b.dataset.themeBtn));
    $$('#rvSize button').forEach((b) => b.onclick = () => setSize(b.dataset.size, true));
    $('#btnReset').onclick = resetDemo;
    $('#btnHideTour').onclick = () => { document.body.classList.add('tour-hidden'); toast('已隐藏导览条，按 H 恢复', ''); };
    $('#rvOverlays').onclick = openSpecimensModal;

    $('#mDeckBtn').onclick = () => setView('deck');
    $('#mFocusBtn').onclick = () => openFocus(state.focusTabId || 's-claude');
    $('#btnFocusMain').onclick = () => openFocus(state.deckSessId, 'chat');
    $('#backDeckBtn').onclick = () => setView('deck');
    $('#backDeckBtn2').onclick = () => setView('deck');
    $('#btnDeckNextSess').onclick = () => {
      const p = projById(state.proj);
      const chats = p.sessions.filter((s) => s.kind === 'chat');
      const idx = chats.findIndex((s) => s.id === state.deckSessId);
      state.deckSessId = chats[(idx + 1) % chats.length].id;
      renderDeckStream(false);
    };
    $('#btnDemoReset').onclick = resetApprovals;
    $$('#layoutSeg button').forEach((b) => b.onclick = () => { state.layout = b.dataset.layout; renderDeck(); });
    $$('#inboxScopeSeg button').forEach((b) => b.onclick = () => { state.inboxScope = b.dataset.scope; renderInboxLists(); renderBadges(); syncScopeButtons(); });
    $('#approveSafeBtn').onclick = approveSafeBatch;
    $('#mApproveSafeBtn').onclick = approveSafeBatch;

    $('#cmdBtn').onclick = openPalette;
    $('#btnUsageIco').onclick = () => setView('usage');
    $('#btnSettingsIco').onclick = () => setView('settings');
    $('#btnLaunchAgent').onclick = openLaunchModal;
    $('#btnCloseWin').onclick = () => openModal({
      title: '退出并行指挥舱',
      body: `<p>当前共有 <strong>5 个活跃 PTY 会话</strong>与 <strong>${pendingAll().length} 条待处理审批</strong>。退出后本地子进程将终止，未处理审批会被归档到会话历史。</p>`,
      actions: [{ label: '最小化到托盘', fn: () => { closeModal(); toast('已最小化到托盘', ''); } }, { label: '取消', cls: 'primary', fn: closeModal }],
    });
    $('#sbApprovalBtn').onclick = () => { if (document.body.classList.contains('phone-mode')) setMobileTab('approvals'); else { state.layout = state.layout === 'wall' ? 'bento' : state.layout; setView('deck'); } };

    // 终端/Git/任务入口跳转
    $('#btnExpandTerm').onclick = () => openFocus('s-ps', 'term');
    $('#openDiffBtn').onclick = () => setView('diff');
    $('#taskStripBtn').onclick = () => setView('tasks');

    // 主卡与专注输入
    $('#deckSend').onclick = () => sendToSession(state.deckSessId, $('#deckInput'));
    $('#deckInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendToSession(state.deckSessId, e.currentTarget); });
    $('#fSend').onclick = () => sendToSession(state.focusTabId, $('#fInput'));
    $('#fInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendToSession(state.focusTabId, e.currentTarget); });

    // 专注子视图与控件
    $$('#fSubSeg button').forEach((b) => b.onclick = () => { state.fSubView = b.dataset.fsub; renderFocusViewSwitch(); });
    $('#mSessSelect').onchange = (e) => { state.focusTabId = e.target.value; const s = sessById(state.focusTabId); state.fSubView = s && s.kind === 'term' ? 'term' : 'chat'; renderFocusAll(); };
    $('#fNewSessBtn').onclick = openLaunchModal;
    $('#fPlanBtn').onclick = (e) => { state.planMode = !state.planMode; e.currentTarget.classList.toggle('on', state.planMode); toast(state.planMode ? '已开启 Plan 模式' : '已关闭 Plan 模式', ''); };
    $('#fPermBtn').onclick = (e) => {
      const opts = ['自动编辑', '默认审批', '完全自主'];
      state.perm = opts[(opts.indexOf(state.perm) + 1) % opts.length];
      e.currentTarget.textContent = '权限：' + state.perm; renderFocusAll(); toast('权限模式已切换为 ' + state.perm, 'ok');
    };
    $('#fModelBtn').onclick = (e) => {
      const opts = ['Claude Sonnet 4.6', 'Claude Opus 4.6', 'GPT-5.3 Codex'];
      state.modelLabel = opts[(opts.indexOf(state.modelLabel) + 1) % opts.length];
      e.currentTarget.textContent = '模型：' + state.modelLabel; renderFocusAll();
    };
    $('#fTermInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { runFocusTerm(e.target.value.trim()); e.target.value = ''; } });

    // 页面级按钮
    $('#btnPageDiffMode').onclick = () => { state.sideBySide = !state.sideBySide; renderDiffPage(); };
    $('#btnPageCommit').onclick = openCommitModal;
    $('#btnNewTask').onclick = openNewTaskModal;
    $$('#taskFilterSeg button').forEach((b) => b.onclick = () => { state.taskFilter = b.dataset.tf; renderTasks(); });
    $('#btnBackFromSet').onclick = () => setView('deck');
    $('#btnUsageBack').onclick = () => setView('deck');
    $('#btnCurToggle').onclick = () => { state.currency = state.currency === 'USD' ? 'CNY' : 'USD'; renderUsage(); };

    // 手机底栏
    $$('.m-tab').forEach((b) => b.onclick = () => setMobileTab(b.dataset.mtab));

    // 浮层与全局快捷键
    $('#modalClose').onclick = closeModal;
    $('#modalMask').addEventListener('mousedown', (e) => { if (e.target === e.currentTarget) closeModal(); });
    $('#paletteMask').addEventListener('mousedown', (e) => { if (e.target === e.currentTarget) closePalette(); });
    $('#paletteInput').addEventListener('input', (e) => { state.paletteIdx = 0; renderPaletteList(e.target.value); });
    document.addEventListener('click', (e) => { if (!e.target.closest('#ctxMenu')) closeCtxMenu(); });
    window.addEventListener('resize', () => closeCtxMenu());

    document.addEventListener('keydown', (e) => {
      const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#paletteMask').classList.contains('open') ? closePalette() : openPalette(); return; }
      if ($('#paletteMask').classList.contains('open')) {
        if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault(); const n = state.paletteItems.length;
          if (n) { state.paletteIdx = (state.paletteIdx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; renderPaletteList($('#paletteInput').value); }
        } else if (e.key === 'Enter') {
          e.preventDefault(); const it = state.paletteItems[state.paletteIdx]; if (it) { closePalette(); it.run(); }
        }
        return;
      }
      if (e.key === 'Escape') {
        if ($('#modalMask').classList.contains('open')) closeModal();
        else if ($('#ctxMenu').classList.contains('open')) closeCtxMenu();
        return;
      }
      if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'h' || e.key === 'H') document.body.classList.toggle('tour-hidden');
      if (e.key === 'y' || e.key === 'Y') {
        // 在对话视图中按 Y 快速允许该会话第一条待审批
        if (state.view === 'focus') {
          const q = pendingAll().find((x) => x.sessId === state.focusTabId);
          if (q) { resolveQueue(q.id, 'ok'); e.preventDefault(); }
        }
      }
    });
  }

  function setMobileTab(mt) {
    state.mTab = mt;
    if (mt === 'deck') state.view = 'deck';
    else if (mt === 'session') { state.view = 'focus'; state.modeGroup = 'focus'; }
    else if (mt === 'settings') state.view = 'settings';
    applyViewVisibility();
    if (state.view === 'deck') renderDeck();
    if (state.view === 'focus') renderFocusAll();
    if (state.view === 'settings') renderSettings();
    renderInboxLists();
  }

  function initFromUrl() {
    const q = new URLSearchParams(location.search);
    setTheme(q.get('theme') === 'light' || q.get('mode') === 'light' ? 'light' : 'dark');
    const size = q.get('size');
    if (size === 'phone' || size === 'compact' || size === 'desk') setSize(size, true);
    else setSize(window.innerWidth <= 760 ? 'phone' : 'desk', false);
    if (q.get('density') === 'compact') { state.density = 'compact'; document.body.dataset.density = 'compact'; }
    if (q.get('proj')) { const p = projById(q.get('proj')); state.proj = p.id; state.deckSessId = (p.sessions.find((s) => s.kind === 'chat') || p.sessions[0]).id; state.focusTabId = state.deckSessId; }
    const layout = q.get('layout');
    if (['bento', 'inbox', 'wall'].includes(layout)) state.layout = layout;
    const fsub = q.get('fsub');
    if (['chat', 'term', 'diff'].includes(fsub)) state.fSubView = fsub;
    if (q.get('sess')) { const s = sessById(q.get('sess')); if (s) { state.focusTabId = s.id; const owner = D.projects.find((p) => p.sessions.some((x) => x.id === s.id)); if (owner) state.proj = owner.id; } }
    const v = q.get('view');
    applyViewVisibility();
    syncScopeButtons();
    renderRail();
    renderBadges();
    const valid = ['deck', 'focus', 'diff', 'tasks', 'settings', 'usage'];
    const iv = valid.includes(v) ? v : 'deck';
    if (iv === 'focus') openFocus(state.focusTabId, state.fSubView);
    else setView(iv);
    if (document.body.classList.contains('phone-mode') && q.get('mtab') === 'approvals') setMobileTab('approvals');
    if (q.get('tour') === '0' || q.get('embed') === '1') document.body.classList.add('tour-hidden');
    if (q.get('open') === 'palette') openPalette();
    if (q.get('open') === 'overlays') openSpecimensModal();
    if (q.get('open') === 'launch') openLaunchModal();
  }

  window.addEventListener('resize', () => {
    if (!state.manualSize) setSize(window.innerWidth <= 760 ? 'phone' : 'desk', false);
  });

  bindEvents();
  initFromUrl();
  window.__ED_DEBUG = { state, pendingAll, openFocus, setView, setTheme, setSize, setMobileTab };
})();
