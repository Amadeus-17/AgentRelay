import type { ChatMessageModel } from './ui/types';

/**
 * Adapted from Multigravity's StreamDeltaReassembler (MIT, commit 5051343).
 * The refreshed page supplies the current window's order. Older loaded rows stay
 * ahead of it, with stable keys and object references for unchanged messages.
 */
export function reconcileAntigravityHistory(previous: ChatMessageModel[], page: ChatMessageModel[], older: boolean): ChatMessageModel[] {
  if (!page.length) return previous;
  const byId = new Map(previous.map(message => [message.key, message]));
  const windowIds = new Set<string>();
  for (const incoming of page) {
    windowIds.add(incoming.key);
    const current = byId.get(incoming.key);
    if (!current || current.text !== incoming.text || current.at !== incoming.at || current.kind !== incoming.kind) {
      byId.set(incoming.key, incoming);
    }
  }
  const window = [...windowIds].map(id => byId.get(id)!);
  const otherPages = previous.filter(message => !windowIds.has(message.key));
  const next = older ? [...window, ...otherPages] : [...otherPages, ...window];
  return next.length === previous.length && next.every((message, index) => message === previous[index]) ? previous : next;
}
