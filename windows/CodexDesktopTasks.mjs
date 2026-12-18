import { lstatSync, openSync, closeSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const maxTasks = 100;
const snapshotUnavailable = { status: 'unavailable', tasks: [] };

function checkedDatabase(home, name) {
  const file = path.join(realpathSync.native(home), name);
  const entry = lstatSync(file);
  if (!entry.isFile() || entry.nlink !== 1 || path.relative(file, realpathSync.native(file))) {
    throw new Error('Unexpected Codex task database path');
  }
  const header = Buffer.alloc(20);
  const handle = openSync(file, 'r');
  try {
    if (readSync(handle, header, 0, header.length, 0) !== header.length ||
        header.toString('ascii', 0, 16) !== 'SQLite format 3\0') throw new Error('Unexpected Codex task database format');
  } finally { closeSync(handle); }
  if (header[18] === 2 || header[19] === 2) {
    // Existing side files must be regular. A completed checkpoint may have
    // removed both; normal read-only SQLite locking remains valid in that state.
    for (const suffix of ['-wal', '-shm']) {
      const side = file + suffix;
      let sideInfo;
      try { sideInfo = lstatSync(side); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!sideInfo.isFile() || sideInfo.nlink !== 1 || path.relative(side, realpathSync(side))) {
        throw new Error('Unexpected Codex task database side file');
      }
    }
  }
  return file;
}

/** A conservative read-only list of current Desktop turns, separate from codex exec. */
export function listCodexDesktopTasks(configHome, desktopStartedAt) {
  const startedAt = Date.parse(desktopStartedAt);
  if (!path.isAbsolute(configHome) || !Number.isFinite(startedAt) || startedAt > Date.now() + 5_000) {
    return snapshotUnavailable;
  }
  let database;
  try {
    const home = realpathSync(configHome);
    const history = checkedDatabase(home, 'thread_history_1.sqlite');
    const state = pathToFileURL(checkedDatabase(home, 'state_5.sqlite'));
    state.searchParams.set('mode', 'ro');
    database = new DatabaseSync(history, { readOnly: true, allowExtension: false, timeout: 500 });
    database.exec('PRAGMA trusted_schema=OFF;');
    database.prepare('ATTACH DATABASE ? AS local_state').run(state.href);
    database.exec('PRAGMA query_only=ON;');
    const rows = database.prepare(`
      SELECT s.id, coalesce(nullif(s.name, ''), nullif(s.title, '')) AS name,
             max(t.started_at * 1000, coalesce(s.updated_at_ms, 0)) AS active_at
      FROM main.thread_turns AS t
      JOIN local_state.threads AS s ON s.id = t.thread_id
      WHERE s.originator = 'Codex Desktop'
        AND t.status = 'inProgress' AND t.completed_at IS NULL AND t.started_at IS NOT NULL
        AND max(t.started_at * 1000, coalesce(s.updated_at_ms, 0)) >= ?
        AND NOT EXISTS (
          SELECT 1 FROM main.thread_turns AS newer
          WHERE newer.thread_id = t.thread_id AND newer.rollout_ordinal > t.rollout_ordinal
        )
      ORDER BY active_at DESC LIMIT ?
    `).all(startedAt - 1000, maxTasks + 1);
    if (rows.length > maxTasks) return snapshotUnavailable;
    const tasks = rows.map(row => ({
      id: row.id,
      name: (typeof row.name === 'string' ? row.name.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 120) : '') || '未命名 Codex 任务',
      lastActivityAt: new Date(row.active_at).toISOString(),
    }));
    return { status: 'ok', tasks };
  } catch {
    return snapshotUnavailable;
  } finally { database?.close(); }
}

function isEntry(entry = process.argv[1]) {
  if (!entry) return false;
  try {
    const actual = realpathSync.native(entry), expected = realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  } catch { return false; }
}

if (isEntry()) {
  const configHome = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  console.log(JSON.stringify(listCodexDesktopTasks(configHome, process.argv[2])));
}
