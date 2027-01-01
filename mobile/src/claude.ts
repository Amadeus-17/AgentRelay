import { providerImages } from './provider-images';
import { useAgentModels, useClaudePermissions } from './agent-models';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { gateway, type ClaudeConversation, type ClaudeHistory, type ClaudeState, type ClaudeStatus } from './gateway';
import { type ConversationRef } from './conversation-ref';
import type { CodexChannel } from './codex-channel';
import { openCodexDraft } from './codex-drafts';
import { claudeMessage, mergeClaudeHistory } from './claude-model';
import type { ChatActions, ChatMessageModel, ChatModel, ThreadSummaryModel } from './ui/types';
export { claudeRow } from './claude-model';

type Change = Partial<ClaudeState> & { conversationId: string; historyChanged?: boolean };
function subscribe(channel: CodexChannel, receive: (change: Change) => void) {
  return channel.subscribe(frame => {
    if (frame.type !== 'event' || frame.method !== 'provider/claude/conversation/changed') return;
    const change = frame.params as Change & { provider?: string };
    if (change?.provider === 'claude' && typeof change.conversationId === 'string') receive(change);
  }, 'claude');
}
const messageOf = (e: unknown) => (e as Error)?.message || 'Claude 请求失败。';
function isDefiniteSendRejection(error: unknown): boolean {
  const err = error as { code?: string; data?: { httpStatus?: number; definite?: boolean } } | null;
  if (err?.data?.definite === true) return true;
  const status = err?.data?.httpStatus;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) return true;
  return err?.code === 'OFFLINE' || err?.code === 'INVALID_REQUEST' || err?.code === 'SESSION_EXPIRED' || err?.code === 'GATEWAY_CHANGED';
}

export function useClaudeList(channel: CodexChannel, origin: string | undefined, connected: boolean) {
  const [source, setSource] = useState(origin);
  const [status, setStatus] = useState<ClaudeStatus>();
  const [rows, setRows] = useState<ClaudeConversation[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const commands = useRef<{ loadMore(): void; refresh(): void }>(undefined);
  useEffect(() => {
    setSource(origin); setStatus(undefined); setRows([]); setMore(false); setLoading(false); setError('');
    if (!origin || !connected) return;
    let live = true, busy = false, again = false, depth = 1, canList = false;
    let cursor: string | null = null;
    let known = new Set<string>();
    const changes = new Map<string, Change>();
    const read = async (append = false, silent = false) => {
      if (!canList || append && !cursor) return;
      if (busy) { if (!append) again = true; return; }
      busy = true; changes.clear(); if (!silent) setLoading(true);
      try {
        let next = append ? cursor : null;
        const data: ClaudeConversation[] = [], visited = new Set<string>();
        for (let i = 0; i < (append ? 1 : depth); i++) {
          if (next) visited.add(next);
          const page = await gateway.listClaudeConversations({ gateway: origin, cursor: next ?? undefined, limit: 30 });
          if (!live) return;
          data.push(...page.data);
          next = page.nextCursor && !visited.has(page.nextCursor) ? page.nextCursor : null;
          if (!next) break;
        }
        if (append) depth++;
        const deltas = new Map(changes);
        known = new Set([...(append ? known : []), ...data.map(row => row.id)]);
        cursor = next; setMore(!!next); setError('');
        setRows(old => [...new Map([...(append ? old : []), ...data.map(row => ({ ...row, ...deltas.get(row.id) }))]
          .map(row => [row.id, row])).values()]);
      } catch (e) { if (live) setError(messageOf(e)); }
      finally { busy = false; if (live) { setLoading(false); if (again) { again = false; void read(); } } }
    };
    let checking = false, failures = 0;
    const check = async (refresh = false, silent = false) => {
      if (checking) return;
      checking = true;
      try {
        const info = await gateway.getClaudeStatus({ gateway: origin });
        if (!live) return;
        failures = 0;
        const first = !canList;
        canList = info.capabilities.list; setStatus(info);
        if (canList && (first || refresh)) void read(false, silent);
      } catch {
        if (live && (++failures >= 3 || !canList)) { canList = false; setStatus(undefined); }
      } finally { checking = false; }
    };
    const unsubscribe = subscribe(channel, change => {
      if (busy) changes.set(change.conversationId, { ...changes.get(change.conversationId), ...change });
      setRows(old => old.map(row => row.id === change.conversationId ? { ...row, ...change } : row));
      if (!known.has(change.conversationId) || change.historyChanged) void read();
    });
    commands.current = { loadMore: () => void read(true), refresh: () => void check(true) };
    void check();
    const foreground = () => { if (!document.hidden) void check(true, true); };
    document.addEventListener('visibilitychange', foreground);
    const timer = window.setInterval(() => { if (!document.hidden) void check(); }, 15_000);
    return () => {
      live = false; unsubscribe(); commands.current = undefined; window.clearInterval(timer);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [origin, connected, channel]);
  return { status: source === origin && connected ? status : undefined, rows: source === origin ? rows : [], more, loading, error, loadMore: () => commands.current?.loadMore(), refresh: () => commands.current?.refresh() };
}

export function useClaudeConversation(ref: ConversationRef, thread: ThreadSummaryModel, connected: boolean,
  status: ClaudeStatus | undefined, channel: CodexChannel) {
  const { gateway: origin, conversationId } = ref;
  const [session, setSession] = useState<Partial<ClaudeState>>();
  const [metrics, setMetrics] = useState<Pick<ChatModel, 'contextUsage' | 'tokensPerSecond'>>({});
  const [model, setModel] = useState<string>();
  const [messages, setMessages] = useState<ChatMessageModel[]>([]);
  const [older, setOlder] = useState(false), [loading, setLoading] = useState(false), [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const read = useRef<(older?: boolean) => void>(undefined);
  const canRead = connected && status?.capabilities.history === true;
  useEffect(() => {
    setReady(false); setLoading(false);
    if (!canRead) return;
    let live = true, busy = false, again = false, cursor: string | null = null, generation = 0;
    let windowItems: ChatMessageModel[] = [];
    const visited = new Set<string>();
    const fetch = async (earlier = false) => {
      if (busy) { if (!earlier) again = true; return; }
      const before = earlier ? cursor : null;
      if (earlier && !before) return;
      busy = true; setLoading(true);
      const version = generation;
      try {
        const page: ClaudeHistory = await gateway.readClaudeMessages({ gateway: origin, conversationId, before: before ?? undefined, limit: 40 });
        if (!live) return;
        if (page.provider !== 'claude' || page.conversationId !== conversationId) throw new Error('会话已变化，请重新打开。');
        if (!before) {
          if (generation === version) { setSession(page); setReady(true); } else again = true;
          setMetrics({ contextUsage: page.contextUsage ?? undefined, tokensPerSecond: page.tokensPerSecond ?? undefined });
          setModel(page.model ?? undefined);
        }
        const incoming = page.items.map(claudeMessage);
        const merged = mergeClaudeHistory(windowItems, incoming, earlier);
        if (!before && merged === incoming) visited.clear();
        windowItems = merged;
        if (before) visited.add(before);
        if (before || !visited.size) { cursor = page.nextCursor && !visited.has(page.nextCursor) ? page.nextCursor : null; setOlder(!!cursor); }
        setMessages(merged);
        setError('');
      } catch (e) { if (live) setError(messageOf(e)); }
      finally { busy = false; if (live) { setLoading(false); if (again) { again = false; void fetch(); } } }
    };
    const unsubscribe = subscribe(channel, change => {
      if (change.conversationId !== conversationId) return;
      generation++; setSession(change);
      if (change.historyChanged) void fetch();
    });
    read.current = fetch; void fetch();
    const timer = window.setInterval(() => { if (!document.hidden && !busy) void fetch(); }, 2500);
    return () => { live = false; unsubscribe(); read.current = undefined; window.clearInterval(timer); };
  }, [channel, canRead, origin, conversationId]);

  const draft = useMemo(() => openCodexDraft(origin, conversationId, 'claude'), [origin, conversationId]);
  const current = useSyncExternalStore(draft.subscribe, draft.get);
  const photos = providerImages(draft, origin, conversationId, 'claude');
  const pendingOpRef = useRef<{ revision: number; opId: string; permissionMode?: string; expectedRunId?: string } | undefined>(undefined);
  const working = current.working;
  const effectiveState = session?.status ?? thread.state;
  const waiting = effectiveState === 'waiting';
  const running = effectiveState === 'running';
  const nativeRequests = session?.requests?.length ? session.requests : undefined;
  const canInterrupt = Boolean((running || waiting) && status?.capabilities.interrupt === true && session?.runId);
  const { modelSettings } = useAgentModels('claude', origin, conversationId, status?.models, status?.efforts);
  const { permissionMode, permissionSettings } = useClaudePermissions(origin, conversationId, status?.permissionModes, session);
  const target = { gateway: origin, conversationId };
  const actions: ChatActions = {
    loadOlder: () => read.current?.(true), refresh: () => read.current?.(), draftChanged: draft.edit,
    acknowledgeDraft: clear => {
      draft.acknowledge();
      if (clear) {
        draft.edit('');
        draft.confirmImages(draft.get().images?.map(image => image.id));
        pendingOpRef.current = undefined;
      }
    },
    ...photos.actions,
    async send(text) {
      if (!ready || !canRead || !status?.capabilities.send || ((running || waiting) && !canInterrupt) || working || current.uncertain || (!text.trim() && !current.images?.length)) return false;
      const rev = draft.revision();
      const reused = pendingOpRef.current?.revision === rev && pendingOpRef.current.permissionMode === permissionMode ? pendingOpRef.current : undefined;
      const opId = reused?.opId ?? crypto.randomUUID();
      const expectedRunId = reused ? reused.expectedRunId : ((running || waiting) ? session!.runId : undefined);
      pendingOpRef.current = { revision: rev, opId, expectedRunId, permissionMode };
      const action = draft.begin(draft.get().text || text);
      if (!action) return false;
      try {
        const prompt = await photos.prompt(text);
        action.dispatched();
        const admitted = await gateway.sendClaudeMessage({ ...target, text: prompt, opId, ...(permissionMode && { permissionMode }),
          ...modelSettings.turnOverrides, ...(expectedRunId ? { expectedRunId } : {}) });
        setSession(old => old === session ? admitted : old);
        pendingOpRef.current = undefined;
        action.confirmed();
        return true;
      } catch (err) {
        if (!isDefiniteSendRejection(err)) action.uncertain();
        throw err;
      } finally { action.finish(); read.current?.(); }
    },
    stop() { if (canInterrupt) void gateway.stopClaude({ ...target, expectedRunId: session?.runId }).catch(e => setError(messageOf(e))); },
    answer() {},
    respond: nativeRequests?.length ? async (requestId, result) => {
      const next = await gateway.respondClaude({ ...target, requestId, result });
      setSession(next);
      read.current?.();
    } : undefined,
  };
  const deniedList = session?.completion?.deniedTools;
  const chat: ChatModel = { permissionSettings, commands: status?.commands, thread: { ...thread, state: effectiveState }, messages, model, modelSettings,
    running, runningSince: Date.parse(session?.startedAt ?? '') || undefined, requests: [], nativeRequests,
    waitingDetail: session?.waitingDetail, hasOlder: older,
    loadingOlder: loading && ready, loading: loading && !ready, ready: ready && canRead, showUsage: true, accountQuota: status?.quota ?? undefined, ...metrics,
    working, uncertain: current.uncertain, stopLabel: '停止', capabilities: { send: Boolean(status?.capabilities.send && ((!running && !waiting) || canInterrupt)),
      steer: false, queue: false, stop: canInterrupt, approve: Boolean(nativeRequests?.length) },
    draft: current.text, draftImages: current.images, imageOrigin: origin, error,
    notice: current.uncertain ? '上次 Claude 发送结果尚未确认，请刷新核对后再决定是否重发。'
      : waiting && nativeRequests?.length ? 'Claude 正在等待你的审批确认。'
      : waiting ? '电脑端 Claude 正在等待审批或回答，完成后会自动刷新。'
      : canInterrupt ? 'Claude 正在运行，直接发送将终止当前轮次并开始新指令。'
      : running ? '电脑端 Claude 正在运行，完成后会自动刷新并提醒。'
      : deniedList?.length ? `上一轮部分工具权限被拒绝：${deniedList.join('、')}`
      : session?.completion?.status === 'failed' ? 'Claude 执行失败，请核对会话。' : undefined };
  return { chat, actions };
}
