// AR-RELAY/1 outer-TLS authenticated relay probe & standalone local store.
// No SSH, no port 22, no plaintext fallback, never exposes gatewaySecret in list output.
// Connects directly via TLS 1.2+ (ALPN agentrelay-relay/1) with constant-time SHA-256 leaf DER
// pin verification, verifies AR1 NONCE + AR1 CONTROL -> AR1 OK CONTROL, and measures PING/PONG RTT.
import net from 'node:net';
import tls from 'node:tls';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { join, isAbsolute } from 'node:path';
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync, lstatSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export class CheckError extends Error {
  constructor(message, code = 'check_failed') {
    super(message);
    this.name = 'CheckError';
    this.code = code;
  }
}

const check = (value, message, code = 'invalid_input') => {
  if (!value) throw new CheckError(message, code);
};

export const PROTOCOL_NAME = 'AR-RELAY/1';
export const ALPN_PROTOCOL = 'agentrelay-relay/1';
const DEFAULT_TIMEOUT_MS = 10000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 25000;
const MAX_LINE_BYTES = 256;
const MAX_TOTAL_BYTES = 1024;
const MAX_SERVERS = 32;
const MAX_STORE_BYTES = 262144;
const HEX_32 = /^[0-9a-f]{32}$/i;
const HEX_64 = /^[0-9a-f]{64}$/i;
const SECRET_RE = /^[A-Za-z0-9_-]{32,64}$/;
const NODE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NONCE_LINE_RE = /^AR1 NONCE ([0-9a-f]{64})$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function parseIpv4(raw) {
  if (!/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(raw)) return null;
  const parts = raw.split('.').map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function parseIpv6Groups(raw) {
  if (!raw || raw.includes('%') || raw.includes('/') || raw.includes('[') || raw.includes(']')) return null;
  if (net.isIP(raw) !== 6) return null;
  let text = raw.toLowerCase();
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.')) {
    const tail = text.slice(lastColon + 1);
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = text.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const zeros = halves.length === 2 ? new Array(8 - left.length - right.length).fill('0') : [];
  const full = [...left, ...zeros, ...right];
  if (full.length !== 8) return null;
  const groups = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function canonicalizeIpv6(groups) {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen++;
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
  const hex = groups.map((g) => g.toString(16));
  if (bestLen < 2) return hex.join(':');
  const before = hex.slice(0, bestStart).join(':');
  const after = hex.slice(bestStart + bestLen).join(':');
  return `${before}::${after}`;
}

function resolveAllowLoopback(allowLoopback) {
  if (typeof allowLoopback === 'boolean') return allowLoopback;
  return process.env.AGENTRELAY_ALLOW_LOOPBACK_RELAY === '1';
}

function checkIpv6Groups(groups, permitLoopback, errorCode = 'invalid_host') {
  const isUnspecified = groups.every((g) => g === 0);
  const isLoopback =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1;
  const isMulticast = (groups[0] & 0xff00) === 0xff00;
  const isLinkLocal = (groups[0] & 0xffc0) === 0xfe80;
  const isIpv4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  check(
    !isUnspecified && !isMulticast && !isLinkLocal && !isIpv4Mapped && (permitLoopback || !isLoopback),
    '请输入有效的单播 IPv6 地址，不能使用 ::、回环、链路本地、组播或 IPv4 映射地址。',
    errorCode,
  );
}

function checkIpv4Octets(octets, permitLoopback, errorCode = 'invalid_host') {
  const isZeroNet = octets[0] === 0;
  const isLoopback = octets[0] === 127;
  const isLinkLocal = octets[0] === 169 && octets[1] === 254;
  const isMulticastOrReserved = octets[0] >= 224;
  check(
    !isZeroNet && !isLinkLocal && !isMulticastOrReserved && (permitLoopback || !isLoopback),
    '请输入有效的单播 IPv4 地址，不能使用 0.0.0.0/8、回环、链路本地、广播或组播地址。',
    errorCode,
  );
}

function validateResolvedRemoteIp(remoteAddress, permitLoopback) {
  check(
    typeof remoteAddress === 'string' && remoteAddress.trim().length > 0 && !remoteAddress.includes('%'),
    '无法确认中继远端 IP 地址，已拒绝连接。',
    'disallowed_remote_ip',
  );
  const addr = remoteAddress.trim();
  if (addr.includes(':')) {
    const groups = parseIpv6Groups(addr);
    check(groups !== null, '无法确认中继远端 IPv6 地址，已拒绝连接。', 'disallowed_remote_ip');
    checkIpv6Groups(groups, permitLoopback, 'disallowed_remote_ip');
    return;
  }
  const octets = parseIpv4(addr);
  check(octets !== null, '无法确认中继远端 IPv4 地址，已拒绝连接。', 'disallowed_remote_ip');
  checkIpv4Octets(octets, permitLoopback, 'disallowed_remote_ip');
}

export function validateRelayHost(raw, options = {}) {
  const permitLoopback = resolveAllowLoopback(options?.allowLoopback);
  check(typeof raw === 'string', '请输入有效的域名或单播 IPv4 / IPv6 地址。', 'invalid_host');
  const trimmed = raw.trim();
  check(
    trimmed.length > 0 &&
      trimmed.length <= 253 &&
      !/[\u0000-\u0020\u007f/\\?#@%\[\]]/.test(trimmed) &&
      !trimmed.includes('://'),
    '请输入有效的域名或单播 IPv4 / IPv6 地址，不含协议、端口或路径。',
    'invalid_host',
  );

  if (trimmed.includes(':')) {
    const groups = parseIpv6Groups(trimmed);
    check(groups !== null, '请输入有效的单播 IPv6 地址（不要在地址中包含端口）。', 'invalid_host');
    checkIpv6Groups(groups, permitLoopback, 'invalid_host');
    return { kind: 'ipv6', family: 6, canonical: canonicalizeIpv6(groups) };
  }

  if (/^[0-9.]+$/.test(trimmed)) {
    const octets = parseIpv4(trimmed);
    check(octets !== null, 'IPv4 地址格式无效。', 'invalid_host');
    checkIpv4Octets(octets, permitLoopback, 'invalid_host');
    return { kind: 'ipv4', family: 4, canonical: octets.join('.') };
  }

  const lower = trimmed.toLowerCase();
  check(
    !lower.startsWith('.') && !lower.endsWith('.') && !lower.includes('..'),
    '域名格式无效，请检查点号与标签。',
    'invalid_host',
  );
  const labels = lower.split('.');
  check(labels.length >= 2, '请输入完整域名（如 relay.example.com）或单播 IP 地址。', 'invalid_host');
  for (const label of labels) {
    check(DNS_LABEL_RE.test(label), '域名包含无效字符或标签长度超限。', 'invalid_host');
  }
  check(!/^[0-9]+$/.test(labels[labels.length - 1]), '域名格式无效。', 'invalid_host');
  return { kind: 'domain', family: 0, canonical: lower };
}

export function validatePort(port) {
  check(
    Number.isInteger(port) && port >= 1 && port <= 65535,
    '端口必须为 1 至 65535 之间的整数。',
    'invalid_port',
  );
  check(port !== 22, '不能使用 SSH 22 端口，请填写独立的自建中继端口。', 'ssh_port_forbidden');
  return port;
}

export function validateFingerprint(raw) {
  check(typeof raw === 'string', '证书指纹必须是 64 位十六进制 SHA-256。', 'invalid_fingerprint');
  const trimmed = raw.trim().toLowerCase();
  check(HEX_64.test(trimmed), '证书指纹必须是 64 位十六进制 SHA-256。', 'invalid_fingerprint');
  return trimmed;
}

export function validateGatewayId(raw) {
  check(typeof raw === 'string', 'Gateway ID 必须是 32 位十六进制字符串。', 'invalid_gateway_id');
  const trimmed = raw.trim().toLowerCase();
  check(HEX_32.test(trimmed), 'Gateway ID 必须是 32 位十六进制字符串。', 'invalid_gateway_id');
  return trimmed;
}

export function validateGatewaySecret(raw) {
  check(typeof raw === 'string', '网关密钥格式无效（需 32-64 位 base64url 字符）。', 'invalid_secret');
  const trimmed = raw.trim();
  check(SECRET_RE.test(trimmed), '网关密钥格式无效（需 32-64 位 base64url 字符）。', 'invalid_secret');
  return trimmed;
}

export function deriveRelayKey(rawSecret) {
  const valid = validateGatewaySecret(rawSecret);
  return createHash('sha256').update(Buffer.from(`ar-key-v1|${valid}`, 'utf8')).digest();
}

export function computeRelayMac(derivedKey, { role, gatewayId, subjectId, nonce, fingerprint }) {
  const message = `AR1|${role}|${gatewayId}|${subjectId}|${nonce}|${fingerprint}`;
  return createHmac('sha256', derivedKey).update(Buffer.from(message, 'utf8')).digest('hex');
}

export function normalize(data, { requireSecret = true, allowLoopback } = {}) {
  check(data && typeof data === 'object' && !Array.isArray(data), '无效的服务器配置。', 'invalid_input');
  const { name, host, port, fingerprint, gatewayId, gatewaySecret } = data;
  check(
    typeof name === 'string' &&
      name.trim().length >= 1 &&
      name.trim().length <= 48 &&
      !/[\u0000-\u001f\u007f]/.test(name),
    '请填写服务器名称，最长 48 字且不能包含控制字符。',
    'invalid_name',
  );
  const hostInfo = validateRelayHost(host, { allowLoopback });
  const validPort = validatePort(port);
  const validFp = validateFingerprint(fingerprint);
  const validGid = validateGatewayId(gatewayId);
  const hasProvidedSecret = typeof gatewaySecret === 'string' && gatewaySecret.trim().length > 0;
  let validSecret;
  if (hasProvidedSecret || requireSecret) {
    validSecret = validateGatewaySecret(gatewaySecret);
  }
  return {
    name: name.trim(),
    host: hostInfo.canonical,
    port: validPort,
    fingerprint: validFp,
    gatewayId: validGid,
    ...(validSecret !== undefined ? { gatewaySecret: validSecret } : {}),
  };
}

function safeEqualAscii(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'ascii');
  const bb = Buffer.from(b, 'ascii');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function classifyNetworkError(err, connected) {
  if (err instanceof CheckError) return err;
  const code = err && typeof err.code === 'string' ? err.code : '';
  const msg = err && typeof err.message === 'string' ? err.message : '';
  if (code === 'ECONNREFUSED') {
    return new CheckError('连接被拒绝，目标端口未监听中继服务。', 'ECONNREFUSED');
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NONAME') {
    return new CheckError('域名解析失败，请核对中继域名与当前网络 DNS。', code);
  }
  if (code === 'ETIMEDOUT' || code === 'TIMEOUT') {
    return new CheckError(
      '连接或握手超时，请检查地址、端口及云端防火墙/安全组是否已放行该端口。',
      'ETIMEDOUT',
    );
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EHOSTDOWN') {
    return new CheckError('目标主机或网络不可达，请检查地址和当前网络连接。', code);
  }
  if (code === 'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL' || /no application protocol/i.test(msg)) {
    return new CheckError('外层 TLS ALPN 协商不匹配，目标端口可能不是 AgentRelay 中继。', 'alpn_mismatch');
  }
  if (
    code.startsWith('ERR_SSL_') ||
    code.startsWith('ERR_TLS_') ||
    /wrong version number|packet length too long|ssl3_get_record|http request|tls|handshake/i.test(msg)
  ) {
    return new CheckError(
      '目标端口未完成外层 TLS 握手，可能是明文服务、SSH 端口或非 AgentRelay 中继。',
      'tls_handshake_failed',
    );
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED') {
    return new CheckError(
      connected
        ? '连接已被远端关闭，可能是认证失败、协议不匹配或服务已退出。'
        : '外层 TLS 握手前连接被远端断开，目标端口可能不是 AgentRelay 中继。',
      connected ? code : 'tls_handshake_failed',
    );
  }
  return new CheckError('未能建立到自建中继的外层 TLS 连接，请核对地址、端口与网络状态。', code || 'network_error');
}

function openOuterTls({ hostInfo, port, fingerprint, sockets, allowLoopback = false, lookup }) {
  return new Promise((resolve, reject) => {
    const connectOpts = {
      host: hostInfo.canonical,
      port,
      minVersion: 'TLSv1.2',
      ALPNProtocols: [ALPN_PROTOCOL],
      rejectUnauthorized: false,
      checkServerIdentity: () => undefined,
      ...(hostInfo.family ? { family: hostInfo.family, autoSelectFamily: false } : {}),
      ...(hostInfo.kind === 'domain' ? { servername: hostInfo.canonical } : {}),
      ...(typeof lookup === 'function' ? { lookup } : {}),
    };

    const socket = tls.connect(connectOpts);
    sockets.add(socket);
    socket.setNoDelay(true);

    let connected = false;
    let settledConnect = false;
    let ended = false;
    let terminalError = null;
    let totalBytes = 0;
    let partial = Buffer.alloc(0);
    const lines = [];
    const lineWaiters = [];

    const failAll = (err) => {
      if (!terminalError) terminalError = err;
      while (lineWaiters.length) {
        lineWaiters.shift().reject(terminalError);
      }
      if (!settledConnect) {
        settledConnect = true;
        reject(terminalError);
      }
    };

    const finishEof = () => {
      ended = true;
      if (partial.length > 0) {
        failAll(
          new CheckError(
            '对端在未完成协议行前断开连接，目标端口可能不是 AR-RELAY/1 中继服务。',
            'protocol_truncated',
          ),
        );
        return;
      }
      while (lineWaiters.length) {
        lineWaiters.shift().reject(
          new CheckError('连接已被远端关闭，请核对中继凭据与服务状态。', 'remote_closed'),
        );
      }
    };

    socket.on('secureConnect', () => {
      connected = true;
      try {
        validateResolvedRemoteIp(socket.remoteAddress, allowLoopback);
        const cert = socket.getPeerCertificate(false);
        if (!cert || !Buffer.isBuffer(cert.raw) || cert.raw.length === 0) {
          socket.destroy();
          failAll(new CheckError('未能读取中继外层 TLS 证书。', 'missing_peer_cert'));
          return;
        }
        const actualFp = createHash('sha256').update(cert.raw).digest('hex');
        if (!safeEqualAscii(actualFp, fingerprint)) {
          socket.destroy();
          failAll(
            new CheckError('外层 TLS 证书指纹与配置的 fingerprint 不匹配，已拒绝连接。', 'fingerprint_mismatch'),
          );
          return;
        }
        if (typeof socket.alpnProtocol === 'string' && socket.alpnProtocol.length > 0 && socket.alpnProtocol !== ALPN_PROTOCOL) {
          socket.destroy();
          failAll(
            new CheckError(`外层 TLS ALPN 协商不匹配（${socket.alpnProtocol}）。`, 'alpn_mismatch'),
          );
          return;
        }
      } catch (err) {
        socket.destroy();
        failAll(classifyNetworkError(err, true));
        return;
      }

      if (!settledConnect) {
        settledConnect = true;
        resolve({
          sendLine(text) {
            if (terminalError) throw terminalError;
            socket.write(text + '\n', 'ascii');
          },
          readLine() {
            if (lines.length > 0) return Promise.resolve(lines.shift());
            if (terminalError) return Promise.reject(terminalError);
            if (ended) {
              return Promise.reject(
                new CheckError('连接已被远端关闭，请核对中继凭据与服务状态。', 'remote_closed'),
              );
            }
            return new Promise((res, rej) => {
              lineWaiters.push({ resolve: res, reject: rej });
            });
          },
          close() {
            try {
              socket.end();
              socket.destroy();
            } catch {}
          },
        });
      }
    });

    socket.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_TOTAL_BYTES) {
        socket.destroy();
        failAll(
          new CheckError('目标端口返回了非 AR-RELAY/1 协议数据。', 'protocol_oversize'),
        );
        return;
      }
      let buf = partial.length > 0 ? Buffer.concat([partial, chunk]) : chunk;
      while (buf.length > 0) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          if (buf.length >= MAX_LINE_BYTES) {
            socket.destroy();
            failAll(
              new CheckError('目标端口返回了非 AR-RELAY/1 协议数据。', 'protocol_line_too_long'),
            );
            return;
          }
          partial = buf;
          return;
        }
        if (nl + 1 > MAX_LINE_BYTES) {
          socket.destroy();
          failAll(
            new CheckError('目标端口返回了非 AR-RELAY/1 协议数据。', 'protocol_line_too_long'),
          );
          return;
        }
        const lineBuf = buf.subarray(0, nl);
        for (let i = 0; i < lineBuf.length; i++) {
          const b = lineBuf[i];
          if (b < 0x20 || b > 0x7e) {
            socket.destroy();
            failAll(
              new CheckError('目标端口返回了非法控制字符或二进制数据，不是 AR-RELAY/1 中继服务。', 'protocol_invalid_bytes'),
            );
            return;
          }
        }
        const line = lineBuf.toString('ascii');
        buf = buf.subarray(nl + 1);
        if (lineWaiters.length > 0) {
          lineWaiters.shift().resolve(line);
        } else {
          lines.push(line);
        }
      }
      partial = Buffer.alloc(0);
    });

    socket.on('end', finishEof);

    socket.on('error', (err) => {
      failAll(classifyNetworkError(err, connected));
    });

    socket.on('close', (hadError) => {
      if (!hadError && !ended && !terminalError) {
        finishEof();
      }
    });
  });
}

export async function probeRelay({
  host,
  port,
  fingerprint,
  gatewayId,
  gatewaySecret,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowLoopback,
  lookup,
} = {}) {
  const permitLoopback = resolveAllowLoopback(allowLoopback);
  const hostInfo = validateRelayHost(host, { allowLoopback: permitLoopback });
  const validPort = validatePort(port);
  const validFp = validateFingerprint(fingerprint);
  const validGid = validateGatewayId(gatewayId);
  const derivedKey = deriveRelayKey(gatewaySecret);
  const effectiveTimeout = Number.isFinite(timeoutMs)
    ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(timeoutMs)))
    : DEFAULT_TIMEOUT_MS;

  const sockets = new Set();
  const startedAt = performance.now();
  let timer = null;

  const runProbe = async () => {
    const conn = await openOuterTls({
      hostInfo,
      port: validPort,
      fingerprint: validFp,
      sockets,
      allowLoopback: permitLoopback,
      lookup,
    });

    const nonceLine = await conn.readLine();
    const nonceMatch = NONCE_LINE_RE.exec(nonceLine);
    check(
      nonceMatch !== null,
      '目标端口未返回有效的 AR1 NONCE 握手行，请确认目标为 AgentRelay 自建中继。',
      'protocol_unexpected_nonce',
    );
    const nonce = nonceMatch[1];

    const macHex = computeRelayMac(derivedKey, {
      role: 'CONTROL',
      gatewayId: validGid,
      subjectId: 'control',
      nonce,
      fingerprint: validFp,
    });
    conn.sendLine(`AR1 CONTROL ${validGid} control ${macHex}`);

    const authReply = await conn.readLine();
    if (authReply.startsWith('AR1 ERR ')) {
      const errCode = authReply.slice('AR1 ERR '.length).trim() || 'unauthorized';
      const errMsg =
        errCode === 'unauthorized'
          ? '中继认证失败，请核对 Gateway ID 与网关密钥。'
          : errCode === 'rate_limited'
            ? '中继连接过于频繁，已触发限流，请稍后重试。'
            : `中继拒绝了控制通道认证（${errCode}）。`;
      throw new CheckError(errMsg, errCode);
    }
    check(
      authReply === 'AR1 OK CONTROL',
      '中继未返回有效的 AR1 OK CONTROL 认证确认。',
      'protocol_unexpected_reply',
    );

    const ts = String(Date.now());
    const t1 = performance.now();
    conn.sendLine(`PING ${ts}`);
    const pongReply = await conn.readLine();
    check(
      pongReply === `PONG ${ts}`,
      '中继 PING/PONG 心跳校验失败。',
      'protocol_pong_mismatch',
    );
    const elapsedMs = Math.max(0, Math.round(performance.now() - t1));
    conn.close();

    const now = Date.now();
    return {
      ok: true,
      protocol: PROTOCOL_NAME,
      host: hostInfo.canonical,
      port: validPort,
      checkId: randomUUID(),
      outerTlsVerified: true,
      controlAuthenticated: true,
      pongMatched: true,
      elapsedMs,
      totalMs: Math.max(0, Math.round(performance.now() - startedAt)),
      checkedAt: now,
      at: now,
    };
  };

  try {
    return await Promise.race([
      runProbe(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          for (const sock of sockets) {
            try {
              sock.destroy();
            } catch {}
          }
          reject(
            new CheckError(
              '连接或握手超时，请检查地址、端口及云端防火墙/安全组是否已放行该端口。',
              'ETIMEDOUT',
            ),
          );
        }, effectiveTimeout);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    for (const sock of sockets) {
      try {
        sock.destroy();
      } catch {}
    }
  }
}

function sanitizeNode(item) {
  const hasSecret = typeof item.gatewaySecret === 'string' && item.gatewaySecret.length > 0;
  const enabled = item.enabled !== false;
  const statusLabel = item.lastError
    ? '验证失败'
    : item.lastVerifiedAt
      ? '外层验证通过'
      : enabled
        ? '已保存'
        : '已停用';
  return {
    id: item.id,
    name: item.name,
    host: item.host,
    port: item.port,
    fingerprint: item.fingerprint,
    gatewayId: item.gatewayId,
    hasSecret,
    enabled,
    connected: false,
    statusLabel,
    ...(item.lastVerifiedAt !== undefined ? { lastVerifiedAt: item.lastVerifiedAt } : {}),
    ...(item.lastVerifyRttMs !== undefined ? { lastVerifyRttMs: item.lastVerifyRttMs } : {}),
    ...(item.lastError !== undefined ? { lastError: item.lastError } : {}),
    ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
  };
}

export function serverStore(dir, { run = probeRelay, timeoutMs = DEFAULT_TIMEOUT_MS, allowLoopback } = {}) {
  const filename = join(dir, 'relay-servers.json');

  const read = () => {
    if (!existsSync(filename)) return [];
    const stat = lstatSync(filename);
    check(stat.isFile() && stat.size < MAX_STORE_BYTES, '服务器列表文件异常，未覆盖。', 'corrupt_store');
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(filename, 'utf8'));
    } catch {
      throw new CheckError('服务器列表 JSON 已损坏，未覆盖。', 'corrupt_store');
    }
    check(Array.isArray(parsed) && parsed.length <= MAX_SERVERS, '服务器列表格式不符合要求，未覆盖。', 'corrupt_store');
    return parsed.map((value) => {
      check(value && typeof value === 'object' && !Array.isArray(value), '服务器列表项损坏，未覆盖。', 'corrupt_store');
      check(
        !Object.hasOwn(value, 'user') && !Object.hasOwn(value, 'profile') && !Object.hasOwn(value, 'sshPort'),
        '检测到旧版 SSH 格式列表文件，已拒绝自动覆盖。请手动清理后重试。',
        'legacy_store',
      );
      if (
        !Object.hasOwn(value, 'fingerprint') ||
        !Object.hasOwn(value, 'gatewayId') ||
        !Object.hasOwn(value, 'gatewaySecret')
      ) {
        throw new CheckError('检测到旧版未加密验证列表文件，已拒绝自动覆盖。请手动清理后重试。', 'legacy_store');
      }
      const entry = normalize(value, { requireSecret: true, allowLoopback });
      check(typeof value.id === 'string' && NODE_ID_RE.test(value.id), '服务器列表 ID 已损坏，未覆盖。', 'corrupt_store');
      const enabled = typeof value.enabled === 'boolean' ? value.enabled : true;
      const createdAt =
        typeof value.createdAt === 'number' && Number.isInteger(value.createdAt) && value.createdAt > 0
          ? value.createdAt
          : undefined;
      const lastVerifiedAt =
        typeof value.lastVerifiedAt === 'number' && Number.isInteger(value.lastVerifiedAt) && value.lastVerifiedAt > 0
          ? value.lastVerifiedAt
          : undefined;
      const lastVerifyRttMs =
        typeof value.lastVerifyRttMs === 'number' && Number.isFinite(value.lastVerifyRttMs) && value.lastVerifyRttMs >= 0
          ? value.lastVerifyRttMs
          : undefined;
      const lastError =
        typeof value.lastError === 'string' && value.lastError.trim().length > 0
          ? value.lastError.trim().slice(0, 240)
          : undefined;
      return {
        id: value.id,
        ...entry,
        enabled,
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(lastVerifiedAt !== undefined ? { lastVerifiedAt } : {}),
        ...(lastVerifyRttMs !== undefined ? { lastVerifyRttMs } : {}),
        ...(lastError !== undefined ? { lastError } : {}),
      };
    });
  };

  const write = (items) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${filename}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(items), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    renameSync(tmp, filename);
  };

  const listReply = (items, extra = {}) => {
    const sanitized = items.map(sanitizeNode);
    return { ok: true, relayNodes: sanitized, items: sanitized, ...extra };
  };

  return async function control(request) {
    try {
      check(request && typeof request === 'object' && !Array.isArray(request), '无效的验证请求。', 'invalid_request');
      const allowed = {
        list: [],
        save: ['id', 'name', 'host', 'port', 'fingerprint', 'gatewayId', 'gatewaySecret'],
        add: ['id', 'name', 'host', 'port', 'fingerprint', 'gatewayId', 'gatewaySecret'],
        toggle: ['id', 'enabled'],
        verify: ['id'],
        test: ['id'],
        remove: ['id'],
      };
      const op = request.action;
      check(
        typeof op === 'string' &&
          Object.hasOwn(allowed, op) &&
          Object.keys(request).every((k) => k === 'action' || allowed[op].includes(k)),
        '无效的验证请求或包含不允许的字段。',
        'invalid_request',
      );

      const all = read();
      if (op === 'list') {
        return listReply(all);
      }

      if (op === 'save' || op === 'add') {
        const hasId = typeof request.id === 'string' && request.id.trim().length > 0;
        if (hasId) {
          const targetId = request.id.trim();
          check(NODE_ID_RE.test(targetId), '无效的服务器编号。', 'invalid_id');
          const existing = all.find((i) => i.id === targetId);
          check(existing, '该服务器不在列表里，请刷新。', 'not_found');
          const entry = normalize(request, { requireSecret: false, allowLoopback });
          check(
            !all.some(
              (e) =>
                e.id !== existing.id &&
                (e.name.toLowerCase() === entry.name.toLowerCase() ||
                  (e.host === entry.host && e.port === entry.port && e.gatewayId === entry.gatewayId)),
            ),
            '名称或相同的中继地址与 Gateway ID 已存在。',
            'duplicate_server',
          );
          existing.name = entry.name;
          existing.host = entry.host;
          existing.port = entry.port;
          existing.fingerprint = entry.fingerprint;
          existing.gatewayId = entry.gatewayId;
          if (entry.gatewaySecret) {
            existing.gatewaySecret = entry.gatewaySecret;
          }
          delete existing.lastError;
          write(all);
          return listReply(all);
        }

        const entry = normalize(request, { requireSecret: true, allowLoopback });
        check(all.length < MAX_SERVERS, `最多保存 ${MAX_SERVERS} 台自建中继服务器。`, 'limit_reached');
        check(
          !all.some(
            (e) =>
              e.name.toLowerCase() === entry.name.toLowerCase() ||
              (e.host === entry.host && e.port === entry.port && e.gatewayId === entry.gatewayId),
          ),
          '名称或相同的中继地址与 Gateway ID 已存在。',
          'duplicate_server',
        );
        all.push({
          id: randomUUID(),
          ...entry,
          enabled: true,
          createdAt: Date.now(),
        });
        write(all);
        return listReply(all);
      }

      check(typeof request.id === 'string' && NODE_ID_RE.test(request.id), '无效的服务器编号。', 'invalid_id');
      const item = all.find((i) => i.id === request.id);
      check(item, '该服务器不在列表里，请刷新。', 'not_found');

      if (op === 'toggle') {
        check(typeof request.enabled === 'boolean', '无效的启用状态。', 'invalid_request');
        item.enabled = request.enabled;
        write(all);
        return listReply(all);
      }

      if (op === 'remove') {
        const left = all.filter((i) => i.id !== item.id);
        write(left);
        return listReply(left);
      }

      let result;
      try {
        result = await run({
          host: item.host,
          port: item.port,
          fingerprint: item.fingerprint,
          gatewayId: item.gatewayId,
          gatewaySecret: item.gatewaySecret,
          timeoutMs,
          ...(allowLoopback !== undefined ? { allowLoopback } : {}),
        });
      } catch (err) {
        const checkErr = err instanceof CheckError ? err : classifyNetworkError(err, false);
        const latest = read();
        const updated = latest.find((i) => i.id === item.id);
        if (updated) {
          updated.lastError = checkErr.message;
          write(latest);
        }
        const sanitized = latest.map(sanitizeNode);
        return {
          ok: false,
          code: checkErr.code,
          error: checkErr.message,
          relayNodes: sanitized,
          items: sanitized,
        };
      }

      check(
        result &&
          result.ok === true &&
          result.outerTlsVerified === true &&
          result.controlAuthenticated === true &&
          result.pongMatched === true &&
          typeof result.elapsedMs === 'number' &&
          Number.isFinite(result.elapsedMs) &&
          result.elapsedMs >= 0 &&
          typeof result.checkedAt === 'number' &&
          Number.isInteger(result.checkedAt) &&
          result.checkedAt > 0,
        '未收到有效的外层 TLS 认证验证结果。',
        'invalid_result',
      );

      const latest = read();
      const updated = latest.find((i) => i.id === item.id);
      check(updated, '该条目已删除，未写入过期结果。', 'not_found');
      updated.lastVerifiedAt = result.checkedAt;
      updated.lastVerifyRttMs = result.elapsedMs;
      delete updated.lastError;
      write(latest);
      return listReply(latest, { result });
    } catch (e) {
      if (e instanceof CheckError) {
        return { ok: false, code: e.code, error: e.message };
      }
      return {
        ok: false,
        code: 'relay_check_failed',
        error: '无法完成自建中继验证，请核对地址、端口、指纹与凭据。',
      };
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir || !isAbsolute(dir)) {
    throw new Error('Expected an absolute local data directory');
  }
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    totalBytes += buf.length;
    if (totalBytes > 4096) {
      throw new Error('Request too long');
    }
    chunks.push(buf);
  }
  let input = Buffer.concat(chunks, totalBytes).toString('utf8');
  if (input.charCodeAt(0) === 0xfeff) {
    input = input.slice(1);
  }
  let parsed;
  try {
    parsed = JSON.parse(input);
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, code: 'invalid_json', error: '无效的 JSON 请求。' }));
    process.exit(0);
  }
  const result = await serverStore(dir)(parsed);
  process.stdout.write(JSON.stringify(result));
}
