import { useEffect, useRef, useState } from 'react';
import { gateway, type AntigravityAccountQuota, type AntigravityGatewayError } from './gateway';

export function parseAntigravityQuota(value: unknown): AntigravityAccountQuota | undefined {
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
    rows.push({ label, minutes, usedPercent, ...(typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) &&
      resetsAt > 0 && resetsAt <= 8.64e12 ? { resetsAt } : {}) });
  }
  return rows.length ? { observedAt, bars: rows } : undefined;
}

export function useAntigravityAccountQuota(origin: string | undefined, connected: boolean, conversationId?: string) {
  const [snapshot, setSnapshot] = useState<{ origin: string; quota?: AntigravityAccountQuota }>();
  const legacyOrigin = useRef<string | undefined>(undefined);
  const latestBars = useRef<AntigravityAccountQuota['bars']>([]);
  // Learn endpoint availability again after a reconnect, since the Windows gateway may have upgraded.
  useEffect(() => { legacyOrigin.current = undefined; }, [connected, origin]);
  useEffect(() => {
    if (!connected || !origin) return;
    let active = true;
    let reading = false;
    let lastRead = 0;
    const read = async () => {
      const nowMs = Date.now();
      const hasExpiredBar = latestBars.current.some(b => typeof b.resetsAt === 'number' && b.resetsAt * 1000 <= nowMs);
      const minGap = hasExpiredBar ? 10_000 : 60_000;
      if (reading || nowMs - lastRead < minGap) return;
      reading = true;
      lastRead = nowMs;
      try {
        let quota: AntigravityAccountQuota | null | undefined;
        if (legacyOrigin.current !== origin) {
          try {
            const result = await gateway.readAntigravityQuota({ gateway: origin });
            if (result.provider === 'antigravity') quota = result.quota;
          } catch (failure) {
            if (!active) return;
            const error = failure as AntigravityGatewayError;
            if (error.data?.httpStatus !== 404 && error.code !== 'GATEWAY_UNSUPPORTED') throw failure;
            legacyOrigin.current = origin;
          }
        }
        if (active && legacyOrigin.current === origin && conversationId) {
          const result = await gateway.readAntigravityUsage({ gateway: origin, conversationId });
          if (result.provider === 'antigravity' && result.conversationId === conversationId) quota = result.quota;
        }
        const parsed = parseAntigravityQuota(quota);
        latestBars.current = parsed?.bars ?? [];
        if (active) setSnapshot({ origin, quota: parsed });
      } catch {
        if (active) setSnapshot({ origin });
      } finally {
        reading = false;
      }
    };
    const refreshWhileOpen = () => { if (!document.hidden) void read(); };
    void read();
    const timer = window.setInterval(refreshWhileOpen, 60_000);
    document.addEventListener('visibilitychange', refreshWhileOpen);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshWhileOpen);
    };
  }, [connected, conversationId, origin]);

  const current = connected && snapshot?.origin === origin ? snapshot : undefined;
  return { quota: current?.quota, loading: Boolean(connected && origin && !current) };
}
