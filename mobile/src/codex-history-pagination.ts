/** Keep both page boundaries reachable when the latest page skips over records added while offline. */
export class CodexHistoryPagination {
  private frontier = new Set<string>();
  private earlier: string | null = null;
  private seen = new Set<string>();
  private gap?: { anchor: string; target: Set<string>; cursor: string; seen: Set<string> };

  get cursor() { return this.gap?.cursor ?? this.earlier; }
  get anchor() { return this.gap?.anchor; }

  accepts(before: string) {
    return !(this.gap?.seen ?? this.seen).has(before);
  }

  accept(keys: string[], before: string | undefined, next: string | null, initial: boolean) {
    if (!before) {
      if (initial) this.earlier = next;
      else if (next && keys.length && this.frontier.size && !keys.some(key => this.frontier.has(key))) {
        this.gap = { anchor: keys[0]!, target: this.gap?.target ?? this.frontier, cursor: next, seen: new Set() };
      }
      if (keys.length) this.frontier = new Set(keys);
      return;
    }
    if (this.gap) {
      this.gap.seen.add(before);
      if (!next || this.gap.seen.has(next) || keys.some(key => this.gap!.target.has(key))) {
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
