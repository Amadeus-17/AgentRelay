"""Phase 3 Butler V2 End-to-End Playwright verification (strictly synthetic, never touches real threads or live gateway).

Covers:
1. Golden Flow: Chat A -> open Butler via idle pet tap -> list [1:B, 2:C] -> draft B -> cancel ->
   "发给第 2 条" (C) -> drop offline -> click 确认发送 -> queued_local (手机待发, NOT 电脑已接收) ->
   restore network -> ONLY C receives exactly 1 delivery (accepted, A & B receive 0), receipt excluded from next turn previous[].
2. Pre-confirm /api/butler/verify invalidation: C deleted before confirm -> 0 deliveries sent to C,
   receipt shows 发送失败 + 目标会话已失效，未发送，草稿已保留, draft preserved.
3. Busy-state inline <ButlerDockTrigger> @ 320px & 393px × 100% & 130%:
   measures outer & content textarea width, zero clipping, >=2px hit separation from +, zero Stop overlap;
   idle short-tap opens Butler, long-press opens Quick Sheet, vertical swipe aborts tap;
   explicit hide/snooze hides BOTH perched pet & inline trigger while + -> 问问管家 remains available.
4. New Mobile + Old Gateway compat (no protocolVersion -> openedFrom NOT sent as pinned),
   single context bar (explicitPin A vs openedFrom B), distinct actionable errors
   (413 text_too_long != "图片太大", 502 auth_required, 502 quota_exceeded).
5. Da Fei Yu skin <-> persona sync: first switch updates actual Flash style payload,
   user-customized tone preserved untouched + dismissible sync pill, pet picker never mutates style.
"""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright


class QuietFiles(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


MULTI_THREAD_FIXTURE = r"""
(() => {
  const listeners = new Map();
  let origin = 'http://100.64.0.1:4556';
  let phase = 'connected';
  const emit = (name, value) => { for (const h of listeners.get(name) ?? []) h(value); };
  const frame = value => emit('chatFrame', { frame: JSON.stringify(value) });
  const state = () => ({ phase, name: '开发电脑', origin, route: 'tailscale' });
  const threads = [
    { id: 'thread-a', name: '论文主会话', cwd: 'E:/Projects/Paper', projectName: 'Paper', updatedAt: 300, status: { type: 'idle' } },
    { id: 'thread-b', name: '图表排版', cwd: 'E:/Projects/Paper', projectName: 'Paper', updatedAt: 200, status: { type: 'idle' } },
    { id: 'thread-c', name: '第六章核对', cwd: 'E:/Projects/Paper', projectName: 'Paper', updatedAt: 100, status: { type: 'idle' } },
  ];
  const turns = { 'thread-a': null, 'thread-b': null, 'thread-c': null };
  const fixture = window.v2Fixture = {
    origin,
    threads,
    turns,
    calls: [],
    butlerCalls: [],
    verifyCalls: [],
    mode: 'v2', // 'v2' | 'legacy'
    invalidTargets: new Set(),
    nextAskError: null,
    serverFrame: frame,
    connect(next) {
      phase = next;
      emit('connection', state());
    },
    setTurn(threadId, turnId) {
      turns[threadId] = turnId;
      if (turnId) {
        frame({ type: 'event', method: 'turn/started', params: { threadId, turn: { id: turnId } } });
      } else {
        frame({ type: 'event', method: 'turn/completed', params: { threadId, turn: { id: 'done', items: [] } } });
      }
    },
    requestApproval(threadId, reqId) {
      frame({
        type: 'server.request',
        requestId: reqId,
        method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId: turns[threadId] || 't-run', command: 'echo test', availableDecisions: ['accept', 'decline'] },
      });
    },
  };

  function handleRpc(msg) {
    fixture.calls.push(msg);
    if (msg.type === 'sync.resume') {
      frame({ type: 'sync.ready', epoch: 'v2-epoch', sequence: 0, resumed: true });
      return;
    }
    if (msg.type !== 'rpc') return;
    let result = {};
    if (msg.method === 'getAuthStatus') result = { authMethod: 'apikey' };
    if (msg.method === 'thread/resume') {
      const t = threads.find(row => row.id === msg.params.threadId);
      result = { thread: t ? { id: t.id, name: t.name } : undefined };
    }
    if (msg.method === 'turn/start') {
      const tid = msg.params.threadId;
      turns[tid] = 'turn-' + tid + '-' + fixture.calls.length;
      result = { turn: { id: turns[tid] } };
      frame({ type: 'event', method: 'turn/started', params: { threadId: tid, turn: result.turn } });
    }
    if (msg.method === 'turn/steer') {
      result = { turn: { id: msg.params.expectedTurnId || 'steer-ok' } };
    }
    if (msg.method === 'thread/queue/add') {
      result = { queued: true };
    }
    if (msg.method === 'turn/interrupt') {
      turns[msg.params.threadId] = null;
      frame({ type: 'event', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, items: [] } } });
    }
    frame({ type: 'rpc.result', id: msg.id, result });
  }

  const methods = {
    GatewayClient: ['connect','resumeConnection','restorePairing','disconnect','listThreads','readHistory','readHistoryImage','readHistoryDocument','listCodexModels','readCodexModelDefaults','sendChatFrame','setVisibleThread','readLocalUsage','networkDiagnostics'],
    RelayButler: ['prepare','listen','finish','ask','release'],
    App: ['getInfo'],
    Network: [],
    BackgroundNotifications: ['getState','setEnabled','setPersistentConnection','requestNotificationPermission'],
  };
  window.androidBridge = {};
  window.Capacitor = {
    PluginHeaders: Object.entries(methods).map(([name, names]) => ({
      name,
      methods: [...names, 'removeListener'].map(n => ({ name: n, rtype: 'promise' })).concat({ name: 'addListener', rtype: 'callback' }),
    })),
    nativeCallback(_plugin, _method, options, handler) {
      const group = listeners.get(options.eventName) ?? [];
      group.push(handler);
      listeners.set(options.eventName, group);
      return Promise.resolve(String(group.length));
    },
    async nativePromise(plugin, method, params) {
      if (plugin === 'RelayButler') {
        if (method === 'ask') {
          if (params.mode === 'status') {
            if (fixture.mode === 'legacy') return { available: true };
            return {
              available: true,
              protocolVersion: 2,
              capabilities: {
                viewId: true, splitContext: true, verifyTarget: true,
                errorCodes: true, blockers: true, brief: true, localStatus: true,
              },
            };
          }
          if (params.mode === 'sync') return { kind: 'sync', count: threads.length };
          if (params.mode === 'clear') return { ok: true };
          if (params.mode === 'verify') {
            fixture.verifyCalls.push(params);
            if (phase !== 'connected' || fixture.verifyNetworkError) {
              throw Object.assign(new Error('network_error'), { code: 'network_error' });
            }
            const t = params.target;
            if (!t || fixture.invalidTargets.has(t.id)) {
              return { ok: false, reason: 'not_found' };
            }
            const found = threads.find(row => row.id === t.id);
            if (!found) return { ok: false, reason: 'not_found' };
            return { ok: true, target: { agent: 'codex', id: found.id, title: found.name, project: found.projectName, updatedAt: found.updatedAt * 1000, state: 'idle' } };
          }
          fixture.butlerCalls.push(params);
          if (fixture.nextAskError) {
            const errSpec = fixture.nextAskError;
            fixture.nextAskError = null;
            throw Object.assign(new Error(errSpec.message || errSpec.code), { code: errSpec.code });
          }
          const srcB = { agent: 'codex', id: 'thread-b', title: '图表排版', project: 'Paper', updatedAt: Date.now(), state: 'idle' };
          const srcC = { agent: 'codex', id: 'thread-c', title: '第六章核对', project: 'Paper', updatedAt: Date.now(), state: 'idle' };
          if (params.text.includes('哪些线程在跑') || params.intentHint?.kind === 'status') {
            return {
              kind: 'reply',
              reply: '当前有 2 条相关线程：[1] 图表排版，[2] 第六章核对。',
              sources: [srcB, srcC],
              viewId: 'view_BC_123456',
            };
          }
          if (params.text.includes('给 B 拟稿') || params.text.includes('图表排版')) {
            return {
              kind: 'draft',
              index: 0,
              options: [srcB],
              text: '请先核对图表排版',
            };
          }
          if (params.text === '再列一次') {
            return new Promise(resolve => { fixture.publishNext = () => resolve({
              kind: 'reply', reply: '新的顺序', sources: [srcC,srcB], viewId:'view_CB_123456'
            }); });
          }
          if (params.text.includes('第 2 条')) {
            if (params.activeViewId === 'view_CB_123456') {
              return {kind:'draft',index:0,options:[srcB],text:'请检查排版'};
            }
            if (params.activeViewId !== 'view_BC_123456') {
              return { kind: 'reply', reply: 'VIEW_ID_MISSING_OR_MISMATCH', sources: [] };
            }
            return {
              kind: 'draft',
              index: 0,
              options: [srcC],
              text: '请核对第六章公式与编号',
            };
          }
          return { kind: 'reply', reply: '收到：' + params.text, sources: [] };
        }
        return {};
      }
      if (plugin === 'BackgroundNotifications') return { enabled: false, persistentConnection: false, permission: 'granted', running: false, connected: false, activeTasks: 0, pendingApprovals: 0 };
      if (method === 'setVisibleThread') return {};
      if (method === 'restorePairing' || method === 'connect' || method === 'resumeConnection' || method === 'disconnect') return state();
      if (method === 'getInfo') return { version: '0.7.4-test' };
      if (method === 'listThreads') return { data: threads, nextCursor: null };
      if (method === 'readHistory') {
        const tid = params.threadId;
        return {
          items: [{ turnId: 'prev-' + tid, item: { id: 'msg-' + tid, type: 'agentMessage', text: '历史内容：' + tid } }],
          nextCursor: null,
          activeTurnId: turns[tid] ?? null,
        };
      }
      if (method === 'listCodexModels') return {
        data: [{ model: 'gpt-6.2-astra', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
        complete: true, nextCursor: null, generation: 'm1', fetchedAt: 1,
      };
      if (method === 'sendChatFrame') { queueMicrotask(() => handleRpc(JSON.parse(params.frame))); }
      return {};
    },
  };
})();
"""


def run_golden_flow_and_verify(browser, port, scenario='normal'):
    page = browser.new_page(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
    page.set_default_timeout(6000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.add_init_script(MULTI_THREAD_FIXTURE)
    page.goto(f'http://127.0.0.1:{port}')

    # 1. Open Chat A (论文主会话)
    page.locator('.dd-thread').filter(has_text='论文主会话').first.click()
    expect(page.locator('.dd-crumb-path b')).to_have_text('论文主会话')

    # Open Butler via short-tap on perched ComposerPet!
    pet = page.locator('.dd-pet-body')
    expect(pet).to_be_visible()
    pet.click()

    dialog = page.locator('.bl')
    expect(dialog).to_be_visible()
    dialog.get_by_role('button', name='在这台手机上启用', exact=True).click()
    expect(dialog.locator('.bl-pinned-bar')).to_contain_text('当前来源')
    expect(dialog.locator('.bl-pinned-bar')).to_contain_text('论文主会话')

    # 2. Query status list -> returns [1: B, 2: C] with viewId='view_BC_123456'
    dialog.get_by_role('button', name='哪些线程在跑？', exact=True).click()
    expect(dialog.locator('.bl-source')).to_have_count(2)
    call1 = page.evaluate('v2Fixture.butlerCalls[0]')
    assert call1.get('openedFrom', {}).get('id') == 'thread-a', call1
    assert call1.get('openedFrom', {}).get('fresh') is True, call1
    assert 'explicitPin' not in call1 and 'pinned' not in call1, call1
    assert call1.get('intentHint', {}).get('kind') == 'status', call1

    if scenario == 'closed':
        field = dialog.locator('footer textarea')
        field.fill('再列一次')
        dialog.get_by_role('button', name='提问', exact=True).click()
        page.wait_for_function('() => !!v2Fixture.publishNext')
        dialog.get_by_role('button', name='返回', exact=True).click()
        expect(dialog).to_have_count(0)
        page.evaluate('v2Fixture.publishNext()')
        page.wait_for_function("() => new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))")
        pet.click()
        expect(dialog.locator('.bl-source').last).to_contain_text('图表排版')
        field.fill('发给第 2 条')
        dialog.get_by_role('button', name='提问', exact=True).click()
        expect(dialog.locator('.bl-draft-card')).to_contain_text('图表排版')
        assert page.evaluate('v2Fixture.butlerCalls.at(-1).activeViewId') == 'view_CB_123456'
        print('PASS closed list: displayed order and active view agree')
        page.close()
        return

    # 3. Draft for B -> then click 取消
    field = dialog.locator('footer textarea')
    field.fill('给 B 拟稿')
    dialog.get_by_role('button', name='提问', exact=True).click()
    expect(dialog.locator('.bl-draft-card')).to_be_visible()
    call2 = page.evaluate('v2Fixture.butlerCalls[1]')
    assert call2.get('openedFrom', {}).get('fresh') is False, call2
    assert call2.get('activeViewId') == 'view_BC_123456', call2
    dialog.get_by_role('button', name='取消', exact=True).click()
    expect(dialog.locator('.bl-draft-card')).to_have_count(0)

    # 4. Say "发给第 2 条" -> activeViewId MUST still be 'view_BC_123456' -> draft for C!
    field.fill('发给第 2 条')
    dialog.get_by_role('button', name='提问', exact=True).click()
    expect(dialog.locator('.bl-draft-card')).to_be_visible()
    call3 = page.evaluate('v2Fixture.butlerCalls[2]')
    assert call3.get('activeViewId') == 'view_BC_123456', call3
    expect(dialog.locator('.bl-draft-card')).to_contain_text('第六章核对')

    # Select / verify C first
    dialog.get_by_role('button', name='核对原会话', exact=True).click()
    confirm_btn = dialog.get_by_role('button', name='确认发送', exact=True)
    expect(confirm_btn).to_be_enabled()

    if scenario == 'verify_timeout':
        page.evaluate('v2Fixture.verifyNetworkError=true')
        confirm_btn.click()
        expect(dialog.locator('.bl-receipt-card').last).to_contain_text('发送失败')
        expect(dialog.locator('.bl-draft-card textarea')).to_have_value('请核对第六章公式与编号')
        assert page.evaluate("v2Fixture.calls.filter(c => ['turn/start','turn/steer','thread/queue/add'].includes(c.method)).length") == 0
        print('PASS no dispatch when verify alone fails')
        page.close()
        return

    # 5. Drop network offline right before confirming!
    page.evaluate("v2Fixture.connect('offline')")
    confirm_btn.click()

    # Butler MUST stay OPEN, show 手机待发 (NOT 电脑已接收!), zero retry button, 0 deliveries yet!
    expect(dialog).to_be_visible()
    receipt = dialog.locator('.bl-receipt-card').last
    expect(receipt).to_be_visible()
    expect(receipt).to_contain_text('手机待发')
    expect(receipt).not_to_contain_text('电脑已接收')
    expect(receipt.get_by_role('button', name='重试')).to_have_count(0)
    expect(receipt.get_by_role('button', name='重发')).to_have_count(0)
    expect(receipt.get_by_role('button', name='查看原会话', exact=True)).to_be_visible()
    assert page.evaluate("v2Fixture.calls.filter(c => c.method === 'turn/start').length") == 0

    if scenario == 'deleted_offline':
        page.evaluate("v2Fixture.invalidTargets.add('thread-c');v2Fixture.connect('connected')")
        expect(receipt).to_contain_text('发送失败')
        assert page.evaluate("v2Fixture.verifyCalls.map(v=>v.target.id)") == ['thread-c']
        assert page.evaluate("v2Fixture.calls.filter(c=>['turn/start','turn/steer','thread/queue/add'].includes(c.method)).length") == 0
        print('PASS missing target on reconnect stays unsent')
        page.close()
        return

    # 6. Restore network -> outbox flushes -> ONLY C receives exactly 1 delivery -> receipt updates to 电脑已接收!
    page.evaluate("v2Fixture.connect('connected')")
    page.wait_for_function("() => v2Fixture.calls.filter(c => c.method === 'turn/start').length === 1")
    expect(receipt).to_contain_text('电脑已接收')
    assert page.evaluate('v2Fixture.verifyCalls.map(v => v.target.id)') == ['thread-c']
    starts = page.evaluate("v2Fixture.calls.filter(c => c.method === 'turn/start')")
    assert len(starts) == 1, starts
    assert starts[0]['params']['threadId'] == 'thread-c', starts
    assert starts[0]['params']['input'][0]['text'] == '请核对第六章公式与编号', starts

    # 7. Next turn MUST exclude delivery_receipt from previous[]!
    field.fill('好的谢谢')
    dialog.get_by_role('button', name='提问', exact=True).click()
    page.wait_for_function('() => v2Fixture.butlerCalls.length === 4')
    prev_sent = page.evaluate('v2Fixture.butlerCalls[3].previous || []')
    assert all('电脑已接收' not in p and '手机待发' not in p and '已请求向' not in p for p in prev_sent), prev_sent

    # 8. Golden Flow part 2: C deleted/invalidated on /api/butler/verify right before confirm!
    # Complete C's prior turn so C is idle again, then re-trigger draft for C while online
    page.evaluate("v2Fixture.setTurn('thread-c', null)")
    field.fill('发给第 2 条')
    dialog.get_by_role('button', name='提问', exact=True).click()
    expect(dialog.locator('.bl-draft-card')).to_be_visible()
    confirm_btn2 = dialog.get_by_role('button', name='确认发送', exact=True)
    expect(confirm_btn2).to_be_enabled()
    # Invalidate C on /api/butler/verify right before clicking confirm
    page.evaluate("v2Fixture.invalidTargets.add('thread-c')")
    confirm_btn2.click()
    page.wait_for_function('() => v2Fixture.verifyCalls.length >= 2')
    # Verify 0 additional deliveries sent to C!
    assert page.evaluate("v2Fixture.calls.filter(c => c.method === 'turn/start').length") == 1
    fail_receipt = dialog.locator('.bl-receipt-card').last
    expect(fail_receipt).to_contain_text('发送失败')
    expect(fail_receipt).to_contain_text('目标会话已失效，未发送，草稿已保留')
    # Draft text MUST still be preserved in the draft textarea!
    expect(dialog.locator('.bl-draft-card textarea')).to_have_value('请核对第六章公式与编号')

    assert not errors, errors
    page.close()
    print('PASS Golden Flow (offline queued_local -> reconnect 1 delivery to C -> verify invalidation blocks send)', flush=True)


def run_busy_entry_and_gestures(browser, port):
    measurements = []
    for width in (320, 393):
        for scale in (1.0, 1.3):
            page = browser.new_page(viewport={'width': width, 'height': 810}, is_mobile=True, has_touch=True)
            page.set_default_timeout(6000)
            page.add_init_script(MULTI_THREAD_FIXTURE)
            page.goto(f'http://127.0.0.1:{port}')
            if scale != 1.0:
                page.evaluate("""scale => {
                  for (const sheet of document.styleSheets) {
                    const adjust = rules => {
                      for (const rule of rules) {
                        if (rule.style?.fontSize?.includes('px')) {
                          rule.style.fontSize = rule.style.fontSize.replace(/([0-9.]+)px/g, (_, v) => `${Number(v) * scale}px`);
                        }
                        if (rule.cssRules) adjust(rule.cssRules);
                      }
                    };
                    adjust(sheet.cssRules);
                  }
                }""", scale)

            page.locator('.dd-thread').filter(has_text='论文主会话').first.click()
            expect(page.locator('.dd-pet-body')).to_be_visible()
            expect(page.locator('.dd-butler-dock-trigger')).to_have_count(0)

            # On first pass (393 x 100%), test gestures: vertical swipe aborts, short-tap opens Butler, long-press opens Quick Sheet
            if width == 393 and scale == 1.0:
                box = page.locator('.dd-pet-body').bounding_box()
                cx, cy = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
                # Vertical swipe (>8px) aborts tap
                page.mouse.move(cx, cy)
                page.mouse.down()
                page.mouse.move(cx, cy - 20)
                page.mouse.up()
                expect(page.locator('.bl')).to_have_count(0)
                # Long press (500ms) opens Quick Sheet (NOT Butler)
                page.mouse.move(cx, cy)
                page.mouse.down()
                page.wait_for_timeout(520)
                page.mouse.up()
                expect(page.get_by_role('dialog', name='桌面小宠')).to_be_visible()
                expect(page.locator('.bl')).to_have_count(0)
                page.get_by_role('button', name='关闭选择面板').click()
                # Short tap opens Butler
                page.mouse.click(cx, cy)
                expect(page.locator('.bl')).to_be_visible()
                page.locator('.bl').get_by_role('button', name='返回', exact=True).click()
                expect(page.locator('.bl')).to_have_count(0)

            # Enter busy state: running
            page.evaluate("v2Fixture.setTurn('thread-a', 'run-busy-1')")
            trigger = page.locator('.dd-butler-dock-trigger')
            expect(trigger).to_be_visible()
            expect(page.locator('.dd-pet-rail')).to_have_attribute('data-hidden', 'true')

            # Measure geometry, hit separation from +, zero Stop overlap, zero clipping
            metrics = page.evaluate("""() => {
              const composer = document.querySelector('.dd-composer');
              const plus = document.querySelector('.dd-composer-plus').getBoundingClientRect();
              const btn = document.querySelector('.dd-butler-dock-trigger');
              const btnBox = btn.getBoundingClientRect();
              const stop = document.querySelector('.dd-send').getBoundingClientRect();
              const ta = document.querySelector('.dd-composer textarea');
              const taBox = ta.getBoundingClientRect();
              const taStyle = getComputedStyle(ta);
              const padL = parseFloat(taStyle.paddingLeft) || 0;
              const padR = parseFloat(taStyle.paddingRight) || 0;
              const afterStyle = getComputedStyle(btn, '::after');
              const leftExpand = Math.abs(parseFloat(afterStyle.left) || 0);
              const hitGap = (btnBox.left - leftExpand) - plus.right;
              return {
                btnW: Math.round(btnBox.width),
                btnH: Math.round(btnBox.height),
                visualGap: Math.round((btnBox.left - plus.right) * 10) / 10,
                hitGap: Math.round(hitGap * 10) / 10,
                taOuterW: Math.round(taBox.width * 10) / 10,
                taContentW: Math.round((taBox.width - padL - padR) * 10) / 10,
                stopOverlap: btnBox.right > stop.left,
                composerClip: composer.scrollWidth > composer.clientWidth + 1,
                docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              };
            }""")
            measurements.append((width, scale, metrics))
            assert metrics['btnW'] == 36 and metrics['btnH'] == 36, metrics
            assert metrics['visualGap'] >= 7.5, metrics
            assert metrics['hitGap'] >= 2.0, metrics
            assert not metrics['stopOverlap'], metrics
            assert not metrics['composerClip'], metrics
            assert not metrics['docOverflow'], metrics
            assert metrics['taOuterW'] >= (150 if width == 320 else 215), metrics

            # Also verify approval busy state keeps trigger visible and zero overlap
            page.evaluate("v2Fixture.requestApproval('thread-a', 77)")
            expect(trigger).to_be_visible()

            # Verify short IME viewport (height=480) keeps inline trigger & textarea crisp with zero clipping
            page.set_viewport_size({'width': width, 'height': 480})
            expect(trigger).to_be_visible()
            ime_clip = page.evaluate("""() => {
              const composer = document.querySelector('.dd-composer');
              const btn = document.querySelector('.dd-butler-dock-trigger').getBoundingClientRect();
              const stop = document.querySelector('.dd-send').getBoundingClientRect();
              return composer.scrollWidth > composer.clientWidth + 1 || btn.right > stop.left ||
                document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
            }""")
            assert not ime_clip, f'IME clip at {width}x480 scale={scale}'
            page.set_viewport_size({'width': width, 'height': 810})

            # Verify offline outbox/queue busy state keeps inline trigger visible even when turn completes
            page.evaluate("v2Fixture.setTurn('thread-a', null); v2Fixture.connect('offline');")
            page.locator('.dd-composer textarea').fill('离线排队触发忙态')
            page.get_by_role('button', name='发送', exact=True).click()
            expect(page.locator('.dd-outbox-bubble')).to_be_visible()
            expect(trigger).to_be_visible()
            page.locator('.dd-outbox-bubble').click()
            page.locator('.dd-composer textarea').fill('')
            page.evaluate("v2Fixture.connect('connected');")

            # Click inline trigger opens Butler!
            page.evaluate("v2Fixture.setTurn('thread-a', 'run-busy-2')")
            expect(trigger).to_be_visible()
            trigger.click()
            expect(page.locator('.bl')).to_be_visible()
            page.locator('.bl').get_by_role('button', name='返回', exact=True).click()

            # Explicit hide (avatar: 'none') hides BOTH perched pet and inline trigger, while + -> 问问管家 stays available!
            if width == 393 and scale == 1.0:
                page.evaluate("""() => {
                  const raw = JSON.parse(localStorage.getItem('agentrelay.butler.companion.v1') || '{}');
                  raw.pet = { ...(raw.pet || {}), avatar: 'none' };
                  localStorage.setItem('agentrelay.butler.companion.v1', JSON.stringify(raw));
                  window.dispatchEvent(new CustomEvent('agentrelay-companion-settings', { detail: raw }));
                }""")
                expect(page.locator('.dd-butler-dock-trigger')).to_have_count(0)
                expect(page.locator('.dd-pet-body')).to_have_count(0)
                page.get_by_role('button', name='添加与本对话设置', exact=True).click()
                page.get_by_role('button', name='问问管家', exact=True).click()
                expect(page.locator('.bl')).to_be_visible()
                page.locator('.bl').get_by_role('button', name='返回', exact=True).click()

                # Explicit snooze also hides BOTH perched pet and inline trigger!
                page.evaluate("""() => {
                  const raw = JSON.parse(localStorage.getItem('agentrelay.butler.companion.v1') || '{}');
                  raw.pet = { ...(raw.pet || {}), avatar: 'xiao-li', hiddenUntil: Date.now() + 3600000 };
                  localStorage.setItem('agentrelay.butler.companion.v1', JSON.stringify(raw));
                  window.dispatchEvent(new CustomEvent('agentrelay-companion-settings', { detail: raw }));
                }""")
                expect(page.locator('.dd-butler-dock-trigger')).to_have_count(0)
                expect(page.locator('.dd-pet-body')).to_have_count(0)

            page.close()
    print('PASS Busy-state inline trigger & gestures:', measurements, flush=True)


def run_legacy_compat_errors_and_persona(browser, port):
    # A. Legacy V1 gateway compatibility + single context bar + actionable errors
    page = browser.new_page(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
    page.set_default_timeout(6000)
    page.add_init_script(MULTI_THREAD_FIXTURE + "\nv2Fixture.mode = 'legacy';")
    page.goto(f'http://127.0.0.1:{port}')

    page.locator('.dd-thread').filter(has_text='论文主会话').first.click()
    page.locator('.dd-pet-body').click()
    dialog = page.locator('.bl')
    dialog.get_by_role('button', name='在这台手机上启用', exact=True).click()
    field = dialog.locator('footer textarea')
    field.fill('请让图表排版检查第六章')
    dialog.get_by_role('button', name='提问', exact=True).click()
    page.wait_for_function('() => v2Fixture.butlerCalls.length === 1')
    legacy_call = page.evaluate('v2Fixture.butlerCalls[0]')
    assert 'pinned' not in legacy_call, f'Legacy gateway must NOT receive openedFrom as pinned: {legacy_call}'
    assert 'openedFrom' not in legacy_call, legacy_call
    dialog.get_by_role('button', name='取消', exact=True).click()

    # Manually pin thread B while openedFrom is thread A -> ONE compact context bar with 切到当前 & 取消
    dialog.get_by_role('button', name='指定会话', exact=True).click()
    dialog.locator('.bl-picker .bl-row').filter(has_text='图表排版').click()
    expect(dialog.locator('.bl-pinned-bar')).to_have_count(1)
    expect(dialog.locator('.bl-pinned-bar')).to_contain_text('已锁定')
    expect(dialog.locator('.bl-pinned-bar')).to_contain_text('图表排版')
    expect(dialog.locator('.bl-pinned-bar').get_by_role('button', name='切到当前 论文主会话', exact=False)).to_be_visible()
    expect(dialog.locator('.bl-pinned-bar').get_by_role('button', name='取消', exact=True)).to_be_visible()

    # Actionable errors: text_too_long (NEVER 图片太大!), auth_required, quota_exceeded
    page.evaluate("v2Fixture.nextAskError = { code: 'text_too_long' }")
    field.fill('测试过长')
    dialog.get_by_role('button', name='提问', exact=True).click()
    hint = dialog.locator('.bl-dock-hint')
    expect(hint).to_contain_text('过长')
    expect(hint).not_to_contain_text('图片太大')

    page.evaluate("v2Fixture.nextAskError = { code: 'auth_required' }")
    dialog.get_by_role('button', name='提问', exact=True).click()
    expect(hint).to_contain_text('登录')

    page.evaluate("v2Fixture.nextAskError = { code: 'quota_exceeded' }")
    dialog.get_by_role('button', name='提问', exact=True).click()
    expect(hint).to_contain_text('额度')

    # B. Da Fei Yu skin <-> persona sync
    dialog.get_by_role('button', name='角色', exact=True).click()
    dialog.get_by_role('radio', name='大肥鱼', exact=False).first.click()
    expect(dialog).to_contain_text('大肥鱼 · 大肥鱼口吻')
    dialog.get_by_role('button', name='完成', exact=True).click()
    field.fill('打个招呼')
    dialog.get_by_role('button', name='提问', exact=True).click()
    page.wait_for_function('() => v2Fixture.butlerCalls.length >= 2')
    fish_style = page.evaluate('v2Fixture.butlerCalls.at(-1).style')
    assert '大肥鱼' in fish_style and '猫娘' not in fish_style and '小璃' not in fish_style, fish_style

    # Custom user tone preserved on avatar switch + dismissible sync pill
    dialog.get_by_role('button', name='角色', exact=True).click()
    custom_tone = '专业冷静，严格只说结论'
    dialog.locator('.bl-settings textarea').fill(custom_tone)
    dialog.get_by_role('radio', name='绒耳灵狐', exact=False).first.click()
    expect(dialog.locator('.bl-settings textarea')).to_have_value(custom_tone)
    expect(dialog.get_by_role('button', name='同步为绒耳灵狐口吻', exact=True)).to_be_visible()

    # Changing pet avatar in Butler Settings NEVER mutates style!
    dialog.get_by_role('radiogroup', name='输入框小宠形象').get_by_role('radio', name='大肥鱼', exact=True).click()
    expect(dialog.locator('.bl-settings textarea')).to_have_value(custom_tone)

    # Upgraded 0.7.3 preference (da-fei-yu avatar + default xiao-li style) offers [一键同步]
    page.evaluate("""() => {
      localStorage.setItem('butler.style', '猫娘小璃，灵巧温柔，偶尔说喵，言简意赅');
      window.dispatchEvent(new CustomEvent('agentrelay-butler-style', { detail: '猫娘小璃，灵巧温柔，偶尔说喵，言简意赅' }));
      const raw = JSON.parse(localStorage.getItem('agentrelay.butler.companion.v1') || '{}');
      raw.avatar = 'da-fei-yu';
      raw.avatarLocked = true;
      localStorage.setItem('agentrelay.butler.companion.v1', JSON.stringify(raw));
      window.dispatchEvent(new CustomEvent('agentrelay-companion-settings', { detail: raw }));
    }""")
    expect(dialog).to_contain_text('大肥鱼 · 小璃口吻')
    sync_btn = dialog.get_by_role('button', name='一键同步', exact=True)
    expect(sync_btn).to_be_visible()
    sync_btn.click()
    expect(dialog).to_contain_text('大肥鱼 · 大肥鱼口吻')

    # Changing pet avatar in Pairing.tsx (App Settings) NEVER mutates butler.style!
    synced_style = page.evaluate("localStorage.getItem('butler.style')")
    dialog.get_by_role('button', name='返回', exact=True).click()
    page.get_by_role('button', name='全部对话', exact=True).click()
    page.get_by_role('complementary', name='全部对话').get_by_role('button', name='设置', exact=True).click()
    page.get_by_role('radiogroup', name='输入框小宠').get_by_role('radio', name='猫娘小璃', exact=True).click()
    assert page.evaluate("localStorage.getItem('butler.style')") == synced_style

    page.close()
    print('PASS Legacy compat, single context bar, actionable error codes, and Da Fei Yu persona sync', flush=True)


def main():
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument('--dist', type=Path, default=here.parent / 'dist')
    args = parser.parse_args()
    if not (args.dist / 'index.html').is_file():
        parser.error('Build mobile dist first.')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietFiles, directory=args.dist)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(channel='chrome', headless=True)
                for scenario in ('normal', 'verify_timeout', 'deleted_offline', 'closed'):
                    run_golden_flow_and_verify(browser, server.server_port, scenario)
                run_busy_entry_and_gestures(browser, server.server_port)
                run_legacy_compat_errors_and_persona(browser, server.server_port)
                browser.close()
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
