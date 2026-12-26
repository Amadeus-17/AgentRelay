"""Run against signed APK assets and synthetic mobile gateway. Never pairs, never touches user data."""
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
import sys
from threading import Thread
from playwright.sync_api import sync_playwright, expect

base=Path(__file__).resolve().parents[2]/'mobile/tests'
cache=Path(sys.argv[1])
vision='--images' in sys.argv
class Quiet(SimpleHTTPRequestHandler):
    def log_message(self,*args): pass

bridge="""
Capacitor.PluginHeaders.push({name:'RelayButler',methods:['prepare','listen','finish','ask','release'].map(name=>({name,rtype:'promise'}))});
const next=Capacitor.nativePromise;
let done;
Capacitor.nativePromise=async (p,m,v)=>{
 if(p!=='RelayButler')return next(p,m,v)
 if(m==='listen')return new Promise(resolve=>done=resolve)
 if(m==='finish'){done({text:v.cancel?'':'语音草稿'});return {}}
 if(m==='ask'){
   if(v.mode==='status')return {available:!window.off,reason:'disabled'}
   if(v.mode==='sync') {window.syncs=(window.syncs||0)+1;return {kind:'sync',count:500}}
   if(v.mode==='clear')return {ok:true}
   window.sentInput=v
   if(v.images && window.failVision){window.failVision=false;throw new Error('图片请求失败')}
   if(v.images && v.text.startsWith('请帮我看看图片'))return {kind:'reply',reply:'已看清两张图'}
   const claude=window.targetName.includes('Claude')
   const agent=claude?'claude':window.targetName.includes('Antigravity')?'antigravity':'codex'
   const r=claudeFixture.runtime
   const scope=claude?JSON.stringify([r.kind||'native',r.distribution,r.user,r.storageKey||r.key]):undefined
   const target={id:claude?claudeFixture.external:fixture.id,agent,scope,title:window.targetName,updatedAt:Date.now(),state:'idle'}
   if(v.text==='目前阻抗提升那边做的怎么样了')return {kind:'reply',reply:'核对完毕 [1]',sources:[target]}
   return {kind:'draft',index:0,options:[target],text:'测试草稿',attach:v.images?[1]:[],why:'核对第一张图的色块位置。'}
 }
 return {}
}
"""

def check_butler_controls(browser,server,images):
    """Narrow workbench, two same-name sessions and a long project, no actual sends."""
    fixture='\n'.join((base/f).read_text('utf8') for f in
                      ['existing-chat-fixture.js','multi-provider-fixture.js','claude-fixture.js'])
    fixture=fixture.replace('Claude 示例项目','Analog_Design_Verification_Project')
    fixture=fixture.replace('Claude 托管会话','界面回归测试').replace('Claude 外部历史','界面回归测试')
    duplicates="""
const ordinary=Capacitor.nativePromise
Capacitor.nativePromise=async(p,m,v)=>{
 if(p!=='RelayButler'||m!=='ask'||v.mode)return ordinary(p,m,v)
 const r=claudeFixture.runtime
 const scope=JSON.stringify([r.kind,r.distribution,r.user,r.key])
 const options=[claudeFixture.managed,claudeFixture.external].map(id=>({
   agent:'claude',id,scope,title:'界面回归测试',project:'Analog_Design_Verification_Project',
   updatedAt:Date.now(),state:'idle'
 }))
 if(v.text==='编号冲突')return {kind:'reply',reply:'查看两个来源',sources:['alpha','beta'].map(
   (prefix,i)=>({...options[i],id:prefix+'-123456'}))}
 if(v.text==='查进展')return {kind:'reply',reply:'有两条同名记录。',sources:options}
 return {kind:'draft',index:-1,options,text:'请复核最新结果，暂时不要修改。'}
}
"""
    for width in (320,360,393):
        page=browser.new_page(viewport={'width':width,'height':810},is_mobile=True,has_touch=True)
        page.set_default_timeout(5000)
        page.add_init_script(fixture+'\n'+bridge+'\n'+duplicates)
        page.goto(f'http://127.0.0.1:{server.server_port}')
        dialog=page.locator('.bl')
        def button(name):return dialog.get_by_role('button',name=name,exact=True)
        def snapshot(state):page.screenshot(path=cache/f'butler-{width}-{state}.png',animations='disabled')
        def check_numbers(parent,expected):
            labels=dialog.locator(parent+' .bl-session-number')
            expect(labels).to_have_count(len(expected))
            assert sorted(labels.all_text_contents())==sorted(expected)
            assert labels.evaluate_all("""nodes=>nodes.every(n=>{
              const box=n.getBoundingClientRect()
              const row=n.closest('button, .bl-pinned-pill').getBoundingClientRect()
              return box.width>0 && box.left>=row.left && box.right<=row.right+1 &&
                  n.scrollWidth<=n.clientWidth+1 && box.right<=innerWidth+1
            })""")
        def targets(selector):
            items=page.locator(selector)
            assert items.count()
            assert items.evaluate_all("""nodes=>nodes.every(n=>{
              const r=n.getBoundingClientRect()
              return r.width>=44&&r.height>=44
            })"""),selector
        page.locator('.bl-fab').click()
        button('在这台手机上启用').click()
        expect(button('按住说话')).to_be_enabled()
        targets('.bl-fab,.bl-header button,.bl-toolbar button')
        button('指定会话').click()
        ids=['#000011','#000012']
        search=dialog.locator('.bl-search-box input')
        search.fill('界面回归测试')
        check_numbers('.bl-picker',ids)
        snapshot('picker')
        search.fill('#000012')
        check_numbers('.bl-picker',[ids[1]])
        dialog.locator('.bl-picker .bl-row').click()
        check_numbers('.bl-pinned-bar',[ids[1]])
        field=dialog.locator('footer textarea')
        for cancel in (True,False):
            box=button('按住说话').bounding_box()
            x,y=box['x']+18,box['y']+20
            page.mouse.move(x,y);page.mouse.down()
            expect(button('松开转写 · 上滑取消')).to_be_visible()
            assert dialog.locator('.bl-talk span').evaluate('el=>el.scrollWidth<=el.clientWidth+1')
            assert dialog.locator('.bl-toolbar button:visible').count()==1
            if cancel:
                snapshot('voice')
                page.mouse.move(x,y-84)
                expect(button('松开取消')).to_be_visible()
            page.mouse.up()
            expect(button('按住说话')).to_be_enabled()
            expect(field).to_have_value('' if cancel else '语音草稿')
        button('取消指定').click()
        field.fill('查进展');button('提问').click()
        check_numbers('.bl-sources',ids)
        snapshot('sources')
        if images:
            dialog.locator('input[type=file]').set_input_files(images)
            expect(dialog.locator('footer .bl-thumb')).to_have_count(2)
            targets('.bl footer .bl-remove,.bl footer .bl-thumb')
            assert dialog.locator('footer .bl-removable').evaluate_all("""els=>els.every(el=>{
                const [a,b]=[...el.querySelectorAll('button')].map(n=>n.getBoundingClientRect())
                return a.right<=b.left && b.right<=innerWidth
            })""")
            snapshot('photos')
            button('移除图 1').click()
            expect(dialog.locator('footer .bl-thumb')).to_have_count(1)
            expect(dialog.locator('.bl-picture-view')).to_have_count(0)
            button('移除图 1').click()
        field.fill('让工作线程复核');button('提问').click()
        check_numbers('.bl-card',ids)
        snapshot('choices')
        dialog.locator('.bl-card .bl-row').filter(has_text=ids[1]).click()
        check_numbers('.bl-card',[ids[1]])
        assert page.evaluate('claudeFixture.posts.length')==0
        expect(button('查看原会话')).to_be_visible()
        expect(page.get_by_text('我已关闭，允许接续',exact=True)).to_have_count(0)
        button('取消').click()
        field.fill('编号冲突');button('提问').click()
        check_numbers('.bl-sources:last-child',ids+['#a…123456','#b…123456'])
        assert dialog.evaluate('el=>el.scrollWidth<=innerWidth')
        button('返回').click()
        expect(page.get_by_text('我已关闭，允许接续',exact=True)).to_be_visible()
        page.get_by_role('button',name='稍后',exact=True).click()
        assert page.evaluate('claudeFixture.posts.length')==0
        print('PASS distinct session IDs, voice hold/release/cancel, touch targets',width,flush=True)
        page.close()


with ThreadingHTTPServer(('127.0.0.1',0),partial(Quiet,directory=cache/'assets/public')) as server:
    Thread(target=server.serve_forever,daemon=True).start()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True,channel='chrome')
        if vision:
            samples=browser.new_page(viewport={'width':560,'height':340})
            images=[]
            for i,color in enumerate(['green','purple']):
                samples.set_content(f'<body style="background:{color};color:white;font:72px monospace">RELAY {i}</body>')
                images.append({'name':f'test{i}.png','mimeType':'image/png','buffer':samples.screenshot()})
            samples.close()
        for agent,name,query,posts in [
            ('codex','项目评审记录','让 Codex 的项目评审记录检查进度',"fixture.calls.filter(c=>c.method==='turn/start')"),
            ('antigravity','Antigravity 同 ID','让 Anti 的同 ID 会话检查进度','providerFixture.posted'),
            ('claude','Claude 外部历史','让 Claude 外部历史检查进度','claudeFixture.posts'),
            ('append','Claude 外部历史','让 Claude 外部历史检查进度','claudeFixture.posts')]:
            page=browser.new_page(viewport={'width':320 if agent=='claude' else 393,'height':810},is_mobile=True,has_touch=True)
            page.set_default_timeout(5200)
            page.on('pageerror',lambda error:print('JS error',error))
            page.add_init_script('\n'.join((base/x).read_text('utf8').replace('capabilities: { list: true, history: true, send: true','capabilities: { images:true, list: true, history: true, send: true') for x in ['existing-chat-fixture.js','multi-provider-fixture.js','claude-fixture.js'])+'\n'+bridge)
            page.goto(f'http://127.0.0.1:{server.server_port}')
            def btn(name): return page.locator('.bl').get_by_role('button',name=name,exact=True)
            if agent=='codex':
                page.screenshot(path=cache/'workbench.png')
                page.evaluate("window.off=true")
                page.locator('.bl-fab').click()
                expect(page.get_by_text('这台电脑已关闭管家。')).to_be_visible()
                assert not page.evaluate('window.syncs || window.sentInput')
                btn('返回').click()
                page.evaluate('window.off=false')
            page.locator('.bl-fab').click()
            expect(btn('在这台手机上启用')).to_be_enabled()
            assert not page.evaluate('window.syncs || window.sentInput')
            btn('在这台手机上启用').click()
            page.evaluate('(n)=>window.targetName=n',name)
            page.evaluate("""() => claudeFixture.setState(claudeFixture.external, {desktopSupported:true,desktop:{
              binding:'b'.repeat(64),controls:'off',status:'idle',requests:[],model:'claude-opus-5-6'}})""")
            if agent=='append':
                page.evaluate("claudeFixture.liveDesktop({status:'running',appendTo:'a'.repeat(64),turn:'t'.repeat(64)})")
            field=page.locator('.bl footer textarea')
            if agent=='codex':
                page.screenshot(path=cache/'home.png')
                rect=btn('按住说话').bounding_box()
                x,y=rect['x']+12,rect['y']+13
                for cancel in [True,False]:
                    page.mouse.move(x,y);page.mouse.down()
                    expect(btn('松开转写 · 上滑取消')).to_be_visible()
                    if cancel: page.mouse.move(x,y-90)
                    page.mouse.up()
                    expect(btn('按住说话')).to_be_visible()
                    expect(field).to_have_value('' if cancel else '语音草稿')
            field.fill('目前阻抗提升那边做的怎么样了');btn('提问').click()
            expect(page.locator('.bl-source')).to_have_count(1)
            assert not page.evaluate(posts)
            if vision:
                picker=page.locator('.bl input[type=file]')
                picker.set_input_files(images)
                expect(page.locator('.bl footer .bl-thumb')).to_have_count(2)
                if agent=='codex':
                    btn('预览图 1').click()
                    expect(page.locator('.bl-picture-view')).to_be_visible()
                    btn('关闭图片预览').click()
                    btn('移除图 2').click()
                    expect(page.locator('.bl footer .bl-thumb')).to_have_count(1)
                    picker.set_input_files(images[1:])
                    expect(page.locator('.bl footer .bl-thumb')).to_have_count(2)
                    page.evaluate('window.failVision=true')
                    btn('提问').click()
                    expect(page.get_by_text('图片请求失败',exact=True)).to_be_visible()
                    expect(page.locator('.bl footer .bl-thumb')).to_have_count(2)
                    btn('提问').click()
                    expect(page.get_by_text('已看清两张图',exact=True)).to_be_visible()
                    btn('再用这组图').click()
            field.fill(query);btn('提问').click()
            try:
                expect(btn('核对原会话')).to_be_visible()
                assert not page.evaluate(posts)
                btn('核对原会话').click()
                if agent in ['claude','append']:btn('选择桌面直连').click()
                if vision:
                    expect(btn('✓ 附图 1')).to_be_visible()
                    if agent=='claude':
                        btn('✓ 附图 1').click()
                        btn('附图 2').click()
                    if agent=='append':btn('✓ 附图 1').click()
                button=btn(('确认追加' if agent=='append' else '确认发送')+(' · 1 图' if vision and agent!='append' else ''))
                expect(button).to_be_enabled()
                assert not page.evaluate(posts)
                assert page.evaluate("document.querySelector('.bl').scrollWidth<=innerWidth")
                page.screenshot(path=cache/(agent+'.png'))
                page.locator('.bl-card textarea').fill('人工核对内容')
                button.click()
                page.wait_for_function('()=>('+posts+').length===1')
                payload=page.evaluate(posts)[0]
                assert '人工核对内容' in str(payload)
                if agent in ['claude','append']: assert payload.get('desktopBinding')=='b'*64
                if agent=='append': assert payload.get('appendTo')=='a'*64
                if vision:
                    picture=page.evaluate('window.sentInput.images.map(x=>x.data)')
                    assert len(picture)==2 and picture[0]!=picture[1]
                    expected={'codex':[0],'antigravity':[0],'claude':[1],'append':[]}[agent]
                    assert [i for i,p in enumerate(picture) if p in str(payload)]==expected, str(payload.keys())
                print(agent,'ok',flush=True)
            except Exception:
                print(page.evaluate('window.sentInput?.text'),page.locator('body').inner_text()[-380:])
                raise
            page.close()
        if vision:check_butler_controls(browser,server,images)
        browser.close()
        server.shutdown()
