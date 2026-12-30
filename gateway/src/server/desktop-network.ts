import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type NetworkPreferred = 'auto' | 'lan' | 'tailscale' | 'relay';

export type PhoneRoutePolicy = {
  revision: number;
  lanEnabled: boolean;
  tailscaleEnabled: boolean;
  relayEnabled?: boolean;
  preferred: 'auto' | 'lan' | 'tailscale';
  preferredV2?: 'relay';
};
export type NetworkPreferences = {
  revision: number;
  lanEnabled: boolean;
  tailscaleEnabled: boolean;
  relayEnabled: boolean;
  preferred: NetworkPreferred;
  discoveryEnabled: boolean;
};
export type NetworkDiagnostics = {
  lanReady: boolean;
  tailscaleReady: boolean;
  relayReady?: boolean;
  relayConnectedCount?: number;
  discoveryActive: boolean;
  checkedAt: number;
};
type NetworkError = {
  ok: false;
  code: 'invalid_request' | 'revision_conflict' | 'confirm_disconnect' | 'save_failed';
  error: string;
  affectedDevices?: number;
};
type NetworkResult = NetworkError | {
  ok: true;
  network: NetworkPreferences;
  requiresConfirmation: boolean;
  affectedDevices: number;
};

export function phonePolicy({ revision, lanEnabled, tailscaleEnabled, relayEnabled, preferred }: NetworkPreferences): PhoneRoutePolicy {
  return {
    revision,
    lanEnabled,
    tailscaleEnabled,
    relayEnabled,
    preferred: preferred === 'relay' ? 'auto' : preferred,
    ...(preferred === 'relay' ? { preferredV2: 'relay' as const } : {}),
  };
}

function parseNetwork(value: unknown, fromRequest: boolean, fallbackRelayEnabled = false): NetworkPreferences | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const { revision, lanEnabled, tailscaleEnabled, discoveryEnabled, preferred } = raw;
  const relayEnabled = raw.relayEnabled === undefined ? fallbackRelayEnabled : raw.relayEnabled;
  const allowed = ['revision', 'lanEnabled', 'tailscaleEnabled', 'relayEnabled', 'discoveryEnabled', 'preferred'];
  if (fromRequest && typeof raw.confirmDisconnect === 'boolean') allowed.push('confirmDisconnect');
  if (Object.keys(raw).some(k => !allowed.includes(k)) ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER ||
      typeof lanEnabled !== 'boolean' || typeof tailscaleEnabled !== 'boolean' ||
      typeof relayEnabled !== 'boolean' || typeof discoveryEnabled !== 'boolean' ||
      (preferred !== 'auto' && preferred !== 'lan' && preferred !== 'tailscale' && preferred !== 'relay')) return null;
  return { revision, lanEnabled, tailscaleEnabled, relayEnabled, discoveryEnabled, preferred };
}

// Use the same durable private directory as the pairing identity, never a build or GUI cache.
// A failed or interrupted write cannot truncate the last accepted policy.
export function saveDesktopPolicy(directory: string, name: string, value: unknown) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, name);
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, target);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* No temporary file written. */ }
    throw error;
  }
}

export function createNetworkPolicy(options: {
  directory: string;
  lanConfigured: boolean;
  tailscaleConfigured: boolean;
  relayConfigured?: boolean;
  affected: (disableLan: boolean, disableTailscale: boolean, disableRelay?: boolean) => number;
  changed: (next: NetworkPreferences, previous: NetworkPreferences) => void;
}) {
  const filename = 'phone-network-policy.json';
  const relayConfigured = options.relayConfigured ?? true;
  const defaults: NetworkPreferences = {
    revision: 1, preferred: 'auto', lanEnabled: options.lanConfigured,
    tailscaleEnabled: options.tailscaleConfigured, relayEnabled: false, discoveryEnabled: options.lanConfigured,
  };
  let current = defaults;
  try {
    const parsed = parseNetwork(JSON.parse(readFileSync(path.join(options.directory, filename), 'utf8')), false, false);
    if (!parsed) throw Error('invalid settings');
    current = parsed;
    // A disabled deployment port may never be re-enabled by the preference file.
    if (!options.lanConfigured) current.lanEnabled = false;
    if (!options.tailscaleConfigured) current.tailscaleEnabled = false;
    if (!relayConfigured) current.relayEnabled = false;
    if ((current.preferred === 'lan' && !current.lanEnabled) ||
        (current.preferred === 'tailscale' && !current.tailscaleEnabled) ||
        (current.preferred === 'relay' && !current.relayEnabled)) current.preferred = 'auto';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      current = { ...defaults, lanEnabled: false, tailscaleEnabled: false, relayEnabled: false, discoveryEnabled: false };
      console.warn('[AgentRelay] 手机网络配置无法读取，手机入口已关闭。请在桌面工作台重新保存设置。');
    }
  }
  function change(input: unknown, apply: boolean): NetworkResult {
    const next = parseNetwork(input, true, current.relayEnabled);
    if (!next) return { ok: false, code: 'invalid_request', error: '网络参数无效，请刷新后重试。' };
    if (current.revision !== next.revision) {
      return { ok: false, code: 'revision_conflict', error: '设置已更新，请刷新后再试。' };
    }
    if ((next.lanEnabled && !options.lanConfigured) ||
        (next.tailscaleEnabled && !options.tailscaleConfigured) ||
        (next.relayEnabled && !relayConfigured)) {
      return { ok: false, code: 'invalid_request', error: '该入口未配置 HTTPS 端口或证书，请先检查网关启动设置。' };
    }
    if ((next.preferred === 'lan' && !next.lanEnabled) ||
        (next.preferred === 'tailscale' && !next.tailscaleEnabled) ||
        (next.preferred === 'relay' && !next.relayEnabled)) {
      return { ok: false, code: 'invalid_request', error: '请选择已启用的网络入口，或选择自动。' };
    }
    const dropLan = current.lanEnabled && !next.lanEnabled;
    const dropTail = current.tailscaleEnabled && !next.tailscaleEnabled;
    const dropRelay = current.relayEnabled && !next.relayEnabled;
    const affectedDevices = dropLan || dropTail || dropRelay ? options.affected(dropLan, dropTail, dropRelay) : 0;
    const requiresConfirmation = affectedDevices > 0;
    if (!apply) return { ok: true, network: next, requiresConfirmation, affectedDevices };
    if (requiresConfirmation && (input as Record<string, unknown>).confirmDisconnect !== true) {
      return { ok: false, code: 'confirm_disconnect', error: '关闭入口会断开已连接手机，请确认后重试。', affectedDevices };
    }
    // Validate and commit in one event-loop turn, including the live peer check.
    next.revision++;
    try { saveDesktopPolicy(options.directory, filename, next); }
    catch { return { ok: false, code: 'save_failed', error: '网络设置未保存，请检查网关数据目录。' }; }
    const previous = current;
    current = next;
    options.changed({ ...next }, previous);
    return { ok: true, network: { ...next }, requiresConfirmation: false, affectedDevices };
  }
  return { read: () => ({ ...current }), change };
}
export type WorkbenchNetwork = ReturnType<typeof createNetworkPolicy> & {
  probe(): Promise<NetworkDiagnostics>;
};
