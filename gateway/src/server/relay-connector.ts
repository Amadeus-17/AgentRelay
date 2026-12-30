import http, { type IncomingMessage, type RequestListener } from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import tls, { type TLSSocket } from 'node:tls';
import type { Request, RequestHandler } from 'express';

import type { AuthRevocationListener } from './auth.js';
import * as relayProtocol from './relay-protocol.js';
import {
  canonicalizeRelayHostValue,
  computeRelayMacFromSecret,
  deriveRelayKeyHex,
  generateRelayId,
  generateRelaySecret,
  parseRelayAuthReply,
  readRelayLine,
  RELAY_MAX_CONTROL_LINE_BYTES,
  RELAY_MAX_HANDSHAKE_LINE_BYTES,
  RelayProtocolError,
  verifyLeafFingerprint,
  writeRelayLine,
} from './relay-protocol.js';
import {
  RELAY_NODE_QUARANTINED_ERROR,
  relayControlIdentityKey,
  sanitizeRelayNode,
  type RelayStore,
  type SanitizedRelayNode,
  type SaveRelayNodeInput,
  type StoredRelayNode,
} from './relay-store.js';

export interface RelaySocketMeta {
  nodeId: string;
  nodeName: string;
  kind: 'DEVICE' | 'PAIR' | 'VERIFY';
  subjectId: string;
  expectedAppKey?: string;
}

export interface RelayPairEndpoint {
  id: string;
  name: string;
  host: string;
  port: number;
  fingerprint: string;
  gatewayId: string;
  pairId: string;
  pairSecret: string;
}

export interface RelayDeviceEndpoint {
  id: string;
  name: string;
  host: string;
  port: number;
  fingerprint: string;
  gatewayId: string;
  deviceId: string;
  deviceSecret: string;
}

export type RelayVerificationLevel = 'full' | 'connectivity_only';

export interface RelayVerifyResult {
  ok: boolean;
  code?: string;
  error?: string;
  verificationLevel?: RelayVerificationLevel;
  connectMs?: number;
  note?: string;
  elapsedMs: number;
  outerTlsVerified: boolean;
  innerTlsVerified: boolean;
  revocationVerified: boolean;
  checkedAt: number;
}

export interface RelayConnectorOptions {
  store: RelayStore;
  phoneIdentity: { cert: string; key: string; fingerprint: string };
  requestListener: RequestListener;
  upgradeHandler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  getActiveMobileAppKeys: () => Set<string>;
  isDevicePaused: (appKey: string) => boolean;
  subscribeAuthRevocation?: (cb: AuthRevocationListener) => () => void;
  onStatusChange?: () => void;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  allowLoopback?: boolean;
  poolTargetSize?: number;
  poolMaxAgeMs?: number;
  now?: () => number;
}

interface WarmPoolEntry {
  socket: TLSSocket;
  createdAt: number;
  recycleTimer: ReturnType<typeof setTimeout>;
  onDrop: () => void;
  onReadable: () => void;
}

interface PendingAck {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActivePairTicket {
  pairId: string;
  pairSecret: string;
  expiresAt: number;
}

export function createRelayPhoneGuard(options: {
  getMeta: (socket: unknown) => RelaySocketMeta | undefined;
  getSessionAppKey: (req: Request) => { hasSession: boolean; appKey?: string };
}): RequestHandler {
  return (req, res, next) => {
    const meta = options.getMeta(req.socket);
    if (!meta) {
      next();
      return;
    }
    if (meta.kind === 'VERIFY') {
      if (req.method === 'GET' && req.path === '/health') {
        next();
        return;
      }
      res.status(403).json({ error: '此验证隧道仅允许健康检查。' });
      return;
    }
    if (meta.kind === 'PAIR') {
      if ((req.method === 'GET' && req.path === '/health') ||
          (req.method === 'POST' && req.path === '/api/app/pair')) {
        next();
        return;
      }
      res.status(403).json({ error: '配对隧道仅允许完成扫码配对。' });
      return;
    }
    if (meta.kind === 'DEVICE' && req.headers.cookie) {
      const sessionInfo = options.getSessionAppKey(req);
      if (sessionInfo.hasSession) {
        if (!meta.expectedAppKey || sessionInfo.appKey !== meta.expectedAppKey) {
          res.status(403).json({ error: '会话与当前中继设备凭据不匹配。' });
          return;
        }
      }
    }
    next();
  };
}

export function checkRelayUpgrade(
  meta: RelaySocketMeta | undefined,
  sessionAppKey: string | undefined,
): { allowed: true } | { allowed: false; status: 403 } {
  if (!meta) return { allowed: true };
  if (meta.kind !== 'DEVICE') return { allowed: false, status: 403 };
  if (!meta.expectedAppKey || sessionAppKey !== meta.expectedAppKey) {
    return { allowed: false, status: 403 };
  }
  return { allowed: true };
}

function humanizeRelayError(err: unknown): { code: string; message: string } {
  if (err instanceof RelayProtocolError) {
    switch (err.code) {
      case 'pin_mismatch':
        return { code: 'pin_mismatch', message: '中继服务器证书指纹与配置不匹配。' };
      case 'alpn_mismatch':
        return { code: 'alpn_mismatch', message: '中继服务器未协商 AR-RELAY/1 协议。' };
      case 'unauthorized':
        return { code: 'unauthorized', message: '中继身份认证失败，请核对 Gateway ID 与密钥。' };
      case 'gateway_offline':
        return { code: 'gateway_offline', message: '中继控制通道尚未就绪。' };
      case 'rate_limited':
        return { code: 'rate_limited', message: '中继连接过于频繁，请稍后重试。' };
      case 'handshake_timeout':
        return { code: 'handshake_timeout', message: '中继握手超时，请检查网络或服务器状态。' };
      case 'invalid_endpoint':
        return { code: 'invalid_endpoint', message: err.message };
      default:
        return { code: err.code || 'verify_failed', message: err.message || '中继连接失败。' };
    }
  }
  return { code: 'connect_failed', message: '无法连接中继服务器，请检查地址、端口和防火墙。' };
}

function requestHealthOverInnerTls(
  outerSocket: TLSSocket,
  expectedGatewayFingerprint: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const innerSocket = tls.connect({
      socket: outerSocket,
      servername: 'agentrelay.local',
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      rejectUnauthorized: false,
    });

    const cleanup = () => {
      clearTimeout(timer);
      innerSocket.off('error', onError);
    };
    const finish = (err?: Error, ok = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!innerSocket.destroyed) innerSocket.destroy();
      if (!outerSocket.destroyed) outerSocket.destroy();
      if (err) reject(err);
      else resolve(ok);
    };

    const timer = setTimeout(() => {
      finish(new RelayProtocolError('handshake_timeout', '内层网关 TLS 或健康检查超时。'));
    }, timeoutMs);
    timer.unref();

    const onError = (err: Error) => {
      finish(new RelayProtocolError('inner_tls_failed', err.message || '内层网关 TLS 连接失败。'));
    };
    innerSocket.on('error', onError);

    innerSocket.once('secureConnect', () => {
      if (!verifyLeafFingerprint(innerSocket, expectedGatewayFingerprint)) {
        finish(new RelayProtocolError('inner_tls_failed', '内层网关 TLS 证书指纹校验失败。'));
        return;
      }
      const req = http.request(
        {
          createConnection: () => innerSocket,
          host: '127.0.0.1',
          path: '/health',
          method: 'GET',
          headers: {
            Host: 'agentrelay.local',
            Connection: 'close',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > 64 * 1024) {
              req.destroy();
              finish(new RelayProtocolError('inner_tls_failed', '内层网关健康检查响应过大。'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (res.statusCode !== 200) {
              finish(new RelayProtocolError('inner_tls_failed', `内层网关健康检查返回 HTTP ${res.statusCode ?? 0}。`));
              return;
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ok?: unknown };
              if (parsed.ok === true) {
                finish(undefined, true);
              } else {
                finish(new RelayProtocolError('inner_tls_failed', '内层网关健康检查响应无效。'));
              }
            } catch {
              finish(new RelayProtocolError('inner_tls_failed', '内层网关健康检查 JSON 解析失败。'));
            }
          });
          res.on('error', (err) => {
            finish(new RelayProtocolError('inner_tls_failed', err.message || '读取内层健康检查失败。'));
          });
        },
      );
      req.on('error', (err) => {
        finish(new RelayProtocolError('inner_tls_failed', err.message || '发送内层健康检查请求失败。'));
      });
      req.end();
    });
  });
}

export function createRelayConnector(options: RelayConnectorOptions) {
  const { store, phoneIdentity } = options;
  const now = options.now ?? Date.now;
  const pingIntervalMs = options.pingIntervalMs ?? 20_000;
  const pongTimeoutMs = options.pongTimeoutMs ?? 50_000;
  const backoffMinMs = options.backoffMinMs ?? 1_000;
  const backoffMaxMs = options.backoffMaxMs ?? 15_000;
  const connectTimeoutMs = options.connectTimeoutMs ?? 4_000;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 4_000;
  const targetPoolSize = Math.max(0, options.poolTargetSize ?? 2);
  const poolMaxAgeMs = Math.max(1_000, options.poolMaxAgeMs ?? 45_000);
  const allowLoopback = options.allowLoopback ?? store.getAllowLoopbackOption?.();
  const outerTlsLoopbackOpt = () => (allowLoopback !== undefined ? { allowLoopback } : {});

  let relayEnabled = false;
  let closed = false;

  const outerMeta = new WeakMap<TLSSocket, RelaySocketMeta>();
  const innerMeta = new WeakMap<TLSSocket, RelaySocketMeta>();
  const allTrackedSockets = new Set<TLSSocket>();
  const nodeSockets = new Map<string, Set<TLSSocket>>();
  const appKeySockets = new Map<string, Set<TLSSocket>>();
  const pairSockets = new Set<TLSSocket>();
  const activePairTickets = new Map<string, ActivePairTicket>();
  const verifySubjects = new Set<string>();

  function trackSocket(socket: TLSSocket, meta: RelaySocketMeta): void {
    allTrackedSockets.add(socket);
    let byNode = nodeSockets.get(meta.nodeId);
    if (!byNode) {
      byNode = new Set<TLSSocket>();
      nodeSockets.set(meta.nodeId, byNode);
    }
    byNode.add(socket);

    if (meta.kind === 'DEVICE' && meta.expectedAppKey) {
      let byApp = appKeySockets.get(meta.expectedAppKey);
      if (!byApp) {
        byApp = new Set<TLSSocket>();
        appKeySockets.set(meta.expectedAppKey, byApp);
      }
      byApp.add(socket);
    } else if (meta.kind === 'PAIR') {
      pairSockets.add(socket);
    }

    socket.once('close', () => {
      allTrackedSockets.delete(socket);
      nodeSockets.get(meta.nodeId)?.delete(socket);
      if (nodeSockets.get(meta.nodeId)?.size === 0) nodeSockets.delete(meta.nodeId);
      if (meta.expectedAppKey) {
        appKeySockets.get(meta.expectedAppKey)?.delete(socket);
        if (appKeySockets.get(meta.expectedAppKey)?.size === 0) appKeySockets.delete(meta.expectedAppKey);
      }
      pairSockets.delete(socket);
    });
  }

  function destroySocketSet(sockets: Iterable<TLSSocket> | undefined): void {
    if (!sockets) return;
    for (const sock of [...sockets]) {
      try { sock.destroy(); } catch { /* Already closed. */ }
    }
  }

  const relayHttpsServer = https.createServer(
    { cert: phoneIdentity.cert, key: phoneIdentity.key, minVersion: 'TLSv1.2' },
    options.requestListener,
  );
  relayHttpsServer.keepAliveTimeout = 75_000;
  relayHttpsServer.headersTimeout = 80_000;
  relayHttpsServer.on('upgrade', options.upgradeHandler);
  relayHttpsServer.on('tlsClientError', () => { /* Ignore untrusted client handshake errors cleanly. */ });
  relayHttpsServer.on('error', () => { /* Never crash on internal non-listening HTTPS server errors. */ });
  relayHttpsServer.on('secureConnection', (innerSocket: TLSSocket) => {
    innerSocket.on('error', () => { /* Ignore abrupt inner reset cleanly. */ });
    const parent = (innerSocket as unknown as { _parent?: TLSSocket })._parent;
    const meta = parent ? outerMeta.get(parent) : undefined;
    if (!meta || closed) {
      innerSocket.destroy();
      parent?.destroy();
      return;
    }
    if (meta.kind === 'DEVICE') {
      if (!relayEnabled || !meta.expectedAppKey ||
          !options.getActiveMobileAppKeys().has(meta.expectedAppKey) ||
          options.isDevicePaused(meta.expectedAppKey) ||
          store.getDeviceGrant(meta.expectedAppKey)?.deviceId !== meta.subjectId) {
        innerSocket.destroy();
        parent?.destroy();
        return;
      }
    } else if (meta.kind === 'PAIR') {
      const ticket = activePairTickets.get(meta.nodeId);
      if (!relayEnabled || !ticket || ticket.pairId !== meta.subjectId || ticket.expiresAt <= now()) {
        innerSocket.destroy();
        parent?.destroy();
        return;
      }
    } else if (meta.kind === 'VERIFY') {
      if (!verifySubjects.has(`${meta.nodeId}:${meta.subjectId}`)) {
        innerSocket.destroy();
        parent?.destroy();
        return;
      }
    }

    innerMeta.set(innerSocket, meta);
    trackSocket(innerSocket, meta);
    innerSocket.once('close', () => {
      if (parent && !parent.destroyed) parent.destroy();
    });
    parent?.once('close', () => {
      if (!innerSocket.destroyed) innerSocket.destroy();
    });
  });

  function buildAuthoritativeSyncLines(): string {
    const activeKeys = options.getActiveMobileAppKeys();
    const eligible = store.listDeviceGrants()
      .filter(({ appKey }) => activeKeys.has(appKey) && !options.isDevicePaused(appKey))
      .sort((a, b) => b.grant.createdAt - a.grant.createdAt)
      .slice(0, 1024);
    const rows = eligible.map(({ grant }) => `DEV ${grant.deviceId} ${deriveRelayKeyHex(grant.deviceSecret)}`);
    return [`SYNC_DEVICES ${rows.length}`, ...rows, 'END_SYNC'].join('\n') + '\n';
  }

  async function acceptIncomingStream(
    node: StoredRelayNode,
    streamId: string,
    kind: 'DEVICE' | 'PAIR',
    subjectId: string,
    verifyOnly = false,
  ): Promise<void> {
    if (closed) return;

    let meta: RelaySocketMeta;
    const verifyKey = `${node.id}:${subjectId}`;
    if (kind === 'DEVICE' && verifySubjects.has(verifyKey)) {
      meta = { nodeId: node.id, nodeName: node.name, kind: 'VERIFY', subjectId };
    } else if (verifyOnly) {
      return;
    } else if (kind === 'PAIR') {
      if (!relayEnabled) return;
      const ticket = activePairTickets.get(node.id);
      if (!ticket || ticket.pairId !== subjectId || ticket.expiresAt <= now()) return;
      meta = { nodeId: node.id, nodeName: node.name, kind: 'PAIR', subjectId };
    } else {
      if (!relayEnabled) return;
      const appKey = store.findAppKeyByDeviceId(subjectId);
      if (!appKey || !options.getActiveMobileAppKeys().has(appKey) || options.isDevicePaused(appKey)) {
        const ctrl = controllers.get(node.id);
        if (ctrl?.isConnected()) {
          void ctrl.sendCommand(`REVOKE_DEVICE ${subjectId}\n`).catch(() => {});
        }
        return;
      }
      meta = { nodeId: node.id, nodeName: node.name, kind: 'DEVICE', subjectId, expectedAppKey: appKey };
    }

    let outerSocket: TLSSocket | undefined;
    try {
      if (!verifyOnly) {
        const ctrl = controllers.get(node.id);
        if (ctrl?.isConnected()) {
          const warm = await ctrl.claimWarmSocket(streamId, handshakeTimeoutMs);
          if (warm) {
            outerSocket = warm;
          }
        }
      }

      if (!outerSocket) {
        const conn = await relayProtocol.openOuterTls({
          host: node.host,
          port: node.port,
          fingerprint: node.fingerprint,
          connectTimeoutMs,
          handshakeTimeoutMs,
          ...outerTlsLoopbackOpt(),
        });
        outerSocket = conn.socket;
        outerSocket.on('error', () => { /* Ignore abrupt outer reset cleanly. */ });

        const mac = computeRelayMacFromSecret(
          node.gatewaySecret,
          'ACCEPT',
          node.gatewayId,
          streamId,
          conn.nonce,
          conn.fingerprint,
        );
        await writeRelayLine(outerSocket, `AR1 ACCEPT ${node.gatewayId} ${streamId} ${mac}\n`);
        const replyLine = await readRelayLine(outerSocket, RELAY_MAX_HANDSHAKE_LINE_BYTES, handshakeTimeoutMs);
        const reply = parseRelayAuthReply(replyLine);
        if (!reply || !reply.ok || reply.kind !== 'STREAM') {
          outerSocket.destroy();
          return;
        }
      }

      // Final authorization check right before handing off to inner HTTPS server.
      if (closed) {
        outerSocket.destroy();
        return;
      }
      if (meta.kind === 'VERIFY') {
        if (!verifySubjects.has(verifyKey)) {
          outerSocket.destroy();
          return;
        }
      } else if (meta.kind === 'PAIR') {
        const ticket = activePairTickets.get(node.id);
        if (!relayEnabled || !ticket || ticket.pairId !== subjectId || ticket.expiresAt <= now()) {
          outerSocket.destroy();
          return;
        }
      } else if (meta.kind === 'DEVICE') {
        const currentNode = store.getNode(node.id);
        if (!relayEnabled || !currentNode?.enabled || !meta.expectedAppKey ||
            !options.getActiveMobileAppKeys().has(meta.expectedAppKey) ||
            options.isDevicePaused(meta.expectedAppKey) ||
            store.getDeviceGrant(meta.expectedAppKey)?.deviceId !== subjectId) {
          outerSocket.destroy();
          return;
        }
      }

      outerMeta.set(outerSocket, meta);
      trackSocket(outerSocket, meta);
      relayHttpsServer.emit('connection', outerSocket);
    } catch {
      if (outerSocket && !outerSocket.destroyed) outerSocket.destroy();
    }
  }

  const nodeGenerations = new Map<string, number>();
  const bumpNodeGeneration = (nodeId: string): number => {
    const next = (nodeGenerations.get(nodeId) ?? 0) + 1;
    nodeGenerations.set(nodeId, next);
    return next;
  };

  function sameConnectionConfig(a: StoredRelayNode, b: StoredRelayNode): boolean {
    return canonicalizeRelayHostValue(a.host) === canonicalizeRelayHostValue(b.host) &&
      a.port === b.port &&
      a.fingerprint === b.fingerprint &&
      a.gatewayId === b.gatewayId &&
      a.gatewaySecret === b.gatewaySecret;
  }

  class NodeController {
    private node: StoredRelayNode;
    private readonly generation: number;
    private stopped = false;
    private connected = false;
    private runtimeError: string | undefined;
    private lastConnectMs: number | undefined;
    private socket: TLSSocket | undefined;
    private abortCtrl: AbortController | undefined;
    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    private pingTimer: ReturnType<typeof setInterval> | undefined;
    private watchdogTimer: ReturnType<typeof setInterval> | undefined;
    private backoffAttempt = 0;
    private lastPongAt = 0;
    private pendingAcks: PendingAck[] = [];
    private commandChain: Promise<void> = Promise.resolve();
    private lineBuffer: Buffer = Buffer.alloc(0);
    private warmPool: WarmPoolEntry[] = [];
    private poolInFlight = 0;
    private poolSupported = true;
    private poolConfirmed = false;
    private poolFailCount = 0;
    private poolRefillTimer: ReturnType<typeof setTimeout> | undefined;
    private poolAbortCtrl: AbortController | undefined;
    private controlEpoch = 0;

    constructor(node: StoredRelayNode, generation: number) {
      this.node = { ...node };
      this.generation = generation;
    }

    private isStale(): boolean {
      return this.stopped || closed || nodeGenerations.get(this.node.id) !== this.generation;
    }

    getNode(): StoredRelayNode {
      return { ...this.node };
    }

    matchesConfig(other: StoredRelayNode): boolean {
      return sameConnectionConfig(this.node, other);
    }

    getLastConnectMs(): number | undefined {
      return this.lastConnectMs;
    }

    updateDisplayName(name: string): void {
      this.node = { ...this.node, name };
    }

    getPoolState(): { warmCount: number; poolSupported: boolean } {
      return { warmCount: this.warmPool.length, poolSupported: this.poolSupported };
    }

    isConnected(): boolean {
      return this.connected && !this.isStale();
    }

    getRuntimeError(): string | undefined {
      return this.runtimeError;
    }

    start(): void {
      if (this.stopped || closed) return;
      void this.connectLoop();
    }

    reconnectNow(): void {
      if (this.stopped || closed) return;
      if (this.connected) return;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
      }
      this.backoffAttempt = 0;
      if (!this.socket && !this.abortCtrl) {
        void this.connectLoop();
      }
    }

    dropControlForTest(): void {
      if (this.socket && !this.socket.destroyed) {
        this.socket.destroy();
      }
    }

    stop(): void {
      this.stopped = true;
      const wasConnected = this.connected;
      this.connected = false;
      this.clearWarmPool();
      this.clearTimers();
      this.abortCtrl?.abort();
      this.abortCtrl = undefined;
      this.failPendingAcks(new RelayProtocolError('closed', '中继控制连接已停止。'));
      if (this.socket && !this.socket.destroyed) {
        this.socket.destroy();
      }
      this.socket = undefined;
      if (wasConnected) options.onStatusChange?.();
    }

    async claimWarmSocket(streamId: string, timeoutMs: number): Promise<TLSSocket | null> {
      if (this.stopped || closed || !this.connected || !this.poolSupported) return null;
      while (this.warmPool.length > 0) {
        const entry = this.warmPool.pop()!;
        clearTimeout(entry.recycleTimer);
        entry.socket.off('close', entry.onDrop);
        entry.socket.off('error', entry.onDrop);
        entry.socket.off('end', entry.onDrop);
        entry.socket.off('readable', entry.onReadable);

        this.ensurePoolWarm();

        const sock = entry.socket;
        if (sock.destroyed || !sock.writable || sock.readableEnded || (now() - entry.createdAt) >= poolMaxAgeMs) {
          if (!sock.destroyed) sock.destroy();
          continue;
        }

        try {
          await writeRelayLine(sock, `BIND ${streamId}\n`);
          const replyLine = await readRelayLine(sock, RELAY_MAX_HANDSHAKE_LINE_BYTES, timeoutMs);
          const reply = parseRelayAuthReply(replyLine);
          if (reply && reply.ok && reply.kind === 'STREAM') {
            return sock;
          }
          if (!sock.destroyed) sock.destroy();
          return null;
        } catch {
          if (!sock.destroyed) sock.destroy();
          return null;
        }
      }
      return null;
    }

    private clearPoolRefillTimer(): void {
      if (this.poolRefillTimer) {
        clearTimeout(this.poolRefillTimer);
        this.poolRefillTimer = undefined;
      }
    }

    private clearWarmPool(): void {
      this.controlEpoch += 1;
      this.clearPoolRefillTimer();
      this.poolAbortCtrl?.abort();
      this.poolAbortCtrl = undefined;
      const entries = this.warmPool.splice(0);
      for (const entry of entries) {
        clearTimeout(entry.recycleTimer);
        entry.socket.off('close', entry.onDrop);
        entry.socket.off('error', entry.onDrop);
        entry.socket.off('end', entry.onDrop);
        entry.socket.off('readable', entry.onReadable);
        if (!entry.socket.destroyed) entry.socket.destroy();
      }
    }

    private schedulePoolRefill(delayMs: number): void {
      if (this.stopped || closed || !this.connected || !this.poolSupported || targetPoolSize <= 0) return;
      if (this.poolRefillTimer) return;
      const epoch = this.controlEpoch;
      this.poolRefillTimer = setTimeout(() => {
        this.poolRefillTimer = undefined;
        if (epoch !== this.controlEpoch || this.stopped || closed || !this.connected || !this.poolSupported) return;
        this.ensurePoolWarm();
      }, delayMs);
      this.poolRefillTimer.unref();
    }

    private ensurePoolWarm(): void {
      if (this.stopped || closed || !this.connected || !this.poolSupported || targetPoolSize <= 0) return;
      const desired = this.poolConfirmed ? targetPoolSize : 1;
      const needed = desired - (this.warmPool.length + this.poolInFlight);
      for (let i = 0; i < needed; i++) {
        void this.warmOneSocket(this.controlEpoch);
      }
    }

    private async warmOneSocket(epoch: number): Promise<void> {
      if (this.stopped || closed || !this.connected || !this.poolSupported || epoch !== this.controlEpoch) return;
      this.poolInFlight += 1;
      let sock: TLSSocket | undefined;
      let added = false;
      try {
        const conn = await relayProtocol.openOuterTls({
          host: this.node.host,
          port: this.node.port,
          fingerprint: this.node.fingerprint,
          connectTimeoutMs,
          handshakeTimeoutMs,
          ...(this.poolAbortCtrl ? { signal: this.poolAbortCtrl.signal } : {}),
          ...outerTlsLoopbackOpt(),
        });
        sock = conn.socket;
        sock.on('error', () => { /* Ignore abrupt warm pool socket reset cleanly. */ });

        if (this.stopped || closed || !this.connected || !this.poolSupported || epoch !== this.controlEpoch) {
          sock.destroy();
          return;
        }

        const mac = computeRelayMacFromSecret(
          this.node.gatewaySecret,
          'POOL',
          this.node.gatewayId,
          'pool',
          conn.nonce,
          conn.fingerprint,
        );
        await writeRelayLine(sock, `AR1 POOL ${this.node.gatewayId} pool ${mac}\n`);
        const replyLine = await readRelayLine(sock, RELAY_MAX_HANDSHAKE_LINE_BYTES, handshakeTimeoutMs);
        const reply = parseRelayAuthReply(replyLine);

        if (reply && !reply.ok && reply.code === 'bad_request') {
          sock.destroy();
          if (epoch === this.controlEpoch) {
            this.poolSupported = false;
            this.clearPoolRefillTimer();
          }
          return;
        }
        if (!reply || !reply.ok || reply.kind !== 'POOL') {
          sock.destroy();
          if (epoch === this.controlEpoch && this.connected && !this.stopped && !closed && this.poolSupported) {
            this.poolFailCount += 1;
            const delay = Math.min(10_000, 1_500 * (2 ** Math.min(this.poolFailCount - 1, 3)));
            this.schedulePoolRefill(delay);
          }
          return;
        }

        if (
          this.stopped ||
          closed ||
          !this.connected ||
          !this.poolSupported ||
          epoch !== this.controlEpoch ||
          this.warmPool.length >= targetPoolSize ||
          sock.destroyed ||
          !sock.writable ||
          sock.readableEnded
        ) {
          sock.destroy();
          return;
        }

        this.poolConfirmed = true;
        this.poolFailCount = 0;

        const poolSock = sock;
        const detachEntry = (item: WarmPoolEntry): boolean => {
          const idx = this.warmPool.indexOf(item);
          if (idx < 0) return false;
          this.warmPool.splice(idx, 1);
          clearTimeout(item.recycleTimer);
          item.socket.off('close', item.onDrop);
          item.socket.off('error', item.onDrop);
          item.socket.off('end', item.onDrop);
          item.socket.off('readable', item.onReadable);
          return true;
        };
        const onDrop = () => {
          if (!detachEntry(entry)) return;
          if (!poolSock.destroyed) poolSock.destroy();
          if (epoch === this.controlEpoch && this.connected && !this.stopped && !closed && this.poolSupported) {
            this.schedulePoolRefill(200);
          }
        };
        const onReadable = () => {
          const chunk = poolSock.read() as Buffer | null;
          if (chunk !== null || poolSock.readableEnded) {
            onDrop();
          }
        };
        const recycleTimer = setTimeout(() => {
          if (!detachEntry(entry)) return;
          if (!poolSock.destroyed) poolSock.destroy();
          if (epoch === this.controlEpoch && this.connected && !this.stopped && !closed && this.poolSupported) {
            this.ensurePoolWarm();
          }
        }, poolMaxAgeMs);
        recycleTimer.unref();

        const entry: WarmPoolEntry = {
          socket: poolSock,
          createdAt: now(),
          recycleTimer,
          onDrop,
          onReadable,
        };
        this.warmPool.push(entry);
        poolSock.on('close', onDrop);
        poolSock.on('error', onDrop);
        poolSock.on('end', onDrop);
        poolSock.on('readable', onReadable);
        if (poolSock.destroyed || poolSock.readableEnded) {
          onDrop();
        } else {
          added = true;
        }
      } catch {
        if (sock && !sock.destroyed) sock.destroy();
        if (epoch === this.controlEpoch && this.connected && !this.stopped && !closed && this.poolSupported) {
          this.poolFailCount += 1;
          const delay = Math.min(10_000, 1_500 * (2 ** Math.min(this.poolFailCount - 1, 3)));
          this.schedulePoolRefill(delay);
        }
      } finally {
        this.poolInFlight = Math.max(0, this.poolInFlight - 1);
      }

      if (added && epoch === this.controlEpoch && this.connected && !this.stopped && !closed && this.poolSupported) {
        this.ensurePoolWarm();
      }
    }

    sendCommand(rawLines: string, timeoutMs = 4_000): Promise<void> {
      const execute = async (): Promise<void> => {
        const sock = this.socket;
        if (this.stopped || !sock || sock.destroyed || !sock.writable) {
          throw new RelayProtocolError('closed', '中继控制连接未就绪。');
        }
        const ackPromise = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            const idx = this.pendingAcks.findIndex(item => item.timer === timer);
            if (idx >= 0) this.pendingAcks.splice(idx, 1);
            reject(new RelayProtocolError('handshake_timeout', '等待中继 ACK 超时。'));
            sock.destroy();
          }, timeoutMs);
          timer.unref();
          this.pendingAcks.push({ resolve, reject, timer });
        });
        try {
          await writeRelayLine(sock, rawLines);
        } catch (err) {
          const last = this.pendingAcks.pop();
          if (last) {
            clearTimeout(last.timer);
            last.reject(err instanceof Error ? err : new Error(String(err)));
          }
          throw err;
        }
        await ackPromise;
      };

      const next = this.commandChain.then(execute, execute);
      this.commandChain = next.catch(() => {});
      return next;
    }

    private clearTimers(): void {
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined; }
      if (this.watchdogTimer) { clearInterval(this.watchdogTimer); this.watchdogTimer = undefined; }
    }

    private failPendingAcks(err: Error): void {
      const items = this.pendingAcks.splice(0);
      for (const item of items) {
        clearTimeout(item.timer);
        item.reject(err);
      }
    }

    private scheduleReconnect(): void {
      if (this.stopped || closed || this.reconnectTimer) return;
      const exp = Math.min(backoffMaxMs, backoffMinMs * 2 ** Math.min(this.backoffAttempt, 6));
      const jitterFactor = 0.75 + Math.random() * 0.5;
      const delay = Math.max(backoffMinMs, Math.min(backoffMaxMs, Math.round(exp * jitterFactor)));
      this.backoffAttempt += 1;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        if (!this.stopped && !closed) void this.connectLoop();
      }, delay);
      this.reconnectTimer.unref();
    }

    private handleControlLine(line: string): void {
      if (line === 'ACK') {
        const next = this.pendingAcks.shift();
        if (next) {
          clearTimeout(next.timer);
          next.resolve();
        }
        return;
      }
      if (line.startsWith('PONG ')) {
        this.lastPongAt = now();
        return;
      }
      const openMatch = /^OPEN ([0-9a-f]{32}) (DEVICE|PAIR) ([0-9a-f]{32})$/.exec(line);
      if (openMatch) {
        void acceptIncomingStream(
          this.node,
          openMatch[1]!,
          openMatch[2]! as 'DEVICE' | 'PAIR',
          openMatch[3]!,
        );
        return;
      }
      const errMatch = /^(?:AR1 )?ERR ([a-z0-9_]{1,48})$/.exec(line);
      if (errMatch) {
        const next = this.pendingAcks.shift();
        if (next) {
          clearTimeout(next.timer);
          next.reject(new RelayProtocolError(errMatch[1]!, `中继返回错误：${errMatch[1]!}`));
        }
      }
    }

    private attachControlReader(sock: TLSSocket): void {
      this.lineBuffer = Buffer.alloc(0);
      sock.on('data', (chunk: Buffer) => {
        if (this.socket !== sock || this.stopped) return;
        this.lineBuffer = this.lineBuffer.length ? Buffer.concat([this.lineBuffer, chunk]) : chunk;
        while (true) {
          const nlIdx = this.lineBuffer.indexOf(0x0a);
          if (nlIdx === -1) {
            if (this.lineBuffer.length > RELAY_MAX_CONTROL_LINE_BYTES) {
              sock.destroy();
              return;
            }
            break;
          }
          if (nlIdx + 1 > RELAY_MAX_CONTROL_LINE_BYTES) {
            sock.destroy();
            return;
          }
          const rawLine = this.lineBuffer.subarray(0, nlIdx).toString('utf8');
          this.lineBuffer = this.lineBuffer.subarray(nlIdx + 1);
          if (rawLine.includes('\r')) {
            sock.destroy();
            return;
          }
          this.handleControlLine(rawLine);
        }
      });
    }

    private async connectLoop(): Promise<void> {
      if (this.isStale()) return;
      const dialStartedAt = now();
      const abortCtrl = new AbortController();
      this.abortCtrl = abortCtrl;
      let sock: TLSSocket | undefined;
      try {
        const conn = await relayProtocol.openOuterTls({
          host: this.node.host,
          port: this.node.port,
          fingerprint: this.node.fingerprint,
          connectTimeoutMs,
          handshakeTimeoutMs,
          signal: abortCtrl.signal,
          ...outerTlsLoopbackOpt(),
        });
        if (this.isStale()) {
          conn.socket.destroy();
          return;
        }
        sock = conn.socket;
        sock.on('error', () => { /* Handled on close. */ });

        const mac = computeRelayMacFromSecret(
          this.node.gatewaySecret,
          'CONTROL',
          this.node.gatewayId,
          'control',
          conn.nonce,
          conn.fingerprint,
        );
        await writeRelayLine(sock, `AR1 CONTROL ${this.node.gatewayId} control ${mac}\n`);
        const replyLine = await readRelayLine(sock, RELAY_MAX_HANDSHAKE_LINE_BYTES, handshakeTimeoutMs);
        const reply = parseRelayAuthReply(replyLine);
        if (!reply) {
          throw new RelayProtocolError('protocol_error', '中继控制握手响应格式无效。');
        }
        if (!reply.ok) {
          throw new RelayProtocolError(reply.code, `中继拒绝控制连接：${reply.code}`);
        }
        if (reply.kind !== 'CONTROL') {
          throw new RelayProtocolError('protocol_error', '中继返回了意外的握手响应。');
        }

        if (this.isStale()) {
          sock.destroy();
          return;
        }

        this.socket = sock;
        this.abortCtrl = undefined;
        this.lastPongAt = now();
        this.attachControlReader(sock);

        const onClosed = () => {
          if (this.socket !== sock) return;
          const wasConnected = this.connected;
          this.connected = false;
          this.socket = undefined;
          this.clearWarmPool();
          this.clearTimers();
          this.failPendingAcks(new RelayProtocolError('closed', '中继控制连接已断开。'));
          if (this.isStale()) return;
          if (wasConnected) options.onStatusChange?.();
          this.scheduleReconnect();
        };
        sock.once('close', onClosed);

        // Immediately sync authoritative non-revoked, non-paused device grants.
        await this.sendCommand(buildAuthoritativeSyncLines(), handshakeTimeoutMs);

        // Re-apply an active pairing ticket if one is still valid for this node.
        const existingPair = activePairTickets.get(this.node.id);
        if (existingPair) {
          const remainingSec = Math.floor((existingPair.expiresAt - now()) / 1000);
          if (remainingSec >= 2) {
            const clampedTtl = Math.max(1, Math.min(600, remainingSec));
            await this.sendCommand(
              `SET_PAIR ${existingPair.pairId} ${deriveRelayKeyHex(existingPair.pairSecret)} ${clampedTtl}\n`,
              handshakeTimeoutMs,
            );
          }
        }

        if (this.isStale() || this.socket !== sock) {
          sock.destroy();
          return;
        }

        this.backoffAttempt = 0;
        this.runtimeError = undefined;
        this.lastConnectMs = Math.max(1, now() - dialStartedAt);
        this.connected = true;
        this.lastPongAt = now();
        this.poolSupported = true;
        this.poolConfirmed = false;
        this.poolFailCount = 0;
        this.poolAbortCtrl?.abort();
        this.poolAbortCtrl = new AbortController();
        options.onStatusChange?.();
        this.ensurePoolWarm();

        this.pingTimer = setInterval(() => {
          if (!this.socket || this.socket.destroyed || this.isStale()) return;
          void writeRelayLine(this.socket, `PING ${now()}\n`).catch(() => {
            this.socket?.destroy();
          });
        }, pingIntervalMs);
        this.pingTimer.unref();

        const watchInterval = Math.max(500, Math.min(5_000, Math.floor(pongTimeoutMs / 4)));
        this.watchdogTimer = setInterval(() => {
          if (!this.socket || this.socket.destroyed || this.isStale()) return;
          if (now() - this.lastPongAt > pongTimeoutMs) {
            this.runtimeError = '中继心跳超时，正在重新连接。';
            this.socket.destroy();
          }
        }, watchInterval);
        this.watchdogTimer.unref();
      } catch (err) {
        this.abortCtrl = undefined;
        if (sock && !sock.destroyed) sock.destroy();
        if (this.socket === sock) this.socket = undefined;
        this.clearWarmPool();
        this.clearTimers();
        const wasConnected = this.connected;
        this.connected = false;
        if (!this.isStale()) {
          this.runtimeError = humanizeRelayError(err).message;
          if (wasConnected) options.onStatusChange?.();
          else options.onStatusChange?.();
          this.scheduleReconnect();
        }
      }
    }
  }

  interface ActiveTempVerifyHandle {
    nodeId: string;
    controlKey: string;
    fingerprint: string;
    gatewayId: string;
    snapshot: StoredRelayNode;
    preemptReason?: 'owner_activated' | 'config_changed';
    cancelSocket: () => void;
  }

  const controllers = new Map<string, NodeController>();
  const conflictOwners = new Map<string, { ownerId: string; ownerName: string }>();
  const verifyMutexes = new Map<string, Promise<unknown>>();
  const activeTempVerifies = new Set<ActiveTempVerifyHandle>();

  function preemptConflictingTempVerifies(): void {
    for (const handle of activeTempVerifies) {
      const current = store.getNode(handle.nodeId);
      if (!current || current.quarantined || !sameConnectionConfig(current, handle.snapshot)) {
        handle.preemptReason = 'config_changed';
        handle.cancelSocket();
        continue;
      }
      if (relayEnabled) {
        const hasActiveOwner =
          (current.enabled && !conflictOwners.has(current.id)) ||
          [...controllers.values()].some((ctrl) => {
            const other = ctrl.getNode();
            return (
              relayControlIdentityKey(other.host, other.port, other.gatewayId) === handle.controlKey ||
              (other.fingerprint === handle.fingerprint && other.gatewayId === handle.gatewayId)
            );
          }) ||
          store.listNodes().some((other) => {
            if (!other.enabled || other.quarantined || conflictOwners.has(other.id)) return false;
            return (
              relayControlIdentityKey(other.host, other.port, other.gatewayId) === handle.controlKey ||
              (other.fingerprint === handle.fingerprint && other.gatewayId === handle.gatewayId)
            );
          });
        if (hasActiveOwner) {
          handle.preemptReason = 'owner_activated';
          handle.cancelSocket();
        }
      }
    }
  }

  function findLiveOrDesiredOwner(target: StoredRelayNode, excludeNodeId?: string): StoredRelayNode | undefined {
    const targetKey = relayControlIdentityKey(target.host, target.port, target.gatewayId);
    for (const [id, ctrl] of controllers.entries()) {
      if (excludeNodeId && id === excludeNodeId) continue;
      const other = ctrl.getNode();
      if (
        relayControlIdentityKey(other.host, other.port, other.gatewayId) === targetKey ||
        (other.fingerprint === target.fingerprint && other.gatewayId === target.gatewayId)
      ) {
        return other;
      }
    }
    if (relayEnabled) {
      for (const other of store.listNodes()) {
        if (excludeNodeId && other.id === excludeNodeId) continue;
        if (!other.enabled || other.quarantined || conflictOwners.has(other.id)) continue;
        if (
          relayControlIdentityKey(other.host, other.port, other.gatewayId) === targetKey ||
          (other.fingerprint === target.fingerprint && other.gatewayId === target.gatewayId)
        ) {
          return other;
        }
      }
    }
    return undefined;
  }

  function withVerifyLock<T>(lockKey: string, work: () => Promise<T>): Promise<T> {
    const prev = verifyMutexes.get(lockKey) ?? Promise.resolve();
    const run = prev.then(work, work);
    const cleanup = run.finally(() => {
      if (verifyMutexes.get(lockKey) === cleanup) {
        verifyMutexes.delete(lockKey);
      }
    });
    verifyMutexes.set(lockKey, cleanup);
    return run;
  }

  function reconcileControllers(): void {
    if (closed) return;
    const storedNodes = store.listNodes();
    const desiredIds = new Set<string>();
    conflictOwners.clear();
    // Preempt any in-flight temporary verify CONTROL sockets BEFORE launching formal controllers.
    preemptConflictingTempVerifies();

    if (relayEnabled) {
      // Group enabled, non-quarantined nodes by canonical endpoint + gatewayId so
      // historical duplicate configs can NEVER create two competing CONTROL owners.
      const groups = new Map<string, StoredRelayNode[]>();
      for (const node of storedNodes) {
        if (!node.enabled || node.quarantined) continue;
        const controlKey = relayControlIdentityKey(node.host, node.port, node.gatewayId);
        let group = groups.get(controlKey);
        if (!group) {
          group = [];
          groups.set(controlKey, group);
        }
        group.push(node);
      }

      for (const group of groups.values()) {
        // Keep the current active controller owner when possible to avoid unnecessary drops.
        const owner = group.find(n => controllers.has(n.id)) ?? group[0]!;
        desiredIds.add(owner.id);
        for (const member of group) {
          if (member.id !== owner.id) {
            conflictOwners.set(member.id, { ownerId: owner.id, ownerName: owner.name });
          }
        }

        const existing = controllers.get(owner.id);
        if (existing) {
          const prev = existing.getNode();
          const connectionChanged = !sameConnectionConfig(prev, owner);
          if (connectionChanged) {
            const nextGen = bumpNodeGeneration(owner.id);
            existing.stop();
            destroySocketSet(nodeSockets.get(owner.id));
            const replacement = new NodeController(owner, nextGen);
            controllers.set(owner.id, replacement);
            replacement.start();
          } else if (prev.name !== owner.name) {
            existing.updateDisplayName(owner.name);
            for (const sock of nodeSockets.get(owner.id) ?? []) {
              const om = outerMeta.get(sock);
              if (om) om.nodeName = owner.name;
              const im = innerMeta.get(sock);
              if (im) im.nodeName = owner.name;
            }
          }
        } else {
          const nextGen = bumpNodeGeneration(owner.id);
          const controller = new NodeController(owner, nextGen);
          controllers.set(owner.id, controller);
          controller.start();
        }
      }
    }

    for (const [id, controller] of [...controllers.entries()]) {
      if (!desiredIds.has(id)) {
        bumpNodeGeneration(id);
        controller.stop();
        controllers.delete(id);
        activePairTickets.delete(id);
        destroySocketSet(nodeSockets.get(id));
      }
    }
  }

  async function broadcastControlCommand(command: string): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const controller of controllers.values()) {
      if (!controller.isConnected()) continue;
      tasks.push(controller.sendCommand(command).catch(() => {}));
    }
    await Promise.allSettled(tasks);
  }

  function listSanitizedNodes(): SanitizedRelayNode[] {
    return store.listNodes().map((node) => {
      if (node.quarantined) {
        return sanitizeRelayNode(node, {
          connected: false,
          statusLabel: '地址待修复',
        });
      }
      const conflict = conflictOwners.get(node.id);
      if (conflict) {
        return sanitizeRelayNode(node, {
          connected: false,
          statusLabel: '冲突未连接',
          conflictOwnerName: conflict.ownerName,
          runtimeError: `与已启用节点「${conflict.ownerName}」共用同一服务器端点与 Gateway ID，未重复建立控制连接。`,
        });
      }
      const ctrl = controllers.get(node.id);
      const connected = Boolean(relayEnabled && node.enabled && ctrl?.isConnected());
      const runtimeError = ctrl?.getRuntimeError();
      const statusLabel = !node.enabled
        ? '已停用'
        : !relayEnabled
          ? '中继开关未开启'
          : connected
            ? '已连接'
            : runtimeError
              ? '连接失败'
              : '正在连接';
      const lastConnectMs = ctrl?.getLastConnectMs();
      return sanitizeRelayNode(node, {
        connected,
        statusLabel,
        ...(lastConnectMs !== undefined ? { lastConnectMs } : {}),
        ...(runtimeError !== undefined ? { runtimeError } : {}),
      });
    });
  }

  function status(): { relayReady: boolean; relayConnectedCount: number } {
    if (!relayEnabled || closed) return { relayReady: false, relayConnectedCount: 0 };
    let count = 0;
    for (const ctrl of controllers.values()) {
      if (ctrl.isConnected()) count += 1;
    }
    return { relayReady: count > 0, relayConnectedCount: count };
  }

  function getDeviceEndpointsForStore(appKey: string): RelayDeviceEndpoint[] {
    if (!store.isHealthy() || !relayEnabled || closed || options.isDevicePaused(appKey)) return [];
    const grant = store.getDeviceGrant(appKey);
    if (!grant) return [];
    return store.listNodes()
      .filter(node => node.enabled && !node.quarantined && !conflictOwners.has(node.id))
      .map(node => ({
        id: node.id,
        name: node.name,
        host: node.host,
        port: node.port,
        fingerprint: node.fingerprint,
        gatewayId: node.gatewayId,
        deviceId: grant.deviceId,
        deviceSecret: grant.deviceSecret,
      }));
  }

  function getDisabledRelayIds(appKey: string): string[] {
    if (!relayEnabled || closed || !store.isHealthy() || options.isDevicePaused(appKey)) return [];
    if (!store.getDeviceGrant(appKey)) return [];
    return store.listNodes()
      .filter(node => !node.enabled || node.quarantined || conflictOwners.has(node.id))
      .map(node => node.id);
  }

  async function grantDevice(appKey: string): Promise<RelayDeviceEndpoint[]> {
    if (!store.isHealthy() || !relayEnabled || closed || options.isDevicePaused(appKey)) return [];
    const grant = store.ensureDeviceGrant(appKey);
    if (!grant) return [];
    const derivedKeyHex = deriveRelayKeyHex(grant.deviceSecret);
    await broadcastControlCommand(`ALLOW_DEVICE ${grant.deviceId} ${derivedKeyHex}\n`);
    return getDeviceEndpointsForStore(appKey);
  }

  async function getDeviceRelays(appKey: string): Promise<RelayDeviceEndpoint[]> {
    if (!store.isHealthy() || !relayEnabled || closed || options.isDevicePaused(appKey)) return [];
    const existing = store.getDeviceGrant(appKey);
    if (!existing) {
      // Equip already-paired LAN/Tailscale phones automatically once relay is enabled.
      return grantDevice(appKey);
    }
    return getDeviceEndpointsForStore(appKey);
  }

  async function revokeAppKey(appKey: string): Promise<void> {
    const removed = store.deleteDeviceGrant(appKey);
    destroySocketSet(appKeySockets.get(appKey));
    if (removed) {
      await broadcastControlCommand(`REVOKE_DEVICE ${removed.deviceId}\n`);
    }
  }

  async function revokeAll(): Promise<void> {
    store.clearAllDeviceGrants();
    for (const sockets of [...appKeySockets.values()]) {
      destroySocketSet(sockets);
    }
    await broadcastControlCommand('SYNC_DEVICES 0\nEND_SYNC\n');
  }

  async function suspendAppKey(appKey: string): Promise<void> {
    const grant = store.getDeviceGrant(appKey);
    destroySocketSet(appKeySockets.get(appKey));
    if (grant) {
      await broadcastControlCommand(`REVOKE_DEVICE ${grant.deviceId}\n`);
    }
  }

  async function resumeAppKey(appKey: string): Promise<void> {
    if (!relayEnabled || closed || options.isDevicePaused(appKey)) return;
    if (!options.getActiveMobileAppKeys().has(appKey)) return;
    const grant = store.getDeviceGrant(appKey);
    if (!grant) return;
    await broadcastControlCommand(`ALLOW_DEVICE ${grant.deviceId} ${deriveRelayKeyHex(grant.deviceSecret)}\n`);
  }

  async function issuePairTickets(ttlMs: number): Promise<RelayPairEndpoint[]> {
    if (!relayEnabled || closed) return [];
    const ttlSec = Math.max(1, Math.min(600, Math.ceil(ttlMs / 1000)));
    const expiresAt = now() + ttlSec * 1000;
    const endpoints: RelayPairEndpoint[] = [];

    for (const node of store.listNodes()) {
      if (!node.enabled || node.quarantined || conflictOwners.has(node.id)) continue;
      const ctrl = controllers.get(node.id);
      if (!ctrl?.isConnected()) continue;

      const previous = activePairTickets.get(node.id);
      const pairId = generateRelayId();
      const pairSecret = generateRelaySecret();
      const derivedPairKeyHex = deriveRelayKeyHex(pairSecret);

      try {
        if (previous) {
          await ctrl.sendCommand(`CLEAR_PAIR ${previous.pairId}\n`).catch(() => {});
        }
        await ctrl.sendCommand(`SET_PAIR ${pairId} ${derivedPairKeyHex} ${ttlSec}\n`);
        activePairTickets.set(node.id, { pairId, pairSecret, expiresAt });
        endpoints.push({
          id: node.id,
          name: node.name,
          host: node.host,
          port: node.port,
          fingerprint: node.fingerprint,
          gatewayId: node.gatewayId,
          pairId,
          pairSecret,
        });
        // The QR only needs one reachable relay. The authenticated redemption
        // response supplies every enabled node using per-device credentials.
        break;
      } catch {
        // Skip node that dropped while issuing pair ticket.
      }
    }
    return endpoints;
  }

  async function clearPairTickets(opts?: { pairIds?: string[]; destroySockets?: boolean }): Promise<void> {
    const filterSet = opts?.pairIds ? new Set(opts.pairIds) : undefined;
    const tasks: Array<Promise<void>> = [];
    for (const [nodeId, ticket] of [...activePairTickets.entries()]) {
      if (filterSet && !filterSet.has(ticket.pairId)) continue;
      activePairTickets.delete(nodeId);
      const ctrl = controllers.get(nodeId);
      if (ctrl?.isConnected()) {
        tasks.push(ctrl.sendCommand(`CLEAR_PAIR ${ticket.pairId}\n`).catch(() => {}));
      }
    }
    if (opts?.destroySockets !== false) {
      for (const sock of [...pairSockets]) {
        const meta = innerMeta.get(sock) ?? outerMeta.get(sock);
        if (!filterSet || (meta && filterSet.has(meta.subjectId))) {
          try { sock.destroy(); } catch { /* Already closed. */ }
        }
      }
    }
    await Promise.allSettled(tasks);
  }

  async function probeOuterConnectivity(
    node: StoredRelayNode,
    startedAt: number,
    note: string,
  ): Promise<RelayVerifyResult> {
    const dialStart = now();
    let sock: TLSSocket | undefined;
    try {
      const conn = await relayProtocol.openOuterTls({
        host: node.host,
        port: node.port,
        fingerprint: node.fingerprint,
        connectTimeoutMs: 3_500,
        handshakeTimeoutMs: 3_000,
        ...outerTlsLoopbackOpt(),
      });
      sock = conn.socket;
      sock.on('error', () => {});
      const connectMs = Math.max(1, now() - dialStart);
      const checkedAt = now();
      const elapsedMs = Math.max(1, checkedAt - startedAt);
      return {
        ok: true,
        verificationLevel: 'connectivity_only',
        connectMs,
        note,
        elapsedMs,
        outerTlsVerified: true,
        innerTlsVerified: false,
        revocationVerified: false,
        checkedAt,
      };
    } catch (err) {
      const checkedAt = now();
      const elapsedMs = Math.max(1, checkedAt - startedAt);
      const { code, message } = humanizeRelayError(err);
      return {
        ok: false,
        code,
        error: message,
        verificationLevel: 'connectivity_only',
        elapsedMs,
        outerTlsVerified: false,
        innerTlsVerified: false,
        revocationVerified: false,
        checkedAt,
      };
    } finally {
      if (sock && !sock.destroyed) sock.destroy();
    }
  }

  async function verifyNode(
    nodeId: string,
    verifyOpts?: { mode?: 'full' | 'connectivity' },
  ): Promise<RelayVerifyResult> {
    const startedAt = now();
    const initialNode = store.getNode(nodeId);
    if (!initialNode) {
      return {
        ok: false,
        code: 'not_found',
        error: '未找到指定的中继节点。',
        elapsedMs: 0,
        outerTlsVerified: false,
        innerTlsVerified: false,
        revocationVerified: false,
        checkedAt: now(),
      };
    }
    if (initialNode.quarantined) {
      return {
        ok: false,
        code: 'invalid_endpoint',
        error: RELAY_NODE_QUARANTINED_ERROR,
        elapsedMs: 0,
        outerTlsVerified: false,
        innerTlsVerified: false,
        revocationVerified: false,
        checkedAt: now(),
      };
    }

    const mode = verifyOpts?.mode ?? 'full';
    const controlKey = relayControlIdentityKey(initialNode.host, initialNode.port, initialNode.gatewayId);
    const lockKey = `${initialNode.fingerprint}|${initialNode.gatewayId}`;

    return withVerifyLock(lockKey, async () => {
      const node = store.getNode(nodeId);
      if (!node) {
        return {
          ok: false,
          code: 'not_found',
          error: '未找到指定的中继节点。',
          elapsedMs: Math.max(1, now() - startedAt),
          outerTlsVerified: false,
          innerTlsVerified: false,
          revocationVerified: false,
          checkedAt: now(),
        };
      }
      if (node.quarantined) {
        return {
          ok: false,
          code: 'invalid_endpoint',
          error: RELAY_NODE_QUARANTINED_ERROR,
          elapsedMs: Math.max(1, now() - startedAt),
          outerTlsVerified: false,
          innerTlsVerified: false,
          revocationVerified: false,
          checkedAt: now(),
        };
      }

      if (mode === 'connectivity') {
        return probeOuterConnectivity(node, startedAt, '只完成连通性检查，未完成完整验证。');
      }

      const startSnapshot: StoredRelayNode = { ...node };
      const configStillMatches = (): boolean => {
        const current = store.getNode(node.id);
        return Boolean(current && !current.quarantined && sameConnectionConfig(current, startSnapshot));
      };

      const ownController = controllers.get(node.id);
      const reuseLive = Boolean(ownController && ownController.isConnected() && ownController.matchesConfig(startSnapshot));

      // Check whether any OTHER managed controller owns or is connecting to the same
      // canonical endpoint+gatewayId or the same (fingerprint, gatewayId) alias.
      let collidingControllerOwner: StoredRelayNode | undefined;
      for (const [otherId, ctrl] of controllers.entries()) {
        if (otherId === node.id) continue;
        const other = ctrl.getNode();
        const sameEndpoint = relayControlIdentityKey(other.host, other.port, other.gatewayId) === controlKey;
        const possibleServerAlias = other.fingerprint === node.fingerprint && other.gatewayId === node.gatewayId;
        if (sameEndpoint || possibleServerAlias) {
          collidingControllerOwner = other;
          break;
        }
      }

      // Never preempt an active/reconnecting controller or endorse a different secret via another node's CONTROL.
      const ownReconnectingOrMismatched = Boolean(ownController && !reuseLive);
      const liveOrDesiredOther = findLiveOrDesiredOwner(node, node.id);
      if (ownReconnectingOrMismatched || conflictOwners.has(node.id) || liveOrDesiredOther !== undefined) {
        const reasonDetail = liveOrDesiredOther
          ? `与活动节点「${liveOrDesiredOther.name}」共享控制通道身份`
          : ownReconnectingOrMismatched
            ? '当前控制连接正在重连或切换中'
            : '节点存在控制通道冲突';
        const res = await probeOuterConnectivity(
          node,
          startedAt,
          `只完成连通性检查，未完成完整验证（${reasonDetail}，已避免抢占现有连接）。`,
        );
        if (!res.ok && res.error !== undefined && configStillMatches()) {
          store.updateVerifyResult(node.id, { lastError: res.error });
          options.onStatusChange?.();
        }
        return res;
      }

      const verifyId = generateRelayId();
      const verifySecret = generateRelaySecret();
      const verifyKey = `${node.id}:${verifyId}`;
      let outerTlsVerified = false;
      let innerTlsVerified = false;
      let revocationVerified = false;
      let connectMs: number | undefined = reuseLive ? ownController?.getLastConnectMs() : undefined;

      let tempControlSocket: TLSSocket | undefined;
      const tempPendingAcks: PendingAck[] = [];
      let tempLineBuf: Buffer = Buffer.alloc(0);

      const tempHandle: ActiveTempVerifyHandle | undefined = reuseLive
        ? undefined
        : {
            nodeId: node.id,
            controlKey,
            fingerprint: node.fingerprint,
            gatewayId: node.gatewayId,
            snapshot: startSnapshot,
            cancelSocket: () => {
              if (tempControlSocket && !tempControlSocket.destroyed) {
                tempControlSocket.destroy();
              }
            },
          };
      if (tempHandle) activeTempVerifies.add(tempHandle);

      const sendTempControl = async (lines: string): Promise<void> => {
        if (!tempControlSocket || tempControlSocket.destroyed) {
          throw new RelayProtocolError('closed', '验证控制连接已关闭。');
        }
        const ackPromise = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            const idx = tempPendingAcks.findIndex(item => item.timer === timer);
            if (idx >= 0) tempPendingAcks.splice(idx, 1);
            reject(new RelayProtocolError('handshake_timeout', '等待中继验证 ACK 超时。'));
          }, 3_000);
          timer.unref();
          tempPendingAcks.push({ resolve, reject, timer });
        });
        await writeRelayLine(tempControlSocket, lines);
        await ackPromise;
      };

      const sendControl = (lines: string) => (reuseLive ? ownController!.sendCommand(lines, 3_000) : sendTempControl(lines));
      let allowedOnRelay = false;

      try {
        verifySubjects.add(verifyKey);

        if (reuseLive) {
          outerTlsVerified = true;
        } else {
          const dialStart = now();
          const ctrlConn = await relayProtocol.openOuterTls({
            host: node.host,
            port: node.port,
            fingerprint: node.fingerprint,
            connectTimeoutMs: 3_500,
            handshakeTimeoutMs: 3_000,
            ...outerTlsLoopbackOpt(),
          });
          connectMs = Math.max(1, now() - dialStart);
          outerTlsVerified = true;

          // CRITICAL PRE-CONTROL OWNERSHIP RECHECK (AR-REF-VERIFY-ACTIVATING):
          // Re-check ownership and config revision AFTER async openOuterTls resolves
          // and BEFORE writing a single byte of AR1 CONTROL, so a formal controller
          // activated during outer TLS setup is NEVER preempted!
          if (closed || tempHandle?.preemptReason === 'config_changed' || !configStillMatches()) {
            ctrlConn.socket.destroy();
            const checkedAt = now();
            return {
              ok: false,
              code: 'cancelled',
              error: '验证期间节点配置已更新或移除，临时控制验证已取消。',
              verificationLevel: 'connectivity_only',
              connectMs,
              elapsedMs: Math.max(1, checkedAt - startedAt),
              outerTlsVerified: true,
              innerTlsVerified: false,
              revocationVerified: false,
              checkedAt,
            };
          }
          if (tempHandle?.preemptReason === 'owner_activated' || findLiveOrDesiredOwner(node) !== undefined) {
            ctrlConn.socket.destroy();
            const checkedAt = now();
            return {
              ok: true,
              verificationLevel: 'connectivity_only',
              connectMs,
              note: '只完成连通性检查，未完成完整验证（验证期间控制通道已启用，已避免抢占正式控制连接）。',
              elapsedMs: Math.max(1, checkedAt - startedAt),
              outerTlsVerified: true,
              innerTlsVerified: false,
              revocationVerified: false,
              checkedAt,
            };
          }

          tempControlSocket = ctrlConn.socket;
          tempControlSocket.on('error', () => {});
          const ctrlMac = computeRelayMacFromSecret(
            node.gatewaySecret,
            'CONTROL',
            node.gatewayId,
            'control',
            ctrlConn.nonce,
            ctrlConn.fingerprint,
          );
          await writeRelayLine(tempControlSocket, `AR1 CONTROL ${node.gatewayId} control ${ctrlMac}\n`);
          const ctrlReplyLine = await readRelayLine(tempControlSocket, RELAY_MAX_HANDSHAKE_LINE_BYTES, 3_000);
          const ctrlReply = parseRelayAuthReply(ctrlReplyLine);
          if (!ctrlReply || !ctrlReply.ok || ctrlReply.kind !== 'CONTROL') {
            const code = ctrlReply && !ctrlReply.ok ? ctrlReply.code : 'protocol_error';
            throw new RelayProtocolError(code, code === 'unauthorized' ? '中继身份认证失败，请核对 Gateway ID 与密钥。' : '中继控制通道握手失败。');
          }

          tempControlSocket.on('data', (chunk: Buffer) => {
            tempLineBuf = tempLineBuf.length ? Buffer.concat([tempLineBuf, chunk]) : chunk;
            while (true) {
              const nlIdx = tempLineBuf.indexOf(0x0a);
              if (nlIdx === -1) break;
              const rawLine = tempLineBuf.subarray(0, nlIdx).toString('utf8');
              tempLineBuf = tempLineBuf.subarray(nlIdx + 1);
              if (rawLine === 'ACK') {
                const next = tempPendingAcks.shift();
                if (next) { clearTimeout(next.timer); next.resolve(); }
              } else {
                const openMatch = /^OPEN ([0-9a-f]{32}) DEVICE ([0-9a-f]{32})$/.exec(rawLine);
                if (openMatch && openMatch[2] === verifyId) {
                  void acceptIncomingStream(node, openMatch[1]!, 'DEVICE', verifyId, true);
                }
              }
            }
          });
          tempControlSocket.once('close', () => {
            for (const item of tempPendingAcks.splice(0)) {
              clearTimeout(item.timer);
              item.reject(new RelayProtocolError('closed', '验证控制连接已关闭。'));
            }
          });
        }

        // 1. Grant ephemeral verifyId on relay.
        await sendControl(`ALLOW_DEVICE ${verifyId} ${deriveRelayKeyHex(verifySecret)}\n`);
        allowedOnRelay = true;

        // 2. Dial second outer-TLS DEVICE stream and verify inner TLS + GET /health.
        const dataConn = await relayProtocol.openOuterTls({
          host: node.host,
          port: node.port,
          fingerprint: node.fingerprint,
          connectTimeoutMs: 3_500,
          handshakeTimeoutMs: 3_000,
          ...outerTlsLoopbackOpt(),
        });
        outerTlsVerified = true;
        const dataSocket = dataConn.socket;
        dataSocket.on('error', () => {});
        try {
          const devMac = computeRelayMacFromSecret(
            verifySecret,
            'DEVICE',
            node.gatewayId,
            verifyId,
            dataConn.nonce,
            dataConn.fingerprint,
          );
          await writeRelayLine(dataSocket, `AR1 DEVICE ${node.gatewayId} ${verifyId} ${devMac}\n`);
          const streamReplyLine = await readRelayLine(dataSocket, RELAY_MAX_HANDSHAKE_LINE_BYTES, 3_000);
          const streamReply = parseRelayAuthReply(streamReplyLine);
          if (!streamReply || !streamReply.ok || streamReply.kind !== 'STREAM') {
            const code = streamReply && !streamReply.ok ? streamReply.code : 'protocol_error';
            throw new RelayProtocolError(code, `中继数据通道打开失败：${code}`);
          }
          const ok = await requestHealthOverInnerTls(dataSocket, phoneIdentity.fingerprint, 3_500);
          if (!ok) {
            throw new RelayProtocolError('inner_tls_failed', '内层网关健康检查未通过。');
          }
          innerTlsVerified = true;
        } finally {
          if (!dataSocket.destroyed) dataSocket.destroy();
        }

        // 3. Revoke ephemeral verifyId and assert post-revoke dial returns AR1 ERR unauthorized.
        verifySubjects.delete(verifyKey);
        await sendControl(`REVOKE_DEVICE ${verifyId}\n`);
        allowedOnRelay = false;

        const postRevokeConn = await relayProtocol.openOuterTls({
          host: node.host,
          port: node.port,
          fingerprint: node.fingerprint,
          connectTimeoutMs: 3_500,
          handshakeTimeoutMs: 3_000,
          ...outerTlsLoopbackOpt(),
        });
        const postSocket = postRevokeConn.socket;
        postSocket.on('error', () => {});
        try {
          const postMac = computeRelayMacFromSecret(
            verifySecret,
            'DEVICE',
            node.gatewayId,
            verifyId,
            postRevokeConn.nonce,
            postRevokeConn.fingerprint,
          );
          await writeRelayLine(postSocket, `AR1 DEVICE ${node.gatewayId} ${verifyId} ${postMac}\n`);
          const postReplyLine = await readRelayLine(postSocket, RELAY_MAX_HANDSHAKE_LINE_BYTES, 3_000);
          const postReply = parseRelayAuthReply(postReplyLine);
          if (!postReply || postReply.ok || postReply.code !== 'unauthorized') {
            throw new RelayProtocolError('revocation_failed', '撤销校验失败：撤销后中继未返回 unauthorized。');
          }
          revocationVerified = true;
        } finally {
          if (!postSocket.destroyed) postSocket.destroy();
        }

        const checkedAt = now();
        const elapsedMs = Math.max(1, checkedAt - startedAt);
        // Never overwrite a newer config/secret with a stale verify result!
        if (configStillMatches()) {
          store.updateVerifyResult(node.id, { lastVerifiedAt: checkedAt, lastVerifyRttMs: elapsedMs });
          options.onStatusChange?.();
        }
        return {
          ok: true,
          verificationLevel: 'full',
          ...(connectMs !== undefined ? { connectMs } : {}),
          elapsedMs,
          outerTlsVerified,
          innerTlsVerified,
          revocationVerified,
          checkedAt,
        };
      } catch (err) {
        if (allowedOnRelay) {
          await sendControl(`REVOKE_DEVICE ${verifyId}\n`).catch(() => {});
        }
        const checkedAt = now();
        const elapsedMs = Math.max(1, checkedAt - startedAt);
        if (tempHandle?.preemptReason === 'owner_activated' && outerTlsVerified) {
          return {
            ok: true,
            verificationLevel: 'connectivity_only',
            ...(connectMs !== undefined ? { connectMs } : {}),
            note: '只完成连通性检查，未完成完整验证（验证期间正式控制连接已接管）。',
            elapsedMs,
            outerTlsVerified: true,
            innerTlsVerified: false,
            revocationVerified: false,
            checkedAt,
          };
        }
        if (tempHandle?.preemptReason === 'config_changed') {
          return {
            ok: false,
            code: 'cancelled',
            error: '验证期间节点配置已更新或移除，临时验证已取消。',
            verificationLevel: 'connectivity_only',
            ...(connectMs !== undefined ? { connectMs } : {}),
            elapsedMs,
            outerTlsVerified,
            innerTlsVerified: false,
            revocationVerified: false,
            checkedAt,
          };
        }
        const { code, message } = humanizeRelayError(err);
        if (configStillMatches()) {
          store.updateVerifyResult(node.id, { lastError: message });
          options.onStatusChange?.();
        }
        return {
          ok: false,
          code,
          error: message,
          verificationLevel: 'full',
          ...(connectMs !== undefined ? { connectMs } : {}),
          elapsedMs,
          outerTlsVerified,
          innerTlsVerified,
          revocationVerified,
          checkedAt,
        };
      } finally {
        if (tempHandle) activeTempVerifies.delete(tempHandle);
        verifySubjects.delete(verifyKey);
        for (const item of tempPendingAcks.splice(0)) {
          clearTimeout(item.timer);
        }
        if (tempControlSocket && !tempControlSocket.destroyed) {
          tempControlSocket.destroy();
        }
      }
    });
  }

  function testNodeConnectivity(nodeId: string): Promise<RelayVerifyResult> {
    return verifyNode(nodeId, { mode: 'connectivity' });
  }

  const unsubRevocation = options.subscribeAuthRevocation?.((event) => {
    if (event.kind === 'device_revoked') {
      if (event.appKey) void revokeAppKey(event.appKey);
    } else if (event.kind === 'all_revoked') {
      void revokeAll();
    }
  });

  return {
    setEnabled(enabled: boolean): void {
      if (closed || relayEnabled === enabled) return;
      relayEnabled = enabled;
      if (!enabled) {
        void clearPairTickets({ destroySockets: true });
        destroySocketSet(allTrackedSockets);
      }
      reconcileControllers();
      options.onStatusChange?.();
    },

    isEnabled(): boolean {
      return relayEnabled;
    },

    status,
    listSanitizedNodes,

    saveNode(input: SaveRelayNodeInput):
      | { ok: true; node: StoredRelayNode; relayNodes: SanitizedRelayNode[] }
      | { ok: false; code: 'invalid_request' | 'not_found' | 'save_failed'; error: string } {
      const saved = store.saveNode(input);
      if (!saved.ok) return saved;
      reconcileControllers();
      options.onStatusChange?.();
      return { ok: true, node: saved.node, relayNodes: listSanitizedNodes() };
    },

    toggleNode(id: string, enabled: boolean):
      | { ok: true; relayNodes: SanitizedRelayNode[] }
      | { ok: false; code: 'invalid_request' | 'not_found' | 'save_failed'; error: string } {
      const toggled = store.toggleNode(id, enabled);
      if (!toggled.ok) return toggled;
      reconcileControllers();
      options.onStatusChange?.();
      return { ok: true, relayNodes: listSanitizedNodes() };
    },

    removeNode(id: string):
      | { ok: true; relayNodes: SanitizedRelayNode[] }
      | { ok: false; code: 'not_found' | 'save_failed'; error: string } {
      const removed = store.removeNode(id);
      if (!removed.ok) return removed;
      reconcileControllers();
      options.onStatusChange?.();
      return { ok: true, relayNodes: listSanitizedNodes() };
    },

    verifyNode,
    testNodeConnectivity,
    issuePairTickets,
    clearPairTickets,
    grantDevice,
    getDeviceRelays,
    getDisabledRelayIds,
    revokeAppKey,
    revokeAll,
    suspendAppKey,
    resumeAppKey,

    owns(socket: unknown): boolean {
      return Boolean(socket && innerMeta.has(socket as TLSSocket));
    },

    getMeta(socket: unknown): RelaySocketMeta | undefined {
      return socket ? innerMeta.get(socket as TLSSocket) : undefined;
    },

    /** Test/diagnostic hook to inspect standby pool state for a node. */
    getPoolStateForNode(nodeId: string): { warmCount: number; poolSupported: boolean } | undefined {
      return controllers.get(nodeId)?.getPoolState();
    },

    /** Test/diagnostic hook to force a CONTROL drop and exercise reconnect + resync. */
    dropControlForNode(nodeId: string): boolean {
      const ctrl = controllers.get(nodeId);
      if (!ctrl) return false;
      ctrl.dropControlForTest();
      return true;
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      unsubRevocation?.();
      activePairTickets.clear();
      verifySubjects.clear();
      for (const ctrl of controllers.values()) {
        ctrl.stop();
      }
      controllers.clear();
      destroySocketSet(allTrackedSockets);
      relayHttpsServer.close();
    },
  };
}

export type RelayConnector = ReturnType<typeof createRelayConnector>;
