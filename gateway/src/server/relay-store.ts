import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  canonicalizeRelayHostValue,
  generateRelayId,
  generateRelaySecret,
  isValidRelaySecret,
  normalizeRelayFingerprint,
  normalizeRelayHost,
  normalizeRelayId,
  normalizeRelayPort,
  type RelayHostValidationOptions,
} from './relay-protocol.js';

export const RELAY_STORE_FILENAME = 'relay-nodes.json';
export const MAX_RELAY_STORE_BYTES = 262_144;
export const RELAY_STORE_CORRUPT_ERROR = '自建中继配置文件损坏或版本不受支持，已进入只读保护模式以避免覆盖原文件。';
export const RELAY_STORE_CAPACITY_ERROR = '自建中继配置超出 256 KiB 存储上限，已拒绝保存并保留原有配置。';
export const RELAY_NODE_QUARANTINED_ERROR = '旧版服务器地址不符合当前安全规则，请编辑修改为有效域名或单播 IP，或移除此节点。';
const MAX_RELAY_NODES = 16;
const SAFE_NODE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const APP_KEY_RE = /^[0-9a-f]{64}$/;

export type RelayStoreStatus = 'healthy' | 'degraded_legacy_nodes' | 'corrupt_readonly';

export class RelayStoreCapacityError extends Error {
  constructor(message = RELAY_STORE_CAPACITY_ERROR) {
    super(message);
    this.name = 'RelayStoreCapacityError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export interface StoredRelayNode {
  id: string;
  name: string;
  host: string;
  port: number;
  fingerprint: string;
  gatewayId: string;
  gatewaySecret: string;
  enabled: boolean;
  quarantined?: boolean;
  quarantineReason?: 'invalid_host';
  lastVerifiedAt?: number;
  lastVerifyRttMs?: number;
  lastError?: string;
}

export interface StoredDeviceGrant {
  deviceId: string;
  deviceSecret: string;
  createdAt: number;
}

export interface SanitizedRelayNode {
  id: string;
  name: string;
  host: string;
  port: number;
  fingerprint: string;
  gatewayId: string;
  hasSecret: boolean;
  enabled: boolean;
  connected: boolean;
  statusLabel: string;
  quarantined?: boolean;
  quarantineReason?: 'invalid_host';
  conflictOwnerName?: string;
  lastConnectMs?: number;
  lastVerifiedAt?: number;
  lastVerifyRttMs?: number;
  lastError?: string;
}

interface RelayStorePayload {
  version: 1;
  nodes: StoredRelayNode[];
  deviceGrants: Record<string, StoredDeviceGrant>;
}

export interface SaveRelayNodeInput {
  id?: unknown;
  name?: unknown;
  host?: unknown;
  port?: unknown;
  fingerprint?: unknown;
  gatewayId?: unknown;
  gatewaySecret?: unknown;
  enabled?: unknown;
}

export type SaveRelayNodeResult =
  | { ok: true; node: StoredRelayNode; created: boolean }
  | { ok: false; code: 'invalid_request' | 'not_found' | 'save_failed'; error: string };

export function relayControlIdentityKey(host: string, port: number, gatewayId: string): string {
  return `${canonicalizeRelayHostValue(host)}:${port}|${gatewayId.trim().toLowerCase()}`;
}

function stripTransientNodeFields(node: StoredRelayNode): Record<string, unknown> {
  return {
    id: node.id,
    name: node.name,
    host: node.host,
    port: node.port,
    fingerprint: node.fingerprint,
    gatewayId: node.gatewayId,
    gatewaySecret: node.gatewaySecret,
    enabled: node.enabled,
    ...(node.lastVerifiedAt !== undefined ? { lastVerifiedAt: node.lastVerifiedAt } : {}),
    ...(node.lastVerifyRttMs !== undefined ? { lastVerifyRttMs: node.lastVerifyRttMs } : {}),
    ...(node.lastError !== undefined ? { lastError: node.lastError } : {}),
  };
}

function serializePayload(value: RelayStorePayload): string {
  const clean = {
    version: value.version,
    nodes: value.nodes.map(stripTransientNodeFields),
    deviceGrants: value.deviceGrants,
  };
  return `${JSON.stringify(clean, null, 2)}\n`;
}

function writeTextAtomicPrivate(directory: string, filename: string, content: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, filename);
  const temp = `${target}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* Best-effort temp cleanup. */ }
    throw error;
  }
}

function sanitizeNodeName(rawName: unknown, fallbackHost: string): string | null {
  if (rawName === undefined || rawName === null) {
    return fallbackHost.slice(0, 64);
  }
  if (typeof rawName !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(rawName)) return null;
  const trimmed = rawName.trim();
  if (!trimmed) return fallbackHost.slice(0, 64);
  if (trimmed.length > 64) return null;
  return trimmed;
}

function sanitizeErrorText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > 240 ? `${cleaned.slice(0, 239)}…` : cleaned;
}

function parseStoredNode(raw: unknown, hostOpts?: RelayHostValidationOptions): StoredRelayNode | null {
  if (!isPlainObject(raw)) return null;
  const rec = raw;
  const id = typeof rec.id === 'string' && SAFE_NODE_ID_RE.test(rec.id) ? rec.id : null;
  const port = normalizeRelayPort(rec.port);
  const fingerprint = normalizeRelayFingerprint(rec.fingerprint);
  const gatewayId = normalizeRelayId(rec.gatewayId);
  const gatewaySecret = isValidRelaySecret(rec.gatewaySecret) ? rec.gatewaySecret : null;
  const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : null;
  if (!id || port === null || !fingerprint || !gatewayId || !gatewaySecret || enabled === null) {
    return null;
  }

  let host = normalizeRelayHost(rec.host, hostOpts);
  let quarantined = false;
  if (!host) {
    // Recognize structurally valid legacy 0.8.1 records whose host fails stricter 0.8.2+ unicast rules
    // (e.g. 169.254.x.x, fe80::1, 127.0.0.1, ::1) and isolate only that entry so valid sibling nodes remain usable.
    if (typeof rec.host !== 'string') return null;
    if (/[\x00-\x1f\x7f]/.test(rec.host)) return null;
    const rawHost = rec.host.trim();
    if (!rawHost || rawHost.length > 253) return null;
    host = rawHost;
    quarantined = true;
  }

  const name = sanitizeNodeName(rec.name, host);
  if (!name) return null;
  const lastVerifiedAt = typeof rec.lastVerifiedAt === 'number' && Number.isSafeInteger(rec.lastVerifiedAt) && rec.lastVerifiedAt > 0
    ? rec.lastVerifiedAt : undefined;
  const lastVerifyRttMs = typeof rec.lastVerifyRttMs === 'number' && Number.isFinite(rec.lastVerifyRttMs) && rec.lastVerifyRttMs >= 0
    ? Math.round(rec.lastVerifyRttMs) : undefined;
  const lastError = sanitizeErrorText(rec.lastError);
  return {
    id,
    name,
    host,
    port,
    fingerprint,
    gatewayId,
    gatewaySecret,
    enabled,
    ...(quarantined ? { quarantined: true, quarantineReason: 'invalid_host' as const } : {}),
    ...(lastVerifiedAt !== undefined ? { lastVerifiedAt } : {}),
    ...(lastVerifyRttMs !== undefined ? { lastVerifyRttMs } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
  };
}

function parseStoreBuffer(
  rawBuf: Buffer,
  now: () => number,
  opts?: RelayHostValidationOptions,
): RelayStorePayload | null {
  if (rawBuf.length > MAX_RELAY_STORE_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(rawBuf.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(raw) || raw.version !== 1) return null;

  const nodes: StoredRelayNode[] = [];
  const seenIds = new Set<string>();
  if (raw.nodes !== undefined) {
    if (!Array.isArray(raw.nodes) || raw.nodes.length > MAX_RELAY_NODES) return null;
    for (const item of raw.nodes) {
      const parsed = parseStoredNode(item, opts);
      if (!parsed || seenIds.has(parsed.id)) return null;
      seenIds.add(parsed.id);
      nodes.push(parsed);
    }
  }

  const deviceGrants: Record<string, StoredDeviceGrant> = {};
  if (raw.deviceGrants !== undefined) {
    if (!isPlainObject(raw.deviceGrants)) return null;
    for (const [appKey, grant] of Object.entries(raw.deviceGrants)) {
      if (!APP_KEY_RE.test(appKey)) return null;
      const parsed = parseStoredGrant(grant, now);
      if (!parsed) return null;
      deviceGrants[appKey] = parsed;
    }
  }
  return { version: 1, nodes, deviceGrants };
}

function parseStoredGrant(raw: unknown, now: () => number): StoredDeviceGrant | null {
  if (!isPlainObject(raw)) return null;
  const rec = raw;
  const deviceId = normalizeRelayId(rec.deviceId);
  const deviceSecret = isValidRelaySecret(rec.deviceSecret) ? rec.deviceSecret : null;
  if (!deviceId || !deviceSecret) return null;
  let createdAt: number;
  if (rec.createdAt === undefined) {
    createdAt = now();
  } else if (typeof rec.createdAt === 'number' && Number.isSafeInteger(rec.createdAt) && rec.createdAt > 0) {
    createdAt = rec.createdAt;
  } else {
    return null;
  }
  return { deviceId, deviceSecret, createdAt };
}

export function sanitizeRelayNode(
  node: StoredRelayNode,
  runtime: {
    connected: boolean;
    statusLabel: string;
    runtimeError?: string;
    conflictOwnerName?: string;
    lastConnectMs?: number;
  },
): SanitizedRelayNode {
  const effectiveError = node.quarantined
    ? RELAY_NODE_QUARANTINED_ERROR
    : runtime.connected
      ? undefined
      : (runtime.runtimeError ?? node.lastError);
  return {
    id: node.id,
    name: node.name,
    host: node.host,
    port: node.port,
    fingerprint: node.fingerprint,
    gatewayId: node.gatewayId,
    hasSecret: Boolean(node.gatewaySecret),
    enabled: node.enabled,
    connected: node.quarantined ? false : runtime.connected,
    statusLabel: node.quarantined ? '地址待修复' : runtime.statusLabel,
    ...(node.quarantined ? { quarantined: true, quarantineReason: node.quarantineReason ?? ('invalid_host' as const) } : {}),
    ...(runtime.conflictOwnerName ? { conflictOwnerName: runtime.conflictOwnerName } : {}),
    ...(runtime.lastConnectMs !== undefined ? { lastConnectMs: runtime.lastConnectMs } : {}),
    ...(node.lastVerifiedAt !== undefined ? { lastVerifiedAt: node.lastVerifiedAt } : {}),
    ...(node.lastVerifyRttMs !== undefined ? { lastVerifyRttMs: node.lastVerifyRttMs } : {}),
    ...(effectiveError !== undefined ? { lastError: effectiveError } : {}),
  };
}

export function createRelayStore(
  directory: string,
  now: () => number = Date.now,
  opts?: RelayHostValidationOptions,
) {
  let state: RelayStorePayload = { version: 1, nodes: [], deviceGrants: {} };
  let healthy = true;
  let storeError: string | undefined;

  function enterReadOnlyProtection(): void {
    healthy = false;
    storeError = RELAY_STORE_CORRUPT_ERROR;
    state = { version: 1, nodes: [], deviceGrants: {} };
    console.warn(`[AgentRelay] ${RELAY_STORE_CORRUPT_ERROR}`);
  }

  function load(): void {
    const filePath = path.join(directory, RELAY_STORE_FILENAME);
    let rawBuf: Buffer;
    try {
      const st = fs.lstatSync(filePath);
      if (!st.isFile() || st.size > MAX_RELAY_STORE_BYTES) {
        enterReadOnlyProtection();
        return;
      }
      rawBuf = fs.readFileSync(filePath);
      if (rawBuf.length > MAX_RELAY_STORE_BYTES) {
        enterReadOnlyProtection();
        return;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        healthy = true;
        storeError = undefined;
        state = { version: 1, nodes: [], deviceGrants: {} };
        return;
      }
      enterReadOnlyProtection();
      return;
    }

    const parsed = parseStoreBuffer(rawBuf, now, opts);
    if (!parsed) {
      enterReadOnlyProtection();
      return;
    }

    healthy = true;
    storeError = undefined;
    state = parsed;
  }

  function persist(next: RelayStorePayload): void {
    if (!healthy) {
      throw new Error(storeError ?? RELAY_STORE_CORRUPT_ERROR);
    }
    const serialized = serializePayload(next);
    const serializedBuf = Buffer.from(serialized, 'utf8');
    if (serializedBuf.length > MAX_RELAY_STORE_BYTES) {
      throw new RelayStoreCapacityError();
    }
    // Validate that the exact bytes about to be written can reload cleanly under the same reader rules.
    const verified = parseStoreBuffer(serializedBuf, now, opts);
    if (!verified) {
      throw new Error('自建中继配置序列化校验未通过，已拒绝写入并保留原文件。');
    }
    writeTextAtomicPrivate(directory, RELAY_STORE_FILENAME, serialized);
    state = verified;
  }

  load();

  return {
    isHealthy(): boolean {
      return healthy;
    },

    getStoreStatus(): RelayStoreStatus {
      if (!healthy) return 'corrupt_readonly';
      if (state.nodes.some(node => node.quarantined)) return 'degraded_legacy_nodes';
      return 'healthy';
    },

    hasQuarantinedNodes(): boolean {
      return healthy && state.nodes.some(node => node.quarantined);
    },

    getStoreError(): string | undefined {
      return storeError;
    },

    getAllowLoopbackOption(): boolean | undefined {
      return opts?.allowLoopback;
    },

    listNodes(): StoredRelayNode[] {
      return state.nodes.map(node => ({ ...node }));
    },

    getNode(id: string): StoredRelayNode | undefined {
      const found = state.nodes.find(node => node.id === id);
      return found ? { ...found } : undefined;
    },

    saveNode(input: SaveRelayNodeInput): SaveRelayNodeResult {
      if (!healthy) {
        return { ok: false, code: 'save_failed', error: storeError ?? RELAY_STORE_CORRUPT_ERROR };
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, code: 'invalid_request', error: '中继节点配置格式无效。' };
      }

      const existingId = input.id !== undefined && input.id !== null && input.id !== ''
        ? (typeof input.id === 'string' && SAFE_NODE_ID_RE.test(input.id.trim()) ? input.id.trim() : null)
        : undefined;
      if (existingId === null) {
        return { ok: false, code: 'invalid_request', error: '中继节点标识格式无效。' };
      }

      const existingIndex = existingId ? state.nodes.findIndex(n => n.id === existingId) : -1;
      const existing = existingIndex >= 0 ? state.nodes[existingIndex]! : undefined;

      const host = normalizeRelayHost(input.host, opts);
      if (!host) {
        return { ok: false, code: 'invalid_request', error: '服务器地址必须是有效的域名或单播 IP 地址，不能包含协议或路径。' };
      }
      const port = normalizeRelayPort(input.port);
      if (port === null) {
        return { ok: false, code: 'invalid_request', error: '端口必须在 1 到 65535 之间，且不能使用 22。' };
      }
      const fingerprint = normalizeRelayFingerprint(input.fingerprint);
      if (!fingerprint) {
        return { ok: false, code: 'invalid_request', error: '证书指纹必须是 64 位十六进制 SHA-256。' };
      }
      const gatewayId = normalizeRelayId(input.gatewayId);
      if (!gatewayId) {
        return { ok: false, code: 'invalid_request', error: 'Gateway ID 必须是 32 位十六进制字符串。' };
      }
      const name = sanitizeNodeName(input.name, host);
      if (!name) {
        return { ok: false, code: 'invalid_request', error: '节点名称无效或超过 64 个字符。' };
      }

      let gatewaySecret: string;
      const secretProvided = typeof input.gatewaySecret === 'string' && input.gatewaySecret.length > 0;
      if (secretProvided) {
        if (!isValidRelaySecret(input.gatewaySecret)) {
          return { ok: false, code: 'invalid_request', error: 'Gateway Secret 格式无效（需 32-64 位 base64url 字符）。' };
        }
        gatewaySecret = input.gatewaySecret;
      } else if (existing) {
        gatewaySecret = existing.gatewaySecret;
      } else {
        return { ok: false, code: 'invalid_request', error: '新增中继节点必须填写 Gateway Secret。' };
      }

      let enabled: boolean;
      if (input.enabled !== undefined) {
        if (typeof input.enabled !== 'boolean') {
          return { ok: false, code: 'invalid_request', error: '节点启用状态必须是布尔值。' };
        }
        enabled = input.enabled;
      } else {
        enabled = existing ? existing.enabled : true;
      }

      if (!existing && state.nodes.length >= MAX_RELAY_NODES) {
        return { ok: false, code: 'invalid_request', error: `最多保存 ${MAX_RELAY_NODES} 个中继节点。` };
      }

      const targetId = existing ? existing.id : (existingId ?? randomUUID());
      const controlKey = relayControlIdentityKey(host, port, gatewayId);
      const duplicate = state.nodes.find(
        item => item.id !== targetId && !item.quarantined && relayControlIdentityKey(item.host, item.port, item.gatewayId) === controlKey,
      );
      if (duplicate) {
        return {
          ok: false,
          code: 'invalid_request',
          error: `已存在相同服务器端点与 Gateway ID 的中继节点「${duplicate.name}」，请直接编辑原节点而不要重复添加。`,
        };
      }

      const connectionChanged = !existing ||
        existing.quarantined === true ||
        existing.host !== host ||
        existing.port !== port ||
        existing.fingerprint !== fingerprint ||
        existing.gatewayId !== gatewayId ||
        existing.gatewaySecret !== gatewaySecret;

      const node: StoredRelayNode = {
        id: targetId,
        name,
        host,
        port,
        fingerprint,
        gatewayId,
        gatewaySecret,
        enabled,
        ...(!connectionChanged && existing?.lastVerifiedAt !== undefined ? { lastVerifiedAt: existing.lastVerifiedAt } : {}),
        ...(!connectionChanged && existing?.lastVerifyRttMs !== undefined ? { lastVerifyRttMs: existing.lastVerifyRttMs } : {}),
        ...(!connectionChanged && existing?.lastError !== undefined ? { lastError: existing.lastError } : {}),
      };

      const nextNodes = existingIndex >= 0
        ? state.nodes.map((item, idx) => (idx === existingIndex ? node : item))
        : [...state.nodes, node];

      try {
        persist({ ...state, nodes: nextNodes });
      } catch (err) {
        if (err instanceof RelayStoreCapacityError) {
          return { ok: false, code: 'save_failed', error: err.message };
        }
        return { ok: false, code: 'save_failed', error: '无法保存中继配置，请检查网关数据目录。' };
      }
      return { ok: true, node: { ...node }, created: !existing };
    },

    toggleNode(id: string, enabled: boolean): { ok: true; node: StoredRelayNode } | { ok: false; code: 'invalid_request' | 'not_found' | 'save_failed'; error: string } {
      if (!healthy) {
        return { ok: false, code: 'save_failed', error: storeError ?? RELAY_STORE_CORRUPT_ERROR };
      }
      const idx = state.nodes.findIndex(node => node.id === id);
      if (idx < 0) return { ok: false, code: 'not_found', error: '未找到指定的中继节点。' };
      const current = state.nodes[idx]!;
      if (enabled && current.quarantined) {
        return { ok: false, code: 'invalid_request', error: RELAY_NODE_QUARANTINED_ERROR };
      }
      if (enabled) {
        const controlKey = relayControlIdentityKey(current.host, current.port, current.gatewayId);
        const colliding = state.nodes.find(
          other => other.id !== current.id && other.enabled && !other.quarantined &&
            relayControlIdentityKey(other.host, other.port, other.gatewayId) === controlKey,
        );
        if (colliding) {
          return {
            ok: false,
            code: 'invalid_request',
            error: `已有相同服务器端点与 Gateway ID 的节点「${colliding.name}」处于启用状态，请先停用或移除重复节点。`,
          };
        }
      }
      const updated: StoredRelayNode = { ...current, enabled };
      const nextNodes = state.nodes.map((node, i) => (i === idx ? updated : node));
      try {
        persist({ ...state, nodes: nextNodes });
      } catch (err) {
        if (err instanceof RelayStoreCapacityError) {
          return { ok: false, code: 'save_failed', error: err.message };
        }
        return { ok: false, code: 'save_failed', error: '无法保存中继节点状态，请检查网关数据目录。' };
      }
      return { ok: true, node: { ...updated } };
    },

    removeNode(id: string): { ok: true; removed: StoredRelayNode } | { ok: false; code: 'not_found' | 'save_failed'; error: string } {
      if (!healthy) {
        return { ok: false, code: 'save_failed', error: storeError ?? RELAY_STORE_CORRUPT_ERROR };
      }
      const found = state.nodes.find(node => node.id === id);
      if (!found) return { ok: false, code: 'not_found', error: '未找到指定的中继节点。' };
      const nextNodes = state.nodes.filter(node => node.id !== id);
      try {
        persist({ ...state, nodes: nextNodes });
      } catch {
        return { ok: false, code: 'save_failed', error: '无法移除中继节点，请检查网关数据目录。' };
      }
      return { ok: true, removed: { ...found } };
    },

    updateVerifyResult(
      id: string,
      update: { lastVerifiedAt?: number; lastVerifyRttMs?: number; lastError?: string },
    ): StoredRelayNode | undefined {
      if (!healthy) return undefined;
      const idx = state.nodes.findIndex(node => node.id === id);
      if (idx < 0) return undefined;
      const current = state.nodes[idx]!;
      const cleanedError = sanitizeErrorText(update.lastError);
      const updated: StoredRelayNode = {
        id: current.id,
        name: current.name,
        host: current.host,
        port: current.port,
        fingerprint: current.fingerprint,
        gatewayId: current.gatewayId,
        gatewaySecret: current.gatewaySecret,
        enabled: current.enabled,
        ...(update.lastVerifiedAt !== undefined
          ? { lastVerifiedAt: update.lastVerifiedAt }
          : current.lastVerifiedAt !== undefined
            ? { lastVerifiedAt: current.lastVerifiedAt }
            : {}),
        ...(update.lastVerifyRttMs !== undefined
          ? { lastVerifyRttMs: Math.round(update.lastVerifyRttMs) }
          : current.lastVerifyRttMs !== undefined
            ? { lastVerifyRttMs: current.lastVerifyRttMs }
            : {}),
        ...(cleanedError !== undefined ? { lastError: cleanedError } : {}),
      };
      const nextNodes = state.nodes.map((node, i) => (i === idx ? updated : node));
      try {
        persist({ ...state, nodes: nextNodes });
      } catch {
        // Atomic persistence failed (e.g. capacity or disk error): preserve prior disk & memory state intact.
        return undefined;
      }
      return { ...updated };
    },

    getDeviceGrant(appKey: string): StoredDeviceGrant | undefined {
      if (!APP_KEY_RE.test(appKey)) return undefined;
      const grant = state.deviceGrants[appKey];
      return grant ? { ...grant } : undefined;
    },

    ensureDeviceGrant(appKey: string): StoredDeviceGrant | null {
      if (!healthy) return null;
      if (!APP_KEY_RE.test(appKey)) {
        throw new Error('Invalid appKey for relay device grant');
      }
      const existing = state.deviceGrants[appKey];
      if (existing) return { ...existing };
      const grant: StoredDeviceGrant = {
        deviceId: generateRelayId(),
        deviceSecret: generateRelaySecret(),
        createdAt: now(),
      };
      const nextGrants = { ...state.deviceGrants, [appKey]: grant };
      try {
        persist({ ...state, deviceGrants: nextGrants });
      } catch {
        return null;
      }
      return { ...grant };
    },

    deleteDeviceGrant(appKey: string): StoredDeviceGrant | undefined {
      if (!healthy) return undefined;
      const existing = state.deviceGrants[appKey];
      if (!existing) return undefined;
      const nextGrants = { ...state.deviceGrants };
      delete nextGrants[appKey];
      try {
        persist({ ...state, deviceGrants: nextGrants });
      } catch {
        return undefined;
      }
      return { ...existing };
    },

    clearAllDeviceGrants(): StoredDeviceGrant[] {
      if (!healthy) return [];
      const all = Object.values(state.deviceGrants).map(g => ({ ...g }));
      if (all.length === 0) return [];
      try {
        persist({ ...state, deviceGrants: {} });
      } catch {
        return [];
      }
      return all;
    },

    findAppKeyByDeviceId(deviceId: string): string | undefined {
      for (const [appKey, grant] of Object.entries(state.deviceGrants)) {
        if (grant.deviceId === deviceId) return appKey;
      }
      return undefined;
    },

    listDeviceGrants(): Array<{ appKey: string; grant: StoredDeviceGrant }> {
      return Object.entries(state.deviceGrants).map(([appKey, grant]) => ({
        appKey,
        grant: { ...grant },
      }));
    },
  };
}

export type RelayStore = ReturnType<typeof createRelayStore>;
