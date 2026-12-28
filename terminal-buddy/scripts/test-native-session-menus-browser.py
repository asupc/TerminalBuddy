"""隔离 Chromium 验证实际菜单组件；不连接后端或启动模型。"""
from pathlib import Path
import subprocess
import tempfile
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="tb-native-session-menus-") as directory:
    subprocess.run(["node", "scripts/test-native-session-menus.mjs", "--browser-fixture", directory], cwd=root, check=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 900, "height": 700})
        failures = []
        page.on("pageerror", lambda error: failures.append(str(error)))
        for mode, z_index in [("", 2201), ("#custom", 1201)]:
            page.goto((Path(directory) / "index.html").as_uri() + mode)
            page.reload()  # hash-only 导航不会重建已关闭的 React 根组件。
            opener = page.get_by_text("其他供应商 / 模型", exact=True)
            opener.hover()
            submenu = page.locator(".forwarded-submenu")
            expect(submenu).to_be_visible()
            assert submenu.evaluate("el => Number(getComputedStyle(el).zIndex)") == z_index
            submenu.get_by_text("other-model", exact=True).click()
            assert page.evaluate("window.picks") == [{"providerId": "other", "modelId": "other-model"}]
            expect(page.get_by_text("已关闭", exact=True)).to_be_visible()
        assert not failures, failures
        browser.close()
print("PASS: portal and custom-scope submenus open above their root, forward CSS classes, select exact provider/model and close")
