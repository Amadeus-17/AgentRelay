import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PassThrough } from 'node:stream';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseWslConfiguration, readRuntimeConfiguration, wslIdentity, wslViewKey } from './wsl-config.js';
import { JsonLineDecoder } from './wsl-protocol.js';
import { WslOperations } from './wsl-operations.js';
import { WslClient, wslPrefix } from './wsl-client.js';
import { startWslWorker } from './wsl-worker.js';
import { ClaudeRuntimeManager } from './runtime.js';
import { ClaudeManager } from './manager.js';
import { ClaudeProcess } from './process.js';
import type { ClaudeOperation, ClaudeStatus } from '../../../shared/claude.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrelay-wsl-'));
  const project = path.join(root, '项目 with spaces'), home = path.join(root, 'home'), claudeHome = path.join(home, '.claude');
  const data = path.join(root, 'windows-data');
  for (const folder of [project, path.join(claudeHome, 'sessions'), path.join(data, 'claude')]) await fs.mkdir(folder, { recursive: true });
  const config = parseWslConfiguration({ runtime: 'wsl', enabled: true,
    wsl: { distribution: 'Ubuntu Test', user: os.userInfo().username }, proxy: 'http://127.0.0.1:7890',
    projects: [{ id: 'project', name: '测试项目', cwd: project }], defaultPermissionMode: 'default' });
  const save = async () => fs.writeFile(path.join(data, 'claude', 'config.json'), JSON.stringify(config));
  await save();
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  return { root, project, home, claudeHome, data, config, save };
}

async function fakeGuard(f: Awaited<ReturnType<typeof fixture>>, script: string, options: { checkExit?: number; checkLog?: string } = {}) {
  const guard = path.join(f.home, '.local', 'libexec', 'claude-monocloud-netns');
  const entry = path.join(f.home, '.local', 'bin', 'claude');
  const proxy = path.join(f.home, '.config', 'agentrelay', 'claude-cli-proxy');
  for (const file of [guard, entry, proxy]) await fs.mkdir(path.dirname(file), { recursive: true });
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const bubblewrap = await fs.access('/usr/bin/bwrap').then(() => true, () => false);
  const sandbox = bubblewrap ? '/usr/bin/bwrap --unshare-net --unshare-pid --die-with-parent --dev-bind / / --proc /proc -- ' : '';
  const log = options.checkLog ? `echo probe >> ${quote(options.checkLog)}; ` : '';
  await fs.writeFile(guard, `#!/bin/sh\nif [ "$#" = 1 ] && [ "$1" = --network-check ]; then ${log}exit ${options.checkExit ?? 0}; fi\nexec ${sandbox}${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o700 });
  await fs.symlink(guard, entry);
  await fs.writeFile(proxy, 'http://127.0.0.1:7890\n', { mode: 0o600 });
  return guard;
}
const receipt = (opId: string, conversationId: string | null = null): ClaudeOperation =>
  ({ provider: 'claude', opId, conversationId, kind: 'send', status: 'accepted', createdAt: new Date().toISOString() });

function realWorker(f: Awaited<ReturnType<typeof fixture>>, config = f.config, identity = wslIdentity(f.data, config)) {
  const worker = fileURLToPath(new URL('./wsl-worker.ts', import.meta.url));
  const loader = fileURLToPath(new URL('../../../../node_modules/tsx/dist/loader.mjs', import.meta.url));
  const bootstrap = `const {startWslWorker}=await import(process.argv[2]);
const worker=startWslWorker({input:process.stdin,output:process.stdout,homeForTest:process.argv[3],finish:code=>{process.stdin.pause();process.stdout.end(()=>process.exit(code));}});
for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.once(signal,()=>void worker.close().then(()=>process.exit(0),()=>process.exit(1)));`;
  return new WslClient(config, identity, { commandForTest: {
    command: process.execPath, args: ['--import', loader, '--input-type=module', '--eval', bootstrap, 'agentrelay-test-bootstrap', worker, f.home],
  }, requestTimeoutMs: 10_000, closeTimeoutMs: 5000 });
}

describe.skipIf(process.platform !== 'linux')('WSL configuration and framing', () => {
  it('keeps Linux path case, non-ASCII and spaces, with explicit distro/user argv', async () => {
    const f = await fixture();
    const upper = { ...f.config.projects[0]!, id: 'upper', cwd: '/home/user/Project' };
    const lower = { ...upper, id: 'lower', cwd: '/home/user/project' };
    expect(parseWslConfiguration({ ...f.config, projects: [upper, lower] }).projects).toHaveLength(2);
    expect(wslPrefix(f.config)).toEqual(['--distribution', 'Ubuntu Test', '--user', os.userInfo().username, '--cd', '/', '--exec']);
    expect(wslIdentity(f.data, f.config)).not.toBe(wslIdentity(f.data, { ...f.config, wsl: { ...f.config.wsl, distribution: 'Debian' } }));
    expect((await readRuntimeConfiguration(f.data)).runtime).toBe('wsl');
  });
  it('rejects Windows programs, ambiguous identities and traversal without interpreting shell characters', async () => {
    const f = await fixture();
    for (const value of ['C:\\work', '~/work', '/work/../other', '/work\\other', '/tmp/line\nbreak']) {
      expect(() => parseWslConfiguration({ ...f.config, projects: [{ id: 'p', cwd: value }] })).toThrow();
    }
    expect(() => parseWslConfiguration({ ...f.config, executable: '/mnt/c/claude.exe' })).toThrow();
    expect(() => parseWslConfiguration({ ...f.config, wsl: { distribution: 'Ubuntu', user: '' } })).toThrow();
    expect(parseWslConfiguration({ ...f.config, executable: '/home/user/a$(ignored);literal' }).executable).toContain('$(ignored)');
  });
  it('decodes split UTF-8 and rejects oversized/malformed frames', () => {
    const values: unknown[] = [], decoder = new JsonLineDecoder(128, value => values.push(value));
    const bytes = Buffer.from('{"text":"你好"}\n');
    decoder.push(bytes.subarray(0, 11)); decoder.push(bytes.subarray(11));
    expect(values).toEqual([{ text: '你好' }]);
    expect(() => new JsonLineDecoder(4, () => {}).push(Buffer.from('12345'))).toThrow();
    expect(() => decoder.push(Buffer.from('not JSON\n'))).toThrow();
  });
});

describe.skipIf(process.platform !== 'linux')('WSL durable operation receipts', () => {
  it('persists uncertainty before a lost response and never replays on retry or restart', async () => {
    const f = await fixture(), dir = path.join(f.data, 'journal'), store = new WslOperations(dir), opId = randomUUID(), target = randomUUID();
    let sends = 0;
    const dispatch = async () => {
      sends++;
      const persisted = JSON.parse(await fs.readFile(path.join(dir, opId + '.json'), 'utf8'));
      expect(persisted.receipt.status).toBe('unknown');
      throw new Error('Lost reply after the CLI read the message');
    };
    const input = { opId, text: 'only my message' };
    expect((await store.run('runtime-a', 'send', target, input, dispatch)).status).toBe('unknown');
    expect((await new WslOperations(dir).run('runtime-a', 'send', target, input, dispatch)).status).toBe('unknown');
    expect(sends).toBe(1);
    expect((await store.get(opId, 'runtime-a', async () => receipt(opId, target)))?.status).toBe('accepted');
    expect((await store.get(opId))?.status).toBe('accepted');
    const saved = await fs.readFile(path.join(dir, opId + '.json'), 'utf8');
    expect(saved).not.toContain('only my message');
  });
  it('cannot reuse an intent in another WSL home or refresh it from another runtime', async () => {
    const f = await fixture(), store = new WslOperations(path.join(f.data, 'journal')), opId = randomUUID(), target = randomUUID();
    const input = { opId, text: 'Hello' };
    await store.run('old-home', 'send', target, input, async () => { throw new Error('unknown'); });
    let queried = false;
    await store.get(opId, 'new-home', async () => { queried = true; return receipt(opId, target); });
    expect(queried).toBe(false);
    await expect(store.run('new-home', 'send', target, input, async () => receipt(opId, target))).rejects.toMatchObject({ code: 'operation_conflict' });
  });
});

describe.skipIf(process.platform !== 'linux')('Linux WSL helper integration (synthetic CLI)', () => {
  it.each(['configured raw binary', 'rewritten default link', 'failed network check'] as const)(
    'refuses create, send and ClaudeProcess.start with zero spawns after a %s', async scenario => {
      const f = await fixture(), sessionId = randomUUID();
      const raw = path.join(f.home, '.local', 'share', 'claude', 'versions', '0.0.0');
      await fs.mkdir(path.dirname(raw), { recursive: true });
      await fs.writeFile(raw, '#!/bin/sh\nexit 91\n', { mode: 0o700 });
      const failing = scenario === 'failed network check';
      const checks = path.join(f.root, 'checks');
      const guard = await fakeGuard(f, raw, { checkExit: failing ? 69 : 0, checkLog: checks });
      if (scenario === 'rewritten default link') {
        const entry = path.join(f.home, '.local', 'bin', 'claude');
        await fs.unlink(entry);
        await fs.symlink(raw, entry);
      }
      const history = path.join(f.claudeHome, 'projects', 'synthetic', sessionId + '.jsonl');
      await fs.mkdir(path.dirname(history), { recursive: true });
      await fs.writeFile(history, JSON.stringify({ type: 'user', sessionId, cwd: f.project, uuid: randomUUID(),
        timestamp: new Date().toISOString(), message: { role: 'user', content: 'history fixture' } }) + '\n');
      const spawnForTest = vi.fn((): never => { throw new Error('Unexpected Claude spawn'); });
      const command = scenario === 'configured raw binary' ? raw : guard;
      const config = { enabled: true, claudeHome: f.claudeHome, wslHome: f.home, proxy: 'http://127.0.0.1:7890',
        projects: f.config.projects, executable: command, defaultPermissionMode: 'default' as const };
      const manager = new ClaudeManager(f.data, { poll: false, loadConfig: async () => config,
        processFactory: options => new ClaudeProcess({ ...options, spawnForTest }) });
      onTestFinished(() => manager.close());
      const code = failing ? 'proxy_unavailable' : 'claude_isolation_required';
      expect(await manager.create({ opId: randomUUID(), projectId: 'project', text: 'synthetic create' }))
        .toMatchObject({ status: 'failed', error: { code } });
      expect(await manager.send(sessionId, { opId: randomUUID(), text: 'synthetic send', handoffConfirmed: true }))
        .toMatchObject({ status: 'failed', error: { code } });
      const direct = new ClaudeProcess({ command, network: config, sessionId, cwd: f.project, resume: true,
        permissionMode: 'default', claudeHome: f.claudeHome, onMessage: () => {}, onExit: () => {}, spawnForTest });
      await expect(direct.start()).rejects.toMatchObject({ code });
      expect(spawnForTest).not.toHaveBeenCalled();
      const probes = await fs.readFile(checks, 'utf8').catch(() => '');
      expect(probes).toBe(failing ? 'probe\n'.repeat(3) : '');
    });

  it('deduplicates status probes without reusing the result when starting a new turn', async () => {
    const f = await fixture(), checks = path.join(f.root, 'checks');
    const original = await fakeGuard(f, path.join(f.root, 'fixture.mjs'), { checkLog: checks });
    const config = { enabled: true, claudeHome: f.claudeHome, wslHome: f.home, proxy: 'http://127.0.0.1:7890',
      projects: f.config.projects, defaultPermissionMode: 'default' as const };
    const spawnForTest = vi.fn((): never => { throw new Error('Unexpected Claude spawn'); });
    const manager = new ClaudeManager(f.data, { poll: false, loadConfig: async () => config,
      processFactory: options => new ClaudeProcess({ ...options, spawnForTest }) });
    onTestFinished(() => manager.close());
    expect((await Promise.all([manager.status(), manager.status()])).map(status => status.status)).toEqual(['ready', 'ready']);
    expect(await fs.readFile(checks, 'utf8')).toBe('probe\n');
    await fs.writeFile(original, '#!/bin/sh\nexit 69\n');
    expect((await manager.status()).status).toBe('ready');
    expect(await manager.create({ opId: randomUUID(), projectId: 'project', text: 'synthetic new turn' }))
      .toMatchObject({ status: 'failed', error: { code: 'proxy_unavailable' } });
    expect(spawnForTest).not.toHaveBeenCalled();
  });

  it.each(['unisolated', 'offline', 'ready'] as const)('runs the actual login entry against an %s fixture', async scenario => {
    const f = await fixture(), checks = path.join(f.root, 'checks'), calls = path.join(f.root, 'auth-spawn');
    const raw = path.join(f.root, 'fake-raw');
    await fs.writeFile(raw, '#!/bin/sh\nexit 91\n', { mode: 0o700 });
    const guard = await fakeGuard(f, raw, { checkExit: scenario === 'offline' ? 69 : 0, checkLog: checks });
    const preload = `import {createRequire,syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import {writeFileSync} from 'node:fs';
const require=createRequire(${JSON.stringify(path.join(f.root, 'preload.cjs'))});
const os=require('node:os'), userInfo=os.userInfo;
os.userInfo=()=>({...userInfo(),homedir:${JSON.stringify(f.home)}});
require('node:child_process').spawn=(command,args,options)=>{
  writeFileSync(${JSON.stringify(calls)},JSON.stringify({command,args,proxy:options.env.HTTPS_PROXY}));
  const child=new EventEmitter(); queueMicrotask(()=>child.emit('exit',0)); return child;
};
syncBuiltinESMExports();`;
    const loader = fileURLToPath(new URL('../../../../node_modules/tsx/dist/loader.mjs', import.meta.url));
    const entry = fileURLToPath(new URL('./login.ts', import.meta.url));
    const outcome = promisify(execFile)(process.execPath, ['--import', loader, '--import', 'data:text/javascript,' + encodeURIComponent(preload),
      entry, JSON.stringify({ ...f.config, executable: scenario === 'unisolated' ? raw : guard })], { timeout: 5000 });
    if (scenario === 'ready') {
      await outcome;
      expect(JSON.parse(await fs.readFile(calls, 'utf8'))).toEqual({ command: guard, args: ['auth', 'login'], proxy: f.config.proxy });
    } else {
      await expect(outcome).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(scenario === 'offline' ? '代理不可用' : '未经网络隔离') });
      await expect(fs.stat(calls)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(await fs.readFile(checks, 'utf8').catch(() => '')).toBe(scenario === 'unisolated' ? '' : 'probe\n');
  });

  it('status and configure never invoke the Claude model or mix diagnostics into a user message', async () => {
    const f = await fixture(), marker = path.join(f.project, 'started.txt');
    const fake = path.join(f.root, 'claude.mjs');
    await fs.writeFile(fake, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'should not start');`);
    await fakeGuard(f, fake);
    const client = realWorker(f);
    onTestFinished(() => client.close().catch(() => {}));
    expect(await client.request<ClaudeStatus>('status')).toMatchObject({ status: 'ready' });
    await client.request('configure', [{ ...f.config, executable: fake }]);
    expect(await client.request<ClaudeStatus>('status')).toMatchObject({ status: 'offline', message: expect.stringContaining('未经网络隔离') });
    await client.request('configure', [{ ...f.config, defaultPermissionMode: 'plan' }]);
    expect(await fs.stat(marker).then(() => true, () => false)).toBe(false);
    await client.close();
  });
  it('resumes the exact persisted Desktop session, sends only user text, reads Linux files, then releases it', async () => {
    const f = await fixture(), id = randomUUID(), first = randomUUID();
    const directory = path.join(f.claudeHome, 'projects', 'synthetic-project');
    await fs.mkdir(directory, { recursive: true });
    const history = path.join(directory, id + '.jsonl');
    await fs.writeFile(history, JSON.stringify({ type: 'user', sessionId: id, uuid: first, parentUuid: null,
      cwd: f.project, timestamp: new Date().toISOString(), message: { role: 'user', content: '桌面已有任务' } }) + '\n');
    const capture = path.join(f.project, 'capture.json');
    const fake = path.join(f.root, 'claude.mjs');
    await fs.writeFile(fake, `import fs from 'node:fs'; import readline from 'node:readline'; import {randomUUID} from 'node:crypto';
const reply = value => process.stdout.write(JSON.stringify(value)+'\\n');
const io = readline.createInterface({input:process.stdin});
io.on('line', line => { const frame=JSON.parse(line);
 if(frame.type==='control_request'){ reply({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{}}}); return; }
 if(frame.type==='user'){
  fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({argv:process.argv.slice(2),frame,cwd:process.cwd()}));
  const user={...frame,sessionId:${JSON.stringify(id)},uuid:randomUUID(),parentUuid:${JSON.stringify(first)},cwd:process.cwd(),timestamp:new Date().toISOString()};
  const assistant={type:'assistant',sessionId:${JSON.stringify(id)},uuid:randomUUID(),parentUuid:user.uuid,cwd:process.cwd(),timestamp:new Date().toISOString(),message:{role:'assistant',content:'已从手机继续'}};
  fs.appendFileSync(${JSON.stringify(history)},JSON.stringify(user)+'\\n'+JSON.stringify(assistant)+'\\n');
  reply(user);reply(assistant);reply({type:'result',is_error:false,usage:{}});
 }
}); io.on('close',()=>process.exit(0));`);
    await fakeGuard(f, fake);
    await fs.writeFile(path.join(f.project, 'code.ts'), 'export const message = "Linux project";');
    const client = realWorker(f);
    onTestFinished(() => client.close().catch(() => {}));
    const list = await client.request<{ data: Array<{ id: string }> }>('list', [30]);
    expect(list.data.map(value => value.id)).toContain(id);
    const text = '继续这个任务；printf 是我的普通文本，原样保留';
    const result = await client.request<ClaudeOperation>('send', [id, { opId: randomUUID(), text, handoffConfirmed: true }]);
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'accepted', conversationId: id });
    await expect.poll(async () => fs.readFile(capture, 'utf8').then(JSON.parse).catch(() => null)).not.toBeNull();
    const captured = JSON.parse(await fs.readFile(capture, 'utf8'));
    expect(captured.argv).toContain('--resume=' + id);
    expect(captured.frame.message.content).toEqual([{ type: 'text', text }]);
    expect(captured.cwd).toBe(f.project);
    await client.request('configure', [{ ...f.config, projects: [...f.config.projects, { id: 'missing', name: 'Missing', cwd: path.join(f.root, 'unavailable') }] }]);
    expect((await client.request<ClaudeStatus>('status')).message).toContain('1 个不可用的项目');
    expect(await client.request('file', [id, 'code.ts'])).toMatchObject({ text: 'export const message = "Linux project";' });
    await expect(client.request('file', [id, '../outside.txt'])).rejects.toMatchObject({ code: 'file_outside_project' });
    await expect.poll(async () => (await client.request<{ conversation: { canRelease?: boolean } }>('history', [id, 40])).conversation.canRelease).toBe(true);
    expect(await client.request('release', [id, { opId: randomUUID() }])).toMatchObject({ status: 'applied', conversationId: id });
    expect(await client.request('history', [id, 40])).toMatchObject({ conversation: { requiresHandoff: true, canRelease: false } });
    const persisted = await fs.readFile(history, 'utf8');
    expect(persisted).toContain('已从手机继续');
    expect(persisted).toContain(text);
    await client.close();
  });

  it('does not launch the synthetic CLI while the original session is held by another Linux process', async () => {
    const f = await fixture(), id = randomUUID(), opId = randomUUID();
    const directory = path.join(f.claudeHome, 'projects', 'synthetic-project');
    await fs.mkdir(directory, { recursive: true });
    const history = path.join(directory, id + '.jsonl');
    const original = JSON.stringify({ type: 'user', sessionId: id, uuid: randomUUID(), cwd: f.project,
      timestamp: new Date().toISOString(), message: { role: 'user', content: 'Original fixture' } }) + '\n';
    await fs.writeFile(history, original);
    const stat = await fs.readFile('/proc/self/stat', 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19];
    const info = { pid: process.pid, sessionId: id, entrypoint: 'claude-desktop', status: 'busy', procStart };
    const marker = path.join(f.claudeHome, 'sessions', `${process.pid}.json`);
    await fs.writeFile(marker, JSON.stringify(info));
    const capture = path.join(f.root, 'spawn-marker');
    const fake = path.join(f.root, 'cli-fixture.mjs');
    await fs.writeFile(fake, `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(capture)},'unexpected start');`);
    await fakeGuard(f, fake);
    const client = realWorker(f);
    onTestFinished(() => client.close().catch(() => {}));
    const input = { opId, text: 'No model calls', handoffConfirmed: true };
    expect(await client.request('send', [id, input])).toMatchObject({ status: 'failed', error: { code: 'conversation_open_elsewhere' } });
    expect(await client.request('getOperation', [opId])).toMatchObject({ status: 'failed', error: { code: 'conversation_open_elsewhere' } });
    expect(await fs.readFile(history, 'utf8')).toBe(original);
    expect(JSON.parse(await fs.readFile(marker, 'utf8'))).toEqual(info);
    await expect(fs.stat(capture)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(f.claudeHome, 'agentrelay-locks', id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await client.close();
  });
  it('rejects mismatched Linux users and never exposes arbitrary command dispatch', async () => {
    const f = await fixture(), input = new PassThrough(), output = new PassThrough();
    const records: unknown[] = [], finished: number[] = [];
    const decoder = new JsonLineDecoder(1024 * 1024, value => records.push(value));
    output.on('data', chunk => decoder.push(chunk));
    const worker = startWslWorker({ input, output, finish: code => { finished.push(code); }, homeForTest: f.home, userForTest: 'different-user' });
    input.write(JSON.stringify({ v: 1, id: '1', method: 'initialize', params: [{ installationId: 'a'.repeat(64), config: f.config }] }) + '\n');
    await expect.poll(() => records.length).toBe(1);
    expect(records[0]).toMatchObject({ error: { code: 'wsl_user_mismatch', definite: true } });
    input.write(JSON.stringify({ v: 1, id: '2', method: 'exec', params: ['whoami'] }) + '\n');
    await expect.poll(() => finished.length).toBeGreaterThan(0);
    await worker.close(); input.destroy(); output.destroy();
  });
});

describe.skipIf(process.platform !== 'linux')('runtime facade', () => {
  it('stale mobile runtime keys are rejected before WSL dispatch; disabled WSL never starts', async () => {
    const f = await fixture();
    let created = 0, dispatched = 0;
    const manager = new ClaudeRuntimeManager(f.data, { poll: false, wslFactoryForTest: () => {
      created++;
      return { isAlive: true, request: async (method: string) => {
        dispatched++; if (method === 'status') return { provider: 'claude', status: 'ready', capabilities: {}, defaultPermissionMode: 'default' };
        throw new Error('Unexpected mutation');
      }, close: async () => {} } as unknown as WslClient;
    } });
    onTestFinished(() => manager.close());
    f.config.enabled = false; await f.save();
    expect((await manager.status()).status).toBe('unconfigured'); expect(created).toBe(0);
    f.config.enabled = true; await f.save();
    const status = await manager.status();
    expect(status.runtime?.label).toContain('Ubuntu Test');
    const before = dispatched;
    await expect(manager.send(randomUUID(), { opId: randomUUID(), text: 'hello', runtimeKey: 'old-runtime' })).rejects.toMatchObject({ code: 'configuration_changed' });
    expect(dispatched).toBe(before);
  });
});


describe.skipIf(process.platform !== 'linux')('WSL concurrency and recovery guards', () => {
  it('does not block an operation status read behind a pending model dispatch', async () => {
    const f = await fixture(), store = new WslOperations(path.join(f.data, 'journal')), opId = randomUUID(), target = randomUUID();
    let finish!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const pending = store.run('runtime', 'send', target, { opId, text: 'hello' }, async () => {
      entered(); await wait; return receipt(opId, target);
    });
    await ready;
    expect((await store.get(opId))?.status).toBe('unknown');
    finish(); expect((await pending).status).toBe('accepted');
  });
  it('recovers a no-PID spawn failure without waiting for an exit event that never arrives', async () => {
    const f = await fixture(), client = new WslClient(f.config, wslIdentity(f.data, f.config), {
      commandForTest: { command: path.join(f.root, 'does-not-exist'), args: [] }, closeTimeoutMs: 100,
    });
    await expect(client.request('status')).rejects.toMatchObject({ code: 'wsl_initialize_failed' });
    expect(client.hasExited).toBe(true);
    await client.close();
  });
  it('checks the expected runtime inside the worker after an in-flight journal crosses configure', async () => {
    const f = await fixture();
    let continueDispatch!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { continueDispatch = resolve; });
    const original = WslOperations.prototype.run;
    const hook = vi.spyOn(WslOperations.prototype, 'run').mockImplementation(function (...args) {
      const [key, kind, id, input, dispatch] = args;
      return original.call(this, key, kind, id, input, async () => { entered(); await wait; return dispatch(); });
    });
    onTestFinished(() => hook.mockRestore());
    const manager = new ClaudeRuntimeManager(f.data, { poll: false, wslFactoryForTest: (config, id) => realWorker(f, config, id) });
    onTestFinished(() => manager.close().catch(() => {}));
    const firstStatus = await manager.status();
    const opId = randomUUID();
    // The dispatch is held after the durable host intent was recorded for A.
    const pending = manager.create({ opId, projectId: 'project', text: 'must not reach runtime B', runtimeKey: firstStatus.runtime?.key });
    await ready;
    f.config.executable = path.join(f.home, '.local', 'libexec', 'claude-monocloud-netns'); await f.save();
    const secondStatus = await manager.status();
    expect(secondStatus.runtime?.key).not.toBe(firstStatus.runtime?.key);
    continueDispatch();
    expect(await pending).toMatchObject({ status: 'failed', error: { code: 'configuration_changed' } });
    expect(await manager.getOperation(opId)).toMatchObject({ status: 'failed', error: { code: 'configuration_changed' } });
    await manager.close();
  });
  it('requires bridge runtime identity even when the phone did not supply one', async () => {
    const f = await fixture(), client = realWorker(f), firstKey = wslViewKey(wslIdentity(f.data, f.config), f.config);
    onTestFinished(() => client.close().catch(() => {}));
    await client.request('status');
    await client.request('configure', [{ ...f.config, executable: path.join(f.home, '.local', 'libexec', 'claude-monocloud-netns') }]);
    await expect(client.request('create', [{ opId: randomUUID(), projectId: 'project', text: 'should not run' }], firstKey))
      .rejects.toMatchObject({ code: 'configuration_changed' });
    await expect(client.request('history', [randomUUID(), 40], firstKey)).rejects.toMatchObject({ code: 'configuration_changed' });
    await client.close();
  });
  it('does not reuse a native intent ID after switching to WSL', async () => {
    const f = await fixture(), opId = randomUUID();
    await fs.mkdir(path.join(f.data, 'claude', 'operations'));
    await fs.writeFile(path.join(f.data, 'claude', 'operations', opId + '.json'), JSON.stringify({ receipt: receipt(opId) }));
    let dispatched = 0;
    const manager = new ClaudeRuntimeManager(f.data, { poll: false, wslFactoryForTest: () => ({
      hasExited: false, request: async () => { dispatched++; }, close: async () => {},
    }) as unknown as WslClient });
    onTestFinished(() => manager.close());
    await expect(manager.create({ opId, projectId: 'project', text: 'no duplicate' })).rejects.toMatchObject({ code: 'operation_conflict' });
    expect(dispatched).toBe(0);
  });
});
