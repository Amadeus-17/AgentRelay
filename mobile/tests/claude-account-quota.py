"""Verify the shipped web view against synthetic Desktop and CLI quota snapshots."""
import os
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
evidence = os.environ.get('AGENTRELAY_CLAUDE_EVIDENCE')
fixture = (root/'tests/existing-chat-fixture.js').read_text(encoding='utf-8') + '\n' + (root/'tests/claude-fixture.js').read_text(encoding='utf-8')
fixture += """
;(() => {
  const cap = Capacitor, original = cap.nativePromise;
  const now = Date.now();
  window.planQuota = {source:'desktop',windows:[
    {window:'five_hour',usedPercent:32,observedAt:now-900000},
    {window:'seven_day',usedPercent:87,observedAt:now-900000}]};
  cap.nativePromise=async(plugin,method,params)=>{
    const value=await original(plugin,method,params);
    if(method!=='getClaudeStatus')return value;
    const {quota, ...rest}=value;
    return window.planQuota ? {...rest,quota:window.planQuota} : rest;
  };
  window.changePlan = next => {
    window.planQuota=next;
    document.dispatchEvent(new Event('visibilitychange'));
  };
})()
"""

class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

with ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=root/'dist')) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    with sync_playwright() as engine:
        browser=engine.chromium.launch(channel='chrome', headless=True)
        for width in (320,393):
            page=browser.new_page(viewport={'width':width,'height':830},is_mobile=True,has_touch=True)
            page.set_default_timeout(5500)
            errors=[]
            page.on('pageerror',lambda e: errors.append(str(e)))
            page.add_init_script(fixture)
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            button=lambda label:page.get_by_role('button',name=label,exact=True)
            card=page.locator('.dd-agent[data-provider=claude]')
            expect(card.locator('.dd-compact-quota-window b')).to_have_text(['68','13'])
            expect(card.get_by_text('桌面采样',exact=False)).to_be_visible()
            expect(card.locator('.dd-quota-reset')).to_have_count(0)
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            if evidence: card.screenshot(path=str(Path(evidence)/f'quota-card-{width}.png'))
            page.evaluate("""() => claudeFixture.setState(claudeFixture.external,{desktopSupported:true,desktop:{
              binding:'b'.repeat(64),controls:'off',controlPolicy:'auto',status:'idle',requests:[]}})""")
            button('全部对话').click()
            drawer=page.get_by_role('complementary', name='全部对话')
            drawer.get_by_role('button',name='Claude',exact=True).click()
            drawer.locator('.dd-thread').filter(has_text='Claude 外部历史').click()
            def open_plus():
                button('添加与本对话设置').click()
                dlg = page.get_by_role('dialog', name='添加与本对话设置')
                expect(dlg).to_be_visible()
                return dlg
            for i, route in enumerate(('桌面直连','WSL CLI','桌面直连')):
                button(route).click()
                expect(button(route)).to_have_attribute('aria-pressed','true')
                plus = open_plus()
                ring = plus.locator('.dd-usage-button[data-kind=quota]')
                expect(ring.locator('.dd-usage-ring')).to_have_text('68')
                if i < 2:
                    plus.get_by_role('button', name='关闭选择面板').click()
                else:
                    ring.click()
            sheet=page.get_by_role('dialog',name='Claude 额度和用量')
            expect(sheet.locator('.dd-quota-row b')).to_have_text(['68%','13%'])
            expect(sheet.get_by_text('桌面采样',exact=False)).to_be_visible()
            assert not any(w in sheet.inner_text() for w in ['NaN','重置','CLI 上报'])
            if evidence: page.screenshot(path=str(Path(evidence)/f'quota-panel-{width}.png'))
            page.evaluate("""() => changePlan({source:'desktop',windows:[
              {window:'five_hour',usedPercent:9,observedAt:Date.now()-7200000}]})""")
            expect(sheet.locator('.dd-quota-row b')).to_have_text(['91%','—'])
            expect(sheet.get_by_text('缓存 · 桌面采样',exact=False)).to_be_visible()
            page.evaluate('() => changePlan(null)')
            expect(sheet.get_by_text('暂无可用的订阅额度数据')).to_be_visible()
            sheet.get_by_role('button', name='关闭选择面板').click()
            plus = open_plus()
            expect(plus.locator('.dd-usage-button[data-kind=quota]')).to_have_count(0)
            plus.get_by_role('button', name='关闭选择面板').click()
            page.evaluate("""() => changePlan({windows:[
              {window:'five_hour',usedPercent:27,observedAt:Date.now()-100000,resetsAt:Math.floor(Date.now()/1000)-1},
              {window:'seven_day',usedPercent:25,observedAt:Date.now(),resetsAt:Math.floor(Date.now()/1000)+10000}]})""")
            plus = open_plus()
            ring = plus.locator('.dd-usage-button[data-kind=quota]')
            expect(ring.locator('.dd-usage-ring')).to_have_text('75')
            expect(ring.locator('small')).to_have_text('周额度')
            ring.click()
            expect(sheet.locator('.dd-quota-row b')).to_have_text(['—','75%'])
            expect(sheet.get_by_text('CLI 上报',exact=False)).to_be_visible()
            assert page.evaluate('claudeFixture.posts.length')==0 and not errors
            print(width,'PASS quota sources, TTL, no sticky fallback, no message sent')
            page.close()
        browser.close()
    server.shutdown()
