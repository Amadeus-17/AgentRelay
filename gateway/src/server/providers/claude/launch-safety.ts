import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { systemEnvironment } from '../../system-process.js';

export const wslProxy = 'http://127.0.0.1:7890';
export interface ClaudeNetwork { proxy?: string; wslHome?: string }
export class ClaudeLaunchError extends Error {
  constructor(readonly code: 'claude_isolation_required' | 'proxy_unavailable', message: string) { super(message); }
}
const isolationFailure = () => new ClaudeLaunchError('claude_isolation_required', 'Claude 未经网络隔离，未启动。消息没有发出，草稿已保留。');
const proxyFailure = () => new ClaudeLaunchError('proxy_unavailable', '代理不可用，消息未发送，草稿已保留。');

export function normalizeClaudeProxy(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})\/?$/i.exec(value.trim());
  if (!match || +match[2]! > 65535) return;
  const host = match[1]!.toLowerCase();
  return `http://${host === 'localhost' ? '127.0.0.1' : host}:${match[2]}`;
}

/** Resolve the known launcher, never its underlying Claude binary or a PATH candidate. */
export async function resolveWslGuard(home: string, requested?: string): Promise<string> {
  try {
    const canonicalHome = await fs.realpath(home);
    const guard = path.join(canonicalHome, '.local', 'libexec', 'claude-monocloud-netns');
    const entry = path.join(canonicalHome, '.local', 'bin', 'claude');
    const identity = await fs.lstat(guard);
    if (!identity.isFile() || identity.uid !== process.getuid?.() || (identity.mode & 0o022) !== 0 ||
        await fs.realpath(guard) !== guard || await fs.realpath(entry) !== guard ||
        requested && (!path.isAbsolute(requested) || await fs.realpath(requested) !== guard)) throw isolationFailure();
    await fs.access(guard, constants.X_OK);
    return guard;
  } catch { throw isolationFailure(); }
}

export async function checkClaudeNetwork(network: ClaudeNetwork, command: string): Promise<NodeJS.ProcessEnv> {
  const proxy = normalizeClaudeProxy(network.proxy);
  if (!proxy) throw proxyFailure();
  const env = systemEnvironment();
  if (network.wslHome) {
    const guard = await resolveWslGuard(network.wslHome, command);
    if (command !== guard) throw isolationFailure();
    if (proxy !== wslProxy) throw proxyFailure();
    try {
      const config = path.join(network.wslHome, '.config', 'agentrelay', 'claude-cli-proxy');
      const identity = await fs.lstat(config);
      if (!identity.isFile() || identity.uid !== process.getuid?.() || (identity.mode & 0o022) !== 0 ||
          identity.size > 128 || (await fs.readFile(config, 'utf8')).trim() !== proxy) throw proxyFailure();
      // Only the known guard may receive this flag. It runs a self-test, never Claude.
      await promisify(execFile)(guard, ['--network-check'], { env, timeout: 8000, maxBuffer: 4096, windowsHide: true });
    } catch { throw proxyFailure(); }
  } else {
    const address = new URL(proxy);
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: address.hostname.replace(/^\[|\]$/g, ''), port: Number(address.port) });
      const fail = () => { socket.destroy(); reject(proxyFailure()); };
      socket.once('error', fail).setTimeout(1500, fail);
      socket.once('connect', () => { socket.destroy(); resolve(); });
    });
  }
  return { ...env, ...claudeProxyEnvironment(proxy) };
}

export function claudeProxyEnvironment(proxy: string): Record<string, string> {
  return { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy,
    NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1' };
}
