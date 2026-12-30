import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import tls, { type TLSSocket } from 'node:tls';
import express from 'express';
import QRCode from 'qrcode';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { phoneApiBoundary } from './access-policy.js';
import { MetadataReader } from './bootstrap.js';
import { allowedDeviceRequest, deviceAccessStore } from './desktop-device-access.js';
import { phonePolicy, type NetworkPreferences } from './desktop-network.js';
import { EphemeralChats } from './ephemeral-chats.js';
import { EventJournal } from './event-journal.js';
import { createPeerHub } from './peer-hub.js';
import { generatePhoneLanIdentity } from './phone-lan.js';
import { QuestionTracker } from './question-tracker.js';
import {
  checkRelayUpgrade,
  createRelayConnector,
  createRelayPhoneGuard,
  type RelayConnector,
  type RelayDeviceEndpoint,
  type RelayPairEndpoint,
} from './relay-connector.js';
import {
  computeRelayMacFromSecret,
  normalizeRelayHost,
  normalizeRelayPort,
  openOuterTls,
  parseRelayAuthReply,
  readRelayLine,
  RELAY_MAX_HANDSHAKE_LINE_BYTES,
  verifyLeafFingerprint,
  writeRelayLine,
} from './relay-protocol.js';
import { createRelayStore } from './relay-store.js';
import { SessionConnections } from './session-connections.js';

interface RelayServerHandle {
  proc: ChildProcess;
  host: string;
  port: number;
  fingerprint: string;
  gatewayId: string;
  gatewaySecret: string;
  dir: string;
  stop: () => Promise<void>;
}

interface InnerHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: <T = Record<string, unknown>>() => T;
}

const RELAY_SCRIPT = path.resolve(import.meta.dirname, '../../../relay/server.py');

async function startPythonRelay(): Promise<RelayServerHandle> {
  const dir = mkdtempSync(path.join(tmpdir(), 'agentrelay-py-relay-'));
  const enrollFile = path.join(dir, 'enroll.json');
  execFileSync(
    'python',
    [RELAY_SCRIPT, '--init-config', dir, '--bind', '127.0.0.1', '--port', '0', '--out-enrollment', enrollFile],
    { stdio: 'pipe', windowsHide: true },
  );
  const enroll = JSON.parse(readFileSync(enrollFile, 'utf8')) as {
    host: string;
    port: number;
    fingerprint: string;
    gatewayId: string;
    gatewaySecret: string;
  };

  const proc = spawn('python', [RELAY_SCRIPT, '--config', path.join(dir, 'config.json'), '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const listenLine = await new Promise<string>((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for relay LISTEN line. stderr=${stderrBuf}`));
    }, 10_000);
    timer.unref();

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        resolve(stdoutBuf.slice(0, nl).trim());
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Relay exited prematurely with code ${code}. stderr=${stderrBuf}`));
    });
  });

  const match = /^LISTEN (\S+) (\d+) ([0-9a-f]{64})$/.exec(listenLine);
  if (!match) {
    proc.kill();
    throw new Error(`Unexpected relay LISTEN line: ${listenLine}`);
  }
  const host = match[1]!;
  const port = Number(match[2]!);
  const fingerprint = match[3]!;
  expect(fingerprint).toBe(enroll.fingerprint);

  const stop = async () => {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill();
      await Promise.race([
        once(proc, 'exit'),
        new Promise(resolve => setTimeout(resolve, 2_000)),
      ]);
    }
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    proc,
    host,
    port,
    fingerprint,
    gatewayId: enroll.gatewayId,
    gatewaySecret: enroll.gatewaySecret,
    dir,
    stop,
  };
}

async function dialRelayStream(params: {
  host: string;
  port: number;
  fingerprint: string;
  gatewayId: string;
  role: 'PAIR' | 'DEVICE';
  subjectId: string;
  secret: string;
}): Promise<{ ok: true; outerSocket: TLSSocket } | { ok: false; code: string }> {
  const conn = await openOuterTls({
    host: params.host,
    port: params.port,
    fingerprint: params.fingerprint,
    allowLoopback: true,
    connectTimeoutMs: 5_000,
    handshakeTimeoutMs: 5_000,
  });
  const sock = conn.socket;
  sock.on('error', () => {});
  const mac = computeRelayMacFromSecret(
    params.secret,
    params.role,
    params.gatewayId,
    params.subjectId,
    conn.nonce,
    conn.fingerprint,
  );
  await writeRelayLine(sock, `AR1 ${params.role} ${params.gatewayId} ${params.subjectId} ${mac}\n`);
  const replyLine = await readRelayLine(sock, RELAY_MAX_HANDSHAKE_LINE_BYTES, 5_000);
  const parsed = parseRelayAuthReply(replyLine);
  if (!parsed || !parsed.ok) {
    sock.destroy();
    return { ok: false, code: parsed && !parsed.ok ? parsed.code : 'protocol_error' };
  }
  return { ok: true, outerSocket: sock };
}

async function openInnerTls(outerSocket: TLSSocket, expectedGatewayFp: string): Promise<TLSSocket> {
  const inner = tls.connect({
    socket: outerSocket,
    servername: 'agentrelay.local',
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3',
    rejectUnauthorized: false,
  });
  inner.on('error', () => {});
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Inner TLS timeout')), 5_000);
    timer.unref();
    inner.once('secureConnect', () => {
      clearTimeout(timer);
      resolve();
    });
    inner.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  expect(verifyLeafFingerprint(inner, expectedGatewayFp)).toBe(true);
  return inner;
}

async function innerHttpRequest(
  innerSocket: TLSSocket,
  opts: { method: 'GET' | 'POST'; path: string; headers?: Record<string, string>; body?: unknown; keepAlive?: boolean },
): Promise<InnerHttpResponse> {
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  return new Promise<InnerHttpResponse>((resolve, reject) => {
    const req = http.request(
      {
        createConnection: () => innerSocket,
        host: '127.0.0.1',
        path: opts.path,
        method: opts.method,
        headers: {
          Host: 'agentrelay.local',
          Connection: opts.keepAlive ? 'keep-alive' : 'close',
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }
            : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: text,
            json: <T = Record<string, unknown>>() => JSON.parse(text) as T,
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function openWebSocketOverInnerTls(
  innerSocket: TLSSocket,
  cookieHeader: string,
): Promise<{ ok: true; ws: WebSocket } | { ok: false; statusCode: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1/ws', {
      createConnection: () => innerSocket,
      headers: {
        Host: 'agentrelay.local',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    } as WebSocket.ClientOptions);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('WebSocket upgrade timed out'));
    }, 5_000);
    timer.unref();
    ws.once('open', () => {
      clearTimeout(timer);
      resolve({ ok: true, ws });
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      res.resume();
      ws.terminate();
      resolve({ ok: false, statusCode: res.statusCode ?? 0 });
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error('Timed out waiting for condition');
}

describe('AR-RELAY/1 gateway end-to-end with real Python relay server', () => {
  let relayServer: RelayServerHandle;
  let dataDir: string;
  let auth: typeof import('./auth.js');
  let sessionStore: typeof import('./session-store.js');
  let relayConnector: RelayConnector;
  let sessionConnections: SessionConnections;
  let peerHub: ReturnType<typeof createPeerHub>;
  let devicePermissions: ReturnType<typeof deviceAccessStore>;
  let wss: WebSocketServer;
  let pairing: ReturnType<(typeof import('./desktop-pairing.js'))['desktopPairing']>;
  let gatewayFingerprint: string;
  let nodeId: string;
  let lastQrText = '';

  const networkPrefs: NetworkPreferences = {
    revision: 1,
    lanEnabled: false,
    tailscaleEnabled: false,
    relayEnabled: true,
    preferred: 'relay',
    discoveryEnabled: false,
  };

  async function issueRelayOnlyQr(): Promise<{ code: string; relays: RelayPairEndpoint[]; fingerprint: string }> {
    const result = await pairing.workbench.offer();
    expect(result.ok).toBe(true);
    const parsed = JSON.parse(lastQrText) as {
      v: number;
      urls: string[];
      lanUrls: string[];
      fingerprint: string;
      relays: RelayPairEndpoint[];
      code: string;
    };
    expect(parsed.v).toBe(1);
    expect(parsed.urls).toEqual([]);
    expect(parsed.lanUrls).toEqual([]);
    expect(parsed.fingerprint).toBe(gatewayFingerprint);
    expect(parsed.relays).toHaveLength(1);
    return { code: parsed.code, relays: parsed.relays, fingerprint: parsed.fingerprint };
  }

  async function pairDeviceOverRelay(): Promise<{
    installId: string;
    cookie: string;
    sid: string;
    deviceHashId: string;
    appKey: string;
    relay: RelayDeviceEndpoint;
    qrCode: string;
    pairEndpoint: RelayPairEndpoint;
  }> {
    const qr = await issueRelayOnlyQr();
    const pairEp = qr.relays[0]!;
    const dial = await dialRelayStream({
      host: pairEp.host,
      port: pairEp.port,
      fingerprint: pairEp.fingerprint,
      gatewayId: pairEp.gatewayId,
      role: 'PAIR',
      subjectId: pairEp.pairId,
      secret: pairEp.pairSecret,
    });
    expect(dial.ok).toBe(true);
    if (!dial.ok) throw new Error(`PAIR dial failed: ${dial.code}`);
    const inner = await openInnerTls(dial.outerSocket, qr.fingerprint);
    try {
      const installId = randomBytes(32).toString('base64url');
      const pairRes = await innerHttpRequest(inner, {
        method: 'POST',
        path: '/api/app/pair',
        headers: { 'x-deskduo-install': installId },
        body: { code: qr.code },
      });
      expect(pairRes.statusCode).toBe(200);
      const setCookie = pairRes.headers['set-cookie'];
      const rawCookie = Array.isArray(setCookie) ? setCookie[0]! : (setCookie ?? '');
      const cookie = rawCookie.split(';')[0]!;
      const body = pairRes.json<{ ok: boolean; relays: RelayDeviceEndpoint[] }>();
      expect(body.ok).toBe(true);
      expect(body.relays).toHaveLength(1);
      const session = auth.readSessionCookie(cookie);
      expect(session).not.toBeNull();
      const appKey = sessionStore.registeredAppKey(dataDir, session!.sid)!;
      expect(appKey).toMatch(/^[0-9a-f]{64}$/);
      return {
        installId,
        cookie,
        sid: session!.sid,
        deviceHashId: sessionStore.sessionId(session!.sid),
        appKey,
        relay: body.relays[0]!,
        qrCode: qr.code,
        pairEndpoint: pairEp,
      };
    } finally {
      inner.destroy();
      dial.outerSocket.destroy();
    }
  }

  beforeAll(async () => {
    relayServer = await startPythonRelay();
    dataDir = mkdtempSync(path.join(tmpdir(), 'agentrelay-gw-relay-e2e-'));
    vi.stubEnv('DATA_DIR', dataDir);
    vi.resetModules();

    auth = await import('./auth.js');
    sessionStore = await import('./session-store.js');
    const { desktopPairing } = await import('./desktop-pairing.js');

    await auth.setPassword('synthetic relay e2e password');
    const generate = QRCode.toDataURL.bind(QRCode);
    vi.spyOn(QRCode, 'toDataURL').mockImplementation((text: string, opts?: object) => {
      lastQrText = text;
      return generate(text, opts);
    });

    const rawIdentity = await generatePhoneLanIdentity(dataDir);
    const cert = new X509Certificate(rawIdentity.cert);
    expect(cert.checkPrivateKey(createPrivateKey(rawIdentity.key))).toBe(true);
    gatewayFingerprint = cert.fingerprint256.replaceAll(':', '').toLowerCase();
    const phoneIdentity = { ...rawIdentity, fingerprint: gatewayFingerprint };

    devicePermissions = deviceAccessStore(dataDir);
    sessionConnections = new SessionConnections();
    const store = createRelayStore(dataDir, undefined, { allowLoopback: true });

    peerHub = createPeerHub({
      codexBridge: {
        getBinary: () => 'synthetic',
        getStatus: () => 'ready',
        ensureStarted: async () => {},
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
      sessionConnections,
      deviceAccess: devicePermissions.get,
    });

    const app = express();
    app.use((req, res, next) => {
      if (!req.headers.cookie) { next(); return; }
      const session = auth.readSessionCookie(req.headers.cookie, req.headers['user-agent']);
      if (session?.scope === 'mobile') {
        const key = sessionStore.registeredAppKey(dataDir, session.sid);
        const access = key ? devicePermissions.get(key) : 'paused';
        if (!allowedDeviceRequest(access, req.method, req.path)) {
          res.status(403).json({ code: access === 'paused' ? 'device_paused' : 'device_readonly' });
          return;
        }
      }
      next();
    });
    app.use(express.json({ limit: '1mb' }));
    app.get('/health', (_req, res) => {
      res.json({ ok: true });
    });

    pairing = desktopPairing({
      codexStatus: () => 'ready',
      recheck: () => sessionConnections.recheck(),
      entry: () => {
        const st = relayConnector.status();
        return {
          urls: [],
          lanUrls: [],
          fingerprint: gatewayFingerprint,
          relayReady: st.relayReady,
          routePolicy: phonePolicy(networkPrefs),
          ready: st.relayReady,
          label: 'relay-only e2e fixture',
        };
      },
      relay: {
        issuePairTickets: ttlMs => relayConnector.issuePairTickets(ttlMs),
        clearPairTickets: opts => relayConnector.clearPairTickets(opts),
        grantDevice: appKey => relayConnector.grantDevice(appKey),
        getDeviceRelays: appKey => relayConnector.getDeviceRelays(appKey),
        getDisabledRelayIds: appKey => relayConnector.getDisabledRelayIds(appKey),
        isPairSocket: req => relayConnector.getMeta(req.socket)?.kind === 'PAIR',
      },
      ownsPhoneSocket: req => relayConnector.owns(req.socket),
    });
    app.use(pairing);

    const phoneApp = express();
    phoneApp.use(
      phoneApiBoundary,
      createRelayPhoneGuard({
        getMeta: socket => relayConnector.getMeta(socket),
        getSessionAppKey: req => {
          const session = auth.readSessionCookie(req.headers.cookie, req.headers['user-agent']);
          if (!session) return { hasSession: false };
          const appKey = sessionStore.registeredAppKey(dataDir, session.sid);
          return { hasSession: true, ...(appKey ? { appKey } : {}) };
        },
      }),
      app,
    );

    wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (ws, req) => {
      const session = auth.readSessionCookie(req.headers.cookie, req.headers['user-agent'])!;
      const appKey = sessionStore.registeredAppKey(dataDir, session.sid);
      const relayMeta = relayConnector.getMeta(req.socket);
      peerHub.connectClient(
        ws,
        () => Boolean(auth.readSessionCookie(req.headers.cookie, req.headers['user-agent'])),
        session.scope ?? 'mobile',
        {
          sid: session.sid,
          ...(appKey ? { appKey } : {}),
          ...(relayMeta ? { transport: '自建中继' as const, relayNodeName: relayMeta.nodeName } : {}),
        },
      );
      ws.on('message', (data) => {
        void peerHub.handleClientMessage(ws, data.toString());
      });
      ws.on('close', () => peerHub.disconnectClient(ws));
    });

    const handlePhoneUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const rejectUpgrade = (statusLine: string) => {
        socket.end(`${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 250).unref();
      };
      const url = new URL(req.url || '/', 'http://agentrelay.local');
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      const relayMeta = relayConnector.getMeta(req.socket);
      if (relayMeta && relayMeta.kind !== 'DEVICE') {
        rejectUpgrade('HTTP/1.1 403 Forbidden');
        return;
      }
      const session = auth.readSessionCookie(req.headers.cookie, req.headers['user-agent']);
      if (!session) {
        rejectUpgrade('HTTP/1.1 401 Unauthorized');
        return;
      }
      const appKey = sessionStore.registeredAppKey(dataDir, session.sid);
      if (relayMeta && !checkRelayUpgrade(relayMeta, appKey).allowed) {
        rejectUpgrade('HTTP/1.1 403 Forbidden');
        return;
      }
      if (!appKey || devicePermissions.get(appKey) === 'paused') {
        rejectUpgrade('HTTP/1.1 403 Forbidden');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    };

    relayConnector = createRelayConnector({
      store,
      phoneIdentity,
      requestListener: phoneApp,
      upgradeHandler: handlePhoneUpgrade,
      getActiveMobileAppKeys: () => auth.getActiveMobileAppKeys(),
      isDevicePaused: appKey => devicePermissions.get(appKey) === 'paused',
      subscribeAuthRevocation: auth.onAuthRevocation,
      allowLoopback: true,
      pingIntervalMs: 5_000,
      pongTimeoutMs: 15_000,
      backoffMinMs: 100,
      backoffMaxMs: 400,
    });

    const saved = relayConnector.saveNode({
      name: 'Test Relay HK',
      host: relayServer.host,
      port: relayServer.port,
      fingerprint: relayServer.fingerprint,
      gatewayId: relayServer.gatewayId,
      gatewaySecret: relayServer.gatewaySecret,
      enabled: true,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error(saved.error);
    nodeId = saved.node.id;

    relayConnector.setEnabled(true);
    await waitForCondition(() => relayConnector.status().relayReady);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    sessionConnections?.dispose();
    for (const client of wss?.clients ?? []) client.terminate();
    if (relayConnector) await relayConnector.close();
    if (relayServer) await relayServer.stop();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it('validates hosts and rejects port 22, invalid hosts, and mismatched outer TLS pins', async () => {
    expect(normalizeRelayPort(22)).toBeNull();
    expect(normalizeRelayPort(443)).toBe(443);
    expect(normalizeRelayHost('relay.example.com')).toBe('relay.example.com');
    expect(normalizeRelayHost('127.0.0.1')).toBeNull();
    expect(normalizeRelayHost('::1')).toBeNull();
    expect(normalizeRelayHost('127.0.0.1', { allowLoopback: true })).toBe('127.0.0.1');
    expect(normalizeRelayHost('::1', { allowLoopback: true })).toBe('::1');
    expect(normalizeRelayHost('0.0.0.0')).toBeNull();
    expect(normalizeRelayHost('224.0.0.1')).toBeNull();
    expect(normalizeRelayHost('255.255.255.255')).toBeNull();
    expect(normalizeRelayHost('https://relay.example.com')).toBeNull();
    expect(normalizeRelayHost('relay.example.com/path')).toBeNull();

    const rejectedSave = relayConnector.saveNode({
      name: 'Bad Port',
      host: relayServer.host,
      port: 22,
      fingerprint: relayServer.fingerprint,
      gatewayId: relayServer.gatewayId,
      gatewaySecret: relayServer.gatewaySecret,
    });
    expect(rejectedSave).toMatchObject({ ok: false, code: 'invalid_request' });

    const wrongFp = relayServer.fingerprint.startsWith('0')
      ? `1${relayServer.fingerprint.slice(1)}`
      : `0${relayServer.fingerprint.slice(1)}`;
    await expect(
      openOuterTls({
        host: relayServer.host,
        port: relayServer.port,
        fingerprint: wrongFp,
        allowLoopback: true,
        connectTimeoutMs: 3_000,
        handshakeTimeoutMs: 3_000,
      }),
    ).rejects.toMatchObject({ code: 'pin_mismatch' });
  });

  it('enforces PAIR socket restriction (403 on /api/app/routes and /ws), upgrades QR to permanent device grant, and rejects QR reuse', async () => {
    const qr = await issueRelayOnlyQr();
    const pairEp = qr.relays[0]!;

    // 1. PAIR socket MUST block /api/app/routes with 403 and allow GET /health.
    const pairDial1 = await dialRelayStream({
      host: pairEp.host,
      port: pairEp.port,
      fingerprint: pairEp.fingerprint,
      gatewayId: pairEp.gatewayId,
      role: 'PAIR',
      subjectId: pairEp.pairId,
      secret: pairEp.pairSecret,
    });
    expect(pairDial1.ok).toBe(true);
    if (!pairDial1.ok) throw new Error(pairDial1.code);
    const pairInner1 = await openInnerTls(pairDial1.outerSocket, qr.fingerprint);
    try {
      const health = await innerHttpRequest(pairInner1, { method: 'GET', path: '/health', keepAlive: true });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ ok: true });

      const blockedRoutes = await innerHttpRequest(pairInner1, { method: 'GET', path: '/api/app/routes' });
      expect(blockedRoutes.statusCode).toBe(403);
    } finally {
      pairInner1.destroy();
      pairDial1.outerSocket.destroy();
    }

    // 2. PAIR socket MUST block WebSocket /ws upgrade with 403.
    const pairWsDial = await dialRelayStream({
      host: pairEp.host,
      port: pairEp.port,
      fingerprint: pairEp.fingerprint,
      gatewayId: pairEp.gatewayId,
      role: 'PAIR',
      subjectId: pairEp.pairId,
      secret: pairEp.pairSecret,
    });
    expect(pairWsDial.ok).toBe(true);
    if (!pairWsDial.ok) throw new Error(pairWsDial.code);
    const pairWsInner = await openInnerTls(pairWsDial.outerSocket, qr.fingerprint);
    try {
      const wsAttempt = await openWebSocketOverInnerTls(pairWsInner, '');
      expect(wsAttempt).toEqual({ ok: false, statusCode: 403 });
    } finally {
      pairWsInner.destroy();
      pairWsDial.outerSocket.destroy();
    }

    // 3. Complete pairing via POST /api/app/pair over PAIR socket.
    const pairDial2 = await dialRelayStream({
      host: pairEp.host,
      port: pairEp.port,
      fingerprint: pairEp.fingerprint,
      gatewayId: pairEp.gatewayId,
      role: 'PAIR',
      subjectId: pairEp.pairId,
      secret: pairEp.pairSecret,
    });
    expect(pairDial2.ok).toBe(true);
    if (!pairDial2.ok) throw new Error(pairDial2.code);
    const pairInner2 = await openInnerTls(pairDial2.outerSocket, qr.fingerprint);
    let deviceGrant!: RelayDeviceEndpoint;
    let deviceCookie = '';
    try {
      const installId = randomBytes(32).toString('base64url');
      const pairRes = await innerHttpRequest(pairInner2, {
        method: 'POST',
        path: '/api/app/pair',
        headers: { 'x-deskduo-install': installId },
        body: { code: qr.code },
      });
      expect(pairRes.statusCode).toBe(200);
      const body = pairRes.json<{ ok: boolean; relays: RelayDeviceEndpoint[] }>();
      expect(body.ok).toBe(true);
      expect(body.relays).toHaveLength(1);
      deviceGrant = body.relays[0]!;
      const rawCookie = Array.isArray(pairRes.headers['set-cookie'])
        ? pairRes.headers['set-cookie'][0]!
        : (pairRes.headers['set-cookie'] ?? '');
      deviceCookie = rawCookie.split(';')[0]!;
    } finally {
      pairInner2.destroy();
      pairDial2.outerSocket.destroy();
    }

    // 4. Second use of the same QR pair ticket MUST be rejected at relay with unauthorized.
    const pairReplay = await dialRelayStream({
      host: pairEp.host,
      port: pairEp.port,
      fingerprint: pairEp.fingerprint,
      gatewayId: pairEp.gatewayId,
      role: 'PAIR',
      subjectId: pairEp.pairId,
      secret: pairEp.pairSecret,
    });
    expect(pairReplay).toEqual({ ok: false, code: 'unauthorized' });

    // 5. Re-submitting the same QR code over DEVICE socket MUST be rejected with 410.
    const devDial = await dialRelayStream({
      host: deviceGrant.host,
      port: deviceGrant.port,
      fingerprint: deviceGrant.fingerprint,
      gatewayId: deviceGrant.gatewayId,
      role: 'DEVICE',
      subjectId: deviceGrant.deviceId,
      secret: deviceGrant.deviceSecret,
    });
    expect(devDial.ok).toBe(true);
    if (!devDial.ok) throw new Error(devDial.code);
    const devInner = await openInnerTls(devDial.outerSocket, gatewayFingerprint);
    try {
      const secondPair = await innerHttpRequest(devInner, {
        method: 'POST',
        path: '/api/app/pair',
        headers: { 'x-deskduo-install': randomBytes(32).toString('base64url'), Cookie: deviceCookie },
        body: { code: qr.code },
      });
      expect(secondPair.statusCode).toBe(410);
    } finally {
      devInner.destroy();
      devDial.outerSocket.destroy();
    }
  });

  it('supports HTTPS /api/app/routes, bidirectional WebSocket /ws over double TLS, and dynamic CONTROL reconnect', async () => {
    const device = await pairDeviceOverRelay();

    // 1. HTTPS GET /api/app/routes over double TLS.
    const httpDial = await dialRelayStream({
      host: device.relay.host,
      port: device.relay.port,
      fingerprint: device.relay.fingerprint,
      gatewayId: device.relay.gatewayId,
      role: 'DEVICE',
      subjectId: device.relay.deviceId,
      secret: device.relay.deviceSecret,
    });
    expect(httpDial.ok).toBe(true);
    if (!httpDial.ok) throw new Error(httpDial.code);
    const httpInner = await openInnerTls(httpDial.outerSocket, gatewayFingerprint);
    try {
      const routesRes = await innerHttpRequest(httpInner, {
        method: 'GET',
        path: '/api/app/routes',
        headers: { Cookie: device.cookie },
      });
      expect(routesRes.statusCode).toBe(200);
      const routes = routesRes.json<{
        urls: string[];
        lanUrls: string[];
        fingerprint: string;
        routePolicy: { relayEnabled: boolean; preferred: string; preferredV2?: string };
        relays: RelayDeviceEndpoint[];
      }>();
      expect(routes.urls).toEqual([]);
      expect(routes.lanUrls).toEqual([]);
      expect(routes.fingerprint).toBe(gatewayFingerprint);
      expect(routes.routePolicy).toMatchObject({ relayEnabled: true, preferred: 'auto', preferredV2: 'relay' });
      expect(routes.relays).toHaveLength(1);
      expect(routes.relays[0]!.deviceId).toBe(device.relay.deviceId);
    } finally {
      httpInner.destroy();
      httpDial.outerSocket.destroy();
    }

    // 2. WebSocket /ws bidirectional frames over double TLS + presence reporting.
    const wsDial = await dialRelayStream({
      host: device.relay.host,
      port: device.relay.port,
      fingerprint: device.relay.fingerprint,
      gatewayId: device.relay.gatewayId,
      role: 'DEVICE',
      subjectId: device.relay.deviceId,
      secret: device.relay.deviceSecret,
    });
    expect(wsDial.ok).toBe(true);
    if (!wsDial.ok) throw new Error(wsDial.code);
    const wsInner = await openInnerTls(wsDial.outerSocket, gatewayFingerprint);
    const wsConn = await openWebSocketOverInnerTls(wsInner, device.cookie);
    expect(wsConn.ok).toBe(true);
    if (!wsConn.ok) throw new Error(`Unexpected WS status ${wsConn.statusCode}`);
    try {
      const received: Array<{ type: string }> = [];
      wsConn.ws.on('message', (raw) => {
        received.push(JSON.parse(raw.toString('utf8')) as { type: string });
      });
      await waitForCondition(() => received.some(m => m.type === 'hello'));
      wsConn.ws.send(JSON.stringify({ type: 'ping' }));
      await waitForCondition(() => received.some(m => m.type === 'pong'));

      expect(peerHub.devicePresence(device.deviceHashId, device.appKey)).toEqual({
        connected: true,
        transport: '自建中继',
        path: 'relay',
        relayRegion: 'Test Relay HK',
      });
      expect(peerHub.affectedDevices(false, false, true)).toBe(1);
      expect(peerHub.affectedDevices(true, true, false)).toBe(0);
    } finally {
      wsConn.ws.terminate();
      wsInner.destroy();
      wsDial.outerSocket.destroy();
    }

    // 3. Dynamic PC CONTROL drop -> automatic reconnect -> SYNC_DEVICES -> resumes cleanly.
    expect(relayConnector.dropControlForNode(nodeId)).toBe(true);
    await waitForCondition(() => !relayConnector.status().relayReady, 3_000);
    await waitForCondition(() => relayConnector.status().relayReady, 5_000);

    const afterReconnect = await dialRelayStream({
      host: device.relay.host,
      port: device.relay.port,
      fingerprint: device.relay.fingerprint,
      gatewayId: device.relay.gatewayId,
      role: 'DEVICE',
      subjectId: device.relay.deviceId,
      secret: device.relay.deviceSecret,
    });
    expect(afterReconnect.ok).toBe(true);
    if (!afterReconnect.ok) throw new Error(afterReconnect.code);
    const innerAfter = await openInnerTls(afterReconnect.outerSocket, gatewayFingerprint);
    try {
      const routesAfter = await innerHttpRequest(innerAfter, {
        method: 'GET',
        path: '/api/app/routes',
        headers: { Cookie: device.cookie },
      });
      expect(routesAfter.statusCode).toBe(200);
    } finally {
      innerAfter.destroy();
      afterReconnect.outerSocket.destroy();
    }
  });

  it('rejects cross-device cookie hijack (403), immediately blocks paused devices, and immediately revokes active & future tunnels', async () => {
    const devA = await pairDeviceOverRelay();
    const devB = await pairDeviceOverRelay();
    expect(devA.appKey).not.toBe(devB.appKey);
    expect(devA.relay.deviceId).not.toBe(devB.relay.deviceId);

    // 1. Cross-device cookie hijack on HTTP and WebSocket MUST return 403.
    const hijackHttpDial = await dialRelayStream({
      host: devA.relay.host,
      port: devA.relay.port,
      fingerprint: devA.relay.fingerprint,
      gatewayId: devA.relay.gatewayId,
      role: 'DEVICE',
      subjectId: devA.relay.deviceId,
      secret: devA.relay.deviceSecret,
    });
    expect(hijackHttpDial.ok).toBe(true);
    if (!hijackHttpDial.ok) throw new Error(hijackHttpDial.code);
    const hijackHttpInner = await openInnerTls(hijackHttpDial.outerSocket, gatewayFingerprint);
    try {
      const res = await innerHttpRequest(hijackHttpInner, {
        method: 'GET',
        path: '/api/app/routes',
        headers: { Cookie: devB.cookie },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      hijackHttpInner.destroy();
      hijackHttpDial.outerSocket.destroy();
    }

    const hijackWsDial = await dialRelayStream({
      host: devA.relay.host,
      port: devA.relay.port,
      fingerprint: devA.relay.fingerprint,
      gatewayId: devA.relay.gatewayId,
      role: 'DEVICE',
      subjectId: devA.relay.deviceId,
      secret: devA.relay.deviceSecret,
    });
    expect(hijackWsDial.ok).toBe(true);
    if (!hijackWsDial.ok) throw new Error(hijackWsDial.code);
    const hijackWsInner = await openInnerTls(hijackWsDial.outerSocket, gatewayFingerprint);
    try {
      const wsRes = await openWebSocketOverInnerTls(hijackWsInner, devB.cookie);
      expect(wsRes).toEqual({ ok: false, statusCode: 403 });
    } finally {
      hijackWsInner.destroy();
      hijackWsDial.outerSocket.destroy();
    }

    // 2. Pausing Device B immediately drops its live WS and blocks new dials.
    const bDial = await dialRelayStream({
      host: devB.relay.host,
      port: devB.relay.port,
      fingerprint: devB.relay.fingerprint,
      gatewayId: devB.relay.gatewayId,
      role: 'DEVICE',
      subjectId: devB.relay.deviceId,
      secret: devB.relay.deviceSecret,
    });
    expect(bDial.ok).toBe(true);
    if (!bDial.ok) throw new Error(bDial.code);
    const bInner = await openInnerTls(bDial.outerSocket, gatewayFingerprint);
    const bWs = await openWebSocketOverInnerTls(bInner, devB.cookie);
    expect(bWs.ok).toBe(true);
    if (!bWs.ok) throw new Error(`WS B failed: ${bWs.statusCode}`);
    const bClosed = once(bWs.ws, 'close');
    devicePermissions.set(devB.appKey, 'paused');
    peerHub.pauseDevice(devB.appKey);
    await relayConnector.suspendAppKey(devB.appKey);
    await bClosed;
    bInner.destroy();
    bDial.outerSocket.destroy();

    const bAfterPause = await dialRelayStream({
      host: devB.relay.host,
      port: devB.relay.port,
      fingerprint: devB.relay.fingerprint,
      gatewayId: devB.relay.gatewayId,
      role: 'DEVICE',
      subjectId: devB.relay.deviceId,
      secret: devB.relay.deviceSecret,
    });
    expect(bAfterPause).toEqual({ ok: false, code: 'unauthorized' });

    // Unpausing Device B restores access cleanly.
    devicePermissions.set(devB.appKey, 'full');
    await relayConnector.resumeAppKey(devB.appKey);
    const bResumed = await dialRelayStream({
      host: devB.relay.host,
      port: devB.relay.port,
      fingerprint: devB.relay.fingerprint,
      gatewayId: devB.relay.gatewayId,
      role: 'DEVICE',
      subjectId: devB.relay.deviceId,
      secret: devB.relay.deviceSecret,
    });
    expect(bResumed.ok).toBe(true);
    if (bResumed.ok) bResumed.outerSocket.destroy();

    // 3. Revoking Device A immediately drops active WS and makes future dials unauthorized.
    const aDial = await dialRelayStream({
      host: devA.relay.host,
      port: devA.relay.port,
      fingerprint: devA.relay.fingerprint,
      gatewayId: devA.relay.gatewayId,
      role: 'DEVICE',
      subjectId: devA.relay.deviceId,
      secret: devA.relay.deviceSecret,
    });
    expect(aDial.ok).toBe(true);
    if (!aDial.ok) throw new Error(aDial.code);
    const aInner = await openInnerTls(aDial.outerSocket, gatewayFingerprint);
    const aWs = await openWebSocketOverInnerTls(aInner, devA.cookie);
    expect(aWs.ok).toBe(true);
    if (!aWs.ok) throw new Error(`WS A failed: ${aWs.statusCode}`);
    const aClosed = once(aWs.ws, 'close');

    auth.revokeDevice(devA.deviceHashId);
    await aClosed;
    aInner.destroy();
    aDial.outerSocket.destroy();

    // Wait briefly for async REVOKE_DEVICE ACK to settle on relay.
    let postRevokeCode = '';
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const attempt = await dialRelayStream({
        host: devA.relay.host,
        port: devA.relay.port,
        fingerprint: devA.relay.fingerprint,
        gatewayId: devA.relay.gatewayId,
        role: 'DEVICE',
        subjectId: devA.relay.deviceId,
        secret: devA.relay.deviceSecret,
      });
      if (!attempt.ok) {
        postRevokeCode = attempt.code;
        break;
      }
      attempt.outerSocket.destroy();
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(postRevokeCode).toBe('unauthorized');
  });

  it('passes end-to-end verifyNode() (outer TLS + inner TLS /health + revocation) without exposing gatewaySecret', async () => {
    const result = await relayConnector.verifyNode(nodeId);
    expect(result).toMatchObject({
      ok: true,
      outerTlsVerified: true,
      innerTlsVerified: true,
      revocationVerified: true,
    });
    expect(result.elapsedMs).toBeGreaterThan(0);
    expect(result.checkedAt).toBeGreaterThan(0);

    const nodes = relayConnector.listSanitizedNodes();
    expect(nodes).toHaveLength(1);
    const summary = nodes[0]!;
    expect(summary).toMatchObject({
      id: nodeId,
      name: 'Test Relay HK',
      host: relayServer.host,
      port: relayServer.port,
      fingerprint: relayServer.fingerprint,
      gatewayId: relayServer.gatewayId,
      hasSecret: true,
      enabled: true,
      connected: true,
    });
    expect(summary.lastVerifiedAt).toBe(result.checkedAt);
    expect(summary.lastVerifyRttMs).toBe(result.elapsedMs);
    expect(JSON.stringify(nodes)).not.toContain(relayServer.gatewaySecret);
    expect('gatewaySecret' in summary).toBe(false);
  });
});
