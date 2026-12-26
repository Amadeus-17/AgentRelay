import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ClaudeManager, type ProcessHandle } from './manager.js';
import { ClaudeModelCatalogue, unavailableModels } from './models.js';
import { ClaudeProcess } from './process.js';
import { ClaudeOperations } from './operations.js';
import { claudeProvider } from './index.js';
import { apiBoundary } from '../../api-boundary.js';
import { assertTrustedOrigin } from '../../origin-policy.js';
import { ClaudeError, loadClaudeConfig, nativeClaudeRuntimeKey } from './state.js';

class MockCli implements ProcessHandle {
  isAlive = false;
  sent: string[] = [];
  responses: Array<{ id: string; response: Record<string, unknown> }> = [];
  interrupted = false;
  interruptCalls = 0;
  closeCalls = 0;
  closed = false;
  startHook?: () => Promise<void>;
  respondHook?: () => Promise<void>;
  interruptHook?: () => Promise<void>;
  closeHook?: () => Promise<void>;
  constructor(readonly options: ConstructorParameters<typeof ClaudeProcess>[0]) {}
  async start() {
    await this.startHook?.();
    if (this.closed) throw new Error('Mock CLI closed during initialization');
    this.isAlive = true;
    this.emit({ type: 'system', subtype: 'init', session_id: this.options.sessionId, model: this.options.model || 'sonnet' });
  }
  async send(text: string) {
    this.sent.push(text);
    this.emit({ type: 'user', uuid: randomUUID(), timestamp: new Date().toISOString(), message: { role: 'user', content: text } });
  }
  async respond(id: string, response: Record<string, unknown>) {
    this.responses.push({ id, response });
    await this.respondHook?.();
  }
  async interrupt() {
    this.interrupted = true;
    this.interruptCalls++;
    if (this.interruptHook) { await this.interruptHook(); return; }
    this.emit({ type: 'result', subtype: 'success', is_error: false, usage: {} });
  }
  async close() { this.closeCalls++; await this.closeHook?.(); this.closed = true; this.isAlive = false; this.options.onExit(); }
  emit(raw: Record<string, unknown>) { this.options.onMessage(raw); }
}
async function fixture(poll = false, configureCli?: (cli: MockCli, index: number) => void,
    modelCatalogue = new ClaudeModelCatalogue(async () => unavailableModels())) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentrelay-claude-manager-'));
  const data = path.join(root, 'data'), project = path.join(root, 'project'), claudeHome = path.join(root, 'claude-home');
  await mkdir(path.join(data, 'claude'), { recursive: true });
  await mkdir(project); await mkdir(claudeHome);
  const proxy = createTcpServer(socket => socket.end());
  await new Promise<void>(resolve => { proxy.listen(0, '127.0.0.1', resolve); });
  const config = { enabled: true, executable: process.execPath, claudeHome,
    proxy: 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port,
    projects: [{ id: 'test-project', name: '测试项目', cwd: project }], defaultPermissionMode: 'default' };
  const configFile = path.join(data, 'claude', 'config.json');
  await writeFile(configFile, JSON.stringify(config));
  const processes: MockCli[] = [];
  const manager = new ClaudeManager(data, { poll, modelCatalogue, processFactory: options => {
    const cli = new MockCli(options);
    configureCli?.(cli, processes.length);
    processes.push(cli);
    return cli;
  } });
  onTestFinished(async () => { await manager.close(); await new Promise<void>(resolve => proxy.close(() => resolve())); await rm(root, { recursive: true, force: true }); });
  const create = async (extras: Record<string, unknown> = {}) => {
    const operation = await manager.create({ opId: randomUUID(), projectId: 'test-project', text: '检查代码', ...extras });
    expect(operation.status).toBe('accepted');
    return { id: operation.conversationId!, cli: processes.at(-1)!, operation };
  };
  return { root, data, config, configFile, project, claudeHome, manager, processes, create };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
describe('Claude gateway execution and approvals', () => {
  it('never stops or approves a newer turn when stale buttons arrive late', async () => {
    const f = await fixture();
    const { id, cli } = await f.create();
    const prior = (await f.manager.history(id, 10)).conversation.cliTurn;
    expect(prior).toBeTruthy();
    cli.emit({ type: 'result', is_error: false, usage: {} });
    expect((await f.manager.history(id, 10)).conversation.cliTurn).toBeUndefined();
    expect((await f.manager.send(id, { opId: randomUUID(), text: 'new turn' })).status).toBe('accepted');
    cli.emit({ type: 'control_request', request_id: 'request', request: {
      subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo test' },
    } });
    const current = (await f.manager.history(id, 10)).conversation.cliTurn;
    expect(current).toBeTruthy();
    expect(prior).not.toBe(current);
    await expect(f.manager.stop(id, { opId: randomUUID(), cliTurn: prior }))
      .resolves.toMatchObject({ status: 'failed', error: { code: 'stale_turn' } });
    await expect(f.manager.respond(id, { opId: randomUUID(), requestId: 'request', allow: true, cliTurn: prior }))
      .resolves.toMatchObject({ status: 'failed', error: { code: 'stale_turn' } });
    expect(cli.interruptCalls).toBe(0);
    expect(cli.responses).toHaveLength(0);
    const approval = { opId: randomUUID(), requestId: 'request', allow: false, cliTurn: current };
    const receipt = await f.manager.respond(id, approval);
    expect(receipt.status).toBe('applied');
    expect(await f.manager.respond(id, approval)).toEqual(receipt);
    expect(cli.responses).toHaveLength(1);
    expect((await f.manager.stop(id, { opId: randomUUID(), cliTurn: current })).status).toBe('applied');
  });

  it('does not tear down a successor if a previous interrupt fails after the turn ended', async () => {
    const f = await fixture();
    const { id, cli } = await f.create();
    const entered = deferred(), done = deferred();
    cli.interruptHook = async () => { entered.resolve(); await done.promise; throw new Error('delayed failure'); };
    const stopping = f.manager.stop(id, { opId: randomUUID(), cliTurn: (await f.manager.history(id, 10)).conversation.cliTurn });
    await entered.promise;
    cli.emit({ type: 'result', is_error: false, usage: {} });
    const next = await f.manager.send(id, { opId: randomUUID(), text: 'new turn' });
    done.resolve();
    expect((await stopping).status).toBe('unknown');
    expect(next.status).toBe('accepted');
    expect(cli.closeCalls).toBe(0);
    expect((await f.manager.history(id, 10)).conversation.status).toBe('running');
  });

  it('returns HTTP 409 for both occupied-session writes, with a durable definitive receipt', async () => {
    const message = '这条会话正在电脑上打开，手机发送会造成分叉。请先在电脑上关闭这个会话，或新建会话。草稿已保留。';
    const f = await fixture(false, (cli, position) => {
      if (position !== 0) cli.startHook = async () => { throw new ClaudeError(409, 'conversation_open_elsewhere', message); };
    });
    const existing = await f.create();
    existing.cli.emit({ type: 'result', is_error: false, usage: {} });
    expect(await f.manager.release(existing.id, { opId: randomUUID() })).toMatchObject({ status: 'applied' });
    const app = express();
    const provider = claudeProvider({ dataDir: f.data, manager: f.manager });
    app.use(express.json()); app.use(provider.router);
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
    const port = (server.address() as AddressInfo).port;
    for (const route of [`/conversations/${existing.id}/send`, '/conversations']) {
      const opId = randomUUID(), input = { opId, text: 'Synthetic prompt', projectId: 'test-project', handoffConfirmed: true };
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(input) });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: { code: 'conversation_open_elsewhere', message } });
      expect(await f.manager.getOperation(opId)).toMatchObject({ status: 'failed', error: { code: 'conversation_open_elsewhere', message } });
      const state = (await f.manager.history(existing.id, 10)).conversation;
      expect(state.status).toBe('idle');
      expect(state.error).toBeUndefined();
    }
    expect(f.processes.slice(1).every(cli => cli.sent.length === 0)).toBe(true);
  });

  it('rejects a native runtime key after its Claude home changes before dispatch', async () => {
    const f = await fixture();
    const runtimeKey = nativeClaudeRuntimeKey(f.data, await loadClaudeConfig(f.data));
    const nextHome = path.join(f.root, 'other-home');
    await mkdir(nextHome);
    await writeFile(f.configFile, JSON.stringify({ ...f.config, claudeHome: nextHome }));
    await expect(f.manager.create({ opId: randomUUID(), projectId: 'test-project', text: '旧环境中的草稿', runtimeKey }))
      .rejects.toMatchObject({ code: 'configuration_changed' });
    expect(f.processes).toHaveLength(0);
  });
  it('never starts a late CLI when shutdown wins while the session lease is being claimed', async () => {
    const f = await fixture(), claimed = deferred(), finishClaim = deferred();
    const original = fs.writeFile;
    const spy = vi.spyOn(fs, 'writeFile').mockImplementation((async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).includes(path.sep + 'agentrelay-locks' + path.sep)) {
        claimed.resolve(); await finishClaim.promise;
      }
      return Reflect.apply(original, fs, args);
    }) as typeof fs.writeFile);
    try {
      const creating = f.manager.create({ opId: randomUUID(), projectId: 'test-project', text: '关闭期间的请求' });
      await claimed.promise;
      await f.manager.close();
      finishClaim.resolve();
      expect(await creating).toMatchObject({ status: 'failed', error: { code: 'shutting_down' } });
      expect(f.processes).toHaveLength(0);
      expect(await fs.readdir(path.join(f.claudeHome, 'agentrelay-locks'))).toEqual([]);
    } finally { finishClaim.resolve(); spy.mockRestore(); }
  });
  it('does not reclaim an orphaned lease merely because its helper PID has disappeared', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    cli.emit({ type: 'result', is_error: false, usage: {} });
    expect(await f.manager.release(id, { opId: randomUUID() })).toMatchObject({ status: 'applied' });
    const file = path.join(f.claudeHome, 'agentrelay-locks', id + '.json');
    const lease = JSON.stringify({ version: 2, token: randomUUID(), pid: 2147483646, cliPid: process.pid });
    await writeFile(file, lease);
    const result = await f.manager.send(id, { opId: randomUUID(), text: '不能启动第二个 writer', handoffConfirmed: true });
    expect(result.status).toBe('failed');
    expect(['session_lock_unknown', 'session_owned']).toContain(result.error?.code);
    expect(f.processes).toHaveLength(1);
    expect(await readFile(file, 'utf8')).toBe(lease);
  });
  it('hands an idle session back only after its owned CLI exits and resumes the original ID after confirmation', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    cli.emit({ type: 'result', is_error: false, usage: {} });
    expect((await f.manager.history(id, 20)).conversation.canRelease).toBe(true);
    const closing = deferred(), exit = deferred();
    cli.closeHook = async () => { closing.resolve(); await exit.promise; };
    const body = { opId: randomUUID() };
    let completed = false;
    const released = f.manager.release(id, body).then(receipt => { completed = true; return receipt; });
    try {
      await closing.promise;
      expect(completed).toBe(false);
      expect(cli.isAlive).toBe(true);
      expect(await readFile(path.join(f.claudeHome, 'agentrelay-locks', id + '.json'), 'utf8')).toContain(String(process.pid));
      expect(await f.manager.send(id, { opId: randomUUID(), text: '交接期间不能发送' }))
        .toMatchObject({ status: 'failed', error: { code: 'conversation_busy' } });
    } finally { exit.resolve(); }
    const receipt = await released;
    expect(receipt).toMatchObject({ kind: 'release', status: 'applied', conversationId: id });
    expect(await f.manager.release(id, body)).toEqual(receipt);
    expect(cli.closeCalls).toBe(1);
    await expect(readFile(path.join(f.claudeHome, 'agentrelay-locks', id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await f.manager.history(id, 20)).conversation).toMatchObject({ status: 'idle', requiresHandoff: true, canRelease: false });
    expect(await f.manager.send(id, { opId: randomUUID(), text: '未经重新交接' }))
      .toMatchObject({ status: 'failed', error: { code: 'handoff_required' } });
    expect(await f.manager.send(id, { opId: randomUUID(), text: '已退出桌面版，继续同一任务', handoffConfirmed: true }))
      .toMatchObject({ status: 'accepted', conversationId: id });
    expect(f.processes[1]!.options).toMatchObject({ sessionId: id, resume: true });
    expect(f.processes[1]!.sent).toEqual(['已退出桌面版，继续同一任务']);
  });
  it('refuses handback during an active turn and retains the lease if shutdown cannot be confirmed', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    expect(await f.manager.release(id, { opId: randomUUID() }))
      .toMatchObject({ status: 'failed', error: { code: 'conversation_busy' } });
    expect(cli.closeCalls).toBe(0);
    cli.emit({ type: 'result', is_error: false, usage: {} });
    cli.closeHook = async () => { throw new Error('Synthetic unconfirmed process exit'); };
    try {
      const body = { opId: randomUUID() };
      expect(await f.manager.release(id, body)).toMatchObject({ status: 'unknown', kind: 'release' });
      expect(await f.manager.release(id, body)).toMatchObject({ status: 'unknown' });
      expect(cli.closeCalls).toBe(1);
      expect(await readFile(path.join(f.claudeHome, 'agentrelay-locks', id + '.json'), 'utf8')).toContain(String(process.pid));
      expect((await f.manager.history(id, 20)).conversation.canSend).toBe(false);
      expect(await f.manager.send(id, { opId: randomUUID(), text: '退出不确定时禁止继续', handoffConfirmed: true }))
        .toMatchObject({ status: 'failed', error: { code: 'session_exit_unknown' } });
      expect(cli.sent).toEqual(['检查代码']);
    } finally { cli.closeHook = undefined; }
  });
  it('creates one CLI in the selected project with normal permissions and no duplicate user echo', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    expect(cli.options.cwd).toBe(f.project);
    expect(cli.options.permissionMode).toBe('default');
    expect(cli.options.resume).toBe(false);
    expect(cli.sent).toEqual(['检查代码']);
    const page = await f.manager.history(id, 40);
    expect(page.items.filter(item => item.kind === 'user')).toHaveLength(1);
    expect(page.conversation).toMatchObject({ status: 'running', requiresHandoff: false, managed: true, canSend: false });
    const bytes = await readFile(path.join(f.data, 'claude', 'sessions', id + '.json'), 'utf8');
    expect(bytes).not.toContain('credential');
  });
  it('keeps the CLI alive across results and sends the next turn exactly once', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    cli.emit({ type: 'result', is_error: false, usage: { input_tokens: 123, output_tokens: 45, cache_read_input_tokens: 9 } });
    const input = { opId: randomUUID(), text: '继续' };
    const first = await f.manager.send(id, input);
    const duplicate = await f.manager.send(id, input);
    expect(first).toEqual(duplicate);
    expect(f.processes).toHaveLength(1);
    expect(cli.sent).toEqual(['检查代码', '继续']);
    expect((await f.manager.history(id, 40)).usage).toMatchObject({ inputTokens: 123, outputTokens: 45, cacheReadTokens: 9 });
  });
  it('rejects busy sends and reuse of an operation ID for a different message', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const input = { opId: randomUUID(), text: '不要重复' };
    expect(await f.manager.send(id, input)).toMatchObject({ status: 'failed', error: { code: 'conversation_busy' } });
    await expect(f.manager.send(id, { ...input, text: '不同内容' })).rejects.toMatchObject({ code: 'operation_conflict' });
    expect(cli.sent).toHaveLength(1);
  });
  it('re-resolves the desktop model on resume and preserves follow after CLI reports the serving version', async () => {
    let resolvedModel = 'claude-opus-5-5';
    const menu = new ClaudeModelCatalogue(async () => ({ provider: 'claude', source: 'cli', effortSupported: true,
      data: [{ id: 'follow-desktop', label: '跟随桌面', resolvedModel, efforts: ['medium','high'] }] }));
    const f = await fixture(false, undefined, menu);
    const { id, cli } = await f.create({ model: 'claude-opus-5-6', effort: 'xhigh' });
    expect(cli.options.model).toBe('claude-opus-5-6');
    cli.emit({ type: 'result', is_error: false });
    const follow = { opId: randomUUID(), text: 'switch', model: 'follow-desktop', effort: 'default' };
    expect((await f.manager.send(id, follow)).status).toBe('accepted');
    expect(cli.closeCalls).toBe(1);
    const next = f.processes[1]!;
    expect(next.options.model).toBe('claude-opus-5-5');
    expect(next.options.effort).toBeUndefined();
    expect(next.options.resume).toBe(true);
    next.emit({ type: 'system', subtype: 'init', session_id: id, model: 'claude-opus-5-5' });
    next.emit({ type: 'result', is_error: false });
    expect((await f.manager.history(id, 20)).conversation).toMatchObject({ model: 'claude-opus-5-5', modelSelection: 'follow-desktop' });
    await f.manager.send(id, follow);
    expect(next.sent).toEqual(['switch']);
    await f.manager.send(id, { opId: randomUUID(), text: 'pin same', model: 'claude-opus-5-5' });
    expect(f.processes[2]!.options.model).toBe('claude-opus-5-5');
    expect(f.processes[2]!.sent).toEqual(['pin same']);
    f.processes[2]!.emit({ type: 'result', is_error: false });
    await f.manager.send(id, { opId: randomUUID(), text: 'follow again', model: 'follow-desktop' });
    f.processes[3]!.emit({ type: 'result', is_error: false });
    resolvedModel = 'claude-opus-5-6';
    menu.close();
    await f.manager.send(id, { opId: randomUUID(), text: 'updated desktop' });
    expect(f.processes[4]!.options.model).toBe('claude-opus-5-6');
    expect((await f.manager.history(id, 20)).conversation.modelSelection).toBe('follow-desktop');
    const fresh = await f.create({ model: 'follow-desktop', effort: 'medium' });
    expect(fresh.cli.options.model).toBeUndefined();
    expect(fresh.cli.options.effort).toBe('medium');
  });

  it('keeps the selected effort, safely resumes an idle CLI when it changes, and clears the CLI override on default', async () => {
    const f = await fixture(), { id, cli } = await f.create({ model: 'claude-opus-5-5', effort: 'medium' });
    expect(cli.options.effort).toBe('medium');
    cli.emit({ type: 'result', is_error: false });
    expect((await f.manager.history(id, 20)).conversation.effort).toBe('medium');
    expect(await f.manager.send(id, { opId: randomUUID(), text: '沿用原强度' })).toMatchObject({ status: 'accepted' });
    expect(f.processes).toHaveLength(1);
    expect(cli.closeCalls).toBe(0);
    cli.emit({ type: 'result', is_error: false });

    const change = { opId: randomUUID(), text: '切换强度', effort: 'xhigh' };
    expect(await f.manager.send(id, change)).toMatchObject({ status: 'accepted' });
    await expect(f.manager.send(id, { ...change, effort: 'high' })).rejects.toMatchObject({ code: 'operation_conflict' });
    expect(f.processes).toHaveLength(2);
    expect(cli).toMatchObject({ isAlive: false, closeCalls: 1 });
    const resumed = f.processes[1]!;
    expect(resumed.options).toMatchObject({ sessionId: id, resume: true, effort: 'xhigh' });
    expect(resumed.sent).toEqual(['切换强度']);
    resumed.emit({ type: 'result', is_error: false });

    expect(await f.manager.send(id, { opId: randomUUID(), text: '恢复默认', effort: 'default' })).toMatchObject({ status: 'accepted' });
    expect(f.processes).toHaveLength(3);
    expect(f.processes[2]!.options).toMatchObject({ sessionId: id, resume: true });
    expect(f.processes[2]!.options.effort).toBeUndefined();
    expect((await f.manager.history(id, 20)).conversation.effort).toBeUndefined();
  });
  it('rejects unsupported effort before spawn and drops a saved level when the next model cannot use it', async () => {
    const f = await fixture();
    const input = { opId: randomUUID(), projectId: 'test-project', text: '无效推理强度' };
    await expect(f.manager.create({ ...input, model: 'claude-opus-4-6', effort: 'xhigh' })).rejects.toMatchObject({ code: 'invalid_effort' });
    await expect(f.manager.create({ ...input, model: 'opus', effort: 'high' })).rejects.toMatchObject({ code: 'invalid_effort' });
    expect(f.processes).toHaveLength(0);
    const { id, cli } = await f.create({ model: 'claude-opus-5-5', effort: 'xhigh' });
    cli.emit({ type: 'result', is_error: false });
    await expect(f.manager.send(id, { opId: randomUUID(), text: '不能传无效档位', effort: 'ultracode' }))
      .rejects.toMatchObject({ code: 'invalid_effort' });
    expect(f.processes).toHaveLength(1);
    expect(cli.closeCalls).toBe(0);
    expect(await f.manager.send(id, { opId: randomUUID(), text: '改用较早的模型', model: 'claude-opus-4-6' }))
      .toMatchObject({ status: 'accepted' });
    expect(f.processes[1]!.options).toMatchObject({ model: 'claude-opus-4-6', resume: true });
    expect(f.processes[1]!.options.effort).toBeUndefined();
  });
  it('preserves original tool input, never accepts arbitrary edited input or persistent allow rules', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const requestId = randomUUID();
    cli.emit({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: 'Bash',
      input: { command: 'git status', description: '查看状态' }, permission_suggestions: [{ type: 'addRules' }] } });
    expect((await f.manager.history(id, 10)).conversation.status).toBe('waiting');
    const result = await f.manager.respond(id, { opId: randomUUID(), requestId, allow: true,
      updatedInput: { command: 'unsafe replacement' }, updatedPermissions: [{ type: 'allowAll' }] });
    expect(result.status).toBe('applied');
    expect(cli.responses).toEqual([{ id: requestId, response: { behavior: 'allow', updatedInput: { command: 'git status', description: '查看状态' } } }]);
    expect(await f.manager.respond(id, { opId: randomUUID(), requestId, allow: true })).toMatchObject({ status: 'failed', error: { code: 'request_expired' } });
  });
  it('requires every explicit AskUserQuestion answer and supports multiselect', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const requestId = randomUUID();
    cli.emit({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion',
      input: { questions: [{ question: '选择项目？', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true }] } } });
    expect(await f.manager.respond(id, { opId: randomUUID(), requestId, allow: true })).toMatchObject({ status: 'failed', error: { code: 'answer_required' } });
    expect(cli.responses).toHaveLength(0);
    expect(await f.manager.respond(id, { opId: randomUUID(), requestId, allow: true, answers: { '选择项目？': ['A', 'B'] } })).toMatchObject({ status: 'applied' });
    expect(cli.responses[0]!.response.updatedInput).toMatchObject({ answers: { '选择项目？': 'A, B' } });
  });
  it.each(['aborted_streaming', 'aborted_tools'])('reports a requested %s as stopped and preserves the next turn', async terminal_reason => {
    const f = await fixture(), { id, cli } = await f.create();
    const result = { type: 'result', is_error: true, subtype: 'error_during_execution', terminal_reason,
      errors: ['[ede_diagnostic] synthetic interrupt'], session_id: id };
    cli.interruptHook = async () => cli.emit(result);
    await expect(f.manager.stop(id, { opId: randomUUID() })).resolves.toMatchObject({ status: 'applied' });
    const after = await f.manager.history(id, 20);
    expect(after.conversation).toMatchObject({ status: 'idle', canSend: true, canStop: false });
    expect(after.conversation.error).toBeUndefined();
    expect(after.items.some(item => item.text === '本轮已停止。')).toBe(true);
    expect(JSON.stringify(after)).not.toContain('ede_diagnostic');
    expect((await f.manager.send(id, { opId: randomUUID(), text: 'again' })).status).toBe('accepted');
    cli.emit({ ...result, errors: ['network disconnected'] });
    expect((await f.manager.history(id, 20)).conversation).toMatchObject({ status: 'error', error: 'network disconnected' });
  });
  it('keeps a real service failure even if a stop request races it', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    cli.interruptHook = async () => cli.emit({ type: 'result', is_error: true, subtype: 'error_during_execution',
      terminal_reason: 'api_error', errors: ['quota unavailable'] });
    await f.manager.stop(id, { opId: randomUUID() });
    expect((await f.manager.history(id, 20)).conversation).toMatchObject({ status: 'error', error: 'quota unavailable' });
  });

  it('rejects cancelled permissions and handles interruption result before control acknowledgement', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    cli.emit({ type: 'control_request', request_id: 'cancel-me', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'a.ts', content: 'x' } } });
    cli.emit({ type: 'control_cancel_request', request_id: 'cancel-me' });
    expect(await f.manager.respond(id, { opId: randomUUID(), requestId: 'cancel-me', allow: true })).toMatchObject({ status: 'failed' });
    expect(await f.manager.stop(id, { opId: randomUUID() })).toMatchObject({ status: 'applied' });
    expect(cli.interrupted).toBe(true);
    expect((await f.manager.history(id, 10)).conversation).toMatchObject({ status: 'idle', canSend: true, canStop: false });
    expect(await f.manager.send(id, { opId: randomUUID(), text: '停止后发送' })).toMatchObject({ status: 'accepted' });
  });
  it('never exposes reasoning and replaces temporary streamed text with final assistant records', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    cli.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-test' } } });
    cli.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    cli.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '答案' } } });
    cli.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'PRIVATE_THINKING' } } });
    expect((await f.manager.history(id, 40)).items.some(item => item.text === '答案')).toBe(true);
    cli.emit({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'PRIVATE_THINKING' }, { type: 'text', text: '答案完成' }] } });
    cli.emit({ type: 'stream_event', event: { type: 'message_stop' } });
    const page = await f.manager.history(id, 40);
    expect(page.items.filter(item => item.kind === 'assistant').map(item => item.text)).toEqual(['答案完成']);
    expect(JSON.stringify(page)).not.toContain('PRIVATE_THINKING');
  });
  it('settles an answer at the result, ignores trailing stream events, and keeps identical replies in later turns', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const stream = (responseId: string, text: string) => {
      cli.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: responseId } } });
      cli.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text } } });
    };
    stream('msg-first', '收到。');
    cli.emit({ type: 'result', is_error: false });
    stream('msg-late', '不得呈现的迟到文本');
    const first = await f.manager.history(id, 40);
    expect(first.conversation).toMatchObject({ status: 'idle', canSend: true, canStop: false });
    expect(first.items.filter(item => item.kind === 'assistant')).toMatchObject([{ text: '收到。', status: 'completed' }]);

    expect(await f.manager.send(id, { opId: randomUUID(), text: '再回复一次' })).toMatchObject({ status: 'accepted' });
    stream('msg-second', '收到。');
    cli.emit({ type: 'result', is_error: false });
    const second = await f.manager.history(id, 40);
    expect(second.conversation.status).toBe('idle');
    expect(second.items.filter(item => item.kind === 'assistant')).toMatchObject([
      { text: '收到。', status: 'completed' }, { text: '收到。', status: 'completed' },
    ]);
  });
  it('keeps result-only final prose with its managed prompt after tool steps', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    cli.emit({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [
      { type: 'text', text: '先检查。' }, { type: 'tool_use', id: 'check', name: 'Bash', input: {} },
    ] } });
    cli.emit({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'check', content: 'synthetic output' },
    ] } });
    cli.emit({ type: 'result', subtype: 'success', is_error: false, session_id: id, result: '检查完成。' });
    expect(await f.manager.send(id, { opId: randomUUID(), text: '再检查一次' })).toMatchObject({ status: 'accepted' });
    cli.emit({ type: 'result', subtype: 'success', is_error: false, session_id: id, result: '检查完成。' });
    const history = await f.manager.history(id, 40);
    expect(history.conversation.status).toBe('idle');
    expect(history.items.map(item => [item.kind, item.text])).toEqual([
      ['user', '检查代码'], ['assistant', '先检查。'], ['tool', 'Bash'], ['tool', '工具结果'],
      ['assistant', '检查完成。'], ['user', '再检查一次'], ['assistant', '检查完成。'],
    ]);
  });
  it('shows final result text instead of a partial stream and then prefers settled assistant rows', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    cli.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-final' } } });
    cli.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0,
      content_block: { type: 'text', text: '完整答复' } } });
    cli.emit({ type: 'result', subtype: 'success', is_error: false, session_id: id, result: '完整答复。' });
    const before = await f.manager.history(id, 40);
    expect(before.items.filter(item => item.kind === 'assistant')).toMatchObject([{ status: 'completed', text: '完整答复。' }]);
    const uuid = randomUUID();
    cli.emit({ type: 'assistant', uuid, message: { id: 'msg-final', role: 'assistant', content: '完整答复。' } });
    const after = await f.manager.history(id, 40);
    expect(after.items.filter(item => item.kind === 'assistant')).toMatchObject([{ id: uuid + ':text:0', text: '完整答复。' }]);
  });
  it('does not invent assistant prose for blank, errored, or foreign-session completions', async () => {
    for (const frame of [
      { subtype: 'success', result: ' \n ' },
      { subtype: 'error_during_execution', is_error: true, result: 'synthetic failure' },
      { subtype: 'success', session_id: randomUUID(), result: 'foreign synthetic text' },
    ]) {
      const f = await fixture(), { id, cli } = await f.create();
      cli.emit({ type: 'result', ...frame });
      expect((await f.manager.history(id, 40)).items.filter(item => item.kind === 'assistant')).toEqual([]);
    }
  });
  it('prefers a matching native final answer when the live CLI stream has no final frame', async () => {
    const f = await fixture(), id = randomUUID(), userId = randomUUID();
    const folder = path.join(f.claudeHome, 'projects', '-test-project');
    await mkdir(folder, { recursive: true });
    const transcript = path.join(folder, id + '.jsonl');
    const user = { type: 'user', uuid: userId, parentUuid: null, sessionId: id, cwd: f.project,
      message: { role: 'user', content: '之前的消息' } };
    await writeFile(transcript, JSON.stringify(user) + '\n');
    expect(await f.manager.send(id, { opId: randomUUID(), text: '继续', handoffConfirmed: true })).toMatchObject({ status: 'accepted' });
    const cli = f.processes.at(-1)!;
    cli.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-native' } } });
    cli.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0,
      content_block: { type: 'text', text: '现成的答复' } } });
    cli.emit({ type: 'result', is_error: false });
    const beforeNative = await f.manager.history(id, 40);
    expect(beforeNative.items.filter(item => item.kind === 'assistant')).toMatchObject([{ text: '现成的答复', status: 'completed' }]);

    const answerId = randomUUID();
    await fs.appendFile(transcript, JSON.stringify({ type: 'assistant', uuid: answerId, parentUuid: userId,
      sessionId: id, cwd: f.project, message: { id: 'msg-native', role: 'assistant', content: '现成的答复' } }) + '\n');
    const reconciled = await f.manager.history(id, 40);
    expect(reconciled.conversation.status).toBe('idle');
    expect(reconciled.items.filter(item => item.kind === 'assistant')).toMatchObject([{ id: answerId + ':text:0', text: '现成的答复' }]);
  });
  it('estimates context from only the latest main invocation and its matching model window', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    function assistant(messageId: string, model: string, usage: Record<string, number>, parentTool?: string) {
      cli.emit({ type: 'assistant', uuid: randomUUID(), parent_tool_use_id: parentTool,
        message: { id: messageId, model, usage, content: [] } });
    }
    const model = 'claude-opus-fixture', childModel = 'claude-haiku-fixture';
    assistant('first', model, { input_tokens: 85_000, output_tokens: 5_000 });
    const usage = { input_tokens: 7500, cache_read_input_tokens: 4600, cache_creation_input_tokens: 900, output_tokens: 0 };
    cli.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'latest', model, usage } } });
    cli.emit({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 220 } } });
    assistant('latest', model, { ...usage, output_tokens: 9999 });
    cli.emit({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 730 } } });
    assistant('child', childModel, { input_tokens: 800, output_tokens: 888 }, 'tool-child');
    cli.emit({ type: 'result', is_error: false,
      usage: { input_tokens: 95_000, output_tokens: 12_000 },
      modelUsage: { [childModel]: { contextWindow: 10_000 }, [model]: { contextWindow: 200_000 } } });
    expect((await f.manager.history(id, 40)).usage).toMatchObject({ inputTokens: 95_000, outputTokens: 12_000,
      contextUsage: { usedTokens: 13_730, windowTokens: 200_000, estimated: true } });

    expect(await f.manager.send(id, { opId: randomUUID(), text: '新的输入' })).toMatchObject({ status: 'accepted' });
    assistant('new', model, { input_tokens: 1700, output_tokens: 250 });
    cli.emit({ type: 'result', is_error: false,
      modelUsage: { 'provider-alias': { canonicalModel: model, contextWindow: 100_000 } } });
    expect((await f.manager.history(id, 40)).usage?.contextUsage).toEqual({ usedTokens: 1700, windowTokens: 100_000, estimated: true });

    expect(await f.manager.send(id, { opId: randomUUID(), text: '缺少用量的输入' })).toMatchObject({ status: 'accepted' });
    cli.emit({ type: 'result', is_error: false, usage: { input_tokens: 40_000 }, modelUsage: { [model]: { contextWindow: 200_000 } } });
    expect((await f.manager.history(id, 40)).usage?.contextUsage).toBeUndefined();
  });
  it('leaves context unknown when Claude has multiple aliases and no exact model window', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const model = 'claude-opus-fixture';
    cli.emit({ type: 'assistant', uuid: randomUUID(), message: { id: 'context-id', model,
      usage: { input_tokens: 1000 }, content: [] } });
    cli.emit({ type: 'result', is_error: false,
      modelUsage: { firstAlias: { canonicalModel: model, contextWindow: 200_000 }, otherAlias: { canonicalModel: model, contextWindow: 500_000 } } });
    expect((await f.manager.history(id, 40)).usage?.contextUsage).toBeUndefined();
  });
  it('refuses permission bypass, unknown projects, and arbitrary cwd from remote clients', async () => {
    const f = await fixture();
    await expect(f.manager.create({ opId: randomUUID(), projectId: 'outside', cwd: os.homedir(), text: 'test' })).rejects.toMatchObject({ code: 'project_unavailable' });
    await expect(f.manager.create({ opId: randomUUID(), projectId: 'test-project', text: 'test', permissionMode: 'bypassPermissions' })).rejects.toMatchObject({ code: 'invalid_permission_mode' });
    expect(f.processes).toHaveLength(0);
  });
  it('stops an owned child when the local project permission is revoked', async () => {
    const f = await fixture(true), { cli } = await f.create();
    await writeFile(f.configFile, JSON.stringify({ ...f.config, enabled: false }));
    await expect.poll(() => cli.isAlive, { timeout: 4000 }).toBe(false);
    expect((await f.manager.status()).status).toBe('unconfigured');
  });
  it('releases its session lock after initialization failure and permits an explicit retry', async () => {
    const f = await fixture(false, (cli, index) => {
      if (!index) cli.startHook = async () => {
        cli.isAlive = true; // Spawn succeeded; the control handshake failed.
        throw new Error('Synthetic initialize timeout');
      };
    });
    const opId = randomUUID();
    const failed = await f.manager.create({ opId, projectId: 'test-project', text: '初始化失败测试' });
    expect(failed.status).toBe('unknown');
    expect(failed.conversationId).toBeTruthy();
    const id = failed.conversationId!;
    expect(f.processes[0]).toMatchObject({ isAlive: false, closeCalls: 1, sent: [] });
    await expect(readFile(path.join(f.claudeHome, 'agentrelay-locks', id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(f.manager.history(id, 20)).rejects.toMatchObject({ status: 404 });
    // Repeating the uncertain create must not silently retry it.
    expect(await f.manager.create({ opId, projectId: 'test-project', text: '初始化失败测试' })).toEqual(failed);
    expect(f.processes).toHaveLength(1);
    const retried = await f.manager.create({ opId: randomUUID(), projectId: 'test-project', text: '用户确认后重试' });
    expect(retried.status).toBe('accepted');
    expect(f.processes).toHaveLength(2);
    expect(retried.conversationId).not.toBe(id);
    expect(f.processes[1]!.options).toMatchObject({ sessionId: retried.conversationId, resume: false });
    expect(f.processes[1]!.sent).toEqual(['用户确认后重试']);
  });
  it('does not overwrite a completed result while an approval pipe write is still settling', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const writing = deferred(), flush = deferred();
    cli.respondHook = async () => { writing.resolve(); await flush.promise; };
    const requestId = 'approval-result-race';
    cli.emit({ type: 'control_request', request_id: requestId, request: {
      subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'synthetic.txt', content: 'test' },
    } });
    const responding = f.manager.respond(id, { opId: randomUUID(), requestId, allow: true });
    try {
      await writing.promise;
      cli.emit({ type: 'result', is_error: false, usage: {} });
      expect((await f.manager.history(id, 20)).conversation).toMatchObject({ status: 'idle', canSend: true, canStop: false });
    } finally { flush.resolve(); }
    expect((await responding).status).toBe('applied');
    expect(cli.responses).toHaveLength(1);
    const completed = await f.manager.history(id, 20);
    expect(completed.conversation).toMatchObject({ status: 'idle', canSend: true, canStop: false });
    expect(completed.requests).toHaveLength(0);
  });
  it('does not answer a permission cancelled while the local authorization recheck is pending', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const requestId = 'approval-cancel-race';
    cli.emit({ type: 'control_request', request_id: requestId, request: {
      subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git status' },
    } });
    const rechecking = deferred(), resumeRead = deferred();
    let configReads = 0;
    const original = fs.readFile;
    // respond() reads config before target lookup, then again after capturing
    // the pending request. Pause only that second read, at the actual race.
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]) === f.configFile && ++configReads === 2) {
        rechecking.resolve();
        await resumeRead.promise;
      }
      return Reflect.apply(original, fs, args);
    }) as typeof fs.readFile);
    try {
      const responding = f.manager.respond(id, { opId: randomUUID(), requestId, allow: true });
      await rechecking.promise;
      cli.emit({ type: 'control_cancel_request', request_id: requestId });
      resumeRead.resolve();
      expect(await responding).toMatchObject({ status: 'failed', error: { code: 'request_expired' } });
      expect(cli.responses).toHaveLength(0);
      expect((await f.manager.history(id, 20)).requests).toHaveLength(0);
    } finally { resumeRead.resolve(); readSpy.mockRestore(); }
  });
  it('closes only the owned CLI after a lost interrupt acknowledgement and does not remain stuck stopping', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const external = new MockCli({ ...cli.options, sessionId: randomUUID(), onMessage: () => {}, onExit: () => {} });
    await external.start();
    cli.interruptHook = async () => { throw new Error('Synthetic interrupt acknowledgement timeout'); };
    const stopInput = { opId: randomUUID() };
    const stopped = await f.manager.stop(id, stopInput);
    expect(stopped.status).toBe('unknown');
    expect(cli).toMatchObject({ isAlive: false, closeCalls: 1, interruptCalls: 1 });
    expect(external).toMatchObject({ isAlive: true, closeCalls: 0, interruptCalls: 0 });
    expect((await f.manager.history(id, 20)).conversation).toMatchObject({
      status: 'error', canSend: true, canStop: false, requiresHandoff: true,
    });
    await expect(readFile(path.join(f.claudeHome, 'agentrelay-locks', id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await f.manager.stop(id, stopInput)).toEqual(stopped);
    expect(cli.interruptCalls).toBe(1);
    expect(await f.manager.send(id, { opId: randomUUID(), text: '核对后继续', handoffConfirmed: true })).toMatchObject({ status: 'accepted' });
    expect(f.processes[1]!.options).toMatchObject({ resume: true, sessionId: id });
    await f.manager.close();
    expect(f.processes[1]!.isAlive).toBe(false);
    expect(external).toMatchObject({ isAlive: true, closeCalls: 0 });
    await external.close();
  });
  it('reserves startup slots so eight simultaneous creates start at most four CLIs', async () => {
    const handshake = deferred();
    const f = await fixture(false, cli => { cli.startHook = () => handshake.promise; });
    const completed: Array<{ status: string; error?: { code: string; message: string } }> = [];
    const actions = Array.from({ length: 8 }, (_, index) => f.manager.create({
      opId: randomUUID(), projectId: 'test-project', text: '并发任务 ' + index,
    }).then(receipt => { completed.push(receipt); return receipt; }));
    try {
      await expect.poll(() => f.processes.length).toBe(4);
      await expect.poll(() => completed.filter(receipt => receipt.status === 'failed').length).toBe(4);
      expect(f.processes.every(cli => !cli.isAlive)).toBe(true);
      expect(completed.every(receipt => receipt.error?.code === 'process_limit')).toBe(true);
    } finally { handshake.resolve(); }
    const receipts = await Promise.all(actions);
    expect(receipts.filter(receipt => receipt.status === 'accepted')).toHaveLength(4);
    expect(receipts.filter(receipt => receipt.status === 'failed')).toHaveLength(4);
    expect(f.processes).toHaveLength(4);
    expect(f.processes.filter(cli => cli.isAlive)).toHaveLength(4);
    expect(f.processes.every(cli => cli.sent.length === 1)).toBe(true);
  });
  it('requires explicit handoff for external native history and resumes its original session UUID', async () => {
    const f = await fixture(), id = randomUUID(), userId = randomUUID();
    const folder = path.join(f.claudeHome, 'projects', '-synthetic-external-project');
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, id + '.jsonl');
    const original = [
      { type: 'user', uuid: userId, parentUuid: null, sessionId: id, cwd: f.project,
        timestamp: '2026-12-03T12:00:00.000Z', message: { role: 'user', content: '电脑端原始问题' } },
      { type: 'assistant', uuid: randomUUID(), parentUuid: userId, sessionId: id, cwd: f.project,
        timestamp: '2026-12-03T12:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '电脑端原始答复' }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n';
    await writeFile(file, original);
    const listed = await f.manager.list(20);
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({ id, managed: false, requiresHandoff: true, canStop: false });
    expect((await f.manager.history(id, 20)).items.map(item => item.text)).toEqual(['电脑端原始问题', '电脑端原始答复']);
    expect(await f.manager.stop(id, { opId: randomUUID() })).toMatchObject({ status: 'failed', error: { code: 'not_running' } });
    expect(await f.manager.send(id, { opId: randomUUID(), text: '未经交接的发送' })).toMatchObject({
      status: 'failed', error: { code: 'handoff_required' },
    });
    expect(f.processes).toHaveLength(0);
    expect(await readFile(file, 'utf8')).toBe(original);
    const sent = await f.manager.send(id, { opId: randomUUID(), text: '已退出电脑端，请接着做', handoffConfirmed: true });
    expect(sent).toMatchObject({ status: 'accepted', conversationId: id });
    expect(f.processes).toHaveLength(1);
    expect(f.processes[0]!.options).toMatchObject({ resume: true, sessionId: id, cwd: f.project, permissionMode: 'default' });
    expect(f.processes[0]!.sent).toEqual(['已退出电脑端，请接着做']);
    expect(await readFile(file, 'utf8')).toBe(original);
    expect((await f.manager.history(id, 20)).conversation).toMatchObject({ managed: true, requiresHandoff: false, status: 'running' });
  });
  it('does not present a previous CLI worker error as an active error after restoring an idle conversation', async () => {
    const f = await fixture();
    const { id, cli } = await f.create();
    cli.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['previous worker failure'] });
    expect((await f.manager.history(id, 10)).conversation.error).toBe('previous worker failure');
    await f.manager.close();
    const restored = new ClaudeManager(f.data, { poll: false });
    try {
      const page = await restored.history(id, 10);
      expect(page.conversation).toMatchObject({ status: 'idle', canStop: false, requiresHandoff: true });
      expect(page.conversation.error).toBeUndefined();
      expect(page.items.some(i => i.kind === 'systemNote' && i.text === 'previous worker failure')).toBe(true);
    } finally { await restored.close(); }
  });

  it('hides the previous Claude home in memory and after restoring its private snapshot', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    cli.emit({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant',
      content: [{ type: 'text', text: 'SYNTHETIC_OLD_HOME_CONTENT' }] } });
    cli.emit({ type: 'result', is_error: false, usage: {} });
    expect((await f.manager.history(id, 20)).items.some(item => item.text === 'SYNTHETIC_OLD_HOME_CONTENT')).toBe(true);
    const nextHome = path.join(f.root, 'second-claude-home');
    await mkdir(nextHome);
    await writeFile(f.configFile, JSON.stringify({ ...f.config, claudeHome: nextHome }));
    expect((await f.manager.list(20)).data).toEqual([]);
    await expect(f.manager.history(id, 20)).rejects.toMatchObject({ code: 'conversation_not_found' });

    await f.manager.close();
    const snapshot = JSON.parse(await readFile(path.join(f.data, 'claude', 'sessions', id + '.json'), 'utf8'));
    expect(snapshot.claudeHome).toBe(f.claudeHome);
    expect(JSON.stringify(snapshot.items)).toContain('SYNTHETIC_OLD_HOME_CONTENT');
    const restored = new ClaudeManager(f.data, { poll: false, processFactory: () => { throw new Error('Read-only inspection must not launch a CLI'); } });
    try {
      expect((await restored.list(20)).data).toEqual([]);
      await expect(restored.history(id, 20)).rejects.toMatchObject({ code: 'conversation_not_found' });
    } finally { await restored.close(); }
    expect(f.processes).toHaveLength(1);
  });
  it('restores native history after its directory is authorized again under a new project ID', async () => {
    const f = await fixture(), id = randomUUID();
    const folder = path.join(f.claudeHome, 'projects', '-reauthorized-project');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, id + '.jsonl'), JSON.stringify({ type: 'user', uuid: randomUUID(),
      parentUuid: null, sessionId: id, cwd: f.project, timestamp: '2026-12-03T12:00:00.000Z',
      message: { role: 'user', content: '重新授权之前的历史' } }) + '\n');
    expect((await f.manager.list(20)).data[0]).toMatchObject({ id, project: { id: 'test-project' } });

    const otherCwd = path.join(f.root, 'other-project');
    await mkdir(otherCwd);
    await writeFile(f.configFile, JSON.stringify({ ...f.config,
      projects: [{ id: 'other-project', name: '其他项目', cwd: otherCwd }] }));
    expect((await f.manager.list(20)).data).toEqual([]);
    await expect(f.manager.history(id, 20)).rejects.toMatchObject({ code: 'conversation_not_found' });

    await writeFile(f.configFile, JSON.stringify({ ...f.config,
      projects: [{ id: 'reauthorized-project', name: '重新授权的项目', cwd: f.project }] }));
    expect((await f.manager.list(20)).data).toMatchObject([{ id, project: { id: 'reauthorized-project', cwd: f.project } }]);
    expect((await f.manager.history(id, 20)).items.map(item => item.text)).toEqual(['重新授权之前的历史']);
    expect(await f.manager.send(id, { opId: randomUUID(), text: '在新授权下继续', handoffConfirmed: true }))
      .toMatchObject({ status: 'accepted', conversationId: id });
    expect(f.processes).toHaveLength(1);
    expect(f.processes[0]!.options).toMatchObject({ resume: true, sessionId: id, cwd: f.project });
    expect((await f.manager.history(id, 20)).conversation.project.id).toBe('reauthorized-project');
  });
  it('dispatches one interrupt when two different stop operations race', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const interruptStarted = deferred(), acknowledgement = deferred();
    cli.interruptHook = async () => { interruptStarted.resolve(); await acknowledgement.promise; };
    const first = f.manager.stop(id, { opId: randomUUID() });
    await interruptStarted.promise;
    try {
      expect(await f.manager.stop(id, { opId: randomUUID() }))
        .toMatchObject({ status: 'failed', error: { code: 'already_stopping' } });
      expect(cli.interruptCalls).toBe(1);
      cli.emit({ type: 'result', is_error: false, usage: {} });
    } finally { acknowledgement.resolve(); }
    expect(await first).toMatchObject({ status: 'applied' });
    expect(cli.interruptCalls).toBe(1);
    expect(cli.closeCalls).toBe(0);
    expect((await f.manager.history(id, 20)).conversation).toMatchObject({ status: 'idle', canSend: true, canStop: false });
  });
  it('keeps an active CLI running when an unrelated project is added locally', async () => {
    const f = await fixture(true), { id, cli } = await f.create();
    const otherCwd = path.join(f.root, 'additional-project');
    await mkdir(otherCwd);
    const originalReadFile = fs.readFile;
    let configReads = 0;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]) === f.configFile) configReads++;
      return Reflect.apply(originalReadFile, fs, args);
    }) as typeof fs.readFile);
    try {
      await writeFile(f.configFile, JSON.stringify({ ...f.config, projects: [...f.config.projects,
        { id: 'additional-project', name: '新增项目', cwd: otherCwd }] }));
      // The pending publish can read once; three reads include actual monitor passes.
      await expect.poll(() => configReads, { timeout: 4500 }).toBeGreaterThanOrEqual(3);
      expect(cli.isAlive).toBe(true);
      expect(cli.closeCalls).toBe(0);
      expect(cli.interruptCalls).toBe(0);
      expect((await f.manager.history(id, 20)).conversation).toMatchObject({ status: 'running', canStop: true, requiresHandoff: false });
      expect(f.processes).toHaveLength(1);
    } finally { readSpy.mockRestore(); }
  });
  it('avoids rescanning projects in target() within 30s while still enforcing immediate project revocation', async () => {
    const f = await fixture(), id = randomUUID(), userId = randomUUID();
    const projectsRoot = path.join(f.claudeHome, 'projects');
    const folder = path.join(projectsRoot, '-fast-target-project');
    await mkdir(folder, { recursive: true });
    const transcript = path.join(folder, id + '.jsonl');
    await writeFile(transcript, JSON.stringify({
      type: 'user', uuid: userId, parentUuid: null, sessionId: id, cwd: f.project,
      timestamp: '2026-12-03T12:00:00.000Z', message: { role: 'user', content: '快速路径测试' },
    }) + '\n');
    await writeFile(path.join(f.project, 'note.txt'), 'hello fast target');

    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // Initial list() scans claudeHome/projects and caches runtime.source.
      const listed = await f.manager.list(20);
      expect(listed.data.map(row => row.id)).toContain(id);
      expect(listed.data[0]!.title).toBe('快速路径测试');

      // Append a new custom-title and bump mtime into the future: a full catalogue() rescan would pick up the new title.
      await fs.appendFile(transcript, JSON.stringify({
        type: 'custom-title', sessionId: id, title: '扫描后更新的标题',
      }) + '\n');
      const future = new Date(Date.now() + 60_000);
      await fs.utimes(transcript, future, future);

      // Even past catalogue's 15s TTL (at +20s, still <= 30s), history() and file() hit the target() fast path without rescanning projects/.
      now += 20_000;
      const fastHistory = await f.manager.history(id, 20);
      expect(fastHistory.items.map(item => item.text)).toEqual(['快速路径测试']);
      expect(fastHistory.conversation.title).toBe('快速路径测试');
      expect((await f.manager.file(id, 'note.txt')).text).toBe('hello fast target');

      // Project revocation MUST take effect immediately even inside the 30s window.
      const otherCwd = path.join(f.root, 'other-allowed-project');
      await mkdir(otherCwd);
      await writeFile(f.configFile, JSON.stringify({
        ...f.config,
        projects: [{ id: 'other-project', name: '其他项目', cwd: otherCwd }],
      }));
      await expect(f.manager.history(id, 20)).rejects.toMatchObject({ code: 'conversation_not_found' });
      await expect(f.manager.file(id, 'note.txt')).rejects.toMatchObject({ code: 'conversation_not_found' });

      // Re-authorizing the project and advancing past 30s falls back to full all(config) scan and picks up the new title.
      await writeFile(f.configFile, JSON.stringify(f.config));
      now += 15_000;
      const rescanned = await f.manager.history(id, 20);
      expect(rescanned.items.map(item => item.text)).toEqual(['快速路径测试']);
      expect(rescanned.conversation.title).toBe('扫描后更新的标题');
    } finally {
      nowSpy.mockRestore();
    }
  });
  it('avoids rescanning projects in target() for an alive managed process even after scan invalidation', async () => {
    const f = await fixture(), { id, cli } = await f.create();
    const folder = path.join(f.claudeHome, 'projects', '-live-managed-project');
    await mkdir(folder, { recursive: true });
    const transcript = path.join(folder, id + '.jsonl');
    await writeFile(transcript, JSON.stringify({
      type: 'user', uuid: randomUUID(), parentUuid: null, sessionId: id, cwd: f.project,
      timestamp: '2026-12-03T12:00:00.000Z', message: { role: 'user', content: '原生文件记录' },
    }) + '\n');
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(transcript, future, future);
    await writeFile(path.join(f.project, 'live.txt'), 'live process file');
    cli.emit({ type: 'result', is_error: false, usage: {} }); // clears this.scan while cli.isAlive stays true

    // While cli.isAlive is true, target() skips all(config) / catalogue(), so the newly created JSONL is not scanned into runtime.source yet.
    const liveHistory = await f.manager.history(id, 20);
    expect(liveHistory.conversation.id).toBe(id);
    expect(liveHistory.items.some(item => item.text === '原生文件记录')).toBe(false);
    expect((await f.manager.file(id, 'live.txt')).text).toBe('live process file');

    // Once released (process no longer alive and scan cleared), target() falls back to all(config) and discovers the native JSONL.
    expect(await f.manager.release(id, { opId: randomUUID() })).toMatchObject({ status: 'applied' });
    const afterRelease = await f.manager.history(id, 20);
    expect(afterRelease.items.some(item => item.text === '原生文件记录')).toBe(true);
  });
});
describe('Claude durable write receipts and HTTP boundary', () => {
  it('does not replay a dispatch whose result is uncertain after restart', async () => {
    const f = await fixture(), directory = path.join(f.data, 'operations-test'), id = randomUUID();
    let dispatched = 0;
    const first = new ClaudeOperations(directory);
    expect(await first.run(id, 'send', randomUUID(), { text: 'x' }, async () => { dispatched++; throw new Error('pipe lost'); })).toMatchObject({ status: 'unknown' });
    const saved = await first.get(id);
    const second = new ClaudeOperations(directory);
    expect(await second.run(id, 'send', saved.conversationId, { text: 'x' }, async () => { dispatched++; return null; })).toMatchObject({ status: 'unknown' });
    expect(dispatched).toBe(1);
  });
  it('requires device authentication and trusted origins before any Claude action', async () => {
    const f = await fixture(), app = express();
    app.use(express.json());
    app.use('/api', apiBoundary((req, res, next) => { if (req.get('x-fixture-auth') === 'yes') next(); else res.sendStatus(401); }));
    const provider = claudeProvider({ dataDir: f.data, manager: f.manager,
      checkWriteOrigin: origin => assertTrustedOrigin(origin, ['http://127.0.0.1:4545']) });
    app.use('/api/providers/claude', provider.router);
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    onTestFinished(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    expect((await fetch(origin + '/api/providers/claude/status')).status).toBe(401);
    const response = await fetch(origin + '/api/providers/claude/conversations', { method: 'POST',
      headers: { 'x-fixture-auth': 'yes', origin: 'https://untrusted.example', 'content-type': 'application/json' },
      body: JSON.stringify({ opId: randomUUID(), projectId: 'test-project', text: 'x' }) });
    expect(response.status).toBe(403); expect(f.processes).toHaveLength(0);
    const status = await fetch(origin + '/api/providers/claude/status', { headers: { 'x-fixture-auth': 'yes' } });
    expect(status.headers.get('cache-control')).toBe('no-store');
    expect(await status.json()).toMatchObject({ provider: 'claude', status: 'ready' });
    const models = await fetch(origin + '/api/providers/claude/models', { headers: { 'x-fixture-auth': 'yes' } });
    expect(await models.json()).toEqual({ provider: 'claude', effortSupported: false, source: 'fallback',
      data: [{ id: 'follow-desktop', label: '跟随桌面' }] });
  });
});
