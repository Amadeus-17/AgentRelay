import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAntigravityHistory } from '../src/antigravity-history-window';
import { HistoryPagination, insertHistoryPage } from '../src/history-pagination';
import type { ChatMessageModel } from '../src/ui/types';

function message(key: string, text = key): ChatMessageModel {
  return { kind: 'assistant', key, text };
}

test('the newest page determines its message order and retains older history', () => {
  const old = message('old');
  const prior = [old, message('a'), message('c')];
  const result = reconcileAntigravityHistory(prior, [message('a'), message('b'), message('c', 'complete')], false);
  assert.deepEqual(result.map(row => row.key), ['old', 'a', 'b', 'c']);
  assert.equal(result[0], old);
  assert.equal(result[1], prior[1]);
  assert.equal(result[3].text, 'complete');
});

test('overlapping older pages stay in order and unchanged refreshes reuse the window', () => {
  const latest = message('c');
  const result = reconcileAntigravityHistory([message('b'), latest], [message('a'), message('b')], true);
  assert.deepEqual(result.map(row => row.key), ['a', 'b', 'c']);
  assert.equal(result[2], latest);
  assert.equal(reconcileAntigravityHistory(result, [message('b'), message('c')], false), result);
});

test('reconcile detects image changes on existing messages and inserts offline gap pages at anchor', () => {
  const withImg: ChatMessageModel = { kind: 'user', key: 'u1', text: 'look', images: [{ path: '/tmp/a.png' }] };
  const updatedImg: ChatMessageModel = { kind: 'user', key: 'u1', text: 'look', images: [{ path: '/tmp/b.png' }] };
  const updated = reconcileAntigravityHistory([withImg], [updatedImg], false);
  assert.notEqual(updated[0], withImg);
  assert.deepEqual(updated[0].images, [{ path: '/tmp/b.png' }]);

  const pager = new HistoryPagination();
  pager.accept(['m1', 'm2'], undefined, 'c0', true);
  assert.equal(pager.cursor, 'c0');
  // Disjoint newer page after offline gap
  pager.accept(['m5', 'm6'], undefined, 'c_gap', false);
  assert.equal(pager.cursor, 'c_gap');
  assert.equal(pager.anchor, 'm5');
  assert.equal(pager.accepts('c_gap'), true);
  assert.equal(pager.accepts('c0'), false);

  const combined = insertHistoryPage([message('m1'), message('m2'), message('m5'), message('m6')], [message('m3'), message('m4')], pager.anchor);
  assert.deepEqual(combined.map(m => m.key), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  // Joining back to m2 closes the gap and restores the earlier cursor c0
  pager.accept(['m2', 'm3', 'm4'], 'c_gap', 'c0', false);
  assert.equal(pager.anchor, undefined);
  assert.equal(pager.cursor, 'c0');
});
