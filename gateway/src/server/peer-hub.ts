import { WebSocket } from 'ws';
import type { ClientMessage, ClientRpcMethod, GatewayCapabilities, ServerMessage } from '../shared/protocol.js';
import { nativeRpcFailure, NativeRpcError } from '../shared/native-error.js';
import { ProviderRpcError } from '../shared/provider-rpc.js';
import { isSideConversationThread, isTaskThread } from '../shared/thread-source.js';
import type { TurnTiming } from '../shared/turn-timing.js';
import type { CodexBridge } from './codex-bridge.js';
import type { RemotePeer } from './http-connections.js';
import type { EventJournal } from './event-journal.js';
import type { QuestionTracker } from './question-tracker.js';
import type { MetadataReader } from './bootstrap.js';
import type { WorkspaceSnapshots } from './workspace-snapshots.js';
import type { ThreadHistoryCache } from './thread-history-cache.js';
import type { EphemeralChats } from './ephemeral-chats.js';
import type { PushNotifications } from './push-notifications.js';
import type { QueueDispatcher } from './queue-dispatcher.js';
import type { SessionConnections } from './session-connections.js';
import { isAllowedRpcMethod, isProviderRpcMethod } from '../shared/rpc-methods.js';
import type { ActionLedger } from './action-ledger.js';
import { needsActionIdentity } from '../shared/action-policy.js';
import { rpcAllowedForScope, type SessionScope } from './access-policy.js';
import { mobileRpcDirectories, validateMobileRpc } from './mobile-rpc-policy.js';
import { MAX_PEER_BUFFER, MAX_SERVER_FRAME } from './realtime-limits.js';
import { logPhoneLink } from './logging.js';

// Android gives a foreground resubscription five seconds, including the trip
// through the relay and WebView. A larger gap uses its normal history refresh.
const MOBILE_REPLAY_BYTES = 48 * 1024;
const MOBILE_REPLAY_FRAMES = 128;

function validMessage(value: unknown): value is ClientMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  const id = (entry: unknown) => typeof entry === 'string' && entry.length > 0 && entry.length <= 1024;
  const watches = () => (message.threadId === null || id(message.threadId)) &&
    (message.additionalThreadIds === undefined || Array.isArray(message.additionalThreadIds) &&
      message.additionalThreadIds.length <= 100 && message.additionalThreadIds.every(id)) &&
    (message.background === undefined || typeof message.background === 'boolean');
  switch (message.type) {
    case 'ping': return true;
    case 'thread.watch': return watches();
    case 'sync.resume': return watches() && (message.epoch === null || id(message.epoch)) &&
      Number.isSafeInteger(message.after) && (message.after as number) >= 0;
    case 'rpc': return id(message.id) && (message.actionId === undefined ||
      typeof message.actionId === 'string' && /^[a-f0-9-]{36}$/i.test(message.actionId)) &&
      typeof message.method === 'string' && isAllowedRpcMethod(message.method) &&
      (message.params === undefined || message.params !== null && typeof message.params === 'object' && !Array.isArray(message.params));
    case 'server.request.respond': return id(message.requestId) || typeof message.requestId === 'number' &&
      Number.isSafeInteger(message.requestId);
    default: return false;
  }
}

export interface PeerConnectionSummary {
  total: number;
  mobile: number;
  web: number;
  foreground: number;
  providerRpc: boolean;
}

export interface PeerClientIdentity {
  sid?: string;
  appKey?: string;
}

interface PeerServices {
  codexBridge: Pick<CodexBridge, 'getBinary' | 'getStatus' | 'ensureStarted' | 'getPendingServerRequests' | 'respondToServerRequest'>;
  eventJournal: EventJournal;
  questionTracker: QuestionTracker;
  metadataReader: MetadataReader;
  workspaceSnapshots: Pick<WorkspaceSnapshots, 'action'>;
  historyCache?: Pick<ThreadHistoryCache, 'action'>;
  ephemeralChats: EphemeralChats<RemotePeer>;
  pushNotifications: Pick<PushNotifications, 'watch'>;
  queueDispatcher: Pick<QueueDispatcher, 'track'>;
  sessionConnections: SessionConnections;
  actionLedger?: ActionLedger;
  authorizeMobileDirectory?: (directory: string) => Promise<unknown>;
  providerRpc?: (method: ClientRpcMethod, params: unknown) => Promise<unknown>;
  capabilities?: GatewayCapabilities;
  onMobileSyncReady?: (socket: RemotePeer, appKey: string) => void;
}

export function createPeerHub({ codexBridge, eventJournal, questionTracker, metadataReader,
  workspaceSnapshots, historyCache, ephemeralChats, pushNotifications, queueDispatcher, sessionConnections, actionLedger,
  authorizeMobileDirectory, providerRpc, capabilities, onMobileSyncReady }: PeerServices) {
  const advertisedCapabilities: GatewayCapabilities | undefined = capabilities
    ?? (providerRpc ? { providerRpc: true, antigravityImageUpload: true } : undefined);
  const clients = new Set<RemotePeer>();
  const synchronizedClients = new Set<RemotePeer>();
  const backgroundClients = new WeakSet<RemotePeer>();
  const watchedThreads = new Map<RemotePeer, Set<string>>();
  const scopes = new WeakMap<RemotePeer, SessionScope>();
  const identities = new WeakMap<RemotePeer, PeerClientIdentity>();
  const messageBudgets = new WeakMap<RemotePeer, { started: number; count: number }>();
  const approvalUnavailable = new WeakSet<RemotePeer>();

  function connectClient(
    socket: RemotePeer,
    authorized?: () => boolean,
    scope: SessionScope = 'web',
    identity?: PeerClientIdentity,
  ): void {
    scopes.set(socket, scope);
    if (identity) {
      identities.set(socket, {
        ...(identity.sid ? { sid: identity.sid } : {}),
        ...(identity.appKey ? { appKey: identity.appKey } : {}),
      });
    } else {
      identities.delete(socket);
    }
    if (authorized) sessionConnections.add(socket, authorized);
    clients.add(socket);
    watchedThreads.set(socket, new Set());
    send(socket, {
      type: 'hello',
      connectedAt: new Date().toISOString(),
      codexAvailable: true,
      binary: codexBridge.getBinary(),
      ...(advertisedCapabilities ? { capabilities: advertisedCapabilities } : {}),
    });
    send(socket, {
      type: 'bridge.status',
      status: codexBridge.getStatus()
    });
    send(socket, { type: 'questions.snapshot', counts: questionTracker.snapshot() });
    send(socket, {
      type: 'server.request.snapshot',
      requests: codexBridge.getPendingServerRequests()
    });

  }

  function disconnectClient(socket: RemotePeer): void {
    sessionConnections.delete(socket);
    clients.delete(socket);
    synchronizedClients.delete(socket);
    backgroundClients.delete(socket);
    watchedThreads.delete(socket);
    identities.delete(socket);
    ephemeralChats.disconnect(socket);
  }

  async function handleClientMessage(socket: RemotePeer, raw: unknown): Promise<void> {
    const now = Date.now();
    const budget = messageBudgets.get(socket);
    if (!budget || now - budget.started >= 1000) messageBudgets.set(socket, { started: now, count: 1 });
    else if (++budget.count > 60) { try { socket.close(1013, 'Too many requests'); } catch {} return; }
    if (!sessionConnections.allowed(socket)) return;
    let message: ClientMessage;
    try {
      const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!validMessage(value)) throw new Error('Invalid message structure.');
      message = value;
    } catch {
      send(socket, { type: 'error', error: { message: 'Invalid client message.' } });
      return;
    }
    try { await dispatchClientMessage(socket, message); }
    catch { send(socket, { type: 'error', error: { message: 'Message handling failed.' } }); }
  }

  async function dispatchClientMessage(socket: RemotePeer, message: ClientMessage): Promise<void> {
    if (message.type === 'ping') {
      send(socket, { type: 'pong', at: new Date().toISOString() });
      return;
    }
    if (message.type === 'thread.watch') {
      const ids = [message.threadId, ...(message.additionalThreadIds ?? [])].filter((id): id is string => typeof id === 'string');
      watchedThreads.set(socket, new Set(ids));
      if (message.background === true) backgroundClients.add(socket);
      else backgroundClients.delete(socket);
      ephemeralChats.claim(message.additionalThreadIds ?? [], socket);
      synchronizedClients.add(socket);
      return;
    }
    if (message.type === 'sync.resume') {
      const ids = new Set([message.threadId, ...(message.additionalThreadIds ?? [])]
        .filter((id): id is string => typeof id === 'string'));
      watchedThreads.set(socket, ids);
      const background = message.background === true;
      if (background) backgroundClients.add(socket);
      else backgroundClients.delete(socket);
      ephemeralChats.claim(message.additionalThreadIds ?? [], socket);
      const replay = eventJournal.resume(message.epoch, message.after, ids, background);
      const mobile = scopes.get(socket) === 'mobile';
      const overBudget = mobile && !background && (replay.entries.length > MOBILE_REPLAY_FRAMES ||
        replay.entries.reduce((bytes, entry) => bytes + entry.bytes, 0) > MOBILE_REPLAY_BYTES);
      if (!overBudget) {
        for (const entry of replay.entries) {
          if (!sessionConnections.allowed(socket, false) || !safeSend(socket, entry.payload)) return;
        }
      }
      // A backgrounded WebView may have missed the recovery event or lost its cursor.
      // Send current truth after replay, without advancing the journal.
      if (mobile && !background) send(socket, { type: 'bridge.status', status: codexBridge.getStatus() });
      send(socket, { type: 'questions.snapshot', counts: questionTracker.snapshot() });
      send(socket, { type: 'server.request.snapshot', requests: codexBridge.getPendingServerRequests() });
      send(socket, {
        type: 'sync.ready',
        epoch: replay.epoch,
        sequence: replay.sequence,
        resumed: replay.resumed && !overBudget,
        ...(advertisedCapabilities ? { capabilities: advertisedCapabilities } : {}),
      });
      synchronizedClients.add(socket);
      if (mobile && onMobileSyncReady) {
        const appKey = identities.get(socket)?.appKey;
        if (typeof appKey === 'string' && /^[a-f0-9]{64}$/.test(appKey)) {
          try { onMobileSyncReady(socket, appKey); } catch { /* Never break sync handshake. */ }
        }
      }
      if (mobile) logPhoneLink(overBudget ? 'history-refresh' : 'sync', replay.entries.length);
      // Do not block the phone's sync handshake or resubmit user actions.
      if (mobile && !background && codexBridge.getStatus() === 'offline') {
        void codexBridge.ensureStarted().catch(() => { /* Offline retry is owned by CodexBridge. */ });
      }
      return;
    }

    if (message.type === 'rpc') {
      try {
        if (!rpcAllowedForScope(scopes.get(socket) ?? 'mobile', message.method)) {
          throw new NativeRpcError({ code: -32003, message: '手机会话无权调用主机管理或任意文件接口。' });
        }
        if ((scopes.get(socket) ?? 'mobile') === 'mobile') {
          const verification = validateMobileRpc(message.method, message.params, metadataReader);
          if (verification) {
            await verification;
            if (!clients.has(socket) || !sessionConnections.allowed(socket)) return;
          }
          for (const directory of mobileRpcDirectories(message.method, message.params)) {
            if (!authorizeMobileDirectory) throw new NativeRpcError({ code: -32003, message: '未配置手机项目目录授权，操作未发出。' });
            await authorizeMobileDirectory(directory);
          }
        }
        if (isProviderRpcMethod(message.method)) {
          if (!providerRpc) {
            throw new NativeRpcError({ code: -32601, message: '当前网关未启用统一代理 RPC。' });
          }
          const result = await providerRpc(message.method, message.params ?? {});
          send(socket, { type: 'rpc.result', id: message.id, result });
          return;
        }
        if (actionLedger && needsActionIdentity(message.method) && !message.actionId) {
          throw new NativeRpcError({ code: -32001, message: '当前页面缺少安全操作标识，请保存草稿后更新网页版本再操作。' });
        }
        if (needsActionIdentity(message.method) && codexBridge.getStatus() !== 'ready') {
          throw new NativeRpcError({ code: -32001, message: 'Desktop 尚未连接，此操作没有发送。请先恢复主机连接再试。' });
        }
        const params = message.params as { ephemeral?: boolean; threadId?: string;
          clientUserMessageId?: string; input?: unknown[]; expectedTurnId?: string } | undefined;
        const dispatch = async () => {
          const result = await metadataReader.read(message.method, message.params ?? {});
          if (scopes.get(socket) === 'mobile' && message.method === 'getAuthStatus') {
            const auth = result as { authMethod?: unknown } | null;
            return { authMethod: typeof auth?.authMethod === 'string' ? auth.authMethod : null };
          }
          if ((message.method === 'turn/start' || message.method === 'turn/steer') &&
              params?.threadId && params.clientUserMessageId && params.input) {
            const turnId = message.method === 'turn/start' ? (result as { turn: { id: string } }).turn.id : params.expectedTurnId!;
            ephemeralChats.recordInput(params.threadId, turnId, params.clientUserMessageId, params.input);
          }
          return result;
        };
        const result = message.actionId && actionLedger
          ? await actionLedger.execute(message.actionId, message.method, message.params ?? {}, dispatch)
          : await dispatch();
        workspaceSnapshots.action(message.method, message.params as Record<string, unknown> ?? {});
        historyCache?.action(message.method, message.params as Record<string, unknown> ?? {});
        if (message.method === 'project/create') metadataReader.clear('project/list');
        if (/^thread\/(?:start|fork|resume|read)$/.test(message.method)) {
          const thread = (result as { thread?: {
            id: string; source?: unknown; ephemeral?: boolean;
            turns?: Array<{ id: string; status?: TurnTiming['status']; items?: Array<Record<string, unknown>> }>;
          } }).thread;
          const startsRemoteEphemeral = /^(?:thread\/start|thread\/fork)$/.test(message.method) &&
            params?.ephemeral === true;
          const alreadyTracked = thread?.id ? ephemeralChats.snapshot(thread.id) !== null : false;
          if (thread?.ephemeral && !isSideConversationThread(thread) &&
              (startsRemoteEphemeral || alreadyTracked)) {
            if (startsRemoteEphemeral) ephemeralChats.add(thread.id, socket);
            ephemeralChats.recordThread(thread.id, thread.turns ?? []);
            if (startsRemoteEphemeral && socket.readyState !== WebSocket.OPEN) ephemeralChats.disconnect(socket);
          }
          if (thread && isTaskThread(thread)) pushNotifications.watch(thread.id);
        }
        if (message.method === 'thread/unsubscribe' && params?.threadId) ephemeralChats.remove(params.threadId);
        if (message.method === 'thread/queue/add' && params?.threadId) void queueDispatcher.track(params.threadId);
        send(socket, { type: 'rpc.result', id: message.id, result });
      } catch (error) {
        send(socket, {
          type: 'rpc.error',
          id: message.id,
          error: error instanceof ProviderRpcError ? error.toWire() : nativeRpcFailure(error)
        });
      }
      return;
    }

    if (message.type === 'server.request.respond') {
      try {
        if (approvalUnavailable.has(socket)) throw new Error('审批详情超过传输上限，本次答复未发送；请在电脑端处理。');
        await codexBridge.respondToServerRequest(message.requestId, message.result, message.error);
        broadcast({ type: 'server.request.resolved', requestId: message.requestId });
      } catch (error) {
        send(socket, {
          type: 'server.request.failed',
          requestId: message.requestId,
          error: { message: error instanceof Error ? error.message : String(error) }
        });
      }
    }
  }

  function broadcast(message: ServerMessage): void {
    const entry = eventJournal.append(message);
    const threadId = entry.threadId;
    const recipients = [...clients].filter((client) =>
      client.readyState === WebSocket.OPEN && synchronizedClients.has(client) &&
        (!threadId || watchedThreads.get(client)?.has(threadId)) &&
        !(backgroundClients.has(client) && entry.backgroundSuppressed)
    );
    if (recipients.length === 0) return;
    for (const client of recipients) {
      if (!sessionConnections.allowed(client, false)) continue;
      safeSend(client, entry.payload, message);
    }
  }

  function safeSend(socket: RemotePeer, raw: string, message?: ServerMessage): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false;
    const bytes = Buffer.byteLength(raw);
    if (bytes > MAX_SERVER_FRAME) {
      oversized(socket, message ?? JSON.parse(raw) as ServerMessage);
      return false;
    }
    if (socket.bufferedAmount + bytes > MAX_PEER_BUFFER) {
      try { socket.close(1013, 'Connection congested; resume.'); } catch { /* Already closed. */ }
      return false;
    }
    try { socket.send(raw); return true; }
    catch {
      disconnectClient(socket);
      try { socket.close(1011, 'Message delivery failed'); } catch { /* Already closed. */ }
      return false;
    }
  }

  function oversized(socket: RemotePeer, message: ServerMessage): void {
    if (message.type === 'rpc.result' || message.type === 'rpc.error') {
      send(socket, { type: 'rpc.error', id: message.id, error: { code: -32004,
        message: '结果超过传输上限。写操作可能已执行，请在电脑核对；不要自动重发。' } });
      return;
    }
    if (message.type === 'server.request.snapshot' || message.type === 'server.request') {
      approvalUnavailable.add(socket);
      send(socket, { type: 'error', error: { code: 'APPROVAL_SNAPSHOT_TOO_LARGE',
        message: '待审批内容超过手机安全上限，手机审批已暂停，请在电脑端核对处理。' } });
      return;
    }
    send(socket, { type: 'error', error: { code: 'FRAME_TOO_LARGE', message: '实时内容超过传输上限，正在重新读取历史；过大的详情请在电脑查看。' } });
    send(socket, {
      type: 'sync.ready',
      epoch: eventJournal.epoch,
      sequence: eventJournal.sequence,
      resumed: false,
      ...(advertisedCapabilities ? { capabilities: advertisedCapabilities } : {}),
    });
  }

  function send(socket: RemotePeer, message: ServerMessage): void {
    if (!sessionConnections.allowed(socket, false)) return;
    if (safeSend(socket, JSON.stringify(message), message) && message.type === 'server.request.snapshot') approvalUnavailable.delete(socket);
  }

  function hasForegroundClients(): boolean {
    return [...clients].some(client => client.readyState === WebSocket.OPEN && !backgroundClients.has(client));
  }

  function getConnectionSummary(): PeerConnectionSummary {
    let total = 0;
    let mobile = 0;
    let web = 0;
    let foreground = 0;
    for (const c of clients) {
      if (c.readyState !== WebSocket.OPEN) continue;
      total += 1;
      const scope = scopes.get(c) ?? 'mobile';
      if (scope === 'mobile') mobile += 1;
      else if (scope === 'web') web += 1;
      if (!backgroundClients.has(c)) foreground += 1;
    }
    return {
      total,
      mobile,
      web,
      foreground,
      providerRpc: Boolean(advertisedCapabilities?.providerRpc),
    };
  }

  function sendToAppKey(
    appKey: string,
    message: unknown,
    opts?: { foregroundOnly?: boolean },
  ): number {
    if (typeof appKey !== 'string' || !/^[a-f0-9]{64}$/.test(appKey)) return 0;
    let raw: string;
    try { raw = JSON.stringify(message); }
    catch { return 0; }
    if (Buffer.byteLength(raw) > MAX_SERVER_FRAME) return 0;
    let delivered = 0;
    for (const client of [...clients]) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (scopes.get(client) !== 'mobile') continue;
      if (identities.get(client)?.appKey !== appKey) continue;
      if (opts?.foregroundOnly && backgroundClients.has(client)) continue;
      if (!sessionConnections.allowed(client, false)) continue;
      if (safeSend(client, raw)) delivered += 1;
    }
    return delivered;
  }

  function sendToPeer(socket: RemotePeer, message: unknown): boolean {
    if (!clients.has(socket) || socket.readyState !== WebSocket.OPEN) return false;
    if (scopes.get(socket) !== 'mobile') return false;
    if (!sessionConnections.allowed(socket, false)) return false;
    let raw: string;
    try { raw = JSON.stringify(message); }
    catch { return false; }
    if (Buffer.byteLength(raw) > MAX_SERVER_FRAME) return false;
    return safeSend(socket, raw);
  }

  return {
    clients,
    hasForegroundClients,
    getConnectionSummary,
    connectClient,
    disconnectClient,
    handleClientMessage,
    broadcast,
    sendToAppKey,
    sendToPeer,
  };
}
