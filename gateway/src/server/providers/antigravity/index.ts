import express, { type Request } from 'express';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readdir } from 'node:fs/promises';
import type { ServerMessage } from '../../../shared/protocol.js';
import { ProviderRpcError } from '../../../shared/provider-rpc.js';
import { AntigravityHistoryError, conversationTitleText, readAntigravityHistory,
  type AntigravityHistoryPage, type AntigravitySentMessage } from './history.js';
import { AntigravityImageStore, AntigravityImageStoreError } from './image-store.js';
import { createRequest, defaultCreateModel, markReceiptApplied, modelId, parseAntigravityImages, pendingOperation, readOperation, readRequest, sameRequest,
  type AntigravityImageAttachment, type HostRequest, type Operation } from './operations.js';
import { defaultConfigPath, installationEnabled, loadConfig, maxPrompt, provider, readHeartbeat, readJournal, readLocal, record, summarizeAntigravityActivity, utc, uuid,
  type BackgroundActivityState, type Conversation, type HostTransport, type ProviderConfig } from './state.js';
import { readAntigravityUsage } from './usage.js';
import { createAntigravityQuotaReader, type AntigravityQuota } from './quota.js';
import { globalConversations, readCatalogue, type CatalogueEntry } from './catalog.js';
import { readAntigravityConversationTitle } from './titles.js';
import { AntigravityControlError, type AntigravityControlMock, type ControlRequest } from './control.js';
import { createNativeControls } from './native-control.js';

export type AntigravitySafeBlocker = {
  kind: 'turn_failed' | 'turn_cancelled' | 'approval_required' | 'question_pending';
  toolCategory: 'shell' | 'file_edit' | 'permission' | 'user_input' | 'other';
  safeReasonTag?: 'canceled' | 'unknown';
  count?: number;
  turnScope: 'current_turn' | 'live_pending';
  at?: string;
};

export interface AntigravityBlockerSnapshot {
  blockers: AntigravitySafeBlocker[];
  detailUnavailable?: boolean;
  waitingDetailStatus?: 'verified' | 'unavailable';
}

function projectControlRequestsToSafeBlockers(requests: readonly ControlRequest[]): AntigravitySafeBlocker[] {
  const merged = new Map<string, AntigravitySafeBlocker>();
  for (const request of requests) {
    if (!request || typeof request !== 'object') continue;
    let kind: 'approval_required' | 'question_pending' = 'approval_required';
    let toolCategory: AntigravitySafeBlocker['toolCategory'] = 'other';
    if (request.method === 'item/tool/requestUserInput') {
      kind = 'question_pending';
      toolCategory = 'user_input';
    } else if (request.method === 'item/commandExecution/requestApproval') {
      toolCategory = 'shell';
    } else if (request.method === 'item/fileChange/requestApproval') {
      toolCategory = 'file_edit';
    } else if (request.method === 'item/permissions/requestApproval') {
      toolCategory = 'permission';
    }
    const sig = `${kind}\0${toolCategory}`;
    const existing = merged.get(sig);
    if (existing) {
      existing.count = (existing.count ?? 1) + 1;
    } else {
      merged.set(sig, { kind, toolCategory, turnScope: 'live_pending' });
    }
  }
  return [...merged.values()].slice(0, 6);
}

function completionBlockersFor(conversation: Conversation): AntigravitySafeBlocker[] {
  if (conversation.status === 'running' || conversation.status === 'waiting') return [];
  const completion = conversation.completion;
  if (!completion) return [];
  const endedAtMs = Date.parse(completion.endedAt);
  if (conversation.lastHook && conversation.lastHook.kind !== 'stopped' && Number.isFinite(endedAtMs)) {
    const hookMs = Date.parse(conversation.lastHook.at);
    if (Number.isFinite(hookMs) && hookMs >= endedAtMs) return [];
  }
  if (completion.outcome === 'failed') {
    return [{
      kind: 'turn_failed',
      toolCategory: 'other',
      safeReasonTag: 'unknown',
      turnScope: 'current_turn',
      at: completion.endedAt,
    }];
  }
  if (completion.outcome === 'cancelled') {
    return [{
      kind: 'turn_cancelled',
      toolCategory: 'other',
      safeReasonTag: 'canceled',
      turnScope: 'current_turn',
      at: completion.endedAt,
    }];
  }
  return [];
}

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
  const online = Boolean(transport);
  const foregroundActive = status === 'running' || status === 'waiting';
  const backgroundRunning = online && !foregroundActive && conversation.backgroundRunning === true;
  const backgroundState: BackgroundActivityState | null = backgroundRunning
    ? 'active'
    : !foregroundActive && (conversation.backgroundState === 'stale' || (!online && conversation.backgroundRunning === true))
      ? 'stale'
      : null;
  const backgroundUpdatedAt = backgroundState ? conversation.backgroundUpdatedAt ?? null : null;
  const hasBackground = backgroundRunning || backgroundState === 'stale';
  return { id, updatedAt, status: foregroundActive ? status : 'idle' as const,
    revision: hasBackground && !transport?.backgroundSend ? null : revision, canSteer,
    backgroundRunning,
    backgroundState,
    backgroundUpdatedAt,
    runtime, queuedOperation,
    ...(transport?.queue ? { canQueue: canSteer || Boolean(backgroundRunning && transport.queueActions) } : {}),
    ...(transport?.stopNext ? { canStopNext: canSteer } : {}),
    ...(conversation.completion ? { completion: conversation.completion } : {}),
    ...(catalogue ? { hasHistory: catalogue.hasHistory,
      nativeRevision: nativeRevision(conversation, transport, catalogue) } : {}) };
}

function operationPayload(rawBody: unknown, id: string, now: number, imageStore: AntigravityImageStore, stop = false): HostRequest {
  const { opId, text: input, mode: requestedMode, revision, images: rawImages, imageIds: rawImageIds } = record(rawBody);
  const mode = stop ? 'stop_next' : requestedMode;
  if (!(mode === 'idle' || mode === 'native' || mode === 'steer' || mode === 'queue' || mode === 'stop_next' && stop)
    || typeof opId !== 'string' || !uuid.test(opId) || typeof revision !== 'string' || !uuid.test(revision)) {
    throw new RouteError(422, 'invalid_request', '请提供会话版本、发送类型、操作 ID 和有效消息。');
  }
  if (rawImages !== undefined && rawImageIds !== undefined) {
    throw new RouteError(422, 'invalid_request', '不能同时提供图片内容与图片标识。');
  }
  let images: AntigravityImageAttachment[] | undefined;
  if (rawImages !== undefined || rawImageIds !== undefined) {
    if (stop || mode === 'steer') {
      throw new RouteError(422, 'invalid_request', '当前发送方式不支持图片附件。');
    }
    if (rawImageIds !== undefined) {
      images = imageStore.resolve(rawImageIds);
    } else {
      try { images = parseAntigravityImages(rawImages); }
      catch { throw new RouteError(422, 'invalid_request', '图片附件格式无效或超过大小限制。'); }
    }
  }
  const text = stop ? '' : input;
  if (typeof text !== 'string' || !stop && (
    text.length > maxPrompt || text.includes('\0') || (!text.trim() && !(images?.length && text === ''))
  )) {
    throw new RouteError(422, 'invalid_request', '请提供有效消息。');
  }
  const age = mode === 'idle' || mode === 'native' ? 45_000 : mode === 'queue' ? 30 * 60_000 : 90_000;
  return { opId: opId.toLowerCase(), conversationId: id, mode, revision, text,
    ...(images ? { images } : {}),
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + age).toISOString() };
}

export interface AntigravityStatusSnapshot {
  status: 'ready' | 'offline' | 'unconfigured';
  label: string;
  scope?: 'global' | 'project';
  indexing?: boolean;
  conversationCount?: number;
  runningCount?: number;
  waitingCount?: number;
  backgroundCount?: number;
  staleBackgroundCount?: number;
  activityVersion?: string;
  capabilities: Record<string, boolean>;
}

interface RouterOptions {
  publish: (event: AntigravityEvent) => void;
  checkWriteOrigin?: (origin: string | undefined) => void;
  configPath?: string | undefined;
  clock?: () => number;
  polling?: boolean;
  signal?: AbortSignal;
  hasClients?: () => boolean;
  hasBackgroundWatch?: () => boolean;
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
  clock = Date.now, polling = true, signal, hasClients = () => true,
  hasBackgroundWatch,
  readQuota = createAntigravityQuotaReader({ clock }),
  controlMock,
}: RouterOptions) {
  const router = express.Router();
  const nativeControls = createNativeControls(clock);
  const imageStore = new AntigravityImageStore(clock);
  const configured = async () => {
    const config = await loadConfig(configPath).catch(() => undefined);
    if (config && await installationEnabled(config)) return config;
  };
  let host: HostView = { conversations: new Map(), transport: undefined, catalogue: new Map(), queues: new Map(), indexing: false };
  let reading: Promise<HostView> | undefined;
  let initialRead = false;
  let scope: string | undefined;
  const pending = new Map<string, HostRequest>();
  const pendingControlOps = new Map<string, { conversationId: string; lastStatus: string }>();
  const reservedQueues = new Map<string, string>();
  const sentByConversation = new Map<string, AntigravitySentMessage[]>();
  const remembered = new Set<string>();
  const awaitingHistory = new Map<string, Operation>();
  const confirmedByHistory = new Set<string>();
  const firstUserLabels = new Map<string, string>();
  const missingTitleUntil = new Map<string, number>();
  const trim = <T>(map: Map<string, T> | Set<string>, limit: number) => {
    while (map.size > limit) map.delete(map.keys().next().value!);
  };

  const emit = (method: string, params: object) => publish({
    type: 'event', method: prefix + method, provider, params: { ...params, provider },
  });

  function rememberSent(request: HostRequest, operation: Operation, trackAwaiting = true) {
    if (request.mode === 'stop_next' || request.mode === 'attach' || request.mode === 'create' || remembered.has(request.opId)
      || (operation.status !== 'accepted' && operation.status !== 'applied')) return;
    const { conversationId, mode, opId, text, createdAt, expiresAt } = request;
    const hasMedia = Boolean(request.images?.length);
    remembered.add(opId);
    trim(remembered, 4096);
    const sent = sentByConversation.get(conversationId) ?? [];
    const dispatched = operation.dispatchedAt;
    const deliveryStart = new Date(Math.min(Date.parse(createdAt), Date.parse(dispatched ?? createdAt)) - 2_000).toISOString();
    const deliveryEnd = new Date(Math.max(Date.parse(expiresAt), Date.parse(dispatched ?? createdAt) + 120_000)).toISOString();
    sent.push({ mode: operation.userInputStep !== undefined ? 'user_input' : mode === 'queue' || mode === 'native' ? 'idle' : mode, opId, text,
      ...(hasMedia ? { hasMedia: true } : {}),
      ...(operation.userInputStep === undefined ? {} : { step: operation.userInputStep }),
      createdAt: deliveryStart, expiresAt: deliveryEnd });
    sentByConversation.set(conversationId, sent.slice(-16));
    trim(sentByConversation, 128);
    if (trackAwaiting && operation.status === 'accepted') awaitingHistory.set(opId, operation);
  }

  async function reconcileHistory(page: AntigravityHistoryPage, id: string, directory?: string) {
    const sent = sentByConversation.get(id);
    for (const opId of page.matchedOpIds ?? []) {
      const operation = awaitingHistory.get(opId);
      const belongsToConversation = operation
        ? operation.conversationId === id
        : Boolean(sent?.some(entry => entry.opId === opId));
      if (!belongsToConversation) continue;
      const newlyConfirmed = !confirmedByHistory.has(opId);
      confirmedByHistory.add(opId);
      trim(confirmedByHistory, 4096);
      if (operation) {
        awaitingHistory.delete(opId);
        emit('operation/changed', { ...operation, status: 'applied' });
      }
      if ((operation || newlyConfirmed) && directory) {
        await markReceiptApplied(directory, opId);
      }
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
      if (page) await reconcileHistory(page, id, config.directory);
    }
    return confirmedByHistory.has(request.opId) ? { ...operation, status: 'applied' } : operation;
  }

  async function recoverOperations(config: ProviderConfig) {
    const files = await readdir(path.join(config.directory, 'requests')).catch(() => []);
    const wall = clock();
    const recovered: { id: string; request: HostRequest }[] = [];
    for (const filename of files) {
      const id = filename.endsWith('.json') ? filename.slice(0, -5).toLowerCase() : '';
      if (!uuid.test(id)) continue;
      const request = await readRequest(config.directory, id).catch(() => undefined);
      if (!request || (config.enabledAt && request.createdAt < config.enabledAt)) continue;
      recovered.push({ id: request.opId, request });
    }
    recovered.sort((a, b) => (Date.parse(a.request.createdAt) - Date.parse(b.request.createdAt)) || a.id.localeCompare(b.id));
    for (const { id, request } of recovered) {
      const operation = await readOperation(config.directory, request, wall);
      if (operation.status === 'pending') {
        pending.set(id, request);
        if (request.mode === 'queue') reservedQueues.set(queueKey(request), request.opId);
      } else {
        const staleAccepted = operation.status === 'accepted'
          && wall > Date.parse(operation.dispatchedAt ?? operation.createdAt) + 120_000;
        rememberSent(request, operation, !staleAccepted);
      }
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
      const revision = conversation?.backgroundRunning && conversation.revision === request.revision
        ? conversation.revision : conversation?.runRevision ?? conversation?.completion?.revision;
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
        if (scope !== undefined) imageStore.clear();
        scope = nextScope;
        initialRead = false;
        for (const items of [pending, pendingControlOps, reservedQueues, sentByConversation, remembered, awaitingHistory, confirmedByHistory, firstUserLabels, missingTitleUntil]) items.clear();
      }
      const now = clock();
      const [records, transport, scanned] = await Promise.all([
        readJournal(config.directory, now, config.enabledAt), readHeartbeat(config.directory, now), readCatalogue(config),
      ]);
      const observed = new Map<string, Conversation>([...records].map(([id, conversation]) => {
        if (transport) return [id, conversation];
        const hadBackground = conversation.backgroundRunning === true || conversation.backgroundState === 'stale';
        if (hadBackground) {
          return [id, {
            ...conversation,
            status: 'unknown' as const,
            revision: null,
            canSteer: false,
            backgroundRunning: false,
            backgroundState: 'stale' as const,
          }];
        }
        const { backgroundState: _bgState, backgroundUpdatedAt: _bgAt, ...rest } = conversation;
        return [id, {
          ...rest,
          status: 'unknown' as const,
          revision: null,
          canSteer: false,
          backgroundRunning: false,
        }];
      }));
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
      // WS-only clients must also receive confirmation after native history catches up.
      const historyIds = [...new Set([...awaitingHistory.values()].map(operation => operation.conversationId)
        .filter((id): id is string => typeof id === 'string'))].slice(0, 4);
      for (const id of historyIds) {
        const page = await readAntigravityHistory(config.transcriptRoot, id, { limit: 100, sent: sentByConversation.get(id) ?? [] }).catch(() => undefined);
        if (page) await reconcileHistory(page, id, config.directory);
      }
      for (const [id, operation] of awaitingHistory) {
        if (now > Date.parse(operation.dispatchedAt ?? operation.createdAt) + 120_000) {
          awaitingHistory.delete(id); emit('operation/changed', { ...operation, status: 'unknown' });
        }
      }
      if (transport && config.scope === 'global' && config.installationId && transport.nativeControls) {
        for (const [opId, entry] of pendingControlOps) {
          const conversation = conversations.get(entry.conversationId);
          if (!conversation) continue;
          const receipt = await nativeControls.operation(
            { config, conversation, catalogue: scanned.items.get(entry.conversationId) },
            opId,
          ).catch(() => undefined);
          if (!receipt) continue;
          if (receipt.status !== entry.lastStatus) {
            entry.lastStatus = receipt.status;
            emit('control/operation/changed', receipt);
          }
          if (receipt.status !== 'pending' && receipt.status !== 'accepted') {
            pendingControlOps.delete(opId);
          }
        }
      }
      const next = { conversations, transport, catalogue: scanned.items, queues: pendingQueues(conversations),
        indexing: config.scope === 'global' && scanned.indexing };
      const activity = {
        conversationCount: conversations.size,
        ...summarizeAntigravityActivity(conversations.values(), Boolean(transport)),
      };
      if (initialRead) {
        for (const [id, conversation] of conversations) {
          const before = host.conversations.get(id);
          const hasHistoryChanged = !before || before.lastEvent !== conversation.lastEvent || before.updatedAt !== conversation.updatedAt;
          const latest = view(conversation, next);
          const previous = before && view(before, host);
          if (previous && !hasHistoryChanged && previous.status === latest.status && previous.revision === latest.revision &&
            previous.backgroundRunning === latest.backgroundRunning &&
            previous.backgroundState === latest.backgroundState &&
            previous.backgroundUpdatedAt === latest.backgroundUpdatedAt &&
            previous.canSteer === latest.canSteer && previous.canQueue === latest.canQueue &&
            previous.canStopNext === latest.canStopNext && previous.nativeRevision === latest.nativeRevision &&
            previous.queuedOperation?.opId === latest.queuedOperation?.opId) continue;
          emit('conversation/changed', { ...latest, conversationId: id, historyChanged: hasHistoryChanged, activity });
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
    let lastWatchPollAt = 0;
    const timer = setInterval(() => {
      const hasInteractiveWork = hasClients() || pending.size > 0 || awaitingHistory.size > 0 || pendingControlOps.size > 0;
      if (!hasInteractiveWork) {
        if (!hasBackgroundWatch?.()) return;
        const now = clock();
        if (lastWatchPollAt > 0 && now >= lastWatchPollAt && now - lastWatchPollAt < 5_000) return;
        lastWatchPollAt = now;
      }
      void configured().then(config => config && refresh(config)).catch(() => {});
    }, pollMs).unref();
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

  let cachedStatus: { at: number; value: AntigravityStatusSnapshot } | undefined;
  let statusInFlight: Promise<AntigravityStatusSnapshot> | undefined;

  function buildStatus(config: ProviderConfig | undefined, snapshot: HostView | undefined) {
    const transport = snapshot?.transport;
    const online = Boolean(transport);
    const native = Boolean(config?.scope === 'global' && config.installationId && transport?.nativeControls === true);
    const controls = native || Boolean(controlMock && online);
    const status: AntigravityStatusSnapshot['status'] = online ? 'ready' : config ? 'offline' : 'unconfigured';
    const indexing = config?.scope === 'global' ? (snapshot?.indexing ?? true) : snapshot?.indexing;
    const scope: 'global' | 'project' | undefined = config?.scope === 'global' ? 'global' : config ? 'project' : undefined;
    const label = status === 'ready' ? (indexing ? '已连接（索引中）' : '已连接') : status === 'unconfigured' ? '未启用' : '桌面离线';
    const capabilities: Record<string, boolean> = {
      list: Boolean(config), history: Boolean(config), send: transport?.kind === 'native', steer: online, stop: controls,
      createConversation: config?.scope === 'global' && Boolean(transport?.createProjects.size), setModel: controls, approve: controls,
      ...(controls ? { conversationControl: true } : {}),
      ...(native && transport?.queueActions ? { queueActions: true } : {}),
      ...(transport?.queue ? { queue: true } : {}), ...(transport?.stopNext ? { stopNext: true } : {}),
      ...(transport?.attachHistory ? { attachHistory: true } : {}),
      ...(config?.scope === 'global' && transport?.kind === 'native' ? { nativeSend: true } : {}),
      ...(config?.scope === 'global' && transport?.nativeControls === true ? { images: true } : {}),
    };
    const conversationCount = snapshot ? snapshot.conversations.size : 0;
    const activity = snapshot
      ? summarizeAntigravityActivity(snapshot.conversations.values(), online)
      : { runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0, activityVersion: '0000000000000000' };
    return {
      http: {
        provider,
        status,
        capabilities,
        conversationCount,
        ...activity,
        ...(config?.scope === 'global' ? { scope: 'global' as const, indexing: snapshot?.indexing ?? true } : {}),
      },
      snapshot: {
        status,
        label,
        ...(scope ? { scope } : {}),
        ...(indexing !== undefined ? { indexing } : {}),
        conversationCount,
        ...activity,
        capabilities,
      } satisfies AntigravityStatusSnapshot,
    };
  }

  function statusSnapshot(): Promise<AntigravityStatusSnapshot> {
    const now = clock();
    if (cachedStatus && now >= cachedStatus.at && now - cachedStatus.at < 5_000) {
      return Promise.resolve(cachedStatus.value);
    }
    const probe = statusInFlight ??= (async () => {
      try {
        const config = await configured();
        const snapshot = config ? await refresh(config).catch(() => undefined) : undefined;
        const value = buildStatus(config, snapshot).snapshot;
        cachedStatus = { at: clock(), value };
        return value;
      } catch {
        return cachedStatus?.value ?? { status: 'offline', label: '桌面离线', capabilities: {} };
      } finally {
        statusInFlight = undefined;
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<AntigravityStatusSnapshot>(resolve => {
      timer = setTimeout(() => {
        resolve(cachedStatus?.value ?? { status: 'offline', label: '桌面离线', capabilities: {} });
      }, 1_200);
      timer.unref?.();
    });
    return Promise.race([probe, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/status', async (_req, res) => {
    const config = await configured();
    const snapshot = config ? await refresh(config).catch(() => undefined) : undefined;
    const built = buildStatus(config, snapshot);
    cachedStatus = { at: clock(), value: built.snapshot };
    res.json(built.http);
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
    res.json({ provider, data, ...(data.length && transport?.modelMenu ? { modelMenu: transport.modelMenu } : {}) });
  });

  async function handleCreate(rawProjectId: unknown, rawBody: unknown) {
    const config = await requireConfig();
    const projectId = parseId(rawProjectId);
    const { opId: inputId, text, model } = record(rawBody);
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
      if (proposal.model === 'follow-desktop' && !transport.modelMenu?.desktopId) {
        return HttpError(409, 'state_changed', '暂时无法确认桌面模型，请重新选择。');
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
    return readOperation(config.directory, current, now);
  }

  router.post('/images/:id', async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    await requireConfig();
    const stored = imageStore.put(req.params.id ?? '', req.body);
    res.status(stored.duplicate ? 200 : 201).json({
      provider,
      imageId: stored.imageId,
      mimeType: stored.mimeType,
      bytes: stored.bytes,
    });
  });

  router.post('/projects/:id/conversations', async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    res.status(202).json(await handleCreate(req.params.id, req.body));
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

  async function listConversations(limit: number, cursor?: string) {
    const config = await requireConfig();
    const snapshot = await refresh(config);
    const { conversations, catalogue, indexing } = snapshot;
    const anchor = listAnchor(cursor);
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
      const firstUserTitle = projected || metadata?.hasHistory === false || (missingTitleUntil.get(conversation.id) ?? 0) > clock() ? undefined
        : await readAntigravityConversationTitle(config.transcriptRoot, conversation.id).catch(() => undefined);
      if (firstUserTitle) { firstUserLabels.set(conversation.id, firstUserTitle); trim(firstUserLabels, 1000); }
      else if (!projected) { missingTitleUntil.set(conversation.id, clock() + 30_000); trim(missingTitleUntil, 1000); }
      data.push({ ...view(conversation, snapshot),
        title: projected ?? firstUserTitle ?? 'Antigravity 会话',
        project: metadata ? project : { id: project.id, name: project.name } });
    }
    const last = page.at(-1);
    const nextCursor = ordered.length > limit && last
      ? Buffer.from(JSON.stringify({ id: last.id, updatedAt: last.updatedAt })).toString('base64url') : null;
    const activity = {
      conversationCount: conversations.size,
      ...summarizeAntigravityActivity(conversations.values(), Boolean(snapshot.transport)),
    };
    return { provider, data, nextCursor, activity, ...(config.scope === 'global' ? { indexing } : {}) };
  }

  async function conversationHistory(rawId: string, limit: number, before?: string) {
    const config = await requireConfig();
    const id = parseId(rawId);
    const { conversation, current } = await confirmedConversation(config, id);
    const sent = sentByConversation.get(id);
    const page = await readAntigravityHistory(config.transcriptRoot, id,
      { limit, ...(before ? { before } : {}), ...(sent ? { sent } : {}) });
    await reconcileHistory(page, id, config.directory);
    return { provider, conversationId: id, ...view(conversation, current),
      items: page.items, nextCursor: page.nextCursor };
  }

  router.get('/conversations', async (req, res) => {
    res.json(await listConversations(readLimit(req.query.limit, 30), optionalCursor(req.query.cursor)));
  });
  router.get('/conversations/:id/messages', async (req, res) => {
    res.json(await conversationHistory(req.params.id, readLimit(req.query.limit, 40), optionalCursor(req.query.before)));
  });

  router.get('/conversations/:id/usage', async (req, res) => {
    const config = await requireConfig();
    const id = parseId(req.params.id);
    const { conversation, current } = await confirmedConversation(config, id);
    const [usage, quota, contextUsage] = await Promise.all([
      readAntigravityUsage(config.transcriptRoot, id), readQuota(config),
      current.transport?.nativeControls && config.scope === 'global'
        ? nativeControls.contextUsage({ config, conversation, catalogue: current.catalogue.get(id) }, req.query.context === '1')
        : undefined,
    ]);
    if (!await installationEnabled(config)) {
      return HttpError(503, 'provider_unconfigured', '这台电脑还未启用 Antigravity 适配器。');
    }
    res.json({ provider, conversationId: id, ...usage, quota, ...(contextUsage ? { contextUsage } : {}) });
  });

  async function controlTargetById(rawId: unknown) {
    const config = await requireConfig();
    const { conversation, current } = await confirmedConversation(config, parseId(rawId));
    if (!current.transport || !await installationEnabled(config)) {
      return HttpError(503, 'provider_offline', 'Antigravity 交互暂时不可用。');
    }
    const native = config.scope === 'global' && config.installationId && current.transport.nativeControls;
    if (!controlMock && !native) return HttpError(404, 'not_found', '该宿主尚未提供对话交互接口。');
    return { config, conversation, catalogue: current.catalogue.get(conversation.id) };
  }

  function resolveControlBody(rawBody: unknown): unknown {
    const body = record(rawBody);
    if (!Object.hasOwn(body, 'imageIds') || body.imageIds === undefined) return rawBody;
    if (Object.hasOwn(body, 'images') && body.images !== undefined) {
      return HttpError(422, 'invalid_request', '不能同时提供图片内容与图片标识。');
    }
    if (body.action !== 'send_model') {
      return HttpError(422, 'invalid_request', '当前操作不支持图片附件。');
    }
    const images = imageStore.resolve(body.imageIds);
    const { imageIds: _ignored, ...rest } = body;
    return { ...rest, images };
  }

  async function handleControlSubmit(rawConversationId: unknown, rawBody: unknown) {
    const target = await controlTargetById(rawConversationId);
    const resolvedBody = resolveControlBody(rawBody);
    const receipt = controlMock
      ? controlMock.submit(target.conversation, resolvedBody)
      : await nativeControls.submit(target, resolvedBody);
    if (!controlMock && (receipt.status === 'pending' || receipt.status === 'accepted')) {
      pendingControlOps.set(receipt.opId, { conversationId: target.conversation.id, lastStatus: receipt.status });
      trim(pendingControlOps, 128);
    }
    return receipt;
  }

  async function handleControlOperation(rawConversationId: unknown, rawOpId: unknown) {
    const target = await controlTargetById(rawConversationId);
    return nativeControls.operation(target, parseId(rawOpId));
  }

  router.get('/conversations/:id/control', async (req, res) => {
    const target = await controlTargetById(req.params.id);
    const { conversation } = target;
    const view = controlMock ? controlMock.read(conversation) : await nativeControls.read(target);
    res.json({ provider, conversationId: conversation.id, ...view });
  });
  router.post('/conversations/:id/control', async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    res.status(202).json(await handleControlSubmit(req.params.id, req.body));
  });
  router.get('/conversations/:id/control/operations/:opId', async (req, res) => {
    res.json(await handleControlOperation(req.params.id, req.params.opId));
  });

  const queueKey = (request: HostRequest) => request.conversationId + '/' + request.revision;
  async function handleSend(rawConversationId: unknown, rawBody: unknown, stop = false) {
    if (stop && record(rawBody).how !== 'next_invocation') {
      return HttpError(501, 'unsupported', '请到 Antigravity 桌面端立即停止。');
    }
    const config = await requireConfig();
    const id = parseId(rawConversationId);
    const now = clock();
    const proposal = operationPayload(rawBody, id, now, imageStore, stop);
    if (pending.size >= 1024 || awaitingHistory.size >= 512) return HttpError(429, 'too_many_operations', '未确认操作较多，请等待已有操作完成。');
    const replyExisting = async (existing: HostRequest) => {
      if (!sameRequest(existing, proposal)) return HttpError(409, 'operation_conflict', '这项操作已用于不同的消息或会话。');
      await refresh(config);
      return currentOperation(config, existing);
    };
    const previous = await readRequest(config.directory, proposal.opId);
    if (previous) return replyExisting(previous);
    const { current, conversation } = await confirmedConversation(config, id);
    if (!current.transport) return HttpError(503, 'provider_offline', 'Antigravity 本机桥暂时无法连接。');
    if (proposal.mode === 'native') {
      if (proposal.revision !== nativeRevision(conversation, current.transport, current.catalogue.get(id))) {
        return stateChanged();
      }
    } else if (conversation.revision !== proposal.revision || (proposal.mode === 'idle' &&
      (conversation.status !== 'idle' || (conversation.backgroundRunning || conversation.backgroundState === 'stale') && !current.transport.backgroundSend))
      || (proposal.mode !== 'idle' && !conversation.canSteer &&
        !(proposal.mode === 'queue' && conversation.backgroundRunning && current.transport.queueActions))) return stateChanged();
    if (proposal.mode === 'queue' && !current.transport.queue || stop && !current.transport.stopNext) {
      return HttpError(501, 'unsupported', '请更新 Windows 上的 Antigravity 适配器。');
    }
    if (proposal.mode === 'idle' || proposal.mode === 'native' || proposal.mode === 'queue') {
      if (current.transport.kind !== 'native') {
        return HttpError(503, 'native_sender_unavailable', '未找到 Antigravity 原生发送程序，草稿已保留。');
      }
      if (proposal.images?.length && !(config.scope === 'global' && current.transport.nativeControls)) {
        return HttpError(501, 'unsupported', '当前 Antigravity 适配器版本暂不支持发送图片附件。');
      }
      if (proposal.text.trimStart().startsWith('-')) {
        return HttpError(422, 'text_starts_with_option', '当前尚未验证官方工具对开头连字符的兼容，请先加一句正文再发送；草稿已保留。');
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
      return pendingOperation(proposal);
    } finally {
      if (reservation && !pending.has(proposal.opId) && reservedQueues.get(reservation) === proposal.opId) reservedQueues.delete(reservation);
    }
  }
  const submit = (stop = false): express.RequestHandler => async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    res.status(202).json(await handleSend(req.params.id, req.body, stop));
  };
  router.post('/conversations/:id/send', submit());
  router.post('/conversations/:id/stop', submit(true));

  async function handleOperation(rawOpId: unknown) {
    const config = await requireConfig();
    const request = await readRequest(config.directory, parseId(rawOpId));
    if (!request) return HttpError(404, 'not_found', '找不到这项操作。');
    await refresh(config);
    return currentOperation(config, request);
  }

  /** Strictly read-only inspection of an existing operation receipt without touching disk or mutating state. */
  async function inspectOperation(rawOpId: unknown): Promise<Operation | null> {
    if (typeof rawOpId !== 'string' || !uuid.test(rawOpId)) return null;
    const id = rawOpId.toLowerCase();
    const config = await configured();
    if (!config) return null;
    const request = await readRequest(config.directory, id).catch(() => undefined);
    if (!request) return null;
    const operation = await readOperation(config.directory, request, clock());
    return confirmedByHistory.has(id) ? { ...operation, status: 'applied' } : operation;
  }

  router.get('/operations/:id', async (req, res) => {
    res.json(await handleOperation(req.params.id));
  });

  router.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    if (error instanceof RouteError || error instanceof AntigravityControlError || error instanceof AntigravityImageStoreError) {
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

  async function handleQueueUpdate(params: Record<string, unknown>) {
    const conversationId = parseId(params.conversationId);
    const opId = parseId(params.opId);
    const targetOpId = parseId(params.targetOpId);
    const { action } = params;
    if (opId === targetOpId || action !== 'cancel' && action !== 'send_now' ||
        Object.keys(params).some(key => !['conversationId', 'opId', 'targetOpId', 'action'].includes(key))) {
      return HttpError(400, 'invalid_request', '排队操作参数无效。');
    }
    const config = await requireConfig();
    const { current } = await confirmedConversation(config, conversationId);
    if (config.scope !== 'global' || !config.installationId || !current.transport?.nativeControls ||
        !current.transport.queueActions) return HttpError(503, 'unsupported', '请更新电脑端后再管理排队消息。');
    const read = async (area: 'requests' | 'receipts', key: string) => record(JSON.parse(await readLocal(
      path.join(config.directory, area, key + '.json'), config.directory, area === 'requests' ? 2 * 1024 * 1024 : 65536)));
    const target = await read('requests', targetOpId).catch(() => null);
    if (!target || target.opId !== targetOpId || target.conversationId !== conversationId || target.dispatchJournal !== 1 ||
        !['queue', 'idle', 'native', 'native_model_send'].includes(String(target.mode)) ||
        (config.enabledAt && (utc(target.createdAt) ?? '') < config.enabledAt)) return stateChanged();
    const now = clock();
    const identity = { opId, targetOpId, conversationId, action };
    const created = await createRequest(config.directory, {
      opId, targetOpId, conversationId, action, mode: 'native_queue_update', text: '', revision: opId,
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 15_000).toISOString(),
    });
    if (!created) {
      const existing = await read('requests', opId);
      if (existing.mode !== 'native_queue_update' || existing.opId !== opId || existing.action !== action ||
          existing.targetOpId !== targetOpId || existing.conversationId !== conversationId) {
        return HttpError(409, 'operation_conflict', '操作编号已被使用。');
      }
    }
    // Only poll the action receipt. A timeout must never resubmit the turn.
    for (let attempt = 0; attempt < 80; attempt++) {
      const result = await read('receipts', opId).catch(() => null);
      if (result?.opId === opId) {
        const status = result.status;
        if (status === 'applied') {
          const original = pending.get(targetOpId);
          if (original && reservedQueues.get(queueKey(original)) === targetOpId) reservedQueues.delete(queueKey(original));
          pending.delete(targetOpId);
          awaitingHistory.delete(targetOpId);
          remembered.delete(targetOpId);
          const messages = sentByConversation.get(conversationId);
          if (messages) sentByConversation.set(conversationId, messages.filter(row => row.opId !== targetOpId));
          if (action === 'send_now') {
            const request = await readRequest(config.directory, targetOpId);
            if (request) rememberSent(request, await readOperation(config.directory, request, clock()));
          }
        }
        return { ...identity, status: status === 'applied' || status === 'failed' || status === 'state_changed'
          ? status : 'unknown', ...(result.code === 'queue_removed_send_failed' ? { code: result.code } : {}) };
      }
      await delay(140);
    }
    return { ...identity, status: 'unknown' };
  }

  async function rpc(method: string, rawParams: unknown): Promise<unknown> {
    const params = record(rawParams);
    const isRead = method === 'provider/antigravity/operation/get' || method === 'provider/antigravity/control/operation/get';
    try {
      switch (method) {
        case 'provider/antigravity/send': {
          const { conversationId, ...body } = params;
          return await handleSend(conversationId, body, false);
        }
        case 'provider/antigravity/queue/update': return await handleQueueUpdate(params);
        case 'provider/antigravity/stopNext': {
          const { conversationId, ...body } = params;
          return await handleSend(conversationId, { ...body, how: 'next_invocation' }, true);
        }
        case 'provider/antigravity/create': {
          const { projectId, ...body } = params;
          return await handleCreate(projectId, body);
        }
        case 'provider/antigravity/control/submit': {
          const { conversationId, ...body } = params;
          return await handleControlSubmit(conversationId, body);
        }
        case 'provider/antigravity/operation/get':
          return await handleOperation(params.opId);
        case 'provider/antigravity/control/operation/get':
          return await handleControlOperation(params.conversationId, params.opId);
        default:
          throw new ProviderRpcError('antigravity', 404, 'unsupported', '不支持的 Antigravity 操作方法。', true);
      }
    } catch (error) {
      if (error instanceof ProviderRpcError) throw error;
      if (error instanceof RouteError || error instanceof AntigravityControlError || error instanceof AntigravityImageStoreError) {
        const definite = !(method === 'provider/antigravity/create' && error.status === 503 && error.code === 'provider_offline');
        throw new ProviderRpcError('antigravity', error.status, error.code, error.message, definite);
      }
      if (isRead) {
        throw new ProviderRpcError('antigravity', 503, 'provider_offline', 'Antigravity 数据暂时无法读取。', true);
      }
      throw new ProviderRpcError('antigravity', 503, 'OPERATION_UNKNOWN', '操作结果未确认。请先核对 Antigravity 原对话。', false);
    }
  }

  const PEEK_MAX_CONCURRENT = 2;
  const PEEK_MAX_THREADS_PER_BATCH = 3;
  const PEEK_TIMEOUT_MS = 2_000;
  const PEEK_BATCH_BUDGET_MS = 2_500;
  let peekInFlight = 0;
  let peekBatchStartedAt = 0;
  let peekBatchThreads = new Set<string>();

  async function peekBlockers(
    rawId: string,
    hint?: { scope?: string; state?: string },
    callerSignal?: AbortSignal,
  ): Promise<AntigravityBlockerSnapshot> {
    const waitingFromHint = hint?.state === 'waiting';
    const degraded = (blockers: AntigravitySafeBlocker[] = [], waiting = waitingFromHint): AntigravityBlockerSnapshot => ({
      blockers,
      detailUnavailable: true,
      ...(waiting ? { waitingDetailStatus: 'unavailable' as const } : {}),
    });
    if (typeof rawId !== 'string' || !uuid.test(rawId)) return degraded();
    if (callerSignal?.aborted || signal?.aborted) return degraded();
    const id = rawId.toLowerCase();
    const config = await configured();
    if (!config) return degraded();
    const current = await refresh(config).catch(() => undefined);
    const conversation = current?.conversations.get(id);
    if (!current || !conversation) return degraded();

    const completionBlockers = completionBlockersFor(conversation);
    const isWaiting = conversation.status === 'waiting' || waitingFromHint;
    const needsLiveProbe = conversation.status === 'running'
      || conversation.status === 'waiting'
      || conversation.status === 'unobserved'
      || waitingFromHint;
    if (!needsLiveProbe) {
      return { blockers: completionBlockers };
    }
    if (!current.transport) {
      return degraded(completionBlockers, isWaiting);
    }
    if (controlMock) {
      try {
        const snapshot = controlMock.read(conversation);
        const live = projectControlRequestsToSafeBlockers(snapshot.requests);
        if (live.length) {
          return { blockers: [...live, ...completionBlockers], waitingDetailStatus: 'verified' };
        }
        return isWaiting
          ? degraded(completionBlockers, true)
          : { blockers: completionBlockers };
      } catch {
        return degraded(completionBlockers, isWaiting);
      }
    }
    const native = config.scope === 'global' && Boolean(config.installationId) && current.transport.nativeControls === true;
    if (!native) {
      return degraded(completionBlockers, isWaiting);
    }

    const nowMono = performance.now();
    if (peekInFlight === 0 && (peekBatchStartedAt === 0 || nowMono - peekBatchStartedAt >= PEEK_BATCH_BUDGET_MS)) {
      peekBatchStartedAt = nowMono;
      peekBatchThreads = new Set();
    }
    if (peekInFlight >= PEEK_MAX_CONCURRENT) {
      return degraded(completionBlockers, isWaiting);
    }
    if (!peekBatchThreads.has(id) && peekBatchThreads.size >= PEEK_MAX_THREADS_PER_BATCH) {
      return degraded(completionBlockers, isWaiting);
    }
    const remainingBatchMs = Math.max(0, Math.ceil(PEEK_BATCH_BUDGET_MS - (nowMono - peekBatchStartedAt)));
    const timeoutMs = Math.min(PEEK_TIMEOUT_MS, remainingBatchMs);
    if (timeoutMs <= 0) {
      return degraded(completionBlockers, isWaiting);
    }

    const combinedSignal = callerSignal && signal
      ? AbortSignal.any([callerSignal, signal])
      : (callerSignal ?? signal);

    peekInFlight += 1;
    peekBatchThreads.add(id);
    try {
      const peeked = await nativeControls.peekState(
        { config, conversation, catalogue: current.catalogue.get(id) },
        timeoutMs,
        combinedSignal,
      );
      if (!peeked) return degraded(completionBlockers, isWaiting);
      const live = projectControlRequestsToSafeBlockers(peeked.requests);
      if (live.length) {
        return { blockers: [...live, ...completionBlockers], waitingDetailStatus: 'verified' };
      }
      if (peeked.waiting || isWaiting) {
        return degraded(completionBlockers, true);
      }
      return { blockers: completionBlockers };
    } catch {
      return degraded(completionBlockers, isWaiting);
    } finally {
      peekInFlight = Math.max(0, peekInFlight - 1);
    }
  }

  return Object.assign(router, {
    rpc,
    statusSnapshot,
    // Device management needs the heartbeat only. statusSnapshot() can trigger a
    // complete journal/catalogue refresh, history recovery and task enumeration.
    async connectionStatus(): Promise<AntigravityStatusSnapshot> {
      const config = await configured();
      if (!config) return { status: 'unconfigured', label: '未启用', capabilities: {} };
      const online = Boolean(await readHeartbeat(config.directory, clock()));
      return { status: online ? 'ready' : 'offline', label: online ? '已连接' : '桌面离线', capabilities: {} };
    },
    peekBlockers,
    reads: { list: listConversations, history: conversationHistory, blockers: peekBlockers, operation: inspectOperation },
  });
}
