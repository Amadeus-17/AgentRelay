import type { ThreadSummaryModel } from './types';

function offsetDays(at: number, days: number): number {
  const date = new Date(at);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

function startOfDay(at: number): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "刚刚" / "5 分钟" / "3 小时" / "昨天" / "11月28日" */
export function relativeTime(at: number, now = Date.now()): string {
  if (!at) return '';
  const diff = Math.max(0, now - at);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟`;
  const today = startOfDay(now);
  if (at >= today) return `${Math.floor(diff / 3_600_000)} 小时`;
  if (at >= offsetDays(today, -1)) return '昨天';
  const d = new Date(at);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** "11月1日 13:48" — used for date separators in the chat. */
export function stamp(at: number): string {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

/** "1m 12s" */
export function elapsed(since: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - since) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** "45分后" / "3小时后" / "4天后" / "即将重置" — compact quota reset countdown from Unix ms. */
export function resetCountdown(resetsAtMs: number, now = Date.now()): string {
  if (!Number.isFinite(resetsAtMs) || resetsAtMs <= 0 || !Number.isFinite(now)) return '';
  const diffMs = resetsAtMs - now;
  if (diffMs <= 0) return '即将重置';
  if (diffMs < 3_600_000) return `${Math.max(1, Math.ceil(diffMs / 60_000))}分后`;
  if (diffMs < 86_400_000) {
    const hours = Math.round(diffMs / 3_600_000);
    return hours >= 24 ? '1天后' : `${Math.max(1, hours)}小时后`;
  }
  return `${Math.max(1, Math.round(diffMs / 86_400_000))}天后`;
}

export type DayGroup = { label: string; rows: ThreadSummaryModel[] };

export function groupByDay(rows: ThreadSummaryModel[], now = Date.now()): DayGroup[] {
  const today = startOfDay(now);
  const buckets: DayGroup[] = [
    { label: '今天', rows: [] }, { label: '昨天', rows: [] },
    { label: '最近 7 天', rows: [] }, { label: '更早', rows: [] },
  ];
  for (const row of rows) {
    const at = row.updatedAt;
    const index = at >= today ? 0 : at >= offsetDays(today, -1) ? 1 : at >= offsetDays(today, -7) ? 2 : 3;
    buckets[index].rows.push(row);
  }
  return buckets.filter(group => group.rows.length > 0);
}

/**
 * Heat map cells: `weeks` columns × 7 rows (Mon…Sun), oldest first.
 * Counts how many threads were last updated on each day.
 */
export function heatCells(rows: ThreadSummaryModel[], weeks: number, now = Date.now()): { day: number; count: number }[] {
  const today = startOfDay(now);
  const weekday = (new Date(today).getDay() + 6) % 7; // Monday = 0
  const first = offsetDays(today, -(weeks - 1) * 7 - weekday);
  const counts = new Map<number, number>();
  for (const row of rows) {
    if (!row.updatedAt) continue;
    const day = startOfDay(row.updatedAt);
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const cells: { day: number; count: number }[] = [];
  for (let i = 0; i < weeks * 7; i++) {
    const day = offsetDays(first, i);
    cells.push({ day, count: day > today ? -1 : counts.get(day) ?? 0 });
  }
  return cells;
}

export function heatLevel(count: number, max: number): number {
  if (count < 0) return -1;
  if (count === 0 || max === 0) return 0;
  return Math.min(4, Math.ceil((count / max) * 4));
}
