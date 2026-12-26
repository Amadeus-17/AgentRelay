import { insertHistoryPage } from './history-pagination';
import type { ChatMessageModel } from './ui/types';

function sameImages(a: ChatMessageModel['images'], b: ChatMessageModel['images']): boolean {
  if (a === b) return true;
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index]!;
    return 'path' in item && 'path' in other ? item.path === other.path
      : 'url' in item && 'url' in other ? item.url === other.url : false;
  });
}

/**
 * Adapted from Multigravity's StreamDeltaReassembler (MIT, commit 5051343).
 * The refreshed page supplies the current window's order. Older loaded rows stay
 * ahead of it, with stable keys and object references for unchanged messages.
 */
export function reconcileAntigravityHistory(previous: ChatMessageModel[], page: ChatMessageModel[], older: boolean, anchor?: string): ChatMessageModel[] {
  if (older) return insertHistoryPage(previous, page, anchor);
  if (!page.length) return previous;
  const byId = new Map(previous.map(message => [message.key, message]));
  const windowIds = new Set<string>();
  for (const incoming of page) {
    windowIds.add(incoming.key);
    const current = byId.get(incoming.key);
    if (!current || current.text !== incoming.text || current.at !== incoming.at || current.kind !== incoming.kind
      || !sameImages(current.images, incoming.images)) {
      byId.set(incoming.key, incoming);
    }
  }
  const window = [...windowIds].map(id => byId.get(id)!);
  const otherPages = previous.filter(message => !windowIds.has(message.key));
  const next = [...otherPages, ...window];
  return next.length === previous.length && next.every((message, index) => message === previous[index]) ? previous : next;
}
