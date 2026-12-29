"""任务看板 / 委托 UI 主题回归；隔离 Chromium，不连接后端或调用模型。"""
from pathlib import Path
import re
import tempfile

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
CSS = [
    "styles/global.css",
    "styles/cartoonAnime1.css",
    "styles/auroraSkin.css",
    "styles/instrumentSkin.css",
    "styles/commandDeckSkin.css",
    "components/agent-chat/AgentChat.css",
    "components/agent-chat/AgentChat-mission.css",
]

# 真实样式夹具覆盖流水线、卡片、状态、清单、委托抽屉与模板菜单。
HTML = """<!doctype html><html><head><meta charset="utf-8">{links}</head><body><div class="app-container"><div class="agent-chat-page native">
<div class="agent-mission-hud">
  <div class="agent-mission-bar">
    <span class="agent-mission-step lead">主控</span>
    <span class="agent-mission-step done"><span class="agent-mission-step-stat st-done">已完成</span></span>
    <span class="agent-mission-step running">执行中</span>
    <span class="agent-mission-step approval"><span class="agent-mission-step-stat st-approval">待审批</span></span>
  </div>
  <div class="agent-mission-board"><div class="agent-mission-grid">{cards}</div>
    <div class="agent-mission-todos"><div class="agent-mission-todos-head">任务清单</div>
      <button class="agent-mission-todo-row">待办任务</button>{owners}
      <button class="agent-mission-todo-row done"><span class="agent-mission-todo-mark done">✓</span><span class="agent-mission-todo-text">已完成任务</span></button>
    </div>
    <div class="agent-mission-wt-panel"><div class="agent-mission-wt-panel-head">分支差异</div><pre class="agent-mission-wt-diff">+ change</pre></div>
  </div>
</div>
<div class="agent-drawer-deleg-footer"><textarea class="agent-drawer-deleg-input">继续执行</textarea><button class="agent-drawer-deleg-send">发送</button></div>
<div class="agent-dispatch-template-menu">
  <div class="agent-dispatch-template-head">派发模板</div>
  <button class="agent-dispatch-template-item">实施并审核<span class="agent-dispatch-template-desc">模板说明</span></button>
  <div class="agent-dispatch-template-save"><input value="模板名称"></div>
</div>
<div class="agent-provider-badge">模型提供方</div>{providers}
</div></div></body></html>"""
CARD = """<div class="agent-mission-card {status}">
  <div class="agent-mission-card-top"><span class="agent-mission-card-title">Claude</span><span class="agent-mission-role-tag">实施</span><span class="agent-mission-status-tag {status}">{status}</span></div>
  <div class="agent-mission-card-model">model</div><div class="agent-mission-card-action">当前操作</div>
  <div class="agent-mission-card-bar"><span class="fill-{status}" style="width:50%"></span></div>
  <div class="agent-mission-card-foot">耗时<button class="agent-mission-card-btn">打开</button><button class="agent-mission-card-btn warn">审批</button></div>
</div>"""

# 合成祖先背景再计算对比度，兼容 color-mix / 半透明皮肤，避免只查源文本。
MEASURE = """el => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d');
  const rgba = color => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data].map(v => v / 255);
  };
  const over = (fg, bg) => [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
  const ancestors = [];
  for (let node = el; node; node = node.parentElement) ancestors.push(node);
  let bg = [1, 1, 1, 1];
  for (const node of ancestors.reverse()) bg = over(rgba(getComputedStyle(node).backgroundColor), bg);
  const style = getComputedStyle(el);
  const fg = over(rgba(style.color), bg);
  const luminance = c => c.slice(0, 3).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const a = luminance(fg), b = luminance(bg);
  return {background: bg.slice(0, 3), contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), color: style.color};
}"""


def measure(page, selector):
    return page.locator(selector).first.evaluate(MEASURE)


def check_theme(page, theme, skin):
    page.evaluate("""({theme, skin}) => {
      document.documentElement.dataset.theme = theme;
      if (skin) document.documentElement.dataset.skin = skin;
      else delete document.documentElement.dataset.skin;
    }""", {"theme": theme, "skin": skin})
    label = skin or theme
    for selector in [
        ".agent-mission-hud", ".agent-mission-step.lead", ".agent-mission-card",
        ".agent-mission-todos", ".agent-mission-wt-panel", ".agent-drawer-deleg-footer",
        ".agent-drawer-deleg-input", ".agent-dispatch-template-menu", ".agent-dispatch-template-save input",
    ]:
        result = measure(page, selector)
        if theme == "light":
            assert min(result["background"]) > 0.7, f"{label} {selector} 仍使用深色背景: {result}"
        else:
            assert max(result["background"]) < 0.4, f"{label} {selector} 丢失深色背景: {result}"
        assert result["contrast"] >= 4.5, f"{label} {selector} 正文对比不足: {result}"
    for selector in [
        ".agent-mission-role-tag", ".agent-mission-card-action", ".agent-mission-card-btn",
        ".agent-mission-todo-row", ".agent-dispatch-template-item", ".agent-provider-badge",
    ]:
        result = measure(page, selector)
        assert result["contrast"] >= 4.5, f"{label} {selector} 文本对比不足: {result}"
    for provider in ["claude", "codex", "antigravity"]:
        for selector in [f".agent-mission-todo-owner.p-{provider}",
                         f".agent-provider-badge.provider-{provider}",
                         f".agent-user-agent-tag.agent-{provider}",
                         f".agent-mode-chip.agent-{provider}"]:
            result = measure(page, selector)
            # 品牌色在暗色下保持原样；本次要求浅色文本标签达到 4.5:1。
            if theme == "light":
                assert result["contrast"] >= 4.5, f"{label} {selector} 引擎标签对比不足: {result}"
    for status in ["done", "running", "approval", "failed"]:
        result = measure(page, f".agent-mission-status-tag.{status}")
        assert result["contrast"] >= 3, f"{label} {status} 状态色对比不足: {result}"
    for selector, token in [(".agent-mission-status-tag.done", "--success"),
                            (".agent-mission-status-tag.approval", "--warning"),
                            (".agent-mission-status-tag.failed", "--danger")]:
        expected = page.evaluate("""token => {
          const probe = document.createElement('span');
          probe.style.color = `var(${token})`;
          document.body.append(probe);
          const color = getComputedStyle(probe).color;
          probe.remove();
          return color;
        }""", token)
        assert measure(page, selector)["color"] == expected, f"{label} {selector} 未使用主题状态色"


with tempfile.TemporaryDirectory(prefix="tb-agent-chat-theme-") as directory:
    fixture = Path(directory) / "index.html"
    links = "".join(f'<link rel="stylesheet" href="{(ROOT / "src" / css).as_uri()}">' for css in CSS)
    cards = "".join(CARD.format(status=status) for status in ["running", "done", "approval", "failed", "pending"])
    owners = "".join(f'<span class="agent-mission-todo-owner p-{provider}">{provider}</span>'
                     for provider in ["claude", "codex", "antigravity"])
    providers = "".join(f'<span class="{class_name}">{provider}</span>'
                        for provider in ["claude", "codex", "antigravity"]
                        for class_name in [f"agent-provider-badge provider-{provider}",
                                           f"agent-user-agent-tag agent-{provider}",
                                           f"agent-mode-chip agent-{provider}"])
    fixture.write_text(HTML.format(links=links, cards=cards, owners=owners, providers=providers), encoding="utf-8")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1400, "height": 900})
        page.goto(fixture.as_uri())
        # 禁止过渡影响即时切换断言，不覆盖颜色。
        page.add_style_tag(content="*, *::before, *::after { transition: none !important; animation: none !important; }")
        for light, dark in [(None, None), ("instrument-light", "instrument"), ("aurora-light", "aurora"), ("command-deck-light", "command-deck")]:
            check_theme(page, "light", light)
            check_theme(page, "dark", dark)
            check_theme(page, "light", light)
        browser.close()

# 禁止重新引入不存在的原型令牌，避免静默回退暗色常量。
for name in ["AgentChat-mission.css", "AgentChat-composer.css", "AgentChat-messages.css"]:
    source = (ROOT / "src/components/agent-chat" / name).read_text(encoding="utf-8")
    assert not re.search(r"var\(--(?:bg-[123]|fg-[123]|border-2)\b", source), name

print("Agent chat theme browser checks passed (4 light/dark pairs, live switching).")
