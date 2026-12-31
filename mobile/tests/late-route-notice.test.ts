import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGatewaySession, isNativeManagedRouteChange, type GatewaySessionPlugin, type RouteChangedEvent } from '../src/gateway-session';
import { createCodexChannel } from '../src/codex-channel';
import type { GatewayState } from '../src/gateway';

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const healthy: GatewayState = { phase: 'connected', route: 'tailscale', origin: 'pc', connectionVersion: 1 };

async function fixture(
  sync: (ms?: number, signal?: AbortSignal) => Promise<void>,
  opts?: {
    resumeState?: (count: number) => GatewayState;
    onResyncRequired?: () => void;
  },
) {
  let state: GatewayState = { phase: 'restoring' };
  let writable = false, connects = 0, resumes = 0;
  const options: Array<{ reselect?: boolean } | undefined> = [];
  let routeChanged!: (evt: RouteChangedEvent) => void;
  let changed!: (next: GatewayState) => void;
  const awaiting = { current: false };
  const handlers = {} as Record<'pause' | 'resume', () => void>;
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const plugin: GatewaySessionPlugin = {
    async restorePairing() { return { ...healthy, phase: 'offline' }; },
    async connect(connectOpts) { options.push(connectOpts); connects++; return healthy; },
    async resumeConnection() {
      resumes++;
      return opts?.resumeState ? opts.resumeState(resumes) : { ...healthy, resumeSyncNeeded: resumes === 1 };
    },
    async disconnect() { return { phase: 'offline' }; },
    async addListener(name, listener) {
      if (name === 'routeChanged') routeChanged = listener as typeof routeChanged;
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
    onResyncRequired: opts?.onResyncRequired,
    setTimeoutFn(fn) {
      timers.set(++nextTimer, fn);
      return nextTimer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn(timer) { timers.delete(timer as unknown as number); },
  });
  await flush();
  return {
    session, changed, handlers, routeChanged, options,
    status: () => ({ phase: state.phase, writable, syncing: awaiting.current, connects, resumes }),
    retry() {
      assert.equal(timers.size, 1);
      const [id, fn] = [...timers][0]!;
      timers.delete(id); fn();
    },
  };
}

for (const reason of ['lan_upgrade', 'remote_roam_standby', 'roam_timeout_standby']) {
  test('late notification after live native route ' + reason + ' should not force another connect', async () => {
    let syncs = 0;
    const s = await fixture(async () => { syncs++; });
    try {
      s.changed({ ...healthy, phase: 'connected', connectionVersion: 2 });
      const old = s.options.length;
      s.routeChanged({ interrupted: reason !== 'lan_upgrade', reason });
      await flush();
      assert.ok(s.options.slice(old).every(x => x?.reselect !== true));
      assert.equal(s.status().phase, 'connected');
      assert.equal(s.status().writable, true);
      assert.equal(s.status().syncing, false);
      assert.equal(syncs, 1);
    } finally { s.session.dispose(); }
  });
}

test('explicit managedSwitch payload before and after onOpen preserves sync without forced reselect', async () => {
  let syncCalls = 0;
  let activeResumedPhase: GatewayState['phase'] = 'connected';
  let activeResumedVersion = 3;
  const s = await fixture(
    async () => { syncCalls++; },
    {
      resumeState: () => ({
        ...healthy,
        route: 'lan',
        routeKind: 'lan',
        phase: activeResumedPhase,
        connectionVersion: activeResumedVersion,
        resumeSyncNeeded: activeResumedPhase === 'connected',
      }),
    },
  );
  try {
    // Case A: onOpen (v=3, resumeSyncNeeded: true) arrives BEFORE late routeChanged (v=2, managedSwitch: true).
    const before = s.options.length;
    s.changed({
      ...healthy,
      route: 'lan',
      routeKind: 'lan',
      phase: 'connected',
      connectionVersion: 3,
      resumeSyncNeeded: true,
    });
    s.routeChanged({
      interrupted: false,
      reason: 'lan_upgrade',
      reselect: false,
      managedSwitch: true,
      connectionVersion: 2,
    });
    await flush();
    assert.deepEqual(s.options.slice(before), []);
    assert.equal(syncCalls, 1);
    assert.equal(s.status().phase, 'connected');
    assert.equal(s.status().writable, true);

    // Case B: routeChanged (v=4, managedSwitch: true) arrives BEFORE onOpen (v=5) while socket is connecting.
    activeResumedPhase = 'connecting';
    activeResumedVersion = 4;
    s.changed({
      ...healthy,
      route: 'lan',
      routeKind: 'lan',
      phase: 'connecting',
      connectionVersion: 4,
      resumeSyncNeeded: true,
    });
    s.routeChanged({
      interrupted: true,
      reason: 'remote_roam_standby',
      reselect: false,
      managedSwitch: true,
      connectionVersion: 4,
    });
    await flush();
    assert.deepEqual(s.options.slice(before), []);
    assert.equal(s.status().phase, 'connecting');
    assert.equal(s.status().writable, false);

    // Now native replacement socket opens at v=5 with resumeSyncNeeded: true.
    activeResumedPhase = 'connected';
    activeResumedVersion = 5;
    s.changed({
      ...healthy,
      route: 'relay',
      routeKind: 'relay',
      phase: 'connected',
      connectionVersion: 5,
      resumeSyncNeeded: true,
    });
    await flush();
    assert.deepEqual(s.options.slice(before), []);
    assert.equal(syncCalls, 2);
    assert.equal(s.status().phase, 'connected');
    assert.equal(s.status().writable, true);
    assert.equal(s.status().syncing, false);
  } finally { s.session.dispose(); }
});

test('forced routeChanged events still trigger connect({ reselect: true }) and FRAME_TOO_LARGE resync', async () => {
  let resyncNotified = 0;
  const s = await fixture(async () => {}, { onResyncRequired: () => { resyncNotified++; } });
  try {
    assert.equal(isNativeManagedRouteChange({ interrupted: true }), false);
    assert.equal(isNativeManagedRouteChange({ interrupted: true, reason: 'FRAME_TOO_LARGE' }), false);
    assert.equal(isNativeManagedRouteChange({ interrupted: true, reason: 'route_policy', reselect: true }), false);
    assert.equal(isNativeManagedRouteChange({ interrupted: false, reason: 'lan_upgrade', reselect: false, managedSwitch: true }), true);
    assert.equal(typeof createCodexChannel, 'function');

    const beforeLegacy = s.options.length;
    s.routeChanged({ interrupted: true });
    await flush();
    assert.ok(s.options.slice(beforeLegacy).some(x => x?.reselect === true));

    const beforeFrame = s.options.length;
    s.routeChanged({ interrupted: true, reason: 'FRAME_TOO_LARGE', reselect: true, managedSwitch: false });
    await flush();
    assert.equal(resyncNotified, 1);
    assert.ok(s.options.slice(beforeFrame).some(x => x?.reselect === true));
  } finally { s.session.dispose(); }
});
