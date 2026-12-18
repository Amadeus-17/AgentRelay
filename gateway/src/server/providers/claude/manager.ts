import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { ClaudeConversation, ClaudeConversationPage, ClaudeEffort, ClaudeHistory, ClaudeMessage, ClaudeOperation,
  ClaudePermissionMode, ClaudePermissionRequest, ClaudeQuestion, ClaudeStatus, ClaudeUsage } from '../../../shared/claude.js';
import { ClaudeProcess } from './process.js';
import { claudeResponseId, projectClaudeRecord, readClaudeHistory, scanClaudeHistory,
  type HistorySession, type ProjectedClaudeMessage } from './history.js';
import { ClaudeOperations } from './operations.js';
import { checkClaudeNetwork } from './launch-safety.js';
import { ClaudeQuotaCache, claudeQuotaEvent } from './quota.js';
import { claudeTokenCount, estimateClaudeContext, readClaudeContextInvocation, type ClaudeContextInvocation } from './context-usage.js';
import { readClaudeFile } from './files.js';
import { ClaudeError, cursorString, effortLevel, fail, loadClaudeConfig, modelName, parseId, permissionMode, promptText,
  nativeClaudeRuntimeKey, readJson, record, resolveClaudeCommand, samePath, uuid, writeJson, type ClaudeConfig } from './state.js';

type ProcessOptions = ConstructorParameters<typeof ClaudeProcess>[0];
export interface ProcessHandle {
  readonly isAlive: boolean;
  readonly ownedPid?: number | undefined;
  checkSessionAvailable?(): Promise<void>;
  start(): Promise<void>; send(text: string): Promise<void>;
  respond(id: string, response: Record<string, unknown>): Promise<void>;
  interrupt(): Promise<void>; close(): Promise<void>;
}
interface Runtime {
  claudeHome: string;
  conversation: ClaudeConversation;
  items: ProjectedClaudeMessage[];
  requests: Map<string, ClaudePermissionRequest>;
  process?: ProcessHandle;
  launchedModel?: string;
  source?: HistorySession;
  usage?: ClaudeUsage;
  persistTimer?: ReturnType<typeof setTimeout>;
  eventTimer?: ReturnType<typeof setTimeout>;
  stopTimer?: ReturnType<typeof setTimeout>;
  lastConfig?: string;
  lock?: string;
  lockToken?: string;
  lockUpdate?: Promise<void>;
  releasing?: Promise<void>;
  stopping: boolean;
  shutdownUnconfirmed?: boolean;
  activePromptId?: string;
  streamId?: string;
  contextStreamId?: string;
  contextInvocation?: ClaudeContextInvocation;
  partials: Map<number, { type: string; text: string; name?: string }>;
  frameItems?: Map<string, string[]>;
}
interface Options {
  publish?: (conversation: ClaudeConversation) => void;
  processFactory?: (options: ProcessOptions) => ProcessHandle;
  poll?: boolean;
  /** A local WSL worker supplies validated Linux config without editing native Claude settings. */
  loadConfig?: () => Promise<ClaudeConfig>;
}
const maxItems = 2000;
const maxActive = 4;
const maxMessageBytes = 256 * 1024;
const maxSnapshotBytes = 4 * 1024 * 1024;
const permissionLifetime = 10 * 60_000;
const liveStates = new Set(['running', 'waiting']);
const takeText = (text: unknown, max = maxMessageBytes) => typeof text === 'string' ? text.slice(0, max) : '';
const resultReplyPrefix = 'result:';

function finalReplyRows(turn: ProjectedClaudeMessage[]): ProjectedClaudeMessage[] {
  let offset = turn.length;
  while (offset > 0 && turn[offset - 1]?.kind !== 'tool' && turn[offset - 1]?.kind !== 'user') offset--;
  return turn.slice(offset);
}

function recordedReply(item: ProjectedClaudeMessage): boolean {
  return item.kind === 'assistant' && !item.id.startsWith('stream:') && !item.id.startsWith(resultReplyPrefix);
}

function withResultReplies(items: ProjectedClaudeMessage[]): ProjectedClaudeMessage[] {
  const results = new Map(items.filter(item => item.id.startsWith(resultReplyPrefix))
    .map(item => [item.id.slice(resultReplyPrefix.length), item]));
  if (!results.size) return items;
  const output: ProjectedClaudeMessage[] = [];
  let turn: ProjectedClaudeMessage[] = [];
  const flush = () => {
    const prompt = turn[0];
    const fallback = prompt?.kind === 'user' ? results.get(prompt.id) : undefined;
    const tail = fallback ? finalReplyRows(turn) : [];
    if (!fallback || tail.some(recordedReply)) output.push(...turn);
    else {
      // Replace a settled prefix from the final stream with the complete result.
      const echoed = new Set(tail.filter(item => item.id.startsWith('stream:') &&
        fallback.text.trim().startsWith(item.text.trim())).map(item => item.id));
      output.push(...turn.filter(item => !echoed.has(item.id)), fallback);
    }
  };
  for (const item of items) {
    if (item.id.startsWith(resultReplyPrefix)) continue;
    if (item.kind === 'user') { flush(); turn = []; }
    turn.push(item);
  }
  flush();
  return output;
}
const configFingerprint = (config: ClaudeConfig) => JSON.stringify([config.executable, config.claudeHome,
  config.discoverProjects ? 'discover' : config.projects]);
const processFingerprint = (config: ClaudeConfig, runtime: Runtime) => JSON.stringify([
  config.executable, config.claudeHome, config.proxy, config.wslHome, runtime.conversation.project.id, runtime.conversation.project.cwd,
]);

export class ClaudeManager {
  private runtimes = new Map<string, Runtime>();
  private statusProbe?: { key: string; until: number; result: Promise<{ ready: boolean; message: string }> };
  private changing = new Set<string>();
  private starting = new Set<string>();
  private operations: ClaudeOperations;
  private readonly quota: ClaudeQuotaCache;
  private initialization: Promise<void> | undefined;
  private scan: { key: string; at: number; pending: boolean; promise: Promise<HistorySession[]> } | undefined;
  private monitor: ReturnType<typeof setInterval> | undefined;
  private checking = false;
  private closed = false;
  private closing: Promise<void> | undefined;
  constructor(private dataDir: string, private options: Options = {}) {
    this.operations = new ClaudeOperations(path.join(dataDir, 'claude', 'operations'));
    this.quota = new ClaudeQuotaCache(path.join(dataDir, 'claude', 'quota'));
    if (options.poll !== false) this.monitor = setInterval(() => { void this.checkProcesses().catch(() => {}); }, 1000).unref();
  }
  private async config(required = true): Promise<ClaudeConfig> {
    let config: ClaudeConfig;
    try { config = await (this.options.loadConfig?.() ?? loadClaudeConfig(this.dataDir)); }
    catch { return fail(503, 'configuration_invalid', 'Claude 本机配置无法读取，请在 Windows 托盘中重新保存设置。'); }
    if (config.enabled && config.discoverProjects) {
      const sessions = await this.catalogue(config);
      config = { ...config, projects: [...new Map(sessions.map(session => [session.project.id, session.project])).values()] };
    }
    if (required && (!config.enabled || !config.projects.length)) {
      return fail(503, 'provider_unconfigured', '请在 Windows 托盘中启用 Claude CLI，并选择允许手机访问的项目。');
    }
    return config;
  }
  private checkRuntime(body: Record<string, unknown>, config: ClaudeConfig): void {
    // WSL validates its envelope against the Linux worker's config generation.
    // Native dispatch verifies again after local journal I/O, using the exact
    // config captured for this operation rather than an earlier facade read.
    if (!this.options.loadConfig && body.runtimeKey !== undefined && body.runtimeKey !== nativeClaudeRuntimeKey(this.dataDir, config)) {
      return fail(409, 'configuration_changed', 'Claude 运行环境已变化，请刷新并重新确认会话。');
    }
  }
  private async initialize(): Promise<void> {
    return this.initialization ??= (async () => {
      const directory = path.join(this.dataDir, 'claude', 'sessions');
      const names = await fs.readdir(directory).catch(() => [] as string[]);
      for (const name of names.filter(name => uuid.test(name.replace(/\.json$/, '')) && name.endsWith('.json')).slice(-5000)) {
        try {
          const snapshot = record(await readJson(path.join(directory, name), maxSnapshotBytes + 65536));
          if (typeof snapshot.claudeHome !== 'string' || !path.isAbsolute(snapshot.claudeHome)) continue;
          const conversation = record(snapshot.conversation);
          const project = record(conversation.project);
          if (conversation.id !== name.slice(0, -5) || typeof conversation.title !== 'string' || typeof project.cwd !== 'string'
            || typeof project.id !== 'string' || typeof conversation.updatedAt !== 'string') continue;
          const view = conversation as unknown as ClaudeConversation;
          view.permissionMode = permissionMode(view.permissionMode);
          view.model = modelName(view.model);
          const effort = effortLevel(undefined, view.model, view.effort);
          if (effort === 'default') delete view.effort;
          else view.effort = effort;
          view.status = 'idle'; view.canStop = false; view.canSend = true; view.requiresHandoff = true; view.canRelease = false;
          view.revision = randomUUID();
          delete view.startedAt;
          this.runtimes.set(view.id, { claudeHome: snapshot.claudeHome, conversation: view,
            items: Array.isArray(snapshot.items) ? snapshot.items.filter(validMessage).slice(-maxItems) : [],
            requests: new Map(), stopping: false, partials: new Map() });
        } catch { /* An incomplete private cache never grants access or blocks native history. */ }
      }
    })();
  }
  private async catalogue(config: ClaudeConfig): Promise<HistorySession[]> {
    const key = configFingerprint(config);
    if (!this.scan || this.scan.key !== key || !this.scan.pending && Date.now() - this.scan.at > 15000) {
      const entry = { key, at: Date.now(), pending: true, promise: Promise.resolve([] as HistorySession[]) };
      entry.promise = scanClaudeHistory(config.claudeHome, config.discoverProjects ? [] : config.projects,
        config.discoverProjects ? { privateDirectory: this.dataDir } : undefined).finally(() => { entry.pending = false; });
      this.scan = entry;
    }
    return this.scan.promise;
  }
  private visible(runtime: Runtime, config: ClaudeConfig): boolean {
    return config.enabled && samePath(runtime.claudeHome, config.claudeHome) && config.projects.some(project => project.id === runtime.conversation.project.id &&
      samePath(project.cwd, runtime.conversation.project.cwd));
  }
  private async all(config: ClaudeConfig): Promise<ClaudeConversation[]> {
    await this.initialize();
    for (const source of await this.catalogue(config)) {
      let current = this.runtimes.get(source.id);
      if (current && !samePath(current.claudeHome, config.claudeHome)) {
        await this.closeRuntime(current);
        this.runtimes.delete(source.id);
        current = undefined;
      }
      if (current) {
        current.source = source;
        // A user may remove and re-add the same directory under a new project ID.
        // The freshly authorized native source owns that mapping, not an old cache.
        current.conversation.project = source.project;
        if (!current.process?.isAlive && source.updatedAt > current.conversation.updatedAt) {
          current.conversation.updatedAt = source.updatedAt;
          current.conversation.title = source.title;
        }
        continue;
      }
      const conversation: ClaudeConversation = { id: source.id, title: source.title, project: source.project,
        updatedAt: source.updatedAt, status: 'idle', revision: randomUUID(), managed: false, requiresHandoff: true,
        model: source.model ?? '', permissionMode: config.defaultPermissionMode, canSend: true, canStop: false };
      this.runtimes.set(source.id, { claudeHome: config.claudeHome, conversation, source, items: [], requests: new Map(), stopping: false, partials: new Map() });
    }
    return [...this.runtimes.values()].filter(runtime => this.visible(runtime, config)).map(runtime => ({ ...runtime.conversation }));
  }
  async status(): Promise<ClaudeStatus> {
    const config = await this.config(false);
    const available = config.enabled && config.projects.length > 0;
    const { ready, message } = available ? await this.readNetworkStatus(config)
      : { ready: false, message: '在 Windows 托盘中启用 Claude CLI，并检查代理或可发现的会话。' };
    const quota = await this.quota.read(config.claudeHome);
    return { provider: 'claude', status: !available ? 'unconfigured' : ready ? 'ready' : 'offline', message,
      ...(quota ? { quota } : {}),
      capabilities: { list: available, history: available, send: ready, stop: available,
        approve: ready, createConversation: ready, resume: ready,
        steer: false, queue: false, images: false }, defaultPermissionMode: config.defaultPermissionMode };
  }

  private readNetworkStatus(config: ClaudeConfig) {
    const key = JSON.stringify([config.wslHome, config.claudeHome, config.executable, config.proxy]);
    if (this.statusProbe?.key === key && this.statusProbe.until > Date.now()) return this.statusProbe.result;
    const result = (async () => {
      try {
        const command = await resolveClaudeCommand(config);
        if (!command) throw new Error('未找到 Claude CLI，请先在电脑检查程序。');
        await checkClaudeNetwork(config, command.command);
        return { ready: true, message: 'Claude CLI 和代理已就绪。' };
      } catch (error) {
        return { ready: false, message: error instanceof Error ? error.message : '代理不可用。' };
      }
    })();
    const probe = { key, result, until: Infinity };
    this.statusProbe = probe;
    void result.then(() => { probe.until = Date.now() + 8000; });
    return result;
  }
  async projects() { return (await this.config()).projects; }
  async list(limit: number, cursor?: string): Promise<ClaudeConversationPage> {
    const rows = (await this.all(await this.config())).sort(order);
    let anchor: { id: string; updatedAt: string } | undefined;
    if (cursor) {
      try {
        const input = record(JSON.parse(Buffer.from(cursorString(cursor)!, 'base64url').toString('utf8')));
        if (typeof input.id !== 'string' || !uuid.test(input.id) || typeof input.updatedAt !== 'string'
          || !Number.isFinite(Date.parse(input.updatedAt))) throw new Error('Invalid cursor');
        anchor = { id: input.id, updatedAt: input.updatedAt };
      } catch { return fail(400, 'invalid_cursor', '分页标记无效，请刷新列表。'); }
    }
    const remaining = anchor ? rows.filter(row => order(row, anchor!) > 0) : rows;
    const data = remaining.slice(0, limit), last = data.at(-1);
    return { provider: 'claude', data, nextCursor: remaining.length > limit && last
      ? Buffer.from(JSON.stringify({ id: last.id, updatedAt: last.updatedAt })).toString('base64url') : null };
  }
  private async target(idValue: unknown, config: ClaudeConfig): Promise<Runtime> {
    const id = parseId(idValue);
    await this.initialize();
    const existing = this.runtimes.get(id);
    if (existing && this.visible(existing, config) && (existing.process?.isAlive ||
        (existing.source && this.scan && !this.scan.pending && this.scan.key === configFingerprint(config) &&
          Date.now() - this.scan.at <= 30_000))) {
      return existing;
    }
    await this.all(config);
    const runtime = this.runtimes.get(id);
    if (!runtime || !this.visible(runtime, config)) return fail(404, 'conversation_not_found', '未在允许的 Claude 项目中找到这条会话。');
    return runtime;
  }
  async history(id: unknown, limit: number, before?: string): Promise<ClaudeHistory> {
    const runtime = await this.target(id, await this.config());
    let items: ProjectedClaudeMessage[] = [], nextCursor: string | null = null, truncated = false;
    if (runtime.source) {
      try {
        const page = await readClaudeHistory(runtime.source, { limit, ...(before ? { before } : {}) });
        items = page.items; nextCursor = page.nextCursor; truncated = page.truncated === true;
      } catch {
        if (before) return fail(400, 'invalid_cursor', '历史分页无法读取，请返回最新消息后重试。');
        if (!runtime.process?.isAlive) return fail(409, 'history_unavailable', '这条 Claude 会话的原生历史暂时无法读取，请在电脑上核对工作目录。');
      }
    } else if (before) {
      return fail(400, 'invalid_cursor', '这条会话的原生历史尚未就绪，请返回最新消息。');
    }
    if (!before) {
      const merged = new Map(items.map(item => [item.id, item]));
      // Persistent fallback is only used while native history is missing. Live updates
      // share the projection's identities; never reinsert a discarded native branch.
      for (const item of runtime.process?.isAlive || !runtime.source ? runtime.items : []) merged.set(item.id, item);
      const finalText = new Map<string, string>();
      for (const item of merged.values()) {
        const response = item[claudeResponseId];
        if (response && !item.id.startsWith('stream:')) finalText.set(response, (finalText.get(response) ?? '') + item.text);
      }
      items = withResultReplies([...merged.values()].filter(item => {
        if (!item.id.startsWith('stream:')) return true;
        const final = finalText.get(item[claudeResponseId] ?? '');
        return final === undefined || (item.status === 'running' && final !== item.text);
      })).slice(-Math.max(limit, runtime.process?.isAlive ? 300 : limit));
    }
    return { provider: 'claude', conversationId: runtime.conversation.id, conversation: { ...runtime.conversation },
      items, nextCursor, requests: [...runtime.requests.values()], ...(runtime.usage ? { usage: runtime.usage } : {}),
      ...(truncated ? { truncated: true } : {}) };
  }
  getOperation(id: string): Promise<ClaudeOperation> { return this.operations.get(parseId(id)); }
  async file(id: unknown, requested: unknown) {
    const runtime = await this.target(id, await this.config());
    const file = await readClaudeFile(runtime.conversation.project.cwd, requested, this.dataDir);
    if (!this.visible(runtime, await this.config(false))) return fail(403, 'project_revoked', '此项目的手机访问已撤销。');
    return { provider: 'claude' as const, conversationId: runtime.conversation.id, ...file };
  }
  async create(input: unknown): Promise<ClaudeOperation> {
    const body = record(input), config = await this.config();
    this.checkRuntime(body, config);
    const project = config.projects.find(item => item.id === body.projectId);
    if (!project) return fail(422, 'project_unavailable', '请选择 Windows 本机设置中允许的项目。');
    const text = promptText(body.text), model = modelName(body.model), mode = permissionMode(body.permissionMode, config.defaultPermissionMode);
    const effort = effortLevel(body.effort, model);
    // Stable, namespaced UUID gives an uncertain create receipt a recoverable target
    // without reusing a phone-controlled ID as an arbitrary existing session ID.
    const bytes = createHash('sha256').update('agentrelay.claude.session:' + parseId(body.opId)).digest().subarray(0, 16);
    bytes[6] = (bytes[6]! & 15) | 64; bytes[8] = (bytes[8]! & 63) | 128;
    const hex = bytes.toString('hex');
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    return this.operations.run(body.opId, 'create', id, { projectId: project.id, text, model, mode,
      ...(body.effort !== undefined ? { effort } : {}) }, async () => {
      if (this.closed) return fail(503, 'shutting_down', '网关正在关闭。');
      await this.initialize();
      const now = new Date().toISOString();
      if (this.runtimes.has(id)) return fail(409, 'session_exists', '这项新建操作对应的会话已经存在，请打开原会话。');
      const conversation: ClaudeConversation = { id, title: text.trim().replace(/\s+/g, ' ').slice(0, 100), project,
        updatedAt: now, status: 'idle', revision: randomUUID(), managed: true, requiresHandoff: false, model,
        permissionMode: mode, canSend: true, canStop: false };
      const runtime: Runtime = { claudeHome: config.claudeHome, conversation, items: [], requests: new Map(), stopping: false, partials: new Map() };
      this.runtimes.set(id, runtime);
      try {
        await this.persist(runtime);
        await this.sendToRuntime(runtime, config, text, { model, mode, effort }, false);
      } catch (error) {
        if (!runtime.conversation.requiresHandoff && !runtime.shutdownUnconfirmed) {
          if (runtime.persistTimer) clearTimeout(runtime.persistTimer);
          if (runtime.eventTimer) clearTimeout(runtime.eventTimer);
          this.runtimes.delete(id);
          await fs.unlink(path.join(this.dataDir, 'claude', 'sessions', id + '.json')).catch(() => {});
        }
        throw error;
      }
      return id;
    });
  }
  async send(id: unknown, input: unknown): Promise<ClaudeOperation> {
    const body = record(input), config = await this.config();
    this.checkRuntime(body, config);
    const runtime = await this.target(id, config);
    const text = promptText(body.text), model = modelName(body.model, runtime.conversation.model);
    const mode = permissionMode(body.permissionMode, runtime.conversation.permissionMode);
    const effort = effortLevel(body.effort, model, runtime.conversation.effort);
    return this.operations.run(body.opId, 'send', runtime.conversation.id,
      { text, model, mode, handoffConfirmed: body.handoffConfirmed === true,
        ...(body.effort !== undefined || effort !== 'default' ? { effort } : {}) }, async () => {
        if (runtime.conversation.requiresHandoff && body.handoffConfirmed !== true) {
          return fail(409, 'handoff_required', '请先退出桌面版或其他终端中的这条 Claude 会话，释放会话后在手机确认继续。');
        }
        await this.sendToRuntime(runtime, config, text, { model, mode, effort }, !!runtime.source || runtime.conversation.requiresHandoff);
        return runtime.conversation.id;
      });
  }
  private async sendToRuntime(runtime: Runtime, initial: ClaudeConfig, text: string,
    { model, mode, effort }: { model: string; mode: ClaudePermissionMode; effort: ClaudeEffort }, resume: boolean): Promise<void> {
    const id = runtime.conversation.id;
    if (runtime.shutdownUnconfirmed) return fail(409, 'session_exit_unknown', '尚未确认上一条 CLI 连接已退出，请在电脑检查会话占用。');
    if (this.closed || this.changing.has(id) || liveStates.has(runtime.conversation.status) || runtime.stopping) {
      return fail(409, 'conversation_busy', '这条会话正在运行，请等待完成或停止后再发送。');
    }
    this.changing.add(id);
    let startedHere = false;
    let attemptedWrite = false;
    try {
      const config = await this.config();
      if (!this.visible(runtime, config) || processFingerprint(initial, runtime) !== processFingerprint(config, runtime)) {
        return fail(409, 'configuration_changed', 'Windows 本机项目设置已变化，请刷新后重试。');
      }
      const command = await resolveClaudeCommand(config);
      if (!command) return fail(503, 'cli_missing', '未找到本机 Claude CLI，请在 Windows 托盘中设置。');
      // A desktop writer may have opened the session since our CLI was launched.
      if (runtime.process?.isAlive) await runtime.process.checkSessionAvailable?.();
      const changesModel = model !== runtime.launchedModel && model !== runtime.conversation.model;
      const changesEffort = effort !== (runtime.conversation.effort ?? 'default');
      if (runtime.process?.isAlive && (changesModel || changesEffort || mode !== runtime.conversation.permissionMode)) {
        await this.closeRuntime(runtime);
        resume = true;
      }
      if (!runtime.process?.isAlive) {
        if ([...this.runtimes.values()].filter(item => item.process?.isAlive || this.starting.has(item.conversation.id)).length >= maxActive) {
          // An idle managed CLI has no work to preserve; close the least recently used one.
          const idle = [...this.runtimes.values()].filter(item => item !== runtime && item.process?.isAlive && item.conversation.status === 'idle')
            .sort((a, b) => a.conversation.updatedAt.localeCompare(b.conversation.updatedAt))[0];
          if (idle) {
            // closeRuntime detaches the old handle synchronously; reserve its slot
            // before yielding so simultaneous creates cannot all claim it.
            const closing = this.closeRuntime(idle);
            this.starting.add(id);
            await closing;
          } else return fail(409, 'process_limit', '已有四条 Claude 会话在运行，请等待其中一条完成。');
        } else {
          this.starting.add(id);
        }
        await this.claim(runtime, config);
        if (this.closed) {
          await this.closeRuntime(runtime);
          return fail(503, 'shutting_down', '网关正在关闭，消息未发送。');
        }
        startedHere = true;
        runtime.lastConfig = processFingerprint(config, runtime);
        runtime.launchedModel = model;
        runtime.conversation.model = model; runtime.conversation.permissionMode = mode;
        if (effort === 'default') delete runtime.conversation.effort;
        else runtime.conversation.effort = effort;
        runtime.conversation.requiresHandoff = false; runtime.conversation.managed = true;
        // The source page is loaded once before the first live event. Native history
        // remains authoritative after this CLI exits or the gateway restarts.
        if (runtime.source) {
          const page = await readClaudeHistory(runtime.source, { limit: 100 }).catch(() =>
            fail(409, 'history_unavailable', '这条 Claude 会话的原生历史暂时无法读取，消息未发送。'));
          runtime.items = page.items;
        }
        if (this.closed) {
          await this.closeRuntime(runtime);
          return fail(503, 'shutting_down', '网关正在关闭，消息未发送。');
        }
        const factory = this.options.processFactory ?? (options => new ClaudeProcess(options));
        let child: ProcessHandle;
        child = factory({ command: command.command, args: command.args, cwd: runtime.conversation.project.cwd,
          sessionId: id, resume, ...(model ? { model } : {}), ...(effort !== 'default' ? { effort } : {}),
          permissionMode: mode, claudeHome: config.claudeHome, network: config,
          onMessage: raw => { if (runtime.process === child) this.receive(runtime, raw); },
          onExit: error => { if (runtime.process === child) this.exited(runtime, error); } });
        runtime.process = child;
        this.setRunning(runtime);
        try { await child.start(); }
        catch (error) { await this.closeRuntime(runtime); throw error; }
        if (runtime.lock && runtime.lockToken && child.ownedPid) {
          runtime.lockUpdate = writeJson(runtime.lock, { version: 2, token: runtime.lockToken, pid: process.pid,
            cliPid: child.ownedPid, createdAt: new Date().toISOString() });
          await runtime.lockUpdate;
        }
      } else this.setRunning(runtime);
      // A disabled project must not win a race with a slow CLI initialization.
      const latest = await this.config();
      if (this.closed || !this.visible(runtime, latest) || runtime.lastConfig !== processFingerprint(latest, runtime)) {
        await this.closeRuntime(runtime);
        return fail(409, 'configuration_changed', '本机授权已改变，消息未发送。');
      }
      // CLI echoes user messages through --replay-user-messages; keep a temporary
      // row until that echo, so an accepted write is visible during inference.
      runtime.activePromptId = 'pending:' + randomUUID();
      runtime.items.push({ id: runtime.activePromptId, kind: 'user', text, createdAt: new Date().toISOString() });
      attemptedWrite = true;
      await runtime.process!.send(text);
      this.scan = undefined;
      this.changed(runtime);
    } catch (error) {
      if (startedHere || attemptedWrite) {
        await this.closeRuntime(runtime).catch(() => {});
        runtime.conversation.status = 'error'; runtime.conversation.canSend = true; runtime.conversation.canStop = false;
        runtime.conversation.requiresHandoff = resume || attemptedWrite;
        delete runtime.conversation.startedAt;
        runtime.conversation.error = error instanceof Error ? takeText(error.message, 8000) : 'Claude CLI 连接失败。';
        this.changed(runtime);
      }
      throw error;
    } finally { this.changing.delete(id); this.starting.delete(id); }
  }
  async respond(id: unknown, input: unknown): Promise<ClaudeOperation> {
    const config = await this.config(), runtime = await this.target(id, config), body = record(input);
    this.checkRuntime(body, config);
    if (typeof body.requestId !== 'string' || body.requestId.length > 200 || typeof body.allow !== 'boolean') {
      return fail(422, 'invalid_response', '请明确允许或拒绝当前工具请求。');
    }
    const requestId = body.requestId, allow = body.allow;
    const answers = record(body.answers);
    return this.operations.run(body.opId, 'respond', runtime.conversation.id, { requestId, allow, answers }, async () => {
      const pending = runtime.requests.get(requestId);
      const child = runtime.process;
      if (!pending || !child?.isAlive || Date.parse(pending.expiresAt) <= Date.now()) {
        return fail(409, 'request_expired', '此权限请求已结束或过期，请刷新会话。');
      }
      const latest = await this.config();
      if (!this.visible(runtime, latest) || runtime.lastConfig !== processFingerprint(latest, runtime)) {
        return fail(403, 'project_revoked', '此项目或 CLI 的本机设置已改变，请刷新会话。');
      }
      if (runtime.requests.get(requestId) !== pending || runtime.process !== child || !child.isAlive) {
        return fail(409, 'request_expired', '此权限请求已变化，请刷新会话。');
      }
      const updatedInput = { ...pending.input };
      if (allow && pending.questions?.length) {
        const validated: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const question of pending.questions) {
          const value = answers[question.question];
          if (typeof value === 'string' && value.trim() && value.length <= 16000) validated[question.question] = value;
          else if (question.multiSelect && Array.isArray(value) && value.length && value.length <= 100 &&
            value.every(item => typeof item === 'string' && item.trim() && item.length <= 1000)) validated[question.question] = value.join(', ');
          else return fail(422, 'answer_required', '请回答所有问题后再提交。');
        }
        updatedInput.answers = validated;
      }
      // Remove before awaiting the pipe write: a simultaneous second phone may
      // never turn one approval into two control responses.
      runtime.requests.delete(requestId);
      runtime.conversation.status = runtime.requests.size ? 'waiting' : 'running';
      this.changed(runtime);
      await child.respond(requestId, allow ? { behavior: 'allow', updatedInput }
        : { behavior: 'deny', message: '用户在 AgentRelay 中拒绝了本次操作。' });
      return runtime.conversation.id;
    });
  }
  async stop(id: unknown, input: unknown): Promise<ClaudeOperation> {
    const config = await this.config(), body = record(input);
    this.checkRuntime(body, config);
    const runtime = await this.target(id, config);
    return this.operations.run(body.opId, 'stop', runtime.conversation.id, {}, async () => {
      if (!runtime.process?.isAlive || !liveStates.has(runtime.conversation.status)) return fail(409, 'not_running', '这条会话当前没有可停止的网关任务。');
      if (runtime.stopping) return fail(409, 'already_stopping', '已经请求停止，请等待本次任务结束。');
      runtime.stopping = true;
      // Interrupt invalidates pending approvals; never grant them to make cancellation work.
      runtime.requests.clear();
      runtime.conversation.canStop = false;
      this.changed(runtime);
      const startedAt = runtime.conversation.startedAt;
      try { await runtime.process.interrupt(); }
      catch (error) {
        // The interrupt is never repeated. Close only the owned child if its
        // acknowledgement is lost, keeping the write receipt uncertain.
        try {
          await this.closeRuntime(runtime);
          this.exited(runtime, new Error('停止确认超时，已关闭本次网关管理的 CLI 连接。请核对任务结果。'));
        } catch {
          runtime.conversation.status = 'error'; runtime.conversation.canSend = false;
          runtime.conversation.error = '停止与退出状态尚未确认，请在电脑检查原会话。';
          this.changed(runtime);
        }
        throw error;
      } finally {
        if (runtime.stopping && liveStates.has(runtime.conversation.status) && runtime.conversation.startedAt === startedAt) {
          runtime.stopTimer = setTimeout(() => {
            if (runtime.stopping && runtime.conversation.startedAt === startedAt) {
              void this.closeRuntime(runtime).then(() => this.exited(runtime)).catch(() => {
                runtime.conversation.status = 'error'; runtime.conversation.canSend = false;
                runtime.conversation.error = '尚未确认 CLI 已退出，请在电脑检查原会话。';
                this.changed(runtime);
              });
            }
          }, 8000).unref();
        }
      }
      return runtime.conversation.id;
    });
  }
  async release(id: unknown, input: unknown): Promise<ClaudeOperation> {
    const config = await this.config(), runtime = await this.target(id, config), body = record(input);
    this.checkRuntime(body, config);
    return this.operations.run(body.opId, 'release', runtime.conversation.id, {}, async () => {
      const sessionId = runtime.conversation.id;
      if (this.closed || this.changing.has(sessionId) || this.starting.has(sessionId) || runtime.stopping ||
        liveStates.has(runtime.conversation.status) || runtime.requests.size) {
        return fail(409, 'conversation_busy', '请等待本轮完成，或先停止任务，再交还桌面版。');
      }
      this.changing.add(sessionId);
      runtime.conversation.canSend = false;
      runtime.conversation.canRelease = false;
      this.changed(runtime);
      try {
        // Only this manager's owned CLI is closed. No Desktop/other terminal is touched.
        // Its shutdown must finish before the shared AgentRelay lease is released.
        await this.closeRuntime(runtime);
        runtime.conversation.status = 'idle';
        runtime.conversation.canSend = true;
        runtime.conversation.requiresHandoff = true;
        delete runtime.conversation.startedAt;
        delete runtime.conversation.error;
        this.scan = undefined;
        this.changed(runtime);
        await this.persist(runtime);
        return sessionId;
      } catch (error) {
        runtime.conversation.status = 'error';
        runtime.conversation.canSend = false;
        runtime.conversation.canRelease = false;
        runtime.conversation.error = '尚未确认 CLI 已退出，请在电脑检查后再打开同一会话。';
        this.changed(runtime);
        throw error;
      } finally { this.changing.delete(sessionId); }
    });
  }
  private setRunning(runtime: Runtime): void {
    runtime.stopping = false;
    runtime.conversation.status = 'running'; runtime.conversation.canSend = false;
    runtime.conversation.canStop = true; runtime.conversation.startedAt = new Date().toISOString();
    delete runtime.conversation.error;
    delete runtime.activePromptId;
    delete runtime.streamId;
    delete runtime.contextStreamId;
    delete runtime.contextInvocation;
    runtime.partials.clear();
    this.changed(runtime);
  }
  private receive(runtime: Runtime, raw: Record<string, unknown>): void {
    if (raw.type === 'rate_limit_event') {
      void this.quota.merge(runtime.claudeHome, claudeQuotaEvent(raw)).catch(() => {});
      return;
    }
    if (raw.type === 'control_request') {
      const request = record(raw.request);
      if (request.subtype !== 'can_use_tool' || typeof raw.request_id !== 'string') return;
      const requestId = raw.request_id;
      if (runtime.stopping) {
        void runtime.process?.respond(requestId, { behavior: 'deny', message: '这条会话正在停止。' }).catch(() => {});
        return;
      }
      if (runtime.requests.has(requestId)) return;
      const toolName = takeText(request.tool_name, 160), input = record(request.input);
      if (!toolName || Buffer.byteLength(JSON.stringify(input)) > maxMessageBytes || runtime.requests.size >= 32) {
        void runtime.process?.respond(requestId, { behavior: 'deny', message: '工具请求超出 AgentRelay 的显示上限，请在本机处理。' }).catch(() => {});
        return;
      }
      const questions = toolName === 'AskUserQuestion' ? parseQuestions(input.questions) : undefined;
      const now = Date.now();
      runtime.requests.set(requestId, { id: requestId, toolName, input, createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + permissionLifetime).toISOString(),
        ...(typeof request.tool_use_id === 'string' ? { toolUseId: request.tool_use_id } : {}),
        ...(questions?.length ? { questions } : {}) });
      runtime.conversation.status = 'waiting';
      this.changed(runtime); return;
    }
    if (raw.type === 'control_cancel_request') {
      if (typeof raw.request_id === 'string') runtime.requests.delete(raw.request_id);
      if (runtime.conversation.status === 'waiting' && !runtime.requests.size) runtime.conversation.status = 'running';
      this.changed(runtime); return;
    }
    // Subagent tools still require approvals above, but their text and reasoning
    // do not belong in the main conversation's streaming reply.
    if (raw.isSidechain || raw.agent_id || raw.teamName || raw.parent_tool_use_id != null) return;
    if (raw.type === 'system' && raw.subtype === 'init') {
      if (typeof raw.session_id === 'string' && raw.session_id !== runtime.conversation.id) {
        runtime.conversation.error = 'CLI 返回了不匹配的会话标识，连接已停止。';
        void this.closeRuntime(runtime).then(() => this.exited(runtime, new Error('CLI 会话标识不匹配。')));
        return;
      }
      if (typeof raw.model === 'string') runtime.conversation.model = raw.model;
      this.changed(runtime); return;
    }
    if (raw.type === 'stream_event') { this.partial(runtime, record(raw.event)); return; }
    if (raw.type === 'assistant' || raw.type === 'user') {
      if (raw.type === 'assistant' && liveStates.has(runtime.conversation.status) && !raw.isMeta && !raw.error && !raw.aborted) {
        const invocation = readClaudeContextInvocation(raw.message, runtime.contextInvocation);
        if (invocation) runtime.contextInvocation = invocation;
      }
      const projected = projectClaudeRecord(raw);
      const reply = projected.find(item => item.kind === 'assistant');
      if (reply) {
        const response = reply[claudeResponseId] ?? runtime.streamId;
        if (response) runtime.items = runtime.items.filter(item => item.id !== 'stream:' + response);
        if (response === runtime.streamId) {
          delete runtime.streamId;
          runtime.partials.clear();
        }
      }
      if (Array.isArray(raw.supersedes)) {
        for (const previous of raw.supersedes.filter((value): value is string => typeof value === 'string')) {
          const replaced = new Set(runtime.frameItems?.get(previous) ?? []);
          runtime.items = runtime.items.filter(item => !item.id.startsWith(previous + ':') && !replaced.has(item.id));
          runtime.frameItems?.delete(previous);
        }
      }
      if (typeof raw.uuid === 'string') {
        runtime.frameItems ??= new Map();
        runtime.frameItems.set(raw.uuid, projected.map(item => item.id));
        if (runtime.frameItems.size > 2000) runtime.frameItems.delete(runtime.frameItems.keys().next().value!);
      }
      const prompt = raw.type === 'user' ? projected.find(item => item.kind === 'user') : undefined;
      if (prompt) {
        const pending = runtime.items.find(item => item.id === runtime.activePromptId && item.id.startsWith('pending:'));
        if (pending?.text === prompt.text) runtime.activePromptId = prompt.id;
        runtime.items = runtime.items.filter(item => !item.id.startsWith('pending:'));
      }
      const merged = new Map(runtime.items.map(item => [item.id, item]));
      for (const item of projected) merged.set(item.id, item);
      runtime.items = [...merged.values()].slice(-maxItems);
      this.changed(runtime); return;
    }
    if (raw.type === 'result') {
      const contextUsage = !liveStates.has(runtime.conversation.status) ? runtime.usage?.contextUsage
        : raw.is_error === true ? undefined : estimateClaudeContext(runtime.contextInvocation, raw.modelUsage);
      const promptId = runtime.activePromptId;
      delete runtime.activePromptId;
      if (promptId && !runtime.stopping && liveStates.has(runtime.conversation.status) && raw.subtype === 'success' &&
        raw.is_error !== true && (raw.session_id === undefined || raw.session_id === runtime.conversation.id)) {
        const text = takeText(raw.result);
        const promptIndex = runtime.items.findIndex(item => item.id === promptId && item.kind === 'user');
        if (text.trim() && promptIndex >= 0 && !finalReplyRows(runtime.items.slice(promptIndex + 1)).some(recordedReply)) {
          runtime.items.push({ id: resultReplyPrefix + promptId, kind: 'assistant', text,
            createdAt: new Date().toISOString(), status: 'completed' });
          runtime.items = runtime.items.slice(-maxItems);
        }
      }
      if (runtime.stopTimer) clearTimeout(runtime.stopTimer);
      runtime.stopping = false; runtime.requests.clear();
      this.settleStream(runtime, raw.is_error === true ? 'failed' : 'completed');
      runtime.conversation.status = raw.is_error === true ? 'error' : 'idle';
      runtime.conversation.canSend = true; runtime.conversation.canStop = false;
      delete runtime.conversation.startedAt;
      const errorText = Array.isArray(raw.errors) ? raw.errors.filter(item => typeof item === 'string').join('\n') : raw.result;
      if (raw.is_error === true) {
        runtime.conversation.error = takeText(errorText, 8000) || 'Claude CLI 未完成本轮任务，请检查本机登录或额度。';
        runtime.items.push({ id: 'error:' + randomUUID(), kind: 'systemNote', text: runtime.conversation.error, createdAt: new Date().toISOString() });
      }
      const usage = record(raw.usage), number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
      runtime.usage = { inputTokens: number(usage.input_tokens), outputTokens: number(usage.output_tokens),
        cacheReadTokens: number(usage.cache_read_input_tokens), cacheCreationTokens: number(usage.cache_creation_input_tokens),
        ...(typeof raw.total_cost_usd === 'number' ? { totalCostUsd: number(raw.total_cost_usd) } : {}),
        ...(contextUsage ? { contextUsage } : {}) };
      delete runtime.contextStreamId;
      delete runtime.contextInvocation;
      this.scan = undefined;
      this.changed(runtime); return;
    }
  }
  private partial(runtime: Runtime, event: Record<string, unknown>): void {
    if (!liveStates.has(runtime.conversation.status)) return;
    if (event.type === 'message_start') {
      runtime.streamId = takeText(record(event.message).id, 160) || randomUUID();
      const invocation = readClaudeContextInvocation(event.message);
      if (invocation) {
        runtime.contextStreamId = invocation.id;
        runtime.contextInvocation = invocation;
      } else {
        delete runtime.contextStreamId;
        delete runtime.contextInvocation;
      }
      runtime.partials.clear();
      return;
    }
    if (event.type === 'message_delta') {
      const invocation = runtime.contextInvocation;
      const outputTokens = claudeTokenCount(record(event.usage).output_tokens);
      // The latest raw delta's count is cumulative within this one message.
      if (invocation && invocation.id === runtime.contextStreamId && outputTokens !== undefined) invocation.outputTokens = outputTokens;
      return;
    }
    if (!runtime.streamId || (event.type !== 'content_block_start' && event.type !== 'content_block_delta')) return;
    const index = typeof event.index === 'number' ? event.index : 0;
    if (event.type === 'content_block_start') {
      const block = record(event.content_block);
      if (block.type === 'text') runtime.partials.set(index, { type: 'text', text: takeText(block.text) });
    }
    if (event.type === 'content_block_delta') {
      const delta = record(event.delta), block = runtime.partials.get(index);
      if (delta.type === 'text_delta' && block) block.text = (block.text + takeText(delta.text)).slice(0, maxMessageBytes);
    }
    const text = [...runtime.partials.values()].filter(block => block.type === 'text').map(block => block.text).join('');
    if (!text) return;
    const id = 'stream:' + runtime.streamId, previous = runtime.items.find(item => item.id === id);
    if (previous) previous.text = text;
    else runtime.items.push({ id, kind: 'assistant', text, createdAt: new Date().toISOString(), status: 'running',
      [claudeResponseId]: runtime.streamId });
    this.changed(runtime);
  }
  private settleStream(runtime: Runtime, status: 'completed' | 'failed'): void {
    runtime.partials.clear();
    delete runtime.streamId;
    for (const item of runtime.items) {
      if (item.id.startsWith('stream:') && item.status === 'running') item.status = status;
    }
  }
  private changed(runtime: Runtime): void {
    runtime.conversation.canRelease = !!runtime.process?.isAlive && !runtime.shutdownUnconfirmed && !this.changing.has(runtime.conversation.id) &&
      !runtime.stopping && !liveStates.has(runtime.conversation.status) && !runtime.requests.size;
    runtime.conversation.updatedAt = new Date().toISOString(); runtime.conversation.revision = randomUUID();
    if (!runtime.eventTimer) runtime.eventTimer = setTimeout(() => {
      delete runtime.eventTimer;
      void this.config(false).then(config => {
        if (!this.closed && this.visible(runtime, config)) this.options.publish?.({ ...runtime.conversation });
      }).catch(() => {});
    }, 100).unref();
    if (!runtime.persistTimer) runtime.persistTimer = setTimeout(() => {
      delete runtime.persistTimer;
      void this.persist(runtime).catch(() => { /* Native transcript remains authoritative. */ });
    }, 500).unref();
  }
  private async persist(runtime: Runtime): Promise<void> {
    const items: ClaudeMessage[] = [];
    let bytes = 0;
    for (const source of runtime.items.slice(-maxItems).reverse()) {
      if (source.id.startsWith('stream:')) continue;
      const item = { ...source, text: source.text.slice(0, maxMessageBytes),
        ...(source.detailText ? { detailText: source.detailText.slice(0, maxMessageBytes) } : {}) };
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (bytes > maxSnapshotBytes) break;
      items.unshift(item);
    }
    await writeJson(path.join(this.dataDir, 'claude', 'sessions', runtime.conversation.id + '.json'),
      { claudeHome: runtime.claudeHome, conversation: runtime.conversation, items });
  }
  private exited(runtime: Runtime, error?: Error): void {
    if (runtime.stopTimer) clearTimeout(runtime.stopTimer);
    delete runtime.process;
    delete runtime.shutdownUnconfirmed;
    runtime.requests.clear(); runtime.stopping = false;
    this.settleStream(runtime, error ? 'failed' : 'completed');
    runtime.conversation.status = error ? 'error' : 'idle'; runtime.conversation.canStop = false;
    runtime.conversation.canSend = true; runtime.conversation.requiresHandoff = true;
    delete runtime.conversation.startedAt;
    if (error) runtime.conversation.error = takeText(error.message, 8000);
    runtime.releasing = this.releaseLock(runtime);
    this.scan = undefined;
    this.changed(runtime);
  }
  private async closeRuntime(runtime: Runtime): Promise<void> {
    const child = runtime.process;
    delete runtime.process;
    if (runtime.stopTimer) clearTimeout(runtime.stopTimer);
    runtime.requests.clear(); runtime.stopping = false;
    try { if (child) await child.close(); }
    catch (error) {
      // Retain the lease and handle when shutdown is uncertain. A subsequent
      // resume must not silently start a second writer over the same transcript.
      if (child) runtime.process = child;
      runtime.shutdownUnconfirmed = true;
      throw error;
    }
    delete runtime.shutdownUnconfirmed;
    this.settleStream(runtime, 'completed');
    runtime.conversation.canStop = false; runtime.conversation.requiresHandoff = true;
    runtime.conversation.canRelease = false;
    await this.releaseLock(runtime);
  }
  private async claim(runtime: Runtime, config: ClaudeConfig): Promise<void> {
    await runtime.releasing;
    // Shared across AgentRelay installations, independent of native transcript files.
    const directory = path.join(config.claudeHome, 'agentrelay-locks');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, runtime.conversation.id + '.json');
    try {
      const old = record(await readJson(file, 4096));
      if (typeof old.pid !== 'number' || !Number.isInteger(old.pid) || old.pid < 1) throw new Error('Invalid lock');
      let active = false;
      try { process.kill(old.pid, 0); active = true; } catch (error) { active = (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
      if (active) return fail(409, 'session_owned', '另一个 AgentRelay 进程正在管理此会话，请先在电脑关闭它。');
      // A dead helper does not prove its CLI/tool descendants have exited.
      // Also avoid a stale-file delete/recreate race between two installations.
      // Ordinary release removes our token-owned lease; ambiguous crash residue
      // needs a local process check before an operator removes it.
      return fail(409, 'session_lock_unknown', '上一条 AgentRelay 连接未确认释放这条会话。请先在电脑检查 CLI 及工具进程，再处理遗留的会话锁。');
    } catch (error) {
      if (error instanceof ClaudeError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return fail(409, 'session_lock_unknown', '无法确认会话占用状态，请在电脑检查 AgentRelay。');
    }
    const token = randomUUID();
    try { await fs.writeFile(file, JSON.stringify({ version: 2, token, pid: process.pid, createdAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 }); }
    catch { return fail(409, 'session_owned', '此会话已被另一个 AgentRelay 占用。'); }
    runtime.lock = file;
    runtime.lockToken = token;
  }
  private async releaseLock(runtime: Runtime): Promise<void> {
    const file = runtime.lock;
    const token = runtime.lockToken;
    delete runtime.lock;
    delete runtime.lockToken;
    if (file && token) {
      try {
        await runtime.lockUpdate;
        const lease = record(await readJson(file, 4096));
        if (lease.token === token && lease.pid === process.pid) await fs.unlink(file);
      } catch { /* Never remove a foreign or unreadable lease. */ }
    }
    delete runtime.lockUpdate;
  }
  private async checkProcesses(): Promise<void> {
    if (this.checking || this.closed) return;
    this.checking = true;
    try {
      const config = await this.config(false).catch(() => undefined);
      for (const runtime of this.runtimes.values()) {
        if (!runtime.process) continue;
        if (!config || !this.visible(runtime, config) || runtime.lastConfig !== processFingerprint(config, runtime)) {
          try {
            await this.closeRuntime(runtime);
            this.exited(runtime, new Error('Windows 本机配置已关闭或改变，此会话已停止。'));
          } catch { /* Keep an uncertain writer lease but continue checking other sessions. */ }
          continue;
        }
        for (const pending of runtime.requests.values()) if (Date.parse(pending.expiresAt) <= Date.now()) {
          const child = runtime.process;
          if (!child) break;
          runtime.requests.delete(pending.id);
          runtime.conversation.status = runtime.requests.size ? 'waiting' : 'running';
          this.changed(runtime);
          await child.respond(pending.id, { behavior: 'deny', message: '手机端审批已超时，请重新请求。' }).catch(() => {});
        }
      }
    } finally { this.checking = false; }
  }
  close(): Promise<void> {
    return this.closing ??= this.closeAll();
  }
  private async closeAll(): Promise<void> {
    this.closed = true;
    if (this.monitor) clearInterval(this.monitor);
    await Promise.allSettled([...this.runtimes.values()].map(async runtime => {
      if (runtime.eventTimer) clearTimeout(runtime.eventTimer);
      if (runtime.persistTimer) clearTimeout(runtime.persistTimer);
      await this.closeRuntime(runtime);
      runtime.conversation.status = 'idle'; runtime.conversation.canSend = true;
      await this.persist(runtime).catch(() => {});
    }));
  }
}
function order(a: { id: string; updatedAt: string }, b: { id: string; updatedAt: string }) {
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}
function validMessage(value: unknown): value is ClaudeMessage {
  const item = record(value);
  return typeof item.id === 'string' && typeof item.text === 'string' && ['user', 'assistant', 'tool', 'systemNote'].includes(String(item.kind));
}
function parseQuestions(value: unknown): ClaudeQuestion[] | undefined {
  if (!Array.isArray(value)) return;
  const questions: ClaudeQuestion[] = [];
  for (const raw of value.slice(0, 20)) {
    const question = record(raw);
    if (typeof question.question !== 'string' || !question.question.trim()) continue;
    const options = (Array.isArray(question.options) ? question.options : []).slice(0, 100).map(item => record(item))
      .filter(item => typeof item.label === 'string').map(item => ({ label: String(item.label).slice(0, 1000),
        ...(typeof item.description === 'string' ? { description: item.description.slice(0, 4000) } : {}) }));
    questions.push({ question: question.question.slice(0, 16000), options,
      ...(typeof question.header === 'string' ? { header: question.header.slice(0, 200) } : {}), multiSelect: question.multiSelect === true });
  }
  return questions;
}
