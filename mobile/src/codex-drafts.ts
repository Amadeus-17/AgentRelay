import { migrateDraftImages, discardDraftImages, forgetDraftImages, imageLimit, maxImages, type DraftImage } from './codex-images';
import { CodexEchoes } from './codex-echo';
import { conversationKey, type ProviderId } from './conversation-ref';
import { readingPositions } from './reading-positions';

interface Draft {
  text: string;
  images?: DraftImage[];
  uncertain: boolean;
  working: boolean;
}

interface SavedDraft {
  images?: DraftImage[];
  origin: string;
  /** Records saved by older versions without this field belong to Codex. */
  provider?: ProviderId;
  threadId: string;
  text: string;
  uncertain: boolean;
  dispatched: boolean;
  updatedAt: number;
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const storageKey = 'deskduo:codex-drafts:v1';
const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
const maxDrafts = 30;
const maxText = 32_000;
const maxStorage = 1_500_000;
const empty: Draft = { text: '', uncertain: false, working: false };
const keyOf = (origin: string, threadId: string, provider: ProviderId = 'codex') =>
  conversationKey({ gateway: origin, provider, conversationId: threadId });

function valid(value: unknown, now: number): value is SavedDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as Partial<SavedDraft>;
  return typeof draft.origin === 'string' && !!draft.origin && draft.origin.length <= 1024
    && (draft.provider === undefined || draft.provider === 'codex' || draft.provider === 'antigravity' || draft.provider === 'claude' || draft.provider === 'chatgpt')
    && typeof draft.threadId === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(draft.threadId)
    && typeof draft.text === 'string' && draft.text.length <= maxText
    && (draft.images === undefined || Array.isArray(draft.images) && draft.images.length <= maxImages
      && draft.images.every(image => image && typeof image.id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(image.id)
        && typeof image.name === 'string' && image.name.length <= 180 && Number.isSafeInteger(image.size) && image.size > 0))
    && typeof draft.uncertain === 'boolean' && typeof draft.dispatched === 'boolean'
    && typeof draft.updatedAt === 'number' && draft.updatedAt >= now - maxAgeMs && draft.updatedAt <= now + maxAgeMs;
}

interface LiveDraft {
  state: Draft;
  editRevision: number;
  echoes: CodexEchoes;
  listeners: Set<() => void>;
  origin: string;
  active?: { dispatched: boolean };
}

export function createCodexDrafts(storage?: DraftStorage, now = Date.now, debounceMs = 0) {
  const saved = new Map<string, SavedDraft>();
  const live = new Map<string, LiveDraft>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = storage?.getItem(storageKey);
    if (raw && raw.length <= maxStorage) {
      const items: unknown = JSON.parse(raw);
      if (Array.isArray(items)) {
        for (const item of items.slice(0, maxDrafts)) {
          if (valid(item, now())) saved.set(keyOf(item.origin, item.threadId, item.provider), item);
        }
      }
    }
  } catch { /* A damaged or unavailable store leaves drafts in memory. */ }

  function flush() {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (!storage) return;
    const kept = [...saved.values()].filter(item => valid(item, now()))
      .sort((a, b) => Number(b.dispatched || b.uncertain) - Number(a.dispatched || a.uncertain) || b.updatedAt - a.updatedAt)
      .slice(0, maxDrafts);
    let data = JSON.stringify(kept);
    while (data.length > maxStorage) {
      kept.pop();
      data = JSON.stringify(kept);
    }
    saved.clear();
    for (const item of kept) saved.set(keyOf(item.origin, item.threadId, item.provider), item);
    try {
      if (kept.length) storage.setItem(storageKey, data);
      else storage.removeItem(storageKey);
    } catch { /* The active draft is still available for the lifetime of the WebView. */ }
  }

  function scheduleFlush(immediate: boolean) {
    if (!storage) return;
    if (immediate || debounceMs <= 0) {
      flush();
      return;
    }
    if (flushTimer !== undefined) clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, debounceMs);
  }

  if (debounceMs > 0 && typeof window !== 'undefined') {
    const flushNow = () => { if (flushTimer !== undefined) flush(); };
    window.addEventListener('pagehide', flushNow);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flushNow(); });
  }

  flush();
  return {
    open(origin: string | undefined, threadId: string, provider: ProviderId = 'codex') {
      const host = origin ?? '';
      const key = keyOf(host, threadId, provider);
      const restored = saved.get(key);
      const entry: LiveDraft = live.get(key) ?? {
        state: restored && valid(restored, now()) ? {
          text: restored.text, ...(restored.images?.length ? {images: restored.images} : {}),
          uncertain: restored.uncertain || restored.dispatched, working: false,
        } : empty,
        editRevision: 0,
        echoes: new CodexEchoes(),
        listeners: new Set<() => void>(), origin: host,
      };
      live.set(key, entry);
      const get = () => entry.state;
      const update = (next: Draft, immediate = true) => {
        if (live.get(key) !== entry) return;
        const old = entry.state;
        entry.state = next;
        if (storage && host) {
          const dispatched = entry.active?.dispatched === true;
          const previous = saved.get(key);
          if (next.text || next.images?.length || next.uncertain || dispatched) {
            const text = next.text.slice(0, maxText);
            if (previous?.text !== text || previous.uncertain !== next.uncertain || previous.dispatched !== dispatched
              || previous.images !== next.images) {
              saved.set(key, { origin: host, provider, threadId, text, images: next.images, uncertain: next.uncertain, dispatched, updatedAt: now() });
              scheduleFlush(immediate);
            }
          } else if (saved.delete(key)) scheduleFlush(true);
        }
        if (next !== old) entry.listeners.forEach(listener => listener());
      };
      // Delayed receipts may arrive after the next draft has been started.
      const confirmImages = (ids?: string[]) => {
        const current = get();
        if (!Array.isArray(ids) || !current.images) return;
        const removed = current.images.filter(image => ids.includes(image.id));
        if (!removed.length) return;
        update({ ...current, images: current.images.filter(image => !ids.includes(image.id)) });
        void discardDraftImages(removed, { gateway: host, provider, conversationId: threadId }).catch(() => {});
      };
      return {
        get,
        echoes: entry.echoes,
        revision() { return entry.editRevision; },
        subscribe(listener: () => void) {
          entry.listeners.add(listener);
          return () => { entry.listeners.delete(listener); };
        },
        edit(text: string) {
          const current = get();
          if (current.text !== text) {
            entry.editRevision++;
            update({ ...current, text }, false);
          }
        },
        addImages(images: DraftImage[]) {
          const current = get();
          const combined = [...(current.images ?? []), ...images];
          if (live.get(key) !== entry || current.working || current.uncertain || combined.length > imageLimit(provider)) return false;
          update({ ...current, images: combined });
          return true;
        },
        confirmImages,
        removeImage(id: string) {
          if (!get().working && !get().uncertain) confirmImages([id]);
        },
        acknowledge() { if (get().uncertain) update({ ...get(), uncertain: false }); },
        begin(text?: string) {
          if (live.get(key) !== entry || entry.active) return;
          const action = { dispatched: false };
          entry.active = action;
          const prior = get();
          const startRevision = entry.editRevision;
          const submittedText = text ?? prior.text;
          const displayText = text === undefined ? prior.text : (prior.text || text);
          const submitted = { ...prior, text: displayText, working: true };
          update(submitted, true);
          const active = () => entry.active === action && live.get(key) === entry;
          return {
            dispatched() { if (active()) { action.dispatched = true; update(get(), true); } },
            confirmed() {
              if (!active()) return;
              action.dispatched = false;
              const current = get();
              if (text === undefined) { update(current, true); return; }
              // Clear strictly by monotonic editRevision so editing A -> B -> A never wipes the user's newer draft.
              const unchanged = entry.editRevision === startRevision;
              if (unchanged && current.text) entry.editRevision++;
              const next = {
                ...current,
                text: unchanged ? '' : current.text,
                uncertain: false,
              };
              if (submitted.images?.length) {
                delete next.images;
                void discardDraftImages(submitted.images, { gateway: host, provider, conversationId: threadId }).catch(() => {});
              }
              update(next, true);
            },
            uncertain() {
              if (!active()) return;
              action.dispatched = false;
              update({ ...get(), text: get().text || submittedText, uncertain: true }, true);
            },
            finish() {
              if (!active()) return;
              entry.active = undefined;
              update({ ...get(), working: false }, true);
            },
          };
        },
      };
    },
    async migrateOrigin(previous: string, origin: string) {
      if (previous === origin) return;
      const move = [...saved.values()].filter(item => item.origin === previous &&
        !saved.has(keyOf(origin, item.threadId, item.provider)));
      if (move.some(item => item.images?.length)) {
        await migrateDraftImages(previous, origin,
          new Set(move.map(item => JSON.stringify([item.provider ?? 'codex', item.threadId]))));
      }
      for (const item of move) {
        saved.delete(keyOf(previous, item.threadId, item.provider));
        saved.set(keyOf(origin, item.threadId, item.provider), { ...item, origin });
      }
      if (move.length) flush();
    },
    clearOrigin(origin: string) {
      for (const [key, item] of saved) if (item.origin === origin) saved.delete(key);
      for (const [key, entry] of live) {
        if (entry.origin !== origin) continue;
        live.delete(key);
        entry.state = empty;
        entry.echoes.reset();
        entry.listeners.forEach(listener => listener());
      }
      flush();
    },
  };
}

function webViewStorage() {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}

const drafts = createCodexDrafts(webViewStorage(), Date.now, typeof window === 'undefined' ? 0 : 250);
export const openCodexDraft = drafts.open;
export const migrateDraftOrigin = drafts.migrateOrigin;
export function clearCodexDrafts(origin: string) {
  drafts.clearOrigin(origin);
  readingPositions.clearGateway(origin);
  void forgetDraftImages(origin).catch(() => {});
}
