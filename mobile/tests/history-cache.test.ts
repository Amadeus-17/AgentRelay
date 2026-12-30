import { describe, expect, it } from 'vitest';
import {
  MAX_CACHED_CONVERSATIONS,
  clearChatHistoryCache,
  readChatHistoryCache,
  writeChatHistoryCache,
} from '../src/history-cache';
import type { ChatMessageModel } from '../src/ui/types';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    key(index: number) { return [...map.keys()][index] ?? null; },
    getItem(key: string) { return map.get(key) ?? null; },
    setItem(key: string, value: string) { map.set(key, value); },
    removeItem(key: string) { map.delete(key); },
  };
}

describe('history-cache', () => {
  it('caches sanitized messages, strips data URLs and transient echo bubbles', () => {
    const storage = memoryStorage();
    const ref = { gateway: 'https://relay.example', provider: 'codex' as const, conversationId: 't1' };
    const messages: ChatMessageModel[] = [
      { key: 't1/u1', kind: 'user', text: 'hi', images: [{ url: 'data:image/png;base64,AAAA' }] },
      { key: 't1/a1', kind: 'assistant', text: 'ok data:image/png;base64,BBBB done' },
      { key: 'codex-local/tmp', kind: 'user', text: 'sending', delivery: 'sending' },
      { key: 'optimistic:1', kind: 'user', text: 'opt' },
    ];
    expect(writeChatHistoryCache(ref, messages, storage)).toBe(true);
    const loaded = readChatHistoryCache(ref, storage);
    expect(loaded).toHaveLength(2);
    expect(loaded![0]).toMatchObject({ key: 't1/u1', text: 'hi' });
    expect(loaded![0]?.images).toBeUndefined();
    expect(loaded![1]?.text).toBe('ok  done');
    clearChatHistoryCache(storage);
    expect(readChatHistoryCache(ref, storage)).toBeUndefined();
  });

  it('evicts oldest conversations past MAX_CACHED_CONVERSATIONS', () => {
    const storage = memoryStorage();
    for (let i = 0; i < MAX_CACHED_CONVERSATIONS + 3; i++) {
      writeChatHistoryCache(
        { gateway: 'https://relay.example', provider: 'codex', conversationId: `t-${i}` },
        [{ key: `k-${i}`, kind: 'assistant', text: `msg ${i}` }],
        storage,
      );
    }
    expect(readChatHistoryCache({ gateway: 'https://relay.example', provider: 'codex', conversationId: 't-0' }, storage)).toBeUndefined();
    expect(readChatHistoryCache({ gateway: 'https://relay.example', provider: 'codex', conversationId: `t-${MAX_CACHED_CONVERSATIONS + 2}` }, storage)).toHaveLength(1);
  });
});
