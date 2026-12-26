import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runSmoke } from './antigravity-sidecar-smoke.mjs';

const job = {
  conversationId: '00000000-0000-4000-8000-000000000000',
  operationId: 'synthetic-op-1',
  prompt: 'Reply with DESKDUO_QA_ACK only',
};
const fakeExecutable = () => ({ executable: 'fake-agentapi' });
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'deskduo-ag-qa-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(path.join(dir, 'job.json'), '\uFEFF' + JSON.stringify(job));
  return ['send', dir, job.conversationId, job.operationId];
}

test('a fixed QA job is sent as individual arguments at most once', t => {
  const argv = fixture(t);
  const calls = [];
  function call(_exe, args) {
    calls.push(args);
    return 'ok';
  }
  assert.equal(runSmoke(argv, fakeExecutable, call), 'cli_accepted');
  assert.equal(runSmoke(argv, fakeExecutable, call), 'already_attempted');
  assert.deepEqual(calls.filter(args => args[0] === 'send-message'),
    [['send-message', job.conversationId, job.prompt]]);
  assert.deepEqual(calls[0], ['--help']);
});

test('target and operation must match the separately provided IDs exactly', t => {
  const argv = fixture(t);
  const noProbe = () => assert.fail('mismatched jobs must not reach agentapi');
  assert.equal(runSmoke([...argv.slice(0, 2), 'other', argv[3]], noProbe), 'target_or_operation_mismatch');
  assert.equal(runSmoke([...argv.slice(0, 3), 'other'], noProbe), 'target_or_operation_mismatch');
  assert.equal(runSmoke(['send', tmpdir(), argv[2], argv[3]], noProbe), 'invalid_qa_job');
});

test('a missing CLI permits retry, an uncertain send does not', t => {
  const argv = fixture(t);
  assert.equal(runSmoke(argv, () => ({ status: 'agentapi_missing' })), 'agentapi_missing');
  function timeoutOnSend(_exe, [action]) {
    return action === '--help' ? 'help_nonzero' : 'agentapi_timeout';
  }
  assert.equal(runSmoke(argv, fakeExecutable, timeoutOnSend), 'agentapi_timeout');
  assert.equal(runSmoke(argv, fakeExecutable, timeoutOnSend), 'already_attempted');
});

test('a withdrawn host permit stops dispatch after preflight', t => {
  const argv = fixture(t);
  const calls = [];
  const call = (_exe, args) => { calls.push(args); return 'ok'; };
  assert.equal(runSmoke(argv, fakeExecutable, call, () => false), 'expired');
  assert.deepEqual(calls, [['--help']]);
  assert.equal(existsSync(path.join(argv[1], 'send.attempted')), false);
});

function runWithPath(searchPath, args = ['help']) {
  const script = fileURLToPath(new URL('./antigravity-sidecar-smoke.mjs', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  return spawnSync(process.execPath, [script, ...args], { env: { ...env, PATH: searchPath }, encoding: 'utf8' });
}

test('the CLI entry point emits only status when no agentapi is on PATH', () => {
  const result = runWithPath('');
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { status: 'agentapi_missing' });
});

test('Windows wrapper receives fixed arguments and reports only status, even when help exits nonzero',
  { skip: process.platform !== 'win32' }, t => {
    const argv = fixture(t);
    const dir = argv[1];
    writeFileSync(path.join(dir, 'agentapi.cmd'), [
      '@echo off', 'echo output-must-stay-private', 'echo error-must-stay-private 1>&2',
      'if "%~1"=="--help" (echo Usage: send-message & exit /b 3)',
      'if "%~1"=="new-conversation" goto new',
      'if NOT "%~1"=="send-message" exit /b 4',
      'if NOT "%~2"=="' + job.conversationId + '" exit /b 5',
      'if NOT "%~3"=="' + job.prompt + '" exit /b 6',
      'if NOT "%~4"=="" exit /b 7', 'exit /b 0',
      ':new', 'if NOT "%~2"=="Reply with DESKDUO_QA_READY only" exit /b 8', 'exit /b 0',
    ].join('\r\n'));
    const help = runWithPath(dir);
    assert.equal(help.status, 1);
    assert.equal(help.stderr, '');
    assert.deepEqual(JSON.parse(help.stdout), { status: 'help_usage_nonzero' });
    const send = runWithPath(dir, argv);
    assert.equal(send.status, 0);
    assert.equal(send.stderr, '');
    assert.deepEqual(JSON.parse(send.stdout), { status: 'cli_accepted' });
    writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
      projectId: job.conversationId, operationId: job.operationId, prompt: 'Reply with DESKDUO_QA_READY only',
    }));
    const create = runWithPath(dir, ['new', dir, job.conversationId, job.operationId]);
    assert.equal(create.status, 0);
    assert.equal(create.stderr, '');
    assert.deepEqual(JSON.parse(create.stdout), { status: 'cli_accepted' });
  });

test('free text and malformed IDs never reach the wrapper', t => {
  const argv = fixture(t);
  const dir = argv[1];
  const noProbe = () => assert.fail('invalid tests must not start a process');
  for (const suffix of [' & whoami', '\r\n', '%PATH%', '!', '"', '^', '|', '<', '>', '(', ')']) {
    writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ ...job, prompt: job.prompt + suffix }));
    assert.equal(runSmoke(argv, noProbe), 'invalid_qa_job');
    const id = job.conversationId + suffix;
    writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ ...job, conversationId: id }));
    assert.equal(runSmoke(['send', dir, id, job.operationId], noProbe), 'target_or_operation_mismatch');
  }
  assert.equal(existsSync(path.join(dir, 'send.attempted')), false);
});

test('the steering and README operations use distinct one-shot jobs for the same conversation', t => {
  for (const [operationId, prompt] of [
    ['start', 'Wait 45 seconds using a local sleep tool then reply with only the Chinese word for apple'],
    ['change', 'Change the fruit to orange and reply with only the two Chinese characters for orange'],
    ['read', 'Use a file reading tool to read the README file in this test project then reply only with the Chinese word for apple'],
  ]) {
    const [, dir] = fixture(t);
    writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ ...job, operationId, prompt }));
    const argv = ['send', dir, job.conversationId, operationId];
    const sent = [];
    const call = (_exe, args) => {
      if (args[0] === 'send-message') sent.push(args);
      return 'ok';
    };
    assert.equal(runSmoke(argv, fakeExecutable, call), 'cli_accepted');
    assert.equal(runSmoke(argv, fakeExecutable, call), 'already_attempted');
    assert.deepEqual(sent, [['send-message', job.conversationId, prompt]]);
  }
});
