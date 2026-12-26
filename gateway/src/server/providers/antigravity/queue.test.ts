import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { expect, it, type TestContext } from 'vitest';
import { antigravityRouter } from './index.js';
import { QueueStore } from './queue.js';
import { maxPrompt } from './state.js';

function fixture(t: TestContext) {
  const directory = mkdtempSync(path.join(tmpdir(), 'ag-queue-'));
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(path.join(directory, 'receipts'));
  const write = (name: string, data: object) => writeFileSync(path.join(directory, name), JSON.stringify(data));
  return { directory, write, id: randomUUID() };
}

it('persists edits, fixes the dispatching head and reconciles receipts on restart', t => {
  const { directory, write, id } = fixture(t);
  let store = new QueueStore(directory);
  for (const text of ['', '   ', ' -bad', 'a\0b', 'x'.repeat(maxPrompt + 1)]) expect(() => store.enqueue(id, text)).toThrow();
  const a = store.enqueue(id, 'a');
  const b = store.enqueue(id, 'b');
  const c = store.enqueue(id, 'c');
  store.update(id, b.id, 'edited');
  store.markDispatching(id, a.id, randomUUID());
  expect(() => store.remove(id, a.id)).toThrow();
  expect(() => store.update(id, a.id, 'oops')).toThrow();
  expect(() => store.reorder(id, [b.id, b.id])).toThrow();
  store.reorder(id, [c.id, b.id]);
  store = new QueueStore(directory);
  expect(store.list(id).map(row => row.text)).toEqual(['a', 'c', 'edited']);
  expect(store.list(id)[0]?.status).toBe('queued');
  const opId = randomUUID();
  store.markDispatching(id, a.id, opId);
  write('receipts/' + opId + '.json', { opId, status: 'accepted' });
  store = new QueueStore(directory);
  store.remove(id, c.id);
  expect(store.list(id).map(row => row.id)).toEqual([b.id]);
  for (let i = 1; i < 20; i++) store.enqueue(id, 'ok');
  expect(() => store.enqueue(id, 'overflow')).toThrow();
});

it('counts cron waits beyond page one and dispatches in order across changed and completed turns', async t => {
  const { directory, write, id } = fixture(t);
  let now = Date.now();
  const event = (kind: string, fields = {}, conversationId: string = id) => {
    const row = { id: randomUUID(), conversationId, at: new Date(now).toISOString(), kind, ...fields };
    appendFileSync(path.join(directory, 'events.jsonl'), JSON.stringify(row) + '\n');
    return row.id;
  };
  write('config.json', { project: { id: randomUUID(), workspace: directory, name: 'queue', transcriptRoot: directory } });
  const app = express();
  app.use(express.json(), antigravityRouter({ configPath: path.join(directory, 'config.json'),
    polling: false, clock: () => now, publish() {} }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => { server.close(); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  const api = async (url: string, body?: object, method = body ? 'POST' : 'GET') => {
    write('heartbeat.json', { at: new Date(now).toISOString(), idleTransport: 'native' });
    const response = await fetch('http://127.0.0.1:' + address.port + url, { method, headers: { 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }) });
    const data = await response.json();
    expect(response.ok, JSON.stringify(data)).toBe(true);
    return data;
  };
  event('started');
  event('tool', { tool: 'schedule', waitCron: true });
  event('stopped', { fullyIdle: false });
  const queue = '/conversations/' + id + '/queue';
  await api(queue, { text: 'first' });
  const second = await api(queue, { text: 'second' });
  const extra = await api(queue, { text: 'draft' });
  const target = queue + '/' + extra.item.id;
  expect((await api(target, { text: 'edited' }, 'PATCH')).item.text).toBe('edited');
  const ids = [extra.item.id, second.items[0].id, second.item.id];
  expect((await api(queue + '/reorder', { ids })).items[0].id).toBe(extra.item.id);
  expect((await api(target, undefined, 'DELETE')).items).toEqual(second.items);
  now += 24 * 3600_000;
  for (let i = 0; i < 31; i++) event('stopped', { fullyIdle: true }, randomUUID());
  expect((await api('/status')).runningCount).toBe(1);
  expect((await api('/conversations')).data.at(-1)).toMatchObject({ id, canQueue: true, runtime: { waitingKind: 'timer' } });
  function snapshot() { return JSON.parse(readFileSync(path.join(directory, 'mobile-queue.json'), 'utf8'))[id] ?? []; }
  for (const [text, status] of [['first', 'state_changed'], ['first', 'applied'], ['second', 'accepted']] as const) {
    event('started');
    const revision = event('stopped', { fullyIdle: true });
    await api('/status');
    const { opId } = snapshot()[0];
    const request = JSON.parse(readFileSync(path.join(directory, 'requests', opId + '.json'), 'utf8'));
    expect(request).toMatchObject({ mode: 'idle', revision, text });
    write('receipts/' + opId + '.json', { opId, status });
    await api('/status');
    if (status !== 'accepted') expect(snapshot()[0].status).toBe('queued');
    if (status === 'applied') {
      await api('/status');
      expect(snapshot()[0].status).toBe('queued');
    }
  }
  expect(snapshot()).toEqual([]);
});
