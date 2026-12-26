// Optional status data must not hold a request open when a filesystem stalls.
export async function readBefore<T>(read: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms); });
  try { return await Promise.race([read, deadline]); }
  catch { return fallback; }
  finally { clearTimeout(timer); }
}

export function cachedReader<T>(ttlMs: number, timeoutMs: number) {
  type Entry = { expires: number; pending: Promise<T>; last: T };
  const entries = new Map<string, Entry>();
  return (key: string, load: () => Promise<T | null>, fallback: T): Promise<T> => {
    const previous = entries.get(key);
    if (previous && Date.now() < previous.expires) return previous.pending;
    const last = previous?.last ?? fallback;
    const entry: Entry = {
      expires: Date.now() + ttlMs, last,
      pending: readBefore(load(), timeoutMs, null).then(value => {
        entry.last = value ?? last;
        return entry.last;
      }),
    };
    entries.set(key, entry);
    if (entries.size > 16) entries.delete(entries.keys().next().value!);
    return entry.pending;
  };
}
