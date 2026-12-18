import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClaudeConversation, ClaudeEffort, ClaudeHistory, ClaudeModel, ClaudePermissionMode, ClaudeStatus } from '../../gateway/src/shared/claude';
import type { CodexChannel } from './codex-channel';
import { gateway, isGatewayReadInterrupted, nextInterruptedReadDelay } from './gateway';
import { createClaudeTransport } from './provider-actions';
import { readChatHistoryCache, useChatHistoryCacheWriter } from './history-cache';
import { useClaudeDraft } from './claude-draft';
import { claudeEffortOptions, claudeHandoffToken, claudePromptLimit, claudeRuntimeKey, claudeStorageScope, mergeClaudeHistory, validClaudeHistory, visibleClaudeMessages } from './claude-contract';
import { useClaudeOperation } from './claude-operations';
import type { ConversationRef } from './conversation-ref';
import type { ChatActions, ChatMessageModel, ChatModel, ThreadSummaryModel } from './ui/types';

export function claudeRow(row: ClaudeConversation, origin: string): ThreadSummaryModel {
  return { id: row.id, agent: 'claude', ref: { gateway: origin, provider: 'claude', conversationId: row.id, scope: claudeStorageScope(row.runtime) },
    title: row.title, project: row.project.name, cwd: row.project.cwd, updatedAt: Date.parse(row.updatedAt) || 0, state: row.status };
}

export function shouldPollClaudeFallback(now: number, lastReadAt: number, active: boolean): boolean {
  return now - lastReadAt >= (active ? 3000 : 8000);
}
function watchClaude(channel: CodexChannel, receive: (id: string, conversation?: ClaudeConversation) => void) {
  return channel.subscribe(frame => {
    if (frame.type !== 'event' || frame.method !== 'provider/claude/conversation/changed') return;
    const params = frame.params as { provider?: unknown; conversationId?: unknown; conversation?: ClaudeConversation } | undefined;
    if (params?.provider === 'claude' && typeof params.conversationId === 'string') receive(params.conversationId, params.conversation);
  }, 'claude');
}
type ClaudeProviderPhase = ClaudeStatus['status'] | 'checking' | 'old-gateway' | 'error';

export function useClaudeList(channel: CodexChannel, origin: string | undefined, connected: boolean, inChat = false) {
  const [providerStatus, setProviderStatus] = useState<{ origin: string; value?: ClaudeStatus }>();
  const status = providerStatus?.origin === origin ? providerStatus?.value : undefined;
  const [models, setModels] = useState<ClaudeModel[]>([]);
  const [effortGateway, setEffortGateway] = useState<string>();
  const [rows, setRows] = useState<ClaudeConversation[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [phase, setPhase] = useState<ClaudeProviderPhase>('checking');
  const [retry, setRetry] = useState(0);
  const [runtime, setRuntime] = useState<{ origin: string; key: string; scope: string }>();
  const runtimeKey = runtime?.origin === origin ? runtime?.key : undefined;
  const scope = runtime?.origin === origin ? runtime?.scope : undefined;
  const generation = useRef(0);
  const readPending = useRef(false);
  const seen = useRef(new Set<string>());
  const read = useCallback(async (next?: string) => {
    if (!origin || !connected || readPending.current || !status?.capabilities.list) return;
    const token = generation.current;
    readPending.current = true; setLoading(true);
    try {
      const result = await gateway.listClaudeConversations({ gateway: origin, cursor: next, limit: 50 });
      if (token !== generation.current) return;
      if (result.provider !== 'claude' || !Array.isArray(result.data)) throw new Error('Claude 会话列表格式无效。');
      if (!next) seen.current.clear(); else seen.current.add(next);
      setCursor(result.nextCursor && !seen.current.has(result.nextCursor) ? result.nextCursor : null);
      setRows(old => {
        const merged = new Map((next ? old : []).map(row => [row.id, row]));
        for (const row of result.data) merged.set(row.id, row);
        return [...merged.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      });
      setError('');
    } catch (failure) { if (token === generation.current) setError((failure as Error).message || '暂时无法读取 Claude 会话。'); }
    finally { if (token === generation.current) { readPending.current = false; setLoading(false); } }
  }, [connected, origin, runtimeKey, status?.capabilities.list]);
  useEffect(() => {
    generation.current++;
    readPending.current = false; seen.current.clear(); setRows([]); setCursor(null); setProviderStatus(undefined); setRuntime(undefined); setModels([]); setLoading(false); setError('');
    setPhase('checking');
  }, [origin]);
  useEffect(() => {
    generation.current++;
    readPending.current = false; seen.current.clear(); setRows([]); setCursor(null); setLoading(false); setError('');
  }, [runtimeKey]);
  const checkStatus = useCallback(async (valid: () => boolean) => {
    if (!connected || !origin) return;
    try {
      const value = await gateway.getClaudeStatus({ gateway: origin });
      if (!valid()) return;
      if (value.provider !== 'claude') throw new Error('Claude 状态格式无效。');
      setProviderStatus({ origin, value });
      if (value.runtime || value.status === 'ready') setRuntime({ origin, key: claudeRuntimeKey(value.runtime), scope: claudeStorageScope(value.runtime) });
      setPhase(value.status);
    } catch (failure) {
      if (valid()) { setProviderStatus({ origin }); setPhase((failure as { code?: string }).code === 'GATEWAY_UNSUPPORTED' ? 'old-gateway' : 'error'); }
    }
  }, [connected, origin]);
  useEffect(() => {
    if (!connected || !origin) return;
    let current = true;
    void checkStatus(() => current);
    void gateway.listClaudeModels({ gateway: origin }).then(value => {
      if (current && value.provider === 'claude' && Array.isArray(value.data)) {
        setModels(value.data);
        setEffortGateway(value.effortSupported === true ? origin : undefined);
      }
    }).catch(() => {});
    return () => { current = false; };
  }, [checkStatus, connected, origin, retry]);
  useEffect(() => {
    if (!connected || !origin) return;
    let current = true;
    const timer = window.setInterval(() => { if (!document.hidden) void checkStatus(() => current); }, inChat ? 45_000 : 20_000);
    return () => { current = false; window.clearInterval(timer); };
  }, [checkStatus, connected, origin, retry, inChat]);
  useEffect(() => {
    if (!connected) return;
    let timer: number | undefined;
    const unsubscribe = watchClaude(channel, (id, conversation) => {
      if (conversation?.id === id) setRows(old => {
        const map = new Map(old.map(row => [row.id, row])); map.set(id, conversation);
        return [...map.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      });
      else if (timer === undefined) timer = window.setTimeout(() => { timer = undefined; void read(); }, 600);
    });
    const onVisibility = () => {
      if (!document.hidden) void read();
    };
    document.addEventListener('visibilitychange', onVisibility);
    void read();
    return () => { unsubscribe(); document.removeEventListener('visibilitychange', onVisibility); window.clearTimeout(timer); };
  }, [channel, connected, read, retry]);
  const quotaReadFailed = providerStatus?.origin === origin && (status?.status !== 'ready' || !status.quota?.windows?.length);
  const statusLabel = { ready: status?.runtime?.kind === 'wsl' ? 'WSL 已就绪' : '已就绪', offline: 'CLI 未就绪',
    unconfigured: '请在电脑启用', checking: '正在检查', 'old-gateway': '网关待升级', error: '暂时不可用' }[phase];
  const visibleRows = useMemo(() => rows.filter(row => !row.runtime || claudeStorageScope(row.runtime) === scope), [rows, scope]);
  return { status, phase, rows: visibleRows, models, scope, effortSupported: Boolean(origin && effortGateway === origin),
    loading, error, runtimeKey, quotaReadFailed, more: Boolean(cursor), statusLabel: connected ? statusLabel : '未连接',
    refresh() { setRetry(value => value + 1); }, loadMore() { if (cursor) void read(cursor); } };
}

export function useClaudeConversation(ref: ConversationRef, thread: ThreadSummaryModel, connected: boolean, writable: boolean,
  provider: ClaudeStatus | undefined, models: ClaudeModel[], effortSupported: boolean, channel: CodexChannel) {
  const { gateway: origin, conversationId } = ref;
  const [history, setHistory] = useState<ClaudeHistory>();
  const [messages, setMessages] = useState<ChatMessageModel[]>([]);
  // ClaudeView is remounted by scoped conversation identity. Never show an old
  // environment's preview during a switch, even when the two IDs match.
  const scope = ref.scope ?? claudeStorageScope(provider?.runtime);
  const [cachedMessages] = useState(() => readChatHistoryCache(ref) ?? []);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [handoffFor, setHandoffFor] = useState<string>();
  const [released, setReleased] = useState(false);
  const [model, setModel] = useState<string>();
  const [selectedEffort, setSelectedEffort] = useState<ClaudeEffort>();
  const [permission, setPermission] = useState<ClaudePermissionMode>();
  const { draft, current: currentDraft, restore } = useClaudeDraft(origin, conversationId, scope);
  const alive = useRef(false);
  const readEpoch = useRef(0);
  const reading = useRef<number | undefined>(undefined);
  const again = useRef(false);
  const readRetry = useRef(0);
  const readRetryAttempt = useRef(0);
  const lastHeadReadAt = useRef(0);
  const seen = useRef(new Set<string>());
  const historyRef = useRef(history); historyRef.current = history;
  const read = useCallback(async (before?: string) => {
    if (!connected) return;
    const epoch = readEpoch.current;
    if (reading.current === epoch) { if (!before) again.current = true; return; }
    const current = () => alive.current && readEpoch.current === epoch;
    reading.current = epoch;
    window.clearTimeout(readRetry.current);
    setLoading(true);
    try {
      if (!before) lastHeadReadAt.current = Date.now();
      const result = await gateway.readClaudeMessages({ gateway: origin, conversationId, before, limit: 60 });
      if (!current()) return;
      if (!validClaudeHistory(result, conversationId) ||
          (result.conversation.runtime && claudeStorageScope(result.conversation.runtime) !== scope)) throw new Error('会话身份不匹配，请重新打开。');
      if (!before) {
        lastHeadReadAt.current = Date.now();
        setHistory(result);
      }
      setMessages(previous => mergeClaudeHistory(previous, result.items, Boolean(before), Boolean(result.nextCursor)));
      if (before) seen.current.add(before);
      if (before || seen.current.size === 0) setCursor(result.nextCursor && !seen.current.has(result.nextCursor) ? result.nextCursor : null);
      readRetryAttempt.current = 0;
      setError('');
    } catch (failure) {
      if (current()) {
        if (isGatewayReadInterrupted(failure)) {
          const delay = nextInterruptedReadDelay(readRetryAttempt.current++);
          readRetry.current = window.setTimeout(() => { void read(before); }, delay);
        } else setError((failure as Error).message || '暂时无法读取 Claude 会话。');
      }
    }
    finally {
      if (reading.current === epoch) reading.current = undefined;
      if (current()) { setLoading(false); if (again.current) { again.current = false; void read(); } }
    }
  }, [connected, origin, conversationId, scope]);
  const claudeApi = useMemo(() => createClaudeTransport(channel), [channel]);
  const operation = useClaudeOperation(origin, conversationId, connected, (receipt, text) => {
    if (receipt.kind === 'send') {
      if (text !== undefined && draft.get().text.trim() === text) draft.edit('');
      draft.acknowledge(); setHandoffFor(undefined); setReleased(false);
    }
    if (receipt.kind === 'release') { setHandoffFor(undefined); setReleased(true); }
    void read();
  }, scope, channel);
  const providerRuntimeKey = claudeRuntimeKey(provider?.runtime);
  useEffect(() => { setHandoffFor(undefined); }, [connected, writable, origin, conversationId, providerRuntimeKey]);
  useEffect(() => {
    alive.current = true;
    readEpoch.current++;
    void read();
    let debounce: number | undefined;
    const unsubscribe = watchClaude(channel, id => {
      if (id !== conversationId || debounce !== undefined) return;
      debounce = window.setTimeout(() => { debounce = undefined; void read(); }, 180);
    });
    const onVisibility = () => {
      if (!document.hidden) {
        lastHeadReadAt.current = Date.now();
        void read();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setInterval(() => {
      const active = ['running', 'waiting'].includes(historyRef.current?.conversation.status ?? '');
      const now = Date.now();
      if (!document.hidden && shouldPollClaudeFallback(now, lastHeadReadAt.current, active)) {
        lastHeadReadAt.current = now;
        void read();
      }
    }, 1000);
    return () => { alive.current = false; readEpoch.current++; again.current = false; unsubscribe(); document.removeEventListener('visibilitychange', onVisibility); window.clearInterval(timer); window.clearTimeout(debounce); window.clearTimeout(readRetry.current); readRetryAttempt.current = 0; };
  }, [channel, conversationId, read]);
  const conversation = history?.conversation;
  const runtime = conversation?.runtime ?? provider?.runtime;
  const handoffToken = conversation ? claudeHandoffToken(conversation, provider?.runtime) : undefined;
  const handoff = connected && writable && Boolean(handoffToken && handoffFor === handoffToken);
  const running = conversation?.status === 'running';
  const waiting = conversation?.status === 'waiting';
  const sameRuntime = !conversation?.runtime || !provider?.runtime || claudeRuntimeKey(conversation.runtime) === providerRuntimeKey;
  const canWrite = connected && writable && provider?.status === 'ready' && Boolean(history) && sameRuntime &&
    (!released || conversation?.requiresHandoff === true);
  const canChange = canWrite && !running && !waiting && !operation.pending;
  const requiresHandoff = conversation?.requiresHandoff === true;
  const canRequestHandoff = Boolean(canChange && conversation?.canSend && requiresHandoff);
  const displayState = connected ? conversation?.status : undefined;
  const displayMessages = useMemo(() => visibleClaudeMessages(messages, displayState), [messages, displayState]);
  const hasLiveHistory = Boolean(history);
  useChatHistoryCacheWriter(ref, hasLiveHistory, displayMessages);
  const shownMessages = hasLiveHistory ? displayMessages : cachedMessages;
  const hasCachedPreview = !hasLiveHistory && cachedMessages.length > 0;
  const mode = permission ?? conversation?.permissionMode ?? 'default';
  const modelId = model ?? conversation?.model ?? '';
  const effortOptions = claudeEffortOptions(models, modelId || conversation?.model || '', effortSupported);
  const chosenEffort = selectedEffort ?? (modelId && modelId !== conversation?.model ? undefined : conversation?.effort) ?? 'default';
  const effort = effortOptions.includes(chosenEffort) ? chosenEffort : 'default';
  const modelOptions = models.map(item => item.id === '' ? { ...item, label: '保持会话当前模型' } : item);
  const modelLabel = model === '' ? '保持会话当前模型' : models.find(item => item.id === modelId)?.label ?? (modelId || '会话默认模型');
  const actions: ChatActions = {
    loadOlder() { if (cursor) void read(cursor); }, refresh() { void read(); void operation.check(); },
    draftChanged: draft.edit, restoreClaudeDraft: restore,
    acknowledgeDraft() { operation.acknowledge(); draft.acknowledge(); setHandoffFor(undefined); void read(); },
    reportError: operation.report,
    selectNextModel(id) {
      if (canChange && models.some(item => item.id === id) && id !== modelId) {
        setModel(id);
        setSelectedEffort(undefined);
      }
    },
    selectClaudeEffort(value) { if (canChange && effortOptions.includes(value)) setSelectedEffort(value); },
    selectClaudePermission(mode) { if (canChange) setPermission(mode); },
    confirmClaudeHandoff(snapshot) { if (canRequestHandoff && snapshot === handoffToken) setHandoffFor(snapshot); },
    async releaseClaude() {
      if (!canChange || !conversation?.canRelease) return;
      setHandoffFor(undefined);
      await operation.submit('release', opId => claudeApi.releaseClaudeConversation({ gateway: origin, conversationId, opId,
        ...(runtime?.key ? { runtimeKey: runtime.key } : {}) }), conversationId);
    },
    async send(text, sendMode) {
      const clean = text.trim();
      if (sendMode !== 'idle' || !canWrite || !conversation?.canSend || running || waiting ||
        conversation.requiresHandoff && !handoff || operation.pending) return false;
      if (!clean || clean.length > claudePromptLimit || clean.includes('\0')) throw new Error('消息须为 1–32,000 字，且不能包含空字符。');
      await operation.submit('send', opId => claudeApi.sendClaudeMessage({ gateway: origin, conversationId, opId, text: clean,
        ...(modelId ? { model: modelId } : {}), ...(effortOptions.length ? { effort } : {}), permissionMode: mode, handoffConfirmed: handoff,
        ...(runtime?.key ? { runtimeKey: runtime.key } : {}) }), conversationId, clean);
      return false;
    },
    stop() {
      if (canWrite && conversation?.canStop) void operation.submit('stop', opId => claudeApi.stopClaudeConversation({ gateway: origin, conversationId, opId,
        ...(runtime?.key ? { runtimeKey: runtime.key } : {}) }), conversationId).catch(operation.report);
    },
    answer(id, allow) { void actions.respondClaude?.(String(id), allow).catch(operation.report); },
    async respondClaude(requestId, allow, answers) {
      if (!canWrite || !history?.requests.some(request => request.id === requestId)) throw new Error('这条权限请求已变化，请刷新。');
      await operation.submit('respond', opId => claudeApi.respondClaudeRequest({ gateway: origin, conversationId, opId, requestId, allow, answers,
        ...(runtime?.key ? { runtimeKey: runtime.key } : {}) }), conversationId);
    },
  };
  const chat: ChatModel = {
    thread: { ...(conversation ? claudeRow(conversation, origin) : thread), ref },
    messages: shownMessages, running: Boolean(running || waiting), requests: [], hasOlder: hasLiveHistory && Boolean(cursor),
    loading: loading && !hasLiveHistory && !hasCachedPreview, loadingOlder: loading && (hasLiveHistory || hasCachedPreview), ready: connected && hasLiveHistory,
    runningSince: conversation?.startedAt ? Date.parse(conversation.startedAt) || undefined : undefined,
    runningStep: waiting ? { label: '等待你的确认' } : undefined,
    model: modelLabel,
    nextModel: modelOptions.length ? { label: modelLabel,
      selected: modelId, options: modelOptions } : undefined,
    claude: { requests: history?.requests ?? [], permissionMode: mode, settingsEnabled: canChange,
      requiresHandoff, handoffConfirmed: handoff, handoffSnapshot: canRequestHandoff ? handoffToken : undefined, usage: history?.usage, runtime,
      effort, effortOptions,
      canRelease: Boolean(canChange && conversation?.canRelease),
      releasing: operation.pending?.kind === 'release', released: released && requiresHandoff },
    working: operation.working, uncertain: operation.uncertain || currentDraft.uncertain,
    draft: currentDraft.text, error: error || operation.error || conversation?.error,
    notice: operation.uncertain ? '操作结果未确认，草稿已保留。先核对本会话或电脑记录，再决定是否重新操作。'
      : !connected && currentDraft.text ? '未发送。恢复连接后请手动发送。'
      : history?.truncated ? '这段历史已按大小限制截断，可在电脑查看完整记录。' : undefined,
    showUsage: true,
    contextUsage: history?.usage?.contextUsage,
    capabilities: { send: Boolean(canWrite && conversation?.canSend && !running && !waiting && (!requiresHandoff || handoff)),
      queue: false, steer: false, stop: Boolean(canWrite && conversation?.canStop), approve: canWrite },
    stopLabel: '停止任务',
  };
  return { chat, actions };
}
