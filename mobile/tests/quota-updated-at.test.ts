import assert from 'node:assert/strict';
import { test } from 'node:test';
import { antigravityQuotaReading } from '../src/antigravity-quota';
import { quotaUpdateLabel } from '../src/ui/QuotaUpdatedAt';

const now = Date.parse('2026-12-07T12:00:00Z');
const minute = 60_000;

test('a fresh successful quota and an invalid observation have no age label', () => {
  assert.equal(quotaUpdateLabel(now, false, now), undefined);
  assert.equal(quotaUpdateLabel(now - 10 * minute + 1, false, now), undefined);
  assert.equal(quotaUpdateLabel(Number.NaN, true, now), undefined);
});

test('quota age is relative starting at ten minutes', () => {
  assert.equal(quotaUpdateLabel(now - 10 * minute, false, now), '10 分钟前');
  assert.equal(quotaUpdateLabel(now - 120 * minute, false, now), '2 小时前');
  assert.equal(quotaUpdateLabel(now - 1440 * minute, false, now), '1 天前');
});

test('a failed refresh shows the age of even a recently cached quota', () => {
  assert.equal(quotaUpdateLabel(now - 10_000, true, now), '刚刚');
  assert.equal(quotaUpdateLabel(now - 2 * minute, true, now), '2 分钟前');
});

test('an Antigravity cache response uses the gateway observation time, not its fetch time', () => {
  const observedAt = new Date(now - 11 * minute).toISOString();
  const payload = { observedAt, bars: [{ label: 'Gemini', minutes: 300, usedPercent: 23 }] };
  const { quota, readFailed } = antigravityQuotaReading(undefined, payload);
  assert.equal(readFailed, false);
  assert.equal(quota?.observedAt, observedAt);
  assert.equal(quotaUpdateLabel(Date.parse(quota!.observedAt), readFailed, now), '11 分钟前');
  const fetchedAgain = antigravityQuotaReading(quota, payload);
  assert.equal(fetchedAgain.quota?.observedAt, observedAt);
  const failed = antigravityQuotaReading(quota, null);
  assert.equal(failed.readFailed, true);
  assert.equal(failed.quota, quota);
});
