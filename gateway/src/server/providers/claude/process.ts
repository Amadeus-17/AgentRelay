import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ClaudeEffort, ClaudePermissionMode } from '../../../shared/claude.js';
import { createWindowsTerminalJob, type TerminalJobBoundary } from '../../terminal-job.js';
import { checkClaudeNetwork, claudeProxyEnvironment, ClaudeLaunchError, type ClaudeNetwork } from './launch-safety.js';
import { assertClaudeSessionAvailable } from './session-occupancy.js';
import type { readSessionProcesses } from './session-processes.js';
import { ClaudeError, modelName } from './state.js';

const FRAME_BYTES = 8 * 1024 * 1024;
const STDERR_BYTES = 16 * 1024;

export interface ClaudeProcessOptions {
  command: string;
  args?: string[];
  cwd: string;
  sessionId: string;
  resume: boolean;
  model?: string;
  effort?: Exclude<ClaudeEffort, 'default'>;
  permissionMode: ClaudePermissionMode;
  claudeHome: string;
  network: ClaudeNetwork;
  onMessage: (raw: Record<string, unknown>) => void;
  onExit: (error?: Error) => void;
  /** Test seams; production keeps the bounded defaults. */
  spawnForTest?: typeof spawn;
  sessionProcessesForTest?: typeof readSessionProcesses;
  catalogueOnly?: boolean;
  initializeTimeoutMs?: number;
  controlTimeoutMs?: number;
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Owns one native CLI subprocess. It never attaches to or kills an existing CLI. */
export class ClaudeProcess {
  private child: ChildProcessWithoutNullStreams | undefined;
  private startPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private resolveExit: (() => void) | undefined;
  private readonly exitedPromise = new Promise<void>(resolve => { this.resolveExit = resolve; });
  private readonly pending = new Map<string, Pending>();
  private readonly writes = new Set<(error: Error) => void>();
  private buffered = Buffer.alloc(0);
  // Deliberately kept private: CLI diagnostics can contain private paths or secrets.
  private stderr = Buffer.alloc(0);
  private queuedBytes = 0;
  private ready = false;
  private catalogueInit: unknown;
  private closing = false;
  private ended = false;
  private failure: Error | undefined;
  private job: TerminalJobBoundary | undefined;

  constructor(private readonly options: ClaudeProcessOptions) {}

  get isAlive(): boolean {
    return !!this.child && !this.ended && !this.closing
      && this.child.exitCode === null && this.child.signalCode === null;
  }
  get ownedPid(): number | undefined { return this.child?.pid; }

  checkSessionAvailable(): Promise<void> {
    const o = this.options;
    return assertClaudeSessionAvailable(o.claudeHome, o.sessionId, o.resume || this.isAlive,
      this.isAlive ? this.ownedPid : undefined, o.sessionProcessesForTest);
  }

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.closing || this.ended) return Promise.reject(new Error('Claude CLI is closed.'));
    this.startPromise = this.launch();
    return this.startPromise;
  }

  private async launch(): Promise<void> {
    const o = this.options;
    // Batch shims invoke cmd.exe, whose expansions are not argv-safe. The caller
    // resolves npm installs to node.exe + the package's CLI entry instead.
    if (process.platform === 'win32' && /\.(?:cmd|bat)(?:[ .]|$)/i.test(o.command)) {
      throw new Error('Use the native claude.exe or a Node.js CLI entry, not a Windows batch shim.');
    }
    const args = [...(o.args ?? []), '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
    if (o.catalogueOnly) {
      // The read-only probe never opens or resumes a conversation or sends user input.
      args.push('--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--setting-sources', 'user', '--disable-slash-commands');
    } else {
      args.push('--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio',
        `--permission-mode=${o.permissionMode}`, `${o.resume ? '--resume' : '--session-id'}=${o.sessionId}`);
      if (o.model) args.push(`--model=${o.model}`);
      if (o.effort) args.push(`--effort=${o.effort}`);
    }
    const env = await checkClaudeNetwork(o.network, o.command).catch(error => {
      if (error instanceof ClaudeLaunchError) throw new ClaudeError(409, error.code, error.message);
      throw error;
    });
    if (o.catalogueOnly) env.DISABLE_AUTOUPDATER = '1';
    else await this.checkSessionAvailable();
    if (this.closing || this.ended) throw new Error('Claude CLI is closed.');
    if (!o.network.wslHome) {
      args.push('--settings', JSON.stringify({ env: claudeProxyEnvironment(env.HTTPS_PROXY!) }));
      env.CLAUDE_CONFIG_DIR = o.claudeHome;
    }
    try {
      this.child = (o.spawnForTest ?? spawn)(o.command, args, {
        cwd: o.cwd, env, shell: false, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams;
    } catch {
      const error = new Error('Claude CLI could not be started. Check the configured executable.');
      this.finish(error);
      throw error;
    }
    const child = this.child;
    child.stdout.on('data', (chunk: Buffer) => this.receive(Buffer.from(chunk)));
    child.stdout.on('error', () => this.fail(new Error('Claude CLI output pipe failed.')));
    child.stdin.on('error', () => this.fail(new Error('Claude CLI input pipe failed.')));
    child.stderr.on('error', () => { /* Never forward private diagnostics. */ });
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = Buffer.concat([this.stderr, Buffer.from(chunk)]).subarray(-STDERR_BYTES);
    });
    child.once('error', () => this.fail(new Error('Claude CLI could not be started. Check the configured executable.')));
    child.once('close', (code, signal) => {
      const guardRefused = o.network.wslHome && !this.ready && code === 69
        ? new ClaudeError(409, 'proxy_unavailable', '代理不可用，消息未发送，草稿已保留。') : undefined;
      const error = this.failure ?? guardRefused ?? (!this.closing && (code !== 0 || signal)
        ? new Error(`Claude CLI exited (${signal ?? code ?? 'unknown'}).`) : undefined);
      this.finish(error);
    });
    child.once('exit', () => {
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Owned descendants have exited. */ }
      }
    });
    try {
      if (process.platform === 'win32' && child.pid) {
        const job = this.job = createWindowsTerminalJob(child.pid);
        void job.exited.then(() => {
          if (this.job === job) this.job = undefined;
          if (!this.ended && !this.closing) this.fail(new Error('Claude CLI process isolation ended unexpectedly.'));
        });
        await Promise.race([this.job.ready, this.exitedPromise.then(() => {
          throw this.failure ?? new Error('Claude CLI exited before process isolation was ready.');
        })]);
      }
      const init = await this.control({ subtype: 'initialize', hooks: null }, o.initializeTimeoutMs ?? 30_000);
      if (o.catalogueOnly && record(init)) {
        this.catalogueInit = { models: init.models, claude_code_version: init.claude_code_version };
      }
      if (this.closing || this.ended) throw this.failure ?? new Error('Claude CLI exited during initialization.');
      this.ready = true;
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error('Claude CLI initialization failed.'));
      throw error;
    }
  }

  async readCatalogue() {
    if (!this.options.catalogueOnly) throw new Error('Model discovery requires a separate probe.');
    await this.start();
    const settings = await this.control({ subtype: 'get_settings' }, 1800).catch(() => null);
    const applied = record(settings) && record(settings.applied) ? settings.applied : {};
    return { init: this.catalogueInit, model: applied.model, effort: applied.effort };
  }

  async send(text: string, images: readonly { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; data: string }[] = []): Promise<void> {
    if (this.options.catalogueOnly) throw new Error('A model probe cannot send a prompt.');
    const content = [
      ...(text ? [{ type: 'text', text }] : []),
      ...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } })),
    ];
    if (!content.length) throw new Error('Empty Claude message');
    await this.start();
    if (!this.ready || !this.isAlive) throw new Error('Claude CLI is not ready.');
    await this.write({ type: 'user', uuid: randomUUID(), session_id: this.options.sessionId,
      parent_tool_use_id: null, message: { role: 'user', content } });
  }

  /** Only an owned process has a control channel. Never route control to a peer inbox. */
  async selectModel(model: string): Promise<void> {
    if (this.options.catalogueOnly || !this.ready || !this.isAlive || !modelName(model)) throw new Error('No active model control');
    await this.control({ subtype: 'set_model', model });
  }

  async respond(requestId: string, responseObject: Record<string, unknown>): Promise<void> {
    if (!this.ready || !this.isAlive) throw new Error('Claude CLI is not ready.');
    await this.write({ type: 'control_response', response: {
      subtype: 'success', request_id: requestId, response: responseObject,
    } });
  }

  async interrupt(): Promise<void> {
    if (!this.ready || !this.isAlive) throw new Error('Claude CLI is not ready.');
    await this.control({ subtype: 'interrupt' });
  }

  private control(request: Record<string, unknown>, timeout = this.options.controlTimeoutMs ?? 15_000): Promise<unknown> {
    if (this.pending.size >= 32) return Promise.reject(new Error('Claude CLI control channel is busy.'));
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Claude CLI ${String(request.subtype)} timed out; the action was not retried.`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      void this.write({ type: 'control_request', request_id: id, request }).catch(error => {
        const item = this.pending.get(id);
        if (!item) return;
        clearTimeout(item.timer);
        this.pending.delete(id);
        item.reject(error instanceof Error ? error : new Error('Claude CLI control write failed.'));
      });
    });
  }

  private write(value: Record<string, unknown>): Promise<void> {
    const child = this.child;
    if (!child || this.ended || this.closing || child.stdin.destroyed) {
      return Promise.reject(this.failure ?? new Error('Claude CLI is closed.'));
    }
    const line = JSON.stringify(value) + '\n';
    const bytes = Buffer.byteLength(line);
    if (bytes > FRAME_BYTES) return Promise.reject(new Error('Claude CLI message exceeds the 8 MiB limit.'));
    if (this.queuedBytes + bytes > FRAME_BYTES) return Promise.reject(new Error('Claude CLI input is busy.'));
    this.queuedBytes += bytes;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.writes.delete(cancel);
        this.queuedBytes -= bytes;
        if (error) reject(error); else resolve();
      };
      const cancel = (error: Error) => settle(error);
      const timer = setTimeout(() => settle(new Error('Claude CLI input write timed out; the message was not retried.')),
        this.options.controlTimeoutMs ?? 15_000);
      this.writes.add(cancel);
      try {
        child.stdin.write(line, 'utf8', error => settle(error ? new Error('Claude CLI input write failed.') : undefined));
      } catch {
        settle(new Error('Claude CLI input write failed.'));
      }
    });
  }

  private receive(chunk: Buffer): void {
    if (this.ended || this.closing) return;
    this.buffered = Buffer.concat([this.buffered, chunk]);
    let start = 0;
    while (start < this.buffered.length) {
      const newline = this.buffered.indexOf(10, start);
      if (newline < 0) break;
      if (newline - start > FRAME_BYTES) return this.fail(new Error('Claude CLI output exceeds the 8 MiB frame limit.'));
      const line = this.buffered.subarray(start, newline).toString('utf8').trim();
      start = newline + 1;
      if (!line) continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch { return this.fail(new Error('Claude CLI returned malformed stream JSON.')); }
      if (!record(value) || typeof value.type !== 'string') {
        return this.fail(new Error('Claude CLI returned an invalid stream frame.'));
      }
      if (value.type === 'control_response' && record(value.response)) {
        const response = value.response;
        const id = typeof response.request_id === 'string' ? response.request_id : '';
        const item = this.pending.get(id);
        if (item) {
          this.pending.delete(id);
          clearTimeout(item.timer);
          if (response.subtype === 'success') item.resolve(response.response);
          else item.reject(new Error('Claude CLI rejected the control request.'));
        }
      }
      try { this.options.onMessage(value); } catch {
        return this.fail(new Error('Claude CLI event handling failed.'));
      }
      if (this.ended || this.closing) return;
    }
    this.buffered = Buffer.from(this.buffered.subarray(start));
    if (this.buffered.length > FRAME_BYTES) this.fail(new Error('Claude CLI output exceeds the 8 MiB frame limit.'));
  }

  private rejectPending(error: Error): void {
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
    for (const cancel of [...this.writes]) cancel(error);
  }

  private fail(error: Error): void {
    if (this.ended) return;
    this.failure ??= error;
    this.rejectPending(error);
    void this.close().catch(() => { /* An unconfirmed exit must retain the manager's writer lease. */ });
  }

  private finish(error?: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.ready = false;
    this.buffered = Buffer.alloc(0);
    this.stderr = Buffer.alloc(0);
    this.job?.stop();
    this.job = undefined;
    this.rejectPending(error ?? new Error('Claude CLI exited.'));
    this.resolveExit?.();
    try { this.options.onExit(error); } catch { /* Consumer failure must not crash the host. */ }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.ready = false;
    this.rejectPending(this.failure ?? new Error('Claude CLI was closed.'));
    this.closePromise = this.terminateOwnedTree();
    return this.closePromise;
  }

  private async terminateOwnedTree(): Promise<void> {
    const child = this.child;
    if (!child) { this.finish(this.failure); return; }
    const pid = child.pid;
    if (this.ended || !pid) {
      // A failed spawn emits 'error' without a usable PID or 'exit'.
      this.finish(this.failure);
      return;
    }
    // End the streaming input first, giving an idle CLI time to flush its
    // persisted transcript and exit before Desktop opens the same Session ID.
    // This is transport shutdown; it never sends a slash command or user text.
    try { child.stdin.end(); } catch { /* Escalate only for this owned process. */ }
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.exitedPromise, new Promise<void>(resolve => { drainTimer = setTimeout(resolve, 750); })]);
    if (drainTimer) clearTimeout(drainTimer);
    if (this.ended) return;
    if (process.platform === 'win32') {
      const job = this.job;
      this.job = undefined;
      job?.stop();
      // /PID targets only the process created above. Never kill by executable
      // name: an independently opened Claude terminal belongs to the user.
      if (!job) await new Promise<void>(resolve => {
        let killer: ReturnType<typeof spawn>;
        const done = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { try { killer?.kill(); } catch { /* Gone. */ } resolve(); }, 3_000);
        try {
          killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
          killer.once('error', done);
          killer.once('exit', done);
        } catch { done(); }
      });
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* Gone. */ } }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.exitedPromise, new Promise<void>(resolve => { timer = setTimeout(resolve, 1_500); })]);
    if (timer) clearTimeout(timer);
    // A POSIX group may still contain a tool child after its CLI parent exits.
    if (process.platform !== 'win32') {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* Owned group already gone. */ }
    } else if (!this.ended) {
      try { child.kill('SIGKILL'); } catch { /* Gone. */ }
    }
    if (!this.ended) {
      let finalTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.exitedPromise, new Promise<void>(resolve => { finalTimer = setTimeout(resolve, 1_000); })]);
      if (finalTimer) clearTimeout(finalTimer);
    }
    if (!this.ended) throw new Error('Claude CLI exit could not be confirmed. Keep this session closed in Desktop until the owned process exits.');
  }
}
