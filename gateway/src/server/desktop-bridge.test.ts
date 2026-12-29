import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { DesktopBridge } from './desktop-bridge.js';

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(async () => '/* native automation relay fixture */')
}));

it.each([undefined, 125])('uses the bridge command deadline for Runtime.enable (%s)', async timeout => {
  vi.useFakeTimers();
  try {
    const bridge = new DesktopBridge([], timeout);
    const duration = timeout ?? 15_000;
    expect(bridge['commandTimeoutMs']).toBe(duration);
    const close = vi.fn();
    Object.assign(bridge, { socket: { readyState: 1, send: vi.fn(), close } });
    const expired = expect(bridge['call']('Runtime.enable')).rejects.toThrow('timed out');
    vi.advanceTimersByTime(duration - 1);
    expect(close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await expired;
    expect(close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

const sendPrefixes = [
  '(window.__codexRemoteAppServerRequest ?? window.electronBridge.sendMessageFromView)(',
  '(window.__codexRemoteAppServerRespond ?? window.electronBridge.sendMessageFromView)(',
  'window.electronBridge.sendMessageFromView('
];
function extractSentMessage(expression: string): any | null {
  const prefix = sendPrefixes.find(entry => expression.startsWith(entry));
  return prefix ? JSON.parse(expression.slice(prefix.length, -1)) : null;
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function desktop(pendingRequests: unknown[] = [],
  automationReply?: (socket: WebSocket, command: any) => void,
  options: { commandTimeoutMs?: number; responseTimeoutMs?: number; hangRequests?: number;
    ignoreNativeResponses?: boolean; additionalPorts?: number[]; debugPorts?: number[];
    discoveredPorts?: number[] } = {}) {
  const commands: any[] = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/overlay') { res.writeHead(500); res.end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify([
      { type: 'page', url: 'app://-/index.html?initialRoute=%2Favatar-overlay', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/overlay` },
      { type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/main` }
    ]));
  });
  const sockets = new WebSocketServer({ server });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  let client: WebSocket;
  let connected = false;
  let remainingHangs = options.hangRequests ?? 0;
  const relay = (data: unknown) => client.send(JSON.stringify({
    method: 'Runtime.bindingCalled', params: { name: '__codexRemoteRelay', payload: JSON.stringify(data) }
  }));
  sockets.on('connection', (socket) => {
    client = socket;
    socket.on('message', (raw) => {
      const command = JSON.parse(String(raw));
      commands.push(command);
      const expression = command.params?.expression ?? '';
      const isSend = sendPrefixes.some(entry => expression.startsWith(entry));
      if (connected && remainingHangs > 0 && isSend) {
        remainingHangs--;
        return;
      }
      if (expression.includes('window.__codexRemoteAutomationRequest(') && automationReply) {
        automationReply(socket, command); return;
      }
      socket.send(JSON.stringify({ id: command.id, result: { result: {
        value: expression.includes('window.__codexRemotePendingRequests ??=') ? pendingRequests : true
      } } }));
      if (expression.includes('window.__codexRemotePendingRequests ??=')) connected = true;
      const message = extractSentMessage(expression);
      if (message) {
        if (message.type === 'mcp-request' && !options.ignoreNativeResponses) {
          relay({ type: 'mcp-response', message: {
            id: message.request.id,
            ...(message.request.method === 'bad'
              ? { error: { message: 'Native failure', code: -32000,
                data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } } } }
              : { result: { threadId: message.request.params.threadId } })
          } });
        }
      }
    });
  });
  const bridge = new DesktopBridge(options.debugPorts ?? [...(options.additionalPorts ?? []), port],
    options.commandTimeoutMs, options.responseTimeoutMs,
    async () => options.discoveredPorts ?? []);
  cleanup.push(async () => {
    bridge.shutdown();
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => sockets.close(() => server.close(() => resolve())));
  });
  return { bridge, relay, commands, port, raw: (data: string) => client.send(data) };
}

describe('desktop RPC transport', () => {
  it('falls back to the standard debug port when the configured port is stale', async () => {
    const { bridge } = await desktop([], undefined, { additionalPorts: [1] });
    expect(await bridge.connect()).toBe(true);
  });

  it('discovers the current Desktop debug port when fixed ports are stale', async () => {
    const fixture = await desktop();
    const bridge = new DesktopBridge([1], 5000, 30_000, async () => [fixture.port]);
    cleanup.push(async () => bridge.shutdown());
    expect(await bridge.connect()).toBe(true);
  });

  it('reconnects after an OPEN DevTools socket stops answering commands', async () => {
    const { bridge } = await desktop([], undefined, { commandTimeoutMs: 100, hangRequests: 1 });
    expect(await bridge.connect()).toBe(true);
    await expect(bridge.request('thread/read', { threadId: 'stale' }))
      .rejects.toThrow('Desktop command timed out: Runtime.evaluate');
    expect(bridge.isConnected()).toBe(false);
    expect(await bridge.connect()).toBe(true);
    expect(await bridge.request('thread/read', { threadId: 'recovered' })).toEqual({ threadId: 'recovered' });
    expect(bridge.isConnected()).toBe(true);
  });

  it('shares one connection for concurrent requests and propagates native errors', async () => {
    const { bridge } = await desktop();
    expect(await Promise.all([bridge.connect(), bridge.connect()])).toEqual([true, true]);
    expect(await bridge.request('thread/read', { threadId: 'other-task' })).toEqual({ threadId: 'other-task' });
    await expect(bridge.request('bad', {})).rejects.toThrow('Native failure');
    await expect(bridge.request('bad', {})).rejects.toMatchObject({
      code: -32000, data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }
    });
  });

  it('reassembles large native responses without closing the relay', async () => {
    const { bridge, commands, relay } = await desktop([], undefined, { ignoreNativeResponses: true });
    await bridge.connect();
    const pending = bridge.request('thread/read', { threadId: 'large-history' });
    await vi.waitFor(() => expect(commands.some(command =>
      command.params?.expression?.includes('"method":"thread/read"'))).toBe(true));
    const command = commands.find(entry => entry.params?.expression?.includes('"method":"thread/read"'))!;
    const message = extractSentMessage(command.params.expression);
    const payload = JSON.stringify({ type: 'mcp-response', message: {
      id: message.request.id, result: { threadId: 'large-history', body: 'x'.repeat(2 * 1024 * 1024) }
    } });
    const chunkLength = 64 * 1024;
    const total = Math.ceil(payload.length / chunkLength);
    for (let pass = 0; pass < 2; pass++) {
      for (let index = 0; index < total; index++) {
        relay({
          type: 'relay-chunk',
          transferId: 'large-response',
          index,
          total,
          chunk: payload.slice(index * chunkLength, (index + 1) * chunkLength)
        });
      }
    }
    const result = await pending as { threadId: string; body: string };
    expect(result.threadId).toBe('large-history');
    expect(result.body).toHaveLength(2 * 1024 * 1024);
    expect(bridge.isConnected()).toBe(true);
  });

  it('forwards live desktop notifications and retains approvals across client reconnects', async () => {
    const { bridge, relay } = await desktop();
    await bridge.connect();
    const notification = new Promise((resolve) => bridge.once('event', resolve));
    relay({ type: 'mcp-notification', method: 'item/agentMessage/delta', params: { threadId: 't', delta: 'hello' } });
    expect(await notification).toMatchObject({ method: 'item/agentMessage/delta', params: { delta: 'hello' } });
    const approval = new Promise((resolve) => bridge.once('server-request', resolve));
    relay({ type: 'mcp-request', request: { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 't' } } });
    await approval;
    expect(bridge.getPendingServerRequests()).toHaveLength(1);
    await bridge.respondToServerRequest('desktop:7', { decision: 'accept' });
    expect(bridge.getPendingServerRequests()).toEqual([]);
  });

  it('restores pending native approvals when the relay reconnects and removes desktop decisions', async () => {
    const { bridge, relay } = await desktop([
      { id: 8, method: 'item/fileChange/requestApproval', params: { threadId: 't' } }
    ]);
    await bridge.connect();
    expect(bridge.getPendingServerRequests()).toMatchObject([{ requestId: 'desktop:8', params: { threadId: 't' } }]);
    const resolved = new Promise((resolve) => bridge.once('resolved', resolve));
    relay({ type: 'mcp-notification', method: 'serverRequest/resolved', params: { requestId: 8 } });
    expect(await resolved).toBe('desktop:8');
    expect(bridge.getPendingServerRequests()).toEqual([]);
  });

  it('deduplicates repeated pending approvals from manager hydration and live relay frames', async () => {
    const { bridge, relay } = await desktop([
      { id: 1607, method: 'mcpServer/elicitation/request', params: { threadId: 't', serverName: 'cross_agent_reader' } }
    ]);
    const emitted: unknown[] = [];
    bridge.on('server-request', (req) => emitted.push(req));
    await bridge.connect();
    relay({
      type: 'mcp-request',
      request: { id: 1607, method: 'mcpServer/elicitation/request', params: { threadId: 't', serverName: 'cross_agent_reader' } }
    });
    expect(emitted).toHaveLength(1);
    expect(bridge.getPendingServerRequests()).toHaveLength(1);
  });

  it.each(['{', 'null', JSON.stringify({ method: 'Runtime.bindingCalled' }),
    JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: '__codexRemoteRelay', payload: 'null' } })])(
    'disconnects malformed relay frames safely and allows a fresh connection: %s', async frame => {
      const { bridge, raw } = await desktop();
      await bridge.connect();
      raw(frame);
      await vi.waitFor(() => expect(bridge.isConnected()).toBe(false));
      expect(await bridge.connect()).toBe(true);
      expect(await bridge.request('thread/read', { threadId: 'recovered' })).toEqual({ threadId: 'recovered' });
    });

  it.each([
    { action: 'accept', content: {}, _meta: null },
    { action: 'accept', content: {}, _meta: { persist: 'session' } },
    { action: 'decline', content: null, _meta: null }
  ])('preserves a thread-scoped Browser Use response through Desktop (%j)', async result => {
    const method = 'mcpServer/elicitation/request';
    const params = {
      threadId: 't', turnId: null, serverName: 'cua_repl', environmentId: null,
      mode: 'form', requestedSchema: { type: 'object' }, _meta: { persist: 'session' },
      message: 'Allow download from http://127.0.0.1:37337?'
    };
    const { bridge, commands } = await desktop([{ id: 17, method, params }]);
    await bridge.connect();
    expect(bridge.getPendingServerRequests()).toEqual([{ requestId: 'desktop:17', method, params }]);
    await bridge.respondToServerRequest('desktop:17', result);
    const writes = commands.filter(command => command.params?.expression?.includes('"type":"mcp-response"'));
    expect(writes).toHaveLength(1);
    expect(writes[0].params.expression).toContain(JSON.stringify({
      type: 'mcp-response', hostId: 'local', threadId: 't', response: { id: 17, result }
    }));
    expect(bridge.getPendingServerRequests()).toEqual([]);
  });

  it('claims approvals before yielding so concurrent viewers submit only one native response', async () => {
    const { bridge, commands } = await desktop([
      { id: 9, method: 'item/fileChange/requestApproval', params: { threadId: 't' } }
    ]);
    await bridge.connect();
    const results = await Promise.allSettled([
      bridge.respondToServerRequest('desktop:9', { decision: 'accept' }),
      bridge.respondToServerRequest('desktop:9', { decision: 'accept' })
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(commands.filter(command => command.params?.expression?.includes('"type":"mcp-response"'))).toHaveLength(1);
  });

  it('does not repeat an approval whose acknowledgement was lost after reconnect', async () => {
    const { bridge, commands } = await desktop([
      { id: 10, method: 'item/fileChange/requestApproval', params: { threadId: 't' } }
    ], undefined, { commandTimeoutMs: 50, hangRequests: 1 });
    await bridge.connect();
    await expect(bridge.respondToServerRequest('desktop:10', {})).rejects.toThrow();
    expect(await bridge.connect()).toBe(true);
    await expect(bridge.respondToServerRequest('desktop:10', {})).rejects.toThrow();
    expect(commands.filter(command => command.params?.expression?.includes('"type":"mcp-response"'))).toHaveLength(1);
  });

  it('bounds native response waits and reports an uncertain write without replaying it', async () => {
    const { bridge, commands } = await desktop([], undefined,
      { responseTimeoutMs: 40, ignoreNativeResponses: true });
    await bridge.connect();
    await expect(bridge.request('turn/start', { threadId: 't' })).rejects.toThrow();
    expect(bridge.isConnected()).toBe(false);
    expect(commands.filter(command => command.params?.expression?.includes('"method":"turn/start"'))).toHaveLength(1);
  });

  it('times out a native read without taking down the live event bridge', async () => {
    const { bridge, relay } = await desktop([], undefined, {
      responseTimeoutMs: 40,
      hangRequests: 1
    });
    await bridge.connect();
    await expect(bridge.request('thread/read', { threadId: 'slow-read' }))
      .rejects.toThrow('Desktop native read timed out');
    expect(bridge.isConnected()).toBe(true);
    const notification = new Promise(resolve => bridge.once('event', resolve));
    relay({ type: 'mcp-notification', method: 'item/started',
      params: { threadId: 'slow-read', turnId: 'turn', item: { id: 'user', type: 'userMessage' } } });
    expect(await notification).toMatchObject({ method: 'item/started' });
    expect(await bridge.request('thread/read', { threadId: 'recovered' })).toEqual({ threadId: 'recovered' });
  });

  it('uses the native automation relay and returns unsupported-service errors without fallback', async () => {
    const { bridge, commands } = await desktop([], (socket, command) => socket.send(JSON.stringify({
      id: command.id, result: { result: { value: { ok: false, error: 'Native service unavailable' } } }
    })));
    await bridge.connect();
    await expect(bridge.requestAutomation('list')).rejects.toThrow('Native service unavailable');
    expect(commands.filter(c => c.params?.expression?.includes('window.__codexRemoteAutomationRequest('))).toHaveLength(1);
    expect(commands.some(c => c.params?.expression?.startsWith('window.electronBridge.sendMessageFromView('))).toBe(false);
  });

  it('reports an uncertain write once when the Desktop connection closes', async () => {
    const { bridge, commands } = await desktop([], socket => socket.close());
    await bridge.connect();
    await expect(bridge.requestAutomation('runNow', { id: 'native-1' })).rejects.toThrow('操作结果无法确认');
    expect(commands.filter(c => c.params?.expression?.includes('window.__codexRemoteAutomationRequest('))).toHaveLength(1);
  });
});

describe('Cap’n Web dispatch without the legacy bridge', () => {
  async function setup(services: unknown[]) {
    vi.resetModules();
    const connect = vi.fn(() => ({ services: { appServer: services.shift() } }));
    vi.doMock('capnweb', () => ({ newMessagePortRpcSession: connect }));
    const postMessage = vi.fn();
    vi.stubGlobal('window', { location: { origin: 'app://-' }, postMessage });
    vi.stubGlobal('MessageChannel', class { port1 = { close() {} }; port2 = {}; });
    await import('../desktop-relay/app-server.js');
    const send = (id: number) => window.__codexRemoteAppServerRequest!({
      type: 'mcp-request', hostId: 'local', request: { id, method: 'thread/read' }
    });
    return { send, connect, postMessage };
  }

  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.doUnmock('capnweb'); });

  it('times out a handshake before CDP and retries on the next request', async () => {
    vi.useFakeTimers();
    const request = vi.fn();
    const { send } = await setup([new Promise(() => {}), { request }]);
    const timeout = expect(send(1)).rejects.toThrow(/unavailable/);
    await vi.advanceTimersByTimeAsync(1500);
    await timeout;
    await send(2);
    expect(request).toHaveBeenCalledOnce();
  });

  it('dispatches long requests immediately and isolates RPC errors and stale disconnects', async () => {
    const old = Promise.withResolvers<void>();
    const request = vi.fn().mockReturnValueOnce(old.promise).mockRejectedValueOnce(Error('bad input'))
      .mockRejectedValueOnce(Error('transport disconnected'));
    const next = vi.fn();
    const { send, connect, postMessage } = await setup([{ request }, { request: next }]);
    await send(1);
    await send(2);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'mcp-response', message: expect.objectContaining({ id: 2 })
    }), 'app://-'));
    expect(connect).toHaveBeenCalledOnce();
    await send(3);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(3));
    await send(4);
    old.reject(Error('transport disconnected'));
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(5));
    await send(5);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(2);
  });
});
