"""Offline desktop image-composer checks. Only synthetic images and in-page RPC calls.

python tests/desktop-images.py --web build/web --out <directory>
"""
import argparse
import base64
import json
import mimetypes
from pathlib import Path
import runpy
import struct
from urllib.parse import unquote, urlsplit
import zlib

from playwright.sync_api import sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("desktop-flutter-ui.py")))
parser = argparse.ArgumentParser()
parser.add_argument("--web", default="build/web", type=Path)
parser.add_argument("--out", type=Path, required=True)
options = parser.parse_args()
web, out = options.web.resolve(), options.out.resolve()
out.mkdir(exist_ok=True, parents=True)
assert (web / "main.dart.js").exists() and (web / "composer-images.js").exists()
snapshot, details = base["build_mock_state"]()
errors, passed = [], []


def png(r, g, b, width=68, height=52):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    rows = b"".join(b"\0" + b"".join(
        bytes((r, g, b)) if (x-y) % 31 < 18 else bytes((r//2, g//2, b//2))
        for x in range(width)) for y in range(height))
    return (b"\x89PNG\r\n\x1a\n" +
            chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) +
            chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


images = [png(42, 102, 216), png(228, 95, 58), png(12, 162, 124)]
encoded = [base64.b64encode(data).decode("ascii") for data in images]


def route(r):
    uri = urlsplit(r.request.url)
    if uri.scheme != "https" or uri.netloc != "agentrelay.local" or not uri.path.startswith("/desktop-ui/"):
        errors.append("not a local asset: " + uri.netloc)
        r.abort()
        return
    doc = (web / unquote(uri.path[len("/desktop-ui/"):])).resolve()
    if web not in doc.parents or not doc.is_file():
        errors.append("missing asset: " + doc.name)
        r.abort()
        return
    content_type = {".ttf": "font/ttf", ".wasm": "application/wasm", ".js": "text/javascript"}.get(
        doc.suffix, mimetypes.guess_type(str(doc))[0] or "application/octet-stream")
    r.fulfill(status=200, content_type=content_type, body=doc.read_bytes())


mock = """(() => {
const fixture = window.imQA = """ + json.dumps({
    "snapshot": snapshot, "details": details, "scan": base["MOCK_DISCOVERY"], "sent": [],
    "overrides": {}, "events": []
}, ensure_ascii=False) + """;
const listeners = new Set();
window.chrome = window.chrome || {};
Object.defineProperty(window.chrome, 'webview', {value:{
  addEventListener(type, fn){listeners.add(fn)},
  removeEventListener(type, fn){listeners.delete(fn)},
  postMessage(msg) {
    const {id,action,payload} = typeof msg === "string"?JSON.parse(msg):msg;
    let result={ok:true};
    if(action==="host.info") result={mode:"webview2",gatewayRunning:true,gatewayOnline:true};
    if(action==="workbench.snapshot") result=fixture.snapshot;
    if(action==="apps.scan") result=fixture.scan;
    if(action==="workbench.taskDetail"){
      const k=[payload.agent,payload.scope||"",payload.id].join("|");
      result=fixture.details[k]||{...fixture.snapshot.tasks.find(t=>t.identityKey===k),messages:[],ok:true}
    }
    if(action==="workbench.send"||action==="workbench.stop"){
      fixture.sent.push({action,payload});
      result=fixture.fail?{ok:false,code:'state_changed',error:'模拟拒绝'}:{
        ok:true,receipt:{agent:payload.agent,id:payload.id,opId:payload.opId,scope:payload.scope,
          status:fixture.pending?'pending':'accepted',at:new Date().toISOString()}
      }
    }
    const cloned = JSON.parse(JSON.stringify({id,ok:true,data:result}));
    setTimeout(()=>listeners.forEach(cb=>cb({data:cloned})), fixture.overrides[action] || 18);
  }
}});
})();"""


def check(name, assertion):
    assert assertion, name
    print("PASS", name, flush=True)
    passed.append(name)


def click(page, label):
    loc = page.locator('flt-semantics[role=button],flt-semantics[role=menuitem]').filter(has_text=label).first
    if not loc.count():
        loc = page.locator(f'flt-semantics[aria-label*="{label}"]').first
    rect = loc.bounding_box(timeout=4500)
    assert rect is not None, label
    page.mouse.click(rect["x"]+rect["width"]/2,rect["y"]+rect["height"]/2)
    page.wait_for_timeout(470)


def snap(page, label):
    page.mouse.move(0, 0)
    page.wait_for_timeout(340)
    page.screenshot(path=out / (label + ".png"))
    labels = page.evaluate("""()=>Array.from(document.querySelectorAll('flt-semantics,textarea,input'))
      .map(e=>[e.ariaLabel||e.innerText||'',e.role||e.tagName,Math.round(e.getBoundingClientRect().x),Math.round(e.getBoundingClientRect().y)])
      .filter(x=>x[0])""")
    (out / (label + ".json")).write_text(json.dumps(labels, ensure_ascii=False), "utf8")


def attach(page, method, data, mime="image/png", name="图.png"):
    if method == "pick":
        click(page, "会话操作")
        snap(page, "adder")
        with page.expect_file_chooser(timeout=4200) as fc:
            click(page, "添加图片")
        fc.value.set_files({"name": name, "mimeType": mime, "buffer": data})
    else:
        # Isolated browser event payload, no system clipboard access or real files.
        page.evaluate("""({method, mime, name, content})=>{
          const dt = new DataTransfer();
          const b = Uint8Array.from(atob(content), c=>c.charCodeAt(0));
          dt.items.add(new File([b],name,{type:mime}));
          if(method==='paste'){
            const ev = new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true});
            (document.activeElement||document).dispatchEvent(ev);
            if(!ev.defaultPrevented)throw new Error('image paste not consumed');
          }else{
            for(const type of ['dragenter','dragover','drop']){
              const ev=new DragEvent(type,{dataTransfer:dt,bubbles:true,cancelable:true});
              document.dispatchEvent(ev);
              if(!ev.defaultPrevented)throw new Error(type+' not consumed');
            }
          }
        }""", dict(method=method, mime=mime, name=name, content=base64.b64encode(data).decode("ascii")))
    page.wait_for_timeout(540)


def chips(page):
    return page.evaluate("""()=>Array.from(document.querySelectorAll('flt-semantics[role=button]'))
          .filter(e=>(e.ariaLabel||e.innerText||'').includes('移除图片')).length""")


def run(page):
    page.goto("https://agentrelay.local/desktop-ui/index.html", wait_until="domcontentloaded")
    page.wait_for_function("()=>window.__AGENTRELAY_UI_STATE__?.uiEngine || document.querySelector('flutter-view')")
    page.wait_for_timeout(1900)
    page.evaluate("""()=>{const e=document.querySelector('flt-semantics-placeholder');
      if(e){e.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));e.click()}}""")
    page.wait_for_timeout(620)
    click(page, "修复登录重复提交")
    snap(page, "before")
    attach(page, "pick", images[0])
    snap(page, "picked")
    check("plus file picker", chips(page) == 1)
    attach(page, "paste", images[1])
    check("pasted image", chips(page) == 2)
    attach(page, "drop", images[2])
    snap(page, "three")
    check("dropped image", chips(page) == 3)
    click(page, "预览图片 1")
    snap(page, "preview")
    check("image viewer opens", page.get_by_role("button", name="关闭", exact=True).count() > 0 or
          page.locator('flt-semantics[role=button]').filter(has_text="关闭").count()>0)
    page.keyboard.press("Escape")
    page.wait_for_timeout(450)
    click(page, "移除图片 2")
    check("remove individual", chips(page) == 2)
    click(page, "验证离线包发布签名脚本")
    check("no cross-session leak", chips(page) == 0)
    click(page, "修复登录重复提交")
    check("restore chips", chips(page) == 2)
    page.evaluate("imQA.fail=true")
    page.mouse.click(531, page.locator('textarea').last.bounding_box()['y'] + 12)
    page.wait_for_function("()=>document.activeElement.tagName==='TEXTAREA'",timeout=3000)
    page.wait_for_timeout(180)
    page.keyboard.insert_text("第一行，请看图。" * 9)
    page.wait_for_timeout(250)
    page.keyboard.press("Shift+Enter")
    page.wait_for_timeout(300)
    page.keyboard.insert_text("第二行，两个图。")
    snap(page, "long")
    page.keyboard.press("Enter")
    page.wait_for_timeout(710)
    snap(page, "reject")
    sent = page.evaluate("imQA.sent")
    check("one submission", len(sent) == 1 and sent[0]["action"] == "workbench.send")
    payload = sent[0]["payload"]
    print("Captured input", repr(payload.get("text")), flush=True)
    check("exact Codex destination", payload["id"] == "task-running" and payload["mode"] == "steer")
    check("attachment order & byte identity", payload.get("images") == [
        {"mimeType": "image/png", "data": encoded[0]},
        {"mimeType": "image/png", "data": encoded[2]}
    ])
    check("Chinese multiline", payload["text"].replace("\r", "") == "第一行，请看图。" * 9 + "\n第二行，两个图。")
    check("retry keeps attachments", chips(page) == 2)
    page.evaluate("imQA.fail=false")
    page.keyboard.press("Enter")
    page.wait_for_timeout(800)
    check("accepted clears attachments", chips(page) == 0 and page.evaluate("imQA.sent.length") == 2)
    attach(page, "drop", images[1])
    page.keyboard.press("Enter")
    page.wait_for_timeout(900)
    sent = page.evaluate("imQA.sent")
    check("image-only send", len(sent) == 3 and sent[-1]["action"] == "workbench.send" and
          sent[-1]["payload"]["text"] == "" and sent[-1]["payload"]["images"][0]["data"] == encoded[1])
    check("image-only receipt clears", chips(page)==0)
    attach(page, "paste", b"not an actual PNG")
    snap(page, "invalid")
    check("invalid image rejected", chips(page)==0 and
          "文件内容与图片格式不匹配" in (out/"invalid.json").read_text("utf8"))
    page.evaluate("""()=>{
      const decode=window.createImageBitmap.bind(window);
      window.createImageBitmap=(file)=>new Promise((resolve,reject)=>{
        window.imQA.releaseDecode=()=>decode(file).then(resolve,reject);
      });
    }""")
    attach(page, "drop", images[0])
    page.wait_for_function("()=>!!window.imQA.releaseDecode")
    click(page, "验证离线包发布签名脚本")
    page.evaluate("imQA.releaseDecode()")
    page.wait_for_timeout(560)
    check("no stale attachment in another task", chips(page)==0)
    click(page, "修复登录重复提交")
    check("stale decode dropped", chips(page)==0)
    check("no hidden resubmission",page.evaluate("imQA.sent.length")==3)
    check("no console errors", not errors)


with sync_playwright() as pw:
    browser = base["launch_chromium_browser"](pw)
    page = browser.new_page(viewport={"width": 1280, "height": 800}, locale="zh-CN",
                            service_workers="block", color_scheme="light")
    page.on("pageerror", lambda e: errors.append(str(e)[:200]))
    page.on("console", lambda e: errors.append(e.text[:160]) if e.type == "error" else None)
    page.route("**/*", route)
    page.add_init_script(script=mock)
    try:
        run(page)
    except Exception:
        snap(page, "bug")
        raise
    finally:
        print("Checks",len(passed),"Errors",errors)
        (out/"report.json").write_text(json.dumps(dict(checks=passed,errors=errors),ensure_ascii=False),"utf8")
        browser.close()
