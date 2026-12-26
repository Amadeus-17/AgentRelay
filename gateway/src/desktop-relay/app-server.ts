import { newMessagePortRpcSession } from 'capnweb';

interface NativeAppServer {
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

declare global {
  interface Window {
    electronBridge?: { sendMessageFromView?: (message: unknown) => Promise<unknown> };
    __codexRemoteAppServerRequest?: (payload: AppServerRequestPayload) => Promise<unknown>;
    __codexRemoteAppServerRespond?: (payload: AppServerRespondPayload) => Promise<unknown>;
    __codexRemoteAppServerDispose?: () => void;
  }
}

let generation = 0;

function invalidate(gen: number, error: unknown) {
  if (gen === generation && /(?:transport|connection|session|message ?port|socket|rpc).*(?:closed|disconnect|broken|disposed|lost)|ECONNRESET|EPIPE/i.test(String(error))) disposeSession();
}

let activePort: MessagePort | null = null;
let activeHost: { [Symbol.dispose]?: () => void } | null = null;
let activeService: (NativeAppServer & { [Symbol.dispose]?: () => void }) | null = null;
let connecting: Promise<NativeAppServer | null> | null = null;

function disposeSession(): void {
  generation++;
  try { activeService?.[Symbol.dispose]?.(); } catch { /* ignore */ }
  try { activeHost?.[Symbol.dispose]?.(); } catch { /* ignore */ }
  try { activePort?.close(); } catch { /* ignore */ }
  activeService = null;
  activeHost = null;
  activePort = null;
  connecting = null;
}

async function getAppServer(): Promise<NativeAppServer | null> {
  if (activeService) return activeService;
  if (connecting) return connecting;
  const gen = ++generation;
  connecting = Promise.resolve().then(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { port1, port2 } = new MessageChannel();
      const host = newMessagePortRpcSession<{ services: { appServer: NativeAppServer | null } }>(port1);
      activePort = port1;
      activeHost = host as unknown as { [Symbol.dispose]?: () => void };
      window.postMessage({ type: 'connect-app-host', port: port2 }, window.location.origin, [port2]);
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
      activeService = service as unknown as NativeAppServer & { [Symbol.dispose]?: () => void };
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

window.__codexRemoteAppServerDispose = disposeSession;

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
      return await service.respond({
        hostId: payload.hostId,
        ...(payload.threadId !== undefined ? { threadId: payload.threadId } : {}),
        response: payload.response
      });
    } catch (error) {
      invalidate(gen, error);
      throw error;
    }
  }
  if (!window.electronBridge?.sendMessageFromView) {
    throw new Error('Codex Desktop RPC bridge is unavailable.');
  }
  return window.electronBridge.sendMessageFromView(payload);
};
