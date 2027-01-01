"""Exercise the production mobile views with three font scales and three mobile widths."""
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
      fixture.historyPage = () => ({items:[{turnId:'view-turn',item:{type:'userMessage', id:'view-msg',content:[
        {type:'text',text:'请检查图片中的边缘，并确认处理结果。'},{type:'image',url:`data:image/png;base64,${png}`},
      ]}}, {turnId:'view-turn',item:{type:'agentMessage', id:'view-reply',
        text:'图片已收到。原图里有不少噪点，放大后容易把它们误判成边缘。\\n\\n**建议先保留原图**，在副本上做轻度降噪，再对比两张图的轮廓。'
      }}],nextCursor:null,activeTurnId:null});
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

    def check_toggle(header):
        button = page.locator(header + ' .dd-theme-toggle')
        expect(button).to_be_visible()
        expect(button).to_have_css('width', '40px')
        expect(button).to_have_css('height', '40px')
        if page.locator('html').get_attribute('data-theme') == 'dark':
            expect(button).to_have_accessible_name('切换到日间')
            button.click()
        for target, label in [('dark', '切换到深色'), ('light', '切换到日间')]:
            expect(button).to_have_accessible_name(label)
            button.click()
            expect(page.locator('html')).to_have_attribute('data-theme', target)
            assert page.evaluate("localStorage.getItem('agentrelay.theme')") == target
        expect(button).to_have_accessible_name('切换到深色')
        expect(page.locator('.dd-app')).to_have_css('background-color', 'rgb(238, 229, 235)')

    expect(page.locator('.dd-wb-head h1')).to_have_text('工作台')
    check_toggle('.dd-wb-head')
    create = page.locator('.dd-wb-head .dd-create')
    expect(create).to_have_accessible_name('新对话')
    if page.viewport_size['width'] <= 374:
        expect(create.locator('span')).to_be_hidden()
        expect(create).to_have_css('width', '40px')
        expect(create).to_have_css('height', '40px')
    else:
        expect(create.locator('span')).to_be_visible()
    for level in range(5):
        expect(page.locator(f'.dd-use-cell[data-level="{level}"]').first).to_be_visible()
    capture('01-workbench', '.dd-wb-head h1')
    no_clipping('.dd-wb-head, .dd-wb-head h1, .dd-workbench-brand > span, .dd-agent-name, .dd-agent-foot, .dd-use-tiles dt')
    page.get_by_role('button', name='全部对话', exact=True).click()
    capture('02-drawer', '.dd-drawer[data-open=true] h2')
    no_clipping('.dd-drawer-head h2, .dd-provider-filters .dd-chip')
    page.locator('.dd-drawer .dd-thread').filter(has_text='项目评审记录').first.click()
    check_toggle('.dd-chat-top')
    expect(page.get_by_text('建议先保留原图')).to_be_visible()
    capture('03-codex', '.dd-crumb-path b')
    no_clipping('.dd-chat-top, .dd-crumb-path b, .dd-composer-row')
    page.get_by_role('button', name='查看图片：已发送的图片 1').click()
    capture('08-image', '.dd-image-viewer[open]')
    expect(page.locator('.dd-image-viewer[open]')).to_have_css('background-color', 'rgb(11, 11, 14)')
    no_clipping('.dd-image-viewer > header, .dd-image-viewer > header button')
    page.get_by_role('button', name='关闭图片预览').click()
    page.get_by_role('button', name='全部对话', exact=True).click()
    page.locator('.dd-provider-filters').get_by_role('button', name='Antigravity', exact=True).click()
    page.locator('.dd-drawer .dd-thread').filter(has_text='Antigravity 同 ID').first.click()
    capture('04-antigravity', '.dd-crumb-path b')
    no_clipping('.dd-chat-top, .dd-composer-row, .dd-crumb-path b')
    page.get_by_role('button', name='回到工作台').click()
    page.locator('.dd-wb-head').get_by_role('button', name='新对话').click()
    page.get_by_role('dialog', name='新对话').get_by_role('button', name='Codex').click()
    capture('05-new', '.dd-page-bar h1')
    expect(page.locator('.dd-theme-toggle')).to_have_count(0)
    no_clipping('.dd-page-bar h1, .dd-new-chat .dd-model-option')
    page.get_by_role('button', name='回到工作台').click()
    page.get_by_role('button', name='设置').click()
    capture('06-settings', '.dd-settings h1')
    no_clipping('.dd-settings h1, .dd-set-row, .dd-theme-seg, .dd-theme-seg button')
    appearance = page.get_by_role('group', name='外观')
    assert appearance.locator('button').evaluate_all('buttons => buttons.every(b => b.offsetHeight >= 40)')
    appearance.get_by_role('button', name='跟随系统').click()
    for scheme in ['dark', 'light']:
        page.emulate_media(color_scheme=scheme)
        expect(page.locator('html')).to_have_attribute('data-theme', scheme)
    appearance.get_by_role('button', name='深色').click()
    expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
    if page.viewport_size['width'] == 320:
        appearance.get_by_role('button', name='日间银粉').click()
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
    # Supply all five heat levels before the first read, including on reload.
    init += """
    ;(() => {
      const date = new Date();
      date.setMinutes(0, 0, 0);
      const totals = {grossInput:0, cachedInput:0, newInput:0, output:0, calls:0, turns:0};
      const hours = Array.from({length: 105}, (_, i) => {
        const n = [4, 1, 0, 8, 17, 0, 2, 0, 6, 1, 3, 0, 16, 5, 0, 7, 2, 1, 4][i % 19];
        const counts = {grossInput:5200*n, cachedInput:3500*n, newInput:1700*n, output:3500*n, calls:32*n, turns:3*n};
        for (const key of Object.keys(counts)) totals[key] += counts[key];
        return {hour: +date - i * 86400000, ...counts};
      });
      fixture.usageRead = params => params.from ?
        {buckets:[{...hours[0],tool:'antigravity',project:{id:'usage-test',name:'测试项目'},model:'sample'}]} :
        {status:'ready',updatedAt:+date,totals,tools:{antigravity:totals},hours};
    })();
    """
    assets = base64.b64encode(sample_png(192)).decode('ascii')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietFiles, directory=args.dist)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as tools:
                engine = tools.chromium.launch(channel='chrome', headless=True)
                for width in [393, 360, 320]:
                    for scale in [1, 1.15, 1.3]:
                        page = engine.new_page(viewport={'width': width, 'height': 852}, is_mobile=True, has_touch=True)
                        page.add_init_script(init)
                        page.goto(f'http://127.0.0.1:{server.server_port}')
                        expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
                        if width == 320:
                            page.get_by_role('button', name='设置').click()
                            option = page.get_by_role('button', name='日间银粉')
                            option.click()
                            expect(option).to_have_attribute('aria-pressed', 'true')
                            page.reload()
                            expect(page.locator('html')).to_have_attribute('data-theme', 'light')
                            expect(page.locator('.dd-app')).to_have_css('background-color', 'rgb(238, 229, 235)')
                        evidence = args.evidence / f'{width}-{round(scale * 100)}' if args.evidence else None
                        views(page, scale, assets, evidence)
                        print(f'PASS eight mobile views, viewport {width}px, simulated text scale {scale:.0%}', flush=True)
                        page.close()
                engine.close()
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
