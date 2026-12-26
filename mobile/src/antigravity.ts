import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { antigravityConversationTitle, antigravityMessageProjection, antigravitySystemNote } from './antigravity-text';
import { reconcileAntigravityHistory } from './antigravity-history-window';
import { parseAntigravityQuota } from './antigravity-quota';
import { useAntigravityControl } from './antigravity-control';
import { antigravityObservedModelLabel } from './antigravity-models';
import type { CodexChannel } from './codex-channel';
import { openCodexDraft } from './codex-drafts';
import { conversationKey, type ConversationRef } from './conversation-ref';
import { gateway, type AntigravityConversation, type AntigravityConversationState, type AntigravityGatewayError,
  type AntigravityOperation, type AntigravityStatus } from './gateway';
import type { ChatActions, ChatMessageModel, ChatModel, ThreadSummaryModel } from './ui/types';

export function antigravityRow(row: AntigravityConversation, origin: string): ThreadSummaryModel {
  return { id: row.id, agent: 'antigravity', ref: { gateway: origin, provider: 'antigravity', conversationId: row.id },
    title: antigravityConversationTitle(row.title), project: row.project.name,
    updatedAt: Date.parse(row.updatedAt) || 0, state: row.status === 'unknown' ? 'idle' : row.status };
}

type ProviderState = AntigravityStatus['status'] | 'old-gateway' | 'checking' | 'disconnected';
const statusLabels: Record<ProviderState, string> = {
  ready: '已连接', offline: '桌面离线', unconfigured: '项目未启用',
  'old-gateway': '网关待升级', checking: '正在检查', disconnected: '未连接',
};
const changed = 'provider/antigravity/conversation/changed';
const operationChanged = 'provider/antigravity/operation/changed';
const catalogueChanged = 'provider/antigravity/catalogue/changed';
type StateEvent = AntigravityConversationState & { provider: 'antigravity'; conversationId: string; historyChanged?: boolean };
type EventListener = Parameters<CodexChannel['subscribe']>[0];

function conversationEvents(channel: CodexChannel, receive: (event: StateEvent) => void,
  operations?: (op: AntigravityOperation) => void, catalogue?: (indexing?: boolean) => void) {
  const listener: EventListener = frame => {
    if (frame.type !== 'event' || !frame.params || typeof frame.params !== 'object') return;
    if ((frame.params as { provider?: unknown }).provider !== 'antigravity') return;
    if (frame.method === changed) receive(frame.params as StateEvent);
    if (frame.method === operationChanged) operations?.(frame.params as AntigravityOperation);
    if (frame.method === catalogueChanged) catalogue?.((frame.params as { indexing?: boolean }).indexing);
  };
  return channel.subscribe(listener, 'antigravity');
}

export function useAntigravityList(channel: CodexChannel, origin: string | undefined, connected: boolean) {
  const [result, setResult] = useState<{ origin: string; value: AntigravityStatus }>();
  const [phase, setPhase] = useState<ProviderState>('checking');
  const [rows, setRows] = useState<AntigravityConversation[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [catalogueIndexing, setCatalogueIndexing] = useState<boolean>();
  const [error, setError] = useState('');
  const current = useRef<symbol | undefined>(undefined);
  const knownIds = useRef(new Set<string>());
  const pendingChanges = useRef(new Map<string, StateEvent>());
  const cursors = useRef(new Set<string>());
  const depth = useRef(1);
  const refreshAgain = useRef(false);
  const status = result?.origin === origin ? result?.value : undefined;
  const canList = status?.capabilities.list === true;
  const indexing = connected && canList && (catalogueIndexing ?? status?.indexing === true);

  const check = useCallback(async (valid: () => boolean) => {
    if (!connected || !origin) return;
    try {
      const info = await gateway.getAntigravityStatus({ gateway: origin });
      if (!valid()) return;
      setResult({ origin, value: info });
      setPhase(info.status);
    } catch (failure) {
      if (!valid()) return;
      setResult(undefined);
      setPhase((failure as AntigravityGatewayError).code === 'GATEWAY_UNSUPPORTED' ? 'old-gateway' : 'offline');
    }
  }, [connected, origin]);

  const read = useCallback(async (next?: string) => {
    if (!connected || !origin || !canList) return;
    if (current.current) {
      if (!next) refreshAgain.current = true;
      return;
    }
    const token = Symbol();
    current.current = token;
    pendingChanges.current.clear();
    setLoading(true);
    try {
      const visited = next ? new Set(cursors.current) : new Set<string>();
      const incoming: AntigravityConversation[] = [];
      let pageCursor: string | null | undefined = next;
      let lastIndexing: boolean | undefined;
      let pages = 0;
      // Refresh the loaded range. Replacing only the first page would drop old rows each time
      // indexing publishes another batch, and keeping all old rows would retain deleted conversations.
      do {
        if (pageCursor) visited.add(pageCursor);
        const page = await gateway.listAntigravityConversations({ gateway: origin, cursor: pageCursor || undefined, limit: 30 });
        if (current.current !== token) return;
        incoming.push(...page.data);
        lastIndexing = page.indexing;
        pageCursor = page.nextCursor && !visited.has(page.nextCursor) ? page.nextCursor : null;
        pages++;
      } while (!next && pages < depth.current && pageCursor);
      const deltas = new Map(pendingChanges.current);
      cursors.current = visited;
      if (next) depth.current++;
      setCursor(pageCursor ?? null);
      if (lastIndexing !== undefined) setCatalogueIndexing(lastIndexing);
      setRows(old => {
        const merged = new Map((next ? old : []).map(row => [row.id, row]));
        for (const row of incoming) merged.set(row.id, { ...row, ...deltas.get(row.id) });
        knownIds.current = new Set(merged.keys());
        return [...merged.values()];
      });
      setError('');
      setLoaded(true);
    } catch (failure) {
      if (current.current === token) setError((failure as Error).message || '暂时无法读取 Antigravity 对话。');
    } finally {
      if (current.current === token) {
        current.current = undefined;
        setLoading(false);
        if (refreshAgain.current) { refreshAgain.current = false; void read(); }
      }
    }
  }, [connected, origin, canList]);

  useEffect(() => {
    let valid = true;
    if (!connected || !origin) return;
    setPhase('checking');
    void check(() => valid);
    const timer = window.setInterval(() => { if (!document.hidden) void check(() => valid); }, 20_000);
    return () => { valid = false; window.clearInterval(timer); };
  }, [check, connected, origin]);

  useEffect(() => {
    current.current = undefined;
    refreshAgain.current = false;
    depth.current = 1;
    cursors.current.clear();
    setLoading(false);
    setLoaded(false);
    setCatalogueIndexing(undefined);
    setRows([]);
    knownIds.current.clear();
    setCursor(null);
    setError('');
  }, [canList, origin]);

  useEffect(() => {
    if (!connected || !origin || !canList) return;
    let debounce: number | undefined;
    const schedule = () => {
      // Throttle continuous discovery events rather than waiting for the entire scan to stop.
      if (debounce !== undefined) return;
      debounce = window.setTimeout(() => { debounce = undefined; void read(); }, 320);
    };
    const unsubscribe = conversationEvents(channel, event => {
      if (current.current) pendingChanges.current.set(event.conversationId, event);
      setRows(rows => rows.map(row => row.id === event.conversationId ? { ...row, ...event } : row));
      if (event.historyChanged || !knownIds.current.has(event.conversationId)) schedule();
    }, undefined, scanning => {
      if (scanning === true) setCatalogueIndexing(true);
      schedule();
    });
    void read();
    return () => {
      unsubscribe();
      current.current = undefined;
      refreshAgain.current = false;
      setLoading(false);
      window.clearTimeout(debounce);
    };
  }, [canList, channel, connected, origin, read]);

  useEffect(() => {
    if (!indexing) return;
    const timer = window.setInterval(() => { if (!document.hidden && !current.current) void read(); }, 4500);
    return () => window.clearInterval(timer);
  }, [indexing, read]);

  return {
    status, rows: canList ? rows : [], statusLabel: statusLabels[connected ? phase : 'disconnected'],
    loading: loading || (canList && !loaded && !error), indexing, more: Boolean(cursor), error,
    refresh() { void check(() => true); void read(); },
    loadMore() { if (cursor) void read(cursor); },
  };
}

type Pending = { id: string; text: string; mode: AntigravityOperation['mode']; status: AntigravityOperation['status']; since: number; submitted?: boolean };
type OperationSlot = 'message' | 'queue' | 'stop';
const operationSlots = ['message', 'queue', 'stop'] as const;
const operationSlot = (mode: AntigravityOperation['mode']): OperationSlot => mode === 'stop_next' ? 'stop' : mode === 'queue' ? 'queue' : 'message';
const pendingKey = (ref: ConversationRef, slot: OperationSlot) =>
  'deskduo:provider-operation:' + conversationKey(ref) + (slot === 'message' ? '' : ':' + slot);

function loadPending(ref: ConversationRef, slot: OperationSlot): Pending | undefined {
  try {
    const saved = localStorage.getItem(pendingKey(ref, slot));
    const value = JSON.parse(saved ?? (slot === 'queue' ? localStorage.getItem(pendingKey(ref, 'message')) : null) ?? 'null');
    if (value && typeof value.id === 'string' && typeof value.text === 'string' && Number.isFinite(value.since)
      && ['idle', 'steer', 'native', 'queue', 'stop_next'].includes(value.mode) && operationSlot(value.mode) === slot) return value;
  }
  catch { return; }
}

function pendingNotice(op: Pending): string {
  if (op.status === 'unknown') return op.mode === 'stop_next' ? '停止结果待核对。请先查看 Antigravity 原任务。'
    : '发送结果待核对，草稿已保留。请先查看 Antigravity 原对话。';
  if (!op.submitted) return '正在提交…';
  if (op.mode === 'stop_next') return '已提交下一步停止，等待 Antigravity 确认。';
  if (op.mode === 'queue' && op.status === 'pending') return '已提交排队，本轮结束后发送。';
  return '已提交，等待原对话确认。';
}

function resultNotice(op: AntigravityOperation): string {
  if (op.status === 'applied') {
    if (op.mode === 'stop_next') return 'Antigravity 已确认下一步停止。';
    if (op.mode === 'steer') return '补充指令已进入原任务。';
    return '已出现在原对话。';
  }
  if (op.mode === 'stop_next') return op.status === 'state_changed' ? '电脑上的任务已变化，停止未执行。'
    : '桌面未能执行下一步停止。';
  return op.status === 'state_changed' ? '电脑上的任务已变化，草稿已保留。' : '桌面未能处理这条消息，草稿已保留。';
}

export function useAntigravityConversation(ref: ConversationRef, thread: ThreadSummaryModel, connected: boolean,
  status: AntigravityStatus | undefined, channel: CodexChannel): { chat: ChatModel; actions: ChatActions } {
  const { gateway: origin, conversationId } = ref;
  const draft = useMemo(() => openCodexDraft(origin, conversationId, 'antigravity'), [origin, conversationId]);
  const current = useSyncExternalStore(draft.subscribe, draft.get);
  const [session, setSession] = useState<AntigravityConversationState>();
  const runningState = useRef(false);
  runningState.current = session?.status === 'running';
  const [messages, setMessages] = useState<ChatMessageModel[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ text: string; temporary?: boolean }>();
  const [pending, setPending] = useState(() => ({ message: loadPending(ref, 'message'), queue: loadPending(ref, 'queue'), stop: loadPending(ref, 'stop') }));
  const pendingRef = useRef(pending);
  const stateRevision = useRef(0);
  const lifetime = useRef(Symbol());
  const request = useRef<symbol | undefined>(undefined);
  const refreshAgain = useRef(false);
  const seen = useRef(new Set<string>());
  const [lastInvocation, setLastInvocation] = useState<ChatModel['lastInvocation']>();
  const [accountQuota, setAccountQuota] = useState<ChatModel['accountQuota']>();
  const usageTrigger = useRef<{ latest: string; fetchedAt: number } | undefined>(undefined);
  const usageRequest = useRef<symbol | undefined>(undefined);
  const unsupportedUsage = useRef(false);
  const canRead = connected && status?.capabilities.history === true;
  const canWrite = status?.status === 'ready';
  const write = canWrite && status.capabilities.send;
  const controlEnabled = canRead && canWrite && verified && status?.capabilities.conversationControl === true;
  const watchControl = Boolean(status?.capabilities.approve || status?.capabilities.stop);
  const [nextModelId, setNextModelId] = useState('');

  const remember = useCallback((slot: OperationSlot, next?: Pending) => {
    pendingRef.current = { ...pendingRef.current, [slot]: next };
    setPending(pendingRef.current);
    try {
      if (slot === 'queue') {
        const previous = localStorage.getItem(pendingKey(ref, 'message'));
        if (previous && JSON.parse(previous)?.mode === 'queue') localStorage.removeItem(pendingKey(ref, 'message'));
      }
      if (next) localStorage.setItem(pendingKey(ref, slot), JSON.stringify(next));
      else localStorage.removeItem(pendingKey(ref, slot));
    } catch { /* Continue with the in-memory operation receipt. */ }
  }, [ref]);

  useEffect(() => {
    if (pendingRef.current.queue) remember('queue', pendingRef.current.queue);
  }, [remember]);

  const readUsage = useCallback(async (latest: string) => {
    if (!canRead || usageRequest.current || unsupportedUsage.current) return;
    const previous = usageTrigger.current;
    if (previous?.latest === latest && Date.now() - previous.fetchedAt < 60_000) return;
    usageTrigger.current = { latest, fetchedAt: Date.now() };
    const token = Symbol();
    usageRequest.current = token;
    try {
      const result = await gateway.readAntigravityUsage({ gateway: origin, conversationId });
      if (usageRequest.current !== token || result.provider !== 'antigravity' || result.conversationId !== conversationId) return;
      setLastInvocation(result.model || result.lastInvocation ? {
        model: result.model, observedAt: result.observedAt, ...result.lastInvocation,
      } : undefined);
      setAccountQuota(parseAntigravityQuota(result.quota));
    } catch (failure) {
      if (usageRequest.current === token && (failure as AntigravityGatewayError).data?.httpStatus === 404) {
        unsupportedUsage.current = true;
      }
      // Older gateways and unavailable usage should never block conversation history.
    } finally {
      if (usageRequest.current === token) usageRequest.current = undefined;
    }
  }, [canRead, origin, conversationId]);

  const read = useCallback(async (before?: string) => {
    if (!canRead) return;
    if (request.current) { if (!before) refreshAgain.current = true; return; }
    const token = Symbol();
    request.current = token;
    const revision = stateRevision.current;
    setLoading(true);
    try {
      const page = await gateway.readAntigravityMessages({ gateway: origin, conversationId, before, limit: 40 });
      if (request.current !== token) return;
      if (page.conversationId !== conversationId || page.provider !== 'antigravity') throw new Error('对话已变化，请重新打开。');
      if (stateRevision.current === revision && !before) setSession(page);
      const incoming = page.items.flatMap<ChatMessageModel>(item => {
        const at = item.createdAt ? Date.parse(item.createdAt) || undefined : undefined;
        if (item.kind === 'systemNote') {
          const text = antigravitySystemNote(item.text);
          return text ? [{ key: item.id, kind: 'system', text, at }] : [];
        }
        const { text, model } = antigravityMessageProjection(item.kind, item.text);
        // A stopped turn can leave an assistant entry with no text; showing it would leave a bare "ANTIGRAVITY" label.
        const shown = text !== undefined && (item.kind !== 'assistant' || text.trim() !== '');
        return [
          ...(model ? [{ key: item.id + ':model-change', kind: 'system' as const, text: '模型切换为 ' + model, at }] : []),
          ...(shown ? [{ key: item.id, kind: item.kind, text, at }] : []),
        ];
      });
      setMessages(old => reconcileAntigravityHistory(old, incoming, Boolean(before)));
      if (before) seen.current.add(before);
      if (before || !seen.current.size) setCursor(page.nextCursor && !seen.current.has(page.nextCursor) ? page.nextCursor : null);
      setError('');
      setLoaded(true);
      if (!before) {
        setVerified(true);
        void readUsage(page.items.at(-1)?.id ?? '');
      }
    } catch (failure) {
      if (request.current === token) setError((failure as Error).message || '暂时无法读取对话。');
    } finally {
      if (request.current === token) {
        request.current = undefined;
        setLoading(false);
        if (refreshAgain.current) { refreshAgain.current = false; void read(); }
      }
    }
  }, [canRead, origin, conversationId, readUsage]);

  const control = useAntigravityControl(origin, conversationId, session?.revision ?? session?.nativeRevision ?? conversationId,
    controlEnabled, watchControl, (operation, receipt) => {
      if (operation.action === 'send_model') draft.acknowledge();
      if (receipt.status !== 'applied') {
        setNotice({ text: receipt.status === 'state_changed' ? '原对话状态已变化，请核对后再操作。' : 'Antigravity 未能处理此操作。' });
      } else {
        if (operation.action === 'send_model') {
          if (draft.get().text.trim() === operation.text) draft.edit('');
          setNextModelId('');
          usageTrigger.current = undefined;
        }
        setNotice({ text: operation.action === 'stop' ? '原任务已停止。' : operation.action === 'respond' ?
          '原对话已处理此请求。' : '消息和所选模型已在原对话确认。', temporary: true });
      }
      void read();
    });

  const reconcile = useCallback((op: AntigravityOperation) => {
    const slot = operationSlot(op.mode);
    const current = pendingRef.current[slot];
    if (!current || current.id !== op.opId || op.provider !== 'antigravity' || op.conversationId !== conversationId || current.mode !== op.mode) return;
    if (op.status === 'applied' || op.status === 'failed' || op.status === 'state_changed') {
      if (slot !== 'stop') {
        if (op.status === 'applied' && draft.get().text.trim() === current.text) draft.edit('');
        draft.acknowledge();
      }
      remember(slot);
      setNotice({ text: resultNotice(op), temporary: op.status === 'applied' });
      void read();
    } else if (!((current.status === 'accepted' || current.status === 'unknown') && op.status === 'pending')
      && !(current.status === 'unknown' && op.status === 'accepted')
      && (!current.submitted || current.status !== op.status)) {
      remember(slot, { ...current, status: op.status, submitted: true });
    }
  }, [conversationId, draft, read, remember]);

  useEffect(() => {
    if (!notice?.temporary) return;
    const timeout = window.setTimeout(() => {
      setNotice(current => current === notice ? undefined : current);
    }, 4500);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  useEffect(() => {
    const token = Symbol();
    lifetime.current = token;
    usageTrigger.current = undefined;
    unsupportedUsage.current = false;
    if (canRead) void read();
    else setVerified(false);
    const unsubscribe = conversationEvents(channel, event => {
      if (event.conversationId !== conversationId) return;
      stateRevision.current++;
      setSession(event);
      if (event.historyChanged) void read();
    }, reconcile);
    let lastCheck = Date.now();
    const fallback = connected ? window.setInterval(() => {
      const now = Date.now();
      if (!document.hidden && !request.current && now - lastCheck >= (runningState.current ? 2000 : 7000)) {
        lastCheck = now;
        void read();
      }
    }, 1000) : undefined;
    return () => {
      lifetime.current = Symbol(); request.current = undefined; usageRequest.current = undefined;
      unsubscribe(); window.clearInterval(fallback);
    };
  }, [channel, connected, conversationId, read, reconcile, canRead]);

  const hasPending = operationSlots.some(slot => pending[slot]);
  useEffect(() => {
    if (!connected || !hasPending) return;
    let live = true;
    const checking = new Set<string>();
    const check = async (slot: OperationSlot) => {
      const last = pendingRef.current[slot];
      if (!last || checking.has(last.id)) return;
      checking.add(last.id);
      // Queued messages wait for the original run (up to 30 minutes), rather than
      // timing out on the short confirmation window of an ordinary send.
      const timeout = last.mode === 'queue' ? 30 * 60_000
        : last.mode === 'stop_next' || last.mode === 'steer' ? 90_000 : 45_000;
      if (last.status !== 'unknown' && Date.now() - last.since > timeout) {
        remember(slot, { ...last, status: 'unknown' });
        void read();
      }
      try {
        const op = await gateway.getAntigravityOperation({ gateway: origin, opId: last.id });
        if (live) reconcile(op);
      } catch (failure) {
        const latest = pendingRef.current[slot];
        if (live && latest?.id === last.id && (failure as AntigravityGatewayError).data?.httpStatus === 404) {
          remember(slot, { ...latest, status: 'unknown' });
        }
      } finally { checking.delete(last.id); }
    };
    const timer = window.setInterval(() => { for (const slot of operationSlots) void check(slot); }, 1800);
    return () => { live = false; window.clearInterval(timer); };
  }, [connected, origin, hasPending, read, reconcile, remember]);

  const nativeState = control.snapshot?.runState;
  const effectiveState = nativeState && nativeState !== 'unknown' ? nativeState : session?.status;
  const waiting = effectiveState === 'waiting';
  const running = effectiveState === 'running';
  const runningRevision = running && session?.status === 'running' ? session.revision : null;
  const canSteer = Boolean(canWrite && status?.capabilities.steer && runningRevision && session?.canSteer);
  const canQueue = Boolean(write && status?.capabilities.queue && runningRevision && session?.canQueue);
  const canStopNext = Boolean(canWrite && status?.capabilities.stopNext && runningRevision && session?.canStopNext);
  const canStopImmediate = Boolean(status?.capabilities.stop && control.snapshot?.canStop);
  const catalogue = control.snapshot?.models ?? [];
  const controlModels = status?.capabilities.setModel ? catalogue : [];
  const nextModel = controlModels.find(model => model.id === nextModelId);
  const observedModelId = lastInvocation?.model;
  const currentModelId = control.snapshot?.currentModel?.id ?? observedModelId;
  const currentModelLabel = control.snapshot?.currentModel?.label ??
    (observedModelId ? antigravityObservedModelLabel(observedModelId, catalogue) : undefined);
  const modelLabel = nextModel?.label ?? currentModelLabel ?? '模型未知';
  const nativeRequests = status?.capabilities.approve ? control.snapshot?.requests : undefined;
  const canSendIdle = write && session?.status === 'idle' && Boolean(session.revision);
  const isIdle = session?.status === 'idle' || session?.status === 'unknown';
  const canSendNative = write && status?.capabilities.nativeSend === true && isIdle &&
    session.revision === null && session.nativeRevision === conversationId;
  const verifiedIdleModel = write && status?.capabilities.setModel && nativeState === 'idle' && !waiting &&
    !canSendIdle && !canSendNative ? control.snapshot?.currentModel : undefined;
  const queueBusy = Boolean(pending.queue && (!pending.queue.submitted || pending.queue.status === 'unknown'));
  const stopBlocked = control.working || control.uncertain || Boolean(pending.stop) ||
    !canStopImmediate && Boolean(current.working || current.uncertain || pending.message || queueBusy);
  const stopUnavailable = control.snapshot?.stopUnavailable;
  const stopHint = (running || waiting) && status?.capabilities.stop && !canStopImmediate
    ? stopUnavailable === 'test_scope_only' ? '此对话请在电脑上立即停止。'
      : stopUnavailable === 'cancelling' ? 'Antigravity 正在停止当前执行。'
        : '电脑尚未确认当前执行轮次，暂时无法立即停止。'
    : canStopImmediate && stopBlocked ? '正在核对上一次控制操作。' : undefined;

  const submit = async (mode: AntigravityOperation['mode'], revision: string, text = '') => {
    if (!connected || !verified) return;
    const action = draft.begin();
    if (!action) return;
    const life = lifetime.current;
    const slot = operationSlot(mode);
    const op: Pending = { id: crypto.randomUUID(), text, mode, status: 'pending', since: Date.now() };
    remember(slot, op);
    setNotice(undefined);
    try {
      const target = { gateway: origin, conversationId, opId: op.id, revision };
      const receipt = mode === 'stop_next' ? await gateway.stopAntigravityNext(target)
        : await gateway.sendAntigravityMessage({ ...target, mode, text });
      if (lifetime.current === life) reconcile(receipt);
    } catch (failure) {
      const reason = failure as AntigravityGatewayError;
      if (lifetime.current === life && pendingRef.current[slot]?.id === op.id) {
        remember(slot, reason.data?.definite ? undefined : { ...op, status: 'unknown' });
        setNotice({ text: reason.message || pendingNotice({ ...op, status: 'unknown' }) });
        void read();
      }
    } finally { action.finish(); }
  };

  const actions: ChatActions = {
    stop() {
      if (!connected || !verified || stopBlocked || pendingRef.current.stop) return;
      if (canStopImmediate) {
        setNotice(undefined);
        void control.submit({ action: 'stop' })
          .catch(error => setNotice({ text: error instanceof Error ? error.message : '停止结果未确认。' }));
      } else if (canStopNext && runningRevision) void submit('stop_next', runningRevision);
    },
    answer() {},
    selectNextModel: controlModels.length ? id => {
      if (id === '' || controlModels.some(model => model.id === id)) setNextModelId(id === currentModelId ? '' : id);
    } : undefined,
    respond: nativeRequests?.length ? async (id, result) => {
      if (!nativeRequests.some(request => request.requestId === id)) {
        throw new Error('这条请求已变化，请重新读取。');
      }
      setNotice(undefined);
      await control.submit({ action: 'respond', requestId: id, result });
    } : undefined,
    loadOlder() { if (cursor) void read(cursor); },
    refresh() { void read(); if (controlEnabled) control.reread(); },
    draftChanged: draft.edit,
    acknowledgeDraft() {
      for (const slot of operationSlots) if (pendingRef.current[slot]?.status === 'unknown') remember(slot);
      draft.acknowledge();
      if (control.uncertain) control.acknowledge();
      setNotice(undefined);
    },
    async send(text, mode) {
      const clean = text.trim();
      if (!connected || !verified || !clean || pendingRef.current.message || pendingRef.current.stop || queueBusy ||
          current.uncertain || control.uncertain || control.working) return false;
      if (mode === 'queue' && (pendingRef.current.queue || session?.queuedOperation)) return false;
      if ((nextModelId || verifiedIdleModel) && mode === 'idle') {
        const selectedModel = nextModelId ? nextModel : verifiedIdleModel;
        if (!selectedModel || waiting || running) {
          throw new Error('请在原对话空闲时重新确认下一轮模型，草稿已保留。');
        }
        const action = draft.begin();
        if (!action) return false;
        setNotice(undefined);
        try { await control.submit({ action: 'send_model', model: selectedModel.id, text: clean }); }
        finally { action.finish(); }
        return false;
      }
      const sendMode = mode === 'idle' && canSendNative ? 'native'
        : mode === 'idle' && canSendIdle ? 'idle'
        : mode === 'steer' && canSteer ? 'steer' : mode === 'queue' && canQueue ? 'queue' : undefined;
      const targetRevision = sendMode === 'native' ? session?.nativeRevision : session?.revision;
      if (!sendMode || !targetRevision) {
        if (mode === 'idle' && write && isIdle) {
          setNotice({ text: '暂时无法确认 Antigravity 当前会话。草稿已保留，请刷新后再发。' });
          void read();
        }
        return false;
      }
      await submit(sendMode, targetRevision, clean);
      return false;
    },
  };

  const unsettled = operationSlots.map(slot => pending[slot]).filter((op): op is Pending => Boolean(op));
  const localQueue = pending.queue;
  const gatewayQueue = session?.queuedOperation;
  const queueStatus = localQueue?.status === 'unknown' ? 'unknown'
    : localQueue?.status === 'accepted' ? 'accepted'
    : localQueue?.submitted || gatewayQueue?.opId === localQueue?.id ? 'queued' : 'submitting';
  const pendingQueue: ChatModel['pendingQueue'] = localQueue
    ? { id: localQueue.id, status: queueStatus, text: localQueue.text }
    : gatewayQueue ? { id: gatewayQueue.opId, status: 'queued' } : undefined;
  const lastEvent = running ? session?.runtime?.lastEvent : undefined;
  const stepIndex = lastEvent?.stepIndex;
  const stepLabel = lastEvent?.kind === 'tool' ? '正在执行工具' : lastEvent?.kind === 'step' ? '正在处理任务'
    : lastEvent?.kind === 'stopped' ? '后台仍在运行' : '正在开始任务';
  const runningStep = lastEvent ? { label: stepLabel,
    ...(typeof stepIndex === 'number' && Number.isSafeInteger(stepIndex) && stepIndex >= 0
      ? { detail: '步骤 ' + (stepIndex + 1) } : {}) } : undefined;
  const runningSince = running && session?.runtime?.startedAt ? Date.parse(session.runtime.startedAt) || undefined : undefined;
  const activeNotices = [notice?.text, control.accepted ? '已受理，正在核对 Antigravity 原对话。'
    : control.checkingPrevious ? '正在核对 Antigravity 原对话。' : undefined,
    ...unsettled.filter(op => op.mode !== 'queue' || op.status === 'unknown').map(pendingNotice)].filter(Boolean).join(' ');
  return { actions, chat: {
    thread: { ...thread, state: effectiveState === 'unknown' ? 'idle' : effectiveState ?? thread.state },
    messages, running,
    requests: [], nativeRequests, hasOlder: !!cursor, loadingOlder: loading && loaded, loading: loading && !loaded, runningSince, runningStep, pendingQueue,
    ready: connected && verified, steerLabel: '下一步引导', stopLabel: canStopImmediate ? '立即停止' : '下一步停止',
    stopBlocked, stopHint, lastInvocation, accountQuota, model: modelLabel,
    nextModel: controlModels.length ? { label: modelLabel, selected: nextModelId || currentModelId || '',
      options: [...(controlModels.some(model => model.id === currentModelId) ? [] : [{ id: '', label: currentModelLabel ?? '会话当前模型' }]),
        ...controlModels] } : undefined,
    draft: current.text, working: current.working || control.working ||
      unsettled.some(op => op.status !== 'unknown' && (op.mode !== 'queue' || !op.submitted)),
    uncertain: current.uncertain || control.uncertain || unsettled.some(op => op.status === 'unknown'),
    capabilities: { send: !waiting && Boolean(!running && (canSendIdle || canSendNative || verifiedIdleModel) || canSteer || canQueue), steer: canSteer, queue: canQueue,
      stop: canStopImmediate || canStopNext, approve: Boolean(nativeRequests?.length) },
    error, notice: activeNotices || (running && !canSteer && !canQueue ? '当前任务暂时无法接收补充指令。' : undefined),
  } };
}
