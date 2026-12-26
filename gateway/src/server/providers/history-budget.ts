type Entry = { kind: string; text: string; detailText?: string };
const suffix = '…（已截断）';
export function toolDetail(input: unknown) {
  const value = JSON.stringify(input, null, 2);
  return value.length > 16000 ? value.slice(0, 16000 - suffix.length) + suffix : value;
}

export function fitHistory(items: Entry[], budget: number) {
  const size = () => Buffer.byteLength(JSON.stringify(items));
  if (size() <= budget) return size();
  for (const item of items) delete item.detailText;
  if (size() <= budget) return size();
  // Preserve ordering and keep the last answer even on pathological native steps.
  let bytes = size();
  for (const kind of ['activity', 'systemNote', 'thinking', 'user', 'assistant']) {
    for (const item of [...items]) {
      if (bytes <= budget) return bytes;
      if (item.kind !== kind) continue;
      const original = Buffer.byteLength(JSON.stringify(item));
      if (kind === 'activity' || kind === 'systemNote') {
        items.splice(items.indexOf(item), 1);
        bytes -= original + 1;
      } else {
        const available = Math.max(0, budget - bytes + Buffer.byteLength(JSON.stringify(item.text)) - 32);
        let lo = 0, hi = item.text.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (Buffer.byteLength(JSON.stringify(item.text.slice(0, mid))) <= available) lo = mid;
          else hi = mid - 1;
        }
        item.text = item.text.slice(0, lo) + suffix;
        bytes += Buffer.byteLength(JSON.stringify(item)) - original;
      }
    }
  }
  return size();
}
