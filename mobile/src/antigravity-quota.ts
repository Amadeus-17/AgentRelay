import { useEffect, useRef, useState } from 'react';
import { gateway, type AntigravityAccountQuota, type AntigravityGatewayError } from './gateway';
import { isQuotaBarExpired, parseAccountQuota } from './quota-model';

export const parseAntigravityQuota = parseAccountQuota;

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
      const hasExpiredBar = latestBars.current.some(b => isQuotaBarExpired(b, nowMs / 1000));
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
        const parsed = parseAccountQuota(quota);
        latestBars.current = parsed?.bars ?? [];
        if (active) setSnapshot({ origin, quota: parsed });
      } catch {
        // Keep the previous valid snapshot on transient transport errors.
        if (active) setSnapshot(prev => prev?.origin === origin ? prev : { origin });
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
