import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { cachedReader, readBefore } from '../../cached-read.js';

type Options = { file?: string; cache?: boolean; distro?: string; user?: string };
const percent = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 100;

async function readHistory(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 16 << 20) return null;
  const history = JSON.parse(await readFile(file, 'utf8'));
  if (history?.version !== 2 || !Array.isArray(history.samples)) return null;
  let latest: { t: number; fh: number; sd: number } | undefined;
  for (const sample of history.samples) {
    const { t, org, u } = sample ?? {};
    if (typeof org !== 'string' || !org || !Number.isSafeInteger(t) || t <= 0 || t > 8.64e15 ||
        !percent(u?.fh) || !percent(u?.sd) || latest && t <= latest.t) continue;
    latest = { t, fh: u.fh, sd: u.sd };
  }
  return latest ? { observedAt: new Date(latest.t).toISOString(), bars: [
    { label: '5 小时', minutes: 300, usedPercent: latest.fh },
    { label: '每周', minutes: 10080, usedPercent: latest.sd },
  ] } : null;
}

const cachedQuota = cachedReader<Awaited<ReturnType<typeof readHistory>>>(30_000, 2000);

export function readClaudeQuota({ file, cache = !file, distro = process.env.DESKDUO_CLAUDE_WSL_DISTRO || 'Decodo-WSL',
  user = process.env.DESKDUO_CLAUDE_WSL_USER }: Options = {}) {
  const load = () => file ? readHistory(file) : readWslQuota(distro, user);
  return cache ? cachedQuota(JSON.stringify([file, distro, user]), load, null) : readBefore(load(), 2000, null);
}

async function readWslQuota(distro: string, user?: string) {
  const safeRead = (name: string) => readHistory(name).catch(() => null);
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
