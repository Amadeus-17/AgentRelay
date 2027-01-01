import { permissionProfileUpdate } from '../../gateway/src/shared/permissions';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ClientMessage, ClientRpcMethod, ServerMessage } from '../../gateway/src/shared/protocol';
import { gateway } from './gateway';
import type { ProviderId } from './conversation-ref';
import { CodexSync } from './codex-sync';
import { projectThreads } from './codex-threads';

type Reply = Extract<ServerMessage, { type: 'rpc.result' | 'rpc.error' }>;
export class ChatActionError extends Error {
  constructor(message: string, readonly uncertain = false, readonly code?: number) { super(message); }
}

const uncertainResult = '操作结果未确认。已保留草稿，请先核对原会话再手动处理。';

export function useCodexChannel(online: boolean, selectedId: string | null, origin?: string) {
  const [sequence, setSequence] = useState(0);
  const selected = useRef(selectedId);
  selected.current = selectedId;
  const onlineRef = useRef(online);
  onlineRef.current = online;

  const channel = useMemo(() => {
    const events = { chatgpt: new Set<(message: ServerMessage) => void>(), claude: new Set<(message: ServerMessage) => void>(), codex: new Set<(message: ServerMessage) => void>(), antigravity: new Set<(message: ServerMessage) => void>() };
    const pending = new Map<string, { finish: (reply: Reply | ChatActionError) => void; write: boolean }>();
    const approvals = new Map<string, (error?: ChatActionError) => void>();
    const sync = new CodexSync();
    let disposed = false;

    async function send(message: ClientMessage): Promise<void> {
      if (disposed || !onlineRef.current) throw new ChatActionError('网关连接中断，本次操作没有发出。');
      await gateway.sendChatFrame({ gateway: origin, frame: JSON.stringify(message) }).catch((failure: { message?: string }) => {
        throw new ChatActionError(failure?.message || '网关连接不可用，本次操作没有发出。');
      });
    }

    function watchSelected() {
      if (!onlineRef.current) return;
      const request = sync.begin(selected.current);
      if (request) void send(request).catch(() => sync.notSent(request));
    }

    return {
      send,
      mounted(value: boolean) { disposed = !value; },
      watchSelected,
      isLive: (threadId: string) => sync.isLive(threadId),
      accept(raw: string) {
        let message: ServerMessage;
        try { message = JSON.parse(raw); } catch { return; }
        if (!message || typeof message.type !== 'string') return;
        if (message.type === 'rpc.result' || message.type === 'rpc.error') pending.get(message.id)?.finish(message);
        if (message.type === 'server.request.resolved') approvals.get(String(message.requestId))?.();
        if (message.type === 'server.request.failed') {
          approvals.get(String(message.requestId))?.(new ChatActionError(message.error.message, true));
        }
        const watchNext = sync.received(message);
        const providerFrame = message as ServerMessage & { provider?: unknown };
        const provider = providerFrame.provider ?? 'codex';
        if (provider === 'codex' || provider === 'antigravity' || provider === 'claude' || provider === 'chatgpt') {
          for (const listener of events[provider]) listener(message);
        }
        if (watchNext) watchSelected();
      },
      subscribe(listener: (message: ServerMessage) => void, provider: ProviderId = 'codex') {
        const listeners = events[provider];
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      disconnected() {
        sync.disconnected();
        for (const { finish, write } of pending.values()) {
          finish(new ChatActionError(write ? uncertainResult : '桌面连接中断，请重试。', write));
        }
        for (const finish of approvals.values()) finish(new ChatActionError(uncertainResult, true));
      },
      rpc<T>(method: ClientRpcMethod, params: Record<string, unknown>, write = false): Promise<T> {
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
              reject(new ChatActionError(detail, write && /未确认|可能已|timeout|timed out|disconnected|socket/i.test(detail), reply.error.code));
            }
            else resolve(reply.result as T);
          };
          const timeout = setTimeout(() => finish(new ChatActionError(
            write ? uncertainResult : '桌面同步响应超时，请重试。', write,
          )), 18000);
          pending.set(id, { finish, write });
          void send({ type: 'rpc', id, method, params, ...(write ? { actionId: id } : {}) }).catch(finish);
        });
      },
      respond(requestId: string | number, result: unknown): Promise<void> {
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
  }, [origin]);

  useEffect(() => {
    let mounted = true;
    channel.mounted(true);
    const listener = gateway.addListener('chatFrame', ({ frame }) => { if (mounted) channel.accept(frame); });
    void listener.then(() => { if (mounted) setSequence(value => value + 1); }).catch(() => {});
    return () => {
      mounted = false;
      channel.mounted(false);
      void listener.then(handle => handle.remove()).catch(() => {});
      channel.disconnected();
    };
  }, [channel]);

  useEffect(() => {
    if (!online) {
      channel.disconnected();
      return;
    }
    if (sequence) channel.watchSelected();
  }, [channel, online, selectedId, sequence]);

  return channel;
}

export type CodexChannel = ReturnType<typeof useCodexChannel>;
export async function createCodexThread(channel: CodexChannel, cwd?: string, permissions?: string) {
  const result = await channel.rpc<{ thread?: unknown }>('thread/start', { ...(cwd ? { cwd } : {}),
    ...(permissions ? permissionProfileUpdate(permissions) : {}) }, true);
  const [thread] = projectThreads([result?.thread]);
  if (!thread || !/^[A-Za-z0-9_-]{1,180}$/.test(thread.id)) {
    throw new ChatActionError('桌面端可能已创建对话，请先核对。', true);
  }
  return thread;
}

