import { useEffect, useRef } from 'react';
import type { ConversationRef } from './conversation-ref';
import type { HistoryImageSource } from './history-media';
import type { ChatMessageModel } from './ui/types';

export const CHAT_CACHE_PREFIX = 'agentrelay.chat-cache.v1:';
export const CHAT_CACHE_INDEX_KEY = 'agentrelay.chat-cache.v1:index';
export const MAX_CACHED_MESSAGES = 25;
export const MAX_CACHED_ITEM_BYTES = 8 * 1024;
export const MAX_CACHED_ENTRY_BYTES = 48 * 1024;
export const MAX_CACHED_CONVERSATIONS = 16;

type StorageLike = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;

const encoder = new TextEncoder();
const validKinds = new Set<ChatMessageModel['kind']>(['user', 'assistant', 'activity', 'thinking', 'system']);
const DATA_URL_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[^,\s)"'`]+)*,[^\s)"'`]+/gi;

let cacheEpoch = 0;
const clearedAt = new Map<string, number>();

export function chatCacheEpoch(): number {
  return cacheEpoch;
}

export function chatCacheKey(ref: ConversationRef): string | undefined {
  if (!ref.gateway || !ref.provider || !ref.conversationId) return;
  return `${CHAT_CACHE_PREFIX}${ref.gateway}:${ref.provider}:${ref.conversationId}`;
}

function defaultStorage(): StorageLike | undefined {
  try { return typeof localStorage !== 'undefined' ? localStorage : undefined; }
  catch { return undefined; }
}

function utf8Bytes(value: string): number {
  return encoder.encode(value).length;
}

function stripDataUrls(value: string): string {
  return value.replace(DATA_URL_RE, match =>
    /;base64,/i.test(match) || /^data:image\//i.test(match) || match.length > 128 ? '' : match);
}

function sanitizeImages(images: HistoryImageSource[] | undefined): { kept: HistoryImageSource[]; stripped: boolean } {
  if (!Array.isArray(images) || !images.length) return { kept: [], stripped: false };
  const kept: HistoryImageSource[] = [];
  let stripped = false;
  for (const image of images) {
    if (!image || typeof image !== 'object') continue;
    if ('url' in image && typeof image.url === 'string') {
      if (/^\s*data:/i.test(image.url)) {
        stripped = true;
      }
      // Never cache remote or inline data URLs.
      continue;
    }
    if ('path' in image && typeof image.path === 'string' && image.path.trim()) {
      kept.push({ path: image.path });
    }
  }
  return { kept, stripped };
}

function sanitizeMessage(raw: unknown): ChatMessageModel | undefined {
  if (!raw || typeof raw !== 'object') return;
  const item = raw as Partial<ChatMessageModel>;
  if (typeof item.key !== 'string' || !item.key || typeof item.text !== 'string' || !item.kind || !validKinds.has(item.kind)) return;
  // Never persist transient optimistic/local echo bubbles into history cache.
  if (item.delivery || item.key.startsWith('optimistic:') || item.key.startsWith('codex-local/')) return;
  const { kept: images, stripped: hadStrippedImage } = sanitizeImages(item.images);
  let text = stripDataUrls(item.text);
  if (item.kind === 'user' && !text.trim() && !images.length && hadStrippedImage) text = '[图片]';
  const detailText = typeof item.detailText === 'string' ? stripDataUrls(item.detailText) : undefined;
  const commandPreview = typeof item.commandPreview === 'string' ? stripDataUrls(item.commandPreview) : undefined;
  const questionHistory = item.questionHistory && typeof item.questionHistory === 'object' &&
    typeof item.questionHistory.groupId === 'string' && Array.isArray(item.questionHistory.questions)
    ? {
      groupId: item.questionHistory.groupId,
      questions: item.questionHistory.questions
        .filter(q => q && typeof q.title === 'string')
        .map(q => ({
          title: stripDataUrls(q.title),
          options: Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === 'string').map(stripDataUrls) : null,
          ...(typeof q.answer === 'string' ? { answer: stripDataUrls(q.answer) } : {}),
          open: false,
        })),
    } : undefined;
  const sanitized: ChatMessageModel = {
    key: item.key,
    kind: item.kind,
    ...(item.progressOnly === true ? { progressOnly: true } : {}),
    text,
    ...(images.length ? { images } : {}),
    ...(questionHistory && questionHistory.questions.length ? { questionHistory } : {}),
    ...(typeof item.label === 'string' && item.label ? { label: item.label } : {}),
    ...(typeof item.at === 'number' && Number.isFinite(item.at) ? { at: item.at } : {}),
    ...(detailText ? { detailText } : {}),
    ...(typeof item.turnId === 'string' && item.turnId ? { turnId: item.turnId } : {}),
    ...(typeof item.status === 'string' && item.status ? { status: item.status } : {}),
    ...(commandPreview ? { commandPreview } : {}),
    ...(typeof item.seconds === 'number' && Number.isFinite(item.seconds) ? { seconds: item.seconds } : {}),
  };
  if (utf8Bytes(JSON.stringify(sanitized)) > MAX_CACHED_ITEM_BYTES) return;
  return sanitized;
}

export function prepareCachedMessages(messages: ChatMessageModel[]): ChatMessageModel[] {
  const surviving: ChatMessageModel[] = [];
  for (let index = messages.length - 1; index >= 0 && surviving.length < MAX_CACHED_MESSAGES; index--) {
    const clean = sanitizeMessage(messages[index]);
    if (clean) surviving.push(clean);
  }
  surviving.reverse();
  while (surviving.length > 0 && utf8Bytes(JSON.stringify({ v: 1, messages: surviving })) > MAX_CACHED_ENTRY_BYTES) {
    surviving.shift();
  }
  return surviving;
}

function readIndex(storage: StorageLike): string[] {
  try {
    const raw = storage.getItem(CHAT_CACHE_INDEX_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const unique: string[] = [];
    const seen = new Set<string>();
    for (let index = parsed.length - 1; index >= 0; index--) {
      const value = parsed[index];
      if (typeof value === 'string' && value.startsWith(CHAT_CACHE_PREFIX) && value !== CHAT_CACHE_INDEX_KEY && !seen.has(value)) {
        seen.add(value);
        unique.push(value);
      }
    }
    unique.reverse();
    return unique;
  } catch {
    return [];
  }
}

function writeIndex(index: string[], storage: StorageLike) {
  try {
    if (index.length) storage.setItem(CHAT_CACHE_INDEX_KEY, JSON.stringify(index));
    else storage.removeItem(CHAT_CACHE_INDEX_KEY);
  } catch { /* Disposable cache index failure is non-fatal. */ }
}

export function readChatHistoryCache(
  ref: ConversationRef,
  storage: StorageLike | undefined = defaultStorage(),
): ChatMessageModel[] | undefined {
  const key = chatCacheKey(ref);
  if (!key || !storage) return;
  try {
    const raw = storage.getItem(key);
    if (!raw || utf8Bytes(raw) > MAX_CACHED_ENTRY_BYTES) return;
    const parsed = JSON.parse(raw) as { v?: unknown; messages?: unknown } | null;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.messages)) return;
    const messages = parsed.messages.map(sanitizeMessage).filter((item): item is ChatMessageModel => Boolean(item));
    if (!messages.length) return;
    const index = readIndex(storage).filter(entry => entry !== key);
    index.push(key);
    while (index.length > MAX_CACHED_CONVERSATIONS) {
      const evicted = index.shift();
      if (evicted) storage.removeItem(evicted);
    }
    writeIndex(index, storage);
    return messages;
  } catch {
    return;
  }
}

export function writeChatHistoryCache(
  ref: ConversationRef,
  messages: ChatMessageModel[],
  storage: StorageLike | undefined = defaultStorage(),
  expectedEpoch?: number,
): boolean {
  if (expectedEpoch !== undefined && (expectedEpoch < (clearedAt.get(ref.gateway) ?? 0) || expectedEpoch < (clearedAt.get('') ?? 0))) return false;
  const key = chatCacheKey(ref);
  if (!key || !storage) return false;
  const prepared = prepareCachedMessages(messages);
  const index = readIndex(storage).filter(entry => entry !== key);
  if (!prepared.length) {
    try { storage.removeItem(key); } catch { /* ignore */ }
    writeIndex(index, storage);
    return false;
  }
  const payload = JSON.stringify({ v: 1, messages: prepared });
  if (utf8Bytes(payload) > MAX_CACHED_ENTRY_BYTES) return false;
  let stored = false;
  for (let attempts = 0; attempts <= MAX_CACHED_CONVERSATIONS; attempts++) {
    try {
      storage.setItem(key, payload);
      stored = true;
      break;
    } catch {
      const evicted = index.shift();
      if (!evicted) break;
      try { storage.removeItem(evicted); } catch { /* ignore */ }
    }
  }
  if (!stored) {
    try { storage.removeItem(key); } catch { /* ignore */ }
    writeIndex(index, storage);
    return false;
  }
  index.push(key);
  while (index.length > MAX_CACHED_CONVERSATIONS) {
    const evicted = index.shift();
    if (evicted) {
      try { storage.removeItem(evicted); } catch { /* ignore */ }
    }
  }
  writeIndex(index, storage);
  return true;
}

export function clearChatHistoryCache(storage: StorageLike | undefined = defaultStorage(), origin?: string) {
  clearedAt.set(origin ?? '', ++cacheEpoch);
  const prefix = origin ? CHAT_CACHE_PREFIX + origin + ':' : CHAT_CACHE_PREFIX;
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
    if (origin) writeIndex(readIndex(storage).filter(key => !key.startsWith(prefix)), storage);
    else storage.removeItem(CHAT_CACHE_INDEX_KEY);
  } catch { /* Storage may be unavailable. */ }
}

if (typeof window !== 'undefined') {
  window.addEventListener('agentrelay-forget', () => { clearChatHistoryCache(); });
}

export function useChatHistoryCacheWriter(
  ref: ConversationRef | undefined,
  live: boolean,
  messages: ChatMessageModel[],
) {
  const gateway = ref?.gateway;
  const provider = ref?.provider;
  const conversationId = ref?.conversationId;
  const latest = useRef<{ ref: ConversationRef; messages: ChatMessageModel[]; epoch: number; dirty: boolean } | undefined>(undefined);
  const epochRef = useRef(chatCacheEpoch());

  useEffect(() => {
    epochRef.current = chatCacheEpoch();
    latest.current = undefined;
  }, [gateway, provider, conversationId]);

  useEffect(() => {
    if (!gateway || !provider || !conversationId || !live) return;
    const target = { gateway, provider, conversationId };
    const epoch = epochRef.current;
    latest.current = { ref: target, messages, epoch, dirty: true };
    const timer = window.setTimeout(() => {
      if (latest.current?.dirty) {
        writeChatHistoryCache(latest.current.ref, latest.current.messages, undefined, latest.current.epoch);
        latest.current.dirty = false;
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [gateway, provider, conversationId, live, messages]);

  useEffect(() => () => {
    const pending = latest.current;
    if (pending?.dirty) {
      writeChatHistoryCache(pending.ref, pending.messages, undefined, pending.epoch);
      pending.dirty = false;
    }
  }, [gateway, provider, conversationId]);
}
