"""Capture the real desktop React UI using the browser-demo mock runtime."""

from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


BASE_URL = 'http://127.0.0.1:1450'
OUTPUT = Path(__file__).resolve().parents[2] / 'docs' / 'images' / 'desktop'


def capture():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        context = browser.new_context(viewport={'width': 1440, 'height': 960},
                                      locale='zh-CN', timezone_id='Asia/Shanghai')
        errors = []
        backend_requests = []

        def start():
            page = context.new_page()
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('request', lambda req: backend_requests.append(req.url)
                    if req.url.startswith((f'{BASE_URL}/api/', f'{BASE_URL}/ws/')) else None)
            page.clock.set_fixed_time(datetime(2026, 12, 16, 2, 30, tzinfo=timezone.utc))
            page.goto(BASE_URL, wait_until='networkidle')
            expect(page.locator('.web-demo-label')).to_be_visible()
            expect(page.get_by_title('Vue3 电商管理后台', exact=True)).to_be_visible()
            expect(page.locator('.xterm-screen:visible')).to_have_count(1)
            return page

        def save(page, name):
            assert not errors, errors
            assert not backend_requests, backend_requests
            page.evaluate('document.fonts.ready')
            page.screenshot(path=OUTPUT / f'{name}.png', animations='disabled')
            page.close()
            print(name)

        def menu(page, text):
            return page.locator('.context-menu:visible, .terminal-context-menu:visible').get_by_text(text, exact=True)

        page = start()
        save(page, '01-overview')

        page = start()
        page.locator('.tree-item-group').get_by_text('Vue3 电商管理后台', exact=True).click(button='right')
        expect(menu(page, 'claude-sonnet-4-6')).to_be_visible()
        expect(menu(page, '编辑项目')).to_be_visible()
        save(page, '02-project-context-menu')

        page = start()
        page.get_by_title('Vue3 电商管理后台', exact=True).click(button='right')
        expect(menu(page, '关闭其他')).to_be_visible()
        save(page, '03-tab-context-menu')

        page = start()
        screen = page.locator('.xterm-screen:visible')
        screen.click(button='right', position={'x': 455, 'y': 175})
        expect(menu(page, '粘贴图片…')).to_be_visible()
        save(page, '04-terminal-context-menu')

        page = start()
        page.get_by_title('文件与 Git', exact=True).click()
        page.get_by_text('README.md', exact=True).click(button='right')
        expect(menu(page, '在文件资源管理器中显示')).to_be_visible()
        save(page, '05-file-context-menu')

        page = start()
        page.get_by_title('分屏：2×1', exact=True).click()
        page.get_by_title('Vue3 电商管理后台', exact=True).click()
        page.get_by_title('CentOS 7.9 生产跳板机', exact=True).click()
        expect(page.locator('.xterm-screen:visible')).to_have_count(2)
        save(page, '06-terminal-split')

        page = start()
        page.get_by_title('历史记录', exact=True).click()
        commit = page.locator('.git-log-col-hash').get_by_text('7f9a2e1', exact=True)
        commit.click()
        expect(page.get_by_text('OrderList.vue', exact=False).first).to_be_visible()
        commit.click(button='right')
        expect(page.get_by_text('Cherry-Pick 拣选此提交', exact=True)).to_be_visible()
        save(page, '07-git-history-context-menu')

        page = start()
        page.locator('.scheduled-status-entry').click()
        expect(page.get_by_text('商城后台 · 每日质量巡检', exact=True)).to_be_visible()
        page.get_by_role('button', name='运行记录', exact=True).click()
        expect(page.locator('.st-run-table').get_by_text('类型检查与单元测试通过', exact=False)).to_be_visible()
        save(page, '08-scheduled-task-runs')
        page = start()
        page.get_by_title('文件与 Git', exact=True).click()
        page.get_by_text('README.md', exact=True).dblclick()
        page.get_by_title('分屏模式：源码与预览并排显示', exact=True).click()
        expect(page.get_by_role('heading', name='核心特性', exact=False)).to_be_visible()
        expect(page.locator('.monaco-editor:visible')).to_be_visible()
        save(page, '09-markdown-preview')

        page = start()
        page.get_by_title('查看 Claude Code 最近的会话历史', exact=True).click()
        page.get_by_text('重构权限中间件与双因子认证路由拦截', exact=True).click(button='right')
        expect(page.get_by_text('重命名…', exact=True)).to_be_visible()
        save(page, '10-ai-history-context-menu')
        browser.close()


if __name__ == '__main__':
    capture()
