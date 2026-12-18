import { useEffect, useState } from 'react';
import { compactQuotaWindows, type QuotaWindowInput } from './compact-quota-windows';
import { resetCountdown } from './format';
import './quota-window-strip.css';

export function formatQuotaAriaLabel(remaining: number | null, countdown: string): string {
  if (remaining === null) return '暂无数据';
  if (!countdown) return `剩余 ${remaining}%`;
  return `剩余 ${remaining}%，${countdown === '即将重置' ? countdown : `${countdown}重置`}`;
}

export function QuotaWindowStrip({ windows, showMissing, now }: {
  windows?: readonly QuotaWindowInput[]; showMissing?: boolean; now?: number;
}) {
  const [tick, setTick] = useState(0);
  const rows = compactQuotaWindows(windows, showMissing);
  const resetKey = rows.map(row => row.remaining !== null && row.resetsAt !== undefined ? row.resetsAt : '').join(',');
  const hasLiveReset = now === undefined && rows.some(row =>
    row.remaining !== null && row.resetsAt !== undefined && Number.isFinite(row.resetsAt) && row.resetsAt > 0);
  useEffect(() => {
    if (!hasLiveReset) return;
    const timer = window.setTimeout(() => setTick(value => value + 1), 60_000);
    return () => window.clearTimeout(timer);
  }, [hasLiveReset, resetKey, tick]);
  if (!rows.length) return null;
  const currentNow = now ?? Date.now();
  return <div className="dd-compact-quota-strip">
    {rows.map(({ key, label, remaining, resetsAt }) => {
      const countdown = remaining !== null && resetsAt !== undefined ? resetCountdown(resetsAt * 1000, currentNow) : '';
      return <div className="dd-compact-quota-window" data-empty={remaining === null} key={key}>
        <span>{label}</span>
        {remaining !== null && <span className="dd-bar" aria-hidden="true"><i style={{ width: `${remaining}%` }} /></span>}
        <b aria-label={formatQuotaAriaLabel(remaining, countdown)}>{remaining ?? '—'}</b>
        {countdown && <small className="dd-quota-reset" aria-hidden="true">{countdown}</small>}
      </div>;
    })}
  </div>;
}
