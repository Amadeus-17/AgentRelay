import { decodeChatFrame } from './chat-frame';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ClientMessage, ClientRpcMethod, GatewayCapabilities, ServerMessage } from '../../gateway/src/shared/protocol';
import { readProviderRpcErrorData, type ProviderRpcName } from '../../gateway/src/shared/provider-rpc';
import { gateway } from './gateway';
import type { ProviderId } from './conversation-ref';
import { CodexSync } from './codex-sync';
import { projectThreads } from './codex-threads';

type Reply = Extract<ServerMessage, { type: 'rpc.result' | 'rpc.error' }>;
export class ChatActionError extends Error {
  constructor(message: string, readonly uncertain = false, readonly notSent = false) { super(message); }
}

export class ProviderRpcClientError extends Error {
  readonly code: string;
  readonly data: { definite: boolean; httpStatus?: number };
  constructor(message: string, code: string, definite: boolean, httpStatus?: number) {
    super(message);
    this.name = 'ProviderRpcClientError';
    this.code = code;
    this.data = { definite, ...(httpStatus !== undefined ? { httpStatus } : {}) };
  }
}

const uncertainResult = '操作结果未确认。已保留草稿，请先核对原会话再手动处理。';

export function shouldAutoWatchChannel(online: boolean, listenerReady: boolean, suspendAutoWatch: boolean): boolean {
  return online && listenerReady && !suspendAutoWatch;
}

export function shouldResetChannelForVersion(previous: number | undefined, next: number | undefined): boolean {
  return previous !== undefined && next !== undefined && previous !== next;
}

export interface CodexChannelDeps {
  isOnline: () => boolean;
  getSelectedId: () => string | null;
  sendChatFrame: (input: { frame: string }) => Promise<void>;
  onBridgeStatusChange?: () => void;
}

export function createCodexChannel({ isOnline, getSelectedId, sendChatFrame, onBridgeStatusChange }: CodexChannelDeps) {
  const events = { codex: new Set<(message: ServerMessage) => void>(), antigravity: new Set<(message: ServerMessage) => void>(), claude: new Set<(message: ServerMessage) => void>() };
  const pending = new Map<string, { finish: (reply: Reply | ChatActionError) => void; write: boolean }>();
  const approvals = new Map<string, (error?: ChatActionError) => void>();
  const sync = new CodexSync();
  // The native turn receipt includes an ID, but not its requested effort.
  // Keep only confirmed overrides, so picking a future level cannot retarget a running turn.
  const startedTurns = new Map<string, { id: string; effort: string }>();
  type PendingRequest = Extract<ServerMessage, { type: 'server.request' }>;
  let pendingRequests: Map<string, Omit<PendingRequest, 'type'>> | undefined;
  let approvalProblem: string | undefined;
  let bridgeStatus: Extract<ServerMessage, { type: 'bridge.status' }>['status'] | undefined;
  let capabilities: GatewayCapabilities = {};
  let resumeAck: { snapshot: boolean; finish: (error?: Error) => void } | undefined;

  async function send(message: ClientMessage, bypassOnlineCheck = false): Promise<void> {
    if (!bypassOnlineCheck && !isOnline()) throw new ChatActionError('网关连接中断，本次操作没有发出。', false, true);
    if (message.type === 'server.request.respond' && approvalProblem) throw new ChatActionError(approvalProblem, false, true);
    await sendChatFrame({ frame: JSON.stringify(message) }).catch((failure: { message?: string; code?: string }) => {
      throw new ChatActionError(
        failure?.message || '网关连接不可用，本次操作没有发出。',
        false,
        failure?.code === 'NOT_SENT' || failure?.code === 'INVALID_FRAME',
      );
    });
  }

  function watchSelected() {
    if (!isOnline()) return;
    const request = sync.begin(getSelectedId());
    if (request) void send(request).catch(() => sync.notSent(request));
  }

  function rejectPending() {
    for (const { finish, write } of pending.values()) {
      finish(new ChatActionError(write ? uncertainResult : '桌面连接中断，请重试。', write));
    }
    for (const finish of approvals.values()) finish(new ChatActionError(uncertainResult, true));
  }

  function disconnected() {
    sync.disconnected();
    pendingRequests = undefined;
    resumeAck?.finish(new Error('对话同步已中断。'));
    rejectPending();
  }

  return {
    send,
    resetSync: () => sync.reset(),
    watchSelected,
    resumeForeground(timeoutMs = 5000, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return Promise.reject(new Error('本次前台同步已结束。'));
      // The native watcher temporarily owned the subscription. Resume from the last
      // cursor the WebView received. A retained socket can still acknowledge an
      // existing write; only a real disconnect should reject those receipts.
      sync.disconnected();
      pendingRequests = undefined;
      resumeAck?.finish(new Error('对话订阅正在重新核对。'));
      const request = sync.begin(getSelectedId())!;
      return new Promise((resolve, reject) => {
        const finish = (error?: Error) => {
          if (resumeAck?.finish !== finish) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          resumeAck = undefined;
          if (error) { sync.notSent(request); reject(error); } else resolve();
        };
        const timer = setTimeout(() => finish(new Error('恢复对话订阅超时。')), timeoutMs);
        const abort = () => finish(new Error('本次前台同步已结束。'));
        resumeAck = { snapshot: false, finish };
        signal?.addEventListener('abort', abort, { once: true });
        // Native resumeConnection() already verified the live socket; React's async onlineRef
        // may still reflect an earlier background offline transition until commit completes.
        void send(request, true).catch(finish);
      });
    },
    turnEffort(threadId: string, turnId: string) {
      const turn = startedTurns.get(threadId);
      return turn?.id === turnId ? turn.effort : undefined;
    },
    bridgeStatus: () => bridgeStatus,
    supportsProviderRpc: () => capabilities.providerRpc === true,
    supportsAntigravityImageUpload: () => capabilities.antigravityImageUpload === true,
    isLive: (threadId: string) => sync.isLive(threadId),
    approvalProblem: () => approvalProblem,
    pendingRequest(id: string | number) { return !approvalProblem && pendingRequests ? pendingRequests.get(String(id)) ?? null : undefined; },
    accept(raw: string) {
      const message = decodeChatFrame(raw);
      if (!message) return;
      if (message.type === 'hello') {
        capabilities = message.capabilities ? { ...message.capabilities } : {};
      }
      if (message.type === 'sync.ready' && message.capabilities) {
        capabilities = { ...message.capabilities };
      }
      if (message.type === 'bridge.status' && bridgeStatus !== message.status) {
        bridgeStatus = message.status;
        onBridgeStatusChange?.();
      }
      if (message.type === 'error' && message.error.code === 'APPROVAL_SNAPSHOT_TOO_LARGE') {
        approvalProblem = message.error.message || '待审批内容超过手机安全上限，手机审批已暂停，请在电脑端核对处理。';
        pendingRequests = undefined;
        // A response already in flight may have reached Desktop. Do not label it unsent.
        for (const finish of approvals.values()) finish(new ChatActionError(approvalProblem, true));
        if (resumeAck) resumeAck.snapshot = true;
      }
      if (message.type === 'server.request.snapshot') {
        pendingRequests = new Map(message.requests.map(request => [String(request.requestId), request]));
        approvalProblem = undefined;
        if (resumeAck) resumeAck.snapshot = true;
      }
      if (!approvalProblem && message.type === 'server.request') pendingRequests?.set(String(message.requestId), message);
      if (message.type === 'server.request.resolved') pendingRequests?.delete(String(message.requestId));
      if (message.type === 'rpc.result' || message.type === 'rpc.error') pending.get(message.id)?.finish(message);
      if (message.type === 'server.request.resolved') approvals.get(String(message.requestId))?.();
      if (message.type === 'server.request.failed') {
        approvals.get(String(message.requestId))?.(new ChatActionError(message.error.message, true));
      }
      const watchNext = sync.received(message);
      const providerFrame = message as ServerMessage & { provider?: unknown };
      const provider = providerFrame.provider ?? 'codex';
      if (provider === 'codex' || provider === 'antigravity' || provider === 'claude') {
        for (const listener of events[provider]) listener(message);
      }
      if (watchNext) {
        if (resumeAck && sync.isLive(getSelectedId()) && resumeAck.snapshot) resumeAck.finish();
        if (resumeAck) resumeAck.snapshot = false;
        watchSelected();
      }
    },
    subscribe(listener: (message: ServerMessage) => void, provider: ProviderId = 'codex') {
      const listeners = events[provider];
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    disconnected,
    rejectPending,
    isResumingForeground: () => Boolean(resumeAck),
    rpc<T>(method: ClientRpcMethod, params: Record<string, unknown>, write = false, actionId?: string): Promise<T> {
      const id = crypto.randomUUID();
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (reply: Reply | ChatActionError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          pending.delete(id);
          if (reply instanceof ChatActionError) reject(reply);
          else if (reply.type === 'rpc.error') {
            const detail = reply.error.message || '桌面端拒绝了这次操作。';
            reject(new ChatActionError(detail, write && /未确认|可能已|timeout|timed out|disconnected|socket/i.test(detail)));
          }
          else {
            if (method === 'turn/start' && typeof params.threadId === 'string' && typeof params.effort === 'string') {
              const turnId = (reply.result as { turn?: { id?: string } } | undefined)?.turn?.id;
              if (turnId) {
                startedTurns.delete(params.threadId);
                startedTurns.set(params.threadId, { id: turnId, effort: params.effort });
                if (startedTurns.size > 64) startedTurns.delete(startedTurns.keys().next().value!);
              }
            }
            resolve(reply.result as T);
          }
        };
        const timeout = setTimeout(() => finish(new ChatActionError(
          write ? uncertainResult : '桌面同步响应超时，请重试。', write,
        )), 18000);
        pending.set(id, { finish, write });
        void send({ type: 'rpc', id, method, params, ...(write ? { actionId: actionId ?? id } : {}) }).catch(finish);
      });
    },
    providerRpc<T>(provider: ProviderRpcName, method: ClientRpcMethod, params: Record<string, unknown>, write = false): Promise<T> {
      const id = crypto.randomUUID();
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (reply: Reply | ChatActionError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          pending.delete(id);
          if (reply instanceof ChatActionError) {
            if (reply.notSent) {
              reject(new ProviderRpcClientError(reply.message, 'NOT_SENT', true));
            } else if (write) {
              reject(new ProviderRpcClientError(reply.message || uncertainResult, 'OPERATION_UNKNOWN', false));
            } else {
              reject(new ProviderRpcClientError(reply.message || '连接暂不可用，请重试。', 'OFFLINE', true));
            }
            return;
          }
          if (reply.type === 'rpc.error') {
            const structured = readProviderRpcErrorData(reply.error.data);
            if (structured) {
              reject(new ProviderRpcClientError(reply.error.message, structured.code, structured.definite, structured.httpStatus));
              return;
            }
            if (reply.error.code === -32003) {
              reject(new ProviderRpcClientError(reply.error.message || '请求参数无效。', 'INVALID_REQUEST', true, 403));
              return;
            }
            if (reply.error.code === -32601) {
              reject(new ProviderRpcClientError(reply.error.message || '当前网关版本不支持此操作。', 'GATEWAY_UNSUPPORTED', true, 404));
              return;
            }
            const fallbackMsg = reply.error.message || (provider === 'claude' ? 'Claude 操作未能完成。' : 'Antigravity 操作未能完成。');
            reject(new ProviderRpcClientError(fallbackMsg, write ? 'OPERATION_UNKNOWN' : 'READ_FAILED', !write));
            return;
          }
          resolve(reply.result as T);
        };
        const timeout = setTimeout(() => finish(new ChatActionError(
          write ? uncertainResult : '连接响应超时，请重试。', write,
        )), 18000);
        pending.set(id, { finish, write });
        void send({ type: 'rpc', id, method, params }).catch(finish);
      });
    },
    respond(requestId: string | number, result: unknown): Promise<void> {
      if (approvalProblem) return Promise.reject(new ChatActionError(approvalProblem, false, true));
      const key = String(requestId);
      if (approvals.has(key)) return Promise.reject(new ChatActionError('这项请求正在确认。'));
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error?: ChatActionError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          approvals.delete(key);
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(() => finish(new ChatActionError(uncertainResult, true)), 18000);
        approvals.set(key, finish);
        void send({ type: 'server.request.respond', requestId, result }).catch(finish);
      });
    },
  };
}

export function useCodexChannel(
  online: boolean,
  selectedId: string | null,
  origin?: string,
  suspendAutoWatch = false,
  connectionVersion?: number,
) {
  const [sequence, setSequence] = useState(0);
  const [, renderBridgeStatus] = useState(0);
  const selected = useRef(selectedId);
  selected.current = selectedId;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const lastConnectionVersion = useRef<number | undefined>(connectionVersion);

  const channel = useMemo(() => createCodexChannel({
    isOnline: () => onlineRef.current,
    getSelectedId: () => selected.current,
    sendChatFrame: input => gateway.sendChatFrame(input),
    onBridgeStatusChange: () => renderBridgeStatus(value => value + 1),
  }), [origin]);

  useEffect(() => {
    let mounted = true;
    const reset = () => { channel.disconnected(); channel.resetSync(); };
    window.addEventListener('agentrelay-resync-required', reset);
    const listener = gateway.addListener('chatFrame', ({ frame }) => channel.accept(frame));
    void listener.then(() => { if (mounted) setSequence(value => value + 1); }).catch(() => {});
    return () => {
      mounted = false;
      lastConnectionVersion.current = undefined;
      window.removeEventListener('agentrelay-resync-required', reset);
      void listener.then(handle => handle.remove()).catch(() => {});
      channel.disconnected();
    };
  }, [channel]);

  useEffect(() => {
    if (!online) {
      lastConnectionVersion.current = connectionVersion;
      channel.disconnected();
      return;
    }
    if (shouldResetChannelForVersion(lastConnectionVersion.current, connectionVersion)) {
      if (suspendAutoWatch && channel.isResumingForeground()) {
        // resumeForeground() already reset sync + pendingRequests for the new socket before React
        // committed the bumped connectionVersion; only reject stale pending RPCs/approvals.
        channel.rejectPending();
      } else {
        channel.disconnected();
      }
    }
    lastConnectionVersion.current = connectionVersion;
    if (shouldAutoWatchChannel(online, Boolean(sequence), suspendAutoWatch)) channel.watchSelected();
  }, [channel, online, selectedId, sequence, suspendAutoWatch, connectionVersion]);

  return channel;
}

export type CodexChannel = ReturnType<typeof useCodexChannel>;
export async function createCodexThread(channel: CodexChannel, cwd?: string) {
  const result = await channel.rpc<{ thread?: unknown }>('thread/start', cwd ? { cwd } : {}, true);
  const [thread] = projectThreads([result?.thread]);
  if (!thread || !/^[A-Za-z0-9_-]{1,180}$/.test(thread.id)) {
    throw new ChatActionError('桌面端可能已创建对话，请先核对。', true);
  }
  return thread;
}

