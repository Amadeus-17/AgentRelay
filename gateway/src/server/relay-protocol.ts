import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP, isIPv4, isIPv6 } from 'node:net';
import tls, { type TLSSocket } from 'node:tls';

export const RELAY_ALPN = 'agentrelay-relay/1';
export const RELAY_MAX_HANDSHAKE_LINE_BYTES = 256;
export const RELAY_MAX_CONTROL_LINE_BYTES = 4096;

export type RelayRole = 'CONTROL' | 'DEVICE' | 'PAIR' | 'ACCEPT' | 'POOL';

export interface RelayHostValidationOptions {
  allowLoopback?: boolean;
}

export function isLoopbackRelayAllowed(opts?: RelayHostValidationOptions): boolean {
  if (opts?.allowLoopback !== undefined) return opts.allowLoopback;
  return process.env.AGENTRELAY_ALLOW_LOOPBACK_RELAY === '1';
}

export type RelayProtocolErrorCode =
  | 'invalid_endpoint'
  | 'connect_failed'
  | 'pin_mismatch'
  | 'alpn_mismatch'
  | 'handshake_timeout'
  | 'protocol_error'
  | 'unauthorized'
  | 'gateway_offline'
  | 'rate_limited'
  | 'closed';

export class RelayProtocolError extends Error {
  constructor(
    readonly code: RelayProtocolErrorCode | string,
    message: string,
  ) {
    super(message);
    this.name = 'RelayProtocolError';
  }
}

export function deriveRelayKey(rawSecret: string): Buffer {
  return createHash('sha256').update(`ar-key-v1|${rawSecret}`, 'utf8').digest();
}

export function deriveRelayKeyHex(rawSecret: string): string {
  return deriveRelayKey(rawSecret).toString('hex');
}

export function computeRelayMac(
  derivedKey: Buffer,
  role: RelayRole,
  gatewayId: string,
  subjectId: string,
  nonceHex: string,
  relayFingerprint: string,
): string {
  const payload = `AR1|${role}|${gatewayId}|${subjectId}|${nonceHex}|${relayFingerprint}`;
  return createHmac('sha256', derivedKey).update(payload, 'utf8').digest('hex');
}

export function computeRelayMacFromSecret(
  rawSecret: string,
  role: RelayRole,
  gatewayId: string,
  subjectId: string,
  nonceHex: string,
  relayFingerprint: string,
): string {
  return computeRelayMac(deriveRelayKey(rawSecret), role, gatewayId, subjectId, nonceHex, relayFingerprint);
}

export function generateRelayId(): string {
  return randomBytes(16).toString('hex');
}

export function generateRelaySecret(): string {
  return randomBytes(32).toString('base64url');
}

export function normalizeRelayId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{32}$/.test(trimmed) ? trimmed : null;
}

export function normalizeRelayFingerprint(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : null;
}

export function isValidRelaySecret(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{32,64}$/.test(value);
}

export function normalizeRelayPort(value: unknown): number | null {
  const num = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isSafeInteger(num) || num < 1 || num > 65535 || num === 22) return null;
  return num;
}

function expandIpv6Hextets(ip: string): number[] | null {
  // Reject IPv4-embedded dotted forms (including ::ffff:1.2.3.4) and zone indices.
  if (ip.includes('.') || ip.includes('%')) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 2 && missing < 1)) return null;
  const parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const values: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    values.push(Number.parseInt(part, 16));
  }
  return values;
}

/** RFC 5952 canonical IPv6 representation: lowercase, strip leading zeros, compress leftmost longest zero run (>= 2). */
export function canonicalizeIpv6Hextets(hextets: readonly number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (hextets[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen += 1;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  const hex = hextets.map(h => h.toString(16));
  if (bestLen < 2) return hex.join(':');
  const before = hex.slice(0, bestStart).join(':');
  const after = hex.slice(bestStart + bestLen).join(':');
  return `${before}::${after}`;
}

export function canonicalizeRelayHostValue(rawHost: string): string {
  const trimmed = rawHost.trim();
  if (isIP(trimmed) === 6) {
    const hextets = expandIpv6Hextets(trimmed);
    if (hextets) return canonicalizeIpv6Hextets(hextets);
  }
  return trimmed.toLowerCase();
}

export function isUnicastIpv4(ip: string, opts?: RelayHostValidationOptions): boolean {
  if (!isIPv4(ip)) return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const first = parts[0]!;
  const second = parts[1]!;
  // Reject 0.0.0.0/8 (unspecified/this-network), 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved/broadcast).
  if (first === 0 || first >= 224) return false;
  // Reject link-local 169.254.0.0/16.
  if (first === 169 && second === 254) return false;
  // Reject loopback 127.0.0.0/8 unless explicitly enabled for local test fixtures.
  if (first === 127 && !isLoopbackRelayAllowed(opts)) return false;
  return true;
}

export function isUnicastIpv6(ip: string, opts?: RelayHostValidationOptions): boolean {
  if (!isIPv6(ip)) return false;
  const hextets = expandIpv6Hextets(ip);
  if (!hextets) return false;
  // Reject unspecified ::
  if (hextets.every(h => h === 0)) return false;
  // Reject loopback ::1 unless explicitly enabled for local test fixtures.
  const isLoopback =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 1;
  if (isLoopback && !isLoopbackRelayAllowed(opts)) return false;
  // Reject multicast ff00::/8
  if ((hextets[0]! & 0xff00) === 0xff00) return false;
  // Reject link-local fe80::/10
  if ((hextets[0]! & 0xffc0) === 0xfe80) return false;
  // Reject ALL IPv4-mapped ::ffff:0:0/96 (both dotted and pure-hex forms).
  if (hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 &&
      hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0xffff) {
    return false;
  }
  return true;
}

export function isAllowedRelayRemoteAddress(
  rawAddress: string | undefined,
  opts?: RelayHostValidationOptions,
): boolean {
  if (typeof rawAddress !== 'string') return false;
  const trimmed = rawAddress.trim();
  if (!trimmed || trimmed.includes('%')) return false;
  const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(trimmed);
  if (v4Mapped) {
    return isUnicastIpv4(v4Mapped[1]!, opts);
  }
  const ipKind = isIP(trimmed);
  if (ipKind === 4) return isUnicastIpv4(trimmed, opts);
  if (ipKind === 6) return isUnicastIpv6(trimmed, opts);
  return false;
}

export function normalizeRelayHost(value: unknown, opts?: RelayHostValidationOptions): string | null {
  if (typeof value !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(value)) return null;
  const host = value.trim();
  if (!host || host.length > 253) return null;
  if (/[\x00-\x20\x7f\s/?#@\\[\]%]/.test(host) || host.includes('://')) return null;

  const ipKind = isIP(host);
  if (ipKind === 4) {
    return isUnicastIpv4(host, opts) ? host : null;
  }
  if (ipKind === 6) {
    return isUnicastIpv6(host, opts) ? canonicalizeRelayHostValue(host) : null;
  }

  // Reject colon in non-IP hostnames (e.g. host:port or malformed IPv6).
  if (host.includes(':')) return null;
  if (host.startsWith('.') || host.endsWith('.')) return null;
  const labels = host.split('.');
  // Reject single-label hosts (e.g. localhost).
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > 63 || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label)) {
      return null;
    }
  }
  // Reject all-numeric hostnames / numeric TLDs (e.g. malformed IPv4 like 999.999.999.999).
  if (labels.every(label => /^\d+$/.test(label))) return null;
  if (/^\d+$/.test(labels[labels.length - 1]!)) return null;
  return host.toLowerCase();
}

export function isValidRelayHost(value: unknown, opts?: RelayHostValidationOptions): boolean {
  return normalizeRelayHost(value, opts) !== null;
}

export function leafFingerprintSha256(socket: TLSSocket): string | null {
  const cert = socket.getPeerCertificate(false);
  if (!cert || !Buffer.isBuffer(cert.raw) || cert.raw.length === 0) return null;
  return createHash('sha256').update(cert.raw).digest('hex');
}

export function verifyLeafFingerprint(socket: TLSSocket, expectedHex64: string): boolean {
  const normalizedExpected = normalizeRelayFingerprint(expectedHex64);
  if (!normalizedExpected) return false;
  const actual = leafFingerprintSha256(socket);
  if (!actual || actual.length !== 64) return false;
  const expectedBuf = Buffer.from(normalizedExpected, 'hex');
  const actualBuf = Buffer.from(actual, 'hex');
  if (expectedBuf.length !== 32 || actualBuf.length !== 32) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Reads a single `\n`-terminated ASCII line from a socket in paused (`readable`) mode,
 * immediately calling `socket.unshift(...)` on any trailing bytes after `\n` so a subsequent
 * inner TLS handshake receives byte 0 of its ClientHello/ServerHello cleanly.
 */
export function readRelayLine(
  socket: TLSSocket,
  maxBytes = RELAY_MAX_HANDSHAKE_LINE_BYTES,
  timeoutMs = 5_000,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('end', onEnd);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (line: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(line);
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          socket.destroy();
          fail(new RelayProtocolError('handshake_timeout', '中继协议握手超时。'));
        }, timeoutMs)
      : undefined;
    timer?.unref();

    const onError = (err: Error) => fail(new RelayProtocolError('connect_failed', err.message || '中继连接异常。'));
    const onClose = () => fail(new RelayProtocolError('closed', '中继连接已关闭。'));
    const onEnd = () => fail(new RelayProtocolError('closed', '中继连接提前结束。'));

    const onReadable = () => {
      if (settled) return;
      while (true) {
        const chunk = socket.read() as Buffer | null;
        if (chunk === null) return;
        const nlIdx = chunk.indexOf(0x0a);
        if (nlIdx !== -1) {
          const linePart = chunk.subarray(0, nlIdx);
          totalBytes += linePart.length + 1;
          if (totalBytes > maxBytes) {
            socket.destroy();
            fail(new RelayProtocolError('protocol_error', '中继响应行超过协议上限。'));
            return;
          }
          if (nlIdx + 1 < chunk.length) {
            socket.unshift(chunk.subarray(nlIdx + 1));
          }
          chunks.push(linePart);
          const rawLine = Buffer.concat(chunks).toString('utf8');
          if (rawLine.includes('\r')) {
            socket.destroy();
            fail(new RelayProtocolError('protocol_error', '中继响应包含非法回车符。'));
            return;
          }
          succeed(rawLine);
          return;
        }
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          socket.destroy();
          fail(new RelayProtocolError('protocol_error', '中继响应行超过协议上限。'));
          return;
        }
        chunks.push(chunk);
      }
    };

    socket.on('readable', onReadable);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('end', onEnd);
    // Drain any bytes already buffered before listener attachment.
    onReadable();
  });
}

export function writeRelayLine(socket: TLSSocket, line: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.destroyed || !socket.writable) {
      reject(new RelayProtocolError('closed', '中继连接不可写。'));
      return;
    }
    const payload = line.endsWith('\n') ? line : `${line}\n`;
    socket.write(payload, 'utf8', (err) => {
      if (err) reject(new RelayProtocolError('connect_failed', err.message || '写入中继失败。'));
      else resolve();
    });
  });
}

export type RelayAuthReply =
  | { ok: true; kind: 'CONTROL' | 'STREAM' | 'POOL' }
  | { ok: false; code: string };

export function parseRelayAuthReply(line: string): RelayAuthReply | null {
  if (line === 'AR1 OK CONTROL') return { ok: true, kind: 'CONTROL' };
  if (line === 'AR1 OK STREAM') return { ok: true, kind: 'STREAM' };
  if (line === 'AR1 OK POOL') return { ok: true, kind: 'POOL' };
  const errMatch = /^AR1 ERR ([a-z0-9_]{1,48})$/.exec(line);
  if (errMatch) return { ok: false, code: errMatch[1]! };
  return null;
}

const MAX_OUTER_TLS_SESSIONS = 32;
const outerTlsSessionCache = new Map<string, Buffer>();

function getCachedOuterTlsSession(key: string): Buffer | undefined {
  const existing = outerTlsSessionCache.get(key);
  if (!existing) return undefined;
  outerTlsSessionCache.delete(key);
  outerTlsSessionCache.set(key, existing);
  return existing;
}

function cacheOuterTlsSession(key: string, session: Buffer): void {
  if (!session || session.length === 0) return;
  outerTlsSessionCache.delete(key);
  outerTlsSessionCache.set(key, Buffer.from(session));
  if (outerTlsSessionCache.size > MAX_OUTER_TLS_SESSIONS) {
    const oldest = outerTlsSessionCache.keys().next().value;
    if (oldest !== undefined) outerTlsSessionCache.delete(oldest);
  }
}

function deleteCachedOuterTlsSession(key: string): void {
  outerTlsSessionCache.delete(key);
}

export function clearOuterTlsSessionCache(): void {
  outerTlsSessionCache.clear();
}

export function getOuterTlsSessionCacheSize(): number {
  return outerTlsSessionCache.size;
}

export interface OpenOuterTlsOptions {
  host: string;
  port: number;
  fingerprint: string;
  allowLoopback?: boolean;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface OuterTlsConnection {
  socket: TLSSocket;
  nonce: string;
  fingerprint: string;
}

export async function openOuterTls(options: OpenOuterTlsOptions): Promise<OuterTlsConnection> {
  const hostOpts: RelayHostValidationOptions | undefined =
    options.allowLoopback !== undefined ? { allowLoopback: options.allowLoopback } : undefined;
  const host = normalizeRelayHost(options.host, hostOpts);
  const port = normalizeRelayPort(options.port);
  const expectedFingerprint = normalizeRelayFingerprint(options.fingerprint);
  if (!host || port === null || !expectedFingerprint) {
    throw new RelayProtocolError('invalid_endpoint', '中继服务器地址、端口或证书指纹无效。');
  }
  if (options.signal?.aborted) {
    throw new RelayProtocolError('closed', '中继连接已取消。');
  }

  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000;
  const cacheKey = `${host}|${port}|${expectedFingerprint}`;
  const cachedSession = getCachedOuterTlsSession(cacheKey);

  const socket = tls.connect({
    host,
    port,
    ...(isIP(host) === 0 ? { servername: host } : {}),
    ...(cachedSession ? { session: cachedSession } : {}),
    ALPNProtocols: [RELAY_ALPN],
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3',
    rejectUnauthorized: false,
  });

  let verified = false;
  let pendingSession: Buffer | undefined;
  const onSession = (sess: Buffer) => {
    if (!sess || sess.length === 0) return;
    if (verified) {
      cacheOuterTlsSession(cacheKey, sess);
    } else {
      pendingSession = sess;
    }
  };
  socket.on('session', onSession);

  const onAbort = () => {
    socket.destroy();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(new RelayProtocolError('handshake_timeout', '连接中继服务器 TLS 握手超时。'));
      }, connectTimeoutMs);
      timer.unref();

      const cleanup = () => {
        clearTimeout(timer);
        socket.off('secureConnect', onSecureConnect);
        socket.off('error', onError);
        socket.off('close', onClose);
      };

      const onSecureConnect = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        const errCode = (err as NodeJS.ErrnoException).code;
        const errMsg = err.message || '';
        if (errCode === 'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL' || /no application protocol/i.test(errMsg)) {
          reject(new RelayProtocolError('alpn_mismatch', '中继服务器未协商 agentrelay-relay/1 协议。'));
          return;
        }
        reject(new RelayProtocolError('connect_failed', errMsg || '无法连接中继服务器。'));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new RelayProtocolError('closed', '中继服务器在 TLS 握手期间关闭了连接。'));
      };

      socket.once('secureConnect', onSecureConnect);
      socket.once('error', onError);
      socket.once('close', onClose);
    });

    if (!isAllowedRelayRemoteAddress(socket.remoteAddress, hostOpts)) {
      socket.destroy();
      throw new RelayProtocolError('invalid_endpoint', '中继服务器解析到了受限制的网络地址。');
    }
    const reusedVerifiedSession = Boolean(cachedSession) && socket.isSessionReused();
    const peerLeafFp = leafFingerprintSha256(socket);
    if (peerLeafFp !== null) {
      if (!verifyLeafFingerprint(socket, expectedFingerprint)) {
        socket.destroy();
        throw new RelayProtocolError('pin_mismatch', '中继服务器证书指纹与配置不匹配。');
      }
    } else if (!reusedVerifiedSession) {
      socket.destroy();
      throw new RelayProtocolError('pin_mismatch', '中继服务器证书指纹与配置不匹配。');
    }
    if (typeof socket.alpnProtocol === 'string' && socket.alpnProtocol.length > 0 && socket.alpnProtocol !== RELAY_ALPN) {
      socket.destroy();
      throw new RelayProtocolError('alpn_mismatch', '中继服务器未协商 agentrelay-relay/1 协议。');
    }

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 20_000);

    const nonceLine = await readRelayLine(socket, RELAY_MAX_HANDSHAKE_LINE_BYTES, handshakeTimeoutMs);
    const match = /^AR1 NONCE ([0-9a-f]{64})$/.exec(nonceLine);
    if (!match) {
      socket.destroy();
      throw new RelayProtocolError('protocol_error', '中继服务器未返回有效的 AR1 NONCE 握手消息。');
    }

    verified = true;
    const isTls13 = socket.getProtocol() === 'TLSv1.3';
    const sessionBuf = pendingSession ?? (isTls13 ? undefined : socket.getSession());
    if (sessionBuf && sessionBuf.length > 0) {
      cacheOuterTlsSession(cacheKey, sessionBuf);
    }

    return {
      socket,
      nonce: match[1]!,
      fingerprint: expectedFingerprint,
    };
  } catch (err) {
    socket.off('session', onSession);
    deleteCachedOuterTlsSession(cacheKey);
    if (!socket.destroyed) socket.destroy();
    throw err;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }
}
