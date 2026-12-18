import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CHAT_CACHE_INDEX_KEY,
  CHAT_CACHE_PREFIX,
  chatCacheEpoch,
  chatCacheKey,
  clearChatHistoryCache,
  MAX_CACHED_CONVERSATIONS,
  MAX_CACHED_ENTRY_BYTES,
  MAX_CACHED_ITEM_BYTES,
  MAX_CACHED_MESSAGES,
  prepareCachedMessages,
  readChatHistoryCache,
  writeChatHistoryCache,
} from '../src/history-cache';
import { clearDisposableCaches, clearPairingLocalStorage, writeCriticalStorage } from '../src/mobile-storage';
import type { ChatMessageModel } from '../src/ui/types';

function memoryStorage() {
  const data = new Map<string, string>();
  let full = false;
  return {
    get length() { return data.size; },
    key(index: number) { return [...data.keys()][index] ?? null; },
    getItem(key: string) { return data.get(key) ?? null; },
    setItem(key: string, value: string) {
      if (full) throw new Error('QuotaExceededError');
      data.set(key, value);
    },
    removeItem(key: string) { data.delete(key); },
    clear() { data.clear(); },
    full(value = true) { full = value; },
    data,
  };
}

const refFor = (conversationId: string, provider: 'codex' | 'antigravity' | 'claude' = 'codex', gateway = 'https://pc.local:4546') => ({
  gateway,
  provider,
  conversationId,
});

const msg = (index: number, overrides: Partial<ChatMessageModel> = {}): ChatMessageModel => ({
  key: `m-${index}`,
  kind: index % 2 === 0 ? 'user' : 'assistant',
  text: `Message ${index}`,
  ...overrides,
});

test('history-cache stores at most the latest 25 messages and forces display-only flags', () => {
  const storage = memoryStorage();
  const input = Array.from({ length: 40 }, (_, i) => msg(i, {
    streaming: true,
    liveBody: true,
    deferred: true,
    questionHistory: i === 39 ? {
      groupId: 'q1',
      questions: [{ title: 'Pick', options: ['A', 'B'], open: true }],
    } : undefined,
  }));
  const ref = refFor('conv-latest');
  assert.equal(writeChatHistoryCache(ref, input, storage), true);

  const loaded = readChatHistoryCache(ref, storage);
  assert.ok(loaded);
  assert.equal(loaded.length, MAX_CACHED_MESSAGES);
  assert.equal(loaded[0].key, 'm-15');
  assert.equal(loaded[24].key, 'm-39');
  for (const item of loaded) {
    assert.equal(item.streaming, undefined);
    assert.equal(item.liveBody, undefined);
    assert.equal(item.deferred, undefined);
  }
  assert.equal(loaded[24].questionHistory?.questions[0].open, false);
});

test('history-cache strips base64 and data URLs while keeping desktop image paths', () => {
  const bigBase64 = 'data:image/png;base64,' + 'A'.repeat(20_000);
  const input: ChatMessageModel[] = [
    msg(1, {
      kind: 'user',
      text: '',
      images: [{ url: bigBase64 }],
    }),
    msg(2, {
      kind: 'user',
      text: 'See photo',
      images: [{ url: bigBase64 }, { path: '/workspace/chart.png' }],
    }),
    msg(3, {
      kind: 'assistant',
      text: `Rendered: ![preview](${bigBase64}) done`,
      detailText: `inline ${bigBase64} end`,
      commandPreview: `preview ${bigBase64}`,
    }),
  ];

  const prepared = prepareCachedMessages(input);
  assert.equal(prepared.length, 3);
  assert.equal(prepared[0].text, '[图片]');
  assert.equal(prepared[0].images, undefined);
  assert.deepEqual(prepared[1].images, [{ path: '/workspace/chart.png' }]);
  assert.equal(prepared[2].text, 'Rendered: ![preview]() done');
  assert.equal(prepared[2].detailText, 'inline  end');
  assert.equal(prepared[2].commandPreview, 'preview ');
  assert.equal(JSON.stringify(prepared).includes('base64'), false);
});

test('history-cache skips items > 8 KB and enforces total entry <= 48 KB', () => {
  const storage = memoryStorage();
  const encoder = new TextEncoder();
  const oversized = msg(1, { text: 'x'.repeat(MAX_CACHED_ITEM_BYTES + 200) });
  const medium = Array.from({ length: 15 }, (_, i) => msg(i + 2, { text: 'y'.repeat(5_000) }));
  const ref = refFor('conv-size');

  assert.equal(writeChatHistoryCache(ref, [oversized, ...medium], storage), true);
  const raw = storage.getItem(chatCacheKey(ref)!)!;
  assert.ok(encoder.encode(raw).length <= MAX_CACHED_ENTRY_BYTES);

  const loaded = readChatHistoryCache(ref, storage)!;
  assert.equal(loaded.some(item => item.key === oversized.key), false);
  assert.ok(loaded.length > 0 && loaded.length < medium.length);
  // Newest items are kept when trimming to 48 KB.
  assert.equal(loaded.at(-1)?.key, medium.at(-1)?.key);
});

test('history-cache enforces 16-conversation LRU eviction and refreshes recency on read', () => {
  const storage = memoryStorage();
  for (let i = 0; i < MAX_CACHED_CONVERSATIONS; i++) {
    assert.equal(writeChatHistoryCache(refFor(`c-${i}`), [msg(i)], storage), true);
  }
  // Touch c-0 by reading it so c-1 becomes the least recently used entry!
  assert.equal(readChatHistoryCache(refFor('c-0'), storage)?.[0].text, 'Message 0');

  // Writing a 17th conversation must evict c-1 while preserving c-0.
  assert.equal(writeChatHistoryCache(refFor('c-16'), [msg(16)], storage), true);
  assert.equal(readChatHistoryCache(refFor('c-1'), storage), undefined);
  assert.equal(readChatHistoryCache(refFor('c-0'), storage)?.[0].text, 'Message 0');
  assert.equal(readChatHistoryCache(refFor('c-16'), storage)?.[0].text, 'Message 16');

  const index = JSON.parse(storage.getItem(CHAT_CACHE_INDEX_KEY)!) as string[];
  assert.equal(index.length, MAX_CACHED_CONVERSATIONS);
});

test('history-cache clears on clearChatHistoryCache, agentrelay-forget, and rejects stale-epoch writes', () => {
  const storage = memoryStorage();
  const refA = refFor('a', 'codex');
  const refB = refFor('b', 'antigravity');
  const refC = refFor('c', 'claude');
  const epochBefore = chatCacheEpoch();
  writeChatHistoryCache(refA, [msg(1)], storage, epochBefore);
  writeChatHistoryCache(refB, [msg(2)], storage, epochBefore);
  writeChatHistoryCache(refC, [msg(3)], storage, epochBefore);
  storage.setItem('unrelated-key', 'keep');

  clearChatHistoryCache(storage);
  assert.equal(readChatHistoryCache(refA, storage), undefined);
  assert.equal(readChatHistoryCache(refB, storage), undefined);
  assert.equal(readChatHistoryCache(refC, storage), undefined);
  assert.equal(storage.getItem(CHAT_CACHE_INDEX_KEY), null);
  assert.equal(storage.getItem('unrelated-key'), 'keep');

  // Stale epoch write (e.g. unmount flush after forget) is rejected!
  assert.equal(writeChatHistoryCache(refA, [msg(99)], storage, epochBefore), false);
  assert.equal(readChatHistoryCache(refA, storage), undefined);

  // Critical storage eviction & pairing clear remove chat caches without touching drafts/outbox.
  writeChatHistoryCache(refA, [msg(4)], storage);
  storage.setItem('deskduo:codex-drafts:v1', 'draft');
  storage.full(true);
  assert.throws(() => writeCriticalStorage('agentrelay:outbox:v1', 'item', storage));
  assert.equal([...storage.data.keys()].some(key => key.startsWith(CHAT_CACHE_PREFIX)), false);
  assert.equal(storage.getItem('deskduo:codex-drafts:v1'), 'draft');

  storage.full(false);
  writeChatHistoryCache(refB, [msg(5)], storage);
  clearDisposableCaches(storage);
  assert.equal([...storage.data.keys()].some(key => key.startsWith(CHAT_CACHE_PREFIX)), false);

  writeChatHistoryCache(refC, [msg(6)], storage);
  clearPairingLocalStorage(storage);
  assert.equal([...storage.data.keys()].some(key => key.startsWith(CHAT_CACHE_PREFIX)), false);
  assert.equal(storage.getItem('unrelated-key'), 'keep');
});

test('history-cache clears localStorage when window dispatches agentrelay-forget', async () => {
  const storage = memoryStorage();
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const target = new EventTarget();
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  (globalThis as { window?: unknown }).window = target;
  try {
    const freshModule = await import('../src/history-cache.ts?forget-listener-test=1');
    const ref = refFor('forget-conv');
    freshModule.writeChatHistoryCache(ref, [msg(1)]);
    assert.ok(freshModule.readChatHistoryCache(ref));
    target.dispatchEvent(new Event('agentrelay-forget'));
    assert.equal(freshModule.readChatHistoryCache(ref), undefined);
    assert.equal(storage.getItem(CHAT_CACHE_INDEX_KEY), null);
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
    if (prevLocalStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else (globalThis as { localStorage?: unknown }).localStorage = prevLocalStorage;
  }
});

test('a Claude history preview belongs to one environment even when the conversation ID matches', () => {
  const cache = memoryStorage();
  const ref = { ...refFor('same', 'claude'), scope: 'alice' };
  assert.equal(writeChatHistoryCache(ref, [msg(1, { text: 'local' })], cache), true);
  assert.equal(readChatHistoryCache({ ...ref, scope: 'bob' }, cache), undefined);
  assert.equal(readChatHistoryCache(ref, cache)?.[0]?.text, 'local');
});
