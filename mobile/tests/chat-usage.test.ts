import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatUsage } from '../src/ui/ChatUsage';
import { recentTurnRate } from '../src/codex-conversation';

const bar = (props: Parameters<typeof ChatUsage>[0]) =>
  renderToStaticMarkup(createElement(ChatUsage, props)).split('<dialog')[0];

test('telemetry matches the current pool and omits missing windows and speed', () => {
  const props = { provider: 'antigravity' as const, usage: { usedTokens: 122, windowTokens: 1000 },
    accountQuota: { observedAt: '', bars: [
      { label: 'Gemini', minutes: 10080 as const, usedPercent: 60 },
      { label: 'Claude / GPT', minutes: 300 as const, usedPercent: 80 },
      { label: 'Gemini', minutes: 300 as const, usedPercent: 13 },
    ] } };
  const html = bar({ ...props, model: 'gemini-4-neon', tokensPerSecond: 114.4 });
  for (const part of ['dd-telemetry-bar', '12.2%', '114.4 tok/s', '87% / 40%', 'aria-haspopup="dialog"']) assert.ok(html.includes(part));
  const claude = bar({ ...props, model: 'claude-opus' });
  assert.match(claude, /20%/);
  assert.doesNotMatch(claude, /tok\/s|87%|40%|dd-usage-ring/);
});

test('context thresholds use strict boundaries and Codex rate requires actual timing', () => {
  const meter = (usedTokens: number) => bar({ usage: { usedTokens, windowTokens: 100 } });
  assert.doesNotMatch(meter(75), /data-level/);
  assert.match(meter(90), /warning/);
  assert.match(meter(91), /critical/);
  const turn = { startedAtMs: 1000, completedAtMs: 3000, outputTokens: 51 };
  assert.equal(recentTurnRate([turn, { status: 'inProgress' }]), 25.5);
  assert.equal(recentTurnRate([{ ...turn, outputTokens: undefined }]), undefined);
  assert.equal(recentTurnRate([{ ...turn, completedAtMs: 1010 }]), undefined);
});

test('a live completion rate is only reused for the same turn', () => {
  const live = { id: 'one', rate: 15 };
  assert.equal(recentTurnRate([{ id: 'one', status: 'completed' }], live), 15);
  assert.equal(recentTurnRate([{ id: 'two', status: 'completed' }], live), undefined);
  const html = bar({ account: { id: 'codex', name: 'Codex', available: true, running: 0,
    quota: [{ minutes: 10080, label: 'week', usedPercent: 77 }] } });
  assert.match(html, /23%/);
});

test('expired quota windows are hidden from telemetry bar and labeled pending refresh in dialog', () => {
  const pastSec = Math.floor(Date.now() / 1000) - 3600;
  const futureSec = Math.floor(Date.now() / 1000) + 3600;
  const fullHtml = renderToStaticMarkup(createElement(ChatUsage, {
    provider: 'antigravity',
    model: 'gemini-4-neon',
    accountQuota: {
      observedAt: new Date().toISOString(),
      bars: [
        { label: 'Gemini', minutes: 300, usedPercent: 5, resetsAt: futureSec },
        { label: 'Gemini', minutes: 10080, usedPercent: 88, resetsAt: pastSec },
      ],
    },
  }));
  const [pill, dialog] = fullHtml.split('<dialog');
  assert.ok(pill.includes('95%'));
  assert.ok(!pill.includes('12%'));
  assert.ok(dialog.includes('已到重置时间，等待同步'));
  assert.ok(!dialog.includes('剩余 12%'));
});
