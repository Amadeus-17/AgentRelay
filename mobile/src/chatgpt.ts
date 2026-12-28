import { openCodexDraft } from './codex-drafts';
import { providerImages } from './provider-images';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CodexChannel } from './codex-channel';
import { gateway, type ChatGptConversation, type ChatGptHistory, type ChatGptStatus } from './gateway';
import { claudeMessage } from './claude-model';
import { useAgentModels } from './agent-models';
import type { ChatActions, ChatModel, ThreadSummaryModel } from './ui/types';

export function chatgptRow(row: ChatGptConversation, gateway: string): ThreadSummaryModel {
  return { agent: 'chatgpt', id: row.id, title: row.title, updatedAt: Date.parse(row.updatedAt), state: row.status,
    ref: { provider: 'chatgpt', gateway, conversationId: row.id } };
}
function subscribe(channel: CodexChannel, update: (id: string) => void) {
  return channel.subscribe(frame => {
    if (frame.type !== 'event' || frame.method !== 'provider/chatgpt/conversation/changed') return;
    const params = frame.params as { conversationId?: unknown };
    if (typeof params?.conversationId === 'string') update(params.conversationId);
  }, 'chatgpt');
}
export function useChatGptList(channel: CodexChannel, origin: string | undefined, connected: boolean) {
  const [status, setStatus] = useState<ChatGptStatus>();
  const [rows, setRows] = useState<ChatGptConversation[]>([]);
  const [loading, setLoading] = useState(false);
  const refresh = useRef<() => void>(undefined);
  useEffect(() => {
    setRows([]); setStatus(undefined); setLoading(false);
    if (!origin || !connected) return;
    let live = true, busy = false, again = false, ready = false, failures = 0;
    async function read(silent = false) {
      if (busy) { again = true; return; }
      busy = true;
      if (!silent) setLoading(true);
      try {
        const info = await gateway.getChatGptStatus({ gateway: origin! }).catch(() => undefined);
        if (!live) return;
        if (info?.status !== 'ready') {
          if (++failures >= 3 || !ready) { ready = false; setStatus(info); }
          return;
        }
        failures = 0;
        ready = true;
        setStatus(info);
        if (!info.capabilities.list) return;
        // A failed sidebar read says nothing about desktop connectivity.
        const page = await gateway.listChatGptConversations({ gateway: origin! }).catch(() => undefined);
        if (live && page) setRows(page.data);
      } finally {
        busy = false;
        if (live) { setLoading(false); if (again) { again = false; void read(true); } }
      }
    }
    refresh.current = read;
    const off = subscribe(channel, () => void read(true));
    const foreground = () => { if (!document.hidden) void read(true); };
    document.addEventListener('visibilitychange', foreground);
    const timer = window.setInterval(foreground, 15_000);
    void read();
    return () => {
      live = false; off(); window.clearInterval(timer); refresh.current = undefined;
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [origin, connected, channel]);
  return { rows, status, loading, refresh: () => refresh.current?.(), more: false, loadMore() {} };
}

function isDefiniteChatGptRejection(error: unknown): boolean {
  const err = error as { code?: string; data?: { httpStatus?: number; definite?: boolean } } | null;
  if (err?.data?.definite === true) return true;
  const status = err?.data?.httpStatus;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) return true;
  return err?.code === 'OFFLINE' || err?.code === 'INVALID_REQUEST' || err?.code === 'SESSION_EXPIRED' || err?.code === 'GATEWAY_CHANGED';
}

export function useChatGptConversation(thread: ThreadSummaryModel, status?: ChatGptStatus, channel?: CodexChannel,
  onSent?: (id: string) => void) {
  const { gateway: origin, conversationId } = thread.ref;
  const [page, setPage] = useState<ChatGptHistory>();
  const [error, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const draft = useMemo(() => openCodexDraft(origin, conversationId, 'chatgpt'), [origin, conversationId]);
  const current = useSyncExternalStore(draft.subscribe, draft.get, draft.get);
  const photos = providerImages(draft, origin, conversationId, 'chatgpt');
  const working = current.working;
  const read = useRef<(passive: boolean) => void>(undefined);
  const canRead = !!status?.capabilities.history;
  useEffect(() => {
    if (!channel || !canRead) return;
    let version = 0;
    const load = async (passive: boolean) => {
      const stamp = ++version;
      try {
        const result = await gateway.readChatGptMessages({ gateway: origin, conversationId, passive });
        if (version === stamp && result.conversationId === conversationId) { setPage(result); setError(''); }
      } catch (e) { if (version === stamp) setError((e as Error).message); }
    };
    read.current = load;
    const off = subscribe(channel, id => { if (id === conversationId) void load(true); });
    const timer = window.setInterval(() => { if (!document.hidden) void load(true); }, 4000);
    void load(false);
    return () => { version++; read.current = undefined; off(); clearInterval(timer); };
  }, [channel, origin, conversationId, canRead]);
  const { modelSettings: settings, remember } = useAgentModels('chatgpt', origin, conversationId,
    status?.models, [], page?.model || status?.currentModel);
  const running = (page?.status ?? thread.state) === 'running';
  const ready = !!status?.capabilities.send && (!!page || !!onSent);
  const chat: ChatModel = {
    commands: status?.commands,
    draft: current.text, draftImages: current.images, imageOrigin: origin,
    thread, messages: page?.items.map(claudeMessage) ?? [], running, working, uncertain: current.uncertain, ready,
    notice: current.uncertain ? '上次 ChatGPT 发送结果尚未确认，请刷新核对后再决定是否重发。'
      : page?.items.at(-1)?.kind === 'thinking' ? page.items.at(-1)?.text : undefined,
    runningSince: Date.parse(page?.startedAt ?? '') || undefined, requests: [], showUsage: false,
    hasOlder: false, loadingOlder: false, loading: !page && !onSent && canRead && !error,
    error: error || (page?.completion?.status === 'failed' ? 'ChatGPT 生成失败或超时。' : ''),
    modelSettings: settings,
    capabilities: { send: ready && !running, stop: running, approve: false, queue: false, steer: false },
  };
  const actions: ChatActions = {
    draftChanged: draft.edit,
    acknowledgeDraft: clear => {
      draft.acknowledge();
      if (clear) {
        draft.edit('');
        draft.confirmImages(draft.get().images?.map(image => image.id));
      }
    },
    ...photos.actions,
    answer() {}, loadOlder() {}, refresh: () => read.current?.(false),
    stop: () => gateway.stopChatGpt({ gateway: origin, conversationId }).then(() => read.current?.(true)),
    async send(text) {
      if (!ready || working || running || current.uncertain || (!text.trim() && !current.images?.length)) return false;
      const action = draft.begin(draft.get().text || text);
      if (!action) return false;
      try {
        const imagePaths = await photos.upload();
        const body = { gateway: origin, text, ...settings.turnOverrides, ...(imagePaths.length ? { imagePaths } : {}) };
        action.dispatched();
        if (onSent) {
          const result = await gateway.createChatGptConversation(body);
          action.confirmed();
          remember(result.conversationId);
          if (mounted.current) onSent(result.conversationId);
        } else {
          await gateway.sendChatGptMessage({ ...body, conversationId });
          action.confirmed();
          read.current?.(true);
        }
        return true;
      } catch (err) {
        if (!isDefiniteChatGptRejection(err)) action.uncertain();
        throw err;
      } finally { action.finish(); }
    },
  };
  return { chat, actions };
}
