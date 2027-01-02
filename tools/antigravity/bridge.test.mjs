import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAgentapiCommand, findAgentapi, fitsWindowsArgv, handleHook, idleTick, isDesktopHook, loadBridgeConfig } from './bridge.mjs';

test('recognizes Desktop Hook paths independently of the host transcript filename', () => {
  const profile = path.join(tmpdir(), 'agentrelay-hook-profile');
  const conversationId = randomUUID();
  const desktop = path.join(profile, '.gemini', 'antigravity', 'brain', conversationId);
  const artifactDirectoryPath = desktop;
  assert.equal(isDesktopHook({ conversationId,
    transcriptPath: `.gemini/antigravity/brain/${conversationId}/native-transcript.jsonl` }, profile), true);
  assert.equal(isDesktopHook({ conversationId,
    transcriptPath: path.join(profile, 'legacy-transcript.jsonl'), artifactDirectoryPath }, profile), true);
  assert.equal(isDesktopHook({ conversationId, artifactDirectoryPath,
    transcriptPath: path.join(profile, '.gemini', 'antigravity-cli', 'brain', conversationId, 'transcript.jsonl') }, profile), false);
  assert.equal(isDesktopHook({ conversationId, artifactDirectoryPath,
    transcriptPath: path.join(profile, '.gemini', 'antigravity', 'brain', randomUUID(), 'transcript.jsonl') }, profile), false);
});

const richPrompts = [
  '只回复：好 🙂\n第二行',
  '  第一行 🧪\r\n"双引号"、\'单引号\'、%DESKDUO_ARGV_FIXTURE% !例子! & | < > ^\r\n第三行\t保留空白  ',
  '反斜杠与引号 ' + '\\\\' + '" 引号后 " 末尾反斜杠 ' + '\\\\',
];

const makeFixture = async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'deskduo-ag-qa-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = path.join(root, 'state', 'config.json');
  const project = { id: randomUUID(), name: 'Example', workspace: path.join(root, 'workspace') };
  await Promise.all([mkdir(project.workspace), ...['claims', 'requests', 'receipts'].map(dir =>
    mkdir(path.join(root, 'state', dir), { recursive: true }))]);
  await writeFile(config, JSON.stringify({ project }));
  const cfg = await loadBridgeConfig(config);
  const below = (...parts) => path.join(cfg.state, ...parts);
  await writeFile(below('permit.json'), JSON.stringify({ projectId: project.id,
    expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  const rows = async () => (await readFile(below('events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const conversationId = randomUUID();
  const hook = async (kind, extra) => {
    let output;
    await handleHook(cfg, kind, { workspacePaths: [project.workspace], conversationId, ...extra },
      data => { output = data; });
    return output;
  };
  const queue = async (mode, revision, text = '请改成回复橙子。', extra) => {
    const opId = randomUUID();
    await writeFile(below('requests', opId + '.json'), JSON.stringify({
      opId, conversationId, mode, revision: revision ?? opId, text, createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30000).toISOString(), ...extra,
    }));
    return opId;
  };
  const receipt = async (opId) => JSON.parse(await readFile(below('receipts', opId + '.json'), 'utf8'));
  return { config, cfg, rows, root, hook, queue, receipt, project, conversationId, below };
};

test('a hook uses the OS-backed SQLite lock and ignores an abandoned legacy mkdir lock', async t => {
  const f = await makeFixture(t);
  const legacyLock = f.below('.bridge-lock');
  await mkdir(legacyLock);
  const past = new Date(Date.now() - 30_000);
  await utimes(legacyLock, past, past);
  await f.hook('PreInvocation', { invocationNum: 0 });
  assert.equal(existsSync(f.below('.bridge-lock.sqlite')), true);
  assert.equal((await f.rows())[0].kind, 'started');
});

test('the opt-in live test guard rejects other models before invocation and permits only the QA README', async t => {
  const f = await makeFixture(t);
  f.cfg.qaModelGuard = { conversationId: f.conversationId, model: 'claude-sonnet-5-5-low' };
  await writeFile(path.join(f.project.workspace, 'README.md'), 'DeskDuo fixture');
  const pre = { invocationNum: 0, modelName: 'claude-sonnet-5-5-medium' };
  assert.equal((await f.hook('PreInvocation', pre)).terminationBehavior, 'terminate');
  await assert.rejects(f.rows(), { code: 'ENOENT' });
  assert.deepEqual(await f.hook('PreInvocation', { ...pre, modelName: 'claude-sonnet-5-5-low' }), {});
  assert.equal((await f.hook('PreToolUse', { toolCall: { name: 'run_command' } })).decision, 'deny');
  assert.equal((await f.hook('PreToolUse', { toolCall: { name: 'read_file', args: { Path: 'README.md' } } })).decision, 'allow');
  const extra = { invocationNum: 2, modelName: 'claude-sonnet-5-5-low' };
  assert.equal((await f.hook('PreInvocation', extra)).terminationBehavior, 'terminate');
  assert.deepEqual((await f.rows()).map(row => row.kind), ['started', 'tool']);
});

test('PreToolUse records only non-daemon schedule waits', async t => {
  const f = await makeFixture(t);
  for (const args of [{ DurationSeconds: '600.6' }, { CronExpression: '0 * * * *' }, { DurationSeconds: 30, IsDaemon: true }]) {
    await f.hook('PreToolUse', { toolCall: { name: 'schedule', args } });
  }
  const [timer, cron, daemon] = await f.rows();
  assert.equal(timer.kind, 'tool');
  assert.equal(timer.tool, 'schedule');
  assert.equal(timer.waitSeconds, 601);
  assert.equal(cron.tool, 'schedule');
  assert.equal(cron.waitCron, true);
  assert.equal(daemon.tool, undefined);
  assert.equal(daemon.waitSeconds, undefined);
});

test('PreToolUse records cross-conversation dispatch targets without storing message content', async t => {
  const f = await makeFixture(t);
  const peerA = randomUUID();
  const peerB = randomUUID();
  const peerC = randomUUID();
  await f.hook('PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: `C:\\Users\\tester\\.gemini\\antigravity\\bin\\agentapi.bat send-message ${peerA} "secret prompt body"` } } });
  await f.hook('PreToolUse', { toolCall: { name: 'send_message', args: { Recipient: peerB, Message: 'another secret' } } });
  await f.hook('PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: `agentapi send-message ${peerA} "first"; agentapi send-message ${peerC} "second"` } } });
  await f.hook('PreToolUse', { toolCall: { name: 'send_message', args: { Recipient: f.conversationId, Message: 'self ignored' } } });
  const rows = await f.rows();
  assert.equal(rows[0].dispatchedTo, peerA.toLowerCase());
  assert.equal(rows[1].dispatchedTo, peerB.toLowerCase());
  assert.equal(rows[2].dispatchedTo, peerA.toLowerCase());
  assert.deepEqual(rows[2].dispatchedTargets, [peerA.toLowerCase(), peerC.toLowerCase()]);
  assert.equal(rows[3].dispatchedTo, undefined);
  const raw = await readFile(f.below('events.jsonl'), 'utf8');
  assert.equal(raw.includes('secret prompt body'), false);
  assert.equal(raw.includes('another secret'), false);
});

test('Hooks do not record foreign workspaces and only steer once per matching invocation', async (t) => {
  const f = await makeFixture(t);
  assert.deepEqual(await f.hook('PreInvocation', { invocationNum: 0, workspacePaths: [f.root] }), {});
  await assert.rejects(f.rows(), { code: 'ENOENT' });
  const seed = 'private QA input to filter';
  await f.hook('PreInvocation', { invocationNum: 0, lastUserInput: seed });
  const [started] = await f.rows();
  assert.equal(started.kind, 'started');
  const first = await f.queue('steer', started.id);
  await f.hook('PreToolUse', { toolInput: { secret: seed } });
  assert.deepEqual(await f.hook('PreInvocation', { invocationNum: 1 }), {
    injectSteps: [{ userMessage: '请改成回复橙子。' }],
  });
  assert.deepEqual(await f.receipt(first), { opId: first, status: 'applied' });
  assert.deepEqual(await f.hook('PreInvocation', { invocationNum: 1 }), {});
  assert.equal((await f.rows()).length, 3);
  assert.equal((await readFile(f.below('events.jsonl'), 'utf8')).includes(seed), false);
  const late = await f.queue('steer', started.id);
  assert.deepEqual(await f.hook('Stop', { fullyIdle: false }), { decision: 'stop' });
  assert.equal((await f.receipt(late)).status, 'state_changed');
  const retry = await f.queue('steer', started.id);
  await f.hook('PreInvocation', { invocationNum: 0 });
  assert.deepEqual(await f.hook('PreInvocation', { invocationNum: 1 }), {});
  assert.equal((await f.receipt(retry)).status, 'state_changed');
});

test('idle worker sends only once and invalidates mismatched revisions and expired jobs', async (t) => {
  const f = await makeFixture(t);
  await f.hook('Stop', { fullyIdle: true });
  const [idle] = await f.rows();
  const stale = await f.queue('idle', randomUUID());
  const old = await f.queue('idle', idle.id, 'too late', { expiresAt: '1999-01-01T00:00:00.000Z' });
  const active = await f.queue('idle', idle.id);
  const seen = [];
  const trigger = command => { seen.push(command.args); return 'accepted'; };
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  await Promise.all([idleTick(f.cfg, cli, trigger), idleTick(f.cfg, cli, trigger)]);
  assert.deepEqual(seen, [['send-message', f.conversationId, '请改成回复橙子。']]);
  assert.equal((await f.receipt(stale)).status, 'state_changed');
  assert.equal((await f.receipt(old)).status, 'state_changed');
  assert.equal((await f.receipt(active)).status, 'accepted');
  const another = await f.queue('idle', idle.id, 'different message');
  await idleTick(f.cfg, cli, trigger);
  assert.equal(seen.length, 1);
  assert.equal((await f.receipt(another)).status, 'state_changed');

  await f.hook('Stop', { fullyIdle: true });
  const latestIdle = (await f.rows()).at(-1).id;
  const raced = await f.queue('idle', latestIdle, 'new activity before dispatch');
  await f.hook('PreToolUse', {});
  await idleTick(f.cfg, cli, trigger);
  assert.equal(seen.length, 1);
  assert.equal((await f.receipt(raced)).status, 'state_changed');
});

test('queue waits for full idle of its own execution and cannot cross a new execution', async t => {
  const f = await makeFixture(t);
  await f.hook('PreInvocation', { invocationNum: 0 });
  const initial = (await f.rows()).at(-1).id;
  const message = await f.queue('queue', initial);
  const seen = [];
  const send = command => { seen.push(command.args); return 'accepted'; };
  const tick = () => idleTick(f.cfg, { executable: 'unused.exe', idleTransport: 'native' }, send);
  await tick();
  await f.hook('Stop', { fullyIdle: false });
  await tick();
  await f.hook('PreInvocation', { invocationNum: 0 });
  await tick();
  assert.equal(seen.length, 0);
  await f.hook('Stop', { fullyIdle: true });
  await tick();
  await tick();
  assert.equal(seen.length, 1);
  assert.equal((await f.receipt(message)).status, 'accepted');

  await f.hook('PreInvocation', { invocationNum: 0 });
  const stale = await f.queue('queue', (await f.rows()).at(-1).id);
  await f.hook('Stop', { fullyIdle: true });
  await f.hook('PreInvocation', { invocationNum: 0 });
  await tick();
  assert.equal(seen.length, 1);
  assert.equal((await f.receipt(stale)).status, 'state_changed');
});

test('stop-next emits termination only at the next matching invocation', async t => {
  const f = await makeFixture(t);
  await f.hook('PreInvocation', { invocationNum: 0 });
  const revision = (await f.rows()).at(-1).id;
  const guide = await f.queue('steer', revision);
  const stop = await f.queue('stop_next', revision, '');
  assert.deepEqual(await f.hook('PreToolUse'), { decision: 'allow' });
  await assert.rejects(f.receipt(stop), { code: 'ENOENT' });
  assert.deepEqual(await f.hook('PreInvocation', { invocationNum: 1 }), { terminationBehavior: 'terminate' });
  assert.deepEqual(await f.receipt(stop), { opId: stop, status: 'applied' });
  assert.deepEqual(await f.hook('PreInvocation', { invocationNum: 1 }), {});
  await f.hook('Stop', { fullyIdle: true });
  assert.equal((await f.receipt(guide)).status, 'state_changed');
});

test('read-only attachment registers only host-verified conversations and starts no model', async t => {
  const f = await makeFixture(t);
  const operation = await f.queue('attach', randomUUID(), '');
  const send = () => { throw new Error('Attachment must never trigger a model'); };
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  const captured = [];
  const inspect = (_cli, request) => {
    captured.push(request);
    return { wasVerified: true, createdAt: '2026-11-30T05:00:00.000Z' };
  };
  await idleTick(f.cfg, cli, send, inspect);
  await idleTick(f.cfg, cli, send, inspect);
  assert.deepEqual(captured, [{ conversationId: f.conversationId, projectId: f.project.id, workspace: f.project.workspace }]);
  assert.equal((await f.receipt(operation)).status, 'applied');
  assert.deepEqual((await f.rows()).map(event => event.kind), ['attached']);
  const unverified = await f.queue('attach', randomUUID(), '', { conversationId: randomUUID() });
  await idleTick(f.cfg, cli, send, () => ({ wasVerified: false }));
  assert.equal((await f.receipt(unverified)).status, 'failed');
  assert.equal((await f.rows()).length, 1);
});

test('native model sends consume each idle state token once across operation IDs', async t => {
  const f = await makeFixture(t);
  f.cfg.scope = 'global';
  f.cfg.installationId = randomUUID();
  f.cfg.enabledAt = new Date().toISOString();
  await writeFile(f.below('permit.json'), JSON.stringify({
    scope: 'global', installationId: f.cfg.installationId, enabledAt: f.cfg.enabledAt,
  }));
  await writeFile(f.below('catalog.json'), JSON.stringify({
    installationId: f.cfg.installationId, items: [{ id: f.conversationId }],
  }));
  const controls = { handle: async request => {
    seen.push(request.opId);
    return { status: 'accepted', dispatchedAt: new Date().toISOString() };
  } };
  const seen = [];
  const send = async () => {
    const op = await f.queue('native_model_send', undefined, '继续', { stateToken: 'a'.repeat(64), model: 'gemini-test' });
    await idleTick(f.cfg, {}, undefined, undefined, undefined, controls);
    return op;
  };
  const first = await send();
  const second = await send();
  assert.deepEqual(seen, [first]);
  assert.equal((await f.receipt(first)).status, 'accepted');
  assert.equal((await f.receipt(second)).status, 'state_changed');
  assert.equal((await f.receipt(second)).code, 'execution_changed');
});

test('the global sender dispatches a catalogued old conversation once and refuses unverified targets', async t => {
  const f = await makeFixture(t);
  f.cfg.scope = 'global';
  f.cfg.installationId = randomUUID();
  f.cfg.enabledAt = new Date().toISOString();
  await writeFile(f.below('permit.json'), JSON.stringify({
    scope: 'global', installationId: f.cfg.installationId, enabledAt: f.cfg.enabledAt,
  }));
  await writeFile(f.below('catalog.json'), JSON.stringify({
    installationId: f.cfg.installationId, items: [{ id: f.conversationId }],
  }));
  const opId = await f.queue('native', f.conversationId, '测试\n全局目录');
  const unknown = randomUUID();
  const blocked = await f.queue('native', unknown, '无权使用', { conversationId: unknown });
  const sent = [];
  const tick = () => idleTick(f.cfg, { executable: 'unused.exe', idleTransport: 'native' }, command => {
    sent.push(command.args);
    return 'accepted';
  });
  await tick();
  await tick();
  assert.deepEqual(sent, [['send-message', f.conversationId, '测试\n全局目录']]);
  assert.equal((await f.receipt(opId)).status, 'accepted');
  assert.equal((await f.receipt(blocked)).code, 'history_not_verified');

  const logActivity = (kind, fields = {}) => appendFile(f.below('events.jsonl'), JSON.stringify({
    id: randomUUID(), conversationId: f.conversationId, at: new Date().toISOString(), kind, ...fields,
  }) + '\n');
  for (const kind of ['step', 'stopped']) {
    const raced = await f.queue('native', f.conversationId, '提交后开始活动');
    await logActivity(kind, kind === 'stopped' ? { fullyIdle: false } : {});
    await tick();
    assert.equal((await f.receipt(raced)).status, 'state_changed');
  }
  assert.equal(sent.length, 1);
});

test('creates once for a project without prior chats and publishes the verified conversation id', async t => {
  const f = await makeFixture(t);
  f.cfg.scope = 'global';
  f.cfg.installationId = randomUUID();
  f.cfg.enabledAt = new Date().toISOString();
  await writeFile(f.below('permit.json'), JSON.stringify({
    scope: 'global', installationId: f.cfg.installationId, enabledAt: f.cfg.enabledAt,
  }));
  const opId = randomUUID();
  const request = { opId, conversationId: f.project.id, mode: 'create', revision: opId, text: '好',
    model: 'claude-sonnet-5-5-medium', createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString() };
  await writeFile(f.below('requests', opId + '.json'), JSON.stringify(request));
  const createRequests = [];
  const creation = { create: async (value, isAllowed) => {
    assert.ok(await isAllowed());
    createRequests.push(value);
    return { status: 'applied', createdConversationId: f.conversationId };
  } };
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  const noFallback = () => assert.fail('Creation cannot dispatch through the existing conversation CLI');
  await idleTick(f.cfg, cli, noFallback, undefined, creation);
  await idleTick(f.cfg, cli, noFallback, undefined, creation);
  assert.deepEqual(createRequests, [request]);
  assert.deepEqual(await f.receipt(opId), { opId, status: 'applied', createdConversationId: f.conversationId });
});

test('idle worker preserves UTF-8 bytes across the native Windows process argv', {
  skip: process.platform !== 'win32',
}, async t => {
  const f = await makeFixture(t);
  const folder = path.join(f.root, 'native agentapi fixture');
  await mkdir(folder);
  const source = path.join(folder, 'Recorder.cs');
  const executable = path.join(folder, 'agentapi.exe');
  const observed = path.join(folder, 'argv.base64');
  await writeFile(source, [
    'using System;',
    'using System.IO;',
    'using System.Text;',
    'class Recorder {',
    '  static void Main(string[] args) {',
    '    string[] encoded = Array.ConvertAll(args, a => Convert.ToBase64String(Encoding.UTF8.GetBytes(a)));',
    '    File.WriteAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "argv.base64"), encoded, new UTF8Encoding(false));',
    '  }',
    '}',
  ].join('\n'));
  const compiler = ['Framework64', 'Framework'].map(runtime =>
    path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', runtime, 'v4.0.30319', 'csc.exe')).find(existsSync);
  assert.ok(compiler, 'Expected the Windows .NET Framework C# compiler used by the installer build');
  const compiled = spawnSync(compiler, ['/nologo', '/target:exe', '/out:' + executable, source],
    { encoding: 'utf8', shell: false, windowsHide: true, timeout: 15000 });
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);

  for (const argsPrefix of [[], ['agentapi']]) {
    for (const prompt of richPrompts) {
      await f.hook('Stop', { fullyIdle: true });
      const revision = (await f.rows()).at(-1).id;
      const opId = await f.queue('idle', revision, prompt);
      await idleTick(f.cfg, { executable, idleTransport: 'native', argsPrefix });
      assert.equal((await f.receipt(opId)).status, 'accepted');
      const lines = (await readFile(observed, 'utf8')).trimEnd().split(/\r?\n/);
      assert.deepEqual(lines, [...argsPrefix, 'send-message', f.conversationId, prompt].map(value =>
        Buffer.from(value, 'utf8').toString('base64')));
    }
  }
});

test('Hook process emits the exact multiline Unicode prompt as JSON stdout', async t => {
  const f = await makeFixture(t);
  await f.hook('PreInvocation', { invocationNum: 0 });
  const revision = (await f.rows()).at(-1).id;
  const prompt = richPrompts.join('\n');
  const opId = await f.queue('steer', revision, prompt);
  const bridge = fileURLToPath(new URL('./bridge.mjs', import.meta.url));
  const response = spawnSync(process.execPath, [bridge, 'hook', f.config, 'PreInvocation'], {
    shell: false,
    windowsHide: true,
    timeout: 5000,
    input: JSON.stringify({ workspacePaths: [f.project.workspace], conversationId: f.conversationId, invocationNum: 1 }),
  });
  assert.equal(response.status, 0, response.stderr?.toString('utf8'));
  const payload = JSON.parse(response.stdout.toString('utf8'));
  assert.equal(payload.injectSteps.length, 1);
  assert.deepEqual(Buffer.from(payload.injectSteps[0].userMessage, 'utf8'), Buffer.from(prompt, 'utf8'));
  assert.equal((await f.receipt(opId)).status, 'applied');
});

test('the global Windows Hook tolerates a BOM and a minimal user environment while checking ownership and product', {
  skip: process.platform !== 'win32',
}, async t => {
  const f = await makeFixture(t);
  const local = path.join(f.root, 'AppData', 'Local');
  const state = path.join(local, 'DeskDuo', 'AntigravityBridge');
  await mkdir(path.join(state, 'requests'), { recursive: true });
  const owned = { scope: 'global', installationId: randomUUID(), enabledAt: new Date().toISOString() };
  const config = path.join(state, 'config.json');
  await writeFile(config, JSON.stringify({ mode: 'installed', ...owned }));
  await writeFile(path.join(state, 'registration.json'), JSON.stringify(owned));
  await writeFile(path.join(state, 'permit.json'), JSON.stringify(owned));

  const worker = fileURLToPath(new URL('./bridge.mjs', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^localappdata$/i.test(key)));
  env.USERPROFILE = f.root;
  const journal = path.join(state, 'events.jsonl');
  const diagnosis = path.join(state, 'hook-diagnostics.jsonl');
  const secret = 'private path token and input';
  const rawHook = (eventName, input, context = env) => {
    const response = spawnSync(process.execPath, [worker, 'hook', config, eventName], {
      env: context, windowsHide: true, timeout: 5000, encoding: 'utf8', input,
    });
    assert.equal(response.status, 0, response.stderr);
    return JSON.parse(response.stdout);
  };
  const payload = (eventName, transcriptPath) => '\uFEFF' + JSON.stringify({ conversationId: f.conversationId,
    transcriptPath, hookEventName: eventName, invocationNum: 0, fullyIdle: true, lastUserInput: secret });
  const hook = (name, transcriptPath, context) => rawHook(name, payload(name, transcriptPath), context);
  const transcript = `~/.gemini/antigravity/brain/${f.conversationId}/.system_generated/logs/transcript.jsonl`;
  assert.deepEqual(hook('PreInvocation', `${transcript.replace('antigravity/brain', 'antigravity-cli/brain')}/${secret}`), {});
  assert.deepEqual(hook('PreInvocation', transcript, { ...env, LOCALAPPDATA: f.root }), {});
  assert.equal(existsSync(journal), false);

  assert.deepEqual(hook('PreInvocation', transcript), {});
  assert.deepEqual(hook('PreToolUse', transcript), { decision: 'allow' });
  assert.deepEqual(hook('Stop', transcript), { decision: 'stop' });
  const events = (await readFile(journal, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(event => event.kind), ['started', 'tool', 'stopped']);
  assert.equal(events.at(-1).fullyIdle, true);

  await writeFile(path.join(state, 'permit.json'), '{}');
  assert.deepEqual(hook('PreInvocation', transcript), {});
  assert.deepEqual(rawHook('Stop', secret), { decision: 'stop' });
  const observed = await readFile(diagnosis, 'utf8');
  assert.ok(!observed.includes(secret) && !observed.includes('.gemini') && !observed.includes('transcript.jsonl'));
  const rows = observed.trim().split('\n').map(JSON.parse);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), ['event', 'at', 'conversationId', 'transcriptMatches', 'enabled', 'decision']);
    assert.ok(Number.isFinite(Date.parse(row.at)));
  }
  assert.deepEqual(rows.map(({ event, conversationId, transcriptMatches, enabled, decision }) =>
    [event, conversationId, transcriptMatches, enabled, decision]), [
    ['PreInvocation', f.conversationId, false, true, 'scope_mismatch'],
    ['PreInvocation', f.conversationId, true, null, 'configuration_error'],
    ['PreInvocation', f.conversationId, true, true, 'event_recorded'],
    ['PreToolUse', f.conversationId, true, true, 'event_recorded'],
    ['Stop', f.conversationId, true, true, 'event_recorded'],
    ['PreInvocation', f.conversationId, true, false, 'disabled'],
    ['Stop', null, null, null, 'payload_error'],
  ]);

  await writeFile(diagnosis, 'x'.repeat(256 * 1024));
  await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, 'hook', config, 'Stop'], {
      env, windowsHide: true, timeout: 5000, stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Hook exited with ${code}`)));
    child.stdin.end(payload('Stop', transcript));
  })));
  const rotated = (await readFile(diagnosis, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rotated.length, 4);
  assert.ok(rotated.every(row => row.decision === 'disabled'));
});

test('a Windows batch wrapper is never used to build a message command', () => {
  const runner = { executable: 'agentapi.cmd', idleTransport: 'cmd' };
  const conversationId = randomUUID();
  for (const text of ['simple text', ...richPrompts]) {
    assert.equal(buildAgentapiCommand(runner, { conversationId, text }), undefined);
  }
});

test('selects the native program from the Desktop installation instead of the PATH wrapper', async t => {
  const f = await makeFixture(t);
  const app = path.join(f.root, 'Programs', 'Antigravity');
  const native = path.join(app, 'resources', 'bin', 'language_server.exe');
  const shim = path.join(f.root, 'shim');
  await mkdir(path.dirname(native), { recursive: true });
  await mkdir(shim);
  await writeFile(path.join(app, 'Antigravity.exe'), '');
  await writeFile(native, '');
  await writeFile(path.join(shim, 'agentapi.bat'), '');
  const runtime = await findAgentapi({ LOCALAPPDATA: f.root, PATH: shim }, true);
  assert.deepEqual(runtime, { executable: native, idleTransport: 'native', argsPrefix: ['agentapi'] });
  assert.equal((await findAgentapi({ PATH: shim }, true)).idleTransport, 'cmd');
});

test('counts the Windows command-line length including quoting, path and terminating NUL', () => {
  const executable = 'program.exe';
  const head = executable.length + 1;
  assert.equal(fitsWindowsArgv(executable, ['中'.repeat(32_767 - head - 1)]), true);
  assert.equal(fitsWindowsArgv(executable, ['中'.repeat(32_767 - head)]), false);
  assert.equal(fitsWindowsArgv(executable, ['\\"'.repeat(16_000)]), false);
});


for (const status of ['accepted', 'failed', 'unknown', 'state_changed', 'fallback']) {
  test('idle native result ' + status + ' controls CLI fallback', async t => {
    const f = await makeFixture(t);
    await f.hook('Stop', { fullyIdle: true });
    const op = await f.queue('idle', (await f.rows())[0].id);
    let calls = 0;
    await idleTick(f.cfg, { executable: 'unused.exe', idleTransport: 'native' }, () => {
      calls++; return 'accepted';
    }, undefined, undefined, { async sendIdleMessage(req, allowed) {
      assert.ok(await allowed());
      return status === 'fallback' ? { fallback: true } : { status };
    } });
    assert.equal(calls, Number(status === 'fallback'));
    assert.equal((await f.receipt(op)).status, status === 'fallback' ? 'accepted' : status);
  });
}

test('release stages every bridge module into a fresh runtime', { skip: process.platform !== 'win32' }, async t => {
  const work = fileURLToPath(new URL('../../', import.meta.url));
  const release = await readFile(path.join(work, 'deploy/cloud-frp/windows/publish-release.ps1'), 'utf8');
  const stage = /^function Sync-AntigravityRuntime \{[\s\S]*?^\}/m.exec(release)?.[0];
  assert.ok(stage);
  assert.doesNotMatch(stage, /Start-Process/i);
  const root = await mkdtemp(path.join(tmpdir(), 'relay-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; $env:PSModulePath=$PSHOME+'\\Modules'; Import-Module Microsoft.PowerShell.Utility; $WorkDir=$env:TEST_WORK; " + stage + `
    function Get-CimInstance($class, $Filter) {
      if ($Filter -eq 'ProcessId = 1') { return @{ Name = 'language_server.exe' } }
      if ($Filter -eq 'ProcessId = 2') { return @{ Name = 'powershell.exe' } }
      foreach ($n in 1,2) {
        @{ CommandLine = 'node "' + $bridge + '" sidecar config.json'; ParentProcessId = $n; ProcessId = $n }
      }
    }
    function Get-Process($Id) {
      $p = [pscustomobject]@{ Id = $Id }
      Add-Member -InputObject $p -MemberType ScriptMethod -Name WaitForExit -Value { $true }
      return $p
    }
    function Stop-Process($InputObject, [switch]$Force) { $script:stops += $InputObject.Id }
    $script:stops = @()
    $fixture = Join-Path $env:LOCALAPPDATA 'DeskDuo/AntigravityBridge'
    [void][IO.Directory]::CreateDirectory("$fixture/.bridge-lock")
    foreach ($name in 'permit.json','config.json') { [IO.File]::WriteAllText("$fixture/$name", '{}') }
    function Start-Sleep($Milliseconds) {
      [Threading.Thread]::Sleep(20)
      $script:beats++
      if ($script:beats -gt 4) { throw 'Heartbeat ignored' }
      $data = @{ at = [DateTime]::UtcNow.ToString('o'); nativeControls = [int]($script:beats -gt 1) }
      [IO.File]::WriteAllText($heartbeat, ($data | ConvertTo-Json))
    }
    Sync-AntigravityRuntime
    if ($script:beats -ne 2 -or [IO.Directory]::Exists("$fixture/.bridge-lock")) { throw 'Reload failed' }
    Sync-AntigravityRuntime
    if (($script:stops -join ',') -ne '1,2,2') { throw 'Incorrect sidecar stops' }
    `],
    { windowsHide: true, env: { ...process.env, LOCALAPPDATA: root, TEST_WORK: work } });
  assert.equal(result.status, 0, result.stderr?.toString());
  const source = path.join(work, 'tools/antigravity');
  const dest = path.join(root, 'DeskDuo/AntigravityBridge/runtime');
  const modules = (await readdir(source)).filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs'));
  assert.deepEqual((await readdir(dest)).sort(), modules.sort());
  for (const file of modules) {
    assert.ok((await readFile(path.join(source, file))).equals(await readFile(path.join(dest, file))), file);
  }
});

test('health probes the largest active transcript and reports native failures without leaving files',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await makeFixture(t);
    const health = await readFile(new URL('../../deploy/cloud-frp/windows/check-agents-health.ps1', import.meta.url), 'utf8');
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const [i, id] of ids.entries()) {
      const logs = path.join(f.root, '.gemini/antigravity/brain', id, '.system_generated/logs');
      await mkdir(logs, { recursive: true });
      await writeFile(path.join(logs, i ? 'transcript_full.jsonl' : 'transcript.jsonl'), 'x'.repeat(i + 1));
    }
    const code = health.slice(health.indexOf('$ErrorActionPreference'), health.indexOf('function Read-Loopback')) +
      health.slice(health.indexOf('function Test-ManagedSidecars'), health.indexOf("Test-HealthItem 'antigravity.version'"));
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $env:PSModulePath = "$PSHOME/Modules"
      $bridge = Join-Path $env:USERPROFILE 'state'
      $beat = @{ nativeControls = 1 }
      $catalog = @{ items = @(@{id='${ids[0]}'}, @{id='${ids[1]}'}, @{id='${ids[2]}'; archived=$true}) }
      function Get-CimInstance {}
      function Start-Sleep($Milliseconds) {
        $item = Get-ChildItem "$bridge/requests" -File | Select-Object -First 1
        $req = Read-LocalJson $item.FullName
        if ($req.mode -ne 'native_pending' -or $req.revision -ne $req.opId -or $req.text -ne '') { throw 'Invalid request' }
        [IO.File]::WriteAllText("$bridge/claims/$($req.opId)", '')
        [IO.File]::WriteAllText("$bridge/receipts/$($item.Name)", (@{ status = $status } | ConvertTo-Json))
      }
      foreach ($status in 'applied','failed') {
        ${code}
        if ($antigravity.nativeStateProbeConversation -ne '${ids[1]}' -or $antigravity.nativeStateProbeTranscriptBytes -ne 2 -or
            $antigravity.nativeStateProbeOk -ne ($status -eq 'applied') -or
            ($failures -contains 'antigravity_native_state_probe') -ne ($status -eq 'failed')) { throw 'Bad probe result' }
        foreach ($dir in 'requests','claims','receipts') {
          if (Get-ChildItem "$bridge/$dir" -File) { throw 'Probe files remain' }
        }
      }
    `],
    { windowsHide: true, env: { ...process.env, USERPROFILE: f.root } });
    assert.equal(result.status, 0, result.stderr?.toString());
  });

test('pre-dispatch state_changed releases idle and native-idle claim locks so retries are never deadlocked', async t => {
  const f = await makeFixture(t);
  await f.hook('Stop', { fullyIdle: true });
  const [idle] = await f.rows();
  const cli = { executable: 'unused.exe', idleTransport: 'native' };

  // 1) idle path: first attempt rejected before dispatch (no dispatchedAt) must release idle claim lock
  let idleAttempt = 0;
  const controls = {
    async sendIdleMessage() {
      idleAttempt++;
      if (idleAttempt === 1) return { status: 'state_changed', code: 'native_state_changed' };
      return { status: 'accepted', dispatchedAt: new Date().toISOString() };
    },
    async handle(req) {
      if (req.mode === 'native_model_send') {
        if (req.text === 'first-fail') return { status: 'state_changed', code: 'native_state_changed' };
        return { status: 'accepted', dispatchedAt: new Date().toISOString() };
      }
      return { status: 'applied', result: {} };
    },
  };
  const firstIdle = await f.queue('idle', idle.id, 'try 1');
  await idleTick(f.cfg, cli, () => 'accepted', undefined, undefined, controls);
  assert.equal((await f.receipt(firstIdle)).status, 'state_changed');

  const secondIdle = await f.queue('idle', idle.id, 'try 2');
  await idleTick(f.cfg, cli, () => 'accepted', undefined, undefined, controls);
  assert.equal((await f.receipt(secondIdle)).status, 'accepted');

  // 2) native_model_send path: pre-dispatch rejection releases native-idle claim lock; dispatched send keeps lock
  f.cfg.scope = 'global';
  f.cfg.installationId = randomUUID();
  f.cfg.enabledAt = new Date().toISOString();
  await writeFile(f.below('permit.json'), JSON.stringify({
    scope: 'global', installationId: f.cfg.installationId, enabledAt: f.cfg.enabledAt,
  }));
  await writeFile(f.below('catalog.json'), JSON.stringify({
    installationId: f.cfg.installationId, items: [{ id: f.conversationId }],
  }));
  const token = 'a'.repeat(64);
  const firstNative = await f.queue('native_model_send', undefined, 'first-fail', { model: 'm1', stateToken: token });
  await idleTick(f.cfg, {}, undefined, undefined, undefined, controls);
  assert.equal((await f.receipt(firstNative)).status, 'state_changed');

  const secondNative = await f.queue('native_model_send', undefined, 'second-ok', { model: 'm1', stateToken: token });
  await idleTick(f.cfg, {}, undefined, undefined, undefined, controls);
  assert.equal((await f.receipt(secondNative)).status, 'accepted');

  const duplicateNative = await f.queue('native_model_send', undefined, 'third-dup', { model: 'm1', stateToken: token });
  await idleTick(f.cfg, {}, undefined, undefined, undefined, controls);
  assert.equal((await f.receipt(duplicateNative)).status, 'state_changed');
});
