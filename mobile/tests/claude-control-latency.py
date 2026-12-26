"""Hold back history after a control receipt. No actual tool decisions are sent."""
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

with ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=os.environ.get('CLAUDE_TEST_DIST', root/'dist'))) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    with sync_playwright() as playwright:
        executable = os.environ.get('CHROME_EXECUTABLE') or shutil.which('chromium')
        browser = playwright.chromium.launch(headless=True, **({'executable_path': executable} if executable else {'channel':'chrome'}))
        for scenario in ('approve','reject','stop','recovered','expired'):
            page = browser.new_page(viewport={'width': 393, 'height': 830}, is_mobile=True, has_touch=True)
            page.set_default_timeout(6000)
            page.add_init_script((root/'tests/existing-chat-fixture.js').read_text()+'\n'+(root/'tests/claude-fixture.js').read_text())
            page.goto(f'http://127.0.0.1:{server.server_port}')
            def button(name):
                return page.get_by_role('button', name=name, exact=True)
            expect(page.get_by_role('button', name='Claude Code', exact=False)).to_be_visible()
            button('全部对话').click()
            drawer = page.get_by_role('complementary', name='全部对话')
            drawer.get_by_role('button', name='Claude', exact=True).click()
            drawer.locator('.dd-thread').filter(has_text='Claude 托管会话').click()
            expect(page.get_by_text('已有 Claude 回答',exact=True)).to_be_visible()
            page.evaluate("""scenario => {
              const native=Capacitor.nativePromise;
              const previous='40000000-0000-4000-8000-000000000001';
              const later='40000000-0000-4000-8000-000000000002';
              const source=claudeFixture;
              const turn = id => source.setState(source.managed,{cliTurn:id,requiresHandoff:false,
                status:'running',canStop:true,canSend:false});
              window.hold=false;
              window.writes=[];
              window.pendingReads=[];
              window.refresh = () => { window.hold=false; window.pendingReads.splice(0).forEach(r=>r()) };
              window.nextTurn = () => { turn(later); source.ask() };
              window.Capacitor.nativePromise=async(plugin,method,params)=>{
                if (method==='readClaudeMessages') {
                  if(window.hold)await new Promise(resolve=>window.pendingReads.push(resolve));
                  return JSON.parse(JSON.stringify(await native(plugin,method,params)));
                }
                if(['respondClaudeRequest','stopClaudeConversation'].includes(method)){
                  window.writes.push({op:params.opId,id:params.requestId,allow:params.allow,turn:params.cliTurn});
                  window.hold=true;
                  if(scenario==='expired') source.emit(source.managed);
                  if(scenario==='expired')return {provider:'claude',kind:'respond',opId:params.opId,
                    conversationId:params.conversationId,status:'failed',error:{code:'request_expired',message:'请求已过期'}};
                  if(scenario==='recovered') source.loseNext=true;
                }
                return native(plugin,method,params);
              };
              turn(previous);
              if(scenario!=='stop')source.ask();
            }""",scenario)
            control=button({'stop':'停止任务','reject':'拒绝'}.get(scenario,'允许本次')).first
            expect(control).to_be_enabled()
            control.click()
            page.wait_for_function('() => window.writes.length===1 && window.pendingReads.length>0')
            page.wait_for_timeout(1250)
            duplicate=control.is_visible() and control.is_enabled()
            if duplicate:
                control.click(timeout=1600)
            events=page.evaluate('window.writes')
            print(scenario, 'reappeared',duplicate, 'requests',len(events),flush=True)
            page.evaluate('window.refresh()')
            assert not duplicate and len(events)==1, 'stale control still active'
            assert events[0]['turn']=='40000000-0000-4000-8000-000000000001'
            if scenario!='expired':
                page.evaluate('window.nextTurn()')
                # The fixture deliberately reuses the approval ID on a fresh turn.
                expect(button('允许本次')).to_be_enabled()
            page.close()
        browser.close()
        server.shutdown()
