import test from 'node:test';
import assert from 'node:assert/strict';
import { antigravityNewChatKey } from '../src/gateway';
import { createCodexDrafts, openCodexDraft } from '../src/codex-drafts';
import { antigravityNewChatId, readSelection, resetCreation } from '../src/ui/NewAntigravityConversation';

test('expires old creation locks without deleting user drafts and explicit resetCreation clears both slots', () => {
  const origin = 'https://reset.test';
  const projectId = crypto.randomUUID();
  const opId = crypto.randomUUID();
  const pending = { projectId, opId, startedAt: Date.now() - 601_000, phase: 'unknown', text: 'old' };
  const draftId = crypto.randomUUID();
  const draft = (id = '') => openCodexDraft(origin, antigravityNewChatId + (id ? '-' + id : ''), 'antigravity');
  draft(draftId).edit('old');
  draft().edit('older');
  let stored = JSON.stringify({ projectId, pending, draftId, previous: { projectId, pending } });
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => key === antigravityNewChatKey(origin) ? stored : null,
    setItem(key: string, value: string) { if (key === antigravityNewChatKey(origin)) stored = value; },
  } });
  try {
    const expired = readSelection(origin);
    assert.equal(expired.projectId, projectId);
    assert.equal(expired.pending, undefined);
    assert.equal(expired.previous, undefined);
    // Expired lock must NOT auto-delete user's draft text.
    assert.equal(draft(draftId).get().text, 'old');
    assert.equal(expired.draftId, draftId);
    assert.equal(readSelection(origin).draftId, expired.draftId);
    pending.startedAt = Date.now();
    stored = JSON.stringify({ projectId, pending });
    const recent = readSelection(origin);
    assert.equal(recent.previous?.pending?.opId, opId);
    draft().edit('old');
    draft(opId).edit('new');
    const clean = resetCreation(origin, recent);
    assert.equal(clean.pending, undefined);
    assert.equal(clean.previous, undefined);
    assert.equal(clean.projectId, projectId);
    assert.equal(draft().get().text, '');
    assert.equal(draft(opId).get().text, '');
    const action = draft(clean.draftId).begin('next');
    assert.ok(action);
    action.finish();
  } finally {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('codex-drafts tracks editRevision so typing A -> B -> A mid-flight does not wipe the newer draft', () => {
  const store = new Map<string, string>();
  const drafts = createCodexDrafts({
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, v); },
    removeItem: k => { store.delete(k); },
  });
  const d = drafts.open('https://draft-rev.test', 'thr-1', 'codex');
  d.edit('A');
  const op = d.begin('A');
  assert.ok(op);
  // User modifies draft mid-flight to B and then types A again
  d.edit('B');
  d.edit('A');
  op.dispatched();
  op.confirmed();
  op.finish();
  assert.equal(d.get().text, 'A');
});

test('codex-drafts clears draft on confirm even when prompt expanded or state updated mid-flight', () => {
  const store = new Map<string, string>();
  const drafts = createCodexDrafts({
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, v); },
    removeItem: k => { store.delete(k); },
  });
  const d = drafts.open('https://draft.test', 'deskduo-unsent-chat', 'codex');
  d.edit('总结这几个对话');
  const op = d.begin('[引用历史对话]\n总结这几个对话');
  assert.ok(op);
  // Even if the UI re-writes the raw text while in-flight (breaking object identity), confirm still clears it.
  d.edit('总结这几个对话');
  op.dispatched();
  op.confirmed();
  op.finish();
  assert.equal(d.get().text, '');
  assert.equal(d.get().uncertain, false);
  assert.equal(store.size, 0);
});
