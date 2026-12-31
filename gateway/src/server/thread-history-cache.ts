import type { ClientRpcMethod } from '../shared/protocol.js';
import type { TurnTiming } from '../shared/turn-timing.js';
import { readConversationHistoryPage, readThreadHistoryPage } from './thread-history.js';
import { readThreadTimings } from './thread-open.js';

type Request = (method: ClientRpcMethod, params: unknown) => Promise<unknown>;
type HistoryResult = Awaited<ReturnType<typeof readThreadHistoryPage>>;
type ConversationResult = Awaited<ReturnType<typeof readConversationHistoryPage>>;
type AnyHistoryResult = HistoryResult | ConversationResult;
type TimingsResult = Awaited<ReturnType<typeof readThreadTimings>>;

const MAX_ENTRIES = 600;
const MAX_BYTES = 48 * 1024 * 1024;
const MAX_THREADS = 16;
const ENTRY_TTL_MS = 30 * 60_000;
const HEAD_TTL_MS = 3_000;
const MAX_HEAD_ENTRIES = 32;
const MAX_HEAD_BYTES = 8 * 1024 * 1024;
const PREWARM_ITEM_CAP = 5200;
const PREWARM_PAGE_DELAY_MS = 120;
const PREWARM_MAX_PAGE_BYTES = 1024 * 1024;
const PREWARM_RETRY_BACKOFF_MS = 30_000;
const FOREGROUND_QUIET_MS = 400;
const COVERAGE_PAGE_CAP = 50;
const COVERAGE_TURN_CAP = 20000;

interface Entry {
  value: AnyHistoryResult | TimingsResult;
  bytes: number;
  savedAt: number;
  threadId: string;
}

interface HeadEntry {
  value: HistoryResult;
  bytes: number;
  savedAt: number;
  threadId: string;
}

interface HeadInFlight {
  threadId: string;
  stamp: object;
  promise: Promise<HistoryResult>;
}

interface PrewarmState {
  generation: number;
  walking: boolean;
  done: boolean;
  failedAt: number;
  idleWaiters: Array<() => void>;
  lostWhileWalking: boolean;
}

interface CoverageState {
  turns: Map<string, TurnTiming>;
  bytes: number;
  cursor: string | null;
  started: boolean;
  exhausted: boolean;
  chain: Promise<void>;
}

const COVERAGE_TURN_OVERHEAD_BYTES = 128;

function turnTimingBytes(turn: TurnTiming): number {
  return Buffer.byteLength(JSON.stringify(turn)) +
    Buffer.byteLength(JSON.stringify(turn.id)) + COVERAGE_TURN_OVERHEAD_BYTES;
}

export class ThreadHistoryCache {
  private entries = new Map<string, Entry>();
  private headEntries = new Map<string, HeadEntry>();
  private headInFlight = new Map<string, HeadInFlight>();
  private headStamps = new Map<string, object>();
  private threadAccess = new Map<string, number>();
  private prewarms = new Map<string, PrewarmState>();
  private coverages = new Map<string, CoverageState>();
  private stamps = new Map<string, object>();
  private foregroundInFlight = 0;
  private lastForegroundAt = 0;

  private stampOf(threadId: string): object {
    let token = this.stamps.get(threadId);
    if (!token) {
      token = {};
      this.stamps.set(threadId, token);
      this.touchThread(threadId);
    }
    return token;
  }

  private touchThread(threadId: string): void {
    this.threadAccess.delete(threadId);
    this.threadAccess.set(threadId, Date.now());
    while (this.threadAccess.size > MAX_THREADS) {
      const coldest = this.threadAccess.keys().next().value as string | undefined;
      if (coldest === undefined || coldest === threadId) break;
      this.dropThread(coldest);
    }
  }

  private notePageLost(threadId: string): void {
    const state = this.prewarms.get(threadId);
    if (!state) return;
    if (state.walking) state.lostWhileWalking = true;
    if (state.done) {
      state.done = false;
      state.failedAt = 0;
    }
  }

  async trackForeground<T>(work: () => Promise<T>): Promise<T> {
    this.foregroundInFlight += 1;
    this.lastForegroundAt = Date.now();
    try {
      return await work();
    } finally {
      this.foregroundInFlight -= 1;
      this.lastForegroundAt = Date.now();
    }
  }

  /**
   * Short-TTL head-page cache with in-flight request deduplication for
   * descending `cursor === null` reads. Calls with `limit <= 1` (such as
   * pre-send `activeTurnId` verification) ALWAYS bypass caching and coalescing.
   */
  async headPage(
    request: Request,
    threadId: string,
    limit: number
  ): Promise<HistoryResult> {
    if (limit <= 1) return readThreadHistoryPage(request, threadId, null, limit, 'desc');
    const key = `head:${JSON.stringify([threadId, limit])}`;
    const cached = this.readHead(key);
    if (cached) return cached;
    const existing = this.headInFlight.get(key);
    if (existing && this.headStamps.get(threadId) === existing.stamp) {
      return existing.promise;
    }
    const stamp = this.headStampOf(threadId);
    const pending: HeadInFlight = { threadId, stamp, promise: null as never };
    pending.promise = (async () => {
      try {
        const page = await readThreadHistoryPage(request, threadId, null, limit, 'desc');
        if (this.headStamps.get(threadId) === stamp && !('continuationError' in page && page.continuationError)) {
          this.storeHead(key, threadId, page);
        }
        return page;
      } finally {
        if (this.headInFlight.get(key) === pending) this.headInFlight.delete(key);
        this.cleanupHeadStamp(threadId);
      }
    })();
    this.headInFlight.set(key, pending);
    return pending.promise;
  }

  private headStampOf(threadId: string): object {
    let token = this.headStamps.get(threadId);
    if (!token) {
      token = {};
      this.headStamps.set(threadId, token);
    }
    return token;
  }

  private cleanupHeadStamp(threadId: string): void {
    for (const entry of this.headEntries.values()) if (entry.threadId === threadId) return;
    for (const pending of this.headInFlight.values()) if (pending.threadId === threadId) return;
    this.headStamps.delete(threadId);
  }

  private readHead(key: string): HistoryResult | null {
    const entry = this.headEntries.get(key);
    if (!entry) return null;
    if (Date.now() - entry.savedAt >= HEAD_TTL_MS) {
      this.headEntries.delete(key);
      this.cleanupHeadStamp(entry.threadId);
      return null;
    }
    this.headEntries.delete(key);
    this.headEntries.set(key, entry);
    return entry.value;
  }

  private storeHead(key: string, threadId: string, value: HistoryResult): void {
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes > MAX_HEAD_BYTES) return;
    this.headEntries.delete(key);
    this.headEntries.set(key, { value, bytes, savedAt: Date.now(), threadId });
    let total = [...this.headEntries.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    for (const [entryKey, entry] of this.headEntries) {
      if (this.headEntries.size <= MAX_HEAD_ENTRIES && total <= MAX_HEAD_BYTES) break;
      this.headEntries.delete(entryKey);
      total -= entry.bytes;
      this.cleanupHeadStamp(entry.threadId);
    }
  }

  private invalidateHead(threadId: string): void {
    for (const [key, entry] of this.headEntries) {
      if (entry.threadId === threadId) this.headEntries.delete(key);
    }
    for (const [key, pending] of this.headInFlight) {
      if (pending.threadId === threadId) this.headInFlight.delete(key);
    }
    this.headStamps.delete(threadId);
  }

  async historyPage(
    request: Request,
    threadId: string,
    cursor: string,
    limit: number,
    conversation: boolean
  ): Promise<AnyHistoryResult> {
    const key = `h:${JSON.stringify([threadId, cursor, limit, conversation ? 1 : 0])}`;
    const cached = this.read(key);
    if (cached) return cached as AnyHistoryResult;
    const stamp = this.stampOf(threadId);
    const advancing = this.advanceCoverage(request, threadId, 1);
    const page = conversation
      ? await readConversationHistoryPage(request, threadId, cursor, limit)
      : await readThreadHistoryPage(request, threadId, cursor, limit);
    await advancing.catch(() => undefined);
    const covered = await this.coverTurns(request, threadId, page);
    if (this.stamps.get(threadId) === stamp &&
        !('continuationError' in covered && covered.continuationError)) {
      this.store(key, threadId, covered);
    }
    return covered;
  }

  async timingsPage(request: Request, threadId: string, cursor: string): Promise<TimingsResult> {
    const key = `t:${JSON.stringify([threadId, cursor])}`;
    const cached = this.read(key);
    if (cached) return cached as TimingsResult;
    const stamp = this.stampOf(threadId);
    const page = await readThreadTimings(request, threadId, cursor);
    if (this.stamps.get(threadId) === stamp) this.store(key, threadId, page);
    return page;
  }

  private entryBytes(): number {
    return [...this.entries.values()].reduce((sum, entry) => sum + entry.bytes, 0);
  }

  private coverageBytes(): number {
    return [...this.coverages.values()].reduce((sum, state) => sum + state.bytes, 0);
  }

  private totalBytes(): number {
    return this.entryBytes() + this.coverageBytes();
  }

  private dropCoverage(threadId: string): void {
    this.coverages.delete(threadId);
  }

  private makeCoverageRoom(protectedThread: string, incomingBytes: number): void {
    while (this.totalBytes() + incomingBytes > MAX_BYTES) {
      const victim = [...this.coverages.keys()].find((threadId) => threadId !== protectedThread);
      if (victim) {
        this.dropCoverage(victim);
        continue;
      }
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) return;
      const entry = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (entry) this.notePageLost(entry.threadId);
    }
  }

  private coverageState(threadId: string): CoverageState {
    let state = this.coverages.get(threadId);
    if (!state) {
      state = { turns: new Map(), bytes: 0, cursor: null, started: false, exhausted: false, chain: Promise.resolve() };
      this.coverages.set(threadId, state);
      this.touchThread(threadId);
    } else {
      this.coverages.delete(threadId);
      this.coverages.set(threadId, state);
      this.touchThread(threadId);
    }
    return state;
  }

  private coverageStep(request: Request, threadId: string, state: CoverageState): Promise<void> {
    const task = state.chain.then(async () => {
      if (state.exhausted) return;
      const result = !state.started
        ? await readThreadTimings(request, threadId, null)
        : state.cursor !== null
          ? await this.timingsPage(request, threadId, state.cursor)
          : null;
      state.started = true;
      if (!result) { state.exhausted = true; return; }
      let consumed = true;
      for (const turn of result.turns) {
        const previous = state.turns.get(turn.id);
        const delta = turnTimingBytes(turn) - (previous ? turnTimingBytes(previous) : 0);
        if (delta > 0) {
          this.makeCoverageRoom(threadId, delta);
          if (this.totalBytes() + delta > MAX_BYTES) {
            state.exhausted = true;
            consumed = false;
            break;
          }
        }
        state.turns.set(turn.id, turn);
        state.bytes += delta;
        if (state.turns.size > COVERAGE_TURN_CAP) { state.exhausted = true; break; }
      }
      if (consumed) state.cursor = result.turnsCursor;
      if (result.turnsCursor === null || state.turns.size > COVERAGE_TURN_CAP) state.exhausted = true;
    });
    state.chain = task.catch(() => undefined);
    return task;
  }

  private async advanceCoverage(request: Request, threadId: string, maxSteps: number): Promise<void> {
    const state = this.coverageState(threadId);
    for (let step = 0; step < maxSteps && !state.exhausted; step++) {
      await this.coverageStep(request, threadId, state);
    }
  }

  private async coverTurns(request: Request, threadId: string, page: AnyHistoryResult): Promise<AnyHistoryResult> {
    const state = this.coverageState(threadId);
    const needed = new Set(page.items.map((entry) => entry.turnId));
    page.turns.forEach((turn) => needed.delete(turn.id));
    state.turns.forEach((_, id) => needed.delete(id));
    for (let hops = 0; needed.size && !state.exhausted && hops < COVERAGE_PAGE_CAP; hops++) {
      try {
        await this.coverageStep(request, threadId, state);
      } catch {
        break;
      }
      state.turns.forEach((_, id) => needed.delete(id));
    }
    const attached = new Map(page.turns.map((turn) => [turn.id, turn]));
    for (const entry of page.items) {
      if (!attached.has(entry.turnId)) {
        const turn = state.turns.get(entry.turnId);
        if (turn) attached.set(entry.turnId, turn);
      }
    }
    if (!attached.size && !state.started) return page;
    return {
      ...page,
      turns: [...attached.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)),
      turnsCursor: state.started ? state.cursor : page.turnsCursor
    };
  }

  prewarm(request: Request, threadId: string, startCursor: string | null): void {
    if (!startCursor) return;
    let state = this.prewarms.get(threadId);
    if (!state) {
      state = { generation: 0, walking: false, done: false, failedAt: 0, idleWaiters: [], lostWhileWalking: false };
      this.prewarms.set(threadId, state);
      this.touchThread(threadId);
    }
    if (state.done) {
      let lost = false;
      for (const [key, entry] of this.entries) {
        if (entry.threadId === threadId && Date.now() - entry.savedAt >= ENTRY_TTL_MS) {
          this.entries.delete(key);
          lost = true;
        }
      }
      if (lost) this.notePageLost(threadId);
    }
    if (state.walking || state.done) return;
    if (state.failedAt && Date.now() - state.failedAt < PREWARM_RETRY_BACKOFF_MS) return;
    const generation = state.generation;
    state.lostWhileWalking = false;
    state.walking = true;
    void this.walk(request, threadId, startCursor, state, generation)
      .catch(() => {
        if (state.generation === generation) state.failedAt = Date.now();
      })
      .finally(() => {
        if (state.generation !== generation) return;
        state.walking = false;
        state.idleWaiters.splice(0).forEach((resolve) => resolve());
      });
  }

  prewarmIdle(threadId: string): Promise<void> {
    const state = this.prewarms.get(threadId);
    if (!state || !state.walking) return Promise.resolve();
    return new Promise((resolve) => { state.idleWaiters.push(resolve); });
  }

  private async walk(request: Request, threadId: string, startCursor: string,
    state: PrewarmState, generation: number): Promise<void> {
    const current = () => this.prewarms.get(threadId) === state && state.generation === generation;
    let cursor: string | null = startCursor;
    let items = 0;
    while (cursor !== null && items < PREWARM_ITEM_CAP) {
      if (!current()) return;
      await this.waitForForegroundQuiet(current);
      if (!current()) return;
      const page: AnyHistoryResult = await this.historyPage(request, threadId, cursor, 100, true);
      items += page.items.length;
      if (Buffer.byteLength(JSON.stringify(page)) > PREWARM_MAX_PAGE_BYTES) break;
      cursor = page.nextCursor;
      if (cursor !== null) await sleep(PREWARM_PAGE_DELAY_MS);
    }
    if (current() && cursor === null && !state.lostWhileWalking) state.done = true;
  }

  private async waitForForegroundQuiet(current: () => boolean): Promise<void> {
    while (current() &&
      (this.foregroundInFlight > 0 || Date.now() - this.lastForegroundAt < FOREGROUND_QUIET_MS)) {
      await sleep(50);
    }
  }

  private read(key: string): AnyHistoryResult | TimingsResult | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (Date.now() - entry.savedAt >= ENTRY_TTL_MS) {
      this.entries.delete(key);
      this.notePageLost(entry.threadId);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.touchThread(entry.threadId);
    return entry.value;
  }

  private store(key: string, threadId: string, value: AnyHistoryResult | TimingsResult): void {
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes > MAX_BYTES) return;
    this.entries.delete(key);
    this.entries.set(key, { value, bytes, savedAt: Date.now(), threadId });
    this.touchThread(threadId);
    this.trim(threadId);
  }

  private trim(protectedThread: string): void {
    let bytes = this.totalBytes();
    const lostThreads = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= MAX_ENTRIES && bytes <= MAX_BYTES) break;
      this.entries.delete(key);
      bytes -= entry.bytes;
      lostThreads.add(entry.threadId);
    }
    while (bytes > MAX_BYTES) {
      const coverageThreads = [...this.coverages.keys()];
      const victim = coverageThreads.find((threadId) => threadId !== protectedThread) ?? coverageThreads[0];
      if (!victim) break;
      bytes -= this.coverages.get(victim)?.bytes ?? 0;
      this.dropCoverage(victim);
    }
    for (const threadId of lostThreads) this.notePageLost(threadId);
  }

  dropThread(threadId: string): void {
    this.invalidateHead(threadId);
    for (const [key, entry] of this.entries) {
      if (entry.threadId === threadId) this.entries.delete(key);
    }
    this.threadAccess.delete(threadId);
    this.coverages.delete(threadId);
    this.stamps.delete(threadId);
    const state = this.prewarms.get(threadId);
    if (state) {
      state.generation += 1;
      state.done = false;
      state.failedAt = 0;
      state.lostWhileWalking = false;
      state.walking = false;
      state.idleWaiters.splice(0).forEach((resolve) => resolve());
      this.prewarms.delete(threadId);
    }
  }

  event(method: string, params: Record<string, unknown>): void {
    const thread = params.thread as { id?: string } | undefined;
    const threadId = typeof params.threadId === 'string' ? params.threadId : thread?.id;
    if (!threadId) return;
    this.invalidateHead(threadId);
    if (method === 'thread/deleted' || method === 'thread/archived' || method === 'thread/unarchived' ||
      method === 'thread/reverted' || method === 'thread/revert' || method === 'thread/compacted') {
      this.dropThread(threadId);
    }
  }

  action(method: string, params: Record<string, unknown>): void {
    const thread = params.thread as { id?: string } | undefined;
    const threadId = typeof params.threadId === 'string' ? params.threadId : thread?.id;
    if (!threadId) return;
    if (/^thread\/(?:revert|archive|unarchive|compact\/start)$/.test(method)) {
      this.dropThread(threadId);
      return;
    }
    if (/^turn\/|^review\/start$|^thread\/(?:start|fork|resume|unsubscribe|name\/set|settings\/update|goal\/(?:set|clear)|queue\/(?:add|update|delete|start))$/.test(method)) {
      this.invalidateHead(threadId);
    }
  }

  clear(): void {
    this.headEntries.clear();
    this.headInFlight.clear();
    this.headStamps.clear();
    this.entries.clear();
    this.threadAccess.clear();
    this.coverages.clear();
    this.stamps.clear();
    for (const state of this.prewarms.values()) {
      state.generation += 1;
      state.done = false;
      state.failedAt = 0;
      state.walking = false;
      state.lostWhileWalking = false;
      state.idleWaiters.splice(0).forEach((resolve) => resolve());
    }
    this.prewarms.clear();
  }

  stats(): { entries: number; entryBytes: number; coverageBytes: number; totalBytes: number;
    threads: number; prewarming: number;
    coverages: number; prewarms: number; generations: number } {
    return {
      entries: this.entries.size,
      entryBytes: this.entryBytes(),
      coverageBytes: this.coverageBytes(),
      totalBytes: this.totalBytes(),
      threads: this.threadAccess.size,
      prewarming: [...this.prewarms.values()].filter((state) => state.walking).length,
      coverages: this.coverages.size,
      prewarms: this.prewarms.size,
      generations: this.stamps.size
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
