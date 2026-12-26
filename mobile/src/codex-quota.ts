import { useEffect, useState } from 'react';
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

export function useCodexQuota(channel: CodexChannel, origin: string | undefined, online: boolean) {
  const [snapshot, setSnapshot] = useState<{ origin: string; bars: ReturnType<typeof bars> }>();
  const [billing, setBilling] = useState<{ origin: string; api: boolean }>();
  useEffect(() => {
    if (!online || !origin) { setSnapshot(undefined); setBilling(undefined); return; }
    let revision = 0;
    let accountRevision = 0;
    const readBilling = async () => {
      const at = ++accountRevision;
      try {
        const status = await channel.rpc<{ authMethod?: string }>('getAuthStatus', { includeToken: false, refreshToken: false });
        if (at === accountRevision) setBilling({ origin, api: status.authMethod?.toLowerCase() === 'apikey' });
      } catch { if (at === accountRevision) setBilling(undefined); }
    };
    const read = async () => {
      const at = ++revision;
      try {
        const result = await channel.rpc<{ rateLimits?: RateLimits }>('account/rateLimits/read', {});
        if (at === revision) setSnapshot({ origin, bars: bars(result.rateLimits) });
      } catch {
        if (at === revision) setSnapshot(undefined);
      }
    };
    const unsubscribe = channel.subscribe(frame => {
      if (frame.type !== 'event') return;
      if (frame.method === 'account/updated') { setSnapshot(undefined); setBilling(undefined); void readBilling(); void read(); }
      if (frame.method === 'account/rateLimits/updated') {
        const params = frame.params as { rateLimits?: RateLimits } | null;
        if (params?.rateLimits) { revision++; setSnapshot({ origin, bars: bars(params.rateLimits) }); }
        else void read();
      }
    });
    void readBilling();
    void read();
    const timer = window.setInterval(() => { if (!document.hidden) void read(); }, 60000);
    return () => { revision++; accountRevision++; window.clearInterval(timer); unsubscribe(); };
  }, [channel, origin, online]);
  const api = online && billing?.origin === origin && billing?.api;
  return { quota: online && snapshot?.origin === origin ? snapshot?.bars : undefined,
    note: api ? '按 API 计费' : '额度暂不可用' };
}
