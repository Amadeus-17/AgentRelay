import { useEffect, useRef, useState } from 'react';
import type { CodexChannel } from './codex-channel';

interface LimitWindow {
  usedPercent?: number;
  windowDurationMins?: number;
  resetsAt?: number;
}

interface RateLimits {
  primary?: LimitWindow | null;
  secondary?: LimitWindow | null;
}

function bars(limits?: RateLimits) {
  return (['primary', 'secondary'] as const).flatMap(key => {
    const window = limits?.[key];
    if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return [];
    const mins = window.windowDurationMins;
    const label = !mins ? (key === 'primary' ? '主窗口' : '次窗口')
      : mins === 10080 ? '周' : mins % 1440 === 0 ? (mins / 1440) + '天'
      : mins % 60 === 0 ? (mins / 60) + 'h' : mins + '分钟';
    return [{ label, minutes: mins, usedPercent: Math.max(0, Math.min(100, window.usedPercent)),
      resetsAt: typeof window.resetsAt === 'number' && window.resetsAt > 0 ? window.resetsAt : undefined }];
  });
}

export function parseCodexQuota(limits?: RateLimits, observedAt = Date.now()) {
  const rows = bars(limits);
  return rows.length ? { bars: rows, observedAt } : undefined;
}

export function useCodexQuota(channel: CodexChannel, origin: string | undefined, online: boolean) {
  const [snapshot, setSnapshot] = useState<{ origin: string; quota: ReturnType<typeof parseCodexQuota>; readFailed: boolean }>();
  const billing = useRef<{ origin: string; api: boolean } | undefined>(undefined);
  const [account, setAccount] = useState<typeof billing.current>();
  useEffect(() => {
    if (!online || !origin) return;
    let revision = 0;
    const read = async (eventLimits?: RateLimits) => {
      const at = ++revision;
      const checkBilling = channel.rpc<{ authMethod?: string | null }>('getAuthStatus', { includeToken: false, refreshToken: false })
        .then(status => {
          if (at !== revision || typeof status?.authMethod !== 'string' || !status.authMethod) return;
          const api = status.authMethod.toLowerCase() === 'apikey';
          billing.current = { origin, api };
          setAccount(billing.current);
          if (api) setSnapshot(undefined);
        }).catch(() => {});
      let quota: ReturnType<typeof parseCodexQuota>;
      try {
        const result = eventLimits ?? (await channel.rpc<{ rateLimits?: RateLimits }>('account/rateLimits/read', {}))?.rateLimits;
        quota = parseCodexQuota(result);
      } catch { /* Keep the last successful quota and its observation time. */ }
      await checkBilling;
      if (at === revision && !(billing.current?.origin === origin && billing.current.api)) {
        setSnapshot(previous => ({ origin, quota: quota ?? (previous?.origin === origin ? previous.quota : undefined), readFailed: !quota }));
      }
    };
    const unsubscribe = channel.subscribe(frame => {
      if (frame.type !== 'event') return;
      if (frame.method === 'account/updated') void read();
      if (frame.method === 'account/rateLimits/updated') {
        const params = frame.params as { rateLimits?: RateLimits } | null;
        void read(params?.rateLimits);
      }
    });
    void read();
    const timer = window.setInterval(() => { if (!document.hidden) void read(); }, 60000);
    return () => { revision++; window.clearInterval(timer); unsubscribe(); };
  }, [channel, origin, online]);
  const current = snapshot?.origin === origin ? snapshot : undefined;
  return { quota: current?.quota, readFailed: current?.readFailed,
    api: account?.origin === origin ? account?.api : undefined };
}
