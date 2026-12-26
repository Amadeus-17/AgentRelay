import assert from 'node:assert/strict';
import test from 'node:test';
import { moveAnchor, nearHistoryStart, prependPosition, thinkingGroupLabel } from '../src/ui/chat-history.ts';
import { activityGroupSummary, liveReplyUpdates, historyRows, replyPreview, typedReplyLength } from '../src/ui/chat-history.ts';

const message = (key, kind, text, extra) => ({ key, kind, text, ...extra });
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

test('prepend retains the visible row and signed inset across measurement and missing headers', () => {
  const before = historyRows([user, reply], true);
  const after = historyRows([earlier, user, reply], false);
  const anchor = { rowKey: 'message:reply', inset: 37 };
  const position = prependPosition(before, after, anchor);
  assert.deepEqual(position, anchor);
  for (const measuredStart of [530, 674]) {
    assert.equal(measuredStart + position.inset, measuredStart + 37);
  }
  assert.deepEqual(prependPosition(before, after, { rowKey: 'missing', inset: 37 }),
    { rowKey: 'message:user', inset: 0 });
  assert.equal(prependPosition(before, historyRows([user, reply, earlier], true), anchor), undefined);
  const above = { rowKey: 'message:user', inset: -22 };
  assert.deepEqual(prependPosition(before, after, above), above);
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

test('typing advances by 180 characters every 180 milliseconds until the end', () => {
  const newReply = { key: 'reply', from: 0, length: 900 };
  assert.deepEqual([0, 179, 180, 359, 360, 720, 1000].map(time => typedReplyLength(newReply, time)), [180, 180, 360, 360, 540, 900, 900]);
  assert.equal(typedReplyLength({ ...newReply, length: 45_000 }, 1_100), 1260);
  assert.equal(replyPreview('甲😀乙', 2), '甲');
  assert.equal(replyPreview('甲😀乙', 3), '甲😀');
});

test('prefetch starts inside 1.4 viewports with an 800px minimum', () => {
  assert.equal(nearHistoryStart(799, 400), true);
  assert.equal(nearHistoryStart(800, 400), false);
  assert.equal(nearHistoryStart(1399, 1000), true);
  assert.equal(nearHistoryStart(1400, 1000), false);
});

test('gesture moves the DOM and estimated anchors in opposite directions', () => {
  const anchor = { rowKey: 'a', inset: 35, viewportTop: -35.25 };
  moveAnchor(anchor, -60);
  moveAnchor(anchor, 10);
  assert.deepEqual(anchor, { rowKey: 'a', inset: -15, viewportTop: 14.75 });
});
