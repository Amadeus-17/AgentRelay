import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nativeConversationTitle, readDesktopSummaryTitle } from './native-metadata.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const localDatabase = new RegExp('^(' + uuid.source.slice(1, -1) + ')\\.db$', 'i');
const rescanMs = 60_000;
const refreshMetadataMs = 5 * rescanMs;
const journalSnapshotMaxBytes = 32 * 1024 * 1024;
const gone = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code);
const samePath = (given, resolved) => path.relative(given, resolved) === '';

async function canonicalStat(filename, directory = false) {
  try {
    const stat = await lstat(filename);
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) return;
    if (samePath(filename, await realpath(filename))) return stat;
  } catch (error) {
    if (!gone(error)) throw error;
  }
}

async function directoryEntries(location) {
  if (!await canonicalStat(location, true)) return [];
  try { return await readdir(location, { withFileTypes: true }); }
  catch (error) {
    if (gone(error)) return [];
    throw error;
  }
}

async function discover(transcriptRoot, conversationsRoot) {
  const [brains, databases] = await Promise.all([
    directoryEntries(transcriptRoot),
    directoryEntries(conversationsRoot),
  ]);
  const candidates = new Map();
  for (const entry of brains) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !uuid.test(entry.name)) continue;
    candidates.set(entry.name.toLowerCase(), { directory: path.join(transcriptRoot, entry.name) });
  }
  for (const entry of databases) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const match = localDatabase.exec(entry.name);
    if (!match) continue;
    const id = match[1].toLowerCase();
    candidates.set(id, { ...candidates.get(id), database: path.join(conversationsRoot, entry.name) });
  }
  return candidates;
}

async function inspect(candidate) {
  // The documented transcript and App database filename are metadata only here.
  // Reject redirects even when a reparse point is below a valid brain directory.
  const [brain, db] = await Promise.all([
    candidate.directory && canonicalStat(candidate.directory, true),
    candidate.database && canonicalStat(candidate.database),
  ]);
  if (!brain && !db) return;
  const wal = db && await canonicalStat(candidate.database + '-wal');
  const transcript = brain && await canonicalStat(
    path.join(candidate.directory, '.system_generated', 'logs', 'transcript.jsonl'));
  return {
    hasHistory: Boolean(transcript),
    updatedAt: new Date(transcript ? transcript.mtimeMs : Math.max(...[db, wal, brain].filter(Boolean).map(info => info.mtimeMs))).toISOString(),
  };
}

function projectFor(value) {
  if (!value || typeof value.id !== 'string' || value.id.length > 128
    || typeof value.name !== 'string' || !value.name.trim()) return;
  const workspaces = Array.isArray(value.workspaces)
    ? [...new Set(value.workspaces.filter(item => typeof item === 'string' && item.length <= 4096))].slice(0, 32)
    : [];
  return {
    id: value.id,
    name: value.name.trim().slice(0, 160),
    ...(typeof value.workspace === 'string' && value.workspace.length <= 4096 ? { workspace: value.workspace } : {}),
    ...(workspaces.length ? { workspaces } : {}),
  };
}

function validatedRow(id, value, local) {
  if (typeof value?.id !== 'string' || value.id.toLowerCase() !== id) return;
  const project = projectFor(value.project);
  if (!project) return;
  const title = nativeConversationTitle(value.title);
  return { id, project, ...local, ...(title ? { title } : {}) };
}

async function loadSnapshot(filename, installationId) {
  try {
    const stat = await canonicalStat(filename);
    if (!stat || stat.size > journalSnapshotMaxBytes) return [];
    const data = JSON.parse(await readFile(filename, 'utf8'));
    if (data?.installationId !== installationId || !Array.isArray(data.items)) return [];
    return data.items.flatMap(value => {
      if (!uuid.test(value?.id ?? '') || !Number.isFinite(Date.parse(value.updatedAt))) return [];
      const row = validatedRow(value.id.toLowerCase(), value,
        { updatedAt: value.updatedAt, hasHistory: value.hasHistory === true });
      return row ? [row] : [];
    });
  } catch (error) {
    if (!(error instanceof SyntaxError) && !gone(error)) throw error;
    return [];
  }
}

async function publish(filename, data, isAllowed) {
  if (!await isAllowed()) return false;
  const temporary = filename + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
  try {
    if (!await isAllowed()) return false;
    await rename(temporary, filename);
    return true;
  }
  finally { await unlink(temporary).catch(error => { if (!gone(error)) throw error; }); }
}

export function createCatalogueWorker({
  directory, transcriptRoot, conversationsRoot = path.join(path.dirname(transcriptRoot), 'conversations'),
  installationId, lookup, clock = Date.now, batchSize = 4, isAllowed = async () => true,
}) {
  if (!uuid.test(installationId ?? '') || ![directory, transcriptRoot, conversationsRoot].every(item => path.isAbsolute(item))
      || !samePath(path.dirname(transcriptRoot), path.dirname(conversationsRoot))
      || samePath(transcriptRoot, conversationsRoot) || typeof lookup !== 'function' || typeof isAllowed !== 'function'
      || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 16) {
    throw new TypeError('Invalid Antigravity catalogue configuration');
  }
  const filename = path.join(directory, 'catalog.json');
  const entries = new Map();
  const due = new Map();
  const pending = new Map();
  let scanAt = -Infinity;
  let scanRequested = false;
  let written;
  let inFlight;
  let nextTick = -Infinity;

  async function tick() {
    const now = clock();
    if (!scanRequested && pending.size === 0 && now < nextTick) return;
    nextTick = now + 1000;
    if (!await isAllowed()) return;
    let scanned = false;
    if (scanRequested || now >= scanAt) {
      scanned = true;
      scanRequested = false;
      const candidates = await discover(transcriptRoot, conversationsRoot);
      if (scanAt === -Infinity) {
        for (const cached of await loadSnapshot(filename, installationId)) entries.set(cached.id, cached);
      }
      for (const collection of [entries, due, pending]) {
        for (const id of collection.keys()) if (!candidates.has(id)) collection.delete(id);
      }
      for (const [id, candidate] of candidates) {
        // Existing pending jobs keep their position across rescans. Long catalogues
        // continue advancing even when an earlier batch takes longer than expected.
        pending.set(id, candidate);
      }
      scanAt = now + rescanMs;
    }

    const jobs = [];
    for (const [id, candidate] of pending) {
      pending.delete(id);
      jobs.push(async () => {
        let local;
        try { local = await inspect(candidate); }
        catch { return; } // A single inaccessible conversation must not stop the catalogue.
        if (!local) {
          entries.delete(id);
          due.delete(id);
          return;
        }
        const cached = entries.get(id);
        if (cached) entries.set(id, { ...cached, ...local });
        if ((due.get(id) ?? -Infinity) > clock() || !await isAllowed()) return;
        let raw;
        try { raw = await lookup(id); }
        catch { /* The native Sidecar can be temporarily unavailable. Retry after rescan. */ }
        if (raw?.excluded === true) {
          entries.delete(id);
          due.set(id, clock() + refreshMetadataMs);
          return;
        }
        const found = validatedRow(id, raw, local);
        if (found) {
          const title = found.title ?? await readDesktopSummaryTitle(path.dirname(transcriptRoot), id, found.project.id);
          entries.set(id, title ? { ...found, title } : found);
        }
        due.set(id, clock() + (found ? refreshMetadataMs : rescanMs));
      });
      if (jobs.length >= batchSize) break;
    }
    await Promise.all(jobs.map(job => job()));
    if (!jobs.length && written !== undefined && !scanned) return;
    const items = [...entries.values()].sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
    const data = JSON.stringify({ installationId, items, indexing: pending.size > 0 }) + '\n';
    if (data !== written && await publish(filename, data, isAllowed)) written = data;
  }

  return {
    requestScan() { scanRequested = true; },
    tick() {
      return inFlight ??= tick().finally(() => { inFlight = undefined; });
    },
  };
}

