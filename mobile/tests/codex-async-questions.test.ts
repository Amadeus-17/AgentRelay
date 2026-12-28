import assert from 'node:assert/strict';
import { test } from 'node:test';
import { questionItemId, serializeQuestionReplies } from '../../gateway/src/shared/async-user-input';
import { AsyncQuestionIndex, QuestionCheckTimeout, questionIntro, questionStates, withinQuestionCheck } from '../src/codex-async-questions';

const questions = [{ title: '选择水果', options: ['苹果', '橙子'] }, { title: '补充说明', options: null }];
const prompt = { id: 'call-1', type: 'agentMessage', text: '', questions };
const primary = { questionItemId: questionItemId('call-1', 0), question: questions[0].title, answer: '橙子' };
const secondary = { questionItemId: questionItemId('call-1', 1), question: questions[1].title, answer: '任意自定义答复' };
const entry = (item: unknown) => ({ turnId: 'turn-A', item });

test('replies can precede the paged question; a completed group never becomes actionable on replay', () => {
  const index = new AsyncQuestionIndex('chat');
  index.history([entry({ id: 'u', type: 'userMessage', content: [{ type: 'text', text: serializeQuestionReplies([primary]) }] })]);
  index.history([entry(prompt)]);
  const group = questionStates(index, 1).pending[0]!;
  assert.deepEqual(group.questions.map(q => q.id), [secondary.questionItemId]);
  assert.deepEqual(index.validate(group, serializeQuestionReplies([secondary])), [secondary]);
  assert.throws(() => index.validate(group, serializeQuestionReplies([primary])));
  assert.throws(() => index.validate({ ...group, turnId: 'wrong' }, serializeQuestionReplies([secondary])));
  assert.throws(() => index.validate({ ...group, threadId: 'wrong' }, serializeQuestionReplies([secondary])));
  index.recordAnswers([secondary]);
  index.history([entry(prompt)]);
  assert.deepEqual(questionStates(index, 0).pending, []);
  assert.deepEqual(questionStates(index, 0).history.get('turn-A/call-1')?.map(q => q.answer), ['橙子', '任意自定义答复']);
});

test('only native items in the correct thread create a form; a zero snapshot closes unanswered history', () => {
  const index = new AsyncQuestionIndex('chat');
  index.history([entry({ id:'plain', type:'agentMessage', text:'选择水果？\n- 苹果\n- 橙子' })]);
  index.event({ type:'event', method:'item/completed', params:{ threadId:'other',turnId:'t',item:prompt } });
  assert.equal(questionStates(index, 2).pending.length, 0);
  index.event({ type:'event', method:'turn/completed', params:{ threadId:'chat',turn:{id:'turn-A',items:[prompt]} } });
  assert.equal(questionStates(index, 2).pending[0]?.questions.length, 2);
  assert.equal(questionStates(index, 0).pending.length, 0);
  assert.equal(questionStates(index, 0).history.get('turn-A/call-1')?.[0]?.open, false);
  assert.equal(questionIntro('前言\n选择水果\n- 苹果\n- 橙子\n补充说明', questions), '前言');
  assert.equal(questionIntro('请阅读原说明。', questions), '请阅读原说明。');
});

test('a normal follow-up closes the earlier prompt without manufacturing a selection', () => {
  const index = new AsyncQuestionIndex('chat');
  const ordinary = { type: 'userMessage', id: 'new-input', content: [{ type: 'text', text: '不用限制了' }] };
  index.history([entry(prompt)]);
  const old = questionStates(index, 2).pending[0]!;
  index.event({ type: 'event', method: 'item/started', params: {threadId:'other',turnId:'B',item:ordinary} });
  assert.equal(questionStates(index, 2).pending.length, 1);
  index.event({ type: 'event', method: 'item/started', params: {threadId:'chat',turnId:'B',item:ordinary} });
  assert.deepEqual(questionStates(index, 2).pending, []);
  assert.deepEqual(questionStates(index, 2).history.get('turn-A/call-1')?.map(q => [q.open, q.answer]),
    [[false, undefined], [false, undefined]]);
  assert.throws(() => index.validate(old, serializeQuestionReplies([primary, secondary])));
  index.history([entry(prompt)], true);
  assert.deepEqual(questionStates(index, 2).pending, []);
  index.recordAnswers([primary]);
  assert.equal(questionStates(index, 2).history.get('turn-A/call-1')?.[0]?.answer, primary.answer);
});

test('new pending prompt survives paging and duplicate input, old offline answer is rejected', () => {
  const input = { type:'userMessage', id:'next', content:[{type:'text',text:'继续'}] };
  const latest = [entry(input), entry({...prompt, id:'call-2'})];
  const index = new AsyncQuestionIndex('chat');
  index.history(latest);
  index.history([entry(prompt)], true);
  index.history(latest);
  index.event({type:'event',method:'item/completed',params:{threadId:'chat',turnId:'turn-A',item:input}});
  assert.deepEqual(questionStates(index, 4).pending.map(g=>g.messageId), ['call-2']);
  assert.throws(() => index.validate([...index.groups.values()].find(g=>g.messageId==='call-1')!,
    serializeQuestionReplies([primary,secondary])));
});

test('late question history cannot proceed past the verification deadline', async () => {
  let release = () => {};
  const page = new Promise<void>(resolve => { release = resolve; });
  let verified = false;
  await assert.rejects(withinQuestionCheck(async check => {
    await page;
    check();
    verified = true;
  }, 5), QuestionCheckTimeout);
  release();
  await page;
  assert.equal(verified, false);
  assert.equal(await withinQuestionCheck(async check => { check(); return 'ready'; }), 'ready');
});

test('an overdue validation cannot commit while a suspended timer still awaits its turn', async () => {
  await assert.rejects(withinQuestionCheck(async check => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12);
    check();
  }, 4), QuestionCheckTimeout);
});
