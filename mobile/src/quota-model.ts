import type { AntigravityAccountQuota } from './gateway';
import type { QuotaBar } from './ui/types';

export interface CodexLimitWindow {
  usedPercent?: number | null;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

export interface CodexRateLimitsBucket {
  limitId?: string | null;
  limitName?: string | null;
  primary?: CodexLimitWindow | null;
  secondary?: CodexLimitWindow | null;
}

export interface CodexRateLimitsPayload {
  rateLimits?: CodexRateLimitsBucket | null;
  rateLimitsByLimitId?: Record<string, CodexRateLimitsBucket | null | undefined> | null;
}

export function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function remainingPercent(usedPercent: number): number {
  return clampPercent(100 - usedPercent);
}

export function isQuotaBarExpired(bar: Pick<QuotaBar, 'resetsAt'>, nowSec = Date.now() / 1000): boolean {
  return typeof bar.resetsAt === 'number' && Number.isFinite(bar.resetsAt) && bar.resetsAt <= nowSec;
}

export function activeQuotaBars<T extends Pick<QuotaBar, 'resetsAt'>>(bars?: readonly T[], nowSec = Date.now() / 1000): T[] {
  if (!bars?.length) return [];
  return bars.filter(bar => !isQuotaBarExpired(bar, nowSec));
}

export function compactWindowLabel(minutes?: number, fallback = ''): string {
  if (!minutes || !Number.isFinite(minutes)) return fallback;
  if (minutes === 10080) return '周';
  if (minutes % 1440 === 0) return `${minutes / 1440}天`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}分钟`;
}

export function detailWindowLabel(minutes?: number, fallback = ''): string {
  if (minutes === 300) return '5 小时';
  if (minutes === 10080) return '每周';
  return compactWindowLabel(minutes, fallback) || fallback;
}

export function parseAccountQuota(value: unknown): AntigravityAccountQuota | undefined {
  if (typeof value !== 'object' || value === null) return;
  const { observedAt, bars } = value as Partial<AntigravityAccountQuota>;
  if (typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt)) ||
      !Array.isArray(bars) || !bars.length || bars.length > 32) return;
  const rows: AntigravityAccountQuota['bars'] = [];
  const seen = new Set<string>();
  for (const bar of bars) {
    if (!bar || typeof bar.label !== 'string' || !bar.label.trim() || bar.label.length > 96 ||
        (bar.minutes !== 300 && bar.minutes !== 10080) || !Number.isFinite(bar.usedPercent) ||
        bar.usedPercent < 0 || bar.usedPercent > 100) continue;
    const key = bar.label + '/' + bar.minutes;
    if (seen.has(key)) continue;
    seen.add(key);
    const { label, minutes, usedPercent, resetsAt } = bar;
    rows.push({
      label,
      minutes,
      usedPercent,
      ...(typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt <= 8.64e12 ? { resetsAt } : {}),
    });
  }
  return rows.length ? { observedAt, bars: rows } : undefined;
}

function codexBucketBars(bucket?: CodexRateLimitsBucket | null): QuotaBar[] {
  if (!bucket) return [];
  const rows: QuotaBar[] = [];
  const seen = new Set<string>();
  for (const key of ['primary', 'secondary'] as const) {
    const win = bucket[key];
    if (!win || typeof win.usedPercent !== 'number' || !Number.isFinite(win.usedPercent)) continue;
    const mins = typeof win.windowDurationMins === 'number' && Number.isFinite(win.windowDurationMins) && win.windowDurationMins > 0
      ? win.windowDurationMins : undefined;
    const label = compactWindowLabel(mins, key === 'primary' ? '主窗口' : '次窗口');
    const dedupeKey = `${mins ?? key}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const resetsAt = typeof win.resetsAt === 'number' && Number.isFinite(win.resetsAt) && win.resetsAt > 0
      ? win.resetsAt : undefined;
    rows.push({
      label,
      ...(mins !== undefined ? { minutes: mins } : {}),
      usedPercent: clampPercent(win.usedPercent),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  return rows.sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity));
}

function isPrimaryCodexLimitId(limitId?: string | null): boolean {
  if (!limitId) return true;
  return limitId.trim().toLowerCase() === 'codex';
}

/**
 * Prefer the canonical `codex` pool from `rateLimitsByLimitId` when available.
 * Never let secondary/model-specific buckets (e.g. `codex_bengalfox`, `image_gen`)
 * overwrite the primary Codex account quota bars.
 */
export function extractCodexQuotaBars(payload?: CodexRateLimitsPayload | null): {
  bars: QuotaBar[];
  ignoredSecondaryBucket: boolean;
} {
  if (!payload) return { bars: [], ignoredSecondaryBucket: false };
  const byId = payload.rateLimitsByLimitId;
  if (byId && typeof byId === 'object') {
    const canonical = byId.codex ?? Object.entries(byId).find(([k]) => k.toLowerCase() === 'codex')?.[1];
    if (canonical) return { bars: codexBucketBars(canonical), ignoredSecondaryBucket: false };
    // Fall back to the first bucket only when there is no `codex` key at all and legacy `rateLimits` is absent.
    const legacy = payload.rateLimits;
    if (legacy && isPrimaryCodexLimitId(legacy.limitId)) {
      return { bars: codexBucketBars(legacy), ignoredSecondaryBucket: false };
    }
    const first = Object.values(byId).find(Boolean);
    return { bars: codexBucketBars(first), ignoredSecondaryBucket: false };
  }
  const single = payload.rateLimits;
  if (!single) return { bars: [], ignoredSecondaryBucket: false };
  if (!isPrimaryCodexLimitId(single.limitId)) {
    return { bars: [], ignoredSecondaryBucket: true };
  }
  return { bars: codexBucketBars(single), ignoredSecondaryBucket: false };
}

/**
 * Detect suspicious backwards quota jumps from push events (`account/rateLimits/updated`):
 * within the exact same reset cycle (`|resetsAt_new - resetsAt_prev| <= 300s`), `usedPercent`
 * cannot legitimately drop sharply (e.g. 64% -> 18%, remaining 36% -> 82%).
 * When this happens (stale replay or cross-thread cache lag), reject the push and trigger
 * an authoritative `account/rateLimits/read` instead.
 */
export function isSuspiciousCodexPush(prev: QuotaBar[] | undefined, next: QuotaBar[]): boolean {
  if (!prev?.length || !next.length) return false;
  for (const candidate of next) {
    if (candidate.minutes === undefined || candidate.resetsAt === undefined) continue;
    const prior = prev.find(bar => bar.minutes === candidate.minutes);
    if (!prior || prior.resetsAt === undefined) continue;
    const sameCycle = Math.abs(candidate.resetsAt - prior.resetsAt) <= 300;
    if (sameCycle && prior.usedPercent - candidate.usedPercent >= 2) {
      return true;
    }
  }
  return false;
}
