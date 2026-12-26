"""Synthetic Android/Capacitor UI integration against the built release assets."""
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
import os
import shutil
from threading import Thread
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
evidence = os.environ.get('AGENTRELAY_CLAUDE_EVIDENCE')
class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args): pass

def open_claude(page, title):
    page.get_by_role('button', name='全部对话', exact=True).click()
    drawer = page.get_by_role('complementary', name='全部对话')
    drawer.get_by_role('button', name='Claude', exact=True).click()
    drawer.locator('.dd-thread').filter(has_text=title).click()

def go_home(page):
    page.get_by_role('button', name='全部对话', exact=True).click()
    page.get_by_role('complementary', name='全部对话').get_by_role('button', name='回到工作台', exact=True).click()

def open_plus_sheet(page):
    page.get_by_role('button', name='添加与本对话设置', exact=True).click()
    sheet = page.get_by_role('dialog', name='添加与本对话设置')
    expect(sheet).to_be_visible()
    return sheet

with ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=root/'dist')) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    with sync_playwright() as playwright:
        executable = os.environ.get('CHROME_EXECUTABLE') or shutil.which('chromium')
        browser = playwright.chromium.launch(headless=True, **({'executable_path': executable} if executable else {'channel':'chrome'}))
        page = browser.new_page(viewport={'width':393,'height':852},is_mobile=True,has_touch=True)
        errors=[]
        page.on('pageerror',lambda error: errors.append(str(error)))
        page.add_init_script((root/'tests/existing-chat-fixture.js').read_text()+'\n'+(root/'tests/claude-fixture.js').read_text())
        page.goto(f'http://127.0.0.1:{server.server_port}')
        try:
            expect(page.get_by_role('button',name='Claude Code',exact=False)).to_be_visible()
            open_claude(page,'Claude 托管会话')
            expect(page.get_by_text('已有 Claude 回答',exact=True)).to_be_visible()
            # A short switch verifies write readiness but keeps the confirmed read connection.
            composer = page.locator('.dd-composer textarea')
            send = page.get_by_role('button',name='发送',exact=True)
            composer.fill('切后台前的草稿')
            expect(send).to_be_enabled()
            page.evaluate("""() => {
              const original = Capacitor.nativePromise;
              Capacitor.nativePromise = async (plugin, method, params) => {
                const result = await original(plugin, method, params);
                if (method !== 'resumeConnection') return result;
                return new Promise(resolve => { fixture.confirmClaudeResume = () => resolve(result); });
              };
              fixture.nativeEvent('pause', {});
            }""")
            expect(send).to_have_count(0)
            page.evaluate("fixture.nativeEvent('resume',{})")
            page.wait_for_function('() => typeof fixture.confirmClaudeResume === "function"')
            page.evaluate("""() => {
              fixture.claudeReadsDuringResume = claudeFixture.reads.filter(call => call.method === 'readClaudeMessages').length;
              claudeFixture.emit(claudeFixture.managed);
            }""")
            page.wait_for_function("() => claudeFixture.reads.filter(call => call.method === 'readClaudeMessages').length > fixture.claudeReadsDuringResume", timeout=3000)
            expect(page.get_by_text('已有 Claude 回答',exact=True)).to_be_visible()
            expect(send).to_have_count(0)
            assert page.evaluate('claudeFixture.posts.length') == 0
            page.evaluate('fixture.confirmClaudeResume()')
            expect(send).to_be_enabled()
            composer.fill('')
            print('PASS Claude resume: history remains available and writes wait for transport verification')
            # All local Claude previews use the conversation-scoped route; HTML stays literal.
            page.get_by_role('button',name='示例代码',exact=True).click()
            expect(page.get_by_role('dialog',name='文件预览').locator('pre')).to_have_text('export const greeting = "hello";')
            page.get_by_role('button',name='关闭文件预览',exact=True).click()
            page.get_by_role('button',name='页面源码',exact=True).click()
            expect(page.get_by_role('dialog',name='文件预览').locator('pre')).to_have_text('<script>window.__claudePreviewExecuted=true</script>')
            assert page.evaluate('window.__claudePreviewExecuted') is None
            page.get_by_role('button',name='关闭文件预览',exact=True).click()
            expect(page.get_by_text('PDF 文档（在电脑查看）',exact=True)).to_be_visible()
            page.wait_for_function('claudeFixture.files.some(x=>x.path.endsWith("result.png"))')
            assert page.evaluate('claudeFixture.files.every(x=>x.conversationId===claudeFixture.managed)')
            assert page.evaluate('claudeFixture.legacyFiles.length')==0
            page.get_by_role('button',name='Claude 会话与交接').click()
            permissions = page.get_by_role('dialog', name='Claude 会话与交接')
            permissions.get_by_text('工具权限',exact=True).click()
            expect(permissions.get_by_role('button',name='逐项确认',exact=False)).to_have_attribute('aria-pressed','true')
            page.get_by_role('button',name='关闭选择面板').click()
            status = page.get_by_role('status', name='Claude 对话状态')
            expect(status).to_have_text('空闲')
            page.evaluate('claudeFixture.reply(false)')
            expect(status).to_have_text('运行中')
            expect(page.locator('.dd-msg-agent[data-streaming=true]')).to_have_count(1)
            page.evaluate('claudeFixture.reply(true)')
            expect(status).to_have_text('空闲')
            expect(page.get_by_text('这条回复已结束。', exact=True)).to_have_count(1)
            expect(page.locator('.dd-msg-agent[data-streaming=true]')).to_have_count(0)
            expect(page.get_by_role('button',name='模型与推理',exact=True)).to_have_text('Opus 4.7 · 默认')
            expect(page.locator('.dd-composer').get_by_role('button',name='工具权限')).to_have_count(0)
            page.set_viewport_size({'width':360,'height':800})
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
            plus = open_plus_sheet(page)
            context=plus.locator('.dd-usage-button[data-kind=context]')
            quota=plus.locator('.dd-usage-button[data-kind=quota]')
            expect(context.locator('.dd-usage-ring')).to_have_text('16')
            expect(quota.locator('.dd-usage-ring')).to_have_text('75')
            assert context.bounding_box()['x'] < quota.bounding_box()['x']
            assert abs(context.bounding_box()['y'] - quota.bounding_box()['y']) <= 1
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
            if evidence:
                page.screenshot(path=str(Path(evidence)/'claude-360px-completed.png'),animations='disabled')
            context.click()
            usage_dialog = page.get_by_role('dialog', name='Claude 额度和用量')
            expect(usage_dialog.get_by_text('32,000', exact=True)).to_be_visible()
            page.evaluate("window.dispatchEvent(new CustomEvent('dd-back',{detail:{handled:false}}))")
            expect(usage_dialog).not_to_be_visible()
            open_plus_sheet(page).locator('.dd-usage-button[data-kind=quota]').click()
            expect(usage_dialog.get_by_text('5 小时', exact=True)).to_be_visible()
            page.evaluate("window.dispatchEvent(new CustomEvent('dd-back',{detail:{handled:false}}))")
            page.set_viewport_size({'width':393,'height':852})
            page.evaluate('claudeFixture.appendLongHistory()')
            page.wait_for_function("()=>document.querySelector('.dd-chat-scroll').scrollHeight > 1500")
            scroller = page.locator('.dd-chat-scroll')
            scroller.evaluate("e=>{e.scrollTop=180; e.dispatchEvent(new Event('scroll'))}")
            jump=page.get_by_role('button',name='回到最新',exact=True)
            expect(jump).to_be_visible()
            jump.click()
            expect(page.get_by_text('模拟历史回复 28',exact=True)).to_be_visible()
            expect(jump).not_to_be_visible()
            # Single-use tool approval preserves visible, literal input.
            page.evaluate('claudeFixture.ask()')
            approval=page.get_by_role('region',name='Claude 请求权限')
            expect(page.get_by_text('git status --short',exact=False)).to_be_visible()
            expect(status).to_have_text('等你处理')
            page.get_by_role('button',name='允许本次',exact=True).click()
            page.wait_for_function('claudeFixture.answers.length===1')
            assert page.evaluate('claudeFixture.answers[0].allow') is True
            assert page.evaluate('claudeFixture.answers[0].requestId')=='permission-1'
            # Questions start unanswered, and multiple answers retain their identities.
            page.evaluate('claudeFixture.ask(true)')
            expect(page.get_by_role('button',name='提交回答',exact=True)).to_be_disabled()
            page.get_by_label('单元测试',exact=False).check()
            page.get_by_label('集成测试',exact=True).check()
            page.get_by_role('button',name='提交回答',exact=True).click()
            page.wait_for_function('claudeFixture.answers.length===2')
            assert page.evaluate('claudeFixture.answers[1].answers')=={'使用哪个测试？':['单元测试','集成测试']}
            # Managed stop goes only to Claude, not the desktop bridge.
            page.get_by_role('button',name='停止任务',exact=True).first.click()
            expect(page.locator('.dd-composer textarea')).to_be_enabled()
            open_claude(page,'Claude 外部历史')
            draft=page.locator('.dd-composer textarea')
            handoff = page.get_by_role('dialog',name='从手机接续会话')
            expect(handoff).to_be_visible()
            if evidence:
                page.screenshot(path=str(Path(evidence)/'claude-handoff.png'),animations='disabled')
            handoff.get_by_role('button',name='稍后').click()
            expect(draft).to_be_enabled()
            plus = open_plus_sheet(page)
            expect(plus.locator('.dd-usage-button[data-kind=context] .dd-usage-ring')).to_have_text('—')
            plus.get_by_role('button', name='关闭选择面板').click()
            draft.fill('交接前仅保存草稿')
            expect(page.get_by_role('button',name='发送',exact=True)).to_have_count(0)
            assert page.evaluate('claudeFixture.posts.length')==0
            proceed = page.get_by_role('button',name='确认接续',exact=True)
            proceed.click()
            page.evaluate('claudeFixture.setState(claudeFixture.external,{title:"Claude 外部历史"})')
            expect(handoff).not_to_be_visible()
            assert page.evaluate('claudeFixture.posts.length')==0
            proceed.click()
            handoff.get_by_role('button',name='我已关闭，允许接续').click()
            assert page.evaluate('claudeFixture.posts.length')==0
            # Consent is for the displayed Desktop snapshot; a new external write invalidates it.
            page.evaluate('claudeFixture.setState(claudeFixture.external,{title:"Claude 外部历史"})')
            expect(proceed).to_be_enabled()
            expect(handoff).not_to_be_visible()
            expect(page.get_by_role('button',name='发送',exact=True)).to_have_count(0)
            proceed.click()
            handoff.get_by_role('button',name='我已关闭，允许接续').click()
            page.evaluate('fixture.connect("offline")')
            expect(page.get_by_role('button',name='发送',exact=True)).to_have_count(0)
            page.evaluate('fixture.connect("connected")')
            expect(proceed).to_be_enabled()
            proceed.click()
            handoff.get_by_role('button',name='我已关闭，允许接续').click()
            expect(draft).to_be_enabled()
            draft.fill('继续这条本机历史')
            page.get_by_role('button',name='发送',exact=True).click()
            page.wait_for_function('claudeFixture.posts.length===1')
            assert page.evaluate('claudeFixture.posts[0].handoffConfirmed') is True
            assert page.evaluate('claudeFixture.posts[0].permissionMode')=='default'
            # Lost acknowledgements retain the draft and only query receipts; no automatic send replay.
            open_claude(page,'Claude 托管会话')
            draft.fill('不确定发送保留草稿')
            page.get_by_role('button',name='模型与推理',exact=True).click()
            effort_dialog=page.get_by_role('dialog',name='模型与推理')
            effort_dialog.get_by_role('button',name='高',exact=True).click()
            effort_dialog.get_by_role('button',name='完成',exact=True).click()
            expect(page.get_by_role('button',name='模型与推理',exact=True)).to_have_text('Opus 4.7 · 高')
            page.evaluate('claudeFixture.loseNext=true;claudeFixture.unknown=true')
            page.get_by_role('button',name='发送',exact=True).click()
            expect(page.get_by_role('button',name='我已在电脑上核对')).to_be_visible()
            expect(draft).to_have_value('不确定发送保留草稿')
            page.wait_for_timeout(4000)
            assert page.evaluate('claudeFixture.posts.length')==2
            assert page.evaluate('claudeFixture.posts[1].effort')=='high'
            page.evaluate('claudeFixture.resolve()')
            expect(draft).to_have_value('',timeout=6000)
            assert page.evaluate('claudeFixture.posts.length')==2
            # The latest Codex/AG offline outbox must never accept a Claude action.
            page.evaluate('claudeFixture.setState(claudeFixture.managed,{status:"idle",canSend:true,canStop:false})')
            page.evaluate('fixture.connect("offline")')
            draft.fill('Claude 离线草稿应保留')
            expect(page.get_by_role('button',name='发送',exact=True)).to_have_count(0)
            page.wait_for_timeout(1800)
            assert page.evaluate('JSON.parse(localStorage.getItem("agentrelay:outbox:v1")||"[]").length')==0
            assert page.evaluate('claudeFixture.posts.length')==2
            page.evaluate('fixture.connect("connected")')
            expect(draft).to_have_value('Claude 离线草稿应保留')
            expect(page.get_by_role('button',name='发送',exact=True)).to_be_enabled()
            page.wait_for_timeout(1800)
            assert page.evaluate('claudeFixture.posts.length')==2
            # Releasing a WSL session is a separate action, preserves its original ID and draft,
            # and never writes shell diagnostics or replays an uncertain release.
            page.get_by_role('button',name='Claude 会话与交接',exact=True).click()
            session = page.get_by_role('dialog',name='Claude 会话与交接')
            expect(session.get_by_text('WSL · Ubuntu-24.04 · developer',exact=True)).to_be_visible()
            expect(session.get_by_label('Claude Session ID')).to_have_value(page.evaluate('claudeFixture.managed'))
            expect(session.get_by_text('/home/developer/项目/Example',exact=True)).to_be_visible()
            session.get_by_role('button',name='复制会话 ID',exact=True).click()
            page.evaluate('claudeFixture.loseNext=true;claudeFixture.unknown=true')
            session.get_by_role('button',name='交还桌面版',exact=True).click()
            page.wait_for_function('claudeFixture.releases.length===1')
            expect(session.get_by_role('button',name='正在确认交还结果…',exact=True)).to_be_disabled()
            expect(draft).to_have_value('Claude 离线草稿应保留')
            assert page.evaluate('Object.keys(claudeFixture.releases[0]).sort()')==['conversationId','gateway','opId','runtimeKey']
            assert page.evaluate('claudeFixture.releases[0].runtimeKey===claudeFixture.runtime.key')
            assert page.evaluate('claudeFixture.releases[0].conversationId===claudeFixture.managed')
            page.wait_for_timeout(4000)
            assert page.evaluate('claudeFixture.releases.length')==1
            assert page.evaluate('claudeFixture.posts.length')==2
            page.evaluate('claudeFixture.resolve()')
            expect(session.get_by_text('已交还，现在可在桌面版重开原会话。',exact=True)).to_be_visible(timeout=6000)
            session.get_by_role('button',name='关闭选择面板',exact=True).click()
            expect(handoff).not_to_be_visible()
            expect(proceed).to_be_enabled()
            expect(draft).to_have_value('Claude 离线草稿应保留')
            assert page.evaluate('claudeFixture.releases.length')==1
            assert page.evaluate('claudeFixture.posts.length')==2
            # New Claude route includes selected project and default permissions, without an early write.
            go_home(page)
            page.get_by_role('button',name='新对话',exact=True).click()
            page.get_by_role('dialog',name='新建对话').get_by_role('button',name='Claude Code CLI',exact=False).click()
            page.get_by_role('button',name='选择 Claude 项目').click()
            page.get_by_role('dialog',name='选择 Claude 项目').get_by_role('button',name='Claude 示例项目',exact=False).click()
            page.get_by_role('button',name='模型与推理',exact=True).click()
            expect(effort_dialog.get_by_text('6 项 · 滑动查看',exact=True)).to_be_visible()
            expect(effort_dialog.get_by_role('region',name='模型').get_by_role('button',name='跟随桌面',exact=False)).to_have_attribute('aria-pressed','true')
            expect(effort_dialog.get_by_text('Opus 5.6',exact=True)).to_be_visible()
            expect(effort_dialog.get_by_text('Opus 5.5',exact=True)).to_be_visible()
            effort_dialog.get_by_text('Opus 5.5',exact=True).click()
            if evidence:
                page.screenshot(path=Path(evidence)/'claude-models.png',animations='disabled')
            effort_dialog.get_by_text('Opus 4.7',exact=True).click()
            effort_dialog.get_by_role('button',name='中',exact=True).click()
            effort_dialog.get_by_role('button',name='完成',exact=True).click()
            draft.fill('新建 Claude 测试')
            assert page.evaluate('claudeFixture.creates.length')==0
            page.get_by_role('button',name='发送',exact=True).click()
            page.wait_for_function('claudeFixture.creates.length===1')
            assert page.evaluate('claudeFixture.creates[0].projectId')=='project-example'
            assert page.evaluate('claudeFixture.creates[0].model')=='claude-opus-4-7'
            assert page.evaluate('claudeFixture.creates[0].effort')=='medium'
            assert page.evaluate('claudeFixture.creates[0].permissionMode')=='default'
            assert page.evaluate('claudeFixture.creates[0].runtimeKey===claudeFixture.runtime.key')
            expect(page.get_by_role('heading',name='Claude 新建会话',exact=False)).to_be_visible()
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
            assert not errors, errors
        except Exception:
            print(page.locator('body').aria_snapshot())
            print('PAGE_ERRORS',errors)
            raise
        scoped = browser.new_page(viewport={'width':393,'height':852},is_mobile=True,has_touch=True)
        base = (root/'tests/existing-chat-fixture.js').read_text(encoding='utf8')
        claude = (root/'tests/claude-fixture.js').read_text(encoding='utf8')
        scoped.add_init_script(base+'\n'+claude+"""
          if (sessionStorage.getItem('other')) Object.assign(claudeFixture.runtime,
            {key:'other-runtime',user:'other',label:'WSL · Ubuntu · other'});
        """)
        scoped.goto('http://127.0.0.1:'+str(server.server_port))
        for user, expected in [('first',''),('other',''),('first','first draft')]:
            open_claude(scoped,'Claude 托管会话')
            expect(scoped.get_by_text('已有 Claude 回答',exact=True)).to_be_visible()
            editor = scoped.locator('.dd-composer textarea')
            expect(editor).to_have_value(expected)
            if not expected:
                editor.fill(user+' draft')
                scoped.evaluate("sessionStorage.getItem('other') ? sessionStorage.removeItem('other') : sessionStorage.setItem('other','1')")
                scoped.reload()
        assert scoped.evaluate('claudeFixture.posts.length') == 0
        print('PASS two Claude users with the same session ID keep separate drafts after switching back')
        browser.close()
    server.shutdown()
print('PASS Claude UI: live and idle status, duplicate reply and cursor cleanup, compact quota and model, explicit handoff without replay, scoped previews, permission cards, stop, and new-project creation.')
