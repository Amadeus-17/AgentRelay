"""Exercise Android speed selection with synthetic catalog and desktop acknowledgments."""
from pathlib import Path
import argparse
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from threading import Thread
from playwright.sync_api import sync_playwright, expect

class Files(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

def test(browser, url, tests, evidence):
    base = (tests / 'existing-chat-fixture.js').read_text('utf8')
    fixture = base + """
      const original = Capacitor.nativePromise;
      Capacitor.nativePromise = async (plugin, method, params) => {
        if (method === 'listCodexModels') return { complete:true,nextCursor:null,generation:'test',fetchedAt:Date.now(),
          turnSpeedControl: true, data:[
            {model:'gpt-6.3-astra',serviceTiers:[{id:'priority',name:'Fast'}],supportedReasoningEfforts:[{reasoningEffort:'high'}]},
            {model:'plain',serviceTiers:[],supportedReasoningEfforts:[{reasoningEffort:'high'}]}]};
        if (method === 'readCodexModelDefaults') return {defaults:{model:'gpt-6.3-astra',reasoningEffort:'high',serviceTier:'priority'}};
        return original(plugin,method,params);
      }
    """
    for target, setting, wanted in [('chat','跟随桌面',None),('chat','快速','priority'),
                                    ('new','标准','default'),('offline','快速','priority')]:
        page = browser.new_page(viewport={'width': 360, 'height': 780},is_mobile=True,has_touch=True)
        page.set_default_timeout(6000)
        errors = []
        page.on('pageerror', lambda e:errors.append(str(e)))
        page.add_init_script(fixture)
        page.goto(url)
        page.get_by_role('button',name='项目评审记录').first.click()
        expect(page.get_by_text('上一轮的结论',exact=True)).to_be_visible()
        if target=='new':
            page.get_by_role('button',name='新对话',exact=True).click()
            expect(page.get_by_role('heading',name='新对话')).to_be_visible()
        pill=page.get_by_role('button',name='模型与推理',exact=True)
        pill.click()
        sheet=page.get_by_role('dialog',name='模型与推理')
        speed=sheet.get_by_role('region',name='响应速度')
        fast=speed.get_by_role('button',name='快速')
        expect(fast).to_be_enabled()
        expect(speed).to_contain_text('桌面默认 · 快速')
        sheet.get_by_role('button',name='plain',exact=True).click()
        expect(fast).to_be_disabled()
        sheet.get_by_role('button',name='GPT-6.3 Astra').first.click()
        expect(fast).to_be_enabled()
        select=speed.get_by_role('button',name=setting,exact=True)
        select.click()
        expect(select).to_have_attribute('aria-pressed','true')
        if target=='chat' and wanted and evidence:
            page.screenshot(path=str(evidence/'speed.png'),animations='disabled')
        sheet.get_by_role('button',name='完成').click()
        if setting=='快速':
            expect(page.locator('.dd-speed-mark')).to_be_visible()
        if target=='offline':
            page.evaluate("fixture.connect('offline')")
        draft=page.locator('.dd-composer textarea')
        draft.fill('测试速度')
        page.locator('.dd-send').click()
        if target=='offline':
            expect(page.locator('.dd-outbox-bubble')).to_be_visible()
            page.evaluate("fixture.connect('connected')")
        page.wait_for_function("() => fixture.calls.some(c=>c.method==='turn/start')")
        calls=page.evaluate("fixture.calls.filter(c=>c.method==='turn/start').map(c=>c.params)")
        assert len(calls)==1 and calls[0].get('serviceTierForTurn')==wanted and 'serviceTier' not in calls[0],calls
        assert not errors,errors
        page.close()
        print('PASS',target,setting,wanted,flush=True)

if __name__=='__main__':
    tests=Path(__file__).resolve().parent
    parser=argparse.ArgumentParser()
    parser.add_argument('--dist',type=Path,default=tests.parent/'dist')
    parser.add_argument('--evidence',type=Path)
    args=parser.parse_args()
    with ThreadingHTTPServer(('127.0.0.1',0),partial(Files,directory=args.dist)) as srv, sync_playwright() as pw:
        Thread(target=srv.serve_forever,daemon=True).start()
        try:
            browser=pw.chromium.launch(channel='chrome',headless=True,args=['--no-proxy-server'])
            test(browser,f'http://127.0.0.1:{srv.server_port}',tests,args.evidence)
            browser.close()
        finally:
            srv.shutdown()
