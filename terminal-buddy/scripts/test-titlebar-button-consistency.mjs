import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

const titlebarCss = read('src/components/shell/TitleBar.css');
const workspaceCss = read('src/components/remote/WorkspaceSwitcher.css');
const auroraCss = read('src/styles/auroraSkin.css');
const instrumentCss = read('src/styles/instrumentSkin.css');
const commandDeckCss = read('src/styles/commandDeckSkin.css');
const cartoonCss = read('src/styles/cartoonAnime1.css');
const globalCss = read('src/styles/global.css');

// 1. 基础令牌齐全
for (const token of [
  '--tb-action-height',
  '--tb-action-width',
  '--tb-action-radius',
  '--tb-action-fg',
  '--tb-action-fg-hover',
  '--tb-action-bg-hover',
  '--tb-action-fg-active',
  '--tb-action-bg-active',
  '--tb-action-border-active',
  '--tb-action-bg-active-hover',
]) {
  assert.match(titlebarCss, new RegExp(`${token}:`), `TitleBar.css 缺少 ${token}`);
}

// 2. 悬停浮层包装器满高，不撑破内部按钮几何
for (const cls of ['ai-usage-trigger', 'theme-skin-trigger']) {
  const block = titlebarCss.match(new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  assert.match(block, /height:\s*100%/, `.${cls} 需要 height: 100%`);
}

// 3. 操作 / 导航按钮尺寸、圆角、悬停、选中与选中悬停全部走令牌
assert.match(titlebarCss, /\.titlebar-action-btn\s*\{[^}]*height:\s*var\(--tb-action-height\)/);
assert.match(titlebarCss, /\.titlebar-action-btn\s*\{[^}]*border-radius:\s*var\(--tb-action-radius\)/);
assert.match(titlebarCss, /\.titlebar-nav-btn\s*\{[^}]*height:\s*var\(--tb-action-height\)/);
assert.match(titlebarCss, /\.titlebar-nav-btn\s*\{[^}]*border-radius:\s*var\(--tb-action-radius\)/);
assert.ok(titlebarCss.includes('.titlebar-action-btn:hover:not(:disabled),\n.titlebar-nav-btn:hover:not(:disabled)'));
assert.ok(titlebarCss.includes('.titlebar-action-btn.active:hover:not(:disabled),\n.titlebar-nav-btn.active:hover:not(:disabled),\n.titlebar-split-btn.split-active:hover:not(:disabled)'));
assert.ok(!globalCss.includes('.titlebar-split-btn.split-active'), 'global.css 不应残留旧的分屏激活态规则');

// 4. 各皮肤只用令牌覆盖，不直接改 .titlebar-btn 的 background / border-radius（窗口按钮除外）
for (const [name, css] of [['aurora', auroraCss], ['instrument', instrumentCss], ['command-deck', commandDeckCss], ['cartoon', cartoonCss]]) {
  assert.ok(css.includes('--tb-action-bg-hover'), `${name} 皮肤未覆盖悬停背景令牌`);
}

assert.ok(auroraCss.includes('--tb-action-radius: 999px'), 'Aurora 顶栏操作按钮应为胶囊圆角');
assert.ok(!/\.titlebar-btn\s*\{[^}]*border-radius/.test(auroraCss.replace(/:is\([^)]*\)\s*/g, '')), 'Aurora 不应再整体改 .titlebar-btn 圆角');

// Instrument 不应再用 !important 覆盖顶栏按钮状态
const instrumentTitlebarSection = instrumentCss.slice(
  instrumentCss.indexOf('/* 顶栏：36px 实色 --ins-chrome */'),
  instrumentCss.indexOf('/* 皮肤弹窗', instrumentCss.indexOf('/* 顶栏：36px 实色 --ins-chrome */')) > 0
    ? instrumentCss.indexOf('/* 皮肤弹窗', instrumentCss.indexOf('/* 顶栏：36px 实色 --ins-chrome */'))
    : instrumentCss.indexOf('.theme-skin-popover {', instrumentCss.indexOf('/* 顶栏：36px 实色 --ins-chrome */')),
);
assert.ok(!instrumentTitlebarSection.includes('!important;') || !instrumentTitlebarSection.includes('active {'), 'Instrument 顶栏按钮状态不应使用 !important');

// 窗口最小化/关闭按钮不应被非窗口选择器加上圆角
assert.ok(!commandDeckCss.includes(':is([data-skin="command-deck"], [data-skin="command-deck-light"]) .titlebar-btn,'), 'Command Deck 不应再给所有 .titlebar-btn 加圆角');

// 5. 装饰皮肤覆盖齐全
for (const skin of ['cartoon', 'starry', 'cyber', 'sakura']) {
  assert.ok(cartoonCss.includes(`[data-skin="${skin}"] .titlebar`), `缺少 ${skin} 顶栏悬停令牌覆盖`);
}

// 6. 工作区切换器按钮同样使用统一令牌
assert.match(workspaceCss, /\.workspace-mode-toggle\s*\{[^}]*height:\s*var\(--tb-action-height/);
assert.match(workspaceCss, /\.workspace-server-trigger\s*\{[^}]*height:\s*var\(--tb-action-height/);
assert.match(workspaceCss, /\.workspace-server-trigger\.is-compact\s*\{[^}]*width:\s*var\(--tb-action-width/);
assert.match(workspaceCss, /\.workspace-server-trigger\.is-open\s*\{[^}]*background:\s*var\(--tb-action-bg-active/);

// 7. 括号配对检查
for (const [name, css] of [['TitleBar.css', titlebarCss], ['WorkspaceSwitcher.css', workspaceCss], ['auroraSkin.css', auroraCss], ['instrumentSkin.css', instrumentCss], ['commandDeckSkin.css', commandDeckCss], ['cartoonAnime1.css', cartoonCss], ['global.css', globalCss]]) {
  const open = (css.match(/\{/g) ?? []).length;
  const close = (css.match(/\}/g) ?? []).length;
  assert.equal(open, close, `${name} 花括号不配对`);
}

console.log('TitleBar button consistency checks passed.');
