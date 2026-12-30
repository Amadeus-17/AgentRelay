import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ClientRpcMethod } from '../shared/rpc-methods.js';
import { saveDesktopPolicy } from './desktop-network.js';

export type DeviceAccess = 'full' | 'readonly' | 'paused';
export const validAccess = (v: unknown): v is DeviceAccess => v === 'full' || v === 'readonly' || v === 'paused';
const keyFor = (appKey: string) => createHash('sha256').update('phone-access:' + appKey).digest('hex');

export function deviceAccessStore(directory: string) {
  const file = 'phone-device-access.json';
  let settings: Record<string, 'readonly' | 'paused'> = {};
  let healthy = true;
  try {
    const parsed = JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        Object.entries(parsed).some(([key, value]) => !/^[0-9a-f]{64}$/.test(key) ||
          (value !== 'readonly' && value !== 'paused'))) throw Error('Invalid device access map');
    settings = parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      healthy = false;
      console.warn('[AgentRelay] 无法读取设备权限，已暂停手机访问。请检查网关数据目录。');
    }
  }
  return {
    get(appKey: string): DeviceAccess {
      return healthy ? settings[keyFor(appKey)] ?? 'full' : 'paused';
    },
    set(appKey: string, access: DeviceAccess) {
      if (!healthy || !/^[0-9a-f]{64}$/.test(appKey) || !validAccess(access)) throw Error('Access settings unavailable');
      const next = { ...settings };
      const key = keyFor(appKey);
      if (access === 'full') delete next[key];
      else next[key] = access;
      saveDesktopPolicy(directory, file, next);
      settings = next;
    },
  };
}

// HTTP fallback uses the same RPC/approval guard as WebSockets. No other POST
// (including direct provider sends, attachments or Butler actions) is read-only.
export function allowedDeviceRequest(access: DeviceAccess, method: string, route: string): boolean {
  if (access === 'full') return true;
  if (access === 'paused') return false;
  return method === 'GET' || (method === 'POST' &&
    ['/api/connection', '/api/app/renew', '/api/auth/logout'].includes(route));
}

const readRpc = new Set<ClientRpcMethod>([
  'thread/list', 'thread/loaded/list', 'thread/read', 'thread/turns/list',
  'thread/items/list', 'thread/items/read', 'thread/attachment/list', 'thread/goal/get', 'thread/queue/list',
  'skills/list', 'collaborationMode/list', 'model/list', 'permissionProfile/list',
  'project/list', 'project/read', 'getAuthStatus', 'account/read', 'account/rateLimits/read',
  'provider/antigravity/operation/get', 'provider/antigravity/control/operation/get', 'provider/claude/operation/get',
]);
export function allowedDeviceRpc(access: DeviceAccess, method: ClientRpcMethod): boolean {
  return access === 'full' || (access === 'readonly' && readRpc.has(method));
}
