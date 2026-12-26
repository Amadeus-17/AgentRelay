"""Synthetic Playwright UI regression for Antigravity background activity across all audit & re-review scenarios."""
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


MOCK_SCRIPT = """((options) => {
  const names = [
    'getAntigravityStatus', 'listAntigravityConversations', 'readAntigravityQuota',
    'readAntigravityMessages', 'readAntigravityUsage', 'getAntigravityControl',
    'sendAntigravityMessage', 'stopAntigravityNext',
    'getClaudeStatus', 'listClaudeModels', 'listClaudeConversations',
  ];
  const caps = { list: true, history: true, send: true, steer: true, stop: true, stopNext: true, queue: true, queueActions: true, approve: true, conversationControl: true };
  const now = Date.now();
  const project = { id: '10000000-0000-4000-8000-000000000001', name: '合成验证项目' };
  const uuid = id => `50000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
  const state = {
    agStatus: options.agStatus || 'ready',
    agRows: options.agRows || [],
    nextCursor: options.nextCursor || null,
    overview: options.overview || null,
    control: options.control || { runState: 'idle', canStop: false, stopUnavailable: 'background_only', models: [], requests: [] },
    sent: [],
    statusCalls: 0,
    listCalls: 0,
    deferredStatus: [],
  };
  const computeActivityVersion = (rows) => {
    const bySession = new Map();
    for (const r of rows) {
      const id = String(r.id || '').toLowerCase();
      if (!id) continue;
      let bucket = 0;
      if (r.status === 'waiting') bucket = 4;
      else if (r.status === 'running') bucket = 3;
      else if (r.backgroundRunning === true || r.backgroundState === 'active') bucket = 2;
      else if (r.backgroundState === 'stale') bucket = 1;
      if (bucket > (bySession.get(id) || 0)) bySession.set(id, bucket);
    }
    const entries = [...bySession.entries()].filter(([, b]) => b > 0)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    if (!entries.length) return '0000000000000000';
    let h1 = 0x811c9dc5;
    let h2 = 0x811c9dc5 ^ 0x9e3779b9;
    for (const [id, bucket] of entries) {
      const token = `${id}:${bucket}\n`;
      for (let i = 0; i < token.length; i++) {
        const code = token.charCodeAt(i);
        h1 ^= code; h1 = Math.imul(h1, 0x01000193);
        h2 ^= code; h2 = Math.imul(h2, 0x85ebca6b);
      }
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
  };
  window.__agBgMock = {
    state,
    computeActivityVersion,
    deferNextStatus() {
      let settle;
      const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
      const entry = {
        promise,
        started: false,
        resolveOffline: () => settle.resolve({
          provider: 'antigravity',
          status: 'offline',
          capabilities: caps,
          conversationCount: state.agRows.length,
          runningCount: 0,
          waitingCount: 0,
          backgroundCount: 0,
          staleBackgroundCount: 0,
          activityVersion: '0000000000000000',
        }),
        rejectError: (msg = 'synthetic delayed status failure') => settle.reject(Object.assign(new Error(msg), { code: 'NETWORK_ERROR' })),
      };
      state.deferredStatus.push(entry);
      return state.deferredStatus.length - 1;
    },
    pushEvent(params) {
      fixture.serverFrame({
        type: 'event',
        method: 'provider/antigravity/conversation/changed',
        provider: 'antigravity',
        params: { provider: 'antigravity', ...params },
      });
    },
    setSnapshot(nextStatus, nextRows, nextOverview, nextCursor = null) {
      state.agStatus = nextStatus;
      state.agRows = nextRows;
      state.overview = nextOverview;
      state.nextCursor = nextCursor;
    },
  };
  fixture.authMethod = 'chatgpt';
  fixture.rateLimits = { primary: { usedPercent: 20, windowDurationMins: 10080 } };
  Capacitor.PluginHeaders.find(x => x.name === 'GatewayClient').methods.push(...names.map(name => ({ name, rtype: 'promise' })));
  const original = Capacitor.nativePromise;
  Capacitor.nativePromise = async (plugin, method, params) => {
    switch (method) {
      case 'getAntigravityStatus': {
        state.statusCalls++;
        const nextDeferred = state.deferredStatus.find(entry => !entry.started);
        if (nextDeferred) {
          nextDeferred.started = true;
          return nextDeferred.promise;
        }
        return {
          provider: 'antigravity',
          status: state.agStatus,
          capabilities: caps,
          ...(state.overview ? state.overview : {}),
        };
      }
      case 'listAntigravityConversations':
        state.listCalls++;
        return {
          provider: 'antigravity',
          data: state.agRows.map(r => ({ project, updatedAt: new Date(now).toISOString(), revision: uuid(900), canSteer: false, ...r })),
          nextCursor: state.nextCursor,
          ...(state.overview ? { activity: state.overview } : {}),
        };
      case 'readAntigravityMessages': {
        const match = state.agRows.find(r => r.id === params.conversationId) || state.agRows[0];
        return {
          provider: 'antigravity',
          conversationId: params.conversationId,
          status: match?.status || 'idle',
          revision: match?.revision || uuid(900),
          canSteer: Boolean(match?.canSteer),
          backgroundRunning: match?.backgroundRunning === true,
          backgroundState: match?.backgroundState ?? null,
          backgroundUpdatedAt: match?.backgroundUpdatedAt ?? null,
          items: [{ id: 'step:0', kind: 'assistant', text: '合成消息内容', createdAt: new Date(now - 5000).toISOString() }],
          nextCursor: null,
        };
      }
      case 'readAntigravityUsage':
        return { provider: 'antigravity', conversationId: params.conversationId, model: null, observedAt: null, lastInvocation: null, quota: null };
      case 'getAntigravityControl':
        return { provider: 'antigravity', conversationId: params.conversationId, revision: uuid(900), ...state.control };
      case 'sendAntigravityMessage':
        state.sent.push(params);
        return { provider: 'antigravity', opId: params.opId, conversationId: params.conversationId, mode: params.mode, status: 'applied' };
      case 'readAntigravityQuota':
        return { provider: 'antigravity', quota: { observedAt: new Date(now).toISOString(), bars: [{ label: 'Gemini', minutes: 300, usedPercent: 10 }, { label: 'Gemini', minutes: 10080, usedPercent: 20 }] } };
      case 'getClaudeStatus':
        return { provider: 'claude', status: 'ready', capabilities: caps, runtime: { kind: 'wsl', key: 'synthetic-wsl' } };
      case 'listClaudeModels':
        return { provider: 'claude', data: [] };
      case 'listClaudeConversations':
        return { provider: 'claude', data: [], nextCursor: null };
    }
    return original(plugin, method, params);
  };
})(OPTIONS);"""


def uuid_str(n: int) -> str:
    return f'50000000-0000-4000-8000-{n:012d}'


def check_no_overflow(page, label: str):
    report = page.evaluate("""() => {
      const cards = document.querySelector('.dd-agents');
      const ag = document.querySelector('.dd-agent[data-provider="antigravity"]');
      const act = ag?.querySelector('.dd-agent-activity');
      const head = document.querySelector('.dd-section-head');
      const agRect = ag?.getBoundingClientRect();
      const actRect = act?.getBoundingClientRect();
      const backdropUsed = Array.from(document.querySelectorAll('.dd-agent, .dd-thread, .dd-agent-activity, .dd-wb-live-pill'))
        .some(el => {
          const bf = getComputedStyle(el).backdropFilter;
          return bf && bf !== 'none';
        });
      return {
        gridOverflow: cards ? cards.scrollWidth > cards.clientWidth + 1 : false,
        headOverflow: head ? head.scrollWidth > head.clientWidth + 1 : false,
        cardOverflow: ag ? ag.scrollWidth > ag.clientWidth + 1 : false,
        pillClipped: agRect && actRect ? actRect.right > agRect.right + 1 : false,
        backdropUsed,
      };
    }""")
    assert not report['gridOverflow'], f'{label}: grid horizontal overflow {report}'
    assert not report['headOverflow'], f'{label}: section head horizontal overflow {report}'
    assert not report['cardOverflow'], f'{label}: card horizontal overflow {report}'
    assert not report['pillClipped'], f'{label}: activity pill clipped {report}'
    assert not report['backdropUsed'], f'{label}: forbidden backdrop-filter on cards/rows {report}'


def main():
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument('--dist', type=Path, default=here.parent / 'dist')
    options = parser.parse_args()
    base = (here / 'existing-chat-fixture.js').read_text(encoding='utf-8')
    fresh_ts = '2099-01-01T00:00:00.000Z'

    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietFiles, directory=options.dist)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        address = f'http://127.0.0.1:{server.server_port}'
        try:
            with sync_playwright() as tools:
                browser = tools.chromium.launch(channel='chrome', headless=True)

                def open_case(cfg, width=393, scale=100, clock=False):
                    page = browser.new_page(viewport={'width': width, 'height': 844}, is_mobile=True, has_touch=True)
                    if clock:
                        page.clock.install()
                    page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(address + '/') else route.abort())
                    page.add_init_script(base + '\n' + MOCK_SCRIPT.replace('OPTIONS', json.dumps(cfg)))
                    page.goto(address + '/')
                    expect(page.get_by_role('heading', name='AgentRelay 工作台')).to_be_visible()
                    if scale != 100:
                        page.evaluate(f"document.documentElement.style.fontSize = '{scale}%'")
                    return page

                # 1 + 6: Core lifecycle (running -> background-only 后台 1 with send enabled & canStop=false -> fullyIdle 空闲)
                lifecycle_id = uuid_str(1)
                page = open_case({
                    'agRows': [{
                        'id': lifecycle_id, 'title': '生命周期验证会话', 'status': 'running', 'canSteer': True,
                        'backgroundRunning': False, 'backgroundState': None, 'backgroundUpdatedAt': None,
                    }],
                    'overview': {'conversationCount': 1, 'runningCount': 1, 'waitingCount': 0, 'backgroundCount': 0, 'staleBackgroundCount': 0},
                })
                ag = page.locator('.dd-agent[data-provider="antigravity"]')
                live_pill = page.locator('.dd-section-head small').first
                expect(ag).to_have_accessible_name(re.compile('运行中 1'))
                expect(live_pill).to_have_text('运行中 1/3')

                # Transition to background-only (fullyIdle=false)
                page.evaluate("""id => window.__agBgMock.pushEvent({
                  conversationId: id, status: 'idle', revision: '50000000-0000-4000-8000-000000000901', canSteer: false,
                  backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: new Date().toISOString(),
                  activity: { conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0 },
                })""", lifecycle_id)
                expect(ag).to_have_accessible_name(re.compile('后台 1'))
                expect(ag.locator('.dd-agent-activity')).to_have_attribute('data-state', 'background')
                expect(live_pill).to_have_text('运行中 1/3')
                thread = page.locator('.dd-thread').filter(has_text='生命周期验证会话')
                expect(thread).to_have_attribute('data-state', 'idle')
                expect(thread).to_have_attribute('data-background', 'active')
                expect(thread).to_contain_text('后台运行')

                page.emulate_media(reduced_motion='reduce')
                assert ag.locator('.dd-activity-dot').evaluate('el => getComputedStyle(el).animationName') == 'none'
                assert thread.locator('.dd-bg-pulse > i').evaluate('el => getComputedStyle(el).animationName') == 'none'
                page.emulate_media(reduced_motion='no-preference')
                check_no_overflow(page, 'lifecycle-background-393')

                # Open chat during background-only: send works (mode='idle'), NO Stop button unlocked!
                page.evaluate("""id => {
                  window.__agBgMock.state.agRows = [{
                    id, title: '生命周期验证会话', status: 'idle', revision: '50000000-0000-4000-8000-000000000901',
                    canSteer: false, backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: new Date().toISOString(),
                  }];
                }""", lifecycle_id)
                thread.click()
                expect(page.get_by_text('后台任务仍在运行', exact=True)).to_be_visible()
                expect(page.get_by_role('button', name='立即停止', exact=True)).to_have_count(0)
                page.get_by_placeholder('发消息…').fill('后台继续发消息')
                page.get_by_role('button', name='发送', exact=True).click()
                page.wait_for_function("() => window.__agBgMock.state.sent.length === 1 && window.__agBgMock.state.sent[0].mode === 'idle'")

                # Return to Workbench and push fullyIdle=true -> switches to 空闲 & 运行中 0/3 (old true cleared!)
                page.get_by_role('button', name='全部对话').click()
                page.get_by_role('button', name='回到工作台').click()
                expect(page.get_by_role('heading', name='AgentRelay 工作台')).to_be_visible()
                page.evaluate("""id => window.__agBgMock.pushEvent({
                  conversationId: id, status: 'idle', revision: '50000000-0000-4000-8000-000000000902', canSteer: false,
                  backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                  activity: { conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0 },
                })""", lifecycle_id)
                expect(ag).to_have_accessible_name(re.compile('空闲'))
                expect(ag.locator('.dd-agent-activity')).to_have_attribute('data-state', 'idle')
                expect(live_pill).to_have_text('运行中 0/3')
                page.close()
                print('PASS lifecycle-running-to-background-to-idle-and-chat-send', flush=True)

                # 3: Foreground + background coexisting (前台 1 · 后台 2) across 320px/393px × 100%/115%/130%
                coexist_cfg = {
                    'agRows': [
                        {'id': uuid_str(10), 'title': '前台任务', 'status': 'running', 'canSteer': True, 'backgroundRunning': False, 'backgroundState': None},
                        {'id': uuid_str(11), 'title': '后台任务甲', 'status': 'idle', 'backgroundRunning': True, 'backgroundState': 'active', 'backgroundUpdatedAt': fresh_ts},
                        {'id': uuid_str(12), 'title': '后台任务乙', 'status': 'idle', 'backgroundRunning': True, 'backgroundState': 'active', 'backgroundUpdatedAt': fresh_ts},
                    ],
                    'overview': {'conversationCount': 3, 'runningCount': 1, 'waitingCount': 0, 'backgroundCount': 2, 'staleBackgroundCount': 0},
                }
                for width in (393, 320):
                    for scale in (100, 115, 130):
                        page = open_case(coexist_cfg, width=width, scale=scale)
                        ag = page.locator('.dd-agent[data-provider="antigravity"]')
                        expect(ag).to_have_accessible_name(re.compile(r'前台 1 · 后台 2'))
                        expect(page.locator('.dd-section-head small').first).to_have_text('运行中 1/3')
                        check_no_overflow(page, f'coexist-{width}px-{scale}%')
                        page.close()
                print('PASS coexist-320-393-scales-100-115-130', flush=True)

                # Re-review P2 #1: Mixed waiting + background card visibility (等你处理 1 · 后台 1) across 320px/393px × 100%/130%
                mixed_wait_cfg = {
                    'agRows': [
                        {'id': uuid_str(15), 'title': '审批会话', 'status': 'waiting', 'backgroundRunning': False, 'backgroundState': None},
                        {'id': uuid_str(16), 'title': '后台并行会话', 'status': 'idle', 'backgroundRunning': True, 'backgroundState': 'active', 'backgroundUpdatedAt': fresh_ts},
                    ],
                    'overview': {'conversationCount': 2, 'runningCount': 0, 'waitingCount': 1, 'backgroundCount': 1, 'staleBackgroundCount': 0},
                }
                for width in (393, 320):
                    for scale in (100, 130):
                        page = open_case(mixed_wait_cfg, width=width, scale=scale)
                        ag = page.locator('.dd-agent[data-provider="antigravity"]')
                        expect(ag).to_have_accessible_name(re.compile(r'等你处理 1 · 后台 1'))
                        expect(ag.locator('.dd-agent-activity')).to_have_attribute('data-state', 'waiting')
                        expect(ag.locator('.dd-agent-activity')).to_have_attribute('data-compound', 'true')
                        expect(page.locator('.dd-section-head small').first).to_have_text('运行中 1/3')
                        check_no_overflow(page, f'mixed-wait-bg-{width}px-{scale}%')
                        page.close()
                print('PASS mixed-waiting-and-background-320-393', flush=True)

                # 7 + Re-review P1 #2: Stale/aged background AND legacy 0.6.85 missing-timestamp marker -> top bar shows 待核实!
                for case_name, row_cfg, ov_cfg in [
                    ('stale-aged', {
                        'id': uuid_str(20), 'title': '过旧后台会话', 'status': 'idle',
                        'backgroundRunning': False, 'backgroundState': 'stale',
                        'backgroundUpdatedAt': '2026-12-26T00:00:00.000Z',
                    }, {'conversationCount': 1, 'runningCount': 0, 'waitingCount': 0, 'backgroundCount': 0, 'staleBackgroundCount': 1}),
                    ('legacy-no-ts', {
                        'id': uuid_str(21), 'title': '旧网关无时间后台会话', 'status': 'idle',
                        'backgroundRunning': True,
                    }, None),
                ]:
                    for width in (393, 320):
                        for scale in (100, 130):
                            page = open_case({'agRows': [row_cfg], 'overview': ov_cfg}, width=width, scale=scale)
                            ag = page.locator('.dd-agent[data-provider="antigravity"]')
                            live_pill = page.locator('.dd-section-head small').first
                            expect(ag).to_have_accessible_name(re.compile('上次有后台，待核实'))
                            expect(ag.locator('.dd-agent-activity')).to_have_attribute('data-state', 'stale')
                            expect(live_pill).to_have_text('运行中 0/3 · 待核实')
                            expect(live_pill).to_have_attribute('data-live', 'stale')
                            expect(page.locator('.dd-thread').filter(has_text=row_cfg['title'])).to_contain_text('上次有后台，待核实')
                            check_no_overflow(page, f'{case_name}-{width}px-{scale}%')
                            page.close()
                print('PASS stale-and-legacy-no-timestamp-top-overview-320-393', flush=True)

                # Re-review P1 #1: Dropped conversation/changed auto-converges via status poll (NO WS events!)
                sole_id = uuid_str(25)
                page = open_case({
                    'agRows': [{
                        'id': sole_id, 'title': '丢事件自愈会话', 'status': 'idle',
                        'backgroundRunning': True, 'backgroundState': 'active', 'backgroundUpdatedAt': fresh_ts,
                    }],
                    'overview': {'conversationCount': 1, 'runningCount': 0, 'waitingCount': 0, 'backgroundCount': 1, 'staleBackgroundCount': 0},
                }, clock=True)
                ag = page.locator('.dd-agent[data-provider="antigravity"]')
                live_pill = page.locator('.dd-section-head small').first
                expect(ag).to_have_accessible_name(re.compile('后台 1'))
                expect(page.locator('.dd-thread').filter(has_text='丢事件自愈会话')).to_contain_text('后台运行')

                # 1) Sole session switches bg 1 -> fg 1 WITHOUT any conversation/changed event!
                page.evaluate("""id => {
                  window.__agBgMock.setSnapshot('ready', [{
                    id, title: '丢事件自愈会话', status: 'running', canSteer: true,
                    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                  }], { conversationCount: 1, runningCount: 1, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0 });
                }""", sole_id)
                page.clock.fast_forward(21_000)
                expect(ag).to_have_accessible_name(re.compile('运行中 1'))
                expect(ag).not_to_have_accessible_name(re.compile('后台'))
                expect(live_pill).to_have_text('运行中 1/3')
                expect(page.locator('.dd-thread').filter(has_text='丢事件自愈会话')).to_contain_text('运行中')

                # Next matching status poll must NOT trigger redundant list refreshes!
                lists_before_stable = page.evaluate('window.__agBgMock.state.listCalls')
                page.clock.fast_forward(21_000)
                lists_after_stable = page.evaluate('window.__agBgMock.state.listCalls')
                assert lists_after_stable == lists_before_stable, f'Unexpected redundant list refresh: {lists_before_stable} -> {lists_after_stable}'

                # 2) Sole session switches fg 1 -> waiting 1 WITHOUT WS event!
                page.evaluate("""id => {
                  window.__agBgMock.setSnapshot('ready', [{
                    id, title: '丢事件自愈会话', status: 'waiting', canSteer: false,
                    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                  }], { conversationCount: 1, runningCount: 0, waitingCount: 1, backgroundCount: 0, staleBackgroundCount: 0 });
                }""", sole_id)
                page.clock.fast_forward(21_000)
                expect(ag).to_have_accessible_name(re.compile('等你处理 1'))
                expect(page.locator('.dd-thread').filter(has_text='丢事件自愈会话')).to_contain_text('等你处理')

                # 3) Sole session ends -> 0 WITHOUT WS event -> Workbench, Recent Threads AND Drawer all converge to idle!
                page.evaluate("""id => {
                  window.__agBgMock.setSnapshot('ready', [{
                    id, title: '丢事件自愈会话', status: 'idle', canSteer: false,
                    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                  }], { conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0 });
                }""", sole_id)
                page.clock.fast_forward(21_000)
                expect(ag).to_have_accessible_name(re.compile('空闲'))
                expect(live_pill).to_have_text('运行中 0/3')
                recent_row = page.locator('.dd-threads .dd-thread').filter(has_text='丢事件自愈会话')
                expect(recent_row).to_have_attribute('data-state', 'idle')
                expect(recent_row).not_to_contain_text('后台运行')
                expect(recent_row).not_to_contain_text('运行中')
                # Check Drawer also converged!
                page.get_by_role('button', name='全部对话').click()
                drawer_row = page.locator('aside.dd-drawer .dd-thread').filter(has_text='丢事件自愈会话')
                expect(drawer_row).to_have_attribute('data-state', 'idle')
                expect(drawer_row).not_to_contain_text('后台运行')
                expect(drawer_row).not_to_contain_text('运行中')
                page.close()
                print('PASS dropped-event-auto-reconciles-workbench-recent-and-drawer', flush=True)

                # Re-review P2 #3: Boundary stale background + native control running/canStop=true/requests MUST NOT unlock Stop or approval!
                stale_chat_id = uuid_str(28)
                page = open_case({
                    'agRows': [{
                        'id': stale_chat_id, 'title': '过旧后台禁停边界', 'status': 'idle',
                        'revision': uuid_str(928), 'canSteer': False,
                        'backgroundRunning': False, 'backgroundState': 'stale',
                        'backgroundUpdatedAt': '2026-12-26T00:00:00.000Z',
                    }],
                    'overview': {'conversationCount': 1, 'runningCount': 0, 'waitingCount': 0, 'backgroundCount': 0, 'staleBackgroundCount': 1},
                    'control': {
                        'runState': 'running', 'canStop': True, 'models': [],
                        'requests': [{
                            'requestId': 'req-stale-1',
                            'method': 'item/commandExecution/requestApproval',
                            'params': {'threadId': stale_chat_id, 'turnId': uuid_str(928), 'command': 'echo stale'},
                        }],
                    },
                })
                page.locator('.dd-thread').filter(has_text='过旧后台禁停边界').click()
                expect(page.get_by_placeholder('发消息…')).to_be_visible()
                expect(page.get_by_role('button', name='立即停止', exact=True)).to_have_count(0)
                expect(page.get_by_role('region', name='等待中的审批')).to_have_count(0)
                page.get_by_placeholder('发消息…').fill('过旧状态仍可正常发送')
                page.get_by_role('button', name='发送', exact=True).click()
                page.wait_for_function("() => window.__agBgMock.state.sent.length === 1 && window.__agBgMock.state.sent[0].mode === 'idle'")
                page.close()
                print('PASS stale-boundary-never-unlocks-stop-or-approval', flush=True)

                # 8: Offline + reconnect snapshot clearing old true
                page = open_case({
                    'agRows': [{
                        'id': uuid_str(30), 'title': '重连清理会话', 'status': 'idle',
                        'backgroundRunning': True, 'backgroundState': 'active', 'backgroundUpdatedAt': fresh_ts,
                    }],
                    'overview': {'conversationCount': 1, 'runningCount': 0, 'waitingCount': 0, 'backgroundCount': 1, 'staleBackgroundCount': 0},
                })
                ag = page.locator('.dd-agent[data-provider="antigravity"]')
                expect(ag).to_have_accessible_name(re.compile('后台 1'))
                page.evaluate("""id => {
                  window.__agBgMock.setSnapshot('ready', [{
                    id, title: '重连清理会话', status: 'idle', backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                  }], { conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0 });
                  fixture.connect('offline');
                }""", uuid_str(30))
                page.evaluate("fixture.connect('connected')")
                expect(ag).to_have_accessible_name(re.compile('空闲'))
                expect(page.locator('.dd-section-head small').first).to_have_text('运行中 0/3')
                page.close()
                print('PASS offline-reconnect-snapshot-clears-old-true', flush=True)

                # 9: Page-2 background session (30 idle rows on page 1, nextCursor != null, global overview says backgroundCount=1)
                page1_idle = [
                    {'id': uuid_str(100 + i), 'title': f'首批空闲会话 {i}', 'status': 'idle', 'backgroundRunning': False, 'backgroundState': None}
                    for i in range(30)
                ]
                page = open_case({
                    'agRows': page1_idle,
                    'nextCursor': 'cursor-page-2',
                    'overview': {'conversationCount': 35, 'runningCount': 0, 'waitingCount': 0, 'backgroundCount': 1, 'staleBackgroundCount': 0},
                })
                ag = page.locator('.dd-agent[data-provider="antigravity"]')
                expect(ag).to_have_accessible_name(re.compile('后台 1'))
                expect(page.locator('.dd-section-head small').first).to_have_text('运行中 1/3')
                page.close()
                print('PASS page-2-background-session-global-count', flush=True)

                # Re-review2 Case A (P1): Delayed offline AND error status responses ignored after newer live WS event, while fresh real offline applies
                delayed_id = uuid_str(401)
                page = open_case({
                    'agRows': [{
                        'id': delayed_id, 'title': '延迟乱序验证会话', 'status': 'idle',
                        'backgroundRunning': False, 'backgroundState': None, 'backgroundUpdatedAt': None,
                    }],
                    'overview': {
                        'conversationCount': 1, 'runningCount': 0, 'waitingCount': 0,
                        'backgroundCount': 0, 'staleBackgroundCount': 0, 'activityVersion': '0000000000000000',
                    },
                })
                ag = page.locator('.dd-agent[data-provider="antigravity"]')
                live_pill = page.locator('.dd-section-head small').first
                expect(ag).to_have_accessible_name(re.compile('已连接.*空闲'))
                expect(live_pill).to_have_text('运行中 0/3')

                # Queue a delayed offline getAntigravityStatus and trigger it via visibilitychange
                page.evaluate("""() => {
                  window.__delayedOfflineIdx = window.__agBgMock.deferNextStatus();
                  document.dispatchEvent(new Event('visibilitychange'));
                }""")
                page.wait_for_function("() => window.__agBgMock.state.deferredStatus[window.__delayedOfflineIdx]?.started === true")

                # While offline response is in flight, push newer live WS running event + updated running list
                page.evaluate("""id => {
                  const nextRows = [{
                    id, title: '延迟乱序验证会话', status: 'running', canSteer: true,
                    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                  }];
                  const nextOv = {
                    conversationCount: 1, runningCount: 1, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0,
                    activityVersion: window.__agBgMock.computeActivityVersion(nextRows),
                  };
                  window.__agBgMock.setSnapshot('ready', nextRows, nextOv);
                  window.__agBgMock.pushEvent({
                    conversationId: id, status: 'running', canSteer: true, historyChanged: true,
                    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                    activity: nextOv,
                  });
                }""", delayed_id)
                expect(ag).to_have_accessible_name(re.compile('已连接.*运行中 1'))
                expect(live_pill).to_have_text('运行中 1/3')
                recent_delayed = page.locator('.dd-threads .dd-thread').filter(has_text='延迟乱序验证会话')
                expect(recent_delayed).to_contain_text('运行中')

                # Release the delayed offline response and wait >= 1.5s -> MUST stay 已连接 / 运行中 1/3 / row 运行中!
                page.evaluate("() => window.__agBgMock.state.deferredStatus[window.__delayedOfflineIdx].resolveOffline()")
                page.wait_for_timeout(1600)
                expect(ag).to_have_accessible_name(re.compile('已连接.*运行中 1'))
                expect(ag).not_to_have_accessible_name(re.compile('桌面离线'))
                expect(live_pill).to_have_text('运行中 1/3')
                expect(recent_delayed).to_contain_text('运行中')
                page.get_by_role('button', name='全部对话').click()
                expect(page.locator('aside.dd-drawer .dd-thread').filter(has_text='延迟乱序验证会话')).to_contain_text('运行中')
                page.locator('aside.dd-drawer').get_by_role('button', name='关闭').click()

                # Delayed ERROR rejection after newer live WS event -> ALSO ignored!
                page.evaluate("""id => {
                  window.__delayedErrorIdx = window.__agBgMock.deferNextStatus();
                  document.dispatchEvent(new Event('visibilitychange'));
                }""", delayed_id)
                page.wait_for_function("() => window.__agBgMock.state.deferredStatus[window.__delayedErrorIdx]?.started === true")
                page.evaluate("""id => {
                  const nextOv = window.__agBgMock.state.overview;
                  window.__agBgMock.pushEvent({
                    conversationId: id, status: 'running', canSteer: true,
                    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                    activity: nextOv,
                  });
                  window.__agBgMock.state.deferredStatus[window.__delayedErrorIdx].rejectError('delayed network timeout');
                }""", delayed_id)
                page.wait_for_timeout(1600)
                expect(ag).to_have_accessible_name(re.compile('已连接.*运行中 1'))
                expect(live_pill).to_have_text('运行中 1/3')
                expect(recent_delayed).to_contain_text('运行中')

                # Subsequent fresh REAL offline check DOES transition cleanly to 桌面离线 / 运行中 0/3!
                page.evaluate("""id => {
                  window.__agBgMock.setSnapshot('offline', [{
                    id, title: '延迟乱序验证会话', status: 'idle', canSteer: false,
                    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                  }], {
                    conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0,
                    activityVersion: '0000000000000000',
                  });
                  document.dispatchEvent(new Event('visibilitychange'));
                }""", delayed_id)
                expect(ag).to_have_accessible_name(re.compile('桌面离线'))
                expect(live_pill).to_have_text('运行中 0/3')
                expect(recent_delayed).not_to_contain_text('运行中')
                page.get_by_role('button', name='全部对话').click()
                expect(page.locator('aside.dd-drawer .dd-thread').filter(has_text='延迟乱序验证会话')).not_to_contain_text('运行中')
                page.locator('aside.dd-drawer').get_by_role('button', name='关闭').click()

                # While already offline, receiving a live WS running event triggers a fresh check() and heals back to ready immediately
                page.evaluate("""id => {
                  const healedRows = [{
                    id, title: '延迟乱序验证会话', status: 'running', canSteer: true,
                    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                  }];
                  const healedOv = {
                    conversationCount: 1, runningCount: 1, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0,
                    activityVersion: window.__agBgMock.computeActivityVersion(healedRows),
                  };
                  window.__agBgMock.setSnapshot('ready', healedRows, healedOv);
                  window.__agBgMock.pushEvent({
                    conversationId: id, status: 'running', canSteer: true,
                    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
                    activity: healedOv,
                  });
                }""", delayed_id)
                expect(ag).to_have_accessible_name(re.compile('已连接.*运行中 1'))
                expect(live_pill).to_have_text('运行中 1/3')
                expect(recent_delayed).to_contain_text('运行中')
                page.close()
                print('PASS rereview2-case-a-delayed-offline-and-error-ignored-then-real-offline-applies', flush=True)

                # Re-review2 Case B (P2): Same global count (backgroundCount: 1) but active session swapped QA 5 -> QA 6 without WS event
                qa5_id = uuid_str(505)
                qa6_id = uuid_str(506)
                page = open_case({
                    'agRows': [
                        {'id': qa5_id, 'title': 'QA 5', 'status': 'idle', 'backgroundRunning': True, 'backgroundState': 'active', 'backgroundUpdatedAt': fresh_ts},
                        {'id': qa6_id, 'title': 'QA 6', 'status': 'idle', 'backgroundRunning': False, 'backgroundState': None, 'backgroundUpdatedAt': None},
                    ],
                    'overview': {
                        'conversationCount': 2, 'runningCount': 0, 'waitingCount': 0, 'backgroundCount': 1, 'staleBackgroundCount': 0,
                    },
                }, clock=True)
                # Populate initial activityVersion matching QA 5 on mock so subsequent polls compare accurately
                page.evaluate("""() => {
                  window.__agBgMock.state.overview.activityVersion = window.__agBgMock.computeActivityVersion(window.__agBgMock.state.agRows);
                }""")
                # Advance 1 poll so syncedOverviewRef has QA 5's activityVersion (0 extra list refreshes because loadedActivityVersion matches!)
                lists_before_sync = page.evaluate('window.__agBgMock.state.listCalls')
                page.clock.fast_forward(21_000)
                assert page.evaluate('window.__agBgMock.state.listCalls') == lists_before_sync, 'Matching activityVersion should trigger 0 extra list refreshes'

                ag = page.locator('.dd-agent[data-provider="antigravity"]')
                live_pill = page.locator('.dd-section-head small').first
                recent_qa5 = page.locator('.dd-threads .dd-thread').filter(has_text='QA 5')
                recent_qa6 = page.locator('.dd-threads .dd-thread').filter(has_text='QA 6')
                expect(ag).to_have_accessible_name(re.compile('后台 1'))
                expect(live_pill).to_have_text('运行中 1/3')
                expect(recent_qa5).to_contain_text('后台运行')
                expect(recent_qa6).not_to_contain_text('后台运行')

                # Swap QA 5 -> QA 6 background (backgroundCount stays 1, activityVersion changes, NO WS event!)
                lists_before_swap = page.evaluate('window.__agBgMock.state.listCalls')
                page.evaluate("""([id5, id6, ts]) => {
                  const nextRows = [
                    { id: id5, title: 'QA 5', status: 'idle', backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null },
                    { id: id6, title: 'QA 6', status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: ts },
                  ];
                  const nextOv = {
                    conversationCount: 2, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0,
                    activityVersion: window.__agBgMock.computeActivityVersion(nextRows),
                  };
                  window.__agBgMock.setSnapshot('ready', nextRows, nextOv);
                }""", [qa5_id, qa6_id, fresh_ts])
                page.clock.fast_forward(21_000)
                expect(ag).to_have_accessible_name(re.compile('后台 1'))
                expect(live_pill).to_have_text('运行中 1/3')
                expect(recent_qa5).not_to_contain_text('后台运行')
                expect(recent_qa6).to_contain_text('后台运行')
                expect(recent_qa6).to_have_attribute('data-background', 'active')
                lists_after_swap = page.evaluate('window.__agBgMock.state.listCalls')
                assert lists_after_swap == lists_before_swap + 1, f'Expected exactly 1 list refresh on QA 5 -> QA 6 swap: {lists_before_swap} -> {lists_after_swap}'

                # Verify Drawer also moved from QA 5 to QA 6
                page.get_by_role('button', name='全部对话').click()
                expect(page.locator('aside.dd-drawer .dd-thread').filter(has_text='QA 5')).not_to_contain_text('后台运行')
                expect(page.locator('aside.dd-drawer .dd-thread').filter(has_text='QA 6')).to_contain_text('后台运行')
                page.locator('aside.dd-drawer').get_by_role('button', name='关闭').click()

                # Next 20s poll triggers 0 extra list refreshes
                page.clock.fast_forward(21_000)
                assert page.evaluate('window.__agBgMock.state.listCalls') == lists_after_swap, 'Stable QA 6 poll should trigger 0 extra list refreshes'
                page.close()
                print('PASS rereview2-case-b-same-count-qa5-to-qa6-swap-reconciles-once', flush=True)

                # Re-review2 Case C (P2, separate from missing-timestamp stale test): Legacy 0.6.85 (no overview) with fresh stopped runtime.lastEvent + backgroundRunning=true
                legacy_poll_id = uuid_str(601)
                page = open_case({
                    'agRows': [{
                        'id': legacy_poll_id, 'title': '旧网关新鲜后台会话', 'status': 'idle',
                        'backgroundRunning': True,
                        'runtime': {'startedAt': None, 'lastEvent': {'kind': 'stopped', 'at': fresh_ts}},
                    }],
                    'overview': None,
                }, clock=True)
                ag = page.locator('.dd-agent[data-provider="antigravity"]')
                live_pill = page.locator('.dd-section-head small').first
                recent_legacy = page.locator('.dd-threads .dd-thread').filter(has_text='旧网关新鲜后台会话')
                expect(ag).to_have_accessible_name(re.compile('后台 1'))
                expect(live_pill).to_have_text('运行中 1/3')
                expect(recent_legacy).to_contain_text('后台运行')

                # Server clears backgroundRunning WITHOUT WS event -> 20s poll clears Workbench card, top pill, Recent & Drawer!
                page.evaluate("""([id, ts]) => {
                  window.__agBgMock.setSnapshot('ready', [{
                    id, title: '旧网关新鲜后台会话', status: 'idle',
                    backgroundRunning: false,
                    runtime: { startedAt: null, lastEvent: { kind: 'stopped', at: ts } },
                  }], null);
                }""", [legacy_poll_id, fresh_ts])
                page.clock.fast_forward(21_000)
                expect(ag).to_have_accessible_name(re.compile('空闲'))
                expect(live_pill).to_have_text('运行中 0/3')
                expect(recent_legacy).not_to_contain_text('后台运行')
                page.get_by_role('button', name='全部对话').click()
                expect(page.locator('aside.dd-drawer .dd-thread').filter(has_text='旧网关新鲜后台会话')).not_to_contain_text('后台运行')
                page.locator('aside.dd-drawer').get_by_role('button', name='关闭').click()

                # Once idle, next 20s poll performs 0 extra list refreshes!
                lists_idle_legacy = page.evaluate('window.__agBgMock.state.listCalls')
                page.clock.fast_forward(21_000)
                assert page.evaluate('window.__agBgMock.state.listCalls') == lists_idle_legacy, 'Idle legacy 0.6.85 poll should trigger 0 extra list refreshes'
                page.close()

                # Case C2: Foreground visibilitychange resume clears legacy 0.6.85 后台 1 immediately!
                legacy_resume_id = uuid_str(602)
                page = open_case({
                    'agRows': [{
                        'id': legacy_resume_id, 'title': '旧网关回前台自愈会话', 'status': 'idle',
                        'backgroundRunning': True,
                        'runtime': {'startedAt': None, 'lastEvent': {'kind': 'stopped', 'at': fresh_ts}},
                    }],
                    'overview': None,
                })
                ag = page.locator('.dd-agent[data-provider="antigravity"]')
                live_pill = page.locator('.dd-section-head small').first
                recent_resume = page.locator('.dd-threads .dd-thread').filter(has_text='旧网关回前台自愈会话')
                expect(ag).to_have_accessible_name(re.compile('后台 1'))
                expect(live_pill).to_have_text('运行中 1/3')
                expect(recent_resume).to_contain_text('后台运行')

                # Go background, clear server marker without WS event, then resume foreground (visibilitychange -> visible)
                page.evaluate("""([id, ts]) => {
                  let hidden = true;
                  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
                  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
                  document.dispatchEvent(new Event('visibilitychange'));
                  window.__agBgMock.setSnapshot('ready', [{
                    id, title: '旧网关回前台自愈会话', status: 'idle',
                    backgroundRunning: false,
                    runtime: { startedAt: null, lastEvent: { kind: 'stopped', at: ts } },
                  }], null);
                  hidden = false;
                  document.dispatchEvent(new Event('visibilitychange'));
                }""", [legacy_resume_id, fresh_ts])
                expect(ag).to_have_accessible_name(re.compile('空闲'))
                expect(live_pill).to_have_text('运行中 0/3')
                expect(recent_resume).not_to_contain_text('后台运行')
                page.get_by_role('button', name='全部对话').click()
                expect(page.locator('aside.dd-drawer .dd-thread').filter(has_text='旧网关回前台自愈会话')).not_to_contain_text('后台运行')
                page.close()
                print('PASS rereview2-case-c-legacy-0685-poll-and-visibility-resume-clear', flush=True)

                browser.close()
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
