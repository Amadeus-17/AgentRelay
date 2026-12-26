"""Test the Android web bundle with a delayed desktop. No real account or gateway."""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from functools import partial
from threading import Thread
from playwright.sync_api import sync_playwright, expect
import os

here = Path(__file__).resolve().parent
output = Path(os.environ.get('ECHOQA', here.parent / 'dist'))
class Files(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

def open_chat(page, url, active):
    page.goto(url)
    page.evaluate("""active => {
      fixture.holdDelivery=true;
      fixture.turn=active;
      fixture.historyPage = () => ({
        activeTurnId:fixture.turn, nextCursor:null, items:Array.from({length:30},(_,i)=>({
          turnId:'old',item:{type:'agentMessage',id:'a'+i,text:'电脑记录 '+i}
        }))
      });
      fixture.reply=(reply,error=false) => {
        const {id} = fixture.pendingRpc;
        fixture.pendingRpc = null;
        fixture.serverFrame(error ? {type:'rpc.error',id,error:{message:reply,code:-32001}} :
            {type:'rpc.result',id,result:reply});
      };
      fixture.echo=(turnId,id,text) => fixture.serverFrame({type:'event',method:'item/started',
        params:{threadId:fixture.id,turnId,item:{id,type:'userMessage',content:[{type:'text',text}]}}});
    }""",active)
    page.get_by_role('button', name='项目评审记录').first.click()
    expect(page.get_by_text('电脑记录 29',exact=True)).to_be_visible()
    return page.locator('.dd-composer textarea')

def click_send(page,draft,text,method):
    draft.fill(text)
    page.locator('.dd-send').click()
    bubble=page.locator('.dd-msg-user').filter(has_text=text).last
    expect(bubble).to_be_in_viewport(timeout=1600)
    expect(bubble.locator('[data-state="sending"]')).to_be_visible()
    expect(draft).to_have_value('')
    page.wait_for_function('method=>fixture.pendingRpc?.method===method',arg=method)
    return bubble

def test(page,url):
    draft=open_chat(page,url,'active')
    # Keep the native acknowledgement pending until after the bubble paints.
    page.locator('.dd-chat-scroll').evaluate("p=>{p.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-700}));p.scrollTop=0;p.dispatchEvent(new Event('scroll'))}")
    expect(page.get_by_text('电脑记录 0', exact=True)).to_be_in_viewport()
    query='这周的整理进展如何？'
    first=click_send(page,draft,query,'thread/queue/add')
    page.screenshot(path=str(output/'sending.png'))
    draft.fill('我的下一条草稿')
    page.evaluate("fixture.reply({queuedSubmission:{id:'q1',clientUserMessageId:fixture.pendingRpc.params.clientUserMessageId}})")
    expect(first.locator('small')).to_have_text('已排队')
    expect(draft).to_have_value('我的下一条草稿')
    page.screenshot(path=str(output/'queued.png'))
    second=click_send(page,draft,query,'thread/queue/add')
    page.evaluate("fixture.reply({queuedSubmission:{id:'q2',clientUserMessageId:fixture.pendingRpc.params.clientUserMessageId}})")
    expect(second.locator('small')).to_have_text('已排队')
    bubbles=page.locator('.dd-msg-user').filter(has_text=query)
    expect(bubbles).to_have_count(2)
    page.evaluate("text=>fixture.echo('new-turn','desk-1',text)", query)
    expect(bubbles.locator('small')).to_have_count(1)
    expect(bubbles).to_have_count(2)
    page.evaluate("text=>fixture.echo('next-turn','desk-2',text)", query)
    expect(bubbles.locator('small')).to_have_count(0)
    expect(bubbles).to_have_count(2)
    assert page.evaluate("fixture.calls.filter(c=>c.method==='thread/queue/add').length") == 2
    # A steering echo can arrive before its write receipt.
    draft.fill('补充测试')
    page.get_by_role('button',name='立即引导').click()
    page.wait_for_function("() => fixture.pendingRpc?.method==='turn/steer'")
    page.evaluate("fixture.echo('active',fixture.pendingRpc.params.clientUserMessageId,'补充测试')")
    expect(page.locator('.dd-message-delivery')).to_have_count(0)
    page.evaluate('fixture.reply({})')
    expect(page.locator('.dd-msg-user').filter(has_text='补充测试')).to_have_count(1)
    draft=open_chat(page,url,None)
    idle=click_send(page,draft,'先看图表','thread/resume')
    page.evaluate("fixture.reply({thread:{id:fixture.id,name:'项目评审记录'}})")
    page.wait_for_function("() => fixture.pendingRpc?.method==='turn/start'")
    page.evaluate("fixture.reply({turn:{id:'turn-new'}})")
    expect(idle.locator('small')).to_have_text('电脑已接收')
    page.evaluate("fixture.echo('turn-new','desktop-new','先看图表')")
    expect(idle.locator('small')).to_have_count(0)
    expect(idle).to_be_visible()
    draft=open_chat(page,url,None)
    bad=click_send(page,draft,'保留这行文字','thread/resume')
    page.evaluate("fixture.reply('合成拒绝',true)")
    expect(bad.locator('[data-state=failed] b')).to_have_text('!')
    expect(draft).to_have_value('保留这行文字')
    page.screenshot(path=str(output/'rejected.png'))
    draft=open_chat(page,url,'active')
    page.evaluate("fixture.connect('offline')")
    draft.fill('离线投递')
    page.locator('.dd-send').click()
    expect(page.locator('.dd-outbox-bubble').filter(has_text='离线投递')).to_be_visible()
    page.evaluate("fixture.connect('connected')")
    page.wait_for_function("() => fixture.pendingRpc?.method==='thread/queue/add'")
    page.evaluate("fixture.reply({queuedSubmission:{id:'offline-1'}})")
    expect(page.locator('.dd-outbox-bubble')).to_have_count(0)
    handoff=page.locator('.dd-msg-user').filter(has_text='离线投递')
    expect(handoff.locator('small')).to_have_text('已排队')
    page.evaluate("fixture.echo('next','new-id','离线投递')")
    expect(handoff.locator('small')).to_have_count(0)
    expect(handoff).to_have_count(1)
    assert page.evaluate("fixture.calls.filter(c=>c.method==='thread/queue/add').length") == 1
    draft=open_chat(page,url,'active')
    lost=click_send(page,draft,'检查未确认','thread/queue/add')
    page.evaluate("fixture.connect('offline')")
    expect(lost.locator('[data-state=uncertain]')).to_be_visible()
    expect(draft).to_have_value('检查未确认')
    assert page.evaluate("fixture.calls.filter(c=>c.method==='thread/queue/add').length") == 1
    print('PASS delayed preflight and queue, duplicated text, re-key, steer before ack, rejection, offline handoff, lost ack')

if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1',0), partial(Files,directory=here.parent/'dist')) as srv, sync_playwright() as p:
        Thread(target=srv.serve_forever,daemon=True).start()
        browser=p.chromium.launch(channel='chrome',headless=True,args=['--no-proxy-server'])
        page=browser.new_page(viewport={'width':393,'height':820},is_mobile=True,has_touch=True)
        page.set_default_timeout(5000)
        page.add_init_script(path=here/'existing-chat-fixture.js')
        errors=[]
        page.on('pageerror',lambda e:errors.append(str(e)))
        try:
            test(page,f'http://127.0.0.1:{srv.server_port}/')
            assert not errors, errors
        except Exception:
            page.screenshot(path=str(output/'echo-failure.png'))
            print('errors',errors, page.locator('body').inner_text()[-280:])
            raise
        finally:
            browser.close()
            srv.shutdown()
