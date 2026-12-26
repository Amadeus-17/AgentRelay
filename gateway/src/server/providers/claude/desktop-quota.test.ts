import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { currentClaudeQuota } from '../../../shared/claude.js';
import { desktopSample, readDesktopQuota } from './desktop-quota.js';
import { ClaudeQuotaCache } from './quota.js';

const now = 1_797_000_000_000;
const a = randomUUID(), b = randomUUID();
const row = (org: string, t: number, u: object) => ({ org, t, u });
const sample = (samples: unknown[]) => desktopSample({ version: 2, samples }, a, now);

it('selects the latest sample of the matched organization and never returns identifiers or guessed resets', () => {
  const quota = sample([row(a, now - 1, { fh: 32, sd: 87, other: 1 }),
    row(b, now, { fh: 1, sd: 2 }), row(a, now - 3000, { fh: 10, sd: 20 })]);
  expect(quota).toEqual({ source: 'desktop', windows: [
    { window: 'five_hour', usedPercent: 32, observedAt: now - 1 },
    { window: 'seven_day', usedPercent: 87, observedAt: now - 1 },
  ] });
  expect(sample([row(b, now, { fh: 10 })])).toBeUndefined();
  expect(desktopSample({ version: 3, samples: [row(a, now, { fh: 10 })] }, a, now)).toBeUndefined();
});

it('resets at zero, accepts 100%, and does not refill missing or corrupt windows with an older value', () => {
  const first = row(a, now - 1000, { fh: 91, sd: 65 });
  expect(sample([first, row(a, now, { fh: 0 })])?.windows.map(w => w.usedPercent)).toEqual([0]);
  expect(sample([first, row(a, now, { sd: 100, fh: '15' })])?.windows.map(w => w.usedPercent)).toEqual([100]);
  expect(sample([first, row(a, now, { sd: -1, fh: 120 })])).toBeUndefined();
  expect(sample([null, {}, row(a, now + 1000_000, { sd: 80 }), row(a, 0, { fh: 12 })])).toBeUndefined();
});

it('expires each Desktop window independently and discards a CLI reading at its actual reset', () => {
  expect(sample([row(a, now - 5 * 3600_000, { fh: 36, sd: 80 })])?.windows.map(w => w.window)).toEqual(['seven_day']);
  expect(sample([row(a, now - 7 * 86400_000, { fh: 50, sd: 80 })])).toBeUndefined();
  const cli = { window: 'five_hour' as const, usedPercent: 78, resetsAt: now / 1000, observedAt: now - 30_000 };
  expect(currentClaudeQuota({ windows: [cli] }, now - 1)?.windows).toHaveLength(1);
  expect(currentClaudeQuota({ windows: [cli] }, now)).toBeUndefined();
});

const linux = (name: string, run: () => Promise<void>) => it.skipIf(process.platform !== 'linux')(name, run);

async function fixture() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-plan-test-'));
  onTestFinished(() => fs.rm(home, { recursive: true, force: true }));
  const cli = path.join(home, '.claude');
  const desk = path.join(home, '.config', 'Claude');
  const file = path.join(desk, 'plan-usage-history.json');
  const registry = path.join(cli, 'sessions');
  const profiles = path.join(desk, 'claude-code-sessions');
  const account = randomUUID();
  const root = path.join(profiles, account, a);
  await fs.mkdir(registry, { recursive: true });
  await fs.mkdir(root, { recursive: true });
  const update = (samples: unknown[]) => fs.writeFile(file, JSON.stringify({ version: 2, samples }));
  return { home, cli, file, registry, profiles, account, root, update };
}

linux('supplements a missing Desktop source with CLI and clears a previous account on ambiguity or a bad file', async () => {
  const f = await fixture();
  const cache = new ClaudeQuotaCache(path.join(f.home, 'gateway'));
  const cli = { window: 'five_hour', usedPercent: 27, observedAt: now, resetsAt: now / 1000 + 5000 };
  await cache.merge(f.cli, [cli]);
  expect((await cache.status(f.cli, f.home, now))?.source).toBe('cli');
  await f.update([row(a, now - 500, { fh: 25, sd: 76 })]);
  expect((await cache.status(f.cli, f.home, now))?.source).toBe('desktop');
  await f.update([row(a, now, { fh: 36 })]);
  expect((await cache.status(f.cli, f.home, now))?.windows.map(w => w.usedPercent)).toEqual([36]);
  await f.update([row(b, now, { fh: 97 })]);
  expect(await cache.status(f.cli, f.home, now)).toBeUndefined();
  await fs.writeFile(f.file, '{');
  expect(await cache.status(f.cli, f.home, now)).toBeUndefined();
  await f.update([row(a, now, { fh: 25 })]);
  await fs.mkdir(path.join(f.profiles, f.account, b));
  expect(await cache.status(f.cli, f.home, now)).toBeUndefined();
});

linux('rejects redirected history and metadata rather than exposing other local data', async () => {
  const f = await fixture();
  const other = path.join(f.home, 'other.json');
  await fs.writeFile(other, JSON.stringify({ version: 2, samples: [row(a, now, { fh: 32 })] }));
  await fs.symlink(other, f.file);
  expect(await readDesktopQuota(f.home, now)).toBeNull();
  await fs.unlink(f.file);
  await fs.link(other, f.file);
  expect(await readDesktopQuota(f.home, now)).toBeNull();
});

linux('binds live session IDs to the right Desktop organization and refuses conflicting matches', async () => {
  const f = await fixture();
  const rootB = path.join(f.profiles, f.account, b);
  await fs.mkdir(rootB);
  await f.update([row(a, now - 20, { fh: 50 }), row(b, now, { fh: 99 })]);
  const run = path.join('/run/user', String(process.getuid!()));
  // A minimal container may have no per-user socket directory.
  if (!await fs.stat(run).catch(() => null)) return;
  const dir = await fs.mkdtemp(path.join(run, 'ar-usage-'));
  const sock = path.join(dir, '123.sock');
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(sock, resolve));
  onTestFinished(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const host = 'local_' + randomUUID(), id = randomUUID();
  const marker = { entrypoint: 'claude-desktop', pid: 123, hostSessionId: host, sessionId: id, messagingSocketPath: sock };
  await fs.writeFile(path.join(f.registry, '123.json'), JSON.stringify(marker));
  const meta = JSON.stringify({ sessionId: host, cliSessionId: id, isArchived: false });
  const metaA = path.join(f.root, host + '.json'), metaB = path.join(rootB, host + '.json');
  await fs.writeFile(metaA, meta);
  expect((await readDesktopQuota(f.home, now))?.windows[0]?.usedPercent).toBe(50);
  await fs.writeFile(metaB, meta);
  expect(await readDesktopQuota(f.home, now)).toBeNull();
  await fs.unlink(metaA);
  expect((await readDesktopQuota(f.home, now))?.windows[0]?.usedPercent).toBe(99);
  await fs.writeFile(metaB, JSON.stringify({ sessionId: host, cliSessionId: randomUUID() }));
  expect(await readDesktopQuota(f.home, now)).toBeNull();
});
