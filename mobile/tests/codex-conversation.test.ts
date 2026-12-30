import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodexDrafts, openCodexDraft } from '../src/codex-drafts';
import { createReadingPositions } from '../src/reading-positions';
import { CodexHistoryPagination } from '../src/codex-history-pagination';
import { CodexRequests, requestCard, responseFor } from '../src/codex-requests';
import { CodexSync } from '../src/codex-sync';
import { CodexTimeline } from '../src/codex-timeline';

const entry = (turnId: string, item: object, startedAtMs?: number, completedAtMs?: number) => ({ turnId, item, startedAtMs, completedAtMs });
const assistant = (id: string, text: string) => ({ id, type: 'agentMessage', text });
const event = (sequence: number, method: string, params: Record<string, unknown>) => ({
  type: 'event' as const, epoch: 'epoch-1', sequence, method, params: { threadId: 'chat', ...params },
});

test('an inline photo-only user message remains visible without fetching remote image URLs', () => {
  const t = new CodexTimeline('chat');
  const photo = 'data:image/png;base64,iVBORw0KGgo=';
  t.history([entry('turn', {id:'a', type:'userMessage', content:[{type:'image', url:photo}]}),
    entry('turn', {id:'b', type:'userMessage', content:[{type:'image', url:'https://example.invalid/private.png'}]})],
    [], null, true);
  assert.deepEqual(t.messages()[0].images, [{ url: photo }]);
  assert.equal(t.messages()[0].text, '');
  assert.equal(t.messages()[1].inlineImages, undefined);
});

test('history reads and reconnect replay do not trigger live typing in the open chat', () => {
  const timeline = new CodexTimeline('chat');
  timeline.history([entry('past', assistant('past', 'History'))], [], null, true);
  timeline.event(event(1, 'item/completed', { turnId: 'caught-up', item: assistant('catch', 'Replay') }), false);
  timeline.event(event(2, 'item/completed', { turnId: 'new', item: assistant('live', 'Live reply') }), true);
  const later = entry('new', assistant('live', 'Live reply'));
  timeline.history([later], [], null, false);
  const origins = Object.fromEntries(timeline.messages().map(message => [message.itemId, !!message.liveBody]));
  assert.deepEqual(origins, { past: false, catch: false, live: true });
});

test('older activity pages preserve native order and identity when newer live items already exist', () => {
  const timeline = new CodexTimeline('chat');
  timeline.event(event(100, 'item/completed', { turnId: 'live', item: assistant('same', 'Live') }));
  const command = { id: 'cmd', type: 'commandExecution', status: 'completed', command: 'echo demo', aggregatedOutput: null, detailsDeferred: true };
  timeline.history([entry('recent', command, 3000, 3650), entry('recent', assistant('same', 'Recent'))],
    [{ id: 'recent', startedAt: 3, completedAt: 4, durationMs: 1000, status: 'completed' }], null, true);
  const files = { id: 'patch', type: 'fileChange', changes: [{ path: 'main.ts', diff: '+test' }] };
  const tool = { id: 'lookup', type: 'mcpToolCall', server: 'local', tool: 'lookup', status: 'completed' };
  timeline.history([entry('earlier', files), entry('earlier', tool), entry('recent', command)], [], null, true);
  const messages = timeline.messages();
  assert.deepEqual(messages.map(message => message.key), ['earlier/patch', 'earlier/lookup', 'recent/cmd', 'recent/same', 'live/same']);
  assert.deepEqual(messages[0]!.activity?.changes, files.changes);
  assert.equal(messages[1]!.text, 'local / lookup');
  assert.equal(messages[2]!.durationMs, 650);
  assert.equal(timeline.turnTimings.recent.durationMs, 1000);
  assert.equal(timeline.needsDetails(messages[2]!), true);
  assert.throws(() => timeline.detail(messages[2]!, [entry('live', command)]));
  timeline.detail(messages[2]!, [entry('recent', { ...command, command: 'echo complete command', aggregatedOutput: 'demo' })]);
  timeline.history([entry('recent', command)], [], null, false);
  assert.equal(timeline.messages()[2]!.activity?.output, 'demo');
  assert.equal(timeline.messages()[2]!.activity?.command, 'echo complete command');
  assert.equal(timeline.needsDetails(messages[2]!), false);
});

test('ordered unique deltas, late starts and refreshes preserve an authoritative completion', () => {
  const timeline = new CodexTimeline('chat');
  timeline.event(event(10, 'turn/started', { turn: { id: 'run', startedAt: 12, status: 'inProgress' } }));
  timeline.event(event(14, 'item/agentMessage/delta', { turnId: 'run', itemId: 'msg', delta: '界' }));
  timeline.event(event(13, 'item/agentMessage/delta', { turnId: 'run', itemId: 'msg', delta: '世' }));
  assert.equal(timeline.event(event(13, 'item/agentMessage/delta', { turnId: 'run', itemId: 'msg', delta: '世' })), false);
  timeline.event(event(12, 'item/started', { turnId: 'run', item: assistant('msg', ''), startedAtMs: 12002 }));
  timeline.history([entry('run', assistant('msg', '世界'))], [], 'run', false);
  assert.equal(timeline.messages()[0]!.text, '世界');
  timeline.event(event(15, 'item/agentMessage/delta', { turnId: 'run', itemId: 'msg', delta: '界' }));
  assert.equal(timeline.messages()[0]!.text, '世界界');
  assert.equal(timeline.messages()[0]!.completed, false);
  timeline.event(event(17, 'item/completed', { turnId: 'run', item: assistant('msg', '最终结果'), completedAtMs: 13000 }));
  timeline.event(event(18, 'turn/completed', { turn: { id: 'run', completedAt: 13, items: [] } }));
  timeline.history([entry('run', assistant('msg', '世界'))], [{ id: 'run', status: 'inProgress', startedAt: 12 }], 'run', false);
  timeline.setActiveTurn('run');
  assert.equal(timeline.activeTurnId, null);
  assert.equal(timeline.turnTimings.run.status, 'completed');
  assert.equal(timeline.messages()[0]!.text, '最终结果');
  assert.equal(timeline.messages()[0]!.durationMs, 998);
  assert.equal(timeline.messages()[0]!.completed, true);
});

test('a late previous turn cannot displace the current turn and tool output stays in its item', () => {
  const timeline = new CodexTimeline('chat');
  timeline.event(event(100, 'turn/started', { turn: { id: 'next' } }));
  timeline.event(event(80, 'turn/started', { turn: { id: 'previous' } }));
  timeline.event(event(90, 'turn/completed', { turn: { id: 'previous' } }));
  assert.equal(timeline.activeTurnId, 'next');
  timeline.event(event(103, 'item/commandExecution/outputDelta', { turnId: 'next', itemId: 'cmd', delta: 'B' }));
  timeline.event(event(102, 'item/commandExecution/outputDelta', { turnId: 'next', itemId: 'cmd', delta: 'A' }));
  timeline.event(event(101, 'item/started', { turnId: 'next', item: { id: 'cmd', type: 'commandExecution', command: 'echo demo' } }));
  assert.equal(timeline.messages()[0]!.activity?.output, 'AB');
  timeline.event(event(104, 'item/completed', { threadId: 'other', turnId: 'next', item: assistant('other', 'Ignore') }));
  timeline.event(event(105, 'item/completed', { turnId: 'next', item: { id: 'cmd', type: 'commandExecution', status: 'completed', exitCode: 0 } }));
  assert.equal(timeline.messages().length, 1);
  assert.equal(timeline.messages()[0]!.activity?.output, 'AB');
  assert.equal(timeline.messages()[0]!.activity?.exitCode, 0);
  assert.equal(timeline.messages()[0]!.completed, true);
});

test('command actions are exposed and reasoning uses the official summary only', () => {
  const timeline = new CodexTimeline('chat');
  const commandActions = [{ type: 'read', path: 'example.ts' }];
  timeline.history([entry('run', { id: 'cmd', type: 'commandExecution', command: 'cat example.ts', commandActions }),
    entry('run', { id: 'summary', type: 'reasoning', summary: [], content: ['hidden'] })], [], 'run', true);
  assert.deepEqual(timeline.messages()[0]!.activity?.commandActions, commandActions);
  assert.equal(timeline.messages()[1]!.text, '');
  assert.equal(timeline.event(event(1, 'item/reasoning/textDelta', { turnId: 'run', itemId: 'summary', delta: 'private text' })), false);
  timeline.event(event(2, 'item/reasoning/summaryTextDelta', { turnId: 'run', itemId: 'summary', delta: 'Official summary' }));
  assert.equal(timeline.messages()[1]!.text, 'Official summary');
});

test('request snapshots reconcile live resolutions and normalize documented approval and question payloads', () => {
  const requests = new CodexRequests('chat');
  const command = { requestId: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 'chat', availableDecisions: ['decline'] } };
  const question = { requestId: '2', method: 'item/tool/requestUserInput', params: { threadId: 'chat', questions: [
    { id: 'choice', header: 'Choice', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'text', question: 'What?', isOther: true, isSecret: true },
  ] } };
  const other = { ...command, requestId: '3', params: { threadId: 'other' } };
  requests.apply({ type: 'server.request.snapshot', requests: [command, question, other] });
  assert.deepEqual(requests.values().map(request => request.requestId), [1, '2']);
  assert.deepEqual(responseFor(requests.get(1)!, { kind: 'approval', decision: 'decline' }), { decision: 'decline' });
  assert.throws(() => responseFor(requests.get(1)!, { kind: 'approval', decision: 'accept' }));
  assert.throws(() => responseFor(requests.get(2)!, { kind: 'answers', answers: { choice: 'C', text: 'secret' } }));
  assert.deepEqual(responseFor(requests.get(2)!, { kind: 'answers', answers: { choice: 'A', text: 'secret', extra: 'ignore' } }),
    { answers: { choice: { answers: ['A'] }, text: { answers: ['secret'] } } });
  assert.deepEqual(responseFor(requests.get(2)!, { kind: 'answers', answers: {}, skip: true }), { answers: {} });
  requests.markUncertain('1');
  assert.equal(requestCard(requests.get(1)!, requests.isUncertain(1)).uncertain, true);
  requests.apply({ type: 'server.request.resolved', requestId: '1' });
  requests.apply({ type: 'server.request.snapshot', requests: [command, question] });
  assert.deepEqual(requests.values().map(request => request.requestId), ['2']);
  assert.equal(requests.isUncertain(1), false);
  requests.apply({ type: 'server.request.snapshot', requests: [] });
  assert.equal(requests.apply({ type: 'server.request', ...question }), false);
});

test('same-thread reconnect resumes from the greatest received sequence; a different thread falls back to history', () => {
  const sync = new CodexSync();
  assert.deepEqual(sync.begin('chat'), { type: 'sync.resume', epoch: null, after: 0, threadId: 'chat' });
  sync.received({ type: 'sync.ready', epoch: 'epoch-1', sequence: 9, resumed: false });
  sync.received(event(14, 'item/started', {}));
  sync.received(event(12, 'item/started', {}));
  sync.disconnected();
  assert.deepEqual(sync.begin('chat'), { type: 'sync.resume', epoch: 'epoch-1', after: 14, threadId: 'chat' });
  assert.equal(sync.begin('other'), undefined);
  sync.received({ type: 'sync.ready', epoch: 'epoch-1', sequence: 18, resumed: true });
  assert.deepEqual(sync.begin('other'), { type: 'sync.resume', epoch: null, after: 0, threadId: 'other' });
  sync.received({ type: 'sync.ready', epoch: 'epoch-1', sequence: 25, resumed: false });
  sync.disconnected();
  sync.begin('other');
  sync.received({ type: 'sync.ready', epoch: 'epoch-2', sequence: 3, resumed: false });
  sync.disconnected();
  assert.deepEqual(sync.begin('other'), { type: 'sync.resume', epoch: 'epoch-2', after: 3, threadId: 'other' });
});

test('history fallback bridges an expired replay window without replacing the earlier pagination cursor', () => {
  const timeline = new CodexTimeline('chat');
  const pages = new CodexHistoryPagination();
  const add = (ids: string[], next: string | null, before?: string, initial = false) => {
    const items = ids.map(id => entry('run', assistant(id, id)));
    const keys = timeline.history(items, [], null, Boolean(before) || initial, before ? pages.anchor : undefined);
    pages.accept(keys, before, next, initial);
  };
  add(['3', '4'], 'old-page', undefined, true);
  add(['8', '9'], 'gap-a');
  assert.equal(pages.cursor, 'gap-a');
  add(['6', '7'], 'gap-b', 'gap-a');
  assert.equal(pages.cursor, 'gap-b');
  add(['4', '5'], 'gap-c', 'gap-b');
  assert.equal(pages.cursor, 'old-page');
  add(['1', '2'], null, 'old-page');
  assert.deepEqual(timeline.messages().map(message => message.text), ['1', '2', '3', '4', '5', '6', '7', '8', '9']);
  assert.equal(pages.cursor, null);
});

test('a receipt never clears a newer draft, and uncertainty is shared across conversation remounts', () => {
  const draft = openCodexDraft(undefined, 'draft-thread');
  const remount = openCodexDraft(undefined, 'draft-thread');
  draft.edit('first draft');
  const first = draft.begin('first draft')!;
  assert.equal(remount.get().working, true);
  assert.equal(remount.begin(), undefined);
  remount.edit('new text');
  first.confirmed(); first.finish();
  assert.deepEqual(draft.get(), { text: 'new text', uncertain: false, working: false });
  const next = remount.begin('new text')!;
  draft.edit('next edit');
  next.uncertain(); next.finish();
  assert.deepEqual(remount.get(), { text: 'next edit', uncertain: true, working: false });
  remount.acknowledge();
  const success = remount.begin('next edit')!;
  success.confirmed(); success.finish();
  assert.deepEqual(draft.get(), { text: '', uncertain: false, working: false });
});

function fakeStorage() {
  const contents = new Map<string, string>();
  return {
    getItem: (key: string) => contents.get(key) ?? null,
    setItem: (key: string, value: string) => { contents.set(key, value); },
    removeItem: (key: string) => { contents.delete(key); },
  };
}

test('drafts recover after reload by gateway and thread; only a dispatched action becomes uncertain', () => {
  const storage = fakeStorage();
  const a = 'http://host-a.ts.net/';
  const b = 'http://host-b.ts.net/';
  const original = createCodexDrafts(storage);
  const draft = original.open(a, 'same');
  draft.edit('one composition');
  original.open(b, 'same').edit('other computer');
  original.open(a, 'other').edit('other thread');
  const sending = draft.begin('one composition')!;
  assert.deepEqual(createCodexDrafts(storage).open(a, 'same').get(), { text: 'one composition', uncertain: false, working: false });
  sending.dispatched();

  const reloaded = createCodexDrafts(storage);
  const recovered = reloaded.open(a, 'same');
  assert.deepEqual(recovered.get(), { text: 'one composition', uncertain: true, working: false });
  assert.equal(reloaded.open(b, 'same').get().text, 'other computer');
  assert.equal(reloaded.open(a, 'other').get().text, 'other thread');
  recovered.acknowledge();
  const failed = recovered.begin('one composition')!;
  failed.dispatched(); failed.finish();
  assert.deepEqual(createCodexDrafts(storage).open(a, 'same').get(), { text: 'one composition', uncertain: false, working: false });
  const confirmed = recovered.begin('one composition')!;
  confirmed.dispatched(); confirmed.confirmed();
  assert.deepEqual(createCodexDrafts(storage).open(a, 'same').get(), { text: '', uncertain: false, working: false });
});

test('a legacy Codex draft and an Antigravity draft with the same ID remain independent', () => {
  const storage = fakeStorage();
  const now = 1_000_000;
  storage.setItem('deskduo:codex-drafts:v1', JSON.stringify([{
    origin: 'computer-a', threadId: 'same', text: 'saved Codex draft', dispatched: true, uncertain: false, updatedAt: now,
  }]));
  const store = createCodexDrafts(storage, () => now);
  assert.deepEqual(store.open('computer-a', 'same').get(), {
    text: 'saved Codex draft', uncertain: true, working: false,
  });
  const antigravity = store.open('computer-a', 'same', 'antigravity');
  assert.deepEqual(antigravity.get(), { text: '', uncertain: false, working: false });
  antigravity.edit('Antigravity draft');
  const other = store.open('computer-b', 'same', 'antigravity');
  other.edit('different computer');
  const reloaded = createCodexDrafts(storage, () => now);
  assert.equal(reloaded.open('computer-a', 'same', 'codex').get().text, 'saved Codex draft');
  assert.equal(reloaded.open('computer-a', 'same', 'antigravity').get().text, 'Antigravity draft');
  assert.equal(reloaded.open('computer-a', 'same', 'antigravity').get().uncertain, false);
  reloaded.clearOrigin('computer-a');
  const unpaired = createCodexDrafts(storage, () => now);
  assert.equal(unpaired.open('computer-a', 'same', 'codex').get().text, '');
  assert.equal(unpaired.open('computer-a', 'same', 'antigravity').get().text, '');
  assert.equal(unpaired.open('computer-b', 'same', 'antigravity').get().text, 'different computer');
});

test('reading anchors are restored by gateway, provider and conversation and removed on unpairing', () => {
  const storage = fakeStorage();
  const codex = { gateway: 'computer-a', provider: 'codex' as const, conversationId: 'same' };
  const antigravity = { ...codex, provider: 'antigravity' as const };
  const remote = { ...antigravity, gateway: 'computer-b' };
  const store = createReadingPositions(storage);
  store.set(codex, { rowKey: 'message:codex-10', inset: 12 });
  store.set(antigravity, { rowKey: 'message:agy-10', inset: -3 });
  store.set(remote, { rowKey: 'message:other-10', inset: 0 });
  const reloaded = createReadingPositions(storage);
  assert.deepEqual(reloaded.get(codex), { rowKey: 'message:codex-10', inset: 12 });
  assert.deepEqual(reloaded.get(antigravity), { rowKey: 'message:agy-10', inset: -3 });
  assert.equal(reloaded.get({ ...codex, conversationId: 'other' }), undefined);
  reloaded.set(codex, null);
  assert.equal(reloaded.get(codex), undefined);
  assert.equal(reloaded.get(antigravity)?.rowKey, 'message:agy-10');
  reloaded.clearGateway('computer-a');
  const unpaired = createReadingPositions(storage);
  assert.equal(unpaired.get(antigravity), undefined);
  assert.equal(unpaired.get(remote)?.rowKey, 'message:other-10');
});

test('forget clears only that gateway and disregards late write results', () => {
  const storage = fakeStorage();
  const original = createCodexDrafts(storage);
  const prior = original.open('host-a', 'before');
  prior.edit('remove');
  original.open('host-a', 'other').edit('also remove');
  original.open('host-b', 'before').edit('keep');
  const writing = prior.begin('remove')!;
  writing.dispatched();
  original.clearOrigin('host-a');
  writing.uncertain(); writing.finish();
  const reloaded = createCodexDrafts(storage);
  assert.deepEqual(prior.get(), { text: '', uncertain: false, working: false });
  assert.equal(reloaded.open('host-a', 'before').get().text, '');
  assert.equal(reloaded.open('host-a', 'other').get().text, '');
  assert.equal(reloaded.open('host-b', 'before').get().text, 'keep');
});

test('expired drafts are purged and recovery favors recently edited drafts and unresolved actions', () => {
  const storage = fakeStorage();
  let now = 1_000_000_000;
  const store = createCodexDrafts(storage, () => now);
  const pending = store.open('host', 'pending').begin('unknown result')!;
  pending.dispatched();
  for (let index = 0; index < 30; index++) {
    now++;
    store.open('host', `thread-${index}`).edit(`draft ${index}`);
  }
  const reloaded = createCodexDrafts(storage, () => now);
  assert.equal(reloaded.open('host', 'pending').get().uncertain, true);
  assert.equal(reloaded.open('host', 'thread-0').get().text, '');
  assert.equal(reloaded.open('host', 'thread-29').get().text, 'draft 29');
  now += 8 * 24 * 60 * 60 * 1000;
  const expired = createCodexDrafts(storage, () => now);
  assert.equal(expired.open('host', 'thread-29').get().text, '');
  assert.equal(expired.open('host', 'pending').get().uncertain, false);
});
