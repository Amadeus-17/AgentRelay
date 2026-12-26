"""Synthetic release-bundle checks for persistence failures, pairing recovery and external content."""
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from threading import Thread
from composer_images import sample_png
import os
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
fixture = (root / 'tests/existing-chat-fixture.js').read_text(encoding='utf-8')
dist = Path(os.environ.get('AGENTRELAY_TEST_WEB_DIST', root / 'dist'))
class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args): pass

with ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=dist)) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get('CHROME_EXECUTABLE', '/tmp/chromium'), headless=True)
        url = f'http://127.0.0.1:{server.server_port}'
        def page_for(extra=''):
            context = browser.new_context(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.add_init_script(fixture + '\n' + extra)
            page.goto(url)
            return context, page, errors

        context, page, errors = page_for("""
          Capacitor.PluginHeaders.find(x=>x.name==='GatewayClient').methods.push({name:'forget',rtype:'promise'});
          const native = Capacitor.nativePromise;
          Capacitor.nativePromise = async (plugin, method, params) => {
            if (method === 'forget') {
              if (!window.tryAgain) throw new Error('Synthetic unpair failed');
              return {phase:'unpaired'};
            }
            return native(plugin, method, params);
          };
        """)
        page.get_by_role('button',name='项目评审记录',exact=False).first.click()
        expect(page.get_by_text('上一轮的结论',exact=True)).to_be_visible()
        page.evaluate("fixture.connect('offline')")
        page.locator('.dd-composer textarea').fill('保存失败时保留待发原文')
        page.get_by_role('button',name='发送',exact=True).click()
        expect(page.locator('.dd-outbox-bubble')).to_be_visible()
        queue = "JSON.parse(localStorage.getItem('agentrelay:outbox:v1') || '[]')"
        pending = page.evaluate(queue)
        assert len(pending) == 1
        for label in ('全部对话','回到工作台','设置','解除配对','确认解除配对'):
            page.get_by_role('button',name=label,exact=True).click()
        expect(page.get_by_text('Synthetic unpair failed',exact=True)).to_be_visible()
        assert page.evaluate(queue) == pending
        page.evaluate("window.tryAgain=true")
        for label in ('解除配对','确认解除配对'):
            page.get_by_role('button',name=label,exact=True).click()
        expect(page.get_by_role('button',name='扫码配对')).to_be_visible()
        assert page.evaluate(queue) == []
        assert not page.evaluate("fixture.calls.some(frame => frame.method==='turn/start')")
        assert not errors, errors
        context.close()

        context, page, errors = page_for()
        page.get_by_role('button',name='项目评审记录',exact=False).first.click()
        expect(page.get_by_text('上一轮的结论',exact=True)).to_be_visible()
        page.evaluate("fixture.connect('offline')")
        page.locator('input[type=file]').set_input_files({'name':'qa.png','mimeType':'image/png','buffer':sample_png(12)})
        expect(page.get_by_role('img',name='qa.png')).to_be_visible()
        page.get_by_role('button',name='发送',exact=True).click()
        expect(page.locator('.dd-outbox-bubble')).to_be_visible()
        page.evaluate("""() => {
          const read = IDBObjectStore.prototype.get;
          IDBObjectStore.prototype.get = function(key) {
            if (this.name === 'images') { window.readInProgress = true; return {}; }
            return read.call(this, key);
          };
          fixture.connect('connected');
        }""")
        page.wait_for_function("() => window.readInProgress === true")
        item = page.evaluate(queue)[0]
        assert not item.get('attempted') and not page.evaluate("fixture.calls.some(frame => frame.method==='turn/start')")
        page.reload()
        page.wait_for_function("() => fixture.calls.some(frame => frame.method==='turn/start')")
        assert page.evaluate(queue) == []
        assert page.evaluate("fixture.calls.filter(frame => frame.method==='turn/start').map(x=>x.actionId)") == [item['id']]
        assert not errors, errors
        print('PASS unpair rollback and confirmed cleanup, image preparation interrupted by reload, exactly one dispatch')
        context.close()

        context, page, errors = page_for("""
          fixture.restorePairing = () => { throw { code:'LOCAL_STATE', message:'Synthetic damaged token' }; };
          Capacitor.PluginHeaders.find(x=>x.name==='GatewayClient').methods.push({name:'forget',rtype:'promise'});
          const original = Capacitor.nativePromise;
          Capacitor.nativePromise = async (plugin, method, params) => {
            if (method==='forget') return {phase:'unpaired'};
            return original(plugin,method,params);
          };
        """)
        expect(page.get_by_role('button', name='清除失效配对')).to_be_visible()
        page.get_by_role('button', name='清除失效配对').click()
        expect(page.get_by_role('button', name='扫码配对')).to_be_visible()
        assert not errors, errors
        context.close()

        context, page, errors = page_for("""
          fixture.connectCount=0;
          fixture.disconnectCount=0;
          fixture.resumeCount=0;
          const saved={origin:'http://100.64.0.1:4556',name:'开发电脑',route:'tailscale',phase:'connected',connectionVersion:1};
          const original=Capacitor.nativePromise;
          Capacitor.nativePromise=async(plugin,method,params)=>{
            if (method==='connect') { fixture.connectCount++; return saved; }
            if (method==='disconnect') { fixture.disconnectCount++; return {...saved,phase:'offline',connectionVersion:2}; }
            if (method==='resumeConnection') return new Promise(resolve=>{
              fixture.resumeCount++;
              fixture.finishResume=()=>resolve(saved);
            });
            return original(plugin,method,params);
          };
        """)
        badge=page.locator('.dd-computer')
        expect(badge).to_contain_text('已连接')
        page.clock.install()
        page.evaluate("fixture.nativeEvent('pause',{})")
        page.clock.fast_forward(5_000)
        page.evaluate("fixture.nativeEvent('resume',{})")
        page.wait_for_function('() => fixture.resumeCount===1')
        expect(badge).to_contain_text('已连接')
        page.evaluate('fixture.finishResume()')
        page.clock.fast_forward(60_001)
        assert page.evaluate('[fixture.connectCount,fixture.disconnectCount,fixture.resumeCount]') == [1,0,1]
        expect(badge).to_contain_text('已连接')
        assert not errors, errors
        print('PASS short background reuse validates retained socket without a connecting flash or scheduled close')
        context.close()

        context, page, errors = page_for("""
          fixture.attempts=[];
          fixture.resumes=[];
          fixture.disconnects=[];
          const saved={origin:'http://100.64.0.1:4556',name:'开发电脑',route:'tailscale'};
          fixture.authMethod='chatgpt';
          fixture.rateLimits={primary:{usedPercent:25,windowDurationMins:300}};
          const original=Capacitor.nativePromise;
          Capacitor.nativePromise=async(plugin,method,params)=>{
            if (method==='connect') return new Promise((resolve,reject)=>{
              fixture.attempts.push({resolve,reject});
            });
            if (method==='resumeConnection') return new Promise(resolve=>fixture.resumes.push(resolve));
            if (method==='disconnect') fixture.disconnects.push(params);
            return original(plugin,method,params);
          };
          fixture.snapshot=(phase,connectionVersion,name=saved.name)=>({...saved,phase,connectionVersion,name});
        """)
        page.wait_for_function('() => fixture.attempts.length===1')
        page.evaluate("""fixture.nativeEvent('pause',{});
        fixture.nativeEvent('resume',{});
        fixture.nativeEvent('connection',fixture.snapshot('connected',2,'过期连接'));
        fixture.attempts[0].resolve(fixture.snapshot('connected',2,'过期连接'));""")
        page.wait_for_function('() => fixture.resumes.length===1')
        assert page.evaluate('fixture.attempts.length') == 1
        assert page.evaluate('fixture.disconnects') == []
        assert page.evaluate("fixture.calls.filter(x=>x.method==='account/rateLimits/read').length") == 0
        expect(page.get_by_text('过期连接', exact=False)).to_have_count(0)
        page.evaluate("fixture.nativeEvent('connection',fixture.snapshot('offline',3))")
        expect(page.locator('.dd-computer')).not_to_contain_text('已连接')
        page.evaluate("""fixture.nativeEvent('connection',fixture.snapshot('connected',5,'已恢复电脑'));
        fixture.resumes[0](fixture.snapshot('connecting',4));
        fixture.nativeEvent('connection',fixture.snapshot('offline',3));""")
        page.wait_for_function("() => fixture.calls.some(x=>x.method==='getAuthStatus') && fixture.calls.some(x=>x.method==='account/rateLimits/read')")
        expect(page.get_by_text('已恢复电脑', exact=False).first).to_be_visible()
        expect(page.locator('.dd-agent[data-provider="codex"] .dd-quota-row b')).to_have_text('75')
        assert not errors, errors
        print('PASS fast background/foreground: dead socket is not presented as online, stale results discarded after reselection')
        context.close()

        context, page, errors = page_for("""
          fixture.attempts=0;
          fixture.resumes=0;
          fixture.disconnects=[];
          const saved={origin:'http://100.64.0.1:4556',name:'开发电脑',route:'tailscale'};
          const original=Capacitor.nativePromise;
          Capacitor.nativePromise=async(plugin,method,params)=>{
            if (method==='connect') { fixture.attempts++; return {...saved,phase:'connected',connectionVersion:1}; }
            if (method==='disconnect') { fixture.disconnects.push(params); return {...saved,phase:'offline',connectionVersion:2}; }
            if (method==='resumeConnection') {
              fixture.resumes++;
              if (fixture.resumes===2) return new Promise(resolve=>{
                fixture.finishOverdueResume=()=>resolve({...saved,phase:'connected',connectionVersion:6,name:'后台恢复电脑'});
              });
              return {...saved,phase:'connected',connectionVersion:4,name:'重连电脑'};
            }
            return original(plugin,method,params);
          };
        """)
        badge=page.locator('.dd-computer')
        expect(badge).to_contain_text('已连接')
        page.clock.install()
        page.evaluate("fixture.nativeEvent('pause',{})")
        page.clock.fast_forward(59_000)
        assert page.evaluate('fixture.disconnects') == []
        page.clock.fast_forward(181_000)
        assert page.evaluate('fixture.disconnects') == []
        expect(badge).to_contain_text('已连接')
        page.evaluate("fixture.nativeEvent('resume',{})")
        expect(badge).to_contain_text('重连电脑')
        assert page.evaluate('[fixture.attempts,fixture.resumes]') == [1,1]
        assert not errors, errors
        print('PASS four minutes in the background do not force a disconnect or start another connect')

        page.evaluate("fixture.nativeEvent('pause',{})")
        page.clock.set_system_time(page.evaluate('Date.now()+90_000'))
        page.evaluate("fixture.nativeEvent('resume',{})")
        page.wait_for_function('() => fixture.resumes===2')
        assert page.evaluate('fixture.disconnects') == []
        expect(badge).to_contain_text('已连接')
        page.evaluate('fixture.finishOverdueResume()')
        expect(badge).to_contain_text('后台恢复电脑')
        assert not errors, errors
        print('PASS overdue wake after WebView suspension verifies the native connection without a stale disconnect')
        context.close()

        context, page, errors = page_for("""
          fixture.background.permission='prompt';
          fixture.disconnects=[];
          const original=Capacitor.nativePromise;
          Capacitor.nativePromise=async(plugin,method,params)=>{
            if (method==='disconnect') fixture.disconnects.push(params);
            if (method==='resumeConnection') return {origin:'http://100.64.0.1:4556',name:'开发电脑',route:'tailscale',
              phase:'connected',connectionVersion:1,resumeSyncNeeded:true};
            return original(plugin,method,params);
          };
        """)
        page.get_by_role('button',name='设置',exact=True).click()
        keep=page.get_by_role('switch',name='后台保持连接')
        expect(keep).to_have_attribute('aria-checked','false')
        keep.click()
        expect(keep).to_have_attribute('aria-checked','true')
        expect(page.get_by_role('switch',name='后台任务通知')).to_have_attribute('aria-checked','false')
        # Connectivity is independent of the optional task alert permission.
        expect(page.get_by_role('button',name='允许系统通知')).to_have_count(0)
        assert page.evaluate('fixture.background.permission') == 'prompt'
        page.get_by_role('button',name='返回工作台',exact=True).click()
        page.get_by_role('button',name='项目评审记录',exact=False).first.click()
        expect(page.get_by_text('上一轮的结论',exact=True)).to_be_visible()
        page.evaluate("fixture.holdSync=true; fixture.syncCount=()=>fixture.calls.filter(m=>m.type==='sync.resume').length; fixture.previousSync=fixture.syncCount()")
        page.clock.install()
        page.evaluate("fixture.nativeEvent('pause',{})")
        page.clock.fast_forward(90_000)
        assert page.evaluate('fixture.disconnects') == []
        page.evaluate("fixture.nativeEvent('resume',{})")
        page.wait_for_function('() => fixture.syncCount() === fixture.previousSync+1')
        assert page.evaluate("fixture.calls.filter(m=>m.type==='sync.resume').at(-1).epoch") == 'test-epoch'
        page.locator('.dd-composer textarea').fill('同步后投递一次')
        page.get_by_role('button',name='发送',exact=True).click()
        expect(page.locator('.dd-outbox-bubble')).to_be_visible()
        assert not page.evaluate("fixture.calls.some(m=>m.method==='turn/start')")
        page.evaluate("fixture.serverFrame({type:'server.request.snapshot',requests:[]})")
        assert not page.evaluate("fixture.calls.some(m=>m.method==='turn/start')")
        page.evaluate("fixture.serverFrame({type:'sync.ready',epoch:'test-epoch',sequence:1,resumed:true})")
        page.wait_for_function("() => fixture.calls.filter(m=>m.method==='turn/start').length===1")
        expect(page.locator('.dd-outbox-bubble')).to_have_count(0)
        assert not errors, errors
        print('PASS optional background connection survives the idle deadline; replay and fresh approvals precede a single queued write')
        context.close()

        context, page, errors = page_for("""
          fixture.background.persistentConnection=true;
          const original=Capacitor.nativePromise;
          Capacitor.nativePromise=async(plugin,method,params)=>{
            if (method==='resumeConnection') return {origin:'http://100.64.0.1:4556',name:'开发电脑',route:'tailscale',
              phase:'connected',connectionVersion:1,resumeSyncNeeded:true};
            if (method==='sendChatFrame') {
              const frame=JSON.parse(params.frame);
              if (frame.method==='turn/start') { fixture.calls.push(frame); fixture.heldWrite=frame; return {}; }
            }
            return original(plugin,method,params);
          };
        """)
        page.locator('.dd-threads .dd-thread').first.click()
        draft=page.locator('.dd-composer textarea')
        draft.fill('确认回执前切换应用')
        page.get_by_role('button',name='发送',exact=True).click()
        page.wait_for_function('() => !!fixture.heldWrite')
        page.evaluate("fixture.holdSync=true;fixture.resumeCount=fixture.calls.filter(c=>c.type==='sync.resume').length; fixture.nativeEvent('pause',{})")
        page.evaluate("fixture.nativeEvent('resume',{})")
        page.wait_for_function("() => fixture.calls.filter(c=>c.type==='sync.resume').length>fixture.resumeCount")
        page.evaluate("fixture.serverFrame({type:'server.request.snapshot',requests:[]}); fixture.serverFrame({type:'sync.ready',epoch:'test-epoch',sequence:1,resumed:true}); fixture.serverFrame({type:'rpc.result',id:fixture.heldWrite.id,result:{turn:{id:'confirmed-turn'}}})")
        expect(draft).to_have_value('')
        assert page.evaluate("fixture.calls.filter(c=>c.method==='turn/start').length") == 1
        expect(page.get_by_text('我已在电脑上核对',exact=True)).to_have_count(0)
        assert not errors, errors
        print('PASS resubscribing on the same socket preserves an in-flight message acknowledgement without resending')
        context.close()

        context, page, errors = page_for("""
          fixture.attempts=[];
          const snapshot={origin:'http://100.64.0.1:4556',name:'开发电脑',route:'tailscale'};
          let version=0;
          fixture.connectSaved=()=>{
            fixture.attempts.push(performance.now());
            const connecting={...snapshot,phase:'connecting',connectionVersion:++version};
            setTimeout(()=>fixture.nativeEvent('connection',{...snapshot,phase:'offline',connectionVersion:++version}),20);
            return connecting;
          };
        """)
        page.wait_for_function('() => fixture.attempts.length >= 3',timeout=8000)
        attempts=page.evaluate('fixture.attempts.slice(0,3)')
        assert attempts[1]-attempts[0] >= 750, attempts
        assert attempts[2]-attempts[1] >= 1500, attempts
        assert not errors, errors
        print('PASS repeated WebSocket offline events preserve increasing backoff')
        context.close()

        context, page, errors = page_for("""
          fixture.pinAttempts=[];
          const original=Capacitor.nativePromise;
          Capacitor.nativePromise=async(plugin,method,params)=>{
            if(method==='connect') {
              fixture.pinAttempts.push(params.reselect);
              throw {code:'LAN_PIN_MISMATCH',message:'Synthetic mismatched pin'};
            }
            return original(plugin,method,params);
          };
        """)
        page.get_by_role('button', name='设置', exact=True).click()
        expect(page.get_by_text('电脑证书与配对指纹不符，已停止自动连接。请在电脑核对后重新配对。')).to_be_visible()
        page.wait_for_timeout(1800)
        assert page.evaluate('fixture.pinAttempts') == [False]
        page.get_by_role('button', name='重新连接', exact=True).click()
        page.wait_for_function('() => fixture.pinAttempts.length===2')
        expect(page.get_by_text('电脑证书与配对指纹不符，已停止自动连接。请在电脑核对后重新配对。')).to_be_visible()
        page.evaluate("""fixture.nativeEvent('routeChanged',{interrupted:true});
        fixture.connect('offline');
        fixture.nativeEvent('pause',{});
        fixture.nativeEvent('resume',{});""")
        page.wait_for_timeout(1800)
        assert page.evaluate('fixture.pinAttempts') == [False, True]
        assert not errors, errors
        print('PASS manual route reselection preserves fail-closed handling of another pin mismatch')
        context.close()

        context, page, errors = page_for("""
          if (!sessionStorage.getItem('seeded')) {
            const ref = conversationId=>({gateway:'http://100.64.0.1:4556',provider:'codex',conversationId});
            const intent={kind:'message',text:'Synthetic outbox',images:[],mode:'idle'};
            localStorage.setItem('agentrelay:outbox:v1',JSON.stringify([
              {id:'blocked-a',ref:ref('existing-project'),intent,createdAt:Date.now(),attempted:true,error:'请先核对原消息'},
              {id:'follower-a',ref:ref('existing-project'),intent,createdAt:Date.now()},
              {id:'independent-b',ref:ref('spare-project'),intent,createdAt:Date.now(),plan:{route:'codex',method:'turn/start'}}
            ]));
            sessionStorage.setItem('seeded','yes');
          }
          // Restored, unattempted plans are revalidated against the actual destination.
          fixture.resumeId='spare-project';
          const set=Storage.prototype.setItem;
          Storage.prototype.setItem=function(key,value){
            if (key==='agentrelay:outbox:v1' && window.failOutboxStorage) throw new DOMException('Synthetic full storage','QuotaExceededError');
            return set.call(this,key,value);
          };
          const original=Capacitor.nativePromise;
          Capacitor.nativePromise=async(plugin,method,params)=>{
            if(method==='sendChatFrame') {
              const message=JSON.parse(params.frame);
              if(message.method==='turn/start') {
                window.failOutboxStorage=true;
                sessionStorage.setItem('sent',String(Number(sessionStorage.getItem('sent')||0)+1));
              }
            }
            return original(plugin,method,params);
          };
        """)
        for _ in range(100):
            if page.evaluate("sessionStorage.getItem('sent')==='1'"): break
            page.wait_for_timeout(100)
        assert page.evaluate("sessionStorage.getItem('sent')==='1'")
        assert page.evaluate("fixture.calls.filter(x=>x.method==='turn/start').map(x=>x.params.threadId)") == ['spare-project']
        page.wait_for_timeout(4000)
        assert page.evaluate("sessionStorage.getItem('sent')") == '1'
        page.reload()
        page.wait_for_timeout(4000)
        assert page.evaluate("sessionStorage.getItem('sent')") == '1'
        assert not errors, errors
        context.close()

        context, page, errors = page_for()
        page.get_by_role('button', name='项目评审记录', exact=False).first.click()
        composer = page.locator('.dd-composer textarea')
        page.evaluate("fixture.connect('offline')")
        composer.fill('取消后必须保留的消息')
        page.get_by_role('button', name='发送', exact=True).click()
        expect(composer).to_have_value('')
        composer.fill('新草稿不能被覆盖')
        page.locator('.dd-outbox-bubble').click()
        expect(composer).to_have_value('新草稿不能被覆盖')
        expect(page.locator('.dd-outbox-bubble')).to_contain_text('取消后必须保留的消息')
        composer.fill('')
        page.locator('.dd-outbox-bubble').click()
        expect(composer).to_have_value('取消后必须保留的消息')
        expect(page.locator('.dd-outbox-bubble')).to_have_count(0)
        assert page.evaluate("fixture.calls.filter(x=>x.method==='turn/start').length") == 0
        assert not errors, errors
        context.close()

        context, page, errors = page_for("""
          fixture.historyPage=()=>({items:[{turnId:'history',item:{id:'reply',type:'agentMessage',text:'![remote](https://example.invalid/pixel?private=synthetic)\\n\\n[不可预览文件](E:/Projects/Review/archive.zip)'}}],nextCursor:null,activeTurnId:null});
        """)
        outbound=[]
        page.on('request', lambda request: outbound.append(request.url) if 'example.invalid' in request.url else None)
        page.get_by_role('button', name='项目评审记录', exact=False).first.click()
        expect(page.get_by_text('不可预览文件（在电脑查看）')).to_be_visible()
        assert page.locator('img[src^="https://"]').count() == 0
        assert not outbound
        assert page.evaluate("""() => { const script=document.createElement('script'); script.text='window.__unsafeScriptExecuted=true'; document.body.appendChild(script); return window.__unsafeScriptExecuted !== true; }""")
        page.get_by_role('button', name='全部对话', exact=True).click()
        page.evaluate("fixture.nativeEvent('appUrlOpen',{url:'agentrelay://conversation/codex/spare-project'})")
        expect(page.get_by_role('complementary', name='全部对话')).to_have_count(0)
        expect(page.get_by_role('heading', name='备用记录', exact=False)).to_be_visible()
        assert not errors, errors
        context.close()
        context, page, errors = page_for("""
          fixture.turn='turn-a';
          fixture.approval={requestId:'large-snapshot-request',method:'item/commandExecution/requestApproval',
            params:{threadId:fixture.id,turnId:fixture.turn,command:'synthetic approval',availableDecisions:['accept','decline']}};
          fixture.historyPage=()=>{
            const value={items:[],nextCursor:null,activeTurnId:fixture.turn};
            if(fixture.holdApprovalRead) return new Promise(resolve=>{fixture.releaseApprovalRead=()=>resolve(value);});
            return value;
          };
        """)
        page.get_by_role('button', name='项目评审记录', exact=False).first.click()
        page.evaluate("fixture.serverFrame({type:'server.request.snapshot',requests:[fixture.approval]})")
        approve = page.get_by_role('button', name='允许一次', exact=True)
        expect(approve).to_be_visible()
        page.evaluate('fixture.holdApprovalRead=true')
        approve.click()
        for _ in range(30):
            if page.evaluate('Boolean(fixture.releaseApprovalRead)'): break
            page.wait_for_timeout(100)
        assert page.evaluate('Boolean(fixture.releaseApprovalRead)')
        page.evaluate("""fixture.serverFrame({type:'error',error:{code:'APPROVAL_SNAPSHOT_TOO_LARGE',
          message:'待审批内容超过手机安全上限，手机审批已暂停，请在电脑端核对处理。'}});
          fixture.holdApprovalRead=false; fixture.releaseApprovalRead();""")
        expect(approve).to_have_count(0)
        expect(page.get_by_text('待审批内容超过手机安全上限，手机审批已暂停，请在电脑端核对处理。', exact=True).first).to_be_visible()
        assert page.evaluate('fixture.replies.length') == 0
        page.evaluate("fixture.serverFrame({type:'server.request',...fixture.approval})")
        expect(approve).to_have_count(0)
        page.evaluate("fixture.connect('offline')")
        page.evaluate("fixture.connect('connected')")
        page.wait_for_timeout(300)
        expect(approve).to_have_count(0)
        page.evaluate("fixture.serverFrame({type:'server.request.snapshot',requests:[fixture.approval]})")
        expect(approve).to_be_visible()
        approve.click()
        for _ in range(30):
            if page.evaluate('fixture.replies.length'): break
            page.wait_for_timeout(100)
        assert page.evaluate('fixture.replies.length') == 1
        expect(approve).to_have_count(0)
        assert not errors, errors
        context.close()
        browser.close()
    server.shutdown()
print('PASS security UI: damaged-pairing reset; pin mismatch stops retry; independent outbox lanes and no resend after cleanup failure/reload; cancellation preserves both drafts; oversized approval suspension survives reconnect and recovers only with a full snapshot; blocked external images/local unsupported links; deep link closes drawer.')
