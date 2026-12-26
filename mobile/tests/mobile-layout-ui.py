"""Exercise the production mobile views with three font scales and two narrow widths."""
import argparse
import base64
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from composer_images import sample_png
from playwright.sync_api import expect, sync_playwright


class QuietFiles(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


def views(page, scale, assets, evidence):
    page.evaluate("""scale => {
      function adjust(rules) {
        for (const rule of rules) {
          if (rule.style) {
            for (const key of [...rule.style].filter(key => /--dd-(?:title|nav|section|body|detail)-size/.test(key))) {
              const size = rule.style.getPropertyValue(key);
              rule.style.setProperty(key, size.replace(/([0-9.]+)px/g, (_, value) => `${Number(value) * scale}px`));
            }
            const size = rule.style.fontSize;
            if (size?.includes('px')) rule.style.fontSize = size.replace(/([0-9.]+)px/g, (_, value) => `${Number(value) * scale}px`);
          }
          if (rule.cssRules) adjust(rule.cssRules);
        }
      }
      for (const sheet of document.styleSheets) adjust(sheet.cssRules);
    }""", scale)
    page.evaluate("""png => {
      fixture.historyPage = () => ({items:[
        {turnId:'view-turn',item:{type:'userMessage', id:'view-msg',content:[
          {type:'text',text:'请检查图片中的边缘，并确认处理结果。'},{type:'image',url:`data:image/png;base64,${png}`},
        ]}},
        {turnId:'view-turn',item:{type:'agentMessage', id:'view-reply',text:[
          'Reviewing Anti Thread Software Issues — 已完成构建包与链接检查：',
          'http://192.168.31.188:4556/downloads/AgentRelay-0.7.0-release-arm64-v8a-signed.apk',
          '```ts\\nexport function clampTextZoom(scale: number): number {\\n  return Math.min(108, Math.max(100, Math.round(scale * 100)));\\n}\\n```',
        ].join('\\n\\n')}},
      ],nextCursor:null,activeTurnId:null});
      const data={grossInput:20800,cachedInput:14000,newInput:6800,output:14050,calls:1280,turns:120};
      const date=new Date(); date.setMinutes(0,0,0);
      fixture.usageRead = params => params.from ? {buckets:[{hour:+date,tool:'antigravity',project:{id:'usage-test',name:'测试项目'},model:'sample',...data}]} :
        {status:'ready',updatedAt:+date,totals:data,tools:{antigravity:data,codex:data},hours:[{hour:+date,...data}]};
    }""", assets)

    def capture(name, check):
        expect(page.locator(check).first).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1"), name
        if evidence is not None:
            evidence.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=evidence / (name + '.png'), animations='disabled')

    def no_clipping(selector):
        failures = page.locator(selector).evaluate_all("""els => els.filter(el => el.getClientRects().length &&
          (el.scrollWidth > el.clientWidth + 2 || el.getBoundingClientRect().right > innerWidth + 1)).map(el => el.textContent)""")
        assert not failures, (selector, failures)

    expect(page.locator('.dd-wb-head h1')).to_have_text('工作台')
    capture('01-workbench', '.dd-wb-head h1')
    no_clipping('.bl-fab, .dd-wb-head h1, .dd-workbench-brand > span, .dd-agent-name, .dd-agent-foot, .dd-use-tiles dt')
    page.get_by_role('button', name='全部对话', exact=True).click()
    capture('02-drawer', '.dd-drawer[data-open=true] h2')
    no_clipping('.dd-drawer-head h2, .dd-provider-filters .dd-chip')
    page.locator('.dd-drawer .dd-thread').filter(has_text='项目评审记录').first.click()
    capture('03-codex', '.dd-crumb-path b')
    no_clipping('.dd-chat-top, .dd-crumb-path b, .dd-chrome-model, .dd-composer')
    expect(page.locator('.dd-code-head')).to_be_visible()
    expect(page.locator('.dd-code-copy')).to_be_visible()
    assert page.locator('.dd-md a').evaluate_all('els => els.every(el => el.getBoundingClientRect().right <= innerWidth + 1)')
    page.get_by_role('button', name='查看图片：已发送的图片 1').click()
    capture('08-image', '.dd-image-viewer[open]')
    no_clipping('.dd-image-viewer > header, .dd-image-viewer > header button')
    page.get_by_role('button', name='关闭图片预览').click()
    page.get_by_role('button', name='全部对话', exact=True).click()
    page.locator('.dd-drawer .dd-thread').filter(has_text='Antigravity 同 ID').first.click()
    capture('04-antigravity', '.dd-crumb-path b')
    no_clipping('.dd-chat-top, .dd-crumb-path b, .dd-chrome-model, .dd-composer')
    # Realistic long-English-title regression check (1-line clamp inside 44px chrome pill, zero overflow/overlap)
    page.evaluate("""() => {
      const b = document.querySelector('.dd-crumb-path b');
      if (b) b.textContent = 'Reviewing Anti Thread Software Issues';
    }""")
    capture('04b-long-title', '.dd-crumb-path b')
    no_clipping('.dd-chat-top, .dd-crumb-path b, .dd-chrome-model, .dd-composer')
    assert page.locator('.dd-crumb.dd-chrome-pill').evaluate("""pill => {
      const pillBox = pill.getBoundingClientRect();
      const titleBox = pill.querySelector('.dd-crumb-path b').getBoundingClientRect();
      const metaBox = pill.querySelector('.dd-crumb-meta').getBoundingClientRect();
      return pillBox.height <= 45 &&
        titleBox.top >= pillBox.top &&
        titleBox.bottom <= metaBox.top + 2 &&
        metaBox.bottom <= pillBox.bottom + 1 &&
        titleBox.right <= pillBox.right + 1;
    }""")
    page.get_by_role('button', name='全部对话', exact=True).click()
    page.get_by_role('complementary', name='全部对话').get_by_role('button', name='回到工作台', exact=True).click()
    page.get_by_role('button', name='新对话', exact=True).click()
    chooser = page.get_by_role('dialog').filter(has_text='新建对话')
    expect(chooser).to_be_visible()
    chooser.get_by_role('button', name='Codex', exact=True).click()
    capture('05-new', '.dd-page-bar h1')
    no_clipping('.dd-page-bar h1, .dd-new-chat .dd-model-option')
    page.get_by_role('button', name='回到工作台').click()
    page.get_by_role('button', name='设置').click()
    capture('06-settings', '.dd-settings h1')
    no_clipping('.dd-settings h1, .dd-set-row')
    page.get_by_role('button', name='返回工作台').click()
    page.get_by_role('button', name='打开用量统计').click()
    capture('07-usage', '.dd-use-page h1')
    no_clipping('.dd-use-page h1, .dd-use-months, .dd-use-tiles dt, .dd-use-tiles dd')


def main():
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument('--dist', type=Path, default=here.parent / 'dist')
    parser.add_argument('--evidence', type=Path)
    args = parser.parse_args()
    source = (here / 'existing-chat-fixture.js').read_text(encoding='utf-8') + '\n' + (here / 'multi-provider-fixture.js').read_text(encoding='utf-8')
    init = 'window.deskDuoSyntheticConversationId="20000000-0000-4000-8000-000000000001";\n' + source
    assets = base64.b64encode(sample_png(192)).decode('ascii')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietFiles, directory=args.dist)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as tools:
                engine = tools.chromium.launch(channel='chrome', headless=True)
                for width in [393, 320]:
                    for scale in [1, 1.15, 1.3]:
                        page = engine.new_page(viewport={'width': width, 'height': 852}, is_mobile=True, has_touch=True)
                        page.add_init_script(init)
                        page.goto(f'http://127.0.0.1:{server.server_port}')
                        evidence = args.evidence / f'{width}-{int(scale * 100)}' if args.evidence else None
                        views(page, scale, assets, evidence)
                        print(f'PASS eight mobile views, viewport {width}px, simulated text scale {scale:.0%}', flush=True)
                        page.close()
                engine.close()
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
