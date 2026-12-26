import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { DesktopBridge } from './desktop-bridge.js';

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(async () => '/* native automation relay fixture */')
}));

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function desktop(pendingRequests: unknown[] = [],
  automationReply?: (socket: WebSocket, command: any) => void,
  options: { commandTimeoutMs?: number; responseTimeoutMs?: number; hangRequests?: number;
    ignoreNativeResponses?: boolean; additionalPorts?: number[]; debugPorts?: number[];
    discoveredPorts?: number[]; appServer?: boolean; rejectProbe?: 'app-server' | 'both' } = {}) {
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
  let remainingHangs = options.hangRequests ?? 0;
  const relay = (data: unknown) => client.send(JSON.stringify({
    method: 'Runtime.bindingCalled', params: { name: '__agentRelayDesktop', payload: JSON.stringify(data) }
  }));
  sockets.on('connection', (socket) => {
    client = socket;
    socket.on('message', (raw) => {
      const command = JSON.parse(String(raw));
      commands.push(command);
      const expression = command.params?.expression ?? '';
      const modern = expression.startsWith('window.__agentRelayAppServer.request(');
      const legacy = expression.startsWith('window.electronBridge.sendMessageFromView(');
      const isProbe = expression.includes('"method":"thread/loaded/list"');
      if (!isProbe && remainingHangs > 0 && (modern || legacy || expression.startsWith('window.__agentRelayAppServer.respond('))) {
        remainingHangs--;
        return;
      }
      if (expression.includes('window.__codexRemoteAutomationRequest(') && automationReply) {
        automationReply(socket, command); return;
      }
      socket.send(JSON.stringify({ id: command.id, result: { result: {
        value: expression.includes('window.__codexRemotePendingRequests ??=')
          ? { pending: pendingRequests, appServer: options.appServer ?? false, electron: true } : true
      } } }));
      if (modern || legacy) {
        const message = JSON.parse(expression.slice(expression.indexOf('(') + 1, -1));
        if (isProbe) {
          const rejected = options.rejectProbe === 'both' || modern && options.rejectProbe === 'app-server';
          relay({ type: 'mcp-response', message: {
            id: message.request.id, result: rejected ? {} : { data: [], nextCursor: null }
          } });
        } else if ((modern || message.type === 'mcp-request') && !options.ignoreNativeResponses) {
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
  return { bridge, relay, commands, port, raw: (data: string) => client.send(data),
    exit: () => {
      server.close();
      for (const socket of sockets.clients) socket.terminate();
    } };
}

describe('desktop RPC transport', () => {
  it('uses the app host for reads and approval responses when both APIs exist', async () => {
    const { bridge, commands } = await desktop([
      { id: 42, method: 'item/fileChange/requestApproval', params: { threadId: 'active' } }
    ], undefined, { appServer: true });
    expect(await bridge.connect()).toBe(true);
    expect(await bridge.request('thread/read', { threadId: 'active' })).toEqual({ threadId: 'active' });
    await bridge.respondToServerRequest('desktop:42', { decision: 'decline' });
    const calls = commands.map(c => c.params?.expression ?? '');
    expect(calls.filter(e => e.startsWith('window.__agentRelayAppServer.request('))).toHaveLength(2);
    expect(calls.filter(e => e.startsWith('window.__agentRelayAppServer.respond('))).toHaveLength(1);
    expect(calls.some(e => e.startsWith('window.electronBridge.sendMessageFromView('))).toBe(false);
  });

  it('falls back only during a read-only handshake when a partial app host cannot read', async () => {
    const { bridge, commands } = await desktop([], undefined, { appServer: true, rejectProbe: 'app-server' });
    expect(await bridge.connect()).toBe(true);
    await bridge.request('turn/start', { threadId: 'legacy' });
    const writes = commands.filter(c => c.params?.expression?.includes('"method":"turn/start"'));
    expect(writes).toHaveLength(1);
    expect(writes[0].params.expression).toMatch(/^window\.electronBridge\.sendMessageFromView/);
  });

  it('does not announce ready when only the debugger connects', async () => {
    const { bridge } = await desktop([], undefined, { appServer: true, rejectProbe: 'both' });
    const connected = vi.fn();
    bridge.on('connected', connected);
    expect(await bridge.connect()).toBe(false);
    expect(connected).not.toHaveBeenCalled();
    expect(bridge.isConnected()).toBe(false);
  });

  it('never retries an unacknowledged app host write through Electron', async () => {
    const { bridge, commands } = await desktop([], undefined, {
      appServer: true, responseTimeoutMs: 50, ignoreNativeResponses: true
    });
    expect(await bridge.connect()).toBe(true);
    await expect(bridge.request('turn/start', { threadId: 'current' })).rejects.toThrow('无法确认');
    expect(commands.filter(c => c.params?.expression?.includes('"method":"turn/start"'))).toHaveLength(1);
    expect(bridge.isConnected()).toBe(false);
  });

  it('renegotiates after the app host disconnects while the window remains open', async () => {
    const { bridge, relay } = await desktop([], undefined, { appServer: true });
    expect(await bridge.connect()).toBe(true);
    relay({ type: 'app-server-disconnected' });
    await vi.waitFor(() => expect(bridge.isConnected()).toBe(false));
    expect(await bridge.connect()).toBe(true);
  });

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

  it('rediscovers a replacement desktop after a launcher changes ports, even when the old page still answers', async () => {
    const old = await desktop([], undefined, { appServer: true });
    const next = await desktop([], undefined, { appServer: true });
    let current = old.port;
    const discover = vi.fn(async () => [current]);
    const bridge = new DesktopBridge([], 5000, 30_000, discover);
    cleanup.push(async () => bridge.shutdown());
    expect(await bridge.connect()).toBe(true);
    current = next.port;
    old.relay({ type: 'app-server-disconnected' });
    await vi.waitFor(() => expect(bridge.isConnected()).toBe(false));
    expect(await bridge.connect()).toBe(true);
    expect(discover).toHaveBeenCalledTimes(2);
    await bridge.request('thread/read', { threadId: 'new-desktop' });
    expect(next.commands.some(c => c.params?.expression?.includes('new-desktop'))).toBe(true);
    expect(old.commands.some(c => c.params?.expression?.includes('new-desktop'))).toBe(false);
  });

  it('does not retain a missing port across the next retry; concurrent requests share one discovery', async () => {
    const next = await desktop([], undefined, { appServer: true });
    let available = false;
    const discover = vi.fn(async () => available ? [next.port] : []);
    const bridge = new DesktopBridge([], 5000, 30_000, discover);
    cleanup.push(async () => bridge.shutdown());
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      expect(await bridge.connect()).toBe(false);
      expect(await bridge.connect()).toBe(false);
      expect(discover).toHaveBeenCalledOnce();
      available = true;
      clock.mockReturnValue(now + 3000);
      expect(await Promise.all([bridge.connect(), bridge.connect(), bridge.connect()])).toEqual([true, true, true]);
      expect(discover).toHaveBeenCalledTimes(2);
      expect(await bridge.connect()).toBe(true);
      expect(discover).toHaveBeenCalledTimes(2);
      expect(next.commands.filter(c => c.params?.expression?.includes('"method":"thread/loaded/list"'))).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it('recovers automatically across a launcher stop, a missing port, and a new loopback server', async () => {
    const first = await desktop([], undefined, { appServer: true });
    let ports = [first.port];
    const discover = vi.fn(async () => ports);
    const transport = new DesktopBridge([], 5000, 30_000, discover);
    // Exercise the actual retry timers and transport with synthetic Desktop
    // peers. Nothing in this test discovers or controls a real application.
    vi.doMock('./desktop-bridge.js', () => ({ desktopBridge: transport }));
    vi.doMock('./config.js', () => ({ config: { codexBinary: 'synthetic', codexWorkdir: '/synthetic' } }));
    const { codexBridge: client } = await import('./codex-bridge.js');
    try {
      await client.ensureStarted();
      expect(client.getStatus()).toBe('ready');
      ports = [];
      first.exit();
      await vi.waitFor(() => expect(discover.mock.calls.length).toBeGreaterThan(1), { timeout: 2000 });
      const replacement = await desktop([], undefined, { appServer: true });
      expect(replacement.port).not.toBe(first.port);
      ports = [replacement.port];
      await vi.waitFor(() => expect(client.getStatus()).toBe('offline'), { timeout: 3000 });
      await vi.waitFor(() => expect(client.getStatus()).toBe('ready'), { timeout: 6000 });
      expect(discover).toHaveBeenCalledTimes(3);
      const messages = replacement.commands.filter(c => c.params?.expression?.includes('"method":"thread/loaded/list"'));
      expect(messages).toHaveLength(1);
      expect(replacement.commands.some(c => c.params?.expression?.includes('"method":"turn/start"'))).toBe(false);
      expect(await client.request('thread/read', { threadId: 'recovered' })).toEqual({ threadId: 'recovered' });
    } finally {
      client.shutdown();
      vi.doUnmock('./desktop-bridge.js');
      vi.doUnmock('./config.js');
      vi.resetModules();
    }
  }, 15_000);

  it('does not attach a new socket if shutdown occurs during discovery', async () => {
    const next = await desktop();
    let resolveDiscovery!: (ports: number[]) => void;
    const discovery = new Promise<number[]>(resolve => { resolveDiscovery = resolve; });
    const bridge = new DesktopBridge([], 5000, 30_000, async () => discovery);
    const pending = bridge.connect();
    bridge.shutdown();
    resolveDiscovery([next.port]);
    expect(await pending).toBe(false);
    expect(next.commands).toHaveLength(0);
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
    const message = JSON.parse(command.params.expression.slice(
      'window.electronBridge.sendMessageFromView('.length, -1));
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

  it.each(['{', 'null', JSON.stringify({ method: 'Runtime.bindingCalled' }),
    JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: '__agentRelayDesktop', payload: 'null' } })])(
    'disconnects malformed relay frames safely and allows a fresh connection: %s', async frame => {
      const { bridge, raw } = await desktop();
      await bridge.connect();
      raw(frame);
      await vi.waitFor(() => expect(bridge.isConnected()).toBe(false));
      expect(await bridge.connect()).toBe(true);
      expect(await bridge.request('thread/read', { threadId: 'recovered' })).toEqual({ threadId: 'recovered' });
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
    expect(commands.filter(c => c.params?.expression?.startsWith('window.electronBridge.sendMessageFromView('))
      .map(c => c.params.expression)).toEqual([expect.stringContaining('"method":"thread/loaded/list"')]);
  });

  it('reports an uncertain write once when the Desktop connection closes', async () => {
    const { bridge, commands } = await desktop([], socket => socket.close());
    await bridge.connect();
    await expect(bridge.requestAutomation('runNow', { id: 'native-1' })).rejects.toThrow('操作结果无法确认');
    expect(commands.filter(c => c.params?.expression?.includes('window.__codexRemoteAutomationRequest('))).toHaveLength(1);
  });
});
