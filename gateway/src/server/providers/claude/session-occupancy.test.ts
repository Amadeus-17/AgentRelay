import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { assertClaudeSessionAvailable, conversationOpenElsewhere } from './session-occupancy.js';
import { type SessionProcess, type SessionProcesses, windowsSessionArgv } from './session-processes.js';

const id = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const boot = 'deadbeef'.repeat(4);
const namespace = 'pid:[444]';
const otherNamespace = 'pid:[445]';
const marker = (pid: number, extra: object = {}) => ({ pid, sessionId: id, entrypoint: 'claude-desktop', status: 'idle', ...extra });
const targetProcess = (extra: Partial<SessionProcess> = {}): SessionProcess => ({
  pid: 4321, parentPid: 1, start: '431', name: 'Claude', namespacePid: 4321, namespace, ...extra,
});
const linux = (rows: SessionProcess[]): SessionProcesses => ({ platform: 'linux', boot, namespace, rows });
const blocked = { status: 409, code: conversationOpenElsewhere };

async function fixture(rec?: object | string) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrelay-native-session-'));
  const directory = path.join(home, 'sessions');
  const file = path.join(directory, 'desktop.json');
  if (rec !== undefined) {
    await fs.mkdir(directory);
    await fs.writeFile(file, typeof rec === 'string' ? rec : JSON.stringify(rec));
  }
  onTestFinished(() => fs.rm(home, { recursive: true, force: true }));
  const check = (snapshot: SessionProcesses, owner?: number) =>
    assertClaudeSessionAvailable(home, id, true, owner, async () => snapshot);
  return { home, file, check };
}

it('detects an idle desktop writer in the active Linux process domain without editing its record', async () => {
  const active = marker(4321, { procStart: '431', pidDomain: `linux:${boot}:${namespace}` });
  const f = await fixture(active);
  await expect(f.check(linux([targetProcess()]))).rejects.toMatchObject({ ...blocked, message: expect.stringContaining('草稿已保留') });
  expect(JSON.parse(await fs.readFile(f.file, 'utf8'))).toEqual(active);
});

it('clears an expired Linux record when the PID is gone, was reused, or belongs to an earlier boot', async () => {
  const active = marker(4321, { procStart: '431', pidDomain: `linux:${boot}:${namespace}` });
  const f = await fixture(active);
  await expect(f.check(linux([]))).resolves.toBeUndefined();
  await expect(f.check(linux([targetProcess({ start: '432' })]))).resolves.toBeUndefined();
  await expect(f.check({ ...linux([targetProcess()]), boot: 'badc0ffe'.repeat(4) })).resolves.toBeUndefined();
});

it('checks a sandboxed Desktop writer even when the sandbox has its own boot ID', async () => {
  const f = await fixture(marker(4, { procStart: '431', pidDomain: `linux:${'badc0ffe'.repeat(4)}:${otherNamespace}` }));
  const desktop = targetProcess({ namespacePid: 4, namespace: otherNamespace });
  const unrelated = targetProcess({ pid: 4, namespacePid: 4, name: 'init' });
  await expect(f.check(linux([unrelated, desktop]))).rejects.toMatchObject({ ...blocked, message: expect.stringContaining('正在电脑上') });
  await expect(f.check(linux([unrelated]))).resolves.toBeUndefined();
  await expect(f.check(linux([{ ...desktop, start: '432' }]))).resolves.toBeUndefined();
  await expect(f.check(linux([{ ...desktop, namespace: 'pid:[446]' }]))).resolves.toBeUndefined();
  await expect(f.check(linux([{ ...desktop, namespace: '' }]))).rejects.toMatchObject({ ...blocked, message: expect.stringContaining('无法确认') });
  const launcher = { pid: 4320, parentPid: process.pid, start: '411', name: 'bwrap' };
  await expect(f.check(linux([launcher, { ...desktop, parentPid: launcher.pid }]), launcher.pid)).resolves.toBeUndefined();
});

it('compares Windows process creation identities and blocks unverified live matching PIDs', async () => {
  const start = '134100000000000001';
  const f = await fixture(marker(4321, { procStart: start }));
  const win = (rows: SessionProcess[]): SessionProcesses => ({ platform: 'win32', rows });
  const row = { pid: 4321, parentPid: 1, name: 'Claude.exe' };
  await expect(f.check(win([{ ...row, start }]))).rejects.toMatchObject(blocked);
  await expect(f.check(win([{ ...row, start: '134100000000000009' }]))).resolves.toBeUndefined();
  await expect(f.check(win([row]))).rejects.toMatchObject(blocked);
});

it('allows a verified child in its own PID namespace, while a matching foreign writer still blocks', async () => {
  const f = await fixture(marker(4, { procStart: '431', pidDomain: `linux:${boot}:${otherNamespace}` }));
  const launcher = { pid: 4320, parentPid: process.pid, start: '411', name: 'bwrap' };
  const own = targetProcess({ parentPid: 4320, namespacePid: 4, namespace: otherNamespace });
  const foreign = targetProcess({ pid: 7999, start: '441', argv: ['claude', `--resume=${id}`] });
  await expect(f.check(linux([launcher, own]), launcher.pid)).resolves.toBeUndefined();
  await expect(f.check(linux([launcher, own, foreign]), launcher.pid)).rejects.toMatchObject(blocked);
  await expect(f.check(linux([{ ...launcher, parentPid: 1 }, own]), launcher.pid)).rejects.toMatchObject(blocked);
  await expect(f.check(linux([{ ...own, namespace: '' }]))).rejects.toMatchObject(blocked);
  await expect(f.check(linux([]))).resolves.toBeUndefined();
});

it('falls back from missing or unknown metadata to exact native resume arguments', async () => {
  const missing = await fixture();
  const corrupt = await fixture('{ unknown native format');
  const exact = targetProcess({ argv: ['claude', '--resume', id.toUpperCase()] });
  await expect(missing.check(linux([exact]))).rejects.toMatchObject(blocked);
  await expect(corrupt.check(linux([exact]))).rejects.toMatchObject(blocked);
  await expect(corrupt.check(linux([targetProcess({ argv: ['claude', `--resume=${other}`] })]))).resolves.toBeUndefined();
  const command = `"C:\\Program Files\\Claude\\claude.exe" --resume="${id}" --verbose`;
  await expect(missing.check({ platform: 'win32', rows: [targetProcess({ argv: windowsSessionArgv(command) })] }))
    .rejects.toMatchObject(blocked);
  await expect(missing.check({ platform: 'win32', rows: [targetProcess({ name: 'node.exe',
    argv: windowsSessionArgv(`node.exe tool.js "the text --resume ${id}"`) })] })).resolves.toBeUndefined();
});

it('fails closed when neither source can establish whether a session is occupied', async () => {
  const f = await fixture();
  await expect(assertClaudeSessionAvailable(f.home, id, true, undefined, async () => { throw new Error('Denied process scan'); }))
    .rejects.toMatchObject({ ...blocked, message: expect.stringContaining('无法确认') });
  await expect(f.check(linux([targetProcess()]))).rejects.toMatchObject({ ...blocked, message: expect.stringContaining('无法确认') });
  await expect(f.check({ platform: 'win32', rows: [targetProcess({ name: 'node.exe' })] })).rejects.toMatchObject(blocked);
  await expect(f.check(linux([]))).resolves.toBeUndefined();
});
