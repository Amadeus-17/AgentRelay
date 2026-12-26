/** Provider cursors remain opaque. Only the current response has a byte budget. */
export interface HistoryPage<T> {
  items: T[];
  nextCursor: string | null;
}

export const MiB = 1024 * 1024;
export const mobilePageBytes = 4 * MiB;
export function historyLimit(limit?: number): number {
  return Number.isInteger(limit) ? Math.max(1, Math.min(100, limit!)) : 40;
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Keep a group (e.g. a question and its settings note) on the same side of a cursor. */
export class PageBudget {
  private bytes = 2;
  private count = 0;
  constructor(readonly limit: number, readonly maxBytes = MiB) {}
  add(items: readonly unknown[]) {
    const bytes = items.reduce<number>((sum, entry) => sum + jsonBytes(entry) + 1, 0);
    if (this.count && (this.count + items.length > this.limit || this.bytes + bytes > this.maxBytes)) return false;
    this.count += items.length;
    this.bytes += bytes;
    return true;
  }
}

/** Native page boundaries belong to the provider. Refetch a smaller page, never slice its cursor away. */
export async function fitHistoryPage<T extends HistoryPage<unknown>>(
  read: (size: number) => Promise<T>, limit: number, encode: (page: T) => string, single: (page: T) => string,
) {
  let size = limit;
  for (;;) {
    const source = await read(size);
    const json = encode(source);
    const bytes = Buffer.byteLength(json);
    if (bytes <= mobilePageBytes) return { source, json };
    if (size === 1) return { source, json: single(source) };
    size = Math.max(1, Math.floor(Math.min(size / 2, source.items.length * mobilePageBytes / bytes)));
  }
}

/** A cache budget bounds retained work, never the amount of history that can be paged. */
export class HistoryCache<K, V> {
  private entries = new Map<K, { value: V; bytes: number }>();
  private used = 0;
  constructor(private budget: number, private capacity: number) {}
  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }
  set(key: K, value: V, bytes: number) {
    this.drop(key);
    if (bytes > this.budget) return;
    while (this.entries.size && (this.used + bytes > this.budget || this.entries.size >= this.capacity)) {
      this.drop(this.entries.keys().next().value!);
    }
    this.entries.set(key, { value, bytes });
    this.used += bytes;
  }
  private drop(key: K) {
    this.used -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
  }
}
