import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import tls, { type TLSSocket } from 'node:tls';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { generatePhoneLanIdentity } from './phone-lan.js';
import {
  checkRelayUpgrade,
  createRelayConnector,
  createRelayPhoneGuard,
  type RelayConnector,
} from './relay-connector.js';
import * as relayProtocol from './relay-protocol.js';
import {
  canonicalizeRelayHostValue,
  computeRelayMacFromSecret,
  normalizeRelayHost,
  openOuterTls,
  parseRelayAuthReply,
  readRelayLine,
  RELAY_MAX_HANDSHAKE_LINE_BYTES,
  verifyLeafFingerprint,
  writeRelayLine,
} from './relay-protocol.js';
import {
  createRelayStore,
  relayControlIdentityKey,
  RELAY_STORE_FILENAME,
} from './relay-store.js';

const RELAY_SCRIPT = path.resolve(import.meta.dirname, '../../../relay/server.py');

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

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startPythonRelay(): Promise<RelayServerHandle> {
  const dir = mkdtempSync(path.join(tmpdir(), 'ar-b2-py-relay-'));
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
    const timer = setTimeout(() => reject(new Error(`Relay LISTEN timeout: ${stderrBuf}`)), 10_000);
    timer.unref();
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        resolve(stdoutBuf.slice(0, nl).trim());
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => { stderrBuf += chunk.toString('utf8'); });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Relay exited early (${code}): ${stderrBuf}`));
    });
  });
  const match = /^LISTEN (\S+) (\d+) ([0-9a-f]{64})$/.exec(listenLine);
  if (!match) {
    proc.kill();
    throw new Error(`Unexpected LISTEN line: ${listenLine}`);
  }
  const handle: RelayServerHandle = {
    proc,
    host: match[1]!,
    port: Number(match[2]!),
    fingerprint: match[3]!,
    gatewayId: enroll.gatewayId,
    gatewaySecret: enroll.gatewaySecret,
    dir,
    stop: async () => {
      if (proc.exitCode === null && !proc.killed) {
        proc.kill();
        await Promise.race([once(proc, 'exit'), new Promise(r => setTimeout(r, 2000))]);
      }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    },
  };
  cleanups.push(handle.stop);
  return handle;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

async function dialRelayDevice(params: {
  host: string;
  port: number;
  fingerprint: string;
  gatewayId: string;
  deviceId: string;
  deviceSecret: string;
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
    params.deviceSecret,
    'DEVICE',
    params.gatewayId,
    params.deviceId,
    conn.nonce,
    conn.fingerprint,
  );
  await writeRelayLine(sock, `AR1 DEVICE ${params.gatewayId} ${params.deviceId} ${mac}\n`);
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
    inner.once('secureConnect', () => { clearTimeout(timer); resolve(); });
    inner.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
  expect(verifyLeafFingerprint(inner, expectedGatewayFp)).toBe(true);
  return inner;
}

function innerGet(innerSocket: TLSSocket, reqPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        createConnection: () => innerSocket,
        host: '127.0.0.1',
        path: reqPath,
        method: 'GET',
        headers: { Host: 'agentrelay.local', Connection: 'close' },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function openInnerWs(innerSocket: TLSSocket): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1/ws', {
      createConnection: () => innerSocket,
      headers: { Host: 'agentrelay.local' },
    } as WebSocket.ClientOptions);
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('WS timeout')); }, 5_000);
    timer.unref();
    ws.once('open', () => { clearTimeout(timer); resolve(ws); });
    ws.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

describe('AR-GATEWAY-REFACTOR-1230 Batch 2: IPv6 canonicalization, unified control ownership & non-evicting verify', () => {
  it('canonicalizes IPv6 literals by value across save/edit/toggle while preserving distinct ports and gatewayIds (AR-REF-V6-ALIAS)', () => {
    expect(normalizeRelayHost('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe('2001:db8::1');
    expect(normalizeRelayHost('2001:db8::01')).toBe('2001:db8::1');
    expect(canonicalizeRelayHostValue('2001:0DB8:0:0:0:0:0:0001')).toBe('2001:db8::1');
    expect(
      relayControlIdentityKey('2001:db8::1', 443, 'a'.repeat(32)),
    ).toBe(relayControlIdentityKey('2001:0db8:0000:0000:0000:0000:0000:0001', 443, 'A'.repeat(32)));

    const pairs: Array<[string, string]> = [
      ['Relay.EXAMPLE.org', 'relay.example.org'],
      ['2001:db8::1', '2001:0db8:0000:0000:0000:0000:0000:0001'],
      ['2001:db8::1', '2001:db8::01'],
    ];

    const base = (host: string, overrides: Record<string, unknown> = {}) => ({
      name: 'Node',
      host,
      port: 443,
      fingerprint: 'b'.repeat(64),
      gatewayId: 'a'.repeat(32),
      gatewaySecret: 'Z'.repeat(43),
      enabled: true,
      ...overrides,
    });

    for (const [a, b] of pairs) {
      const dir = mkdtempSync(path.join(tmpdir(), 'ar-b2-v6-'));
      cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
      const store = createRelayStore(dir, Date.now, { allowLoopback: false });
      const first = store.saveNode(base(a, { name: 'Primary' }));
      expect(first.ok).toBe(true);

      // Duplicate add (enabled or disabled) blocked
      expect(store.saveNode(base(b, { name: 'Alias Enabled', enabled: true })).ok).toBe(false);
      expect(store.saveNode(base(b, { name: 'Alias Disabled', enabled: false })).ok).toBe(false);

      // Distinct port or distinct gatewayId MUST still be allowed
      const diffPort = store.saveNode(base(b, { name: 'Other Port', port: 8443 }));
      expect(diffPort.ok).toBe(true);
      const diffGw = store.saveNode(base(b, { name: 'Other Gateway', gatewayId: 'c'.repeat(32) }));
      expect(diffGw.ok).toBe(true);

      // Editing Other Port into colliding port 443 MUST be blocked
      if (diffPort.ok) {
        const editCollision = store.saveNode(base(b, { id: diffPort.node.id, name: 'Collide', port: 443 }));
        expect(editCollision.ok).toBe(false);
      }

      // Independent server using same gatewayId MUST still be allowed
      const otherServer = store.saveNode(base('second-relay.example.org', { name: 'Second Server', port: 443 }));
      expect(otherServer.ok).toBe(true);
    }
  });

  it('historical duplicate nodes on disk (enabled + disabled alias): single controller arbitration, 200 -> 200 -> 200 in-flight device requests, live WS unbroken, non-evicting verify with default backoff', async () => {
    const relay = await startPythonRelay();
    const dataDir = mkdtempSync(path.join(tmpdir(), 'ar-b2-e2e-'));
    cleanups.push(() => { try { rmSync(dataDir, { recursive: true, force: true }); } catch {} });

    const identity = await generatePhoneLanIdentity(dataDir);
    const cert = new X509Certificate(identity.cert);
    expect(cert.checkPrivateKey(createPrivateKey(identity.key))).toBe(true);
    const gatewayFp = cert.fingerprint256.replaceAll(':', '').toLowerCase();

    const appKey = 'f'.repeat(64);
    const activeAppKeys = new Set<string>([appKey]);

    // Seed historical relay-nodes.json BEFORE opening store/connector so we test
    // historical enabled duplicate + disabled duplicate directly without saveNode blocking!
    const nodeAId = 'hist-owner-a';
    const nodeBDisabledId = 'hist-disabled-b';
    const nodeCEnabledDupId = 'hist-enabled-dup-c';
    const nodeDDiffSecretId = 'hist-diff-secret-d';
    writeFileSync(
      path.join(dataDir, RELAY_STORE_FILENAME),
      JSON.stringify({
        version: 1,
        nodes: [
          {
            id: nodeAId,
            name: 'Owner A',
            host: relay.host,
            port: relay.port,
            fingerprint: relay.fingerprint,
            gatewayId: relay.gatewayId,
            gatewaySecret: relay.gatewaySecret,
            enabled: true,
          },
          {
            id: nodeBDisabledId,
            name: 'Disabled Alias B',
            host: relay.host,
            port: relay.port,
            fingerprint: relay.fingerprint,
            gatewayId: relay.gatewayId,
            gatewaySecret: relay.gatewaySecret,
            enabled: false,
          },
          {
            id: nodeCEnabledDupId,
            name: 'Enabled Dup C',
            host: relay.host,
            port: relay.port,
            fingerprint: relay.fingerprint,
            gatewayId: relay.gatewayId,
            gatewaySecret: relay.gatewaySecret,
            enabled: true,
          },
          {
            id: nodeDDiffSecretId,
            name: 'Wrong Secret Alias D',
            host: relay.host,
            port: relay.port,
            fingerprint: relay.fingerprint,
            gatewayId: relay.gatewayId,
            gatewaySecret: 'W'.repeat(43),
            enabled: false,
          },
        ],
        deviceGrants: {},
      }, null, 2) + '\n',
      'utf8',
    );

    const store = createRelayStore(dataDir, Date.now, { allowLoopback: true });
    expect(store.isHealthy()).toBe(true);
    expect(store.listNodes()).toHaveLength(4);

    // Enabling historical disabled duplicate B must be rejected while A is enabled
    expect(store.toggleNode(nodeBDisabledId, true).ok).toBe(false);

    const app = express();
    let connector!: RelayConnector;
    app.use(createRelayPhoneGuard({
      getMeta: s => connector.getMeta(s),
      getSessionAppKey: () => ({ hasSession: true, appKey }),
    }));
    app.get('/health', (_req, res) => { res.json({ ok: true }); });
    app.get('/api/app/routes', (_req, res) => { res.json({ ok: true, fingerprint: gatewayFp }); });

    const wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        if (JSON.parse(raw.toString()).type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
    cleanups.push(() => { wss.close(); });

    // IMPORTANT: Keep default production backoff (no artificial test backoff overrides!).
    connector = createRelayConnector({
      store,
      phoneIdentity: { cert: identity.cert, key: identity.key, fingerprint: gatewayFp },
      requestListener: app,
      upgradeHandler: (req, socket, head) => {
        const meta = connector.getMeta(socket);
        if (!meta || !checkRelayUpgrade(meta, { hasSession: true, appKey })) {
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket as Duplex, head, ws => wss.emit('connection', ws, req));
      },
      getActiveMobileAppKeys: () => activeAppKeys,
      isDevicePaused: () => false,
      allowLoopback: true,
    });
    cleanups.push(() => connector.close());
    connector.setEnabled(true);

    await waitForCondition(() => connector.status().relayReady, 6_000);
    // Only Owner A connects; Enabled Dup C is marked conflicted and NEVER competes for CONTROL!
    const nodes = connector.listSanitizedNodes();
    const rowA = nodes.find(n => n.id === nodeAId)!;
    const rowC = nodes.find(n => n.id === nodeCEnabledDupId)!;
    expect(rowA.connected).toBe(true);
    expect(rowA.lastConnectMs).toBeGreaterThanOrEqual(1);
    expect(rowC.connected).toBe(false);
    expect(rowC.statusLabel).toBe('冲突未连接');
    expect(rowC.conflictOwnerName).toBe('Owner A');
    expect(connector.status().relayConnectedCount).toBe(1);

    // Grant device & open BOTH a persistent WS AND run new device HTTPS requests
    const endpoints = await connector.grantDevice(appKey);
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0]!.id).toBe(nodeAId);
    const ep = endpoints[0]!;

    const wsDial = await dialRelayDevice({
      host: ep.host, port: ep.port, fingerprint: ep.fingerprint,
      gatewayId: ep.gatewayId, deviceId: ep.deviceId, deviceSecret: ep.deviceSecret,
    });
    expect(wsDial.ok).toBe(true);
    if (!wsDial.ok) return;
    const wsInner = await openInnerTls(wsDial.outerSocket, gatewayFp);
    const ws = await openInnerWs(wsInner);
    cleanups.push(() => { ws.terminate(); wsInner.destroy(); wsDial.outerSocket.destroy(); });

    let pongCount = 0;
    ws.on('message', (raw) => { if (JSON.parse(raw.toString()).type === 'pong') pongCount += 1; });
    ws.send(JSON.stringify({ type: 'ping' }));
    await waitForCondition(() => pongCount === 1);

    const requestNewDeviceTunnel = async (): Promise<string> => {
      const d = await dialRelayDevice({
        host: ep.host, port: ep.port, fingerprint: ep.fingerprint,
        gatewayId: ep.gatewayId, deviceId: ep.deviceId, deviceSecret: ep.deviceSecret,
      });
      if (!d.ok) return d.code;
      try {
        const inner = await openInnerTls(d.outerSocket, gatewayFp);
        try {
          return String(await innerGet(inner, '/api/app/routes'));
        } finally {
          inner.destroy();
        }
      } finally {
        d.outerSocket.destroy();
      }
    };

    const before = await requestNewDeviceTunnel();
    expect(before).toBe('200');

    // Full verify on active owner A succeeds cleanly
    const verifyA = await connector.verifyNode(nodeAId);
    expect(verifyA.ok).toBe(true);
    expect(verifyA.verificationLevel).toBe('full');
    expect(verifyA.outerTlsVerified).toBe(true);
    expect(verifyA.innerTlsVerified).toBe(true);
    expect(verifyA.revocationVerified).toBe(true);

    // Watch owner A every 10ms while verifying historical disabled duplicate B AND wrong-secret alias D AND concurrent verify!
    const isOwnerConnected = () => connector.listSanitizedNodes().find(n => n.id === nodeAId)?.connected === true;
    const start = performance.now();
    let prev = true;
    const log: Array<[number, boolean]> = [[0, prev]];
    const watch = () => {
      const cur = isOwnerConnected();
      if (cur !== prev) {
        prev = cur;
        log.push([Math.round(performance.now() - start), cur]);
      }
    };
    const watcher = setInterval(watch, 10);
    try {
      const [resB, resD, resConnA] = await Promise.all([
        connector.verifyNode(nodeBDisabledId),
        connector.verifyNode(nodeDDiffSecretId),
        connector.testNodeConnectivity(nodeAId),
      ]);
      watch();

      // Disabled duplicate B and wrong-secret alias D MUST NOT evict A and MUST NOT falsely claim full verify!
      expect(resB.ok).toBe(true);
      expect(resB.verificationLevel).toBe('connectivity_only');
      expect(resB.outerTlsVerified).toBe(true);
      expect(resB.innerTlsVerified).toBe(false);
      expect(resB.revocationVerified).toBe(false);
      expect(resB.note).toContain('只完成连通性检查，未完成完整验证');

      expect(resD.ok).toBe(true);
      expect(resD.verificationLevel).toBe('connectivity_only');
      expect(resD.innerTlsVerified).toBe(false);

      expect(resConnA.ok).toBe(true);
      expect(resConnA.verificationLevel).toBe('connectivity_only');

      // Immediately after verifying B, new device tunnel MUST return 200 (never gateway_offline!)
      const immediate = await requestNewDeviceTunnel();
      await new Promise(r => setTimeout(r, 1200));
      const after = await requestNewDeviceTunnel();
      watch();

      expect([before, immediate, after]).toEqual(['200', '200', '200']);
      expect(log.some(([, ok]) => !ok)).toBe(false);

      // Existing WebSocket remains alive and responsive
      ws.send(JSON.stringify({ type: 'ping' }));
      await waitForCondition(() => pongCount === 2);
    } finally {
      clearInterval(watcher);
    }
  }, 25_000);

  it('discards stale verify result if node secret changes mid-verify and preserves pair tickets across independent relays', async () => {
    const relay1 = await startPythonRelay();
    const relay2 = await startPythonRelay();
    const dataDir = mkdtempSync(path.join(tmpdir(), 'ar-b2-multi-'));
    cleanups.push(() => { try { rmSync(dataDir, { recursive: true, force: true }); } catch {} });

    const identity = await generatePhoneLanIdentity(dataDir);
    const gatewayFp = new X509Certificate(identity.cert).fingerprint256.replaceAll(':', '').toLowerCase();
    const store = createRelayStore(dataDir, Date.now, { allowLoopback: true });
    const app = express();
    app.get('/health', (_req, res) => { res.json({ ok: true }); });

    const connector = createRelayConnector({
      store,
      phoneIdentity: { cert: identity.cert, key: identity.key, fingerprint: gatewayFp },
      requestListener: app,
      upgradeHandler: (_req, sock) => sock.destroy(),
      getActiveMobileAppKeys: () => new Set(),
      isDevicePaused: () => false,
      allowLoopback: true,
    });
    cleanups.push(() => connector.close());
    connector.setEnabled(true);

    const n1 = connector.saveNode({
      name: 'Relay 1',
      host: relay1.host,
      port: relay1.port,
      fingerprint: relay1.fingerprint,
      gatewayId: relay1.gatewayId,
      gatewaySecret: relay1.gatewaySecret,
      enabled: true,
    });
    const n2 = connector.saveNode({
      name: 'Relay 2',
      host: relay2.host,
      port: relay2.port,
      fingerprint: relay2.fingerprint,
      gatewayId: relay2.gatewayId,
      gatewaySecret: relay2.gatewaySecret,
      enabled: true,
    });
    expect(n1.ok && n2.ok).toBe(true);
    if (!n1.ok || !n2.ok) return;

    await waitForCondition(() => connector.status().relayConnectedCount === 2, 6_000);

    // Pair tickets work cleanly with 2 independent relays connected
    const pairEndpoints = await connector.issuePairTickets(30_000);
    expect(pairEndpoints.length).toBeGreaterThanOrEqual(1);
    await connector.clearPairTickets();

    // Rotate secret on n1 while verify is launched -> stale result must NOT write lastVerifiedAt onto the new secret!
    const verifyPromise = connector.verifyNode(n1.node.id);
    const rotated = connector.saveNode({
      id: n1.node.id,
      name: 'Relay 1',
      host: relay1.host,
      port: relay1.port,
      fingerprint: relay1.fingerprint,
      gatewayId: relay1.gatewayId,
      gatewaySecret: 'X'.repeat(43),
      enabled: true,
    });
    expect(rotated.ok).toBe(true);
    await verifyPromise;
    // After secret rotation cleared lastVerifiedAt, the in-flight verify from the old secret must NOT have restored it.
    expect(store.getNode(n1.node.id)?.lastVerifiedAt).toBeUndefined();
  }, 20_000);

  it('late full verification of a disabled node must not take ownership after activation (AR-REF-VERIFY-ACTIVATING)', async () => {
    const relay = await startPythonRelay();
    const dataDir = mkdtempSync(path.join(tmpdir(), 'ar-b2-actrace-'));
    cleanups.push(() => { try { rmSync(dataDir, { recursive: true, force: true }); } catch {} });

    const identity = await generatePhoneLanIdentity(dataDir);
    const gatewayFp = new X509Certificate(identity.cert).fingerprint256.replaceAll(':', '').toLowerCase();
    const store = createRelayStore(dataDir, Date.now, { allowLoopback: true });
    const appKey = 'e'.repeat(64);
    const activeAppKeys = new Set<string>([appKey]);

    const app = express();
    let connector!: RelayConnector;
    app.use(createRelayPhoneGuard({
      getMeta: s => connector.getMeta(s),
      getSessionAppKey: () => ({ hasSession: true, appKey }),
    }));
    app.get('/health', (_req, res) => { res.json({ ok: true }); });
    app.get('/api/app/routes', (_req, res) => { res.json({ ok: true, fingerprint: gatewayFp }); });

    connector = createRelayConnector({
      store,
      phoneIdentity: { cert: identity.cert, key: identity.key, fingerprint: gatewayFp },
      requestListener: app,
      upgradeHandler: (_req, sock) => sock.destroy(),
      getActiveMobileAppKeys: () => activeAppKeys,
      isDevicePaused: () => false,
      allowLoopback: true,
    });
    cleanups.push(() => connector.close());
    connector.setEnabled(true);

    // Save disabled node (enabled: false)
    const saved = connector.saveNode({
      name: 'Disabled Node',
      host: relay.host,
      port: relay.port,
      fingerprint: relay.fingerprint,
      gatewayId: relay.gatewayId,
      gatewaySecret: relay.gatewaySecret,
      enabled: false,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const nodeId = saved.node.id;

    // Pause the FIRST openOuterTls call (from verifyNode) right after TLS resolves, before AR1 CONTROL is sent
    const realOpenOuterTls = relayProtocol.openOuterTls;
    let firstCallBlocked = false;
    let markVerifyInTls!: () => void;
    let releaseVerifyTls!: () => void;
    const verifyReachedTls = new Promise<void>(resolve => { markVerifyInTls = resolve; });
    const allowVerifyToProceed = new Promise<void>(resolve => { releaseVerifyTls = resolve; });

    const spy = vi.spyOn(relayProtocol, 'openOuterTls').mockImplementation(async (opts) => {
      const conn = await realOpenOuterTls(opts);
      if (!firstCallBlocked) {
        firstCallBlocked = true;
        markVerifyInTls();
        await allowVerifyToProceed;
      }
      return conn;
    });
    cleanups.push(() => {
      releaseVerifyTls();
      spy.mockRestore();
    });

    // 1. Launch full verification on the disabled node; wait until outer TLS succeeds and pauses before CONTROL
    const verifyPromise = connector.verifyNode(nodeId);
    await verifyReachedTls;

    // 2. While verify is paused in outer TLS, enable the node and wait for formal controller to become ready
    const toggled = connector.toggleNode(nodeId, true);
    expect(toggled.ok).toBe(true);
    await waitForCondition(() => connector.status().relayReady, 6_000);

    const endpoints = await connector.grantDevice(appKey);
    expect(endpoints).toHaveLength(1);
    const ep = endpoints[0]!;

    const probeDevice = async (): Promise<string> => {
      const d = await dialRelayDevice({
        host: ep.host, port: ep.port, fingerprint: ep.fingerprint,
        gatewayId: ep.gatewayId, deviceId: ep.deviceId, deviceSecret: ep.deviceSecret,
      });
      if (!d.ok) return d.code;
      try {
        const inner = await openInnerTls(d.outerSocket, gatewayFp);
        try {
          return String(await innerGet(inner, '/api/app/routes'));
        } finally {
          inner.destroy();
        }
      } finally {
        d.outerSocket.destroy();
      }
    };

    const readyProbe = await probeDevice();
    expect(readyProbe).toBe('200');

    // 3. Release paused verification; late temp socket MUST re-check ownership BEFORE sending AR1 CONTROL
    releaseVerifyTls();
    const verifyResult = await verifyPromise;

    const immediateProbe = await probeDevice();
    await new Promise(r => setTimeout(r, 250));
    const afterProbe = await probeDevice();

    expect([readyProbe, immediateProbe, afterProbe]).toEqual(['200', '200', '200']);
    expect(connector.status().relayReady).toBe(true);
    expect(verifyResult.ok).toBe(true);
    expect(verifyResult.verificationLevel).toBe('connectivity_only');
    expect(verifyResult.innerTlsVerified).toBe(false);
    expect(verifyResult.note).toContain('只完成连通性检查，未完成完整验证');
  }, 20_000);
});
