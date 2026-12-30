import { createHash, createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls, { type TLSSocket } from 'node:tls';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { generatePhoneLanIdentity } from './phone-lan.js';
import { createRelayConnector, type RelayConnector } from './relay-connector.js';
import {
  clearOuterTlsSessionCache,
  computeRelayMacFromSecret,
  getOuterTlsSessionCacheSize,
  isAllowedRelayRemoteAddress,
  normalizeRelayHost,
  openOuterTls,
  parseRelayAuthReply,
  readRelayLine,
  RELAY_ALPN,
  RELAY_MAX_HANDSHAKE_LINE_BYTES,
  verifyLeafFingerprint,
  writeRelayLine,
} from './relay-protocol.js';
import {
  createRelayStore,
  MAX_RELAY_STORE_BYTES,
  RELAY_STORE_CORRUPT_ERROR,
  RELAY_STORE_FILENAME,
} from './relay-store.js';

const VALID_APP_KEY = 'a'.repeat(64);
const VALID_FP = 'b'.repeat(64);
const VALID_GW_ID = '1'.repeat(32);
const VALID_SECRET = 'A'.repeat(43);

async function waitForCondition(predicate: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeValidNodeInput(overrides: Record<string, unknown> = {}) {
  return {
    name: 'HK Node',
    host: 'relay.example.com',
    port: 443,
    fingerprint: VALID_FP,
    gatewayId: VALID_GW_ID,
    gatewaySecret: VALID_SECRET,
    enabled: true,
    ...overrides,
  };
}

interface MockRelayOptions {
  supportPool: boolean;
  failNextBindWithClose?: boolean;
  alpnProtocols?: string[] | false;
}

interface MockRelayHandle {
  port: number;
  fingerprint: string;
  gatewayId: string;
  gatewaySecret: string;
  stats: {
    controlConnects: number;
    poolRequests: number;
    bindRequests: number;
    acceptRequests: number;
    activePoolSockets: number;
  };
  setFailNextBindWithClose: (v: boolean) => void;
  dropControl: () => void;
  close: () => Promise<void>;
}

async function startMockRelayServer(
  identityDir: string,
  opts: MockRelayOptions,
): Promise<MockRelayHandle> {
  const identity = await generatePhoneLanIdentity(identityDir);
  const cert = new X509Certificate(identity.cert);
  expect(cert.checkPrivateKey(createPrivateKey(identity.key))).toBe(true);
  const fingerprint = cert.fingerprint256.replaceAll(':', '').toLowerCase();
  const gatewayId = randomBytes(16).toString('hex');
  const gatewaySecret = randomBytes(32).toString('base64url');

  const stats = {
    controlConnects: 0,
    poolRequests: 0,
    bindRequests: 0,
    acceptRequests: 0,
    activePoolSockets: 0,
  };
  let failNextBindWithClose = Boolean(opts.failNextBindWithClose);
  let controlSocket: TLSSocket | undefined;
  const openSockets = new Set<TLSSocket>();
  const pending = new Map<string, {
    deviceSocket: TLSSocket;
    resolve: (gwSocket: TLSSocket) => void;
  }>();

  const tlsOptions: tls.TlsOptions = {
    cert: identity.cert,
    key: identity.key,
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3',
    ...(opts.alpnProtocols === false ? {} : { ALPNProtocols: opts.alpnProtocols ?? [RELAY_ALPN] }),
  };

  function splicePending(streamId: string, gwSock: TLSSocket): boolean {
    const entry = pending.get(streamId);
    if (!entry) return false;
    pending.delete(streamId);
    entry.resolve(gwSock);
    return true;
  }

  const server = tls.createServer(tlsOptions, (sock) => {
    openSockets.add(sock);
    sock.on('error', () => {});
    sock.once('close', () => openSockets.delete(sock));

    void (async () => {
      const nonce = randomBytes(32).toString('hex');
      await writeRelayLine(sock, `AR1 NONCE ${nonce}\n`);
      const authLine = await readRelayLine(sock, RELAY_MAX_HANDSHAKE_LINE_BYTES, 4_000);
      const parts = authLine.split(' ');
      if (parts.length !== 5 || parts[0] !== 'AR1') {
        await writeRelayLine(sock, 'AR1 ERR bad_request\n');
        sock.destroy();
        return;
      }
      const [, role, gwId, subjectId, mac] = parts as [string, string, string, string, string];
      if (gwId !== gatewayId) {
        await writeRelayLine(sock, 'AR1 ERR unauthorized\n');
        sock.destroy();
        return;
      }

      if (role === 'CONTROL') {
        const expected = computeRelayMacFromSecret(gatewaySecret, 'CONTROL', gatewayId, subjectId, nonce, fingerprint);
        if (mac !== expected) {
          await writeRelayLine(sock, 'AR1 ERR unauthorized\n');
          sock.destroy();
          return;
        }
        stats.controlConnects += 1;
        controlSocket = sock;
        await writeRelayLine(sock, 'AR1 OK CONTROL\n');

        let buf = Buffer.alloc(0);
        let inSync = false;
        sock.on('data', (chunk: Buffer) => {
          buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
          while (true) {
            const nl = buf.indexOf(0x0a);
            if (nl === -1) break;
            const line = buf.subarray(0, nl).toString('utf8');
            buf = buf.subarray(nl + 1);
            if (line.startsWith('SYNC_DEVICES ')) {
              inSync = true;
            } else if (line === 'END_SYNC') {
              inSync = false;
              void writeRelayLine(sock, 'ACK\n').catch(() => {});
            } else if (!inSync && line.startsWith('PING ')) {
              void writeRelayLine(sock, `PONG ${line.slice(5)}\n`).catch(() => {});
            } else if (!inSync && (line.startsWith('ALLOW_DEVICE ') || line.startsWith('REVOKE_DEVICE ') || line.startsWith('SET_PAIR ') || line.startsWith('CLEAR_PAIR '))) {
              void writeRelayLine(sock, 'ACK\n').catch(() => {});
            }
          }
        });
        sock.once('close', () => {
          if (controlSocket === sock) controlSocket = undefined;
        });
        return;
      }

      if (role === 'POOL') {
        stats.poolRequests += 1;
        if (!opts.supportPool) {
          await writeRelayLine(sock, 'AR1 ERR bad_request\n');
          sock.destroy();
          return;
        }
        const expected = computeRelayMacFromSecret(gatewaySecret, 'POOL', gatewayId, 'pool', nonce, fingerprint);
        if (subjectId !== 'pool' || mac !== expected) {
          await writeRelayLine(sock, 'AR1 ERR unauthorized\n');
          sock.destroy();
          return;
        }
        await writeRelayLine(sock, 'AR1 OK POOL\n');
        stats.activePoolSockets += 1;
        const onPoolClose = () => { stats.activePoolSockets = Math.max(0, stats.activePoolSockets - 1); };
        sock.once('close', onPoolClose);
        try {
          const bindLine = await readRelayLine(sock, RELAY_MAX_HANDSHAKE_LINE_BYTES, 30_000);
          sock.off('close', onPoolClose);
          stats.activePoolSockets = Math.max(0, stats.activePoolSockets - 1);
          const bindMatch = /^BIND ([0-9a-f]{32})$/.exec(bindLine);
          if (!bindMatch) {
            await writeRelayLine(sock, 'AR1 ERR bad_request\n');
            sock.destroy();
            return;
          }
          stats.bindRequests += 1;
          if (failNextBindWithClose) {
            failNextBindWithClose = false;
            sock.destroy();
            return;
          }
          const streamId = bindMatch[1]!;
          if (!splicePending(streamId, sock)) {
            await writeRelayLine(sock, 'AR1 ERR not_found\n');
            sock.destroy();
          }
        } catch {
          if (!sock.destroyed) sock.destroy();
        }
        return;
      }

      if (role === 'ACCEPT') {
        stats.acceptRequests += 1;
        const expected = computeRelayMacFromSecret(gatewaySecret, 'ACCEPT', gatewayId, subjectId, nonce, fingerprint);
        if (mac !== expected) {
          await writeRelayLine(sock, 'AR1 ERR unauthorized\n');
          sock.destroy();
          return;
        }
        if (!splicePending(subjectId, sock)) {
          await writeRelayLine(sock, 'AR1 ERR not_found\n');
          sock.destroy();
        }
        return;
      }

      if (role === 'DEVICE') {
        if (!controlSocket || controlSocket.destroyed) {
          await writeRelayLine(sock, 'AR1 ERR gateway_offline\n');
          sock.destroy();
          return;
        }
        const streamId = randomBytes(16).toString('hex');
        const gwPromise = new Promise<TLSSocket>((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(streamId);
            reject(new Error('timeout'));
          }, 5_000);
          timer.unref();
          pending.set(streamId, {
            deviceSocket: sock,
            resolve: (gwSock) => {
              clearTimeout(timer);
              resolve(gwSock);
            },
          });
        });
        await writeRelayLine(controlSocket, `OPEN ${streamId} DEVICE ${subjectId}\n`);
        const gwSock = await gwPromise;
        await writeRelayLine(gwSock, 'AR1 OK STREAM\n');
        await writeRelayLine(sock, 'AR1 OK STREAM\n');
        sock.pipe(gwSock);
        gwSock.pipe(sock);
        sock.once('close', () => { if (!gwSock.destroyed) gwSock.destroy(); });
        gwSock.once('close', () => { if (!sock.destroyed) sock.destroy(); });
        return;
      }

      await writeRelayLine(sock, 'AR1 ERR bad_request\n');
      sock.destroy();
    })().catch(() => {
      if (!sock.destroyed) sock.destroy();
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');

  return {
    port: address.port,
    fingerprint,
    gatewayId,
    gatewaySecret,
    stats,
    setFailNextBindWithClose: (v: boolean) => { failNextBindWithClose = v; },
    dropControl: () => { if (controlSocket && !controlSocket.destroyed) controlSocket.destroy(); },
    close: async () => {
      for (const s of [...openSockets]) s.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function healthOverMockRelay(params: {
  port: number;
  relayFingerprint: string;
  gatewayId: string;
  deviceId: string;
  deviceSecret: string;
  gatewayFingerprint: string;
}): Promise<{ statusCode: number; body: unknown }> {
  const conn = await openOuterTls({
    host: '127.0.0.1',
    port: params.port,
    fingerprint: params.relayFingerprint,
    allowLoopback: true,
    connectTimeoutMs: 4_000,
    handshakeTimeoutMs: 4_000,
  });
  const outer = conn.socket;
  outer.on('error', () => {});
  try {
    const mac = computeRelayMacFromSecret(
      params.deviceSecret,
      'DEVICE',
      params.gatewayId,
      params.deviceId,
      conn.nonce,
      conn.fingerprint,
    );
    await writeRelayLine(outer, `AR1 DEVICE ${params.gatewayId} ${params.deviceId} ${mac}\n`);
    const replyLine = await readRelayLine(outer, RELAY_MAX_HANDSHAKE_LINE_BYTES, 4_000);
    const reply = parseRelayAuthReply(replyLine);
    expect(reply).toEqual({ ok: true, kind: 'STREAM' });

    const inner = tls.connect({
      socket: outer,
      servername: 'agentrelay.local',
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      rejectUnauthorized: false,
    });
    inner.on('error', () => {});
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('inner TLS timeout')), 4_000);
        timer.unref();
        inner.once('secureConnect', () => { clearTimeout(timer); resolve(); });
        inner.once('error', (err) => { clearTimeout(timer); reject(err); });
      });
      expect(verifyLeafFingerprint(inner, params.gatewayFingerprint)).toBe(true);

      return await new Promise<{ statusCode: number; body: unknown }>((resolve, reject) => {
        const req = http.request(
          {
            createConnection: () => inner,
            host: '127.0.0.1',
            path: '/health',
            method: 'GET',
            headers: { Host: 'agentrelay.local', Connection: 'close' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              });
            });
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.end();
      });
    } finally {
      inner.destroy();
    }
  } finally {
    outer.destroy();
  }
}

describe('0.8.2 corrupt / unknown-schema config read-only protection', () => {
  const dirsToClean: string[] = [];
  const connectorsToClose: RelayConnector[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const c of connectorsToClose.splice(0)) await c.close();
    for (const d of dirsToClean.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function makeConnectorForDir(dir: string) {
    const rawIdentity = await generatePhoneLanIdentity(dir);
    const cert = new X509Certificate(rawIdentity.cert);
    const phoneIdentity = {
      ...rawIdentity,
      fingerprint: cert.fingerprint256.replaceAll(':', '').toLowerCase(),
    };
    const store = createRelayStore(dir);
    const connector = createRelayConnector({
      store,
      phoneIdentity,
      requestListener: (_req, res) => { res.statusCode = 200; res.end('ok'); },
      upgradeHandler: (_req, sock) => { sock.destroy(); },
      getActiveMobileAppKeys: () => new Set([VALID_APP_KEY]),
      isDevicePaused: () => false,
    });
    connectorsToClose.push(connector);
    return { store, connector };
  }

  it('allows fresh ENOENT install to stay healthy and writable', () => {
    const dir = makeTempDir('ar-082-fresh-');
    dirsToClean.push(dir);
    const store = createRelayStore(dir);
    expect(store.isHealthy()).toBe(true);
    expect(store.getStoreError()).toBeUndefined();

    const saved = store.saveNode(makeValidNodeInput());
    expect(saved.ok).toBe(true);
    const grant = store.ensureDeviceGrant(VALID_APP_KEY);
    expect(grant).not.toBeNull();
    expect(readFileSync(path.join(dir, RELAY_STORE_FILENAME), 'utf8')).toContain('relay.example.com');
  });

  it('protects corrupt/unknown-schema relay-nodes.json byte-for-byte across all 5 audit modes', async () => {
    const modes: Array<{
      name: 'disabledRoutes' | 'enabledRoutes' | 'pairWithGlobalOff' | 'writeAfterBadRead' | 'unknownSchema';
      rawContent: string;
    }> = [
      { name: 'disabledRoutes', rawContent: '{corrupt-json-disabled-routes' },
      { name: 'enabledRoutes', rawContent: '{"version": 1, "nodes": [{"id": "bad"}]}' },
      { name: 'pairWithGlobalOff', rawContent: '{"version": 1, "nodes": "corrupt-pair-off"}' },
      { name: 'writeAfterBadRead', rawContent: 'not-even-json!!!\n' },
      { name: 'unknownSchema', rawContent: JSON.stringify({ version: 27, future: { keep: true }, nodes: [] }, null, 2) },
    ];

    for (const mode of modes) {
      const dir = makeTempDir(`ar-082-${mode.name}-`);
      dirsToClean.push(dir);
      const filePath = path.join(dir, RELAY_STORE_FILENAME);
      const originalBytes = Buffer.from(mode.rawContent, 'utf8');
      writeFileSync(filePath, originalBytes);

      const { store, connector } = await makeConnectorForDir(dir);
      expect(store.isHealthy(), mode.name).toBe(false);
      expect(store.getStoreError(), mode.name).toBe(RELAY_STORE_CORRUPT_ERROR);
      expect(store.listNodes(), mode.name).toEqual([]);
      expect(store.listDeviceGrants(), mode.name).toEqual([]);

      if (mode.name === 'disabledRoutes') {
        connector.setEnabled(false);
        expect(await connector.getDeviceRelays(VALID_APP_KEY)).toEqual([]);
        expect(connector.getDisabledRelayIds(VALID_APP_KEY)).toEqual([]);
      } else if (mode.name === 'enabledRoutes') {
        connector.setEnabled(true);
        expect(await connector.getDeviceRelays(VALID_APP_KEY)).toEqual([]);
        expect(connector.getDisabledRelayIds(VALID_APP_KEY)).toEqual([]);
      } else if (mode.name === 'pairWithGlobalOff') {
        connector.setEnabled(false);
        expect(await connector.grantDevice(VALID_APP_KEY)).toEqual([]);
      } else {
        expect(store.saveNode(makeValidNodeInput())).toEqual({
          ok: false,
          code: 'save_failed',
          error: RELAY_STORE_CORRUPT_ERROR,
        });
        expect(store.toggleNode('node-1', false)).toEqual({
          ok: false,
          code: 'save_failed',
          error: RELAY_STORE_CORRUPT_ERROR,
        });
        expect(store.removeNode('node-1')).toEqual({
          ok: false,
          code: 'save_failed',
          error: RELAY_STORE_CORRUPT_ERROR,
        });
        expect(store.ensureDeviceGrant(VALID_APP_KEY)).toBeNull();
        expect(store.updateVerifyResult('node-1', { lastError: 'err' })).toBeUndefined();
        expect(store.deleteDeviceGrant(VALID_APP_KEY)).toBeUndefined();
        expect(store.clearAllDeviceGrants()).toEqual([]);
        expect(await connector.grantDevice(VALID_APP_KEY)).toEqual([]);
        expect(await connector.getDeviceRelays(VALID_APP_KEY)).toEqual([]);
      }

      const afterBytes = readFileSync(filePath);
      expect(Buffer.compare(afterBytes, originalBytes), `${mode.name} must not overwrite file`).toBe(0);
    }
  });

  it('does not write relay-nodes.json during pairWithGlobalOff even on a healthy store', async () => {
    const dir = makeTempDir('ar-082-healthy-pair-off-');
    dirsToClean.push(dir);
    const { store, connector } = await makeConnectorForDir(dir);
    expect(store.isHealthy()).toBe(true);
    connector.setEnabled(false);
    expect(await connector.grantDevice(VALID_APP_KEY)).toEqual([]);
    expect(store.getDeviceGrant(VALID_APP_KEY)).toBeUndefined();
    expect(() => readFileSync(path.join(dir, RELAY_STORE_FILENAME))).toThrow();
  });

  it('rejects oversized, non-regular, duplicate-id, and invalid-grant relay-nodes.json into read-only mode', () => {
    // 1. Oversized file (> 262144 bytes)
    const dirBig = makeTempDir('ar-082-oversize-');
    dirsToClean.push(dirBig);
    const bigBuf = Buffer.from(`{"version":1,"nodes":[],"pad":"${'x'.repeat(MAX_RELAY_STORE_BYTES)}"}`, 'utf8');
    expect(bigBuf.length).toBeGreaterThan(MAX_RELAY_STORE_BYTES);
    writeFileSync(path.join(dirBig, RELAY_STORE_FILENAME), bigBuf);
    const bigStore = createRelayStore(dirBig);
    expect(bigStore.isHealthy()).toBe(false);
    expect(bigStore.saveNode(makeValidNodeInput()).ok).toBe(false);
    expect(Buffer.compare(readFileSync(path.join(dirBig, RELAY_STORE_FILENAME)), bigBuf)).toBe(0);

    // 2. Non-regular file (directory)
    const dirNotFile = makeTempDir('ar-082-dir-');
    dirsToClean.push(dirNotFile);
    mkdirSync(path.join(dirNotFile, RELAY_STORE_FILENAME));
    const dirStore = createRelayStore(dirNotFile);
    expect(dirStore.isHealthy()).toBe(false);
    expect(dirStore.ensureDeviceGrant(VALID_APP_KEY)).toBeNull();

    // 3. Duplicate node IDs
    const dirDup = makeTempDir('ar-082-dup-');
    dirsToClean.push(dirDup);
    const dupNode = { id: 'dup-id', ...makeValidNodeInput() };
    const dupBuf = Buffer.from(JSON.stringify({ version: 1, nodes: [dupNode, dupNode], deviceGrants: {} }), 'utf8');
    writeFileSync(path.join(dirDup, RELAY_STORE_FILENAME), dupBuf);
    const dupStore = createRelayStore(dirDup);
    expect(dupStore.isHealthy()).toBe(false);
    expect(Buffer.compare(readFileSync(path.join(dirDup, RELAY_STORE_FILENAME)), dupBuf)).toBe(0);

    // 4. Invalid deviceGrants key
    const dirBadGrant = makeTempDir('ar-082-badgrant-');
    dirsToClean.push(dirBadGrant);
    const grantBuf = Buffer.from(JSON.stringify({
      version: 1,
      nodes: [],
      deviceGrants: { 'not-a-64-hex-key': { deviceId: VALID_GW_ID, deviceSecret: VALID_SECRET, createdAt: 1000 } },
    }), 'utf8');
    writeFileSync(path.join(dirBadGrant, RELAY_STORE_FILENAME), grantBuf);
    const grantStore = createRelayStore(dirBadGrant);
    expect(grantStore.isHealthy()).toBe(false);
    expect(Buffer.compare(readFileSync(path.join(dirBadGrant, RELAY_STORE_FILENAME)), grantBuf)).toBe(0);
  });
});

describe('0.8.2 unified host validation, ALPN 3-state, and outer TLS session resumption', () => {
  const dirsToClean: string[] = [];
  const serversToClose: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    clearOuterTlsSessionCache();
    for (const stop of serversToClose.splice(0)) await stop();
    for (const d of dirsToClean.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('enforces unified host matrix in production and allowLoopback override mode', () => {
    const alwaysRejected = [
      '',
      '   ',
      'a'.repeat(254),
      'localhost',
      'singlelabel',
      'relay.example.123',
      '999.999.999.999',
      '0.0.0.0',
      '0.1.2.3',
      '169.254.4.3',
      '169.254.0.1',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '0:0:0:0:0:0:0:0',
      'ff02::1',
      'fe80::1',
      'febf::abcd',
      'fe80::1%eth0',
      '::ffff:192.0.2.1',
      '::ffff:127.0.0.1',
      '::ffff:c000:201',
      '0:0:0:0:0:ffff:c000:201',
      'https://relay.example.com',
      'relay.example.com:443',
      'relay.example.com/path',
      '[2001:db8::1]',
      'relay.example.com\n',
    ];

    for (const host of alwaysRejected) {
      expect(normalizeRelayHost(host), `prod reject ${JSON.stringify(host)}`).toBeNull();
      expect(normalizeRelayHost(host, { allowLoopback: true }), `loopback still rejects ${JSON.stringify(host)}`).toBeNull();
    }

    // Loopback rejected by default
    expect(normalizeRelayHost('127.0.0.1')).toBeNull();
    expect(normalizeRelayHost('127.1.2.3')).toBeNull();
    expect(normalizeRelayHost('::1')).toBeNull();
    expect(normalizeRelayHost('0:0:0:0:0:0:0:1')).toBeNull();

    // Loopback allowed with explicit option or env var
    expect(normalizeRelayHost('127.0.0.1', { allowLoopback: true })).toBe('127.0.0.1');
    expect(normalizeRelayHost('::1', { allowLoopback: true })).toBe('::1');

    vi.stubEnv('AGENTRELAY_ALLOW_LOOPBACK_RELAY', '1');
    expect(normalizeRelayHost('127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeRelayHost('::1')).toBe('::1');
    // Explicit false overrides env var
    expect(normalizeRelayHost('127.0.0.1', { allowLoopback: false })).toBeNull();
    expect(normalizeRelayHost('::1', { allowLoopback: false })).toBeNull();
    // Non-loopback restricted hosts remain rejected even with env var
    expect(normalizeRelayHost('169.254.4.3')).toBeNull();
    expect(normalizeRelayHost('fe80::1')).toBeNull();
    expect(normalizeRelayHost('::ffff:192.0.2.1')).toBeNull();
    expect(normalizeRelayHost('::ffff:c000:201')).toBeNull();
    expect(normalizeRelayHost('localhost')).toBeNull();
    vi.unstubAllEnvs();

    // Valid public/unicast hosts accepted
    expect(normalizeRelayHost('Relay.Example.COM')).toBe('relay.example.com');
    expect(normalizeRelayHost('198.51.100.10')).toBe('198.51.100.10');
    expect(normalizeRelayHost('192.168.1.5')).toBe('192.168.1.5');
    expect(normalizeRelayHost('2001:DB8::1')).toBe('2001:db8::1');

    // Remote address DNS-rebinding validator
    expect(isAllowedRelayRemoteAddress('198.51.100.10')).toBe(true);
    expect(isAllowedRelayRemoteAddress('::ffff:198.51.100.10')).toBe(true);
    expect(isAllowedRelayRemoteAddress('127.0.0.1')).toBe(false);
    expect(isAllowedRelayRemoteAddress('::ffff:127.0.0.1')).toBe(false);
    expect(isAllowedRelayRemoteAddress('::1')).toBe(false);
    expect(isAllowedRelayRemoteAddress('169.254.4.3')).toBe(false);
    expect(isAllowedRelayRemoteAddress('::ffff:169.254.4.3')).toBe(false);
    expect(isAllowedRelayRemoteAddress('fe80::1')).toBe(false);
    expect(isAllowedRelayRemoteAddress('127.0.0.1', { allowLoopback: true })).toBe(true);
    expect(isAllowedRelayRemoteAddress('::ffff:127.0.0.1', { allowLoopback: true })).toBe(true);
    expect(isAllowedRelayRemoteAddress('::1', { allowLoopback: true })).toBe(true);

    // parseRelayAuthReply recognizes AR1 OK POOL
    expect(parseRelayAuthReply('AR1 OK POOL')).toEqual({ ok: true, kind: 'POOL' });
  });

  it('implements ALPN 3-state alignment and caches/evicts outer TLS sessions safely', async () => {
    // 1. Missing ALPN -> allowed when pin + nonce valid
    const dirNoAlpn = makeTempDir('ar-082-no-alpn-');
    dirsToClean.push(dirNoAlpn);
    const noAlpnSrv = await startMockRelayServer(dirNoAlpn, { supportPool: true, alpnProtocols: false });
    serversToClose.push(noAlpnSrv.close);

    const conn1 = await openOuterTls({
      host: '127.0.0.1',
      port: noAlpnSrv.port,
      fingerprint: noAlpnSrv.fingerprint,
      allowLoopback: true,
    });
    expect(conn1.socket.alpnProtocol).toBe(false);
    conn1.socket.destroy();

    // 2. Wrong ALPN -> rejected with alpn_mismatch
    const dirWrongAlpn = makeTempDir('ar-082-wrong-alpn-');
    dirsToClean.push(dirWrongAlpn);
    const wrongAlpnSrv = await startMockRelayServer(dirWrongAlpn, { supportPool: true, alpnProtocols: ['h2'] });
    serversToClose.push(wrongAlpnSrv.close);

    await expect(
      openOuterTls({
        host: '127.0.0.1',
        port: wrongAlpnSrv.port,
        fingerprint: wrongAlpnSrv.fingerprint,
        allowLoopback: true,
      }),
    ).rejects.toMatchObject({ code: 'alpn_mismatch' });

    // 3. Matching ALPN + TLS session caching & eviction on error
    clearOuterTlsSessionCache();
    expect(getOuterTlsSessionCacheSize()).toBe(0);
    const dirAlpn = makeTempDir('ar-082-alpn-ok-');
    dirsToClean.push(dirAlpn);
    const okSrv = await startMockRelayServer(dirAlpn, { supportPool: true, alpnProtocols: [RELAY_ALPN] });
    serversToClose.push(okSrv.close);

    const c1 = await openOuterTls({
      host: '127.0.0.1',
      port: okSrv.port,
      fingerprint: okSrv.fingerprint,
      allowLoopback: true,
    });
    expect(c1.socket.alpnProtocol).toBe(RELAY_ALPN);
    // Allow TLS 1.3 NewSessionTicket to be read and cached if not already cached during AR1 NONCE read.
    c1.socket.resume();
    await waitForCondition(() => getOuterTlsSessionCacheSize() === 1, 2_000);
    c1.socket.destroy();

    const c2 = await openOuterTls({
      host: '127.0.0.1',
      port: okSrv.port,
      fingerprint: okSrv.fingerprint,
      allowLoopback: true,
    });
    expect(c2.socket.isSessionReused()).toBe(true);
    expect(c2.fingerprint).toBe(okSrv.fingerprint);
    c2.socket.destroy();

    // Wrong fingerprint must never reuse the cached session and must fail with pin_mismatch.
    const wrongFp = okSrv.fingerprint.startsWith('0')
      ? `1${okSrv.fingerprint.slice(1)}`
      : `0${okSrv.fingerprint.slice(1)}`;
    await expect(
      openOuterTls({
        host: '127.0.0.1',
        port: okSrv.port,
        fingerprint: wrongFp,
        allowLoopback: true,
      }),
    ).rejects.toMatchObject({ code: 'pin_mismatch' });

    // Production openOuterTls rejects 127.0.0.1 when allowLoopback is false
    await expect(
      openOuterTls({
        host: '127.0.0.1',
        port: okSrv.port,
        fingerprint: okSrv.fingerprint,
      }),
    ).rejects.toMatchObject({ code: 'invalid_endpoint' });
  });
});

describe('0.8.2 standby pool (AR1 POOL + BIND), 0.8.1 fallback, name-only edit, and disabledRelayIds', () => {
  const dirsToClean: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearOuterTlsSessionCache();
    for (const fn of cleanups.splice(0)) await fn();
    for (const d of dirsToClean.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function setupGatewayHarness(opts: { mockRelay: MockRelayHandle; poolMaxAgeMs?: number }) {
    const gwDir = makeTempDir('ar-082-gw-');
    dirsToClean.push(gwDir);
    const rawIdentity = await generatePhoneLanIdentity(gwDir);
    const cert = new X509Certificate(rawIdentity.cert);
    const gatewayFingerprint = cert.fingerprint256.replaceAll(':', '').toLowerCase();
    const phoneIdentity = { ...rawIdentity, fingerprint: gatewayFingerprint };

    const app = express();
    app.get('/health', (_req, res) => { res.json({ ok: true }); });

    let paused = false;
    const store = createRelayStore(gwDir, undefined, { allowLoopback: true });
    const connector = createRelayConnector({
      store,
      phoneIdentity,
      requestListener: app,
      upgradeHandler: (_req, sock) => { sock.destroy(); },
      getActiveMobileAppKeys: () => new Set([VALID_APP_KEY]),
      isDevicePaused: () => paused,
      allowLoopback: true,
      pingIntervalMs: 5_000,
      pongTimeoutMs: 15_000,
      backoffMinMs: 80,
      backoffMaxMs: 250,
      ...(opts.poolMaxAgeMs !== undefined ? { poolMaxAgeMs: opts.poolMaxAgeMs } : {}),
    });
    cleanups.push(() => connector.close());

    const saved = connector.saveNode({
      name: 'Node Primary',
      host: '127.0.0.1',
      port: opts.mockRelay.port,
      fingerprint: opts.mockRelay.fingerprint,
      gatewayId: opts.mockRelay.gatewayId,
      gatewaySecret: opts.mockRelay.gatewaySecret,
      enabled: true,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error(saved.error);

    connector.setEnabled(true);
    await waitForCondition(() => connector.status().relayReady);
    const granted = await connector.grantDevice(VALID_APP_KEY);
    expect(granted).toHaveLength(1);

    return {
      gwDir,
      store,
      connector,
      nodeId: saved.node.id,
      grant: granted[0]!,
      gatewayFingerprint,
      setPaused: (v: boolean) => { paused = v; },
    };
  }

  it('warms 2 AR1 POOL sockets, serves streams via BIND fast path, falls back to AR1 ACCEPT on warm EOF, and cleans up on CONTROL drop', async () => {
    const relayDir = makeTempDir('ar-082-mock082-');
    dirsToClean.push(relayDir);
    const mockRelay = await startMockRelayServer(relayDir, { supportPool: true });
    cleanups.push(mockRelay.close);

    const { connector, nodeId, grant, gatewayFingerprint } = await setupGatewayHarness({ mockRelay });

    // Wait for standby pool to warm 2 sockets.
    await waitForCondition(() => connector.getPoolStateForNode(nodeId)?.warmCount === 2);
    expect(connector.getPoolStateForNode(nodeId)).toEqual({ warmCount: 2, poolSupported: true });
    expect(mockRelay.stats.activePoolSockets).toBe(2);

    // 1. Fast path: incoming stream should use BIND and zero AR1 ACCEPT.
    const res1 = await healthOverMockRelay({
      port: mockRelay.port,
      relayFingerprint: mockRelay.fingerprint,
      gatewayId: mockRelay.gatewayId,
      deviceId: grant.deviceId,
      deviceSecret: grant.deviceSecret,
      gatewayFingerprint,
    });
    expect(res1).toEqual({ statusCode: 200, body: { ok: true } });
    expect(mockRelay.stats.bindRequests).toBe(1);
    expect(mockRelay.stats.acceptRequests).toBe(0);

    // Pool automatically refills back to 2.
    await waitForCondition(() => connector.getPoolStateForNode(nodeId)?.warmCount === 2);

    // 2. Warm socket fails before reply (EOF) -> seamless fallback to openOuterTls + AR1 ACCEPT!
    mockRelay.setFailNextBindWithClose(true);
    const res2 = await healthOverMockRelay({
      port: mockRelay.port,
      relayFingerprint: mockRelay.fingerprint,
      gatewayId: mockRelay.gatewayId,
      deviceId: grant.deviceId,
      deviceSecret: grant.deviceSecret,
      gatewayFingerprint,
    });
    expect(res2).toEqual({ statusCode: 200, body: { ok: true } });
    expect(mockRelay.stats.bindRequests).toBe(2);
    expect(mockRelay.stats.acceptRequests).toBe(1);

    // 3. CONTROL drop destroys warm sockets and re-warms after reconnect.
    await waitForCondition(() => connector.getPoolStateForNode(nodeId)?.warmCount === 2);
    mockRelay.dropControl();
    await waitForCondition(() => mockRelay.stats.controlConnects >= 2);
    await waitForCondition(() => connector.status().relayReady);
    await waitForCondition(() => connector.getPoolStateForNode(nodeId)?.warmCount === 2);
    expect(mockRelay.stats.activePoolSockets).toBe(2);
  });

  it('disables pooling cleanly against a 0.8.1 relay returning AR1 ERR bad_request and falls back to AR1 ACCEPT', async () => {
    const relayDir = makeTempDir('ar-082-mock081-');
    dirsToClean.push(relayDir);
    const mockRelay = await startMockRelayServer(relayDir, { supportPool: false });
    cleanups.push(mockRelay.close);

    const { connector, nodeId, grant, gatewayFingerprint } = await setupGatewayHarness({ mockRelay });

    await waitForCondition(() => connector.getPoolStateForNode(nodeId)?.poolSupported === false);
    expect(connector.getPoolStateForNode(nodeId)).toEqual({ warmCount: 0, poolSupported: false });
    expect(mockRelay.stats.poolRequests).toBe(1);

    // Node stays connected with zero errors.
    const nodes = connector.listSanitizedNodes();
    expect(nodes[0]).toMatchObject({ connected: true, statusLabel: '已连接' });
    expect(nodes[0]?.lastError).toBeUndefined();

    // Stream still works cleanly via classic AR1 ACCEPT.
    const res = await healthOverMockRelay({
      port: mockRelay.port,
      relayFingerprint: mockRelay.fingerprint,
      gatewayId: mockRelay.gatewayId,
      deviceId: grant.deviceId,
      deviceSecret: grant.deviceSecret,
      gatewayFingerprint,
    });
    expect(res).toEqual({ statusCode: 200, body: { ok: true } });
    expect(mockRelay.stats.acceptRequests).toBe(1);
    expect(mockRelay.stats.bindRequests).toBe(0);
    // No extra POOL retries after bad_request.
    expect(mockRelay.stats.poolRequests).toBe(1);
  });

  it('preserves live CONTROL and warm pool on name-only node edit, but reconnects when connection params change', async () => {
    const relayDir = makeTempDir('ar-082-rename-');
    dirsToClean.push(relayDir);
    const mockRelay = await startMockRelayServer(relayDir, { supportPool: true });
    cleanups.push(mockRelay.close);

    const { connector, nodeId, grant, gatewayFingerprint } = await setupGatewayHarness({ mockRelay });
    await waitForCondition(() => connector.getPoolStateForNode(nodeId)?.warmCount === 2);
    expect(mockRelay.stats.controlConnects).toBe(1);
    const poolCountBefore = mockRelay.stats.poolRequests;

    // Name-only edit (omitting gatewaySecret preserves existing secret).
    const renamed = connector.saveNode({
      id: nodeId,
      name: 'Node Renamed Live',
      host: '127.0.0.1',
      port: mockRelay.port,
      fingerprint: mockRelay.fingerprint,
      gatewayId: mockRelay.gatewayId,
    });
    expect(renamed.ok).toBe(true);
    expect(connector.listSanitizedNodes()[0]?.name).toBe('Node Renamed Live');

    // CONTROL was NOT dropped and warm pool was NOT recreated.
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(mockRelay.stats.controlConnects).toBe(1);
    expect(mockRelay.stats.poolRequests).toBe(poolCountBefore);
    expect(connector.status().relayReady).toBe(true);

    // Traffic still flows over existing CONTROL + warm pool.
    const res = await healthOverMockRelay({
      port: mockRelay.port,
      relayFingerprint: mockRelay.fingerprint,
      gatewayId: mockRelay.gatewayId,
      deviceId: grant.deviceId,
      deviceSecret: grant.deviceSecret,
      gatewayFingerprint,
    });
    expect(res).toEqual({ statusCode: 200, body: { ok: true } });

    // Rotating gatewaySecret DOES trigger reconnect.
    const rotated = connector.saveNode({
      id: nodeId,
      name: 'Node Renamed Live',
      host: '127.0.0.1',
      port: mockRelay.port,
      fingerprint: mockRelay.fingerprint,
      gatewayId: mockRelay.gatewayId,
      gatewaySecret: randomBytes(32).toString('base64url'),
    });
    expect(rotated.ok).toBe(true);
    // Old controller stopped -> new controller attempted to connect (unauthorized with wrong secret, so controlConnects doesn't increment, but relayReady drops!).
    await waitForCondition(() => !connector.status().relayReady, 3_000);
  });

  it('exposes disabledRelayIds on /api/app/routes for disabled nodes and omits deleted nodes', async () => {
    const dataDir = makeTempDir('ar-082-routes-');
    dirsToClean.push(dataDir);
    vi.stubEnv('DATA_DIR', dataDir);
    vi.resetModules();

    const auth = await import('./auth.js');
    const sessionStore = await import('./session-store.js');
    const { desktopPairing } = await import('./desktop-pairing.js');

    await auth.setPassword('synthetic-082-routes-pw');
    const rawIdentity = await generatePhoneLanIdentity(dataDir);
    const cert = new X509Certificate(rawIdentity.cert);
    const phoneIdentity = {
      ...rawIdentity,
      fingerprint: cert.fingerprint256.replaceAll(':', '').toLowerCase(),
    };

    const install = randomBytes(32).toString('base64url');
    const appKey = createHash('sha256').update(install).digest('hex');
    const token = auth.replaceAppSession(appKey);
    const cookieHeader = auth.sessionCookie(token, true).split(';')[0]!;
    const session = auth.readSessionCookie(cookieHeader)!;
    expect(sessionStore.registeredAppKey(dataDir, session.sid)).toBe(appKey);

    let paused = false;
    const store = createRelayStore(dataDir);
    const connector = createRelayConnector({
      store,
      phoneIdentity,
      requestListener: (_req, res) => { res.statusCode = 200; res.end('ok'); },
      upgradeHandler: (_req, sock) => { sock.destroy(); },
      getActiveMobileAppKeys: () => new Set([appKey]),
      isDevicePaused: () => paused,
    });
    cleanups.push(() => connector.close());

    const nodeA = connector.saveNode(makeValidNodeInput({ id: 'node-a', name: 'Node A', host: 'a.relay.example.com', enabled: true }));
    const nodeB = connector.saveNode(makeValidNodeInput({ id: 'node-b', name: 'Node B', host: 'b.relay.example.com', enabled: true }));
    expect(nodeA.ok && nodeB.ok).toBe(true);
    connector.setEnabled(true);

    const app = express();
    app.use((req, _res, next) => {
      Object.defineProperty(req, 'secure', { value: true });
      next();
    });
    app.use(desktopPairing({
      codexStatus: () => 'ready',
      recheck: () => {},
      ownsPhoneSocket: () => true,
      entry: () => ({
        ready: true,
        urls: [],
        lanUrls: ['https://192.168.1.20:4547'],
        fingerprint: phoneIdentity.fingerprint,
        relayReady: true,
        label: 'fixture',
      }),
      relay: {
        issuePairTickets: async () => [],
        clearPairTickets: () => {},
        grantDevice: key => connector.grantDevice(key),
        getDeviceRelays: key => connector.getDeviceRelays(key),
        getDisabledRelayIds: key => connector.getDisabledRelayIds(key),
      },
    }));

    const srv = http.createServer(app);
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    cleanups.push(() => new Promise<void>(resolve => srv.close(() => resolve())));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected port');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const fetchRoutes = async () => {
      const r = await fetch(`${baseUrl}/api/app/routes`, { headers: { Cookie: cookieHeader } });
      expect(r.status).toBe(200);
      return await r.json() as { relays: Array<{ id: string }>; disabledRelayIds: string[] };
    };

    // 1. Both enabled -> relays=[node-a, node-b], disabledRelayIds=[]
    const r1 = await fetchRoutes();
    expect(r1.relays.map(n => n.id)).toEqual(['node-a', 'node-b']);
    expect(r1.disabledRelayIds).toEqual([]);

    // 2. Disable node-b -> relays=[node-a], disabledRelayIds=['node-b']
    expect(connector.toggleNode('node-b', false).ok).toBe(true);
    const r2 = await fetchRoutes();
    expect(r2.relays.map(n => n.id)).toEqual(['node-a']);
    expect(r2.disabledRelayIds).toEqual(['node-b']);

    // 3. Delete node-b -> relays=[node-a], disabledRelayIds=[]
    expect(connector.removeNode('node-b').ok).toBe(true);
    const r3 = await fetchRoutes();
    expect(r3.relays.map(n => n.id)).toEqual(['node-a']);
    expect(r3.disabledRelayIds).toEqual([]);

    // 4. Disable remaining node-a -> relays=[], disabledRelayIds=['node-a']
    expect(connector.toggleNode('node-a', false).ok).toBe(true);
    const r4 = await fetchRoutes();
    expect(r4.relays).toEqual([]);
    expect(r4.disabledRelayIds).toEqual(['node-a']);

    // 5. Paused device -> relays=[], disabledRelayIds=[]
    paused = true;
    const r5 = await fetchRoutes();
    expect(r5.relays).toEqual([]);
    expect(r5.disabledRelayIds).toEqual([]);
    paused = false;

    // 6. Global relay disabled -> relays=[], disabledRelayIds=[]
    connector.setEnabled(false);
    const r6 = await fetchRoutes();
    expect(r6.relays).toEqual([]);
    expect(r6.disabledRelayIds).toEqual([]);
  });
});
