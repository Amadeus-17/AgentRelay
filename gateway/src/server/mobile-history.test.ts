import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { mobileHistoryPage, MobileHistoryImages } from './mobile-history.js';
import { threadRouter } from './thread-router.js';

const entry = (item: unknown) => ({ item, turnId: 't', startedAtMs: null, completedAtMs: null });
const page = (items: ReturnType<typeof entry>[], nextCursor: string | null = null) =>
  ({ items, activeTurnId: 'running', nextCursor, turns: [], turnsCursor: null });

describe('mobile history response size', () => {
  it('serves a photo-heavy page and each attachment separately without losing the original or the session boundary', async () => {
    const originals = Array.from({ length: 12 }, (_, i) => Buffer.alloc(350000, i));
    const rows = originals.map((bytes, id) => entry({ type: 'userMessage', id: 'u' + id, content: [
      { type: 'text', text: '保留' }, { type: 'image', url: 'data:image/webp;base64,' + bytes.toString('base64') }
    ] }));
    const data = JSON.stringify(rows);
    expect(Buffer.byteLength(data)).toBeGreaterThan(4 * 1024 * 1024);
    const app = express();
    const remember = vi.fn(async () => {});
    app.use(threadRouter({
      requireAuth: (req, res, next) => { if (!req.get('x-test-scope')) res.sendStatus(401); else next(); },
      isMobile: req => req.get('x-test-scope') === 'mobile',
      codexBridge: { request: async method => method === 'thread/items/list'
        ? { data: [...rows].reverse(), nextCursor: 'earlier' } : { data: [], nextCursor: null } },
      localImages: { remember }, workspaceSnapshots: { open: vi.fn(), readTimings: vi.fn() },
      pushNotifications: { watch: vi.fn() }, config: { codexWorkdir: '/synthetic' },
      recordQuestions: vi.fn(), reportImageFailure: vi.fn()
    }));
    app.use((_req, res) => { res.sendStatus(418); });
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const read = (path: string, role = 'mobile') => fetch(origin + path, { headers: { 'x-test-scope': role } });
      const endpoint = '/api/thread/history?threadId=thread&limit=40';
      const response = await read(endpoint);
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(Buffer.byteLength(body)).toBeLessThan(10000);
      const { items, nextCursor } = JSON.parse(body);
      expect(nextCursor).toBe('earlier');
      expect(items).toHaveLength(12);
      for (const [index, { item }] of items.entries()) {
        expect(item.content[0].text).toBe('保留');
        expect(item.content[1].type).toBe('localImage');
        const ref = item.content[1].path;
        expect(ref).toMatch(/^C:\/__AgentRelayHistory__\/[a-f0-9]{64}\.webp$/);
        const img = await read('/api/local-image?path=' + encodeURIComponent(ref));
        expect(img.headers.get('content-type')).toBe('image/webp');
        expect(Buffer.from(await img.arrayBuffer()).equals(originals[index]!)).toBe(true);
      }
      const path = '/api/local-image?path=' + encodeURIComponent(items[0].item.content[1].path);
      expect((await read(path, '')).status).toBe(401);
      expect((await read(path, 'web')).status).toBe(404);
      expect((await read(path + 'unknown')).status).toBe(404);
      expect((await read('/api/local-image?path=C:/normal.png')).status).toBe(418);
      expect(JSON.stringify(rows) === data).toBe(true);
      expect(remember).toHaveBeenCalledWith(rows[0]!.item);
      expect(JSON.stringify((await (await read(endpoint, 'web')).json()).items) === data).toBe(true);
    } finally { server.closeAllConnections(); server.close(); }
  });

  it('refetches smaller native pages instead of losing messages at the old cursor', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => entry({ type: 'agentMessage', id: String(i), text: '字'.repeat(160000) }));
    const all: string[] = [];
    let offset = 0;
    const media = new MobileHistoryImages();
    do {
      const response = await mobileHistoryPage(async size => {
        const end = Math.min(offset + size, rows.length);
        return page(rows.slice(offset, end), end < rows.length ? String(end) : null);
      }, 40, media, { usedTokens: 555 });
      expect(Buffer.byteLength(response.json)).toBeLessThanOrEqual(4 * 1024 * 1024);
      const visible = JSON.parse(response.json);
      expect(visible.activeTurnId).toBe('running');
      expect(visible.contextUsage.usedTokens).toBe(555);
      all.push(...visible.items.map((row: any) => row.item.id));
      offset = Number(visible.nextCursor);
    } while (offset);
    expect(all).toEqual(rows.map((_, n) => String(n)));
  });

  it('keeps identity and a readable placeholder when even one item exceeds the phone budget', async () => {
    const source = page([entry({ type: 'agentMessage', id: 'x', text: 'a'.repeat(4200000) })], 'older');
    const result = await mobileHistoryPage(async () => source, 1, new MobileHistoryImages());
    expect(JSON.parse(result.json)).toMatchObject({ nextCursor: 'older', activeTurnId: 'running',
      items: [{ item: { type: 'agentMessage', id: 'x', detailsDeferred: true } }] });
    expect(result.json.length).toBeLessThan(4096);
  });
});
