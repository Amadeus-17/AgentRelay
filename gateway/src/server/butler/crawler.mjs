import { agents, key, normal, transcript } from './library.mjs';
import { extractDeterministicConcepts, messageFingerprint, tokenizeForFts } from './store.mjs';

const DEFAULT_MAX_BACKFILL_THREADS = 30;
const DEFAULT_MAX_BACKFILL_PAGES = 256;
const PAGE_SIZE = 100;
const AGENT_LABELS = { codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' };

function readPage(read, agent, id, before, limit = PAGE_SIZE) {
  if (typeof read.crawlerHistory === 'function') {
    return read.crawlerHistory(agent, id, before, limit);
  }
  return read.history(agent, id, before, limit);
}

export function computeSourceWatermark(row, latestMsgFp = '') {
  return `${Number(row.updatedAt || 0)}:${latestMsgFp || 'empty'}`;
}

/**
 * @param {{
 *   store: any;
 *   isDisabled?: () => boolean;
 *   getActiveAppKeys?: () => Set<string>;
 *   maxBackfillThreads?: number;
 *   maxBackfillPages?: number;
 *   intervalMs?: number;
 * }} [options]
 */
export function createCrawler({
  store,
  isDisabled = () => false,
  getActiveAppKeys = () => new Set(),
  maxBackfillThreads = DEFAULT_MAX_BACKFILL_THREADS,
  maxBackfillPages = DEFAULT_MAX_BACKFILL_PAGES,
  intervalMs = 20_000,
} = /** @type {any} */ ({})) {
  let foregroundInFlight = 0;
  let running = false;
  let stopped = false;
  let timer = null;
  let activeRunAbort = null;

  const canCrawl = () => !stopped && !store.isClosed() && !isDisabled() && getActiveAppKeys().size > 0;
  const gate = { isDisabled: () => stopped || isDisabled(), getActiveAppKeys };

  function beginForeground() {
    foregroundInFlight += 1;
  }

  function endForeground() {
    foregroundInFlight = Math.max(0, foregroundInFlight - 1);
  }

  function syncCatalogue(book, signal) {
    if (!canCrawl() || signal?.aborted) return { committed: false, upserted: 0 };
    const lease = store.acquireLease({ kind: 'crawler' });
    try {
      const liveKeys = new Set();
      return store.commitWithLease(lease, gate, () => {
        for (const r of book.rows || []) {
          const tk = store.upsertThreadRow(r);
          liveKeys.add(tk);
        }
        store.incrementMissingScans(liveKeys, book.missing || []);
        return { upserted: liveKeys.size };
      });
    } finally {
      lease.release();
    }
  }

  /**
   * Head/tail incremental scan: stops as soon as an already-indexed msg_fp is seen.
   * NEVER wipes deep pages 1..N when updatedAt advances!
   */
  async function ingestHead(read, row, signal) {
    if (!canCrawl() || signal?.aborted) return { committed: false, newChunks: 0 };
    const lease = store.acquireLease({ kind: 'crawler' });
    const combinedSignal = signal
      ? AbortSignal.any([signal, lease.abortController.signal])
      : lease.abortController.signal;

    try {
      const threadKey = key(row);
      const existingThread = store.getThread(threadKey);
      const existingFps = store.getChunkFingerprints(threadKey);

      let page;
      try {
        page = await readPage(read, row.agent, row.id, undefined, PAGE_SIZE);
      } catch {
        return { committed: false, newChunks: 0, error: 'read_failed' };
      }
      if (combinedSignal.aborted || !canCrawl()) {
        return { committed: false, newChunks: 0, reason: 'aborted' };
      }

      let visible;
      try {
        visible = transcript(row, page, true);
      } catch {
        return { committed: false, newChunks: 0, error: 'invalid_page' };
      }

      // Scan newest -> oldest and stop at first existing msg_fp so tail updates never wipe history.
      const newMessages = [];
      for (let i = visible.length - 1; i >= 0; i--) {
        const msg = visible[i];
        const fp = messageFingerprint(msg);
        if (existingFps.has(fp)) break;
        newMessages.push({ msg, fp });
      }
      newMessages.reverse();

      const now = Date.now();
      const hasNoOlderPages = !page.nextCursor;
      const openingUser = visible.find(m => m.role === 'user');
      const latestUser = visible.findLast(m => m.role === 'user');
      const latestAssistant = visible.findLast(m => m.role === 'assistant');
      const newestMsg = visible[visible.length - 1];
      const newestFp = newestMsg ? messageFingerprint(newestMsg) : '';
      const watermark = computeSourceWatermark(row, newestFp);

      const chunkPayloads = newMessages.map(({ msg, fp }) => ({
        pageOrder: hasNoOlderPages && openingUser === msg ? -1 : 0,
        msgFp: fp,
        beforeCursor: null,
        bodyTok: tokenizeForFts(msg.text),
        createdAtMs: msg.time ? (Date.parse(msg.time) || now) : now,
        isOpening: hasNoOlderPages && openingUser === msg,
      }));

      const deterministicConcepts = extractDeterministicConcepts(row, visible);
      const projectNorm = normal(row.project || '');

      const committed = store.commitWithLease(lease, gate, () => {
        store.upsertThreadRow(row);
        const inserted = store.upsertChunks(threadKey, chunkPayloads);

        // Preserve existing backfill progress if already scanning/done; only seed initial cursor if brand new.
        const current = store.getThread(threadKey);
        const alreadyDone = Number(current?.backfill_done || 0) === 1;
        const nextCursor = alreadyDone
          ? null
          : (current?.backfill_cursor || page.nextCursor || null);
        const done = alreadyDone || hasNoOlderPages;
        store.updateThreadBackfill(threadKey, nextCursor, done, now);

        store.upsertDossierTierA(threadKey, {
          goal: openingUser?.text || '',
          latestUserAsk: latestUser?.text || '',
          latestAssistantNote: latestAssistant?.text || '',
          sourceWatermark: watermark,
          forceGoal: hasNoOlderPages && Boolean(openingUser?.text),
          now,
        });
        if (existingThread && Number(row.updatedAt || 0) > Number(existingThread.updated_at_ms || 0)) {
          store.invalidateDossierTierB(threadKey, now);
        }
        store.upsertConceptLinks(threadKey, projectNorm, deterministicConcepts, now);
        return { inserted, done };
      });

      return committed.committed
        ? { committed: true, newChunks: committed.result.inserted, done: committed.result.done }
        : { committed: false, newChunks: 0, reason: committed.reason };
    } finally {
      lease.release();
    }
  }

  /**
   * Cold backfill of deeper pages for a single thread (up to maxPages, <= 256).
   * Yields cleanly whenever foreground butler requests are in-flight.
   */
  async function backfillThread(read, row, signal, { maxPages = maxBackfillPages, yieldToForeground = true } = {}) {
    if (!canCrawl() || signal?.aborted) return { pages: 0, done: false, yielded: false };
    const threadKey = key(row);
    let state = store.getThread(threadKey);
    if (!state || Number(state.last_crawled_ms || 0) === 0) {
      const head = await ingestHead(read, row, signal);
      if (!head.committed) return { pages: 0, done: false, yielded: false };
      state = store.getThread(threadKey);
    }
    if (!state || Number(state.backfill_done || 0) === 1 || !state.backfill_cursor) {
      return { pages: 0, done: true, yielded: false };
    }

    const seenCursors = new Set();
    let cursor = state.backfill_cursor;
    const existingChunks = store.getChunksForThread(threadKey);
    let pageOrder = existingChunks.reduce((max, c) => Math.max(max, Number(c.page_order || 0)), 0);
    let pagesScanned = 0;

    while (cursor && pagesScanned < maxPages && canCrawl() && !signal?.aborted) {
      if (yieldToForeground && foregroundInFlight > 0) {
        return { pages: pagesScanned, done: false, yielded: true };
      }
      if (seenCursors.has(cursor)) {
        const lease = store.acquireLease({ kind: 'crawler' });
        try {
          store.commitWithLease(lease, gate, () => {
            store.updateThreadBackfill(threadKey, null, true, Date.now());
          });
        } finally {
          lease.release();
        }
        return { pages: pagesScanned, done: true, yielded: false };
      }
      seenCursors.add(cursor);

      const lease = store.acquireLease({ kind: 'crawler' });
      const combinedSignal = signal
        ? AbortSignal.any([signal, lease.abortController.signal])
        : lease.abortController.signal;

      try {
        let page;
        try {
          page = await readPage(read, row.agent, row.id, cursor, PAGE_SIZE);
        } catch {
          return { pages: pagesScanned, done: false, yielded: false };
        }
        if (combinedSignal.aborted || !canCrawl()) {
          return { pages: pagesScanned, done: false, yielded: false };
        }

        let visible;
        try {
          visible = transcript(row, page, true);
        } catch {
          return { pages: pagesScanned, done: false, yielded: false };
        }

        pageOrder += 1;
        pagesScanned += 1;
        const nextCursor = page.nextCursor || null;
        const reachedEnd = !nextCursor || pageOrder >= maxBackfillPages;
        const openingUser = reachedEnd ? visible.find(m => m.role === 'user') : null;
        const now = Date.now();

        const chunkPayloads = visible.map(msg => ({
          pageOrder: openingUser === msg ? -1 : pageOrder,
          msgFp: messageFingerprint(msg),
          beforeCursor: cursor,
          bodyTok: tokenizeForFts(msg.text),
          createdAtMs: msg.time ? (Date.parse(msg.time) || now) : now,
          isOpening: openingUser === msg,
        }));
        const concepts = extractDeterministicConcepts(row, visible);
        const projectNorm = normal(row.project || '');

        const commitRes = store.commitWithLease(lease, gate, () => {
          store.upsertChunks(threadKey, chunkPayloads);
          store.updateThreadBackfill(threadKey, reachedEnd ? null : nextCursor, reachedEnd, now);
          if (openingUser?.text) {
            store.upsertDossierTierA(threadKey, {
              goal: openingUser.text,
              forceGoal: true,
              now,
            });
          }
          store.upsertConceptLinks(threadKey, projectNorm, concepts, now);
          return true;
        });

        if (!commitRes.committed) {
          return { pages: pagesScanned, done: false, yielded: false };
        }
        cursor = reachedEnd ? null : nextCursor;
      } finally {
        lease.release();
      }
    }

    store.enforceDiskCap();
    const finalState = store.getThread(threadKey);
    return {
      pages: pagesScanned,
      done: Number(finalState?.backfill_done || 0) === 1,
      yielded: false,
    };
  }

  /**
   * Synchronously ingests head pages for brand-new or dirty (updatedAt advanced) threads
   * during a live query so newly added threads are immediately discoverable in FTS5.
   */
  async function ingestDirtyPeers(read, book, signal, { maxThreads = 2, budgetMs = 1500, priorityKeys = null } = {}) {
    if (!canCrawl() || signal?.aborted) return 0;
    syncCatalogue(book, signal);
    const deadline = Date.now() + budgetMs;
    const dirty = [];
    for (const r of book.rows || []) {
      const tk = key(r);
      const stored = store.getThread(tk);
      const isNew = !stored || Number(stored.last_crawled_ms || 0) === 0;
      const isUpdated = stored && Number(r.updatedAt || 0) > Number(stored.updated_at_ms || 0);
      const hasNoChunks = stored && store.getChunkFingerprints(tk).size === 0;
      if (isNew || isUpdated || hasNoChunks) {
        dirty.push({ r, priority: priorityKeys?.has(tk) ? 1 : 0 });
      }
    }
    dirty.sort((a, b) => b.priority - a.priority || b.r.updatedAt - a.r.updatedAt);

    let ingested = 0;
    for (const { r } of dirty.slice(0, maxThreads)) {
      if (signal?.aborted || Date.now() >= deadline || !canCrawl()) break;
      const res = await ingestHead(read, r, signal);
      if (res.committed) ingested += 1;
    }
    return ingested;
  }

  /**
   * Bounded incremental backfill across top recent threads (<= 30).
   * Claude runs strictly concurrency=1 contiguous single-thread drain yielding to foreground reads.
   */
  async function runBackfill(read, book, signal, { maxThreads = maxBackfillThreads, maxPagesPerThread = maxBackfillPages, yieldToForeground = true } = {}) {
    if (!canCrawl() || signal?.aborted) return { scannedThreads: 0, scannedPages: 0 };
    syncCatalogue(book, signal);

    const recent = [...(book.rows || [])]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, maxThreads);

    let scannedThreads = 0;
    let scannedPages = 0;

    // Drain per agent sequentially with concurrency=1 so Claude's 12-thread HistoryCache is never thrashed.
    for (const agent of agents) {
      const group = recent.filter(r => r.agent === agent);
      for (const row of group) {
        if (signal?.aborted || !canCrawl()) break;
        if (yieldToForeground && foregroundInFlight > 0) break;

        const stored = store.getThread(key(row));
        const needsHead = !stored ||
          Number(stored.last_crawled_ms || 0) === 0 ||
          Number(row.updatedAt || 0) > Number(stored.updated_at_ms || 0);
        if (needsHead) {
          await ingestHead(read, row, signal);
        }
        const refreshed = store.getThread(key(row));
        if (refreshed && Number(refreshed.backfill_done || 0) === 0 && refreshed.backfill_cursor) {
          const res = await backfillThread(read, row, signal, {
            maxPages: maxPagesPerThread,
            yieldToForeground,
          });
          scannedPages += res.pages;
          if (res.pages > 0) scannedThreads += 1;
          if (res.yielded) break;
        }
      }
    }

    store.enforceDiskCap();
    return { scannedThreads, scannedPages };
  }

  function getUnsyncedScope(book) {
    const parts = [];
    const missing = Array.isArray(book?.missing) ? book.missing : [];
    if (missing.length) {
      parts.push(`列表未同步：${missing.map(a => AGENT_LABELS[a] || a).join('、')}`);
    }
    const rows = Array.isArray(book?.rows) ? book.rows : [];
    let unbackfilled = 0;
    const unbackfilledAgents = new Set();
    for (const r of rows) {
      const stored = store.getThread(key(r));
      if (!stored || Number(stored.backfill_done || 0) === 0) {
        unbackfilled += 1;
        unbackfilledAgents.add(AGENT_LABELS[r.agent] || r.agent);
      }
    }
    if (unbackfilled > 0) {
      parts.push(`${unbackfilled} 条线程较早历史尚未完全回填（${[...unbackfilledAgents].join('、')}）`);
    }
    return parts.length ? parts.join('；') : '';
  }

  function startBackground(readFactory, listCatalogue) {
    if (stopped || timer) return;
    const tick = async () => {
      if (running || stopped) return;
      if (!canCrawl()) {
        // Halt immediately when 0 paired mobile devices or disabled.
        stopBackgroundTimer();
        return;
      }
      if (foregroundInFlight > 0) return;
      running = true;
      activeRunAbort = new AbortController();
      try {
        const read = readFactory(activeRunAbort.signal);
        const book = await listCatalogue(read, activeRunAbort.signal);
        if (!activeRunAbort.signal.aborted && canCrawl() && foregroundInFlight === 0) {
          await runBackfill(read, book, activeRunAbort.signal, {
            maxThreads: maxBackfillThreads,
            maxPagesPerThread: 8,
            yieldToForeground: true,
          });
        }
      } catch { /* Background crawl failures never crash the gateway. */ }
      finally {
        activeRunAbort = null;
        running = false;
      }
    };
    timer = setInterval(() => { void tick(); }, intervalMs);
    timer.unref();
  }

  function stopBackgroundTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (activeRunAbort) {
      activeRunAbort.abort();
      activeRunAbort = null;
    }
  }

  function stop() {
    stopped = true;
    stopBackgroundTimer();
  }

  function resumeIfAllowed(readFactory, listCatalogue) {
    if (store.isClosed() || isDisabled() || getActiveAppKeys().size === 0) return;
    stopped = false;
    startBackground(readFactory, listCatalogue);
  }

  return {
    beginForeground,
    endForeground,
    syncCatalogue,
    ingestHead,
    backfillThread,
    ingestDirtyPeers,
    runBackfill,
    getUnsyncedScope,
    getIndexStats: (liveTotal) => store.getIndexStats(liveTotal),
    startBackground,
    pauseBackground: stopBackgroundTimer,
    resumeIfAllowed,
    stop,
    isForegroundActive: () => foregroundInFlight > 0,
    isRunning: () => running || Boolean(timer),
  };
}
