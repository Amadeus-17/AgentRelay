import { HistoryPagination } from './history-pagination';
import { writeCriticalStorage } from './mobile-storage';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { antigravityConversationTitle, antigravityMessageProjection, antigravitySystemNote } from './antigravity-text';
import { reconcileAntigravityHistory } from './antigravity-history-window';
import { antigravityQuotaReading } from './antigravity-quota';
import { getAntigravityControlDeliveryState, useAntigravityControl } from './antigravity-control';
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
import { gateway, isGatewayReadInterrupted, nextInterruptedReadDelay, type AntigravityControlSnapshot, type AntigravityConversation, type AntigravityConversationState, type AntigravityGatewayError,
  type AntigravityHistory, type AntigravityOperation, type AntigravityPage, type AntigravityStatus } from './gateway';
import { readChatHistoryCache, useChatHistoryCacheWriter } from './history-cache';
import { desktopHistoryImage, type HistoryImageSource } from './history-media';
import {
  computeAgentActivityVersion,
  countAgentActivity,
  legacyGatewayNeedsActivityRefresh,
  overviewNeedsListRefresh,
  type AgentActivity,
  type GlobalActivityOverview,
} from './ui/agent-lights';
import type { ChatActions, ChatMessageModel, ChatModel, DeliveryObserver, DeliveryPhase, DeliveryUpdate, SendMode, ThreadBackgroundState, ThreadSummaryModel } from './ui/types';

const agDeliveryObservers = new Map<string, (update: DeliveryUpdate) => void>();
const agDeliverySnapshots = new Map<string, DeliveryUpdate>();
if (typeof window !== 'undefined') {
  window.addEventListener('agentrelay-forget', () => {
    agDeliveryObservers.clear();
    agDeliverySnapshots.clear();
  });
}

function agSendModeOf(mode: AntigravityOperation['mode']): SendMode {
  return mode === 'queue' ? 'queue' : mode === 'steer' ? 'steer' : 'idle';
}

function emitAntigravityDelivery(
  origin: string,
  conversationId: string,
  opId: string,
  phase: DeliveryPhase,
  mode: AntigravityOperation['mode'] | SendMode,
  detail?: string,
  draftPreserved?: boolean,
): void {
  const sendMode: SendMode = mode === 'queue' ? 'queue' : mode === 'steer' ? 'steer' : 'idle';
  const update: DeliveryUpdate = {
    opId,
    phase,
    gateway: origin,
    agent: 'antigravity',
    threadId: conversationId,
    mode: sendMode,
    ...(detail !== undefined ? { detail } : {}),
    ...(draftPreserved !== undefined ? { draftPreserved } : {}),
    updatedAt: Date.now(),
  };
  agDeliverySnapshots.delete(opId);
  agDeliverySnapshots.set(opId, update);
  while (agDeliverySnapshots.size > 64) {
    agDeliverySnapshots.delete(agDeliverySnapshots.keys().next().value!);
  }
  const cb = agDeliveryObservers.get(opId);
  if (cb) {
    try { cb(update); } catch { /* observer error must not disrupt Antigravity state */ }
    if (phase === 'accepted' || phase === 'failed') agDeliveryObservers.delete(opId);
  }
}

export function getAntigravityDeliveryState(
  opId: string,
  ref: ConversationRef,
): DeliveryUpdate | undefined {
  const snap = agDeliverySnapshots.get(opId);
  if (snap && snap.gateway === ref.gateway && snap.threadId === ref.conversationId) return snap;
  const ctrl = getAntigravityControlDeliveryState(opId, ref.gateway, ref.conversationId);
  if (ctrl) return ctrl;
  for (const slot of ['message', 'queue'] as const) {
    const pendingOp = loadPending(ref, slot);
    if (pendingOp?.id === opId) {
      const phase: DeliveryPhase = pendingOp.status === 'unknown'
        ? 'uncertain'
        : pendingOp.mode === 'queue' && pendingOp.submitted
          ? 'queued_remote'
          : 'submitting';
      return {
        opId,
        phase,
        gateway: ref.gateway,
        agent: 'antigravity',
        threadId: ref.conversationId,
        mode: agSendModeOf(pendingOp.mode),
        detail: pendingNotice(pendingOp),
        draftPreserved: true,
        updatedAt: Date.now(),
      };
    }
  }
  return undefined;
}

export const ANTIGRAVITY_STEER_IMAGES_ERROR = '下一步引导暂不支持附带图片，请等空闲或排队发送，草稿已保留。';
export const ANTIGRAVITY_BACKGROUND_STALE_MS = 15 * 60_000;

export type AntigravityConversationStateRecord = AntigravityConversationState & {
  backgroundState?: ThreadBackgroundState | null;
  backgroundUpdatedAt?: string | number | null;
};

export type AntigravityConversationRecord = AntigravityConversation & {
  backgroundState?: ThreadBackgroundState | null;
  backgroundUpdatedAt?: string | number | null;
};

export type AntigravityStatusOverview = AntigravityStatus & GlobalActivityOverview;
export type AntigravityPageRecord = AntigravityPage & { activity?: GlobalActivityOverview };

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function trustedBackgroundEvidenceMs(
  input: Pick<AntigravityConversationStateRecord, 'backgroundUpdatedAt' | 'runtime'>,
): number | undefined {
  const direct = parseTimestampMs(input.backgroundUpdatedAt);
  if (direct !== undefined) return direct;
  // Legacy 0.6.85 gateways omit `backgroundUpdatedAt` but include the exact last `stopped` hook timestamp in `runtime.lastEvent`.
  const hook = input.runtime?.lastEvent;
  if (hook?.kind === 'stopped') return parseTimestampMs(hook.at);
  return undefined;
}

export function normalizeAntigravityBackground(
  input: Pick<AntigravityConversationStateRecord, 'backgroundRunning' | 'backgroundState' | 'backgroundUpdatedAt' | 'runtime'>,
  now = Date.now(),
): { backgroundRunning: boolean; backgroundState: ThreadBackgroundState | null; backgroundUpdatedAt: string | null } {
  const parsedAt = trustedBackgroundEvidenceMs(input);
  const isoAt = parsedAt !== undefined ? new Date(parsedAt).toISOString() : null;
  if (input.backgroundState === null) {
    return { backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null };
  }
  if (input.backgroundState === 'stale') {
    return { backgroundRunning: false, backgroundState: 'stale', backgroundUpdatedAt: isoAt };
  }
  if (input.backgroundState === 'active' || input.backgroundRunning === true) {
    // Missing timestamp (e.g. legacy 0.6.85 payload without hook evidence) NEVER asserts live active
    // and NEVER stamps Date.now() on refresh — degrade cleanly to unverified `stale`.
    if (parsedAt === undefined || now - parsedAt > ANTIGRAVITY_BACKGROUND_STALE_MS) {
      return { backgroundRunning: false, backgroundState: 'stale', backgroundUpdatedAt: isoAt };
    }
    return { backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: isoAt };
  }
  return { backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null };
}

export function mergeAntigravityConversationEvent(
  row: AntigravityConversationRecord,
  event: AntigravityConversationStateRecord & { updatedAt?: string },
  now = Date.now(),
): AntigravityConversationRecord {
  // If a real live foreground->background transition is observed in-session on a legacy gateway
  // that omitted both backgroundUpdatedAt and runtime.lastEvent.at, stamp that transition once.
  const observedLiveTransition = row.status === 'running'
    && event.status === 'idle'
    && event.backgroundRunning === true
    && event.backgroundState !== 'stale'
    && trustedBackgroundEvidenceMs(event) === undefined;
  const normalizedInput = observedLiveTransition
    ? { ...event, backgroundUpdatedAt: new Date(now).toISOString() }
    : event;
  const bg = normalizeAntigravityBackground(normalizedInput, now);
  return {
    ...row,
    ...event,
    backgroundRunning: bg.backgroundRunning,
    backgroundState: bg.backgroundState,
    backgroundUpdatedAt: bg.backgroundUpdatedAt,
  };
}

export function resolveAntigravityControlState(
  session: AntigravityConversationStateRecord | undefined,
  controlSnapshot: AntigravityControlSnapshot | undefined,
  capabilities: Pick<AntigravityStatus['capabilities'], 'stop' | 'approve'> | undefined,
  connected: boolean,
  lastControls: AntigravityControlSnapshot | undefined,
  now = Date.now(),
) {
  const sessionBg = session ? normalizeAntigravityBackground(session, now) : undefined;
  const backgroundRunning = sessionBg?.backgroundRunning === true;
  const backgroundStale = session?.status !== 'running'
    && session?.status !== 'waiting'
    && sessionBg?.backgroundState === 'stale';
  const backgroundOnly = session?.status !== 'running'
    && session?.status !== 'waiting'
    && (backgroundRunning || backgroundStale);
  const isUnobservedNative = session?.status === 'idle'
    && session.revision === null
    && Boolean(session.nativeRevision);
  const hasFreshForegroundTurn = session?.status === 'running'
    || session?.status === 'waiting'
    || (!backgroundOnly && isUnobservedNative);
  const nativeState = controlSnapshot?.runState;
  const allowNativeActive = !backgroundOnly && hasFreshForegroundTurn;
  const effectiveState = backgroundOnly
    ? ('idle' as const)
    : nativeState === 'waiting' && allowNativeActive
      ? ('waiting' as const)
      : nativeState && nativeState !== 'unknown' && (nativeState === 'idle' || allowNativeActive)
        ? nativeState
        : session?.status;
  const waiting = effectiveState === 'waiting';
  const running = effectiveState === 'running';
  const canStopImmediate = Boolean(allowNativeActive && capabilities?.stop && controlSnapshot?.canStop);
  const nativeRequests = allowNativeActive && (capabilities?.approve || !connected)
    ? controlSnapshot?.requests ?? (!connected ? lastControls?.requests : undefined)
    : undefined;
  return {
    sessionBg,
    backgroundRunning,
    backgroundStale,
    backgroundOnly,
    hasFreshForegroundTurn,
    effectiveState,
    waiting,
    running,
    canStopImmediate,
    nativeRequests,
  };
}

export function reconcileAntigravitySnapshot(
  previous: readonly AntigravityConversationRecord[],
  incoming: readonly AntigravityConversationRecord[],
  deltas: ReadonlyMap<string, AntigravityConversationStateRecord & { updatedAt?: string }>,
  append: boolean,
  now = Date.now(),
): AntigravityConversationRecord[] {
  const merged = new Map<string, AntigravityConversationRecord>((append ? previous : []).map(row => [row.id, row]));
  for (const rawRow of incoming) {
    const bg = normalizeAntigravityBackground(rawRow, now);
    const normalized: AntigravityConversationRecord = {
      ...rawRow,
      backgroundRunning: bg.backgroundRunning,
      backgroundState: bg.backgroundState,
      backgroundUpdatedAt: bg.backgroundUpdatedAt,
    };
    const delta = deltas.get(rawRow.id);
    merged.set(rawRow.id, delta ? mergeAntigravityConversationEvent(normalized, delta, now) : normalized);
  }
  return [...merged.values()];
}

export function downgradeAntigravityOfflineRow(row: AntigravityConversationRecord): AntigravityConversationRecord {
  const hasBg = row.backgroundRunning === true || row.backgroundState === 'stale';
  if (!hasBg && row.status !== 'running' && row.status !== 'waiting') return row;
  return {
    ...row,
    status: 'idle',
    backgroundRunning: false,
    backgroundState: hasBg ? 'stale' : null,
    backgroundUpdatedAt: hasBg ? row.backgroundUpdatedAt ?? null : null,
  };
}

export function hasLiveAntigravityRow(
  row: Pick<AntigravityConversationStateRecord, 'status' | 'backgroundRunning'>,
): boolean {
  return row.status === 'running' || row.status === 'waiting' || row.backgroundRunning === true;
}

export function hasLiveAntigravityEvent(
  event: Pick<AntigravityConversationStateRecord, 'status' | 'backgroundRunning'>,
  overview?: GlobalActivityOverview,
): boolean {
  return event.status === 'running'
    || event.status === 'waiting'
    || event.status === 'idle'
    || event.backgroundRunning === true
    || ((overview?.runningCount ?? 0) + (overview?.waitingCount ?? 0) + (overview?.backgroundCount ?? 0) > 0);
}

export function shouldApplyAntigravityStatus(requestSeq: number, statusAppliedSeq: number): boolean {
  return requestSeq >= statusAppliedSeq;
}

export function extractAntigravityOverview(input: unknown): GlobalActivityOverview | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Record<string, unknown>;
  const count = (key: string) => typeof raw[key] === 'number' && Number.isFinite(raw[key]) && raw[key] >= 0 ? raw[key] as number : undefined;
  const conversationCount = count('conversationCount');
  const runningCount = count('runningCount');
  const waitingCount = count('waitingCount');
  const backgroundCount = count('backgroundCount');
  const staleBackgroundCount = count('staleBackgroundCount');
  const activityVersion = typeof raw.activityVersion === 'string' && raw.activityVersion.trim()
    ? raw.activityVersion.trim()
    : undefined;
  if (runningCount === undefined && waitingCount === undefined && backgroundCount === undefined && staleBackgroundCount === undefined) {
    return undefined;
  }
  return {
    ...(conversationCount !== undefined ? { conversationCount } : {}),
    ...(runningCount !== undefined ? { runningCount } : {}),
    ...(waitingCount !== undefined ? { waitingCount } : {}),
    ...(backgroundCount !== undefined ? { backgroundCount } : {}),
    ...(staleBackgroundCount !== undefined ? { staleBackgroundCount } : {}),
    ...(activityVersion !== undefined ? { activityVersion } : {}),
  };
}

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
  if (requestedMode === 'queue' && latest.backgroundRunning && latest.status !== 'waiting') {
    return latest.revision && latest.canQueue && capabilities?.queue ? { mode: 'queue', revision: latest.revision } : undefined;
  }
  const sendMode = active
    ? (requestedMode === 'queue' ? (latest.canQueue && capabilities?.queue ? 'queue' : undefined)
      : latest.canSteer && capabilities?.steer ? 'steer' : undefined)
    : latest.status === 'waiting' ? undefined
      : latest.revision && (latest.status === 'idle' || latest.backgroundRunning) ? 'idle'
        : latest.nativeRevision === conversationId && capabilities?.nativeSend ? 'native' : undefined;
  if (hasImages && sendMode === 'steer') return { error: ANTIGRAVITY_STEER_IMAGES_ERROR };
  const targetRevision = sendMode === 'native' ? latest.nativeRevision : latest.revision;
  if (!sendMode || !targetRevision) return undefined;
  return { mode: sendMode, revision: targetRevision };
}

export function antigravityRow(row: AntigravityConversationRecord, origin: string, now = Date.now()): ThreadSummaryModel {
  const bg = normalizeAntigravityBackground(row, now);
  const bgAt = bg.backgroundUpdatedAt ? Date.parse(bg.backgroundUpdatedAt) || undefined : undefined;
  return { id: row.id, agent: 'antigravity', ref: { gateway: origin, provider: 'antigravity', conversationId: row.id },
    title: antigravityConversationTitle(row.title), project: row.project.name,
    ...((row.project.workspaces?.length ?? 0) <= 1 && (row.project.workspace || row.project.workspaces?.[0])
      ? { cwd: row.project.workspace || row.project.workspaces?.[0] } : {}),
    updatedAt: Date.parse(row.updatedAt) || 0,
    state: row.status === 'unknown' ? 'idle' : row.status,
    backgroundRunning: bg.backgroundRunning,
    ...(bg.backgroundState ? { backgroundState: bg.backgroundState } : {}),
    ...(bgAt ? { backgroundUpdatedAt: bgAt } : {}) };
}

type ProviderState = AntigravityStatus['status'] | 'old-gateway' | 'checking' | 'disconnected' | 'error';
const statusLabels: Record<ProviderState, string> = {
  ready: '已连接', offline: '桌面离线', unconfigured: '项目未启用',
  'old-gateway': '网关待升级', checking: '正在检查', disconnected: '未连接', error: '状态读取失败',
};
const changed = 'provider/antigravity/conversation/changed';
const operationChanged = 'provider/antigravity/operation/changed';
const catalogueChanged = 'provider/antigravity/catalogue/changed';
type StateEvent = AntigravityConversationStateRecord & {
  provider: 'antigravity';
  conversationId: string;
  updatedAt?: string;
  historyChanged?: boolean;
  activity?: GlobalActivityOverview;
};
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
  const [result, setResult] = useState<{ origin: string; value: AntigravityStatusOverview }>();
  const [phase, setPhase] = useState<ProviderState>('checking');
  const [rows, setRows] = useState<AntigravityConversationRecord[]>([]);
  const [serverOverview, setServerOverview] = useState<{
    overview: GlobalActivityOverview;
    baseline?: AgentActivity;
    preferLoaded?: boolean;
  }>();
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [catalogueIndexing, setCatalogueIndexing] = useState<boolean>();
  const [error, setError] = useState('');
  const current = useRef<symbol | undefined>(undefined);
  const rowsRef = useRef<AntigravityConversationRecord[]>([]);
  const loadedRef = useRef(false);
  const cursorRef = useRef<string | null>(null);
  const indexingRef = useRef(false);
  const stateSeq = useRef(0);
  const statusAppliedSeq = useRef(0);
  const overviewAppliedSeq = useRef(0);
  const phaseRef = useRef<ProviderState>('checking');
  const syncedOverviewRef = useRef<GlobalActivityOverview | undefined>(undefined);
  const reconcileRefreshTimer = useRef<number | undefined>(undefined);
  const readRef = useRef<(next?: string) => Promise<void>>(async () => {});
  const prevPhase = useRef<ProviderState>('checking');
  const knownIds = useRef(new Set<string>());
  const pendingChanges = useRef(new Map<string, StateEvent>());
  const cursors = useRef(new Set<string>());
  const depth = useRef(1);
  const refreshAgain = useRef(false);
  const listScope = useRef({ origin, mounted: true });
  listScope.current.origin = origin;
  rowsRef.current = rows;
  loadedRef.current = loaded;
  cursorRef.current = cursor;
  phaseRef.current = phase;
  useEffect(() => { listScope.current.mounted = true; return () => { listScope.current.mounted = false; }; }, []);
  const status = result?.origin === origin ? result?.value : undefined;
  const canList = status?.capabilities.list === true;
  const indexing = connected && canList && (catalogueIndexing ?? status?.indexing === true);
  indexingRef.current = indexing;

  const baselineFor = useCallback((list: readonly AntigravityConversationRecord[], targetOrigin: string) =>
    countAgentActivity(list.map(row => antigravityRow(row, targetOrigin))).antigravity, []);

  const scheduleReconcileRefresh = useCallback(() => {
    if (current.current) {
      refreshAgain.current = true;
      return;
    }
    if (reconcileRefreshTimer.current !== undefined) return;
    reconcileRefreshTimer.current = window.setTimeout(() => {
      reconcileRefreshTimer.current = undefined;
      void readRef.current();
    }, 80);
  }, []);

  const check = useCallback(async (valid: () => boolean) => {
    if (!connected || !origin) return;
    const requestSeq = ++stateSeq.current;
    try {
      const info = await gateway.getAntigravityStatus({ gateway: origin }) as AntigravityStatusOverview;
      if (!valid() || !shouldApplyAntigravityStatus(requestSeq, statusAppliedSeq.current)) return;
      statusAppliedSeq.current = requestSeq;
      setResult({ origin, value: info });
      phaseRef.current = info.status;
      setPhase(info.status);
      if (info.status === 'ready') {
        const overview = extractAntigravityOverview(info);
        if (overview && requestSeq >= overviewAppliedSeq.current) {
          overviewAppliedSeq.current = requestSeq;
          // Preserve the snapshot-bound baseline (never re-baseline off stale rowsRef.current!)
          // and mark overview authoritative so drops (1 -> 0) and cross-bucket moves reconcile immediately.
          setServerOverview(previous => ({
            overview,
            baseline: previous?.baseline,
            preferLoaded: false,
          }));
          if (loadedRef.current) {
            const now = Date.now();
            const loadedThreads = rowsRef.current.map(row => antigravityRow(row, origin, now));
            const loadedActivity = countAgentActivity(loadedThreads).antigravity;
            const loadedActivityVersion = computeAgentActivityVersion(loadedThreads, 'antigravity');
            const needsRefresh = overviewNeedsListRefresh(loadedActivity, overview, {
              incomplete: Boolean(cursorRef.current) || indexingRef.current,
              loadedCount: rowsRef.current.length,
              previousOverview: syncedOverviewRef.current,
              loadedActivityVersion,
            });
            if (needsRefresh) scheduleReconcileRefresh();
          }
        } else if (!overview && loadedRef.current) {
          const loadedActivity = baselineFor(rowsRef.current, origin);
          if (legacyGatewayNeedsActivityRefresh(loadedActivity, undefined)) {
            scheduleReconcileRefresh();
          }
        }
      } else {
        overviewAppliedSeq.current = Math.max(overviewAppliedSeq.current, requestSeq);
        syncedOverviewRef.current = undefined;
        setServerOverview(undefined);
      }
    } catch (failure) {
      if (!valid() || !shouldApplyAntigravityStatus(requestSeq, statusAppliedSeq.current)) return;
      statusAppliedSeq.current = requestSeq;
      overviewAppliedSeq.current = Math.max(overviewAppliedSeq.current, requestSeq);
      setResult(undefined);
      syncedOverviewRef.current = undefined;
      setServerOverview(undefined);
      const nextPhase = (failure as AntigravityGatewayError).code === 'GATEWAY_UNSUPPORTED' ? 'old-gateway' : 'error';
      phaseRef.current = nextPhase;
      setPhase(nextPhase);
    }
  }, [baselineFor, connected, origin, scheduleReconcileRefresh]);

  const read = useCallback(async (next?: string) => {
    if (!connected || !origin || !canList) return;
    if (current.current) {
      if (!next) refreshAgain.current = true;
      return;
    }
    if (reconcileRefreshTimer.current !== undefined) {
      window.clearTimeout(reconcileRefreshTimer.current);
      reconcileRefreshTimer.current = undefined;
    }
    const token = Symbol();
    const requestSeq = ++stateSeq.current;
    current.current = token;
    pendingChanges.current.clear();
    setLoading(true);
    try {
      const visited = next ? new Set(cursors.current) : new Set<string>();
      const incoming: AntigravityConversationRecord[] = [];
      let pageCursor: string | null | undefined = next;
      let lastIndexing: boolean | undefined;
      let pageOverview: GlobalActivityOverview | undefined;
      let pages = 0;
      // Refresh the loaded range. Replacing only the first page would drop old rows each time
      // indexing publishes another batch, and keeping all old rows would retain deleted conversations.
      do {
        if (pageCursor) visited.add(pageCursor);
        const page = await gateway.listAntigravityConversations({ gateway: origin, cursor: pageCursor || undefined, limit: 30 }) as AntigravityPageRecord;
        if (current.current !== token) return;
        incoming.push(...(page.data as AntigravityConversationRecord[]));
        lastIndexing = page.indexing;
        const extracted = extractAntigravityOverview(page.activity);
        if (extracted) pageOverview = extracted;
        pageCursor = page.nextCursor && !visited.has(page.nextCursor) ? page.nextCursor : null;
        pages++;
      } while (!next && pages < depth.current && pageCursor);
      const deltas = new Map(pendingChanges.current);
      let latestDeltaOverview: GlobalActivityOverview | undefined;
      let deltaWithoutOverview = false;
      for (const delta of deltas.values()) {
        const extracted = extractAntigravityOverview(delta.activity);
        if (extracted) {
          latestDeltaOverview = extracted;
          deltaWithoutOverview = false;
        } else {
          deltaWithoutOverview = true;
        }
      }
      cursors.current = visited;
      if (next) depth.current++;
      setCursor(pageCursor ?? null);
      if (lastIndexing !== undefined) setCatalogueIndexing(lastIndexing);
      const nextRows = reconcileAntigravitySnapshot(rowsRef.current, incoming, deltas, Boolean(next));
      rowsRef.current = nextRows;
      knownIds.current = new Set(nextRows.map(row => row.id));
      setRows(nextRows);
      const resolvedOverview = latestDeltaOverview ?? pageOverview;
      const nextBaseline = baselineFor(nextRows, origin);
      const hasLiveData = nextRows.some(hasLiveAntigravityRow)
        || ((resolvedOverview?.runningCount ?? 0) + (resolvedOverview?.waitingCount ?? 0) + (resolvedOverview?.backgroundCount ?? 0) > 0);
      if (hasLiveData) {
        statusAppliedSeq.current = Math.max(statusAppliedSeq.current, requestSeq);
      }
      if (requestSeq >= overviewAppliedSeq.current || latestDeltaOverview) {
        overviewAppliedSeq.current = Math.max(overviewAppliedSeq.current, requestSeq);
        if (resolvedOverview) {
          syncedOverviewRef.current = resolvedOverview;
          setServerOverview({
            overview: resolvedOverview,
            baseline: nextBaseline,
            preferLoaded: deltaWithoutOverview,
          });
        } else {
          setServerOverview(previous => {
            if (!previous) return undefined;
            syncedOverviewRef.current = previous.overview;
            return { ...previous, baseline: nextBaseline, preferLoaded: deltaWithoutOverview };
          });
        }
      }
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
  }, [baselineFor, connected, origin, canList]);
  readRef.current = read;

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
    const refreshStatus = () => { if (!document.hidden) void check(() => valid); };
    document.addEventListener('visibilitychange', refreshStatus);
    const timer = window.setInterval(refreshStatus, phase === 'error' ? 5_000 : inChat ? 45_000 : 20_000);
    return () => { valid = false; document.removeEventListener('visibilitychange', refreshStatus); window.clearInterval(timer); };
  }, [check, connected, origin, inChat, phase]);

  useEffect(() => {
    current.current = undefined;
    refreshAgain.current = false;
    depth.current = 1;
    cursors.current.clear();
    if (reconcileRefreshTimer.current !== undefined) {
      window.clearTimeout(reconcileRefreshTimer.current);
      reconcileRefreshTimer.current = undefined;
    }
    stateSeq.current = 0;
    statusAppliedSeq.current = 0;
    overviewAppliedSeq.current = 0;
    syncedOverviewRef.current = undefined;
    setLoading(false);
    setLoaded(false);
    setCatalogueIndexing(undefined);
    rowsRef.current = [];
    setRows([]);
    setServerOverview(undefined);
    knownIds.current.clear();
    setCursor(null);
    setError('');
  }, [canList, origin]);

  useEffect(() => {
    const previous = prevPhase.current;
    prevPhase.current = phase;
    if (connected && canList && phase === 'ready' && previous !== 'ready') {
      void read();
    }
  }, [canList, connected, phase, read]);

  useEffect(() => {
    if (!connected || !origin || !canList) return;
    let debounce: number | undefined;
    const schedule = () => {
      // Throttle continuous discovery events rather than waiting for the entire scan to stop.
      if (debounce !== undefined) return;
      debounce = window.setTimeout(() => { debounce = undefined; void read(); }, 320);
    };
    const unsubscribe = conversationEvents(channel, event => {
      const eventSeq = ++stateSeq.current;
      overviewAppliedSeq.current = Math.max(overviewAppliedSeq.current, eventSeq);
      if (current.current) pendingChanges.current.set(event.conversationId, event);
      const nextRows = rowsRef.current.map(row => row.id === event.conversationId ? mergeAntigravityConversationEvent(row, event) : row);
      rowsRef.current = nextRows;
      setRows(nextRows);
      const eventOverview = extractAntigravityOverview(event.activity);
      if (hasLiveAntigravityEvent(event, eventOverview)) {
        statusAppliedSeq.current = Math.max(statusAppliedSeq.current, eventSeq);
        if (phaseRef.current !== 'ready') {
          void check(() => listScope.current.mounted && listScope.current.origin === origin);
        }
      }
      if (eventOverview) {
        syncedOverviewRef.current = eventOverview;
        setServerOverview({ overview: eventOverview, baseline: baselineFor(nextRows, origin), preferLoaded: false });
      } else {
        setServerOverview(previous => previous ? { ...previous, preferLoaded: true } : undefined);
      }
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
      if (reconcileRefreshTimer.current !== undefined) {
        window.clearTimeout(reconcileRefreshTimer.current);
        reconcileRefreshTimer.current = undefined;
      }
    };
  }, [baselineFor, canList, channel, check, connected, origin, read]);

  useEffect(() => {
    if (!indexing) return;
    const timer = window.setInterval(() => { if (!document.hidden && !current.current) void read(); }, 4500);
    return () => window.clearInterval(timer);
  }, [indexing, read]);

  return {
    status, phase, rows: canList ? rows : [], statusLabel: statusLabels[connected ? phase : 'disconnected'],
    incompatible: connected && (phase === 'old-gateway' || phase === 'unconfigured'),
    loading: loading || (canList && !loaded && !error), indexing, more: Boolean(cursor), error,
    overview: connected && phase === 'ready' ? serverOverview?.overview : undefined,
    overviewBaseline: connected && phase === 'ready' ? serverOverview?.baseline : undefined,
    overviewPreferLoaded: connected && phase === 'ready' ? Boolean(serverOverview?.preferLoaded) : false,
    refresh() { void read(); void check(() => listScope.current.mounted && listScope.current.origin === origin); },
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
  if (op.code === 'queue_cancelled') return '已取消排队。';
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
  origin?: string;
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
  const { origin, conversationId, op, getPending, remember, clearSentDraft, acknowledgeDraft, setNotice, read, now = Date.now } = deps;
  const slot = operationSlot(op.mode);
  const current = getPending(slot);
  if (!current || current.id !== op.opId || op.provider !== 'antigravity' || op.conversationId !== conversationId || current.mode !== op.mode) return;
  if (op.status === 'applied' || op.status === 'failed' || op.status === 'state_changed') {
    if (slot !== 'stop') {
      if (op.status === 'applied') clearSentDraft(current.text, current.images);
      acknowledgeDraft();
    }
    remember(slot);
    const noticeText = resultNotice(op);
    setNotice({ text: noticeText, temporary: op.status === 'applied' });
    if (origin && slot !== 'stop') {
      const ok = op.status === 'applied';
      emitAntigravityDelivery(origin, conversationId, op.opId, ok ? 'accepted' : 'failed', op.mode, noticeText, !ok);
    }
    read();
  } else {
    const downgradeToPending = (current.status === 'accepted' || current.status === 'unknown') && op.status === 'pending';
    const expiredUnknownRecovery = current.status === 'unknown' && op.status === 'accepted' &&
      now() - current.since > ANTIGRAVITY_OPERATION_TIMEOUT_MS;
    if (!downgradeToPending && !expiredUnknownRecovery && (!current.submitted || current.status !== op.status)) {
      if (current.status === 'unknown' && op.status === 'accepted') setNotice(undefined);
      const nextPending = { ...current, status: op.status, submitted: true };
      remember(slot, nextPending);
      if (origin && slot !== 'stop') {
        const phase: DeliveryPhase = op.status === 'unknown'
          ? 'uncertain'
          : op.mode === 'queue'
            ? 'queued_remote'
            : 'submitting';
        emitAntigravityDelivery(origin, conversationId, op.opId, phase, op.mode, pendingNotice(nextPending), true);
      }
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
      const msg = reason?.message || fallbackText;
      setNotice({ text: msg });
      if (slot !== 'stop') {
        emitAntigravityDelivery(origin, conversationId, op.id, definite ? 'failed' : 'uncertain', mode, msg, true);
      }
      read();
    }
  } catch (failure) {
    if (!dispatched) {
      if (slot !== 'stop') {
        emitAntigravityDelivery(
          origin,
          conversationId,
          op.id,
          'failed',
          mode,
          failure instanceof Error ? failure.message : '发送失败，草稿已保留。',
          true,
        );
      }
      throw failure;
    }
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
  const [session, setSession] = useState<AntigravityConversationStateRecord>();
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
  const [updatingQueue, setUpdatingQueue] = useState<string>();
  const queueUpdate = useRef<string | undefined>(undefined);
  const submittingIds = useRef(new Set<string>());
  const stateRevision = useRef(0);
  const lifetime = useRef(Symbol());
  const request = useRef<symbol | undefined>(undefined);
  const refreshAgain = useRef(false);
  const [historyPages] = useState(() => new HistoryPagination());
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
    if (before && !historyPages.accepts(before)) return;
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
      const anchor = before ? historyPages.anchor : undefined;
      historyPages.accept(incoming.map(item => item.key), before, page.nextCursor);
      setMessages(old => reconcileAntigravityHistory(old, incoming, Boolean(before), anchor));
      setCursor(historyPages.cursor);
      setError('');
      setLoaded(true);
      historyRetryAttempt.current = 0;
      if (!before) {
        setVerified(true);
        void readUsage(page.items.at(-1)?.id ?? '');
      }
    } catch (failure) {
      if (request.current === token) {
        const status = (failure as { data?: { httpStatus?: number } })?.data?.httpStatus;
        if (before && status === 400) {
          historyPages.reset();
          setCursor(null);
          refreshAgain.current = true;
        } else if (isGatewayReadInterrupted(failure)) {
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
  }, [canRead, origin, conversationId, readUsage, historyPages]);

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
      origin,
      conversationId,
      op,
      getPending: slot => pendingRef.current[slot],
      remember,
      clearSentDraft: (text, images) => draft.clearSent(text, images),
      acknowledgeDraft: () => draft.acknowledge(),
      setNotice,
      read: () => { void read(); },
    });
  }, [conversationId, draft, origin, read, remember]);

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
      setSession(previous => {
        const observedLiveTransition = previous?.status === 'running'
          && event.status === 'idle'
          && event.backgroundRunning === true
          && event.backgroundState !== 'stale'
          && trustedBackgroundEvidenceMs(event) === undefined;
        const normalizedInput = observedLiveTransition
          ? { ...event, backgroundUpdatedAt: new Date(lastEvent).toISOString() }
          : event;
        const bg = normalizeAntigravityBackground(normalizedInput, lastEvent);
        return { ...event, backgroundRunning: bg.backgroundRunning, backgroundState: bg.backgroundState, backgroundUpdatedAt: bg.backgroundUpdatedAt };
      });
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
  const {
    sessionBg,
    backgroundRunning,
    backgroundOnly,
    effectiveState,
    waiting,
    running,
    canStopImmediate,
    nativeRequests,
  } = resolveAntigravityControlState(session, control.snapshot, status?.capabilities, connected, lastControls);
  const runningRevision = running && session?.status === 'running' ? session.revision : null;
  const canSteer = Boolean(canWrite && running && status?.capabilities.steer && (session?.canSteer || !runningRevision));
  const canQueue = Boolean(write && status?.capabilities.queue && (running && (session?.canQueue || !runningRevision) ||
    backgroundOnly && !waiting && session?.canQueue && status.capabilities.queueActions && !nextModelId));
  const canStopNext = Boolean(canWrite && status?.capabilities.stopNext && runningRevision && session?.canStopNext);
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
  const stopHint = !backgroundOnly && (running || waiting) && status?.capabilities.stop && !canStopImmediate && !canStopNext
    ? stopUnavailable === 'test_scope_only' ? '此对话请在电脑上立即停止。'
      : stopUnavailable === 'cancelling' ? 'Antigravity 正在停止当前执行。'
        : '电脑尚未确认当前执行轮次，如需立即停止请在电脑上操作。'
    : canStopImmediate && stopBlocked ? '正在核对上一次控制操作。' : undefined;

  const submit = async (mode: AntigravityOperation['mode'], revision: string, text = '', attachments: DraftImage[] = [], delivery?: DeliveryObserver) => {
    if (!connected || !verified) {
      if (delivery) emitAntigravityDelivery(origin, conversationId, delivery.opId, 'failed', mode, '连接或对话尚未同步，草稿已保留。', true);
      return;
    }
    const action = draft.begin();
    if (!action) {
      if (delivery) emitAntigravityDelivery(origin, conversationId, delivery.opId, 'failed', mode, '有操作等待确认，未发送。', true);
      return;
    }
    if (delivery) {
      agDeliveryObservers.set(delivery.opId, delivery.onUpdate);
      emitAntigravityDelivery(origin, conversationId, delivery.opId, 'submitting', mode, '正在提交到电脑…', true);
    }
    const life = lifetime.current;
    try {
      await runAntigravitySubmit({
        origin,
        conversationId,
        mode,
        revision,
        text,
        attachments,
        opId: delivery?.opId,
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

  const canManage = controlEnabled && status?.capabilities.queueActions && channel.supportsProviderRpc();
  const waitingDelivery: NonNullable<ChatModel['waitingDelivery']> = [];
  if (canManage) {
    for (const item of control.snapshot?.waitingDelivery ?? []) {
      waitingDelivery.push({ id: item.opId, text: [item.preview, item.hasImages ? '含图片' : ''].filter(Boolean).join(' · '), status: 'queued' });
    }
    const queued = session?.queuedOperation ?? (pending.queue?.submitted && pending.queue.status === 'pending'
      ? { opId: pending.queue.id } : undefined);
    if (queued && !waitingDelivery.some(item => item.id === queued.opId)) {
      const local = pending.queue?.id === queued.opId ? pending.queue : undefined;
      waitingDelivery.push({ id: queued.opId, status: 'queued', text: local?.text || (local?.images?.length ? '图片' : undefined) });
    }
  }
  const inQueue = (id?: string) => Boolean(id && waitingDelivery.some(item => item.id === id));
  const actions: ChatActions = {
    updateQueue: canManage ? async (targetOpId, action) => {
      if (!inQueue(targetOpId) || queueUpdate.current) return;
      const life = lifetime.current;
      const opId = crypto.randomUUID();
      queueUpdate.current = opId;
      setUpdatingQueue(targetOpId);
      setNotice(undefined);
      try {
        const response = await writeApi.updateAntigravityQueue({ conversationId, targetOpId, opId, action });
        if (lifetime.current !== life) return;
        if (response.status !== 'applied') {
          setNotice({ text: response.code === 'queue_removed_send_failed' ? '消息已移出队列，但未发出。请核对草稿。'
            : response.status === 'state_changed' ? '排队状态已变化，正在重新读取。' : '排队操作未完成，请核对原对话。' });
          return;
        }
        const cancelled = action === 'cancel';
        let matched = control.queueUpdated(targetOpId, action);
        for (const slot of ['queue', 'message'] as const) {
          const local = pendingRef.current[slot];
          if (local?.id !== targetOpId) continue;
          matched = true;
          remember(slot, cancelled ? undefined : { ...local, submitted: true, status: 'accepted', since: Date.now() });
        }
        if (matched && cancelled) draft.acknowledge();
        setSession(previous => previous?.queuedOperation?.opId === targetOpId ? { ...previous, queuedOperation: null } : previous);
        setNotice({ text: cancelled ? '已取消排队。' : '已请求立即发送，正在核对原对话。', temporary: true });
      } catch {
        if (lifetime.current === life) setNotice({ text: '排队操作结果未确认，请先核对原对话，避免重复发送。' });
      } finally {
        if (queueUpdate.current === opId) {
          queueUpdate.current = undefined;
          setUpdatingQueue(undefined);
        }
        if (lifetime.current === life) { control.reread(); void read(); }
      }
    } : undefined,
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
      if (id === '' || controlModels.some(model => model.id === id)) selectModelId(id);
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
      for (const slot of operationSlots) {
        const op = pendingRef.current[slot];
        if (op?.status === 'unknown' && !inQueue(op.id)) remember(slot);
      }
      draft.acknowledge();
      if (control.uncertain && !inQueue(control.pendingOpId)) control.acknowledge();
      setNotice(undefined);
    },
    async send(text, mode, delivery) {
      const life = lifetime.current;
      const clean = text.trim();
      const attachments = [...(draft.get().images ?? [])];
      const hasDraftContent = () => Boolean(draft.get().text.trim() || (draft.get().images?.length ?? 0) > 0);
      const notifyFail = (detail: string) => {
        if (delivery) emitAntigravityDelivery(origin, conversationId, delivery.opId, 'failed', mode, detail, hasDraftContent());
      };
      if (!connected || !verified || (!clean && !attachments.length) || pendingRef.current.message || pendingRef.current.stop || queueBusy ||
          current.uncertain || control.uncertain || control.working) {
        notifyFail('当前对话暂不可发送，请核对原对话状态。');
        return false;
      }
      if (mode === 'queue' && (pendingRef.current.queue || session?.queuedOperation)) {
        notifyFail('当前对话已有排队消息，未重复提交。');
        return false;
      }
      if (attachments.length > 0 && status?.capabilities.images !== true) {
        const msg = '当前电脑网关暂不支持 Antigravity 发送图片，请移除图片或升级网关后重试。';
        notifyFail(msg);
        throw new Error(msg);
      }
      if (attachments.length > 0 && mode === 'steer') {
        notifyFail(ANTIGRAVITY_STEER_IMAGES_ERROR);
        throw new Error(ANTIGRAVITY_STEER_IMAGES_ERROR);
      }
      if ((nextModelId || verifiedIdleModel) && mode === 'idle') {
        const selectedModel = nextModelId ? nextModel : verifiedIdleModel;
        if (!selectedModel || waiting || running) {
          const msg = '请在原对话空闲时重新确认下一轮模型，草稿已保留。';
          notifyFail(msg);
          throw new Error(msg);
        }
        const action = draft.begin();
        if (!action) {
          notifyFail('有操作等待确认，未发送。');
          return false;
        }
        setNotice(undefined);
        try {
          const images = attachments.length ? await antigravityImageAttachments(origin, conversationId, attachments) : undefined;
          if (lifetime.current !== life) throw new Error('连接或对话已变化，消息没有发出。');
          await control.submit({
            action: 'send_model', model: selectedModel.id, text: clean,
            ...(images?.length ? { images } : {}),
          }, attachments, delivery);
        } catch (err) {
          notifyFail(err instanceof Error ? err.message : '发送失败，草稿已保留。');
          throw err;
        } finally { action.finish(); }
        return false;
      }
      // Resolve the user's action against the most recent state of this exact conversation.
      // A button can still reflect a previous run while the desktop is already on the next one.
      const latest = await gateway.readAntigravityMessages({ gateway: origin, conversationId, limit: 1 }).catch(error => {
        const msg = isGatewayReadInterrupted(error) ? '连接暂不可用，消息没有发出，草稿已保留。'
          : error instanceof Error ? error.message : '发送失败，草稿已保留。';
        notifyFail(msg);
        if (isGatewayReadInterrupted(error)) throw new Error(msg);
        throw error;
      });
      if (lifetime.current !== life) {
        const msg = '连接或对话已变化，消息没有发出。';
        notifyFail(msg);
        throw new Error(msg);
      }
      if (latest.provider !== 'antigravity' || latest.conversationId !== conversationId) {
        const msg = '未发送。无法确认目标对话，草稿已保留。';
        notifyFail(msg);
        throw new Error(msg);
      }
      const plan = selectAntigravitySendMode(latest, conversationId, status?.capabilities, mode, attachments.length > 0);
      if (!plan) {
        void read();
        const msg = '未发送。Antigravity 暂未提供能接收这条指令的执行状态，草稿已保留。';
        notifyFail(msg);
        throw new Error(msg);
      }
      if ('error' in plan) {
        notifyFail(plan.error);
        throw new Error(plan.error);
      }
      await submit(plan.mode, plan.revision, clean, attachments, delivery);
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
  const activeNotices = [notice?.text, control.accepted && !inQueue(control.pendingOpId) ? '已受理，正在核对 Antigravity 原对话。'
    : control.checkingPrevious ? '正在核对 Antigravity 原对话。' : undefined,
    ...unsettled.filter(op => !inQueue(op.id) && (op.mode !== 'queue' || op.status === 'unknown')).map(pendingNotice)].filter(Boolean).join(' ');
  const shownMessages = loaded ? messages : cachedMessages;
  const hasCachedPreview = !loaded && cachedMessages.length > 0;
  const sessionBgAt = sessionBg?.backgroundUpdatedAt ? Date.parse(sessionBg.backgroundUpdatedAt) || undefined : undefined;
  return { actions, chat: {
    thread: {
      ...thread,
      state: effectiveState === 'unknown' ? 'idle' : effectiveState ?? thread.state,
      backgroundRunning,
      backgroundState: sessionBg?.backgroundState ?? undefined,
      backgroundUpdatedAt: sessionBgAt,
    },
    messages: shownMessages, running,
    targetTurnId: runningRevision ?? undefined, selectedNextModel: nextModel?.id,
    requests: [], nativeRequests, hasOlder: loaded && !!cursor, loadingOlder: loading && (loaded || hasCachedPreview), loading: loading && !loaded && !hasCachedPreview, runningSince, runningStep, pendingQueue,
    waitingDelivery, updatingQueue,
    ready: connected && verified, steerLabel: '下一步引导', stopLabel: '立即停止',
    stopBlocked, stopHint,
    lastInvocation, accountQuota: accountReading?.quota, accountQuotaReadFailed: accountReading?.readFailed,
    contextUsage, model: modelLabel,
    nextModel: controlModels.length ? { label: modelLabel, selected: nextModelId || currentModelId || '',
      following: !nextModelId, desktopLabel: currentModelLabel,
      options: [{ id: '', label: '跟随桌面' }, ...controlModels] } : undefined,
    draft: current.text, draftImages: current.images, imageOrigin: origin, draftPlaceholder: '先写草稿，对话可发送时再发…',
    working: Boolean(updatingQueue) || current.working || control.working || inQueue(control.pendingOpId) ||
      inQueue(pending.message?.id) ||
      unsettled.some(op => op.status !== 'unknown' && (op.mode !== 'queue' || !op.submitted)),
    uncertain: current.uncertain || control.uncertain && !inQueue(control.pendingOpId) ||
      unsettled.some(op => op.status === 'unknown' && !inQueue(op.id)),
    capabilities: { send: !waiting && Boolean(!running && (canSendIdle || canSendNative || verifiedIdleModel) || canSteer || canQueue), steer: canSteer, queue: canQueue,
      stop: canStopImmediate || canStopNext, approve: Boolean(nativeRequests?.length) },
    backgroundRunning: backgroundRunning || Boolean(session?.backgroundRunning === true && backgroundOnly && canQueue),
    error, notice: activeNotices || (running && !canSteer && !canQueue
      ? lastEvent?.kind === 'stopped' ? 'Antigravity 仍在后台处理，暂未开放排队和引导。'
        : '暂未确认可操作的轮次，可以先写草稿。'
      : undefined),
  } };
}
