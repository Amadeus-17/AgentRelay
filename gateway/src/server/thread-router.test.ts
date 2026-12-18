import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { threadRouter } from './thread-router';
import { ThreadHistoryCache } from './thread-history-cache';

const fixtureProject = process.platform === 'win32' ? 'C:\\synthetic-project' : '/tmp/project';

function createRouter() {
  const request = vi.fn(async (method: string, params: unknown) => {
    if (method === 'permissionProfile/list') {
      return { data: [{ id: ':workspace-write', allowed: true, description: 'project files' }], nextCursor: null };
    }
    if (method === 'config/read') {
      expect(params).toMatchObject({ includeLayers: false });
      return {
        config: {
          activePermissionProfile: { id: ':workspace-write' },
          model: 'gpt-6.1-sol',
          model_reasoning_effort: 'high',
          developer_instructions: 'private'
        }
      };
    }
    throw new Error(`unexpected method ${method}`);
  });
  const router = threadRouter({
    requireAuth: (_req, _res, next) => next(),
    authorizeDirectory: async directory => { if (directory !== fixtureProject) throw new Error('Unauthorized project.'); },
    codexBridge: { request },
    workspaceSnapshots: { open: vi.fn(), readTimings: vi.fn() },
    pushNotifications: { watch: vi.fn() },
    localImages: { remember: vi.fn() },
    recordQuestions: vi.fn(),
    reportImageFailure: vi.fn(),
    config: { codexWorkdir: '/tmp/default' }
  });
  return { router, request };
}

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

async function invokePermissions(router: ReturnType<typeof threadRouter>, query = new URLSearchParams({ cwd: fixtureProject }).toString()) {
  const app = express();
  app.use(router);
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/api/permissions${query ? `?${query}` : ''}`);
  return { status: response.status, body: await response.json() };
}

describe('thread permission and Desktop defaults route', () => {
  it('returns only bounded model defaults alongside permission profiles', async () => {
    const { router } = createRouter();
    const response = await invokePermissions(router);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: [{ id: ':workspace-write', allowed: true, description: 'project files' }],
      defaultProfile: ':workspace-write',
      defaults: { model: 'gpt-6.1-sol', reasoningEffort: 'high' }
    });
    expect(JSON.stringify(response.body)).not.toContain('developer_instructions');
  });

  it('uses the configured host workspace when cwd is absent', async () => {
    const { router, request } = createRouter();
    await invokePermissions(router, '');
    expect(request).toHaveBeenCalledWith('config/read', { cwd: '/tmp/default', includeLayers: false });
  });
});

describe('thread history head-page caching, prewarm, and limit=1 bypass', () => {
  function createHistoryRouter() {
    const counts = new Map<string, number>();
    const request = vi.fn(async (method: string, params: { limit?: number; cursor?: string }) => {
      counts.set(method, (counts.get(method) ?? 0) + 1);
      if (method === 'thread/items/list') {
        const limit = params.limit ?? 40;
        const item = { turnId: 'turn1', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'hi' }] }, startedAtMs: null, completedAtMs: null };
        return { data: [item], nextCursor: params.cursor ? null : (limit >= 10 ? 'cursor-older' : null) };
      }
      if (method === 'thread/turns/list') {
        return { data: [{ id: 'turn1', status: 'inProgress', startedAt: 1000 }], nextCursor: null };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const historyCache = new ThreadHistoryCache();
    const prewarmSpy = vi.spyOn(historyCache, 'prewarm');
    const headPageSpy = vi.spyOn(historyCache, 'headPage');
    const router = threadRouter({
      requireAuth: (_req, _res, next) => next(),
      codexBridge: { request },
      workspaceSnapshots: { open: vi.fn(), readTimings: vi.fn() },
      pushNotifications: { watch: vi.fn() },
      localImages: { remember: vi.fn(async () => {}) },
      recordQuestions: vi.fn(),
      reportImageFailure: vi.fn(),
      config: { codexWorkdir: '/tmp/default' },
      historyCache
    });
    return { router, request, counts, historyCache, prewarmSpy, headPageSpy };
  }

  async function invokeHistory(router: ReturnType<typeof threadRouter>, query: string) {
    const app = express();
    app.use(router);
    const server = createServer(app);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/thread/history?${query}`);
    return { status: response.status, body: await response.json(), port };
  }

  it('uses headPage cache and triggers prewarm for mobile initial limit=40 reads', async () => {
    const { router, counts, historyCache, prewarmSpy, headPageSpy } = createHistoryRouter();
    const app = express();
    app.use(router);
    const server = createServer(app);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const first = await fetch(`http://127.0.0.1:${port}/api/thread/history?threadId=thread-a&limit=40`);
    expect(first.status).toBe(200);
    expect(headPageSpy).toHaveBeenCalledTimes(1);
    expect(prewarmSpy).toHaveBeenCalledWith(expect.any(Function), 'thread-a', 'cursor-older');
    await historyCache.prewarmIdle('thread-a');
    const itemsReadsAfterFirst = counts.get('thread/items/list') ?? 0;

    // Second mobile head read within TTL hits headPage cache without a new bridge items/list call.
    const second = await fetch(`http://127.0.0.1:${port}/api/thread/history?threadId=thread-a&limit=40`);
    expect(second.status).toBe(200);
    expect(headPageSpy).toHaveBeenCalledTimes(2);
    expect(counts.get('thread/items/list')).toBe(itemsReadsAfterFirst);
  });

  it('always bypasses headPage cache and prewarm when limit=1 (pre-send activeTurnId verification)', async () => {
    const { router, counts, prewarmSpy, headPageSpy } = createHistoryRouter();
    const first = await invokeHistory(router, 'threadId=thread-b&limit=1');
    expect(first.status).toBe(200);
    expect(first.body.activeTurnId).toBe('turn1');
    expect(headPageSpy).not.toHaveBeenCalled();
    expect(prewarmSpy).not.toHaveBeenCalled();
    expect(counts.get('thread/items/list')).toBe(1);
    expect(counts.get('thread/turns/list')).toBe(1);

    const second = await invokeHistory(router, 'threadId=thread-b&limit=1');
    expect(second.status).toBe(200);
    expect(headPageSpy).not.toHaveBeenCalled();
    expect(prewarmSpy).not.toHaveBeenCalled();
    expect(counts.get('thread/items/list')).toBe(2);
    expect(counts.get('thread/turns/list')).toBe(2);
  });

  it('does not prewarm small head reads with limit < 10', async () => {
    const { router, prewarmSpy, headPageSpy } = createHistoryRouter();
    const res = await invokeHistory(router, 'threadId=thread-c&limit=5');
    expect(res.status).toBe(200);
    expect(headPageSpy).toHaveBeenCalledTimes(1);
    expect(prewarmSpy).not.toHaveBeenCalled();
  });
});
