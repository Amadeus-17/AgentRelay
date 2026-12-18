import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { ClaudeConversation } from '../../../shared/claude.js';
import { ClaudeError, record } from './state.js';
import { linuxPath, parseWslConfiguration, wslViewKey, type WslConfiguration } from './wsl-config.js';
import { JsonLineDecoder, WSL_FRAME_BYTES, WSL_PENDING_LIMIT, WSL_PROTOCOL_VERSION, WSL_REQUEST_BYTES, type WslMethod } from './wsl-protocol.js';
import { systemEnvironment } from '../../system-process.js';

interface Pending { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
export interface WslClientOptions {
  publish?: (conversation: ClaudeConversation) => void;
  /** Test seams never originate in remote API inputs. */
  spawnForTest?: typeof spawn;
  platformForTest?: NodeJS.Platform;
  commandForTest?: { command: string; args: string[] };
  requestTimeoutMs?: number;
  closeTimeoutMs?: number;
}
export function wslExecutable(): string {
  return path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
}
export function wslPrefix(config: WslConfiguration): string[] {
  return ['--distribution', config.wsl.distribution, '--user', config.wsl.user, '--cd', '/', '--exec'];
}
export const bundledWslNodePath = fileURLToPath(new URL('../../../../../runtime/wsl/node', import.meta.url));

export async function captureWslPath(config: WslConfiguration, windowsPath: string,
  spawnProcess: typeof spawn = spawn): Promise<string> {
  const child = spawnProcess(wslExecutable(), [...wslPrefix(config), '/usr/bin/wslpath', '-a', '-u', windowsPath],
    { env: systemEnvironment(), windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise<string>((resolve, reject) => {
    let output = Buffer.alloc(0), settled = false;
    const finish = (error?: Error, value?: string) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) { child.kill(); reject(error); } else resolve(value!);
    };
    const timer = setTimeout(() => finish(new ClaudeError(503, 'wsl_path_timeout', 'WSL 启动或路径转换超时，请检查发行版与用户。')), 20_000);
    child.stdout!.on('data', (chunk: Buffer) => {
      output = Buffer.concat([output, chunk]);
      if (output.length > 16 * 1024) finish(new ClaudeError(503, 'wsl_path_invalid', 'WSL 路径转换输出无效。'));
    });
    child.stdout!.on('error', () => finish(new ClaudeError(503, 'wsl_path_failed', '无法读取 WSL 路径转换结果。')));
    child.stderr!.on('data', () => { /* WSL diagnostics remain private. */ });
    child.stderr!.on('error', () => {});
    child.once('error', () => finish(new ClaudeError(503, 'wsl_unavailable', '无法启动 WSL，请检查 Windows 中的 WSL 安装。')));
    child.once('close', code => {
      if (code !== 0) return finish(new ClaudeError(503, 'wsl_path_failed', '无法访问 WSL 发行版、用户或安装目录。请先在电脑检查 WSL 设置。'));
      try { finish(undefined, linuxPath(output.toString('utf8').trim(), 'WSL 安装路径')); }
      catch { finish(new ClaudeError(503, 'wsl_path_invalid', 'WSL 返回的安装路径无效。')); }
    });
  });
}

/** One host-owned WSL stdio connection, with no automatic request replay. */
export class WslClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private startPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private ended = false;
  private closing = false;
  private ready = false;
  private launchFailed = false;
  private queuedBytes = 0;
  private currentRuntimeKey: string;
  private readonly pending = new Map<string, Pending>();
  private resolveExit!: () => void;
  private readonly exited = new Promise<void>(resolve => { this.resolveExit = resolve; });
  constructor(private readonly config: WslConfiguration, private readonly installationId: string, private readonly options: WslClientOptions = {}) { this.currentRuntimeKey = wslViewKey(installationId, config); }
  get isAlive(): boolean { return this.ready && !this.ended && !this.closing; }
  get hasExited(): boolean { return this.ended || this.launchFailed && !this.child; }

  start(): Promise<void> { return this.startPromise ??= this.launch().catch(error => { this.launchFailed = true; throw error; }); }
  private async launch(): Promise<void> {
    if (this.closing || this.ended) throw new ClaudeError(503, 'wsl_closed', 'WSL 连接已关闭。');
    const create = this.options.spawnForTest ?? spawn;
    let command: string, args: string[];
    if (this.options.commandForTest) ({ command, args } = this.options.commandForTest);
    else {
      if ((this.options.platformForTest ?? process.platform) !== 'win32') {
        throw new ClaudeError(503, 'wsl_windows_required', 'WSL 接入需要在 Windows 上运行 AgentRelay 网关。');
      }
      const worker = await captureWslPath(this.config, fileURLToPath(new URL('./wsl-worker.js', import.meta.url)), create);
      let node = this.config.wsl.nodeExecutable;
      if (!node && await fs.stat(bundledWslNodePath).then(value => value.isFile(), () => false)) {
        node = await captureWslPath(this.config, bundledWslNodePath, create);
      }
      command = wslExecutable();
      args = [...wslPrefix(this.config), node || '/usr/bin/node', worker];
    }
    if (this.closing || this.ended) throw new ClaudeError(503, 'wsl_closed', 'WSL 连接已关闭。');
    try {
      this.child = create(command, args, { env: systemEnvironment(), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
    } catch { throw new ClaudeError(503, 'wsl_launch_failed', '无法启动 WSL helper，请检查 Linux Node 程序和安装路径。'); }
    const child = this.child;
    const decoder = new JsonLineDecoder(WSL_FRAME_BYTES, value => this.receive(value));
    child.stdout.on('data', (chunk: Buffer) => { try { decoder.push(Buffer.from(chunk)); } catch { this.fail(new Error('WSL 返回了无效的协议数据。')); } });
    child.stderr.on('data', () => { /* Never expose raw diagnostics, paths or credentials. */ });
    child.stderr.on('error', () => {});
    child.stdout.on('error', () => this.fail(new Error('WSL 输出连接中断。')));
    child.stdin.on('error', () => this.fail(new Error('WSL 输入连接中断，操作不会自动重发。')));
    child.once('error', () => {
      this.fail(new Error('WSL helper 无法运行，请检查 Linux Node 程序和发行版。'));
      if (!child.pid) { this.ended = true; this.ready = false; this.resolveExit(); }
    });
    child.once('close', () => {
      this.ended = true; this.ready = false; this.resolveExit();
      this.rejectPending(new Error('WSL 连接已退出，未确认的操作不会重发。'));
    });
    try {
      await this.requestRaw('initialize', [{ installationId: this.installationId, config: this.config }]);
      this.ready = true;
    } catch (error) {
      child.stdin.end();
      if (!this.ended) child.kill();
      if (error instanceof ClaudeError) throw error;
      throw new ClaudeError(503, 'wsl_initialize_failed', 'WSL helper 未能就绪。请检查发行版、用户名和 Linux Node（22.19 或更新版）路径。');
    }
  }
  async request<T>(method: WslMethod | 'configure', params: unknown[] = [], expectedRuntimeKey?: string): Promise<T> {
    await this.start();
    const value = await this.requestRaw(method, params, expectedRuntimeKey ?? this.currentRuntimeKey);
    if (method === 'configure') this.currentRuntimeKey = wslViewKey(this.installationId, parseWslConfiguration(params[0]));
    return value as T;
  }
  private requestRaw(method: WslMethod | 'initialize' | 'configure' | 'close', params: unknown[], runtimeKey?: string): Promise<unknown> {
    const child = this.child;
    if (!child || this.ended || this.closing && method !== 'close' || child.stdin.destroyed) return Promise.reject(new Error('WSL 连接不可用。'));
    if (this.pending.size >= WSL_PENDING_LIMIT) return Promise.reject(new Error('WSL 请求过多，请稍后重试。'));
    const id = randomUUID(), line = JSON.stringify({ v: WSL_PROTOCOL_VERSION, id, method, params, ...(runtimeKey ? { runtimeKey } : {}) }) + '\n';
    const bytes = Buffer.byteLength(line);
    if (bytes > WSL_REQUEST_BYTES || this.queuedBytes + bytes > WSL_REQUEST_BYTES * 2) return Promise.reject(new Error('WSL 输入超过缓冲上限。'));
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('WSL 未在时限内确认操作；请核对会话，消息不会自动重发。'));
      }, method === 'close' ? this.options.closeTimeoutMs ?? 12_000 : this.options.requestTimeoutMs ?? 40_000);
      this.pending.set(id, { resolve, reject, timer });
      this.queuedBytes += bytes;
      try {
        child.stdin.write(line, 'utf8', error => {
          this.queuedBytes -= bytes;
          if (error) {
            const item = this.pending.get(id);
            if (item) { clearTimeout(item.timer); this.pending.delete(id); item.reject(new Error('WSL 写入未能确认；消息不会重发。')); }
          }
        });
      } catch {
        this.queuedBytes -= bytes;
        clearTimeout(timer); this.pending.delete(id); reject(new Error('WSL 写入未能确认；消息不会重发。'));
      }
    });
  }
  private receive(raw: unknown): void {
    const frame = record(raw);
    if (frame.v !== WSL_PROTOCOL_VERSION) return this.fail(new Error('WSL 协议版本不匹配。'));
    if (frame.event === 'conversation') {
      const conversation = record(frame.conversation);
      if (!this.closing && typeof conversation.id === 'string') this.options.publish?.(conversation as unknown as ClaudeConversation);
      return;
    }
    if (typeof frame.id !== 'string') return this.fail(new Error('WSL 响应缺少请求标识。'));
    const item = this.pending.get(frame.id);
    if (!item) return; // A timed-out response is never used to dispatch the request again.
    clearTimeout(item.timer); this.pending.delete(frame.id);
    if (frame.error) {
      const error = record(frame.error);
      if (error.definite === true && typeof error.status === 'number' && error.status >= 400 && error.status <= 599 &&
          typeof error.code === 'string' && typeof error.message === 'string') {
        item.reject(new ClaudeError(error.status, error.code.slice(0, 100), error.message.slice(0, 2000)));
      } else item.reject(new Error('WSL 操作未能确认；消息不会自动重发。'));
    } else item.resolve(frame.result);
  }
  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }
  private fail(error: Error): void {
    this.ready = false;
    this.rejectPending(error);
    this.child?.stdin.end(); // EOF makes the Linux owner close only its own Claude children.
  }
  close(): Promise<void> { return this.closePromise ??= this.shutdown(); }
  private async shutdown(): Promise<void> {
    this.closing = true;
    if (this.startPromise) await this.startPromise.catch(() => {});
    const child = this.child;
    if (!child || this.ended) return;
    let confirmed = false;
    try { await this.requestRaw('close', []); confirmed = true; }
    catch { /* EOF below still asks the Linux owner to close. Do not claim a successful handoff. */ }
    child.stdin.end();
    const exited = await Promise.race([this.exited.then(() => true), new Promise<false>(resolve => {
      const timer = setTimeout(() => resolve(false), this.options.closeTimeoutMs ?? 12_000); timer.unref();
    })]);
    if (!exited || !confirmed) {
      if (!exited) child.kill();
      throw new Error('WSL 未确认关闭。请在电脑核对这条会话，不能同时在桌面版和手机继续。');
    }
  }
}
