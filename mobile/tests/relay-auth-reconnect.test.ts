import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGatewaySession, type GatewaySessionPlugin } from '../src/gateway-session';
import { handleGatewaySecurityError, RELAY_AUTH_RETRY_MESSAGE, type GatewayState } from '../src/gateway';

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const connectedRelayState: GatewayState = {
  phase: 'connected',
  route: '自建中继',
  routeKind: 'relay',
  origin: 'https://agentrelay.local/',
  hasRelays: true,
  connectionVersion: 2,
};

const savedRelayState: GatewayState = {
  phase: 'offline',
  route: '自建中继',
  routeKind: 'relay',
  origin: 'https://agentrelay.local/',
  hasRelays: true,
  connectionVersion: 1,
};

async function createRelayFixture(options: {
  onConnect: (attempt: number) => Promise<GatewayState>;
  onResume?: (attempt: number) => Promise<GatewayState>;
}) {
  let state: GatewayState = { phase: 'restoring' };
  let writable = false;
  let message = '';
  let connects = 0;
  let resumes = 0;
  const securityBlocked = { current: false };
  const awaiting = { current: false };
  const handlers = {} as Record<'pause' | 'resume', () => void>;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 0;

  const plugin: GatewaySessionPlugin = {
    async restorePairing() {
      return savedRelayState;
    },
    async connect() {
      return options.onConnect(++connects);
    },
    async resumeConnection() {
      if (options.onResume) return options.onResume(++resumes);
      return options.onConnect(++connects);
    },
    async disconnect() {
      return { phase: 'offline' };
    },
    async addListener() {
      return { remove: async () => {} };
    },
  };

  const session = createGatewaySession({
    plugin,
    app: {
      async addListener(name, listener) {
        handlers[name] = listener;
        return { remove: async () => {} };
      },
    },
    pending: { current: false },
    actionVersion: { current: 0 },
    securityBlocked,
    activity: { current: { foreground: true, generation: 0 } },
    latest: { current: undefined },
    awaitingForegroundSync: awaiting,
    setState(next) {
      state = typeof next === 'function' ? next(state) : next;
    },
    setWritesReady(value) {
      writable = value;
    },
    setAwaitingForegroundSync(value) {
      awaiting.current = value;
    },
    setMessage(value) {
      message = value;
    },
    blockSecurityError(error) {
      return handleGatewaySecurityError(error, securityBlocked, value => {
        message = value;
      });
    },
    setTimeoutFn(fn, ms) {
      const id = ++nextTimer;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn(timer) {
      if (timer !== undefined) timers.delete(timer as unknown as number);
    },
  });

  await flush();
  return {
    session,
    handlers,
    status: () => ({
      phase: state.phase,
      writable,
      message,
      securityBlocked: securityBlocked.current,
      connects,
      resumes,
      pendingTimers: timers.size,
    }),
    fireRetry() {
      assert.equal(timers.size, 1);
      const [id, entry] = [...timers][0]!;
      timers.delete(id);
      entry.fn();
    },
  };
}

test('RELAY_AUTH_FAILED surfaces retry message without locking securityBlocked and auto-recovers on retry timer', async () => {
  let authorized = false;
  const f = await createRelayFixture({
    async onConnect() {
      if (!authorized) {
        throw Object.assign(new Error('unauthorized'), { code: 'RELAY_AUTH_FAILED' });
      }
      return connectedRelayState;
    },
  });

  try {
    assert.deepEqual(f.status(), {
      phase: 'offline',
      writable: false,
      message: RELAY_AUTH_RETRY_MESSAGE,
      securityBlocked: false,
      connects: 1,
      resumes: 0,
      pendingTimers: 1,
    });

    // PC restores device access -> retry timer automatically reconnects!
    authorized = true;
    f.fireRetry();
    await flush();

    assert.deepEqual(f.status(), {
      phase: 'connected',
      writable: true,
      message: '',
      securityBlocked: false,
      connects: 2,
      resumes: 0,
      pendingTimers: 0,
    });
  } finally {
    f.session.dispose();
  }
});

test('RELAY_AUTH_FAILED recovers automatically after pause -> resume once PC restores access', async () => {
  let authorized = false;
  const f = await createRelayFixture({
    async onConnect() {
      if (!authorized) {
        throw Object.assign(new Error('unauthorized'), { code: 'RELAY_AUTH_FAILED' });
      }
      return connectedRelayState;
    },
    async onResume() {
      if (!authorized) {
        throw Object.assign(new Error('unauthorized'), { code: 'RELAY_AUTH_FAILED' });
      }
      return connectedRelayState;
    },
  });

  try {
    assert.equal(f.status().phase, 'offline');
    assert.equal(f.status().securityBlocked, false);
    assert.equal(f.status().message, RELAY_AUTH_RETRY_MESSAGE);

    f.handlers.pause();
    await flush();
    assert.equal(f.status().pendingTimers, 0);

    authorized = true;
    f.handlers.resume();
    await flush();

    assert.deepEqual(f.status(), {
      phase: 'connected',
      writable: true,
      message: '',
      securityBlocked: false,
      connects: 1,
      resumes: 1,
      pendingTimers: 0,
    });
  } finally {
    f.session.dispose();
  }
});

test('LAN_PIN_MISMATCH and PAIRING_UPGRADE_REQUIRED keep securityBlocked = true across retry and pause -> resume', async () => {
  for (const code of ['LAN_PIN_MISMATCH', 'PAIRING_UPGRADE_REQUIRED'] as const) {
    let calls = 0;
    const f = await createRelayFixture({
      async onConnect() {
        calls++;
        throw Object.assign(new Error(code), { code });
      },
      async onResume() {
        calls++;
        return connectedRelayState;
      },
    });

    try {
      assert.equal(f.status().phase, 'offline');
      assert.equal(f.status().securityBlocked, true);
      assert.equal(f.status().pendingTimers, 0);
      assert.equal(calls, 1);

      f.handlers.pause();
      await flush();
      f.handlers.resume();
      await flush();

      assert.equal(f.status().phase, 'offline');
      assert.equal(f.status().securityBlocked, true);
      assert.equal(f.status().pendingTimers, 0);
      assert.equal(calls, 1);
    } finally {
      f.session.dispose();
    }
  }
});
