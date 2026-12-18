export interface DurableEntry { id: string; attempted?: boolean; error?: string }
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

/** Persist the dispatch marker before network I/O; failed cleanup is never another send. */
export class DurableOutbox<T extends DurableEntry> {
  private items: T[];
  private completed = new Set<string>();
  private listeners = new Set<() => void>();
  constructor(private storage: StorageLike, private key: string, valid: (value: unknown) => value is T,
    private limit = 60, private chars = 600_000) {
    this.items = [];
    try {
      const raw = storage.getItem(key);
      const parsed: unknown = raw && raw.length <= chars ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) this.items = parsed.filter(valid).slice(0, limit);
    } catch { /* A read error must not initiate a network operation. */ }
  }
  get = () => this.items;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  publish = () => { for (const listener of this.listeners) listener(); };
  save(next: T[]) {
    const raw = JSON.stringify(next);
    if (next.length > this.limit || raw.length > this.chars) throw new Error('待发送列表已满，请先处理其中的项目。');
    this.storage.setItem(this.key, raw);
    this.items = next;
    this.publish();
  }
  revise(id: string, patch: Partial<T>) {
    const existing = this.items.find(entry => entry.id === id);
    if (!existing) throw new Error('待发送项目已变化。');
    const next = { ...existing, ...patch };
    this.save(this.items.map(entry => entry.id === id ? next : entry));
    return next;
  }
  fail(id: string, error: string) {
    try { this.revise(id, { error } as Partial<T>); }
    catch {
      this.items = this.items.map(entry => entry.id === id ? { ...entry, error } : entry);
      this.publish();
    }
  }
  finish(id: string) {
    this.completed.add(id);
    try { this.flushCompleted(); }
    catch { this.fail(id, '操作已提交，手机暂时无法保存结果；不会自动重发。'); }
  }
  flushCompleted() {
    if (!this.completed.size) return;
    this.save(this.items.filter(entry => !this.completed.has(entry.id)));
    this.completed.clear();
  }
  isCompleted(id: string) { return this.completed.has(id); }
  clearMemory() { this.items = []; this.completed.clear(); this.publish(); }
}

/** Only the head of each conversation may run, without blocking unrelated conversations. */
export function outboxHeads<T extends DurableEntry & { ref: { gateway: string; provider: string; conversationId: string } }>(
  items: T[], origin: string, active: Set<string>, due: Map<string, number>, now = Date.now(),
) {
  const seen = new Set<string>();
  return items.filter(item => {
    if (item.ref.gateway !== origin) return false;
    const lane = JSON.stringify([item.ref.provider, item.ref.conversationId]);
    if (seen.has(lane)) return false;
    seen.add(lane);
    return !item.error && !active.has(item.id) && (due.get(item.id) ?? 0) <= now;
  });
}
