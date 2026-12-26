import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { antigravityRunState, canContinueWait } from '../src/antigravity';
import { Chat } from '../src/ui/Chat';

const session = {
  status: 'running', revision: null, canSteer: false,
  runtime: { startedAt: null, waitingKind: 'timer', lastEvent: { kind: 'stopped', at: '2026-01-01T00:00:00Z' } },
} as const;

test('a waiting broadcast wins immediately until native idle confirms resolution', () => {
  const waiting = { ...session, status: 'waiting' as const };
  for (const native of [undefined, 'unknown', 'running', 'waiting'] as const) {
    const state = antigravityRunState(waiting, native);
    assert.equal(state.effectiveState, 'waiting');
    assert.equal(state.waiting, true);
    assert.equal(state.running, false);
    assert.equal(state.backgroundWaiting, false);
  }
  assert.equal(antigravityRunState(waiting, 'idle').effectiveState, 'idle');
});

test('renders a desktop-only browser approval hint as plain text only while waiting', () => {
  const render = (state: 'waiting' | 'idle', waitingDetail?: string) => renderToStaticMarkup(createElement(Chat, {
    agents: [{ id: 'antigravity', name: 'Antigravity', available: true, running: 1 }],
    onOpenDrawer() {}, onHome() {}, link: { phase: 'connected' },
    chat: { thread: { id: 'main', agent: 'antigravity', title: 'Demo', state, updatedAt: 0,
      ref: { provider: 'antigravity', gateway: 'demo', conversationId: 'main' } },
      waitingDetail, running: false, messages: [], requests: [], nativeRequests: [], ready: true,
      hasOlder: false, loading: false, loadingOlder: false,
      capabilities: { send: false, queue: false, steer: false, approve: true, stop: false } },
    actions: { loadOlder() {}, answer() {}, stop() {}, send() { return false; } },
  }));
  const detail = 'Allow download from http://127.0.0.1:48498? <test>';
  const html = render('waiting', detail);
  assert.match(html, /等待桌面处理.*<pre>Allow download from http:\/\/127\.0\.0\.1:48498\? &lt;test&gt;<\/pre>.*请在电脑上的 Antigravity 处理/);
  assert.doesNotMatch(html, /dd-approval-actions|<test>/);
  assert.doesNotMatch(render('waiting'), /<pre>/);
  assert.doesNotMatch(render('idle', detail), /等待桌面处理|Allow download/);
});

test('native idle preserves a timer wait in the open chat', () => {
  const state = antigravityRunState(session, 'idle');
  assert.equal(state.effectiveState, 'running');
  assert.equal(state.running, true);
  assert.equal(state.runningStep?.label, '定时器等待中');
  assert.match(state.passiveNotice, /定时器等待中/);
});

test('continuation allows direct send during timer wait even when queue has items or control snapshot is still loading', () => {
  for (const native of ['idle', 'running', 'waiting', 'unknown'] as const) {
    const state = antigravityRunState(session, native);
    assert.equal(state.backgroundWaiting, true);
    assert.equal(canContinueWait(state.backgroundWaiting, true, state.waiting, native, 'send_model', true),
      native === 'idle');
  }
  // While control snapshot has not yet arrived on open, direct send stays enabled via on-demand refresh.
  assert.equal(canContinueWait(true, true, false, undefined, undefined, true), true);
  assert.equal(canContinueWait(true, true, false, undefined, undefined, false), false);
  assert.equal(canContinueWait(true, false, false, 'idle', 'send_model', true), false);
  assert.equal(canContinueWait(true, true, false, 'idle', undefined, false), false);
});

test('background waits remain active while interactive requests take priority', () => {
  const background = antigravityRunState({ ...session, runtime: { ...session.runtime, waitingKind: 'background' } }, 'idle');
  assert.equal(background.runningStep?.label, '后台仍在运行');
  assert.equal(antigravityRunState(session, 'waiting').effectiveState, 'waiting');
  assert.equal(antigravityRunState({ ...session, status: 'idle' }, 'idle').running, false);
});
