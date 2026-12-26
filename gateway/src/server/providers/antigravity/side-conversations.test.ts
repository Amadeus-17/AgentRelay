import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { CatalogueEntry } from './catalog.js';
import { createSideIndex, isHiddenSwarmAntigravityTitle } from './side-conversations.js';

it('only hides the Swarm title prefix, independently of notification mute rules', () => {
  expect(isHiddenSwarmAntigravityTitle('Swarm demo (Verifier gemini-carbon)')).toBe(true);
  expect(isHiddenSwarmAntigravityTitle('sWaRm\tdemo (gemini-neon)')).toBe(true);
  for (const title of [undefined, '', 'Swarm', 'Swarming', 'My Swarm demo', '主控（蜂群）', '[Claude] review']) {
    expect(isHiddenSwarmAntigravityTitle(title)).toBe(false);
  }
});

it('uses the first 30 physical lines of untitled transcripts and rechecks changed content and titles', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ag-swarm-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const catalogue = new Map<string, CatalogueEntry>();
  const read = createSideIndex();
  const message = { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '<SYSTEM_MESSAGE>\n[Message] sender=agent_01' };
  const dispatch = JSON.stringify(message);
  const explicit = JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' });
  const file = (id: string) => path.join(root, id, '.system_generated', 'logs', 'transcript.jsonl');
  async function add(lines: string[], title = '') {
    const id = randomUUID();
    catalogue.set(id, { id, title, updatedAt: new Date().toISOString(), hasHistory: true, project: { id: 'demo', name: 'Demo' } });
    await mkdir(path.dirname(file(id)), { recursive: true });
    await writeFile(file(id), lines.join('\n'));
    return id;
  }
  const short = await add(['\uFEFF' + dispatch, JSON.stringify({ type: 'USER_INPUT', source: 'SYSTEM_SDK' })]);
  const boundary = await add([...Array(29).fill('{}'), dispatch, explicit]);
  const verifier = await add([explicit], 'Swarm demo (Verifier gemini-carbon)');
  await add([dispatch, ...Array(28).fill('{}'), explicit]);
  await add([explicit, dispatch]);
  await add([...Array(29).fill('{}'), 'incomplete', dispatch]);
  await add([JSON.stringify({ ...message, source: 'MODEL' })]);
  await add([JSON.stringify({ ...message, type: 'GENERIC' })]);
  await add([dispatch.replace('agent_01', 'system')]);
  await add([dispatch.replace('[Message]', '[Other]')]);
  await add([dispatch], '主控（蜂群）');
  await add([]);
  expect((await read(catalogue, root)).hiddenIds).toEqual(new Set([short, boundary, verifier]));
  await appendFile(file(short), '\n' + explicit);
  catalogue.get(boundary)!.title = '普通会话';
  catalogue.get(verifier)!.title = '';
  expect((await read(catalogue, root)).hiddenIds).toEqual(new Set());
});

it('shares the bounded worker scan between polling and listing until either file stamp changes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ag-head-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  const dir = path.join(root, id, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'transcript.jsonl');
  const catalogue = new Map([[id, { id, updatedAt: new Date().toISOString(), hasHistory: true, project: { id: 'demo', name: 'Demo' } }]]);
  const first = JSON.stringify({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '<SYSTEM_MESSAGE>\n[Message] sender=' + randomUUID() });
  const tail = JSON.stringify({ type: 'GENERIC', content: 'after the head' });
  const read = createSideIndex();
  const stamp = new Date(1700000000000);
  await writeFile(file, first + '\n' + '{}\n'.repeat(29) + tail);
  await utimes(file, stamp, stamp);
  const parse = vi.spyOn(JSON, 'parse');
  try {
    expect(await read.hiddenSwarm(root, id, await stat(file))).toBe(true);
    expect((await read(catalogue, root)).hiddenIds.has(id)).toBe(true);
    expect(parse.mock.calls.filter(([line]) => line === first)).toHaveLength(1);
    expect(parse.mock.calls.some(([line]) => line === tail)).toBe(false);
  } finally { parse.mockRestore(); }
  // Size alone changes, then the timestamp alone changes.
  await writeFile(file, first.replace('sender=', 'reader='));
  await utimes(file, stamp, stamp);
  expect(await read.hiddenSwarm(root, id, await stat(file))).toBe(false);
  await writeFile(file, first);
  const later = new Date(stamp.getTime() + 5000);
  await utimes(file, later, later);
  expect(await read.hiddenSwarm(root, id, await stat(file))).toBe(true);
});

it('ranks offset before overlap and time, retains orphans and rechecks titles and changed files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ag-sides-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const catalogue = new Map<string, CatalogueEntry>();
  const read = createSideIndex();
  async function add(step: number, second: number, title?: string, id: string = randomUUID()) {
    const dir = path.join(root, id, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    const updatedAt = new Date(1700000000000 + second * 1000).toISOString();
    catalogue.set(id, { id, updatedAt, hasHistory: true, project: { id: 'demo', name: 'Demo' }, ...(title ? { title } : {}) });
    await writeFile(path.join(dir, 'transcript.jsonl'), JSON.stringify({
      type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: step, created_at: updatedAt,
      content: '<USER_REQUEST>' + (title || 'alpha beta？下一句') + '</USER_REQUEST>',
    }) + '\n');
    return id;
  }
  await add(7, 9, 'alpha beta');
  await add(6, 9, 'gamma');
  await add(6, 1, 'alpha');
  const parentId = await add(6, 3, 'alpha');
  const saved = await add(8, 10, '[↳ alpha] saved');
  const orphan = await add(100, 11);
  const side = await add(8, 10);
  const index = await read(catalogue, root);
  expect(index.sideByParent.get(parentId)).toEqual([{ id: side, title: 'alpha beta？' }]);
  expect(index.parentBySide.has(saved)).toBe(false);
  expect(index.parentBySide.has(orphan)).toBe(false);
  catalogue.get(side)!.title = '[↳ alpha] promoted';
  expect((await read(catalogue, root)).parentBySide.size).toBe(0);
  await add(10, 12, undefined, orphan);
  expect((await read(catalogue, root)).parentBySide.has(orphan)).toBe(true);
});
