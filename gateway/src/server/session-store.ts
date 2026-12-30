import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

export interface DeviceSession {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}
interface StoredSession extends DeviceSession { generation: string; appKey?: string; }
export const sessionId = (sid: string) => crypto.createHash('sha256').update(sid).digest('hex');
const directory = (dataDir: string) => path.join(dataDir, 'authenticated-devices');
const androidAppLabel = 'AgentRelay · Android';
const iosAppLabel = 'AgentRelay · iOS';
const legacyAndroidAppLabel = '双窗 · Android';

function mobileAppLabel(agent = ''): string {
  return /\bAgentRelay-iOS\b/i.test(agent.slice(0, 1024)) ? iosAppLabel : androidAppLabel;
}

function deviceName(agent = ''): string {
  const text = agent.slice(0, 1024);
  const browser = /Edg\//.test(text) ? 'Edge' : /Firefox\//.test(text) ? 'Firefox'
    : /Chrome\/|CriOS\//.test(text) ? 'Chrome' : /Safari\//.test(text) ? 'Safari' : '浏览器';
  const system = /iPad/.test(text) ? 'iPad' : /iPhone/.test(text) ? 'iPhone'
    : /Android/.test(text) ? 'Android' : /Windows/.test(text) ? 'Windows'
      : /Macintosh|Mac OS X/.test(text) ? 'macOS' : /Linux/.test(text) ? 'Linux' : '';
  return system ? `${system} · ${browser}` : '未识别设备';
}

export function registerSession(dataDir: string, sid: string, iat: number, exp: number,
  generation: string, agent?: string, appKey?: string): void {
  const folder = directory(dataDir);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const record: StoredSession = { id: sessionId(sid), name: appKey ? mobileAppLabel(agent) : deviceName(agent),
    createdAt: iat * 1000, lastSeenAt: Date.now(), expiresAt: exp * 1000, generation, ...(appKey ? { appKey } : {}) };
  try {
    fs.writeFileSync(path.join(folder, `${record.id}.json`), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

function readRecord(dataDir: string, id: string): StoredSession | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(directory(dataDir), `${id}.json`), 'utf8')) as StoredSession;
    if (value.id !== id || typeof value.name !== 'string' || value.name.length > 100 ||
      !Number.isFinite(value.createdAt) || !Number.isFinite(value.expiresAt) ||
      typeof value.generation !== 'string') return null;
    return value;
  } catch { return null; }
}

export function sessionRegistered(dataDir: string, sid: string, generation: string): boolean {
  const id = sessionId(sid);
  const folder = directory(dataDir);
  const record = readRecord(dataDir, id);
  if (!record || record.generation !== generation || record.expiresAt <= Date.now() ||
    fs.existsSync(path.join(folder, `${id}.revoked`))) return false;
  try {
    const file = path.join(folder, `${id}.json`);
    const modified = fs.statSync(file).mtimeMs;
    if (Date.now() - modified > config.sessionIdleHours * 60 * 60_000) return false;
    // Touch metadata separately from revocation so concurrent reads cannot revive a device.
    if (Date.now() - modified > 60_000) fs.utimesSync(file, new Date(), new Date());
  } catch { return false; }
  return true;
}

export function registeredAppKey(dataDir: string, sid: string): string | undefined {
  return appKeyForDevice(dataDir, sessionId(sid));
}

export function appKeyForDevice(dataDir: string, id: string): string | undefined {
  const key = readRecord(dataDir, id)?.appKey;
  return typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) ? key : undefined;
}

export function listDeviceSessions(dataDir: string, generation: string, appKey?: string): DeviceSession[] {
  const folder = directory(dataDir);
  let names: string[];
  try { names = fs.readdirSync(folder); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  return names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).flatMap(name => {
    const id = name.slice(0, -5);
    const record = readRecord(dataDir, id);
    if (!record || record.generation !== generation || record.expiresAt <= Date.now() ||
      (appKey && record.appKey !== appKey) ||
      fs.existsSync(path.join(folder, `${id}.revoked`))) return [];
    const { generation: _generation, appKey: _appKey, ...visible } = record;
    try {
      const lastSeenAt = fs.statSync(path.join(folder, name)).mtimeMs;
      if (Date.now() - lastSeenAt > config.sessionIdleHours * 60 * 60_000) return [];
      const label = record.appKey && visible.name === legacyAndroidAppLabel ? androidAppLabel : visible.name;
      return [{ ...visible, name: label, lastSeenAt }];
    } catch { return []; }
  }).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

export function revokeDeviceSession(dataDir: string, id: string): void {
  if (!/^[a-f0-9]{64}$/.test(id) || !readRecord(dataDir, id)) throw new Error('设备认证记录不存在。');
  const file = fs.openSync(path.join(directory(dataDir), `${id}.revoked`), 'w', 0o600);
  try { fs.writeFileSync(file, 'revoked\n'); fs.fsyncSync(file); }
  finally { fs.closeSync(file); }
}

export function activeMobileAppKeys(dataDir: string, generation: string): Set<string> {
  const keys = new Set<string>();
  const folder = directory(dataDir);
  let names: string[];
  try { names = fs.readdirSync(folder); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return keys; throw error; }
  const now = Date.now();
  const maxIdleMs = config.sessionIdleHours * 60 * 60_000;
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const id = name.slice(0, -5);
    const record = readRecord(dataDir, id);
    if (!record || record.generation !== generation || record.expiresAt <= now) continue;
    if (typeof record.appKey !== 'string' || !/^[a-f0-9]{64}$/.test(record.appKey)) continue;
    if (fs.existsSync(path.join(folder, `${id}.revoked`))) continue;
    try {
      const lastSeenAt = fs.statSync(path.join(folder, name)).mtimeMs;
      if (now - lastSeenAt > maxIdleMs) continue;
      keys.add(record.appKey);
    } catch { /* Ignore concurrently removed session files. */ }
  }
  return keys;
}

export function sessionIdsForAppKey(dataDir: string, generation: string, appKey: string): string[] {
  if (!/^[a-f0-9]{64}$/.test(appKey)) return [];
  return listDeviceSessions(dataDir, generation, appKey).map(device => device.id);
}
