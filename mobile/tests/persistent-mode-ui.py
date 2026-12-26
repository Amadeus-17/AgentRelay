"""Exercise the actual mobile bundle with synthetic native events. No real model calls."""
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from threading import Thread
import os

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
assets = Path(os.environ.get('AGENTRELAY_TEST_WEB_DIST', root / 'dist'))
fixture = (root / 'tests/existing-chat-fixture.js').read_text(encoding='utf8') + """
const nativeCall = Capacitor.nativePromise;
Capacitor.nativePromise = async (plugin, method, args) => {
  if (method === 'listCodexModels') return {complete:true,nextCursor:null,generation:'QA',fetchedAt:1,data:[
    {model:'gpt-6.3-astra',supportedReasoningEfforts:['low','medium','high','xhigh','max','ultra','persistent']
      .map(reasoningEffort=>({reasoningEffort}))},
    {model:'gpt-6.2-sol',supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'persistent',isLocked:true}]}
  ]};
  return nativeCall(plugin,method,args);
};
fixture.desktop = effort => fixture.serverFrame({type:'event',method:'thread/settings/updated',
  params:{threadId:fixture.id,threadSettings:{model:'gpt-6.3-astra',effort}}});
"""


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def button(page, name):
    return page.get_by_role('button', name=name, exact=True)


def go_home(page):
    button(page, '全部对话').click()
    button(page.get_by_role('complementary', name='全部对话'), '回到工作台').click()


def select_mode(page):
    button(page, '模型与推理').click()
    dialog = page.get_by_role('dialog', name='模型与推理')
    button(dialog, 'GPT-6.3 Astra').click()
    button(dialog, '高').click()
    toggle = button(dialog, '持续模式')
    toggle.click()
    expect(toggle).to_have_attribute('aria-pressed', 'true')
    assert dialog.evaluate('node => node.scrollWidth <= node.clientWidth + 1')
    toggle.click()
    expect(button(dialog, '高')).to_have_attribute('aria-pressed', 'true')
    toggle.click()
    button(dialog, 'GPT-6.2 Sol').click()
    expect(toggle).to_have_count(0)
    button(dialog, 'GPT-6.3 Astra').click()
    toggle.click()
    button(dialog, '完成').click()
    pill = button(page, '模型与推理')
    expect(pill).to_contain_text('持续模式')
    expect(pill).to_have_attribute('data-persistent', 'true')
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')


def open_chat(page):
    page.get_by_role('button',name='项目评审记录').first.click()
    expect(page.get_by_text('上一轮的结论', exact=True)).to_be_visible()


def test_mode(page, new=False, offline=False):
    if new:
        button(page, '新对话').click()
        button(page.get_by_role('dialog', name='新建对话'), 'Codex').click()
    else:
        open_chat(page)
    select_mode(page)
    if offline:
        page.evaluate("fixture.connect('offline')")
    editor = page.locator('.dd-composer textarea')
    editor.fill('synthetic task')
    button(page, '发送').click()
    if offline:
        expect(page.locator('.dd-outbox-bubble')).to_be_visible()
        assert not page.evaluate("fixture.calls.some(m => m.method==='turn/start')")
        page.evaluate("fixture.connect('connected')")
    page.wait_for_function("() => fixture.calls.some(m => m.method==='turn/start')")
    turns = page.evaluate("fixture.calls.filter(m => m.method==='turn/start')")
    assert len(turns) == 1 and turns[0]['params']['effort'] == 'persistent'
    assert turns[0]['params']['model'] == 'gpt-6.3-astra'
    if new:
        go_home(page)
        button(page, '新对话').click()
        button(page.get_by_role('dialog', name='新建对话'), 'Codex').click()
        expect(button(page, '模型与推理')).not_to_contain_text('持续模式')
        expect(button(page, '模型与推理')).not_to_have_attribute('data-persistent', 'true')
        return
    expect(page.get_by_text('持续模式运行中', exact=False)).to_be_visible()
    button(page, '模型与推理').click()
    dialog = page.get_by_role('dialog', name='模型与推理')
    button(dialog, '高').click()
    button(dialog, '完成').click()
    editor.fill('follow-up')
    expect(button(page, '排队')).to_have_count(0)
    expect(page.locator('.dd-send')).to_have_attribute('aria-label', '补充指令')
    if offline:
        page.evaluate("fixture.connect('offline')")
        page.locator('.dd-send').click()
        expect(page.locator('.dd-outbox-bubble')).to_be_visible()
        page.evaluate("fixture.turn='different-turn'; fixture.connect('connected')")
        expect(page.locator('.dd-outbox-bubble')).to_contain_text('原持续任务已结束')
        assert not page.evaluate("fixture.calls.some(m => ['turn/steer','thread/queue/add'].includes(m.method))")
        assert page.evaluate("fixture.calls.filter(m=>m.method==='turn/start').length") == 1
        return
    page.locator('.dd-send').click()
    page.wait_for_function("() => fixture.calls.some(m=>m.method==='turn/steer')")
    followup = page.evaluate("fixture.calls.find(m=>m.method==='turn/steer').params")
    assert followup['expectedTurnId'] == 'turn-a' and 'effort' not in followup and 'model' not in followup
    assert not page.evaluate("fixture.calls.some(m=>m.method==='thread/queue/add')")


def desktop_update(page):
    open_chat(page)
    pill = button(page, '模型与推理')
    page.evaluate("fixture.desktop('persistent')")
    expect(pill).to_contain_text('持续模式')
    expect(pill).to_have_attribute('data-persistent', 'true')
    page.evaluate("fixture.desktop('high')")
    expect(pill).to_contain_text('高')
    expect(pill).not_to_have_attribute('data-persistent', 'true')


with ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=assets)) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome', headless=True)
        for case in ('existing', 'new', 'offline', 'desktop'):
            page = browser.new_page(viewport={'width':320 if case=='new' else 393,'height':750},
                                    is_mobile=True,has_touch=True)
            page.set_default_timeout(6000)
            page.add_init_script(fixture)
            page.goto('http://127.0.0.1:'+str(server.server_port))
            try:
                if case == 'desktop':
                    desktop_update(page)
                else:
                    test_mode(page, case=='new', case=='offline')
                print('PASS', case)
            except Exception:
                print(page.locator('body').aria_snapshot()[-1600:])
                raise
            finally:
                page.close()
        browser.close()
    server.shutdown()
