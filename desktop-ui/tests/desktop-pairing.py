"""Offline Windows device management tests for a built Flutter release.

    python tests/desktop-pairing.py --web build/web --out <output directory>

The page sees a synthetic WebView2 host. No RPC is forwarded and all non-static
requests are blocked. The checkerboard test image has no QR payload or secret.
"""
import argparse
import base64
import io
import json
import mimetypes
import pathlib
import random
import re
import runpy
import time
import urllib.parse

from PIL import Image
from playwright.sync_api import sync_playwright

base = runpy.run_path(str(pathlib.Path(__file__).with_name("desktop-flutter-ui.py")))
parser = argparse.ArgumentParser()
parser.add_argument("--web", type=pathlib.Path, default=pathlib.Path("build/web"))
parser.add_argument("--out", type=pathlib.Path, required=True)
args = parser.parse_args()
web = args.web.resolve()
out = args.out.resolve()
assert (web / "main.dart.js").is_file(), "Provide the compiled release web directory"
out.mkdir(parents=True, exist_ok=True)
errors, checks = [], []
now = int(time.time() * 1000)
snapshot = base["build_mock_state"]()[0]
snapshot["gateway"].update(online=True, phoneLanReady=True, passwordConfigured=True,
                           version="0.8.0", hostname="设备管理演示")
snapshot["gateway"]["connections"] = dict(total=1, mobile=1, web=0, foreground=1)
snapshot["devices"] = [
    dict(id="a"*64, deviceKey="c"*64, name="测试手机甲", platform="Android",
         connected=True, lastSeenAt=now, expiresAt=now+86400000, transport="局域网"),
    dict(id="b"*64, deviceKey="d"*64, name="测试手机乙", platform="Android",
         connected=False, lastSeenAt=now-3600000, expiresAt=now+86400000, transport="Tailscale")
]


def fixture_png(seed):
    # PNG bytes only; this deliberately lacks the encoded data of a QR code.
    from struct import pack
    from zlib import compress, crc32

    def chunk(tag, body):
        return pack(">I", len(body)) + tag + body + pack(">I", crc32(tag + body))

    rng = random.Random(seed)
    grid = [[rng.randrange(2) for _ in range(29)] for _ in range(29)]
    for x0, y0 in [(0, 0), (0, 22), (22, 0)]:
        for i in range(7):
            for j in range(7):
                grid[y0+i][x0+j] = int(max(abs(3-i), abs(3-j)) != 2)
    ink = b"\x0c\x17\x27"
    blank = b"\xff\xff\xff"
    rows = []
    for y in range(37):
        row = b"".join((ink if (4 <= y < 33 and 4 <= x < 33 and grid[y-4][x-4]) else blank) * 8
                       for x in range(37))
        rows.append((b"\0" + row) * 8)
    header = pack(">IIBBBBB", 296, 296, 8, 2, 0, 0, 0)
    body = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", compress(b"".join(rows))) + chunk(b"IEND", b"")
    return "data:image/png;base64," + base64.b64encode(body).decode("ascii")


def serve(route):
    request = route.request
    uri = urllib.parse.urlsplit(request.url)
    if (request.method != "GET" or uri.scheme != "https" or uri.netloc != "agentrelay.local"
            or not uri.path.startswith("/desktop-ui/")):
        errors.append("Unexpected network request blocked: " + request.method + " " + uri.netloc)
        return route.abort()
    file = (web / urllib.parse.unquote(uri.path[len("/desktop-ui/"):])).resolve()
    if web not in file.parents or not file.is_file():
        errors.append("Unexpected asset blocked: " + file.name)
        return route.abort()
    mime = {".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm",
            ".ttf": "font/ttf", ".otf": "font/otf"}
    route.fulfill(status=200, body=file.read_bytes(),
                  content_type=mime.get(file.suffix) or mimetypes.guess_type(str(file))[0] or "application/octet-stream")


def host_script(offline=False, preview=False):
    return """(() => {
const q = window.pairQA = """ + json.dumps(dict(
        snapshot=snapshot, scan=base["MOCK_DISCOVERY"], calls=[], issues=[],
        images=[fixture_png(1),fixture_png(2)], offline=offline, preview=preview,
        offerId=None, state="idle", count=0, delay=25
    ), ensure_ascii=False) + """;
const listeners = new Set();
q.push = m => listeners.forEach(cb=>cb({data:m}));
q.snapshot.gateway.online = !q.offline;
q.net = {revision:1,lanEnabled:true,tailscaleEnabled:true,discoveryEnabled:true,preferred:'auto'};
q.snapshot.devices[0].access='full';
if(q.offline) q.snapshot.devices = [];
window.chrome = window.chrome || {};
const api = {
  addEventListener(type, fn){listeners.add(fn)},
  removeEventListener(type, fn){listeners.delete(fn)},
  postMessage(message) {
    const {id,action,payload} = typeof message === 'string' ? JSON.parse(message) : message;
    q.calls.push({action,payload,at:performance.now()});
    let result = {ok:true}, wait = 10;
    if(action==='host.info') result = {mode:'webview2',hostVersion:'0.8.0',gatewayPort:12340,
      gatewayOnline:!q.offline,gatewayRunning:!q.offline,defaultGateway:true,previewMode:q.preview,
      supportsNativeDialogs:true,supportsAppLaunch:true,uiEngine:'flutter-dsh'};
    else if(action==='network.read'||action==='network.probe') result=q.offline ? {ok:false,error:'本机网关离线'} :
      {ok:true,gateway:q.snapshot.gateway,devices:q.snapshot.devices,providers:q.snapshot.providers,network:q.net,
      diagnostics:{lanReady:true,tailscaleReady:true,discoveryActive:true}};
    else if(action==='network.validate') result={ok:true,requiresConfirmation:true,affectedDevices:1};
    else if(action==='network.apply'){
      if(!payload.confirmDisconnect) q.issues.push('confirmation missing');
      q.net={...payload,revision:q.net.revision+1};
    }else if(action==='network.device'){
      const device=q.snapshot.devices.find(d=>d.id===payload.id);
      if(!device) q.issues.push('unknown device');
      else device.access=payload.access;
    }
    else if(action==='workbench.snapshot') result = q.offline ? {ok:false,code:'gateway_offline',error:'本机网关离线'}
      :{...q.snapshot,generatedAt:new Date().toISOString()};
    else if(action==='workbench.logs') result = {ok:true,lines:['示例连接就绪'],files:[]};
    else if(action==='apps.scan') result = q.scan;
    else if(action==='eventStorage.status') result = {ok:true,days:0,path:'E:/AgentRelayData/测试工作台/events',sample:false};
    else if(action==='host.theme'){
      if(Object.keys(payload).join()!=='dark'||typeof payload.dark!=='boolean') q.issues.push('bad host.theme payload');
    }else if(action.startsWith('pairing.')){
      if(q.offline||q.preview)q.issues.push('RPC issued in offline or preview mode: '+action);
      if(action==='pairing.offer'){
        if(Object.keys(payload).length) q.issues.push('bad offer payload');
        q.offerId='a1111111-1111-4111-8111-'+String(++q.count).padStart(12,'0');
        q.state='active';
        wait=q.delay;
        result={ok:true,offerId:q.offerId,image:q.images[q.count%2],expiresAt:Date.now()+90000};
      }else if(action==='pairing.status'||action==='pairing.cancel'){
        if(Object.keys(payload).join()!=='offerId'||!/^a1111111-1111-4111-8111-[0-9]{12}$/.test(payload.offerId)) q.issues.push('bad offer id');
        const same=q.offerId===payload.offerId;
        if(action==='pairing.cancel'&&same)q.state='cancelled';
        if(action==='pairing.status'&&q.state==='paired'&&same&&!q.added){
          q.added=true;
          q.pairedAt=performance.now();
          q.snapshot.devices.push({id:'e'.repeat(64),deviceKey:'f'.repeat(64),name:'扫码测试设备',
             transport:'Tailscale',platform:'Android',connected:true,lastSeenAt:Date.now(),expiresAt:Date.now()+86400000});
          const n=q.snapshot.devices.filter(d=>d.connected).length;
          q.snapshot.gateway.connections.mobile=n;q.snapshot.gateway.connections.total=n;
        }
        result={ok:true,state:same?q.state:'replaced'};
      }else if(action==='pairing.revoke'){
        if(Object.keys(payload).join()!=='id'||!q.snapshot.devices.some(d=>d.id===payload.id))q.issues.push('unknown device or extra keys');
        if(q.refuseRevoke)result={ok:false,error:'测试撤销失败'};
        else {
          q.snapshot.devices=q.snapshot.devices.filter(d=>d.id!==payload.id);
          const n=q.snapshot.devices.filter(d=>d.connected).length;
          q.snapshot.gateway.connections.mobile=n;q.snapshot.gateway.connections.total=n;
        }
      }else q.issues.push('unknown pairing action: '+action);
    }else if(!['workbench.taskDetail'].includes(action)) q.issues.push('unexpected host action: '+action);
    const cloned=JSON.parse(JSON.stringify({id,ok:true,data:result}));
    setTimeout(()=>q.push(cloned),wait);
  }
};
Object.defineProperty(window.chrome,'webview',{value:api,configurable:true});
})();"""


def check(key, assertion):
    assert assertion, key
    print("PASS", key, flush=True)
    checks.append(key)


def eventually(predicate, why, timeout=7000):
    limit = time.monotonic() + timeout/1000
    while time.monotonic() < limit:
        if predicate():
            return
        page.wait_for_timeout(100)
    raise AssertionError(why)


def calls(name):
    return page.evaluate("name=>pairQA.calls.filter(x=>x.action===name)", name)


def labels():
    return page.evaluate("""()=>Array.from(document.querySelectorAll('flt-semantics,textarea,input'))
      .map(e=>{const r=e.getBoundingClientRect();return {name:(e.ariaLabel||e.innerText||'').trim().slice(0,200),
        role:e.role||e.tagName,x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}})
      .filter(q=>q.w>0&&q.h>0&&(q.name||q.role==='INPUT'||q.role==='TEXTAREA'))""")


def visible_text():
    h = page.viewport_size["height"]
    return "\n".join(n["name"] for n in labels() if 0 <= n["y"] < h and n["h"] < h/2)


def has(label):
    return label in visible_text()


def click(label, index=0):
    def candidates():
        return [e for e in labels() if label in e["name"] and e["role"] in ("button","menuitem","tab","checkbox","switch","radio")]
    eventually(lambda: len(candidates()) > index, "Missing button: " + label)
    item = candidates()[index]
    x,y = item["x"]+item["w"]/2,item["y"]+item["h"]/2
    assert 0 < x < page.viewport_size["width"] and 0 < y < page.viewport_size["height"], (label,item)
    page.mouse.click(x,y)
    page.mouse.move(1,1)
    page.wait_for_timeout(410)


def snap(name):
    page.wait_for_timeout(240)
    image = page.screenshot(path=out/(name + ".png"))
    (out/(name+".json")).write_text(json.dumps(labels(),ensure_ascii=False,indent=1),"utf8")
    return Image.open(io.BytesIO(image)).convert("RGB")


def inky(png):
    # Unique dark ink in the fake PNG. No screen image interpolation is necessary.
    return png.tobytes().count(b"\x0c\x17\x27")


def page_init():
    page.on("pageerror",lambda e: errors.append(str(e)[:220]))
    page.on("console",lambda msg: errors.append(msg.text[:180]) if msg.type=="error" else None)
    page.goto("https://agentrelay.local/desktop-ui/index.html",wait_until="domcontentloaded")
    page.wait_for_function("()=>window.pairQA.calls.some(q=>['workbench.snapshot','network.read'].includes(q.action))")
    page.wait_for_timeout(890)
    page.evaluate("""()=>{const e=document.querySelector('flt-semantics-placeholder');
      if(e){e.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));e.click()}}""")
    page.wait_for_timeout(700)


def start(offline=False,preview=False):
    global context,page
    context=browser.new_context(viewport={"width":1280,"height":800},device_scale_factor=1,
                              locale="zh-CN",color_scheme="light",service_workers="block",offline=True)
    context.route("**/*",serve)
    context.route_web_socket("**/*",lambda socket:socket.close())
    context.add_init_script(script=host_script(offline=offline,preview=preview))
    page=context.new_page()
    page.set_default_timeout(16000)
    page_init()


def stop():
    errors.extend(page.evaluate("pairQA.issues"))
    context.close()


def qr_wait():
    return re.findall(r"剩余\s*(\d{1,2}:\d\d)", visible_text())


def closed(name):
    assert not has("换一张码") and not has("关闭配对"), name
    check(name + " image removed", inky(snap(name))<800)
    check(name + " no QR in persistent storage",
          page.evaluate("""()=>![localStorage,sessionStorage].some(s=>JSON.stringify(s).includes('image/png;base64')
            ||JSON.stringify(s).includes('a1111111-1111'))"""))


def exercises():
    start()
    check("gateway first",page.evaluate("window.__AGENTRELAY_UI_STATE__.section") == "gateway" and has("网关概览"))
    check("no thread list on gateway",not any(n["name"].strip()=="最近" for n in labels()) and not has("搜索会话") and not calls("workbench.snapshot"))
    snap("overview")
    page.set_viewport_size({"width":854,"height":534})
    snap("overview-narrow")
    page.set_viewport_size({"width":2560,"height":1440})
    snap("overview-qhd")
    page.set_viewport_size({"width":1280,"height":800})
    click("网络与连接")
    click("检测本机")
    check("probe details", has("本机检测"))
    snap("network")
    click("Tailscale 优先")
    click("保存设置")
    click("取消")
    check("cancel keeps settings", not calls("network.apply"))
    click("保存设置")
    click("确认切换")
    check("new revision saved",len(calls("network.apply"))==1 and page.evaluate("pairQA.net.preferred==='tailscale'"))
    check("network never loads threads",not calls("workbench.snapshot"))
    click("任务工作台")
    eventually(lambda:len(calls("workbench.snapshot"))>=1,"task list did not load")
    snap("tasks")
    click("返回网关")
    check("leaving tasks hides history",has("网关概览") and not has("搜索会话"))
    click("设备管理")
    check("device management on demand",
          page.evaluate("window.__AGENTRELAY_UI_STATE__.section") == "devices" and has("设备管理"))
    check("no automatic pairing", has("配对手机") and not calls("pairing.offer"))
    check("both enrolled devices listed",has("测试手机甲") and has("测试手机乙"))
    check("online transport and offline device",has("局域网") and has("离线"))
    snap("devices-light")
    click("测试手机甲")
    click("只读")
    click("设为只读")
    eventually(lambda:len(calls("network.device"))==1,"device access did not reach the host")
    check("role update only requested for chosen device",calls("network.device")[0]["payload"]==dict(id="a"*64,access="readonly"))
    click("测试手机甲")
    click("配对手机")
    eventually(lambda: len(calls("pairing.offer"))==1 and has("换一张码"),"explicit pairing request")
    first_id=page.evaluate("pairQA.offerId")
    check("generated on click", inky(snap("pairing-light"))>3000)
    initial=qr_wait()
    eventually(lambda: bool(initial) and qr_wait()!=initial, "countdown display did not advance",4100)
    check("countdown refreshed", True)
    eventually(lambda: len(calls("pairing.status"))>0,"not polling")
    check("poll only requested QR",all(c["payload"]=={"offerId": first_id} for c in calls("pairing.status")))
    click("换一张码")
    eventually(lambda:len(calls("pairing.offer"))==2 and has("换一张码"),"no replacement QR")
    second_id=page.evaluate("pairQA.offerId")
    check("distinct replacement visible",second_id!=first_id and inky(snap("pairing-renewed"))>3000)
    check("replacement cancels previous QR",any(c["payload"]=={"offerId":first_id} for c in calls("pairing.cancel")))
    click("关闭配对")
    eventually(lambda:any(c["payload"]=={"offerId":second_id} for c in calls("pairing.cancel")),"active QR not cancelled")
    closed("pairing-closed")
    previous = len(calls("pairing.status"))
    page.wait_for_timeout(2350)
    check("poll stopped after close",len(calls("pairing.status"))==previous)

    # Simulate a slow offer. The dialog may disappear before the response.
    page.evaluate("pairQA.delay=1800")
    click("配对手机")
    late_id=page.evaluate("pairQA.offerId")
    click("关闭配对")
    eventually(lambda:any(c["payload"]=={"offerId":late_id} for c in calls("pairing.cancel")),
               "offer received after dialog close was not cancelled")
    check("late response never reopens pairing",not has("换一张码") and not has("关闭配对"))
    page.evaluate("pairQA.delay=25")

    click("配对手机")
    hidden_id=page.evaluate("pairQA.offerId")
    eventually(lambda:has("换一张码"),"offer missing before hide")
    page.evaluate("pairQA.push({event:'visibility_changed',data:{visible:false}})")
    eventually(lambda:not has("关闭配对") and any(c["payload"]=={"offerId":hidden_id}
        for c in calls("pairing.cancel")),"hiding window did not cancel the offer")
    page.evaluate("pairQA.push({event:'visibility_changed',data:{visible:true}})")
    page.wait_for_timeout(430)
    check("showing the window does not reissue",page.evaluate("pairQA.count")==4 and not has("换一张码"))

    # Save a local label, then emulate a session renewal with the same device key.
    click("修改备注")
    snap("edit-name")
    edits = [x for x in labels() if x["role"] in ("INPUT","TEXTAREA") and x["y"]>60]
    assert edits,"missing alias field"
    field=edits[-1]
    page.mouse.click(field["x"]+14,field["y"]+14)
    page.wait_for_timeout(290)
    page.keyboard.press("Control+a")
    page.keyboard.insert_text("隔离备注甲")
    page.wait_for_timeout(250)
    click("保存备注")
    check("rename first only",has("隔离备注甲") and has("测试手机乙"))
    check("alias keyed by stable device identity",
          page.evaluate("localStorage.getItem('ar_device_label_v1_'+'c'.repeat(64))")=="隔离备注甲")
    errors.extend(page.evaluate("pairQA.issues"))
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("()=>window.pairQA.calls.some(x=>x.action==='network.read')")
    page.wait_for_timeout(960)
    page.evaluate("""()=>{const e=document.querySelector('flt-semantics-placeholder');
      if(e){e.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));e.click()}}""")
    page.keyboard.press("Control+3")
    eventually(lambda:has("隔离备注甲"),"alias lost on reload")
    check("rename persists with no renewal offer",not calls("pairing.offer"))
    page.evaluate("""()=>{pairQA.snapshot.devices[0].id='3'.repeat(64);
          pairQA.push({event:'gateway_changed',data:{reason:'renew'}})}""")
    eventually(lambda:len(calls("network.read"))>=2,"no refresh after renewal")
    page.wait_for_timeout(470)
    check("stable key survives rotated session",has("隔离备注甲") and has("测试手机乙"))
    snap("device-renamed")
    click("撤销授权",0)
    page.evaluate("""()=>{pairQA.snapshot.devices[0].id='4'.repeat(64);
          pairQA.push({event:'gateway_changed',data:{reason:'renew'}})}""")
    page.wait_for_timeout(1150)
    click("确认撤销")
    check("stale confirmation cannot revoke successor",not calls("pairing.revoke") and has("设备状态已变化"))
    click("撤销授权",0)
    snap("revoke-dialog")
    check("opening revoke confirmation made no request",has("确认撤销") and not calls("pairing.revoke"))
    click("取消")
    check("cancel leaves devices alone",not calls("pairing.revoke") and has("隔离备注甲"))
    click("撤销授权",0)
    click("确认撤销")
    eventually(lambda:len(calls("pairing.revoke"))==1 and has("共 1 台"),"selected device not removed")
    check("revoke targets only renewed id",
          calls("pairing.revoke")[0]["payload"]=={"id":"4"*64} and has("测试手机乙"))
    check("only revoked device label removed",not page.evaluate("localStorage.getItem('ar_device_label_v1_'+'c'.repeat(64))"))
    page.keyboard.press("Control+1")
    page.wait_for_timeout(480)
    page.keyboard.press("Control+3")
    page.wait_for_timeout(480)

    click("配对手机")
    eventually(lambda:has("换一张码"),"no offer to complete")
    page.evaluate("pairQA.state='paired'")
    eventually(lambda:has("配对成功"),"missing pairing success",7500)
    eventually(lambda:page.evaluate("pairQA.calls.some(x=>x.action==='network.read' && x.at>=pairQA.pairedAt)"),
               "no automatic refresh on paired")
    check("paired auto-refresh via snapshot",page.evaluate("""()=>pairQA.calls.some(x=>
      x.action==='network.read'&&x.at>=pairQA.pairedAt)"""))
    closed("pairing-success")
    click("完成")
    eventually(lambda:has("扫码测试设备"),"paired record not listed")
    check("paired device appeared without manual sync", True)
    check("new transport visible",has("在线 · Android · Tailscale"))
    click("切换到深海")
    eventually(lambda:any(c["payload"]=={"dark":True} for c in calls("host.theme")),"dark mode not sent")
    check("native theme synced",page.evaluate("window.__AGENTRELAY_UI_STATE__.themeMode")=="dark")
    snap("devices-dark")
    page.keyboard.press("Control+0")
    page.wait_for_timeout(450)
    snap("overview-dark")
    page.keyboard.press("Control+3")
    page.wait_for_timeout(470)
    click("配对手机")
    eventually(lambda:has("换一张码"),"dark QR missing")
    snap("pairing-dark")
    page.evaluate("pairQA.state='expired'")
    eventually(lambda:has("过期") or has("失效"),"expiry not displayed")
    check("expired QR cleared",inky(snap("pairing-expired"))<800)
    if has("关闭配对"):
        click("关闭配对")
    click("切换到浅色")
    eventually(lambda:calls("host.theme")[-1]["payload"]=={"dark":False},"light mode not sent")
    check("restored theme",True)
    page.set_viewport_size({"width":854,"height":534})
    snap("devices-narrow")
    click("配对手机")
    eventually(lambda:has("换一张码"),"narrow offer missing")
    snap("pairing-narrow")
    click("关闭配对")
    check("narrow QR can close",not has("换一张码"))
    page.set_viewport_size({"width":2560,"height":1440})
    check("2K settings view",snap("devices-qhd").size==(2560,1440))
    click("配对手机")
    eventually(lambda:has("换一张码"),"2K pairing dialog missing")
    check("2K QR visible",inky(snap("pairing-qhd"))>3000)
    click("关闭配对")
    page.evaluate("pairQA.refuseRevoke=true")
    click("撤销授权",0)
    click("确认撤销")
    page.wait_for_timeout(470)
    check("failed revoke preserves paired device",has("扫码测试设备") and has("测试撤销失败"))
    page.evaluate("pairQA.refuseRevoke=false")
    stop()

    start(offline=True)
    snap("devices-offline")
    check("offline warning visible",has("离线") or has("未连接") or has("未启动"))
    if has("配对手机"):
        click("配对手机")
    check("offline does not request offer",not calls("pairing.offer"))
    stop()
    start(preview=True)
    page.keyboard.press("Control+3")
    page.wait_for_timeout(630)
    snap("devices-preview")
    if has("配对手机"):
        click("配对手机")
    check("preview cannot issue real offer",not calls("pairing.offer"))
    stop()
    check("offline assets, console, strict IPC",not errors)


with sync_playwright() as pw:
    browser=pw.chromium.launch(channel="msedge",headless=True,
                               args=["--disable-background-networking","--disable-extensions","--enable-unsafe-swiftshader"])
    try:
        exercises()
    except Exception as exc:
        errors.append(str(exc)[:300])
        if "page" in globals() and not page.is_closed():
            snap("failure")
            errors.extend(page.evaluate("pairQA.issues"))
        raise
    finally:
        browser.close()
        (out/"report.json").write_text(json.dumps({"checks":checks,"failures":errors},ensure_ascii=False,indent=1),"utf8")
        print("Result",len(checks),"checks",errors,flush=True)
