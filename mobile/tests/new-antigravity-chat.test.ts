import test from 'node:test';
import assert from 'node:assert/strict';
import { antigravityNewChatKey } from '../src/gateway';
import { openCodexDraft } from '../src/codex-drafts';
import { antigravityNewChatId, readSelection, resetCreation } from '../src/ui/NewAntigravityConversation';

test('expires old creation locks and resets both draft slots without losing the project', () => {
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
    assert.equal(draft(draftId).get().text, '');
    assert.equal(draft().get().text, '');
    assert.ok(expired.draftId && expired.draftId !== draftId);
    assert.equal(readSelection(origin).draftId, expired.draftId);
    assert.equal(draft(expired.draftId).get().text, '');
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
