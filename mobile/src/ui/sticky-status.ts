import { writeWorkbenchCache } from '../mobile-storage';
// Status smoothing for the workbench: coming up is shown at once, going down only after a grace period.
// Short drops (app resume, gateway restart, a slow status check) therefore never flash "未连接".
import { useEffect, useRef, useState } from 'react';
import type { LinkDisplay, LinkPhase } from './types';

/** Keep showing "connected" this long after a drop. */
export const HOLD_MS = 3_000;
/** After this, a drop is real and the live state is shown. */
export const GIVE_UP_MS = 15_000;

/** Re-render once each threshold (measured from `since`) is crossed. */
function useThresholdTicks(since: number | null, thresholds: number[]) {
  const [, setTick] = useState(0);
  const key = thresholds.join(',');
  useEffect(() => {
    if (since === null) return;
    const elapsed = Date.now() - since;
    const timers = key.split(',').map(Number).filter(limit => limit > elapsed)
      .map(limit => window.setTimeout(() => setTick(tick => tick + 1), limit - elapsed + 20));
    return () => timers.forEach(timer => window.clearTimeout(timer));
  }, [since, key]);
}

export function linkDisplayAt(live: LinkPhase, wasUp: boolean, downFor: number, sinceStart: number): LinkDisplay {
  const down = live === 'connecting' || live === 'offline';
  if (!down) return live;
  if (!wasUp) return live === 'offline' && sinceStart < GIVE_UP_MS ? 'connecting' : live;
  if (downFor < HOLD_MS) return 'connected';
  if (downFor < GIVE_UP_MS) return 'reconnecting';
  return live;
}

/** Smoothed link state: up immediately, down after HOLD_MS ("重新连接中") and GIVE_UP_MS ("已断开"). */
export function useLinkDisplay(live: LinkPhase): LinkDisplay {
  const [mountedAt] = useState(() => Date.now());
  const wasUp = useRef(false);
  const [downAt, setDownAt] = useState<number | null>(null);
  const down = live === 'connecting' || live === 'offline';
  if (live === 'connected') wasUp.current = true;
  if (live === 'unpaired' || live === 'restoring') wasUp.current = false;
  useEffect(() => {
    if (down) setDownAt(at => at ?? Date.now());
    else setDownAt(null);
  }, [down]);
  useThresholdTicks(downAt ?? (wasUp.current ? null : mountedAt), [HOLD_MS, GIVE_UP_MS]);
  // The first render after a drop runs before the effect records it: treat that as "just dropped".
  const downFor = down && downAt !== null ? Date.now() - downAt : 0;
  return linkDisplayAt(live, wasUp.current, downFor, Date.now() - mountedAt);
}

let cacheEpoch = 0;
if (typeof window !== 'undefined') window.addEventListener('agentrelay-forget', () => { cacheEpoch++; });

function readCache<T>(key: string | undefined): T | undefined {
  if (!key) return;
  try {
    const raw = localStorage.getItem(key);
    return raw && raw.length <= 256_000 ? JSON.parse(raw) as T : undefined;
  } catch { return; }
}

/**
 * Last good value of `live`, so the workbench keeps its cards and lists while reconnecting.
 * While the link is really up, an empty value is accepted after GIVE_UP_MS (it may be real).
 * With a `cacheKey` the last good value also survives an app restart.
 */
export function useSticky<T>(live: T, hasValue: (value: T) => boolean, linkUp: boolean, cacheKey?: string, maxBytes = 128_000): T {
  const good = hasValue(live);
  // Refs, not state: live values are often fresh arrays on every render.
  const last = useRef<{ key?: string; value: T | undefined } | undefined>(undefined);
  if (last.current === undefined || last.current.key !== cacheKey) {
    // First render, or another paired computer: never show the previous computer's data.
    last.current = { key: cacheKey, value: readCache<T>(cacheKey) };
  }
  if (good) last.current = { key: cacheKey, value: live };
  const [emptySince, setEmptySince] = useState<number | null>(null);
  useEffect(() => {
    if (good || !linkUp) setEmptySince(null);
    else setEmptySince(at => at ?? Date.now());
  }, [good, linkUp]);
  // Persist the last good value at most every few seconds, and when the app goes to the background.
  const saved = useRef<string | undefined>(undefined);
  const saveNow = useRef<() => void>(() => {});
  // Save the first good value right away, so even a quick open-and-close leaves a cache for next launch.
  useEffect(() => {
    if (!good) return;
    const timer = window.setTimeout(() => saveNow.current(), 1500);
    return () => window.clearTimeout(timer);
  }, [good, cacheKey, live]);
  useEffect(() => {
    if (!cacheKey) return;
    const epoch = cacheEpoch;
    saved.current = undefined;
    const save = saveNow.current = () => {
      if (epoch !== cacheEpoch) return;
      const value = last.current?.key === cacheKey ? last.current.value : undefined;
      if (value === undefined) return;
      try {
        const json = JSON.stringify(value);
        if (json === saved.current) return;
        // Too large to be worth keeping: drop any older copy instead of filling the WebView's storage.
        if (json.length > maxBytes) localStorage.removeItem(cacheKey);
        else writeWorkbenchCache(cacheKey, json);
        saved.current = json;
      } catch { /* Storage can be full or unavailable. */ }
    };
    const hide = () => { if (document.hidden) save(); };
    document.addEventListener('visibilitychange', hide);
    return () => { save(); document.removeEventListener('visibilitychange', hide); };
  }, [cacheKey, maxBytes]);
  useThresholdTicks(emptySince, [GIVE_UP_MS]);
  const kept = last.current?.value;
  if (good || kept === undefined || !hasValue(kept)) return live;
  if (linkUp && emptySince !== null && Date.now() - emptySince >= GIVE_UP_MS) return live;
  return kept;
}
