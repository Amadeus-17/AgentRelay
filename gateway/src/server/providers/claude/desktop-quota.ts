import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { currentClaudeQuota, type ClaudeQuota, type ClaudeQuotaWindow } from '../../../shared/claude.js';
import { record, uuid } from './state.js';

const MiB = 1024 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
function ignoreMissing(error: unknown): undefined {
  if (!missing(error)) throw error;
  return undefined;
}
const uid = () => process.getuid?.();

// Read only files at known locations. Never follow links, block on a pipe,
// or accept a partially replaced file or metadata owned by another user.
async function jsonFile(file: string, limit: number) {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || Number(before.uid) !== uid() || before.nlink !== 1n ||
      before.size > limit || await realpath(file) !== file) throw Error('Invalid Claude metadata');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev ||
        stat.nlink !== 1n || stat.size !== before.size) throw Error('Claude metadata changed');
    const bytes = Buffer.alloc(Number(stat.size));
    if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length ||
        (await handle.stat({ bigint: true })).mtimeNs !== stat.mtimeNs) throw Error('Incomplete Claude metadata');
    return record(JSON.parse(bytes.toString('utf8')));
  } finally { await handle.close(); }
}

async function directory(dir: string) {
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== uid() || await realpath(dir) !== dir)
    throw Error('Invalid Claude directory');
  return readdir(dir, { withFileTypes: true });
}

interface Profile { account: string; org: string; dir: string }

async function profiles(root: string): Promise<Profile[]> {
  const result: Profile[] = [];
  for (const a of await directory(root)) {
    if (!a.isDirectory() || !uuid.test(a.name)) continue;
    const parent = path.join(root, a.name);
    for (const org of await directory(parent)) {
      if (org.isDirectory() && uuid.test(org.name)) {
        result.push({ account: a.name, org: org.name, dir: path.join(parent, org.name) });
      }
    }
  }
  return result;
}

// The plan file is keyed by organization, not by conversation. Correlate the
// native registration and the Desktop host record, never a title or last-used file.
async function desktopOrg(home: string, available: Profile[]): Promise<string | undefined> {
  const registry = path.join(home, '.claude', 'sessions');
  const names = await directory(registry).catch(error => { if (missing(error)) return []; throw error; });
  let current: Profile | undefined;
  for (const entry of names) {
    if (!entry.isFile() || !/^[0-9]+\.json$/.test(entry.name)) continue;
    const marker = await jsonFile(path.join(registry, entry.name), 16 * 1024).catch(ignoreMissing);
    if (!marker || marker.entrypoint !== 'claude-desktop') continue;
    const socket = marker.messagingSocketPath;
    if (typeof socket !== 'string' || !socket.startsWith('/run/user/' + uid() + '/') ||
        path.normalize(socket) !== socket || path.basename(socket) !== marker.pid + '.sock') continue;
    const sock = await lstat(socket).catch(ignoreMissing);
    if (!sock) continue; // Dead registrations can remain after the desktop exits.
    if (!sock.isSocket() || sock.uid !== uid() || await realpath(socket) !== socket) return;
    const { hostSessionId: host, sessionId } = marker;
    if (entry.name !== marker.pid + '.json' || typeof host !== 'string' || !host.startsWith('local_') ||
        !uuid.test(host.slice(6)) || typeof sessionId !== 'string' || !uuid.test(sessionId)) return;
    let match: Profile | undefined;
    for (const profile of available) {
      const meta: Record<string, unknown> | undefined = await jsonFile(path.join(profile.dir, host + '.json'), 8 * MiB)
        .catch(ignoreMissing);
      if (!meta || meta.isArchived || meta.sessionId !== host || meta.cliSessionId !== sessionId) continue;
      if (match || (current && current !== profile)) return;
      match = profile;
    }
    if (!match) return;
    current = match;
  }
  // With no live session, only a single known Desktop profile is unambiguous.
  const selected = current ?? (available.length === 1 ? available[0] : undefined);
  if (!selected || available.some(p => p.org === selected.org && p.account !== selected.account)) return;
  return selected.org;
}

export function desktopSample(data: unknown, org: string, now = Date.now()): ClaudeQuota | undefined {
  const root = record(data);
  if (root.version !== 2 || !Array.isArray(root.samples) || !uuid.test(org)) return;
  let observedAt = 0;
  let usage: Record<string, unknown> = {};
  for (const item of root.samples) {
    const sample = record(item);
    const t = sample.t;
    if (sample.org !== org || typeof t !== 'number' || !Number.isSafeInteger(t) ||
        t <= 0 || t > now + 120_000 || t < observedAt) continue;
    observedAt = t;
    usage = record(sample.u);
  }
  // No carryover from an earlier row if a window disappears or resets.
  const windows: ClaudeQuotaWindow[] = [];
  for (const [window, field] of [['five_hour', 'fh'], ['seven_day', 'sd']] as const) {
    const usedPercent = usage[field];
    if (typeof usedPercent === 'number') windows.push({ window, usedPercent, observedAt });
  }
  return currentClaudeQuota({ source: 'desktop', windows }, now);
}

/** undefined = no Desktop history here, null = present but ambiguous/unusable.
 * Do not let an unscoped CLI cache fill an ambiguous Desktop account. */
export async function readDesktopQuota(home: string, now = Date.now()): Promise<ClaudeQuota | null | undefined> {
  if (process.platform !== 'linux') return;
  const desktop = path.join(home, '.config', 'Claude');
  try {
    const file = path.join(desktop, 'plan-usage-history.json');
    const history = await jsonFile(file, 8 * MiB).catch(ignoreMissing);
    if (!history) return;
    const org = await desktopOrg(home, await profiles(path.join(desktop, 'claude-code-sessions')));
    return org ? desktopSample(history, org, now) ?? null : null;
  } catch { return null; }
}
