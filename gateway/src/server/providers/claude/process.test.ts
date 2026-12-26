import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server, type AddressInfo } from 'node:net';
import { afterEach, expect, test, vi } from 'vitest';
import { ClaudeProcess } from './process.js';

const directories: string[] = [];
const processes: ClaudeProcess[] = [];
const proxies: Server[] = [];
const sessionId = '10000000-0000-4000-8000-000000000001';

async function fixture(mode = 'normal', overrides: Partial<ConstructorParameters<typeof ClaudeProcess>[0]> = {}) {
  const proxy = createServer(socket => socket.end());
  await new Promise<void>(resolve => { proxy.listen(0, '127.0.0.1', resolve); });
  proxies.push(proxy);
  const directory = await mkdtemp(path.join(tmpdir(), 'agentrelay-claude-process-'));
  directories.push(directory);
  const file = path.join(directory, 'fake-cli.mjs');
  await writeFile(file, `
import {createInterface} from 'node:readline';
const mode=process.argv[2];
const emit=value=>process.stdout.write(JSON.stringify(value)+'\\n');
const input=createInterface({input:process.stdin});
input.on('line',line=>{
  const raw=JSON.parse(line);
  if(raw.type==='control_request') {
    if(mode==='no-init' && raw.request.subtype==='initialize') return;
    if(mode==='no-interrupt' && raw.request.subtype==='interrupt') return;
    const response = mode !== 'models' ? {} : raw.request.subtype === 'initialize'
      ? {models:[{value:'opus',resolvedModel:'claude-opus-5-6',displayName:'Opus 5.6'}],account:{email:'private'}}
      : {applied:{model:'claude-opus-5-5',effort:'high'},effective:{secret:'test-only'}};
    emit({type:'control_response',response:{subtype:'success',request_id:raw.request_id,response}});
    if(raw.request.subtype==='initialize') emit({type:'system',subtype:'init',args:process.argv.slice(3),pid:process.pid,
      proxy:process.env.HTTPS_PROXY, proxyHttp:process.env.http_proxy, noProxy:process.env.NO_PROXY});
    else if(raw.request.subtype==='interrupt') emit({type:'result',subtype:'success',result:'interrupted'});
    else if(raw.request.subtype==='set_model') emit({type:'system',subtype:'selected',model:raw.request.model});
  } else if(raw.type==='user') {
    if(mode==='vision') { emit({type:'user',message:raw.message});return; }
    if(mode==='malformed') {process.stdout.write('not json containing private-token\\n');return;}
    if(mode==='overflow') {process.stdout.write('x'.repeat(8*1024*1024+1));return;}
    if(mode==='stderr') {process.stderr.write('private-token '.repeat(4000));process.exit(2);return;}
    if(mode==='permission') {
      emit({type:'control_request',request_id:'approval-1',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'echo synthetic'},tool_use_id:'tool-1'}});
      emit({type:'control_cancel_request',request_id:'old-approval'});
      return;
    }
    const bytes=Buffer.from(JSON.stringify({type:'assistant',uuid:'answer',message:{content:[{type:'text',text:raw.message.content[0].text+'中文'}]}})+'\\n');
    const at=bytes.indexOf(Buffer.from('中'))+1;
    process.stdout.write(bytes.subarray(0,at));
    setTimeout(()=>{process.stdout.write(bytes.subarray(at));emit({type:'result',subtype:'success',session_id:raw.session_id});},5);
  } else if(raw.type==='control_response') emit({type:'assistant',reply:raw});
});
input.on('close',()=>process.exit(0));
`);
  const messages: Record<string, unknown>[] = [];
  const exits = vi.fn();
  const cli = new ClaudeProcess({ command: process.execPath, args: [file, mode], cwd: directory,
    sessionId, resume: false, permissionMode: 'default', claudeHome: directory,
    network: { proxy: 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port },
    sessionProcessesForTest: async () => ({ platform: process.platform === 'win32' ? 'win32' : 'linux', rows: [] }),
    onMessage: raw => messages.push(raw), onExit: exits, ...overrides });
  processes.push(cli);
  return { cli, directory, messages, exits };
}

afterEach(async () => {
  await Promise.all(processes.splice(0).map(cli => cli.close()));
  await Promise.all(proxies.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  await Promise.all(directories.splice(0).map(directory => rm(directory, { force: true, recursive: true })));
});

test('injects the private proxy in both spellings and blocks a missing proxy before spawn', async () => {
  const available = await fixture();
  await available.cli.start();
  await expect.poll(() => available.messages.find(value => value.type === 'system')).toMatchObject({
    proxy: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), proxyHttp: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
    noProxy: 'localhost,127.0.0.1,::1',
  });
  const spawnForTest = vi.fn();
  const denied = await fixture('normal', { network: {}, spawnForTest });
  await expect(denied.cli.start()).rejects.toMatchObject({ code: 'proxy_unavailable' });
  expect(spawnForTest).not.toHaveBeenCalled();
  const closedPort = createServer();
  await new Promise<void>(resolve => { closedPort.listen(0, '127.0.0.1', resolve); });
  const port = (closedPort.address() as AddressInfo).port;
  await new Promise<void>(resolve => closedPort.close(() => resolve()));
  const unavailable = await fixture('normal', { network: { proxy: `http://127.0.0.1:${port}` }, spawnForTest });
  await expect(unavailable.cli.start()).rejects.toMatchObject({ code: 'proxy_unavailable' });
  expect(spawnForTest).not.toHaveBeenCalled();
});

test.each(['linux', 'win32'] as const)('does not spawn when a %s process owns the target session', async platform => {
  const start = platform === 'linux' ? '100' : '134100000000000000';
  const pid = 4321;
  const spawnForTest = vi.fn((): never => { throw new Error('Unexpected CLI spawn'); });
  const f = await fixture('normal', { resume: true, spawnForTest,
    sessionProcessesForTest: async () => ({ platform, rows: [{ pid, parentPid: 1, start, name: 'Claude' }] }) });
  const dir = path.join(f.directory, 'sessions');
  await mkdir(dir);
  await writeFile(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId, procStart: start, entrypoint: 'claude-desktop', status: 'busy' }));
  await expect(f.cli.start()).rejects.toMatchObject({ status: 409, code: 'conversation_open_elsewhere' });
  expect(spawnForTest).not.toHaveBeenCalled();
});

test('discovers the CLI menu and applied selection with no prompt, persisted session, or resume', async () => {
  const { cli, messages } = await fixture('models', { catalogueOnly: true });
  const menu = await cli.readCatalogue();
  expect(menu).toMatchObject({ model: 'claude-opus-5-5', effort: 'high',
    init: { models: [{ value: 'opus', resolvedModel: 'claude-opus-5-6' }] } });
  expect(JSON.stringify(menu)).not.toMatch(/private|secret/);
  const args = messages.find(raw => raw.subtype === 'init')!.args as string[];
  expect(args).toContain('--no-session-persistence');
  expect(args).toContain('--strict-mcp-config');
  expect(args.join(' ')).not.toMatch(/--resume|--session-id|--model=|--effort=/);
  await expect(cli.send('forbidden')).rejects.toThrow('cannot send');
  expect(messages.some(event => event.type === 'user' || event.type === 'result')).toBe(false);
  await cli.close();
});

test('sends an image turn and model control only to an owned initialized process', async () => {
  const { cli, messages } = await fixture('vision');
  await expect(cli.selectModel('opus')).rejects.toThrow();
  await cli.start();
  await cli.selectModel('sonnet');
  await cli.send('', [{ mimeType: 'image/png', data: 'AQID' }]);
  await vi.waitFor(() => expect(messages).toContainEqual({ type: 'user', message: { role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
  ] } }));
  expect(messages).toContainEqual({ type: 'system', subtype: 'selected', model: 'sonnet' });
  await expect(cli.send('')).rejects.toThrow();
  await expect(cli.selectModel('bad model')).rejects.toThrow();
});

test('uses a persistent JSONL process, preserves UTF-8 framing and does not shell-expand user text', async () => {
  const { cli, messages, exits } = await fixture();
  await cli.start();
  await vi.waitFor(() => expect(messages.some(raw => raw.subtype === 'init')).toBe(true));
  const init = messages.find(raw => raw.subtype === 'init')!;
  expect(init.args).toContain('--permission-mode=default');
  expect(init.args).toContain('--session-id=' + sessionId);
  expect(init.args).toContain('stdio');
  expect(JSON.stringify(init.args)).not.toContain('--effort');
  expect(JSON.stringify(init.args)).not.toMatch(/bypassPermissions|dangerously-skip|api-key/);
  await cli.send('$(do-not-run) & %PATH% `literal`');
  await vi.waitFor(() => expect(messages.filter(raw => raw.type === 'result')).toHaveLength(1));
  expect(JSON.stringify(messages)).toContain('$(do-not-run) & %PATH% `literal`中文');
  expect(cli.isAlive).toBe(true);
  await cli.send('second');
  await vi.waitFor(() => expect(messages.filter(raw => raw.type === 'result')).toHaveLength(2));
  expect(messages.filter(raw => raw.subtype === 'init')).toHaveLength(1);
  await cli.close();
  expect(cli.isAlive).toBe(false);
  expect(exits).toHaveBeenCalledTimes(1);
});

test('forwards permission/cancel frames and writes the exact decision with the original input', async () => {
  const { cli, messages } = await fixture('permission', { resume: true, model: 'claude-sonnet-5-5', effort: 'xhigh' });
  await cli.start();
  await vi.waitFor(() => expect(messages.some(raw => raw.subtype === 'init')).toBe(true));
  expect(messages.find(raw => raw.subtype === 'init')?.args).toContain('--resume=' + sessionId);
  expect(messages.find(raw => raw.subtype === 'init')?.args).toContain('--effort=xhigh');
  await cli.send('permission test');
  await vi.waitFor(() => expect(messages.some(raw => raw.type === 'control_cancel_request')).toBe(true));
  const request = messages.find(raw => raw.type === 'control_request')!;
  expect(request.request_id).toBe('approval-1');
  const response = { behavior: 'allow', updatedInput: { command: 'echo synthetic' } };
  await cli.respond('approval-1', response);
  await vi.waitFor(() => expect(messages.some(raw => raw.reply)).toBe(true));
  expect(messages.find(raw => raw.reply)?.reply).toEqual({ type: 'control_response', response: {
    subtype: 'success', request_id: 'approval-1', response,
  } });
  await cli.interrupt();
  await vi.waitFor(() => expect(messages.some(raw => raw.type === 'result')).toBe(true));
});

test('rejects a missing executable and settles initialization without exposing diagnostics', async () => {
  const { cli, exits } = await fixture('normal', { command: '/missing-synthetic-claude-bin' });
  await expect(cli.start()).rejects.toThrow(/could not be started|input/);
  await cli.close();
  expect(exits).toHaveBeenCalledTimes(1);
  expect(cli.isAlive).toBe(false);
});

test('bounds initialization and control waits and never retries a timed-out action', async () => {
  const absent = await fixture('no-init', { initializeTimeoutMs: 150 });
  await expect(absent.cli.start()).rejects.toThrow(/initialize timed out/);
  await absent.cli.close();
  expect(absent.exits).toHaveBeenCalledTimes(1);
  const running = await fixture('no-interrupt', { controlTimeoutMs: 100 });
  await running.cli.start();
  await expect(running.cli.interrupt()).rejects.toThrow(/interrupt timed out/);
  const pending = running.cli.interrupt();
  const rejection = expect(pending).rejects.toThrow(/closed|exited/);
  await running.cli.close();
  await rejection;
});

test('rejects oversized input before writing and terminates oversized or malformed output', async () => {
  const normal = await fixture();
  await normal.cli.start();
  await expect(normal.cli.send('x'.repeat(8 * 1024 * 1024))).rejects.toThrow(/8 MiB/);
  expect(normal.cli.isAlive).toBe(true);
  for (const mode of ['overflow', 'malformed']) {
    const { cli, exits } = await fixture(mode);
    await cli.start();
    await cli.send('trigger');
    await vi.waitFor(() => expect(exits).toHaveBeenCalledTimes(1), { timeout: 4000 });
    expect(String(exits.mock.calls[0]?.[0])).toMatch(mode === 'overflow' ? /frame limit/ : /malformed/);
    expect(String(exits.mock.calls[0]?.[0])).not.toContain('private-token');
  }
});

test('keeps stderr private on failure and settles pending operations when closing', async () => {
  const { cli, exits } = await fixture('stderr');
  await cli.start();
  await cli.send('trigger');
  await vi.waitFor(() => expect(exits).toHaveBeenCalledTimes(1));
  expect(String(exits.mock.calls[0]?.[0])).toContain('exited');
  expect(String(exits.mock.calls[0]?.[0])).not.toContain('private-token');
  await expect(cli.send('after exit')).rejects.toThrow(/not ready/);
  await cli.close();
});
