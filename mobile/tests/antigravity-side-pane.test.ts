import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { totalRunning, antigravityRow, runningCount, sidePaneFor, sideThreadFor } from '../src/antigravity-side-pane';
import { ThreadRow } from '../src/ui/Workbench';
import type { AntigravitySideConversation } from '../src/gateway';

const updatedAt = '2026-01-01T00:00:00Z';
const items = [{ id: 'side', title: '问题', status: 'running' as const, updatedAt, hasHistory: true }];
const main = { id: 'main', title: '主对话', updatedAt, project: { id: 'p', name: 'Demo' },
  status: 'idle' as const, revision: null, canSteer: false };

function renderRow(sideConversations: AntigravitySideConversation[], status: 'idle' | 'running' | 'waiting' = 'idle') {
  const row = antigravityRow({ ...main, status, sideConversations }, 'demo');
  return renderToStaticMarkup(createElement(ThreadRow, { row, onOpen() {} }));
}

test('a running side has its own green dot and separator while the main chat stays idle', () => {
  const html = renderRow(items);
  assert.match(html, /class="dd-thread-sub"><span class="dd-side-count" data-running="true">侧边 1<span class="dd-dot" data-state="running"><\/span><span>运行中<\/span><\/span><span>·<\/span><span>Demo<\/span>/);
  assert.equal(html.match(/class="dd-dot"/g)?.length, 1);
  const both = renderRow([...items, { ...items[0], id: 'second' }, { ...items[0], id: 'third', status: 'waiting' }], 'running');
  assert.match(both, /class="dd-dot" data-state="running"><\/span>运行中<span>·<\/span><span class="dd-side-count"/);
  assert.match(both, /侧边 3.*运行中 2/);
  assert.equal(both.match(/data-state="running"/g)?.length, 2);
  assert.doesNotMatch(both, /data-waiting|等你处理/);
});

test('waiting sides show an amber dot until idle', () => {
  const waiting = renderRow([{ ...items[0], status: 'waiting' }]);
  assert.match(waiting, /class="dd-side-count" data-waiting="true">侧边 1<span class="dd-dot" data-state="waiting"><\/span><span>等你处理/);
  assert.doesNotMatch(waiting, /data-running/);
  const idle = renderRow([{ ...items[0], status: 'idle' }]);
  assert.match(idle, /class="dd-side-count">侧边 1<\/span>/);
  assert.doesNotMatch(idle, /dd-dot|等你处理|运行中/);
});

test('counts waiting parents and sides as active while preserving their separate labels', () => {
  const waiting = { ...items[0], status: 'waiting' as const };
  const row = { ...main, status: 'waiting' as const, sideConversations: [waiting] };
  assert.equal(runningCount(row), 2);
  assert.equal(runningCount({ ...row, status: 'idle' }), 1);
  assert.equal(totalRunning([{ ...row, sideConversations: [waiting, { ...items[0], id: 'running' }] }], 1), 3);
  assert.equal(renderRow([waiting], 'waiting').match(/等你处理/g)?.length, 2);
  const thread = antigravityRow(row, 'demo');
  assert.equal(thread.state, 'waiting');
  assert.equal(sideThreadFor([thread], { ...thread.ref, conversationId: waiting.id })?.state, 'waiting');
});

test('counts side runs separately and uses list metadata before history loads', () => {
  const row = { ...main, sideConversations: items };
  const thread = antigravityRow(row, 'demo');
  assert.equal(thread.sideCount, 1);
  assert.equal(thread.state, 'idle');
  assert.equal(runningCount(row), 1);
  assert.equal(totalRunning([row], 33), 33);
  assert.equal(totalRunning([row], 0), 1);
  assert.equal(totalRunning([row]), 1);
  assert.equal(runningCount({ ...row, status: 'running' }), 2);
  assert.deepEqual(sidePaneFor(thread), { isSide: false, items });
  const ref = { ...thread.ref, conversationId: 'side' };
  assert.equal(sideThreadFor([thread], { ...ref, gateway: 'elsewhere' }), undefined);
  const side = sideThreadFor([thread], ref);
  assert.ok(side);
  assert.equal(side.title, '问题');
  assert.deepEqual(sidePaneFor(side), { isSide: true, parentId: main.id, parentTitle: main.title, items });
});

test('maps history for either direction and leaves independent chats alone', () => {
  const thread = antigravityRow(main, 'demo');
  assert.equal(thread.sideCount, undefined);
  assert.equal(sidePaneFor(thread), undefined);
  assert.deepEqual(sidePaneFor(thread, { isSide: false, sideConversations: items }), { isSide: false, items });
  const parent = { parentId: main.id, parentTitle: main.title };
  assert.deepEqual(sidePaneFor(thread, { isSide: true, ...parent, sideConversations: items }),
    { isSide: true, ...parent, items });
});
