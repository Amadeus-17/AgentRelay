import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAgentapiCommand, findAgentapi, fitsWindowsArgv, handleHook, idleTick, isDesktopHook, loadBridgeConfig, pruneCompletedOperations } from './bridge.mjs';
import { createDesktopControls } from './desktop-controls.mjs';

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
      opId, conversationId, mode, revision, text, dispatchJournal: 1, createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30000).toISOString(), ...extra,
    }));
    return opId;
  };
  const receipt = async (opId) => JSON.parse(await readFile(below('receipts', opId + '.json'), 'utf8'));
  return { config, cfg, rows, root, hook, queue, receipt, project, conversationId, below };
};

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

test('a missing claim directory or lost claim and receipt never replays a previous dispatch', async t => {
  const f = await makeFixture(t);
  await f.hook('Stop', { fullyIdle: true });
  const [idle] = await f.rows();
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  const written = await f.queue('idle', idle.id);
  let sends = 0;
  const send = () => { sends++; return 'accepted'; };
  await idleTick(f.cfg, cli, send);
  assert.equal(sends, 1);
  await rm(f.below('receipts', written + '.json'));
  await rm(f.below('claims', written));
  await idleTick(f.cfg, cli, send);
  assert.equal(sends, 1);
  await rm(f.below('claims'), { recursive: true });
  await idleTick(f.cfg, cli, send);
  assert.equal(sends, 1);
  await mkdir(f.below('claims'));
  await f.queue('idle', idle.id, 'synthetic legacy item', { dispatchJournal: undefined });
  await idleTick(f.cfg, cli, send);
  assert.equal(sends, 1);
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

test('an idle send uses a partial stop, while an existing queue still waits for full idle', async t => {
  const f = await makeFixture(t);
  await f.hook('PreInvocation', { invocationNum: 0 });
  await f.hook('Stop', { fullyIdle: false });
  const boundary = (await f.rows()).at(-1).id;
  const message = await f.queue('idle', boundary);
  const seen = [];
  const tick = () => idleTick(f.cfg, { executable: 'unused.exe', idleTransport: 'native' },
    command => { seen.push(command.args); return 'accepted'; });
  await tick();
  const competing = await f.queue('idle', boundary);
  await tick();
  assert.equal(seen.length, 1);
  assert.equal((await f.receipt(message)).status, 'accepted');
  assert.equal((await f.receipt(competing)).status, 'state_changed');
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
  const tick = () => idleTick(f.cfg, { executable: 'unused.exe', idleTransport: 'native' },
    () => assert.fail('A user turn must not be injected as an agentapi system message'), undefined, undefined, {
      async sendCurrentModel(item, isAllowed) {
        assert.equal(await isAllowed(), true);
        sent.push([item.opId, item.conversationId, item.text]);
        return { status: 'accepted', dispatchedAt: new Date().toISOString(), result: { userInputStep: 10 } };
      },
    });
  await tick();
  await tick();
  assert.deepEqual(sent, [[opId, f.conversationId, '测试\n全局目录']]);
  assert.equal((await f.receipt(opId)).result.userInputStep, 10);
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
  const request = { opId, conversationId: f.project.id, mode: 'create', revision: opId, text: '好', dispatchJournal: 1,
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
  assert.equal(await findAgentapi({ PATH: shim }, true), undefined);
});

test('counts the Windows command-line length including quoting, path and terminating NUL', () => {
  const executable = 'program.exe';
  const head = executable.length + 1;
  assert.equal(fitsWindowsArgv(executable, ['中'.repeat(32_767 - head - 1)]), true);
  assert.equal(fitsWindowsArgv(executable, ['中'.repeat(32_767 - head)]), false);
  assert.equal(fitsWindowsArgv(executable, ['\\"'.repeat(16_000)]), false);
});


test('a damaged JSONL tail does not permanently disable subsequent Hook records', async t => {
  const f = await makeFixture(t);
  await f.hook('PreInvocation', { invocationNum: 0 });
  await appendFile(f.below('events.jsonl'), '{"truncated":');
  assert.deepEqual(await f.hook('Stop', { fullyIdle: true }), { decision: 'stop' });
  const content = await readFile(f.below('events.jsonl'), 'utf8');
  const last = JSON.parse(content.trim().split('\n').at(-1));
  assert.equal(last.kind, 'stopped');
  assert.equal(last.conversationId, f.conversationId);
});

test('a claimed operation always gets an uncertain receipt after an unexpected sender failure', async t => {
  const f = await makeFixture(t);
  await f.hook('Stop', { fullyIdle: true });
  const opId = await f.queue('idle', (await f.rows()).at(-1).id);
  await idleTick(f.cfg, { executable: process.execPath, idleTransport: 'native' }, async () => { throw Error('synthetic failure'); });
  assert.equal((await f.receipt(opId)).status, 'unknown');
  let calls = 0;
  await idleTick(f.cfg, { executable: process.execPath, idleTransport: 'native' }, async () => { calls++; });
  assert.equal(calls, 0);
});

test('Markdown-list prompt remains one literal argument after the option separator', () => {
  const conversationId = randomUUID();
  const text = '- first\n- second';
  const command = buildAgentapiCommand({ executable: process.execPath, idleTransport: 'native' }, { conversationId, text });
  assert.deepEqual(command.args, ['send-message', conversationId, '--', text]);
});

const makeGlobalFixture = async (t) => {
  const f = await makeFixture(t);
  f.cfg.scope = 'global';
  f.cfg.installationId = randomUUID();
  f.cfg.enabledAt = new Date(Date.now() - 10_000).toISOString();
  await writeFile(f.below('permit.json'), JSON.stringify({
    scope: 'global', installationId: f.cfg.installationId, enabledAt: f.cfg.enabledAt,
  }));
  await writeFile(f.below('catalog.json'), JSON.stringify({
    installationId: f.cfg.installationId, items: [{ id: f.conversationId }],
  }));
  const addStop = async (fullyIdle = true) => {
    const id = randomUUID();
    await appendFile(f.below('events.jsonl'), JSON.stringify({
      id, conversationId: f.conversationId, at: new Date().toISOString(), kind: 'stopped', fullyIdle,
    }) + '\n');
    return id;
  };
  return { ...f, addStop };
};

test('pre-dispatch rejection releases idle boundary claim so a fresh opId succeeds while the failed opId never replays', async t => {
  const f = await makeGlobalFixture(t);
  const boundaryId = await f.addStop(true);
  const idleClaimKey = `idle-${f.conversationId}-${boundaryId}`;
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  const calls = [];
  let nextReply;
  const controls = {
    async sendCurrentModel(item, isAllowed) {
      assert.equal(await isAllowed(), true);
      calls.push(item.opId);
      return nextReply(item);
    },
  };
  const tick = () => idleTick(f.cfg, cli, () => assert.fail('must not spawn'), undefined, undefined, controls);

  // 1. Pre-dispatch failed (no dispatchedAt) releases idle claim, keeps op1 permanently claimed/journaled.
  const op1 = await f.queue('idle', boundaryId, 'first attempt');
  nextReply = () => ({ status: 'failed', code: 'native_state_unavailable' });
  await tick();
  assert.deepEqual(await f.receipt(op1), { opId: op1, status: 'failed', code: 'native_state_unavailable' });
  assert.equal(existsSync(f.below('claims', op1)), true);
  assert.equal(existsSync(f.below('receipts', op1 + '.dispatch')), true);
  assert.equal(existsSync(f.below('claims', idleClaimKey)), false);
  assert.equal(existsSync(f.below('receipts', idleClaimKey + '.dispatch')), false);

  // op1 must never replay even on another tick.
  await tick();
  assert.deepEqual(calls, [op1]);

  // 2. Pre-dispatch state_changed (no dispatchedAt) also releases idle claim.
  const op2 = await f.queue('idle', boundaryId, 'second attempt');
  nextReply = () => ({ status: 'state_changed', code: 'native_state_changed' });
  await tick();
  assert.deepEqual(await f.receipt(op2), { opId: op2, status: 'state_changed', code: 'native_state_changed' });
  assert.equal(existsSync(f.below('claims', op2)), true);
  assert.equal(existsSync(f.below('receipts', op2 + '.dispatch')), true);
  assert.equal(existsSync(f.below('claims', idleClaimKey)), false);

  // 3. A subsequent fresh opId succeeds at the exact same boundary and locks the boundary claim.
  const op3 = await f.queue('idle', boundaryId, 'third attempt');
  nextReply = () => ({ status: 'accepted', dispatchedAt: new Date().toISOString(), result: { userInputStep: 7 } });
  await tick();
  assert.equal((await f.receipt(op3)).status, 'accepted');
  assert.equal(existsSync(f.below('claims', idleClaimKey)), true);
  assert.equal(existsSync(f.below('receipts', idleClaimKey + '.dispatch')), false);

  // 4. After accepted dispatch, another fresh opId at the same boundary is blocked.
  const op4 = await f.queue('idle', boundaryId, 'fourth attempt');
  await tick();
  assert.deepEqual(await f.receipt(op4), { opId: op4, status: 'state_changed', code: 'execution_changed' });
  assert.deepEqual(calls, [op1, op2, op3]);
});

test('accepted, unknown, dispatchedAt-bearing failed, or thrown sends keep the idle boundary claim permanently locked', async t => {
  const f = await makeGlobalFixture(t);
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  const dispatchedAt = new Date().toISOString();
  const cases = [
    { name: 'accepted', fn: () => ({ status: 'accepted', dispatchedAt }), expected: 'accepted' },
    { name: 'unknown', fn: () => ({ status: 'unknown', code: 'native_unconfirmed', dispatchedAt }), expected: 'unknown' },
    { name: 'unknown_without_dispatchedAt', fn: () => ({ status: 'unknown', code: 'native_unconfirmed' }), expected: 'unknown' },
    { name: 'failed_after_dispatch', fn: () => ({ status: 'failed', code: 'native_rejected', dispatchedAt }), expected: 'failed' },
    { name: 'thrown', fn: () => { throw new Error('unexpected transport error'); }, expected: 'unknown' },
  ];

  for (const scenario of cases) {
    const boundaryId = await f.addStop(true);
    const idleClaimKey = `idle-${f.conversationId}-${boundaryId}`;
    const opA = await f.queue('idle', boundaryId, 'send ' + scenario.name);
    let calls = 0;
    const controls = {
      async sendCurrentModel() {
        calls++;
        return scenario.fn();
      },
    };
    const tick = () => idleTick(f.cfg, cli, () => assert.fail('must not spawn'), undefined, undefined, controls);
    await tick();
    assert.equal((await f.receipt(opA)).status, scenario.expected, scenario.name);
    assert.equal(existsSync(f.below('claims', idleClaimKey)), true, scenario.name);
    assert.equal(existsSync(f.below('receipts', idleClaimKey + '.dispatch')), false, scenario.name);

    const opB = await f.queue('idle', boundaryId, 'must stay locked ' + scenario.name);
    await tick();
    assert.deepEqual(await f.receipt(opB), { opId: opB, status: 'state_changed', code: 'execution_changed' }, scenario.name);
    assert.equal(calls, 1, scenario.name);
  }
});

test('non-global pre-dispatch stillAllowed rejection releases the idle boundary claim before spawning', async t => {
  const f = await makeFixture(t);
  await f.hook('Stop', { fullyIdle: true });
  const boundaryId = (await f.rows()).at(-1).id;
  const idleClaimKey = `idle-${f.conversationId}-${boundaryId}`;
  const validPermit = await readFile(f.below('permit.json'), 'utf8');
  const op1 = await f.queue('idle', boundaryId, 'revoked before spawn');
  let sends = 0;
  // Simulate permit revocation occurring right after the locked claim and before stillAllowed().
  const revokingCli = {
    executable: 'unused.exe',
    idleTransport: 'native',
    get argsPrefix() {
      writeFileSync(f.below('permit.json'), '{}');
      return [];
    },
  };
  await idleTick(f.cfg, revokingCli, () => { sends++; return 'accepted'; });
  assert.equal(sends, 0);
  assert.deepEqual(await f.receipt(op1), { opId: op1, status: 'state_changed', code: 'execution_changed' });
  assert.equal(existsSync(f.below('claims', op1)), true);
  assert.equal(existsSync(f.below('receipts', op1 + '.dispatch')), true);
  assert.equal(existsSync(f.below('claims', idleClaimKey)), false);
  assert.equal(existsSync(f.below('receipts', idleClaimKey + '.dispatch')), false);

  // Restoring permit lets a fresh opId succeed at the same boundary, and locks the idle claim without a .dispatch journal.
  await writeFile(f.below('permit.json'), validPermit);
  const op2 = await f.queue('idle', boundaryId, 'succeeds after permit restored');
  await idleTick(f.cfg, { executable: 'unused.exe', idleTransport: 'native' }, () => { sends++; return 'accepted'; });
  assert.equal(sends, 1);
  assert.equal((await f.receipt(op2)).status, 'accepted');
  assert.equal(existsSync(f.below('claims', idleClaimKey)), true);
  assert.equal(existsSync(f.below('receipts', idleClaimKey + '.dispatch')), false);
});

test('read-only modes skip dispatch journals and pruneCompletedOperations deletes only old orphan UUID dispatch files', async t => {
  const f = await makeGlobalFixture(t);
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  const controls = {
    async handle(item) {
      return { status: 'applied', result: { runState: 'idle', stateToken: 'a'.repeat(64), interactions: [], mode: item.mode } };
    },
  };

  // Read-only modes must NOT create receipts/<opId>.dispatch
  for (const mode of ['native_pending', 'native_models', 'native_context']) {
    const opId = randomUUID();
    await writeFile(f.below('requests', opId + '.json'), JSON.stringify({
      opId, conversationId: f.conversationId, mode, revision: opId, text: '',
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
    }));
    await idleTick(f.cfg, cli, undefined, undefined, undefined, controls, { lane: 'read' });
    assert.equal((await f.receipt(opId)).status, 'applied', mode);
    assert.equal(existsSync(f.below('claims', opId)), true, mode);
    assert.equal(existsSync(f.below('receipts', opId + '.dispatch')), false, mode);
  }

  // attach (also read-only) must NOT create receipts/<opId>.dispatch
  const attachOpId = await f.queue('attach', randomUUID(), '');
  await idleTick(f.cfg, cli, undefined, undefined, undefined, controls, { lane: 'read' });
  assert.equal((await f.receipt(attachOpId)).status, 'applied');
  assert.equal(existsSync(f.below('receipts', attachOpId + '.dispatch')), false);

  // Set up dispatch files for pruneCompletedOperations
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000);
  const oldOrphanId = randomUUID();
  const recentOrphanId = randomUUID();
  const activeId = randomUUID();
  const idleSentinel = `idle-${f.conversationId}-${randomUUID()}.dispatch`;

  const oldOrphanPath = f.below('receipts', oldOrphanId + '.dispatch');
  const recentOrphanPath = f.below('receipts', recentOrphanId + '.dispatch');
  const activeDispatchPath = f.below('receipts', activeId + '.dispatch');
  const activeRequestPath = f.below('requests', activeId + '.json');
  const idleSentinelPath = f.below('receipts', idleSentinel);

  await writeFile(oldOrphanPath, 'claimed\n');
  await utimes(oldOrphanPath, twoHoursAgo, twoHoursAgo);

  await writeFile(recentOrphanPath, 'claimed\n');
  await utimes(recentOrphanPath, fiveMinutesAgo, fiveMinutesAgo);

  await writeFile(activeRequestPath, JSON.stringify({ opId: activeId }));
  await writeFile(activeDispatchPath, 'claimed\n');
  await utimes(activeDispatchPath, twoHoursAgo, twoHoursAgo);

  await writeFile(idleSentinelPath, 'claimed\n');
  await utimes(idleSentinelPath, twoHoursAgo, twoHoursAgo);

  await pruneCompletedOperations(f.cfg.state);

  assert.equal(existsSync(oldOrphanPath), false);
  assert.equal(existsSync(recentOrphanPath), true);
  assert.equal(existsSync(activeDispatchPath), true);
  assert.equal(existsSync(activeRequestPath), true);
  assert.equal(existsSync(idleSentinelPath), true);
});

test('reads and prunes large image requests up to 2 MiB while rejecting malformed or unsupported-mode images', async t => {
  const f = await makeGlobalFixture(t);
  const pngHeader = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  // ~400 KiB decoded PNG -> ~533 KiB base64 JSON (> 256 KiB old limit, < 2 MiB new limit).
  const largePng = Buffer.alloc(400 * 1024);
  pngHeader.copy(largePng);
  const images = [{ mimeType: 'image/png', data: largePng.toString('base64'), name: 'large.png' }];
  const spoofed = [{ mimeType: 'image/jpeg', data: pngHeader.toString('base64') }];

  const boundaryId = await f.addStop(true);
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  const dispatched = [];
  const controls = {
    async sendCurrentModel(item, isAllowed) {
      assert.equal(await isAllowed(), true);
      dispatched.push({ via: 'sendCurrentModel', opId: item.opId, mode: item.mode, text: item.text, imageCount: item.images?.length });
      return { status: 'accepted', dispatchedAt: new Date().toISOString(), result: { userInputStep: 3 } };
    },
    async handle(item, isAllowed) {
      assert.equal(await isAllowed(), true);
      dispatched.push({ via: 'handle', opId: item.opId, mode: item.mode, text: item.text, imageCount: item.images?.length });
      return { status: 'accepted', dispatchedAt: new Date().toISOString() };
    },
  };

  // Image-only idle request (>256 KiB) succeeds.
  const idleImgOp = await f.queue('idle', boundaryId, '', { images });
  // Image-only native_model_send (>256 KiB) succeeds.
  const modelImgOp = randomUUID();
  await writeFile(f.below('requests', modelImgOp + '.json'), JSON.stringify({
    opId: modelImgOp, conversationId: f.conversationId, mode: 'native_model_send', revision: modelImgOp,
    text: '', model: 'gemini-4-neon-high', stateToken: 'b'.repeat(64), images,
    dispatchJournal: 1, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }));
  // Malformed images and unsupported modes with images are ignored (never dispatched).
  const spoofOp = await f.queue('idle', boundaryId, 'bad', { images: spoofed });
  const steerImgOp = await f.queue('steer', boundaryId, 'bad', { images });
  const createImgOp = randomUUID();
  await writeFile(f.below('requests', createImgOp + '.json'), JSON.stringify({
    opId: createImgOp, conversationId: f.project.id, mode: 'create', revision: createImgOp,
    text: 'bad', model: 'claude-sonnet-5-5-medium', images,
    dispatchJournal: 1, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }));

  await idleTick(f.cfg, cli, () => assert.fail('must not spawn'), undefined, undefined, controls);
  await idleTick(f.cfg, cli, () => assert.fail('must not spawn'), undefined, undefined, controls);
  await idleTick(f.cfg, cli, () => assert.fail('must not spawn'), undefined, undefined, controls);

  assert.equal(dispatched.length, 2);
  assert.deepEqual(new Set(dispatched.map(d => d.opId)), new Set([idleImgOp, modelImgOp]));
  assert.equal((await f.receipt(idleImgOp)).status, 'accepted');
  assert.equal((await f.receipt(modelImgOp)).status, 'accepted');
  assert.equal(existsSync(f.below('receipts', spoofOp + '.json')), false);
  assert.equal(existsSync(f.below('receipts', steerImgOp + '.json')), false);
  assert.equal(existsSync(f.below('receipts', createImgOp + '.json')), false);

  // buildAgentapiCommand never accepts requests carrying images.
  assert.equal(buildAgentapiCommand({ executable: process.execPath, idleTransport: 'native' },
    { conversationId: f.conversationId, text: 'hi', images }), undefined);

  // pruneCompletedOperations prunes old completed >256 KiB image request files.
  const oldOp = randomUUID();
  const oldAt = new Date(Date.now() - 8 * 86400000);
  const oldReqFile = f.below('requests', oldOp + '.json');
  await writeFile(oldReqFile, JSON.stringify({
    opId: oldOp, conversationId: f.conversationId, mode: 'idle', revision: boundaryId, text: '', images,
    dispatchJournal: 1, createdAt: oldAt.toISOString(), expiresAt: oldAt.toISOString(),
  }));
  await utimes(oldReqFile, oldAt, oldAt);
  await writeFile(f.below('receipts', oldOp + '.json'), JSON.stringify({ opId: oldOp, status: 'applied' }));
  await pruneCompletedOperations(f.cfg.state);
  assert.equal(existsSync(oldReqFile), false);
});

test('global fullyIdle:false boundary dispatches an ordinary message now and guards the same idle revision', async t => {
  const f = await makeGlobalFixture(t);
  const boundaryId = await f.addStop(false);
  const idleClaimKey = `idle-${f.conversationId}-${boundaryId}`;
  const trajectoryId = randomUUID();
  const model = 'gemini-4-neon-high';
  let lsRunState = 'RUN_STATE_RUNNING';
  const sends = [];

  const controls = createDesktopControls({
    env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:9876', ANTIGRAVITY_CSRF_TOKEN: 'local-authority-fixture' },
    readBackgroundRun: async () => ({ id: boundaryId }),
    async fetch(url, init) {
      const method = url.split('/').at(-1);
      if (method === 'GetConversation') {
        return Response.json({ conversation: { id: f.conversationId, state: { runState: lsRunState, updateTime: '2026-12-03T12:00:00Z' } } });
      }
      if (method === 'GetCascadeTrajectory') {
        return Response.json({ numTotalSteps: 4, trajectory: {
          cascadeId: f.conversationId, trajectoryId,
          steps: Array.from({ length: 4 }, () => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt: '2026-12-03T12:00:00Z' } })),
          executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: model } } }],
        } });
      }
      if (method === 'GetAvailableModels') {
        return Response.json({ response: { models: {
          [model]: { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_GEMINI_FIXTURE', recommended: true },
        } } });
      }
      assert.equal(method, 'SendUserCascadeMessage');
      sends.push(JSON.parse(init.body));
      return Response.json({});
    },
  });
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  const tick = () => idleTick(f.cfg, cli, () => assert.fail('must not spawn'), undefined, undefined, controls);

  const op1 = await f.queue('idle', boundaryId, '后台仍在运行');
  await tick();
  const accepted = await f.receipt(op1);
  assert.equal(accepted.status, 'accepted');
  assert.deepEqual(accepted.result, { userInputStep: 4 });
  assert.equal(sends[0].deliveryStrategy, 1);
  assert.deepEqual(sends[0].items, [{ text: '后台仍在运行' }]);
  lsRunState = 'RUN_STATE_IDLE';
  const op2 = await f.queue('idle', boundaryId, '重复提交');
  await tick();
  assert.equal((await f.receipt(op2)).status, 'state_changed');
  assert.equal(sends.length, 1);
  assert.equal(existsSync(f.below('claims', idleClaimKey)), true);
});

test('native_cancel immediately writes USER_CANCELED stopped boundary and rejects pending steer/queue ops when idle or after cancelling', async t => {
  const f = await makeGlobalFixture(t);
  const cli = { executable: 'unused.exe', idleTransport: 'native' };

  // Case 1: native_cancel returns runState='idle' immediately
  const started1 = randomUUID();
  await appendFile(f.below('events.jsonl'), JSON.stringify({
    id: started1, conversationId: f.conversationId, at: new Date().toISOString(), kind: 'started', invocation: 0,
  }) + '\n');
  const steer1 = await f.queue('steer', started1, '插队消息');
  const queue1 = await f.queue('queue', started1, '排队消息');
  const cancel1 = randomUUID();
  await writeFile(f.below('requests', cancel1 + '.json'), JSON.stringify({
    opId: cancel1, conversationId: f.conversationId, mode: 'native_cancel', revision: cancel1, text: '',
    stateToken: 'a'.repeat(64), dispatchJournal: 1,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }));
  const idleControls = {
    async handle() {
      return { status: 'accepted', dispatchedAt: new Date().toISOString(), result: { executionId: 'exec-1', runState: 'idle' } };
    },
  };
  await idleTick(f.cfg, cli, undefined, undefined, undefined, idleControls, { lane: 'write' });
  assert.equal((await f.receipt(cancel1)).status, 'accepted');
  assert.deepEqual(await f.receipt(steer1), { opId: steer1, status: 'state_changed', code: 'execution_changed' });
  assert.deepEqual(await f.receipt(queue1), { opId: queue1, status: 'state_changed', code: 'execution_changed' });
  const events1 = (await readFile(f.below('events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(events1.at(-1).kind, 'stopped');
  assert.equal(events1.at(-1).fullyIdle, true);
  assert.equal(events1.at(-1).terminationReason, 'USER_CANCELED');

  // Case 2: native_cancel returns runState='cancelling', followed by native_pending returning runState='idle'
  const started2 = randomUUID();
  await appendFile(f.below('events.jsonl'), JSON.stringify({
    id: started2, conversationId: f.conversationId, at: new Date().toISOString(), kind: 'started', invocation: 0,
  }) + '\n');
  const steer2 = await f.queue('steer', started2, '取消中挂起的插队');
  const cancel2 = randomUUID();
  await writeFile(f.below('requests', cancel2 + '.json'), JSON.stringify({
    opId: cancel2, conversationId: f.conversationId, mode: 'native_cancel', revision: cancel2, text: '',
    stateToken: 'b'.repeat(64), dispatchJournal: 1,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }));
  await idleTick(f.cfg, cli, undefined, undefined, undefined, {
    async handle() {
      return { status: 'accepted', dispatchedAt: new Date().toISOString(), result: { executionId: 'exec-2', runState: 'cancelling' } };
    },
  }, { lane: 'write' });
  // Still cancelling -> steer2 not rejected yet
  assert.equal(existsSync(f.below('receipts', steer2 + '.json')), false);

  const pendingOp = randomUUID();
  await writeFile(f.below('requests', pendingOp + '.json'), JSON.stringify({
    opId: pendingOp, conversationId: f.conversationId, mode: 'native_pending', revision: pendingOp, text: '',
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }));
  await idleTick(f.cfg, cli, undefined, undefined, undefined, {
    async handle() {
      return { status: 'applied', result: { runState: 'idle', stateToken: 'c'.repeat(64), interactions: [] } };
    },
  }, { lane: 'read' });
  assert.deepEqual(await f.receipt(steer2), { opId: steer2, status: 'state_changed', code: 'execution_changed' });
  const events2 = (await readFile(f.below('events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(events2.at(-1).kind, 'stopped');
  assert.equal(events2.at(-1).terminationReason, 'USER_CANCELED');
});

test('desktop manual stop without Stop hook heals via native_pending idle sync after settle window without racing fresh turns', async t => {
  const f = await makeGlobalFixture(t);
  const cli = { executable: 'unused.exe', idleTransport: 'native' };
  const baseTime = Date.now();
  const startedId = randomUUID();
  await appendFile(f.below('events.jsonl'), JSON.stringify({
    id: startedId, conversationId: f.conversationId, at: new Date(baseTime).toISOString(), kind: 'started', invocation: 0,
  }) + '\n');
  const steerId = await f.queue('steer', startedId, '桌面手动停止后的挂起插队');
  const controls = {
    async handle() {
      return { status: 'applied', result: { runState: 'idle', stateToken: 'd'.repeat(64), interactions: [] } };
    },
  };

  // Within the 2.5s settle guard: must NOT falsely synthesize stopped (avoids racing normal Stop hooks)
  const pollEarly = randomUUID();
  await writeFile(f.below('requests', pollEarly + '.json'), JSON.stringify({
    opId: pollEarly, conversationId: f.conversationId, mode: 'native_pending', revision: pollEarly, text: '',
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }));
  await idleTick(f.cfg, cli, undefined, undefined, undefined, controls, { lane: 'read', now: () => baseTime + 500 });
  assert.equal(existsSync(f.below('receipts', steerId + '.json')), false);

  // Past the 2.5s settle guard: synthesizes stopped(USER_CANCELED) and releases the stuck steer op
  const pollSettled = randomUUID();
  await writeFile(f.below('requests', pollSettled + '.json'), JSON.stringify({
    opId: pollSettled, conversationId: f.conversationId, mode: 'native_pending', revision: pollSettled, text: '',
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }));
  await idleTick(f.cfg, cli, undefined, undefined, undefined, controls, { lane: 'read', now: () => baseTime + 3_000 });
  assert.deepEqual(await f.receipt(steerId), { opId: steerId, status: 'state_changed', code: 'execution_changed' });
  const events = (await readFile(f.below('events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(events.at(-1).kind, 'stopped');
  assert.equal(events.at(-1).fullyIdle, true);
  assert.equal(events.at(-1).terminationReason, 'USER_CANCELED');
});

async function queueFixture(t, { keepMarker, loseDeleteReply, changeAfterDelete, failSend } = {}) {
  const f = await makeGlobalFixture(t);
  const brainRoot = path.join(f.root, 'brain');
  const folder = path.join(brainRoot, f.conversationId, '.system_generated', 'messages');
  const messageId = randomUUID(), trajectoryId = randomUUID();
  const marker = path.join(folder, 'undelivered', messageId);
  const file = path.join(folder, messageId + '.json');
  const calls = [];
  let count = 0;
  const controls = createDesktopControls({
    env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:9876', ANTIGRAVITY_CSRF_TOKEN: 'fixture' },
    async fetch(url, init) {
      const method = url.split('/').at(-1);
      const body = JSON.parse(init.body);
      if (method === 'GetConversation') return Response.json({ conversation: {
        id: f.conversationId, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T12:00:00Z' },
      } });
      if (method === 'GetCascadeTrajectory') return Response.json({ numTotalSteps: count, trajectory: {
        cascadeId: f.conversationId, trajectoryId, executorMetadatas: [{ cascadeConfig: {
          plannerConfig: { planModel: 'MODEL_GEMINI_FIXTURE', modelName: 'gemini-4-neon-high' },
        } }],
      } });
      if (method === 'GetAvailableModels') return Response.json({ response: { models: {
        'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_GEMINI_FIXTURE', recommended: true },
      } } });
      if (['GetUserSettings', 'GetUserStatus'].includes(method)) return Response.json({});
      calls.push({ method, body });
      if (method === 'DeleteAgentMessage') {
        if (!keepMarker) await unlink(marker);
        if (changeAfterDelete) count++;
        if (loseDeleteReply) throw Error('interrupted');
      }
      if (method === 'SendUserCascadeMessage' && failSend) return new Response(null, { status: 400 });
      return Response.json({});
    },
  });
  const tick = () => idleTick(f.cfg, { idleTransport: 'native' }, undefined, undefined, undefined, controls, { brainRoot });
  const control = async (mode, data = {}) => {
    const opId = randomUUID();
    await writeFile(f.below('requests', opId + '.json'), JSON.stringify({
      opId, mode, revision: opId, conversationId: f.conversationId, text: '', dispatchJournal: 1,
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30000).toISOString(), ...data,
    }));
    await tick();
    return f.receipt(opId);
  };
  const update = (targetOpId, action) => control('native_queue_update', { targetOpId, action });
  const native = async () => {
    const revision = await f.addStop(false);
    const target = await f.queue('idle', revision, 'fixture');
    await mkdir(path.dirname(marker), { recursive: true });
    await writeFile(marker, '');
    const timestamp = new Date().toISOString();
    const inner = Buffer.concat([Buffer.from([18, 7]), Buffer.from('fixture'), Buffer.from([154, 1, 36]), Buffer.from(target)]);
    const stepPayload = Buffer.concat([Buffer.from([154, 1, inner.length]), inner]).toString('base64');
    await writeFile(file, JSON.stringify({ sender: 'user', recipient: f.conversationId, id: messageId,
      timestamp, deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE', stepPayload }));
    await writeFile(f.below('receipts', target + '.json'), JSON.stringify({ opId: target, status: 'accepted', dispatchedAt: timestamp }));
    const idleClaim = f.below('claims', 'idle-' + f.conversationId + '-' + revision);
    await writeFile(idleClaim, '');
    return { target, idleClaim };
  };
  return { ...f, tick, calls, native, control, update, marker, file, messageId };
}

test('recovers a legacy native wait by client ID and promotes exactly once, with no new message content', async t => {
  const f = await queueFixture(t);
  const { target } = await f.native();
  const pending = await f.control('native_pending');
  assert.deepEqual(pending.result.waitingDelivery, [{ opId: target, preview: 'fixture', hasImages: false }]);
  assert.equal((await f.update(target, 'send_now')).status, 'applied');
  assert.equal((await f.receipt(target)).status, 'accepted');
  assert.deepEqual(f.calls.map(row => row.method), ['DeleteAgentMessage', 'SendUserCascadeMessage']);
  assert.deepEqual(f.calls[0].body, { recipient: f.conversationId, messageId: f.messageId });
  assert.equal(f.calls[1].body.clientMessageId, target);
  assert.equal(f.calls[1].body.deliveryStrategy, 1);
  assert.deepEqual(f.calls[1].body.items, [{ text: 'fixture' }]);
  assert.equal((await f.update(target, 'send_now')).status, 'state_changed');
  assert.equal(f.calls.length, 2);
});

test('cancelling a legacy native wait releases the idle revision without stopping a task', async t => {
  const f = await queueFixture(t);
  const { target, idleClaim } = await f.native();
  assert.equal((await f.update(target, 'cancel')).status, 'applied');
  assert.deepEqual(f.calls.map(row => row.method), ['DeleteAgentMessage']);
  assert.equal((await f.receipt(target)).code, 'queue_cancelled');
  assert.equal(existsSync(idleClaim), false);
  assert.equal((await f.update(target, 'send_now')).status, 'state_changed');
});

test('rejects foreign recipients, non-user messages, malformed wire fields, and an already consumed marker', async t => {
  const f = await queueFixture(t);
  const { target } = await f.native();
  const good = JSON.parse(await readFile(f.file, 'utf8'));
  for (const overrides of [{ recipient: randomUUID() }, { sender: 'agent' }, { deliveryStrategy: 1 },
    { stepPayload: Buffer.from(target).toString('base64') }, { stepPayload: 'mgH//////w8=' }]) {
    await writeFile(f.file, JSON.stringify({ ...good, ...overrides }));
    assert.equal((await f.update(target, 'send_now')).status, 'state_changed');
  }
  await writeFile(f.file, JSON.stringify(good));
  await unlink(f.marker);
  assert.equal((await f.update(target, 'cancel')).status, 'state_changed');
  assert.deepEqual(f.calls, []);
});

test('never sends after an ambiguous withdrawal or a concurrent native step', async t => {
  for (const options of [{ keepMarker: true }, { loseDeleteReply: true }, { changeAfterDelete: true }]) {
    const f = await queueFixture(t, options);
    const { target } = await f.native();
    assert.equal((await f.update(target, 'send_now')).status, 'unknown');
    await f.update(target, 'send_now');
    assert.deepEqual(f.calls.map(row => row.method), ['DeleteAgentMessage']);
  }
});

test('reports definite failure after a withdrawal and retains the original request without replay', async t => {
  const f = await queueFixture(t, { failSend: true });
  const { target } = await f.native();
  assert.equal((await f.update(target, 'send_now')).code, 'queue_removed_send_failed');
  assert.equal((await f.receipt(target)).status, 'failed');
  assert.equal(JSON.parse(await readFile(f.below('requests', target + '.json'), 'utf8')).text, 'fixture');
  await f.tick();
  assert.equal(f.calls.length, 2);
});

test('fences an explicit queue before normal dispatch for promotion or cancellation', async t => {
  for (const action of ['cancel', 'send_now']) {
    const f = await queueFixture(t);
    const target = await f.queue('queue', await f.addStop(true), 'fixture');
    assert.equal((await f.update(target, action)).status, 'applied');
    await f.tick();
    assert.equal((await f.update(target, action)).status, 'state_changed');
    assert.equal(f.calls.length, action === 'cancel' ? 0 : 1);
    assert.equal((await f.receipt(target)).status, action === 'cancel' ? 'failed' : 'accepted');
    if (action === 'send_now') assert.equal(f.calls[0].body.deliveryStrategy, 1);
  }
});

test('explicit queue during background execution uses native idle wait without blocking immediate input', async t => {
  const f = await queueFixture(t);
  const boundary = await f.addStop(false);
  const queued = await f.queue('queue', boundary, 'later');
  await f.tick();
  const immediate = await f.queue('idle', boundary, 'now');
  await f.tick();
  assert.equal((await f.receipt(queued)).status, 'accepted');
  assert.equal((await f.receipt(immediate)).status, 'accepted');
  assert.deepEqual(f.calls.map(({ body }) => body.deliveryStrategy), [2, 1]);
});
