"""Build mobile with npm run build, then run this script with Python Playwright and Chrome installed."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
from threading import Thread

from playwright.sync_api import expect, sync_playwright
from composer_images import test_historical_images, test_image_attachments


class StaticFiles(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def pick_setting(page, control, option):
    page.get_by_role('button', name='模型与推理', exact=True).click()
    sheet = page.get_by_role('dialog', name='模型与推理')
    expect(sheet).to_be_visible()
    section = sheet.get_by_role('region', name=control, exact=True)
    button = section.get_by_role('button', name=option, exact=True)
    button.click()
    expect(button).to_have_attribute('aria-pressed', 'true')
    sheet.get_by_role('button', name='完成', exact=True).click()


def go_home(page):
    page.get_by_role('button', name='全部对话', exact=True).click()
    page.get_by_role('complementary', name='全部对话').get_by_role('button', name='回到工作台', exact=True).click()


def open_plus_sheet(page):
    page.get_by_role('button', name='添加与本对话设置', exact=True).click()
    sheet = page.get_by_role('dialog', name='添加与本对话设置')
    expect(sheet).to_be_visible()
    return sheet


def test_reply_copy(page):
    answer = '## 验证结果\n\n**正常**。参见[报告](https://example.org/report)。\n\n| 项目 | 状态 |\n| --- | --- |\n| 检查 | 通过 |\n\n```js\nlet x = 3;\n```\n\n完整结尾。'
    page.evaluate("""text => {
        const items = [
          {turnId:'prior',item:{id:'before',type:'agentMessage',text:'上一条回复'}},
          {turnId:'turn',item:{id:'q',type:'userMessage',content:[{type:'text',text:'这次的结果呢'}]}},
          {turnId:'turn',item:{id:'p',type:'agentMessage',phase:'commentary',text:'正在核对'}},
          {turnId:'turn',item:{id:'tool',type:'commandExecution',command:'demo-test',status:'completed'}},
          {turnId:'turn',item:{id:'final',type:'agentMessage',phase:'final_answer',text}},
        ];
        fixture.historyPage = () => ({items, activeTurnId:null, nextCursor:null, turns:[]});
    }""",answer)
    page.get_by_role('button', name='项目评审记录', exact=False).first.click()
    buttons = page.locator('.dd-reply-copy')
    expect(buttons).to_have_count(2)
    reply = buttons.last
    expect(reply).to_have_accessible_name('复制回复')
    reply.click()
    expect(reply).to_have_accessible_name('已复制回复')
    assert page.evaluate('fixture.copied') == answer
    page.get_by_role('button', name='复制代码', exact=True).click()
    assert page.evaluate('fixture.copied') == 'let x = 3;'
    buttons.first.click()
    assert page.evaluate('fixture.copied') == '上一条回复'
    page.evaluate('fixture.denyCopy = true')
    reply.click()
    expect(reply).to_have_accessible_name('复制失败，请重试')
    assert page.evaluate('fixture.copied') == '上一条回复'
    print('PASS copy full answer, separate code, previous reply and denied clipboard')


def test_computer_page_link(page):
    page.evaluate("""() => {
        const text = '[打开实时监控](http://127.0.0.1:8080/?tab=cpu#server/alpha) [普通网站](https://example.org/)';
        fixture.historyPage = () => ({items:[{turnId:'past',item:{id:'reply',type:'agentMessage',text}}],
            activeTurnId:null, nextCursor:null, turns:[]});
    }""")
    page.get_by_role('button', name='项目评审记录', exact=False).first.click()
    link = page.locator('[data-file-kind=web]')
    expect(link).to_contain_text('打开实时监控')
    expect(page.locator('a[href="https://example.org/"]')).to_be_visible()
    before = page.url
    link.click()
    page.wait_for_function("fixture.computerPage?.gateway && fixture.computerPage.url === 'http://127.0.0.1:8080/?tab=cpu#server/alpha'")
    assert page.url == before
    print('PASS in-app computer link, retained hash, external link unchanged')


def test_large_history_send(page):
    # The Windows gateway separates large user images from the history JSON.
    # An unavailable preview must not stop the next user message.
    page.evaluate("""() => {
        const paths = Array.from({length:12}, (_,i) =>
            'C:/__AgentRelayHistory__/' + (i+1).toString(16).padStart(64, '0') + '.png');
        fixture.historyImageFixture = {paths, reads:[], retry:paths.at(-1),
            png:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='};
        const rows = paths.flatMap((path, i) => [
            {turnId:'past'+i,item:{id:'photo'+i,type:'userMessage',content:[{type:'localImage',path}]}},
            {turnId:'past'+i,item:{id:'reply'+i,type:'agentMessage',text:'图片回复 '+i}},
        ]);
        fixture.historyPage = ({limit}) => ({
            items:limit === 1 ? rows.slice(-1) : rows, activeTurnId:null, nextCursor:null,turns:[]
        });
    }""")
    page.get_by_role('button', name='项目评审记录', exact=False).first.click()
    expect(page.get_by_text('图片回复 11', exact=True)).to_be_visible()
    page.wait_for_function('fixture.historyImageFixture.retried === true')
    draft = page.locator('.dd-composer textarea')
    draft.fill('图片加载失败后仍可发送')
    send = page.get_by_role('button', name='发送', exact=True)
    expect(send).to_be_enabled()
    send.click()
    page.wait_for_function("fixture.calls.some(c => c.method === 'turn/start')")
    assert page.evaluate("fixture.calls.filter(c => c.method === 'turn/start').length") == 1
    expect(draft).to_have_value('')
    print('PASS photo-heavy history, failed preview and one subsequent send')


def test_existing_chat(page):
    page.get_by_role('button', name='项目评审记录', exact=False).first.click()
    draft = page.locator('.dd-composer textarea')
    expect(draft).to_be_enabled()
    expect(page.get_by_text('上一轮的结论', exact=True)).to_be_visible()
    assert page.evaluate("Object.keys(localStorage).every(key => !key.startsWith('deskduo-test:'))")
    send = page.get_by_role('button', name='发送', exact=True)

    def calls(method):
        return page.evaluate("method => fixture.calls.filter(r => r.method === method)", method)

    def await_call(method, count):
        page.wait_for_function("([m, n]) => fixture.calls.filter(r => r.method === m).length === n",
                               arg=[method, count])

    model_pill = page.get_by_role('button', name='模型与推理', exact=True)
    expect(model_pill).to_be_enabled()
    model_pill.click()
    sheet = page.get_by_role('dialog', name='模型与推理')
    assert sheet.get_by_role('region', name='推理强度').get_by_role('button').all_text_contents() == ['跟随桌面', '高']
    page.keyboard.press('Escape')
    pick_setting(page, '模型', 'small')
    pick_setting(page, '推理强度', '轻度')

    page.evaluate("fixture.resumeId = 'different-thread'")
    draft.fill('第一条跟进')
    send.click()
    expect(page.get_by_role('alert')).to_contain_text('变化')
    expect(draft).to_have_value('第一条跟进')
    assert not calls('turn/start')

    page.evaluate("fixture.resumeId = fixture.id")
    send.click()
    await_call('turn/start', 1)
    expect(draft).to_have_value('')
    sent = calls('turn/start')[0]
    assert sent['params']['threadId'] == 'existing-project'
    assert sent['params']['input'][0]['text'] == '第一条跟进' and sent['actionId']
    assert (sent['params']['model'], sent['params']['effort']) == ('small', 'low')
    pick_setting(page, '模型', 'large')
    expect(model_pill).to_have_attribute('title', re.compile(r'推理·跟随桌面$'))
    pick_setting(page, '推理强度', '高')
    expect(page.get_by_text('所选设置将在下一次直接发送时生效。')).to_be_visible()
    assert len(calls('turn/start')) == 1 and not calls('thread/settings/update')

    draft.fill('现在补充')
    page.get_by_role('button', name='立即引导', exact=True).click()
    await_call('turn/steer', 1)
    steer = calls('turn/steer')[0]
    assert steer['params']['expectedTurnId'] == 'turn-a' and steer['params']['threadId'] == 'existing-project'
    assert 'model' not in steer['params'] and 'effort' not in steer['params']
    expect(draft).to_have_value('')

    draft.fill('下一轮跟进')
    page.get_by_role('button', name='排队', exact=True).click()
    await_call('thread/queue/add', 1)
    queued = calls('thread/queue/add')[0]
    assert queued['params']['threadId'] == 'existing-project' and queued['params']['input'][0]['text'] == '下一轮跟进'
    assert 'model' not in queued['params'] and 'effort' not in queued['params']
    expect(draft).to_have_value('')

    page.evaluate("""fixture.request(41, 'item/commandExecution/requestApproval',
                   {command:'echo demo', availableDecisions:['decline']})""")
    page.get_by_role('button', name='拒绝', exact=True).click()
    page.wait_for_function("() => fixture.replies.some(r => r.requestId === 41 && r.result.decision === 'decline')")
    page.evaluate("""fixture.request(42, 'item/tool/requestUserInput', {questions:[
                   {id:'choice',header:'版本',question:'保留哪个版本？',options:[{label:'甲版',description:'第一版'}]}]})""")
    page.get_by_role('button', name='甲版', exact=False).click()
    page.get_by_role('button', name='提交回答', exact=True).click()
    page.wait_for_function("() => fixture.replies.some(r => r.requestId === 42 && r.result.answers.choice.answers[0] === '甲版')")

    page.evaluate("fixture.turn = 'turn-b'")
    draft.fill('状态变化时留下')
    page.get_by_role('button', name='立即引导', exact=True).click()
    expect(page.get_by_role('alert')).to_contain_text('轮次已变化')
    expect(draft).to_have_value('状态变化时留下')
    assert len(calls('turn/steer')) == 1
    draft.fill('')
    page.get_by_role('button', name='停止', exact=True).first.click()
    await_call('turn/interrupt', 1)
    assert calls('turn/interrupt')[0]['params'] == {'threadId':'existing-project','turnId':'turn-b'}

    page.evaluate('fixture.loseOnSend = true')
    draft.fill('掉线时保留')
    send.click()
    acknowledge = page.get_by_role('button', name='我已在电脑上核对')
    expect(acknowledge).to_be_visible()
    page.evaluate("fixture.connect('connected')")
    expect(send).to_be_disabled()
    expect(draft).to_have_value('掉线时保留')
    assert len(calls('turn/start')) == 2
    assert (calls('turn/start')[1]['params']['model'], calls('turn/start')[1]['params']['effort']) == ('large', 'high')
    acknowledge.click()
    expect(send).to_be_enabled()
    assert len(calls('turn/start')) == 2
    page_writes = calls('turn/start') + calls('turn/steer') + calls('thread/queue/add') + calls('turn/interrupt')
    assert all(r['params']['threadId'] == 'existing-project' for r in page_writes)
    assert len({r['actionId'] for r in page_writes}) == len(page_writes)

    # The ordinary "+" action leaves naming to Codex, including the first send on an untitled thread.
    page.get_by_role('button', name='新对话', exact=True).click()
    expect(page.get_by_role('heading', name='新对话')).to_be_visible()
    assert not calls('thread/start')
    project = page.get_by_role('button', name='选择项目')
    expect(project).to_contain_text('评审项目')
    project.click()
    page.get_by_role('dialog', name='选择项目').get_by_role('button', name='备用项目', exact=False).click()
    expect(project).to_contain_text('备用项目')
    page.evaluate("fixture.loseOnSend = false; fixture.turn = null; fixture.failFirst = true")
    draft.fill('新对话的第一句')
    send.click()
    await_call('turn/start', 3)
    expect(page.get_by_role('alert')).to_contain_text('合成拒绝')
    expect(draft).to_have_value('新对话的第一句')
    assert calls('thread/start')[-1]['params']['cwd'] == 'E:/Projects/Spare'
    page.evaluate("fixture.failFirst = false")
    send.click()
    await_call('turn/start', 4)
    assert calls('turn/start')[-1]['params']['threadId'] == 'new-chat'
    assert len(calls('thread/start')) == 1 and not calls('thread/name/set')


def test_instant_jump_to_older_history(page):
    page.evaluate("""() => {
      const latest = Array.from({length: 2100}, (_, index) => {
        const text = '历史记录 ' + index;
        const item = index % 2
          ? {id: String(index), type: 'agentMessage', text}
          : {id: String(index), type: 'userMessage', content: [{type:'text', text}]};
        return {turnId:'turn-' + Math.floor(index / 2), item};
      });
      fixture.olderReads = 0;
      fixture.historyPage = params => {
        if (!params.before) return {items: latest, nextCursor:'older', activeTurnId:null};
        fixture.olderReads++;
        return {items:[{turnId:'first',item:{id:'first',type:'agentMessage',text:'最早一条'}}],
          nextCursor:null,activeTurnId:null};
      };
      // Jump after the initial end scroll, before the next batch of row measurements.
      function jump(event) {
        const pane = event.target;
        if (!pane.classList?.contains('dd-chat-scroll') || pane.scrollTop < 50000) return;
        document.removeEventListener('scroll', jump, true);
        requestAnimationFrame(() => {
          fixture.jumpedFrom = pane.scrollTop;
          pane.scrollTop = 0;
        });
      }
      document.addEventListener('scroll', jump, true);
    }""")
    page.get_by_role('button', name='项目评审记录', exact=False).first.click()
    page.wait_for_function('() => fixture.jumpedFrom > 50000')
    page.wait_for_function('() => fixture.olderReads === 1')
    pane = page.locator('.dd-chat-scroll')
    oldest = pane.get_by_text('最早一条', exact=True)
    expect(oldest).to_be_in_viewport()
    # Keyboard / viewport resizes also preserve a reader's position at the top.
    page.set_viewport_size({'width':393,'height':650})
    page.evaluate("""async () => {
      for (let n = 0; n < 12; n++) await new Promise(requestAnimationFrame);
    }""")
    expect(oldest).to_be_in_viewport()
    assert pane.evaluate('s => s.scrollTop < s.clientHeight')
    assert page.evaluate('fixture.olderReads') == 1


def test_context_meter(page):
    page.get_by_role('button', name='项目评审记录', exact=False).first.click()
    plus = open_plus_sheet(page)
    meter = plus.get_by_role('button', name='查看上下文与额度', exact=False)
    expect(meter).to_have_attribute('aria-label', '上下文占用未知，查看上下文与额度')
    page.evaluate("fixture.context('another-thread', 72, 100)")
    expect(meter).to_have_attribute('aria-label', '上下文占用未知，查看上下文与额度')
    for percent, color in [(69, '#8B80D6'), (70, '#FBBF24'), (90, '#FBBF24'), (91, '#F87171')]:
        page.evaluate('v => fixture.context(fixture.id, v * 1000, 100000)', percent)
        expect(meter).to_have_attribute('aria-label', f'上下文已用 {percent}%，查看上下文与额度')
        assert meter.locator('.dd-usage-ring').evaluate("e => e.style.getPropertyValue('--dd-usage-color')") == color
    meter.click()
    sheet = page.get_by_role('dialog', name='上下文与额度')
    expect(sheet).to_contain_text('91,000')
    expect(sheet).to_contain_text('100,000')
    expect(sheet).to_contain_text('按 API 计费')
    sheet.get_by_role('button', name='关闭').click()
    expect(sheet).not_to_be_visible()


def test_continued_question(page):
    thread = page.locator('.dd-threads .dd-thread').first
    expect(thread).to_be_visible()
    page.evaluate("""() => {
        const old = {turnId:'t-old',item:{id:'q-old',type:'agentMessage',questions:[{title:'旧问题',options:['一','二']}]}};
        fixture.questionEntries=[old];
        fixture.historyPage=()=>({items:fixture.questionEntries, nextCursor:null, activeTurnId:null});
        fixture.serverFrame({type:'questions.snapshot',counts:{[fixture.id]:1}});
    }""")
    thread.click()
    card = page.get_by_role('region', name='等待回答的问题')
    expect(card).to_contain_text('旧问题')
    page.evaluate("""() => {
        const input = {type:'userMessage',id:'continued',content:[{type:'text',text:'改变主意了，先恢复'}]};
        fixture.questionEntries.push({turnId:'t-new',item:input});
        fixture.serverFrame({type:'event',method:'item/started',params:{threadId:fixture.id,turnId:'t-new',item:input}});
    }""")
    # The question count can be late; the confirmed native user message is sufficient.
    expect(card).to_have_count(0)
    expect(page.locator('.dd-question-record')).to_contain_text('历史提问')
    expect(page.locator('.dd-question-record')).not_to_contain_text('已回答')
    page.evaluate("""() => {
        const q = {type:'agentMessage',id:'q-new',questions:[{title:'新问题',options:['三','四']}]};
        fixture.serverFrame({type:'event',method:'item/completed',params:{threadId:fixture.id,turnId:'t-new',item:q}});
        fixture.serverFrame({type:'event',method:'item/completed',params:{threadId:fixture.id,turnId:'t-new',item:fixture.questionEntries[1].item}});
    }""")
    expect(card).to_contain_text('新问题')
    expect(card).not_to_contain_text('旧问题')
    assert not page.evaluate("fixture.calls.some(r=>['turn/start','turn/steer'].includes(r.method))")
    print('PASS ordinary follow-up retires old prompt, fresh question survives replay without sending')


def test_async_questions(page):
    thread = page.locator('.dd-threads .dd-thread').first
    expect(thread).to_be_visible()
    page.evaluate("""() => {
      const questions = [{title:'选择水果？',options:['苹果','橙子']},{title:'数量？',options:null}];
      fixture.turn='turn-Q';
      fixture.questionEntries=[{turnId:'turn-Q',item:{id:'call-Q',type:'agentMessage',text:'',questions}}];
      fixture.historyPage=() => ({items:fixture.questionEntries,nextCursor:null,activeTurnId:fixture.turn});
      fixture.serverFrame({type:'questions.snapshot',counts:{[fixture.id]:2}});
    }""")
    expect(thread).to_contain_text('等你处理')
    page.get_by_role('button', name='全部对话', exact=True).click()
    expect(page.locator('.dd-drawer .dd-thread').first).to_contain_text('等你处理')
    page.get_by_role('button', name='关闭', exact=True).click()
    page.evaluate("""() => {
      fixture.serverFrame({type:'event',method:'thread/status/changed',params:{threadId:fixture.id,status:{type:'active',activeFlags:[{type:'waitingOnApproval'}]}}});
      fixture.serverFrame({type:'questions.snapshot',counts:{}});
    }""")
    expect(thread).to_contain_text('等你处理')
    page.evaluate("""() => {
      fixture.serverFrame({type:'event',method:'thread/status/changed',params:{threadId:fixture.id,status:{type:'idle'}}});
    }""")
    expect(thread).not_to_contain_text('等你处理')
    page.evaluate("fixture.serverFrame({type:'questions.snapshot',counts:{[fixture.id]:2}})")
    thread.click()
    card = page.get_by_role('region', name='等待回答的问题')
    submit = card.get_by_role('button', name='提交回答')
    expect(submit).to_be_disabled()
    card.get_by_role('button', name='橙子').click()
    expect(submit).to_be_disabled()
    card.get_by_role('textbox', name='数量？：自定义答案').fill('三份')
    page.locator('.dd-composer textarea').fill('另一条尚未发出的草稿')
    assert not page.evaluate("fixture.calls.some(r=>r.method==='turn/steer')")
    page.evaluate("""() => {
        const original=fixture.historyPage;
        fixture.historyPage=params=>params.limit===40 && !fixture.releaseQuestionCheck
          ? new Promise(resolve=>{fixture.releaseQuestionCheck=()=>resolve(original(params));}) : original(params);
    }""")
    submit.click()
    expect(card.get_by_role('button', name='核对原对话…')).to_be_visible()
    expect(page.get_by_role('button', name='立即引导', exact=True)).to_be_enabled()
    assert not page.evaluate("fixture.calls.some(r=>r.method==='turn/steer')")
    page.evaluate('fixture.releaseQuestionCheck()')
    page.wait_for_function("() => fixture.calls.some(r=>r.method==='turn/steer')")
    write = page.evaluate("fixture.calls.find(r=>r.method==='turn/steer')")
    assert write['params']['threadId'] == 'existing-project' and write['params']['expectedTurnId'] == 'turn-Q'
    wire = write['params']['input'][0]['text']
    assert 'send_user_message_question_reply' in wire and '橙子' in wire and '三份' in wire
    expect(card).to_have_count(0)
    expect(page.locator('.dd-question-record')).to_contain_text('已回答 · 橙子')
    expect(page.locator('.dd-composer textarea')).to_have_value('另一条尚未发出的草稿')
    page.evaluate("""text => {
      fixture.questionEntries.push({turnId:'turn-Q',item:{id:'answer-Q',type:'userMessage',content:[{type:'text',text}]}});
      fixture.serverFrame({type:'questions.snapshot',counts:{}});
    }""", wire)
    go_home(page)
    thread.click()
    expect(page.locator('.dd-question-record')).to_contain_text('已回答 · 三份')
    expect(page.get_by_role('button', name='提交回答')).to_have_count(0)
    expect(page.locator('.dd-msg-user')).not_to_contain_text('send_user_message_question_reply')
    page.locator('.dd-composer textarea').fill('')


def test_question_verification_timeout(page):
    page.evaluate("""() => {
        fixture.turn='turn-wait';
        const rows=[{turnId:fixture.turn,item:{type:'agentMessage',id:'slow-question',text:'',
          questions:[{title:'缓慢核对',options:['同意']}]}}];
        fixture.historyPage=params=>params.limit===40 && !fixture.fastQuestion
          ? new Promise(resolve=>{fixture.releaseLate=()=>resolve({items:rows,nextCursor:null,activeTurnId:fixture.turn});})
          : {items:rows,nextCursor:null,activeTurnId:fixture.turn};
        fixture.serverFrame({type:'questions.snapshot',counts:{[fixture.id]:1}});
    }""")
    page.locator('.dd-threads .dd-thread').first.click()
    card=page.get_by_role('region',name='等待回答的问题')
    card.get_by_role('button',name='同意').click()
    page.locator('.dd-composer textarea').fill('继续保存另一条草稿')
    card.get_by_role('button',name='提交回答').click()
    expect(card.get_by_text('回答没有发出',exact=False)).to_be_visible(timeout=12000)
    expect(card.get_by_role('button',name='提交回答')).to_be_enabled()
    expect(page.get_by_role('button',name='立即引导',exact=True)).to_be_enabled()
    page.evaluate('fixture.releaseLate()')
    assert not page.evaluate("fixture.calls.some(r=>r.method==='turn/steer'||r.method==='turn/start')")
    expect(page.locator('.dd-composer textarea')).to_have_value('继续保存另一条草稿')

    # A new click may start a fresh check; a pause/resume invalidates this click
    # even when the same healthy socket is reused and its HTTP response arrives later.
    page.evaluate("delete fixture.releaseLate")
    card.get_by_role('button',name='提交回答').click()
    expect(card.get_by_role('button',name='核对原对话…')).to_be_visible()
    page.wait_for_function("()=>typeof fixture.releaseLate==='function'")
    page.evaluate("fixture.nativeEvent('pause',{})")
    page.wait_for_timeout(150)
    page.evaluate("fixture.nativeEvent('resume',{})")
    page.wait_for_timeout(150)
    page.evaluate("fixture.releaseLate()")
    expect(card.get_by_text('回答没有发出',exact=False)).to_be_visible()
    assert not page.evaluate("fixture.calls.some(r=>r.method==='turn/steer'||r.method==='turn/start')")

    # An offline answer can be canceled. Its form must become usable again,
    # keeping both the selected answer and the separate conversation draft.
    page.evaluate("fixture.connect('offline')")
    card.get_by_role('button',name='提交回答').click()
    expect(card).to_contain_text('回答待发送')
    page.evaluate("delete fixture.releaseLate; fixture.connect('connected')")
    page.wait_for_function("()=>typeof fixture.releaseLate==='function'")
    page.locator('.dd-outbox-bubble').click()
    page.evaluate("fixture.releaseLate()")
    expect(card.get_by_role('button',name='提交回答')).to_be_enabled()
    expect(card.get_by_role('button',name='同意')).to_have_attribute('aria-pressed','true')
    expect(page.locator('.dd-composer textarea')).to_have_value('继续保存另一条草稿')
    assert not page.evaluate("fixture.calls.some(r=>r.method==='turn/steer'||r.method==='turn/start')")
    # A confirmed outbox answer leaves no actionable card even if its history echo is late.
    page.evaluate("fixture.fastQuestion=true; fixture.connect('offline')")
    card.get_by_role('button',name='提交回答').click()
    expect(card).to_contain_text('回答待发送')
    page.evaluate("fixture.connect('connected')")
    page.wait_for_function("()=>fixture.calls.filter(r=>r.method==='turn/steer').length===1")
    expect(card).to_have_count(0)
    expect(page.locator('.dd-question-record')).to_contain_text('已回答 · 同意')
    expect(page.locator('.dd-composer textarea')).to_have_value('继续保存另一条草稿')


def test_connected_gateway_with_offline_desktop(page):
    page.locator('.dd-threads .dd-thread').first.click()
    expect(page.get_by_text('上一轮的结论',exact=True)).to_be_visible()
    page.evaluate("fixture.serverFrame({type:'bridge.status',status:'offline'})")
    expect(page.locator('.dd-crumb .dd-pill')).to_have_text('Codex 未就绪')
    page.locator('.dd-composer textarea').fill('等待电脑恢复')
    page.get_by_role('button',name='发送',exact=True).click()
    expect(page.locator('.dd-outbox-bubble')).to_contain_text('等待电脑恢复')
    assert not page.evaluate("fixture.calls.some(r=>r.method==='turn/start')")
    page.evaluate("fixture.serverFrame({type:'bridge.status',status:'ready'})")
    page.wait_for_function("()=>fixture.calls.filter(r=>r.method==='turn/start').length===1")
    expect(page.locator('.dd-outbox-bubble')).to_have_count(0)


def test_older_async_question_and_desktop_race(page):
    row = page.locator('.dd-threads .dd-thread').first
    expect(row).to_be_visible()
    page.evaluate("""() => {
      fixture.turn=null;
      const old={turnId:'old-turn',item:{id:'old-call',type:'agentMessage',text:'',questions:[{title:'补充内容',options:null}]}};
      fixture.head=[{turnId:'newer-turn',item:{id:'newer-message',type:'agentMessage',text:'更新记录'}}];
      fixture.historyPage=params=>({items:params.before?[old]:fixture.head,activeTurnId:fixture.turn,nextCursor:params.before?null:'older-async'});
      fixture.serverFrame({type:'questions.snapshot',counts:{[fixture.id]:1}});
    }""")
    row.click()
    card = page.get_by_role('region', name='等待回答的问题')
    card.get_by_role('textbox', name='补充内容：自定义答案').fill('刚输入的答案')
    # The other client answered while our card was visible. The cursor recheck must catch it
    # even if the question-count notification has not reached this socket yet.
    page.evaluate("""() => {
      const answer={questionItemId:JSON.stringify(['request_user_input_async','old-call',0]),question:'补充内容',answer:'电脑已回答'};
      fixture.head.push({turnId:'desktop-answer',item:{id:'desktop-envelop',type:'userMessage',content:[{type:'text',
        text:'<send_user_message_question_reply>'+JSON.stringify([answer])+'</send_user_message_question_reply>'}]}});
    }""")
    card.get_by_role('button', name='提交回答').click()
    expect(card).to_have_count(0)
    assert not page.evaluate("fixture.calls.some(r=>r.method==='turn/start'||r.method==='turn/steer')")
    # The same prompt on a genuinely unanswered thread can start a new turn while idle.
    page.goto(page.url)
    expect(row).to_be_visible()
    page.evaluate("""() => {
      fixture.turn=null;
      fixture.historyPage=()=>({items:[{turnId:'prior',item:{id:'idle-call',type:'agentMessage',
        text:'请选择',questions:[{title:'请选择',options:['A','B']}]}}],activeTurnId:fixture.turn,nextCursor:null});
      fixture.serverFrame({type:'questions.snapshot',counts:{[fixture.id]:1}});
    }""")
    row.click()
    card.get_by_role('button', name='B', exact=True).click()
    card.get_by_role('button', name='提交回答').click()
    page.wait_for_function("() => fixture.calls.some(r=>r.method==='turn/start')")
    assert page.evaluate("fixture.calls.find(r=>r.method==='turn/start').params.threadId") == 'existing-project'
    expect(page.locator('.dd-question-record')).to_contain_text('已回答 · B')


def test_compact_model_labels(page):
    page.get_by_role('button', name='项目评审记录', exact=False).first.click()
    pick_setting(page, '模型', 'GPT-6.2 Astra')
    pick_setting(page, '推理强度', 'Ultra')
    label = page.locator('.dd-chrome-model > span')
    expect(label).to_have_text(re.compile(r'^6\.2-astra · (?:Ultra|ultra|超高)$'))
    for width in [320, 360, 393]:
        page.set_viewport_size({'width': width, 'height': 852})
        assert label.evaluate('n => n.clientWidth >= n.scrollWidth'), width


def test_native_notification_visibility(page):
    row = page.get_by_role('button', name='项目评审记录', exact=False).first
    expect(row).to_be_visible()
    page.wait_for_function("() => fixture.visibleThread === null")
    row.click()
    page.wait_for_function("() => fixture.visibleThread === fixture.id")
    page.get_by_role('button', name='全部对话', exact=True).click()
    page.wait_for_function("() => fixture.visibleThread === null")
    page.get_by_role('button', name='关闭', exact=True).click()
    page.wait_for_function("() => fixture.visibleThread === fixture.id")
    page.evaluate("""() => {
        Object.defineProperty(document, 'hidden', {configurable: true, value: true});
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    page.wait_for_function("() => fixture.visibleThread === null")
    page.evaluate("""() => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    page.wait_for_function("() => fixture.visibleThread === fixture.id")
    go_home(page)
    page.wait_for_function("() => fixture.visibleThread === null")


def test_gateway_restart_notice(page):
    page.wait_for_function("() => fixture.calls.some(frame => frame.type === 'sync.resume')")
    banner = page.locator('.dd-restart-notice')
    expect(banner).to_have_count(0)
    page.evaluate("""fixture.serverFrame({type:'bridge.status',status:'restarting',
        message:'untrusted fixture copy',epoch:'test-epoch',sequence:1})""")
    expect(banner).to_have_text('网关即将重启连接恢复后会自动同步，草稿会保留。')
    page.get_by_role('button', name='项目评审记录', exact=False).first.click()
    expect(page.locator('.dd-chat .dd-restart-notice')).to_be_visible()
    field = page.locator('.dd-composer textarea')
    field.fill('重启期间保留的草稿')
    page.evaluate("fixture.connect('offline')")
    expect(banner).to_contain_text('网关正在重启')
    expect(field).to_have_value('重启期间保留的草稿')
    expect(page.get_by_role('button', name='发送', exact=True)).to_be_enabled()
    page.evaluate("""() => {
        fixture.holdSync = true;
        fixture.resumeCount = fixture.calls.filter(frame => frame.type === 'sync.resume').length;
        fixture.connect('connected');
    }""")
    page.wait_for_function("() => fixture.calls.filter(frame => frame.type === 'sync.resume').length > fixture.resumeCount")
    expect(banner).to_contain_text('网关正在重启')
    page.evaluate("""fixture.serverFrame({type:'sync.ready',epoch:'new-epoch',sequence:0,resumed:false})""")
    expect(banner).to_have_count(0)
    page.evaluate("""fixture.serverFrame({type:'bridge.status',status:'restarting',epoch:'test-epoch',sequence:1})""")
    expect(banner).to_have_count(0)
    expect(field).to_have_value('重启期间保留的草稿')
    page.evaluate("fixture.connect('offline')")
    page.get_by_role('button', name='发送', exact=True).click()
    queued = page.locator('.dd-outbox-bubble')
    expect(queued).to_contain_text('重启期间保留的草稿')
    expect(banner).to_have_count(0)
    assert page.evaluate("fixture.calls.every(call => !['turn/start','turn/steer','thread/queue/add'].includes(call.method))")
    queued.click()
    expect(field).to_have_value('重启期间保留的草稿')

    go_home(page)
    page.evaluate("""() => {
        fixture.connect('connected');
        fixture.serverFrame({type:'bridge.status',status:'restarting',epoch:'new-epoch',sequence:2});
    }""")
    expect(banner).to_be_visible()
    page.evaluate("fixture.connect('connected', 'http://100.64.0.2:4556')")
    expect(banner).to_have_count(0)


def test_gateway_restart_notice_expires(page):
    page.clock.install()
    page.wait_for_function("() => fixture.calls.some(frame => frame.type === 'sync.resume')")
    banner = page.locator('.dd-restart-notice')
    page.evaluate("""() => {
        fixture.serverFrame({type:'bridge.status',status:'restarting',epoch:'test-epoch',sequence:1});
        fixture.connect('offline');
    }""")
    expect(banner).to_contain_text('网关正在重启')
    page.clock.fast_forward(30_100)
    expect(banner).to_have_count(0)
    expect(page.locator('.dd-computer')).to_contain_text('已断开')
    page.evaluate("""fixture.serverFrame({type:'bridge.status',status:'restarting',epoch:'test-epoch',sequence:1})""")
    expect(banner).to_have_count(0)


def main():
    tests = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument('--dist', type=Path, default=tests.parent / 'dist')
    args = parser.parse_args()
    if not (args.dist / 'index.html').is_file():
        parser.error('Build the mobile web assets first.')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(StaticFiles, directory=args.dist)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(channel='chrome', headless=True)
                page = browser.new_page(viewport={'width':393,'height':852}, is_mobile=True, has_touch=True)
                page.set_default_timeout(6000)
                errors = []
                page.on('pageerror', lambda e: errors.append(str(e)))
                page.add_init_script(path=tests / 'existing-chat-fixture.js')
                page.add_init_script("""
                    if (location.hash === '#test') localStorage.setItem('deskduo-test-ui', '1');
                """)
                page.goto(f'http://127.0.0.1:{server.server_port}/#test')
                expect(page.locator('.dd-app')).to_be_visible()
                assert page.evaluate("localStorage.getItem('deskduo-test-ui')") is None
                page.evaluate("history.replaceState(null, '', location.pathname)")
                test_existing_chat(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_reply_copy(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_computer_page_link(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_large_history_send(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_native_notification_visibility(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_gateway_restart_notice(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_compact_model_labels(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_instant_jump_to_older_history(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_context_meter(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_continued_question(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_async_questions(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_question_verification_timeout(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_connected_gateway_with_offline_desktop(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_older_async_question_and_desktop_race(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_image_attachments(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_historical_images(page)
                page.goto(f'http://127.0.0.1:{server.server_port}')
                test_gateway_restart_notice_expires(page)
                assert not errors, errors
                browser.close()
        finally:
            server.shutdown()
    print('PASS ordinary chat writes, target/turn guards, disconnect recovery, gateway restart notice, untitled chat creation, instant jump to older history, and historical images')


if __name__ == '__main__':
    main()

