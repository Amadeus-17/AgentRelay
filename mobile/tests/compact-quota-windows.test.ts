import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactQuotaWindows } from '../src/ui/compact-quota-windows';
import { resetCountdown } from '../src/ui/format';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-06T04:00:00Z');
const NOW_SEC = Math.floor(NOW_MS / 1000);

const fiveHours = { label: 'Gemini', minutes: 300, usedPercent: 5 };
const week = { label: 'Gemini', minutes: 10080, usedPercent: 13 };

test('puts five hours before the week even when the source lists it last', () => {
  const rows = compactQuotaWindows([week, fiveHours]);
  assert.deepEqual(rows.map(({ label, remaining }) => [label, remaining]), [['5h', 95], ['周', 87]]);
});

test('a single supplied window stands alone in the strip', () => {
  const rows = compactQuotaWindows([week]);
  assert.deepEqual(rows.map(({ label, remaining }) => [label, remaining]), [['周', 87]]);
});

test('only planned windows show placeholders when no data has arrived', () => {
  assert.deepEqual(compactQuotaWindows(), []);
  assert.deepEqual(compactQuotaWindows(undefined, true).map(({ label, remaining }) => [label, remaining]),
    [['5h', null], ['周', null]]);
  assert.deepEqual(compactQuotaWindows([week], true).map(({ label, remaining }) => [label, remaining]),
    [['5h', null], ['周', 87]]);
});

test('compactQuotaWindows preserves Unix-second resetsAt across sorting and missing placeholders', () => {
  const fiveHourReset = NOW_SEC + 3 * 3600;
  const weekReset = NOW_SEC + 4 * 86400;
  const rows = compactQuotaWindows([
    { label: 'Gemini', minutes: 10080, usedPercent: 8, resetsAt: weekReset },
    { label: 'Gemini', minutes: 300, usedPercent: 7, resetsAt: fiveHourReset },
  ]);
  assert.deepEqual(rows, [
    { key: '300', label: '5h', minutes: 300, resetsAt: fiveHourReset, remaining: 93 },
    { key: '10080', label: '周', minutes: 10080, resetsAt: weekReset, remaining: 92 },
  ]);

  const partial = compactQuotaWindows([
    { minutes: 10080, usedPercent: 15, resetsAt: weekReset },
  ], true);
  assert.deepEqual(partial, [
    { key: '300', label: '5h', minutes: 300, remaining: null },
    { key: '10080', label: '周', minutes: 10080, resetsAt: weekReset, remaining: 85 },
  ]);
});

test('resetCountdown formats minutes, hours, 23.8h promotion to 1天后, multi-day, expired, and invalid values', () => {
  assert.equal(resetCountdown(Number.NaN, NOW_MS), '');
  assert.equal(resetCountdown(0, NOW_MS), '');
  assert.equal(resetCountdown(-5_000, NOW_MS), '');
  assert.equal(resetCountdown(NOW_MS, NOW_MS), '即将重置');
  assert.equal(resetCountdown(NOW_MS - 10_000, NOW_MS), '即将重置');
  assert.equal(resetCountdown(NOW_MS + 30_000, NOW_MS), '1分后');
  assert.equal(resetCountdown(NOW_MS + 45 * MINUTE, NOW_MS), '45分后');
  assert.equal(resetCountdown(NOW_MS + 3 * HOUR, NOW_MS), '3小时后');
  assert.equal(resetCountdown(NOW_MS + 23.4 * HOUR, NOW_MS), '23小时后');
  assert.equal(resetCountdown(NOW_MS + 23.8 * HOUR, NOW_MS), '1天后');
  assert.equal(resetCountdown(NOW_MS + 4 * DAY, NOW_MS), '4天后');
  assert.equal(resetCountdown(NOW_MS + 6.2 * DAY, NOW_MS), '6天后');
});
