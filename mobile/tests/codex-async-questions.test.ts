import assert from 'node:assert/strict';
import { test } from 'node:test';
import { questionItemId, serializeQuestionReplies } from '../../gateway/src/shared/async-user-input';
import { AsyncQuestionIndex, questionIntro, questionStates } from '../src/codex-async-questions';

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

test('skipping an async question group removes it from pending and marks history closed across replay', () => {
  const index = new AsyncQuestionIndex('chat');
  index.history([entry(prompt)]);
  const pending = questionStates(index, 2).pending;
  assert.equal(pending.length, 1);
  index.skip(pending[0]!.questions.map(q => q.id));
  assert.deepEqual(questionStates(index, 2).pending, []);
  assert.deepEqual(questionStates(index, 2).history.get('turn-A/call-1')?.map(q => q.open), [false, false]);
  index.history([entry(prompt)]);
  assert.deepEqual(questionStates(index, 2).pending, []);
});

test('an ordinary user follow-up message automatically closes older pending async questions', () => {
  const index = new AsyncQuestionIndex('chat');
  index.history([entry(prompt)]);
  assert.equal(questionStates(index, 2).pending.length, 1);
  index.event({
    type: 'event',
    method: 'item/started',
    params: {
      threadId: 'chat',
      turnId: 'turn-B',
      item: { id: 'user-next', type: 'userMessage', content: [{ type: 'text', text: '直接开始下一步吧' }] },
    },
  });
  assert.deepEqual(questionStates(index, 2).pending, []);
  assert.deepEqual(questionStates(index, 2).history.get('turn-A/call-1')?.map(q => q.open), [false, false]);
});

test('authoritative desktop summary overrides stale zero snapshot and clears cleanly when desktop has none', () => {
  const index = new AsyncQuestionIndex('chat');
  const initialUser = { id: 'u-start', type: 'userMessage', content: [{ type: 'text', text: '.' }] };
  index.reconcileSummary([entry(initialUser), entry(prompt)]);
  assert.equal(questionStates(index, 0).pending.length, 1);
  assert.equal(questionStates(index, 0).pending[0]?.questions.length, 2);
  // Desktop summary with no questions clears pending immediately.
  index.reconcileSummary([]);
  assert.deepEqual(questionStates(index, 2).pending, []);
});
