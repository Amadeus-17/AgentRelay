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
let routesChanged: () => void;
let clock = Date.now();
let dataDir: string;
let auth: typeof import('./auth.js');
const lanUrls = ['https://192.168.1.12:4547'];
const fingerprint = 'a'.repeat(64);
const routePolicy = { revision: 9, lanEnabled:true, tailscaleEnabled:true, preferred:'lan' as const };
const desktopToken = randomBytes(32).toString('hex');
const desktopHeaders = { 'x-agentrelay-desktop-token': desktopToken };
let phoneReady = true;
let configured = true;
const pairingChange = vi.fn();
const desktopPost = (action: string, body: unknown = {}, headers: Record<string,string> = {}) =>
  post('/api/desktop-workbench/pairing/' + action, body, { ...desktopHeaders, ...headers });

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
  expect(data).toMatchObject({ lanUrls, fingerprint, routePolicy });
  expect(data.code).toMatch(/^[A-Za-z0-9_-]{32}$/);
  return data.code as string;
}

function pair(code: string, install = installId(), headers: Record<string, string> = {}) {
  return post('/api/app/pair', { code }, { 'x-deskduo-install': install, ...headers });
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
  const { desktopPairing, workbenchDeviceKey } = await import('./desktop-pairing.js');
  const { desktopWorkbenchRouter } = await import('./desktop-workbench.js');
  await auth.setPassword('synthetic manager password');
  adminCookie = auth.sessionCookie(auth.issueSession('Windows Chrome/126'), false).split(';')[0]!;
  const generate = QRCode.toDataURL.bind(QRCode);
  vi.spyOn(QRCode, 'toDataURL').mockImplementation((text: string, options?: object) => {
    qrText = text;
    return generate(text, options);
  });
  const app = express();
  // Simulate the encrypted listener in this local HTTP router fixture.
  app.use((req, _res, next) => {
    if (req.get('x-fixture-phone-entry') === 'yes') Object.defineProperty(req, 'secure', { value: true });
    next();
  });
  connections = new SessionConnections();
  const pairing = desktopPairing({
    now: () => clock, codexStatus: () => 'ready',
    entry: () => ({ ready: phoneReady, urls: ['https://device.example.ts.net:4546', 'https://100.64.0.1:4546'], lanUrls, fingerprint, routePolicy, label: 'private fixture' }),
    ownsPhoneSocket: req => req.get('x-fixture-phone-entry') === 'yes',
    recheck: () => { connections.recheck(); pairingChange(); },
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
  });
  routesChanged = () => pairing.workbench.routesChanged!();
  const { appKeyForDevice } = await import('./session-store.js');
  const noRows = async () => ({ data: [], nextCursor: null });
  const unavailable = async () => ({ status: 'unconfigured' as const, label: '', capabilities: {} });
  const workbench = desktopWorkbenchRouter({
    pairing: pairing.workbench, desktopToken, port: 4545, version: 'test', lifetime: new AbortController().signal,
    startedAt: new Date().toISOString(), ownsPhoneSocket: req => req.get('x-fixture-phone-entry') === 'yes',
    isPasswordConfigured: () => configured, readSession: req => auth.readSessionCookie(req.headers.cookie),
    getConnections: () => ({ total:0, web:0, foreground:0, mobile:0, providerRpc:false }),
    getNetworkStatus: () => ({phoneLanReady: phoneReady,lanUrls,tailscaleUrls:[]}),
    getDevices: () => auth.authenticatedDevices().devices.map(row => ({
      ...row, deviceKey:workbenchDeviceKey(row.id,appKeyForDevice(dataDir,row.id)),
    })),
    readRecentLogs: async () => ({files:[],lines:[]}),
    codex: {getStatus:()=> 'offline',list:noRows,history:noRows,getPendingServerRequests:()=>[],getPendingQuestionIds:()=>0},
    antigravity: {statusSnapshot: unavailable,list:noRows,history:noRows,peekBlockers:async()=>({blockers:[]})},
    claude: {statusSnapshot: unavailable,list:noRows,history:noRows},
  });
  pairingChange.mockImplementation(()=>workbench.notifyDeviceChange());
  app.use('/api/desktop-workbench',workbench);
  app.use('/api', apiBoundary((req, res, next) => {
    if (auth.readSessionCookie(req.headers.cookie)) next(); else res.sendStatus(401);
  }));
  app.use(express.json());
  app.use(pairing);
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

beforeEach(() => { clock = Date.now(); configured = true; phoneReady = true; pairingChange.mockClear(); });
it('returns new addresses over the authenticated phone entry only', async () => {
  expect((await fetch(url + '/api/app/routes')).status).toBe(401);
  const response = await pair(await offer());
  const headers = { cookie: cookie(response) };
  expect((await fetch(url + '/api/app/routes', { headers })).status).toBe(403);
  const authenticated = await fetch(url + '/api/app/routes', { headers: { ...headers, 'x-fixture-phone-entry': 'yes' } });
  expect(authenticated.status).toBe(200);
  expect(await authenticated.json()).toMatchObject({ lanUrls, fingerprint, routePolicy });
});
afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  connections?.dispose();
  for (const client of webSockets?.clients ?? []) client.terminate();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe('local workbench and web share the one-time pairing service', () => {
  const snapshot = async () => {
    const r=await fetch(url+'/api/desktop-workbench/snapshot',{headers:desktopHeaders});
    expect(r.status).toBe(200);
    return await r.json();
  };
  async function issue(){
    const r=await desktopPost('offer');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const data=await r.json();
    expect(Object.keys(data).sort()).toEqual(['expiresAt','image','offerId','ok']);
    expect(data.image).toMatch(/^data:image\/png;base64,/);
    expect(data.offerId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(data.expiresAt).toBe(clock + 600000);
    const pairing=JSON.parse(qrText);
    expect(JSON.stringify(data)).not.toContain(pairing.code);
    expect(qrText).not.toContain(data.offerId);
    expect(pairing).toMatchObject({v:1,lanUrls,fingerprint,routePolicy});
    expect(qrText.length).toBeLessThanOrEqual(2048);
    return {code:pairing.code, offerId:data.offerId, expiresAt:data.expiresAt};
  }
  async function query(offerId:string,state:string,verb='status'){
    const r=await desktopPost(verb,{offerId});
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual({ok:true,state,...(state==='active'?{expiresAt:clock+600000}:{})});
  }
  it('invalidates old QR credentials on a route change without affecting future pairings', async () => {
    const previous = await issue();
    routesChanged();
    await query(previous.offerId, 'replaced');
    expect((await pair(previous.code)).status).toBe(410);
    const next = await issue();
    await query(next.offerId, 'active');
    expect((await pair(next.code)).status).toBe(200);
  });

  it('keeps plaintext, handles and device keys out of unauthorized surfaces, including same-origin browser requests', async()=>{
    const {code,offerId}=await issue();
    for(const [path,data] of [['offer',{}],['status',{offerId}],['cancel',{offerId}],['revoke',{id:'0'.repeat(64)}]] as const) {
      for(const rejected of [
        await post('/api/desktop-workbench/pairing/'+path,data),
        await post('/api/desktop-workbench/pairing/'+path,data,{cookie:adminCookie,...origin()}),
        await desktopPost(path,data,origin()),
        await desktopPost(path,data,{'x-fixture-phone-entry':'yes'}),
        await desktopPost(path,data,{'x-forwarded-host':'forwarded.invalid'}),
        await desktopPost(path,data,{'x-real-ip':'192.0.2.2'}),
        await desktopPost(path,data,{'x-agentrelay-desktop-token':'bad'}),
      ]){
        expect([401,403]).toContain(rejected.status);
        expect(Object.keys(await rejected.json()).sort()).toEqual(['code','error','ok']);
      }
    }
    expect((await post('/deskduo/offer',{}, {...desktopHeaders,...origin()})).status).toBe(401);
    expect((await fetch(url+'/deskduo/state',{headers:desktopHeaders})).status).toBe(401);
    const state=await (await fetch(url+'/deskduo/state',{headers:{cookie:adminCookie}})).text();
    expect(state).not.toContain(code);
    expect(state).not.toContain(offerId);
    expect(state).not.toContain('deviceKey');
    await query(offerId,'active');
    const client=cookie(await pair(code));
    expect((await desktopPost('offer',{},{cookie:client})).status).toBe(403);
    expect((await post('/deskduo/revoke',{id:'1'.repeat(64)},{cookie:client,...origin()})).status).toBe(403);
    await query(offerId,'paired');
  });
  it('requires first-time setup and an active phone endpoint, validates shapes and ignores duplicate cancellation', async()=>{
    configured=false;
    const setup=await desktopPost('offer');
    expect(setup.status).toBe(409);
    expect(await setup.json()).toMatchObject({ok:false,code:'setup_required'});
    configured=true;
    phoneReady=false;
    const network=await desktopPost('offer');
    expect(network.status).toBe(409);
    expect(await network.json()).toMatchObject({ok:false,code:'phone_unavailable'});
    phoneReady=true;
    const current=await issue();
    expect((await desktopPost('offer',{auto:true})).status).toBe(422);
    expect((await desktopPost('status',{offerId:'invalid'})).status).toBe(422);
    expect((await desktopPost('cancel',{offerId:current.offerId,id:'other'})).status).toBe(422);
    expect((await desktopPost('revoke',{id:'bad'})).status).toBe(422);
    expect((await desktopPost('offer',{}, {'content-type':'text/plain'})).status).toBe(415);
    expect((await desktopPost('offer',{large:'x'.repeat(5000)})).status).toBe(413);
    expect((await fetch(url+'/api/desktop-workbench/pairing/offer',{headers:desktopHeaders})).status).toBe(405);
    await query(current.offerId,'active');
    await query(current.offerId,'cancelled','cancel');
    await query(current.offerId,'cancelled','cancel');
    expect((await pair(current.code)).status).toBe(410);
    const next=await issue();
    clock+=600000;
    await query(next.offerId,'expired');
    await query(next.offerId,'expired','cancel');
    expect((await pair(next.code)).status).toBe(410);
  });
  it('one QR can be redeemed once; rotation across web and desktop never lets a stale cancel invalidate the current one', async()=>{
    const a=await issue();
    const web=await offer();
    await query(a.offerId,'replaced','cancel');
    expect((await pair(web)).status).toBe(200);
    const oldWeb=await offer();
    const b=await issue();
    expect((await pair(oldWeb)).status).toBe(401);
    const c=await issue();
    await query(b.offerId,'replaced');
    await query(b.offerId,'replaced','cancel');
    await query(c.offerId,'active');
    expect((await Promise.all([pair(c.code),pair(c.code)])).map(r=>r.status).sort()).toEqual([200,410]);
    await query(c.offerId,'paired');
    await query(c.offerId,'paired','cancel');
    const state=await (await fetch(url+'/deskduo/state',{headers:{cookie:adminCookie}})).json();
    expect(state.offerActive).toBe(false);
  });
  it('a delayed earlier render cannot overwrite a newer desktop QR', async()=>{
    let entered!:()=>void,release!:()=>void;
    const started=new Promise<void>(done=>{entered=done;});
    const unlock=new Promise<void>(done=>{release=done;});
    vi.mocked(QRCode.toDataURL).mockImplementationOnce(async()=>{
      entered(); await unlock;return 'data:image/png;base64,dGVzdA==';
    });
    const first=desktopPost('offer');
    await started;
    const latest=await issue();
    release();
    const stale=await first;
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ok:false,code:'replaced'});
    await query(latest.offerId,'active');
    expect((await pair(latest.code)).status).toBe(200);
  });
  it('uses an opaque stable display key across re-pairing and denies stale revokes; removes only the confirmed device', async()=>{
    const {sessionId,registeredAppKey}=await import('./session-store.js');
    const app=installId();
    const original=cookie(await pair((await issue()).code,app));
    const before=auth.readSessionCookie(original)!.sid;
    const first=(await snapshot()).devices.find((d:{id:string})=>d.id===sessionId(before));
    expect(first.deviceKey).toMatch(/^[a-f0-9]{64}$/);
    expect(first.deviceKey).not.toBe(first.id);
    expect(first.deviceKey).not.toBe(registeredAppKey(dataDir,before));
    const a=cookie(await pair((await issue()).code,app));
    const b=cookie(await pair((await issue()).code));
    const current=auth.readSessionCookie(a)!.sid;
    const after=await snapshot();
    const row=after.devices.find((d:{id:string})=>d.id===sessionId(current));
    expect(row.deviceKey).toBe(first.deviceKey);
    expect(row.id).not.toBe(first.id);
    expect(JSON.stringify(after)).not.toContain(current);
    expect(JSON.stringify(after)).not.toContain(registeredAppKey(dataDir,current)!);
    expect((await desktopPost('revoke',{id:first.id})).status).toBe(404);
    expect((await desktopPost('revoke',{id:first.deviceKey})).status).toBe(404);
    const s=await beginSocket(a);
    try{
      const closed=once(s,'close');
      pairingChange.mockClear();
      const r=await desktopPost('revoke',{id:row.id});
      expect(await r.json()).toEqual({ok:true});
      expect((await closed)[0]).toBe(1008);
      expect(pairingChange).toHaveBeenCalledOnce();
      expect(auth.readSessionCookie(a)).toBeNull();
      expect(auth.readSessionCookie(b)).not.toBeNull();
      expect(auth.readSessionCookie(adminCookie)).not.toBeNull();
      expect((await desktopPost('revoke',{id:row.id})).status).toBe(404);
    } finally { s.terminate(); }
  });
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

  it('registers AgentRelay · iOS for iOS User-Agent while defaulting other mobile pairings to Android', async () => {
    const { sessionId } = await import('./session-store.js');
    const iosResponse = await pair(await offer(), installId(), { 'user-agent': 'AgentRelay-iOS/0.8.3' });
    expect(iosResponse.status).toBe(200);
    const iosCookie = cookie(iosResponse);
    const iosId = sessionId(auth.readSessionCookie(iosCookie)!.sid);

    const defaultResponse = await pair(await offer(), installId());
    expect(defaultResponse.status).toBe(200);
    const defaultId = sessionId(auth.readSessionCookie(cookie(defaultResponse))!.sid);

    const state = await fetch(url + '/deskduo/state', { headers: { cookie: adminCookie } });
    expect(state.status).toBe(200);
    const { devices } = await state.json();
    expect(devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: iosId, name: 'AgentRelay · iOS' }),
      expect.objectContaining({ id: defaultId, name: 'AgentRelay · Android' }),
    ]));

    // Renewing the iOS session with the iOS User-Agent preserves the iOS label.
    const renewed = await post('/api/app/renew', {}, { cookie: iosCookie, 'user-agent': 'AgentRelay-iOS/0.8.3' });
    expect(renewed.status).toBe(200);
    const renewedId = sessionId(auth.readSessionCookie(cookie(renewed))!.sid);
    const afterRenew = await (await fetch(url + '/deskduo/state', { headers: { cookie: adminCookie } })).json();
    expect(afterRenew.devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: renewedId, name: 'AgentRelay · iOS' }),
    ]));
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
    for (const stale of [first, second]) {
      expect((await post('/api/app/renew', {}, { cookie: stale })).status).toBe(401);
    }
    const fourth = cookie(await post('/api/app/renew', {}, { cookie: third }));
    const { appKeyForDevice, registeredAppKey } = await import('./session-store.js');
    const family = registeredAppKey(dataDir, auth.readSessionCookie(fourth)!.sid);
    const device = auth.authenticatedDevices().devices.find(row => appKeyForDevice(dataDir, row.id) === family)!;
    expect((await desktopPost('revoke', { id: device.id })).status).toBe(200);
    for (const stale of [third, fourth]) {
      expect((await post('/api/app/renew', {}, { cookie: stale })).status).toBe(401);
    }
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
