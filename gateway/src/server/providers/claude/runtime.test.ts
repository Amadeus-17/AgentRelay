import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ClaudeRuntimeManager } from './runtime.js';
import type { WslClient } from './wsl-client.js';
import type { ClaudeBackend } from './wsl-protocol.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function wslFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrelay-claude-runtime-'));
  const data = path.join(root, 'data');
  await fs.mkdir(path.join(data, 'claude'), { recursive: true });
  const configFile = path.join(data, 'claude', 'config.json');
  const config = {
    runtime: 'wsl',
    enabled: true,
    wsl: { distribution: 'Ubuntu', user: 'alice' },
    proxy: 'http://127.0.0.1:7890',
    projects: [{ id: 'proj', name: 'Project', cwd: '/home/alice/project' }],
    defaultPermissionMode: 'default',
  };
  await fs.writeFile(configFile, JSON.stringify(config));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  return { root, data, configFile, config };
}

describe('ClaudeRuntimeManager monitor and read concurrency', () => {
  it('polls on a 5000ms interval, skips ticks while a transition is busy, and still tears down disabled WSL config', async () => {
    const f = await wslFixture();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => { vi.useRealTimers(); });

    const configureEntered = deferred();
    const releaseConfigure = deferred();
    let configureCalls = 0;
    let closeCalls = 0;
    let configReads = 0;
    const originalReadFile = fs.readFile;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]) === f.configFile) configReads += 1;
      return Reflect.apply(originalReadFile, fs, args);
    }) as typeof fs.readFile);
    onTestFinished(() => { readSpy.mockRestore(); });

    const manager = new ClaudeRuntimeManager(f.data, {
      poll: true,
      wslFactoryForTest: () => ({
        hasExited: false,
        request: async (method: string) => {
          if (method === 'configure') {
            configureCalls += 1;
            configureEntered.resolve();
            await releaseConfigure.promise;
            return {};
          }
          return { provider: 'claude', status: 'ready', capabilities: {}, defaultPermissionMode: 'default' };
        },
        close: async () => { closeCalls += 1; },
      }) as unknown as WslClient,
    });
    onTestFinished(async () => { releaseConfigure.resolve(); await manager.close(); });

    // Initialize WSL client.
    expect((await manager.status()).status).toBe('ready');
    const readsAfterInit = configReads;

    // 4s is below the 5000ms monitor interval -> no monitor ticks yet.
    await vi.advanceTimersByTimeAsync(4000);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(configReads).toBe(readsAfterInit);

    // At 5000ms, one steady-state monitor tick checks config without calling configure.
    await vi.advanceTimersByTimeAsync(1000);
    await expect.poll(() => configReads).toBe(readsAfterInit + 1);
    expect(configureCalls).toBe(0);

    // Trigger a slow transition (WSL configure) and advance multiple 5s intervals while it is in progress.
    await fs.writeFile(f.configFile, JSON.stringify({ ...f.config, defaultPermissionMode: 'plan' }));
    const transitioning = manager.status();
    await configureEntered.promise;
    const readsDuringTransition = configReads;
    await vi.advanceTimersByTimeAsync(15_000);
    await new Promise(resolve => setTimeout(resolve, 30));
    // Monitor MUST skip ticks while transition is busy.
    expect(configReads).toBe(readsDuringTransition);
    expect(configureCalls).toBe(1);

    releaseConfigure.resolve();
    expect((await transitioning).status).toBe('ready');

    // Disabling WSL in config is still detected on the next 5s monitor tick and closes the old WSL client.
    await fs.writeFile(f.configFile, JSON.stringify({ ...f.config, enabled: false }));
    await vi.advanceTimersByTimeAsync(5000);
    await expect.poll(() => closeCalls).toBe(1);
  });

  it('runs concurrent read-only calls without serializing behind each other when config is unchanged', async () => {
    const f = await wslFixture();
    const firstRead = deferred();
    const secondRead = deferred();
    const releaseReads = deferred();
    let activeRequests = 0;
    let maxConcurrent = 0;

    const manager = new ClaudeRuntimeManager(f.data, {
      poll: false,
      wslFactoryForTest: () => ({
        hasExited: false,
        request: async (method: string) => {
          if (method === 'status') {
            return { provider: 'claude', status: 'ready', capabilities: {}, defaultPermissionMode: 'default' };
          }
          activeRequests += 1;
          maxConcurrent = Math.max(maxConcurrent, activeRequests);
          if (activeRequests === 1) firstRead.resolve();
          if (activeRequests === 2) secondRead.resolve();
          try {
            await releaseReads.promise;
            if (method === 'list') return { provider: 'claude', data: [], nextCursor: null };
            return {
              provider: 'claude',
              conversationId: 'c1',
              conversation: { id: 'c1', title: 't', project: f.config.projects[0]!, updatedAt: new Date().toISOString(), status: 'idle', revision: 'r', managed: false, requiresHandoff: true, model: '', permissionMode: 'default', canSend: true, canStop: false },
              items: [],
              nextCursor: null,
              requests: [],
            };
          } finally {
            activeRequests -= 1;
          }
        },
        close: async () => {},
      }) as unknown as WslClient,
    });
    onTestFinished(async () => { releaseReads.resolve(); await manager.close(); });

    // Prime the WSL runtime first.
    expect((await manager.status()).status).toBe('ready');

    // Fire list() and history() concurrently: both enter WSL concurrently without blocking on transition.
    const listCall = manager.list(20);
    const historyCall = manager.history(randomUUID(), 40);
    await firstRead.promise;
    await secondRead.promise;
    expect(maxConcurrent).toBe(2);
    releaseReads.resolve();
    await Promise.all([listCall, historyCall]);
  });

  it('tears down an active WSL worker when host config becomes malformed even on the fast path', async () => {
    const f = await wslFixture();
    let closeCalls = 0;
    const manager = new ClaudeRuntimeManager(f.data, {
      poll: false,
      wslFactoryForTest: () => ({
        hasExited: false,
        request: async () => ({ provider: 'claude', status: 'ready', capabilities: {}, defaultPermissionMode: 'default' }),
        close: async () => { closeCalls += 1; },
      }) as unknown as WslClient,
    });
    onTestFinished(() => manager.close());

    expect((await manager.status()).status).toBe('ready');
    await fs.writeFile(f.configFile, '{ malformed json');
    await expect(manager.list(20)).rejects.toMatchObject({ code: 'configuration_invalid' });
    expect(closeCalls).toBe(1);
  });

  it('allows concurrent read-only calls in native mode when config is unchanged', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrelay-claude-runtime-native-'));
    const data = path.join(root, 'data');
    await fs.mkdir(path.join(data, 'claude'), { recursive: true });
    await fs.writeFile(path.join(data, 'claude', 'config.json'), JSON.stringify({ runtime: 'native', enabled: true, projects: [] }));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

    let active = 0;
    let maxConcurrent = 0;
    const bothEntered = deferred();
    const release = deferred();

    const nativeBackend = {
      status: async () => ({ provider: 'claude', status: 'ready', capabilities: {}, defaultPermissionMode: 'default' }),
      projects: async () => [],
      list: async () => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        if (active === 2) bothEntered.resolve();
        try { await release.promise; return { provider: 'claude', data: [], nextCursor: null }; }
        finally { active -= 1; }
      },
      history: async () => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        if (active === 2) bothEntered.resolve();
        try { await release.promise; return { provider: 'claude', conversationId: 'c1', conversation: { id: 'c1' }, items: [], nextCursor: null, requests: [] }; }
        finally { active -= 1; }
      },
      file: async () => ({}),
      create: async () => ({}),
      send: async () => ({}),
      respond: async () => ({}),
      stop: async () => ({}),
      release: async () => ({}),
      getOperation: async () => ({}),
      close: async () => {},
    } as unknown as ClaudeBackend;

    const manager = new ClaudeRuntimeManager(data, { poll: false, nativeFactoryForTest: () => nativeBackend });
    onTestFinished(async () => { release.resolve(); await manager.close(); });

    await manager.status();
    const p1 = manager.list(20);
    const p2 = manager.history(randomUUID(), 40);
    await bothEntered.promise;
    expect(maxConcurrent).toBe(2);
    release.resolve();
    await Promise.all([p1, p2]);
  });
});

it('keeps a stable phone data scope across proxy changes but isolates different WSL homes', async () => {
  const f = await wslFixture();
  const identity = async () => {
    const manager = new ClaudeRuntimeManager(f.data, {
      wslFactoryForTest: () => ({
        hasExited: false,
        request: async () => ({ provider: 'claude', status: 'ready', capabilities: {}, defaultPermissionMode: 'default' }),
        close: async () => {},
      }) as unknown as WslClient,
    });
    try { return (await manager.status()).runtime!; }
    finally { await manager.close(); }
  };
  const original = await identity();
  expect(original.storageKey).toMatch(/^[0-9a-f]{64}$/);
  await fs.writeFile(f.configFile, JSON.stringify({ ...f.config, proxy: 'http://127.0.0.1:7891' }));
  const changed = await identity();
  expect(changed.key).not.toBe(original.key);
  expect(changed.storageKey).toBe(original.storageKey);
  await fs.writeFile(f.configFile, JSON.stringify({ ...f.config, wsl: { ...f.config.wsl, user: 'bob' } }));
  expect((await identity()).storageKey).not.toBe(original.storageKey);
});
