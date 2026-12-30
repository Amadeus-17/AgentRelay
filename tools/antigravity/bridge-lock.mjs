import { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

// SQLite's operating-system locks die with the owning process. An abandoned
// mkdir lock is deliberately not reused or force-removed during migration.
export async function withBridgeLock(state, action, name = '.bridge-lock') {
  if (!path.isAbsolute(state) || !/^\.[a-z-]+$/.test(name)) throw Error('Invalid bridge lock');
  const file = path.join(await realpath(state), name + '.sqlite');
  const info = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 1024 * 1024)) {
    throw Error('Invalid bridge lock file');
  }
  const deadline = Date.now() + 5_000;
  for (;;) {
    let database;
    let acquired = false;
    try {
      database = new DatabaseSync(file, { timeout: 0, allowExtension: false });
      database.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE;');
      acquired = true;
      return await action();
    } catch (error) {
      if (acquired || !/SQLITE_BUSY|database is locked/.test(String(error?.code) + ' ' + String(error?.message)) || Date.now() >= deadline) {
        throw error;
      }
    } finally {
      if (acquired) { try { database.exec('ROLLBACK;'); } catch {} }
      database?.close();
    }
    // Never hold an open connection while backing off against Refresh or Hook.
    await sleep(15 + Math.floor(Math.random() * 15));
  }
}

export function isBridgeEntry(url, entry = process.argv[1]) {
  if (!entry) return false;
  try {
    const actual = realpathSync.native(entry), expected = realpathSync.native(fileURLToPath(url));
    return process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  } catch { return false; }
}

if (isBridgeEntry(import.meta.url)) {
  if (process.argv[2] !== 'hold') process.exitCode = 2;
  else {
    try {
      await withBridgeLock(process.argv[3], async () => {
        process.stdout.write('locked\n');
        for await (const _ of process.stdin) break;
      });
    } catch {
      process.stderr.write('Antigravity bridge lock unavailable; no state was changed.\n');
      process.exitCode = 1;
    }
  }
}
