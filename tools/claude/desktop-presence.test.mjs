import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyDesktop, inspectDesktop } from './desktop-presence.mjs';

const boot = 'a'.repeat(32);
const guest = 'b'.repeat(32);
const top = 'pid:[17]', nested = 'pid:[29]';
const marker = { pid: 9, procStart: '210', sessionId: '10000000-0000-4000-8000-000000000001',
  entrypoint: 'claude-desktop', pidDomain: 'linux:' + guest + ':' + nested, messagingSocketPath: '/private/sample.sock' };
const app = { pid: 620, namespacePid: 1, parentPid: 1, name: 'claude-desktop', start: '130', namespace: nested };
const child = { pid: 711, namespacePid: 9, parentPid: 620, name: 'claude', start: '210', namespace: nested };
const sample = (...rows) => ({ platform: 'linux', boot, namespace: top, rows });
const state = (item, ...rows) => classifyDesktop(item, sample(...rows)).state;

test('isolated Desktop: different outer PID and boot do not erase live namespace + start evidence', () => {
  const unrelated = { ...child, pid: 9, namespace: top, name: 'bash' };
  assert.deepEqual(classifyDesktop(marker, sample(unrelated, app, child)), {
    state: 'desktopObserved', nested: true, bootMismatch: true, pid: 711, samePid: false,
  });
});
test('ordinary desktop and intermediate launcher are recognized', () => {
  const host = { ...marker, pid: 711, pidDomain: 'linux:' + boot + ':' + top };
  const wrapper = { pid: 688, namespace: top, parentPid: 620, start: '157', name: 'launcher' };
  assert.equal(state(host, { ...app, namespace: top }, wrapper,
    { ...child, parentPid: 688, namespace: top, namespacePid: 711 }), 'desktopObserved');
  assert.equal(state({ ...host, pidDomain: 'linux:' + guest + ':' + top },
    { ...app, namespace: top }, { ...child, namespace: top }), 'unverified');
});
test('vanished process, recycled PID, and another namespace never match', () => {
  for (const row of [undefined, { ...child, start: '211' }, { ...child, namespace: 'pid:[41]' }]) {
    assert.equal(state(marker, app, ...(row ? [row] : [])), 'noMatch');
  }
});
test('duplicate, opaque or incomplete process identity is not a target', () => {
  assert.equal(state(marker, app, child, { ...child, pid: 744 }), 'ambiguous');
  for (const row of [{ ...child, start: undefined }, { ...child, namespace: '' }, { ...child, name: 'unrelated' }]) {
    assert.equal(state(marker, app, row), 'unverified');
  }
  for (const part of [{ pidDomain: '?' }, { sessionId: 'invalid' }, { procStart: '' }, { entrypoint: 'cli' }]) {
    assert.equal(state({ ...marker, ...part }, app, child), 'unverified');
  }
});
test('a CLI without a coherent Desktop parent chain is never counted as Desktop', () => {
  assert.equal(state(marker, child), 'unverified');
  for (const parent of [{ ...app, start: '300' }, { ...app, namespace: top },
    { ...app, name: 'wrapper', parentPid: child.pid }]) assert.equal(state(marker, parent, child), 'unverified');
});

const linux = (name, fn) => test(name, { skip: process.platform !== 'linux' }, fn);
async function fixture(t, ...items) {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'agentrelay-readonly-test-'));
  const dir = path.join(home, 'sessions');
  await fs.mkdir(dir, { mode: 0o700 });
  const file = n => path.join(dir, String(n) + '.json');
  for (const [i, value] of items.entries()) {
    await fs.writeFile(file(i), JSON.stringify(value));
    await fs.chmod(file(i), 0o664);
  }
  t.after(async () => {
    for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir, name));
    await fs.rmdir(dir);
    await fs.rmdir(home);
  });
  const options = { home, uid: process.getuid(), readProcesses: async () => sample(app, child),
    previousCheck: async () => {} };
  return { dir, file, options };
}

linux('read-only diagnostic reports a guard disagreement without exposing IDs, socket paths or file contents', async t => {
  const { dir, file, options } = await fixture(t, { ...marker, ignored: 'private-test' });
  const before = await fs.readFile(file(0));
  const names = await fs.readdir(dir);
  const result = await inspectDesktop(options);
  assert.equal(result.desktopObserved, 1);
  assert.equal(result.inboxFiles, 0);
  assert.equal(result.guardAllowed, 1);
  assert.equal(result.verdict, 'guard-disagreement');
  assert.deepEqual(await fs.readdir(dir), names);
  assert.deepEqual(await fs.readFile(file(0)), before);
  const text = JSON.stringify(result);
  for (const secret of [marker.sessionId, marker.pidDomain, marker.messagingSocketPath, 'private-test', dir]) {
    assert.equal(text.includes(secret), false);
  }
});
linux('a missing file, regular file or symlink is never counted as an inbox', async t => {
  const { dir, file, options } = await fixture(t, marker);
  const link = path.join(dir, 'pointer');
  await fs.symlink(file(0), link);
  for (const name of [link, file(0), path.join(dir,'missing')]) {
    await fs.writeFile(file(0), JSON.stringify({ ...marker, messagingSocketPath: name }));
    const result = await inspectDesktop(options);
    assert.equal(result.inboxFiles, 0);
  }
});
linux('ambiguous bindings and duplicate session registrations never reach the previous checker', async t => {
  const { options } = await fixture(t, marker, { ...marker, pid: 10, procStart: '211', messagingSocketPath: '/private/two.sock' });
  let calls = 0;
  const result = await inspectDesktop({ ...options,
    readProcesses: async () => sample(app, child, { ...child, pid: 712, namespacePid: 10, start: '211' }),
    previousCheck: async () => { calls++; } });
  assert.equal(calls, 0);
  assert.equal(result.ambiguous, 1);
  assert.equal(result.verdict, 'inconclusive');
});
linux('a restart during the check or a metadata change invalidates the snapshot', async t => {
  const { options } = await fixture(t, marker);
  let n = 0;
  const raced = await inspectDesktop({ ...options, readProcesses: async () => n++ ? sample(app) : sample(app, child) });
  assert.equal(raced.changed, 1);
  assert.equal(raced.desktopObserved, 0);
  n = 0;
  const changed = await inspectDesktop({ ...options, readMarkerFile: async () => n++ ? { ...marker, procStart: '300' } : marker });
  assert.equal(changed.changed, 1);
  assert.equal(changed.guardAllowed, 0);
});
linux('bad registry entries, hardlinks, symlinks and foreign owners remain unverified', async t => {
  const { dir, file, options } = await fixture(t, marker);
  await fs.symlink(file(0), file(1));
  await fs.link(file(0), file(2));
  await fs.writeFile(file(3), '{');
  await fs.writeFile(file(4), 'a'.repeat(16385));
  const result = await inspectDesktop(options);
  assert.equal(result.unreadable, 5);
  assert.equal(result.desktopObserved, 0);
  await assert.rejects(inspectDesktop({ ...options, uid: process.getuid() + 1 }));
  await fs.chmod(dir, 0o777);
  await assert.rejects(inspectDesktop(options));
});
linux('distinguishes a known occupied rejection from a failed check and a non-Desktop entry', async t => {
  const { options } = await fixture(t, marker, { ...marker, entrypoint: 'cli' });
  const result = await inspectDesktop({ ...options,
    previousCheck: async () => { throw Object.assign(Error(), { code: 'conversation_open_elsewhere' }); } });
  assert.equal(result.desktopObserved, 1);
  assert.equal(result.guardBlocked, 1);
  assert.equal(result.verdict, 'no-disagreement-observed');
  const failed = await inspectDesktop({ ...options, previousCheck: async () => { throw Error('failed'); } });
  assert.equal(failed.guardUnknown, 1);
  assert.equal(failed.verdict, 'inconclusive');
});

