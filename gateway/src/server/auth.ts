import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { config } from './config.js';
import {
  activeMobileAppKeys,
  appKeyForDevice,
  listDeviceSessions,
  registeredAppKey,
  registerSession,
  revokeDeviceSession,
  sessionId,
  sessionRegistered,
} from './session-store.js';
import type { SessionScope } from './access-policy.js';

export type AuthRevocationEvent =
  | {
      kind: 'device_revoked';
      appKey?: string;
      revokedSessionHashes: string[];
      remainingMobileAppKeys: number;
    }
  | {
      kind: 'sessions_replaced';
      appKey: string;
      revokedSessionHashes: string[];
      remainingMobileAppKeys: number;
    }
  | {
      kind: 'all_revoked';
      reason: 'revoke_all' | 'password_changed';
      remainingMobileAppKeys: 0;
    };

export type AuthRevocationListener = (event: AuthRevocationEvent) => void;

const revocationListeners = new Set<AuthRevocationListener>();

export function onAuthRevocation(cb: AuthRevocationListener): () => void {
  revocationListeners.add(cb);
  return () => { revocationListeners.delete(cb); };
}

function emitAuthRevocation(event: AuthRevocationEvent): void {
  for (const listener of [...revocationListeners]) {
    try { listener(event); } catch { /* Listener failures must never block revocation. */ }
  }
}

interface AuthRecord {
  version: 1;
  salt: string;
  hash: string;
  updatedAt: string;
  generation?: string;
  scryptN?: number;
  normalization?: 'exact';
}

interface SessionPayload {
  sid: string;
  exp: number;
  iat: number;
  generation?: string;
  version?: 2;
  scope?: SessionScope;
}

const COOKIE_NAME = 'codex_remote_session';
const SCRYPT_N = 131072;
const LEGACY_SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;

function ensureDataDir(): void {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
}

function readJson<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJsonPrivate(filePath: string, value: unknown): void {
  ensureDataDir();
  const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
  const descriptor = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
  try { fs.renameSync(temp, filePath); }
  finally { fs.rmSync(temp, { force: true }); }
}

function getSessionSecret(): Buffer {
  try {
    const stored = fs.readFileSync(config.secretFile, 'utf8').trim();
    if (stored.length >= 64) return Buffer.from(stored, 'base64url');
    throw new Error('会话密钥文件无效，请从本机恢复认证配置。');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  ensureDataDir();
  const secret = crypto.randomBytes(48);
  try { fs.writeFileSync(config.secretFile, secret.toString('base64url'), { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return getSessionSecret();
  }
  return secret;
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key) { try { result[key] = decodeURIComponent(value); } catch { /* Ignore malformed cookies. */ } }
  }
  return result;
}

export function isPasswordConfigured(): boolean {
  return Boolean(readJson<AuthRecord>(config.authFile)?.hash);
}

export async function setPassword(password: string): Promise<void> {
  const normalized = password.trim();
  if (normalized.length < 12 || password.length > 256 || /^(.)\1+$/u.test(normalized) ||
      /^(?:password|123456789|qwerty|admin|letmein|codexremote)[\d!@#$]*$/i.test(normalized)) {
    throw new Error('新密码需为 12 至 256 个字符，请使用不重复的长口令。');
  }

  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT_N);
  writeJsonPrivate(config.authFile, {
    version: 1,
    salt: salt.toString('base64url'),
    hash: hash.toString('base64url'),
    updatedAt: new Date().toISOString(),
    generation: crypto.randomUUID(), scryptN: SCRYPT_N, normalization: 'exact'
  } satisfies AuthRecord);
  emitAuthRevocation({
    kind: 'all_revoked',
    reason: 'password_changed',
    remainingMobileAppKeys: 0,
  });
}

export async function verifyPassword(password: string): Promise<boolean> {
  if (password.length > 256) return false;
  const record = readJson<AuthRecord>(config.authFile);
  if (!record?.hash || !record.salt) return false;

  const salt = Buffer.from(record.salt, 'base64url');
  const expected = Buffer.from(record.hash, 'base64url');
  const cost = record.scryptN ?? LEGACY_SCRYPT_N;
  if (cost !== LEGACY_SCRYPT_N && cost !== SCRYPT_N) return false;
  const actual = await scrypt(record.normalization === 'exact' ? password : password.trim(), salt, cost);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function scrypt(password: string, salt: Buffer, cost: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_LENGTH, { N: cost, r: SCRYPT_R, p: SCRYPT_P, maxmem: 256 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function sessionGeneration(): string {
  const record = readJson<AuthRecord>(config.authFile);
  if (!record) {
    if (fs.existsSync(config.authFile)) throw new Error('认证文件无法读取。');
    return 'legacy';
  }
  return record.generation || 'legacy';
}

export function authenticatedDevices() {
  const generation = sessionGeneration();
  const seenApps = new Set<string>();
  const devices = listDeviceSessions(config.dataDir, generation).filter(device => {
    const app = appKeyForDevice(config.dataDir, device.id);
    if (!app) return true;
    if (seenApps.has(app)) return false;
    seenApps.add(app); return true;
  });
  return { devices, deviceCount: devices.length, legacyDevicesPossible: generation === 'legacy' };
}

export function getActiveMobileAppKeys(): Set<string> {
  try {
    return activeMobileAppKeys(config.dataDir, sessionGeneration());
  } catch {
    return new Set<string>();
  }
}

export function revokeDevice(id: string): void {
  const appKey = appKeyForDevice(config.dataDir, id);
  const revoked = new Set<string>([id]);
  if (appKey) {
    for (const device of listDeviceSessions(config.dataDir, sessionGeneration(), appKey)) {
      revokeDeviceSession(config.dataDir, device.id);
      revoked.add(device.id);
    }
  }
  revokeDeviceSession(config.dataDir, id);
  emitAuthRevocation({
    kind: 'device_revoked',
    ...(appKey ? { appKey } : {}),
    revokedSessionHashes: [...revoked],
    remainingMobileAppKeys: getActiveMobileAppKeys().size,
  });
}

export function revokeAllDevices(): void {
  const record = readJson<AuthRecord>(config.authFile);
  if (!record?.hash) throw new Error('尚未设置访问密码。');
  writeJsonPrivate(config.authFile, { ...record, generation: crypto.randomUUID() });
  emitAuthRevocation({
    kind: 'all_revoked',
    reason: 'revoke_all',
    remainingMobileAppKeys: 0,
  });
}

export function issueSession(agent?: string, appKey?: string): string {
  const secret = getSessionSecret();
  const payload: SessionPayload = {
    sid: crypto.randomBytes(24).toString('base64url'),
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + config.sessionDays * 24 * 60 * 60,
    generation: sessionGeneration(),
    version: 2, scope: appKey ? 'mobile' : 'web'
  };
  registerSession(config.dataDir, payload.sid, payload.iat, payload.exp, payload.generation!, agent, appKey);
  const encoded = base64UrlJson(payload);
  const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifySessionToken(token: string | undefined, agent?: string): SessionPayload | null {
  try {
    if (!token || token.length > 4096 || token.split('.').length !== 2) return null;
    const [encoded, signature] = token.split('.');
    if (!encoded || !signature) return null;

    const secret = getSessionSecret();
    const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
    if (expected.length !== signature.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (typeof payload.sid !== 'string' || !/^[a-zA-Z0-9_-]{32}$/.test(payload.sid) ||
      !Number.isSafeInteger(payload.exp) || !Number.isSafeInteger(payload.iat) ||
      payload.exp <= Math.floor(Date.now() / 1000)) return null;
    const generation = sessionGeneration();
    if ((payload.generation || 'legacy') !== generation) return null;
    if (!payload.version) registerSession(config.dataDir, payload.sid, payload.iat, payload.exp, generation, agent);
    if (!sessionRegistered(config.dataDir, payload.sid, generation)) return null;
    if (payload.scope !== undefined && payload.scope !== 'web' && payload.scope !== 'mobile') return null;
    // Old signed cookies did not carry a scope. Recover it from the private record.
    payload.scope ??= registeredAppKey(config.dataDir, payload.sid) ? 'mobile' : 'web';
    return payload;
  } catch { return null; }
}

export function readSessionCookie(cookieHeader: string | undefined, agent?: string): SessionPayload | null {
  const cookies = parseCookies(cookieHeader);
  return verifySessionToken(cookies[COOKIE_NAME], agent);
}

export function revokeSessionCookie(cookieHeader: string | undefined): void {
  const session = readSessionCookie(cookieHeader);
  if (session) revokeDevice(sessionId(session.sid));
}

export function renewAppSession(cookieHeader: string | undefined, agent?: string): string | null {
  const session = readSessionCookie(cookieHeader);
  const appKey = session && registeredAppKey(config.dataDir, session.sid);
  // A lost renewal reply must not revoke the only cookie the phone still owns.
  // Prior tokens keep their original expiry/idle bounds; device revocation covers the family.
  return appKey ? issueSession(agent, appKey) : null;
}

export function replaceAppSession(appKey: string, agent?: string): string {
  const prior = listDeviceSessions(config.dataDir, sessionGeneration(), appKey);
  const token = issueSession(agent, appKey);
  try {
    // Pairing replacement revokes the prior snapshot only, never the new family member.
    for (const { id } of prior) revokeDeviceSession(config.dataDir, id);
  } catch (error) {
    revokeSessionCookie(sessionCookie(token, true));
    throw error;
  }
  emitAuthRevocation({
    kind: 'sessions_replaced',
    appKey,
    revokedSessionHashes: prior.map(({ id }) => id),
    remainingMobileAppKeys: getActiveMobileAppKeys().size,
  });
  return token;
}

export function sessionCookie(token: string, secure: boolean): string {
  const maxAge = config.sessionDays * 24 * 60 * 60;
  return [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
    secure ? 'Secure' : ''
  ]
    .filter(Boolean)
    .join('; ');
}

export function clearSessionCookie(secure: boolean): string {
  return [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
    secure ? 'Secure' : ''
  ]
    .filter(Boolean)
    .join('; ');
}

export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.replace(/^::ffff:/, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

export function authFilePath(): string {
  return path.resolve(config.authFile);
}
