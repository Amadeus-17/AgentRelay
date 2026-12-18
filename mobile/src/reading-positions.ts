import { conversationKey, type ConversationRef } from './conversation-ref';

export interface ReadingPosition {
  rowKey: string;
  inset: number;
}

type ReadingStorage = Pick<Storage, 'getItem' | 'setItem'>;
const storageKey = 'deskduo:conversation-reading:v1';
const limit = 100;

function validRef(value: unknown): value is ConversationRef {
  const ref = value as Partial<ConversationRef> | undefined;
  return Boolean(ref && typeof ref.gateway === 'string' && ref.gateway.length <= 1024
    && (ref.provider === 'codex' || ref.provider === 'antigravity' || ref.provider === 'claude')
    && typeof ref.conversationId === 'string' && ref.conversationId.length > 0 && ref.conversationId.length <= 180);
}

function validPosition(value: unknown): value is ReadingPosition {
  const point = value as Partial<ReadingPosition> | undefined;
  return Boolean(point && typeof point.rowKey === 'string' && point.rowKey.length > 0
    && point.rowKey.length <= 1024 && typeof point.inset === 'number'
    && Number.isFinite(point.inset) && Math.abs(point.inset) < 5_000_000);
}

export function createReadingPositions(storage?: ReadingStorage) {
  const entries = new Map<string, { ref: ConversationRef; position: ReadingPosition }>();
  try {
    const raw = storage?.getItem(storageKey);
    const saved: unknown = raw && raw.length < 400_000 ? JSON.parse(raw) : [];
    if (Array.isArray(saved)) for (const item of saved.slice(-limit)) {
      if (validRef(item?.ref) && validPosition(item?.position)) entries.set(conversationKey(item.ref), item);
    }
  } catch { /* Reading positions remain available in this WebView. */ }

  const persist = () => {
    try { storage?.setItem(storageKey, JSON.stringify([...entries.values()])); }
    catch { /* Reading positions remain available in this WebView. */ }
  };
  return {
    get(ref: ConversationRef) { return entries.get(conversationKey(ref))?.position; },
    set(ref: ConversationRef, position: ReadingPosition | null) {
      const key = conversationKey(ref);
      if (!position) {
        if (entries.delete(key)) persist();
      } else if (validRef(ref) && validPosition(position)) {
        entries.delete(key);
        entries.set(key, { ref, position });
        while (entries.size > limit) entries.delete(entries.keys().next().value!);
        persist();
      }
    },
    clearAll() { entries.clear(); persist(); },
    clearGateway(gateway: string) {
      let changed = false;
      for (const [key, item] of entries) if (item.ref.gateway === gateway) changed = entries.delete(key) || changed;
      if (changed) persist();
    },
  };
}

function localReadingStorage() {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; }
  catch { return undefined; }
}

export const readingPositions = createReadingPositions(localReadingStorage());
