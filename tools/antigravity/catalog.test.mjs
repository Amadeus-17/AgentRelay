import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCatalogueWorker } from './catalog.mjs';

const installationId = '10000000-0000-4000-8000-000000000001';
const knownProjectId = '30000000-0000-4000-8000-000000000001';
const id = value => '20000000-0000-4000-8000-' + String(value).padStart(12, '0');

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'deskduo-ag-catalog-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, '.gemini', 'antigravity');
  const transcriptRoot = path.join(app, 'brain');
  const conversationsRoot = path.join(app, 'conversations');
  const directory = path.join(root, 'sidecar-data');
  for (const dir of [transcriptRoot, conversationsRoot, directory]) await mkdir(dir, { recursive: true });
  const filename = path.join(directory, 'catalog.json');
  let now = Date.parse('2026-12-02T13:00:00Z');
  return {
    root, transcriptRoot, conversationsRoot, directory, filename,
    advance(ms) { now += ms; },
    start(lookup, options = {}) {
      return createCatalogueWorker({ directory, transcriptRoot, conversationsRoot, installationId, lookup,
        clock: () => now, ...options });
    },
    async snapshot() { return JSON.parse(await readFile(filename, 'utf8')); },
    async addBrain(conversationId, timestamp) {
      const brain = path.join(transcriptRoot, conversationId);
      if (!timestamp) { await mkdir(brain); return brain; }
      const folder = path.join(brain, '.system_generated', 'logs');
      await mkdir(folder, { recursive: true });
      const transcript = path.join(folder, 'transcript.jsonl');
      await writeFile(transcript, 'This deliberately invalid transcript body may not enter the catalogue.');
      const time = new Date(timestamp);
      await utimes(transcript, time, time);
      return transcript;
    },
    async addDatabase(conversationId, timestamp) {
      const filename = path.join(conversationsRoot, conversationId + '.db');
      await writeFile(filename, 'This deliberately invalid database may not be opened.');
      if (timestamp) {
        const time = new Date(timestamp);
        await utimes(filename, time, time);
      }
      return filename;
    },
  };
}

const metadata = (conversationId, projectId = knownProjectId) => ({
  id: conversationId, title: '示例对话 ' + conversationId.slice(-1),
  project: { id: projectId, name: '示例项目', workspaces: ['E:/Example', 'E:/Example', 'E:/Second'] },
  createdAt: '2026-11-30T00:00:00.000Z',
});

test('a confirmed creation requests discovery before the ordinary rescan deadline', async t => {
  const f = await fixture(t);
  const worker = f.start(async conversationId => metadata(conversationId));
  await worker.tick();
  await f.addBrain(id(1));
  await worker.tick();
  assert.equal((await f.snapshot()).items.length, 0);
  worker.requestScan();
  await worker.tick();
  assert.equal((await f.snapshot()).items[0].id, id(1));
});

test('deduplicates local Desktop IDs and writes only verified metadata with independent history availability', async t => {
  const f = await fixture(t);
  const withHistory = id(1);
  const databaseOnly = id(2);
  const missingHistory = id(3);
  const fakeRedirect = id(4);
  await f.addBrain(withHistory, '2026-12-01T12:22:00Z');
  await f.addDatabase(withHistory);
  await f.addDatabase(databaseOnly, '2026-12-01T12:30:00Z');
  await f.addBrain(missingHistory);
  await writeFile(path.join(f.conversationsRoot, id(7) + '.db-wal'), 'ignore WAL');
  await writeFile(path.join(f.conversationsRoot, id(8) + '.db-shm'), 'ignore SHM');
  const outside = path.join(f.root, 'other-surface');
  await mkdir(outside);
  await symlink(outside, path.join(f.transcriptRoot, fakeRedirect), process.platform === 'win32' ? 'junction' : 'dir');

  const queried = [];
  const worker = f.start(async conversationId => {
    queried.push(conversationId);
    if (conversationId === missingHistory) return metadata(conversationId, '');
    if (conversationId === databaseOnly) return { ...metadata(conversationId), title: '<USER_REQUEST>raw text</USER_REQUEST>' };
    return metadata(conversationId);
  }, { batchSize: 2 });
  await worker.tick();
  const partial = await f.snapshot();
  assert.equal(partial.installationId, installationId);
  assert.equal(partial.items.length, 2);
  assert.equal(partial.indexing, true);
  await worker.tick();

  const snapshot = await f.snapshot();
  assert.equal(snapshot.indexing, false);
  assert.equal(snapshot.items.length, 3);
  assert.deepEqual(new Set(queried), new Set([withHistory, missingHistory, databaseOnly]));
  assert.equal(queried.length, 3);
  const history = snapshot.items.find(item => item.id === withHistory);
  assert.equal(history.updatedAt, '2026-12-01T12:22:00.000Z');
  assert.equal(history.hasHistory, true);
  assert.equal(history.title, '示例对话 1');
  assert.deepEqual(history.project.workspaces, ['E:/Example', 'E:/Second']);
  assert.equal(snapshot.items.find(item => item.id === databaseOnly).hasHistory, false);
  assert.equal(snapshot.items.find(item => item.id === databaseOnly).title, undefined);
  assert.equal(snapshot.items.find(item => item.id === missingHistory).project.id, '');
  assert.ok(!JSON.stringify(snapshot).includes('deliberately invalid'));
});

test('rejects transcript-directory redirects and metadata for a different UUID', async t => {
  const f = await fixture(t);
  const redirectedLogs = path.join(f.root, 'outside-logs');
  await mkdir(redirectedLogs);
  await writeFile(path.join(redirectedLogs, 'transcript.jsonl'), 'secret outside root');
  const system = path.join(await f.addBrain(id(4)), '.system_generated');
  await mkdir(system);
  await symlink(redirectedLogs, path.join(system, 'logs'), process.platform === 'win32' ? 'junction' : 'dir');
  await f.addDatabase(id(5));
  const worker = f.start(async conversationId => metadata(conversationId === id(5) ? id(9) : conversationId));
  await worker.tick();
  assert.deepEqual((await f.snapshot()).items.map(item => [item.id, item.hasHistory]), [[id(4), false]]);
});

test('publishes a summary cache title only after native verification of identity and project', async t => {
  const f = await fixture(t);
  const caseId = id(1);
  const otherId = id(2);
  await f.addDatabase(caseId);
  await f.addDatabase(otherId);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(path.dirname(f.transcriptRoot), 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, project_id TEXT, title TEXT);');
    const insert = db.prepare('INSERT INTO conversation_summaries VALUES(?, ?, ?)');
    insert.run(caseId, knownProjectId, '已验证的桌面标题');
    insert.run(otherId, knownProjectId, '未验证会话的标题');
  } finally { db.close(); }
  const worker = f.start(async conversationId => conversationId === caseId ? { ...metadata(conversationId), title: undefined } : null);
  await worker.tick();
  assert.deepEqual((await f.snapshot()).items.map(item => [item.id, item.title]), [[caseId, '已验证的桌面标题']]);
});

test('retries provider misses and preserves verified cached rows only in the same installation', async t => {
  const f = await fixture(t);
  const first = await f.addDatabase(id(1));
  await f.addDatabase(id(2));
  const calls = [];
  const worker = f.start(async conversationId => {
    calls.push(conversationId);
    if (conversationId === id(2) && calls.filter(value => value === id(2)).length === 1) return null;
    return metadata(conversationId);
  });
  await worker.tick();
  assert.deepEqual((await f.snapshot()).items.map(item => item.id), [id(1)]);
  await worker.tick();
  assert.equal(calls.length, 2);
  f.advance(60_000);
  await worker.tick();
  assert.equal(calls.length, 3);
  assert.deepEqual(new Set((await f.snapshot()).items.map(item => item.id)), new Set([id(1), id(2)]));

  const restarted = f.start(async () => null);
  await restarted.tick();
  assert.equal((await f.snapshot()).items.length, 2);
  await unlink(first);
  f.advance(60_000);
  await restarted.tick();
  assert.deepEqual((await f.snapshot()).items.map(item => item.id), [id(2)]);
  const replacement = '10000000-0000-4000-8000-000000000002';
  await f.start(async () => null, { installationId: replacement }).tick();
  assert.deepEqual(await f.snapshot(), { installationId: replacement, items: [], indexing: false });
});

test('serializes overlapping ticks and advances large queues across rescans', async t => {
  const f = await fixture(t);
  for (let i = 1; i <= 37; i++) await f.addBrain(id(i));
  const called = new Set();
  let finish;
  const waiting = new Promise(resolve => { finish = resolve; });
  const worker = f.start(async conversationId => {
    await waiting;
    called.add(conversationId);
    return metadata(conversationId);
  }, { batchSize: 3 });
  const first = worker.tick();
  assert.equal(worker.tick(), first);
  finish();
  await first;
  assert.equal(called.size, 3);
  assert.equal((await f.snapshot()).indexing, true);
  for (let i = 0; i < 12; i++) {
    f.advance(61_000);
    await worker.tick();
  }
  assert.equal(called.size, 37);
  assert.equal((await f.snapshot()).items.length, 37);
});

test('does not replace a newer catalogue when an in-flight lookup loses its installation permit', async t => {
  const f = await fixture(t);
  await f.addDatabase(id(1));
  let allowed = true;
  let entered;
  let unblock;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { unblock = resolve; });
  const worker = f.start(async conversationId => {
    entered();
    await waiting;
    return metadata(conversationId);
  }, { isAllowed: async () => allowed });
  const tick = worker.tick();
  await started;
  allowed = false;
  const replacement = { installationId: '10000000-0000-4000-8000-000000000002', items: [], indexing: false };
  await writeFile(f.filename, JSON.stringify(replacement));
  unblock();
  await tick;
  assert.deepEqual(await f.snapshot(), replacement);
});

test('purges previously cached subagents on excluded result while preserving cached user rows on transient null misses', async t => {
  const f = await fixture(t);
  const mainId = id(1);
  const cachedSubagentId = id(2);
  const freshSubagentId = id(3);
  await f.addBrain(mainId, '2026-12-02T12:00:00Z');
  await f.addBrain(cachedSubagentId, '2026-12-02T12:05:00Z');
  await f.addBrain(freshSubagentId, '2026-12-02T12:10:00Z');

  // Seed an existing catalog.json that previously cached a subagent alongside a user conversation.
  await writeFile(f.filename, JSON.stringify({
    installationId,
    indexing: false,
    items: [
      { id: mainId, title: '缓存主会话', updatedAt: '2026-12-02T12:00:00.000Z', hasHistory: true,
        project: { id: knownProjectId, name: '示例项目' } },
      { id: cachedSubagentId, updatedAt: '2026-12-02T12:05:00.000Z', hasHistory: true,
        project: { id: knownProjectId, name: '示例项目' } },
    ],
  }) + '\n');

  const calls = [];
  const worker = f.start(async conversationId => {
    calls.push(conversationId);
    if (conversationId === cachedSubagentId || conversationId === freshSubagentId) return { excluded: true };
    return null; // Transient failure for main user conversation.
  });
  await worker.tick();

  // Subagents are immediately purged/omitted, while the cached user row survives the transient null miss.
  const afterStartup = await f.snapshot();
  assert.deepEqual(afterStartup.items.map(item => [item.id, item.title]), [[mainId, '缓存主会话']]);

  // The first transient miss still retries at the next local scan.
  calls.length = 0;
  f.advance(60_000);
  await worker.tick();
  assert.deepEqual(calls, [mainId]);
  assert.deepEqual((await f.snapshot()).items.map(item => item.id), [mainId]);

  // Previously, all excluded subagents wrote another large host event every 5 minutes.
  calls.length = 0;
  f.advance(240_000);
  await worker.tick();
  assert.deepEqual(calls, [mainId]);
  assert.deepEqual((await f.snapshot()).items.map(item => item.id), [mainId]);
  calls.length = 0;
  f.advance(7 * 24 * 60 * 60_000);
  await worker.tick();
  assert.deepEqual(new Set(calls), new Set([mainId, cachedSubagentId, freshSubagentId]));
});

test('unchanged, verified Desktop records survive restarts without new agentapi events', async t => {
  const f = await fixture(t);
  const main = id(1), child = id(2);
  const transcript = await f.addBrain(main, '2026-12-01T00:00:00Z');
  await f.addDatabase(main);
  const childText = await f.addBrain(child, '2026-12-01T00:00:00Z');
  const calls = [];
  const lookup = async key => {
    calls.push(key);
    return key === child ? { excluded: true } : metadata(key);
  };
  let worker = f.start(lookup);
  await worker.tick();
  assert.equal(calls.length, 2);
  const probes = await readFile(path.join(f.directory, 'catalog-probes.json'), 'utf8');
  assert.doesNotMatch(probes, /示例项目|示例对话|transcript|workspaces|metadata|agentScript/);
  assert.equal(JSON.stringify(await f.snapshot()).includes(child), false);
  calls.length = 0;
  worker = f.start(lookup, { batchSize: 1 });
  for (let n = 0; n < 60; n++) {
    f.advance(60_000);
    await worker.tick();
    assert.equal((await f.snapshot()).indexing, false);
    await worker.tick();
  }
  assert.deepEqual(calls, []);
  await writeFile(childText, 'new child output');
  await writeFile(transcript, 'new user session output');
  f.advance(60_000);
  await worker.tick();
  await worker.tick();
  assert.deepEqual(calls, [main]);
  calls.length = 0;
  await writeFile(path.join(f.conversationsRoot, main + '.db-wal'), 'metadata-only change');
  f.advance(60_000);
  await worker.tick();
  await worker.tick();
  assert.deepEqual(calls, [main]);
  calls.length = 0;
  f.advance(24 * 60 * 60_000);
  await worker.tick();
  await worker.tick();
  assert.deepEqual(calls, [main]);
});

test('backoff survives restart, is bounded, and resets on new local activity', async t => {
  const f = await fixture(t);
  const db = await f.addDatabase(id(3));
  let count = 0, available = false;
  const probe = async key => {
    count++;
    if (!available) throw new Error('busy');
    return metadata(key);
  };
  let worker = f.start(probe);
  await worker.tick();
  for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
    const before = count;
    worker = f.start(probe);
    for (let i = 1; i < minutes; i++) {
      f.advance(60_000);
      await worker.tick();
      assert.equal(count, before);
    }
    f.advance(60_000);
    await worker.tick();
    assert.equal(count, before + 1);
  }
  available = true;
  await writeFile(db, 'new evidence');
  f.advance(60_000);
  await worker.tick();
  assert.equal(count, 10);
  assert.equal((await f.snapshot()).items[0].id, id(3));
});

test('discard scheduling hints on removal, replacement, invalid cache, or a changed installation', async t => {
  const f = await fixture(t);
  const db = await f.addDatabase(id(4));
  let count = 0;
  const probe = async key => (++count === 1 ? { excluded: true } : metadata(key));
  const worker = f.start(probe);
  await worker.tick();
  await unlink(db);
  f.advance(60_000);
  await worker.tick();
  await f.addDatabase(id(4));
  await f.start(probe).tick();
  assert.equal(count, 2);
  await writeFile(path.join(f.directory, 'catalog-probes.json'), '{');
  await f.start(probe).tick();
  assert.equal(count, 3);
  await f.start(probe, { installationId: id(5) }).tick();
  assert.equal(count, 4);
  await writeFile(f.filename, '{}');
  await f.start(probe, { installationId: id(5) }).tick();
  assert.equal(count, 5);
});

