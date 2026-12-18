import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ClaudeConversation, ClaudeConversationPage, ClaudeHistory, ClaudeOperation, ClaudeOperationKind,
  ClaudeRuntimeIdentity, ClaudeStatus } from '../../../shared/claude.js';
import { ClaudeManager } from './manager.js';
import { ClaudeError, loadClaudeConfig, nativeClaudeRuntimeKey, parseId, readJson, record } from './state.js';
import { readRuntimeConfiguration, wslIdentity, wslRuntimeKey, wslViewKey, type RuntimeConfiguration, type WslConfiguration } from './wsl-config.js';
import { WslClient, type WslClientOptions } from './wsl-client.js';
import { WslOperations } from './wsl-operations.js';
import type { ClaudeBackend, WslMethod } from './wsl-protocol.js';
import { ClaudeQuotaCache } from './quota.js';

interface RuntimeOptions {
  publish?: (conversation: ClaudeConversation) => void;
  poll?: boolean;
  nativeFactoryForTest?: () => ClaudeBackend;
  wslFactoryForTest?: (config: WslConfiguration, identity: string, options: WslClientOptions) => WslClient;
}
interface Selection { config: RuntimeConfiguration; identity: ClaudeRuntimeIdentity; native?: ClaudeBackend; wsl?: WslClient }
const unavailableCapabilities: ClaudeStatus['capabilities'] = { list: false, history: false, send: false, stop: false,
  approve: false, createConversation: false, resume: false, steer: false, queue: false, images: false };

/** Auth stays on Windows; all WSL history, files and CLI ownership stay in Linux. */
export class ClaudeRuntimeManager implements ClaudeBackend {
  private native: ClaudeBackend | undefined;
  private wsl: { client: WslClient; key: string; config: string; identity: ClaudeRuntimeIdentity } | undefined;
  private closed = false;
  private publishing = true;
  private monitor: ReturnType<typeof setInterval> | undefined;
  private transition: Promise<void> = Promise.resolve();
  private pendingTransitions = 0;
  private polling = false;
  private readonly operations: WslOperations;
  private readonly quota: ClaudeQuotaCache;
  constructor(private readonly dataDir: string, private readonly options: RuntimeOptions = {}) {
    this.operations = new WslOperations(path.join(dataDir, 'claude', 'wsl-operations'));
    this.quota = new ClaudeQuotaCache(path.join(dataDir, 'claude', 'wsl-quota'));
    if (options.poll !== false) this.monitor = setInterval(() => {
      if ((this.native || this.wsl) && this.pendingTransitions === 0 && !this.polling) {
        void this.pollConfiguration().catch(() => {});
      }
    }, 5000).unref();
  }
  private async identity(config: RuntimeConfiguration): Promise<ClaudeRuntimeIdentity> {
    const storageKey = (location: string, home: string) =>
      createHash('sha256').update(JSON.stringify([config.runtime, location, home])).digest('hex');
    if (config.runtime === 'wsl') return { kind: 'wsl', distribution: config.wsl.distribution, user: config.wsl.user,
      storageKey: storageKey(wslIdentity(this.dataDir, config), config.claudeHome ?? ''),
      label: `WSL · ${config.wsl.distribution} · ${config.wsl.user}`,
      key: wslViewKey(wslIdentity(this.dataDir, config), config) };
    const local = await loadClaudeConfig(this.dataDir);
    return { kind: 'native', label: process.platform === 'win32' ? 'Windows 本机' : '本机 CLI',
      storageKey: storageKey(this.dataDir, local.claudeHome), key: nativeClaudeRuntimeKey(this.dataDir, local) };
  }
  private async pollConfiguration(): Promise<void> {
    if (this.closed || this.polling || this.pendingTransitions > 0 || (!this.native && !this.wsl)) return;
    this.polling = true;
    try {
      const config = await readRuntimeConfiguration(this.dataDir);
      if (this.closed || this.pendingTransitions > 0) return;
      if (this.publishing && config.runtime === 'native' && this.native && !this.wsl) return;
      if (this.publishing && config.runtime === 'wsl' && config.enabled && !this.native && this.wsl && !this.wsl.client.hasExited
          && this.wsl.key === wslRuntimeKey(config) && this.wsl.config === JSON.stringify(config)) return;
      await this.enqueueSelection(false);
    } catch {
      if (!this.closed) await this.enqueueSelection(false).catch(() => {});
    } finally {
      this.polling = false;
    }
  }
  private async selection(required = true, allowFastPath = true): Promise<Selection> {
    if (allowFastPath && !this.closed && this.pendingTransitions === 0 && this.publishing && (this.native || this.wsl)) {
      try {
        const config = await readRuntimeConfiguration(this.dataDir);
        if (!this.closed && this.pendingTransitions === 0 && this.publishing) {
          if (config.runtime === 'native' && this.native && !this.wsl) {
            const identity = await this.identity(config);
            if (!this.closed && this.pendingTransitions === 0 && this.publishing && this.native && !this.wsl) {
              return { config, identity, native: this.native };
            }
          } else if (config.runtime === 'wsl' && config.enabled && !this.native && this.wsl && !this.wsl.client.hasExited
              && this.wsl.key === wslRuntimeKey(config) && this.wsl.config === JSON.stringify(config)) {
            return { config, identity: this.wsl.identity, wsl: this.wsl.client };
          }
        }
      } catch {
        // Fall through to the serialized transition so malformed/revoked config still tears down any active WSL worker.
      }
    }
    return this.enqueueSelection(required);
  }
  private enqueueSelection(required: boolean): Promise<Selection> {
    this.pendingTransitions += 1;
    const operation = this.transition.then(async (): Promise<Selection> => {
      if (this.closed) throw new ClaudeError(503, 'shutting_down', '网关正在关闭。');
      const config = await readRuntimeConfiguration(this.dataDir), identity = await this.identity(config);
      this.publishing = true;
      if (config.runtime === 'native') {
        if (this.wsl) { const previous = this.wsl; await previous.client.close(); if (this.wsl === previous) this.wsl = undefined; }
        if (!this.native) this.native = this.options.nativeFactoryForTest?.() ?? new ClaudeManager(this.dataDir,
          { publish: conversation => { void this.identity({ runtime: 'native', enabled: true }).then(runtime => {
            if (!this.closed && this.publishing && this.native) this.options.publish?.({ ...conversation, runtime });
          }).catch(() => {}); } });
        return { config, identity, native: this.native };
      }
      if (this.native) { const previous = this.native; await previous.close(); if (this.native === previous) this.native = undefined; }
      const key = wslRuntimeKey(config), serialized = JSON.stringify(config);
      if (this.wsl?.client.hasExited) this.wsl = undefined;
      if (this.wsl && (this.wsl.key !== key || !config.enabled)) {
        const previous = this.wsl; await previous.client.close(); if (this.wsl === previous) this.wsl = undefined;
      }
      if (!config.enabled) {
        if (required) throw new ClaudeError(503, 'provider_unconfigured', '请在 Windows 托盘启用 WSL Claude 并添加项目目录。');
        return { config, identity };
      }
      if (!this.wsl) {
        const factory = this.options.wslFactoryForTest ?? ((configuration, id, opts) => new WslClient(configuration, id, opts));
        const client = factory(config, wslIdentity(this.dataDir, config), { publish: conversation => {
          if (!this.closed && this.publishing && this.wsl?.client === client) this.options.publish?.({ ...conversation, runtime: this.wsl.identity });
        } });
        this.wsl = { client, key, config: serialized, identity };
      } else if (this.wsl.config !== serialized) {
        await this.wsl.client.request('configure', [config]);
        this.wsl.config = serialized; this.wsl.identity = identity;
      }
      return { config, identity, wsl: this.wsl.client };
    });
    const guarded = operation.catch(async error => {
      // A malformed/revoked host config cannot leave the old WSL allowlist active.
      this.publishing = false;
      const previous = this.wsl;
      this.wsl = undefined;
      if (previous) await previous.client.close().catch(() => {});
      throw error;
    });
    this.transition = guarded.then(
      () => { this.pendingTransitions -= 1; },
      () => { this.pendingTransitions -= 1; }
    );
    return guarded;
  }
  private decorate(value: ClaudeConversation, identity: ClaudeRuntimeIdentity): ClaudeConversation {
    return { ...value, runtime: identity };
  }
  private async read<T>(method: WslMethod, params: unknown[], select?: Selection): Promise<{ value: T; identity: ClaudeRuntimeIdentity }> {
    const selected = select ?? await this.selection();
    const value = selected.wsl ? await selected.wsl.request<T>(method, params, selected.identity.key)
      : await (selected.native![method] as (...args: unknown[]) => Promise<T>).apply(selected.native, params);
    return { value, identity: selected.identity };
  }
  async status(): Promise<ClaudeStatus> {
    const selected = await this.selection(false);
    const scope = selected.wsl ? selected.identity.key : undefined;
    if (selected.config.runtime === 'wsl' && !selected.wsl) return { provider: 'claude', status: 'unconfigured', runtime: selected.identity,
      message: '在 Windows 托盘选择 WSL 发行版、Linux 用户和项目目录后启用。', capabilities: { ...unavailableCapabilities },
      defaultPermissionMode: selected.config.defaultPermissionMode };
    try {
      const { value } = await this.read<ClaudeStatus>('status', [], selected);
      if (scope) await this.quota.merge(scope, value.quota?.windows).catch(() => {});
      const quota = value.quota ?? (scope ? await this.quota.read(scope) : undefined);
      return { ...value, ...(quota ? { quota } : {}), runtime: selected.identity, ...(selected.wsl && value.status === 'ready' ? {
        message: 'WSL CLI 与项目已找到。登录及模型可用性在首次发送时检查；接续前请退出桌面版中的这条会话。' + (value.message?.includes('不可用的项目') ? ' ' + value.message : '') } : {}) };
    } catch (error) {
      if (!selected.wsl) throw error;
      const quota = scope ? await this.quota.read(scope) : undefined;
      return { provider: 'claude', status: 'offline', runtime: selected.identity, capabilities: { ...unavailableCapabilities },
        ...(quota ? { quota } : {}),
        defaultPermissionMode: selected.config.runtime === 'wsl' ? selected.config.defaultPermissionMode : 'default',
        message: error instanceof ClaudeError ? error.message : 'WSL 连接不可用，请在 Windows 托盘检查发行版、用户、Node 与 Claude 路径。' };
    }
  }
  async projects() { return (await this.read<Awaited<ReturnType<ClaudeManager['projects']>>>('projects', [])).value; }
  async list(limit: number, cursor?: string): Promise<ClaudeConversationPage> {
    const { value, identity } = await this.read<ClaudeConversationPage>('list', [limit, cursor]);
    return { ...value, data: value.data.map(item => this.decorate(item, identity)) };
  }
  async history(id: unknown, limit: number, before?: string): Promise<ClaudeHistory> {
    const { value, identity } = await this.read<ClaudeHistory>('history', [id, limit, before]);
    return { ...value, conversation: this.decorate(value.conversation, identity) };
  }
  async file(id: unknown, requested: unknown) {
    return (await this.read<Awaited<ReturnType<ClaudeManager['file']>>>('file', [id, requested])).value;
  }
  private async mutate(kind: ClaudeOperationKind, id: unknown, input: unknown): Promise<ClaudeOperation> {
    const selected = await this.selection(true, false), body = record(input), target = kind === 'create' ? null : parseId(id);
    if (body.runtimeKey !== undefined && body.runtimeKey !== selected.identity.key) {
      throw new ClaudeError(409, 'configuration_changed', 'Claude 运行环境已变化，请刷新并重新确认要接续的会话。');
    }
    const params = kind === 'create' ? [input] : [id, input];
    if (!selected.wsl) {
      if (await this.operations.get(parseId(body.opId))) throw new ClaudeError(409, 'operation_conflict', '此操作标识属于 WSL 运行环境，请核对原会话。');
      const nativeInput = { ...body, runtimeKey: selected.identity.key };
      const nativeParams = kind === 'create' ? [nativeInput] : [id, nativeInput];
      return (selected.native![kind] as (...args: unknown[]) => Promise<ClaudeOperation>).apply(selected.native, nativeParams);
    }
    try {
      await readJson(path.join(this.dataDir, 'claude', 'operations', parseId(body.opId) + '.json'), 64 * 1024);
      throw new ClaudeError(409, 'operation_conflict', '此操作标识属于本机运行环境，请核对原会话。');
    } catch (error) {
      if (error instanceof ClaudeError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ClaudeError(503, 'operation_unknown', '旧操作记录无法确认，已阻止跨运行环境重发。');
    }
    return this.operations.run(selected.identity.key!, kind, target, input,
      async () => (await this.read<ClaudeOperation>(kind, params, selected)).value);
  }
  create(input: unknown) { return this.mutate('create', null, input); }
  send(id: unknown, input: unknown) { return this.mutate('send', id, input); }
  respond(id: unknown, input: unknown) { return this.mutate('respond', id, input); }
  stop(id: unknown, input: unknown) { return this.mutate('stop', id, input); }
  release(id: unknown, input: unknown) { return this.mutate('release', id, input); }
  async getOperation(id: string): Promise<ClaudeOperation> {
    const opId = parseId(id), cached = await this.operations.get(opId);
    if (cached && cached.status !== 'unknown') return cached;
    let selected: Selection;
    try { selected = await this.selection(); }
    catch (error) { if (cached) return cached; throw error; }
    const known = await this.operations.get(opId, selected.identity.key,
      async () => (await this.read<ClaudeOperation>('getOperation', [opId], selected)).value);
    if (known) return known;
    return (await this.read<ClaudeOperation>('getOperation', [opId], selected)).value;
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.monitor) clearInterval(this.monitor);
    await this.transition;
    const results = await Promise.allSettled([this.native?.close(), this.wsl?.client.close()]);
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
