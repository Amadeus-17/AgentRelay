/** Keep both page boundaries reachable when the latest page skips over records added while offline. */
export class HistoryPagination {
  private started = false;
  private frontier = new Set<string>();
  private earlier: string | null = null;
  private seen = new Set<string>();
  private gap?: { anchor: string; target: Set<string>; cursor: string; seen: Set<string> };

  get cursor() { return this.gap?.cursor ?? this.earlier; }
  get anchor() { return this.gap?.anchor; }

  accepts(before: string) {
    return before === this.cursor && !(this.gap?.seen ?? this.seen).has(before);
  }

  reset() {
    this.started = false;
    this.earlier = null;
    this.gap = undefined;
    this.frontier.clear();
    this.seen.clear();
  }

  accept(keys: string[], before: string | undefined, next: string | null, initial = !this.started) {
    this.started = true;
    if (!before) {
      if (initial || !this.frontier.size || !next) {
        this.earlier = next;
        this.gap = undefined;
        this.seen.clear();
      } else if (keys.length && !keys.some(key => this.frontier.has(key))) {
        this.gap = { anchor: keys[0]!, target: this.gap?.target ?? this.frontier, cursor: next, seen: new Set() };
      }
      if (!this.gap && !this.seen.size) this.earlier = next;
      if (keys.length) this.frontier = new Set(keys);
      return;
    }
    if (this.gap) {
      this.gap.seen.add(before);
      const joined = keys.some(key => this.gap!.target.has(key));
      if (!next || this.gap.seen.has(next) || joined) {
        if (!next) this.earlier = null;
        this.gap = undefined;
      } else {
        this.gap.anchor = keys[0] ?? this.gap.anchor;
        this.gap.cursor = next;
      }
      return;
    }
    this.seen.add(before);
    this.earlier = next && !this.seen.has(next) ? next : null;
  }
}

/** Keep live copies on overlap. After a reconnect the missing page belongs
 * immediately before its newer neighbor, not at the start of the conversation. */
export function insertHistoryPage<T extends { key: string }>(previous: T[], incoming: T[], anchor?: string) {
  const old = new Set(previous.map(item => item.key));
  const unique = new Map(incoming.filter(item => !old.has(item.key)).map(item => [item.key, item]));
  if (!unique.size) return previous;
  const at = anchor === undefined ? 0 : Math.max(0, previous.findIndex(item => item.key === anchor));
  return [...previous.slice(0, at), ...unique.values(), ...previous.slice(at)];
}
