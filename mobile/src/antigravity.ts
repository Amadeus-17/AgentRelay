import { writeCriticalStorage } from './mobile-storage';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { antigravityConversationTitle, antigravityMessageProjection, antigravitySystemNote } from './antigravity-text';
import { reconcileAntigravityHistory } from './antigravity-history-window';
import { antigravityQuotaReading } from './antigravity-quota';
import { useAntigravityControl } from './antigravity-control';
import { antigravityObservedModelLabel } from './antigravity-models';
import { readPreference, writePreference } from './local-preferences';
import type { CodexChannel } from './codex-channel';
import { createAntigravityTransport } from './provider-actions';
import { openCodexDraft } from './codex-drafts';
import {
  antigravityImageAttachments, discardDraftImages, importDraftImages, isValidDraftImageList,
  maxAntigravityImages, type DraftImage,
} from './codex-images';
import { conversationKey, type ConversationRef } from './conversation-ref';
import { gateway, isGatewayReadInterrupted, nextInterruptedReadDelay, type AntigravityConversation, type AntigravityConversationState, type AntigravityGatewayError,
  type AntigravityHistory, type AntigravityOperation, type AntigravityStatus } from './gateway';
import { readChatHistoryCache, useChatHistoryCacheWriter } from './history-cache';
import { desktopHistoryImage, type HistoryImageSource } from './history-media';
import type { ChatActions, ChatMessageModel, ChatModel, ThreadSummaryModel } from './ui/types';

export const ANTIGRAVITY_STEER_IMAGES_ERROR = '下一步引导暂不支持附带图片，请等空闲或排队发送，草稿已保留。';

export function projectAntigravityHistoryItems(items: AntigravityHistory['items']): ChatMessageModel[] {
  return items.flatMap<ChatMessageModel>(item => {
    const at = item.createdAt ? Date.parse(item.createdAt) || undefined : undefined;
    if (item.kind === 'systemNote') {
      const text = antigravitySystemNote(item.text);
      return text ? [{ key: item.id, kind: 'system', text, at }] : [];
    }
    const images = Array.isArray(item.images)
      ? item.images.flatMap<HistoryImageSource>(path => {
          if (typeof path !== 'string') return [];
          const image = desktopHistoryImage(path);
          return image ? [image] : [];
        })
      : [];
    const { text, model } = antigravityMessageProjection(item.kind, item.text);
    // A stopped turn can leave an assistant entry with no text; showing it would leave a bare "ANTIGRAVITY" label.
    const shown = (text !== undefined && (item.kind !== 'assistant' || text.trim() !== ''))
      || (item.kind === 'user' && images.length > 0);
    return [
      ...(model ? [{ key: item.id + ':model-change', kind: 'system' as const, text: '模型切换为 ' + model, at }] : []),
      ...(shown ? [{ key: item.id, kind: item.kind, text: text ?? '', ...(images.length ? { images } : {}), at }] : []),
    ];
  });
}

export function selectAntigravitySendMode(
  latest: Pick<AntigravityConversationState, 'status' | 'backgroundRunning' | 'canQueue' | 'canSteer' | 'revision' | 'nativeRevision'>,
  conversationId: string,
  capabilities: Pick<AntigravityStatus['capabilities'], 'queue' | 'steer' | 'nativeSend'> | undefined,
  requestedMode: 'idle' | 'queue' | 'steer',
  hasImages: boolean,
): { mode: 'idle' | 'queue' | 'steer' | 'native'; revision: string } | { error: string } | undefined {
  if (hasImages && requestedMode === 'steer') return { error: ANTIGRAVITY_STEER_IMAGES_ERROR };
  const active = latest.status === 'running' && !latest.backgroundRunning;
  const sendMode = active
    ? (requestedMode !== 'steer' && latest.canQueue && capabilities?.queue ? 'queue'
      : latest.canSteer && capabilities?.steer ? 'steer' : undefined)
    : latest.status === 'waiting' ? undefined
      : latest.revision && (latest.status === 'idle' || latest.backgroundRunning) ? 'idle'
        : latest.nativeRevision === conversationId && capabilities?.nativeSend ? 'native' : undefined;
  if (hasImages && sendMode === 'steer') return { error: ANTIGRAVITY_STEER_IMAGES_ERROR };
  const targetRevision = sendMode === 'native' ? latest.nativeRevision : latest.revision;
  if (!sendMode || !targetRevision) return undefined;
  return { mode: sendMode, revision: targetRevision };
}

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

export function useAntigravityList(channel: CodexChannel, origin: string | undefined, connected: boolean, inChat = false) {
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
  const listScope = useRef({ origin, mounted: true });
  listScope.current.origin = origin;
  useEffect(() => { listScope.current.mounted = true; return () => { listScope.current.mounted = false; }; }, []);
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
    if (!connected || !canList || !error) return;
    const retry = window.setInterval(() => { if (!document.hidden) void read(); }, 8000);
    return () => window.clearInterval(retry);
  }, [canList, connected, error, read]);

  useEffect(() => {
    let valid = true;
    if (!connected || !origin) return;
    setPhase('checking');
    void check(() => valid);
    return () => { valid = false; };
  }, [check, connected, origin]);

  useEffect(() => {
    let valid = true;
    if (!connected || !origin) return;
    const timer = window.setInterval(() => { if (!document.hidden) void check(() => valid); }, inChat ? 45_000 : 20_000);
    return () => { valid = false; window.clearInterval(timer); };
  }, [check, connected, origin, inChat]);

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
    const onVisibility = () => {
      if (!document.hidden) schedule();
    };
    document.addEventListener('visibilitychange', onVisibility);
    void read();
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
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
    status, phase, rows: canList ? rows : [], statusLabel: statusLabels[connected ? phase : 'disconnected'],
    incompatible: connected && (phase === 'old-gateway' || phase === 'unconfigured'),
    loading: loading || (canList && !loaded && !error), indexing, more: Boolean(cursor), error,
    refresh() { void check(() => listScope.current.mounted && listScope.current.origin === origin); void read(); },
    loadMore() { if (cursor) void read(cursor); },
  };
}

export const ANTIGRAVITY_OPERATION_TIMEOUT_MS = 130_000;
export const ANTIGRAVITY_QUEUE_TIMEOUT_MS = 30 * 60_000;
export const ANTIGRAVITY_RETRY_WINDOW_MS = 35_000;
export const ANTIGRAVITY_RETRY_DELAY_MS = 1200;

export type AntigravityPending = { id: string; text: string; images?: DraftImage[]; mode: AntigravityOperation['mode']; status: AntigravityOperation['status']; since: number; submitted?: boolean };
export type AntigravityOperationSlot = 'message' | 'queue' | 'stop';
type Pending = AntigravityPending;
type OperationSlot = AntigravityOperationSlot;
const operationSlots = ['message', 'queue', 'stop'] as const;
const operationSlot = (mode: AntigravityOperation['mode']): OperationSlot => mode === 'stop_next' ? 'stop' : mode === 'queue' ? 'queue' : 'message';
const pendingKey = (ref: ConversationRef, slot: OperationSlot) =>
  'deskduo:provider-operation:' + conversationKey(ref) + (slot === 'message' ? '' : ':' + slot);

export function antigravityOperationTimeoutMs(mode: AntigravityOperation['mode']): number {
  return mode === 'queue' ? ANTIGRAVITY_QUEUE_TIMEOUT_MS : ANTIGRAVITY_OPERATION_TIMEOUT_MS;
}

function isDefiniteGatewayFailure(failure: unknown): boolean {
  const err = failure as (Partial<AntigravityGatewayError> & { definite?: boolean }) | null | undefined;
  return Boolean(err?.definite || err?.data?.definite);
}

function loadPending(ref: ConversationRef, slot: OperationSlot): Pending | undefined {
  try {
    const saved = localStorage.getItem(pendingKey(ref, slot));
    const value = JSON.parse(saved ?? (slot === 'queue' ? localStorage.getItem(pendingKey(ref, 'message')) : null) ?? 'null');
    if (value && typeof value.id === 'string' && typeof value.text === 'string' && Number.isFinite(value.since)
      && ['idle', 'steer', 'native', 'queue', 'stop_next'].includes(value.mode) && operationSlot(value.mode) === slot
      && (value.images === undefined || isValidDraftImageList(value.images, maxAntigravityImages))) return value;
  }
  catch { return; }
}

function pendingNotice(op: Pending): string {
  if (op.status === 'unknown') return op.mode === 'stop_next' ? '停止结果待核对。请先查看 Antigravity 原任务。'
    : '发送结果待核对，草稿已保留。请先查看 Antigravity 原对话。';
  if (!op.submitted) return '正在提交…';
  if (op.mode === 'stop_next') return '已提交下一步停止，等待 Antigravity 确认。';
  if (op.mode === 'queue' && op.status === 'pending') return '已提交排队，本轮结束后发送。';
  if (op.mode === 'steer') return '已提交下一步引导，将在当前步骤完成后注入。';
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

export function reconcileAntigravityOperation(deps: {
  conversationId: string;
  op: AntigravityOperation;
  getPending: (slot: OperationSlot) => Pending | undefined;
  remember: (slot: OperationSlot, next?: Pending) => void;
  clearSentDraft: (text: string, images?: DraftImage[]) => void;
  acknowledgeDraft: () => void;
  setNotice: (notice: { text: string; temporary?: boolean } | undefined) => void;
  read: () => void;
  now?: () => number;
}) {
  const { conversationId, op, getPending, remember, clearSentDraft, acknowledgeDraft, setNotice, read, now = Date.now } = deps;
  const slot = operationSlot(op.mode);
  const current = getPending(slot);
  if (!current || current.id !== op.opId || op.provider !== 'antigravity' || op.conversationId !== conversationId || current.mode !== op.mode) return;
  if (op.status === 'applied' || op.status === 'failed' || op.status === 'state_changed') {
    if (slot !== 'stop') {
      if (op.status === 'applied') clearSentDraft(current.text, current.images);
      acknowledgeDraft();
    }
    remember(slot);
    setNotice({ text: resultNotice(op), temporary: op.status === 'applied' });
    read();
  } else {
    const downgradeToPending = (current.status === 'accepted' || current.status === 'unknown') && op.status === 'pending';
    const expiredUnknownRecovery = current.status === 'unknown' && op.status === 'accepted' &&
      now() - current.since > ANTIGRAVITY_OPERATION_TIMEOUT_MS;
    if (!downgradeToPending && !expiredUnknownRecovery && (!current.submitted || current.status !== op.status)) {
      if (current.status === 'unknown' && op.status === 'accepted') setNotice(undefined);
      remember(slot, { ...current, status: op.status, submitted: true });
    }
  }
}

export function startAntigravityPendingMonitor(deps: {
  origin: string;
  api?: Pick<typeof gateway, 'getAntigravityOperation'>;
  getPending: (slot: OperationSlot) => Pending | undefined;
  isSubmitting?: (opId: string) => boolean;
  reconcile: (op: AntigravityOperation) => void;
  remember: (slot: OperationSlot, next?: Pending) => void;
  read: () => void;
  pollIntervalMs?: number;
  doc?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;
  setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
  now?: () => number;
}) {
  const {
    origin, api = gateway, getPending, isSubmitting, reconcile, remember, read,
    pollIntervalMs = 1800,
    doc = typeof document !== 'undefined' ? document : undefined,
    setIntervalFn = (cb: () => void, ms: number) => globalThis.setInterval(cb, ms),
    clearIntervalFn = (id: ReturnType<typeof setInterval>) => globalThis.clearInterval(id),
    now = Date.now,
  } = deps;
  let live = true;
  const checking = new Set<string>();
  const check = async (slot: OperationSlot) => {
    const last = getPending(slot);
    if (!last || checking.has(last.id) || isSubmitting?.(last.id)) return;
    checking.add(last.id);
    try {
      const op = await api.getAntigravityOperation({ gateway: origin, opId: last.id });
      if (live) reconcile(op);
    } catch (failure) {
      const latest = getPending(slot);
      if (live && latest?.id === last.id && (failure as AntigravityGatewayError)?.data?.httpStatus === 404) {
        remember(slot, { ...latest, status: 'unknown' });
        read();
      }
    } finally {
      const latest = getPending(slot);
      // Queued messages wait for the original run (up to 30 minutes); ordinary operations align with the 120s gateway window.
      const timeout = antigravityOperationTimeoutMs(last.mode);
      if (live && latest?.id === last.id && latest.status !== 'unknown' && now() - latest.since > timeout) {
        remember(slot, { ...latest, status: 'unknown' });
        read();
      }
      checking.delete(last.id);
    }
  };
  const checkAll = () => {
    for (const slot of operationSlots) void check(slot);
  };
  const onVisibility = () => {
    if (!doc?.hidden) checkAll();
  };
  doc?.addEventListener('visibilitychange', onVisibility);
  checkAll();
  const timer = setIntervalFn(() => {
    if (!doc?.hidden) checkAll();
  }, pollIntervalMs);
  return () => {
    live = false;
    doc?.removeEventListener('visibilitychange', onVisibility);
    clearIntervalFn(timer);
  };
}

export async function runAntigravitySubmit(deps: {
  origin: string;
  conversationId: string;
  mode: AntigravityOperation['mode'];
  revision: string;
  text?: string;
  attachments?: DraftImage[];
  opId?: string;
  api?: Pick<typeof gateway, 'sendAntigravityMessage' | 'stopAntigravityNext'>;
  encodeImages?: typeof antigravityImageAttachments;
  isAlive: () => boolean;
  isHidden?: () => boolean;
  getPending: (slot: OperationSlot) => Pending | undefined;
  remember: (slot: OperationSlot, next?: Pending, required?: boolean) => void;
  reconcile: (op: AntigravityOperation) => void;
  acknowledgeDraft: () => void;
  setNotice: (notice: { text: string; temporary?: boolean } | undefined) => void;
  read: () => void;
  onSubmittingChange?: (opId: string, active: boolean) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}) {
  const {
    origin, conversationId, mode, revision, text = '', attachments = [],
    opId = crypto.randomUUID(), api = gateway, encodeImages = antigravityImageAttachments,
    isAlive, isHidden = () => typeof document !== 'undefined' && document.hidden,
    getPending, remember, reconcile, acknowledgeDraft, setNotice, read, onSubmittingChange,
    sleep = ms => new Promise<void>(resolve => globalThis.setTimeout(resolve, ms)),
    now = Date.now,
  } = deps;
  const slot = operationSlot(mode);
  const op: Pending = {
    id: opId, text,
    ...(attachments.length ? { images: attachments } : {}),
    mode, status: 'pending', since: now(),
  };
  let dispatched = false;
  setNotice(undefined);
  onSubmittingChange?.(op.id, true);
  try {
    const images = attachments.length ? await encodeImages(origin, conversationId, attachments) : undefined;
    if (!isAlive()) throw new Error('连接或对话已变化，消息没有发出。');
    try { remember(slot, op, true); }
    catch { throw new Error('手机无法保存操作记录，未发送，内容已保留。'); }
    dispatched = true;
    const sendOnce = () => {
      const target = { gateway: origin, conversationId, opId: op.id, revision };
      return mode === 'stop_next' ? api.stopAntigravityNext(target)
        : api.sendAntigravityMessage({ ...target, mode, text, ...(images?.length ? { images } : {}) });
    };
    let finalFailure: unknown;
    try {
      const receipt = await sendOnce();
      if (isAlive()) reconcile(receipt);
      return;
    } catch (firstFailure) {
      finalFailure = firstFailure;
      const canRetry = !isDefiniteGatewayFailure(firstFailure) && isAlive() &&
        getPending(slot)?.id === op.id && !getPending(slot)?.submitted &&
        !isHidden() && now() - op.since < ANTIGRAVITY_RETRY_WINDOW_MS;
      if (canRetry) {
        await sleep(ANTIGRAVITY_RETRY_DELAY_MS);
        if (!isAlive() || getPending(slot)?.id !== op.id || getPending(slot)?.submitted) return;
        if (!isHidden() && now() - op.since < ANTIGRAVITY_RETRY_WINDOW_MS) {
          try {
            const retryReceipt = await sendOnce();
            if (isAlive()) reconcile(retryReceipt);
            return;
          } catch (retryFailure) {
            finalFailure = retryFailure;
          }
        }
      }
    }
    const reason = finalFailure as AntigravityGatewayError;
    if (isAlive() && getPending(slot)?.id === op.id && !getPending(slot)?.submitted) {
      const definite = isDefiniteGatewayFailure(reason);
      if (definite && slot !== 'stop') acknowledgeDraft();
      remember(slot, definite ? undefined : { ...op, status: 'unknown' });
      const fallbackText = definite
        ? resultNotice({ provider: 'antigravity', opId: op.id, conversationId, mode, status: reason?.code === 'state_changed' ? 'state_changed' : 'failed' })
        : pendingNotice({ ...op, status: 'unknown' });
      setNotice({ text: reason?.message || fallbackText });
      read();
    }
  } catch (failure) {
    if (!dispatched) throw failure;
  } finally {
    onSubmittingChange?.(op.id, false);
  }
}

export function useAntigravityConversation(ref: ConversationRef, thread: ThreadSummaryModel, connected: boolean,
  status: AntigravityStatus | undefined, channel: CodexChannel): { chat: ChatModel; actions: ChatActions } {
  const { gateway: origin, conversationId } = ref;
  const draft = useMemo(() => openCodexDraft(origin, conversationId, 'antigravity'), [origin, conversationId]);
  // A reconnect replaces the network lifetime, but the picker still belongs to this draft.
  const activeDraft = useRef<typeof draft | null>(draft);
  useEffect(() => {
    activeDraft.current = draft;
    return () => { activeDraft.current = null; };
  }, [draft]);
  const current = useSyncExternalStore(draft.subscribe, draft.get);
  const [session, setSession] = useState<AntigravityConversationState>();
  const runningState = useRef(false);
  runningState.current = session?.status === 'running';
  const [messages, setMessages] = useState<ChatMessageModel[]>([]);
  const cacheScope = `${origin}\0${conversationId}`;
  const [cached, setCached] = useState<{ scope: string; messages: ChatMessageModel[] }>(() => ({
    scope: cacheScope,
    messages: readChatHistoryCache(ref) ?? [],
  }));
  useEffect(() => {
    setCached(previous => previous.scope === cacheScope ? previous : {
      scope: cacheScope,
      messages: readChatHistoryCache({ gateway: origin, provider: 'antigravity', conversationId }) ?? [],
    });
  }, [cacheScope, origin, conversationId]);
  const cachedMessages = cached.scope === cacheScope ? cached.messages : [];
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ text: string; temporary?: boolean }>();
  const historyRetry = useRef(0);
  const historyRetryAttempt = useRef(0);
  const [pending, setPending] = useState(() => ({ message: loadPending(ref, 'message'), queue: loadPending(ref, 'queue'), stop: loadPending(ref, 'stop') }));
  const pendingRef = useRef(pending);
  const submittingIds = useRef(new Set<string>());
  const stateRevision = useRef(0);
  const lifetime = useRef(Symbol());
  const request = useRef<symbol | undefined>(undefined);
  const refreshAgain = useRef(false);
  const seen = useRef(new Set<string>());
  const [lastInvocation, setLastInvocation] = useState<ChatModel['lastInvocation']>();
  const [contextUsage, setContextUsage] = useState<ChatModel['contextUsage']>();
  const [accountReading, setAccountReading] = useState<ReturnType<typeof antigravityQuotaReading>>();
  const usageTrigger = useRef<{ latest?: string; fetchedAt: number } | undefined>(undefined);
  const usageRequest = useRef<symbol | undefined>(undefined);
  const unsupportedUsage = useRef(false);
  const canRead = connected && status?.capabilities.history === true;
  const canWrite = status?.status === 'ready';
  const write = canWrite && status.capabilities.send;
  const controlEnabled = canRead && canWrite && verified && status?.capabilities.conversationControl === true;
  const watchControl = Boolean(status?.capabilities.approve || status?.capabilities.stop);
  const modelKey = 'agentrelay:ag-choice:' + conversationKey(ref);
  const catalogueKey = 'agentrelay:ag-models:' + origin;
  const [nextModelId, setNextModelId] = useState(() => readPreference<string>(modelKey) ?? '');
  const [lastControls, setLastControls] = useState<ReturnType<typeof useAntigravityControl>['snapshot']>();
  const selectModelId = (id: string) => { setNextModelId(id); writePreference(modelKey, id || undefined); };

  const remember = useCallback((slot: OperationSlot, next?: Pending, required = false) => {
    try {
      if (next) writeCriticalStorage(pendingKey(ref, slot), JSON.stringify(next));
      else localStorage.removeItem(pendingKey(ref, slot));
      if (slot === 'queue') {
        const previous = localStorage.getItem(pendingKey(ref, 'message'));
        if (previous && JSON.parse(previous)?.mode === 'queue') localStorage.removeItem(pendingKey(ref, 'message'));
      }
    } catch (error) { if (required) throw error; }
    pendingRef.current = { ...pendingRef.current, [slot]: next };
    setPending(pendingRef.current);
  }, [ref]);

  useEffect(() => {
    if (pendingRef.current.queue) remember('queue', pendingRef.current.queue);
  }, [remember]);

  const readUsage = useCallback(async (latest?: string) => {
    if (!canRead || unsupportedUsage.current) return;
    const previous = usageTrigger.current;
    if (usageRequest.current) {
      if (previous && previous.latest === undefined && latest !== undefined) previous.latest = latest;
      return;
    }
    if (previous && (previous.latest === latest || previous.latest === undefined) && Date.now() - previous.fetchedAt < 60_000) {
      if (previous.latest === undefined && latest !== undefined) previous.latest = latest;
      return;
    }
    usageTrigger.current = { latest, fetchedAt: Date.now() };
    const token = Symbol();
    usageRequest.current = token;
    try {
      const result = await gateway.readAntigravityUsage({ gateway: origin, conversationId, context: true });
      if (usageRequest.current !== token) return;
      if (result.provider !== 'antigravity' || result.conversationId !== conversationId) {
        setAccountReading(previous => antigravityQuotaReading(previous?.quota, undefined));
        return;
      }
      setLastInvocation(result.model || result.lastInvocation ? {
        model: result.model, observedAt: result.observedAt, ...result.lastInvocation,
      } : undefined);
      setAccountReading(previous => antigravityQuotaReading(previous?.quota, result.quota));
      const sample = result.contextUsage;
      if (sample?.estimated && Number.isSafeInteger(sample.used) && sample.used >= 0 &&
          Number.isSafeInteger(sample.max) && sample.max > 0) {
        setContextUsage({ usedTokens: sample.used, windowTokens: sample.max, estimated: true });
      }
    } catch (failure) {
      if (usageRequest.current === token) {
        setAccountReading(previous => antigravityQuotaReading(previous?.quota, undefined));
        if ((failure as AntigravityGatewayError).data?.httpStatus === 404) unsupportedUsage.current = true;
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
    window.clearTimeout(historyRetry.current);
    const revision = stateRevision.current;
    setLoading(true);
    try {
      const page = await gateway.readAntigravityMessages({ gateway: origin, conversationId, before, limit: 40 });
      if (request.current !== token) return;
      if (page.conversationId !== conversationId || page.provider !== 'antigravity') throw new Error('对话已变化，请重新打开。');
      if (stateRevision.current === revision && !before) setSession(page);
      const incoming = projectAntigravityHistoryItems(page.items);
      setMessages(old => reconcileAntigravityHistory(old, incoming, Boolean(before)));
      if (before) seen.current.add(before);
      if (before || !seen.current.size) setCursor(page.nextCursor && !seen.current.has(page.nextCursor) ? page.nextCursor : null);
      setError('');
      setLoaded(true);
      historyRetryAttempt.current = 0;
      if (!before) {
        setVerified(true);
        void readUsage(page.items.at(-1)?.id ?? '');
      }
    } catch (failure) {
      if (request.current === token) {
        if (isGatewayReadInterrupted(failure)) {
          const delay = nextInterruptedReadDelay(historyRetryAttempt.current++);
          historyRetry.current = window.setTimeout(() => { void read(before); }, delay);
        } else setError((failure as Error).message || '暂时无法读取对话。');
      }
    } finally {
      if (request.current === token) {
        request.current = undefined;
        setLoading(false);
        if (refreshAgain.current) { refreshAgain.current = false; void read(); }
      }
    }
  }, [canRead, origin, conversationId, readUsage]);

  const hasPending = operationSlots.some(slot => Boolean(pending[slot]));
  const writeApi = useMemo(() => createAntigravityTransport(channel), [channel]);
  const controlActiveWork = hasPending || session?.status === 'waiting' ||
    (session?.status === 'running' && !session.backgroundRunning);
  const control = useAntigravityControl(origin, conversationId, session?.revision ?? session?.nativeRevision ?? conversationId,
    controlEnabled, watchControl, (operation, receipt) => {
      if (operation.action === 'send_model') draft.acknowledge();
      if (receipt.status !== 'applied') {
        setNotice({ text: receipt.status === 'state_changed' ? '原对话状态已变化，请核对后再操作。' : 'Antigravity 未能处理此操作。' });
      } else {
        if (operation.action === 'send_model') {
          if (operation.text !== undefined || operation.images?.length) {
            draft.clearSent(operation.text ?? '', operation.images);
          }
          selectModelId('');
          usageTrigger.current = undefined;
        }
        setNotice({ text: operation.action === 'stop' ? '原任务已停止。' : operation.action === 'respond' ?
          '原对话已处理此请求。' : '消息和所选模型已在原对话确认。', temporary: true });
      }
      if (operation.action === 'stop') {
        const life = lifetime.current;
        for (const slot of operationSlots) {
          const pendingOp = pendingRef.current[slot];
          if (!pendingOp || submittingIds.current.has(pendingOp.id)) continue;
          void writeApi.getAntigravityOperation({ gateway: origin, opId: pendingOp.id })
            .then(op => {
              if (lifetime.current !== life) return;
              reconcileAntigravityOperation({
                conversationId,
                op,
                getPending: currentSlot => pendingRef.current[currentSlot],
                remember,
                clearSentDraft: (text, images) => draft.clearSent(text, images),
                acknowledgeDraft: () => draft.acknowledge(),
                setNotice,
                read: () => { void read(); },
              });
            })
            .catch(() => {});
        }
      }
      void read();
    }, controlActiveWork, channel);

  const reconcile = useCallback((op: AntigravityOperation) => {
    reconcileAntigravityOperation({
      conversationId,
      op,
      getPending: slot => pendingRef.current[slot],
      remember,
      clearSentDraft: (text, images) => draft.clearSent(text, images),
      acknowledgeDraft: () => draft.acknowledge(),
      setNotice,
      read: () => { void read(); },
    });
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
    if (canRead) {
      void read();
      void readUsage();
    }
    else setVerified(false);
    let lastEvent = Date.now();
    const unsubscribe = conversationEvents(channel, event => {
      if (event.conversationId !== conversationId) return;
      lastEvent = Date.now();
      stateRevision.current++;
      setSession(event);
      if (event.historyChanged) void read();
    }, reconcile);
    let lastCheck = Date.now();
    const onVisibility = () => {
      if (!document.hidden && canRead && !request.current) {
        lastCheck = Date.now();
        void read();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    const fallback = connected ? window.setInterval(() => {
      const now = Date.now();
      if (!document.hidden && !request.current && now - lastEvent >= 10_000 && now - lastCheck >= (runningState.current ? 7000 : 15000)) {
        lastCheck = now;
        void read();
      }
    }, 1000) : undefined;
    return () => {
      lifetime.current = Symbol(); request.current = undefined; usageRequest.current = undefined;
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(fallback);
      window.clearTimeout(historyRetry.current);
      historyRetryAttempt.current = 0;
    };
  }, [channel, connected, conversationId, read, readUsage, reconcile, canRead]);

  useChatHistoryCacheWriter(ref, loaded, messages);

  useEffect(() => {
    if (!connected || !hasPending) return;
    return startAntigravityPendingMonitor({
      origin,
      api: writeApi,
      pollIntervalMs: channel.supportsProviderRpc() ? 8000 : 1800,
      getPending: slot => pendingRef.current[slot],
      isSubmitting: opId => submittingIds.current.has(opId),
      reconcile,
      remember,
      read: () => { void read(); },
    });
  }, [channel, connected, origin, hasPending, read, reconcile, remember, writeApi]);

  const nativeState = control.snapshot?.runState;
  useEffect(() => {
    if (control.snapshot) {
      setLastControls(control.snapshot);
      if (control.snapshot.models.length) writePreference(catalogueKey, control.snapshot.models);
    }
  }, [catalogueKey, control.snapshot]);
  const backgroundRunning = session?.backgroundRunning === true;
  const effectiveState = nativeState === 'waiting' ? 'waiting' : backgroundRunning ? 'idle'
    : nativeState && nativeState !== 'unknown' ? nativeState : session?.status;
  const waiting = effectiveState === 'waiting';
  const running = effectiveState === 'running';
  const runningRevision = running && session?.status === 'running' ? session.revision : null;
  const canSteer = Boolean(canWrite && running && status?.capabilities.steer && (session?.canSteer || !runningRevision));
  const canQueue = Boolean(write && running && status?.capabilities.queue && (session?.canQueue || !runningRevision));
  const canStopNext = Boolean(canWrite && status?.capabilities.stopNext && runningRevision && session?.canStopNext);
  const canStopImmediate = Boolean(!backgroundRunning && status?.capabilities.stop && control.snapshot?.canStop);
  const rememberedModels = useMemo(() => readPreference<{ id: string; label: string }[]>(catalogueKey), [catalogueKey]);
  const catalogue = control.snapshot?.models.length ? control.snapshot.models :
    lastControls?.models.length ? lastControls.models : Array.isArray(rememberedModels) ? rememberedModels : [];
  const controlModels = status?.capabilities.setModel || !connected ? catalogue : [];
  const nextModel = controlModels.find(model => model.id === nextModelId);
  const observedModelId = lastInvocation?.model;
  const currentModelId = control.snapshot?.currentModel?.id ?? lastControls?.currentModel?.id ?? observedModelId;
  const currentModelLabel = control.snapshot?.currentModel?.label ?? lastControls?.currentModel?.label ??
    (observedModelId ? antigravityObservedModelLabel(observedModelId, catalogue) : undefined);
  const modelLabel = nextModel?.label ?? currentModelLabel ?? '模型未知';
  const nativeRequests = status?.capabilities.approve || !connected
    ? control.snapshot?.requests ?? (!connected ? lastControls?.requests : undefined) : undefined;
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
  const stopHint = !backgroundRunning && (running || waiting) && status?.capabilities.stop && !canStopImmediate && !canStopNext
    ? stopUnavailable === 'test_scope_only' ? '此对话请在电脑上立即停止。'
      : stopUnavailable === 'cancelling' ? 'Antigravity 正在停止当前执行。'
        : '电脑尚未确认当前执行轮次，如需立即停止请在电脑上操作。'
    : canStopImmediate && stopBlocked ? '正在核对上一次控制操作。' : undefined;

  const submit = async (mode: AntigravityOperation['mode'], revision: string, text = '', attachments: DraftImage[] = []) => {
    if (!connected || !verified) return;
    const action = draft.begin();
    if (!action) return;
    const life = lifetime.current;
    try {
      await runAntigravitySubmit({
        origin,
        conversationId,
        mode,
        revision,
        text,
        attachments,
        api: writeApi,
        isAlive: () => lifetime.current === life,
        getPending: slot => pendingRef.current[slot],
        remember,
        reconcile,
        acknowledgeDraft: () => draft.acknowledge(),
        setNotice,
        read: () => { void read(); },
        onSubmittingChange: (opId, active) => {
          if (active) submittingIds.current.add(opId);
          else submittingIds.current.delete(opId);
        },
      });
    } finally { action.finish(); }
  };

  const actions: ChatActions = {
    stop() {
      if (!connected || !verified || stopBlocked || pendingRef.current.stop) return;
      if (canStopImmediate) {
        setNotice(undefined);
        void control.submit({ action: 'stop' })
          .catch(error => setNotice({ text: error instanceof Error ? error.message : '停止结果未确认。' }));
      } else if (canStopNext && runningRevision) void submit('stop_next', runningRevision).catch(error => setNotice({ text: error.message }));
    },
    answer() {},
    selectNextModel: controlModels.length ? id => {
      if (id === '' || controlModels.some(model => model.id === id)) selectModelId(id === currentModelId ? '' : id);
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
    addImages: status?.capabilities.images === true ? async (files: File[]) => {
      if (!origin || !conversationId || activeDraft.current !== draft) {
        throw new Error('对话已变化，请回到原对话重新选择图片。');
      }
      if (draft.get().working || draft.get().uncertain || control.working || control.uncertain ||
          pendingRef.current.message || pendingRef.current.stop || queueBusy) {
        throw new Error('请先核对上一次操作。');
      }
      const room = maxAntigravityImages - (draft.get().images?.length ?? 0);
      const imported = await importDraftImages(origin, conversationId, files, room, 'antigravity');
      if (activeDraft.current !== draft || !draft.addImages(imported)) {
        await discardDraftImages(imported, ref);
        throw new Error('草稿已变化，请重新选择图片。');
      }
    } : undefined,
    removeImage: draft.removeImage,
    acknowledgeDraft() {
      for (const slot of operationSlots) if (pendingRef.current[slot]?.status === 'unknown') remember(slot);
      draft.acknowledge();
      if (control.uncertain) control.acknowledge();
      setNotice(undefined);
    },
    async send(text, mode) {
      const life = lifetime.current;
      const clean = text.trim();
      const attachments = [...(draft.get().images ?? [])];
      if (!connected || !verified || (!clean && !attachments.length) || pendingRef.current.message || pendingRef.current.stop || queueBusy ||
          current.uncertain || control.uncertain || control.working) return false;
      if (mode === 'queue' && (pendingRef.current.queue || session?.queuedOperation)) return false;
      if (attachments.length > 0 && status?.capabilities.images !== true) {
        throw new Error('当前电脑网关暂不支持 Antigravity 发送图片，请移除图片或升级网关后重试。');
      }
      if (attachments.length > 0 && mode === 'steer') {
        throw new Error(ANTIGRAVITY_STEER_IMAGES_ERROR);
      }
      if ((nextModelId || verifiedIdleModel) && mode === 'idle') {
        const selectedModel = nextModelId ? nextModel : verifiedIdleModel;
        if (!selectedModel || waiting || running) {
          throw new Error('请在原对话空闲时重新确认下一轮模型，草稿已保留。');
        }
        const action = draft.begin();
        if (!action) return false;
        setNotice(undefined);
        try {
          const images = attachments.length ? await antigravityImageAttachments(origin, conversationId, attachments) : undefined;
          if (lifetime.current !== life) throw new Error('连接或对话已变化，消息没有发出。');
          await control.submit({
            action: 'send_model', model: selectedModel.id, text: clean,
            ...(images?.length ? { images } : {}),
          }, attachments);
        } finally { action.finish(); }
        return false;
      }
      // Resolve the user's action against the most recent state of this exact conversation.
      // A button can still reflect a previous run while the desktop is already on the next one.
      const latest = await gateway.readAntigravityMessages({ gateway: origin, conversationId, limit: 1 }).catch(error => {
        if (isGatewayReadInterrupted(error)) throw new Error('连接暂不可用，消息没有发出，草稿已保留。');
        throw error;
      });
      if (lifetime.current !== life) throw new Error('连接或对话已变化，消息没有发出。');
      if (latest.provider !== 'antigravity' || latest.conversationId !== conversationId) {
        throw new Error('未发送。无法确认目标对话，草稿已保留。');
      }
      const plan = selectAntigravitySendMode(latest, conversationId, status?.capabilities, mode, attachments.length > 0);
      if (!plan) {
        void read();
        throw new Error('未发送。Antigravity 暂未提供能接收这条指令的执行状态，草稿已保留。');
      }
      if ('error' in plan) throw new Error(plan.error);
      await submit(plan.mode, plan.revision, clean, attachments);
      return false;
    },
  };

  const unsettled = operationSlots.map(slot => pending[slot]).filter((op): op is Pending => Boolean(op));
  const localQueue = pending.queue;
  const gatewayQueue = session?.queuedOperation;
  const queueStatus = localQueue?.status === 'unknown' ? 'unknown'
    : localQueue?.status === 'accepted' ? 'accepted'
    : localQueue?.submitted || gatewayQueue?.opId === localQueue?.id ? 'queued' : 'submitting';
  const localQueueText = localQueue
    ? localQueue.text
      ? (localQueue.images?.length ? `${localQueue.text} · 含图片` : localQueue.text)
      : (localQueue.images?.length ? '图片' : '')
    : undefined;
  const pendingQueue: ChatModel['pendingQueue'] = localQueue
    ? { id: localQueue.id, status: queueStatus, text: localQueueText }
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
  const shownMessages = loaded ? messages : cachedMessages;
  const hasCachedPreview = !loaded && cachedMessages.length > 0;
  return { actions, chat: {
    thread: { ...thread, state: effectiveState === 'unknown' ? 'idle' : effectiveState ?? thread.state },
    messages: shownMessages, running,
    targetTurnId: runningRevision ?? undefined, selectedNextModel: nextModel?.id,
    requests: [], nativeRequests, hasOlder: loaded && !!cursor, loadingOlder: loading && (loaded || hasCachedPreview), loading: loading && !loaded && !hasCachedPreview, runningSince, runningStep, pendingQueue,
    ready: connected && verified, steerLabel: '下一步引导', stopLabel: '立即停止',
    stopBlocked, stopHint,
    lastInvocation, accountQuota: accountReading?.quota, accountQuotaReadFailed: accountReading?.readFailed,
    contextUsage, model: modelLabel,
    nextModel: controlModels.length ? { label: modelLabel, selected: nextModelId || currentModelId || '',
      options: [...(controlModels.some(model => model.id === currentModelId) ? [] : [{ id: '', label: currentModelLabel ?? '会话当前模型' }]),
        ...controlModels] } : undefined,
    draft: current.text, draftImages: current.images, imageOrigin: origin, draftPlaceholder: '先写草稿，对话可发送时再发…',
    working: current.working || control.working ||
      unsettled.some(op => op.status !== 'unknown' && (op.mode !== 'queue' || !op.submitted)),
    uncertain: current.uncertain || control.uncertain || unsettled.some(op => op.status === 'unknown'),
    capabilities: { send: !waiting && Boolean(!running && (canSendIdle || canSendNative || verifiedIdleModel) || canSteer || canQueue), steer: canSteer, queue: canQueue,
      stop: canStopImmediate || canStopNext, approve: Boolean(nativeRequests?.length) },
    backgroundRunning,
    error, notice: activeNotices || (running && !canSteer && !canQueue
      ? lastEvent?.kind === 'stopped' ? 'Antigravity 仍在后台处理，暂未开放排队和引导。'
        : '暂未确认可操作的轮次，可以先写草稿。'
      : undefined),
  } };
}
