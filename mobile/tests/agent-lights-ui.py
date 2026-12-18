"""Exercise the production agent cards with a local, synthetic Capacitor bridge."""
import argparse
import json
import re
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright


class QuietFiles(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


MOCK_STATUS = """((options) => {
  const names = ['getAntigravityStatus', 'listAntigravityConversations', 'readAntigravityQuota',
    'getClaudeStatus', 'listClaudeModels', 'listClaudeConversations'];
  const caps = {list: true, history: true, send: true};
  const now = Date.now();
  const project = {id:'project-test', name:'测试项目', cwd:'E:/Mock/Project'};
  const runtime = {kind:'wsl', key:'synthetic-wsl'};
  const uuid = id => `20000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
  const claudeRows = [
    {id:uuid(31), title:'Claude 待处理会话', project, status:'waiting', updatedAt:new Date(now).toISOString()},
    {id:uuid(32), title:'Claude 运行会话', project, status:'running', updatedAt:new Date(now).toISOString()},
  ];
  const agRows = [
    {id:uuid(21), title:'Antigravity 运行会话 A', project, status:'running', updatedAt:new Date(now).toISOString()},
    {id:uuid(22), title:'Antigravity 运行会话 B', project, status:'running', updatedAt:new Date(now).toISOString()},
  ];
  fixture.authMethod = 'chatgpt';
  fixture.rateLimits = {primary:{usedPercent:25, windowDurationMins:10080},
    ...(options.twoCodexWindows ? {secondary:{usedPercent:0, windowDurationMins:300}} : {})};
  Capacitor.PluginHeaders.find(x => x.name === 'GatewayClient').methods.push(...names.map(name => ({name,rtype:'promise'})));
  const original = Capacitor.nativePromise;
  Capacitor.nativePromise = async (plugin, method, params) => {
    switch (method) {
      case 'connect':
        if (options.neverConnect) return new Promise(() => {});
        break;
      case 'getAntigravityStatus':
        return {provider:'antigravity', status:options.agStatus || 'ready',
          capabilities:options.agStatus === 'unconfigured' ? {list:false} : caps, indexing:options.indexing};
      case 'listAntigravityConversations': return {data:agRows, nextCursor:null, indexing:options.indexing};
      case 'readAntigravityQuota': return {provider:'antigravity', quota:{
        observedAt:new Date(now - (options.stale ? 625_000 : 0)).toISOString(), bars:[
          {label:'Gemini', minutes:300, usedPercent:0}, {label:'Gemini', minutes:10080, usedPercent:10},
        ]}};
      case 'getClaudeStatus': return {provider:'claude', status:options.claudeStatus || 'ready', message:options.claudeMessage,
        capabilities:caps, runtime, ...(options.noClaudeQuota ? {} : {quota:{windows:[
          {window:'five_hour', usedPercent:40, observedAt: now, resetsAt:Math.floor(now / 1000) + 3600},
          {window:'seven_day', usedPercent:0, observedAt: now, resetsAt:Math.floor(now / 1000) + 86400},
        ]}})};
      case 'listClaudeModels': return {provider:'claude', data:[]};
      case 'listClaudeConversations': return {provider:'claude', data:claudeRows, nextCursor:null};
      case 'sendChatFrame':
        if (options.codexOffline && JSON.parse(params.frame).type === 'sync.resume') {
          queueMicrotask(() => fixture.serverFrame({type:'bridge.status',status:'offline'}));
        }
        break;
    }
    return original(plugin, method, params);
  };
})(OPTIONS);"""


def card(page, provider):
    return page.locator(f'.dd-agent[data-provider="{provider}"]')


def expect_link(page, provider, state, label):
    light = card(page, provider).locator('.dd-agent-link')
    expect(light).to_have_attribute('data-state', state)
    expect(light).to_have_text(label)


def capture(page, evidence, name):
    cards = page.locator('.dd-agents')
    expect(cards.locator('.dd-agent')).to_have_count(3)
    assert cards.evaluate("node => node.scrollWidth <= node.clientWidth + 1"), name
    if evidence:
        evidence.mkdir(parents=True, exist_ok=True)
        cards.screenshot(path=evidence / f'{name}.png', animations='disabled')
    print(f'PASS {name}', flush=True)


def expect_strips(page, provider, remaining):
    windows = card(page, provider).locator('.dd-compact-quota-window')
    expect(windows.locator('span:first-child')).to_have_text(['5h', '周'])
    expect(windows.locator('b')).to_have_text(remaining)
    sizes = windows.evaluate_all("""rows => rows.map(row => ({
      width:row.getBoundingClientRect().width, right:row.getBoundingClientRect().right,
      textEnd:row.querySelector('b').getBoundingClientRect().right,
      bar:row.querySelector('.dd-bar')?.getBoundingClientRect().width ?? null,
    }))""")
    assert abs(sizes[0]['width'] - sizes[1]['width']) <= 1
    assert all(row['textEnd'] <= row['right'] + 1 and (row['bar'] is None or row['bar'] >= 12) for row in sizes)


def main():
    here = Path(__file__).resolve().parent
    args = argparse.ArgumentParser()
    args.add_argument('--dist', type=Path, default=here.parent / 'dist')
    args.add_argument('--evidence', type=Path)
    options = args.parse_args()
    base = (here / 'existing-chat-fixture.js').read_text(encoding='utf-8')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietFiles, directory=options.dist)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        address = f'http://127.0.0.1:{server.server_port}'
        try:
            with sync_playwright() as tools:
                engine = tools.chromium.launch(channel='chrome', headless=True)

                def open_case(config, width=360):
                    page = engine.new_page(viewport={'width': width, 'height': 810}, is_mobile=True, has_touch=True)
                    page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(address + '/') else route.abort())
                    page.add_init_script(base + '\n' + MOCK_STATUS.replace('OPTIONS', json.dumps(config)))
                    page.goto(address + '/')
                    expect(page.get_by_role('heading', name='AgentRelay 工作台')).to_be_visible()
                    return page

                page = open_case({}, 393)
                expect_link(page, 'codex', 'connected', '已连接')
                expect_link(page, 'antigravity', 'connected', '已连接')
                expect_link(page, 'claude', 'connected', 'WSL 已就绪')
                for provider, activity, name in [('codex', 'idle', '空闲'), ('antigravity', 'running', '运行中 2'), ('claude', 'waiting', '等你处理 1')]:
                    expect(card(page, provider)).to_have_accessible_name(re.compile(name))
                    expect(card(page, provider).locator('.dd-agent-activity')).to_have_attribute('data-state', activity)
                for item, state in [('项目评审记录', 'idle'), ('Antigravity 运行会话 A', 'running'), ('Claude 待处理会话', 'waiting')]:
                    expect(page.locator('.dd-thread').filter(has_text=item).locator('.dd-activity-dot')).to_have_attribute('data-state', state)
                dot = card(page, 'antigravity').locator('.dd-activity-dot')
                assert dot.evaluate("el => getComputedStyle(el).animationName") != 'none'
                expect(card(page, 'antigravity')).not_to_contain_text('Gemini')
                expect(card(page, 'codex').locator('.dd-quota-row b')).to_have_text('75')
                expect_strips(page, 'antigravity', ['100', '90'])
                expect_strips(page, 'claude', ['60', '100'])
                capture(page, options.evidence, '01-connected-idle-running-waiting')
                page.set_viewport_size({'width': 360, 'height': 810})
                expect_strips(page, 'antigravity', ['100', '90'])
                expect_strips(page, 'claude', ['60', '100'])
                capture(page, options.evidence, '02-compact-quota-360px')
                page.emulate_media(reduced_motion='reduce')
                assert dot.evaluate("el => getComputedStyle(el).animationName") == 'none'
                capture(page, options.evidence, '03-reduced-motion-360px')
                page.clock.install()
                page.evaluate("fixture.connect('offline')")
                page.clock.fast_forward(3200)
                for provider in ('codex', 'antigravity', 'claude'):
                    expect_link(page, provider, 'connecting', '重新连接中')
                capture(page, options.evidence, '04-reconnecting')
                page.clock.fast_forward(13000)
                for provider in ('codex', 'antigravity', 'claude'):
                    expect_link(page, provider, 'offline', '已断开')
                    expect(card(page, provider).locator('.dd-agent-activity')).to_have_count(0)
                capture(page, options.evidence, '05-disconnected')
                page.close()

                page = open_case({'codexOffline': True, 'claudeStatus':'offline', 'claudeMessage':'代理不可用', 'agStatus':'offline'})
                expect_link(page, 'codex', 'offline', '桌面离线')
                expect_link(page, 'antigravity', 'offline', '桌面离线')
                expect_link(page, 'claude', 'offline', '代理不可用')
                expect(page.locator('.dd-agents .dd-agent-activity')).to_have_count(0)
                capture(page, options.evidence, '06-desktop-offline-claude-proxy')
                page.close()

                page = open_case({'claudeStatus':'offline', 'claudeMessage':'请先登录 Claude', 'agStatus':'unconfigured', 'noClaudeQuota':True})
                expect_link(page, 'antigravity', 'disabled', '项目未启用')
                expect_link(page, 'claude', 'offline', '需要登录')
                expect_strips(page, 'claude', ['—', '—'])
                expect(card(page, 'claude').locator('.dd-bar')).to_have_count(0)
                capture(page, options.evidence, '07-login-disabled-and-no-quota')
                page.close()

                page = open_case({'indexing':True, 'stale':True, 'twoCodexWindows':True})
                expect_link(page, 'antigravity', 'connecting', '正在发现对话')
                expect(card(page, 'antigravity').get_by_text('10 分钟前')).to_be_visible()
                expect_strips(page, 'codex', ['100', '75'])
                label = card(page, 'antigravity').locator('.dd-agent-link > span:last-child')
                assert label.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
                capture(page, options.evidence, '08-discovery-stale-and-two-codex-windows')
                page.set_viewport_size({'width': 320, 'height': 810})
                expect(card(page, 'antigravity').locator('.dd-agent-activity-count')).to_be_visible()
                assert label.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
                capture(page, options.evidence, '09-discovery-status-320px')
                page.close()

                engine.close()
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
