import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { challenge, initialPrompt, verifyReceipt, verifySeed } from './desktop-loopback-protocol.mjs';

const target = { sessionId: 'test', cwd: '/scratch' };
const seed = 'ABCD1234';
const user = { ...target, type: 'user', entrypoint: 'claude-desktop', origin: { kind: 'human' },
  uuid: 'u', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>internal</system-reminder>' },
    { type: 'text', text: initialPrompt(seed) }] } };
const ready = { ...target, type: 'assistant', entrypoint: 'claude-desktop', uuid: 'r', parentUuid: 'u',
  message: { role: 'assistant', content: [{ type: 'text', text: 'READY-' + seed }] } };
const sent = { ...target, messageId: 'outbound', text: challenge('TEST123456') };
const incoming = { ...user, uuid: 'peer', parentUuid: 'r', isMeta: true, origin: { msg_id: 'outbound' } };
const intermediate = { ...target, uuid: 'link', parentUuid: 'peer', type: 'attachment' };
const expected = 'PONG-TEST123456 READY-' + seed;
const answer = { ...ready, uuid: 'a', parentUuid: 'link', message: { role: 'assistant', content: expected } };
// The actual native envelope matcher has its own integration tests in gateway/history.test.ts.
const match = (r, sessionId, known) => r.sessionId === sessionId && known.get(r.origin?.msg_id);
const stage = (...added) => verifyReceipt([user, ready, ...added], ready, sent, expected, match).stage;

test('only accepts the exact human test prompt, desktop project and native response', () => {
  assert.equal(verifySeed([user, ready], target, seed, match), ready);
  for (const extra of [{ sessionId: 'other' }, { cwd: '/project' }, { entrypoint: 'cli' }, { isMeta: true },
    { message: { role: 'user', content: 'work' } }]) {
    assert.throws(() => verifySeed([{ ...user, ...extra }, ready], target, seed, match));
  }
  assert.throws(() => verifySeed([user, ready, user], target, seed, match));
  assert.throws(() => verifySeed([user, ready], target, 'wrong', match));
  assert.throws(() => challenge('send anything'));
  assert.ok(!sent.text.includes(seed));
});
test('distinguishes a write from a native receipt and an actual answer across attachment rows', () => {
  assert.equal(stage(), 'unconfirmed');
  assert.equal(stage(incoming), 'received');
  assert.equal(stage(incoming, intermediate, answer), 'replied');
  assert.equal(stage(incoming, incoming, intermediate, answer), 'unconfirmed');
  assert.equal(stage({ ...incoming, origin: { msg_id: 'another' } }, intermediate, answer), 'unconfirmed');
});
test('does not attribute a different session, fork, nested agent, or wrong answer to this operation', () => {
  for (const extra of [{ sessionId: 'other' }, { cwd: '/elsewhere' }, { parentUuid: 'r' }, { isMeta: true }, { isSidechain: true },
    { message: { role: 'assistant', content: 'PONG-TEST123456 READY-WRONG' } }]) {
    assert.equal(stage(incoming, intermediate, { ...answer, ...extra }), 'received');
  }
  for (const extra of [{ sessionId: 'other' }, { type: 'user' }, { isSidechain: true }]) {
    assert.equal(stage(incoming, { ...intermediate, ...extra }, answer), 'received');
  }
  assert.equal(stage(answer, incoming, intermediate), 'received');
});

test('Linux compares the live local peer PID and user before any payload', { skip: process.platform !== 'linux' }, () => {
  const helper = fileURLToPath(new URL('./desktop-loopback-peer.py', import.meta.url));
  const check = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', `
import os, socket, runpy, sys
verify = runpy.run_path(sys.argv[1])['verify_peer']
a,b = socket.socketpair()
with a, b:
    verify(a, os.getpid(), os.getuid())
    for pid,uid in [(os.getpid()+1,os.getuid()), (os.getpid(),os.getuid()+1)]:
        try:
            verify(a, pid, uid)
        except ValueError:
            continue
        raise RuntimeError("mismatched peer accepted")
    a.shutdown(socket.SHUT_WR)
    if b.recv(1):
        raise RuntimeError("unexpected data")
`, helper]);
  assert.equal(check.status, 0);
});
