import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nativeConversationTitle, readDesktopSummaryTitle } from './native-metadata.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const localDatabase = new RegExp('^(' + uuid.source.slice(1, -1) + ')\\.db$', 'i');
const rescanMs = 10_000;
const refreshMetadataMs = 300_000;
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
  const transcript = brain && await canonicalStat(
    path.join(candidate.directory, '.system_generated', 'logs', 'transcript.jsonl'));
  return {
    hasHistory: Boolean(transcript),
    updatedAt: new Date((transcript ?? db ?? brain).mtimeMs).toISOString(),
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
  const priorityIds = new Set();
  let scanAt = -Infinity;
  let scanRequested = false;
  let dirty = true;
  let lastIndexing;
  let written;
  let inFlight;

  async function publishEntries() {
    const indexing = pending.size > 0;
    if (!dirty && written !== undefined && lastIndexing === indexing) return;
    const items = [...entries.values()].sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
    const data = JSON.stringify({ installationId, items, indexing }) + '\n';
    if (data === written || await publish(filename, data, isAllowed)) {
      written = data;
      lastIndexing = indexing;
      dirty = false;
    }
  }

  async function registerCreated(conversationId, project, updatedAt) {
    if (typeof conversationId !== 'string' || !uuid.test(conversationId)) return false;
    const id = conversationId.toLowerCase();
    const normalizedProject = projectFor(project) ?? { id: 'outside-of-project', name: 'Antigravity' };
    const iso = typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt))
      ? new Date(Date.parse(updatedAt)).toISOString()
      : new Date(clock()).toISOString();
    if (!entries.has(id)) {
      entries.set(id, { id, project: normalizedProject, updatedAt: iso, hasHistory: false });
      dirty = true;
    }
    due.delete(id);
    priorityIds.add(id);
    scanRequested = true;
    await publishEntries();
    return true;
  }

  async function tick() {
    if (!await isAllowed()) return;
    const now = clock();
    if (!scanRequested && now < scanAt && pending.size === 0 && !dirty) return;
    if (scanRequested || now >= scanAt) {
      scanRequested = false;
      const candidates = await discover(transcriptRoot, conversationsRoot);
      if (scanAt === -Infinity) {
        for (const cached of await loadSnapshot(filename, installationId)) {
          entries.set(cached.id, cached);
          dirty = true;
        }
      }
      for (const collection of [entries, due, pending]) {
        for (const id of collection.keys()) {
          // Keep freshly registered creations briefly even before their transcript/db hits disk.
          if (!candidates.has(id) && !priorityIds.has(id)) {
            if (collection === entries) dirty = true;
            collection.delete(id);
          }
        }
      }
      // Put newly created conversations first, then unseen conversations, ahead of
      // already-indexed backlog so fresh creations are never starved by large histories.
      const urgent = new Map();
      const unseen = new Map();
      const tail = new Map();
      for (const [id, candidate] of candidates) {
        if (priorityIds.has(id)) urgent.set(id, candidate);
        else if (!entries.has(id)) unseen.set(id, candidate);
        else tail.set(id, candidate);
      }
      const existingTail = new Map();
      for (const [id] of pending) {
        if (!urgent.has(id) && !unseen.has(id) && candidates.has(id)) existingTail.set(id, candidates.get(id));
      }
      pending.clear();
      for (const [id, candidate] of urgent) pending.set(id, candidate);
      for (const [id, candidate] of unseen) pending.set(id, candidate);
      for (const [id, candidate] of existingTail) pending.set(id, candidate);
      for (const [id, candidate] of tail) {
        if (!pending.has(id)) pending.set(id, candidate);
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
          if (!priorityIds.has(id)) {
            if (entries.delete(id)) dirty = true;
            due.delete(id);
          }
          return;
        }
        const cached = entries.get(id);
        if (cached && (cached.hasHistory !== local.hasHistory || cached.updatedAt !== local.updatedAt)) {
          entries.set(id, { ...cached, ...local });
          dirty = true;
        }
        if ((due.get(id) ?? -Infinity) > clock() || !await isAllowed()) return;
        let found;
        try { found = validatedRow(id, await lookup(id), local); }
        catch { /* The native Sidecar can be temporarily unavailable. Retry after rescan. */ }
        if (found) {
          const title = found.title ?? await readDesktopSummaryTitle(path.dirname(transcriptRoot), id, found.project.id);
          entries.set(id, title ? { ...found, title } : found);
          dirty = true;
          priorityIds.delete(id);
        }
        due.set(id, clock() + (found ? refreshMetadataMs : rescanMs));
      });
      if (jobs.length >= batchSize) break;
    }
    await Promise.all(jobs.map(job => job()));
    await publishEntries();
  }

  return {
    registerCreated,
    requestScan(id) {
      if (typeof id === 'string' && uuid.test(id)) priorityIds.add(id.toLowerCase());
      scanRequested = true;
    },
    tick() {
      return inFlight ??= tick().finally(() => { inFlight = undefined; });
    },
  };
}

