import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodexDrafts } from '../src/codex-drafts';
import { CodexEchoes, echoBubbles } from '../src/codex-echo';
import type { CodexMessage } from '../src/codex-timeline';

const queued = { mode: 'queue' as const, turn: 'busy', text: '同一条消息', images: 0 };
const user = (itemId: string, turnId: string, text = queued.text): CodexMessage =>
  ({ kind: 'user', label: '你', key: turnId + '/' + itemId, itemId, turnId, text });
const old = user('old', 'busy');

test('shows sending before dispatch, then queued and ignores older identical history', () => {
  const store = new CodexEchoes();
  store.reconcile([old]);
  const a = store.begin({ ...queued, id: 'q' });
  assert.equal(echoBubbles(store.get())[0].delivery, 'sending');
  a.dispatched();
  a.confirmed();
  store.reconcile([user('earlier', 'earlier'), old, user('not-a-new-turn', 'busy')]);
  assert.equal(store.get()[0].phase, 'queued');
  store.reconcile([old, user('desktop-id', 'new-turn')]);
  assert.equal(store.get().length, 0);
});

test('two identical queued messages consume distinct records even on replay', () => {
  const store = new CodexEchoes();
  store.reconcile([old]);
  for (const id of ['first', 'second']) {
    const a = store.begin({ ...queued, id });
    a.dispatched();
    a.confirmed();
  }
  const second = { ...user('remote', 'next'), clientUserMessageId: 'second' };
  for (let i = 0; i < 3; i++) store.reconcile([old, second]);
  assert.deepEqual(store.get().map(r => r.id), ['first']);
  store.reconcile([old, second, user('remote-2', 'next-2')]);
  assert.equal(store.get().length, 0);
});

test('a live item arriving before the acknowledgement cannot be resurrected', () => {
  const store = new CodexEchoes();
  const a = store.begin({ ...queued, mode: 'steer', id: 'i', images: 1 });
  a.dispatched();
  store.reconcile([user('i', 'busy', 'changed by desktop')]);
  a.confirmed();
  assert.equal(store.get().length, 0);
});

test('matches only the acknowledged start turn, preserves unrelated drafts and fails visibly', () => {
  const drafts = createCodexDrafts();
  const a = drafts.open('A', 'chat');
  const b = drafts.open('B', 'chat');
  const c = drafts.open('A', 'other');
  const original = a.begin('old', true)!;
  const local = a.echoes.begin({ mode: 'idle', text: 'old', id: 'temp', images: 0 });
  assert.equal(a.displayingNewDraft(), true);
  a.edit('old');
  assert.equal(a.displayingNewDraft(), false);
  original.dispatched();
  local.dispatched();
  original.confirmed();
  local.confirmed('expected');
  original.finish();
  assert.equal(a.get().text, 'old');
  assert.equal(b.echoes.get().length + c.echoes.get().length, 0);
  a.echoes.reconcile([user('other', 'unrelated', 'old')]);
  assert.equal(a.echoes.get()[0].phase, 'accepted');
  drafts.open('A','chat').echoes.reconcile([user('changed', 'expected', 'old')]);
  assert.equal(a.echoes.get().length, 0);
  const failed = a.echoes.begin({ ...queued, id: 'failed' });
  failed.failed(false);
  assert.equal(echoBubbles(a.echoes.get())[0].delivery, 'failed');
  drafts.clearAll();
  assert.equal(a.echoes.get().length, 0);
});

test('uncertain is not a rejection and the draft survives process recreation', () => {
  const data = new Map<string,string>();
  const storage = { getItem: (key:string) => data.get(key) ?? null,
    setItem: (key:string,value:string) => {data.set(key,value);}, removeItem: (key:string) => {data.delete(key);} };
  const drafts = createCodexDrafts(storage);
  const a = drafts.open('A','chat');
  const act = a.begin(queued.text,true)!;
  const send = a.echoes.begin({ ...queued, id: 'disconnected' });
  act.dispatched();
  send.dispatched();
  const recovered = createCodexDrafts(storage).open('A','chat');
  assert.equal(recovered.get().text, queued.text);
  assert.equal(recovered.get().uncertain, true);
  assert.equal(recovered.echoes.get().length, 0);
  act.uncertain();
  send.failed(true);
  act.finish();
  assert.equal(a.echoes.get()[0].phase, 'uncertain');
  assert.equal(a.displayingNewDraft(), false);
  a.echoes.clearProblem();
  assert.equal(a.echoes.get().length, 0);
});

test('outbox waits for a receipt and cannot match identical pre-existing text', () => {
  const store = new CodexEchoes();
  const delivery = store.begin({ ...queued, id:'outbox' }, true);
  assert.equal(store.get().length, 0);
  delivery.confirmed();
  store.reconcile([user('older','very-old'), old]);
  assert.equal(store.get().length, 1);
  store.reconcile([old, user('re-keyed','later')]);
  assert.equal(store.get().length, 0);
});
