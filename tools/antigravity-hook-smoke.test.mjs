import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('the guide is claimed once in the original invocation chain and expires at Stop', t => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'DeskDuo AG guide test '));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const source = fileURLToPath(new URL('./antigravity-hook-smoke.mjs', import.meta.url));
  const installed = path.join(workspace, '.agents', path.basename(source));
  const target = randomUUID();
  const other = randomUUID();
  const op = randomUUID();
  const nextOp = randomUUID();

  const start = spawnSync(process.execPath, [source, 'init', workspace], { encoding: 'utf8' });
  assert.equal(start.status, 0, start.stderr);
  const { log } = JSON.parse(start.stdout);
  const run = (args, input) => spawnSync(process.execPath, [installed, ...args], { encoding: 'utf8', input });
  const baseline = () => String(readFileSync(log, 'utf8').split('\n')
    .filter(Boolean).map(JSON.parse).filter(event => event.conversationId === target).length);

  function dispatch(event, fields, conversationId = target) {
    const result = run(['handle', event], JSON.stringify({ conversationId, workspacePaths: [workspace],
      hookEventName: event, ...fields }));
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }

  dispatch('Stop', { fullyIdle: true });
  assert.equal(run(['arm', target, op, baseline(), '60']).status, 0);
  dispatch('PreInvocation', { invocationNum: 0 });
  dispatch('PreToolUse', {}, other);
  assert.notEqual(run(['submit', target, op]).status, 0);
  dispatch('PreToolUse', {});
  assert.notEqual(run(['submit', other, op]).status, 0);
  assert.equal(run(['submit', target, op]).status, 0);
  assert.deepEqual(dispatch('PreInvocation', { invocationNum: 1 }, other), {});
  assert.deepEqual(dispatch('PreInvocation', { invocationNum: 1 }), {
    injectSteps: [{ userMessage: 'Change the fruit to orange and reply with only the two Chinese characters for orange' }],
  });
  assert.deepEqual(dispatch('PreInvocation', { invocationNum: 1 }), {});

  dispatch('Stop', { fullyIdle: true });
  assert.equal(run(['arm', target, nextOp, baseline(), '60']).status, 0);
  dispatch('PreInvocation', { invocationNum: 0 });
  dispatch('PreToolUse', {});
  assert.equal(run(['submit', target, nextOp]).status, 0);
  dispatch('Stop', { fullyIdle: false });
  assert.deepEqual(dispatch('PreInvocation', { invocationNum: 0 }), {});
  assert.deepEqual(dispatch('PreInvocation', { invocationNum: 1 }), {});
});

test('registered commands capture only isolated QA metadata and preserve ordinary hook decisions', t => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'DeskDuo AG hook test '));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('./antigravity-hook-smoke.mjs', import.meta.url));
  const init = () => spawnSync(process.execPath, [script, 'init', workspace], { encoding: 'utf8' });
  const first = init();
  assert.equal(first.status, 0, first.stderr);
  const { config, log } = JSON.parse(first.stdout);
  const events = JSON.parse(readFileSync(config, 'utf8'))['deskduo-qa-observer'];
  assert.notEqual(init().status, 0, 'must not overwrite an existing configuration');
  const conversationId = '103a469c-37cb-40be-9a7b-6147413ceb58';
  const transcriptPath = path.join(homedir(), '.gemini', 'antigravity', 'brain', conversationId,
    '.system_generated', 'logs', 'transcript.jsonl');
  const common = { conversationId, transcriptPath, workspacePaths: [workspace], lastUserInput: 'SENSITIVE' };

  function dispatch(event, fields = {}) {
    const [entry] = events[event];
    const command = entry.hooks?.[0]?.command ?? entry.command;
    const run = spawnSync(command, { shell: true, cwd: tmpdir(), encoding: 'utf8',
      input: JSON.stringify({ ...common, hookEventName: event, ...fields }) });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    return JSON.parse(run.stdout);
  }

  assert.deepEqual(dispatch('SessionStart'), {});
  assert.deepEqual(dispatch('PreInvocation', { invocationNum: 0, initialNumSteps: 2 }), {});
  assert.deepEqual(dispatch('PostInvocation', { hookEventName: undefined, invocationNum: 0 }), {});
  assert.deepEqual(dispatch('PreToolUse', { stepIdx: 3, toolCall: { args: { command: 'SENSITIVE' } } }), { decision: 'allow' });
  assert.deepEqual(dispatch('PostToolUse', { stepIdx: 3, error: 'SENSITIVE' }), {});
  assert.deepEqual(dispatch('Stop', { executionNum: 0, fullyIdle: true }), { decision: 'stop' });
  dispatch('PreInvocation', { workspacePaths: [workspace + '-other'] });
  dispatch('PreInvocation', { workspacePaths: [workspace, tmpdir()] });
  dispatch('PreInvocation', { conversationId: 'SENSITIVE' });
  dispatch('PreInvocation', { hookEventName: 'PostInvocation' });
  dispatch('SessionStart', { transcriptPath: transcriptPath.replace(conversationId, 'unrelated-conversation') });
  const content = readFileSync(log, 'utf8');
  const records = content.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(records.length, 7);
  assert.equal(records[0].conversationId, conversationId);
  assert.ok(Number.isFinite(Date.parse(records[0].observedAt)));
  assert.equal(records[0].transcriptPath, transcriptPath);
  assert.equal(records[1].invocationNum, 0);
  assert.equal(records[1].initialNumSteps, 2);
  assert.equal(records[3].stepIdx, 3);
  assert.equal(records[5].fullyIdle, true);
  assert.equal(records[5].executionNum, 0);
  assert.equal(records[6].transcriptPath, undefined);
  assert.doesNotMatch(content, /SENSITIVE|unrelated-conversation/);
});
