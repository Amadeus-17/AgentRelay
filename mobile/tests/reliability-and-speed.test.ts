import assert from 'node:assert/strict';
import { test } from 'node:test';
import { antigravityControlPollInterval } from '../src/antigravity-control';
import { shouldPollClaudeFallback } from '../src/claude';
import {
  ChatActionError,
  createCodexChannel,
  shouldAutoWatchChannel,
  shouldResetChannelForVersion,
} from '../src/codex-channel';
import { shouldRefreshHistoryOnSyncReady } from '../src/codex-conversation';
import {
  clearCodexModelsMemoryCache,
  CODEX_MODELS_CACHE_TTL_MS,
  parseCodexModels,
  readCachedCodexDefaults,
  readCachedCodexModels,
  writeCachedCodexDefaults,
  writeCachedCodexModels,
} from '../src/codex-models';
import { DurableOutbox } from '../src/durable-outbox';
import {
  createGatewaySession,
  isGatewayReadInterrupted,
  nextInterruptedReadDelay,
  type GatewaySessionApp,
  type GatewaySessionPlugin,
  type GatewayState,
} from '../src/gateway';
import { applyOutboxFailure, isDefinitePreSendRetryable, type OutboxItem } from '../src/outbox';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    key(index: number) { return [...data.keys()][index] ?? null; },
    getItem(key: string) { return data.get(key) ?? null; },
    setItem(key: string, value: string) { data.set(key, value); },
    removeItem(key: string) { data.delete(key); },
    data,
  };
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test('resumeSyncNeeded suspends auto-watch so writesReady waits for foregroundSync (sync.ready + server.request.snapshot)', async () => {
  // Model the exact Android native behavior where sending sync.resume clears needsForegroundSync.
  let nativeNeedsForegroundSync = false;
  let connectionHandler: ((state: GatewayState) => void) | undefined;
  const sentFrames: Array<Record<string, unknown>> = [];
  let state: GatewayState = { phase: 'restoring' };
  let writesReady = false;
  let awaitingForegroundSync = false;
  let resumeConnectionCalls = 0;
  let connectCalls = 0;

  const latest = { current: undefined as GatewayState | undefined };
  const awaitingRef = { current: false };
  const activity = { current: { foreground: true, generation: 0 } };
  const foregroundSync: { current: (() => Promise<void>) | undefined } = { current: undefined };

  const channel = createCodexChannel({
    isOnline: () => state.phase === 'connected',
    getSelectedId: () => 'thread-1',
    sendChatFrame: async ({ frame }) => {
      const parsed = JSON.parse(frame) as Record<string, unknown>;
      sentFrames.push(parsed);
      if (parsed.type === 'sync.resume') nativeNeedsForegroundSync = false;
    },
  });
  foregroundSync.current = channel.resumeForeground;

  // Simulate React's useCodexChannel auto-watch effect whenever state or awaitingForegroundSync updates.
  const runAutoWatchEffect = () => {
    const online = state.phase === 'connected';
    if (!online) {
      channel.disconnected();
      return;
    }
    if (shouldAutoWatchChannel(online, true, awaitingForegroundSync)) {
      channel.watchSelected();
    }
  };

  let releaseResumeConnection!: (value: GatewayState) => void;
  const plugin: GatewaySessionPlugin = {
    async restorePairing() {
      return { phase: 'offline', origin: 'https://pc.local:4546' };
    },
    async connect() {
      connectCalls++;
      return { phase: 'connecting', connectionVersion: 1, origin: 'https://pc.local:4546' };
    },
    async resumeConnection() {
      resumeConnectionCalls++;
      return new Promise<GatewayState>(resolve => { releaseResumeConnection = resolve; });
    },
    async disconnect() {
      return { phase: 'offline', origin: 'https://pc.local:4546' };
    },
    async addListener(event, handler) {
      if (event === 'connection') connectionHandler = handler as (state: GatewayState) => void;
      return { remove: async () => {} };
    },
  };
  const app: GatewaySessionApp = {
    async addListener() { return { remove: async () => {} }; },
  };

  const scheduledTimers: number[] = [];
  const session = createGatewaySession({
    plugin,
    app,
    foregroundSync,
    pending: { current: false },
    actionVersion: { current: 0 },
    securityBlocked: { current: false },
    activity,
    latest,
    awaitingForegroundSync: awaitingRef,
    setState: next => {
      state = typeof next === 'function' ? next(state) : next;
      runAutoWatchEffect();
    },
    setWritesReady: value => { writesReady = value; },
    setAwaitingForegroundSync: value => {
      awaitingRef.current = value;
      awaitingForegroundSync = value;
    },
    setMessage: () => {},
    blockSecurityError: () => false,
    setTimeoutFn: (_cb, ms) => { scheduledTimers.push(ms); return scheduledTimers.length as unknown as ReturnType<typeof setTimeout>; },
    clearTimeoutFn: () => {},
  });

  await flush();
  assert.equal(connectCalls, 1);
  assert.equal(state.phase, 'connecting');
  // phase === 'connecting' must NOT schedule retry!
  assert.deepEqual(scheduledTimers, []);
  assert.equal(writesReady, false);

  // Native opens socket with background watcher active -> emits connected + resumeSyncNeeded: true.
  nativeNeedsForegroundSync = true;
  connectionHandler!({
    phase: 'connected',
    connectionVersion: 2,
    origin: 'https://pc.local:4546',
    resumeSyncNeeded: true,
  });

  // Immediately after connection event:
  // 1) awaitingForegroundSync is true BEFORE/WITH phase === 'connected'
  // 2) auto-watch did NOT fire watchSelected(), so nativeNeedsForegroundSync is STILL true!
  // 3) writesReady is STILL false!
  assert.equal(state.phase, 'connected');
  assert.equal(awaitingForegroundSync, true);
  assert.equal(writesReady, false);
  assert.equal(sentFrames.length, 0);
  assert.equal(nativeNeedsForegroundSync, true);

  // Even if another connection event arrives without resumeSyncNeeded while resume is pending, writesReady stays false.
  connectionHandler!({
    phase: 'connected',
    connectionVersion: 2,
    origin: 'https://pc.local:4546',
    resumeSyncNeeded: false,
  });
  assert.equal(writesReady, false);
  assert.equal(awaitingForegroundSync, true);

  await flush();
  assert.equal(resumeConnectionCalls, 1);
  // Native resumeConnection() still observes nativeNeedsForegroundSync === true!
  releaseResumeConnection({
    phase: 'connected',
    connectionVersion: 2,
    origin: 'https://pc.local:4546',
    resumeSyncNeeded: nativeNeedsForegroundSync,
  });
  await flush();

  // Now foregroundSync (channel.resumeForeground) sent exactly one sync.resume, and writesReady is STILL false!
  assert.equal(sentFrames.length, 1);
  assert.deepEqual(sentFrames[0], { type: 'sync.resume', epoch: null, after: 0, threadId: 'thread-1' });
  assert.equal(awaitingForegroundSync, true);
  assert.equal(writesReady, false);

  // Receiving ONLY server.request.snapshot is not enough yet.
  channel.accept(JSON.stringify({ type: 'server.request.snapshot', requests: [] }));
  await flush();
  assert.equal(writesReady, false);
  assert.equal(awaitingForegroundSync, true);

  // Receiving sync.ready completes foregroundSync -> awaitingForegroundSync clears and writesReady flips true!
  channel.accept(JSON.stringify({ type: 'sync.ready', epoch: 'epoch-1', sequence: 10, resumed: false }));
  await flush();
  assert.equal(awaitingForegroundSync, false);
  assert.equal(writesReady, true);

  // Now auto-watch runs with suspendAutoWatch = false -> watchSelected() is a no-op because sync is already live!
  runAutoWatchEffect();
  assert.equal(sentFrames.length, 1);
  assert.equal(channel.isLive('thread-1'), true);

  session.dispose();
});

test('gateway schedules retry on offline but never on connecting, and clears awaitingForegroundSync on drop', async () => {
  let connectionHandler: ((state: GatewayState) => void) | undefined;
  let state: GatewayState = { phase: 'restoring' };
  let writesReady = false;
  let awaitingForegroundSync = false;
  const latest = { current: undefined as GatewayState | undefined };
  const awaitingRef = { current: false };
  const scheduledDelays: number[] = [];

  let connectResult: GatewayState = { phase: 'offline', connectionVersion: 1, origin: 'https://pc.local:4546' };
  const plugin: GatewaySessionPlugin = {
    async restorePairing() { return { phase: 'offline', origin: 'https://pc.local:4546' }; },
    async connect() { return connectResult; },
    async resumeConnection() { return new Promise<GatewayState>(() => {}); },
    async disconnect() { return { phase: 'offline', origin: 'https://pc.local:4546' }; },
    async addListener(event, handler) {
      if (event === 'connection') connectionHandler = handler as (state: GatewayState) => void;
      return { remove: async () => {} };
    },
  };

  const session = createGatewaySession({
    plugin,
    app: { async addListener() { return { remove: async () => {} }; } },
    foregroundSync: { current: () => new Promise(() => {}) },
    pending: { current: false },
    actionVersion: { current: 0 },
    securityBlocked: { current: false },
    activity: { current: { foreground: true, generation: 0 } },
    latest,
    awaitingForegroundSync: awaitingRef,
    setState: next => { state = typeof next === 'function' ? next(state) : next; },
    setWritesReady: value => { writesReady = value; },
    setAwaitingForegroundSync: value => {
      awaitingRef.current = value;
      awaitingForegroundSync = value;
    },
    setMessage: () => {},
    blockSecurityError: () => false,
    setTimeoutFn: (_cb, ms) => { scheduledDelays.push(ms); return scheduledDelays.length as unknown as ReturnType<typeof setTimeout>; },
    clearTimeoutFn: () => {},
  });

  await flush();
  // phase === 'offline' DOES schedule retry.
  assert.deepEqual(scheduledDelays, [800]);

  // Trigger resumeSyncNeeded then immediately drop offline -> awaitingForegroundSync must clear!
  connectionHandler!({ phase: 'connected', connectionVersion: 2, origin: 'https://pc.local:4546', resumeSyncNeeded: true });
  assert.equal(awaitingForegroundSync, true);
  assert.equal(writesReady, false);

  connectionHandler!({ phase: 'offline', connectionVersion: 3, origin: 'https://pc.local:4546' });
  assert.equal(awaitingForegroundSync, false);
  assert.equal(writesReady, false);

  // Switch connectResult to 'connecting' and refresh -> must NOT add a retry timer!
  scheduledDelays.length = 0;
  connectResult = { phase: 'connecting', connectionVersion: 4, origin: 'https://pc.local:4546' };
  session.dispose();

  const session2 = createGatewaySession({
    plugin,
    app: { async addListener() { return { remove: async () => {} }; } },
    foregroundSync: { current: async () => {} },
    pending: { current: false },
    actionVersion: { current: 0 },
    securityBlocked: { current: false },
    activity: { current: { foreground: true, generation: 0 } },
    latest: { current: undefined },
    awaitingForegroundSync: { current: false },
    setState: () => {},
    setWritesReady: () => {},
    setAwaitingForegroundSync: () => {},
    setMessage: () => {},
    blockSecurityError: () => false,
    setTimeoutFn: (_cb, ms) => { scheduledDelays.push(ms); return scheduledDelays.length as unknown as ReturnType<typeof setTimeout>; },
    clearTimeoutFn: () => {},
  });
  await flush();
  assert.deepEqual(scheduledDelays, []);
  session2.dispose();
});

test('outbox resets attempted only for definite pre-send transient errors and never after attemptedBefore or uncertain errors', () => {
  const mkItem = (id: string, attempted = true): OutboxItem => ({
    id,
    ref: { gateway: 'https://pc.local:4546', provider: 'antigravity', conversationId: 'conv-1' },
    intent: { kind: 'message', text: 'hello', images: [], mode: 'idle' },
    createdAt: 1000,
    plan: { route: 'ag', mode: 'idle', revision: 'rev-1' },
    attempted,
  });
  const isValid = (value: unknown): value is OutboxItem => Boolean(value && typeof (value as OutboxItem).id === 'string');

  // 1) Pre-send NOT_SENT with attemptedBefore === false -> resets attempted: false and plan: undefined.
  {
    const storage = memoryStorage();
    const queue = new DurableOutbox<OutboxItem>(storage, 'outbox', isValid);
    const entry = mkItem('op-not-sent', true);
    queue.save([entry]);
    applyOutboxFailure(queue, entry, { code: 'NOT_SENT', message: 'Not sent' }, false, () => {});
    const saved = queue.get()[0];
    assert.equal(saved.attempted, false);
    assert.equal(saved.plan, undefined);
    assert.equal(saved.error, undefined);
    assert.equal(new DurableOutbox<OutboxItem>(storage, 'outbox', isValid).get()[0].attempted, false);
  }

  // 2) Pre-send uppercase OFFLINE with definite: true and no httpStatus resets attempted: false;
  //    server HTTP 503 lowercase 'offline' (or any error with httpStatus) MUST NOT reset attempted!
  {
    const storage = memoryStorage();
    const queue = new DurableOutbox<OutboxItem>(storage, 'outbox', isValid);
    const entry = mkItem('op-OFFLINE', true);
    queue.save([entry]);
    applyOutboxFailure(queue, entry, { code: 'OFFLINE', data: { definite: true }, message: 'Offline' }, false, () => {});
    assert.equal(queue.get()[0].attempted, false);
    assert.equal(queue.get()[0].plan, undefined);
    assert.equal(queue.get()[0].error, undefined);
  }
  for (const serverError of [
    { code: 'offline', data: { definite: true, httpStatus: 503 }, message: 'HTTP 503' },
    { code: 'offline', data: { definite: true }, message: 'HTTP 503' },
    { code: 'OFFLINE', data: { definite: true, httpStatus: 503 }, message: 'HTTP 503' },
  ]) {
    const storage = memoryStorage();
    const queue = new DurableOutbox<OutboxItem>(storage, 'outbox', isValid);
    const entry = mkItem('op-server-503', true);
    queue.save([entry]);
    applyOutboxFailure(queue, entry, serverError, false, () => {});
    assert.equal(queue.get()[0].attempted, true);
    assert.deepEqual(queue.get()[0].plan, entry.plan);
    assert.equal(queue.get()[0].error, undefined);
  }

  // 3) ChatActionError with notSent: true and attemptedBefore === false -> resets attempted: false.
  {
    const storage = memoryStorage();
    const queue = new DurableOutbox<OutboxItem>(storage, 'outbox', isValid);
    const entry = mkItem('op-chat-not-sent', true);
    queue.save([entry]);
    applyOutboxFailure(queue, entry, new ChatActionError('not sent', false, true), false, () => {});
    assert.equal(queue.get()[0].attempted, false);
    assert.equal(queue.get()[0].plan, undefined);
  }

  // 4) OPERATION_UNKNOWN / OFFLINE without definite: true -> NEVER resets attempted!
  for (const error of [
    { code: 'OPERATION_UNKNOWN', data: { definite: false } },
    { code: 'OPERATION_UNKNOWN', data: { definite: true } },
    { code: 'OFFLINE', data: { definite: false } },
    { code: 'OFFLINE' },
    new ChatActionError('uncertain', true, false),
  ]) {
    const storage = memoryStorage();
    const queue = new DurableOutbox<OutboxItem>(storage, 'outbox', isValid);
    const entry = mkItem('op-uncertain', true);
    queue.save([entry]);
    applyOutboxFailure(queue, entry, error, false, () => {});
    assert.equal(queue.get()[0].attempted, true);
    assert.deepEqual(queue.get()[0].plan, entry.plan);
    assert.equal(queue.get()[0].error, undefined);
  }

  // 5) attemptedBefore === true -> NEVER resets attempted even on NOT_SENT or OFFLINE(definite: true)!
  for (const error of [
    { code: 'NOT_SENT' },
    { code: 'OFFLINE', data: { definite: true } },
    new ChatActionError('not sent', false, true),
  ]) {
    assert.equal(isDefinitePreSendRetryable(error, true), false);
    const storage = memoryStorage();
    const queue = new DurableOutbox<OutboxItem>(storage, 'outbox', isValid);
    const entry = mkItem('op-already-attempted', true);
    queue.save([entry]);
    applyOutboxFailure(queue, entry, error, true, () => {});
    assert.equal(queue.get()[0].attempted, true);
    assert.deepEqual(queue.get()[0].plan, entry.plan);
    assert.equal(queue.get()[0].error, undefined);
  }

  // 6) LAN_PIN_MISMATCH -> NEVER retries silently; fails and stops!
  {
    const storage = memoryStorage();
    const queue = new DurableOutbox<OutboxItem>(storage, 'outbox', isValid);
    const entry = mkItem('op-pin-mismatch', true);
    queue.save([entry]);
    applyOutboxFailure(queue, entry, { code: 'LAN_PIN_MISMATCH', data: { definite: true }, message: '证书指纹不符' }, false, () => {});
    assert.equal(queue.get()[0].attempted, true);
    assert.equal(queue.get()[0].error, '证书指纹不符');
  }
});

test('codex conversation skips duplicate readHistory on initial sync.ready while still refreshing on reconnect', () => {
  // Initial open: read() is already in flight (!loaded && readInFlight) -> do NOT trigger second readHistory!
  assert.equal(shouldRefreshHistoryOnSyncReady(false, false, true), false);
  // Real reconnect after loaded -> MUST refresh history even if a read (e.g. loadOlder) is in flight!
  assert.equal(shouldRefreshHistoryOnSyncReady(false, true, false), true);
  assert.equal(shouldRefreshHistoryOnSyncReady(false, true, true), true);
  // Not yet loaded and no read currently in flight -> MUST trigger readHistory!
  assert.equal(shouldRefreshHistoryOnSyncReady(false, false, false), true);
  // Seamless replay (resumed: true) -> never needs full history reload.
  assert.equal(shouldRefreshHistoryOnSyncReady(true, false, false), false);
  assert.equal(shouldRefreshHistoryOnSyncReady(true, true, false), false);
});

test('fast interrupted-read backoff ramps 400 -> 800 -> 1600 -> 3000 and clamps at 3000', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 10].map(attempt => nextInterruptedReadDelay(attempt)),
    [400, 800, 1600, 3000, 3000, 3000],
  );
  // Resets to 400 when attempt resets to 0 on successful read.
  assert.equal(nextInterruptedReadDelay(0), 400);
  assert.equal(isGatewayReadInterrupted({ code: 'OFFLINE' }), true);
  assert.equal(isGatewayReadInterrupted({ code: 'READ_FAILED' }), true);
  assert.equal(isGatewayReadInterrupted({ code: 'NOT_SENT' }), true);
  assert.equal(isGatewayReadInterrupted({ code: 'LAN_PIN_MISMATCH' }), false);
});

test('codex models and defaults memory cache honors 5-minute TTL, scopes, and clear on forget', () => {
  clearCodexModelsMemoryCache();
  const models = parseCodexModels({
    complete: true,
    nextCursor: null,
    generation: 'g1',
    fetchedAt: 0,
    data: [{ id: 'm1', model: 'm1', displayName: 'Model 1', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
  });
  const t0 = 1_000_000;
  writeCachedCodexModels('https://host-a', models, t0);
  writeCachedCodexDefaults(JSON.stringify(['https://host-a', '/repo']), { model: 'm1', effort: 'high' }, t0);

  assert.deepEqual(readCachedCodexModels('https://host-a', t0 + 1000), models);
  assert.equal(readCachedCodexModels('https://host-b', t0 + 1000), undefined);
  assert.deepEqual(
    readCachedCodexDefaults(JSON.stringify(['https://host-a', '/repo']), t0 + CODEX_MODELS_CACHE_TTL_MS - 1),
    { model: 'm1', effort: 'high' },
  );

  // Expires at TTL boundary (5 minutes).
  assert.equal(readCachedCodexModels('https://host-a', t0 + CODEX_MODELS_CACHE_TTL_MS), undefined);
  assert.equal(readCachedCodexDefaults(JSON.stringify(['https://host-a', '/repo']), t0 + CODEX_MODELS_CACHE_TTL_MS), undefined);

  // Clearing on forget removes all cached entries immediately.
  writeCachedCodexModels('https://host-a', models, t0);
  writeCachedCodexDefaults(JSON.stringify(['https://host-a', '/repo']), { model: 'm1', effort: null }, t0);
  clearCodexModelsMemoryCache();
  assert.equal(readCachedCodexModels('https://host-a', t0), undefined);
  assert.equal(readCachedCodexDefaults(JSON.stringify(['https://host-a', '/repo']), t0), undefined);
});

test('antigravity control poll interval is 2500ms while active and 10000ms while idle', () => {
  assert.equal(antigravityControlPollInterval(true), 2500);
  assert.equal(antigravityControlPollInterval(false), 10_000);
});

test('resumeForeground sends sync.resume even when React onlineRef has not yet committed after background reconnect', async () => {
  const sentFrames: Array<Record<string, unknown>> = [];
  const channel = createCodexChannel({
    isOnline: () => false, // Simulates stale React onlineRef before setState commit
    getSelectedId: () => 'thread-bg',
    sendChatFrame: async ({ frame }) => {
      sentFrames.push(JSON.parse(frame) as Record<string, unknown>);
    },
  });
  const resumed = channel.resumeForeground();
  await flush();
  assert.equal(sentFrames.length, 1);
  assert.deepEqual(sentFrames[0], { type: 'sync.resume', epoch: null, after: 0, threadId: 'thread-bg' });
  channel.accept(JSON.stringify({ type: 'server.request.snapshot', requests: [] }));
  channel.accept(JSON.stringify({ type: 'sync.ready', epoch: 'epoch-bg', sequence: 4, resumed: false }));
  await resumed;
  assert.equal(channel.isLive('thread-bg'), true);
});

test('shouldResetChannelForVersion and silent probeLanReturn socket swap (v2 -> v5 while online) disconnect stale state and send fresh sync.resume', async () => {
  assert.equal(shouldResetChannelForVersion(undefined, undefined), false);
  assert.equal(shouldResetChannelForVersion(undefined, 2), false);
  assert.equal(shouldResetChannelForVersion(2, undefined), false);
  assert.equal(shouldResetChannelForVersion(2, 2), false);
  assert.equal(shouldResetChannelForVersion(2, 5), true);
  assert.equal(shouldResetChannelForVersion(5, 2), true);

  const sentFrames: Array<Record<string, unknown>> = [];
  let online = true;
  let suspendAutoWatch = false;
  let connectionVersion: number | undefined = 2;
  let lastConnectionVersion: number | undefined = connectionVersion;

  const channel = createCodexChannel({
    isOnline: () => online,
    getSelectedId: () => 'thread-lan',
    sendChatFrame: async ({ frame }) => {
      sentFrames.push(JSON.parse(frame) as Record<string, unknown>);
    },
  });

  // Mirror useCodexChannel's auto-watch effect behavior.
  const runAutoWatchEffect = () => {
    if (!online) {
      lastConnectionVersion = connectionVersion;
      channel.disconnected();
      return;
    }
    if (shouldResetChannelForVersion(lastConnectionVersion, connectionVersion)) {
      if (suspendAutoWatch && channel.isResumingForeground()) {
        channel.rejectPending();
      } else {
        channel.disconnected();
      }
    }
    lastConnectionVersion = connectionVersion;
    if (shouldAutoWatchChannel(online, true, suspendAutoWatch)) channel.watchSelected();
  };

  // Initial watch on socket v2 becomes live at sequence 12.
  runAutoWatchEffect();
  await flush();
  assert.equal(sentFrames.length, 1);
  assert.deepEqual(sentFrames[0], { type: 'sync.resume', epoch: null, after: 0, threadId: 'thread-lan' });
  channel.accept(JSON.stringify({ type: 'sync.ready', epoch: 'epoch-1', sequence: 12, resumed: false }));
  assert.equal(channel.isLive('thread-lan'), true);

  // Queue a pending read RPC on the old v2 socket that will never get a reply once probeLanReturn swaps sockets.
  const staleRpc = channel.rpc('thread/read', { threadId: 'thread-lan' });
  const staleRpcRejection = assert.rejects(staleRpc, ChatActionError);
  await flush();
  assert.equal(sentFrames.length, 2);
  assert.equal(sentFrames[1].type, 'rpc');

  // Silent socket swap (probeLanReturn): online stays true, connectionVersion jumps 2 -> 5!
  connectionVersion = 5;
  runAutoWatchEffect();
  await flush();

  // Stale RPC from dead v2 socket is rejected immediately and fresh sync.resume is sent on v5!
  await staleRpcRejection;
  assert.equal(channel.isLive('thread-lan'), false);
  assert.equal(sentFrames.length, 3);
  assert.deepEqual(sentFrames[2], { type: 'sync.resume', epoch: 'epoch-1', after: 12, threadId: 'thread-lan' });

  // New socket acknowledges sync.ready -> live again!
  channel.accept(JSON.stringify({ type: 'sync.ready', epoch: 'epoch-1', sequence: 15, resumed: true }));
  assert.equal(channel.isLive('thread-lan'), true);

  // If resumeForeground() is already in flight on a newer socket (v5 -> v7) before React commits,
  // version reset drops stale RPCs without aborting the active resumeForeground().
  const staleBeforeResume = channel.rpc('thread/read', { threadId: 'thread-lan' });
  const staleBeforeResumeRejection = assert.rejects(staleBeforeResume, ChatActionError);
  suspendAutoWatch = true;
  const foregroundResumed = channel.resumeForeground();
  await flush();
  connectionVersion = 7;
  runAutoWatchEffect();
  await staleBeforeResumeRejection;
  channel.accept(JSON.stringify({ type: 'server.request.snapshot', requests: [] }));
  channel.accept(JSON.stringify({ type: 'sync.ready', epoch: 'epoch-2', sequence: 1, resumed: false }));
  await foregroundResumed;
  assert.equal(channel.isLive('thread-lan'), true);
});

test('createGatewaySession does not schedule a 60s JS retention timer on pause and calls resumeConnection on resume', async () => {
  let pauseHandler: (() => void) | undefined;
  let resumeHandler: (() => void) | undefined;
  let state: GatewayState = { phase: 'restoring' };
  let writesReady = false;
  let awaitingForegroundSync = false;
  let resumeConnectionCalls = 0;
  let disconnectCalls = 0;
  const scheduledTimers: number[] = [];

  const plugin: GatewaySessionPlugin = {
    async restorePairing() {
      return { phase: 'offline', origin: 'https://pc.local:4546' };
    },
    async connect() {
      return { phase: 'connected', connectionVersion: 1, origin: 'https://pc.local:4546' };
    },
    async resumeConnection() {
      resumeConnectionCalls++;
      return { phase: 'connected', connectionVersion: 1, origin: 'https://pc.local:4546' };
    },
    async disconnect() {
      disconnectCalls++;
      return { phase: 'offline', origin: 'https://pc.local:4546' };
    },
    async addListener() {
      return { remove: async () => {} };
    },
  };
  const app: GatewaySessionApp = {
    async addListener(event, handler) {
      if (event === 'pause') pauseHandler = handler;
      if (event === 'resume') resumeHandler = handler;
      return { remove: async () => {} };
    },
  };

  const awaitingRef = { current: false };
  const session = createGatewaySession({
    plugin,
    app,
    foregroundSync: { current: async () => {} },
    pending: { current: false },
    actionVersion: { current: 0 },
    securityBlocked: { current: false },
    activity: { current: { foreground: true, generation: 0 } },
    latest: { current: undefined },
    awaitingForegroundSync: awaitingRef,
    setState: next => { state = typeof next === 'function' ? next(state) : next; },
    setWritesReady: value => { writesReady = value; },
    setAwaitingForegroundSync: value => {
      awaitingRef.current = value;
      awaitingForegroundSync = value;
    },
    setMessage: () => {},
    blockSecurityError: () => false,
    setTimeoutFn: (_cb, ms) => { scheduledTimers.push(ms); return scheduledTimers.length as unknown as ReturnType<typeof setTimeout>; },
    clearTimeoutFn: () => {},
  });

  await flush();
  assert.equal(state.phase, 'connected');
  assert.equal(writesReady, true);
  assert.deepEqual(scheduledTimers, []);

  // Background pause must NOT schedule any 60-second JS timer or trigger JS-side disconnect!
  pauseHandler!();
  await flush();
  assert.equal(writesReady, false);
  assert.equal(awaitingForegroundSync, false);
  assert.deepEqual(scheduledTimers, []);
  assert.equal(disconnectCalls, 0);
  assert.equal(state.phase, 'connected');

  // Subsequent resume delegates cleanly to plugin.resumeConnection().
  resumeHandler!();
  await flush();
  assert.equal(resumeConnectionCalls, 1);
  assert.equal(state.phase, 'connected');
  assert.equal(writesReady, true);
  assert.deepEqual(scheduledTimers, []);

  session.dispose();
  assert.equal(disconnectCalls, 1);
});

test('shouldPollClaudeFallback skips polling after WS-triggered reads and triggers after 3000ms active / 8000ms idle', () => {
  const wsReadAt = 10_000;

  // Active conversation (running/waiting): suppressed right after WS read and across old 1500ms window, polls at >= 3000ms.
  assert.equal(shouldPollClaudeFallback(wsReadAt, wsReadAt, true), false);
  assert.equal(shouldPollClaudeFallback(wsReadAt + 1500, wsReadAt, true), false);
  assert.equal(shouldPollClaudeFallback(wsReadAt + 2999, wsReadAt, true), false);
  assert.equal(shouldPollClaudeFallback(wsReadAt + 3000, wsReadAt, true), true);
  assert.equal(shouldPollClaudeFallback(wsReadAt + 5000, wsReadAt, true), true);

  // Idle conversation: suppressed across active threshold and old 7000ms window, polls at >= 8000ms.
  assert.equal(shouldPollClaudeFallback(wsReadAt, wsReadAt, false), false);
  assert.equal(shouldPollClaudeFallback(wsReadAt + 3000, wsReadAt, false), false);
  assert.equal(shouldPollClaudeFallback(wsReadAt + 7000, wsReadAt, false), false);
  assert.equal(shouldPollClaudeFallback(wsReadAt + 7999, wsReadAt, false), false);
  assert.equal(shouldPollClaudeFallback(wsReadAt + 8000, wsReadAt, false), true);
  assert.equal(shouldPollClaudeFallback(wsReadAt + 12_000, wsReadAt, false), true);
});
