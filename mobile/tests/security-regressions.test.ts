import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DurableOutbox, outboxHeads } from '../src/durable-outbox';
import { mergeStreamText, OrderedTextStream } from '../src/stream-text';
import { clearPairingLocalStorage, writeCriticalStorage, writeWorkbenchCache } from '../src/mobile-storage';
import { createCodexDrafts } from '../src/codex-drafts';
import { markdownHistoryImage } from '../src/history-media';
import { CodexSync } from '../src/codex-sync';
import { decodeChatFrame } from '../src/chat-frame';
import { acquireHistoryFile } from '../src/history-file-cache';
import { CodexRequests } from '../src/codex-requests';

function memoryStorage() {
  const data = new Map<string, string>();
  let full = false;
  return {
    get length() { return data.size; }, key(index: number) { return [...data.keys()][index] ?? null; },
    getItem(key: string) { return data.get(key) ?? null; },
    setItem(key: string, value: string) { if (full) throw new Error('QuotaExceededError'); data.set(key, value); },
    removeItem(key: string) { data.delete(key); }, clear() { data.clear(); },
    full(value = true) { full = value; }, data,
  };
}
interface Entry { id: string; attempted?: boolean; error?: string; ref: { gateway: string; provider: string; conversationId: string } }
const entry = (id: string, conversationId = 'a', provider = 'codex'): Entry => ({ id, ref: { gateway: 'pc', provider, conversationId } });
const valid = (value: unknown): value is Entry => Boolean(value && typeof (value as Entry).id === 'string');

test('outbox never dispatches when its persistent dispatch marker cannot be saved', () => {
  const storage = memoryStorage(); const queue = new DurableOutbox(storage, 'queue', valid);
  queue.save([entry('op')]); storage.full();
  assert.throws(() => queue.revise('op', { attempted: true }));
  assert.equal(queue.get()[0].attempted, undefined);
  assert.equal(JSON.parse(storage.getItem('queue')!)[0].attempted, undefined);
});
test('failure updates retain the saved attempted marker instead of copying a stale entry', () => {
  const storage = memoryStorage(); const queue = new DurableOutbox(storage, 'queue', valid);
  queue.save([entry('op')]); queue.revise('op', { attempted: true }); queue.fail('op', 'response lost');
  assert.equal(queue.get()[0].attempted, true);
  assert.equal(new DurableOutbox(storage, 'queue', valid).get()[0].attempted, true);
});
test('storage failure after successful send leaves a local tombstone and never makes work eligible again', () => {
  const storage = memoryStorage(); const queue = new DurableOutbox(storage, 'queue', valid);
  queue.save([entry('op')]); queue.revise('op', { attempted: true }); storage.full(); queue.finish('op');
  assert.equal(queue.isCompleted('op'), true);
  assert.equal(outboxHeads(queue.get(), 'pc', new Set(), new Map()).length, 0);
  assert.equal(new DurableOutbox(storage, 'queue', valid).get()[0].attempted, true);
  storage.full(false); queue.flushCompleted(); assert.equal(queue.get().length, 0);
});
test('outbox preserves ordering per conversation but a stalled conversation cannot starve another provider', () => {
  const rows = [entry('a1'), entry('a2'), entry('b1', 'b'), entry('ag1', 'a', 'antigravity')];
  assert.deepEqual(outboxHeads(rows, 'pc', new Set(['a1']), new Map()).map(row => row.id), ['b1', 'ag1']);
  assert.deepEqual(outboxHeads([{ ...rows[0], error: 'uncertain' }, ...rows.slice(1)], 'pc', new Set(), new Map()).map(row => row.id), ['b1', 'ag1']);
  assert.deepEqual(outboxHeads(rows, 'pc', new Set(), new Map([['a1', 200]]), 100).map(row => row.id), ['b1', 'ag1']);
});
test('cancelled message cannot overwrite an existing text or image draft', () => {
  const storage = memoryStorage(); const drafts = createCodexDrafts(storage); const draft = drafts.open('pc', 'thread');
  draft.edit('new draft');
  assert.throws(() => draft.restoreOutbox('cancelled text', []), /草稿已有内容/);
  assert.equal(draft.get().text, 'new draft');
  draft.edit(''); draft.addImages([{ id: 'image', name: 'photo', size: 10 }]);
  assert.throws(() => draft.restoreOutbox('cancelled text', []), /草稿已有内容/);
});
test('moving a cancelled message to a draft requires successful durable storage', () => {
  const storage = memoryStorage(); const drafts = createCodexDrafts(storage); const draft = drafts.open('pc', 'thread');
  storage.full(); assert.throws(() => draft.restoreOutbox('cancelled text', []));
  assert.equal(draft.get().text, 'cancelled text'); // Still visible; the caller retains the cancelled queue record.
});
test('unpersisted draft dispatch cannot proceed when phone storage is full', () => {
  const storage = memoryStorage(); const draft = createCodexDrafts(storage).open('pc', 'thread');
  draft.edit('task'); const operation = draft.begin('task')!; storage.full();
  assert.throws(() => operation.dispatched());
});
test('workbench cache has one aggregate budget and does not evict drafts or operation receipts', () => {
  const storage = memoryStorage(); storage.setItem('deskduo:codex-drafts:v1', 'keep');
  storage.setItem('agentrelay:claude-operation:original', 'keep');
  for (let i = 0; i < 9; i++) writeWorkbenchCache(`agentrelay.workbench.v1:pc:${i}`, 'x'.repeat(120_000), storage);
  const cached = [...storage.data].filter(([key]) => key.startsWith('agentrelay.workbench.v1:'));
  assert.ok(cached.reduce((n, [, value]) => n + value.length, 0) <= 256_000);
  assert.equal(storage.getItem('deskduo:codex-drafts:v1'), 'keep');
  assert.equal(storage.getItem('agentrelay:claude-operation:original'), 'keep');
});
test('critical writes may evict only disposable caches and report a remaining storage failure', () => {
  const storage = memoryStorage(); storage.setItem('agentrelay.workbench.v1:pc:rows', 'cache');
  storage.setItem('deskduo:codex-drafts:v1', 'draft'); storage.full();
  assert.throws(() => writeCriticalStorage('agentrelay:operation', 'intent', storage));
  assert.equal(storage.getItem('agentrelay.workbench.v1:pc:rows'), null);
  assert.equal(storage.getItem('deskduo:codex-drafts:v1'), 'draft');
});
test('forget removes app caches, pending operations and preferences without touching unrelated storage', () => {
  const storage = memoryStorage();
  for (const key of ['deskduo:model-choice:pc', 'deskduo:provider-operation:pc', 'agentrelay:outbox:v1',
    'agentrelay.workbench.v1:pc:rows', 'agentrelay:claude-operation:pc', 'deskduo-antigravity-control:pc', 'unrelated']) storage.setItem(key, 'private');
  clearPairingLocalStorage(storage); assert.deepEqual([...storage.data.keys()], ['unrelated']);
});
test('model-supplied remote images never become an automatic network fetch', () => {
  for (const url of ['https://example.com/pixel?secret=value', 'http://example.com/image.png', '//example.com/image.png']) {
    assert.equal(markdownHistoryImage(url), undefined);
  }
  assert.deepEqual(markdownHistoryImage('data:image/png;base64,AA=='), { url: 'data:image/png;base64,AA==' });
  assert.equal(markdownHistoryImage('data:image/png;base64,' + 'A'.repeat(1_500_001)), undefined);
});
test('linear overlap agrees with a reference across repeated prefixes and independent history', () => {
  const reference = (base: string, delta: string) => {
    if (base.startsWith(delta)) return base;
    if (delta.startsWith(base)) return delta;
    for (let n = Math.min(base.length, delta.length); n; n--) if (base.endsWith(delta.slice(0, n))) return base + delta.slice(n);
    return base + delta;
  };
  let seed = 7;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
  for (let i = 0; i < 500; i++) {
    const text = () => Array.from({ length: random() % 80 }, () => 'abca'[random() % 4]).join('');
    const base = text(), delta = text(); assert.equal(mergeStreamText(base, delta), reference(base, delta));
  }
  const long = 'a'.repeat(200_000);
  assert.equal(mergeStreamText('b' + long, long + 'c'), 'b' + long + 'c');
});
test('stream replay is ordered and deduplicated without sorting every ordered append', () => {
  const chunks = new OrderedTextStream(); chunks.set(1, 'a'); chunks.set(3, 'c'); chunks.set(2, 'b');
  assert.equal(chunks.text(), 'abc'); chunks.set(2, 'b'); chunks.set(4, 'd'); assert.equal(chunks.text(), 'abcd');
  chunks.set(2, 'B'); assert.equal(chunks.text(), 'aBcd');
});
test('oversized native frames reset replay cursor instead of looping over the rejected event', () => {
  const sync = new CodexSync(); sync.begin('thread');
  sync.received({ type: 'sync.ready', epoch: 'old', sequence: 42, resumed: true });
  sync.reset();
  assert.deepEqual(sync.begin('thread'), { type: 'sync.resume', epoch: null, after: 0, threadId: 'thread' });
});
test('shared native decoding accepts the 4 MiB contract and reuses one parsed snapshot', () => {
  const frame = JSON.stringify({ type: 'event', method: 'fixture', params: { text: 'x'.repeat(1_200_000) } });
  const parsed = decodeChatFrame(frame); assert.ok(parsed); assert.equal(decodeChatFrame(frame), parsed);
  assert.equal(decodeChatFrame('x'.repeat(4 * 1_048_576 + 1)), undefined);
});
test('oversized approval snapshots suspend cards without resolving their IDs or accepting partial events', () => {
  const requests = new CodexRequests('chat');
  const command = { requestId: 'same-request', method: 'item/commandExecution/requestApproval',
    params: { threadId: 'chat', turnId: 'turn', command: 'synthetic command', availableDecisions: ['accept', 'decline'] } };
  requests.apply({ type: 'server.request.snapshot', requests: [command] });
  requests.markUncertain(command.requestId);
  requests.suspend();
  assert.equal(requests.values().length, 0);
  assert.equal(requests.isUncertain(command.requestId), false);
  assert.equal(requests.apply({ type: 'server.request', ...command }), false);
  assert.equal(requests.get(command.requestId), undefined);
  requests.apply({ type: 'server.request.snapshot', requests: [command] });
  assert.equal(requests.get(command.requestId)?.params.command, 'synthetic command');
});
test('a real resolution during approval suspension stays resolved after a later complete snapshot', () => {
  const requests = new CodexRequests('chat');
  const command = { requestId: 'resolved-request', method: 'item/commandExecution/requestApproval', params: { threadId: 'chat' } };
  requests.apply({ type: 'server.request.snapshot', requests: [command] });
  requests.suspend();
  requests.apply({ type: 'server.request.resolved', requestId: command.requestId });
  requests.apply({ type: 'server.request.snapshot', requests: [command] });
  assert.equal(requests.values().length, 0);
});
test('history preview requests coalesce across unmount/remount and use bounded blob URLs', async () => {
  let calls = 0;
  const load = async () => { calls++; return { type: 'image' as const, url: 'data:image/png;base64,AA==' }; };
  const first = acquireHistoryFile('synthetic-image-1', load);
  const second = acquireHistoryFile('synthetic-image-1', load);
  const [a, b] = await Promise.all([first.promise, second.promise]);
  assert.equal(calls, 1); assert.equal(a, b); assert.ok(a.type === 'image' && a.url.startsWith('blob:'));
  first.release(); second.release();
  const reopened = acquireHistoryFile('synthetic-image-1', load); await reopened.promise; reopened.release();
  assert.equal(calls, 1);
});
test('a synchronously rejected preview releases its worker instead of crashing the UI', async () => {
  const failed = acquireHistoryFile('synchronous-failure', () => { throw new Error('Unavailable plugin'); });
  await assert.rejects(failed.promise, /Unavailable plugin/); failed.release();
  const next = acquireHistoryFile('after-synchronous-failure', async () => ({ type: 'text', name: 'file', text: 'OK', truncated: false }));
  assert.equal((await next.promise).type, 'text'); next.release();
});
