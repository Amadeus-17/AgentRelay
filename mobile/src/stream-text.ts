/** Linear suffix/prefix overlap, including repeated prefixes in long command output. */
export function mergeStreamText(base: string, delta: string): string {
  if (base.startsWith(delta)) return base;
  if (delta.startsWith(base)) return delta;
  const size = Math.min(base.length, delta.length);
  if (!size) return base + delta;
  const prefix = new Uint32Array(size);
  for (let i = 1, matched = 0; i < size; i++) {
    while (matched && delta[i] !== delta[matched]) matched = prefix[matched - 1];
    if (delta[i] === delta[matched]) matched++;
    prefix[i] = matched;
  }
  let matched = 0;
  for (let i = base.length - size; i < base.length; i++) {
    while (matched && (matched === size || base[i] !== delta[matched])) matched = prefix[matched - 1];
    if (base[i] === delta[matched]) matched++;
  }
  return base + delta.slice(matched);
}

/** Normal ordered deltas append without sorting all earlier chunks again. */
export class OrderedTextStream {
  private chunks = new Map<number, string>();
  private last = -Infinity;
  private joined = '';
  private dirty = false;
  get size() { return this.chunks.size; }
  set(sequence: number, text: string) {
    if (this.chunks.get(sequence) === text) return;
    this.chunks.set(sequence, text);
    if (!this.dirty && sequence > this.last) this.joined += text;
    else this.dirty = true;
    this.last = Math.max(this.last, sequence);
  }
  text() {
    if (this.dirty) {
      this.joined = [...this.chunks].sort(([a], [b]) => a - b).map(([, text]) => text).join('');
      this.dirty = false;
    }
    return this.joined;
  }
}
