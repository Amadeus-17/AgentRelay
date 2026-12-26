import assert from 'node:assert/strict';
import test from 'node:test';
import { HistoryPagination } from '../src/history-pagination';
import { mergeClaudeHistory } from '../src/claude-contract';
import { reconcileAntigravityHistory } from '../src/antigravity-history-window';
import type { ChatMessageModel } from '../src/ui/types';

const message = (id: number) => ({ id: String(id), kind: 'assistant' as const, text: 'same',
  createdAt: new Date(id * 1000).toISOString() });

for (const provider of ['claude', 'antigravity']) {
  test(provider + ' fills an offline gap at its anchor and retains the lower cursor', () => {
    const history = new HistoryPagination();
    let all: ChatMessageModel[] = [];
    function add(ids: number[], next: string | null, before?: string) {
      if (before) assert.ok(history.accepts(before));
      const anchor = history.anchor;
      history.accept(ids.map(String), before, next);
      all = provider === 'claude' ? mergeClaudeHistory(all, ids.map(message), !!before, !!next, anchor)
        : reconcileAntigravityHistory(all, ids.map(id => ({ ...message(id), key: String(id) })), !!before, anchor);
    }
    add([3, 4], 'old');
    add([8, 9], 'gap');
    assert.equal(history.cursor, 'gap');
    add([6, 7], 'middle', 'gap');
    add([4, 5, 5], 'older', 'middle');
    assert.equal(history.cursor, 'old');
    add([1, 2], null, 'old');
    assert.deepEqual(all.map(m => m.key), [1, 2, 3, 4, 5, 6, 7, 8, 9].map(String));
    assert.equal(history.cursor, null);
  });
}

test('a repeated cursor stops paging and a new snapshot may reuse a previous key', () => {
  const pages = new HistoryPagination();
  pages.accept(['b'], undefined, 'cursor');
  pages.accept(['a'], 'cursor', 'cursor');
  assert.equal(pages.cursor, null);
  assert.equal(pages.accepts('cursor'), false);
  pages.reset();
  pages.accept(['c'], undefined, 'cursor');
  assert.equal(pages.accepts('cursor'), true);
});

test('scrolling past 5,000 entries retains both edges during a live refresh', () => {
  const rows = Array.from({ length: 5_100 }, (_, n) => message(n));
  let items = mergeClaudeHistory([], rows.slice(-60), false);
  for (let i = rows.length - 60; i > 0; i -= 60) items = mergeClaudeHistory(items, rows.slice(i - 60, i), true);
  assert.equal(items.length, 5100);
  items = mergeClaudeHistory(items, [message(5099), message(5100)], false);
  assert.equal(items[0]?.key, '0');
  assert.equal(items.at(-1)?.key, '5100');
  assert.equal(new Set(items.map(row => row.key)).size, 5101);
});

test('an expanded tool survives head refresh only for the same record version', () => {
  const item = { ...message(1), kind: 'tool' as const, detailCursor: 'cl2.placeholder', detailVersion: 'one' };
  const prior = mergeClaudeHistory([], [item], false);
  assert.equal(prior[0]?.deferred, true);
  const expanded = [{ ...prior[0]!, deferred: false, detailText: 'loaded' }];
  assert.equal(mergeClaudeHistory(expanded, [{ ...item, detailCursor: 'cl2.fresh' }], false)[0]?.detailText, 'loaded');
  assert.equal(mergeClaudeHistory(expanded, [{ ...item, detailVersion: 'two' }], false)[0]?.detailText, undefined);
});
