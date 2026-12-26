import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import QRCode from 'qrcode';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { apiBoundary } from './api-boundary.js';
import { SessionConnections } from './session-connections.js';

let server: Server;
let webSockets: WebSocketServer;
let connections: SessionConnections;
let url: string;
let adminCookie: string;
let qrText: string;
let clock = Date.now();
let dataDir: string;
let auth: typeof import('./auth.js');
const lanUrls = ['https://192.168.1.12:4547'];
const fingerprint = 'a'.repeat(64);

const origin = () => ({ origin: url });
const installId = () => randomBytes(32).toString('base64url');
const cookie = (response: Response) => (response.headers.get('set-cookie') ?? '').split(';')[0]!;
const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url + route, { method: 'POST', headers: { 'content-type': 'application/json',
    ...(route === '/api/app/pair' || route === '/api/app/renew' ? { 'x-fixture-phone-entry': 'yes' } : {}), ...headers }, body: JSON.stringify(body) });

async function offer() {
  const response = await post('/deskduo/offer', {}, { cookie: adminCookie, ...origin() });
  expect(response.status).toBe(200);
  expect((await response.json()).image).toMatch(/^data:image\/png;base64,/);
  const data = JSON.parse(qrText);
  expect(data).toMatchObject({ v: 1, urls: ['https://device.example.ts.net:4546', 'https://100.64.0.1:4546'] });
  expect(data).toMatchObject({ lanUrls, fingerprint });
  expect(data.code).toMatch(/^[A-Za-z0-9_-]{32}$/);
  return data.code as string;
}

function pair(code: string, install = installId()) {
  return post('/api/app/pair', { code }, { 'x-deskduo-install': install });
}

async function beginSocket(credential: string) {
  const sock = new WebSocket(url.replace('http:', 'ws:') + '/ws', { headers: { Cookie: credential } });
  await once(sock, 'open');
  return sock;
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'deskduo-pair-test-'));
  vi.stubEnv('DATA_DIR', dataDir);
  vi.resetModules();
  auth = await import('./auth.js');
  const { desktopPairing } = await import('./desktop-pairing.js');
  await auth.setPassword('synthetic manager password');
  adminCookie = auth.sessionCookie(auth.issueSession('Windows Chrome/126'), false).split(';')[0]!;
  const generate = QRCode.toDataURL.bind(QRCode);
  vi.spyOn(QRCode, 'toDataURL').mockImplementation((text: string, options?: object) => {
    qrText = text;
    return generate(text, options);
  });
  const app = express();
  app.use(express.json());
  // Simulate the encrypted listener in this local HTTP router fixture.
  app.use((req, _res, next) => {
    if (req.get('x-fixture-phone-entry') === 'yes') Object.defineProperty(req, 'secure', { value: true });
    next();
  });
  app.use('/api', apiBoundary((req, res, next) => {
    if (auth.readSessionCookie(req.headers.cookie)) next(); else res.sendStatus(401);
  }));
  connections = new SessionConnections();
  app.use(desktopPairing({
    now: () => clock, codexStatus: () => 'ready',
    entry: () => ({ ready: true, urls: ['https://device.example.ts.net:4546', 'https://100.64.0.1:4546'], lanUrls, fingerprint, label: 'private fixture' }),
    ownsPhoneSocket: req => req.get('x-fixture-phone-entry') === 'yes',
    recheck: () => connections.recheck(),
    version: '0.6.56',
    startedAt: '2026-12-06T00:00:00.000Z',
    connectionSummary: () => ({ total: 3, mobile: 2, web: 1, foreground: 2, providerRpc: true }),
    providerStatus: async () => ({
      codex: { status: 'ready', transport: 'desktop', label: '已连接' },
      antigravity: {
        status: 'ready',
        label: '已连接',
        scope: 'global',
        indexing: false,
        conversationCount: 4,
        runningCount: 1,
        capabilities: { list: true, send: true, images: true, setModel: true, approve: true },
      },
      claude: {
        status: 'ready',
        label: 'WSL 已就绪',
        runtimeLabel: 'WSL · Ubuntu · dev',
        message: 'WSL CLI 与项目已找到。',
        capabilities: { list: true, send: true, approve: true },
      },
    }),
    readRecentLogs: async () => ({
      lines: ['[gateway] started ok', 'Authorization: [redacted]'],
      files: ['server.out.log', 'server.err.log'],
    }),
  }));
  app.get('/api/status', (_req, res) => { res.json({ ok: true }); });
  server = createServer(app);
  webSockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!auth.readSessionCookie(req.headers.cookie)) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    webSockets.handleUpgrade(req, socket, head, ws => {
      connections.add(ws, () => Boolean(auth.readSessionCookie(req.headers.cookie)));
      ws.on('message', () => { if (connections.allowed(ws)) ws.send('confirmed'); });
      ws.on('close', () => connections.delete(ws));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  url = 'http://127.0.0.1:' + address.port;
});

beforeEach(() => { clock = Date.now(); });
it('returns new addresses over the authenticated phone entry only', async () => {
  expect((await fetch(url + '/api/app/routes')).status).toBe(401);
  const response = await pair(await offer());
  const headers = { cookie: cookie(response) };
  expect((await fetch(url + '/api/app/routes', { headers })).status).toBe(403);
  const authenticated = await fetch(url + '/api/app/routes', { headers: { ...headers, 'x-fixture-phone-entry': 'yes' } });
  expect(authenticated.status).toBe(200);
  expect(await authenticated.json()).toMatchObject({ lanUrls, fingerprint });
});
afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  connections?.dispose();
  for (const client of webSockets?.clients ?? []) client.terminate();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe('AgentRelay pairing', () => {
  it('requires a local authenticated operator and rejects forwarded manager calls', async () => {
    const page = await fetch(url + '/deskduo');
    expect(page.status).toBe(200);
    const markup = await page.text();
    expect(markup).toContain('<title>AgentRelay · 接力</title>');
    expect(markup).toContain('<h1>AgentRelay</h1>');
    expect(markup).toContain('用 AgentRelay 安卓 App 扫描此配对二维码');
    expect((await fetch(url + '/deskduo/state')).status).toBe(401);
    const forwarded = await fetch(url + '/deskduo/state', { headers: { cookie: adminCookie, 'x-forwarded-host': 'device.example.ts.net' } });
    expect(forwarded.status).toBe(403);
    expect(await forwarded.json()).toEqual({ error: '请在电脑上直接打开 AgentRelay 管理器。' });
    expect((await post('/deskduo/offer', {}, { cookie: adminCookie, origin: 'https://elsewhere.invalid' })).status).toBe(403);
  });

  it('allows only one simultaneous redemption and issues a secure browser-compatible cookie', async () => {
    const code = await offer();
    const responses = await Promise.all([pair(code), pair(code)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 410]);
    const success = responses.find(response => response.ok)!;
    expect(success.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict; Max-Age=.*; Secure/);
    expect(auth.readSessionCookie(cookie(success))).not.toBeNull();
  });

  it('expires a ten-minute offer without issuing a session', async () => {
    const code = await offer();
    clock += 10 * 60_000;
    expect((await pair(code)).status).toBe(410);
  });

  it('displays the new label for an existing Android pairing without changing the session on disk', async () => {
    const credential = cookie(await pair(await offer()));
    const { sid } = auth.readSessionCookie(credential)!;
    const { sessionId } = await import('./session-store.js');
    const id = sessionId(sid);
    const file = path.join(dataDir, 'authenticated-devices', id + '.json');
    const record = JSON.parse(readFileSync(file, 'utf8'));
    expect(record.name).toBe('AgentRelay · Android');
    const legacy = JSON.stringify({ ...record, name: '双窗 · Android' });
    writeFileSync(file, legacy);

    const state = await fetch(url + '/deskduo/state', { headers: { cookie: adminCookie } });
    const { devices } = await state.json();
    expect(devices).toEqual(expect.arrayContaining([expect.objectContaining({ id, name: 'AgentRelay · Android' })]));
    expect(readFileSync(file, 'utf8')).toBe(legacy);
    expect(auth.readSessionCookie(credential)?.sid).toBe(sid);
    expect((await fetch(url + '/api/status', { headers: { cookie: credential } })).status).toBe(200);
  });

  it('rotates the session and replaces an existing installation on a new scan', async () => {
    const install = installId();
    const first = cookie(await pair(await offer(), install));
    const renewed = await post('/api/app/renew', {}, { cookie: first });
    expect(renewed.status).toBe(200);
    const second = cookie(renewed);
    expect(second).not.toBe(first);
    expect(auth.readSessionCookie(first)).not.toBeNull();
    expect(auth.readSessionCookie(second)).not.toBeNull();
    expect((await post('/api/app/renew', {}, { cookie: first })).status).toBe(200);
    expect((await post('/api/app/renew', {}, { cookie: adminCookie })).status).toBe(401);
    const third = cookie(await pair(await offer(), install));
    expect(auth.readSessionCookie(second)).toBeNull();
    expect(auth.readSessionCookie(third)).not.toBeNull();
  });

  it('closes a revoked device’s live socket and preserves a different device and browser login', async () => {
    const a = cookie(await pair(await offer()));
    const b = cookie(await pair(await offer()));
    const id = auth.readSessionCookie(a)!.sid;
    const { sessionId } = await import('./session-store.js');
    const aSocket = await beginSocket(a);
    const bSocket = await beginSocket(b);
    try {
      const closed = once(aSocket, 'close');
      expect((await post('/deskduo/revoke', { id: sessionId(id) }, { cookie: adminCookie, ...origin() })).status).toBe(200);
      expect((await closed)[0]).toBe(1008);
      expect((await fetch(url + '/api/status', { headers: { cookie: a } })).status).toBe(401);
      const receipt = once(bSocket, 'message');
      bSocket.send('synthetic');
      expect(String((await receipt)[0])).toBe('confirmed');
      expect((await fetch(url + '/api/status', { headers: { cookie: adminCookie } })).status).toBe(200);
    } finally {
      aSocket.terminate();
      bSocket.terminate();
    }
  });

  it('issues a usable cookie on the pinned tailnet HTTPS entry', async () => {
    const response = await post('/api/app/pair', { code: await offer() }, {
      'x-deskduo-install': installId(), 'x-fixture-phone-entry': 'yes',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('HttpOnly; SameSite=Strict');
    expect(response.headers.get('set-cookie')).toContain('; Secure');
    expect(auth.readSessionCookie(cookie(response))).not.toBeNull();
  });

  it('exposes 3-agent telemetry, connection summary, version, startedAt, and hostname on GET /deskduo/state', async () => {
    const response = await fetch(url + '/deskduo/state', { headers: { cookie: adminCookie } });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      codex: 'ready',
      hostname: hostname(),
      version: '0.6.56',
      startedAt: '2026-12-06T00:00:00.000Z',
      connections: { total: 3, mobile: 2, web: 1, foreground: 2, providerRpc: true },
      providers: {
        codex: { status: 'ready', transport: 'desktop', label: '已连接' },
        antigravity: {
          status: 'ready',
          label: '已连接',
          scope: 'global',
          indexing: false,
          conversationCount: 4,
          runningCount: 1,
          capabilities: { list: true, send: true, images: true, setModel: true, approve: true },
        },
        claude: {
          status: 'ready',
          label: 'WSL 已就绪',
          runtimeLabel: 'WSL · Ubuntu · dev',
          message: 'WSL CLI 与项目已找到。',
          capabilities: { list: true, send: true, approve: true },
        },
      },
    });
  });

  it('serves GET /deskduo/logs only to authenticated local web sessions and blocks unauthenticated, mobile, or forwarded callers', async () => {
    expect((await fetch(url + '/deskduo/logs')).status).toBe(401);

    const forwarded = await fetch(url + '/deskduo/logs', {
      headers: { cookie: adminCookie, 'x-forwarded-host': 'device.example.ts.net' },
    });
    expect(forwarded.status).toBe(403);

    const mobileCookie = cookie(await pair(await offer()));
    const fromMobileScope = await fetch(url + '/deskduo/logs', {
      headers: { cookie: mobileCookie },
    });
    expect(fromMobileScope.status).toBe(403);

    const ok = await fetch(url + '/deskduo/logs', { headers: { cookie: adminCookie } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      lines: ['[gateway] started ok', 'Authorization: [redacted]'],
      files: ['server.out.log', 'server.err.log'],
    });
  });

  it('summarizes peer connections and caches Antigravity and Claude status snapshots', async () => {
    const { createPeerHub } = await import('./peer-hub.js');
    const { EventJournal } = await import('./event-journal.js');
    const { QuestionTracker } = await import('./question-tracker.js');
    const { MetadataReader } = await import('./bootstrap.js');
    const { EphemeralChats } = await import('./ephemeral-chats.js');
    const { claudeProvider } = await import('./providers/claude/index.js');
    const { antigravityRouter } = await import('./providers/antigravity/index.js');

    const sessionConns = new SessionConnections();
    const hub = createPeerHub({
      codexBridge: {
        getBinary: () => 'synthetic',
        getStatus: () => 'ready', ensureStarted: async () => {},
        getPendingServerRequests: () => [],
        respondToServerRequest: async () => {},
      },
      eventJournal: new EventJournal(),
      questionTracker: new QuestionTracker(),
      metadataReader: new MetadataReader(async () => ({})),
      workspaceSnapshots: { action: () => {} },
      ephemeralChats: new EphemeralChats(async () => ({})),
      pushNotifications: { watch: () => {} },
      queueDispatcher: { track: () => {} },
      sessionConnections: sessionConns,
      providerRpc: async () => ({}),
    });

    const mkPeer = (readyState = WebSocket.OPEN) => ({
      readyState,
      bufferedAmount: 0,
      send: () => {},
      close: () => {},
    });
    const mobileFg = mkPeer();
    const mobileBg = mkPeer();
    const webFg = mkPeer();
    const closedPeer = mkPeer(WebSocket.CLOSED);

    hub.connectClient(mobileFg, undefined, 'mobile');
    hub.connectClient(mobileBg, undefined, 'mobile');
    await hub.handleClientMessage(mobileBg, JSON.stringify({ type: 'thread.watch', threadId: 't1', background: true }));
    hub.connectClient(webFg, undefined, 'web');
    hub.connectClient(closedPeer, undefined, 'mobile');

    expect(hub.getConnectionSummary()).toEqual({
      total: 3,
      mobile: 2,
      web: 1,
      foreground: 2,
      providerRpc: true,
    });
    sessionConns.dispose();

    const ag = antigravityRouter({
      publish: () => {},
      configPath: path.join(dataDir, 'nonexistent-ag-config.json'),
      polling: false,
    });
    expect(await ag.statusSnapshot()).toMatchObject({
      status: 'unconfigured',
      label: '未启用',
      conversationCount: 0,
      runningCount: 0,
    });

    const statusCalls = vi.fn(async () => ({
      provider: 'claude' as const,
      status: 'ready' as const,
      runtime: { kind: 'wsl' as const, label: 'WSL · Ubuntu · user' },
      message: 'x'.repeat(300),
      capabilities: {
        list: true, history: true, send: true, stop: true, approve: true,
        createConversation: true, resume: true, steer: false as const, queue: false as const, images: false as const,
      },
      defaultPermissionMode: 'default' as const,
    }));
    const claude = claudeProvider({
      dataDir,
      manager: {
        status: statusCalls,
        projects: vi.fn(),
        list: vi.fn(),
        history: vi.fn(),
        file: vi.fn(),
        create: vi.fn(),
        send: vi.fn(),
        respond: vi.fn(),
        stop: vi.fn(),
        release: vi.fn(),
        getOperation: vi.fn(),
        close: vi.fn(async () => {}),
      },
    });
    const [firstSnap, secondSnap] = await Promise.all([claude.statusSnapshot(), claude.statusSnapshot()]);
    expect(statusCalls).toHaveBeenCalledTimes(1);
    expect(firstSnap).toEqual(secondSnap);
    expect(firstSnap).toMatchObject({
      status: 'ready',
      label: 'WSL 已就绪',
      runtimeLabel: 'WSL · Ubuntu · user',
    });
    expect(firstSnap.message).toHaveLength(240);
  });
});
