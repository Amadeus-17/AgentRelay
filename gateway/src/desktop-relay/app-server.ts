import { newMessagePortRpcSession, type RpcStub, type RpcTarget } from 'capnweb';

type RequestId = number | string;
type ServerRequest = { id: RequestId; method: string; params: { threadId?: string; turnId?: string; itemId?: string } };
type RequestEvent = { conversationId: string; requestId: RequestId };
type Notification = { method: string; params: Record<string, unknown> };
type ThreadStatusRow = {
  conversationId?: string;
  threadRuntimeStatus?: { type?: string; activeFlags?: string[] } | null;
};
type Answer = {
  threadId: string;
  response: { id: RequestId; result?: { decision?: unknown }; error?: unknown };
};
interface AppServer extends RpcTarget {
  request(input: unknown): unknown;
  respond(input: Answer): unknown;
}
interface Manager extends RpcTarget {
  subscribe(input: unknown): RpcTarget;
  getConversationHistoryMetadata(threadId: string): { requests?: ServerRequest[] } | null;
  replyWithCommandExecutionApprovalDecision(threadId: string, id: RequestId, decision: unknown): void;
  replyWithFileChangeApprovalDecision(threadId: string, id: RequestId, decision: unknown): void;
  replyWithPermissionsRequestApprovalResponse(threadId: string, id: RequestId, result: unknown): void;
  replyWithUserInputResponse(threadId: string, id: RequestId, result: unknown): void;
  replyWithOptionPickerResponse(threadId: string, id: RequestId, result: unknown): void;
  replyWithMcpServerElicitationResponse(threadId: string, id: RequestId, result: unknown): void;
}
type ManagerState = { status: string; manager?: Manager; directPortGeneration?: number };
interface Managers extends RpcTarget {
  open(hostId: string): ManagerState;
  subscribe(hostId: string, listener: (state: ManagerState) => void): RpcTarget;
}
interface Services {
  appServer: AppServer | null;
  appServerManagers: Managers | null;
}
interface DesktopSession {
  request(input: unknown): Promise<void>;
  respond(input: Answer): Promise<void>;
  manages(method: string): boolean;
  close(): void;
}

declare global {
  interface Window {
    __codexRemotePendingRequests: Map<RequestId, ServerRequest>;
    __agentRelayAppServer?: DesktopSession;
    __agentRelayConnect: (forward: (frame: unknown) => void) => Promise<boolean>;
  }
}

// The desktop manager receives the full stream. The window gets a reduced copy
// which can omit deltas, file changes and completed messages.
const managedMethods = new Set([
  'turn/started', 'turn/completed', 'item/started', 'item/completed',
  'item/agentMessage/delta', 'item/plan/delta', 'item/commandExecution/outputDelta',
  'item/fileChange/patchUpdated', 'serverRequest/resolved'
]);

function validServerRequest(value: unknown): value is ServerRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const idValid = (typeof candidate.id === 'string' && candidate.id.length > 0 && candidate.id.length <= 1024) ||
    (typeof candidate.id === 'number' && Number.isSafeInteger(candidate.id));
  if (!idValid || typeof candidate.method !== 'string' || !candidate.method) return false;
  if (candidate.completed === true) return false;
  return candidate.params !== null && typeof candidate.params === 'object' && !Array.isArray(candidate.params);
}

async function pendingRequest(manager: RpcStub<Manager>, threadId: string, id: RequestId) {
  const metadata = await manager.getConversationHistoryMetadata(threadId);
  return metadata?.requests?.find(item => validServerRequest(item) && String(item.id) === String(id) && item.params?.threadId === threadId);
}

async function answerManager(manager: RpcStub<Manager>, service: RpcStub<AppServer>, { threadId, response }: Answer, expected: ServerRequest) {
  const current = await pendingRequest(manager, threadId, response.id);
  if (!current || current.method !== expected.method || threadId !== expected.params.threadId ||
      current.params.turnId !== expected.params.turnId || current.params.itemId !== expected.params.itemId ||
      !response.result || response.error) {
    throw new Error('Desktop approval changed or expired.');
  }
  const { id } = current;
  const { result } = response;
  switch (current.method) {
    case 'item/commandExecution/requestApproval':
      return manager.replyWithCommandExecutionApprovalDecision(threadId, id, result.decision);
    case 'item/fileChange/requestApproval':
      return manager.replyWithFileChangeApprovalDecision(threadId, id, result.decision);
    case 'item/permissions/requestApproval':
      return manager.replyWithPermissionsRequestApprovalResponse(threadId, id, result);
    case 'item/tool/requestUserInput':
      return manager.replyWithUserInputResponse(threadId, id, result);
    case 'item/tool/requestOptionPicker':
      return manager.replyWithOptionPickerResponse(threadId, id, result);
    case 'mcpServer/elicitation/request':
      return manager.replyWithMcpServerElicitationResponse(threadId, id, result);
    default:
      return service.respond({ threadId, response });
  }
}

/**
 * One-shot hydration of pre-existing waiting approvals across threads that were
 * already paused on Desktop before the gateway attached. Bounded so attach never stalls.
 */
async function hydrateWaitingThreads(
  manager: RpcStub<Manager>,
  pending: Map<RequestId, ServerRequest>,
  isClosed: () => boolean,
): Promise<void> {
  const waitingThreads = await new Promise<string[]>((resolve) => {
    let settled = false;
    let lease: Disposable | null = null;
    const finish = (ids: string[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(readTimer);
      try { lease?.[Symbol.dispose]?.(); } catch { /* ignore */ }
      resolve(ids);
    };
    const readTimer = setTimeout(() => finish([]), 1000);
    try {
      const sub = manager.subscribe({
        type: 'host',
        key: { hostId: 'local' },
        field: 'threadStatuses',
        listener: (rows: ThreadStatusRow[] | null) => {
          const ids: string[] = [];
          for (const row of Array.isArray(rows) ? rows : []) {
            if (typeof row?.conversationId === 'string' && row.conversationId &&
                Array.isArray(row.threadRuntimeStatus?.activeFlags) &&
                row.threadRuntimeStatus.activeFlags.length > 0) {
              ids.push(row.conversationId);
            }
          }
          finish(ids);
        },
      });
      Promise.resolve(sub).then((resolved) => {
        if (settled) {
          try { resolved?.[Symbol.dispose]?.(); } catch { /* ignore */ }
        } else {
          lease = resolved;
        }
      }).catch(() => finish([]));
    } catch {
      finish([]);
    }
  });
  if (isClosed() || waitingThreads.length === 0) return;
  await Promise.allSettled(waitingThreads.slice(0, 32).map(async (threadId) => {
    const metadata = await manager.getConversationHistoryMetadata(threadId);
    if (isClosed() || !Array.isArray(metadata?.requests)) return;
    for (const item of metadata.requests) {
      if (validServerRequest(item)) {
        pending.set(item.id, item);
      }
    }
  }));
}

window.__agentRelayConnect = async forward => {
  window.__agentRelayAppServer?.close();
  const { port1, port2 } = new MessageChannel();
  const host = newMessagePortRpcSession<{ services: Services }>(port1);
  const resources: Disposable[] = [];
  const pending = window.__codexRemotePendingRequests;
  const loading = new Map<string, RequestEvent>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    if (window.__agentRelayAppServer?.close === close) delete window.__agentRelayAppServer;
    for (const resource of resources.reverse()) resource[Symbol.dispose]();
    host[Symbol.dispose]();
    port1.close();
  }
  function broken() {
    if (closed) return;
    close();
    forward({ type: 'app-server-disconnected' });
  }
  function watch<T extends Disposable & { onRpcBroken(callback: () => void): void }>(resource: T): T {
    if (closed) { resource[Symbol.dispose](); throw new Error('Desktop host disconnected.'); }
    resources.push(resource);
    resource.onRpcBroken(broken);
    return resource;
  }
  async function attach() {
    const service = await host.services.appServer;
    if (!service) return false;
    watch(service);
    const managers = await host.services.appServerManagers;
    const state = managers ? await watch(managers).open('local') : null;
    const manager = state?.manager ? watch(state.manager) : null;
    if (managers && !manager) return false;

    if (manager && managers) {
      const key = { hostId: 'local' };
      // The window can survive a restart of Desktop's owning App Server.
      // Renegotiate the entire stream instead of keeping the old manager's subscriptions.
      watch(await managers.subscribe('local', next => {
        if (next.status !== 'ready' || next.directPortGeneration !== state?.directPortGeneration) broken();
      }));
      const resolved = (id: RequestId) => {
        if (closed) return;
        loading.delete(String(id));
        const request = pending.get(id) ?? pending.get(String(id));
        if (!request) return;
        forward({ type: 'mcp-notification', hostId: 'local', method: 'serverRequest/resolved',
          params: { threadId: request.params.threadId, requestId: request.id } });
      };
      const onRequest = async (event: RequestEvent) => {
        const { conversationId, requestId } = event;
        const id = String(requestId);
        loading.set(id, event);
        const request = await pendingRequest(manager, conversationId, requestId);
        if (closed || loading.get(id) !== event) return;
        loading.delete(id);
        if (request) forward({ type: 'mcp-request', hostId: 'local', request });
      };
      const notification = ({ method, params }: Notification) => {
        if (closed || !managedMethods.has(method)) return;
        if (method === 'serverRequest/resolved') loading.delete(String(params.requestId));
        forward({ type: 'mcp-notification', hostId: 'local', method, params });
      };
      const subscriptions = [
        manager.subscribe({ type: 'notification', key, methods: [...managedMethods], listener: notification }),
        manager.subscribe({ type: 'event', key, event: 'approval-resolved',
          listener: ({ requestId }: RequestEvent) => resolved(requestId) }),
        ...['approval-request', 'user-input-request', 'mcp-elicitation-request'].map(event =>
          manager.subscribe({ type: 'event', key, event,
            listener: (request: RequestEvent) => { void onRequest(request).catch(broken); } }))
      ];
      await Promise.all(subscriptions.map(async subscription => watch(await subscription)));
      // A saved card may have been handled on Desktop during a gateway restart.
      await Promise.all([...pending.values()].map(async request => {
        const thread = request.params.threadId;
        if (!thread) return;
        const current = await pendingRequest(manager, thread, request.id);
        if (closed || pending.get(request.id) !== request) return;
        if (current) pending.set(request.id, current);
        else pending.delete(request.id);
      }));
      // Also discover pre-existing waiting approvals that paused before gateway first attached.
      await hydrateWaitingThreads(manager, pending, () => closed).catch(() => undefined);
    }

    if (closed) return false;
    window.__agentRelayAppServer = {
      async request(input) {
        const reply = await service.request(input);
        // Routing errors and locally answered reads may return inline instead.
        if (!closed && reply != null) forward(reply);
      },
      async respond(input) {
        const id = input.response.id;
        const request = pending.get(id);
        if (manager) {
          if (!request) throw new Error('Desktop approval is no longer active.');
          await answerManager(manager, service, input, request);
        } else {
          await service.respond(input);
        }
        if (pending.get(id) === request) pending.delete(id);
      },
      manages: method => manager !== null && managedMethods.has(method),
      close
    };
    return true;
  }
  try {
    host.onRpcBroken(broken);
    window.postMessage({ type: 'connect-app-host', port: port2 }, window.location.origin, [port2]);
    const ready = await Promise.race([
      attach(),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 3000); })
    ]);
    if (!ready) close();
    return ready;
  } catch {
    close();
    return false;
  } finally {
    clearTimeout(timer);
  }
};
