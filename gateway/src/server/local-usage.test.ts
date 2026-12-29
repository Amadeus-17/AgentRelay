import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { LocalUsageScanner } from './local-usage-worker.js';
import { rangeConversations, summarizeUsage } from './local-usage.js';

const at = '2026-12-03T02:55:00.000Z';
const later = '2026-12-03T03:10:00.000Z';
const chat = '6d827920-1111-4222-8333-111111111111';
const native = { input_tokens: 120, cached_input_tokens: 100, output_tokens: 8 };
const line = (type: string, payload: object, timestamp = at) => ({ type, payload, timestamp });
const rows = (...input: object[]) => input.map(row => JSON.stringify(row) + '\n').join('');
const sum = (buckets: ReturnType<LocalUsageScanner['snapshot']>['buckets']) =>
  summarizeUsage({ ...{ updatedAt: 1, status: 'ready' as const }, buckets }, Date.parse(later));

it('counts modern Codex calls once, carries offsets and context across a restart, and replaces rewritten log totals', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-usage-'));
  try {
    const sessions = path.join(root, 'sessions');
    const cache = path.join(root, 'cache');
    await mkdir(sessions);
    const file = path.join(sessions, 'rollout-test.jsonl');
    const info = line('session_meta', { id: chat, cwd: 'E:\\projects\\test' });
    const start = line('event_msg', { type: 'task_started', turn_id: 'turn-1' });
    const model = line('turn_context', { turn_id: 'turn-1', model: 'test-gpt' });
    const sample = line('token_usage_record', { thread_id: chat, response_id: 'response-1', turn_id: 'turn-1', usage: native,
      thread_token_usage: { input_tokens: 999 } });
    const repeated = line('event_msg', { type: 'token_count', info: { last_token_usage: native, total_token_usage: native } });
    const next = line('token_usage_record', { thread_id: chat, response_id: 'response-2', turn_id: 'turn-1', usage: native }, later);
    const unclosed = JSON.stringify(next);
    await writeFile(file, rows(info, start, model, sample, sample, repeated, repeated) + unclosed);
    const make = () => new LocalUsageScanner(cache, sessions, path.join(root, 'ag'), async () => new Map());
    const first = make();
    await first.scan();
    expect(sum(first.snapshot().buckets).totals).toEqual({ grossInput: 120, cachedInput: 100, newInput: 20, output: 8, calls: 1, turns: 1 });
    const second = make();
    await second.load();
    await appendFile(file, '\n');
    await second.scan();
    expect(sum(second.snapshot().buckets).hours).toHaveLength(2);
    expect(second.snapshot().buckets.every(bucket => bucket.model === 'test-gpt' && bucket.project.name === 'test')).toBe(true);
    expect(sum(second.snapshot().buckets).totals).toMatchObject({ calls: 2, turns: 1, grossInput: 240 });
    await writeFile(file, rows(info, start, model, sample));
    await second.scan();
    expect(sum(second.snapshot().buckets).totals).toMatchObject({ calls: 1, turns: 1, grossInput: 120 });
  } finally { await rm(root, { force: true, recursive: true }); }
});

it('deduplicates repeated legacy samples and treats Antigravity cache reads as part of gross input', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-usage-'));
  try {
    const sessions = path.join(root, 'sessions');
    const ag = path.join(root, 'brain');
    const folder = path.join(ag, chat, '.system_generated', 'logs');
    await mkdir(sessions);
    await mkdir(folder, { recursive: true });
    const legacy = line('event_msg', { type: 'token_count', info: { last_token_usage: native, total_token_usage: native } });
    const unique = line('event_msg', { type: 'token_count', info: { last_token_usage: native, total_token_usage: { input_tokens: 240 } } }, later);
    await writeFile(path.join(sessions, 'rollout-legacy.jsonl'), rows(legacy, { ...legacy, timestamp: later }, unique));
    const agText = rows({ type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: 1, created_at: at, content: '<USER_REQUEST>text' },
      { type: 'USER_INPUT', source: 'SYSTEM_SDK', status: 'DONE', step_index: 2, created_at: at, content: '<USER_REQUEST>steer' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: 3, created_at: later, model: 'test-ag',
        input_tokens: 35, cache_read_tokens: 450, output_tokens: 9 },
      { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', step_index: 4, created_at: later,
        content: `Banner\n<SYSTEM_MESSAGE>\n[Message] timestamp=${later} sender=system priority=MESSAGE_PRIORITY_HIGH content=next prompt\n</SYSTEM_MESSAGE>` });
    for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) await writeFile(path.join(folder, name), agText);
    const scanner = new LocalUsageScanner(path.join(root, 'cache'), sessions, ag,
      async () => new Map([[chat, { id: 'p-ag', name: 'Antigravity project' }]]));
    expect(await scanner.scan()).toBe(true);
    expect(sum(scanner.snapshot().buckets).tools).toEqual({
      codex: { grossInput: 240, cachedInput: 200, newInput: 40, output: 16, calls: 2, turns: 0 },
      antigravity: { grossInput: 485, cachedInput: 450, newInput: 35, output: 9, calls: 1, turns: 2 },
    });
    expect(scanner.snapshot().buckets.filter(bucket => bucket.tool === 'antigravity').every(bucket =>
      bucket.project.name === 'Antigravity project' && (bucket.model === 'test-ag' || bucket.calls === 0))).toBe(true);
  } finally { await rm(root, { force: true, recursive: true }); }
});

it('aggregates per-conversation token usage with Codex titles and supports daily range filtering', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-usage-conv-'));
  try {
    const codexHome = path.join(root, 'codex');
    const sessions = path.join(codexHome, 'sessions');
    const ag = path.join(root, 'brain');
    const agChat = '7a827920-1111-4222-8333-111111111112';
    const folder = path.join(ag, agChat, '.system_generated', 'logs');
    await mkdir(sessions, { recursive: true });
    await mkdir(folder, { recursive: true });
    const nowIso = new Date().toISOString();
    const hourFloor = Math.floor(Date.parse(nowIso) / 3_600_000) * 3_600_000;
    await writeFile(path.join(codexHome, 'session_index.jsonl'),
      JSON.stringify({ id: chat, thread_name: 'Codex Heavy Thread' }) + '\n');
    await writeFile(path.join(sessions, `rollout-${chat}.jsonl`), rows(
      line('session_meta', { id: chat, cwd: 'D:\\work\\alpha' }, nowIso),
      line('event_msg', { type: 'task_started', turn_id: 'turn-1' }, nowIso),
      line('token_usage_record', {
        thread_id: chat, response_id: 'resp-1', turn_id: 'turn-1',
        usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 200 }
      }, nowIso),
    ));
    await writeFile(path.join(folder, 'transcript.jsonl'), rows(
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: 1, created_at: nowIso, content: '<USER_REQUEST>hi' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: 2, created_at: nowIso, model: 'gemini',
        input_tokens: 300, cache_read_tokens: 200, output_tokens: 50 },
    ));
    const scanner = new LocalUsageScanner(path.join(root, 'cache'), sessions, ag,
      async () => new Map([[agChat, { id: 'p-ag', name: 'AG Project' }]]));
    await scanner.scan();
    const snap = scanner.snapshot();
    expect(snap.conversations).toHaveLength(2);
    expect(snap.conversations[0]).toMatchObject({
      conversationId: chat, tool: 'codex', title: 'Codex Heavy Thread',
      grossInput: 1000, cachedInput: 600, output: 200, turns: 1,
    });
    expect(snap.conversations[1]).toMatchObject({
      conversationId: agChat, tool: 'antigravity',
      grossInput: 500, cachedInput: 200, output: 50, turns: 1,
    });
    const summary = summarizeUsage({ ...snap, status: 'ready' });
    expect(summary.conversations?.map(c => c.tool)).toEqual(['codex', 'antigravity']);
    const daily = rangeConversations(snap.conversationHours, hourFloor, hourFloor + 3_600_000);
    expect(daily.map(c => c.conversationId)).toEqual([chat, agChat]);
    expect(rangeConversations(snap.conversationHours, hourFloor + 7_200_000, hourFloor + 10_800_000)).toEqual([]);
  } finally { await rm(root, { force: true, recursive: true }); }
});
