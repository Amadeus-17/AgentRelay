import { providerImages } from './provider-images';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { idleSendRoute } from './antigravity-send';
import { waitForInterrupt } from './interrupt';
import { sidePaneFor } from './antigravity-side-pane';
import { antigravityMessageProjection, antigravitySystemNote } from './antigravity-text';
import { reconcileAntigravityHistory } from './antigravity-history-window';
import { HistoryPagination } from './history-pagination';
import { parseAntigravityQuota } from './antigravity-quota';
import { useAntigravityControl } from './antigravity-control';
import { antigravityObservedModelLabel, useAntigravityModelSettings } from './antigravity-models';
import type { CodexChannel } from './codex-channel';
import { openCodexDraft } from './codex-drafts';
import { conversationKey, type ConversationRef } from './conversation-ref';
import { gateway, type AntigravityConversation, type AntigravityConversationState, type AntigravityGatewayError,
  type AntigravityOperation, type AntigravityStatus } from './gateway';
import type { ChatActions, ChatMessageModel, ChatModel, ThreadSummaryModel } from './ui/types';

export { antigravityRow } from './antigravity-side-pane';

export function antigravityRunState(session?: AntigravityConversationState, nativeState?: AntigravityConversationState['status']) {
  const backgroundWaiting = session?.status === 'running' && session.runtime?.lastEvent?.kind === 'stopped';
  const effectiveState = nativeState === 'waiting' || (session?.status === 'waiting' && nativeState !== 'idle') ? 'waiting'
    : nativeState === 'running' ? 'running'
    : backgroundWaiting ? 'running'
    : nativeState && nativeState !== 'unknown' ? nativeState : session?.status;
  const running = effectiveState === 'running';
  const waitingKind = session?.runtime?.waitingKind;
  const lastEvent = running ? session?.runtime?.lastEvent : undefined;
  const stepIndex = lastEvent?.stepIndex;
  const stepLabel = lastEvent?.kind === 'tool' ? '正在执行工具' : lastEvent?.kind === 'step' ? '正在处理任务'
    : lastEvent?.kind === 'stopped' ? (waitingKind === 'timer' ? '定时器等待中' : '后台仍在运行') : '正在开始任务';
  const runningStep = lastEvent ? { label: stepLabel,
    ...(typeof stepIndex === 'number' && Number.isSafeInteger(stepIndex) && stepIndex >= 0
      ? { detail: '步骤 ' + (stepIndex + 1) } : {}) } : undefined;
  const passiveNotice = backgroundWaiting && waitingKind === 'timer' ? '当前对话处于定时器等待中，全部输出完成后会自动提示。'
    : backgroundWaiting ? '当前对话仍有后台任务在运行，全部输出完成后会自动提示。'
    : '当前任务暂时无法接收补充指令。';
  return { effectiveState, running, waiting: effectiveState === 'waiting', backgroundWaiting, runningStep, passiveNotice };
}

export function canContinueWait(backgroundWaiting: boolean, write: boolean, waiting: boolean,
  nativeState: string | undefined, action: string | undefined, setModel = false) {
  if (!backgroundWaiting || !write || waiting) return false;
  if (nativeState === 'idle') return action === 'send_model' || setModel;
  return nativeState === undefined && setModel;
}

export function antigravitySendOptions(canSteer: boolean, canInterruptWait: boolean, canQueue: boolean) {
  return {
    steer: canSteer || canInterruptWait, queue: canQueue,
    steerLabel: canInterruptWait && !canSteer ? '立即发送并继续' : '下一步引导',
  };
}

type ProviderState = AntigravityStatus['status'] | 'old-gateway' | 'checking' | 'disconnected';
const statusLabels: Record<ProviderState, string> = {
  ready: '已连接', offline: '桌面离线', unconfigured: '项目未启用',
  'old-gateway': '网关待升级', checking: '正在检查', disconnected: '未连接',
};
const changed = 'provider/antigravity/conversation/changed';
const operationChanged = 'provider/antigravity/operation/changed';
const catalogueChanged = 'provider/antigravity/catalogue/changed';
type StateEvent = AntigravityConversationState & {
  provider: 'antigravity'; conversationId: string; historyChanged?: boolean; updatedAt?: string;
  isSide?: boolean; parentId?: string;
};
type EventListener = Parameters<CodexChannel['subscribe']>[0];

// Apply the same deltas to live rows and to snapshots that were in flight when the events arrived.
function updateSides<T extends Pick<AntigravityConversation, 'sideConversations'>>(row: T, changes: ReadonlyMap<string, StateEvent>): T {
  if (!row.sideConversations?.some(item => changes.has(item.id))) return row;
  return { ...row, sideConversations: row.sideConversations.map(item => {
    const event = changes.get(item.id);
    if (!event) return item;
    // Keep the list label separate from the notification's prefixed title.
    return { ...item, status: event.status === 'unknown' ? 'idle' : event.status,
      updatedAt: event.runtime?.lastEvent?.at ?? event.updatedAt ?? new Date().toISOString() };
  }) };
}

function updateRow(row: AntigravityConversation, changes: ReadonlyMap<string, StateEvent>) {
  const event = changes.get(row.id);
  return updateSides(event ? { ...row, ...event } : row, changes);
}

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
        for (const row of incoming) merged.set(row.id, updateRow(row, deltas));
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
    const timer = window.setInterval(() => { if (!document.hidden) void check(() => valid); }, 8_000);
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
    setCursor(null);
    setError('');
  }, [canList, origin]);

  const needsListRefresh = useEffectEvent((event: StateEvent) => {
    if (event.isSide) return !rows.some(row => (!event.parentId || row.id === event.parentId)
      && row.sideConversations?.some(item => item.id === event.conversationId));
    return event.historyChanged || !rows.some(row => row.id === event.conversationId);
  });

  useEffect(() => {
    if (!connected || !origin || !canList) return;
    let debounce: number | undefined;
    const schedule = () => {
      // Throttle continuous discovery events rather than waiting for the entire scan to stop.
      if (debounce !== undefined) return;
      debounce = window.setTimeout(() => { debounce = undefined; void read(); }, 100);
    };
    const unsubscribe = conversationEvents(channel, event => {
      if (current.current) pendingChanges.current.set(event.conversationId, event);
      const changes = new Map([[event.conversationId, event]]);
      setRows(rows => rows.map(row => updateRow(row, changes)));
      if (needsListRefresh(event)) schedule();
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

type Pending = { imageIds?: string[]; id: string; text: string; draftText?: string; draftRevision?: number; mode: AntigravityOperation['mode']; status: AntigravityOperation['status']; since: number; submitted?: boolean };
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

function imagesAccepted(op: AntigravityOperation) {
  return op.status === 'applied' || (op.mode === 'queue' && op.status === 'pending');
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
    return '';
  }
  if (op.mode === 'stop_next') return op.status === 'state_changed' ? '电脑上的任务已变化，停止未执行。'
    : '桌面未能执行下一步停止。';
  return op.status === 'state_changed' ? '电脑上的任务已变化，草稿已保留。' : '桌面未能处理这条消息，草稿已保留。';
}

export function matchesSubmittedDraft(
  draftText: string,
  draftRevision: number,
  expected?: { text?: string; draftText?: string; draftRevision?: number },
): boolean {
  const trimmed = draftText.trim();
  if (!trimmed || !expected) return false;
  if (expected.draftRevision !== undefined) {
    if (draftRevision === expected.draftRevision) return true;
    // After a WebView reload editRevision resets to 0; fall back to exact text match only when unedited.
    if (draftRevision !== 0) return false;
  }
  return trimmed === expected.text?.trim()
    || (expected.draftText !== undefined && trimmed === expected.draftText.trim());
}

export function shouldHideSubmittedDraft(
  draftText: string,
  draftRevision: number,
  pendingSend?: { status: string; text?: string; draftText?: string; draftRevision?: number },
): boolean {
  if (!pendingSend || pendingSend.status !== 'accepted') return false;
  return matchesSubmittedDraft(draftText, draftRevision, pendingSend);
}

export function useAntigravityConversation(ref: ConversationRef, thread: ThreadSummaryModel, connected: boolean,
  status: AntigravityStatus | undefined, channel: CodexChannel): { chat: ChatModel; actions: ChatActions } {
  const { gateway: origin, conversationId } = ref;
  const draft = useMemo(() => openCodexDraft(origin, conversationId, 'antigravity'), [origin, conversationId]);
  const current = useSyncExternalStore(draft.subscribe, draft.get);
  const photos = providerImages(draft, origin, conversationId, 'antigravity');
  const [sideContext, setSideContext] = useState<import('./gateway').AntigravitySideContext>();
  const pendingSideChanges = useRef(new Map<string, StateEvent>());
  const [session, setSession] = useState<AntigravityConversationState>();
  const runningState = useRef(false);
  runningState.current = session?.status === 'running';
  const [messages, setMessages] = useState<ChatMessageModel[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState('');
  const [sendFailed, setSendFailed] = useState(false);
  const [notice, setNotice] = useState<{ text: string; temporary?: boolean }>();
  const [pending, setPending] = useState(() => ({ message: loadPending(ref, 'message'), queue: loadPending(ref, 'queue'), stop: loadPending(ref, 'stop') }));
  const pendingRef = useRef(pending);
  const stateRevision = useRef(0);
  const queueMutation = useRef(0);
  const lifetime = useRef(Symbol());
  const request = useRef<symbol | undefined>(undefined);
  const refreshAgain = useRef(false);
  const notFoundRetries = useRef(0);
  const notFoundTimer = useRef<number | undefined>(undefined);
  const loadedRef = useRef(false);
  loadedRef.current = loaded;
  const pagination = useRef(new HistoryPagination());
  useEffect(() => { pagination.current.reset(); }, [origin, conversationId]);
  const [metrics, setMetrics] = useState<Pick<ChatModel, 'contextUsage' | 'tokensPerSecond'>>({});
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
      setMetrics({ contextUsage: result.contextUsage ?? undefined, tokensPerSecond: result.tokensPerSecond ?? undefined });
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
    if (!canRead || (before && !pagination.current.accepts(before))) return;
    if (request.current) { if (!before) refreshAgain.current = true; return; }
    const token = Symbol();
    request.current = token;
    const revision = stateRevision.current;
    const anchor = before ? pagination.current.anchor : undefined;
    pendingSideChanges.current.clear();
    setLoading(true);
    try {
      const page = await gateway.readAntigravityMessages({ gateway: origin, conversationId, before, limit: 40 });
      if (request.current !== token) return;
      if (page.conversationId !== conversationId || page.provider !== 'antigravity') throw new Error('对话已变化，请重新打开。');
      if (!before) setSideContext(page.sideContext && updateSides(page.sideContext, pendingSideChanges.current));
      if (stateRevision.current === revision && !before) setSession(page);
      const incoming = page.items.flatMap<ChatMessageModel>(item => {
        const at = item.createdAt ? Date.parse(item.createdAt) || undefined : undefined;
        if (item.kind === 'systemNote') {
          const text = antigravitySystemNote(item.text);
          return text ? [{ key: item.id, kind: 'system', text, at }] : [];
        }
        if (item.kind === 'thinking') {
          const summary = item.text.trim().split('\n', 1)[0]?.replace(/^\*\*(.*?)\*\*$/, '$1');
          return item.text.trim() ? [{ key: item.id, kind: 'thinking', text: item.text, commandPreview: summary?.slice(0, 140), at }] : [];
        }
        if (item.kind === 'activity') {
          return [{ key: item.id, kind: 'activity', label: item.label ?? '工具调用', text: item.text,
            commandPreview: item.text.slice(0, 140), detailText: item.detailText, at }];
        }
        const { text, model } = antigravityMessageProjection(item.kind, item.text);
        // A stopped turn can leave an assistant entry with no text; showing it would leave a bare "ANTIGRAVITY" label.
        const shown = text !== undefined && (item.kind !== 'assistant' || text.trim() !== '');
        return [
          ...(model ? [{ key: item.id + ':model-change', kind: 'system' as const, text: '模型切换为 ' + model, at }] : []),
          ...(shown ? [{ key: item.id, kind: item.kind, text, at }] : []),
        ];
      });
      setMessages(old => reconcileAntigravityHistory(old, incoming, Boolean(before), anchor));
      pagination.current.accept(incoming.map(item => item.key), before, page.nextCursor ?? null, !loadedRef.current && !before);
      setCursor(pagination.current.cursor);
      setError('');
      notFoundRetries.current = 0;
      window.clearTimeout(notFoundTimer.current);
      notFoundTimer.current = undefined;
      setLoaded(true);
      if (!before) {
        setVerified(true);
        void readUsage(page.items.at(-1)?.id ?? '');
      }
    } catch (failure) {
      if (request.current === token) {
        const httpStatus = (failure as AntigravityGatewayError)?.data?.httpStatus;
        if (!before && !loadedRef.current && httpStatus === 404 && notFoundRetries.current < 4) {
          notFoundRetries.current += 1;
          setError('');
          window.clearTimeout(notFoundTimer.current);
          notFoundTimer.current = window.setTimeout(() => {
            notFoundTimer.current = undefined;
            void read();
          }, 600);
        } else {
          setError((failure as Error).message || '暂时无法读取对话。');
        }
      }
    } finally {
      if (request.current === token) {
        request.current = undefined;
        setLoading(false);
        if (refreshAgain.current) { refreshAgain.current = false; void read(); }
      }
    }
  }, [canRead, origin, conversationId, readUsage]);

  const clearSubmittedDraft = useCallback((expectedText?: string, expectedDraftText?: string, expectedRevision?: number) => {
    const state = draft.get();
    if (matchesSubmittedDraft(state.text, draft.revision(), {
      text: expectedText, draftText: expectedDraftText, draftRevision: expectedRevision,
    })) {
      draft.edit('');
    }
  }, [draft]);

  const stopResult = useRef<AntigravityOperation['status'] | undefined>(undefined);
  const idleSend = useRef<ChatActions['send'] | undefined>(undefined);
  const pollControlPending = connected && status?.capabilities.conversationControl === true;
  const control = useAntigravityControl(origin, conversationId, session?.revision ?? session?.nativeRevision ?? conversationId,
    controlEnabled, watchControl, draft.confirmImages, (operation, receipt) => {
      if (operation.action === 'stop') stopResult.current = receipt.status;
      if (operation.action === 'send_model') {
        setSendFailed(receipt.status !== 'applied');
        draft.acknowledge();
      }
      if (receipt.status !== 'applied') {
        setNotice({ text: receipt.status === 'state_changed' ? '原对话状态已变化，请核对后再操作。' : 'Antigravity 未能处理此操作。' });
      } else {
        if (operation.action === 'send_model') {
          clearSubmittedDraft(operation.text, operation.draftText, operation.draftRevision);
          setNextModelId('');
          usageTrigger.current = undefined;
        }
        setNotice(operation.action === 'send_model' ? undefined : { text: operation.action === 'stop' ? '原任务已停止。' : '原对话已处理此请求。', temporary: true });
      }
      void read();
    }, operation => {
      if (operation.action === 'send_model') {
        clearSubmittedDraft(operation.text, operation.draftText, operation.draftRevision);
        draft.acknowledge();
      }
    }, pollControlPending);

  const previousTail = useRef<ChatMessageModel[]>([]);
  useEffect(() => {
    const before = previousTail.current;
    const recentUsers = messages.filter(m => m.kind === 'user').slice(-3);
    const tail = [...new Set([...messages.slice(-12), ...recentUsers])];
    previousTail.current = tail;
    const modelSend = control.pending?.action === 'send_model' && control.pending.text ? control.pending : undefined;
    const send = modelSend ?? (pending.message?.mode !== 'stop_next' ? pending.message : undefined);
    const text = send?.text?.trim();
    const rawDraftText = send?.draftText?.trim();
    const matchesUserRow = (msg: ChatMessageModel) => {
      if (msg.kind !== 'user' || before.includes(msg)) return false;
      // On initial remount (before is empty), require a fresh timestamp to avoid matching an older identical prompt.
      if (!before.length && !msg.at) return false;
      if (msg.at && msg.at < send!.since - 10_000) return false;
      const body = msg.text.trim();
      return body === text
        || (Boolean(send?.imageIds?.length) && Boolean(text) && body.startsWith(text!))
        || (Boolean(rawDraftText) && body === rawDraftText);
    };
    // Confirm strictly by newly arrived user history row (never by session.status === 'running'
    // heuristic, which can falsely confirm a rejected steer while an earlier turn is still running).
    if (!send || !text || !tail.some(matchesUserRow)) return;
    if (modelSend) {
      control.acknowledge();
      setNextModelId('');
      usageTrigger.current = undefined;
    } else {
      remember('message');
    }
    clearSubmittedDraft(text, rawDraftText, send.draftRevision);
    draft.confirmImages(send.imageIds);
    draft.acknowledge();
    setSendFailed(false);
    setNotice(undefined);
  }, [messages, control.pending, control.acknowledge, pending.message, draft, remember, clearSubmittedDraft]);

  const reconcile = useCallback((op: AntigravityOperation) => {
    const slot = operationSlot(op.mode);
    const current = pendingRef.current[slot];
    if (!current || current.id !== op.opId || op.provider !== 'antigravity' || op.conversationId !== conversationId || current.mode !== op.mode) return;
    if (imagesAccepted(op)) draft.confirmImages(current.imageIds);
    if (op.status === 'applied' || op.status === 'failed' || op.status === 'state_changed') {
      if (slot === 'message') setSendFailed(op.status !== 'applied');
      if (slot !== 'stop') {
        if (op.status === 'applied') clearSubmittedDraft(current.text, current.draftText, current.draftRevision);
        if (op.mode === 'queue' && op.status !== 'applied' && current.text && !draft.get().text.trim()) {
          draft.edit(current.text);
        }
        draft.acknowledge();
      }
      remember(slot);
      const text = resultNotice(op);
      setNotice(text ? { text, temporary: op.status === 'applied' } : undefined);
      void read();
    } else if (!((current.status === 'accepted' || current.status === 'unknown') && op.status === 'pending')
      && !(current.status === 'unknown' && op.status === 'accepted')
      && (!current.submitted || current.status !== op.status)) {
      remember(slot, { ...current, status: op.status, submitted: true });
    }
  }, [conversationId, draft, read, remember, clearSubmittedDraft]);

  useEffect(() => {
    if (!notice?.temporary) return;
    const timeout = window.setTimeout(() => {
      setNotice(current => current === notice ? undefined : current);
    }, 4500);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  // An open chat also has a history-provided side list, including when opened directly from a notification.
  const updateSideContext = useEffectEvent((event: StateEvent) => {
    if (request.current) pendingSideChanges.current.set(event.conversationId, event);
    if (sideContext?.sideConversations.some(item => item.id === event.conversationId)) {
      const changes = new Map([[event.conversationId, event]]);
      setSideContext(context => context && updateSides(context, changes));
    } else if (event.isSide && event.parentId === (sideContext?.parentId ?? conversationId)) {
      void read();
    }
  });

  useEffect(() => {
    const token = Symbol();
    lifetime.current = token;
    usageTrigger.current = undefined;
    unsupportedUsage.current = false;
    if (canRead) void read();
    else setVerified(false);
    const unsubscribe = conversationEvents(channel, event => {
      updateSideContext(event);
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
      notFoundRetries.current = 0; window.clearTimeout(notFoundTimer.current); notFoundTimer.current = undefined;
      unsubscribe(); window.clearInterval(fallback);
    };
  }, [channel, connected, conversationId, read, reconcile, canRead]);

  useEffect(() => {
    if (!connected) return;
    let live = true;
    const timers = new Map<OperationSlot, number>();
    const check = async (slot: OperationSlot) => {
      const last = pendingRef.current[slot];
      if (!last) return;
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
        if (live && latest?.submitted && latest.id === last.id && (failure as AntigravityGatewayError).data?.httpStatus === 404) {
          remember(slot, { ...latest, status: 'unknown' });
        }
      }
      if (live) schedule(slot);
    };
    function schedule(slot: OperationSlot) {
      const op = pendingRef.current[slot];
      if (!op) return;
      const delay = op.status === 'unknown' ? 12_000 : Date.now() - op.since < 5000 ? 450 : 1800;
      timers.set(slot, window.setTimeout(() => void check(slot), delay));
    }
    operationSlots.forEach(schedule);
    return () => { live = false; timers.forEach(timer => window.clearTimeout(timer)); };
  }, [connected, origin, pending, read, reconcile, remember]);

  const { effectiveState, running, waiting, backgroundWaiting, runningStep, passiveNotice } = antigravityRunState(session, control.snapshot?.runState);
  const runningRevision = running && session?.status === 'running' ? session.revision : null;
  const canSteer = Boolean(canWrite && status?.capabilities.steer && runningRevision && session?.canSteer);
  const confirmingSend = Boolean(pending.message || (control.working && control.pending?.action === 'send_model'));
  const canQueue = Boolean(write && (session?.canQueue || confirmingSend));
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
  const modelSettings = useAntigravityModelSettings(controlModels, nextModelId || currentModelId || '',
    id => setNextModelId(id === currentModelId ? '' : id), currentModelLabel);
  const nativeRequests = status?.capabilities.approve ? control.snapshot?.requests : undefined;
  const canSendIdle = write && session?.status === 'idle' && Boolean(session.revision);
  const isIdle = session?.status === 'idle' || session?.status === 'unknown';
  const canSendNative = write && status?.capabilities.nativeSend === true && isIdle &&
    session.revision === null && session.nativeRevision === conversationId;
  const idleRoute = idleSendRoute({
    nextModelId, observedModelId, snapshot: control.snapshot ?? undefined,
    setModel: status?.capabilities.setModel === true, canSendNative, canSendIdle,
  });
  const queued = Boolean(pending.queue || session?.queuedOperation || session?.queuedMessages?.length);
  const canInterruptWait = canContinueWait(backgroundWaiting, Boolean(write), waiting,
    control.snapshot?.runState, idleRoute?.action, status?.capabilities.setModel === true);
  const queueBusy = Boolean(pending.queue && (!pending.queue.submitted || pending.queue.status === 'unknown'));
  const stopBlocked = control.working || control.uncertain || Boolean(pending.stop) ||
    !canStopImmediate && Boolean(current.working || current.uncertain || pending.message || queueBusy);
  const stopUnavailable = control.snapshot?.stopUnavailable;
  const stopHint = (running && !backgroundWaiting && !canInterruptWait || waiting) && status?.capabilities.stop && !canStopImmediate
    ? stopUnavailable === 'test_scope_only' ? '此对话请在电脑上立即停止。'
      : stopUnavailable === 'cancelling' ? 'Antigravity 正在停止当前执行。'
        : '电脑尚未确认当前执行轮次，暂时无法立即停止。'
    : canStopImmediate && stopBlocked && !confirmingSend ? '正在核对上一次控制操作。' : undefined;

  const submit = async (mode: AntigravityOperation['mode'], revision: string, text = '') => {
    if (!connected || !verified) return;
    const action = draft.begin();
    if (!action) return;
    const life = lifetime.current;
    const slot = operationSlot(mode);
    // Freeze draft snapshot BEFORE any async upload so concurrent edits are never clobbered.
    const snapshot = draft.get();
    const rawDraftText = slot === 'stop' ? undefined : snapshot.text.trim();
    const draftRevision = slot === 'stop' ? undefined : draft.revision();
    const imageIds = slot === 'stop' ? undefined : snapshot.images?.map(image => image.id);
    let prompt = text;
    if (imageIds?.length) {
      try {
        prompt = await photos.prompt(text);
        if (lifetime.current !== life) throw Error('对话已切换，草稿已保留。');
      } catch (error) { action.finish(); throw error; }
    }
    const op: Pending = {
      id: crypto.randomUUID(), text,
      ...(rawDraftText !== undefined ? { draftText: rawDraftText } : {}),
      ...(draftRevision !== undefined ? { draftRevision } : {}),
      imageIds, mode, status: 'pending', since: Date.now(),
    };
    remember(slot, op);
    setNotice(undefined);
    try {
      const target = { gateway: origin, conversationId, opId: op.id, revision };
      const receipt = mode === 'stop_next' ? await gateway.stopAntigravityNext(target)
        : await gateway.sendAntigravityMessage({ ...target, mode, text: prompt });
      if (lifetime.current === life) reconcile(receipt);
      else if (receipt.provider === 'antigravity' && receipt.opId === op.id && receipt.conversationId === conversationId &&
          receipt.mode === mode) {
        if (imagesAccepted(receipt)) draft.confirmImages(imageIds);
        try {
          const key = pendingKey(ref, slot);
          const stored = localStorage.getItem(key);
          const same = stored ? JSON.parse(stored)?.id === op.id : false;
          if (receipt.status === 'applied') {
            if (slot !== 'stop') {
              clearSubmittedDraft(text, rawDraftText, draftRevision);
              draft.acknowledge();
            }
            if (same) localStorage.removeItem(key);
          } else if (receipt.status === 'failed' || receipt.status === 'state_changed') {
            if (same) localStorage.removeItem(key);
          } else if (receipt.status === 'accepted' && same) {
            localStorage.setItem(key, JSON.stringify({ ...op, status: 'accepted', submitted: true }));
          }
        } catch { /* Ignore storage errors after unmount. */ }
      }
    } catch (failure) {
      const reason = failure as AntigravityGatewayError;
      if (lifetime.current === life && pendingRef.current[slot]?.id === op.id) {
        if (slot === 'message') setSendFailed(true);
        remember(slot, reason.data?.definite ? undefined : { ...op, status: 'unknown' });
        setNotice({ text: reason.message || pendingNotice({ ...op, status: 'unknown' }) });
        void read();
      }
    } finally { action.finish(); }
  };

  const actions: ChatActions = {
    interruptAndSend: running && canStopImmediate && write ? async text => {
      const clean = text.trim();
      if (!verified || !connected || stopBlocked || current.uncertain || pendingRef.current.message || queueBusy ||
          (!clean && !current.images?.length)) throw new Error('原对话暂时无法打断，草稿已保留。');
      const lock = draft.begin(draft.get().text || text);
      if (!lock) throw new Error('请等待上次操作完成。');
      const life = lifetime.current;
      stopResult.current = undefined;
      setSendFailed(false);
      setNotice({ text: '正在停止当前任务，确认后发送…' });
      let send: ChatActions['send'];
      try {
        // The existing control poller validates the operation ID. Only a confirmed cancellation
        // and a fresh idle snapshot can supply the next revision and model for the send.
        send = await waitForInterrupt(control.submit({ action: 'stop' }), () => {
          if (lifetime.current !== life) throw new Error('连接或对话已切换，草稿已保留。');
          if (!stopResult.current) return;
          if (stopResult.current !== 'applied') throw new Error('停止未成功，新消息未发送，草稿已保留。');
          return idleSend.current;
        });
      } catch (error) {
        // A stop receipt can still be outstanding after disconnect. Reveal the unsent draft now.
        setSendFailed(true);
        setNotice({ text: error instanceof Error ? error.message : '停止结果未确认，草稿已保留。' });
        return;
      } finally { lock.finish(); }
      if (lifetime.current === life) await send(clean, 'idle');
    } : undefined,
    stop() {
      if (!connected || !verified || stopBlocked || pendingRef.current.stop) return;
      if (canStopImmediate) {
        setNotice(undefined);
        void control.submit({ action: 'stop' })
          .catch(error => setNotice({ text: error instanceof Error ? error.message : '停止结果未确认。' }));
      } else if (canStopNext && runningRevision) void submit('stop_next', runningRevision);
    },
    answer() {},
    respond: nativeRequests?.length ? async (id, result) => {
      if (!nativeRequests.some(request => request.requestId === id)) {
        throw new Error('这条请求已变化，请重新读取。');
      }
      setNotice(undefined);
      await control.submit({ action: 'respond', requestId: id, result });
    } : undefined,
    loadOlder() { if (cursor) void read(cursor); },
    refresh() { void read(); if (controlEnabled) control.reread(); },
    async editQueuedMessage(itemId, text) {
      await changeQueue(gateway.updateAntigravityQueueItem({ gateway: origin, conversationId, itemId, text }));
    },
    async deleteQueuedMessage(itemId) {
      await changeQueue(gateway.deleteAntigravityQueueItem({ gateway: origin, conversationId, itemId }));
    },
    async reorderQueuedMessages(ids) {
      await changeQueue(gateway.reorderAntigravityQueue({ gateway: origin, conversationId, ids }));
    },
    draftChanged: draft.edit, ...photos.actions,
    acknowledgeDraft(clearDraft) {
      for (const slot of operationSlots) if (pendingRef.current[slot]?.status === 'unknown') remember(slot);
      draft.acknowledge();
      if (clearDraft) {
        draft.edit('');
        draft.confirmImages(draft.get().images?.map(image => image.id));
      }
      if (control.uncertain) control.acknowledge();
      setSendFailed(false);
      setNotice(undefined);
    },
    async send(text, mode, queueImageIds) {
      const clean = text.trim();
      const unavailable = !connected || !verified || draft.get().uncertain || control.uncertain;
      if (mode === 'queue') {
        const ids = queueImageIds ?? current.images?.map(image => image.id) ?? [];
        if (unavailable || !canQueue || (!clean && !ids.length)) throw new Error('当前会话无法排队。');
        let prompt = clean;
        if (ids.length) {
          const action = draft.begin();
          if (!action) throw new Error('请等待上次操作完成。');
          const life = lifetime.current;
          try {
            prompt = await photos.prompt(clean);
            if (life !== lifetime.current) throw new Error('会话已切换。');
          } finally { action.finish(); }
        }
        await changeQueue(gateway.enqueueAntigravityMessage({ gateway: origin, conversationId, text: prompt, clientId: crypto.randomUUID() }));
        draft.confirmImages(ids);
        return true;
      }
      setSendFailed(false);
      if (unavailable || (!clean && !current.images?.length) || pendingRef.current.message ||
          pendingRef.current.stop || queueBusy || control.working) return false;
      const interruptWaitSend = mode === 'steer' && canInterruptWait && !canSteer;
      if ((mode === 'idle' && (nextModelId || idleRoute?.action === 'send_model')) || interruptWaitSend) {
        const directModel = idleRoute?.action === 'send_model' ? idleRoute.model
          : nextModelId || currentModelId || catalogue[0]?.id || '';
        if (!interruptWaitSend && (idleRoute?.action !== 'send_model' || waiting || running)) {
          throw new Error('请在原对话空闲时重新确认下一轮模型，草稿已保留。');
        }
        if (waiting || (running && !canInterruptWait)) {
          throw new Error('原对话当前正在处理任务，草稿已保留。');
        }
        const snapshot = draft.get();
        const rawDraftText = snapshot.text.trim();
        const draftRevision = draft.revision();
        const frozenImageIds = snapshot.images?.map(image => image.id);
        const action = draft.begin();
        if (!action) return false;
        setNotice(undefined);
        const life = lifetime.current;
        try {
          const prompt = await photos.prompt(clean);
          if (lifetime.current !== life) return false;
          await control.submit({ action: 'send_model', model: directModel, text: prompt },
            { text: clean, draftText: rawDraftText, draftRevision, imageIds: frozenImageIds, explicitModel: Boolean(nextModelId) });
        }
        finally { action.finish(); }
        return false;
      }
      const sendMode = mode === 'idle' && idleRoute?.action !== 'send_model' ? idleRoute?.action
        : mode === 'steer' && canSteer ? 'steer' : undefined;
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

  // Use the refreshed send handler after stop, never the running render's captured route.
  idleSend.current = connected && verified && write && !running && !waiting && control.snapshot?.runState === 'idle'
    && !control.pending && !pending.message && !pending.stop && !queueBusy && idleRoute ? actions.send : undefined;

  const unsettled = operationSlots.map(slot => pending[slot]).filter((op): op is Pending => Boolean(op));
  async function changeQueue(request: Promise<{ items: NonNullable<AntigravityConversationState['queuedMessages']> }>) {
    const seq = ++queueMutation.current;
    const life = lifetime.current;
    const { items } = await request;
    if (seq === queueMutation.current && lifetime.current === life) {
      stateRevision.current++;
      setSession(previous => previous ? { ...previous, queuedMessages: items } : previous);
    }
  }

  const { steer, queue, steerLabel } = antigravitySendOptions(canSteer, canInterruptWait, canQueue);
  const localQueue = pending.queue;
  const gatewayQueue = session?.queuedOperation;
  const queueStatus = localQueue?.status === 'unknown' ? 'unknown'
    : localQueue?.status === 'accepted' ? 'accepted'
    : localQueue?.submitted || gatewayQueue?.opId === localQueue?.id ? 'queued' : 'submitting';
  const pendingQueue: ChatModel['pendingQueue'] = localQueue
    ? { id: localQueue.id, status: queueStatus, text: localQueue.text }
    : gatewayQueue ? { id: gatewayQueue.opId, status: 'queued' } : undefined;
  const runningSince = running && session?.runtime?.startedAt ? Date.parse(session.runtime.startedAt) || undefined : undefined;
  const [noticeTime, setNoticeTime] = useState(Date.now);
  const deadline = Math.min(...[...unsettled, control.pending].flatMap(op =>
    op && op.status !== 'unknown' && op.since + 10_000 > noticeTime ? [op.since + 10_000] : []));
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = window.setTimeout(() => setNoticeTime(Date.now()), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const stalled = control.pending && noticeTime >= control.pending.since + 10_000;
  const activeNotices = [notice?.text, stalled && control.pending?.status !== 'unknown'
    ? control.accepted ? '已受理，正在核对 Antigravity 原对话。' : '正在提交…'
    : control.checkingPrevious ? '正在核对 Antigravity 原对话。' : undefined,
    ...unsettled.filter(op => op.status === 'unknown' || (op.mode !== 'queue' && noticeTime >= op.since + 10_000)).map(pendingNotice)].filter(Boolean).join(' ');
  const sidePane = sidePaneFor(thread, sideContext);
  const sideTitle = sidePane?.isSide && sidePane.items.find(item => item.id === conversationId)?.title;
  const activePendingSend = (control.pending?.action === 'send_model' ? control.pending : undefined)
    ?? (pending.message?.mode !== 'stop_next' ? pending.message : undefined);
  const hideSubmittedDraft = shouldHideSubmittedDraft(current.text, draft.revision(), activePendingSend);
  return { actions, chat: {
    sidePane, commands: status?.commands,
    thread: { ...thread, title: sideTitle || thread.title, state: effectiveState === 'unknown' ? 'idle' : effectiveState ?? thread.state },
    messages, sendFailed, running: running || confirmingSend,
    waitingDetail: control.snapshot?.waitingSummary ?? session?.pendingApprovals?.find(item => item.summary)?.summary,
    requests: [], nativeRequests, hasOlder: !!cursor, loadingOlder: loading && loaded, loading: loading && !loaded, runningSince, runningStep, pendingQueue, queuedMessages: session?.queuedMessages,
    ready: connected && verified, steerLabel, stopLabel: canStopImmediate ? '立即停止' : '下一步停止',
    stopBlocked, stopHint, lastInvocation, accountQuota, model: modelLabel,
    modelSettings, usageModel: currentModelId ?? undefined, ...metrics,
    draft: hideSubmittedDraft ? '' : current.text, draftImages: current.images, imageOrigin: origin, working: current.working || control.working ||
      unsettled.some(op => op.status !== 'unknown' && (op.mode !== 'queue' || !op.submitted)),
    uncertain: current.uncertain || control.uncertain || unsettled.some(op => op.status === 'unknown'),
    capabilities: { send: !waiting && Boolean(!running && (canSendIdle || canSendNative || idleRoute) || canInterruptWait || canSteer || canQueue), steer, queue,
      stop: canStopImmediate || canStopNext, approve: Boolean(nativeRequests?.length) },
    error, notice: activeNotices || (canInterruptWait
      ? queued
        ? (session?.runtime?.waitingKind === 'timer'
          ? '当前对话处于定时器等待中；直接发送可立即打断，队列内消息将在结束后按顺序发送。'
          : '当前对话有后台任务等待中；直接发送可立即继续，队列内消息将在结束后按顺序发送。')
        : (session?.runtime?.waitingKind === 'timer'
          ? '当前对话处于定时器等待中，可直接发送立即打断，或点排队等待。'
          : '当前对话有后台任务等待中，可直接发送立即继续，或点排队等待。')
      : backgroundWaiting && queued ? '后台任务结束后将按顺序发送。'
      : running && !canSteer && !canQueue ? passiveNotice : undefined),
  } };
}
