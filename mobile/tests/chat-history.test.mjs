import assert from 'node:assert/strict';
import test from 'node:test';
import { thinkingGroupLabel, replyCopyKeys } from '../src/ui/chat-history.ts';
import { activityGroupSummary, liveReplyUpdates, historyRows, replyPreview, typedReplyLength } from '../src/ui/chat-history.ts';

const message = (key, kind, text, extra) => ({ key, kind, text, ...extra });

test('reply actions keep only finished answers, never earlier steps or a live turn', () => {
  const messages = [
    message('user', 'user', 'prompt'),
    message('thought', 'thinking', 'thinking'),
    message('tool', 'activity', 'step'),
    message('sys', 'system', 'status'),
    message('progress', 'assistant', 'checking', { turnId: 'p', progressOnly: true }),
    message('notes', 'assistant', 'earlier', { turnId: 'a' }),
    message('answer', 'assistant', 'complete', { turnId: 'a' }),
    message('active', 'assistant', 'unfinished', { turnId: 'b' }),
    message('questions', 'assistant', 'ask', { questionHistory: { questions: [] } }),
    message('claude', 'assistant', 'response one'),
    message('anti', 'assistant', 'response two'),
    message('stream', 'assistant', 'still typing', { streaming: true }),
    message('empty', 'assistant', '  '),
  ];
  assert.deepEqual(replyCopyKeys(messages, 'b'), new Set(['answer', 'claude', 'anti']));
  assert.deepEqual(replyCopyKeys(messages), new Set(['answer', 'active', 'claude', 'anti']));
});
const user = message('user', 'user', 'A synthetic prompt', { at: 600_000 });
const reply = message('reply', 'assistant', 'reply '.repeat(55));
const earlier = message('earlier', 'assistant', 'An old reply', { at: 300_000 });

test('prepending history keeps stable message keys when header rows move', () => {
  const initial = historyRows([user, reply], true);
  const expanded = historyRows([earlier, user, reply], false);
  assert.deepEqual(initial.filter(row => row.kind === 'message').map(row => row.key), ['message:user', 'message:reply']);
  assert.deepEqual(expanded.filter(row => row.kind === 'message').map(row => row.key), ['message:earlier', 'message:user', 'message:reply']);
  assert.equal(initial[0].kind, 'older');
});

test('seven thinking rows and three commands reduce to one row within a turn', () => {
  const thinking = Array.from({ length: 7 }, (_, index) => message(`think-${index}`, 'thinking', 'Summary', { turnId: 'turn-a' }));
  const commands = ['Get-ChildItem', 'Get-Content src/demo.ts', 'rg test src'].map((commandPreview, index) =>
    message(`command-${index}`, 'activity', commandPreview, { turnId: 'turn-a', label: '执行命令', status: 'completed', commandPreview }));
  const items = [...thinking.slice(0, 4), commands[0], ...thinking.slice(4), ...commands.slice(1)];
  const folded = historyRows([user, ...items, reply], false);
  const groups = folded.filter(row => row.kind === 'activities');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].items.length, 10);
  assert.deepEqual(activityGroupSummary(groups[0].items), { title: '10 个步骤 · 执行命令', preview: 'rg test src' });
  assert.deepEqual(folded.filter(row => row.kind === 'message').map(row => row.message.key), [user.key, reply.key]);
  const expanded = historyRows([user, ...items, reply], false, new Set([groups[0].key]));
  const subgroups = expanded.filter(row => row.kind === 'thinkingGroup');
  assert.deepEqual(subgroups.map(row => row.items.length), [4, 3]);
  assert.deepEqual(expanded.filter(row => row.kind === 'message').map(row => row.message.key),
    [user.key, ...commands.map(item => item.key), reply.key]);
  assert.equal(expanded.find(row => row.key === 'message:command-1').message.text, 'Get-Content src/demo.ts');
  const openAll = new Set([groups[0].key, ...subgroups.map(row => row.key)]);
  assert.deepEqual(historyRows([user, ...items, reply], false, openAll).filter(row => row.kind === 'message')
    .map(row => row.message.key), [user.key, ...items.map(item => item.key), reply.key]);
});

test('thinking subgroups sum measured durations only and preserve their key across prepends', () => {
  const segments = [1.2, 1.4, 1.5, 1.7, 1.9, 2, 2.2].map((seconds, n) =>
    message(`t${n}`, 'thinking', '摘要', { seconds, turnId: 'a' }));
  assert.equal(thinkingGroupLabel(segments), '思考 7 次 · 共 11.9 秒');
  assert.equal(thinkingGroupLabel([...segments, { ...segments[0], seconds: undefined }]), '思考 8 次');
  assert.equal(thinkingGroupLabel([{ ...segments[0], seconds: 0 }, { ...segments[1], seconds: 0 }]), '思考 2 次 · 共 0.0 秒');
  assert.equal(thinkingGroupLabel([{ ...segments[0], streaming: true }, segments[1]]), '思考 2 次');
  const initial = historyRows(segments.slice(2), false);
  const group = initial.find(row => row.kind === 'activities');
  const nested = historyRows(segments.slice(2), false, new Set([group.key])).find(row => row.kind === 'thinkingGroup');
  const groupKeys = new Map(group.items.map(item => [item.key, group.key]));
  const nestedKeys = new Map(nested.items.map(item => [item.key, nested.key]));
  const loaded = historyRows(segments, false, new Set([group.key, nested.key]), groupKeys, nestedKeys);
  assert.equal(loaded.find(row => row.kind === 'thinkingGroup').key, nested.key);
  assert.deepEqual(loaded.filter(row => row.kind === 'message').map(row => row.message.key), segments.map(item => item.key));
});

test('groups break on visible prose or turn changes and prefer real live command previews', () => {
  const step = message('step', 'activity', 'Synthetic', { turnId: 'turn-a', label: '执行命令', status: 'inProgress', commandPreview: 'rg model src' });
  const think = message('think', 'thinking', 'Summary', { turnId: 'turn-a', streaming: true });
  const separate = message('separate', 'thinking', 'Summary', { turnId: 'turn-b' });
  assert.deepEqual(activityGroupSummary([step, think]), { title: '正在执行命令', preview: 'rg model src' });
  assert.equal(historyRows([step, think, separate, reply, step], false).filter(row => row.kind === 'activities').length, 3);
  const first = historyRows([step], false).find(row => row.kind === 'activities');
  const previous = new Map([[step.key, first.key]]);
  const extended = historyRows([think, step], false, new Set([first.key]), previous);
  assert.equal(extended.find(row => row.kind === 'activities').key, first.key);
  assert.ok(extended.some(row => row.key === 'message:think'));
});

test('a Claude step card omits a preview that repeats the tool label', () => {
  const bash = { key: 'bash', kind: 'activity', text: 'Bash', label: 'Bash' };
  assert.deepEqual(activityGroupSummary([bash]), { title: '1 个步骤 · Bash' });
  assert.deepEqual(activityGroupSummary([{ ...bash, commandPreview: 'git status' }]),
    { title: '1 个步骤 · Bash', preview: 'git status' });
});

test('only the new complete assistant reply types after old history is inserted', () => {
  const live = { ...reply, liveBody: true };
  assert.deepEqual(liveReplyUpdates([user], [earlier, user, live]), [{ key: 'reply', from: 0, length: reply.text.length }]);
  assert.deepEqual(liveReplyUpdates([user], [earlier, user, reply]), []);
  assert.deepEqual(liveReplyUpdates([user, live], [earlier, user, live]), []);
  assert.deepEqual(liveReplyUpdates([user, reply], [earlier]), []);
});

test('completing a streamed message reveals only the not-yet-shown suffix', () => {
  const live = { ...reply, liveBody: true };
  assert.deepEqual(liveReplyUpdates([user, { ...live, text: 'reply ', streaming: true }], [user, live]),
    [{ key: 'reply', from: 6, length: reply.text.length }]);
  assert.deepEqual(liveReplyUpdates([user, { ...live, streaming: true }], [user, live]), []);
  assert.deepEqual(liveReplyUpdates([user], [user, { ...live, streaming: true }]), [{key:'reply', from:0, length:reply.text.length}]);
});

test('typing advances by eighty characters every fifty milliseconds until the end', () => {
  const newReply = { key: 'reply', from: 0, length: 900 };
  assert.deepEqual([0, 49, 50, 99, 100, 550, 1000].map(time => typedReplyLength(newReply, time)), [80, 80, 160, 160, 240, 900, 900]);
  assert.equal(typedReplyLength({ ...newReply, length: 45_000 }, 1_100), 1840);
  assert.equal(replyPreview('甲😀乙', 2), '甲');
  assert.equal(replyPreview('甲😀乙', 3), '甲😀');
});
