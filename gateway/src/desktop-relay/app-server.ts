import { newMessagePortRpcSession } from 'capnweb';

interface Disposable {
  [Symbol.dispose]?: () => void;
  onRpcBroken?: (callback: (error: unknown) => void) => void;
}

interface NativeAppServer extends Disposable {
  request(input: {
    hostId: string;
    request: { id: string | number; method: string; params?: unknown };
    priority?: string | undefined;
    source?: string | undefined;
    retainResponse?: boolean | undefined;
  }): Promise<unknown>;
  respond(input: {
    hostId: string;
    threadId?: string | undefined;
    response: { id: string | number; result?: unknown; error?: unknown };
  }): Promise<unknown>;
}

interface RawServerRequest {
  id: string | number;
  method: string;
  params: Record<string, unknown>;
  completed?: boolean;
}

interface ThreadStatusRow {
  conversationId?: string;
  threadRuntimeStatus?: { type?: string; activeFlags?: string[] } | null;
}

interface ThreadListState {
  requests?: unknown[];
}

interface RemoteAppServerManager extends Disposable {
  dup?: () => RemoteAppServerManager;
  subscribe(options: Record<string, unknown>): Promise<Disposable> & Disposable;
}

interface AppServerManagersService extends Disposable {
  subscribe(
    hostId: string,
    listener: (state: { status?: string; manager?: RemoteAppServerManager } | null) => void
  ): Promise<Disposable> & Disposable;
}

interface AppServerRequestPayload {
  type: 'mcp-request';
  hostId: string;
  request: { id: string | number; method: string; params?: unknown };
  priority?: string;
  source?: string;
}

interface AppServerRespondPayload {
  type: 'mcp-response';
  hostId: string;
  threadId?: string;
  response: { id: string | number; result?: unknown; error?: unknown };
}

type ManagerRelayEvent =
  | { type: 'mcp-request'; hostId: 'local'; request: RawServerRequest }
  | { type: 'mcp-notification'; hostId: 'local'; method: 'serverRequest/resolved'; params: { threadId?: string; requestId: string | number } };

declare global {
  interface Window {
    electronBridge?: { sendMessageFromView?: (message: unknown) => Promise<unknown> };
    __codexRemoteAppServerRequest?: (payload: AppServerRequestPayload) => Promise<unknown>;
    __codexRemoteAppServerRespond?: (payload: AppServerRespondPayload) => Promise<unknown>;
    __codexRemoteAppServerDispose?: () => void;
    __codexRemoteSyncManagerRequests?: (onEvent: (event: ManagerRelayEvent) => void) => Promise<RawServerRequest[] | null>;
    __codexRemotePendingRequests?: Map<string | number, unknown>;
  }
}

let generation = 0;

function invalidate(gen: number, error: unknown) {
  if (gen === generation && /(?:transport|connection|session|message ?port|socket|rpc).*(?:closed|disconnect|broken|disposed|lost)|ECONNRESET|EPIPE/i.test(String(error))) disposeSession();
}

let activePort: MessagePort | null = null;
let activeHost: (Disposable & { services: { appServer: NativeAppServer | null; appServerManagers?: AppServerManagersService | null } }) | null = null;
let activeService: NativeAppServer | null = null;
let connecting: Promise<NativeAppServer | null> | null = null;
let managerSyncStop: (() => void) | null = null;

function disposeQuietly(target: Disposable | null | undefined): void {
  try { target?.[Symbol.dispose]?.(); } catch { /* ignore */ }
}

function disposeSession(): void {
  generation++;
  try { managerSyncStop?.(); } catch { /* ignore */ }
  managerSyncStop = null;
  disposeQuietly(activeService);
  disposeQuietly(activeHost);
  try { activePort?.close(); } catch { /* ignore */ }
  activeService = null;
  activeHost = null;
  activePort = null;
  connecting = null;
}

function ensureHost(): typeof activeHost {
  if (activeHost) return activeHost;
  const { port1, port2 } = new MessageChannel();
  const host = newMessagePortRpcSession<{ services: { appServer: NativeAppServer | null; appServerManagers?: AppServerManagersService | null } }>(port1);
  activePort = port1;
  activeHost = host as unknown as typeof activeHost;
  window.postMessage({ type: 'connect-app-host', port: port2 }, window.location.origin, [port2]);
  return activeHost;
}

async function getAppServer(): Promise<NativeAppServer | null> {
  if (activeService) return activeService;
  if (connecting) return connecting;
  const gen = generation;
  connecting = Promise.resolve().then(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const host = ensureHost();
      if (!host) return null;
      const service = await Promise.race([
        Promise.resolve(host.services.appServer),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1500); })
      ]);
      clearTimeout(timer);
      if (gen !== generation) return null;
      if (!service) {
        disposeSession();
        return null;
      }
      activeService = service as unknown as NativeAppServer;
      return activeService;
    } catch {
      clearTimeout(timer);
      if (gen === generation) disposeSession();
      return null;
    } finally {
      if (gen === generation) connecting = null;
    }
  });
  return connecting;
}

function validRawRequest(value: unknown): value is RawServerRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const idValid = (typeof candidate.id === 'string' && candidate.id.length > 0 && candidate.id.length <= 1024) ||
    (typeof candidate.id === 'number' && Number.isSafeInteger(candidate.id));
  if (!idValid || typeof candidate.method !== 'string' || !candidate.method) return false;
  if (candidate.completed === true) return false;
  return candidate.params !== null && typeof candidate.params === 'object' && !Array.isArray(candidate.params);
}

function trackSubscription(list: Array<() => void>, sub: (Promise<Disposable> & Disposable) | null | undefined): void {
  if (!sub) return;
  let closed = false;
  let lease: Disposable | null = null;
  const stop = () => {
    if (closed) return;
    closed = true;
    disposeQuietly(lease);
    lease = null;
    disposeQuietly(sub);
  };
  list.push(stop);
  Promise.resolve(sub).then((resolved) => {
    if (closed) disposeQuietly(resolved);
    else lease = resolved;
  }).catch(() => undefined);
}

/**
 * Newer Codex Desktop builds host AppServerManager in the Electron main process
 * behind `host.services.appServerManagers`, so pending approvals/elicitations/user-input
 * requests no longer emit `{ type: 'mcp-request' }` on `window`.
 * Subscribe to the main-process manager for both initial hydration and live updates.
 */
async function syncManagerRequests(onEvent: (event: ManagerRelayEvent) => void): Promise<RawServerRequest[] | null> {
  try { managerSyncStop?.(); } catch { /* ignore */ }
  managerSyncStop = null;
  const gen = generation;
  const host = ensureHost();
  if (!host) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let managers: AppServerManagersService | null = null;
  try {
    managers = await Promise.race([
      Promise.resolve(host.services.appServerManagers ?? null),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1500); })
    ]);
  } catch {
    managers = null;
  } finally {
    clearTimeout(timer);
  }
  if (!managers || gen !== generation) {
    disposeQuietly(managers);
    return null;
  }

  let disposed = false;
  const outerCleanup: Array<() => void> = [];
  let managerCleanup: Array<() => void> = [];
  const cleanupManager = () => {
    for (const fn of managerCleanup.splice(0).reverse()) {
      try { fn(); } catch { /* ignore */ }
    }
  };
  managerSyncStop = () => {
    if (disposed) return;
    disposed = true;
    cleanupManager();
    for (const fn of outerCleanup.splice(0).reverse()) {
      try { fn(); } catch { /* ignore */ }
    }
    disposeQuietly(managers);
  };

  const trackedByThread = new Map<string, Set<string | number>>();
  const trackedById = new Map<string | number, { threadId: string; request: RawServerRequest }>();

  let resolveInitial: ((requests: RawServerRequest[] | null) => void) | null = null;
  const initialPromise = new Promise<RawServerRequest[] | null>((resolve) => {
    resolveInitial = resolve;
    setTimeout(() => {
      if (resolveInitial) {
        const done = resolveInitial;
        resolveInitial = null;
        done(null);
      }
    }, 2500);
  });
  const finishInitial = () => {
    if (!resolveInitial) return;
    const done = resolveInitial;
    resolveInitial = null;
    done([...trackedById.values()].map(entry => entry.request));
  };

  const attachManager = (rawManager: RemoteAppServerManager) => {
    if (disposed || gen !== generation) return;
    cleanupManager();
    const manager = typeof rawManager.dup === 'function' ? rawManager.dup() : rawManager;
    managerCleanup.push(() => disposeQuietly(manager));
    manager.onRpcBroken?.(() => {
      if (!disposed && gen === generation) cleanupManager();
    });

    const inFlight = new Set<string>();
    const rerun = new Set<string>();
    const liveWatchers = new Map<string, () => void>();

    const stopLiveWatch = (threadId: string) => {
      const stop = liveWatchers.get(threadId);
      if (!stop) return;
      liveWatchers.delete(threadId);
      try { stop(); } catch { /* ignore */ }
    };

    const reconcileRequests = (threadId: string, rawRequests: unknown) => {
      if (disposed || gen !== generation) return;
      const active = (Array.isArray(rawRequests) ? rawRequests : []).filter(validRawRequest);
      const nextIds = new Set<string | number>();
      for (const req of active) {
        nextIds.add(req.id);
        const already = trackedById.has(req.id);
        trackedById.set(req.id, { threadId, request: req });
        if (!already) {
          onEvent({ type: 'mcp-request', hostId: 'local', request: req });
        }
      }
      const prevIds = trackedByThread.get(threadId);
      if (prevIds) {
        for (const oldId of prevIds) {
          if (!nextIds.has(oldId)) {
            trackedById.delete(oldId);
            onEvent({
              type: 'mcp-notification',
              hostId: 'local',
              method: 'serverRequest/resolved',
              params: { threadId, requestId: oldId }
            });
          }
        }
      }
      if (nextIds.size > 0) {
        trackedByThread.set(threadId, nextIds);
        ensureLiveWatch(threadId);
      } else {
        trackedByThread.delete(threadId);
        stopLiveWatch(threadId);
      }
    };

    const ensureLiveWatch = (threadId: string) => {
      if (!threadId || disposed || gen !== generation || liveWatchers.has(threadId)) return;
      let closed = false;
      let lease: Disposable | null = null;
      let sub: (Promise<Disposable> & Disposable) | null = null;
      const stop = () => {
        if (closed) return;
        closed = true;
        disposeQuietly(lease);
        lease = null;
        disposeQuietly(sub);
      };
      liveWatchers.set(threadId, stop);
      try {
        sub = manager.subscribe({
          type: 'thread',
          key: { hostId: 'local', threadId },
          field: 'listState',
          listener: (value: ThreadListState | null) => {
            if (closed || disposed || gen !== generation || !value) return;
            reconcileRequests(threadId, value.requests);
          }
        });
        Promise.resolve(sub).then((resolved) => {
          if (closed) disposeQuietly(resolved);
          else lease = resolved;
        }).catch(() => stopLiveWatch(threadId));
      } catch {
        stopLiveWatch(threadId);
      }
    };

    managerCleanup.push(() => {
      for (const threadId of [...liveWatchers.keys()]) stopLiveWatch(threadId);
    });

    const readThreadListState = (threadId: string): Promise<ThreadListState | null> =>
      new Promise((resolve) => {
        if (disposed || gen !== generation) { resolve(null); return; }
        let settled = false;
        let sub: (Promise<Disposable> & Disposable) | null = null;
        let lease: Disposable | null = null;
        const done = (value: ThreadListState | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(readTimer);
          disposeQuietly(lease);
          disposeQuietly(sub);
          resolve(value);
        };
        const readTimer = setTimeout(() => done(null), 2000);
        try {
          sub = manager.subscribe({
            type: 'thread',
            key: { hostId: 'local', threadId },
            field: 'listState',
            listener: (value: ThreadListState | null) => done(value ?? null)
          });
          Promise.resolve(sub).then((resolved) => {
            if (settled) disposeQuietly(resolved);
            else lease = resolved;
          }).catch(() => done(null));
        } catch {
          done(null);
        }
      });

    const syncThread = async (threadId: string): Promise<void> => {
      if (!threadId || disposed || gen !== generation) return;
      if (inFlight.has(threadId)) {
        rerun.add(threadId);
        return;
      }
      inFlight.add(threadId);
      try {
        const state = await readThreadListState(threadId);
        if (disposed || gen !== generation || !state) return;
        reconcileRequests(threadId, state.requests);
      } finally {
        inFlight.delete(threadId);
        if (rerun.delete(threadId) && !disposed && gen === generation) {
          void syncThread(threadId);
        }
      }
    };

    const resolveOne = (threadId: string | undefined, requestId: string | number | undefined) => {
      if (requestId == null || disposed || gen !== generation) return;
      const existing = trackedById.get(requestId);
      const ownerThread = threadId ?? existing?.threadId;
      trackedById.delete(requestId);
      if (ownerThread) {
        const set = trackedByThread.get(ownerThread);
        set?.delete(requestId);
        if (set && set.size === 0) {
          trackedByThread.delete(ownerThread);
          stopLiveWatch(ownerThread);
        }
      }
      onEvent({
        type: 'mcp-notification',
        hostId: 'local',
        method: 'serverRequest/resolved',
        params: { ...(ownerThread ? { threadId: ownerThread } : {}), requestId }
      });
    };

    // 1. Hydrate all threads with waiting flags and reconcile when flags change.
    let initialDone = false;
    trackSubscription(managerCleanup, manager.subscribe({
      type: 'host',
      key: { hostId: 'local' },
      field: 'threadStatuses',
      listener: (rows: ThreadStatusRow[] | null) => {
        if (disposed || gen !== generation) return;
        const candidates = new Set<string>(trackedByThread.keys());
        for (const row of Array.isArray(rows) ? rows : []) {
          if (typeof row?.conversationId === 'string' && row.conversationId &&
              Array.isArray(row.threadRuntimeStatus?.activeFlags) &&
              row.threadRuntimeStatus.activeFlags.length > 0) {
            candidates.add(row.conversationId);
          }
        }
        const tasks = [...candidates].map(id => syncThread(id));
        if (!initialDone) {
          initialDone = true;
          void Promise.allSettled(tasks).finally(finishInitial);
        }
      }
    }));

    // 2. Real-time request & resolution events from Electron main process.
    for (const eventName of ['approval-request', 'mcp-elicitation-request', 'user-input-request'] as const) {
      trackSubscription(managerCleanup, manager.subscribe({
        type: 'event',
        key: { hostId: 'local' },
        event: eventName,
        listener: (payload: { conversationId?: string } | null) => {
          if (typeof payload?.conversationId === 'string' && payload.conversationId) {
            void syncThread(payload.conversationId);
          }
        }
      }));
    }

    trackSubscription(managerCleanup, manager.subscribe({
      type: 'event',
      key: { hostId: 'local' },
      event: 'approval-resolved',
      listener: (payload: { conversationId?: string; requestId?: string | number } | null) => {
        if (payload?.requestId != null) {
          resolveOne(typeof payload.conversationId === 'string' ? payload.conversationId : undefined, payload.requestId);
        }
      }
    }));

    trackSubscription(managerCleanup, manager.subscribe({
      type: 'event',
      key: { hostId: 'local' },
      event: 'turn-completed',
      listener: (payload: { conversationId?: string } | null) => {
        if (typeof payload?.conversationId === 'string' && trackedByThread.has(payload.conversationId)) {
          void syncThread(payload.conversationId);
        }
      }
    }));
  };

  trackSubscription(outerCleanup, managers.subscribe('local', (state) => {
    if (disposed || gen !== generation) return;
    if (state?.status === 'ready' && state.manager) {
      attachManager(state.manager);
    } else if (state && state.status !== 'ready') {
      cleanupManager();
    }
  }));

  return initialPromise;
}

window.__codexRemoteAppServerDispose = disposeSession;
window.__codexRemoteSyncManagerRequests = syncManagerRequests;

window.__codexRemoteAppServerRequest = async (payload) => {
  const service = await getAppServer();
  if (service) {
    const gen = generation;
    // Native results arrive via mcp-response. CDP only waits for dispatch.
    void Promise.resolve().then(() => service.request({
      hostId: payload.hostId,
      request: payload.request,
      ...(payload.priority !== undefined ? { priority: payload.priority } : {}),
      ...(payload.source !== undefined ? { source: payload.source } : {}),
      retainResponse: false
    })).catch(error => {
      invalidate(gen, error);
      window.postMessage({ type: 'mcp-response', hostId: payload.hostId,
        message: { id: payload.request.id, error: { message: String(error) } } }, window.location.origin);
    });
    return;
  }
  if (!window.electronBridge?.sendMessageFromView) {
    throw new Error('Codex Desktop RPC bridge is unavailable.');
  }
  return window.electronBridge.sendMessageFromView(payload);
};

window.__codexRemoteAppServerRespond = async (payload) => {
  const service = await getAppServer();
  if (service) {
    const gen = generation;
    try {
      const out = await service.respond({
        hostId: payload.hostId,
        ...(payload.threadId !== undefined ? { threadId: payload.threadId } : {}),
        response: payload.response
      });
      window.__codexRemotePendingRequests?.delete(payload.response.id);
      return out;
    } catch (error) {
      invalidate(gen, error);
      throw error;
    }
  }
  if (!window.electronBridge?.sendMessageFromView) {
    throw new Error('Codex Desktop RPC bridge is unavailable.');
  }
  const out = await window.electronBridge.sendMessageFromView(payload);
  window.__codexRemotePendingRequests?.delete(payload.response.id);
  return out;
};
