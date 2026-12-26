"""Synthetic Capacitor integration against generated release UI. No real gateway."""
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
import os
import shutil
from threading import Thread
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

with ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=root/'dist')) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    with sync_playwright() as playwright:
        executable = os.environ.get('CHROME_EXECUTABLE') or shutil.which('chromium')
        browser = playwright.chromium.launch(headless=True, **({'executable_path': executable} if executable else {'channel':'chrome'}))
        for width in [320, 393]:
            page = browser.new_page(viewport={'width': width, 'height': 830}, is_mobile=True, has_touch=True)
            page.set_default_timeout(6000)
            page.add_init_script((root/'tests/existing-chat-fixture.js').read_text()+'\n'+(root/'tests/claude-fixture.js').read_text())
            page.goto(f'http://127.0.0.1:{server.server_port}')
            def button(name):
                return page.get_by_role('button', name=name, exact=True)
            expect(page.get_by_role('button', name='Claude Code', exact=False)).to_be_visible()
            page.evaluate("""() => claudeFixture.setState(claudeFixture.external, {desktopSupported:true,desktop:{
                binding:'b'.repeat(64),controls:'off',status:'idle',requests:[],model:'claude-opus-5-6'}})""")
            def open_external():
                button('全部对话').click()
                drawer = page.get_by_role('complementary', name='全部对话')
                drawer.get_by_role('button', name='Claude', exact=True).click()
                drawer.locator('.dd-thread').filter(has_text='Claude 外部历史').click()
                expect(button('桌面直连')).to_be_visible()
                expect(button('WSL CLI')).to_be_visible()
            def check_attach_image(enabled):
                button('添加与本对话设置').click()
                plus = page.get_by_role('dialog', name='添加与本对话设置')
                add_img = plus.get_by_role('button', name='添加图片', exact=True)
                if enabled:
                    expect(add_img).to_be_enabled()
                else:
                    expect(add_img).to_be_disabled()
                plus.get_by_role('button', name='关闭选择面板').click()
            open_external()
            button('桌面直连').click()
            expect(button('桌面直连')).to_have_attribute('aria-pressed', 'true')
            check_attach_image(True)
            expect(button('模型与推理')).to_have_count(0)
            page.evaluate("claudeFixture.liveDesktop({controlPolicy:'auto'})")
            button('Claude 会话与交接').click()
            expect(page.get_by_text('首次直连发送时自动接入。', exact=False)).to_be_visible()
            expect(page.get_by_text('逐次询问',exact=False)).to_have_count(0)
            expect(button('立即接入')).to_be_visible()
            button('关闭自动接入').click()
            expect(page.get_by_text('本会话已关闭自动接入。',exact=False)).to_be_visible()
            button('关闭选择面板').click()
            assert page.evaluate('claudeFixture.posts.length') == 0
            page.evaluate('claudeFixture.addStep()')
            expect(page.locator('.dd-activity-group, .dd-step').first).to_be_visible()
            if page.locator('.dd-activity-group').count():
                page.locator('.dd-activity-group').last.click()
            assert page.evaluate('claudeFixture.detailReads') == 0
            page.locator('.dd-step').last.click()
            expect(page.locator('.dd-step-detail')).to_have_text('detail-loaded-on-demand')
            assert page.evaluate('claudeFixture.detailReads') == 1
            page.locator('.dd-step').last.click()
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
            if os.environ.get('AGENTRELAY_CLAUDE_EVIDENCE'):
                page.screenshot(path=str(Path(os.environ['AGENTRELAY_CLAUDE_EVIDENCE'])/f'dual-{width}.png'))
            page.locator('.dd-composer textarea').fill('desktop verification')
            button('发送').click()
            page.wait_for_function('() => claudeFixture.posts.length===1')
            assert page.evaluate("claudeFixture.posts[0].desktopBinding === 'b'.repeat(64) && !claudeFixture.posts[0].handoffConfirmed")
            button('Claude 会话与交接').click()
            button('开启审批与停止').click()
            expect(button('关闭审批与停止')).to_be_visible()
            button('关闭选择面板').click()
            page.evaluate('claudeFixture.desktopReply()')
            expect(page.get_by_text('桌面原会话已收到', exact=True)).to_be_visible()
            expect(page.locator('.dd-msg-who').last).to_have_text('CLAUDE CODE')
            expect(page.get_by_text('已直连 Claude Desktop', exact=True)).to_be_visible()
            expect(page.get_by_placeholder('可先写草稿，等当前任务结束后发送')).to_be_enabled()
            # Desktop emits plan and wrap-up cards during a running turn. The phone
            # must display prose outside the activity fold, even without a push.
            def line(key, kind, text):
                return {'id': key, 'kind': kind, 'text': text, 'createdAt': None}
            tools = [line('tool:op'+str(n), 'tool', '工作步骤') for n in range(14)]
            notes = [line('u:text:0','user','查看测试进度'), line('desktop-plan:p','assistant','先查看测试数据。')]
            timeline = notes + tools[:8] + [line('extra:text:0','user','也看一下第二组。')] + tools[8:]
            page.evaluate('items=>claudeFixture.showDesktopTimeline(items)',timeline)
            expect(page.get_by_text('先查看测试数据。',exact=True)).to_be_visible()
            expect(page.get_by_text('也看一下第二组。',exact=True)).to_be_visible()
            expect(page.locator('.dd-activity-group')).to_have_count(2)
            expect(page.locator('.dd-step')).to_have_count(0)
            timeline += [line('desktop-summary:s','assistant','两组检查完成。')]
            page.evaluate('items=>claudeFixture.showDesktopTimeline(items)',timeline)
            expect(page.get_by_text('两组检查完成。',exact=True)).to_be_visible()
            timeline += [line('final:text:0','assistant','完整的测试结论。')]
            page.evaluate('items=>claudeFixture.showDesktopTimeline(items)',timeline)
            expect(page.get_by_text('完整的测试结论。',exact=True)).to_be_visible()
            expect(page.get_by_text('先查看测试数据。',exact=True)).to_have_count(1)
            if os.environ.get('AGENTRELAY_CLAUDE_EVIDENCE'):
                page.screenshot(path=str(Path(os.environ['AGENTRELAY_CLAUDE_EVIDENCE'])/f'route-{width}.png'))
            # An older desktop with no append token allows drafting only.
            composer = page.locator('.dd-composer textarea')
            composer.fill('也检查第二组')
            expect(button('追加指令')).to_have_count(0)
            page.evaluate("claudeFixture.liveDesktop({controls:'off',appendTo:claudeFixture.managed})")
            expect(page.get_by_placeholder('追加指令，当前步骤结束后读取…')).to_be_enabled()
            check_attach_image(True)
            expect(button('停止任务')).to_have_count(0)
            expect(page.locator('.dd-send[aria-label="追加指令"]')).to_be_enabled()
            if os.environ.get('AGENTRELAY_CLAUDE_EVIDENCE'):
                page.screenshot(path=str(Path(os.environ['AGENTRELAY_CLAUDE_EVIDENCE'])/f'append-{width}.png'))
            page.locator('.dd-send').click()
            queued = page.get_by_text('已交给桌面，等待读取', exact=True)
            expect(queued).to_be_visible()
            expect(composer).to_have_value('')
            expect(button('立即发送')).to_have_count(0)
            assert page.evaluate("""() => { const p = claudeFixture.posts[1]; return p.appendTo === claudeFixture.managed &&
              p.desktopBinding === 'b'.repeat(64) && !p.priority && !p.handoffConfirmed && !p.desktopTurn && !p.cliTurn }""")
            page.evaluate('claudeFixture.readAppend()')
            expect(queued).to_have_count(0)
            expect(page.get_by_text('也检查第二组', exact=True)).to_have_count(1)
            page.evaluate("claudeFixture.liveDesktop({controls:'ready',turn:claudeFixture.managed})")
            composer.fill('同时检查第三组')
            expect(page.locator('.dd-run-actions').get_by_role('button',name='停止任务')).to_be_enabled()
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
            page.locator('.dd-run-actions').get_by_role('button',name='追加指令').click()
            expect(queued).to_be_visible()
            page.evaluate("() => {claudeFixture.readAppend(); claudeFixture.liveDesktop({status:'waiting', turn:undefined})}")
            expect(queued).to_have_count(0)
            composer.fill('审批期间只留草稿')
            expect(button('追加指令')).to_have_count(0)
            expect(page.locator('.dd-send:enabled')).to_have_count(0)
            composer.fill('')
            # Desktop questions are bound to the native turn even when the
            # same conversation has a CLI fallback in its catalogue.
            page.evaluate("""() => claudeFixture.liveDesktop({
                status:'waiting',controls:'ready',turn:claudeFixture.managed,requests:[{
                id:'desktop-question',toolName:'AskUserQuestion',toolUseId:'color-tool',input:{},
                createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+200000).toISOString(),
                questions:[{question:'选择一种颜色？',header:'颜色',options:[
                  {label:'琥珀色',description:'第一种颜色'},{label:'青色',description:'第二种颜色'}],multiSelect:false}]
            }]})""")
            expect(button('提交回答')).to_be_disabled()
            expect(page.get_by_text('这个请求需要在电脑上处理。')).to_have_count(0)
            page.get_by_role('radio', name='青色', exact=False).check()
            expect(button('提交回答')).to_be_enabled()
            assert page.evaluate('claudeFixture.answers.length') == 0
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
            button('提交回答').click()
            page.wait_for_function('() => claudeFixture.answers.length===1')
            assert page.evaluate("""() => {const a=claudeFixture.answers[0];return a.requestId==='desktop-question' &&
                a.desktopTurn===claudeFixture.managed && a.desktopBinding==='b'.repeat(64) &&
                a.answers['选择一种颜色？']==='青色' && a.allow===true && !a.cliTurn}""")
            expect(button('提交回答')).to_have_count(0)
            page.evaluate("claudeFixture.liveDesktop({status:'running',requests:[],turn:undefined})")
            button('WSL CLI').click()
            expect(button('WSL CLI')).to_have_attribute('aria-pressed','true')
            expect(page.locator('.dd-msg-who').last).to_have_text('CLAUDE CODE')
            expect(page.locator('.dd-claude-session-summary small')).to_have_text('WSL CLI')
            check_attach_image(False)
            expect(page.locator('.dd-send:enabled')).to_have_count(0)
            page.evaluate("claudeFixture.setState(claudeFixture.external, {desktop:undefined})")
            if page.get_by_role("button",name="取消").count(): button("取消").click()
            page.wait_for_timeout(600)
            if button('关闭选择面板').count(): button('关闭选择面板').click()
            expect(button('模型与推理')).to_be_enabled()
            button('桌面直连').click()
            expect(page.get_by_text('未找到桌面原会话',exact=False)).to_be_visible()
            expect(page.get_by_label('Claude 对话状态')).to_have_text('未接入')
            expect(page.locator('.dd-send:enabled')).to_have_count(0)
            assert page.evaluate('claudeFixture.posts.length') == 3
            print(width,'passed')
            page.close()
        browser.close()
        server.shutdown()

