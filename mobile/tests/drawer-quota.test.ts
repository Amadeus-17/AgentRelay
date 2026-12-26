import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DeskDuoUI } from '../src/ui/DeskDuoUI';
import { Workbench } from '../src/ui/Workbench';
import { ChatUsage } from '../src/ui/ChatUsage';

const quota = [{ label: '5 小时', minutes: 300 as const, usedPercent: 17 },
  { label: '每周', minutes: 10080 as const, usedPercent: 39 }];
const noop = () => {};
test('workbench puts drawer first and shows both pools and Claude quota', () => {
  const html = renderToStaticMarkup(createElement(Workbench, {
    link: { phase: 'connected' }, threads: [], loading: false, onOpenUsage: noop, onOpenThread: noop,
    onOpenDrawer: noop, onOpenSettings: noop, onRefresh: noop, onNewThread: noop,
    agents: [{ id: 'claude', name: 'Claude', running: 0, available: true, quota },
      { id: 'antigravity', name: 'Antigravity', running: 0, available: true,
        quota: ['Gemini', 'Claude / GPT'].flatMap(label => quota.map(bar => ({ ...bar, label }))) }],
  }));
  assert.match(html, /dd-wb-head"><button[^>]+aria-label="全部对话".*dd-workbench-brand.*dd-actions.*新对话.*设置/s);
  for (const part of ['Gemini', 'Claude / GPT', '83%', '61%', '每周']) assert.ok(html.includes(part), part);
});

test('Claude telemetry and dialog use the same windows', () => {
  const html = renderToStaticMarkup(createElement(ChatUsage, { provider: 'claude',
    accountQuota: { observedAt: '', bars: quota } }));
  assert.match(html, /83% \/ 61%.*<dialog.*5 小时.*83%.*每周.*61%/s);
});

test('chat opens its own category, manual selection survives workbench reopening', () => {
  // Exercise the parent callbacks across React server render-phase updates.
  function Harness() {
    const step = useRef(0);
    const phase = step.current++;
    const tree = DeskDuoUI({ link: { phase: 'connected' }, threads: [], agents: [],
      selected: phase < 2 ? { provider: 'claude' } : null, chat: {}, chatActions: {},
    } as unknown as Parameters<typeof DeskDuoUI>[0]);
    const [, body, drawer] = tree.props.children;
    if (!phase) body.props.onOpenDrawer();
    if (phase === 1) {
      assert.equal(drawer.props.open, true);
      assert.equal(drawer.props.filter, 'claude');
      drawer.props.setFilter('antigravity');
      drawer.props.onClose();
    }
    if (phase === 2) body.props.onOpenDrawer();
    if (phase === 3) {
      assert.equal(drawer.props.filter, 'antigravity');
      assert.equal(drawer.props.open, true);
      body.props.onOpenAgent('codex');
    }
    if (phase === 4) drawer.props.setFilter('all');
    return phase + '-' + drawer.props.filter;
  }
  assert.equal(renderToStaticMarkup(createElement(Harness)), '5-all');
});
