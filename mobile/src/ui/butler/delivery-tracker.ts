import type { AgentId, DeliveryObserver, DeliveryPhase, DeliveryUpdate, SendMode } from '../types';
import type { ButlerLifecycleState, ButlerWatchFrame } from './protocol';

export const DELIVERY_PHASE_LABELS: Record<DeliveryPhase, string> = {
  queued_local: '手机待发',
  submitting: '提交中',
  queued_remote: '电脑已排队',
  accepted: '电脑已接收',
  failed: '发送失败',
  uncertain: '结果未确认',
};

export interface DeliveryRecord {
  opId: string;
  gateway: string;
  agent: AgentId;
  threadId: string;
  scope?: string;
  title: string;
  mode?: SendMode;
  text: string;
  imageCount: number;
  phase: DeliveryPhase;
  detail?: string;
  draftPreserved: boolean;
  createdAt: number;
  updatedAt: number;
  taskId?: string;
  watchId?: string;
  runId?: string;
  lifecycleState?: ButlerLifecycleState;
  watchEnabled?: boolean;
  lastSteerPreview?: string;
}

export interface BeginDeliveryInput {
  gateway: string;
  agent: AgentId;
  threadId: string;
  scope?: string;
  title: string;
  mode?: SendMode;
  text: string;
  imageCount: number;
  initialPhase?: DeliveryPhase;
  detail?: string;
  draftPreserved?: boolean;
  taskId?: string;
}

export interface AttachWatchMetadata {
  taskId?: string;
  watchId?: string;
  runId?: string;
  lifecycleState?: ButlerLifecycleState;
  watchEnabled: boolean;
  lastSteerPreview?: string;
}

const MAX_RECORDS = 20;
const TERMINAL_PHASES = new Set<DeliveryPhase>(['accepted', 'failed']);

function sameScope(a?: string, b?: string): boolean {
  return (a ?? '') === (b ?? '');
}

/**
 * In-memory operation-bound delivery receipt tracker.
 * - Strictly zero localStorage persistence.
 * - LRU capped at <= 20 cards.
 * - Cleared on gateway switch, pairing forget, or reset().
 * - Zero auto-retry; strictly tracks real delivery lifecycle receipts.
 * - Keeps execution lifecycleState separate from delivery phase (`accepted` != `completed`).
 */
export class ButlerDeliveryTracker {
  private gateway: string | undefined;
  private readonly records = new Map<string, DeliveryRecord>();
  private readonly listeners = new Set<() => void>();
  private confirmLock = false;
  private version = 0;

  constructor(gateway?: string) {
    this.gateway = gateway;
  }

  get size(): number {
    return this.records.size;
  }

  get locked(): boolean {
    return this.confirmLock;
  }

  getVersion(): number {
    return this.version;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.version++;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* listener errors must not corrupt tracker state */
      }
    }
  }

  setGateway(nextGateway?: string): void {
    if (this.gateway === nextGateway) return;
    this.gateway = nextGateway;
    this.clear();
  }

  clear(): void {
    this.confirmLock = false;
    if (this.records.size === 0) return;
    this.records.clear();
    this.notify();
  }

  acquireConfirmLock(): boolean {
    if (this.confirmLock) return false;
    this.confirmLock = true;
    return true;
  }

  releaseConfirmLock(): void {
    this.confirmLock = false;
  }

  get(opId: string): DeliveryRecord | undefined {
    return this.records.get(opId);
  }

  list(): DeliveryRecord[] {
    return [...this.records.values()];
  }

  unfinished(): DeliveryRecord[] {
    return [...this.records.values()].filter(rec => !TERMINAL_PHASES.has(rec.phase));
  }

  private evictIfNeeded(): void {
    while (this.records.size > MAX_RECORDS) {
      // Prefer evicting oldest terminal record first; if all non-terminal, evict oldest overall.
      let evictKey: string | undefined;
      for (const [id, rec] of this.records) {
        if (TERMINAL_PHASES.has(rec.phase)) {
          evictKey = id;
          break;
        }
      }
      if (!evictKey) {
        evictKey = this.records.keys().next().value;
      }
      if (!evictKey) break;
      this.records.delete(evictKey);
    }
  }

  begin(input: BeginDeliveryInput): { opId: string; record: DeliveryRecord; observer: DeliveryObserver } {
    if (this.gateway && input.gateway !== this.gateway) {
      this.setGateway(input.gateway);
    } else if (!this.gateway) {
      this.gateway = input.gateway;
    }
    const opId = crypto.randomUUID();
    const now = Date.now();
    const record: DeliveryRecord = {
      opId,
      gateway: input.gateway,
      agent: input.agent,
      threadId: input.threadId,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      title: input.title,
      ...(input.mode ? { mode: input.mode } : {}),
      text: input.text,
      imageCount: input.imageCount,
      phase: input.initialPhase ?? 'submitting',
      ...(input.detail ? { detail: input.detail } : {}),
      draftPreserved: Boolean(input.draftPreserved),
      createdAt: now,
      updatedAt: now,
      ...(input.taskId ? { taskId: input.taskId } : {}),
    };
    this.records.set(opId, record);
    this.evictIfNeeded();
    this.notify();

    const observer: DeliveryObserver = {
      opId,
      onUpdate: update => {
        this.apply(update);
      },
    };
    return { opId, record, observer };
  }

  recordImmediateFailure(input: Omit<BeginDeliveryInput, 'initialPhase'> & { detail: string; draftPreserved: boolean }): DeliveryRecord {
    return this.begin({
      ...input,
      initialPhase: 'failed',
      detail: input.detail,
      draftPreserved: input.draftPreserved,
    }).record;
  }

  apply(update: DeliveryUpdate): boolean {
    if (!update || typeof update.opId !== 'string') return false;
    if (this.gateway && update.gateway !== this.gateway) return false;
    const existing = this.records.get(update.opId);
    if (!existing) return false;
    if (
      existing.gateway !== update.gateway ||
      existing.agent !== update.agent ||
      existing.threadId !== update.threadId ||
      !sameScope(existing.scope, update.scope)
    ) {
      return false;
    }

    // Terminal phases (accepted / failed) are immutable and never downgraded by late/out-of-order updates.
    if (TERMINAL_PHASES.has(existing.phase)) return false;

    // Avoid downgrading queued_remote back to queued_local/submitting on stale ticks.
    if (existing.phase === 'queued_remote' && (update.phase === 'queued_local' || update.phase === 'submitting')) {
      return false;
    }

    const updated: DeliveryRecord = {
      ...existing,
      phase: update.phase,
      ...(update.mode ? { mode: update.mode } : {}),
      detail: update.detail ?? (update.phase === 'accepted' ? undefined : existing.detail),
      draftPreserved: update.draftPreserved !== undefined
        ? Boolean(update.draftPreserved)
        : update.phase === 'accepted'
          ? false
          : existing.draftPreserved,
      updatedAt: Math.max(existing.updatedAt, update.updatedAt || Date.now()),
    };

    // Refresh LRU order on update.
    this.records.delete(update.opId);
    this.records.set(update.opId, updated);
    this.notify();
    return true;
  }

  attachWatch(opId: string, meta: AttachWatchMetadata): boolean {
    const existing = this.records.get(opId);
    if (!existing) return false;
    const updated: DeliveryRecord = {
      ...existing,
      ...(meta.taskId ? { taskId: meta.taskId } : {}),
      ...(meta.watchId ? { watchId: meta.watchId } : meta.taskId ? { watchId: meta.taskId } : {}),
      ...(meta.runId ? { runId: meta.runId } : {}),
      ...(meta.lifecycleState ? { lifecycleState: meta.lifecycleState } : {}),
      watchEnabled: meta.watchEnabled,
      ...(meta.lastSteerPreview !== undefined ? { lastSteerPreview: meta.lastSteerPreview } : {}),
      updatedAt: Math.max(existing.updatedAt, Date.now()),
    };
    this.records.set(opId, updated);
    this.notify();
    return true;
  }

  applyWatchFrame(frame: ButlerWatchFrame): boolean {
    if (this.records.size === 0) return false;
    let changed = false;

    if (frame.type === 'butler.watch.snapshot') {
      for (const [opId, rec] of this.records) {
        const matched = frame.watches.find(w =>
          (rec.watchId && (w.watchId === rec.watchId || w.taskId === rec.watchId)) ||
          (rec.taskId && w.taskId === rec.taskId) ||
          (w.lastOpId && w.lastOpId === opId) ||
          (w.agent === rec.agent && w.threadId === rec.threadId && sameScope(w.scope, rec.scope)),
        );
        if (!matched) continue;
        const next: DeliveryRecord = {
          ...rec,
          taskId: matched.taskId,
          watchId: matched.watchId,
          ...(matched.runId ? { runId: matched.runId } : {}),
          lifecycleState: matched.lifecycleState,
          watchEnabled: matched.watchEnabled,
          ...(matched.lastSteerPreview ? { lastSteerPreview: matched.lastSteerPreview } : {}),
          updatedAt: Math.max(rec.updatedAt, matched.updatedAt || Date.now()),
        };
        this.records.set(opId, next);
        changed = true;
      }
      if (changed) this.notify();
      return changed;
    }

    if (frame.type === 'butler.watch.muted') {
      for (const [opId, rec] of this.records) {
        const matchesId = Boolean(
          (frame.watchId && (rec.watchId === frame.watchId || rec.taskId === frame.watchId)) ||
          (frame.taskId && rec.taskId === frame.taskId),
        );
        const matchesThread = Boolean(
          frame.agent &&
          frame.threadId &&
          rec.agent === frame.agent &&
          rec.threadId === frame.threadId &&
          sameScope(rec.scope, frame.scope),
        );
        if (!matchesId && !matchesThread) continue;
        const nextWatchEnabled = frame.removed
          ? false
          : frame.watchEnabled !== undefined
            ? frame.watchEnabled
            : rec.watchEnabled;
        if (nextWatchEnabled !== rec.watchEnabled) {
          this.records.set(opId, {
            ...rec,
            watchEnabled: nextWatchEnabled,
            updatedAt: Math.max(rec.updatedAt, Date.now()),
          });
          changed = true;
        }
      }
      if (changed) this.notify();
      return changed;
    }

    if (frame.type === 'butler.watch.event') {
      for (const [opId, rec] of this.records) {
        const matchesOp = Boolean(frame.opId && frame.opId === opId);
        const matchesId = Boolean(
          (frame.watchId && (rec.watchId === frame.watchId || rec.taskId === frame.watchId)) ||
          (frame.taskId && rec.taskId === frame.taskId),
        );
        const matchesThread =
          rec.agent === frame.agent &&
          rec.threadId === frame.threadId &&
          sameScope(rec.scope, frame.scope) &&
          (rec.watchEnabled === true || rec.phase === 'accepted' || rec.phase === 'queued_remote');
        if (!matchesOp && !matchesId && !matchesThread) continue;
        const resolvedLifecycle = frame.lifecycleState
          ?? (frame.cleared && rec.lifecycleState === 'needs_me'
            ? (rec.phase === 'queued_remote' ? 'queued_remote' : 'accepted')
            : undefined);
        const next: DeliveryRecord = {
          ...rec,
          ...(frame.taskId ? { taskId: frame.taskId } : {}),
          ...(frame.watchId ? { watchId: frame.watchId } : frame.taskId ? { watchId: frame.taskId } : {}),
          ...(frame.runId ? { runId: frame.runId } : {}),
          ...(resolvedLifecycle ? { lifecycleState: resolvedLifecycle } : {}),
          ...(frame.watchEnabled !== undefined ? { watchEnabled: frame.watchEnabled } : {}),
          ...(frame.lastSteerPreview ? { lastSteerPreview: frame.lastSteerPreview } : {}),
          updatedAt: Math.max(rec.updatedAt, frame.updatedAt || Date.now()),
        };
        this.records.set(opId, next);
        changed = true;
      }
      if (changed) this.notify();
      return changed;
    }

    return false;
  }

  reconcile(inspect: (record: DeliveryRecord) => DeliveryUpdate | undefined): void {
    for (const record of this.unfinished()) {
      const fresh = inspect(record);
      if (fresh) this.apply(fresh);
    }
  }
}
