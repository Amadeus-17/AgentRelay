import { useEffect, useRef, useState } from 'react';
import type { CodexChannel } from './codex-channel';

export type GatewayRestartPhase = 'announced' | 'reconnecting';

interface RestartNotice {
  origin: string;
  deadline: number;
  epoch?: string;
  disconnected: boolean;
}

// The gateway's announcement is visible for at most 20 seconds. Allow extra time
// for the Android reconnect interval, then let the regular connection state show.
const noticeDurationMs = 30_000;

export function useGatewayRestart(channel: CodexChannel, origin: string | undefined, connected: boolean): GatewayRestartPhase | undefined {
  const [notice, setNotice] = useState<RestartNotice>();
  const online = useRef(connected);
  online.current = connected;

  useEffect(() => {
    if (!origin) return;
    let lastNotice: { epoch: string; sequence: number } | undefined;
    return channel.subscribe(frame => {
      if (frame.type === 'bridge.status' && frame.status === 'restarting') {
        const { epoch, sequence } = frame;
        if (epoch && typeof sequence === 'number') {
          // A reconnect can replay the same announcement even after it was dismissed.
          if (lastNotice?.epoch === epoch && sequence <= lastNotice.sequence) return;
          lastNotice = { epoch, sequence };
        }
        setNotice({ origin, deadline: Date.now() + noticeDurationMs, epoch, disconnected: !online.current });
      } else if (frame.type === 'sync.ready' && online.current) {
        setNotice(current => current?.origin === origin &&
          (current.disconnected || (current.epoch && current.epoch !== frame.epoch)) ? undefined : current);
      }
    });
  }, [channel, origin]);

  useEffect(() => {
    setNotice(current => {
      if (current?.origin !== origin) return undefined;
      if (current && !connected && !current.disconnected) return { ...current, disconnected: true };
      return current;
    });
  }, [connected, origin]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => {
      setNotice(current => current === notice ? undefined : current);
    }, Math.max(0, notice.deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [notice]);

  if (!notice || notice.origin !== origin) return;
  return notice.disconnected || !connected ? 'reconnecting' : 'announced';
}
