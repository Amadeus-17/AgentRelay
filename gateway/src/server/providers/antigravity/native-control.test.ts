import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { createNativeControls } from './native-control.js';

const dispatch = Date.parse('2026-12-10T12:00:00.500Z');
const at = (offset: number) => new Date(dispatch + offset).toISOString();
const user = (step_index: number, offset: number, content = 'send me') => ({
  step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: at(offset), content,
});
const response = (step_index: number, model: string) => ({
  step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: at(90_000), model,
});

// Read an accepted operation for the first time after reopening, without a cached result.
async function checkReceipt(t: TestContext, rows: object[], invocation?: object) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'deskduo-ag-control-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const conversationId = randomUUID();
  const opId = randomUUID();
  const config = { directory, scope: 'global' as const, titles: {}, transcriptRoot: path.join(directory, 'transcripts') };
  const conversation = { id: conversationId, status: 'running' as const, revision: null, canSteer: false,
    updatedAt: at(0), lastEvent: 'started' };
  const logs = path.join(config.transcriptRoot, conversationId, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  await mkdir(path.join(directory, 'requests'));
  await mkdir(path.join(directory, 'receipts'));
  await writeFile(path.join(directory, 'requests', opId + '.json'), JSON.stringify({
    opId, conversationId, revision: opId, beforeStep: 8, mode: 'native_model_send', createdAt: at(-1000), expiresAt: at(44_000),
    intent: { opId, action: 'send_model', revision: conversationId, model: 'selected', text: ' send me ' },
  }));
  await writeFile(path.join(directory, 'receipts', opId + '.json'), JSON.stringify({
    opId, status: 'accepted', dispatchedAt: at(0),
  }));
  await writeFile(path.join(logs, 'transcript_full.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  if (invocation) await writeFile(path.join(logs, 'transcript.jsonl'), JSON.stringify(invocation) + '\n');
  return (await createNativeControls(() => dispatch + 95_000).operation({ config, conversation }, opId)).status;
}

test('confirms the new full-transcript user step at the skew boundary without a planner response', async t => {
  expect(await checkReceipt(t, [user(9, -2500)])).toBe('applied');
});

test('later user inputs and a slow invocation do not obscure the original send', async t => {
  expect(await checkReceipt(t, [
    user(9, 500), user(10, 5000, 'next'), user(11, 70_000, 'later'),
  ], response(12, 'selected'))).toBe('applied');
});

test('ignores preexisting steps, unrelated text and matching rows outside the dispatch window', async t => {
  expect(await checkReceipt(t, [
    user(8, 0), user(9, -2501), user(10, 1000, 'different'), user(11, 60_001),
  ], response(12, 'selected'))).toBe('accepted');
});

test('rejects a known wrong model on an invocation after the matched input', async t => {
  expect(await checkReceipt(t, [user(9, 500)], response(10, 'different'))).toBe('accepted');
});
