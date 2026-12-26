import { useEffect, useState } from 'react';
import { stamp } from './format';

const minute = 60_000;
const staleAfter = 10 * minute;

export function quotaUpdateLabel(observedAt: number, readFailed: boolean, now = Date.now()): string | undefined {
  if (!Number.isFinite(new Date(observedAt).getTime())) return;
  const minutes = Math.floor(Math.max(0, now - observedAt) / minute);
  if (!readFailed && minutes < staleAfter / minute) return;
  if (minutes === 0) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

export function QuotaUpdatedAt({ observedAt, readFailed = false }: { observedAt?: number; readFailed?: boolean }) {
  const [tick, setTick] = useState(0);
  const valid = observedAt !== undefined && Number.isFinite(new Date(observedAt).getTime());
  useEffect(() => {
    if (!valid) return;
    const age = Date.now() - observedAt;
    const delay = !readFailed && age < staleAfter ? staleAfter - age : minute - Math.max(0, age) % minute;
    const timer = window.setTimeout(() => setTick(value => value + 1), Math.min(delay, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [observedAt, readFailed, tick, valid]);
  if (!valid) return null;
  const label = quotaUpdateLabel(observedAt, readFailed);
  return label ? <small className="dd-claude-quota-time" data-stale={readFailed ? 'true' : undefined}>
    <time dateTime={new Date(observedAt).toISOString()} title={stamp(observedAt)}>{label}</time>
  </small> : null;
}
