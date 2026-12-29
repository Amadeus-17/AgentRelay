import { useEffect, useRef, useState } from 'react';
import type { CodexChannel } from './codex-channel';
import {
  extractCodexQuotaBars,
  isQuotaBarExpired,
  isSuspiciousCodexPush,
  type CodexRateLimitsPayload,
} from './quota-model';
import type { QuotaBar } from './ui/types';

export function useCodexQuota(channel: CodexChannel, origin: string | undefined, online: boolean) {
  const [snapshot, setSnapshot] = useState<{ origin: string; bars: QuotaBar[]; observedAt: string }>();
  const [billing, setBilling] = useState<{ origin: string; api: boolean }>();
  const latestRef = useRef<{ origin: string; bars: QuotaBar[] } | undefined>(undefined);

  useEffect(() => {
    if (!online || !origin) return;
    let active = true;
    let revision = 0;
    let accountRevision = 0;
    let reading = false;
    let lastReadAt = 0;

    const readBilling = async () => {
      const at = ++accountRevision;
      try {
        const status = await channel.rpc<{ authMethod?: string }>('getAuthStatus', { includeToken: false, refreshToken: false });
        if (active && at === accountRevision) setBilling({ origin, api: status.authMethod?.toLowerCase() === 'apikey' });
      } catch {
        if (active && at === accountRevision) setBilling(prev => prev?.origin === origin ? prev : undefined);
      }
    };

    const read = async (force = false) => {
      const now = Date.now();
      const prevBars = latestRef.current?.origin === origin ? latestRef.current.bars : undefined;
      const hasExpired = prevBars?.some(bar => isQuotaBarExpired(bar, now / 1000)) ?? false;
      const minGap = force ? 1500 : hasExpired ? 10_000 : 15_000;
      if (reading || (!force && now - lastReadAt < minGap)) return;
      reading = true;
      lastReadAt = now;
      const at = ++revision;
      try {
        const result = await channel.rpc<CodexRateLimitsPayload>('account/rateLimits/read', {});
        if (!active || at !== revision) return;
        const { bars } = extractCodexQuotaBars(result);
        latestRef.current = { origin, bars };
        setSnapshot({ origin, bars, observedAt: new Date().toISOString() });
      } catch {
        // Keep the last verified snapshot on transient RPC blips instead of flashing empty or stale localStorage.
      } finally {
        reading = false;
      }
    };

    const unsubscribe = channel.subscribe(frame => {
      if (!active || frame.type !== 'event') return;
      if (frame.method === 'account/updated') {
        latestRef.current = undefined;
        setSnapshot(undefined);
        setBilling(undefined);
        void readBilling();
        void read(true);
        return;
      }
      if (frame.method === 'account/rateLimits/updated') {
        const params = frame.params as CodexRateLimitsPayload | null;
        const { bars, ignoredSecondaryBucket } = extractCodexQuotaBars(params);
        if (ignoredSecondaryBucket) return;
        if (!bars.length) {
          void read(true);
          return;
        }
        const prevBars = latestRef.current?.origin === origin ? latestRef.current.bars : undefined;
        if (isSuspiciousCodexPush(prevBars, bars)) {
          // Reject stale/replayed backwards jump inside the same reset cycle; re-verify authoritatively.
          void read(true);
          return;
        }
        revision++;
        latestRef.current = { origin, bars };
        setSnapshot({ origin, bars, observedAt: new Date().toISOString() });
      }
    });

    const onVisible = () => {
      if (!document.hidden) void read();
    };
    void readBilling();
    void read(true);
    const timer = window.setInterval(() => { if (!document.hidden) void read(); }, 60_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      revision++;
      accountRevision++;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      unsubscribe();
    };
  }, [channel, origin, online]);

  const current = online && snapshot?.origin === origin ? snapshot : undefined;
  const api = online && billing?.origin === origin && billing?.api;
  return {
    quota: current?.bars,
    observedAt: current?.observedAt,
    note: api ? '按 API 计费' : '额度暂不可用',
  };
}
