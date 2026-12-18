import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { ClaudeQuotaCache, claudeQuotaEvent } from './quota.js';

it('reads both general windows from the CLI and ignores model-only quota', () => {
  const observed = 1_797_000_000_000;
  expect(claudeQuotaEvent({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: {
    five_hour: { utilization: 0.25, resetsAt: 1_797_005_000 }, seven_day: { utilization: 0.81, resetsAt: 1_797_006_000 },
    seven_day_opus: { utilization: 0, resetsAt: 1_797_006_000 },
  } } }, observed)).toEqual([
    { window: 'five_hour', usedPercent: 25, resetsAt: 1_797_005_000, observedAt: observed },
    { window: 'seven_day', usedPercent: 81, resetsAt: 1_797_006_000, observedAt: observed },
  ]);
  expect(claudeQuotaEvent({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'seven_day_sonnet', utilization: 0 } })).toEqual([]);
});

it('keeps the other window and its timestamp across partial updates and restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-quota-test-'));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  const cache = new ClaudeQuotaCache(dir);
  const week = { window: 'seven_day', usedPercent: 81, resetsAt: 1_797_006_000, observedAt: 1_797_000_000_000 };
  await cache.merge('one', [week]);
  const update = claudeQuotaEvent({ type: 'rate_limit_event', rate_limit_info: {
    rateLimitType: 'five_hour', utilization: 1.05, resetsAt: 1_797_007_000,
  } }, 1_797_001_000_000);
  await cache.merge('one', update);
  const restarted = new ClaudeQuotaCache(dir);
  expect(await restarted.read('one')).toEqual({ windows: [week, ...update] });
  expect(await restarted.read('other')).toBeUndefined();
});
