import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGatewaySession, type GatewaySessionPlugin } from '../src/gateway-session';
import { createCodexChannel } from '../src/codex-channel';
import type { GatewayState } from '../src/gateway';

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const healthy: GatewayState = { phase: 'connected', route: 'tailscale', origin: 'pc', connectionVersion: 1 };

async function fixture(sync: (ms?: number, signal?: AbortSignal) => Promise<void>) {
  let state: GatewayState = { phase: 'restoring' };
  let writable = false, connects = 0, resumes = 0;
  let changed!: (next: GatewayState) => void;
  const awaiting = { current: false };
  const handlers = {} as Record<'pause' | 'resume', () => void>;
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const plugin: GatewaySessionPlugin = {
    async restorePairing() { return { ...healthy, phase: 'offline' }; },
    async connect() { connects++; return healthy; },
    async resumeConnection() { resumes++; return { ...healthy, resumeSyncNeeded: resumes === 1 }; },
    async disconnect() { return { phase: 'offline' }; },
    async addListener(name, listener) {
      if (name === 'connection') changed = listener as typeof changed;
      return { remove: async () => {} };
    },
  };
  const session = createGatewaySession({
    plugin, app: { async addListener(name, listener) { handlers[name] = listener; return { remove: async () => {} }; } },
    foregroundSync: { current: sync }, pending: { current: false }, actionVersion: { current: 0 },
    activity: { current: { foreground: true, generation: 0 } }, securityBlocked: { current: false },
    latest: { current: undefined }, awaitingForegroundSync: awaiting,
    setState(next) { state = typeof next === 'function' ? next(state) : next; },
    setWritesReady(value) { writable = value; },
    setAwaitingForegroundSync(value) { awaiting.current = value; },
    setMessage() {}, blockSecurityError() { return false; },
    setTimeoutFn(fn) {
      timers.set(++nextTimer, fn);
      return nextTimer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn(timer) { timers.delete(timer as unknown as number); },
  });
  await flush();
  return {
    session, changed, handlers,
    status: () => ({ phase: state.phase, writable, syncing: awaiting.current, connects, resumes }),
    retry() {
      assert.equal(timers.size, 1);
      const [id, fn] = [...timers][0]!;
      timers.delete(id); fn();
    },
  };
}

test('slow foreground snapshot retries the subscription on the same connection, without a second connect', async () => {
  let attempts = 0;
  const f = await fixture(async () => { if (!attempts++) throw new Error('slow snapshot'); });
  try {
    f.handlers.pause(); f.handlers.resume();
    await flush();
    assert.deepEqual(f.status(), { phase: 'connected', writable: false, syncing: true, connects: 1, resumes: 1 });
    f.retry();
    await flush();
    assert.equal(attempts, 2);
    assert.deepEqual(f.status(), { phase: 'connected', writable: true, syncing: false, connects: 1, resumes: 2 });
  } finally { f.session.dispose(); }
});

test('rapid app switching cancels the stale sync waiter, preserving the socket and in-flight write receipt', async () => {
  const frames: { type: string; id?: string }[] = [];
  const channel = createCodexChannel({ isOnline: () => true, getSelectedId: () => 'test',
    sendChatFrame: async input => { frames.push(JSON.parse(input.frame)); } });
  const f = await fixture(channel.resumeForeground);
  try {
    const sent = channel.rpc('turn/start', {}, true);
    for (let i = 0; i < 5; i++) {
      f.handlers.pause(); f.handlers.resume();
      await flush();
      assert.equal(f.status().phase, 'connected');
      assert.equal(f.status().syncing, true);
      assert.equal(f.status().writable, false);
    }
    assert.equal(frames.filter(x => x.type === 'sync.resume').length, 5);
    channel.accept(JSON.stringify({ type: 'rpc.result', id: frames[0]!.id, result: { ok: true } }));
    assert.deepEqual(await sent, { ok: true });
    channel.accept(JSON.stringify({ type: 'server.request.snapshot', requests: [] }));
    channel.accept(JSON.stringify({ type: 'sync.ready', epoch: 'epoch', sequence: 2, resumed: true }));
    await flush();
    assert.deepEqual(f.status(), { phase: 'connected', writable: true, syncing: false, connects: 1, resumes: 5 });
    assert.equal(frames.filter(x => x.type === 'rpc').length, 1);
  } finally { f.session.dispose(); }
});

test('a real transport close during sync remains offline until the connection recovers', async () => {
  const channel = createCodexChannel({ isOnline: () => true, getSelectedId: () => null, sendChatFrame: async () => {} });
  const f = await fixture(channel.resumeForeground);
  try {
    f.handlers.pause(); f.handlers.resume();
    await flush();
    f.changed({ ...healthy, phase: 'offline', connectionVersion: 2 });
    await flush();
    assert.equal(f.status().phase, 'offline');
    assert.equal(f.status().writable, false);
    assert.equal(channel.isResumingForeground(), false);
    f.changed({ ...healthy, connectionVersion: 3 });
    assert.equal(f.status().writable, true);
  } finally { f.session.dispose(); }
});
