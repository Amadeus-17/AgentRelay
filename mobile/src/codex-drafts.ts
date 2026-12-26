import { discardDraftImages, forgetAllDraftImages, isValidDraftImageList, maxAntigravityImages, maxImages, type DraftImage } from './codex-images';
import { conversationKey, type ProviderId } from './conversation-ref';
import { writeCriticalStorage } from './mobile-storage';
import { readingPositions } from './reading-positions';
import { CodexEchoes } from './codex-echo';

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
  scope?: string;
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
const keyOf = (origin: string, threadId: string, provider: ProviderId = 'codex', scope?: string) =>
  conversationKey({ gateway: origin, provider, conversationId: threadId, scope });

function valid(value: unknown, now: number): value is SavedDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as Partial<SavedDraft>;
  return typeof draft.origin === 'string' && !!draft.origin && draft.origin.length <= 1024
    && (draft.provider === undefined || draft.provider === 'codex' || draft.provider === 'antigravity' || draft.provider === 'claude')
    && (draft.scope === undefined || typeof draft.scope === 'string' && !!draft.scope)
    && typeof draft.threadId === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(draft.threadId)
    && typeof draft.text === 'string' && draft.text.length <= maxText
    && (draft.images === undefined || isValidDraftImageList(draft.images, draft.provider === 'antigravity' ? maxAntigravityImages : maxImages))
    && typeof draft.uncertain === 'boolean' && typeof draft.dispatched === 'boolean'
    && typeof draft.updatedAt === 'number' && draft.updatedAt >= now - maxAgeMs && draft.updatedAt <= now + maxAgeMs;
}

interface LiveDraft {
  state: Draft;
  listeners: Set<() => void>;
  origin: string;
  active?: { dispatched: boolean; hidden?: Draft };
  echoes?: CodexEchoes;
}

export function createCodexDrafts(storage?: DraftStorage, now = Date.now) {
  const saved = new Map<string, SavedDraft>();
  const live = new Map<string, LiveDraft>();
  try {
    const raw = storage?.getItem(storageKey);
    if (raw && raw.length <= maxStorage) {
      const items: unknown = JSON.parse(raw);
      if (Array.isArray(items)) {
        for (const item of items.slice(0, maxDrafts)) {
          if (valid(item, now())) saved.set(keyOf(item.origin, item.threadId, item.provider, item.scope), item);
        }
      }
    }
  } catch { /* A damaged or unavailable store leaves drafts in memory. */ }

  function flush(requirePersistence = false) {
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
    for (const item of kept) saved.set(keyOf(item.origin, item.threadId, item.provider, item.scope), item);
    try {
      if (kept.length) storage.setItem(storageKey, data);
      else storage.removeItem(storageKey);
    } catch (error) { if (requirePersistence) throw error; /* Keep the active draft in memory. */ }
  }

  flush();
  return {
    open(origin: string | undefined, threadId: string, provider: ProviderId = 'codex', scope?: string) {
      const host = origin ?? '';
      const key = keyOf(host, threadId, provider, scope);
      const restored = saved.get(key);
      const entry: LiveDraft = live.get(key) ?? {
        state: restored && valid(restored, now()) ? {
          text: restored.text, ...(restored.images?.length ? {images: restored.images} : {}),
          uncertain: restored.uncertain || restored.dispatched, working: false,
        } : empty,
        listeners: new Set<() => void>(), origin: host,
      };
      live.set(key, entry);
      const get = () => entry.state;
      const update = (next: Draft, requirePersistence = false) => {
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
              saved.set(key, { origin: host, provider, scope, threadId, text, images: next.images, uncertain: next.uncertain, dispatched, updatedAt: now() });
              flush(requirePersistence);
            }
          } else if (saved.delete(key)) flush(requirePersistence);
        }
        if (next !== old) entry.listeners.forEach(listener => listener());
      };
      const imageLimit = provider === 'antigravity' ? maxAntigravityImages : maxImages;
      return {
        get,
        get echoes() { return entry.echoes ??= new CodexEchoes(); },
        // Keep the submitted text durable until a receipt arrives. An edit, even
        // identical text for the next message, creates an independent snapshot.
        displayingNewDraft: () => entry.active?.hidden === get(),
        subscribe(listener: () => void) {
          entry.listeners.add(listener);
          return () => { entry.listeners.delete(listener); };
        },
        edit(text: string) {
          if (get().text !== text || entry.active?.hidden === get()) update({ ...get(), text });
        },
        restoreOutbox(text: string, images: DraftImage[]) {
          const current = get();
          if (current.text || current.images?.length || current.working || current.uncertain) {
            throw new Error('草稿已有内容，请先保存或处理当前草稿，再恢复这条待发送消息。原消息仍保留。');
          }
          if (text.length > maxText || images.length > imageLimit) throw new Error('内容超过草稿限制，原消息仍保留。');
          update({ ...current, text, ...(images.length ? { images } : {}) }, true);
        },
        moveToOutbox(text: string, images: readonly DraftImage[]) {
          const current = get();
          const moved = new Set(images.map(image => image.id));
          const remaining = current.images?.filter(image => !moved.has(image.id));
          const next: Draft = { ...current, text: current.text.trim() === text.trim() ? '' : current.text };
          if (remaining?.length) next.images = remaining;
          else delete next.images;
          update(next);
        },
        clearSent(text: string, images?: readonly DraftImage[]) {
          const current = get();
          const nextText = current.text.trim() === text.trim() ? '' : current.text;
          const sentIds = images?.length ? new Set(images.map(image => image.id)) : undefined;
          const remaining = sentIds && current.images ? current.images.filter(image => !sentIds.has(image.id)) : current.images;
          const nextImages = remaining?.length ? remaining : undefined;
          if (nextText !== current.text || nextImages !== current.images) {
            const next: Draft = { ...current, text: nextText };
            if (nextImages) next.images = nextImages;
            else delete next.images;
            update(next);
          }
          if (images?.length) void discardDraftImages(images, { gateway: host, provider, conversationId: threadId }).catch(() => {});
        },
        addImages(images: DraftImage[]) {
          const current = get();
          const combined = [...(current.images ?? []), ...images];
          if (live.get(key) !== entry || current.working || current.uncertain || combined.length > imageLimit) return false;
          update({ ...current, images: combined });
          return true;
        },
        removeImage(id: string) {
          const current = get();
          if (current.working || current.uncertain || !current.images) return;
          const removed = current.images.filter(item => item.id === id);
          if (removed.length) {
            update({ ...current, images: current.images.filter(item => item.id !== id) });
            void discardDraftImages(removed, { gateway: host, provider, conversationId: threadId }).catch(() => {});
          }
        },
        acknowledge() { if (get().uncertain) update({ ...get(), uncertain: false }); },
        begin(text?: string, hideSubmission = false) {
          if (live.get(key) !== entry || entry.active) return;
          const submitted = { ...get(), text: text ?? get().text, working: true };
          const action = { dispatched: false, hidden: hideSubmission ? submitted : undefined };
          entry.active = action;
          update(submitted);
          const active = () => entry.active === action && live.get(key) === entry;
          return {
            dispatched() { if (active()) { action.dispatched = true; update(get(), true); } },
            confirmed() {
              if (!active()) return;
              action.dispatched = false;
              const current = get();
              if (text === undefined) { update(current); return; }
              const next = { ...current, text: current === submitted ? '' : current.text };
              if (submitted.images?.length) {
                delete next.images;
                void discardDraftImages(submitted.images, { gateway: host, provider, conversationId: threadId }).catch(() => {});
              }
              update(next);
            },
            uncertain() {
              if (!active()) return;
              action.dispatched = false;
              update({ ...get(), text: get().text || submitted.text, uncertain: true });
            },
            finish() {
              if (!active()) return;
              entry.active = undefined;
              update({ ...get(), working: false });
            },
          };
        },
      };
    },
    clearAll() {
      saved.clear();
      for (const entry of live.values()) {
        entry.echoes?.reset();
        entry.state = empty;
        entry.listeners.forEach(listener => listener());
      }
      live.clear();
      flush();
    },
    clearOrigin(origin: string) {
      for (const [key, item] of saved) if (item.origin === origin) saved.delete(key);
      for (const [key, entry] of live) {
        if (entry.origin !== origin) continue;
        live.delete(key);
        entry.echoes?.reset();
        entry.state = empty;
        entry.listeners.forEach(listener => listener());
      }
      flush();
    },
  };
}

function webViewStorage() {
  try {
    if (typeof window === 'undefined') return;
    const storage = window.localStorage;
    return { getItem: (key: string) => storage.getItem(key), removeItem: (key: string) => storage.removeItem(key),
      setItem: (key: string, value: string) => writeCriticalStorage(key, value, storage) };
  } catch { return undefined; }
}

const drafts = createCodexDrafts(webViewStorage());
export const openCodexDraft = drafts.open;
export function clearCodexDrafts(origin?: string) {
  drafts.clearAll();
  readingPositions.clearAll();
  void forgetAllDraftImages().catch(() => {});
}
