import { antigravityCommands } from '../../agent-commands.js';
import { randomUUID } from 'node:crypto';
import { QueueStore, QueueError } from './queue.js';
import { isCollabMuted } from '../../collab-mute.js';
import express, { type Request } from 'express';
import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import type { ServerMessage } from '../../../shared/protocol.js';
import { AntigravityHistoryError, conversationTitleText, readAntigravityHistory,
  type AntigravityHistoryPage, type AntigravitySentMessage } from './history.js';
import { createRequest, defaultCreateModel, modelId, pendingOperation, readOperation, readRequest, sameRequest,
  type HostRequest, type Operation } from './operations.js';
import { defaultConfigPath, installationEnabled, loadConfig, maxPrompt, provider, readHeartbeat, readJournal, record, utc, uuid,
  type Conversation, type HostTransport, type ProviderConfig } from './state.js';
import { readAntigravityUsage } from './usage.js';
import { createAntigravityQuotaReader, type AntigravityQuota } from './quota.js';
import { createSideIndex, isHiddenSwarmAntigravityTitle } from './side-conversations.js';
import { globalConversations, readCatalogue, type CatalogueEntry } from './catalog.js';
import { readAntigravityConversationTitle } from './titles.js';
import { AntigravityControlError, type AntigravityControlMock } from './control.js';
import { modelCatalog, mergeModels } from '../../model-catalog.js';
import { createNativeControls, type PendingApproval } from './native-control.js';

type AntigravityEvent = Extract<ServerMessage, { type: 'event' }> & { provider: typeof provider };
const prefix = 'provider/antigravity/';
const pollMs = 150;
const idlePollMs = 750;
const approvalProbeMs = 3000;
const maxQueueRetries = 5;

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

function sameApprovalIds(a?: PendingApproval[], b?: PendingApproval[]) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  if (!a.length) return true;
  const ids = new Set(a.map(item => item.id));
  return b.every(item => ids.has(item.id));
}

function view(conversation: Conversation, host: HostView) {
  const { id, updatedAt, status, revision, canSteer } = conversation;
  const { transport } = host;
  const catalogue = host.catalogue.get(id);
  const approvals = status === 'running' ? host.pendingApprovals.get(id) : undefined;
  const queuedOperation = host.queues.get(id) ?? null;
  const runtime = conversation.lastHook ? {
    startedAt: status === 'running' ? conversation.runStartedAt ?? null : null,
    lastEvent: conversation.lastHook,
    ...(status === 'running' && conversation.lastHook.kind === 'stopped' && conversation.waitingKind
      ? { waitingKind: conversation.waitingKind } : {}),
  } : null;
  return { id, updatedAt, status: approvals ? 'waiting' as const : status === 'running' ? status : 'idle' as const, revision, canSteer,
    ...(status === 'running' ? { pendingApprovals: approvals ?? [] } : {}),
    runtime, queuedOperation, queuedMessages: host.store?.list(id) ?? [],
    canQueue: transport?.kind === 'native' && status === 'running',
    ...(transport?.stopNext ? { canStopNext: canSteer } : {}),
    ...(conversation.completion ? { completion: { revision: conversation.completion.revision,
      endedAt: conversation.completion.endedAt, outcome: conversation.completion.outcome } } : {}),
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
  onHidden?: (id: string) => void;
  onSeedActive?: (ids: string[]) => void;
  onSeedRunning?: (ids: string[]) => void;
  isHidden?: (id: string) => boolean;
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
  hiddenIds: Set<string>;
  pendingApprovals: Map<string, PendingApproval[]>;
  transport: HostTransport | undefined;
  catalogue: Map<string, CatalogueEntry>;
  store?: QueueStore;
  queues: Map<string, QueuedOperation>;
  indexing: boolean;
}

export function antigravityRouter({
  publish, onHidden, onSeedActive, onSeedRunning, isHidden, checkWriteOrigin, configPath = defaultConfigPath(),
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
  let host: HostView = { conversations: new Map(), hiddenIds: new Set(), transport: undefined, catalogue: new Map(), queues: new Map(),
    pendingApprovals: new Map(), indexing: false };
  let reading: Promise<HostView> | undefined;
  let probingApprovals = false;
  let nextApprovalProbe = 0;
  let approvalProbeCursor = 0;
  const queueRetryState = new Map<string, { revision: string; count: number; nextAt: number }>();
  const pendingControlDispatches = new Map<string, { opId: string; revision: string; expiresAt: number }>();
  const transcripts = new Map<string, { size: number; mtimeMs: number; pushedAt: number | undefined }>();
  let initialRead = false;
  let scope: string | undefined;
  const pending = new Map<string, HostRequest>();
  const reservedQueues = new Map<string, string>();
  const sentByConversation = new Map<string, AntigravitySentMessage[]>();
  const remembered = new Set<string>();
  const awaitingHistory = new Map<string, Operation>();
  const confirmedByHistory = new Set<string>();
  const recentlyCreated = new Map<string, { projectId: string; projectName: string; createdAt: string }>();
  const readSides = createSideIndex();
  // Reuse the list's side index across status changes. Never rescan history
  // on each step of a running conversation. A title immediately promotes it.
  let indexedSides: (Awaited<ReturnType<typeof readSides>> & { catalogue: HostView['catalogue'] }) | undefined;
  const classified = new Set<string>();
  function forgetNewlyHidden(hiddenIds: Set<string>) {
    for (const id of hiddenIds) {
      if (host.conversations.has(id) && !host.hiddenIds.has(id)) onHidden?.(id);
    }
  }
  async function indexSides(snapshot: HostView, root: string) {
    if (indexedSides?.catalogue === snapshot.catalogue) return indexedSides;
    const sides = await readSides(snapshot.catalogue, root);
    if (snapshot === host) forgetNewlyHidden(sides.hiddenIds);
    // Union side-discovered hidden IDs instead of overwriting Butler/swarm hidden IDs.
    if (snapshot.catalogue.size) {
      for (const id of sides.hiddenIds) snapshot.hiddenIds.add(id);
    }
    classified.clear();
    for (const [id, row] of snapshot.catalogue) {
      if (!row.title && (row.hasHistory || transcripts.get(id)?.size || sides.parentBySide.has(id))) classified.add(id);
    }
    indexedSides = { ...sides, catalogue: snapshot.catalogue };
    return sides;
  }
  async function grouped(snapshot: HostView, root: string) {
    const { sideByParent, parentBySide } = await indexSides(snapshot, root);
    function summaries(parentId: string) {
      return (sideByParent.get(parentId) ?? []).map(({ id, title }) => {
        const { updatedAt, status, hasHistory, pendingApprovals } = view(snapshot.conversations.get(id)!, snapshot);
        return { id, title, updatedAt, status, hasHistory: Boolean(hasHistory),
          ...(pendingApprovals?.length ? { pendingApprovals } : {}) };
      }).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return { parentBySide, summaries };
  }
  const firstUserLabels = new Map<string, string>();

  const emit = (method: string, params: object) => publish({
    type: 'event', method: prefix + method, provider, params: { ...params, provider },
  });

  // Queue updates can carry the same completion as a poll. Classify both before publishing either.
  async function emitConversation(config: ProviderConfig, snapshot: HostView, latest: ReturnType<typeof view>, historyChanged: boolean) {
    const { id } = latest;
    if (snapshot.hiddenIds.has(id)) return;
    const entry = snapshot.catalogue.get(id);
    if (entry?.title) classified.delete(id);
    if (entry && !entry.title && indexedSides?.catalogue !== snapshot.catalogue && !indexedSides?.parentBySide.has(id)) {
      // The hook and first transcript can arrive ahead of the catalogue's hasHistory flag.
      const before = host.conversations.get(id);
      const started = latest.status !== 'idle' && before?.status !== 'running';
      const completed = latest.completion && latest.completion.revision !== before?.completion?.revision;
      const newHistory = !classified.has(id) && (entry.hasHistory || transcripts.get(id)?.size);
      if (started || completed || newHistory || latest.status === 'waiting' && !classified.has(id)) {
        await indexSides(snapshot, config.transcriptRoot);
        if (snapshot.hiddenIds.has(id)) return;
      }
    }
    const side = entry && !entry.title ? indexedSides?.parentBySide.get(id) : undefined;
    const label = (key: string) => {
      const configured = config.titles[key];
      return (typeof configured === 'string' && configured.trim()) || snapshot.catalogue.get(key)?.title;
    };
    const ownTitle = label(id);
    let title = ownTitle;
    let muted = false;
    let parentTitle: string | undefined;
    if (side) {
      const { parentId } = side;
      parentTitle = label(parentId) || firstUserLabels.get(parentId);
      if (!parentTitle) {
        parentTitle = await readAntigravityConversationTitle(config.transcriptRoot, parentId).catch(() => undefined);
        if (parentTitle) firstUserLabels.set(parentId, parentTitle);
      }
      const sideTitle = side.title.trim() || parentTitle || '侧边对话';
      // Match anchored collaboration names before adding the user-facing prefix.
      muted = isCollabMuted({ provider, id, title: sideTitle }) || isCollabMuted({ provider, id: parentId, title: parentTitle })
        || isCollabMuted({ provider, title: ownTitle });
      title = sideTitle.startsWith('侧边') ? sideTitle : `侧边 · ${sideTitle}`;
    } else muted = isCollabMuted({ provider, id, title });
    emit('conversation/changed', { ...latest, conversationId: id, historyChanged, title,
      ...(side && { isSide: true, parentId: side.parentId, ...(parentTitle ? { parentTitle } : {}) }),
      ...(muted && { suppressNotification: true }) });
  }

  function rememberCreated(request: HostRequest, operation: Operation, transport?: HostTransport) {
    if (request.mode !== 'create' || operation.status !== 'applied' || !operation.conversationId) return;
    const project = transport?.createProjects.get(request.conversationId);
    recentlyCreated.set(operation.conversationId, {
      projectId: request.conversationId,
      projectName: project?.name ?? 'Antigravity',
      createdAt: operation.dispatchedAt ?? request.createdAt,
    });
  }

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
    if (sent.length > 50) sent.splice(0, sent.length - 50);
    sentByConversation.set(conversationId, sent);
    if (sentByConversation.size > 200) sentByConversation.delete(sentByConversation.keys().next().value!);
    if (remembered.size > 1000) remembered.delete(remembered.values().next().value!);
    if (confirmedByHistory.size > 1000) confirmedByHistory.delete(confirmedByHistory.values().next().value!);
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
    rememberCreated(request, operation, host.transport);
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

  async function recoverOperations(config: ProviderConfig, conversations: Map<string, Conversation>) {
    const files = await readdir(path.join(config.directory, 'requests')).catch(() => []);
    const wall = clock();
    const catalogues: Array<{ id: string; at: string }> = [];
    for (const filename of files) {
      const id = filename.endsWith('.json') ? filename.slice(0, -5) : '';
      if (!uuid.test(id)) continue;
      const request = await readRequest(config.directory, id, at => {
        if (!config.enabledAt || at >= config.enabledAt) catalogues.push({ id, at });
      }).catch(() => undefined);
      if (!request || (config.enabledAt && request.createdAt < config.enabledAt)) continue;
      const operation = await readOperation(config.directory, request, wall);
      if (operation.status === 'pending') {
        pending.set(id, request);
        if (request.mode === 'queue') reservedQueues.set(queueKey(request), request.opId);
      } else {
        rememberCreated(request, operation);
        rememberSent(request, operation);
        // A receipt can precede the next hook, including across a gateway restart.
        const chat = conversations.get(request.conversationId);
        if ((operation.status === 'accepted' || operation.status === 'applied') &&
          (request.mode === 'idle' && chat?.revision === request.revision ||
            request.mode === 'native' && chat?.status === 'unobserved')) {
          dispatched.set(request.conversationId, request.revision);
        }
      }
    }
    await nativeControls.recoverModels(config, catalogues.sort((a, b) => b.at.localeCompare(a.at)).map(c => c.id));
  }

  function pendingQueues(conversations: Map<string, Conversation>): Map<string, QueuedOperation> {
    // Multigravity's ID-based queue reconciliation is the UI reference.
    // https://github.com/GHSaiMo/antigravity-mobile/blob/d1ad6864032bb8735b391ed31d508eb0ed3816b9/README.md#L294
    // Keep the reservation until dispatch, even if the owning run just completed.
    const queues = new Map<string, QueuedOperation>();
    for (const request of pending.values()) {
      if (request.mode !== 'queue' || reservedQueues.get(queueKey(request)) !== request.opId) continue;
      const conversation = conversations.get(request.conversationId);
      const revision = request.revision;
      if (!revision || ![conversation?.runRevision, conversation?.rootRunRevision,
        conversation?.completion?.revision, conversation?.completion?.rootRevision].includes(revision)) continue;
      queues.set(request.conversationId, {
        opId: request.opId, revision, createdAt: request.createdAt, expiresAt: request.expiresAt, status: 'pending',
      });
    }
    return queues;
  }

  let store: QueueStore;
  const dispatched = new Map<string, string>();

  async function syncApprovals(config: ProviderConfig, snapshot: HostView, id: string, nextApprovals?: PendingApproval[]) {
    // A refresh can commit while the Sidecar is reading. Apply the result to the latest
    // snapshot only if the enrollment and run which initiated the read are still current.
    if (reading) await reading;
    const conversation = host.conversations.get(id);
    if (snapshot.store !== store || !host.transport?.nativeControls || host.hiddenIds.has(id) || conversation?.status !== 'running' ||
      snapshot.conversations.get(id)?.runRevision !== conversation.runRevision) return;
    const previous = host.pendingApprovals.get(id);
    if (nextApprovals) host.pendingApprovals.set(id, nextApprovals);
    else host.pendingApprovals.delete(id);
    if (!sameApprovalIds(previous, nextApprovals)) {
      await emitConversation(config, host, view(conversation, host), false);
    }
  }

  async function watchApprovals(config: ProviderConfig, snapshot: HostView, running: Conversation[]) {
    if (!polling || controlMock || signal?.aborted || probingApprovals || clock() < nextApprovalProbe ||
        config.scope !== 'global' || !config.installationId || !snapshot.transport?.nativeControls) return;
    probingApprovals = true;
    nextApprovalProbe = clock() + approvalProbeMs;
    try {
      const sorted = running.sort(sortOrder);
      const batchSize = Math.min(6, sorted.length);
      const start = sorted.length > batchSize ? approvalProbeCursor % sorted.length : 0;
      const batch = Array.from({ length: batchSize }, (_, i) => sorted[(start + i) % sorted.length]!);
      if (sorted.length > batchSize) approvalProbeCursor = (start + batchSize) % sorted.length;
      for (const { id } of batch) {
        if (signal?.aborted || snapshot.store !== store || !host.transport?.nativeControls) break;
        const conversation = host.conversations.get(id);
        if (conversation?.status !== 'running' || host.hiddenIds.has(id)) continue;
        const current = host;
        const state = await nativeControls.probePending({ config, conversation });
        if (state && !signal?.aborted) {
          await syncApprovals(config, current, id, state.waiting ? state.pendingApprovals : undefined);
        }
      }
    } finally { probingApprovals = false; }
  }

  async function dispatch(config: ProviderConfig, snapshot: HostView) {
    for (const id of store.ids()) {
      const head = store.list(id)[0]!;
      const conversation = snapshot.conversations.get(id);
      if (head.status === 'dispatching' && head.opId) {
        const request = pending.get(head.opId) ?? await readRequest(config.directory, head.opId);
        if (!request) {
          queueRetryState.delete(head.id);
          store.markFailed(id, head.id, '发送未确认，请检查原对话后重试或删除。');
        } else {
          const op = await currentOperation(config, request);
          if (op.status === 'accepted' || op.status === 'applied') {
            dispatched.set(id, request.revision);
            queueRetryState.delete(head.id);
            store.complete(id, head.id);
          } else if (op.status === 'state_changed') {
            const prev = queueRetryState.get(head.id);
            const sameRev = prev?.revision === request.revision;
            const count = sameRev ? prev.count + 1 : 1;
            if (count > maxQueueRetries) {
              queueRetryState.delete(head.id);
              store.markFailed(id, head.id, '原对话状态连续变化，排队消息重试已停止，请核对后重试或删除。');
            } else {
              queueRetryState.set(head.id, {
                revision: request.revision,
                count,
                nextAt: clock() + Math.min(16_000, 1000 * (2 ** (count - 1))),
              });
              store.requeue(id, head.id);
            }
          } else if ((op.status === 'failed' || op.status === 'unknown') && clock() >= Date.parse(request.expiresAt)) {
            queueRetryState.delete(head.id);
            store.markFailed(id, head.id, '发送未确认，请检查原对话后重试或删除。');
          } else continue;
        }
      } else {
        if (!conversation || head.status !== 'queued' || snapshot.transport?.kind !== 'native') continue;
        const revision = conversation.status === 'idle' ? conversation.revision
          : nativeRevision(conversation, snapshot.transport, snapshot.catalogue.get(id));
        if (!revision || dispatched.get(id) === revision || !await installationEnabled(config)) continue;
        // Back off only when retrying the SAME revision; a fresh revision dispatches immediately.
        const retryInfo = queueRetryState.get(head.id);
        if (retryInfo && retryInfo.revision === revision && clock() < retryInfo.nextAt) continue;
        const now = clock();
        const request: HostRequest = { conversationId: id, opId: randomUUID(), revision, text: head.text,
          mode: conversation.status === 'idle' ? 'idle' : 'native',
          createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 45_000).toISOString() };
        // Persist the reservation before making the request visible to the sidecar.
        store.markDispatching(id, head.id, request.opId);
        try {
          if (!await createRequest(config.directory, request)) throw new Error('Duplicate operation');
          pending.set(request.opId, request);
        } catch {
          store.requeue(id, head.id);
          continue;
        }
      }
      if (conversation) await emitConversation(config, snapshot, view(conversation, snapshot), false);
    }
  }

  function refresh(config: ProviderConfig) {
    return reading ??= (async () => {
      const nextScope = [config.directory, config.transcriptRoot, config.scope, config.installationId ?? config.project?.id, config.enabledAt].join('\0');
      if (scope !== nextScope) {
        store = new QueueStore(config.directory, clock);
        nextApprovalProbe = 0;
        approvalProbeCursor = 0;
        dispatched.clear();
        queueRetryState.clear();
        pendingControlDispatches.clear();
        scope = nextScope;
        classified.clear();
        indexedSides = undefined;
        transcripts.clear();
        initialRead = false;
        for (const items of [pending, reservedQueues, sentByConversation, remembered, awaitingHistory, confirmedByHistory, recentlyCreated, firstUserLabels]) items.clear();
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
      if (!initialRead) await recoverOperations(config, conversations);
      for (const request of pending.values()) {
        const operation = await readOperation(config.directory, request, now);
        if (operation.status === 'pending') continue;
        pending.delete(request.opId);
        if ((request.mode === 'idle' || request.mode === 'native') &&
            (operation.status === 'failed' || operation.status === 'state_changed' || operation.status === 'unknown') &&
            dispatched.get(request.conversationId) === request.revision) {
          dispatched.delete(request.conversationId);
        }
        if (request.mode === 'queue' && reservedQueues.get(queueKey(request)) === request.opId) {
          reservedQueues.delete(queueKey(request));
        }
        rememberCreated(request, operation, transport);
        rememberSent(request, operation);
        emit('operation/changed', operation);
        if (request.mode === 'create' && operation.status === 'applied') emit('catalogue/changed', { indexing: false });
      }
      // Bridge the millisecond gap between a confirmed create receipt and the next
      // catalog.json snapshot so the newly created conversation never 404s on open.
      if (config.scope === 'global') {
        for (const [createdId, meta] of recentlyCreated) {
          if (scanned.items.has(createdId) || now - Date.parse(meta.createdAt) > 10 * 60_000) {
            recentlyCreated.delete(createdId);
            continue;
          }
          const project = transport?.createProjects.get(meta.projectId) ?? { id: meta.projectId, name: meta.projectName };
          scanned.items.set(createdId, { id: createdId, project, updatedAt: meta.createdAt, hasHistory: false });
          if (!conversations.has(createdId)) {
            const native = observed.get(createdId);
            conversations.set(createdId, native ?? {
              id: createdId, status: 'running', revision: null, canSteer: false,
              updatedAt: meta.createdAt, lastEvent: createdId,
            });
          }
        }
      }
      const hiddenIds = new Set<string>();
      const grown = new Set<string>();
      const running: Conversation[] = [];
      for (const id of transcripts.keys()) {
        if (conversations.get(id)?.status !== 'running') transcripts.delete(id);
      }
      for (const [id, conversation] of conversations) {
        const entry = scanned.items.get(id);
        const configured = config.titles[id];
        const title = config.scope === 'global' ? entry?.title : typeof configured === 'string' ? configured.trim() : undefined;
        if (isHidden?.(id) || isHiddenSwarmAntigravityTitle(title)) { hiddenIds.add(id); continue; }
        if (conversation.status !== 'running') {
          if (title) continue;
          // The hook and the dispatch can both precede hasHistory. Reuse idle
          // classifications until the catalogue or the observed run changes.
          const before = host.conversations.get(id);
          const prior = host.catalogue.get(id);
          if (initialRead && before?.status === conversation.status && before.lastEvent === conversation.lastEvent &&
              before.updatedAt === conversation.updatedAt && prior?.updatedAt === entry?.updatedAt &&
              prior?.title === entry?.title && prior?.hasHistory === entry?.hasHistory) {
            if (host.hiddenIds.has(id)) hiddenIds.add(id);
            continue;
          }
        }
        const logs = path.join(config.transcriptRoot, id, '.system_generated', 'logs');
        const transcript = () => stat(path.join(logs, 'transcript.jsonl')).catch(() => undefined);
        const header = title ? undefined : await transcript();
        if (header?.isFile() && await readSides.hiddenSwarm(config.transcriptRoot, id, header)) {
          hiddenIds.add(id);
          continue;
        }
        if (conversation.status !== 'running') continue;
        running.push(conversation);
        const previous = transcripts.get(id);
        const info = await stat(path.join(logs, 'transcript_full.jsonl'))
          .catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? (title ? transcript() : header) : undefined);
        if (info?.isFile()) {
          const { size, mtimeMs } = info;
          if (previous && (size > previous.size || mtimeMs > previous.mtimeMs)) {
            // Keep the last published baseline so the final write is delivered even if growth stops.
            if (previous.pushedAt !== undefined && now - previous.pushedAt < 750) continue;
            // An empty transcript may already have been indexed before the first user input.
            if (!previous.size && size) classified.delete(id);
            grown.add(id);
          }
          transcripts.set(id, { size, mtimeMs, pushedAt: grown.has(id) ? now : previous?.pushedAt });
        } else if (!previous) transcripts.set(id, { size: 0, mtimeMs: 0, pushedAt: undefined });
      }
      const pendingApprovals = new Map<string, PendingApproval[]>();
      for (const [id, approvals] of host.pendingApprovals) {
        if (hiddenIds.has(id)) continue;
        const current = conversations.get(id);
        if (host.store !== store || !current) {
          emit('conversation/changed', { conversationId: id, status: 'idle', suppressNotification: true, pendingApprovals: [] });
        } else if (transport?.nativeControls && current.status === 'running' &&
            current.runRevision === host.conversations.get(id)?.runRevision) pendingApprovals.set(id, approvals);
      }
      const next = { store, conversations, hiddenIds, transport, pendingApprovals, catalogue: scanned.items, queues: pendingQueues(conversations),
        indexing: config.scope === 'global' && scanned.indexing };
      // Release stale send_model locks autonomously without waiting for mobile GET polling.
      for (const [convId, entry] of pendingControlDispatches) {
        const conv = conversations.get(convId);
        if (!conv || now >= entry.expiresAt) {
          pendingControlDispatches.delete(convId);
          if (dispatched.get(convId) === entry.revision) dispatched.delete(convId);
          continue;
        }
        if (controlMock) continue;
        const receipt = await nativeControls.operation({ config, conversation: conv }, entry.opId).catch(() => undefined);
        if (!receipt) continue;
        if (receipt.status === 'failed' || receipt.status === 'state_changed') {
          pendingControlDispatches.delete(convId);
          if (dispatched.get(convId) === entry.revision) dispatched.delete(convId);
        } else if (receipt.status === 'applied') {
          pendingControlDispatches.delete(convId);
        }
      }
      await dispatch(config, next);
      if (awaitingHistory.size) {
        for (const id of grown) {
          const sent = sentByConversation.get(id);
          if (!sent || !Array.from(awaitingHistory.values()).some(op => op.conversationId === id)) continue;
          void readAntigravityHistory(config.transcriptRoot, id, { limit: 40, sent })
            .then(page => reconcileHistory(page, id)).catch(() => undefined);
        }
      }
      if (initialRead) {
        for (const [id, conversation] of conversations) {
          if (next.hiddenIds.has(id)) continue;
          const before = host.conversations.get(id);
          const hasHistoryChanged = grown.has(id) || !before || before.lastEvent !== conversation.lastEvent || before.updatedAt !== conversation.updatedAt;
          const latest = view(conversation, next);
          const previous = before && view(before, host);
          if (previous && !hasHistoryChanged && previous.hasHistory === latest.hasHistory &&
            previous.status === latest.status && previous.revision === latest.revision &&
            sameApprovalIds(previous.pendingApprovals, latest.pendingApprovals) &&
            previous.canSteer === latest.canSteer && previous.canQueue === latest.canQueue &&
            previous.canStopNext === latest.canStopNext && previous.nativeRevision === latest.nativeRevision &&
            previous.runtime?.waitingKind === latest.runtime?.waitingKind &&
            previous.completion?.revision === latest.completion?.revision &&
            previous.queuedOperation?.opId === latest.queuedOperation?.opId) continue;
          await emitConversation(config, next, latest, hasHistoryChanged);
        }
        if (config.scope === 'global' && (host.indexing !== next.indexing ||
          [...host.catalogue].some(([id, item]) => !next.catalogue.has(id) || item.title !== next.catalogue.get(id)?.title ||
            host.hiddenIds.has(id) !== next.hiddenIds.has(id)))) {
          emit('catalogue/changed', { indexing: next.indexing });
        }
      }
      if (!initialRead && running.length) {
        onSeedRunning?.(running.map(row => row.id));
        const activeIds = running
          .filter(row => {
            const title = config.scope === 'global' ? scanned.items.get(row.id)?.title
              : typeof config.titles[row.id] === 'string' ? (config.titles[row.id] as string).trim() : undefined;
            return !isCollabMuted({ provider, id: row.id, title });
          })
          .map(row => row.id);
        if (activeIds.length) onSeedActive?.(activeIds);
      }
      forgetNewlyHidden(next.hiddenIds);
      initialRead = true;
      host = next;
      if (running.length) void watchApprovals(config, next, running).catch(() => {});
      return next;
    })().finally(() => { reading = undefined; });
  }

  if (configPath && polling && !signal?.aborted) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const nextPollDelay = () => {
      if (pending.size || pendingControlDispatches.size || awaitingHistory.size || store?.ids().length) return pollMs;
      for (const row of host.conversations.values()) {
        if (row.status === 'running' && !host.hiddenIds.has(row.id)) return pollMs;
      }
      return idlePollMs;
    };
    const loop = async () => {
      try {
        const config = await configured();
        if (config) await refresh(config);
      } catch { /* retry next tick */ }
      if (!signal?.aborted) {
        timer = setTimeout(() => { void loop(); }, nextPollDelay());
        timer.unref();
      }
    };
    timer = setTimeout(() => { void loop(); }, pollMs);
    timer.unref();
    signal?.addEventListener('abort', () => { if (timer !== undefined) clearTimeout(timer); }, { once: true });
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
    const configuredModels = modelCatalog().antigravity;
    const target = snapshot?.catalogue.keys().next().value;
    const live = native && config
      ? await nativeControls.statusModels(config, transport?.createProjects.size ? target : undefined) : null;
    const models = mergeModels(configuredModels, live, modelId);
    const runningCount = snapshot ? [...snapshot.conversations.values()]
      .filter(row => row.status === 'running' && !snapshot.hiddenIds.has(row.id)).length : 0;
    res.json({ provider, commands: await antigravityCommands(), runningCount,
      ...(config?.scope === 'global' ? { models } : {}), status: online ? 'ready' : config ? 'offline' : 'unconfigured',
      capabilities: { list: Boolean(config), history: Boolean(config), send: transport?.kind === 'native', steer: online, stop: controls,
        createConversation: config?.scope === 'global' && Boolean(transport?.createProjects.size), setModel: controls, approve: controls,
        ...(controls ? { conversationControl: true } : {}),
        ...(transport?.kind === 'native' ? { queue: true } : {}), ...(transport?.stopNext ? { stopNext: true } : {}),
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
    const { parentBySide, summaries } = await grouped(snapshot, config.transcriptRoot);
    const visible = [...conversations.values()].filter(row => !snapshot.hiddenIds.has(row.id));
    const active = new Set<string>();
    for (const row of visible) {
      // Both running and approval-waiting views have a running journal entry.
      if (row.status === 'running') active.add(parentBySide.get(row.id)?.parentId ?? row.id);
    }
    const ordered = visible.filter(row => !parentBySide.has(row.id)).sort(sortOrder)
      .filter(entry => !anchor || (!active.has(entry.id) && sortOrder(entry, anchor) > 0));
    const page = ordered.slice(0, limit);
    const last = page.at(-1);
    if (!anchor) page.push(...ordered.slice(limit).filter(row => active.has(row.id)));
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
      const sideConversations = summaries(conversation.id);
      data.push({ ...view(conversation, snapshot),
        ...(sideConversations.length ? { sideConversations } : {}),
        title: projected ?? firstUserTitle ?? 'Antigravity 会话',
        project: metadata ? project : { id: project.id, name: project.name } });
    }
    const nextCursor = ordered.slice(limit).some(row => !active.has(row.id)) && last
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
    const { parentBySide, summaries } = await grouped(current, config.transcriptRoot);
    const parentId = parentBySide.get(id)?.parentId;
    const sideConversations = summaries(parentId ?? id);
    const parentTitle = parentId && (conversationTitleText(current.catalogue.get(parentId)?.title ?? '')
      || config.titles[parentId] || firstUserLabels.get(parentId)
      || await readAntigravityConversationTitle(config.transcriptRoot, parentId).catch(() => undefined)
      || 'Antigravity 会话');
    res.json({ provider, conversationId: id, ...view(conversation, current),
      ...(sideConversations.length ? { sideContext: { isSide: Boolean(parentId), sideConversations,
        ...(parentId ? { parentId, parentTitle } : {}) } } : {}),
      items: page.items, nextCursor: page.nextCursor });
  });

  router.get('/conversations/:id/usage', async (req, res) => {
    const config = await requireConfig();
    const id = parseId(req.params.id);
    const { conversation } = await confirmedConversation(config, id);
    const [usage, quota] = await Promise.all([readAntigravityUsage(config.transcriptRoot, id, {
      bridgeDir: config.directory, completionEndedAt: conversation.completion?.endedAt,
    }), readQuota(config)]);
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
    return { config, conversation, current };
  }

  router.get('/conversations/:id/control', async (req, res) => {
    const target = await controlTarget(req);
    const { conversation } = target;
    const snapshot = controlMock ? controlMock.read(conversation) : await nativeControls.read(target, state =>
      syncApprovals(target.config, target.current, conversation.id, state.waiting ? state.pendingApprovals : undefined));
    res.json({ provider, conversationId: conversation.id, ...snapshot });
  });
  router.post('/conversations/:id/control', async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    const target = await controlTarget(req);
    const { id, revision } = target.conversation;
    const receipt = controlMock ? controlMock.submit(target.conversation, req.body)
      : await nativeControls.submit(target, req.body);
    // A replay of an earlier operation must not reserve a newer idle revision.
    if (receipt.action === 'send_model' && req.body.revision === (revision ?? id) &&
        (receipt.status === 'pending' || receipt.status === 'accepted' || receipt.status === 'applied')) {
      const rev = revision ?? id;
      dispatched.set(id, rev);
      if (receipt.status !== 'applied') {
        pendingControlDispatches.set(id, { opId: receipt.opId, revision: rev, expiresAt: clock() + 60_000 });
      }
    }
    res.status(202).json(receipt);
  });
  router.get('/conversations/:id/control/operations/:opId', async (req, res) => {
    const target = await controlTarget(req);
    const receipt = await nativeControls.operation(target, parseId(req.params.opId));
    const { id, revision } = target.conversation;
    if (receipt.action === 'send_model' && (receipt.status === 'failed' || receipt.status === 'state_changed') &&
        dispatched.get(id) === (revision ?? id)) {
      dispatched.delete(id);
      pendingControlDispatches.delete(id);
    } else if (receipt.action === 'send_model' && receipt.status === 'applied') {
      pendingControlDispatches.delete(id);
    }
    res.json(receipt);
  });

  const mutateQueue = (action: 'add' | 'edit' | 'delete' | 'reorder'): express.RequestHandler => async (req, res) => {
    checkWriteOrigin?.(req.get('origin'));
    const config = await requireConfig();
    const id = parseId(req.params.id);
    const cached = host.conversations.get(id);
    const { current, conversation } = host.store && cached && (action !== 'add' || host.transport?.kind === 'native')
      ? { current: host, conversation: cached } : await confirmedConversation(config, id);
    const queue = current.store!;
    const body = record(req.body);
    let item;
    if (action === 'add') {
      if (current.transport?.kind !== 'native') return HttpError(503, 'provider_offline', '原生发送暂不可用。');
      item = queue.enqueue(id, body.text, body.clientId);
    } else if (action === 'edit') item = queue.update(id, parseId(req.params.itemId), body.text);
    else if (action === 'delete') queue.remove(id, parseId(req.params.itemId));
    else queue.reorder(id, body.ids);
    await emitConversation(config, current, view(conversation, current), false);
    res.status(action === 'add' ? 201 : 200).json({ provider, conversationId: id, item, items: queue.list(id) });
  };
  router.post('/conversations/:id/queue', mutateQueue('add'));
  router.patch('/conversations/:id/queue/:itemId', mutateQueue('edit'));
  router.delete('/conversations/:id/queue/:itemId', mutateQueue('delete'));
  router.post('/conversations/:id/queue/reorder', mutateQueue('reorder'));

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
      // The host may still report idle until the started hook arrives.
      if (proposal.mode === 'idle' || proposal.mode === 'native') dispatched.set(id, proposal.revision);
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
    if (error instanceof QueueError) {
      res.status(422).json({ error: { code: 'invalid_queue', message: error.message } });
    } else if (error instanceof RouteError || error instanceof AntigravityControlError) {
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

