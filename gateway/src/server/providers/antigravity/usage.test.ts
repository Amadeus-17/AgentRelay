import { appendFile, link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, type TestContext } from 'vitest';
import { readAntigravityUsage } from './usage.js';

const conversationId = '20000000-0000-4000-8000-000000000001';
const otherId = '20000000-0000-4000-8000-000000000002';
const timestamp = '2026-12-02T07:15:00.000Z';
const noSample = { model: null, observedAt: null, lastInvocation: null, contextUsage: null, quota: null };

function native(step_index: number, fields: Record<string, unknown> = {}) {
  return JSON.stringify({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
    model: 'claude-sonnet-5-5-low', input_tokens: 39, cache_read_tokens: 11, output_tokens: 4,
    created_at: timestamp, content: 'SYNTHETIC_PRIVATE_RESPONSE', ...fields }) + '\n';
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'deskduo-ag-usage-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const logs = path.join(root, conversationId, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  return { root, transcript: path.join(logs, 'transcript.jsonl') };
}

it('projects only the latest completed native model invocation and its raw token counters', async t => {
  const { root, transcript } = await fixture(t);
  await writeFile(transcript,
    native(1, { model: 'gemini-test-medium', input_tokens: 80 }) +
    native(2, { model: 'claude-sonnet-5-5-low', context_window_tokens: 32000, remaining_quota: 91 }) +
    native(3, { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', model: 'private-system-id' }) +
    native(4, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'RUNNING', model: 'unconfirmed-model' }) +
    native(5, { type: 'GENERIC', source: 'TOOL', model: 'unrelated-tool' }) +
    '{"step_index":6');
  const usage = await readAntigravityUsage(root, conversationId);
  expect(usage).toEqual({
    model: 'claude-sonnet-5-5-low', observedAt: timestamp,
    lastInvocation: { inputTokens: 39, cacheReadTokens: 11, outputTokens: 4 },
    contextUsage: null, quota: null,
  });
  expect(JSON.stringify(usage)).not.toMatch(/PRIVATE|content|context_window_tokens|remaining_quota/);
});

it('keeps unknown counters null, preserves zero, and does not fill from an older invocation', async t => {
  const { root, transcript } = await fixture(t);
  await writeFile(transcript,
    native(1) +
    native(2, { model: 'unrecognized\nPRIVATE', input_tokens: -1, cache_read_tokens: 0, output_tokens: 3.25 }));
  expect(await readAntigravityUsage(root, conversationId)).toEqual({
    model: null, observedAt: timestamp,
    lastInvocation: { inputTokens: null, cacheReadTokens: 0, outputTokens: null },
    contextUsage: null, quota: null,
  });
  await appendFile(transcript, native(3, {
    model: 'gemini-vendor/model-1.0', input_tokens: null, cache_read_tokens: '15', output_tokens: 2 ** 55,
  }));
  expect(await readAntigravityUsage(root, conversationId)).toEqual({
    ...noSample, observedAt: timestamp, model: 'gemini-vendor/model-1.0',
  });
});

it('returns null metrics for a missing or empty transcript and checks exact conversation IDs', async t => {
  const { root, transcript } = await fixture(t);
  expect(await readAntigravityUsage(root, conversationId)).toEqual(noSample);
  await writeFile(transcript, '');
  expect(await readAntigravityUsage(root, conversationId)).toEqual(noSample);
  expect(await readAntigravityUsage(root, otherId)).toEqual(noSample);
  await expect(readAntigravityUsage(root, '../../other-project')).rejects.toMatchObject({
    code: 'invalid_conversation',
  });
});

it('bounds the transcript tail and ignores oversized native rows without parsing their contents', async t => {
  const { root, transcript } = await fixture(t);
  const oversized = native(2, { model: 'oversized', content: 'x'.repeat(2 * 1024 * 1024) });
  await writeFile(transcript, native(1) + oversized);
  expect(await readAntigravityUsage(root, conversationId)).toEqual(noSample);
  await appendFile(transcript, native(3, { input_tokens: 43 }));
  expect(await readAntigravityUsage(root, conversationId)).toMatchObject({
    model: 'claude-sonnet-5-5-low', lastInvocation: { inputTokens: 43 },
  });
});

it('refuses hard-linked transcripts before exposing metrics', async t => {
  const { root, transcript } = await fixture(t);
  const outside = path.join(root, 'outside-transcript.jsonl');
  await writeFile(outside, native(1));
  await link(outside, transcript);
  await expect(readAntigravityUsage(root, conversationId)).rejects.toMatchObject({
    code: 'history_unavailable',
  });
});
