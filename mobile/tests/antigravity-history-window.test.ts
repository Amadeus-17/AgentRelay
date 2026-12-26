import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAntigravityHistory } from '../src/antigravity-history-window';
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
