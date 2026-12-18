import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { listCodexDesktopTasks } from '../CodexDesktopTasks.mjs';

for (const journalMode of ['DELETE', 'WAL']) test(`lists Desktop tasks after ${journalMode} checkpoint and excludes external exec and superseded turns`, t => {
  const root = mkdtempSync(path.join(tmpdir(), 'agentrelay-codex-tasks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const time = Date.parse('2026-01-01T00:00:00Z');
  const state = new DatabaseSync(path.join(root, 'state_5.sqlite'));
  const history = new DatabaseSync(path.join(root, 'thread_history_1.sqlite'));
  try {
    state.exec('PRAGMA journal_mode=' + journalMode);
    history.exec('PRAGMA journal_mode=' + journalMode);
    state.exec('CREATE TABLE threads (id TEXT, name TEXT, title TEXT, originator TEXT, updated_at_ms INTEGER)');
    history.exec(`CREATE TABLE thread_turns (thread_id TEXT, started_at INTEGER, completed_at INTEGER,
      status TEXT, rollout_ordinal INTEGER)`);
    const insertThread = state.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)');
    const insertTurn = history.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?)');
    const activity = Math.floor(time / 1000) + 30;
    for (const [id, title, origin, lastActivity] of [
      ['desktop', 'Desktop work', 'Codex Desktop', time + 50_000],
      ['external', 'independent execution', 'codex_exec', time + 50_000],
      ['stopped', 'already stopped', 'Codex Desktop', time + 50_000],
      ['old', 'previous session', 'Codex Desktop', time - 50_000],
    ]) insertThread.run(id, null, title, origin, lastActivity);
    for (const id of ['desktop', 'external', 'stopped']) insertTurn.run(id, activity, null, 'inProgress', 1);
    insertTurn.run('stopped', activity + 1, activity + 2, 'completed', 2);
    insertTurn.run('old', activity - 90, null, 'inProgress', 1);
  } finally {
    history.close();
    state.close();
  }
  assert.deepEqual(listCodexDesktopTasks(root, new Date(time).toISOString()), {
    status: 'ok', tasks: [{ id: 'desktop', name: 'Desktop work', lastActivityAt: new Date(time + 50_000).toISOString() }],
  });
  assert.equal(listCodexDesktopTasks(root, '').status, 'unavailable');
});
