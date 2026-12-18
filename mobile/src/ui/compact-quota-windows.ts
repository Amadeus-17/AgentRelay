export interface QuotaWindowInput {
  label?: string;
  minutes?: number;
  /** Unix timestamp in seconds when the window resets (matches QuotaBar.resetsAt). */
  resetsAt?: number;
  usedPercent: number;
}

export interface CompactQuotaWindow {
  key: string;
  label: string;
  minutes?: number;
  /** Unix timestamp in seconds when the window resets (matches QuotaBar.resetsAt). */
  resetsAt?: number;
  remaining: number | null;
}

const compactWindows = [
  { minutes: 300, label: '5h' },
  { minutes: 10080, label: '周' },
];

export function compactQuotaWindows(windows: readonly QuotaWindowInput[] = [], showMissing = false): CompactQuotaWindow[] {
  const rows = new Map<string, CompactQuotaWindow>();
  for (const window of windows) {
    if (!Number.isFinite(window.usedPercent)) continue;
    const known = compactWindows.find(({ minutes, label }) =>
      minutes === window.minutes || (window.minutes === undefined && label === window.label));
    const minutes = known?.minutes ?? window.minutes;
    const label = known?.label ?? window.label ?? '额度';
    const key = minutes === undefined ? label : String(minutes);
    if (rows.has(key)) continue;
    const remaining = Math.round(100 - Math.min(100, Math.max(0, window.usedPercent)));
    rows.set(key, {
      key,
      label,
      minutes,
      ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
      remaining,
    });
  }
  if (showMissing) {
    return compactWindows.map(({ minutes, label }) => {
      const key = String(minutes);
      return rows.get(key) ?? { key, label, minutes, remaining: null };
    });
  }
  return [...rows.values()].sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity));
}
