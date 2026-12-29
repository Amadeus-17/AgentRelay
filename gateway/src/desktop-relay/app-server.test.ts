import { afterEach, describe, expect, it, vi } from 'vitest';

const appServerMock = {
  request: vi.fn(async () => ({})),
  respond: vi.fn(async () => ({})),
  [Symbol.dispose]: vi.fn(),
};

type Listener = (value: any) => void;

function createManagerHarness() {
  const hostListeners = new Map<string, Listener[]>();
  const eventListeners = new Map<string, Listener[]>();
  const listStates = new Map<string, { requests: any[] }>();

  const manager = {
    dup() { return manager; },
    onRpcBroken: vi.fn(),
    [Symbol.dispose]: vi.fn(),
    subscribe(options: { type: string; field?: string; event?: string; key?: { threadId?: string }; listener: Listener }) {
      const sub: any = Promise.resolve({ [Symbol.dispose]: vi.fn() });
      sub[Symbol.dispose] = vi.fn();
      if (options.type === 'host' && options.field) {
        const list = hostListeners.get(options.field) ?? [];
        list.push(options.listener);
        hostListeners.set(options.field, list);
        options.listener([]);
      } else if (options.type === 'thread' && options.field === 'listState' && options.key?.threadId) {
        const state = listStates.get(options.key.threadId) ?? { requests: [] };
        queueMicrotask(() => options.listener(state));
      } else if (options.type === 'event' && options.event) {
        const list = eventListeners.get(options.event) ?? [];
        list.push(options.listener);
        eventListeners.set(options.event, list);
      }
      return sub;
    }
  };

  let stateListener: Listener | null = null;
  const appServerManagers = {
    [Symbol.dispose]: vi.fn(),
    subscribe(_hostId: string, listener: Listener) {
      stateListener = listener;
      const sub: any = Promise.resolve({ [Symbol.dispose]: vi.fn() });
      sub[Symbol.dispose] = vi.fn();
      listener({ status: 'ready', manager });
      return sub;
    }
  };

  return {
    appServerManagers,
    setListState(threadId: string, requests: any[]) {
      listStates.set(threadId, { requests });
    },
    emitEvent(name: string, payload: any) {
      for (const fn of eventListeners.get(name) ?? []) fn(payload);
    },
    emitStatuses(rows: any[]) {
      for (const fn of hostListeners.get('threadStatuses') ?? []) fn(rows);
    },
    emitManagerState(state: any) {
      stateListener?.(state);
    }
  };
}

let harness = createManagerHarness();

vi.mock('capnweb', () => ({
  newMessagePortRpcSession: vi.fn(() => ({
    services: {
      appServer: appServerMock,
      appServerManagers: harness.appServerManagers,
    },
    [Symbol.dispose]: vi.fn(),
  })),
}));

describe('desktop-relay app-server manager request sync', () => {
  afterEach(() => {
    (globalThis as any).window?.__codexRemoteAppServerDispose?.();
    vi.resetModules();
  });

  it('keeps delivering live approval/elicitation requests after appServer RPC calls run', async () => {
    harness = createManagerHarness();
    const fakeWindow: any = {
      location: { origin: 'app://-' },
      postMessage: vi.fn(),
      __codexRemotePendingRequests: new Map(),
    };
    (globalThis as any).window = fakeWindow;
    (globalThis as any).MessageChannel = class {
      port1 = { close: vi.fn() };
      port2 = { close: vi.fn() };
    };

    await import('./app-server.js');
    const events: any[] = [];
    const hydrated = await fakeWindow.__codexRemoteSyncManagerRequests((event: any) => events.push(event));
    expect(hydrated).toEqual([]);

    // Trigger getAppServer() via a normal RPC request after syncManagerRequests started.
    await fakeWindow.__codexRemoteAppServerRequest({
      type: 'mcp-request',
      hostId: 'local',
      request: { id: 'codex-remote:1', method: 'thread/list', params: {} },
    });
    expect(appServerMock.request).toHaveBeenCalledTimes(1);

    // Now a brand-new MCP tool approval arrives in the Electron main-process AppServerManager.
    const req1633 = {
      id: 1633,
      method: 'mcpServer/elicitation/request',
      params: { threadId: 't-edge', serverName: 'cua_repl', message: 'Allow Codex to use Microsoft Edge?' },
    };
    harness.setListState('t-edge', [req1633]);
    harness.emitEvent('mcp-elicitation-request', { conversationId: 't-edge', requestId: 1633 });

    await vi.waitFor(() => {
      expect(events).toContainEqual({ type: 'mcp-request', hostId: 'local', request: req1633 });
    });

    // Resolution event clears it cleanly.
    harness.setListState('t-edge', []);
    harness.emitEvent('approval-resolved', { conversationId: 't-edge', requestId: 1633 });
    expect(events).toContainEqual({
      type: 'mcp-notification',
      hostId: 'local',
      method: 'serverRequest/resolved',
      params: { threadId: 't-edge', requestId: 1633 },
    });

    // After dispose, subsequent events are ignored.
    const countBeforeDispose = events.length;
    fakeWindow.__codexRemoteAppServerDispose();
    harness.setListState('t-edge', [{ id: 1634, method: 'mcpServer/elicitation/request', params: { threadId: 't-edge' } }]);
    harness.emitEvent('mcp-elicitation-request', { conversationId: 't-edge', requestId: 1634 });
    await new Promise(r => setTimeout(r, 20));
    expect(events).toHaveLength(countBeforeDispose);
  });
});
