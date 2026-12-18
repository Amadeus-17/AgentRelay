import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { record, utc, type ProviderConfig } from './state.js';
import { systemEnvironment } from '../../system-process.js';

export interface AntigravityQuota {
  observedAt: string;
  bars: Array<{ label: string; minutes: 300 | 10080; usedPercent: number; resetsAt?: number }>;
}

const poolNames = new Map([
  ['Gemini Models', 'Gemini'],
  ['Claude and GPT models', 'Claude / GPT'],
]);
const windowMinutes = new Map<string, 300 | 10080>([['5h', 300], ['weekly', 10080]]);
const accountOverrides = new Set([
  'AGY_ADC_AUTH', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'GOOGLE_CLOUD_LOCATION',
]);
const execFileAsync = promisify(execFile);
const proxyVariables = /^(?:HTTPS?_PROXY|ALL_PROXY)$/i;
const readWindowsProxy = String.raw`
$ErrorActionPreference = 'Stop'
$settings = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Internet Settings')
if (!$settings) { return }
try {
  if ($settings.GetValue('ProxyEnable', 0) -ne 1 -or $settings.GetValue('AutoConfigURL', '')) { return }
  $bypass = [string]$settings.GetValue('ProxyOverride', '')
  if ($bypass.Length -gt 4096 -or $bypass -match '[^a-z0-9.*:<;>/\-\s\[\]]') { return }
  $systemProxy = [Net.WebRequest]::GetSystemWebProxy()
  $result = @{ bypass = $bypass }
  foreach ($scheme in 'http', 'https') {
    $target = [uri]($scheme + '://antigravity.google/')
    if ($systemProxy.IsBypassed($target)) { continue }
    $actual = $systemProxy.GetProxy($target)
    if ($actual.IsLoopback -and !$actual.UserInfo -and ($actual.Scheme -in 'http', 'https') -and
        $actual.AbsolutePath -eq '/' -and !$actual.Query -and !$actual.Fragment) {
      $result[$scheme] = $actual.AbsoluteUri
    }
  }
  $result | ConvertTo-Json -Compress
} finally {
  $settings.Dispose()
}
`;
type QuotaScope = Pick<ProviderConfig, 'scope' | 'directory' | 'installationId'>;

export function readQuotaSnapshot(input: unknown, now: number): AntigravityQuota | null {
  const result = record(input);
  const command = record(result.command);
  const { groups } = record(command.data);
  if (result.status !== 'SUCCESS' || result.num_turns !== 0 || result.conversation_id !== '' ||
    record(result.usage).total_tokens !== 0 || command.name !== 'usage' || !Array.isArray(groups)) return null;
  const bars: AntigravityQuota['bars'] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    const { name, buckets } = record(group);
    const label = typeof name === 'string' ? poolNames.get(name) : undefined;
    if (!label || !Array.isArray(buckets)) continue;
    for (const bucket of buckets) {
      const { window, remaining_fraction: remaining, reset_time: reset } = record(bucket);
      const minutes = typeof window === 'string' ? windowMinutes.get(window) : undefined;
      if (!minutes || typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const key = label + '/' + minutes;
      if (seen.has(key)) continue;
      seen.add(key);
      const resetTime = typeof reset === 'string' && reset.endsWith('Z') ? utc(reset) : undefined;
      bars.push({ label, minutes, usedPercent: Math.round((1 - remaining) * 10_000) / 100,
        ...(resetTime ? { resetsAt: Math.floor(Date.parse(resetTime) / 1000) } : {}) });
    }
  }
  return bars.length ? { observedAt: new Date(now).toISOString(), bars } : null;
}

function executableForScope(config: QuotaScope, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  // Google documents a unified App/CLI sign-in for the current local user.
  // https://antigravity.google/docs/install
  // Avoid treating external enrollments or explicit cloud/API auth overrides as that shared account.
  const local = env.LOCALAPPDATA;
  if (platform !== 'win32' || config.scope !== 'global' || !config.installationId ||
    !local || !path.win32.isAbsolute(local) ||
    path.win32.relative(config.directory, path.win32.join(local, 'DeskDuo', 'AntigravityBridge')) ||
    Object.keys(env).some(key => accountOverrides.has(key.toUpperCase()) && env[key])) return;
  return path.win32.join(local, 'agy', 'bin', 'agy.exe');
}

async function manualWindowsProxy(env: NodeJS.ProcessEnv): Promise<unknown> {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  if (!root || !path.win32.isAbsolute(root)) return;
  const powershell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(readWindowsProxy, 'utf16le').toString('base64')], {
    env: systemEnvironment(env), windowsHide: true, timeout: 2_000, maxBuffer: 8 * 1024,
  });
  return stdout.trim() ? JSON.parse(stdout) : undefined;
}

function loopbackProxy(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 256) return;
  try {
    const url = new URL(value);
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' ||
      isIP(url.hostname) === 4 && url.hostname.startsWith('127.');
    if (loopback && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* Only a valid loopback endpoint is useful. */ }
}

function windowsBypassList(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || value.length > 4096) return;
  const bypass = new Set<string>();
  for (const rule of value.split(';').map(part => part.trim().toLowerCase()).filter(Boolean)) {
    // The account command uses fully qualified hosts. Go already bypasses loopback.
    if (rule === '<local>' || rule === '::1' || rule === '[::1]') continue;
    const [network, prefix] = rule.split('/');
    const family = isIP(network ?? '');
    if (family && (prefix === undefined || /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128))) {
      bypass.add(rule); continue;
    }
    const ipv4 = /^([0-9]{1,3}(?:\.[0-9]{1,3}){0,2})\.\*$/.exec(rule)?.[1];
    if (ipv4) {
      const parts = ipv4.split('.');
      if (parts.some(part => Number(part) > 255)) return;
      bypass.add([...parts.map(Number), ...Array(4 - parts.length).fill(0)].join('.') + '/' + (parts.length * 8));
    } else {
      if (rule !== '*' && !/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/.test(rule)) return;
      bypass.add(rule.startsWith('*.') ? rule.slice(1) : rule);
    }
  }
  return [...bypass];
}

export async function quotaProcessEnvironment(env: NodeJS.ProcessEnv, resolveProxy = manualWindowsProxy): Promise<NodeJS.ProcessEnv> {
  if (Object.keys(env).some(key => proxyVariables.test(key) && env[key]?.trim())) return env;
  const proxy = record(await resolveProxy(env).catch(() => undefined));
  const http = loopbackProxy(proxy.http);
  const https = loopbackProxy(proxy.https);
  const bypass = windowsBypassList(proxy.bypass);
  if ((!http && !https) || !bypass) return env;
  const noProxyKey = Object.keys(env).find(key => key.toUpperCase() === 'NO_PROXY') ?? 'NO_PROXY';
  const noProxy = [...new Set([...(env[noProxyKey] ?? '').split(',').map(part => part.trim()).filter(Boolean), ...bypass])];
  return { ...env, ...(http ? { HTTP_PROXY: http } : {}), ...(https ? { HTTPS_PROXY: https } : {}),
    ...(noProxy.length ? { [noProxyKey]: noProxy.join(',') } : {}) };
}

async function officialUsage(executable: string): Promise<unknown> {
  const resolved = await realpath(executable);
  if (path.relative(executable, resolved) || !(await stat(resolved)).isFile()) return null;
  const proxyEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)));
  const { stdout } = await execFileAsync(resolved, ['usage', '--json'], {
    cwd: path.dirname(resolved), env: await quotaProcessEnvironment({ ...systemEnvironment(), ...proxyEnvironment }),
    windowsHide: true, timeout: 7_500, maxBuffer: 64 * 1024,
  });
  return JSON.parse(stdout);
}

export function createAntigravityQuotaReader({ clock = Date.now, run = officialUsage,
  env = process.env, platform = process.platform, resolvePath = realpath }: {
    clock?: () => number;
    run?: (executable: string) => Promise<unknown>;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    resolvePath?: (file: string) => Promise<string>;
  } = {}) {
  type Cache = { scope: string; until: number; value: AntigravityQuota | null };
  let cache: Cache | undefined;
  let pending: { scope: string; result: Promise<AntigravityQuota | null> } | undefined;
  return async (config: QuotaScope) => {
    let localEnvironment = env;
    let localConfig = config;
    if (platform === 'win32' && process.platform === 'win32' && env.LOCALAPPDATA) {
      const [local, directory] = await Promise.all([resolvePath(env.LOCALAPPDATA), resolvePath(config.directory)]).catch(() => []);
      if (!local || !directory) return null;
      localEnvironment = { ...env, LOCALAPPDATA: local };
      localConfig = { ...config, directory };
    }
    const executable = executableForScope(localConfig, localEnvironment, platform);
    if (!executable) return null;
    const scope = executable + '\0' + config.installationId;
    if (cache?.scope === scope && cache.until > clock()) return cache.value;
    if (pending?.scope === scope) return pending.result;
    const previous = cache?.scope === scope ? cache.value : null;
    const result = Promise.resolve().then(() => run(executable))
      .then(value => readQuotaSnapshot(value, clock())).catch(() => null).then(snapshot => {
        const value = snapshot ?? previous;
        if (pending?.result === result) {
          cache = { scope, until: clock() + (snapshot ? 120_000 : 30_000), value };
          pending = undefined;
        }
        return value;
      });
    pending = { scope, result };
    return result;
  };
}
