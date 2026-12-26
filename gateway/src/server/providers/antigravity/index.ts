import express, { type Request } from 'express';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import type { ServerMessage } from '../../../shared/protocol.js';
import { AntigravityHistoryError, conversationTitleText, readAntigravityHistory,
  type AntigravityHistoryPage, type AntigravitySentMessage } from './history.js';
import { createRequest, defaultCreateModel, modelId, pendingOperation, readOperation, readRequest, sameRequest,
  type HostRequest, type Operation } from './operations.js';
import { defaultConfigPath, installationEnabled, loadConfig, maxPrompt, provider, readHeartbeat, readJournal, record, utc, uuid,
  type Conversation, type HostTransport, type ProviderConfig } from './state.js';
import { readAntigravityUsage } from './usage.js';
import { createAntigravityQuotaReader, type AntigravityQuota } from './quota.js';
import { globalConversations, readCatalogue, type CatalogueEntry } from './catalog.js';
import { readAntigravityConversationTitle } from './titles.js';
import { AntigravityControlError, type AntigravityControlMock } from './control.js';
import { createNativeControls } from './native-control.js';

type AntigravityEvent = Extract<ServerMessage, { type: 'event' }> & { provider: typeof provider };
const prefix = 'provider/antigravity/';
const pollMs = 750;

class RouteError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function HttpError(status: number, code: string, message: string): never {
  throw new RouteError(status, code, message);
}

function stateChanged(): never {
  return HttpError(409, 'state_changed', '电脑上的任务已变化，草稿已保留。');
}

function parseId(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) return HttpError(404, 'not_found', '找不到该会话或操作。');
  return value.toLowerCase();
}

function readLimit(input: unknown, fallback: number): number {
  if (input === undefined) return fallback;
  if (typeof input === 'string' && /^\d{1,2}$|^100$/.test(input)) {
    const result = Number(input);
    if (result >= 1 && result <= 100) return result;
  }
  return HttpError(400, 'invalid_limit', '分页条数应为 1 到 100。');
}

function optionalCursor(input: unknown): string | undefined {
  if (input === undefined) return;
  if (typeof input === 'string' && /^[A-Za-z0-9_.-]{1,400}$/.test(input)) return input;
  return HttpError(400, 'invalid_cursor', '分页标记无效。');
}

function listAnchor(input: unknown) {
  const cursor = optionalCursor(input);
  if (!cursor) return;
  try {
    const decoded = record(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    const at = utc(decoded.updatedAt);
    if (at && typeof decoded.id === 'string' && uuid.test(decoded.id)) return { updatedAt: at, id: decoded.id };
  } catch { /* Invalid cursor */ }
  return HttpError(400, 'invalid_cursor', '分页标记无效。');
}

function sortOrder(a: { updatedAt: string; id: string }, b: { updatedAt: string; id: string }) {
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

function nativeRevision(conversation: Conversation, transport?: HostTransport, catalogue?: CatalogueEntry): string | null {
  // Only an unobserved native chat can use plain native sending. A stale
  // observed run still needs a new Hook boundary before any write is safe.
  return catalogue && transport?.kind === 'native' && conversation.status === 'unobserved'
    ? conversation.id : null;
}

type QueuedOperation = Pick<Operation, 'opId' | 'revision' | 'createdAt' | 'expiresAt'> & { status: 'pending' };

function view(conversation: Conversation, host: HostView) {
  const { id, updatedAt, status, revision, canSteer } = conversation;
  const { transport } = host;
  const catalogue = host.catalogue.get(id);
  const queuedOperation = host.queues.get(id) ?? null;
  const runtime = conversation.lastHook ? {
    startedAt: status === 'running' ? conversation.runStartedAt ?? null : null,
    lastEvent: conversation.lastHook,
  } : null;
  return { id, updatedAt, status: status === 'running' ? status : 'idle' as const, revision, canSteer,
    runtime, queuedOperation,
    ...(transport?.queue ? { canQueue: canSteer } : {}),
    ...(transport?.stopNext ? { canStopNext: canSteer } : {}),
    ...(conversation.completion ? { completion: conversation.completion } : {}),
    ...(catalogue ? { hasHistory: catalogue.hasHistory,
      nativeRevision: nativeRevision(conversation, transport, catalogue) } : {}) };
}

function operationPayload(req: Request, id: string, now: number, stop = false): HostRequest {
  const { opId, text: input, mode: requestedMode, revision } = record(req.body);
  const mode = stop ? 'stop_next' : requestedMode;
  if (!(mode === 'idle' || mode === 'native' || mode === 'steer' || mode === 'queue' || mode === 'stop_next' && stop)
    || typeof opId !== 'string' || !uuid.test(opId) || typeof revision !== 'string' || !uuid.test(revision)) {
    throw new RouteError(422, 'invalid_request', '请提供会话版本、发送类型、操作 ID 和有效消息。');
  }
  const text = stop ? '' : input;
  if (typeof text !== 'string' || !stop && (!text.trim() || text.length > maxPrompt || text.includes('\0'))) {
    throw new RouteError(422, 'invalid_request', '请提供有效消息。');
  }
  const age = mode === 'idle' || mode === 'native' ? 45_000 : mode === 'queue' ? 30 * 60_000 : 90_000;
  return { opId: opId.toLowerCase(), conversationId: id, mode, revision, text,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + age).toISOString() };
}

interface RouterOptions {
  publish: (event: AntigravityEvent) => void;
  checkWriteOrigin?: (origin: string | undefined) => void;
  configPath?: string | undefined;
  clock?: () => number;
  polling?: boolean;
  signal?: AbortSignal;
  readQuota?: (config: ProviderConfig) => Promise<AntigravityQuota | null>;
  controlMock?: AntigravityControlMock;
}
interface HostView {
  conversations: Map<string, Conversation>;
  transport: HostTransport | undefined;
  catalogue: Map<string, CatalogueEntry>;
  queues: Map<string, QueuedOperation>;
  indexing: boolean;
}

export function antigravityRouter({
  publish, checkWriteOrigin, configPath = defaultConfigPath(),
  clock = Date.now, polling = true, signal,
  readQuota = createAntigravityQuotaReader({ clock }),
  controlMock,
}: RouterOptions) {
  const router = express.Router();
  const nativeControls = createNativeControls(clock);
  const configured = async () => {
    const config = await loadConfig(configPath).catch(() => undefined);
    if (config && await installationEnabled(config)) return config;
  };
  let host: HostView = { conversations: new Map(), transport: undefined, catalogue: new Map(), queues: new Map(), indexing: false };
  let reading: Promise<HostView> | undefined;
  let initialRead = false;
  let scope: string | undefined;
  const pending = new Map<string, HostRequest>();
  const reservedQueues = new Map<string, string>();
  const sentByConversation = new Map<string, AntigravitySentMessage[]>();
  const remembered = new Set<string>();
  const awaitingHistory = new Map<string, Operation>();
  const confirmedByHistory = new Set<string>();
  const firstUserLabels = new Map<string, string>();

  const emit = (method: string, params: object) => publish({
    type: 'event', method: prefix + method, provider, params: { ...params, provider },
  });

  function rememberSent(request: HostRequest, operation: Operation) {
    if (request.mode === 'stop_next' || request.mode === 'attach' || request.mode === 'create' || remembered.has(request.opId)
      || (operation.status !== 'accepted' && operation.status !== 'applied')) return;
    const { conversationId, mode, opId, text, createdAt, expiresAt } = request;
    remembered.add(opId);
    const sent = sentByConversation.get(conversationId) ?? [];
    const dispatched = operation.dispatchedAt;
    const deliveryEnd = dispatched ? new Date(Date.parse(dispatched) + 60_000).toISOString() : expiresAt;
    sent.push({ mode: mode === 'queue' || mode === 'native' ? 'idle' : mode, opId, text,
      createdAt: dispatched ?? createdAt, expiresAt: deliveryEnd });
    sentByConversation.set(conversationId, sent);
    if (operation.status === 'accepted') awaitingHistory.set(opId, operation);
  }

  function reconcileHistory(page: AntigravityHistoryPage, id: string) {
    for (const opId of page.matchedOpIds ?? []) {
      const operation = awaitingHistory.get(opId);
      if (operation?.conversationId !== id) continue;
      awaitingHistory.delete(opId);
      confirmedByHistory.add(opId);
      emit('operation/changed', { ...operation, status: 'applied' });
    }
  }

  async function currentOperation(config: ProviderConfig, request: HostRequest): Promise<Operation> {
    const operation = await readOperation(config.directory, request, clock());
    rememberSent(request, operation);
    if (operation.status !== 'accepted') return operation;
    const id = request.conversationId;
    const sent = sentByConversation.get(id);
    if (sent && !confirmedByHistory.has(request.opId)) {
      const page = await readAntigravityHistory(config.transcriptRoot, id, { limit: 100, sent }).catch(() => undefined);
      if (page) reconcileHistory(page, id);
    }
    return confirmedByHistory.has(request.opId) ? { ...operation, status: 'applied' } : operation;
  }

  async function recoverOperations(config: ProviderConfig) {
    const files = await readdir(path.join(config.directory, 'requests')).catch(() => []);
    const wall = clock();
    for (const filename of files) {
      const id = filename.endsWith('.json') ? filename.slice(0, -5) : '';
      if (!uuid.test(id)) continue;
      const request = await readRequest(config.directory, id).catch(() => undefined);
      if (!request || (config.enabledAt && request.createdAt < config.enabledAt)) continue;
      const operation = await readOperation(config.directory, request, wall);
      if (operation.status === 'pending') {
        pending.set(id, request);
        if (request.mode === 'queue') reservedQueues.set(queueKey(request), request.opId);
      } else rememberSent(request, operation);
    }
  }

  function pendingQueues(conversations: Map<string, Conversation>): Map<string, QueuedOperation> {
    // Multigravity's ID-based queue reconciliation is the UI reference.
    // https://github.com/GHSaiMo/antigravity-mobile/blob/d1ad6864032bb8735b391ed31d508eb0ed3816b9/README.md#L294
    // Keep the reservation until dispatch, even if the owning run just completed.
    const queues = new Map<string, QueuedOperation>();
    for (const request of pending.values()) {
      if (request.mode !== 'queue' || reservedQueues.get(queueKey(request)) !== request.opId) continue;
      const conversation = conversations.get(request.conversationId);
      const revision = conversation?.runRevision ?? conversation?.completion?.revision;
      if (revision !== request.revision) continue;
      queues.set(request.conversationId, {
        opId: request.opId, revision, createdAt: request.createdAt, expiresAt: request.expiresAt, status: 'pending',
      });
    }
    return queues;
  }

  function refresh(config: ProviderConfig) {
    return reading ??= (async () => {
      const nextScope = config.directory + '\0' + (config.installationId ?? config.project?.id);
      if (scope !== nextScope) {
        scope = nextScope;
        initialRead = false;
        for (const items of [pending, reservedQueues, sentByConversation, remembered, awaitingHistory, confirmedByHistory, firstUserLabels]) items.clear();
      }
      const now = clock();
      const [records, transport, scanned] = await Promise.all([
        readJournal(config.directory, now, config.enabledAt), readHeartbeat(config.directory, now), readCatalogue(config),
      ]);
      const observed = new Map([...records].map(([id, conversation]) => [
        id, transport ? conversation
          : { ...conversation, status: 'unknown' as const, revision: null, canSteer: false },
      ]));
      const conversations = config.scope === 'global' ? globalConversations(scanned, observed) : observed;
      if (!initialRead) await recoverOperations(config);
      for (const request of pending.values()) {
        const operation = await readOperation(config.directory, request, now);
        if (operation.status === 'pending') continue;
        pending.delete(request.opId);
        if (request.mode === 'queue' && reservedQueues.get(queueKey(request)) === request.opId) {
          reservedQueues.delete(queueKey(request));
        }
        rememberSent(request, operation);
        emit('operation/changed', operation);
      }
      const next = { conversations, transport, catalogue: scanned.items, queues: pendingQueues(conversations),
        indexing: config.scope === 'global' && scanned.indexing };
      if (initialRead) {
        for (const [id, conversation] of conversations) {
          const before = host.conversations.get(id);
          const hasHistoryChanged = !before || before.lastEvent !== conversation.lastEvent || before.updatedAt !== conversation.updatedAt;
          const latest = view(conversation, next);
          const previous = before && view(before, host);
          if (previous && !hasHistoryChanged && previous.status === latest.status && previous.revision === latest.revision &&
            previous.canSteer === latest.canSteer && previous.canQueue === latest.canQueue &&
            previous.canStopNext === latest.canStopNext && previous.nativeRevision === latest.nativeRevision &&
            previous.queuedOperation?.opId === latest.queuedOperation?.opId) continue;
          emit('conversation/changed', { ...latest, conversationId: id, historyChanged: hasHistoryChanged });
        }
        if (config.scope === 'global' && (host.indexing !== next.indexing ||
          [...host.catalogue].some(([id, item]) => !next.catalogue.has(id) || item.title !== next.catalogue.get(id)?.title))) {
          emit('catalogue/changed', { indexing: next.indexing });
        }
      }
      initialRead = true;
      host = next;
      return next;
    })().finally(() => { reading = undefined; });
  }

  if (configPath && polling && !signal?.aborted) {
    const timer = setInterval(() => { void configured().then(config => config && refresh(config)).catch(() => {}); }, pollMs).unref();
    signal?.addEventListener('abort', () => clearInterval(timer), { once: true });
  }

  async function requireConfig(): Promise<ProviderConfig> {
    const config = await configured();
    if (!config) return HttpError(503, 'provider_unconfigured', '这台电脑还未启用 Antigravity 适配器。');
    return config;
  }

  async function confirmedConversation(config: ProviderConfig, id: string) {
    const current = await refresh(config);
    const conversation = current.conversations.get(id);
    if (!conversation) return HttpError(404, 'not_found', '此会话尚未在已授权的 Antigravity 项目中被观察到。');
    return { current, conversation };
  }

  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/status', async (_req, res) => {
    const config = await configured();
    const snapshot = config ? await refresh(config).catch(() => undefined) : undefined;
    const transport = snapshot?.transport;
    const online = Boolean(transport);
    const native = Boolean(config?.scope === 'global' && config.installationId && transport?.nativeControls === true);
    const controls = native || Boolean(controlMock && online);
    res.json({ provider, status: online ? 'ready' : config ? 'offline' : 'unconfigured',
      capabilities: { list: Boolean(config), history: Boolean(config), send: transport?.kind === 'native', steer: online, stop: controls,
        createConversation: config?.scope === 'global' && Boolean(transport?.createProjects.size), setModel: controls, approve: controls,
        ...(controls ? { conversationControl: true } : {}),
        ...(transport?.queue ? { queue: true } : {}), ...(transport?.stopNext ? { stopNext: true } : {}),
        ...(transport?.attachHistory ? { attachHistory: true } : {}),
        ...(config?.scope === 'global' && transport?.kind === 'native' ? { nativeSend: true } : {}) },
      ...(config?.scope === 'global' ? { scope: 'global', indexing: snapshot?.indexing ?? true } : {}) });
  });

  router.get('/quota', async (_req, res) => {
    const config = await requireConfig();
    const quota = config.scope === 'global' ? await readQuota(config) : null;
    if (!await installationEnabled(config)) {
      return HttpError(503, 'provider_unconfigured', '这台电脑还未启用 Antigravity 适配器。');
    }
    res.json({ provider, quota });
  });

  router.get('/projects', async (_req, res) => {
    const config = await requireConfig();
    const { transport } = await refresh(config);
    const data = config.scope === 'global' && transport ? [...transport.createProjects.values()] : [];
    res.json({ provider, data });
  });

  router.post('/projects/:id/conversations', async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    const config = await requireConfig();
    const projectId = parseId(req.params.id);
    const { opId: inputId, text, model } = record(req.body);
    if (typeof inputId !== 'string' || !uuid.test(inputId) || typeof text !== 'string' || !text.trim()
      || text.length > maxPrompt || text.includes('\0')
      || (model !== undefined && (typeof model !== 'string' || !modelId.test(model)))) {
      return HttpError(422, 'invalid_request', '请提供有效的操作 ID、首条消息和可选模型。');
    }
    const opId = inputId.toLowerCase();
    const now = clock();
    const proposal: HostRequest = { opId, conversationId: projectId, mode: 'create', revision: opId, text,
      model: typeof model === 'string' ? model : defaultCreateModel,
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 45_000).toISOString() };
    let current = await readRequest(config.directory, opId);
    if (!current) {
      const { transport } = await refresh(config);
      if (config.scope !== 'global' || !transport?.createProjects.size || !await installationEnabled(config)) {
        return HttpError(503, 'create_unavailable', 'Antigravity 暂时无法新建会话，草稿已保留。');
      }
      if (!transport.createProjects.has(projectId)) {
        return HttpError(404, 'project_not_verified', '该 Antigravity 项目暂不可选，草稿已保留。');
      }
      if (await createRequest(config.directory, proposal)) {
        pending.set(opId, proposal);
        current = proposal;
      } else current = await readRequest(config.directory, opId);
    }
    if (!current) return HttpError(503, 'provider_offline', '这项操作暂时无法确认。');
    if (!sameRequest(current, proposal)) return HttpError(409, 'operation_conflict', '这项操作已用于不同的项目或消息。');
    res.status(202).json(await readOperation(config.directory, current, now));
  });

  router.post('/conversations/attach', async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    const config = await requireConfig();
    const body = record(req.body);
    const id = parseId(body.conversationId);
    const opId = parseId(body.opId);
    const now = clock();
    const request: HostRequest = { opId, conversationId: id, mode: 'attach', revision: opId, text: '',
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 30_000).toISOString() };
    const existing = await readRequest(config.directory, opId);
    if (existing) {
      if (!sameRequest(existing, request)) return HttpError(409, 'operation_conflict', '这项操作已用于不同的会话。');
      res.status(202).json(await readOperation(config.directory, existing, now));
      return;
    }
    const { transport, catalogue } = await refresh(config);
    if (!transport || !await installationEnabled(config)) {
      return HttpError(503, 'provider_offline', 'Antigravity 本机桥暂时无法连接。');
    }
    if (!transport.attachHistory) return HttpError(501, 'unsupported', '请更新 Windows 上的 Antigravity 适配器。');
    if (config.scope === 'global' && !catalogue.has(id)) {
      return HttpError(404, 'not_found', '这条对话尚未出现在 Antigravity 本机目录中。');
    }
    const inserted = await createRequest(config.directory, request);
    const stored = inserted ? request : await readRequest(config.directory, opId);
    if (!stored || !sameRequest(stored, request)) return HttpError(409, 'operation_conflict', '这项操作已用于不同的会话。');
    if (inserted) pending.set(opId, stored);
    res.status(202).json(await readOperation(config.directory, stored, now));
  });

  router.get('/conversations', async (req, res) => {
    const config = await requireConfig();
    const snapshot = await refresh(config);
    const { conversations, catalogue, indexing } = snapshot;
    const anchor = listAnchor(req.query.cursor);
    const limit = readLimit(req.query.limit, 30);
    const ordered = [...conversations.values()].sort(sortOrder).filter(entry => !anchor || sortOrder(entry, anchor) > 0);
    const page = ordered.slice(0, limit);
    const data = [];
    for (const conversation of page) {
      const metadata = catalogue.get(conversation.id);
      const project = metadata?.project ?? config.project;
      if (!project) continue;
      const native = metadata?.title ? conversationTitleText(metadata.title) : '';
      const configuredTitle = config.titles[conversation.id];
      const configured = typeof configuredTitle === 'string' ? conversationTitleText(configuredTitle) : '';
      const projected = native || configured || firstUserLabels.get(conversation.id);
      const firstUserTitle = projected || metadata?.hasHistory === false ? undefined
        : await readAntigravityConversationTitle(config.transcriptRoot, conversation.id).catch(() => undefined);
      if (firstUserTitle) firstUserLabels.set(conversation.id, firstUserTitle);
      data.push({ ...view(conversation, snapshot),
        title: projected ?? firstUserTitle ?? 'Antigravity 会话',
        project: metadata ? project : { id: project.id, name: project.name } });
    }
    const last = page.at(-1);
    const nextCursor = ordered.length > limit && last
      ? Buffer.from(JSON.stringify({ id: last.id, updatedAt: last.updatedAt })).toString('base64url') : null;
    res.json({ provider, data, nextCursor, ...(config.scope === 'global' ? { indexing } : {}) });
  });

  router.get('/conversations/:id/messages', async (req, res) => {
    const config = await requireConfig();
    const id = parseId(req.params.id);
    const { conversation, current } = await confirmedConversation(config, id);
    const before = optionalCursor(req.query.before);
    const sent = sentByConversation.get(id);
    const page = await readAntigravityHistory(config.transcriptRoot, id,
      { limit: readLimit(req.query.limit, 40), ...(before ? { before } : {}), ...(sent ? { sent } : {}) });
    reconcileHistory(page, id);
    res.json({ provider, conversationId: id, ...view(conversation, current),
      items: page.items, nextCursor: page.nextCursor });
  });

  router.get('/conversations/:id/usage', async (req, res) => {
    const config = await requireConfig();
    const id = parseId(req.params.id);
    await confirmedConversation(config, id);
    const [usage, quota] = await Promise.all([readAntigravityUsage(config.transcriptRoot, id), readQuota(config)]);
    if (!await installationEnabled(config)) {
      return HttpError(503, 'provider_unconfigured', '这台电脑还未启用 Antigravity 适配器。');
    }
    res.json({ provider, conversationId: id, ...usage, quota });
  });

  async function controlTarget(req: Request) {
    const config = await requireConfig();
    const { conversation, current } = await confirmedConversation(config, parseId(req.params.id));
    if (!current.transport || !await installationEnabled(config)) {
      return HttpError(503, 'provider_offline', 'Antigravity 交互暂时不可用。');
    }
    const native = config.scope === 'global' && config.installationId && current.transport.nativeControls;
    if (!controlMock && !native) return HttpError(404, 'not_found', '该宿主尚未提供对话交互接口。');
    return { config, conversation, catalogue: current.catalogue.get(conversation.id) };
  }

  router.get('/conversations/:id/control', async (req, res) => {
    const target = await controlTarget(req);
    const { conversation } = target;
    const view = controlMock ? controlMock.read(conversation) : await nativeControls.read(target);
    res.json({ provider, conversationId: conversation.id, ...view });
  });
  router.post('/conversations/:id/control', async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    const target = await controlTarget(req);
    res.status(202).json(controlMock ? controlMock.submit(target.conversation, req.body)
      : await nativeControls.submit(target, req.body));
  });
  router.get('/conversations/:id/control/operations/:opId', async (req, res) => {
    const target = await controlTarget(req);
    res.json(await nativeControls.operation(target, parseId(req.params.opId)));
  });

  const queueKey = (request: HostRequest) => request.conversationId + '/' + request.revision;
  const submit = (stop = false): express.RequestHandler => async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    if (stop && record(req.body).how !== 'next_invocation') {
      return HttpError(501, 'unsupported', '请到 Antigravity 桌面端立即停止。');
    }
    const config = await requireConfig();
    const id = parseId(req.params.id);
    const now = clock();
    const proposal = operationPayload(req, id, now, stop);
    const replyExisting = async (existing: HostRequest) => {
      if (!sameRequest(existing, proposal)) return HttpError(409, 'operation_conflict', '这项操作已用于不同的消息或会话。');
      await refresh(config);
      res.status(202).json(await currentOperation(config, existing));
    };
    const previous = await readRequest(config.directory, proposal.opId);
    if (previous) return replyExisting(previous);
    const { current, conversation } = await confirmedConversation(config, id);
    if (!current.transport) return HttpError(503, 'provider_offline', 'Antigravity 本机桥暂时无法连接。');
    if (proposal.mode === 'native') {
      if (proposal.revision !== nativeRevision(conversation, current.transport, current.catalogue.get(id))) {
        return stateChanged();
      }
    } else if (conversation.revision !== proposal.revision || (proposal.mode === 'idle' && conversation.status !== 'idle')
      || (proposal.mode !== 'idle' && !conversation.canSteer)) return stateChanged();
    if (proposal.mode === 'queue' && !current.transport.queue || stop && !current.transport.stopNext) {
      return HttpError(501, 'unsupported', '请更新 Windows 上的 Antigravity 适配器。');
    }
    if (proposal.mode === 'idle' || proposal.mode === 'native' || proposal.mode === 'queue') {
      if (current.transport.kind !== 'native') {
        return HttpError(503, 'native_sender_unavailable', '未找到 Antigravity 原生发送程序，草稿已保留。');
      }
      if (proposal.text.trimStart().startsWith('-')) {
        return HttpError(422, 'unsupported_text', '发送正文的开头会被官方工具识别成选项，草稿已保留。');
      }
    }
    const reservation = proposal.mode === 'queue' ? queueKey(proposal) : undefined;
    if (reservation) {
      const current = reservedQueues.get(reservation);
      if (current && current !== proposal.opId) {
        return HttpError(409, 'queue_full', '这一轮已有一条排队消息，草稿已保留。');
      }
      reservedQueues.set(reservation, proposal.opId);
    }
    try {
      if (!await installationEnabled(config)) {
        return HttpError(503, 'provider_unconfigured', 'Antigravity 项目已停用，草稿已保留。');
      }
      if (!await createRequest(config.directory, proposal)) {
        const stored = await readRequest(config.directory, proposal.opId);
        if (!stored) return HttpError(503, 'provider_offline', '这项操作暂时无法确认。');
        return await replyExisting(stored);
      }
      pending.set(proposal.opId, proposal);
      res.status(202).json(pendingOperation(proposal));
    } catch (error) {
      if (reservation && !pending.has(proposal.opId)) reservedQueues.delete(reservation);
      throw error;
    }
  };
  router.post('/conversations/:id/send', submit());
  router.post('/conversations/:id/stop', submit(true));

  router.get('/operations/:id', async (req, res) => {
    const config = await requireConfig();
    const request = await readRequest(config.directory, parseId(req.params.id));
    if (!request) return HttpError(404, 'not_found', '找不到这项操作。');
    await refresh(config);
    res.json(await currentOperation(config, request));
  });

  router.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    if (error instanceof RouteError || error instanceof AntigravityControlError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message } });
    } else if (error instanceof AntigravityHistoryError) {
      if (error.code === 'invalid_cursor') res.status(400).json({ error: { code: error.code, message: '分页标记无效。' } });
      else res.status(503).json({ error: { code: 'history_unavailable', message: '原生历史暂时无法读取。' } });
    } else if (error instanceof Error && error.name === 'UntrustedOriginError') {
      res.status(403).json({ error: { code: 'untrusted_origin', message: '请求来源不受信任。' } });
    } else {
      res.status(503).json({ error: { code: 'provider_offline', message: 'Antigravity 数据暂时无法读取。' } });
    }
  });

  return router;
}

