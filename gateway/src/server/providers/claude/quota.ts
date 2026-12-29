import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { cachedReader, readBefore } from '../../cached-read.js';

type Options = { file?: string; cache?: boolean; distro?: string; user?: string; now?: number };
const percent = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 100;
const REAL_EPOCH_FLOOR_MS = 1_577_836_800_000; // 2020-01-01T00:00:00Z

function parseResetMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return undefined;
}

async function readHistory(file: string, now = Date.now()) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 16 << 20) return null;
  const history = JSON.parse(await readFile(file, 'utf8'));
  if (history?.version !== 2 || !Array.isArray(history.samples)) return null;
  let latest: { t: number; fh?: number; sd?: number; fhReset?: number; sdReset?: number } | undefined;
  for (const sample of history.samples) {
    const { t, org, u, r } = sample ?? {};
    const hasFh = percent(u?.fh);
    const hasSd = percent(u?.sd);
    if (typeof org !== 'string' || !org || !Number.isSafeInteger(t) || t <= 0 || t > 8.64e15 ||
        (!hasFh && !hasSd) || (u?.fh !== undefined && !hasFh) || (u?.sd !== undefined && !hasSd) ||
        (latest && t <= latest.t)) continue;
    const fhReset = parseResetMs(u?.fh_reset ?? u?.fhReset ?? r?.fh);
    const sdReset = parseResetMs(u?.sd_reset ?? u?.sdReset ?? r?.sd);
    latest = {
      t,
      ...(hasFh ? { fh: u.fh } : {}),
      ...(hasSd ? { sd: u.sd } : {}),
      ...(fhReset ? { fhReset } : {}),
      ...(sdReset ? { sdReset } : {}),
    };
  }
  if (!latest) return null;
  const ageMs = latest.t >= REAL_EPOCH_FLOOR_MS ? Math.max(0, now - latest.t) : 0;
  const bars: Array<{ label: string; minutes: 300 | 10080; usedPercent: number; resetsAt?: number }> = [];
  const fhExpired = (latest.fhReset !== undefined && latest.fhReset <= now) || ageMs > 5 * 60 * 60_000;
  const sdExpired = (latest.sdReset !== undefined && latest.sdReset <= now) || ageMs > 7 * 24 * 60 * 60_000;
  if (latest.fh !== undefined && !fhExpired) {
    bars.push({
      label: '5 小时', minutes: 300, usedPercent: latest.fh,
      ...(latest.fhReset ? { resetsAt: Math.floor(latest.fhReset / 1000) } : {}),
    });
  }
  if (latest.sd !== undefined && !sdExpired) {
    bars.push({
      label: '每周', minutes: 10080, usedPercent: latest.sd,
      ...(latest.sdReset ? { resetsAt: Math.floor(latest.sdReset / 1000) } : {}),
    });
  }
  return bars.length ? { observedAt: new Date(latest.t).toISOString(), bars } : null;
}

const cachedQuota = cachedReader<Awaited<ReturnType<typeof readHistory>>>(30_000, 2000);

export function readClaudeQuota({ file, cache = !file, distro = process.env.DESKDUO_CLAUDE_WSL_DISTRO || 'Decodo-WSL',
  user = process.env.DESKDUO_CLAUDE_WSL_USER, now }: Options = {}) {
  const load = () => file ? readHistory(file, now ?? Date.now()) : readWslQuota(distro, user, now ?? Date.now());
  return cache ? cachedQuota(JSON.stringify([file, distro, user]), load, null) : readBefore(load(), 2000, null);
}

async function readWslQuota(distro: string, user?: string, now = Date.now()) {
  const safeRead = (name: string) => readHistory(name, now).catch(() => null);
  if (process.platform !== 'win32' || !/^[\w-][\w.-]*$/.test(distro)) return null;
  for (const host of ['wsl.localhost', 'wsl$']) {
    const home = path.join('\\\\' + host, distro, 'home');
    const users = user ? [user] : (await readdir(home, { withFileTypes: true }).catch(() => []))
      .filter(d => d.isDirectory()).map(d => d.name);
    const results = await Promise.all(users.filter(name => /^[\w-][\w.-]*$/.test(name))
      .map(name => safeRead(path.join(home, name, '.config', 'Claude', 'plan-usage-history.json'))));
    const latest = results.filter(value => value !== null).sort((a, b) => b.observedAt.localeCompare(a.observedAt))[0];
    if (latest) return latest;
  }
  return null;
}
