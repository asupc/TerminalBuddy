/* 渲染与交互：筛选、变体切换、优化标注开关、建议新增开关、皮肤切换、自然高度徽标 */
(function () {
  const C = window.CM_CORE;
  const { svgIcon } = C;
  const scenes = window.CM_SCENES || [];
  const anatomy = window.CM_ANATOMY || [];

  const MODULES = [
    { key: 'all', label: '全部场景' },
    { key: 'shell', label: '终端 · 标签 · 侧栏' },
    { key: 'file', label: '文件管理' },
    { key: 'git', label: 'Git' },
    { key: 'ai', label: '历史与 AI 对话' },
    { key: 'other', label: '编辑器 · 状态栏 · 设置' },
  ];
  const MOD_NAMES = Object.fromEntries(MODULES.map(m => [m.key, m.label]));

  const state = {
    module: 'all',
    variant: {}, // sceneId -> variant index
  };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 过滤建议新增项后清理首尾/连续分隔线
  function normalizeItems(list, includeNew) {
    const filtered = [];
    list.forEach(it => {
      if (!includeNew && it.isNew) return;
      filtered.push(it);
    });
    const out = [];
    filtered.forEach((it, idx) => {
      if (it.sep) {
        const prev = out[out.length - 1];
        const next = filtered.slice(idx + 1).find(x => x && !x.sep);
        if (!prev || prev.sep || !next) return;
      }
      out.push(it);
    });
    return out;
  }

  function renderItems(list, opts) {
    const { isAfter, skin, includeNew } = opts;
    const items = normalizeItems(list, includeNew);
    let html = '';
    items.forEach(it => {
      if (it.sep) { html += '<div class="ctx-sep"></div>'; return; }
      if (it.head) {
        if (it.rawHead) html += `<div class="raw-head">${esc(it.head)}</div>`;
        else if (it.plainHead) html += `<div class="model-plain-head">${esc(it.head)}</div>`;
        else html += `<div class="ctx-head ctx-head-sep">${esc(it.head)}</div>`;
        return;
      }
      const cls = ['ctx-item'];
      if (it.danger) cls.push('danger');
      if (it.disabled) cls.push('disabled');
      if (it.checked) cls.push('checked');
      if (it.sub) cls.push('has-sub');

      const titleAttr = it.title ? ` title="${esc(it.title)}"` : '';
      let rowInner = '';

      if (it.modelRow) {
        // 原样还原 ClaudeModelMenuSection 的 ▶ / Check 混用
        rowInner += it.isCurrent
          ? `<span class="ctx-icon">${svgIcon('check')}</span>`
          : `<span class="play-glyph">▶</span>`;
        rowInner += `<span class="ctx-label label-mono">${esc(it.label)}</span>`;
        if (it.isCurrent) rowInner += '<span class="ctx-badge">当前</span>';
        if (it.effort) rowInner += `<span class="effort-badge">${esc(it.effort)}</span>`;
      } else if (it.mutedSummary) {
        rowInner += `<span class="ctx-label" style="font-size:11.5px;color:var(--text-3)">${esc(it.label)}</span>`;
      } else {
        // 现状菜单无图标时不预留图标槽；优化后统一预留 16px 槽位
        if (it.icon || isAfter) {
          const iconHtml = it.checked ? svgIcon('check') : svgIcon(it.icon || 'file');
          rowInner += `<span class="ctx-icon" style="${!it.icon ? 'visibility:hidden' : ''}">${iconHtml}</span>`;
        }
        if (it.typeBadge) rowInner += `<span class="type-badge">${esc(it.typeBadge)}</span>`;
        rowInner += `<span class="ctx-label${it.mono ? ' label-mono' : ''}">${esc(it.label)}</span>`;
        if (it.tag && isAfter) rowInner += `<span class="tag tag-${esc(it.tag.kind)}">${esc(it.tag.text)}</span>`;
        else if (it.isNew && isAfter) rowInner += '<span class="tag tag-new">建议新增</span>';

        if (it.trailingBadges) {
          // 还原 Antigravity 无 CSS 定义的裸文本标签
          it.trailingBadges.forEach(b => {
            rowInner += `<span style="margin-left:5px;font-size:11.5px;color:var(--text-3)">${esc(b)}</span>`;
          });
        }
        if (it.badge) rowInner += `<span class="ctx-badge">${esc(it.badge)}</span>`;
        if (it.notePill) rowInner += `<span class="note-pill">${esc(it.notePill)}</span>`;
        if (it.hint) rowInner += `<span class="ctx-hint">${esc(it.hint)}</span>`;
        if (it.sub || it.chevron) {
          rowInner += `<span class="ctx-arrow">${svgIcon('chevronRight')}</span>`;
        }
      }

      html += `<div class="${cls.join(' ')}"${titleAttr}>${rowInner}`;
      if (it.sub) {
        html += `<div class="submenu-flyout ctx-menu">${renderItems(it.sub, opts)}</div>`;
      }
      html += '</div>';
    });
    return html;
  }

  function renderMenuBox(list, opts) {
    const skinCls = opts.skin ? ` skin-${opts.skin}` : '';
    return `<div class="ctx-menu${skinCls}" data-menu-box="1">${renderItems(list, opts)}</div>`;
  }

  // 顶部统计、共性问题、词表、解剖图
  function renderStatics() {
    document.getElementById('statsGrid').innerHTML = C.STATS.map(s => `
      <div class="stat-card">
        <div class="num">${esc(s.num)}</div>
        <div class="lbl">${esc(s.lbl)}</div>
        <div class="sub">${esc(s.sub)}</div>
      </div>
    `).join('');

    document.getElementById('issuesGrid').innerHTML = C.ISSUES.map(i => `
      <div class="issue-card">
        <div class="issue-top">
          <span class="sev sev-${i.sev.toLowerCase()}">${i.sev}</span>
          <span class="issue-title">${esc(i.title)}</span>
        </div>
        <p>${esc(i.body)}</p>
        <div class="issue-ref">${esc(i.ref)}</div>
      </div>
    `).join('');

    document.getElementById('vocabBody').innerHTML = C.VOCAB.map(([op, oldT, newT, rule]) => `
      <tr>
        <td><b>${esc(op)}</b></td>
        <td class="vocab-old">${esc(oldT)}</td>
        <td class="vocab-new">${esc(newT)}</td>
        <td class="vocab-old">${esc(rule)}</td>
      </tr>
    `).join('');

    document.getElementById('anatomyMenu').innerHTML = renderMenuBox(anatomy, { isAfter: true, includeNew: true });
  }

  function renderFilters() {
    const host = document.getElementById('moduleFilters');
    host.innerHTML = MODULES.map(m => {
      const count = m.key === 'all' ? scenes.length : scenes.filter(s => s.module === m.key).length;
      return `<button type="button" class="chip${state.module === m.key ? ' active' : ''}" data-mod="${m.key}">
        ${esc(m.label)} <span class="count">${count}</span>
      </button>`;
    }).join('');
    host.querySelectorAll('button[data-mod]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.module = btn.dataset.mod;
        renderFilters();
        renderCards();
      });
    });
  }

  // 子菜单预览：模拟真实 ClaudeModelMenuSection 的 Portal 到 body + 右侧定位/越界翻转
  let flyoutTimer = null;
  function sweepFlyouts() {
    const open = Array.from(document.querySelectorAll('.submenu-flyout.portal-flyout'))
      .filter(f => f.style.display === 'flex');
    const keep = new Set();
    open.forEach(f => { if (f.matches(':hover')) keep.add(f); });
    document.querySelectorAll('.ctx-item.has-sub').forEach(it => {
      if (it._flyout && it.matches(':hover')) keep.add(it._flyout);
    });
    let changed = true;
    while (changed) {
      changed = false;
      open.forEach(f => {
        if (keep.has(f)) return;
        for (const k of keep) {
          const trig = k._trigger;
          if (trig && f.contains(trig)) { keep.add(f); changed = true; break; }
        }
      });
    }
    open.forEach(f => {
      if (!keep.has(f)) {
        f.style.display = 'none';
        if (f._trigger) f._trigger.classList.remove('highlighted');
      }
    });
  }
  function scheduleSweep() {
    clearTimeout(flyoutTimer);
    flyoutTimer = setTimeout(sweepFlyouts, 180);
  }
  function directFlyout(itemEl) {
    return itemEl._flyout || Array.from(itemEl.children).find(c => c.classList && c.classList.contains('submenu-flyout'));
  }
  function bindFlyouts(host) {
    host.querySelectorAll('.ctx-item.has-sub').forEach(itemEl => {
      if (itemEl._boundFly) return;
      itemEl._boundFly = true;
      itemEl.addEventListener('mouseenter', () => {
        clearTimeout(flyoutTimer);
        const fly = directFlyout(itemEl);
        if (!fly) return;
        if (!fly.classList.contains('portal-flyout')) {
          fly.classList.add('portal-flyout');
          fly._trigger = itemEl;
          itemEl._flyout = fly;
          document.body.appendChild(fly);
        }
        fly.style.display = 'flex';
        itemEl.classList.add('highlighted');
        const r = itemEl.getBoundingClientRect();
        const fw = fly.offsetWidth;
        const fh = fly.offsetHeight;
        let left = r.right + 2;
        if (left + fw + 8 > window.innerWidth) {
          const flipped = r.left - fw - 2;
          left = flipped >= 8 ? flipped : Math.max(8, window.innerWidth - fw - 8);
        }
        let top = r.top - 5;
        if (top + fh + 8 > window.innerHeight) top = Math.max(8, window.innerHeight - fh - 8);
        fly.style.left = `${Math.round(left)}px`;
        fly.style.top = `${Math.round(top)}px`;
      });
      itemEl.addEventListener('mouseleave', scheduleSweep);
    });
    document.querySelectorAll('.submenu-flyout.portal-flyout').forEach(fly => {
      if (!fly._boundEvents) {
        fly._boundEvents = true;
        fly.addEventListener('mouseenter', () => clearTimeout(flyoutTimer));
        fly.addEventListener('mouseleave', scheduleSweep);
      }
    });
  }

  function renderCards() {
    // 清理上一轮挂到 body 的子菜单：能挂回原触发项的挂回，随卡片 DOM 一起重建；孤儿直接移除
    document.querySelectorAll('.submenu-flyout.portal-flyout').forEach(f => {
      if (f._trigger && f._trigger.isConnected) f._trigger.appendChild(f);
      else f.remove();
    });
    const showTags = document.getElementById('toggleTags').checked;
    const includeNew = document.getElementById('toggleNewItems').checked;
    document.body.classList.toggle('hide-tags', !showTags);

    const visible = scenes.filter(s => state.module === 'all' || s.module === state.module);
    const host = document.getElementById('menuCards');
    document.getElementById('emptyState').hidden = visible.length > 0;

    host.innerHTML = visible.map(scene => {
      const idx = state.variant[scene.id] || 0;
      const v = scene.variants[idx] || scene.variants[0];

      const beforeInner = v.beforeEmptyBox
        ? `<div class="empty-menu-demo"></div><div class="stage-empty-box-label">↑ 实际弹出的 .context-menu 空框（min-width:120px、仅 4px 内边距、0 个菜单项）</div>`
        : (v.beforeNoMenu
          ? `<div class="stage-empty-note">🚫 ${esc(v.beforeNoMenu)}</div>`
          : renderMenuBox(v.before, { isAfter: false, skin: scene.skin, includeNew: true }));

      return `
      <article class="menu-card" data-card-id="${esc(scene.id)}">
        <div class="menu-card-head">
          <div>
            <div class="menu-card-title-row">
              <span class="menu-idx">${String(scenes.indexOf(scene) + 1).padStart(2, '0')}</span>
              <h3>${esc(scene.title)}</h3>
              <span class="mod-badge">${esc(MOD_NAMES[scene.module] || scene.module)}</span>
            </div>
            <div class="menu-meta">
              <span>${esc(scene.trigger)}</span>
            </div>
            <div class="menu-meta"><span>源码：<code>${esc(scene.source)}</code></span></div>
          </div>
          ${scene.variants.length > 1 ? `<div class="variant-tabs" data-variant-host="1">
            ${scene.variants.map((vv, i) => `<button type="button" class="vtab${i === idx ? ' active' : ''}" data-vi="${i}">${esc(vv.label)}</button>`).join('')}
          </div>` : ''}
        </div>

        <div class="compare-grid">
          <div class="compare-col before">
            <div class="col-head">
              <span class="col-label"><span class="dot dot-before"></span>现状（按源码顺序还原）</span>
              <span class="skin-tag">${esc(scene.skinLabel || '')}</span>
              ${scene.skin !== 'term' ? '<span class="height-pill" data-hp="before"></span>' : '<span class="height-pill" data-hp="before"></span>'}
            </div>
            <div class="menu-stage">
              <span class="stage-cursor">${svgIcon('cursor')}</span>
              ${beforeInner}
            </div>
          </div>
          <div class="compare-col after">
            <div class="col-head">
              <span class="col-label"><span class="dot dot-after"></span>优化后（悬停带 › 的项可预览子菜单）</span>
              <span class="skin-tag">统一 AppContextMenu 规范</span>
              <span class="height-pill" data-hp="after"></span>
            </div>
            <div class="menu-stage">
              <span class="stage-cursor">${svgIcon('cursor')}</span>
              ${renderMenuBox(v.after, { isAfter: true, skin: '', includeNew })}
              ${(v.extraAfterNote && includeNew) || (v.extraAfterNote && !v.extraAfterNote.includes('建议')) ? `<div style="margin-top:12px;font-size:11.5px;color:var(--text-2);max-width:420px;line-height:1.5">💡 ${esc(v.extraAfterNote)}</div>` : ''}
            </div>
          </div>
        </div>

        <div class="card-notes">
          <div class="notes-box">
            <h4 class="t-before">现状问题（${scene.issues.length}）</h4>
            <ul>${scene.issues.map(t => `<li>${esc(t)}</li>`).join('')}</ul>
          </div>
          <div class="notes-box">
            <h4 class="t-after">优化策略与调整点</h4>
            <ul>${scene.fixes.map(t => `<li>${esc(t)}</li>`).join('')}</ul>
          </div>
        </div>
      </article>`;
    }).join('');

    // 变体按钮事件
    host.querySelectorAll('[data-variant-host]').forEach(tabHost => {
      const card = tabHost.closest('[data-card-id]');
      const scene = scenes.find(s => s.id === card.dataset.cardId);
      tabHost.querySelectorAll('.vtab').forEach(btn => {
        btn.addEventListener('click', () => {
          state.variant[scene.id] = Number(btn.dataset.vi);
          renderCards();
        });
      });
    });

    // 计算每个菜单的真实自然高度（不随滚动框裁切）
    host.querySelectorAll('.menu-card').forEach(card => {
      ['before', 'after'].forEach(side => {
        const col = card.querySelector(`.compare-col.${side}`);
        const menu = col.querySelector('.ctx-menu[data-menu-box]');
        const pill = col.querySelector('[data-hp]');
        if (!menu || !pill) return;
        const h = Math.round(menu.offsetHeight);
        pill.textContent = `菜单自然高 ${h}px`;
        if (h > 640) pill.classList.add('bad');
        else if (h > 440) pill.classList.add('tall');
      });
    });
    bindFlyouts(host);
  }

  function init() {
    renderStatics();
    renderFilters();
    renderCards();

    document.getElementById('toggleTags').addEventListener('change', renderCards);
    document.getElementById('toggleNewItems').addEventListener('change', renderCards);

    document.getElementById('btnLayout').addEventListener('click', (e) => {
      const stacked = document.body.classList.toggle('layout-stack');
      e.currentTarget.textContent = stacked ? '切换为左右对比' : '切换为上下对比';
    });

    document.getElementById('btnTheme').addEventListener('click', (e) => {
      const root = document.documentElement;
      const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      e.currentTarget.textContent = next === 'dark' ? '切换浅色主题' : '切换深色主题';
    });
  }

  init();
})();
