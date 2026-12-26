import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import QRCode from 'qrcode';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { apiBoundary } from './api-boundary.js';
import { SessionConnections } from './session-connections.js';
import type { PhoneEntry } from './tailnet-listener.js';

let server: Server;
let webSockets: WebSocketServer;
let connections: SessionConnections;
let url: string;
let adminCookie: string;
let qrText: string;
let relayEntry: PhoneEntry | undefined;
let clock = Date.now();
let dataDir: string;
let auth: typeof import('./auth.js');

const origin = () => ({ origin: url });
const installId = () => randomBytes(32).toString('base64url');
const cookie = (response: Response) => (response.headers.get('set-cookie') ?? '').split(';')[0]!;
const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

async function offer() {
  const response = await post('/deskduo/offer', {}, { cookie: adminCookie, ...origin() });
  expect(response.status).toBe(200);
  expect((await response.json()).image).toMatch(/^data:image\/png;base64,/);
  const data = JSON.parse(qrText);
  expect(data).toMatchObject({ v: 1, urls: ['http://device.example.ts.net:4546', 'http://100.64.0.1:4546'] });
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
  await auth.setPassword(randomBytes(32).toString('hex'));
  adminCookie = auth.sessionCookie(auth.issueSession('Windows Chrome/126'), false).split(';')[0]!;
  const generate = QRCode.toDataURL.bind(QRCode);
  vi.spyOn(QRCode, 'toDataURL').mockImplementation((text: string, options?: object) => {
    qrText = text;
    return generate(text, options);
  });
  const app = express();
  app.set('trust proxy', ['loopback']);
  app.use(express.json());
  app.use('/api', apiBoundary((req, res, next) => {
    if (auth.readSessionCookie(req.headers.cookie)) next(); else res.sendStatus(401);
  }));
  connections = new SessionConnections();
  app.use(desktopPairing({
    now: () => clock, codexStatus: () => 'ready',
    entry: () => relayEntry ?? { ready: true, urls: ['http://device.example.ts.net:4546', 'http://100.64.0.1:4546'], label: 'private fixture' },
    ownsPhoneSocket: req => req.get('x-fixture-phone-entry') === 'yes',
    recheck: () => connections.recheck(),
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

beforeEach(() => { clock = Date.now(); relayEntry = undefined; });
afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  connections?.dispose();
  for (const client of webSockets?.clients ?? []) client.terminate();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe('AgentRelay pairing', () => {
  it('pins the relay in the QR and allows secure app sessions but not forwarded administration', async () => {
    const urls = ['https://192.0.2.1:18443'];
    const pin = 'ab'.repeat(32);
    relayEntry = { ready: true, urls, label: 'relay', certSha256: pin };
    const response = await post('/deskduo/offer', {}, { cookie: adminCookie, ...origin() });
    expect(response.status).toBe(200);
    const payload = JSON.parse(qrText);
    expect(payload).toMatchObject({ v: 1, urls, pin });
    const forwarded = { 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.2' };
    expect((await fetch(url + '/deskduo', { headers: { ...forwarded, cookie: adminCookie } })).status).toBe(403);
    const paired = await post('/api/app/pair', { code: payload.code }, { ...forwarded, 'x-deskduo-install': installId() });
    expect(paired.status).toBe(200);
    expect(paired.headers.get('set-cookie')).toContain('; Secure');
    const renewed = await post('/api/app/renew', {}, { ...forwarded, cookie: cookie(paired) });
    expect(renewed.status).toBe(200);
    expect(renewed.headers.get('set-cookie')).toContain('; Secure');
    expect(auth.readSessionCookie(cookie(renewed))).not.toBeNull();
  });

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
    expect(auth.readSessionCookie(first)).toBeNull();
    expect(auth.readSessionCookie(second)).not.toBeNull();
    expect((await post('/api/app/renew', {}, { cookie: first })).status).toBe(401);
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

  it('issues a usable cookie on the approved tailnet HTTP entry', async () => {
    const response = await post('/api/app/pair', { code: await offer() }, {
      'x-deskduo-install': installId(), 'x-fixture-phone-entry': 'yes',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('HttpOnly; SameSite=Strict');
    expect(response.headers.get('set-cookie')).not.toContain('; Secure');
    expect(auth.readSessionCookie(cookie(response))).not.toBeNull();
  });
});

it('never treats a marked frpc loopback socket as local', async () => {
  const { localSetupRequest, relaySockets } = await import('./request-security.js');
  const req = { socket: { remoteAddress: '127.0.0.1' }, get: () => undefined } as unknown as express.Request;
  expect(localSetupRequest(req)).toBe(true);
  relaySockets.add(req.socket);
  expect(localSetupRequest(req)).toBe(false);
});
