"""Run the final mobile bundle against a synthetic, dual-provider Capacitor transport."""
import argparse
import base64
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
import re
from threading import Thread
from urllib.parse import quote

from playwright.sync_api import expect, sync_playwright

from composer_images import sample_png


class StaticFiles(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def open_chat_in_drawer(page, title):
    page.get_by_role('button', name='全部对话', exact=True).click()
    drawer = page.get_by_role('complementary', name='全部对话')
    drawer.get_by_role('button', name='全部', exact=True).click()
    drawer.locator('.dd-thread').filter(has_text=title).first.click()


def go_home(page):
    page.get_by_role('button', name='全部对话', exact=True).click()
    page.get_by_role('complementary', name='全部对话').get_by_role('button', name='回到工作台', exact=True).click()


def open_plus_sheet(page):
    page.get_by_role('button', name='添加与本对话设置', exact=True).click()
    sheet = page.get_by_role('dialog', name='添加与本对话设置')
    expect(sheet).to_be_visible()
    return sheet


def test_chat_scope(page):
    page.get_by_role('button', name='全部对话', exact=True).click()
    drawer = page.get_by_role('complementary', name='全部对话')
    codex = drawer.locator('.dd-thread').filter(has_text='项目评审记录')
    ag = drawer.locator('.dd-thread').filter(has_text='Antigravity 同 ID')
    expect(codex).to_be_visible()
    expect(ag).to_be_visible()
    drawer.get_by_role('button', name='Antigravity', exact=True).click()
    expect(codex).to_have_count(0)
    expect(ag).to_be_visible()
    more = drawer.get_by_role('button', name='加载更早的对话')
    if more.is_visible():
        more.click()
    expect(drawer.locator('.dd-thread').filter(has_text='Antigravity 分页会话')).to_be_visible()
    page.wait_for_function("() => providerFixture.requests.some(r => r.params.cursor === 'ag-conversation-page-2')")

    ag.click()
    composer = page.locator('.dd-composer textarea')
    expect(page.locator('.dd-agent-switch')).to_have_attribute('aria-label', 'Antigravity')
    expect(page.get_by_role('button', name='模型与推理', exact=True)).to_have_count(0)
    expect(page.get_by_role('button', name='模型', exact=True)).to_have_count(0)
    expect(page.get_by_role('button', name='推理强度', exact=True)).to_have_count(0)
    expect(page.get_by_role('button', name='停止', exact=True)).to_have_count(0)
    expect(page.get_by_role('button', name='查看上下文与额度', exact=False)).to_have_count(0)
    plus = open_plus_sheet(page)
    expect(plus.get_by_role('button', name='查看上下文与额度', exact=False)).to_have_count(0)
    plus.locator('.dd-usage-button[data-kind=context]').click()
    usage = page.get_by_role('dialog', name='Antigravity 用量')
    expect(usage.get_by_text('暂未取得调用记录', exact=True)).to_be_visible()
    expect(usage.get_by_text('5 小时和每周额度暂不可用', exact=True)).to_be_visible()
    expect(usage.locator('.dd-bar')).to_have_count(0)
    usage.get_by_role('button', name='关闭', exact=True).click()
    expect(page.get_by_text('Antigravity 阅读锚点 23', exact=True)).to_be_visible()
    pane = page.locator('.dd-chat-scroll')
    pane.evaluate('el => { el.scrollTop = 1; }')
    expect(page.get_by_text('Antigravity 更早消息', exact=True)).to_be_attached()
    page.wait_for_function("() => providerFixture.requests.some(r => r.params.before === 'ag-message-page-2')")
    expect(page.get_by_text('Antigravity 最近消息', exact=True)).to_have_count(1)
    # Scroll away from either end and capture an AG-specific reading anchor.
    pane.evaluate("""el => {
      el.dispatchEvent(new WheelEvent('wheel', {bubbles:true, deltaY:20}));
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2);
    }""")
    page.wait_for_function("""() => (JSON.parse(localStorage.getItem('deskduo:conversation-reading:v1') || '[]')
      .find(p => p.ref.provider === 'antigravity')?.position.rowKey || '').includes('ag-message-')""")
    anchor = pane.evaluate("""el => {
      const top=el.getBoundingClientRect().top;
      const row=[...el.querySelectorAll('.dd-history-row')].find(r => r.getBoundingClientRect().bottom>top+8);
      return [row.innerText.trim(), row.getBoundingClientRect().top-top];
    }""")
    composer.fill('Antigravity 保留草稿')
    open_chat_in_drawer(page, '项目评审记录')
    expect(page.locator('.dd-agent-switch')).to_have_attribute('aria-label', 'Codex')
    expect(composer).to_have_value('')
    composer.fill('Codex 独立草稿')
    expect(page.get_by_text('上一轮的结论', exact=True)).to_be_visible()
    open_chat_in_drawer(page, 'Antigravity 同 ID')
    expect(composer).to_have_value('Antigravity 保留草稿')
    if '阅读锚点' in anchor[0]:
        page.wait_for_function("""([text,offset]) => {
          const el=document.querySelector('.dd-chat-scroll');
          const row=[...el.querySelectorAll('.dd-history-row')].find(r=>r.innerText.trim()===text);
          return row && Math.abs(row.getBoundingClientRect().top-el.getBoundingClientRect().top-offset)<12;
        }""", arg=anchor)

    page.evaluate("""fixture.serverFrame({type:'event',method:'turn/started',params:{threadId:fixture.id,turn:{id:'codex-only-run'}}})""")
    page.evaluate("""providerFixture.foreignState({status:'running',revision:'wrong-provider',canSteer:true})""")
    expect(page.get_by_role('button', name='下一步引导', exact=True)).to_have_count(0)
    send = page.get_by_role('button', name='发送', exact=True)
    send.click()
    page.wait_for_function("() => providerFixture.posted.length === 1")
    assert page.evaluate("providerFixture.posted[0].mode") == 'idle'
    assert page.evaluate("providerFixture.posted[0].revision") == 'idle-1'
    assert page.evaluate("providerFixture.posted[0].conversationId === providerFixture.shared")
    expect(composer).to_have_value('Antigravity 保留草稿')
    page.evaluate("providerFixture.receipt('applied', {conversationId:providerFixture.another})")
    expect(composer).to_have_value('Antigravity 保留草稿')
    page.evaluate("providerFixture.receipt('accepted')")
    expect(composer).to_have_value('Antigravity 保留草稿')
    page.evaluate("providerFixture.receipt('applied')")
    expect(composer).to_have_value('')

    page.evaluate("providerFixture.setState({status:'running', revision:'run-1', canSteer:true})")
    composer.fill('同一轮补充')
    page.get_by_role('button', name='下一步引导', exact=True).first.click()
    expect(page.get_by_role('status', name='当前步骤')).to_have_count(0)
    expect(page.locator('.dd-queued-message')).to_have_count(0)
    page.wait_for_function("() => providerFixture.posted.length === 2")
    assert page.evaluate("providerFixture.posted[1].mode") == 'steer'
    assert page.evaluate("providerFixture.posted[1].revision") == 'run-1'
    page.evaluate("providerFixture.receipt('state_changed')")
    expect(composer).to_have_value('同一轮补充')
    assert page.evaluate("!fixture.calls.some(c => ['turn/start','turn/steer','turn/interrupt'].includes(c.method))")

    page.evaluate("providerFixture.notificationTarget('codex')")
    expect(page.locator('.dd-agent-switch')).to_have_attribute('aria-label', 'Codex')
    expect(composer).to_have_value('Codex 独立草稿')
    page.evaluate("providerFixture.notificationTarget('antigravity', providerFixture.shared, 'http://100.64.0.2:4556')")
    expect(page.locator('.dd-agent-switch')).to_have_attribute('aria-label', 'Codex')
    page.evaluate("providerFixture.notificationTarget('antigravity')")
    expect(page.locator('.dd-agent-switch')).to_have_attribute('aria-label', 'Antigravity')
    expect(composer).to_have_value('同一轮补充')


def test_previous_gateway(page):
    page.evaluate("sessionStorage.setItem('synthetic-legacy-gateway', 'true')")
    page.reload()
    expect(page.get_by_role('heading', name='AgentRelay 工作台')).to_be_visible()
    expect(page.locator('.dd-thread').filter(has_text='项目评审记录').first).to_be_visible()
    expect(page.locator('.dd-agent').filter(has_text='Antigravity')).to_contain_text('网关待升级')
    expect(page.get_by_role('button', name='扫码配对')).to_have_count(0)


def test_workbench_quota(page, comparison_dir):
    for mode in ('direct', 'legacy', 'empty'):
        page.evaluate("""mode => {
          sessionStorage.clear();
          window.dispatchEvent(new Event('agentrelay-forget'));
          localStorage.clear();
          sessionStorage.setItem('synthetic-quota-mode', mode);
        }""", mode)
        page.reload()
        expect(page.get_by_role('heading', name='AgentRelay 工作台')).to_be_visible()
        card = page.locator('.dd-agent[data-provider=antigravity]')
        expect(card).to_be_enabled()
        expect(page.locator('.dd-agent[data-provider=codex]')).to_contain_text('按 API 计费')
        page.wait_for_function("() => providerFixture.requests.some(r => r.method === 'readAntigravityQuota')")

        if mode == 'empty':
            expect(card.get_by_text('额度暂不可用', exact=False)).to_be_visible()
            expect(card.locator('.dd-bar')).to_have_count(0)
            continue

        expect(card).not_to_contain_text('Gemini')
        expect(card).not_to_contain_text('Claude')
        expect(card).not_to_contain_text('GPT')
        expect(card.locator('.dd-compact-quota-window > span:first-child')).to_have_text(['5h', '周'])
        expect(card.locator('.dd-compact-quota-window > b')).to_have_text(['77', '60'])
        assert page.evaluate("providerFixture.requests.every(r => r.method !== 'readAntigravityMessages')")
        if mode == 'legacy':
            assert page.evaluate("providerFixture.requests.some(r => r.method === 'readAntigravityUsage' && r.params.conversationId === providerFixture.shared)")
            continue

        assert page.evaluate("providerFixture.requests.every(r => r.method !== 'readAntigravityUsage')")
        viewport = page.viewport_size
        try:
            for width in (393, 360, 320):
                page.set_viewport_size({**viewport, 'width': width})
                assert card.evaluate("""element => {
                  const card = element.getBoundingClientRect();
                  const title = element.querySelector('.dd-agent-name');
                  return title.scrollWidth <= title.clientWidth + 1 &&
                    [...element.querySelectorAll('.dd-compact-quota-window')].every(row => {
                      const box = row.getBoundingClientRect();
                      const bar = row.querySelector('.dd-bar').getBoundingClientRect();
                      return box.left >= card.left && box.right <= card.right && bar.width >= 12;
                    });
                }"""), f'AgentRelay Antigravity quota must fit a {width}px viewport.'
                if comparison_dir is not None:
                    comparison_dir.mkdir(parents=True, exist_ok=True)
                    page.locator('.dd-agents').screenshot(path=comparison_dir / f'12-workbench-quota-{width}.png', animations='disabled')
        finally:
            page.set_viewport_size(viewport)

        card.click()
        drawer = page.get_by_role('complementary', name='全部对话')
        expect(drawer.get_by_role('button', name='Antigravity', exact=True)).to_have_attribute('aria-pressed', 'true')
        expect(drawer.locator('.dd-thread').filter(has_text='Antigravity 同 ID')).to_be_visible()
        assert page.evaluate('providerFixture.posted.length + providerFixture.creations.length') == 0


def test_quota_cache(page):
    page.evaluate("""() => {
      sessionStorage.clear();
      window.dispatchEvent(new Event('agentrelay-forget'));
      localStorage.clear();
      sessionStorage.setItem('synthetic-quota-mode', 'direct');
    }""")
    page.reload()
    antigravity = page.locator('.dd-agent[data-provider=antigravity]')
    codex = page.locator('.dd-agent[data-provider=codex]')
    ag_values = antigravity.locator('.dd-compact-quota-window > b')
    expect(ag_values).to_have_text(['77', '60'])
    expect(antigravity.locator('time')).to_have_count(0)
    observed = page.evaluate('providerFixture.observedAt')
    page.wait_for_function("() => Object.keys(localStorage).some(key => key.endsWith(':ag-quota'))")
    for mode in ('timeout', 'empty'):
        page.evaluate("mode => sessionStorage.setItem('synthetic-quota-mode', mode)", mode)
        page.reload()
        page.wait_for_function("() => providerFixture.requests.some(r => r.method === 'readAntigravityQuota')")
        expect(ag_values).to_have_text(['77', '60'])
        expect(antigravity.locator('time')).to_have_attribute('datetime', observed)
        expect(antigravity.locator('time')).to_have_text('刚刚')
        expect(antigravity.get_by_text('额度暂不可用')).to_have_count(0)
    page.evaluate("() => sessionStorage.setItem('synthetic-quota-mode', 'aged')")
    page.reload()
    expect(antigravity.locator('time')).to_have_text('11 分钟前')
    expect(ag_values).to_have_text(['77', '60'])

    page.evaluate("""() => {
      fixture.authMethod = 'chatgpt';
      fixture.rateLimits = {primary:{windowDurationMins:300,usedPercent:25}};
      fixture.serverFrame({type:'event',method:'account/updated',params:{}});
    }""")
    expect(codex.get_by_text('75', exact=True)).to_be_visible()
    expect(codex.locator('time')).to_have_count(0)
    page.wait_for_function("() => Object.keys(localStorage).some(key => key.endsWith(':codex-quota') && JSON.parse(localStorage[key])?.observedAt)")
    observed = page.evaluate("() => new Date(Object.keys(localStorage).filter(key => key.endsWith(':codex-quota')).map(key => JSON.parse(localStorage[key]))[0].observedAt).toISOString()")
    open_chat_in_drawer(page, '项目评审记录')
    open_plus_sheet(page).locator('.dd-usage-button[data-kind=quota]').click()
    usage = page.get_by_role('dialog', name='上下文与额度')
    expect(usage.locator('time')).to_have_count(0)
    for timeout in (True, False):
        expected_reads = page.evaluate("""timeout => {
          const expected = fixture.calls.filter(r => r.method === 'account/rateLimits/read').length + 1;
          fixture.rateLimitTimeout = timeout;
          fixture.rateLimits = {};
          fixture.serverFrame({type:'event',method:'account/updated',params:{}});
          return expected;
        }""", timeout)
        page.wait_for_function("reads => fixture.calls.filter(r => r.method === 'account/rateLimits/read').length >= reads", arg=expected_reads)
        expect(usage.get_by_text('剩余 75%', exact=True)).to_be_visible()
        expect(usage.locator('time')).to_have_attribute('datetime', observed)
        expect(usage.locator('time')).to_have_text('刚刚')

    page.evaluate("""() => {
      fixture.rateLimits = {primary:{windowDurationMins:300,usedPercent:23}};
      fixture.serverFrame({type:'event',method:'account/updated',params:{}});
    }""")
    expect(usage.get_by_text('剩余 77%', exact=True)).to_be_visible()
    expect(usage.locator('time')).to_have_count(0)

    page.evaluate("""() => {
      fixture.authMethod = 'apikey';
      fixture.rateLimits = {primary:{windowDurationMins:300,usedPercent:25}};
      fixture.serverFrame({type:'event',method:'account/updated',params:{}});
    }""")
    expect(usage.get_by_text('按 API 计费', exact=True)).to_be_visible()
    expect(usage.locator('time')).to_have_count(0)
    usage.get_by_role('button', name='关闭', exact=True).click()
    plus = open_plus_sheet(page)
    expect(plus.locator('.dd-usage-button[data-kind=quota]')).to_have_count(0)
    plus.get_by_role('button', name='关闭选择面板').click()
    page.reload()
    expect(codex.get_by_text('按 API 计费')).to_be_visible()
    expect(codex.get_by_text('75', exact=True)).to_have_count(0)


def test_global_gateway(page):
    page.evaluate("""() => {
        sessionStorage.removeItem('synthetic-legacy-gateway');
        sessionStorage.setItem('synthetic-global-gateway', 'true');
        localStorage.clear();
    }""")
    page.reload()

    card = page.locator('.dd-agent').filter(has_text='Antigravity')
    expect(card).to_contain_text('正在发现对话')
    card.click()
    drawer = page.get_by_role('complementary', name='全部对话')
    expect(drawer.get_by_text('正在发现 Antigravity 对话', exact=False)).to_be_visible()
    expect(drawer.get_by_text('还没有对话', exact=True)).to_have_count(0)
    page.wait_for_function("() => providerFixture.requests.some(r => r.method === 'listAntigravityConversations')")
    assert page.evaluate("providerFixture.posted.length") == 0

    page.evaluate("providerFixture.discover(1, true)")
    first = drawer.locator('.dd-thread').filter(has_text='Antigravity 原会话')
    older = drawer.locator('.dd-thread').filter(has_text='Antigravity 另一项目的旧会话')
    expect(first).to_be_visible()
    expect(drawer.get_by_text('正在发现 Antigravity 对话', exact=False)).to_be_visible()
    drawer.get_by_role('button', name='加载更早的对话').click()
    expect(older).to_be_visible()
    page.evaluate("providerFixture.discover(2, false)")
    expect(drawer.locator('.dd-thread').filter(has_text='Antigravity 新发现的会话')).to_be_visible()
    expect(first).to_be_visible()
    expect(older).to_be_visible()
    expect(drawer.get_by_text('正在发现 Antigravity 对话', exact=False)).to_have_count(0)

    first.click()
    page.clock.install()
    composer = page.locator('.dd-composer textarea')
    send = page.get_by_role('button', name='发送', exact=True)
    submitted = page.get_by_text('已提交', exact=False)
    applied = page.get_by_text('已出现在原对话', exact=False)
    message = '继续这条原会话'
    expect(page.get_by_role('button', name='下一步引导', exact=True)).to_have_count(0)
    composer.fill(message)
    expect(send).to_be_enabled()
    send.click()
    expect(submitted).to_be_visible()
    expect(applied).to_have_count(0)
    expect(composer).to_have_value(message)

    posts = page.evaluate("providerFixture.posted")
    target = page.evaluate("providerFixture.shared")
    assert len(posts) == 1
    assert posts[0]['mode'] == 'native'
    assert posts[0]['conversationId'] == posts[0]['revision'] == target
    assert posts[0]['text'] == message
    assert posts[0]['opId']

    page.evaluate("providerFixture.receipt('accepted')")
    expect(submitted).to_be_visible()
    expect(applied).to_have_count(0)
    expect(composer).to_have_value(message)
    page.clock.fast_forward(5000)
    expect(submitted).to_be_visible()
    page.evaluate("providerFixture.receipt('applied')")
    expect(applied).to_be_visible()
    expect(composer).to_have_value('')
    page.clock.fast_forward(5000)
    expect(applied).to_have_count(0)
    assert page.evaluate("providerFixture.posted.length") == 1

    page.evaluate("providerFixture.setState({status:'running', revision:'run-1', nativeRevision:null, canSteer:true})")
    composer.fill('补充本轮')
    page.get_by_role('button', name='下一步引导', exact=True).first.click()
    page.wait_for_function("() => providerFixture.posted.length === 2")
    assert page.evaluate("providerFixture.posted.at(-1).mode") == 'steer'
    assert page.evaluate("providerFixture.posted.at(-1).revision") == 'run-1'
    page.evaluate("providerFixture.receipt('state_changed')")
    expect(composer).to_have_value('补充本轮')


def test_parity_gateway(page, comparison_dir):
    page.evaluate("""() => {
        sessionStorage.removeItem('synthetic-global-gateway');
        sessionStorage.setItem('synthetic-parity-gateway', 'true');
        localStorage.clear();
    }""")
    page.reload()
    captures = {}

    def capture(provider, panel):
        if comparison_dir is not None:
            captures[provider, panel] = page.screenshot(animations='disabled')

    page.get_by_role('button', name='全部对话', exact=True).click()
    drawer = page.get_by_role('complementary', name='全部对话')
    drawer.get_by_role('button', name='Antigravity', exact=True).click()
    opened = drawer.locator('.dd-thread').filter(has_text='核对文档格式 保持这两行')
    expect(opened).to_be_visible()
    expect(drawer.get_by_text('原生会话标题', exact=True)).to_be_visible()
    expect(drawer.get_by_text('状态未知', exact=False)).to_have_count(0)
    expect(drawer.get_by_text('<USER_REQUEST>', exact=False)).to_have_count(0)
    capture('antigravity', '01-conversations')
    opened.click()

    pane = page.locator('.dd-chat-scroll')
    composer = page.locator('.dd-composer textarea')
    model = page.locator('.dd-observed-model')
    note = pane.locator('.dd-system-message')
    expect(pane.locator('.dd-msg-user')).to_have_text('核对文档格式\n保持这两行')
    expect(pane.get_by_text('格式已核对，标题和正文一致。', exact=True)).to_be_visible()
    expect(note).to_have_text('模型切换为 Claude Sonnet 5.5 (Medium)')
    expect(model).to_contain_text('Claude Sonnet 5.5 (Medium)')
    expect(model).to_have_text('Claude Sonnet 5.5 (Medium)')
    assert model.evaluate("el => el.tagName === 'SPAN' && !el.querySelector('button')")
    expect(page.get_by_role('button', name='新对话', exact=True)).to_have_count(0)
    expect(page.get_by_role('button', name='模型与推理', exact=True)).to_have_count(0)
    expect(page.get_by_role('button', name='模型', exact=True)).to_have_count(0)
    expect(page.get_by_role('button', name='初始模型', exact=True)).to_have_count(0)
    expect(page.get_by_text('运行状态未知', exact=False)).to_have_count(0)
    expect(pane).not_to_contain_text('USER_REQUEST')
    expect(pane).not_to_contain_text('ADDITIONAL_METADATA')
    expect(pane).not_to_contain_text('INTERNAL_FIXTURE_ONLY')
    capture('antigravity', '02-history-model')
    open_plus_sheet(page).locator('.dd-usage-button[data-kind=context]').click()
    usage = page.get_by_role('dialog', name='Antigravity 用量')
    expect(usage.get_by_text('Claude Sonnet 5.5 (Medium)', exact=True)).to_be_visible()
    expect(usage.locator('time')).to_have_attribute('datetime', page.evaluate('providerFixture.observedAt'))
    expect(usage.locator('.dd-usage-metrics dt')).to_have_text(['输入', '输出', '缓存读取'])
    expect(usage.locator('.dd-usage-metrics dd')).to_have_text(['155 tokens', '8 tokens', '0 tokens'])
    expect(usage.get_by_text('上下文占用暂不可用', exact=True)).to_be_visible()
    expect(usage.get_by_text('5 小时和每周额度暂不可用', exact=True)).to_be_visible()
    expect(usage.locator('.dd-bar')).to_have_count(0)
    if comparison_dir is not None:
        comparison_dir.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=comparison_dir / '10-antigravity-usage.png', animations='disabled')
    usage.get_by_role('button', name='关闭', exact=True).click()

    # A new gateway may return an authoritative, independently timed quota snapshot.
    page.evaluate("""() => {
      providerFixture.cleaned = true;
      providerFixture.contextUsage = { used: 32000, max: 160000, percent: 20, estimated: true };
      providerFixture.quota = {
        observedAt: new Date(Date.now() - 30_000).toISOString(),
        bars: [
          {label:'Gemini', minutes:300, usedPercent:23, resetsAt:Math.floor(Date.now()/1000)+1200},
          {label:'Claude / GPT', minutes:300, usedPercent:5},
          {label:'Gemini', minutes:10080, usedPercent:40},
          {label:'Claude / GPT', minutes:10080, usedPercent:50},
        ],
      };
    }""")
    open_chat_in_drawer(page, '项目评审记录')
    open_chat_in_drawer(page, '核对文档格式 保持这两行')
    expect(note).to_have_text('模型切换为 Claude Sonnet 5.5 (Medium)')
    expect(pane.locator('.dd-msg-user')).to_have_text('核对文档格式\n保持这两行')
    plus = open_plus_sheet(page)
    expect(plus.locator('.dd-usage-button[data-kind=quota]')).to_have_accessible_name(re.compile('Gemini 5 小时额度剩余 77%'))
    expect(plus.locator('.dd-usage-button[data-kind=context]')).to_have_accessible_name(re.compile('上下文估算已用 20%'))
    plus.locator('.dd-usage-button[data-kind=quota]').click()
    expect(usage.get_by_text('本对话上下文（估算）', exact=True)).to_be_visible()
    expect(usage.get_by_text('32,000', exact=True)).to_be_visible()
    expect(usage.locator('.dd-quota-row > span:first-child')).to_have_text([
        'Gemini · 5 小时', 'Gemini · 每周',
    ])
    expect(usage.locator('.dd-quota-row > b')).to_have_text(['剩余 77%', '剩余 60%'])
    expect(usage.locator('.dd-quota time')).to_have_count(0)
    expect(usage.get_by_text('5 小时和每周额度暂不可用', exact=True)).to_have_count(0)
    reset_label = page.evaluate("""'重置时间 ' +
      new Date(providerFixture.quota.bars[0].resetsAt * 1000).toLocaleString('zh-CN')""")
    expect(usage.get_by_text(reset_label, exact=True)).to_be_visible()
    if comparison_dir is not None:
        page.screenshot(path=comparison_dir / '11-antigravity-quota.png', animations='disabled')
    usage.get_by_role('button', name='关闭', exact=True).click()

    run_id = '40000000-0000-4000-8000-000000000001'
    page.evaluate("""runId => {
        providerFixture.setState({
            status:'running', revision:runId, nativeRevision:null, canSteer:true, canQueue:true, canStopNext:true,
            runtime:{startedAt:new Date(Date.now() - 3000).toISOString(),lastEvent:{kind:'tool',at:new Date().toISOString(),stepIndex:4}},
            queuedOperation:{opId:'30000000-0000-4000-8000-000000000099', revision:runId,
              createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60_000).toISOString(),status:'pending'},
        });
    }""", run_id)
    step = page.get_by_role('status', name='当前步骤')
    queue_row = page.locator('.dd-queued-message')
    expect(step).to_contain_text('工具')
    expect(step).to_contain_text('步骤 5')
    expect(page.locator('.dd-run-label')).to_contain_text('运行中 ·')
    expect(queue_row).to_contain_text('已提交排队')
    expect(queue_row.locator('summary')).to_have_count(0)
    expect(queue_row.locator('.dd-queued-text')).to_have_count(0)
    cue = '补充核对正文格式\n请保留标题'
    composer.fill(cue)
    expect(page.get_by_role('button', name='排队', exact=True)).to_be_disabled()
    expect(page.get_by_role('button', name='排队发送', exact=True)).to_have_count(0)
    expect(page.locator('.dd-send')).to_be_enabled()
    expect(page.locator('.dd-send')).to_have_attribute('aria-label', '下一步引导')
    expect(page.locator('.dd-run-actions').get_by_role('button', name='下一步引导', exact=True)).to_be_enabled()
    page.evaluate("providerFixture.foreignState({queuedOperation:null,runtime:null})")
    expect(queue_row).to_contain_text('已提交排队')
    expect(step).to_contain_text('工具')
    page.evaluate("providerFixture.setState({queuedOperation:null})")
    expect(queue_row).to_have_count(0)

    controls = page.locator('.dd-run-actions')
    guide = controls.get_by_role('button', name='下一步引导', exact=True)
    queue = controls.get_by_role('button', name='排队', exact=True)
    stop = controls.get_by_role('button', name='立即停止', exact=True)
    expect(guide).to_be_enabled()
    expect(queue).to_be_enabled()
    expect(stop).to_be_enabled()
    expect(controls.get_by_role('button', name='停止', exact=True)).to_have_count(0)
    capture('antigravity', '03-running-controls')
    check_run_layout(page)

    queue.click()
    page.wait_for_function("() => providerFixture.posted.length === 1")
    assert page.evaluate("providerFixture.posted[0].mode") == 'queue'
    assert page.evaluate("providerFixture.posted[0].revision") == run_id
    expect(queue_row).to_contain_text('已提交排队')
    expect(page.locator('.dd-dock .dd-notice').filter(has_text='已提交排队')).to_have_count(0)
    preview = queue_row.locator('.dd-queued-text')
    expect(preview).to_be_hidden()
    queue_row.locator('summary').click()
    expect(preview).to_be_visible()
    expect(preview).to_have_text(cue)
    if comparison_dir is not None:
        comparison_dir.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=comparison_dir / '09-antigravity-queue.png', animations='disabled')
    page.evaluate("providerFixture.receipt('accepted', {index:0})")
    expect(queue_row).to_contain_text('等待原对话确认')
    expect(composer).to_have_value(cue)
    expect(stop).to_be_enabled()
    stop.click()
    page.wait_for_function("() => providerFixture.posted.length === 2")
    assert page.evaluate("""runId => {
      const [queue, stop] = providerFixture.posted;
      return stop.opId !== queue.opId && stop.mode === 'stop_next' &&
        stop.conversationId === providerFixture.shared && stop.revision === runId;
    }""", run_id)
    expect(composer).to_have_value(cue)
    page.evaluate("providerFixture.receipt('applied')")
    expect(stop).to_be_enabled()
    expect(composer).to_have_value(cue)
    page.evaluate("providerFixture.receipt('state_changed', {index:0})")
    expect(queue_row).to_have_count(0)
    expect(composer).to_have_value(cue)
    guide.click()
    page.wait_for_function("() => providerFixture.posted.length === 3")
    assert page.evaluate("providerFixture.posted[2].mode") == 'steer'
    assert page.evaluate("providerFixture.posted[2].revision") == run_id
    page.evaluate("providerFixture.receipt('applied')")
    expect(composer).to_have_value('')

    page.evaluate("""providerFixture.setState({status:'waiting', revision:'qa-ag-wait',
        canSteer:false, canQueue:false, canStopNext:false})""")
    expect(page.get_by_role('heading', name='等待桌面处理')).to_be_visible()
    expect(step).to_have_count(0)
    expect(page.get_by_text('请在电脑上的 Antigravity 处理。')).to_be_visible()
    expect(page.get_by_role('button', name='允许', exact=True)).to_have_count(0)
    capture('antigravity', '04-approval')
    page.get_by_role('button', name='全部对话', exact=True).click()
    drawer.get_by_role('button', name='Antigravity', exact=True).click()
    expect(opened.get_by_text('等你处理', exact=False)).to_be_visible()
    drawer.get_by_role('button', name='Codex', exact=True).click()
    capture('codex', '01-conversations')

    page.evaluate("""() => {
      const {userText, replyText} = providerFixture;
      const t='codex-comparison';
      fixture.historyPage = () => ({items:[
        {turnId:t,item:{id:'codex-user',type:'userMessage',content:[{type:'text',text:userText}]}},
        {turnId:t,item:{id:'codex-reply',type:'agentMessage',text:replyText}},
      ], nextCursor:null, activeTurnId:fixture.turn});
    }""")
    drawer.locator('.dd-thread').filter(has_text='项目评审记录').click()
    expect(pane.get_by_text('格式已核对，标题和正文一致。', exact=True)).to_be_visible()
    expect(page.get_by_role('button', name='模型与推理', exact=True)).to_be_enabled()
    pick = page.get_by_role('button', name='模型与推理', exact=True)
    pick.click()
    sheet = page.get_by_role('dialog', name='模型与推理')
    sheet.get_by_role('button', name='GPT-6.2 Astra', exact=True).click()
    sheet.get_by_role('button', name='完成', exact=True).click()
    capture('codex', '02-history-model')

    page.evaluate("""() => {
      fixture.turn = 'codex-compare-running';
      fixture.serverFrame({type:'event',method:'turn/started',params:{threadId:fixture.id, turn:{id:fixture.turn}}});
    }""")
    composer.fill(cue)
    expect(controls.get_by_role('button', name='立即引导', exact=True)).to_be_visible()
    expect(controls.get_by_role('button', name='排队', exact=True)).to_be_visible()
    capture('codex', '03-running-controls')
    check_run_layout(page)
    composer.fill('')
    page.evaluate("""fixture.request(91, 'item/commandExecution/requestApproval',
      {command:'echo demo', availableDecisions:['accept','decline']})""")
    expect(page.get_by_role('button', name='允许', exact=False).first).to_be_visible()
    capture('codex', '04-approval')

    if comparison_dir is not None:
        save_comparisons(comparison_dir, captures)


def check_run_layout(page):
    """The label and action buttons have to fit even on a narrow handset."""
    viewport = page.viewport_size
    page.set_viewport_size({**viewport, 'width': 320})
    try:
        assert page.locator('.dd-run').evaluate("""bar => {
          const label = bar.querySelector('.dd-run-label');
          const bounds = bar.getBoundingClientRect();
          const text = label.getBoundingClientRect();
          return label.scrollWidth <= label.clientWidth + 1 &&
            [...bar.querySelectorAll('button')].every(button => {
              const box = button.getBoundingClientRect();
              return box.left >= bounds.left - 1 && box.right <= bounds.right + 1 &&
                (box.top >= text.bottom || box.bottom <= text.top || box.left >= text.right);
            });
        }"""), 'Running status text and controls must stay visible without overlapping.'
    finally:
        page.set_viewport_size(viewport)


def test_antigravity_creation(page, comparison_dir):
    page.evaluate("""() => {
        sessionStorage.removeItem('synthetic-parity-gateway');
        sessionStorage.setItem('synthetic-create-gateway', 'true');
        localStorage.clear();
    }""")
    page.reload()
    captures = {}
    panel = '05-new-conversation'
    send = page.get_by_role('button', name='发送', exact=True)
    draft = page.locator('.dd-composer textarea')

    def enter_new_chat(previous):
        open_chat_in_drawer(page, previous)
        page.get_by_role('button', name='新对话', exact=True).click()
        expect(page.get_by_role('heading', name='新对话')).to_be_visible()

    enter_new_chat('项目评审记录')
    selector = page.get_by_role('button', name='选择项目')
    expect(selector).to_contain_text('评审项目')
    assert page.evaluate("!fixture.calls.some(c => c.method === 'thread/start')")
    if comparison_dir is not None:
        captures['codex', panel] = page.screenshot(animations='disabled')
    page.get_by_role('button', name='回到工作台').click()

    enter_new_chat('Antigravity 已有会话')
    expect(page.locator('.dd-crumb-path b')).to_have_text('Antigravity')
    expect(selector).to_be_enabled()
    page.wait_for_function("() => providerFixture.requests.some(r => r.method === 'listAntigravityProjects')")
    assert page.evaluate('providerFixture.creations.length') == 0
    selector.click()
    page.get_by_role('dialog', name='选择项目').get_by_role('button', name='没有旧会话的项目', exact=False).click()
    expect(selector).to_contain_text('没有旧会话的项目')
    model = page.get_by_role('button', name='模型与推理', exact=True)
    expect(model).to_have_attribute('title', 'Claude Sonnet 5.5 · Medium')
    expect(model).to_have_text('Sonnet 5.5 · Medium')
    model.click()
    models = page.get_by_role('dialog', name='模型与推理')
    efforts = models.get_by_role('region', name='推理强度')
    expect(efforts.get_by_role('button', name='Medium', exact=True)).to_have_attribute('aria-pressed', 'true')
    verified = efforts.get_by_role('button', name='Low', exact=True)
    expect(verified).to_be_visible()
    expect(models.get_by_text('synthetic/vendor-model')).to_have_count(0)
    expect(models.get_by_text('synthetic-unmatched-model')).to_have_count(0)
    if comparison_dir is not None:
        page.screenshot(path=comparison_dir / '06-antigravity-initial-model.png', animations='disabled')
    verified.click()
    models.get_by_role('button', name='完成', exact=True).click()
    expect(model).to_have_text('Sonnet 5.5 · Low')
    expect(model).to_have_attribute('title', 'Claude Sonnet 5.5 · Low')
    first_message = '新会话首句\n继续保留换行'
    draft.fill(first_message)
    assert page.evaluate('providerFixture.creations.length') == 0
    if comparison_dir is not None:
        captures['antigravity', panel] = page.screenshot(animations='disabled')
        save_comparisons(comparison_dir, captures)
    send.click()
    page.wait_for_function('() => providerFixture.creations.length === 1')
    assert page.evaluate(r"""text => {
      const request = providerFixture.creations[0];
      return request.projectId === providerFixture.emptyProject.id && request.text === text &&
        request.model === 'claude-sonnet-5-5-low' &&
        /^[\da-f-]{36}$/i.test(request.opId);
    }""", first_message)
    expect(draft).to_have_value(first_message)
    expect(send).to_be_disabled()
    expect(model).to_be_disabled()
    page.evaluate("providerFixture.creationReceipt('applied', {matchingProject:false})")
    expect(page.get_by_role('heading', name='新对话')).to_be_visible()
    page.evaluate("providerFixture.creationReceipt('accepted')")
    expect(draft).to_have_value(first_message)
    expect(send).to_be_disabled()
    page.evaluate("providerFixture.creationReceipt('unknown')")
    check = page.get_by_role('button', name='核对创建结果', exact=True)
    expect(check).to_be_enabled()
    expect(draft).to_have_value(first_message)
    expect(send).to_be_disabled()
    check.click()
    page.wait_for_function("""() => providerFixture.requests.some(r => r.method === 'getAntigravityOperation' &&
      r.params.opId === providerFixture.creations[0].opId)""")
    assert page.evaluate('providerFixture.creations.length') == 1
    page.evaluate("providerFixture.creationReceipt('applied'); providerFixture.publishCreation()")
    created = page.get_by_role('heading', name='新建的模拟会话', exact=False)
    expect(created).to_contain_text('新建的模拟会话')
    assert page.evaluate('providerFixture.createdId') in created.get_attribute('aria-label')
    expect(page.locator('.dd-msg-user')).to_have_text(first_message)
    expect(draft).to_have_value('')
    assert page.evaluate("""providerFixture.creations.length === 1 && !providerFixture.posted.length &&
        providerFixture.requests.some(r => r.method === 'readAntigravityMessages' &&
          r.params.conversationId === providerFixture.createdId)""")


def test_antigravity_restart(page):
    open_chat_in_drawer(page, '项目评审记录')
    header = page.locator('.dd-chat').get_by_role('heading', level=1)
    expect(header).to_contain_text('项目评审记录')
    page.evaluate("""fixture.nativeEvent('appUrlOpen', {
      url:`agentrelay://conversation/antigravity/${providerFixture.shared}?gateway=http%3A%2F%2F100.64.0.2%3A4556`,
    })""")
    expect(header).to_contain_text('项目评审记录')
    page.evaluate("""fixture.nativeEvent('appUrlOpen', {
      url:`agentrelay://conversation/antigravity/${providerFixture.shared}?gateway=http%3A%2F%2F100.64.0.1%3A4556`,
    })""")
    expect(header).to_contain_text('Antigravity 已有会话')
    assert page.evaluate('providerFixture.shared') in header.get_attribute('aria-label')
    draft = page.locator('.dd-composer textarea')
    send = page.get_by_role('button', name='发送', exact=True)
    banner = page.locator('.dd-restart-notice')
    restore_text = '重启或断线期间保留 Antigravity 草稿'
    draft.fill(restore_text)
    expect(send).to_be_enabled()
    page.wait_for_function("() => fixture.calls.some(frame => frame.type === 'sync.resume')")
    page.evaluate("""fixture.serverFrame({type:'bridge.status',status:'restarting',
      epoch:'test-epoch',sequence:500})""")
    expect(banner).to_contain_text('网关即将重启')
    page.evaluate("fixture.connect('offline')")
    expect(banner).to_contain_text('网关正在重启')
    expect(header).to_contain_text('Antigravity 已有会话')
    expect(send).to_be_enabled()
    expect(draft).to_have_value(restore_text)
    restore_text += '；离线也能编辑'
    draft.fill(restore_text)
    page.evaluate("""() => {
      fixture.holdSync = true;
      providerFixture.waitForHistory = true;
      fixture.resumeCount = fixture.calls.filter(frame => frame.type === 'sync.resume').length;
      fixture.connect('connected');
    }""")
    page.wait_for_function("() => fixture.calls.filter(frame => frame.type === 'sync.resume').length > fixture.resumeCount")
    expect(banner).to_contain_text('网关正在重启')
    page.evaluate("fixture.serverFrame({type:'sync.ready',epoch:'test-epoch-after-restart',sequence:0,resumed:false})")
    expect(banner).to_have_count(0)
    expect(send).to_be_enabled()
    page.wait_for_function('() => typeof providerFixture.releaseHistory === "function"')
    page.evaluate('providerFixture.waitForHistory = false; providerFixture.releaseHistory()')
    expect(send).to_be_enabled()
    expect(draft).to_have_value(restore_text)
    assert page.evaluate('providerFixture.creations.length === 1 && !providerFixture.posted.length')


def test_antigravity_file_links(page, comparison_dir):
    page.evaluate("""() => {
      sessionStorage.removeItem('synthetic-create-gateway');
      sessionStorage.setItem('synthetic-parity-gateway', 'true');
      localStorage.clear();
    }""")
    page.reload()
    simulation_path = 'E:/Projects/Synthetic/Figures/4K 系统总图.png'
    label = '4K 双层 NsSAR 系统总图'
    file_uri = 'file:///' + quote(simulation_path, safe=':/')
    png = base64.b64encode(sample_png(24)).decode('ascii')
    files = {
        'E:/Projects/Synthetic/Reports/汇总报告.md': ('最终报告', '# 汇总\n<b>保持纯文本</b>'),
        'E:/Projects/Synthetic/Reports/recorder.csv': ('统计指标', 'field,value\nsimulated,4'),
        'E:/Projects/Synthetic/Reports/audit.json': ('审计记录', '{"source":"synthetic"}'),
    }
    docs = {path: {'name': path.rsplit('/', 1)[1], 'text': text, 'truncated': False}
            for path, (_, text) in files.items()}
    links = [f'生成结果 [{label}]({file_uri})。', f'![对话内图片](data:image/png;base64,{png})']
    links.extend(f'[{name}](file:///{quote(path, safe=":/")})' for path, (name, _) in files.items())
    page.evaluate("""([path, markdown, png, files]) => {
      providerFixture.imageMarkdown = markdown;
      fixture.historyImageFixture = { paths:[path], png, reads:[] };
      fixture.historyDocumentFixture = { files, reads:[] };
    }""", [simulation_path, '\n\n'.join(links), png, docs])
    open_chat_in_drawer(page, '核对文档格式 保持这两行')
    output = page.locator('.dd-chat-scroll').get_by_text(label, exact=True)
    expect(output).to_be_visible()
    assert page.evaluate('fixture.historyImageFixture.reads.length') == 0
    output.click()
    viewer = page.get_by_role('dialog', name='图片预览')
    img = viewer.get_by_role('img', name=label)
    expect(img).to_be_visible()
    page.wait_for_function('img => img.naturalWidth === 24 && img.naturalHeight === 24', arg=img.element_handle())
    assert page.evaluate('fixture.historyImageFixture.reads') == [
        {'gateway': 'http://100.64.0.1:4556', 'path': simulation_path},
    ]
    assert page.evaluate('providerFixture.posted.length + providerFixture.creations.length') == 0
    if comparison_dir is not None:
        page.screenshot(path=comparison_dir / '06-antigravity-history-image.png', animations='disabled')
    viewer.get_by_role('button', name='关闭图片预览').click()
    expect(viewer).to_have_count(0)
    page.get_by_role('button', name='查看图片：对话内图片').click()
    expect(viewer.get_by_role('img', name='对话内图片')).to_be_visible()
    page.keyboard.press('Escape')
    expect(viewer).to_have_count(0)

    assert page.evaluate('fixture.historyDocumentFixture.reads.length') == 0
    for name, contents in files.values():
        page.locator('.dd-chat-scroll').get_by_text(name, exact=True).click()
        document = page.get_by_role('dialog', name='文件预览')
        expect(document.locator('pre')).to_have_text(contents)
        expect(document.locator('pre b')).to_have_count(0)
        if comparison_dir is not None and name == '最终报告':
            page.screenshot(path=comparison_dir / '07-antigravity-history-document.png', animations='disabled')
        document.get_by_role('button', name='关闭文件预览').click()
        expect(document).to_have_count(0)
    assert page.evaluate('fixture.historyDocumentFixture.reads') == [
        {'gateway': 'http://100.64.0.1:4556', 'path': path} for path in files
    ]


def test_mobile_image_gestures(page):
    from io import BytesIO
    from PIL import Image

    page.evaluate('() => { sessionStorage.clear(); localStorage.clear(); }')
    page.reload()
    image = BytesIO()
    Image.new('RGB', (320, 1700), '#67a6c4').save(image, format='PNG')
    tall = base64.b64encode(image.getvalue()).decode('ascii')
    square = base64.b64encode(sample_png(320)).decode('ascii')
    page.evaluate("""([square, tall]) => {
      const content = [{type:'text', text:'对话中的图片'}, ...[square,tall].map(png => ({type:'image',url:'data:image/png;base64,'+png}))];
      fixture.historyPage = () => ({items:[{turnId:'image-turn',item:{type:'userMessage',id:'image-input',content}}],
        nextCursor:null,activeTurnId:null});
    }""", [square, tall])
    open_chat_in_drawer(page, '项目评审记录')
    viewer = page.get_by_role('dialog', name='图片预览')
    stage = viewer.locator('.dd-image-viewer-stage')
    bitmap = stage.locator('img')
    client = page.context.new_cdp_session(page)

    def touch(kind, *points):
        client.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [
            {'x': x, 'y': y, 'id': i} for i, (x, y) in enumerate(points)
        ]})

    def tap(x, y):
        touch('touchStart', (x, y))
        touch('touchEnd')

    def transform():
        return bitmap.evaluate('el => { const m = new DOMMatrixReadOnly(getComputedStyle(el).transform); return [m.e,m.f]; }')

    def open_image(index):
        page.get_by_role('button', name=f'查看图片：已发送的图片 {index}', exact=True).click()
        expect(viewer).to_be_visible()
        expect(viewer.get_by_role('button', name='放大图片')).to_have_text('100%')
        vp = stage.bounding_box()
        return vp, (vp['x'] + vp['width'] / 2, vp['y'] + vp['height'] / 2)

    try:
        vp, (x, y) = open_image(1)
        assert viewer.bounding_box()['width'] == page.viewport_size['width']
        assert viewer.bounding_box()['height'] == page.viewport_size['height']
        tap(x, y)
        tap(x, y)
        expect(stage).to_have_attribute('data-zoom', '250')
        tap(x, y)
        tap(x, y)
        expect(stage).to_have_attribute('data-zoom', '100')

        touch('touchStart', (x - 14, y), (x + 14, y))
        touch('touchMove', (x - 120, y), (x + 120, y))
        touch('touchEnd')
        expect(stage).to_have_attribute('data-zoom', '500')
        before = transform()
        touch('touchStart', (x, y))
        touch('touchMove', (x + 70, y + 85))
        touch('touchEnd')
        after = transform()
        assert after[0] > before[0] + 50 and after[1] > before[1] + 55, (before, after)
        assert page.evaluate('() => visualViewport.scale') == 1
        expect(viewer.get_by_role('button', name='关闭图片预览')).to_be_visible()
        assert page.evaluate("""() => {
          const detail={handled:false}; window.dispatchEvent(new CustomEvent('dd-back',{detail})); return detail.handled;
        }""")
        expect(viewer).to_have_count(0)
        expect(page.get_by_role('heading', name=re.compile('项目评审记录'))).to_be_visible()

        vp, (x, y) = open_image(2)
        expect(stage).to_have_attribute('data-long', 'true')
        assert abs(bitmap.bounding_box()['width'] - vp['width']) < 1
        assert abs(transform()[1]) < 1
        touch('touchStart', (x, y))
        touch('touchMove', (x, y - 220))
        touch('touchEnd')
        assert transform()[1] < -170
        touch('touchStart', (x, y))
        touch('touchMove', (x, y + 270))
        touch('touchEnd')
        assert abs(transform()[1]) < 1
        expect(viewer).to_be_visible()
        touch('touchStart', (x, y))
        touch('touchMove', (x, y + 135))
        touch('touchEnd')
        expect(viewer).to_have_count(0)
    finally:
        client.detach()


def enter_control_mode(page, mode, queue_actions=False, legacy_pending=False):
    page.evaluate("""mode => {
      sessionStorage.clear();
      sessionStorage.setItem('synthetic-control-gateway', mode);
      localStorage.clear();
    }""", mode)
    if queue_actions:
        page.evaluate("sessionStorage.setItem('synthetic-queue-actions', 'true')")
    if legacy_pending:
        page.evaluate("""() => {
          const key = 'deskduo:provider-operation:' + JSON.stringify(['http://100.64.0.1:4556','antigravity',fixture.id]);
          localStorage.setItem(key, JSON.stringify({id:'40000000-0000-4000-8000-000000000071', text:'已在桌面排队',
            mode:'idle', submitted:true, status:'unknown', since:Date.now() - 600000}));
        }""")
    page.reload()
    open_chat_in_drawer(page, 'Antigravity 控制会话 A')
    expect(page.get_by_text('模拟控制会话历史', exact=True)).to_be_visible()


def test_antigravity_orchestrator_and_follow(page):
    enter_control_mode(page, 'v1.3')
    page.evaluate("""() => {
      const f = providerFixture;
      const models = [{id:'gemini-pro-orchestrator',label:'编排器模式'}, {id:'gemini-4-neon-high',label:'Gemini Neon (High)'}];
      f.setControlState(f.shared, {status:'idle', revision:f.controlIds.newer}, {models, currentModel:models[1]});
    }""")
    picker = page.get_by_role('button', name='模型与推理', exact=True)
    expect(picker).to_have_attribute('title', '跟随桌面 · Gemini Neon (High)')
    expect(picker).to_have_attribute('data-following', 'true')
    expect(picker).to_have_text('跟随 · Neon')
    picker.click()
    sheet = page.get_by_role('dialog', name='模型与推理')
    follow = sheet.get_by_role('button', name='跟随桌面', exact=True)
    expect(follow).to_have_attribute('aria-pressed', 'true')
    sheet.get_by_role('button', name='编排器模式', exact=True).click()
    sheet.get_by_role('button', name='完成', exact=True).click()
    expect(picker).to_have_attribute('title', '编排器模式')
    expect(picker).not_to_have_attribute('data-following', 'true')
    expect(picker).to_have_text('编排器模式')
    picker.click()
    follow.click()
    sheet.get_by_role('button', name='完成', exact=True).click()
    expect(picker).to_have_attribute('title', '跟随桌面 · Gemini Neon (High)')
    expect(picker).to_have_attribute('data-following', 'true')
    expect(picker).to_have_text('跟随 · Neon')
    select_control_model(page, '编排器模式')
    page.locator('.dd-composer textarea').fill('synthetic orchestration test')
    page.get_by_role('button', name='发送', exact=True).click()
    page.wait_for_function("() => providerFixture.controlPosts.length===1")
    assert page.evaluate('providerFixture.controlPosts[0].model') == 'gemini-pro-orchestrator'
    page.evaluate("""() => {
      sessionStorage.clear(); localStorage.clear();
      sessionStorage.setItem('synthetic-create-gateway','true');
      sessionStorage.setItem('synthetic-model-menu','true');
    }""")
    page.reload()
    open_chat_in_drawer(page, 'Antigravity 已有会话')
    page.get_by_role('button', name='新对话', exact=True).click()
    expect(picker).to_have_attribute('title', '跟随桌面 · Gemini Neon (High)')
    expect(picker).to_have_attribute('data-following', 'true')
    expect(picker).to_have_text('跟随 · Neon')
    picker.click()
    expect(follow).to_have_attribute('aria-pressed', 'true')
    sheet.get_by_role('button', name='编排器模式', exact=True).click()
    sheet.get_by_role('button', name='完成', exact=True).click()
    expect(picker).to_have_attribute('title', '编排器模式')
    expect(picker).not_to_have_attribute('data-following', 'true')
    picker.click()
    follow.click()
    sheet.get_by_role('button', name='完成', exact=True).click()
    expect(picker).to_have_attribute('title', '跟随桌面 · Gemini Neon (High)')
    expect(picker).to_have_attribute('data-following', 'true')
    assert page.evaluate('providerFixture.creations.length') == 0
    print('PASS Antigravity desktop follow and Orchestrator selection in new and existing conversations')


def test_antigravity_controls_without_capability(page):
    enter_control_mode(page, 'legacy')
    expect(page.get_by_role('button', name='模型与推理', exact=True)).to_have_count(0)
    expect(page.get_by_role('button', name='模型', exact=True)).to_have_count(0)
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'waiting', revision:f.controlIds.waiting},
        {requests:f.controlRequests, canStop:true});
    }""")
    expect(page.get_by_text('等待桌面处理', exact=True)).to_be_visible()
    expect(page.get_by_role('region', name='等待中的审批')).to_have_count(0)
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'running', revision:f.controlIds.running}, {canStop:true});
    }""")
    expect(page.get_by_text('运行中', exact=True)).to_be_visible()
    expect(page.get_by_role('button', name='立即停止', exact=True)).to_have_count(0)
    assert page.evaluate("providerFixture.requests.every(request => !request.method.includes('Control'))")


def check_control_post(page, index, **fields):
    page.wait_for_function('index => providerFixture.controlPosts.length > index', arg=index)
    post = page.evaluate('index => providerFixture.controlPosts[index]', index)
    assert set(post) == {'gateway', 'opId', 'stateVersion', *fields}, post
    assert post['stateVersion'] == fields['revision'], post
    assert post['gateway'] == 'http://100.64.0.1:4556'
    assert re.fullmatch(r'[a-f0-9-]{36}', post['opId'])
    actual = {name: post[name] for name in fields}
    assert actual == fields, (actual, fields)
    return post['opId']


def select_control_model(page, name):
    picker = page.get_by_role('button', name='模型与推理', exact=True)
    picker.click()
    sheet = page.get_by_role('dialog', name='模型与推理')
    sheet.get_by_role('button', name=name, exact=True).click()
    sheet.get_by_role('button', name='完成', exact=True).click()
    expect(sheet).to_have_count(0)
    expect(picker).to_have_attribute('title', name)


def test_antigravity_conversation_controls(page, comparison_dir):
    enter_control_mode(page, 'v1.3')
    if comparison_dir is not None:
        comparison_dir.mkdir(parents=True, exist_ok=True)

    def capture(name):
        if comparison_dir is not None:
            page.screenshot(path=comparison_dir / f'13-antigravity-control-{name}.png', animations='disabled')

    shared, another, ids = page.evaluate('[providerFixture.shared, providerFixture.another, providerFixture.controlIds]')
    draft = page.locator('.dd-composer textarea')
    send = page.get_by_role('button', name='发送', exact=True)
    select_control_model(page, 'Claude 测试模型')
    assert page.evaluate('providerFixture.controlPosts.length + providerFixture.posted.length') == 0
    capture('next-model')
    draft.fill('仅这条模拟消息使用选定模型')
    send.click()
    op_ids = [check_control_post(page, 0, action='send_model', conversationId=shared, revision=ids['idle'],
                                model='claude-sonnet-5-5-medium', text='仅这条模拟消息使用选定模型')]
    expect(draft).to_have_value('')
    expect(page.get_by_role('button', name='模型与推理', exact=True)).to_have_attribute('title', '跟随桌面 · Claude Sonnet 5.5 (Low)')
    draft.fill('下一条普通模拟消息')
    send.click()
    page.wait_for_function('() => providerFixture.posted.length === 1')
    assert page.evaluate("providerFixture.posted[0].conversationId === providerFixture.shared && !('model' in providerFixture.posted[0])")
    assert page.evaluate('providerFixture.controlPosts.length') == 1
    page.evaluate("providerFixture.receipt('applied')")
    expect(draft).to_have_value('')

    page.evaluate("""() => {
      const f = providerFixture;
      const [approval] = f.controlRequests;
      const wrongChat = {...approval, requestId:'32000000-0000-4000-8000-000000000003',
        params:{...approval.params, threadId:f.another, reason:'跨会话的模拟审批'}};
      const wrongTurn = {...approval, requestId:'32000000-0000-4000-8000-000000000004',
        params:{...approval.params, turnId:f.controlIds.idle, reason:'旧轮次的模拟审批'}};
      f.setControlState(f.shared, {status:'waiting', revision:f.controlIds.waiting},
        {requests:[...f.controlRequests, wrongChat, wrongTurn]});
    }""")
    dock = page.get_by_role('region', name='等待中的审批')
    expect(dock.get_by_text('模拟 Antigravity 命令请求', exact=True)).to_be_visible()
    expect(dock.get_by_text('请选择颜色', exact=True)).to_be_visible()
    expect(draft).to_have_attribute('placeholder', '请先处理上方请求')
    expect(dock.get_by_text('跨会话的模拟审批', exact=True)).to_have_count(0)
    expect(dock.get_by_text('旧轮次的模拟审批', exact=True)).to_have_count(0)
    capture('requests')
    dock.get_by_role('button', name='允许一次', exact=True).click()
    op_ids.append(check_control_post(page, 1, action='respond', conversationId=shared, revision=ids['waiting'],
                                     requestId=ids['approval'], result={'decision': 'accept'}))
    expect(dock.get_by_text('模拟 Antigravity 命令请求', exact=True)).to_have_count(0)
    expect(dock.get_by_role('button', name='提交回答', exact=True)).to_be_disabled()
    first = dock.get_by_role('button', name='同名 普通流程', exact=True)
    second = dock.get_by_role('button', name='同名 可选流程', exact=True)
    first.click()
    second.click()
    expect(first).to_have_attribute('aria-pressed', 'true')
    expect(second).to_have_attribute('aria-pressed', 'true')
    dock.get_by_role('button', name='提交回答', exact=True).click()
    op_ids.append(check_control_post(page, 2, action='respond', conversationId=shared, revision=ids['waiting'],
                                     requestId=ids['question'], result={'answers': {'colour': {'answers': ['alpha', 'beta']}}}))
    expect(dock).to_have_count(0)

    stop = page.locator('.dd-run-actions').get_by_role('button', name='立即停止', exact=True)
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'running', revision:f.controlIds.running}, {canStop:true});
    }""")
    expect(stop).to_be_enabled()
    capture('stop')
    stop.click()
    op_ids.append(check_control_post(page, 3, action='stop', conversationId=shared, revision=ids['running']))
    assert len(set(op_ids)) == len(op_ids)

    running_deliveries = page.evaluate("providerFixture.controlDelivered.filter(read => read.revision === providerFixture.controlIds.running).length")
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'running', revision:f.controlIds.newer},
        {revision:f.controlIds.running, canStop:true});
    }""")
    page.wait_for_function("count => providerFixture.controlDelivered.filter(read => read.revision === providerFixture.controlIds.running).length > count",
                           arg=running_deliveries)
    expect(stop).to_have_count(0)
    assert page.evaluate('providerFixture.controlPosts.length') == 4

    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'idle', revision:f.controlIds.idle}, {canStop:false});
    }""")
    expect(stop).to_have_count(0)
    select_control_model(page, 'Claude 测试模型')
    draft.fill('旧模型快照的草稿保留')
    idle_deliveries = page.evaluate("providerFixture.controlDelivered.filter(read => read.revision === providerFixture.controlIds.idle).length")
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'idle', revision:f.controlIds.newer},
        {revision:f.controlIds.idle, models:f.controlModels, requests:f.controlRequests, canStop:true});
    }""")
    page.wait_for_function("count => providerFixture.controlDelivered.filter(read => read.revision === providerFixture.controlIds.idle).length > count",
                           arg=idle_deliveries)
    expect(page.get_by_role('button', name='模型与推理', exact=True)).to_be_enabled()
    expect(dock).to_have_count(0)
    expect(stop).to_have_count(0)
    send.click()
    expect(page.get_by_role('alert')).to_contain_text('草稿已保留')
    expect(draft).to_have_value('旧模型快照的草稿保留')
    assert page.evaluate('providerFixture.controlPosts.length === 4 && providerFixture.posted.length === 1')

    page.evaluate("""() => {
      const f = providerFixture;
      f.holdControl(f.shared);
      f.setControlState(f.shared, {status:'waiting', revision:f.controlIds.waiting}, {requests:f.controlRequests});
    }""")
    page.wait_for_function('() => providerFixture.controlHeld(providerFixture.shared)')
    open_chat_in_drawer(page, 'Antigravity 控制会话 B')
    expect(page.get_by_role('heading', name=re.compile('会话 ID ' + another))).to_be_visible()
    draft.fill('切换后的独立草稿')
    waiting_deliveries = page.evaluate("providerFixture.controlDelivered.filter(read => read.revision === providerFixture.controlIds.waiting).length")
    page.evaluate('providerFixture.releaseControl(providerFixture.shared)')
    page.wait_for_function("count => providerFixture.controlDelivered.filter(read => read.revision === providerFixture.controlIds.waiting).length > count",
                           arg=waiting_deliveries)
    expect(dock).to_have_count(0)
    expect(draft).to_have_value('切换后的独立草稿')
    page.get_by_role('button', name='模型与推理', exact=True).click()
    picker = page.get_by_role('dialog', name='模型与推理')
    expect(picker.get_by_role('button', name='Claude 测试模型', exact=True)).to_have_count(0)
    picker.get_by_role('button', name='Gemini 测试模型', exact=True).click()
    picker.get_by_role('button', name='完成', exact=True).click()
    send.click()
    check_control_post(page, 4, action='send_model', conversationId=another, revision=ids['other'],
                       model='gemini-3-6-flash-medium', text='切换后的独立草稿')
    expect(draft).to_have_value('')
    open_chat_in_drawer(page, 'Antigravity 控制会话 A')
    expect(draft).to_have_value('旧模型快照的草稿保留')
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'waiting', revision:f.controlIds.waiting}, {canStop:true});
    }""")
    expect(dock.get_by_text('模拟 Antigravity 命令请求', exact=True)).to_be_visible()
    expect(stop).to_be_enabled()
    capture('waiting-stop')
    stop.click()
    check_control_post(page, 5, action='stop', conversationId=shared, revision=ids['waiting'])
    expect(draft).to_have_value('旧模型快照的草稿保留')


def test_antigravity_control_receipts(page):
    draft = page.locator('.dd-composer textarea')
    send = page.get_by_role('button', name='发送', exact=True)
    verify = page.get_by_role('button', name='我已在电脑上核对', exact=True)
    confirming = page.get_by_text('已受理，正在核对 Antigravity 原对话。', exact=True)

    enter_control_mode(page, 'v1.3')
    expect(page.get_by_role('button', name='新对话', exact=True)).to_be_visible()
    ident, revision = page.evaluate('[providerFixture.shared, providerFixture.controlIds.idle]')
    select_control_model(page, 'Claude 测试模型')
    draft.fill('同一会话已经开始原任务')
    page.evaluate('providerFixture.holdControlReply()')
    send.click()
    check_control_post(page, 0, action='send_model', conversationId=ident, revision=revision,
                       model='claude-sonnet-5-5-medium', text='同一会话已经开始原任务')
    page.wait_for_function('() => providerFixture.controlReplyHeld()')
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'running',revision:f.controlIds.running}, {canStop:true});
    }""")
    expect(page.get_by_text('运行中', exact=True)).to_be_visible()
    page.evaluate("providerFixture.releaseControlReply('applied')")
    expect(draft).to_have_value('')
    expect(verify).to_have_count(0)

    enter_control_mode(page, 'v1.3')
    select_control_model(page, 'Claude 测试模型')
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'running',revision:f.controlIds.running,canQueue:true,canSteer:true}, {canStop:true});
    }""")
    for index, (label, mode) in enumerate((('排队', 'queue'), ('下一步引导', 'steer'))):
        draft.fill('运行中的模拟补充 ' + mode)
        page.locator('.dd-run-actions').get_by_role('button', name=label, exact=True).click()
        page.wait_for_function('index => providerFixture.posted.length > index', arg=index)
        assert page.evaluate("""([index, mode]) => {
          const f = providerFixture;
          const post = f.posted[index];
          return post.conversationId === f.shared && post.revision === f.controlIds.running &&
            post.mode === mode && !('model' in post) && f.controlPosts.length === 0;
        }""", [index, mode])
        if mode == 'queue':
            expect(page.get_by_text('已提交排队', exact=False).first).to_be_visible()
        else:
            expect(page.locator('.dd-run-actions').get_by_role('button', name='立即停止', exact=True)).to_be_enabled()
            page.evaluate("providerFixture.receipt('applied')")
            expect(draft).to_have_value('')
    page.evaluate("providerFixture.receipt('applied', {index:0})")

    enter_control_mode(page, 'v1.3')
    select_control_model(page, 'Claude 测试模型')
    draft.fill('只收到提交回执的草稿')
    page.evaluate('providerFixture.holdControlReply()')
    send.click()
    operation = check_control_post(page, 0, action='send_model', conversationId=ident, revision=revision,
                                   model='claude-sonnet-5-5-medium', text='只收到提交回执的草稿')
    page.wait_for_function('() => providerFixture.controlReplyHeld()')
    page.evaluate("providerFixture.releaseControlReply('accepted')")
    expect(confirming).to_be_visible()
    expect(verify).to_have_count(0)
    expect(draft).to_have_value('只收到提交回执的草稿')
    expect(send).to_be_disabled()
    assert page.evaluate('opId => Object.values(localStorage).some(value => value.includes(opId))', operation)

    open_chat_in_drawer(page, 'Antigravity 控制会话 B')
    expect(verify).to_have_count(0)
    expect(draft).to_have_value('')
    open_chat_in_drawer(page, 'Antigravity 控制会话 A')
    expect(confirming).to_be_visible()
    expect(send).to_be_disabled()
    expect(draft).to_have_value('只收到提交回执的草稿')
    assert page.evaluate('providerFixture.controlPosts.length === 1 && !providerFixture.posted.length')

    page.reload()
    open_chat_in_drawer(page, 'Antigravity 控制会话 A')
    expect(confirming).to_be_visible()
    expect(send).to_be_disabled()
    expect(draft).to_have_value('只收到提交回执的草稿')
    assert page.evaluate('providerFixture.controlPosts.length + providerFixture.posted.length') == 0
    page.evaluate("opId => providerFixture.setControlReceipt(opId, 'applied')", operation)
    expect(draft).to_have_value('')
    expect(verify).to_have_count(0)
    assert not page.evaluate('opId => Object.values(localStorage).some(value => value.includes(opId))', operation)
    assert page.evaluate('providerFixture.controlPosts.length + providerFixture.posted.length') == 0


def test_antigravity_aged_receipt(page):
    enter_control_mode(page, 'v1.3')
    page.evaluate("""() => {
      const f = providerFixture, opId = '33000000-0000-4000-8000-000000000099';
      localStorage.setItem('deskduo-antigravity-control:'+JSON.stringify(['http://100.64.0.1:4556',f.shared]),
        JSON.stringify({opId, action:'stop', since:Date.now()-3600000, status:'unknown'}));
      sessionStorage.setItem('synthetic-control-receipt:'+opId,
        JSON.stringify({provider:'antigravity',conversationId:f.shared,opId,action:'stop',status:'applied'}));
    }""")
    page.reload()
    open_chat_in_drawer(page, 'Antigravity 控制会话 A')
    expect(page.get_by_text('原任务已停止。', exact=True)).to_be_visible()
    expect(page.locator('.dd-composer textarea')).to_be_editable()
    expect(page.get_by_text('我已在电脑上核对', exact=True)).to_have_count(0)
    assert page.evaluate('providerFixture.controlPosts.length + providerFixture.posted.length') == 0


def test_restoring_pairing(browser, init, url):
    for paired in (True, False):
        page = browser.new_page(viewport={'width':393,'height':852}, is_mobile=True, has_touch=True)
        page.add_init_script(init + """
          fixture.restorePairing = () => new Promise(resolve => {window.resolveLocalPairing=resolve});
          fixture.connectSaved = () => new Promise(resolve => {window.resolveSavedConnection=resolve});
        """)
        page.goto(url)
        expect(page.locator('.dd-restore')).to_be_visible()
        expect(page.get_by_role('button', name='扫码配对')).to_have_count(0)
        page.wait_for_function("() => typeof resolveLocalPairing === 'function'")
        page.evaluate("""paired => window.resolveLocalPairing(paired
          ? {phase:'offline',name:'开发电脑',origin:'http://100.64.0.1:4556'} : {phase:'unpaired'})""", paired)
        if paired:
            expect(page.get_by_role('heading', name='AgentRelay 工作台')).to_be_visible()
            expect(page.get_by_role('button', name='扫码配对')).to_have_count(0)
            page.wait_for_function("() => typeof resolveSavedConnection === 'function'")
            page.evaluate("resolveSavedConnection({phase:'connected',name:'开发电脑',origin:'http://100.64.0.1:4556'})")
        else:
            expect(page.get_by_role('button', name='扫码配对')).to_be_visible()
        page.close()


def test_list_refresh_failure_while_connected(page):
    page.reload()
    listed = page.locator('.dd-threads').get_by_text('项目评审记录', exact=True)
    expect(listed).to_be_visible()
    page.evaluate('fixture.failThreadList = true')
    page.get_by_role('button', name='刷新', exact=True).click()
    expect(page.get_by_role('button', name='刷新', exact=True)).to_be_enabled()
    expect(page.locator('.dd-page .dd-notice')).to_have_count(0)
    expect(listed).to_be_visible()
    expect(page.locator('.dd-computer')).to_contain_text('已连接')
    page.evaluate('fixture.failThreadList = false')
    page.get_by_role('button', name='刷新', exact=True).click()


def test_history_retries_without_connection_banner(page):
    page.reload()
    page.evaluate("""() => {
      fixture.historyAttempts = 0;
      fixture.historyPage = () => {
        if (++fixture.historyAttempts === 1) throw { code:'OFFLINE', message:'connection fixture failure' };
        return {items:[{turnId:'retry-turn',item:{type:'agentMessage',id:'retry-reply',text:'恢复后读取的历史'}}],
          nextCursor:null, activeTurnId:null};
      };
    }""")
    open_chat_in_drawer(page, '项目评审记录')
    page.wait_for_function('() => fixture.historyAttempts > 0')
    expect(page.locator('.dd-dock [role=alert]')).to_have_count(0)
    expect(page.get_by_text('恢复后读取的历史', exact=True)).to_be_visible()
    assert page.evaluate('fixture.historyAttempts >= 2')
    page.reload()


def test_offline_delivery_and_heartbeat(page, comparison_dir):
    page.evaluate('localStorage.clear(); sessionStorage.clear()')
    page.reload()
    open_chat_in_drawer(page, '项目评审记录')
    expect(page.get_by_text('上一轮的结论', exact=True)).to_be_visible()
    page.wait_for_function("() => Object.keys(localStorage).some(key => key.includes('codex-rows'))")
    page.evaluate("fixture.connect('offline')")
    model = page.get_by_role('button', name='模型与推理', exact=True)
    expect(model).to_be_enabled()
    model.click()
    expect(page.get_by_role('dialog', name='模型与推理')).to_be_visible()
    page.get_by_role('button', name='完成', exact=True).click()
    plus = open_plus_sheet(page)
    expect(plus.get_by_role('button', name='添加图片', exact=True)).to_be_enabled()
    plus.get_by_role('button', name='关闭选择面板').click()
    draft = page.locator('.dd-composer textarea')
    draft.fill('取消这条离线草稿')
    page.get_by_role('button', name='发送', exact=True).click()
    page.get_by_role('button', name=re.compile('取消这条离线草稿')).click()
    expect(draft).to_have_value('取消这条离线草稿')
    draft.fill('重连后只发送一次')
    page.get_by_role('button', name='发送', exact=True).click()
    bubble = page.get_by_role('button', name=re.compile('待发送.*重连后只发送一次'))
    expect(bubble).to_be_visible()
    expect(page.get_by_role('button', name='等待发送')).to_have_attribute('aria-busy', 'true')
    page.reload()
    open_chat_in_drawer(page, '项目评审记录')
    expect(bubble).to_be_visible()
    assert page.evaluate("fixture.calls.filter(call => call.method === 'turn/start').length") == 0
    page.evaluate("fixture.connect('connected')")
    expect(bubble).to_have_count(0)
    assert page.evaluate("""() => {
      const sent = fixture.calls.filter(call => call.method === 'turn/start');
      return sent.length === 1 && sent[0].actionId === sent[0].params.clientUserMessageId;
    }""")
    page.evaluate("""() => {
      fixture.turn = null;
      fixture.historyPage = () => ({activeTurnId:null,nextCursor:null,items:[
        {turnId:'h1',item:{type:'agentMessage',id:'h1',text:'<heartbeat><decision>NOTIFY</decision><message>已完成测试检查</message></heartbeat>'}},
        {turnId:'h2',item:{type:'agentMessage',id:'h2',text:'<heartbeat><decision>DONT_NOTIFY</decision><message>无变化，不显示</message></heartbeat>'}},
      ]});
    }""")
    open_chat_in_drawer(page, 'Antigravity 同 ID')
    open_chat_in_drawer(page, '项目评审记录')
    expect(page.get_by_text('自动检查：已完成测试检查', exact=True)).to_be_visible()
    expect(page.get_by_text('无变化，不显示', exact=False)).to_have_count(0)
    expect(page.get_by_text('<heartbeat>', exact=False)).to_have_count(0)
    if comparison_dir:
        comparison_dir.mkdir(exist_ok=True, parents=True)
        page.screenshot(path=comparison_dir / 'heartbeat.png', animations='disabled')
    go_home(page)
    page.get_by_role('button', name='设置').click()
    page.get_by_text('连接记录', exact=True).click()
    expect(page.get_by_text('重连耗时 1.8 秒', exact=False)).to_be_visible()
    if comparison_dir: page.screenshot(path=comparison_dir / 'connection-records.png', animations='disabled')
    page.reload()


def test_antigravity_offline_delivery(page):
    enter_control_mode(page, 'v1.3')
    page.evaluate("fixture.connect('offline')")
    expect(page.get_by_role('button', name='模型与推理', exact=True)).to_be_enabled()
    page.locator('.dd-composer textarea').fill('Antigravity 待发送')
    page.get_by_role('button', name='发送', exact=True).click()
    expect(page.get_by_role('button', name=re.compile('待发送.*Antigravity 待发送'))).to_be_visible()
    assert page.evaluate('providerFixture.posted.length') == 0
    page.evaluate("fixture.connect('connected')")
    page.wait_for_function('() => providerFixture.posted.length === 1')
    page.evaluate("providerFixture.receipt('applied')")
    expect(page.get_by_role('button', name=re.compile('待发送.*Antigravity 待发送'))).to_have_count(0)
    assert page.evaluate("providerFixture.posted[0].mode === 'idle'")


def test_deferred_answer_already_resolved(page):
    enter_control_mode(page, 'v1.3')
    page.evaluate("""() => {
      const f=providerFixture;
      const revision=f.controlIds.waiting;
      f.setControlState(f.shared,{status:'running',revision},{runState:'waiting',requests:f.controlRequests,canStop:true});
    }""")
    expect(page.get_by_role('button', name='允许一次', exact=True)).to_be_visible()
    page.evaluate("fixture.connect('offline')")
    page.get_by_role('button', name='允许一次', exact=True).click()
    expect(page.get_by_role('button', name=re.compile('待提交回复'))).to_be_visible()
    page.evaluate("""() => {
      const f=providerFixture;
      f.setControlState(f.shared,{status:'running',revision:f.controlIds.waiting},{runState:'running',requests:[],canStop:true});
      fixture.connect('connected');
    }""")
    expect(page.get_by_text('已在电脑上处理', exact=True)).to_be_visible()
    assert page.evaluate('providerFixture.controlPosts.length === 0')


def test_antigravity_recovers_old_idle_conversation(page):
    enter_control_mode(page, 'v1.3')
    page.evaluate("""() => {
      const f=providerFixture;
      f.setControlState(f.shared,{status:'idle',revision:null,nativeRevision:null},
        {runState:'idle',canSendModel:true,currentModel:f.controlModels[0]});
      fixture.connect('offline');
    }""")
    page.locator('.dd-composer textarea').fill('旧会话重连送达')
    page.get_by_role('button', name='发送', exact=True).click()
    expect(page.get_by_role('button', name=re.compile('待发送.*旧会话重连送达'))).to_be_visible()
    page.evaluate("fixture.connect('connected')")
    page.wait_for_function("() => providerFixture.controlPosts.length === 1")
    assert page.evaluate("providerFixture.controlPosts[0].model === providerFixture.controlModels[0].id")
    expect(page.get_by_role('button', name=re.compile('待发送.*旧会话重连送达'))).to_have_count(0)

def test_antigravity_queue_actions(page):
    for action, label, legacy in [('send_now', '立即发送', False), ('cancel', '取消排队', False),
                                  ('cancel', '取消排队', True)]:
        enter_control_mode(page, 'v1.3', queue_actions=True, legacy_pending=legacy)
        page.evaluate("""native => {
          const f=providerFixture;
          const opId = '40000000-0000-4000-8000-000000000071';
          f.setControlState(f.shared,{status:'idle', revision:f.controlIds.newer, backgroundRunning:true,
            canQueue:true, queuedOperation: native ? null : { opId, revision:f.controlIds.newer, status:'pending' }},
            {runState:'running', canStop:false, waitingDelivery:native ? [{opId, preview:'已在桌面排队', hasImages:false}] : []});
        }""", legacy or action == 'send_now')
        row = page.locator('.dd-queued-message')
        expect(row).to_have_count(1)
        if action == 'send_now':
            expect(row).to_contain_text('已在桌面排队')
        draft = page.locator('.dd-composer textarea')
        if legacy:
            expect(page.get_by_text('我已在电脑上核对', exact=True)).to_have_count(0)
        else:
            draft.fill('另外一份新草稿')
        button = row.get_by_role('button', name=label, exact=True)
        expect(button).to_be_enabled()
        button.evaluate('el => {el.click(); el.click()}')
        page.wait_for_function('() => !!fixture.finishQueueUpdate')
        expect(row.get_by_role('button', name='取消排队', exact=True)).to_be_disabled()
        writes = page.evaluate("fixture.calls.filter(c => c.method === 'provider/antigravity/queue/update')")
        assert len(writes) == 1
        params = writes[0]['params']
        assert set(params) == {'conversationId', 'targetOpId', 'opId', 'action'}
        assert params['conversationId'] == page.evaluate('providerFixture.shared')
        assert params['targetOpId'] == '40000000-0000-4000-8000-000000000071'
        assert params['opId'] != params['targetOpId'] and params['action'] == action
        page.evaluate('fixture.finishQueueUpdate()')
        expect(row).to_have_count(0)
        if legacy:
            assert page.evaluate("""!localStorage.getItem('deskduo:provider-operation:' +
              JSON.stringify(['http://100.64.0.1:4556','antigravity',fixture.id]))""")
            draft.fill('取消后可以正常输入')
            expect(page.get_by_role('button', name='发送', exact=True)).to_be_enabled()
            expect(page.get_by_role('button', name='排队', exact=True)).to_be_enabled()
        else:
            expect(draft).to_have_value('另外一份新草稿')
        assert page.evaluate('providerFixture.posted.length + providerFixture.controlPosts.length') == 0


def test_antigravity_background_send(page):
    enter_control_mode(page, 'v1.3')
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'idle', backgroundRunning:true, revision:f.controlIds.newer, canSteer:false, canQueue:false, canStopNext:false,
        runtime:{startedAt:new Date().toISOString(), lastEvent:{kind:'stopped', at:new Date().toISOString()}}},
        {runState:'running', canStop:false, stopUnavailable:'background_only'});
    }""")
    expect(page.get_by_text('后台任务仍在运行', exact=True)).to_be_visible()
    expect(page.get_by_text('如需停止后台任务，请在电脑上的 Antigravity 操作。')).to_have_count(0)
    expect(page.get_by_role('button', name='模型与推理', exact=True)).to_be_enabled()
    draft = page.get_by_placeholder('发消息…')
    draft.fill('后台运行期间发送')
    page.get_by_role('button', name='发送', exact=True).click()
    page.wait_for_function("() => providerFixture.posted[0]?.mode === 'idle' && providerFixture.posted[0]?.revision === providerFixture.controlIds.newer")
    assert page.evaluate('providerFixture.controlPosts.length === 0')


def test_antigravity_round_stop_button(page):
    enter_control_mode(page, 'v1.3')
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'running', revision:f.controlIds.running, canSteer:false},
        {runState:'running', canStop:true, requests:[]});
    }""")
    expect(page.locator('.dd-run-actions').get_by_role('button', name='立即停止', exact=True)).to_be_enabled()
    stop = page.get_by_role('button', name='立即停止', exact=True).and_(page.locator('.dd-send'))
    stop.click()
    page.wait_for_function("() => providerFixture.controlPosts[0]?.action === 'stop'")


def test_antigravity_file_permission_and_unconfirmed_stop(page):
    enter_control_mode(page, 'v1.3')
    conversation, revision = page.evaluate('[providerFixture.shared, providerFixture.controlIds.running]')
    file_id = 'c' * 64
    target = 'file:///C:/Example/Outside/test.ini'
    page.evaluate("""([requestId, target]) => {
      const f = providerFixture;
      const {shared, controlIds} = f;
      const revision = controlIds.running;
      f.setControlState(shared, {status:'running', revision}, {runState:'waiting', canStop:false,
        stopUnavailable:'native_turn_unconfirmed', requests:[{
          requestId, method:'item/permissions/requestApproval', params:{ threadId:shared, turnId:revision,
            permissionKind:'file', permissions:{action:'file_access', target}, availableDecisions:['decline','accept'] },
        }] });
    }""", [file_id, target])
    expect(page.get_by_text('电脑尚未确认当前执行轮次，如需立即停止请在电脑上操作。', exact=True)).to_be_visible()
    expect(page.get_by_role('button', name='立即停止', exact=True)).to_have_count(0)
    expect(page.get_by_text('允许访问工作区外的文件？', exact=True)).to_be_visible()
    expect(page.get_by_text(target, exact=True)).to_be_visible()
    expect(page.get_by_role('button', name='本次会话允许', exact=True)).to_have_count(0)
    page.get_by_role('button', name='允许一次', exact=True).click()
    check_control_post(page, 0, action='respond', conversationId=conversation, revision=revision,
                       requestId=file_id, result={'decision': 'accept'})


def test_antigravity_current_model(page):
    enter_control_mode(page, 'v1.3')
    picker = page.get_by_role('button', name='模型与推理', exact=True)
    expect(picker).to_have_attribute('title', '跟随桌面 · Claude Sonnet 5.5 (Low)')
    expect(picker).to_have_attribute('data-following', 'true')
    expect(picker).to_have_text('跟随 · Sonnet 5.5')
    page.evaluate("""() => {
      const f = providerFixture;
      f.setControlState(f.shared, {status:'idle', revision:f.controlIds.newer}, {currentModel:f.controlModels[1]});
    }""")
    expect(picker).to_have_text('跟随 · Gemini 测试模型')
    expect(picker).to_have_attribute('data-following', 'true')
    select_control_model(page, 'Claude 测试模型')
    expect(picker).to_have_text('Claude 测试模型')
    expect(picker).not_to_have_attribute('data-following', 'true')
    select_control_model(page, 'Gemini 测试模型')
    expect(picker).to_have_text('Gemini 测试模型')
    expect(picker).not_to_have_attribute('data-following', 'true')
    assert page.evaluate('providerFixture.controlPosts.length === 0')


def test_compose_usage_and_effort_row(page):
    enter_control_mode(page, 'v1.3')
    page.evaluate("""() => {
      const f = providerFixture;
      const models = [
        {id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)'},
        {id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)'},
        {id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)'},
        {id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)'},
        {id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)'},
      ];
      f.quota = {observedAt:new Date().toISOString(),bars:[
        {label:'Gemini', minutes:10080, usedPercent:5},
        {label:'Gemini', minutes:300, usedPercent:87},
        {label:'Claude / GPT', minutes:300, usedPercent:1},
      ]};
      f.setControlState(f.shared, {status:'idle', revision:f.controlIds.newer}, {models, currentModel:models[0]});
    }""")
    pill = page.get_by_role('button', name='模型与推理', exact=True)
    expect(pill).to_have_attribute('title', '跟随桌面 · Claude Sonnet 5.5 · Low')
    expect(pill).to_have_attribute('data-following', 'true')
    expect(pill).to_have_text('跟随 · Sonnet 5.5')
    pill.click()
    sheet = page.get_by_role('dialog', name='模型与推理')
    efforts = sheet.get_by_role('region', name='推理强度')
    expect(efforts.get_by_role('button', name='High', exact=True)).to_have_count(0)
    efforts.get_by_role('button', name='Medium', exact=True).click()
    sheet.get_by_role('button', name='完成', exact=True).click()
    expect(pill).to_have_text('Sonnet 5.5 · Medium')
    pill.click()
    sheet.get_by_role('region', name='模型').get_by_role('button', name='Gemini 4 Neon', exact=True).click()
    efforts.get_by_role('button', name='XHigh', exact=True).click()
    sheet.get_by_role('button', name='完成', exact=True).click()
    expect(pill).to_have_attribute('title', 'Gemini 4 Neon · XHigh')
    expect(pill).to_have_text('Neon · XHigh')
    pill.click()
    sheet.get_by_role('region', name='模型').get_by_role('button', name='Claude Opus 5.5 (High)', exact=True).click()
    expect(sheet.get_by_role('region', name='推理强度')).to_have_count(0)
    sheet.get_by_role('button', name='完成', exact=True).click()
    assert page.evaluate('providerFixture.controlPosts.length === 0')

    open_chat_in_drawer(page, '项目评审记录')
    # Verify 48px single-row 3-control glass capsule and 4-slot single-row top chrome
    assert page.locator('.dd-composer-row').evaluate("""row => {
      const rowBox = row.getBoundingClientRect();
      const parts = [...row.querySelectorAll('.dd-composer-plus, textarea, .dd-send')].map(el => el.getBoundingClientRect());
      return parts.length === 3 &&
        rowBox.height <= 56 &&
        Math.max(...parts.map(box => box.top)) < Math.min(...parts.map(box => box.bottom)) &&
        parts[0].right <= parts[1].left + 1 && parts[1].right <= parts[2].left + 1 &&
        parts.every(box => box.left >= rowBox.left - 1 && box.right <= rowBox.right + 1);
    }""")
    assert page.locator('.dd-chat-top').evaluate("""bar => {
      const barBox = bar.getBoundingClientRect();
      const slots = [...bar.querySelectorAll(':scope > button, :scope > .dd-crumb, .dd-chat-top-right > button')]
        .map(el => el.getBoundingClientRect());
      return slots.length === 4 &&
        Math.max(...slots.map(box => box.top)) < Math.min(...slots.map(box => box.bottom)) &&
        slots.every((box, i) => box.left >= barBox.left - 1 && box.right <= barBox.right + 1 &&
          (i === 0 || slots[i - 1].right <= box.left + 1));
    }""")
    plus = open_plus_sheet(page)
    expect(plus.locator('.dd-usage-button[data-kind=context]')).to_be_visible()
    expect(plus.locator('.dd-usage-button[data-kind=quota]')).to_have_count(0)
    page.evaluate("""() => {
      fixture.authMethod = 'chatgpt';
      fixture.rateLimits = {primary:{windowDurationMins:300,usedPercent:85},secondary:{windowDurationMins:10080,usedPercent:10}};
      fixture.serverFrame({type:'event',method:'account/updated',params:{}});
      fixture.context(fixture.id, 500, 1000);
    }""")
    quota = plus.get_by_role('button', name=re.compile('5 小时额度剩余 15%'))
    expect(quota).to_be_visible()
    expect(quota.locator('.dd-usage-ring')).to_have_css('--dd-usage-color', '#F87171')
    quota.click()
    expect(page.get_by_role('dialog', name='上下文与额度')).to_be_visible()
    page.get_by_role('button', name='关闭', exact=True).click()
    open_plus_sheet(page).locator('.dd-usage-button[data-kind=context]').click()
    expect(page.get_by_role('dialog', name='上下文与额度')).to_be_visible()
    page.get_by_role('button', name='关闭', exact=True).click()


def test_local_usage(page):
    day = page.evaluate("""() => {
      const dt = new Date(); dt.setHours(0,0,0,0);
      window.usageRequests = [];
      const now = {grossInput:2000,cachedInput:1500,newInput:500,output:250,calls:3,turns:2};
      const before = {grossInput:3600,cachedInput:3000,newInput:600,output:500,calls:6,turns:4};
      const total = Object.fromEntries(Object.keys(now).map(key => [key,now[key]+before[key]]));
      const projects = [{id:'test-a',name:'今日项目'}, {id:'test-b',name:'昨天项目'}];
      const hours = [{hour:+dt,...now},{hour:+dt-3600000,...before}];
      fixture.usageRead = params => {
        usageRequests.push(params);
        if (params.from === undefined) return {status:'ready',updatedAt:Date.now(),totals:total,
          tools:{codex:now,antigravity:before},hours};
        const from = Number(params.from);
        const buckets = hours.map((entry,i) => ({...entry,project:projects[i],tool:i?'antigravity':'codex',model:'test'}))
          .filter(entry => entry.hour>=from && entry.hour<from+params.hours*3600000);
        return {buckets};
      };
      return +dt;
    }""")
    toggle = page.get_by_role('button', name='打开用量统计')
    expect(toggle).to_be_visible()
    # The fixture is set after initial workbench mount; refreshing the statistic
    # requests a fresh sample through the same paired bridge.
    toggle.click()
    page.get_by_role('button', name='刷新', exact=True).click()
    expect(page.get_by_role('heading', name='用量统计')).to_be_visible()
    expect(page.get_by_text('75.0%', exact=True)).to_be_visible()
    expect(page.get_by_role('img', name='00:00 · 2.25K Token')).to_be_visible()
    expect(page.get_by_text('今日项目', exact=True)).to_be_visible()
    page.get_by_role('button', name=re.compile(' · 4.1K Token')).click()
    expect(page.get_by_role('img', name='23:00 · 4.1K Token')).to_be_visible()
    expect(page.get_by_text('昨天项目', exact=True)).to_be_visible()
    expect(page.get_by_text('缓存 83.3%', exact=True)).to_be_visible()
    assert page.evaluate('day => usageRequests.some(r => Number(r.from) === day && r.hours === 24)', day)
    page.get_by_role('button', name='返回工作台').click()
    expect(page.get_by_role('heading', name='AgentRelay 工作台')).to_be_visible()
    expect(page.get_by_text('6.35K', exact=True)).to_be_visible()


def save_comparisons(directory, captures):
    from io import BytesIO
    from PIL import Image

    directory.mkdir(parents=True, exist_ok=True)
    for provider, panel in captures:
        if provider != 'codex':
            continue
        codex = Image.open(BytesIO(captures['codex', panel]))
        ag = Image.open(BytesIO(captures['antigravity', panel]))
        margin = 12
        pair = Image.new('RGB', (codex.width + margin + ag.width, max(codex.height, ag.height)), '#24242b')
        pair.paste(codex, (0, 0))
        pair.paste(ag, (codex.width + margin, 0))
        pair.save(directory / f'{panel}.png')


def main():
    directory = Path(__file__).resolve().parent
    args = argparse.ArgumentParser()
    args.add_argument('--dist', type=Path, default=directory.parent / 'dist')
    args.add_argument('--comparison-dir', type=Path)
    args.add_argument('--control-only', action='store_true')
    options = args.parse_args()
    assert (options.dist / 'index.html').is_file(), 'Build the mobile web bundle first.'
    init = (
        'window.deskDuoSyntheticConversationId="20000000-0000-4000-8000-000000000001";\n'
        + (directory / 'existing-chat-fixture.js').read_text(encoding='utf-8') + '\n'
        + (directory / 'multi-provider-fixture.js').read_text(encoding='utf-8')
    )
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(StaticFiles, directory=options.dist)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(channel='chrome', headless=True)
                page = browser.new_page(viewport={'width':393,'height':852}, is_mobile=True, has_touch=True)
                page.set_default_timeout(7000)
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.add_init_script(init)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                try:
                    test_restoring_pairing(browser, init, f'http://127.0.0.1:{server.server_port}')
                    test_list_refresh_failure_while_connected(page)
                    test_history_retries_without_connection_banner(page)
                    test_offline_delivery_and_heartbeat(page, options.comparison_dir)
                    if not options.control_only:
                        test_chat_scope(page)
                        test_previous_gateway(page)
                        test_global_gateway(page)
                        test_parity_gateway(page, options.comparison_dir)
                        test_antigravity_creation(page, options.comparison_dir)
                        test_antigravity_restart(page)
                        test_antigravity_file_links(page, options.comparison_dir)
                        test_mobile_image_gestures(page)
                        test_workbench_quota(page, options.comparison_dir)
                        test_quota_cache(page)
                    test_antigravity_orchestrator_and_follow(page)
                    test_antigravity_controls_without_capability(page)
                    test_antigravity_offline_delivery(page)
                    test_deferred_answer_already_resolved(page)
                    test_antigravity_recovers_old_idle_conversation(page)
                    test_antigravity_conversation_controls(page, options.comparison_dir)
                    test_antigravity_control_receipts(page)
                    test_antigravity_aged_receipt(page)
                    test_antigravity_queue_actions(page)
                    test_antigravity_background_send(page)
                    test_antigravity_round_stop_button(page)
                    test_antigravity_file_permission_and_unconfirmed_stop(page)
                    test_antigravity_current_model(page)
                    test_compose_usage_and_effort_row(page)
                    if not options.control_only:
                        usage = browser.new_page(viewport={'width':393,'height':852}, is_mobile=True, has_touch=True,
                                                 timezone_id='Asia/Shanghai')
                        usage.add_init_script(init)
                        usage.goto(f'http://127.0.0.1:{server.server_port}')
                        test_local_usage(usage)
                        usage.close()
                except AssertionError:
                    print(page.locator('body').aria_snapshot())
                    print('Page errors:', errors)
                    raise
                assert not errors, errors
                browser.close()
        finally:
            server.shutdown()
    print('PASS Antigravity control capabilities, next-message model, exact approval and question identities, immediate stop, stale snapshot isolation, and receipt recovery.')
    if not options.control_only:
        print('PASS dual-provider drawer, history, draft and event isolation; Antigravity discovery, send, queue, next-step steer/stop, waiting, narrow layout, project creation by ID, restart recovery, and file links.')


if __name__ == '__main__':
    main()
