"""隔离 Chromium 回归；需要 Python Playwright 与本机 Chromium，不连接后端或调用模型。"""
from pathlib import Path
import subprocess
import tempfile
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="tb-native-composer-browser-") as directory:
    subprocess.run(["node", "scripts/test-native-composer-boundaries.mjs", "--browser-fixture", directory], cwd=root, check=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 900, "height": 1000})
        failures = []
        page.on("pageerror", lambda error: failures.append(str(error)))
        page.goto((Path(directory) / "index.html").as_uri())
        editor = page.get_by_role("textbox", name="消息输入")
        editor.wait_for()
        assert page.locator(".agent-draft-token.kind-goal").inner_text() == "/goal"
        assert page.locator(".agent-draft-token.kind-skill").inner_text() == "/code-skeleton"
        editor.fill("1. 第一条")
        editor.press("End")
        editor.press("Shift+Enter")
        assert editor.input_value() == "1. 第一条\n2. "
        editor.press("Shift+Enter")
        assert editor.input_value() == "1. 第一条\n"
        editor.fill("<script>window.injected=true</script> /goal @src/中文.ts")
        assert page.evaluate("window.injected === undefined")
        editor.press("Enter")
        assert page.evaluate("window.sent.length") == 1
        editor.dispatch_event("compositionstart")
        editor.press("Enter")
        assert page.evaluate("window.sent.length") == 1
        assert page.locator(".agent-composer-highlight").evaluate("el=>getComputedStyle(el).opacity") == "1"
        editor.dispatch_event("compositionend")
        text = "1. /goal 多行折行😀 " * 40 + "\n" + "\n".join(f"{n}. @src/中文文件.ts 内容" for n in range(2, 35))
        editor.fill(text)
        page.wait_for_timeout(50)
        for width in [320, 600]:
            page.locator("#root").evaluate("(el,width)=>el.style.width=width+'px'", width)
            page.wait_for_timeout(50)
            geometry = editor.evaluate("""el=>{
                const overlay=document.querySelector('.agent-composer-highlight');
                const a=getComputedStyle(el),b=getComputedStyle(overlay);
                return {a:[a.fontFamily,a.fontSize,a.lineHeight,a.paddingLeft,a.paddingTop], b:[b.fontFamily,b.fontSize,b.lineHeight,b.paddingLeft,b.paddingTop],
                  inputHeight:el.getBoundingClientRect().height,overlayHeight:overlay.getBoundingClientRect().height,
                  textWidth:el.clientWidth-parseFloat(a.paddingLeft)-parseFloat(a.paddingRight),overlayTextWidth:overlay.firstElementChild.getBoundingClientRect().width};
            }""")
            assert geometry["a"] == geometry["b"], geometry
            assert abs(geometry["inputHeight"] - geometry["overlayHeight"]) < 1, geometry
            assert abs(geometry["textWidth"] - geometry["overlayTextWidth"]) < 1, geometry
        editor.evaluate("el=>{el.scrollTop=el.scrollHeight;el.dispatchEvent(new Event('scroll',{bubbles:true}))}")
        assert editor.evaluate("el=>Math.abs(el.scrollTop-document.querySelector('.agent-composer-highlight').scrollTop)<1")
        page.emulate_media(forced_colors="active")
        assert page.locator(".agent-composer-highlight").evaluate("el=>getComputedStyle(el).display") == "none"
        assert editor.evaluate("el=>getComputedStyle(el).color") != "rgba(0, 0, 0, 0)"
        assert not failures, failures
        page.emulate_media(forced_colors="none")
        # 正文词元复用发送后的品牌标签，但 textarea 与落盘/发送仍保留原始语法。
        for raw, label, agent in [
            ("agent:claude", "Claude", "claude"),
            ("@codex", "Codex", "codex"),
            ("agent:agy/pro", "Antigravity · pro", "antigravity"),
            ("agent:codex/gpt-5.4", "Codex · gpt-5.4", "codex"),
        ]:
            editor.fill(raw + " 后续正文")
            slot = page.locator(".agent-draft-agent-slot")
            expect(slot).to_have_class("agent-draft-agent-slot agent-" + agent + " is-badge")
            badge = slot.locator(".agent-draft-agent-badge")
            expect(badge).to_have_text(label)
            assert badge.locator(".agent-logo").get_attribute("data-provider") == agent
            assert editor.input_value() == raw + " 后续正文"
            geometry = slot.evaluate("""el=>{
                const raw=el.querySelector('.agent-draft-agent-raw').getBoundingClientRect();
                const badge=el.querySelector('.agent-draft-agent-badge').getBoundingClientRect();
                return {rawWidth:raw.width,badgeWidth:badge.width,left:badge.left-raw.left};
            }""")
            assert geometry["badgeWidth"] <= geometry["rawWidth"] + 1, geometry
            assert abs(geometry["left"]) < 1, geometry
            editor.dispatch_event("compositionstart")
            assert page.locator(".agent-composer-highlight").evaluate("el=>getComputedStyle(el).opacity") == "1"
            expect(badge).to_be_visible()
            assert slot.locator(".agent-draft-agent-raw").evaluate("el=>getComputedStyle(el).visibility") == "hidden"
            editor.dispatch_event("compositionend")
            editor.press("End")
            editor.press("Enter")
            assert page.evaluate("window.sent.at(-1)") == raw + " 后续正文"
        # 通过 Chromium IME 协议实际插入/更新/确认组词，不仅派发空的组合事件。
        ime = page.context.new_cdp_session(page)
        editor.fill("agent:claude 实施，agent:codex/review 审核 ")
        editor.press("End")
        prefix = editor.input_value()
        sent_count = page.evaluate("window.sent.length")
        for composing in ["zhong", "中", "中文"]:
            ime.send("Input.imeSetComposition", {"text": composing, "selectionStart": len(composing), "selectionEnd": len(composing)})
            expect(editor).to_have_value(prefix + composing)
            expect(page.locator(".agent-composer-highlight > div > span").last).to_have_text(" 审核 " + composing)
            assert page.evaluate("window.composing")
            assert editor.evaluate("el=>getComputedStyle(el).color") == "rgba(0, 0, 0, 0)", "不能叠加显示 textarea 原文"
            assert page.locator(".agent-composer-highlight").evaluate("el=>getComputedStyle(el).opacity") == "1"
            expect(page.locator(".agent-draft-agent-slot.is-badge")).to_have_count(2)
            for badge in page.locator(".agent-draft-agent-badge").all():
                expect(badge).to_be_visible()
            editor.dispatch_event("keydown", {"key": "Enter", "code": "Enter", "keyCode": 229, "isComposing": True})
            assert page.evaluate("window.sent.length") == sent_count, "组词期间回车不能发送消息"
        ime.send("Input.insertText", {"text": "中文"})
        assert not page.evaluate("window.composing")
        expect(editor).to_have_value(prefix + "中文")
        editor.press("Enter")
        assert page.evaluate("window.sent.at(-1)") == prefix + "中文"
        # 取消组词同样不能让标签消失或改写原有草稿。
        editor.fill(prefix)
        editor.press("End")
        ime.send("Input.imeSetComposition", {"text": "quxiao", "selectionStart": 6, "selectionEnd": 6})
        ime.send("Input.imeSetComposition", {"text": "", "selectionStart": 0, "selectionEnd": 0})
        expect(editor).to_have_value(prefix)
        expect(page.locator(".agent-draft-agent-slot.is-badge")).to_have_count(2)
        ime.detach()
        editor.fill("agent:claude 实施，agent:codex/review 审核")
        expect(page.locator(".agent-draft-agent-badge")).to_have_count(2)
        # 超长模型的原文可以跨行，不允许悬浮标签覆盖后续正文。
        editor.fill("agent:codex/" + "very-long-model-" * 30 + " 后续正文")
        assert page.locator(".agent-draft-agent-slot.is-badge").count() == 0
        assert page.locator(".agent-draft-agent-raw").evaluate("el=>getComputedStyle(el).visibility") == "visible"
        # PC 和手机浏览器均实际点击词元/配置标签，修改供应商与同名模型，并检查发送绑定。
        for mobile in [False, True]:
            context = browser.new_context(viewport={"width": 390 if mobile else 900, "height": 844}, is_mobile=mobile, has_touch=mobile)
            target = context.new_page()
            target.on("pageerror", lambda error: failures.append(str(error)))
            target.goto((Path(directory) / "index.html").as_uri())
            field = target.get_by_role("textbox", name="消息输入")
            field.fill("@codex 审核这项任务")
            if mobile:
                field.tap(position={"x": 280, "y": 15})
                assert target.get_by_role("dialog").count() == 0, "点击行尾空白不能误打开 Agent 设置"
                field.tap(position={"x": 23, "y": 15})
            else:
                target.get_by_role("button", name="配置 Codex", exact=True).click()
            dialog = target.get_by_role("dialog")
            dialog.wait_for()
            box = dialog.bounding_box()
            assert box["x"] >= 0 and box["x"] + box["width"] <= (390 if mobile else 900), box
            target.get_by_label("执行方式", exact=True).select_option("delegate")
            target.get_by_label("派发供应商", exact=True).select_option("codex:b")
            target.get_by_label("派发模型", exact=True).select_option("shared")
            target.get_by_label("派发思考强度", exact=True).select_option("high")
            target.get_by_role("button", name="应用到此消息").click()
            assert field.input_value() == "agent:codex/shared 审核这项任务"
            assert target.get_by_role("button", name="配置 Codex", exact=True).inner_text().find("供应商 B") >= 0
            expect(field).to_be_focused()
            # 取消设置不能改变已选供应商。
            target.get_by_role("button", name="配置 Codex", exact=True).click()
            target.get_by_label("派发供应商", exact=True).select_option("codex:a")
            target.get_by_role("button", name="取消", exact=True).click()
            field.press("End")
            field.press("Enter")
            assert target.evaluate("window.sentRequests.at(-1).agentSelections") == [{"agent": "codex", "providerId": "codex:b", "model": "shared", "reasoningEffort": "high"}]
            field.fill("不再派发")
            assert target.get_by_role("button", name="配置 Codex", exact=True).count() == 0
            field.fill("agent:codex/shared 新任务")
            assert "默认供应商" in target.get_by_role("button", name="配置 Codex", exact=True).inner_text()
            context.close()
        assert not failures, failures
        browser.close()
print("PASS: PC/手机浏览器 Agent 点击设置、同名模型供应商绑定、思考强度、取消/删除与发送；Chromium 编号续写/结束、中文组合输入、HTML 纯文本、发送、窄屏折行、滚动与高对比度")
