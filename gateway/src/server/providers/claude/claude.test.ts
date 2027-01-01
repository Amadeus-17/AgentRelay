import * as discovery from './discovery.js';
import * as fs from 'node:fs/promises';
import { RecentNotifications } from '../../recent-notifications.js';
import { readClaudeQuota } from './quota.js';
import * as history from './history.js';
import express from 'express';
import { once } from 'node:events';
import { claudeRouter } from './index.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ClaudeRunner } from './cli-runner.js';
import { discoverClaude, wslRoots, type Session } from './discovery.js';
import { readClaudeHistory } from './history.js';

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, lstat: vi.fn(fs.lstat), readdir: vi.fn(fs.readdir) };
});

const id = randomUUID();
const session = { id, distro: 'Decodo-WSL', wslUser: 'dev', project: { wslPath: '/mnt/d/work' } } as Session;
function mockRunner() {
  const publish = vi.fn();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill: vi.fn(() => child.emit('close', null)), unref: vi.fn() });
  const launch = vi.fn(() => child);
  const runner = new ClaudeRunner(publish, launch as never);
  return { runner, child, launch, publish };
}

it.each([false, true])('uses stdin and the native CLI (create=%s)', async create => {
  const { runner, child, launch, publish } = mockRunner();
  const request = create ? randomUUID() : undefined;
  const input = '消息 $(echo test)';
  const done = runner.start(session, input, request);
  const args = (launch.mock.calls[0] as unknown as [string, string[]])[1];
  expect(args.slice(0, 6)).toEqual(['-d', 'Decodo-WSL', '-u', 'dev', '--cd', '/mnt/d/work']);
  expect(args.join(' ')).not.toContain(input);
  expect(args.join(' ').includes('--resume')).toBe(!create);
  expect(JSON.parse(child.stdin.read().toString())).toEqual({
    type: 'user', message: { role: 'user', content: input },
  });
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ status: 'running' }));
  child.stdout.write(JSON.stringify({ type: 'result', session_id: id, result: '完成' }) + '\n');
  child.emit('close', 0);
  expect(await done).toMatchObject({ conversationId: id, result: '完成', is_error: false });
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'idle', historyChanged: true }));
  expect(runner.state(id)).toMatchObject({ completion: { status: 'completed' } });
});

it('rejects concurrent sends, cancels, and clears failed runs', async () => {
  const { runner, child } = mockRunner();
  const done = runner.start(session, '1');
  expect(() => runner.start(session, '2')).toThrow(expect.objectContaining({ status: 409 }));
  await runner.stop(id);
  await done;
  expect(child.kill).toHaveBeenCalled();
  expect(runner.state(id)).toMatchObject({ status: 'idle', completion: { status: 'stopped' } });
  const retry = runner.start(session, '3');
  child.emit('error', new Error('spawn failed'));
  await retry;
  expect(runner.state(id)).toMatchObject({ status: 'idle', completion: { status: 'failed' } });
});

it('validates a targeted interrupt before touching the active child', async () => {
  const { runner, child, launch } = mockRunner();
  const { runId: expectedRunId } = await runner.admitSend(session, 'first');
  for (const text of ['', ' ', 'x\0', 'x'.repeat(32768), 1]) {
    await expect(runner.admitSend(session, text, { expectedRunId })).rejects.toMatchObject({ status: 400 });
  }
  for (const invalid of [{ model: ';' }, { effort: 'bad' }, { opId: null }, { expectedRunId: 'bad' }]) {
    await expect(runner.admitSend(session, 'new', { expectedRunId, ...invalid })).rejects.toMatchObject({ status: 400 });
  }
  await expect(runner.admitSend(session, 'new', { expectedRunId: randomUUID() }))
    .rejects.toMatchObject({ status: 409, code: 'state_changed' });
  await expect(runner.stop(id, randomUUID())).rejects.toMatchObject({ code: 'state_changed' });
  expect(child.kill).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledTimes(1);
  expect(runner.state(id)).toMatchObject({ runId: expectedRunId });
  child.emit('close', 1);
});

it('serializes duplicate interrupts, suppresses superseded events and isolates late close', async () => {
  const { runner, child, launch, publish } = mockRunner();
  const first = await runner.admitSend(session, 'first');
  child.stdout.write(JSON.stringify({ session_id: id }));
  const replacement = mockRunner().child;
  launch.mockReturnValueOnce(replacement);
  const options = { expectedRunId: first.runId, opId: randomUUID() };
  const send = () => runner.admitSend(session, 'new', options);
  const [next, retry] = await Promise.all([send(), send()]);
  expect(next.runId).not.toBe(first.runId);
  expect(retry.runId).toBe(next.runId);
  await first.done;
  child.emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));
  expect(runner.state(id)).toMatchObject({ status: 'running', runId: next.runId });
  expect(publish.mock.calls.map(([event]) => event.status)).toEqual(['running', 'running']);
  expect(launch).toHaveBeenCalledTimes(2);
  await expect(runner.admitSend(session, 'different', options)).rejects.toMatchObject({ status: 409, code: 'operation_conflict' });
  await expect(runner.admitSend({ ...session, id: randomUUID() }, 'new', options)).rejects.toMatchObject({ code: 'operation_conflict' });
  replacement.emit('close', 1);
  expect((await send()).runId).toBe(next.runId);
  expect(launch).toHaveBeenCalledTimes(2);
});

it('requires Linux exit even after wrapper close and escalates only the authenticated PID', async () => {
  vi.useFakeTimers();
  try {
    const { child, launch, publish } = mockRunner();
    const signal = vi.fn(async () => 'alive' as 'alive' | 'exited');
    const runner = new ClaudeRunner(publish, launch as never, signal);
    const first = await runner.admitSend({ ...session, distro: 'Other' }, 'first');
    const args = (launch.mock.calls[0] as unknown as [string, string[]])[1];
    const nonce = args[args.indexOf('--') + 1];
    child.stderr.write('x'.repeat(9000) + '\n__AR_PID__:other:22\n__AR_PID__:' + nonce + ':1\n__AR_');
    child.stderr.write('PID__:' + nonce + ':42\r\n__AR_PID__:' + nonce + ':43\n');
    const rejected = expect(runner.admitSend(session, 'new', { expectedRunId: first.runId }))
      .rejects.toMatchObject({ status: 409, code: 'stop_unconfirmed' });
    await vi.advanceTimersByTimeAsync(11000);
    await rejected;
    expect(signal.mock.calls).toEqual(['INT', 'TERM', 'KILL', 'CHECK'].map(kind => ['Other', 'dev', 42, nonce, kind]));
    expect(launch).toHaveBeenCalledTimes(1);
    expect(runner.state(id)).toMatchObject({ runId: first.runId });
    signal.mockResolvedValue('exited');
    await runner.stop(id, first.runId);
    expect(runner.state(id)).toMatchObject({ status: 'idle', completion: { status: 'stopped' } });
  } finally { vi.useRealTimers(); }
});

it('never synthesizes close when the wrapper ignores kill', async () => {
  vi.useFakeTimers();
  try {
    const { runner, child, launch } = mockRunner();
    child.kill.mockReturnValue(false);
    const first = await runner.admitSend(session, 'first');
    const rejected = expect(runner.admitSend(session, 'new', { expectedRunId: first.runId }))
      .rejects.toMatchObject({ status: 409, code: 'stop_unconfirmed' });
    await vi.advanceTimersByTimeAsync(10000);
    await rejected;
    expect(launch).toHaveBeenCalledTimes(1);
    expect(runner.state(id)).toMatchObject({ runId: first.runId });
    child.emit('close', null);
    await first.done;
    expect(runner.state(id)).toMatchObject({ status: 'idle', completion: { status: 'stopped' } });
  } finally { vi.useRealTimers(); }
});

it('publishes a failed idle state if replacement launch throws', async () => {
  const { runner, launch, publish } = mockRunner();
  const first = await runner.admitSend(session, 'first');
  launch.mockImplementationOnce(() => { throw Error('spawn failed'); });
  await expect(runner.admitSend(session, 'new', { expectedRunId: first.runId })).rejects.toThrow('spawn failed');
  expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ status: 'idle', completion: { status: 'failed' }, historyChanged: true });
});

it('discovers only the configured distro', async () => {
  const homes = vi.fn(async () => []);
  await wslRoots(async () => Buffer.from('Other\nDecodo-WSL\n', 'utf16le'), homes);
  expect(homes).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Decodo-WSL'));
});

it('projects complete turns with bounded tools and stable earlier pages', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'claude-history-'));
  try {
    await mkdir(path.join(root, 'workspace'));
    const file = path.join(root, 'workspace', id + '.jsonl');
    const tool = { type: 'tool_use', name: 'test', input: { text: '测'.repeat(20000) } };
    await writeFile(file, JSON.stringify({ cwd: '/mnt/d/work', type: 'assistant', message: { content: [
      { type: 'thinking', thinking: '分析' }, ...Array(40).fill(tool), { type: 'text', text: '完成' }] } }));
    expect((await discoverClaude({ projectsRoots: [root] }))[0]?.project.wslPath).toBe('/mnt/d/work');
    const page = await readClaudeHistory(file, { limit: 100 });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1.5 * 1024 ** 2);
    expect(page.items[0]?.kind).toBe('thinking');
    expect(page.items.at(-1)?.text).toBe('完成');
    const tail = await readClaudeHistory(file, { limit: 2 });
    expect(tail.items[0]?.detailText).toHaveLength(16000);
    expect(tail.items[0]?.detailText).toMatch(/已截断）$/);
    const older = await readClaudeHistory(file, { before: tail.nextCursor!, limit: 100 });
    expect(older.items).toHaveLength(40);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each([false, true])('passes model and effort as positional arguments (create=%s)', async create => {
  const { runner, launch, child } = mockRunner();
  const done = runner.start(session, 'a', create ? randomUUID() : undefined, { model: 'claude-opus-5-6', effort: 'xhigh' });
  const args = (launch.mock.calls[0] as unknown as [string, string[]])[1];
  const boundary = args.indexOf('--');
  expect(args[boundary + 1]).toMatch(/^[a-f0-9]{32}$/);
  expect(args[boundary - 1]).toContain(create ? '${@:2}' : '${@:3}');
  expect(args[boundary + 2]).toBe(create ? '--model' : id);
  expect(args.slice(-4)).toEqual(['--model', 'claude-opus-5-6', '--effort', 'xhigh']);
  child.emit('close', 1);
  await done;
});

it('exposes catalog and rejects invalid launch options before spawning', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'provider-options-'));
  const quotaFile = path.join(root, 'plan-usage-history.json');
  const app = express().use(express.json(), claudeRouter({ polling: false, projectsRoots: [root], quotaFile, publish() {} }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await mkdir(path.join(root, 'workspace'));
    await writeFile(path.join(root, 'workspace', id + '.jsonl'), JSON.stringify({
      cwd: '/mnt/d/work', type: 'user', message: { content: 'Hello' } }));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error();
    const base = 'http://127.0.0.1:' + address.port;
    const info = await (await fetch(base + '/status')).json();
    expect(info.capabilities.interrupt).toBe(true);
    expect(info.commands).toContainEqual(expect.objectContaining({ command: '/compact', kind: 'command' }));
    expect(info.models[0].id).toBe('claude-opus-5-6');
    expect(info.efforts).toContain('xhigh');
    expect(info.quota).toBeNull();
    await writeFile(quotaFile, JSON.stringify({ version: 2, samples: [{ t: 123, org: 'test', u: { fh: 20, sd: 50 } }] }));
    expect((await (await fetch(base + '/status')).json()).quota.bars).toMatchObject([
      { minutes: 300, usedPercent: 20 }, { minutes: 10080, usedPercent: 50 },
    ]);
    for (const route of ['/conversations', '/conversations/' + id + '/send']) {
      for (const options of [{ model: 'a;exit' }, { effort: 'unsafe' }, { model: 42 }]) {
        const response = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'a', wslPath: '/mnt/d/work', ...options }) });
        expect(response.status).toBe(400);
      }
    }
    const { runner, child, launch } = mockRunner();
    const admit = runner.admitSend.bind(runner);
    const spy = vi.spyOn(ClaudeRunner.prototype, 'admitSend').mockImplementation(admit);
    try {
      const send = async (expectedRunId?: string) => {
        const response = await fetch(base + '/conversations/' + id + '/send', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'next', expectedRunId, opId: randomUUID() }) });
        expect(response.status).toBe(202);
        return response.json();
      };
      const first = await send();
      const replacement = mockRunner().child;
      launch.mockReturnValueOnce(replacement);
      const next = await send(first.runId);
      expect(child.kill).toHaveBeenCalledOnce();
      expect(next).toMatchObject({ status: 'running', runId: expect.any(String), startedAt: expect.any(String) });
      expect(next.runId).not.toBe(first.runId);
      replacement.emit('close', 1);
    } finally { spy.mockRestore(); }
  } finally { server.close(); await rm(root, { recursive: true, force: true }); }
});

it('reads bounded windows, reuses a full scan for five seconds and follows appends by id', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'claude-windows-'));
  vi.stubEnv('DESKDUO_CLAUDE_PROJECTS_ROOT', root);
  const reads = vi.spyOn(history, 'bytes');
  t.onTestFinished(async () => {
    reads.mockRestore();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, 'work'));
  const file = path.join(root, 'work', id + '.jsonl');
  const usage = { input_tokens: 11, output_tokens: 7 };
  const line = (row: object) => JSON.stringify(row) + '\n';
  await writeFile(file, line({ cwd: '/mnt/d/work', type: 'user', message: { content: 'first' } })
    + line({ padding: 'x'.repeat(900000) })
    + line({ type: 'assistant', message: { content: 'answer', model: 'latest', usage } }));
  vi.useFakeTimers({ toFake: ['Date'] });
  const scan = discoverClaude();
  expect(discoverClaude()).toBe(scan);
  expect((await scan)[0]).toMatchObject({ title: 'first', project: { wslPath: '/mnt/d/work' },
    latest: { model: 'latest', usage, contextUsage: { usedTokens: 18 } } });
  expect(reads.mock.calls.map(([, a, b]) => b - a)).toEqual([32768, 131072]);
  await appendFile(file, line({ type: 'custom-title', customTitle: 'old' }) + line({ type: 'custom-title', customTitle: 'new' }));
  expect(discoverClaude()).toBe(scan);
  expect((await discoverClaude({ id }))[0]?.title).toBe('new');
  vi.setSystemTime(Date.now() + 4999);
  expect(discoverClaude()).toBe(scan);
  vi.setSystemTime(Date.now() + 2);
  expect((await discoverClaude())[0]?.title).toBe('new');
  reads.mockClear();
  expect((await discoverClaude({ projectsRoots: [root] }))[0]?.title).toBe('new');
  expect(reads).not.toHaveBeenCalled();

  const other = randomUUID();
  await writeFile(path.join(root, 'work', other + '.jsonl'),
    line({ padding: 'x'.repeat(40000) })
    + line({ cwd: '/mnt/d/deeper', type: 'user', message: { content: 'deep first' } })
    + line({ padding: 'x'.repeat(900000) })
    + line({ type: 'custom-title', customTitle: 'earlier' })
    + line({ type: 'custom-title', customTitle: 'latest title' })
    + line({ type: 'assistant', message: { content: 'reply', model: 'newest', usage } }));
  expect((await discoverClaude({ id: other }))[0]).toMatchObject({
    title: 'latest title', project: { wslPath: '/mnt/d/deeper' }, latest: { model: 'newest', usage },
  });
  expect(reads.mock.calls.reduce((sum, [, a, b]) => sum + b - a, 0)).toBe(672 * 1024);
});

it('returns ready while a cold scan is outstanding and retains projects on the next timeout', async t => {
  let finish!: (sessions: Session[]) => void;
  const pending = new Promise<Session[]>(resolve => { finish = resolve; });
  const scan = vi.spyOn(discovery, 'discoverClaude').mockReturnValueOnce(pending).mockReturnValue(new Promise(() => {}));
  const server = express().use(claudeRouter({ polling: false, publish() {}, quotaFile: path.join(tmpdir(), randomUUID()) })).listen(0, '127.0.0.1');
  t.onTestFinished(() => { server.close(); scan.mockRestore(); });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const status = async () => (await fetch('http://127.0.0.1:' + address.port + '/status', { signal: AbortSignal.timeout(2400) })).json();
  expect(await status()).toMatchObject({ projects: [], status: 'ready', capabilities: { list: true, history: true, send: true } });
  finish([session]);
  expect((await status()).projects).toEqual([session.project]);
});

const line = (row: object) => JSON.stringify(row) + '\n';
const start = '2026-01-01T00:00:00.000Z';
const user = { cwd: '/mnt/d/work', type: 'user', timestamp: start, message: { content: 'Hello' } };
const answer = { type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' } };
async function transcript() {
  const root = await mkdtemp(path.join(tmpdir(), 'claude-turn-'));
  await mkdir(path.join(root, 'workspace'));
  const file = path.join(root, 'workspace', id + '.jsonl');
  await writeFile(file, line(user));
  const read = async (now = Date.now()) => (await discoverClaude({ projectsRoots: [root], now }))[0]!;
  return { root, file, read, clean: () => rm(root, { recursive: true, force: true }) };
}

it('tracks only real foreground turns, preserves the initial prompt time through tools and expires on mtime', async t => {
  const { file, read, clean } = await transcript();
  t.onTestFinished(clean);
  expect(await read()).toMatchObject({ externalRunning: true, externalStartedAt: start, file });
  await appendFile(file, [
    { type: 'assistant', message: { stop_reason: 'tool_use' } },
    { type: 'user', timestamp: '2026-01-01T00:03:00Z', message: { content: [{ type: 'tool_result' }] } },
    { type: 'system', subtype: 'turn_duration', isSidechain: true }, { ...answer, isMeta: true },
    { type: 'cost-state', isSidechain: true }, { type: 'queue-operation' }, { type: 'custom-title', customTitle: 'New' },
  ].map(line).join(''));
  const { size, mtimeMs } = await fs.stat(file);
  expect(await read(mtimeMs + 900_000)).toMatchObject({ externalRunning: true, externalStartedAt: start, size, mtimeMs, title: 'New' });
  const bytes = vi.spyOn(history, 'bytes');
  try {
    expect((await read(mtimeMs + 900_001)).externalRunning).toBe(false);
    expect(bytes).not.toHaveBeenCalled();
  } finally { bytes.mockRestore(); }
  await appendFile(file, [answer, { ...user, isMeta: true }, { ...user, isSidechain: true },
    ...['Stop hook feedback', '<command-name>', '<local-command-stdout>', '<bash-input>'].map(content => ({ type: 'user', message: { content } })),
    ...['agent-name', 'session-owner', 'api-request-route', 'data-flow-records', 'atis-latch', 'relocated',
      'mode', 'last-prompt', 'queue-operation', 'file-history-snapshot'].map(type => ({ type })),
  ].map(line).join(''));
  expect((await read()).externalRunning).toBe(false);
});

it('opens and closes a turn on each supported marker in an incremental tail', async t => {
  const { file, read, clean } = await transcript();
  t.onTestFinished(clean);
  const assistant = (stop_reason: string | null, content: unknown) => ({ type: 'assistant', message: { stop_reason, content } });
  const opening = [user, { type: 'api-request' }, { type: 'progress' }, { type: 'tool' },
    assistant('tool_use', 'working'), assistant(null, 'partial'), assistant('end_turn', [{ type: 'tool_use' }]),
    assistant('end_turn', [{ type: 'thinking' }]), { type: 'user', message: { content: [{ type: 'tool_result' }] } }];
  const closing = [answer, assistant('max_tokens', 'done'), assistant('refusal', 'declined'),
    { type: 'system', subtype: 'stop_hook_summary' }, { type: 'system', subtype: 'turn_duration' }, { type: 'cost-state' },
    { type: 'user', message: { content: '[Request interrupted by user]' } },
    { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }];
  for (const [i, open] of opening.entries()) {
    await appendFile(file, line(closing[i % closing.length]!));
    expect((await read()).externalRunning).toBe(false);
    await appendFile(file, line(open));
    expect((await read()).externalRunning).toBe(true);
  }
});

it('checks a known transcript directly and refreshes the cached list without scanning folders again', async t => {
  const { file, root, clean } = await transcript();
  vi.stubEnv('DESKDUO_CLAUDE_PROJECTS_ROOT', root);
  t.onTestFinished(() => { vi.unstubAllEnvs(); discovery.invalidateClaudeDiscoveryCache(); return clean(); });
  const now = Date.now();
  expect((await discoverClaude({ now }))[0].externalRunning).toBe(true);
  vi.mocked(fs.readdir).mockClear();
  await appendFile(file, line(answer));
  const [closed] = await discoverClaude({ id, knownFile: file, now: now + 2500 });
  expect(closed.externalRunning).toBe(false);
  expect((await discoverClaude({ now: now + 2600 }))[0]).toEqual(closed);
  expect(fs.readdir).not.toHaveBeenCalled();
  discovery.invalidateClaudeDiscoveryCache();
  await appendFile(file, line(user));
  expect((await discoverClaude({ now: now + 2700 }))[0].externalRunning).toBe(true);
  expect(fs.readdir).toHaveBeenCalled();
});

it('returns the external run without stop credentials in both endpoints and gives runner ownership priority', async t => {
  const { root, clean } = await transcript();
  const server = express().use(claudeRouter({ projectsRoots: [root], polling: false, publish() {} })).listen(0, '127.0.0.1');
  t.onTestFinished(async () => { server.close(); vi.restoreAllMocks(); await clean(); });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const get = async (part = '') => (await fetch('http://127.0.0.1:' + address.port + '/conversations' + part)).json();
  for (const view of [(await get()).data[0], await get('/' + id + '/messages')]) {
    expect(view).toMatchObject({ status: 'running', startedAt: start, external: true });
    expect(view).not.toHaveProperty('runId');
    expect(view).not.toHaveProperty('file');
  }
  const owned = { status: 'running' as const, runId: randomUUID(), startedAt: start };
  vi.spyOn(ClaudeRunner.prototype, 'state').mockReturnValue(owned);
  const view = (await get()).data[0];
  expect(view).toMatchObject(owned);
  expect(view).not.toHaveProperty('external');
});

it('watches new, changing and completed external runs, suppresses collab notifications and stops on abort', async t => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const abort = new AbortController(), notifications = new RecentNotifications();
  const plan = randomUUID(), owned = randomUUID();
  const row = { ...session, file: 'main.jsonl', title: 'Hello', updatedAt: start, externalStartedAt: start, size: 10, mtimeMs: 100 };
  let rows: Session[] = [row];
  const discover = vi.spyOn(discovery, 'discoverClaude').mockImplementation(async options =>
    rows.filter(s => !options?.id || s.id === options.id));
  vi.spyOn(ClaudeRunner.prototype, 'state').mockImplementation(key => key === owned
    ? { status: 'running', runId: 'owned', startedAt: start } : { status: 'idle', completion: undefined });
  const publish = vi.fn(event => notifications.observeBroadcast(event));
  const server = express().use(claudeRouter({ signal: abort.signal, publish, clock: () => 1234 })).listen(0, '127.0.0.1');
  t.onTestFinished(() => { abort.abort(); server.close(); vi.useRealTimers(); vi.restoreAllMocks(); });
  await once(server, 'listening');
  await vi.advanceTimersByTimeAsync(5000);
  expect(publish).not.toHaveBeenCalled();
  rows = [{ ...row, externalRunning: true }, { ...row, id: plan, collabMuted: true, externalRunning: true },
    { ...row, id: owned, externalRunning: true }];
  await vi.advanceTimersByTimeAsync(5000);
  const events = () => publish.mock.calls.map(([event]) => event.params);
  expect(events()).toMatchObject([{ conversationId: id, status: 'running', external: true, startedAt: start },
    { conversationId: plan, status: 'running', external: true, suppressNotification: true }]);
  expect(events()[0]).not.toHaveProperty('runId');
  expect(events()[0]).not.toHaveProperty('historyChanged');
  expect(notifications.list().activeCount).toBe(1);
  discover.mockClear();
  rows = rows.map(s => ({ ...s, size: 13, externalStartedAt: undefined }));
  await vi.advanceTimersByTimeAsync(2500);
  expect(discover.mock.calls.map(([options]) => [options?.id, options?.knownFile])).toEqual([[id, row.file], [plan, row.file]]);
  expect(events().slice(2)).toMatchObject([{ conversationId: id, status: 'running', historyChanged: true, startedAt: start },
    { conversationId: plan, historyChanged: true, suppressNotification: true }]);
  await vi.advanceTimersByTimeAsync(2500);
  expect(publish).toHaveBeenCalledTimes(4);
  rows = rows.map(s => ({ ...s, externalRunning: false }));
  await vi.advanceTimersByTimeAsync(2500);
  expect(events().slice(4)).toMatchObject([{ conversationId: id, status: 'idle', title: 'Hello', historyChanged: true,
    completion: { status: 'completed', revision: expect.any(String), completedAt: new Date(1234).toISOString() } },
    { conversationId: plan, status: 'idle', suppressNotification: true }]);
  expect(notifications.list()).toMatchObject({ activeCount: 0, items: [{ conversationId: id, kind: 'completed' }] });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const page = await (await fetch('http://127.0.0.1:' + address.port + '/conversations')).json();
  expect(page.data[0].completion).toEqual(events()[4].completion);
  discover.mockClear();
  await vi.advanceTimersByTimeAsync(5000);
  expect(discover).toHaveBeenCalledTimes(1);
  abort.abort();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(discover).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(6);
});

it('does not overlap watcher scans or emit a late result following abort', async t => {
  vi.useFakeTimers();
  const signal = new AbortController();
  const pending = Promise.withResolvers<Session[]>(), publish = vi.fn();
  const scan = vi.spyOn(discovery, 'discoverClaude').mockReturnValue(pending.promise);
  t.onTestFinished(() => { signal.abort(); scan.mockRestore(); vi.useRealTimers(); });
  claudeRouter({ publish, signal: signal.signal, pollMs: 20 });
  await vi.advanceTimersByTimeAsync(120);
  expect(scan).toHaveBeenCalledTimes(1);
  signal.abort();
  pending.resolve([{ ...session, externalRunning: true }]);
  await vi.advanceTimersByTimeAsync(40);
  expect(publish).not.toHaveBeenCalled();
});

it('coalesces and caches quota for 30s and falls back to the last good read on error or a two-second timeout', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'quota-cache-'));
  const file = path.join(root, 'quota.json');
  const load = () => readClaudeQuota({ file, cache: true });
  const write = (fh: number) => writeFile(file, JSON.stringify({ version: 2, samples: [{ t: 100, org: 'org', u: { fh, sd: 50 } }] }));
  vi.useFakeTimers();
  t.onTestFinished(async () => { vi.restoreAllMocks(); vi.useRealTimers(); await rm(root, { recursive: true, force: true }); });
  await write(12);
  const pending = load();
  expect(load()).toBe(pending);
  expect((await pending)?.bars[0]?.usedPercent).toBe(12);
  await write(23);
  await vi.advanceTimersByTimeAsync(29_999);
  expect((await load())?.bars[0]?.usedPercent).toBe(12);
  await vi.advanceTimersByTimeAsync(1);
  const latest = await load();
  expect(latest?.bars[0]?.usedPercent).toBe(23);
  await writeFile(file, '{');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await load()).toEqual(latest);
  await vi.advanceTimersByTimeAsync(30_000);
  vi.mocked(fs.lstat).mockReturnValueOnce(new Promise(() => {}));
  const slow = vi.fn();
  const read = load().then(slow);
  await vi.advanceTimersByTimeAsync(1999);
  expect(slow).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await read;
  expect(slow).toHaveBeenCalledWith(latest);
  expect(await readClaudeQuota({ file: path.join(root, 'other'), cache: true })).toBeNull();
});

it('handles real-time can_use_tool control_request approvals (Bash, Edit, AskUserQuestion, ExitPlanMode) and surfaces permission_denials', async () => {
  const { runner, child, publish } = mockRunner();
  const done = runner.start(session, 'run task');
  // Consume initial user envelope
  expect(JSON.parse(child.stdin.read().toString()).type).toBe('user');

  // 1. Bash approval request
  child.stdout.write(JSON.stringify({
    type: 'control_request',
    request_id: 'req-bash-1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test', description: 'Run unit tests' } },
  }) + '\n');
  expect(runner.state(id)).toMatchObject({
    status: 'waiting',
    requests: [{ requestId: 'req-bash-1', method: 'item/commandExecution/requestApproval', params: { command: 'npm test' } }],
    pendingApprovals: [{ id: 'req-bash-1' }],
  });
  runner.respond(id, 'req-bash-1', { decision: 'accept' });
  expect(JSON.parse(child.stdin.read().toString())).toEqual({
    type: 'control_response',
    response: { subtype: 'success', request_id: 'req-bash-1', response: { behavior: 'allow', updatedInput: { command: 'npm test', description: 'Run unit tests' } } },
  });
  expect(runner.state(id).status).toBe('running');

  // 2. AskUserQuestion interactive prompt
  child.stdout.write(JSON.stringify({
    type: 'control_request',
    request_id: 'req-ask-1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: { questions: [{ question: 'Choose mode?', header: 'Mode', options: [{ label: 'Fast' }, { label: 'Safe' }] }] },
    },
  }) + '\n');
  expect(runner.state(id)).toMatchObject({
    status: 'waiting',
    requests: [{ requestId: 'req-ask-1', method: 'item/tool/requestUserInput' }],
  });
  runner.respond(id, 'req-ask-1', { answers: { 'q-0': { answers: ['Fast'] } } });
  expect(JSON.parse(child.stdin.read().toString())).toEqual({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'req-ask-1',
      response: {
        behavior: 'allow',
        updatedInput: {
          questions: [{ question: 'Choose mode?', header: 'Mode', options: [{ label: 'Fast' }, { label: 'Safe' }] }],
          answers: { 'Choose mode?': 'Fast' },
        },
      },
    },
  });

  // 3. ExitPlanMode denied
  child.stdout.write(JSON.stringify({
    type: 'control_request',
    request_id: 'req-plan-1',
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Step 1: edit file' } },
  }) + '\n');
  expect(runner.state(id)).toMatchObject({
    status: 'waiting',
    requests: [{ requestId: 'req-plan-1', method: 'item/permissions/requestApproval', params: { permissionTitle: '确认实施计划并继续？' } }],
  });
  runner.respond(id, 'req-plan-1', { decision: 'decline' });
  expect(JSON.parse(child.stdin.read().toString())).toMatchObject({
    type: 'control_response',
    response: { subtype: 'success', request_id: 'req-plan-1', response: { behavior: 'deny' } },
  });

  // 4. Final result with permission_denials surfaced in completion
  child.stdout.write(JSON.stringify({
    type: 'result',
    session_id: id,
    result: 'Done with denials',
    permission_denials: [{ tool_name: 'Write', tool_use_id: 'tu-1' }],
  }) + '\n');
  child.emit('close', 0);
  expect(await done).toMatchObject({ conversationId: id, is_error: false, result: 'Done with denials' });
  expect(runner.state(id)).toMatchObject({ status: 'idle', completion: { status: 'completed', deniedTools: ['Write'] } });
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ status: 'waiting', pendingApprovals: [expect.objectContaining({ id: 'req-bash-1' })] }));
});

it('detects external Claude sessions waiting on AskUserQuestion, ExitPlanMode, or stalled Bash/Edit approval', async t => {
  const { file, read, clean } = await transcript();
  t.onTestFinished(clean);
  await appendFile(file, line({
    type: 'assistant',
    message: {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu-ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Deploy now?' }] } }],
    },
  }));
  const { mtimeMs: t1 } = await fs.stat(file);
  expect(await read(t1 + 100)).toMatchObject({
    externalRunning: true,
    externalWaiting: true,
    externalWaitingId: 'tu-ask',
    externalWaitingDetail: expect.stringContaining('Deploy now?'),
  });
  // Tool result clears waiting immediately
  await appendFile(file, line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-ask', content: 'yes' }] } }));
  const { mtimeMs: t2 } = await fs.stat(file);
  expect((await read(t2 + 100)).externalWaiting).toBeUndefined();

  // Permission-gated Bash is running immediately, then transitions to externalWaiting after 15s idle without tool_result
  await appendFile(file, line({
    type: 'assistant',
    message: {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'rm -rf build' } }],
    },
  }));
  const { mtimeMs: t3 } = await fs.stat(file);
  expect((await read(t3 + 5_000)).externalWaiting).toBeUndefined();
  expect(await read(t3 + 20_000)).toMatchObject({
    externalRunning: true,
    externalWaiting: true,
    externalWaitingId: 'tu-bash',
    externalWaitingDetail: expect.stringContaining('Bash — rm -rf build'),
  });
});

it('rejects bypass and conflicting permission modes before launching or interrupting Claude', async () => {
  const { runner, launch, child } = mockRunner();
  expect(() => runner.start(session, 'hello', randomUUID(), { permissionMode: 'bypassPermissions' })).toThrow();
  await expect(runner.admitSend(session, 'hello', { permissionMode: 'bypassPermissions' })).rejects.toThrow();
  expect(launch).not.toHaveBeenCalled();
  const opId = randomUUID();
  await runner.admitSend(session, 'hello', { opId, permissionMode: 'acceptEdits' });
  await expect(runner.admitSend(session, 'hello', { opId, permissionMode: 'default' })).rejects.toThrow();
  expect(launch).toHaveBeenCalledOnce();
  child.emit('close', 1);
});

it.each(['default', 'acceptEdits', 'plan'])('uses a validated %s argument for ordinary CLI runs', async permissionMode => {
  const { runner, launch, child } = mockRunner();
  const done = runner.start(session, 'hello', undefined, { permissionMode });
  const args = (launch.mock.calls[0] as unknown as [string, string[]])[1];
  expect(args.slice(-2)).toEqual(['--permission-mode', permissionMode]);
  expect(runner.state(id)).toMatchObject({ permissionMode, permissionLocked: false });
  child.emit('close', 1);
  await done;
});

it('forces protected sessions to plan and denies ExitPlanMode over stdio', async () => {
  const { runner, launch, child } = mockRunner();
  const locked = { ...session, permissionLocked: true };
  await expect(runner.admitSend(locked, 'hello', { permissionMode: 'acceptEdits' })).rejects.toThrow();
  const done = runner.start(locked, 'hello');
  const args = (launch.mock.calls[0] as unknown as [string, string[]])[1];
  expect(args.slice(-4)).toEqual(['--permission-mode', 'plan', '--disallowedTools', 'Bash,Edit,Write,NotebookEdit']);
  child.stdin.read();
  child.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'leave',
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: {} } }) + '\n');
  expect(JSON.parse(child.stdin.read().toString()).response.response.behavior).toBe('deny');
  expect(() => runner.respond(id, 'leave', { decision: 'accept' })).toThrow();
  child.emit('close', 1);
  await done;
});
