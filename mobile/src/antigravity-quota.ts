import { useEffect, useRef, useState } from 'react';
import { gateway, type AntigravityAccountQuota, type AntigravityGatewayError } from './gateway';

export function parseAntigravityQuota(value: unknown): AntigravityAccountQuota | undefined {
  if (typeof value !== 'object' || value === null) return;
  const { observedAt, bars } = value as Partial<AntigravityAccountQuota>;
  if (typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt)) ||
      !Array.isArray(bars) || !bars.length || bars.length > 32) return;
  const rows: AntigravityAccountQuota['bars'] = [];
  const seen = new Set<number>();
  for (const bar of bars) {
    if (!bar || typeof bar.label !== 'string' || !/^gemini$/i.test(bar.label.trim()) ||
        (bar.minutes !== 300 && bar.minutes !== 10080) || !Number.isFinite(bar.usedPercent) ||
        bar.usedPercent < 0 || bar.usedPercent > 100) continue;
    if (seen.has(bar.minutes)) continue;
    seen.add(bar.minutes);
    const { minutes, usedPercent, resetsAt } = bar;
    rows.push({ label: 'Gemini', minutes, usedPercent, ...(typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) &&
      resetsAt > 0 && resetsAt <= 8.64e12 ? { resetsAt } : {}) });
  }
  return rows.length ? { observedAt, bars: rows } : undefined;
}

export function antigravityQuotaReading(previous: AntigravityAccountQuota | undefined, value: unknown) {
  const current = parseAntigravityQuota(value);
  return { quota: current && (!previous || Date.parse(current.observedAt) >= Date.parse(previous.observedAt)) ? current : previous,
    readFailed: !current };
}

export function useAntigravityAccountQuota(origin: string | undefined, connected: boolean, conversationId?: string, inChat = false) {
  const [snapshot, setSnapshot] = useState<ReturnType<typeof antigravityQuotaReading> & { origin: string }>();
  const legacyOrigin = useRef<string | undefined>(undefined);
  const inChatRef = useRef(inChat);
  inChatRef.current = inChat;
  // Learn endpoint availability again after a reconnect, since the Windows gateway may have upgraded.
  useEffect(() => { legacyOrigin.current = undefined; }, [connected, origin]);
  useEffect(() => {
    if (!connected || !origin) return;
    let active = true;
    let reading = false;
    let lastRead = -Infinity;
    const read = async () => {
      if (reading || Date.now() - lastRead < 60_000) return;
      reading = true;
      lastRead = Date.now();
      let quota: AntigravityAccountQuota | null | undefined;
      try {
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
      } catch {
        // A timeout or an empty result does not invalidate the previous reading.
      } finally {
        if (active) setSnapshot(previous => ({ origin,
          ...antigravityQuotaReading(previous?.origin === origin ? previous.quota : undefined, quota) }));
        reading = false;
      }
    };
    const refreshWhileOpen = () => { if (!document.hidden) void read(); };
    let initialTimer: number | undefined;
    if (inChatRef.current) initialTimer = window.setTimeout(refreshWhileOpen, 1000);
    else void read();
    const timer = window.setInterval(refreshWhileOpen, 60_000);
    document.addEventListener('visibilitychange', refreshWhileOpen);
    return () => {
      active = false;
      window.clearTimeout(initialTimer);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshWhileOpen);
    };
  }, [connected, conversationId, origin]);

  const current = snapshot?.origin === origin ? snapshot : undefined;
  return { quota: current?.quota, readFailed: current?.readFailed, loading: Boolean(connected && origin && !current) };
}
