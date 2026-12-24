(function () {
  const params = new URLSearchParams(location.search);
  if (params.get('embed') === '1') return;
  const current = document.body.dataset.styleCode || '';
  const items = [
    ['A', 'style-a-instrument.html', '精密仪器'],
    ['B', 'style-b-phosphor.html', '磷光矩阵 TUI'],
    ['C', 'style-c-bauhaus.html', '包豪斯工坊'],
    ['D', 'style-d-aurora.html', '极光浮岛'],
    ['E', 'style-e-bento.html', '并行指挥舱'],
  ];
  const bar = document.createElement('div');
  bar.className = 'tb-preview-nav';
  bar.innerHTML = `
    <a class="tb-pn-home" href="index.html" title="返回风格总览">${icon('grid', 14)}<span>总览</span></a>
    <span class="tb-pn-sep"></span>
    ${items.map(([code, href, name]) => `<a href="${href}" class="${code === current ? 'active' : ''}" title="方案 ${code} · ${name}">${code}<em>${name}</em></a>`).join('')}
  `;
  const style = document.createElement('style');
  style.textContent = `
    .tb-preview-nav{position:fixed;right:8px;top:50%;transform:translateY(-50%);z-index:9999;display:flex;flex-direction:column;align-items:center;gap:2px;padding:5px 4px;border-radius:14px;background:rgba(20,24,32,.86);backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.14);box-shadow:0 8px 24px rgba(0,0,0,.35);font:12px/1 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#cbd5e1;opacity:.82;transition:opacity .15s}
    .tb-preview-nav:hover{opacity:1}
    .tb-preview-nav a{display:flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:9px;color:#cbd5e1;text-decoration:none;transition:background .15s}
    .tb-preview-nav a:hover{background:rgba(255,255,255,.14);color:#fff}
    .tb-preview-nav a.active{background:#fff;color:#111827;font-weight:700}
    .tb-pn-sep{width:16px;height:1px;background:rgba(255,255,255,.16);margin:2px 0}
  `;
  document.head.appendChild(style);
  document.body.appendChild(bar);
})();
