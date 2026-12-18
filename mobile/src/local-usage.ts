import { useEffect, useMemo, useRef, useState } from 'react';
import { addUsage, emptyUsage, hourMs, type UsageCounts, type UsageDetail, type UsageSummary } from '../../gateway/src/shared/local-usage';
import { gateway } from './gateway';

export const localDay = (date: Date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
  String(date.getDate()).padStart(2, '0')].join('-');

export function dayBounds(day: string) {
  const [year, month, date] = day.split('-').map(Number);
  return { start: new Date(year, month - 1, date).getTime(), end: new Date(year, month - 1, date + 1).getTime() };
}

export function usageDays(summary: UsageSummary | undefined) {
  const result = new Map<string, UsageCounts>();
  for (const row of summary?.hours ?? []) {
    const day = localDay(new Date(row.hour));
    const counts = result.get(day) ?? emptyUsage();
    result.set(day, addUsage(counts, row));
  }
  return result;
}

export function formatTokens(value: number) {
  for (const [size, name] of [[1e9, 'G'], [1e6, 'M'], [1e3, 'K']] as const) {
    if (value >= size) return (value / size).toLocaleString('en-US', { maximumFractionDigits: 2 }) + name;
  }
  return String(value);
}

export function cacheRate(value: UsageCounts) {
  return value.grossInput ? (100 * value.cachedInput / value.grossInput).toFixed(1) + '%' : '—';
}

export function useLocalUsage(origin: string | undefined, connected: boolean, inChat = false) {
  const [sample, setSample] = useState<{ origin: string; value: UsageSummary }>();
  const [errorAt, setErrorAt] = useState<string>();
  const [refreshId, refresh] = useState(0);
  const inChatRef = useRef(inChat);
  inChatRef.current = inChat;
  useEffect(() => {
    if (!origin || !connected) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let first = true;
    const sync = async () => {
      let delay = inChatRef.current ? 60_000 : 24_000;
      try {
        const value = await gateway.readLocalUsage({ gateway: origin, ...(first && refreshId ? { refresh: true } : {}) });
        if (!active) return;
        if (!Array.isArray(value.hours) || !value.tools || !value.totals) throw new Error('Invalid usage summary');
        setSample({ origin, value });
        setErrorAt(undefined);
        if (first && refreshId || value.status === 'indexing') delay = 2000;
      } catch { if (active) setErrorAt(origin); }
      finally {
        first = false;
        if (active) timer = setTimeout(sync, delay);
      }
    };
    if (inChatRef.current && !refreshId) timer = setTimeout(sync, 1200);
    else void sync();
    return () => { active = false; clearTimeout(timer); };
  }, [origin, connected, refreshId]);
  const summary = sample?.origin === origin ? sample?.value : undefined;
  const days = useMemo(() => usageDays(summary), [summary]);
  return { summary, days, error: errorAt === origin && Boolean(origin), refresh: () => refresh(value => value + 1) };
}

export function useUsageDay(origin: string | undefined, date: string, revision: number | null | undefined) {
  const [sample, setSample] = useState<{ scope: string; value?: UsageDetail }>();
  const scope = origin ? `${origin}\0${date}` : '';
  useEffect(() => {
    if (!origin) return;
    let active = true;
    const { start, end } = dayBounds(date);
    const from = Math.floor(start / hourMs) * hourMs;
    const hours = Math.ceil((end - from) / hourMs);
    void gateway.readLocalUsage({ gateway: origin, from: String(from), hours }).then(value => {
      if (active) setSample({ scope, ...(Array.isArray(value.buckets) ? { value } : {}) });
    }).catch(() => { if (active) setSample({ scope }); });
    return () => { active = false; };
  }, [origin, date, scope, revision]);
  return { data: sample?.scope === scope ? sample.value : undefined,
    failed: sample?.scope === scope && !sample.value };
}
