/** Linux-only stdio service. This process never opens a network listener. */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import { ClaudeManager } from './manager.js';
import { ClaudeError, record, resolveClaudeCommand, type ClaudeConfig } from './state.js';
import { checkClaudeNetwork } from './launch-safety.js';
import { parseWslConfiguration, wslViewKey, type WslConfiguration } from './wsl-config.js';
import { isWslMethod, JsonLineDecoder, WSL_FRAME_BYTES, WSL_PENDING_LIMIT, WSL_PROTOCOL_VERSION, WSL_REQUEST_BYTES,
  type WslMethod } from './wsl-protocol.js';

class WslOutputTooLarge extends Error {}

export interface WslWorkerOptions {
  input: Readable;
  output: Writable;
  finish: (code: number) => void;
  /** Tests inject a private synthetic home; no IPC method can change these values. */
  homeForTest?: string;
  userForTest?: string;
  nodeVersionForTest?: string;
}
function supportedNode(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 22 || major === 22 && minor >= 19;
}
export async function nativeWslConfig(config: WslConfiguration, home: string): Promise<ClaudeConfig> {
  const projects = [];
  const seen = new Set<string>();
  for (const project of config.projects) {
    let cwd: string;
    try {
      cwd = await fs.realpath(project.cwd);
      if (!(await fs.stat(cwd)).isDirectory()) throw new Error();
    } catch { continue; } // Unavailable roots never broaden access or stop unrelated authorized tasks.
    if (seen.has(cwd)) continue;
    seen.add(cwd); projects.push({ ...project, cwd });
  }
  let claudeHome = path.join(home, '.claude');
  try {
    claudeHome = await fs.realpath(claudeHome);
    if (!(await fs.stat(claudeHome)).isDirectory()) throw new Error();
  } catch (error) {
    if (config.claudeHome || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new ClaudeError(503, 'wsl_claude_home_missing', 'WSL Claude 配置目录不存在或无权访问，请填写与桌面版相同的目录。');
    }
  }
  return { enabled: config.enabled, claudeHome, projects, wslHome: home, discoverProjects: config.projects.length === 0,
    defaultPermissionMode: config.defaultPermissionMode, ...(config.proxy ? { proxy: config.proxy } : {}),
    ...(config.executable ? { executable: config.executable } : {}) };
}

/** Only configuration and typed provider requests cross this pipe; no shell commands are accepted. */
export function startWslWorker(options: WslWorkerOptions): { close: () => Promise<void> } {
  let manager: ClaudeManager | undefined;
  let configuration: WslConfiguration | undefined;
  let nativeConfig: ClaudeConfig | undefined;
  let closing: Promise<void> | undefined;
  let stopping = false;
  let initialized = false;
  let installationId = '';
  let currentRuntimeKey = '';
  let finished = false;
  let lifecycle = Promise.resolve();
  let queuedBytes = 0;
  const ids = new Set<string>();
  const inflight = new Set<Promise<void>>();
  const home = options.homeForTest ?? os.userInfo().homedir;
  const actualUser = options.userForTest ?? os.userInfo().username;
  const version = options.nodeVersionForTest ?? process.versions.node;
  const finish = (code: number) => {
    if (finished) return; finished = true;
    try { options.finish(code); } catch { /* Finish is an owner callback. */ }
  };
  const output = (value: unknown): Promise<void> => {
    let line: string;
    try { line = JSON.stringify(value) + '\n'; } catch { return Promise.reject(new Error('Invalid WSL output.')); }
    const bytes = Buffer.byteLength(line);
    if (bytes > WSL_FRAME_BYTES) return Promise.reject(new WslOutputTooLarge('WSL response is too large.'));
    if (queuedBytes + bytes > WSL_FRAME_BYTES * 2 || options.output.destroyed) {
      return Promise.reject(new Error('WSL output exceeded its bounded queue.'));
    }
    queuedBytes += bytes;
    return new Promise<void>((resolve, reject) => {
      options.output.write(line, 'utf8', error => {
        queuedBytes -= bytes;
        if (error) reject(error); else resolve();
      });
    });
  };
  const close = (): Promise<void> => closing ??= (async () => {
    stopping = true;
    await lifecycle.catch(() => {});
    await manager?.close();
    // Closing marks the manager closed before waiting: pending creates cannot
    // acquire a new child after the worker has acknowledged shutdown.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled([...inflight]), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('WSL requests did not settle during shutdown.')), 10_000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  })();
  const fail = () => { void close().catch(() => {}).finally(() => finish(1)); };
  const configure = async (raw: unknown): Promise<void> => {
    const parsed = parseWslConfiguration(raw);
    if (parsed.wsl.user !== actualUser) throw new ClaudeError(503, 'wsl_user_mismatch', 'WSL 实际用户与设置不同，已停止接入。请填写运行 Claude Desktop 的用户名。');
    if (configuration && (configuration.wsl.distribution !== parsed.wsl.distribution || configuration.wsl.user !== parsed.wsl.user)) {
      throw new ClaudeError(409, 'wsl_runtime_changed', 'WSL 发行版或用户已变化，请重新连接。');
    }
    const checked = await nativeWslConfig(parsed, home);
    configuration = parsed;
    nativeConfig = checked;
    currentRuntimeKey = wslViewKey(installationId, parsed);
  };
  const initialize = async (raw: unknown): Promise<void> => {
    if (initialized) throw new ClaudeError(409, 'wsl_already_initialized', 'WSL 连接已初始化。');
    if (process.platform !== 'linux' || !supportedNode(version)) {
      throw new ClaudeError(503, 'wsl_node_required', 'WSL helper 需要 Linux Node.js 22.19 或更新版本。请检查 Node 程序路径。');
    }
    const body = record(raw);
    if (typeof body.installationId !== 'string' || !/^[a-f0-9]{64}$/.test(body.installationId)) {
      throw new ClaudeError(422, 'wsl_installation_invalid', 'WSL 安装标识无效。');
    }
    if (!path.isAbsolute(home)) throw new ClaudeError(503, 'wsl_home_invalid', 'WSL 用户主目录无效。');
    installationId = body.installationId;
    await configure(body.config);
    if (nativeConfig?.enabled) {
      // The helper may still read history after a failed probe. Any CLI launch
      // is checked again and fails definitively before sending user text.
      await resolveClaudeCommand(nativeConfig).then(command => command && checkClaudeNetwork(nativeConfig!, command.command)).catch(() => {});
    }
    const dataDir = path.join(home, '.local', 'state', 'agentrelay', 'wsl', body.installationId);
    // No credentials or native session files are copied into this private state directory.
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(dataDir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new ClaudeError(503, 'wsl_state_permissions', 'AgentRelay 的 WSL 状态目录必须由当前用户独占（权限 700），且不能是符号链接。');
    }
    manager = new ClaudeManager(dataDir, { loadConfig: async () => nativeConfig!, publish: conversation => {
      if (!stopping) void output({ v: WSL_PROTOCOL_VERSION, event: 'conversation', conversation }).catch(fail);
    } });
    initialized = true;
  };
  const replyError = async (id: string, error: unknown) => {
    await output({ v: WSL_PROTOCOL_VERSION, id, error: error instanceof ClaudeError
      ? { status: error.status, code: error.code, message: error.message, definite: true }
      : { code: 'wsl_operation_unknown', message: 'WSL 操作未能确认，请查看原会话，消息不会自动重发。', definite: false } });
  };
  const dispatch = async (method: WslMethod, params: unknown[], expectedRuntimeKey: unknown): Promise<unknown> => {
    if (!manager || !initialized) throw new ClaudeError(503, 'wsl_not_initialized', 'WSL 连接尚未就绪。');
    if (expectedRuntimeKey !== currentRuntimeKey) {
      throw new ClaudeError(409, 'configuration_changed', 'Claude 运行环境已变化，请刷新并重新确认要接续的会话。');
    }
    switch (method) {
      case 'status': {
        const status = await manager.status();
        const missing = (configuration?.projects.length ?? 0) - (nativeConfig?.projects.length ?? 0);
        if (missing > 0) status.message = `${missing} 个不可用的项目已忽略，请在电脑检查目录是否存在、可访问或重复。` + (status.message ?? '');
        return status;
      }
      case 'models': return manager.models();
      case 'projects': return manager.projects();
      case 'list': return manager.list(params[0] as number, params[1] as string | undefined);
      case 'history': return manager.history(params[0], params[1] as number, params[2] as string | undefined,
        params[3] === 'summary' || params[3] === 'detail' ? params[3] : undefined);
      case 'file': return manager.file(params[0], params[1]);
      case 'create': return manager.create(params[0]);
      case 'send': return manager.send(params[0], params[1]);
      case 'respond': return manager.respond(params[0], params[1]);
      case 'stop': return manager.stop(params[0], params[1]);
      case 'desktop': return manager.desktop(params[0], params[1]);
      case 'release': return manager.release(params[0], params[1]);
      case 'getOperation': return manager.getOperation(params[0] as string);
    }
  };
  const receive = (raw: unknown) => {
    const frame = record(raw);
    if (stopping || frame.v !== WSL_PROTOCOL_VERSION || typeof frame.id !== 'string' ||
        !/^[a-zA-Z0-9-]{1,80}$/.test(frame.id) || !Array.isArray(frame.params) || frame.params.length > 4 ||
        (frame.method !== 'initialize' && frame.method !== 'configure' && frame.method !== 'close' && !isWslMethod(frame.method)) ||
        ids.has(frame.id) || ids.size >= WSL_PENDING_LIMIT) throw new Error('Invalid WSL protocol request.');
    const id = frame.id, params = frame.params;
    ids.add(id);
    let result: Promise<unknown>;
    if (frame.method === 'initialize' || frame.method === 'configure') {
      const method = frame.method;
      result = lifecycle.then(() => {
        if (method === 'configure' && !initialized) throw new ClaudeError(503, 'wsl_not_initialized', 'WSL 连接尚未就绪。');
        return method === 'initialize' ? initialize(params[0]) : configure(params[0]);
      }).then(() => ({ ready: true }));
      lifecycle = result.then(() => {}, () => {});
    } else if (frame.method === 'close') {
      stopping = true;
      result = close().then(() => ({ closed: true }));
    } else {
      const method = frame.method;
      result = lifecycle.then(() => dispatch(method, params, frame.runtimeKey));
    }
    let closeFailed = false;
    const task = result.then(async result => {
      try { await output({ v: WSL_PROTOCOL_VERSION, id, result }); }
      catch (error) {
        if (!(error instanceof WslOutputTooLarge)) throw error;
        await replyError(id, new ClaudeError(413, 'wsl_response_too_large', '这页内容超出 WSL 传输上限，请缩小历史页或在电脑查看；当前任务仍在运行。'));
      }
    }, error => { closeFailed = true; return replyError(id, error); })
      .catch(fail).finally(() => {
        ids.delete(id); inflight.delete(task);
        if (frame.method === 'close') finish(closeFailed ? 1 : 0);
      });
    if (frame.method !== 'close') inflight.add(task);
  };
  const decoder = new JsonLineDecoder(WSL_REQUEST_BYTES, receive);
  options.input.on('data', (chunk: Buffer | string) => {
    try { decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); } catch { fail(); }
  });
  options.input.once('end', () => { void close().then(() => finish(0), () => finish(1)); });
  options.input.once('error', fail);
  options.output.once('error', fail);
  options.input.resume();
  return { close };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const worker = startWslWorker({ input: process.stdin, output: process.stdout, finish: code => { process.exitCode = code; process.stdin.pause();
    process.stdout.end(() => process.exit(code)); } });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => { void worker.close().then(() => process.exit(0), () => process.exit(1)); });
}
