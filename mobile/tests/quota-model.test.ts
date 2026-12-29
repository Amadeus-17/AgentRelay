import { describe, expect, it } from 'vitest';
import {
  activeQuotaBars,
  compactWindowLabel,
  detailWindowLabel,
  extractCodexQuotaBars,
  isSuspiciousCodexPush,
  parseAccountQuota,
  remainingPercent,
} from '../src/quota-model';

describe('unified quota-model', () => {
  it('prefers canonical codex bucket from rateLimitsByLimitId and ignores non-codex sub-pool pushes', () => {
    const readResp = extractCodexQuotaBars({
      rateLimits: {
        limitId: 'codex_bengalfox',
        primary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: 1799112812 },
      },
      rateLimitsByLimitId: {
        codex_bengalfox: {
          limitId: 'codex_bengalfox',
          primary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: 1799112812 },
        },
        codex: {
          limitId: 'codex',
          primary: { usedPercent: 64, windowDurationMins: 10080, resetsAt: 1799112812 },
        },
      },
    });
    expect(readResp.ignoredSecondaryBucket).toBe(false);
    expect(readResp.bars).toEqual([
      { label: '周', minutes: 10080, usedPercent: 64, resetsAt: 1799112812 },
    ]);

    // A live push for a secondary model pool must be ignored instead of overwriting 36% with 82%.
    const subPoolPush = extractCodexQuotaBars({
      rateLimits: {
        limitId: 'codex_bengalfox',
        primary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: 1799112812 },
      },
    });
    expect(subPoolPush.ignoredSecondaryBucket).toBe(true);
    expect(subPoolPush.bars).toEqual([]);
  });

  it('rejects suspicious backwards jumps inside the same reset cycle while allowing real resets and normal usage', () => {
    const current = [{ label: '周', minutes: 10080, usedPercent: 64, resetsAt: 1799112812 }];
    // Stale replay jumping from 64% used (36% left) back to 11% used (89% left) in the same cycle
    expect(isSuspiciousCodexPush(current, [{ label: '周', minutes: 10080, usedPercent: 11, resetsAt: 1799112812 }])).toBe(true);
    // Minor ±1% jitter from server rounding is tolerated
    expect(isSuspiciousCodexPush(current, [{ label: '周', minutes: 10080, usedPercent: 63, resetsAt: 1799112812 }])).toBe(false);
    // Normal forward consumption
    expect(isSuspiciousCodexPush(current, [{ label: '周', minutes: 10080, usedPercent: 66, resetsAt: 1799112812 }])).toBe(false);
    // Genuine weekly reset (resetsAt moved forward by 7 days)
    expect(isSuspiciousCodexPush(current, [{ label: '周', minutes: 10080, usedPercent: 0, resetsAt: 1799112812 + 7 * 86400 }])).toBe(false);
  });

  it('normalizes labels, remaining percent, expiry filtering and account quota parsing uniformly', () => {
    expect(remainingPercent(64)).toBe(36);
    expect(remainingPercent(120)).toBe(0);
    expect(compactWindowLabel(300, '5 小时')).toBe('5h');
    expect(compactWindowLabel(10080, '每周')).toBe('周');
    expect(detailWindowLabel(300, '5h')).toBe('5 小时');
    expect(detailWindowLabel(10080, '周')).toBe('每周');

    const nowSec = 2_000_000_000;
    const bars = [
      { label: '5h', minutes: 300, usedPercent: 10, resetsAt: nowSec + 1000 },
      { label: '周', minutes: 10080, usedPercent: 80, resetsAt: nowSec - 10 },
      { label: '5h', minutes: 300, usedPercent: 0 },
    ];
    expect(activeQuotaBars(bars, nowSec)).toHaveLength(2);
    expect(parseAccountQuota({
      observedAt: '2026-12-29T17:00:00.000Z',
      bars: [{ label: 'Claude / GPT', minutes: 300, usedPercent: 0 }],
    })?.bars).toEqual([{ label: 'Claude / GPT', minutes: 300, usedPercent: 0 }]);
  });
});
