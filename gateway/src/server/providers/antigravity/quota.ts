import { execFile } from 'node:child_process';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { readLocal, record, utc, type ProviderConfig } from './state.js';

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
  if ($bypass.Length -gt 4096 -or $bypass -match '[^a-z0-9.*:<;>\-\s\[\]]') { return }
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
      const resetTime = typeof reset === 'string' && reset.endsWith('Z') ? utc(reset) : undefined;
      if (resetTime && Date.parse(resetTime) <= now) continue;
      seen.add(key);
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
    env, windowsHide: true, timeout: 2_000, maxBuffer: 8 * 1024,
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
  if (path.relative(executable, await realpath(executable)) || !(await stat(executable)).isFile()) return null;
  const { stdout } = await execFileAsync(executable, ['usage', '--json'], {
    cwd: path.dirname(executable), env: await quotaProcessEnvironment(process.env),
    windowsHide: true, timeout: 7_500, maxBuffer: 64 * 1024,
  });
  return JSON.parse(stdout);
}

type Bars = AntigravityQuota['bars'];

function addWindow(
  bars: Bars,
  label: string,
  minutes: 300 | 10080,
  fraction: unknown,
  reset: number | undefined,
  now: number,
  observedAtMs?: number,
) {
  if (typeof fraction !== 'number' || !(fraction >= 0 && fraction <= 1) ||
      bars.some(b => b.label === label && b.minutes === minutes)) return;
  if (reset !== undefined) {
    if (!Number.isFinite(reset) || reset <= now) return;
    bars.push({ label, minutes, usedPercent: Math.round((1 - fraction) * 10000) / 100, resetsAt: Math.floor(reset / 1000) });
    return;
  }
  // When a window is untouched at 100% remaining, Antigravity reports resetTimeMs: null.
  // Accept null reset only when the snapshot itself is still within the window duration.
  const windowMs = minutes * 60_000;
  if (observedAtMs !== undefined && observedAtMs > 0 && now - observedAtMs > windowMs) return;
  bars.push({ label, minutes, usedPercent: Math.round((1 - fraction) * 10000) / 100 });
}

type LocalWindowCandidate = {
  account: string;
  time: number;
  label: 'Gemini' | 'Claude / GPT';
  minutes: 300 | 10080;
  fraction: number;
  reset?: number;
};

function optionalResetMs(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function latestSampleFraction(entry: Record<string, unknown>): { fraction?: number; atMs: number } {
  const candidates: Array<{ fraction: number; atMs: number }> = [];
  const pushPoint = (pt: unknown) => {
    const row = record(pt);
    const frac = row.fraction;
    const atMs = typeof row.atMs === 'number' ? row.atMs : Date.parse(String(row.atMs ?? ''));
    if (typeof frac === 'number' && frac >= 0 && frac <= 1) {
      candidates.push({ fraction: frac, atMs: Number.isFinite(atMs) ? atMs : 0 });
    }
  };
  if (Array.isArray(entry.checkpoints) && entry.checkpoints.length) pushPoint(entry.checkpoints.at(-1));
  if (entry.pendingCheckpoint) pushPoint(entry.pendingCheckpoint);
  if (Array.isArray(entry.curve) && entry.curve.length) pushPoint(entry.curve.at(-1));
  candidates.sort((a, b) => b.atMs - a.atMs);
  return candidates[0] ?? { atMs: 0 };
}

function sampleCandidates(input: unknown): LocalWindowCandidate[] {
  const root = record(input);
  const collection = root.samples ?? root.windows ?? root.series ?? input;
  const entries = Array.isArray(collection) ? collection : Object.values(record(collection));
  return entries.flatMap(entry => {
    const row = record(entry);
    const { id, lastAt, resetTimeMs } = row;
    const match = typeof id === 'string' && /^(.+?)[:|/_-]+(gemini|3p)-(5h|weekly)(?:[:|/_-].*)?$/.exec(id);
    const baseTime = typeof lastAt === 'number' ? lastAt : Date.parse(String(lastAt));
    const latest = latestSampleFraction(row);
    const time = Math.max(Number.isFinite(baseTime) ? baseTime : 0, latest.atMs);
    const reset = optionalResetMs(resetTimeMs);
    if (!match || !Number.isFinite(time) || time <= 0 || typeof latest.fraction !== 'number' || reset === undefined) return [];
    return [{
      account: match[1]!.toLowerCase(),
      time,
      label: match[2] === 'gemini' ? 'Gemini' as const : 'Claude / GPT' as const,
      minutes: windowMinutes.get(match[3]!)!,
      fraction: latest.fraction,
      reset,
    }];
  });
}

function snapshotCandidates(input: unknown): LocalWindowCandidate[] {
  const root = record(input);
  const out: LocalWindowCandidate[] = [];
  for (const [key, raw] of Object.entries(root)) {
    const snap = record(raw);
    const observedAt = typeof snap.observedAt === 'number' ? snap.observedAt : Date.parse(String(snap.observedAt ?? ''));
    const account = (typeof snap.email === 'string' && snap.email.trim() ? snap.email.trim() : key).toLowerCase();
    if (!account || !Number.isFinite(observedAt) || observedAt <= 0 || !Array.isArray(snap.groups)) continue;
    for (const group of snap.groups) {
      const g = record(group);
      const label = typeof g.displayName === 'string' ? poolNames.get(g.displayName) : undefined;
      if (!label || !Array.isArray(g.buckets)) continue;
      for (const bucket of g.buckets) {
        const b = record(bucket);
        const minutes = typeof b.window === 'string' ? windowMinutes.get(b.window) : undefined;
        const fraction = b.remainingFraction;
        const reset = optionalResetMs(b.resetTimeMs ?? b.resetAt);
        if (!minutes || typeof fraction !== 'number' || !(fraction >= 0 && fraction <= 1)) continue;
        // Only allow null resetTimeMs when the bucket is at full capacity (100% remaining).
        if (reset === undefined && fraction < 0.999) continue;
        out.push({
          account,
          time: observedAt,
          label: label as 'Gemini' | 'Claude / GPT',
          minutes,
          fraction,
          ...(reset !== undefined ? { reset } : {}),
        });
      }
    }
  }
  return out;
}

function selectLocalBars(candidates: LocalWindowCandidate[], now: number): { bars: Bars; observedAtMs: number } {
  const sorted = [...candidates].sort((a, b) => b.time - a.time || (b.reset ?? Infinity) - (a.reset ?? Infinity));
  const activeAccount = sorted[0]?.account;
  if (!activeAccount) return { bars: [], observedAtMs: 0 };
  const bars: Bars = [];
  let observedAtMs = 0;
  for (const sample of sorted) {
    if (sample.account !== activeAccount) continue;
    const before = bars.length;
    addWindow(bars, sample.label, sample.minutes, sample.fraction, sample.reset, now, sample.time);
    if (bars.length > before && sample.time > observedAtMs) observedAtMs = sample.time;
  }
  return { bars, observedAtMs };
}

async function latestModels(directory: string) {
  if (!(await lstat(directory)).isDirectory()) return [];
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = path.join(directory, entry.name);
    const info = await lstat(file).catch(() => null);
    if (info?.isFile() && info.size <= 512 * 1024) files.push({ file, time: info.mtimeMs });
  }
  for (const { file } of files.sort((a, b) => b.time - a.time)) {
    try {
      const { models } = record(JSON.parse(await readLocal(file, directory, 512 * 1024))?.result);
      if (Array.isArray(models) && models.length) return models;
    } catch { /* A receipt may be rotating. */ }
  }
  return [];
}

export async function readLocalQuota(profile: string | undefined, directory: string, now: number): Promise<AntigravityQuota | null> {
  let bars: Bars = [];
  let observedAtMs = 0;
  if (profile && path.isAbsolute(profile)) {
    const ptDir = path.join(profile, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
    const [snapshotsRaw, samplesRaw] = await Promise.all([
      readLocal(path.join(ptDir, 'quota-snapshots.json'), profile, 2 << 20).then(JSON.parse).catch(() => null),
      readLocal(path.join(ptDir, 'quota-samples.json'), profile, 8 << 20).then(JSON.parse).catch(() => null),
    ]);
    const selected = selectLocalBars([
      ...(snapshotsRaw ? snapshotCandidates(snapshotsRaw) : []),
      ...(samplesRaw ? sampleCandidates(samplesRaw) : []),
    ], now);
    bars = selected.bars;
    observedAtMs = selected.observedAtMs;
  }
  if (bars.filter(b => b.minutes === 300).length < 2) {
    for (const model of await latestModels(path.join(directory, 'receipts')).catch(() => [])) {
      const { id, quota } = record(model);
      if (typeof id !== 'string' || !/^(gemini|claude)-/.test(id)) continue;
      const { remainingFraction, resetTime } = record(quota);
      const parsedReset = typeof resetTime === 'string' ? Date.parse(resetTime) : NaN;
      const reset = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset : undefined;
      if (reset === undefined && !(typeof remainingFraction === 'number' && remainingFraction >= 0.999)) continue;
      addWindow(bars, id.startsWith('gemini-') ? 'Gemini' : 'Claude / GPT', 300, remainingFraction, reset, now);
    }
  }
  return bars.length ? { observedAt: new Date(now).toISOString(), bars } : null;
}

export function createAntigravityQuotaReader({ clock = Date.now, run = officialUsage,
  env = process.env, platform = process.platform }: {
    clock?: () => number;
    run?: (executable: string) => Promise<unknown>;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {}) {
  type Cache = { scope: string; until: number; value: AntigravityQuota | null };
  let cache: Cache | undefined;
  let pending: { scope: string; result: Promise<AntigravityQuota | null> } | undefined;
  return async (config: QuotaScope) => {
    const executable = executableForScope(config, env, platform);
    if (!executable) return null;
    const scope = executable + '\0' + config.installationId;
    if (cache?.scope === scope && cache.until > clock()) return cache.value;
    if (pending?.scope === scope) return pending.result;
    const result = Promise.resolve().then(() => run(executable))
      .then(value => readQuotaSnapshot(value, clock())).catch(() => null)
      .then(value => value ?? readLocalQuota(env.USERPROFILE, config.directory, clock())).catch(() => null);
    pending = { scope, result };
    const value = await result;
    if (pending?.result === result) {
      const now = clock();
      let until = now + (value ? 120_000 : 30_000);
      if (value) {
        for (const bar of value.bars) {
          if (typeof bar.resetsAt === 'number' && Number.isFinite(bar.resetsAt)) {
            until = Math.min(until, bar.resetsAt * 1000);
          }
        }
      }
      cache = { scope, until, value };
      pending = undefined;
    }
    return value;
  };
}
