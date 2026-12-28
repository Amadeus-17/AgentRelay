import express, { type Request, type Response } from 'express';
import { createHash } from 'node:crypto';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { AuthRevocationEvent } from '../auth.js';
import type { RemotePeer } from '../http-connections.js';
import { QuestionTracker } from '../question-tracker.js';
import { conversationInputId } from '../../shared/question-continuation.js';
import {
  BUTLER_ROUTE_POLICY,
  type ButlerBodyLimit,
  type ButlerRoutePolicyEntry,
} from './route-policy.js';

type Agent = 'codex' | 'claude' | 'antigravity';
export interface ConversationReads {
  list(limit: number, cursor?: string): Promise<unknown>;
  history(id: string, limit: number, before?: string): Promise<unknown>;
  crawlerHistory?(id: string, limit: number, before?: string): Promise<unknown>;
  blockers?(id: string, hint?: { scope?: string; state?: string }): Promise<unknown>;
}
export type Sources = Record<Agent, ConversationReads>;
type Model = (input: unknown, signal: AbortSignal, task: string, images?: unknown[]) => Promise<unknown>;
type ProgressSender = (appKey: string, message: unknown, opts?: { foregroundOnly?: boolean }) => number;
type PeerSender = (socket: RemotePeer, message: unknown) => boolean;
export interface ReconciledOperation {
  state: 'accepted' | 'failed' | 'uncertain' | 'unknown';
  status?: string;
  code?: string;
  conversationId?: string | null;
  turnId?: string | null;
  mode?: string;
}

interface Options {
  dataDir: string;
  lifetime: AbortSignal;
  session: (req: Request) => { sid: string; scope?: string } | null;
  ownsPhoneSocket: (req: Request) => boolean;
  sources: Sources;
  // Phase 1/2 V3 multi-device identity, revocation, WS progress & watch-hub hooks.
  appKey?: (sid: string) => string | undefined;
  activeAppKeys?: () => Set<string>;
  onAuthRevocation?: (cb: (event: AuthRevocationEvent) => void) => () => void;
  sendToAppKey?: ProgressSender;
  sendToPeer?: PeerSender;
  reconcileOp?: (agent: Agent, opId: string) => Promise<ReconciledOperation | null>;
  // Injectable boundaries for isolated gateway tests.
  model?: Model;
  readTimeoutMs?: number;
  disableBackgroundCrawler?: boolean;
  clock?: () => number;
  disconnectGraceMs?: number;
}

const VALID_AGENTS = new Set<string>(['codex', 'claude', 'antigravity']);
const VIEW_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,36}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,180}$/;
const APP_KEY_RE = /^[a-f0-9]{64}$/;
const ALIAS_ACTIONS = new Set(['set_primary', 'add', 'remove']);
const FACT_ACTIONS = new Set(['add', 'update', 'remove']);
const FACT_CATEGORIES = new Set(['preference', 'focus', 'fact']);
const CLEAR_SCOPES = new Set(['all', 'dossiers', 'facts', 'aliases']);
const WATCH_TRIGGERS = new Set(['completed', 'background_finished', 'waiting', 'failed', 'disconnected']);
const TASK_ORIGINS = new Set(['existing_thread', 'butler_followup', 'watch_only']);

const sidHashOf = (sid: string) => createHash('sha256').update(sid).digest('hex');

function bounded<T>(work: Promise<T>, signal: AbortSignal, timeoutMs = 8500): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      end();
      reject(new Error('cancelled'));
    };
    const onTimeout = () => {
      end();
      reject(Object.assign(new Error('timeout'), { name: 'TimeoutError', code: 'timeout' }));
    };
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(onTimeout, timeoutMs);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(value => { end(); resolve(value); }, error => { end(); reject(error); });
  });
}

function parseRequestId(raw: unknown): string | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'string' || !REQUEST_ID_RE.test(raw)) {
    throw new Error('invalid requestId');
  }
  return raw;
}

function parseRef(
  raw: unknown,
  opts: { allowFresh?: boolean; allowWorkspace?: boolean; allowRevision?: boolean } = {},
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid reference');
  const obj = raw as Record<string, unknown>;
  const { agent, id, scope, fresh, workspace, revision } = obj;
  if (typeof agent !== 'string' || !VALID_AGENTS.has(agent) || typeof id !== 'string' || !SAFE_ID_RE.test(id)) {
    throw new Error('invalid reference');
  }
  if (scope != null && (typeof scope !== 'string' || scope.length > 512)) throw new Error('invalid reference');
  const out: Record<string, unknown> = { agent, id, ...(scope != null ? { scope } : {}) };
  if (opts.allowFresh && fresh != null) {
    if (typeof fresh !== 'boolean') throw new Error('invalid reference');
    out.fresh = fresh;
  }
  if (opts.allowWorkspace && workspace != null) {
    if (typeof workspace !== 'string' || workspace.length > 200) throw new Error('invalid reference');
    out.workspace = workspace;
  }
  if (opts.allowRevision && revision != null) {
    if (typeof revision !== 'string' && typeof revision !== 'number') throw new Error('invalid reference');
    if (typeof revision === 'string' && revision.length > 120) throw new Error('invalid reference');
    out.revision = revision;
  }
  return out;
}

function parseIntentHint(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid intentHint');
  const obj = raw as Record<string, unknown>;
  if (obj.kind === 'status' || obj.kind === 'brief') {
    const out: Record<string, unknown> = { kind: obj.kind };
    if (obj.agent != null && obj.agent !== '') {
      if (typeof obj.agent !== 'string' || !VALID_AGENTS.has(obj.agent)) throw new Error('invalid intentHint');
      out.agent = obj.agent;
    }
    if (obj.filter != null && obj.filter !== '') {
      if (typeof obj.filter !== 'string' || obj.filter.length > 32) throw new Error('invalid intentHint');
      out.filter = obj.filter;
    }
    return out;
  }
  if (obj.kind === 'read') {
    return { kind: 'read', target: parseRef(obj.target) };
  }
  throw new Error('invalid intentHint');
}

function mapBoundedError(error: unknown): { status: number; code: string } | null {
  if (!error || typeof error !== 'object') return null;
  const err = error as { code?: unknown; reason?: unknown; message?: unknown; name?: unknown };
  const rawCode = typeof err.code === 'string' ? err.code : typeof err.reason === 'string' ? err.reason : '';
  switch (rawCode) {
    case 'text_too_long':
    case 'context_too_long':
    case 'images_too_large':
    case 'payload_too_large':
      return { status: 413, code: rawCode };
    case 'invalid_input':
      return { status: 400, code: 'invalid_input' };
    case 'memory_rejected_sensitive':
      return { status: 400, code: 'memory_rejected_sensitive' };
    case 'ambiguous_alias':
      return { status: 400, code: 'ambiguous_alias' };
    case 'watch_limit_reached':
      return { status: 409, code: 'watch_limit_reached' };
    case 'op_conflict':
      return { status: 409, code: 'op_conflict' };
    case 'expired':
      return { status: 401, code: 'expired' };
    case 'disabled':
      return { status: 503, code: 'disabled' };
    case 'dsh_missing':
    case 'missing':
      return { status: 503, code: 'dsh_missing' };
    case 'auth_required':
    case 'auth':
      return { status: 502, code: 'auth_required' };
    case 'quota_exceeded':
    case 'quota':
      return { status: 502, code: 'quota_exceeded' };
    case 'timeout':
      return { status: 504, code: 'timeout' };
    case 'bad_format':
      return { status: 422, code: 'bad_format' };
    case 'unavailable':
      return { status: 502, code: 'unavailable' };
    default:
      if (err.message === 'format') return { status: 422, code: 'bad_format' };
      if (err.name === 'TimeoutError') return { status: 504, code: 'timeout' };
      return null;
  }
}

interface LoadedButlerModule {
  run: any;
  inputOf: any;
  admitImages: any;
  available: () => boolean;
  store: any;
  crawler: any;
  watchHub: any;
  closeFlash: () => void;
  closeAll: () => void;
}

async function loadModule(
  opts: Options,
  isV3: boolean,
  isDisabled: () => boolean,
  getActiveAppKeys: () => Set<string>,
  readTimeoutMs: number,
): Promise<LoadedButlerModule> {
  const [
    { createOrchestra },
    { installed, createFlash, inputOf },
    { admitImages },
    { catalogue, createButlerError },
    storeMod,
    crawlerMod,
    watchHubMod,
  ] = await Promise.all([
    import('./orchestra.mjs'),
    import('./flash.mjs'),
    import('./vision.mjs'),
    import('./library.mjs'),
    isV3 ? import('./store.mjs') : Promise.resolve(null),
    isV3 ? import('./crawler.mjs') : Promise.resolve(null),
    isV3 ? import('./watch-hub.mjs') : Promise.resolve(null),
  ]);

  let model: (Model & { close?: () => void }) | undefined = opts.model;
  let ownedFlash: (Model & { close?: () => void }) | undefined;
  const available = () => !!opts.model || installed();

  const store = isV3 && storeMod ? storeMod.createButlerStore(opts.dataDir) : null;
  if (store && isDisabled()) {
    store.invalidateAuthority({ kind: 'disabled' });
  }
  const crawler = store && crawlerMod
    ? crawlerMod.createCrawler({
        store,
        isDisabled,
        getActiveAppKeys,
      })
    : null;
  const watchHub = store && watchHubMod
    ? watchHubMod.createWatchHub({
        store,
        isDisabled,
        getActiveAppKeys,
        sendToAppKey: opts.sendToAppKey ?? null,
        sendToPeer: opts.sendToPeer ?? null,
        reconcileOp: opts.reconcileOp ?? null,
        createQuestionTracker: () => new QuestionTracker(),
        isOrdinaryUserInput: (item: unknown) => Boolean(conversationInputId(item)),
        ...(opts.clock ? { clock: opts.clock } : {}),
        ...(opts.disconnectGraceMs !== undefined ? { disconnectGraceMs: opts.disconnectGraceMs } : {}),
      })
    : null;

  const invokeModel = (input: unknown, signal: AbortSignal, task: string, images?: unknown[]) => {
    signal.throwIfAborted();
    if (!model && !installed()) throw createButlerError('dsh_missing', 503);
    if (!model) {
      ownedFlash = createFlash(join(opts.dataDir, 'butler')) as Model & { close?: () => void };
      model = ownedFlash;
    }
    return model(input, signal, task, images);
  };

  const run = createOrchestra(
    invokeModel,
    store && crawler ? { store, crawler, watchHub, isDisabled, getActiveAppKeys } : null,
  );

  const closeFlash = () => {
    if (ownedFlash) {
      try { ownedFlash.close?.(); } catch { /* ignore */ }
      if (model === ownedFlash) model = undefined;
      ownedFlash = undefined;
    }
  };

  const closeAll = () => {
    watchHub?.close();
    crawler?.stop();
    closeFlash();
    run.close();
    store?.close();
  };

  if (crawler && !opts.disableBackgroundCrawler && !isDisabled() && getActiveAppKeys().size > 0 && !opts.lifetime.aborted) {
    const bgReadFactory = (bgSignal: AbortSignal) => ({
      list(agent: Agent, cursor?: string) {
        return bounded(Promise.resolve().then(() => opts.sources[agent].list(80, cursor)), bgSignal, readTimeoutMs);
      },
      history(agent: Agent, id: string, before?: string, limit = 100) {
        const fn = opts.sources[agent].crawlerHistory ?? opts.sources[agent].history;
        return bounded(Promise.resolve().then(() => fn(id, limit, before)), bgSignal, readTimeoutMs);
      },
      crawlerHistory(agent: Agent, id: string, before?: string, limit = 100) {
        const fn = opts.sources[agent].crawlerHistory ?? opts.sources[agent].history;
        return bounded(Promise.resolve().then(() => fn(id, limit, before)), bgSignal, readTimeoutMs);
      },
    });
    crawler.startBackground(bgReadFactory, (r: any) => catalogue(r));
  }

  if (opts.lifetime.aborted) closeAll();
  else opts.lifetime.addEventListener('abort', closeAll, { once: true });

  return { run, inputOf, admitImages, available, store, crawler, watchHub, closeFlash, closeAll };
}

// Mounted behind apiBoundary. A model receives no application token or HTTP
// client. The gateway supplies only the same read operations as the app.
export function butlerRouter(opts: Options) {
  const router = express.Router();
  const isV3 = typeof opts.appKey === 'function';
  let modulePromise: Promise<LoadedButlerModule> | undefined;
  let loadedService: LoadedButlerModule | null = null;
  const busy = new Set<string>();
  const activeRequests = new Set<{ sidHash: string; appKey?: string; stop: AbortController }>();
  const readTimeoutMs = opts.readTimeoutMs ?? 8500;

  const sidOf = (req: Request) => {
    const session = opts.session(req);
    return session?.scope === 'mobile' ? session.sid : undefined;
  };
  const appKeyOf = (sid: string): string | undefined => {
    if (!opts.appKey) return undefined;
    const key = opts.appKey(sid);
    return typeof key === 'string' && APP_KEY_RE.test(key) ? key : undefined;
  };
  const getActiveAppKeys = (): Set<string> => {
    if (opts.activeAppKeys) return opts.activeAppKeys();
    const set = new Set<string>();
    for (const r of activeRequests) {
      if (r.appKey) set.add(r.appKey);
    }
    return set;
  };
  const disabledFlagPath = join(opts.dataDir, 'butler.disabled');
  const disabled = () => process.env.AGENTRELAY_BUTLER === '0' || existsSync(disabledFlagPath);
  const reply = (res: Response, status: number, code: string) => {
    if (!res.destroyed && !res.headersSent) res.status(status).json({ error: code, code });
  };

  const getService = (): Promise<LoadedButlerModule> => {
    if (!modulePromise) {
      modulePromise = loadModule(opts, isV3, disabled, getActiveAppKeys, readTimeoutMs).then(svc => {
        loadedService = svc;
        return svc;
      }).catch(err => {
        modulePromise = undefined;
        loadedService = null;
        throw err;
      });
    }
    return modulePromise;
  };

  // Eagerly initialize V3 store so auth revocation & butler.disabled events invalidate DB immediately.
  if (isV3 && !opts.lifetime.aborted) {
    void getService().catch(() => { /* Retry lazily on next request if startup transient fails. */ });
  }

  let lastDisabledState = disabled();
  const syncDisabledAuthority = () => {
    const nowDisabled = disabled();
    if (nowDisabled === lastDisabledState) return;
    lastDisabledState = nowDisabled;
    if (nowDisabled) {
      for (const reqCtx of [...activeRequests]) {
        reqCtx.stop.abort(new Error('disabled'));
      }
      loadedService?.store?.invalidateAuthority({ kind: 'disabled' });
      loadedService?.crawler?.pauseBackground();
      loadedService?.closeFlash();
    } else {
      loadedService?.store?.invalidateAuthority({ kind: 'enabled' });
    }
  };

  // Watch dataDir/butler.disabled via fs.watch + 5s polling fallback.
  let disabledWatcher: FSWatcher | undefined;
  try {
    disabledWatcher = watch(opts.dataDir, (_eventType, filename) => {
      if (!filename || filename === 'butler.disabled') {
        syncDisabledAuthority();
      }
    });
    disabledWatcher.unref?.();
    disabledWatcher.on('error', () => { /* Fallback interval continues monitoring. */ });
  } catch { /* Directory may not support fs.watch; fallback interval handles it. */ }

  const disabledPoll = setInterval(syncDisabledAuthority, 5000);
  disabledPoll.unref();

  const unsubscribeRevocation = opts.onAuthRevocation?.((event: AuthRevocationEvent) => {
    if (event.kind === 'sessions_replaced') {
      const revokedSet = new Set(event.revokedSessionHashes);
      for (const reqCtx of [...activeRequests]) {
        if (revokedSet.has(reqCtx.sidHash)) reqCtx.stop.abort(new Error('sessions_replaced'));
      }
      loadedService?.store?.invalidateAuthority(event);
      loadedService?.run?.forgetByHashes?.(event.revokedSessionHashes);
      return;
    }

    if (event.kind === 'device_revoked') {
      const revokedSet = new Set(event.revokedSessionHashes);
      for (const reqCtx of [...activeRequests]) {
        if (
          event.remainingMobileAppKeys === 0 ||
          (event.appKey && reqCtx.appKey === event.appKey) ||
          revokedSet.has(reqCtx.sidHash)
        ) {
          reqCtx.stop.abort(new Error('device_revoked'));
        }
      }
      const applyRevocation = (svc: LoadedButlerModule) => {
        svc.store?.invalidateAuthority(event);
        svc.run?.forgetByHashes?.(event.revokedSessionHashes);
        if (event.appKey) svc.run?.forgetByAppKey?.(event.appKey);
        if (event.remainingMobileAppKeys === 0) {
          svc.crawler?.pauseBackground();
          svc.closeFlash();
        }
      };
      if (loadedService) applyRevocation(loadedService);
      else if (isV3 && !opts.lifetime.aborted) void getService().then(applyRevocation).catch(() => {});
      return;
    }

    if (event.kind === 'all_revoked') {
      for (const reqCtx of [...activeRequests]) {
        reqCtx.stop.abort(new Error('all_revoked'));
      }
      const applyAllRevoked = (svc: LoadedButlerModule) => {
        svc.store?.invalidateAuthority(event);
        svc.run?.forgetAll?.();
        svc.crawler?.pauseBackground();
        svc.closeFlash();
      };
      if (loadedService) applyAllRevoked(loadedService);
      else if (isV3 && !opts.lifetime.aborted) void getService().then(applyAllRevoked).catch(() => {});
    }
  });

  const disposeWatchers = () => {
    clearInterval(disabledPoll);
    try { disabledWatcher?.close(); } catch { /* ignore */ }
    unsubscribeRevocation?.();
    for (const reqCtx of [...activeRequests]) {
      reqCtx.stop.abort(new Error('shutdown'));
    }
    activeRequests.clear();
  };
  if (opts.lifetime.aborted) disposeWatchers();
  else opts.lifetime.addEventListener('abort', disposeWatchers, { once: true });

  const emitProgress = (
    appKey: string | undefined,
    requestId: string | undefined,
    startedAt: number,
    payload: { stage: string; label: string; count?: number; matchedTitle?: string },
  ) => {
    if (!appKey || !requestId || !opts.sendToAppKey) return;
    opts.sendToAppKey(
      appKey,
      {
        type: 'butler.progress',
        requestId,
        stage: payload.stage,
        label: payload.label,
        ...(payload.count !== undefined ? { count: payload.count } : {}),
        ...(payload.matchedTitle ? { matchedTitle: payload.matchedTitle.slice(0, 120) } : {}),
        elapsedMs: Math.max(0, Math.round(Date.now() - startedAt)),
      },
      { foregroundOnly: true },
    );
  };

  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    syncDisabledAuthority();
    if (!req.secure || !opts.ownsPhoneSocket(req) || req.get('origin') || !sidOf(req)) {
      reply(res, 403, 'paired_phone_required'); return;
    }
    if (req.method === 'POST' && !req.is('application/json')) { reply(res, 415, 'invalid_type'); return; }
    next();
  });

  const handleStatus = async (req: Request, res: Response) => {
    const sid = sidOf(req);
    if (!sid) { reply(res, 401, 'expired'); return; }
    if (isV3 && !appKeyOf(sid)) { reply(res, 401, 'expired'); return; }
    if (disabled()) { res.json({ available: false, reason: 'disabled' }); return; }
    try {
      const service = await getService();
      const hasModel = service.available();
      const baseCapabilities = isV3
        ? {
            viewId: true,
            splitContext: true,
            verifyTarget: true,
            errorCodes: true,
            blockers: true,
            brief: hasModel,
            localStatus: true,
            memory: true,
            bindings: true,
            progress: true,
            radar: true,
            watch: true,
            tasks: true,
          }
        : {
            viewId: true,
            splitContext: true,
            verifyTarget: true,
            errorCodes: true,
            blockers: true,
            brief: hasModel,
            localStatus: true,
          };
      const protocolVersion = isV3 ? 3 : 2;
      if (hasModel) {
        res.json({ available: true, protocolVersion, capabilities: baseCapabilities });
      } else {
        res.json({ available: false, reason: 'missing', protocolVersion, capabilities: baseCapabilities });
      }
    } catch {
      modulePromise = undefined;
      loadedService = null;
      res.json({ available: false, reason: 'unavailable' });
    }
  };

  const handleGetMemory = async (req: Request, res: Response) => {
    const sid = sidOf(req);
    if (!sid) { reply(res, 401, 'expired'); return; }
    const appKey = appKeyOf(sid);
    if (!appKey) { reply(res, 401, 'expired'); return; }
    if (disabled() || opts.lifetime.aborted) { reply(res, 503, 'disabled'); return; }
    try {
      const service = await getService();
      if (!service.store) { reply(res, 503, 'unavailable'); return; }
      res.json({
        bindings: service.store.listBindingsPublic(appKey),
        facts: service.store.listFactsPublic(appKey),
        indexStats: service.store.getIndexStats(),
      });
    } catch (error) {
      const mapped = mapBoundedError(error);
      if (mapped) reply(res, mapped.status, mapped.code);
      else reply(res, 502, 'unavailable');
    }
  };

  const handleGetRadar = async (req: Request, res: Response) => {
    const sid = sidOf(req);
    if (!sid) { reply(res, 401, 'expired'); return; }
    const appKey = appKeyOf(sid);
    if (!appKey) { reply(res, 401, 'expired'); return; }
    if (disabled() || opts.lifetime.aborted) { reply(res, 503, 'disabled'); return; }

    const stop = new AbortController();
    const deadline = AbortSignal.timeout(15_000);
    const reqCtx = { sidHash: sidHashOf(sid), appKey, stop };
    activeRequests.add(reqCtx);
    const cancel = () => stop.abort();
    res.once('close', cancel);

    let lease: any = null;
    try {
      const service = await getService();
      if (!service.store || !service.watchHub) { reply(res, 503, 'unavailable'); return; }
      lease = service.store.acquireLease({ appKey, sidHash: reqCtx.sidHash, kind: 'request' });
      const signal = AbortSignal.any([stop.signal, opts.lifetime, deadline, lease.abortController.signal]);
      const check = () => {
        syncDisabledAuthority();
        signal.throwIfAborted();
        if (sidOf(req) !== sid || appKeyOf(sid) !== appKey) {
          stop.abort();
          throw Object.assign(new Error('expired'), { code: 'expired' });
        }
        if (disabled()) {
          stop.abort();
          throw Object.assign(new Error('disabled'), { code: 'disabled' });
        }
      };
      const read = makeReadBridge(check, signal);
      check();
      const snapshot = await service.watchHub.buildRadarSnapshot(appKey, read, signal);
      check();
      res.json(snapshot);
    } catch (error) {
      if (sidOf(req) !== sid || appKeyOf(sid) !== appKey) {
        reply(res, 401, 'expired');
      } else if (disabled()) {
        reply(res, 503, 'disabled');
      } else if (deadline.aborted) {
        reply(res, 504, 'timeout');
      } else {
        const mapped = mapBoundedError(error);
        if (mapped) reply(res, mapped.status, mapped.code);
        else reply(res, 502, 'unavailable');
      }
    } finally {
      lease?.release?.();
      activeRequests.delete(reqCtx);
      res.off('close', cancel);
    }
  };

  const handleGetTasks = async (req: Request, res: Response) => {
    const sid = sidOf(req);
    if (!sid) { reply(res, 401, 'expired'); return; }
    const appKey = appKeyOf(sid);
    if (!appKey) { reply(res, 401, 'expired'); return; }
    if (disabled() || opts.lifetime.aborted) { reply(res, 503, 'disabled'); return; }
    try {
      const service = await getService();
      if (!service.store || !service.watchHub) { reply(res, 503, 'unavailable'); return; }
      const rawTasks = service.store.listTasks(appKey);
      const reconciled = await service.watchHub.reconcileTasksReadOnly(appKey, rawTasks);
      const nowMs = opts.clock ? opts.clock() : Date.now();
      const tasks = reconciled.map((r: any) => service.store.formatPublicTask(r, nowMs));
      const activeWatchCount = service.store.countActiveWatches(appKey, nowMs);
      res.json({
        generatedAt: nowMs,
        tasks,
        activeWatchCount,
        maxWatches: 10,
      });
    } catch (error) {
      const mapped = mapBoundedError(error);
      if (mapped) reply(res, mapped.status, mapped.code);
      else reply(res, 502, 'unavailable');
    }
  };

  const makeReadBridge = (
    check: () => void,
    signal: AbortSignal,
    verifyState?: { targetAgent?: Agent; providerFailure: { timedOut: boolean; error: unknown } | null },
    deadline?: AbortSignal,
  ) => ({
    list(agent: Agent, cursor?: string) {
      check();
      const work = bounded(
        Promise.resolve().then(() => opts.sources[agent].list(80, cursor)),
        signal,
        readTimeoutMs,
      );
      if (verifyState && agent === verifyState.targetAgent) {
        return work.catch(err => {
          const timedOut =
            Boolean(deadline?.aborted) ||
            (err != null && typeof err === 'object' && (
              (err as { code?: unknown }).code === 'timeout' ||
              (err as { name?: unknown }).name === 'TimeoutError'
            ));
          if (!verifyState.providerFailure || timedOut) {
            verifyState.providerFailure = { timedOut, error: err };
          }
          throw err;
        });
      }
      return work;
    },
    history(agent: Agent, id: string, before?: string, limit = 36) {
      check();
      return bounded(
        Promise.resolve().then(() => opts.sources[agent].history(id, limit, before)),
        signal,
        readTimeoutMs,
      );
    },
    crawlerHistory(agent: Agent, id: string, before?: string, limit = 100) {
      check();
      const fn = opts.sources[agent].crawlerHistory ?? opts.sources[agent].history;
      return bounded(
        Promise.resolve().then(() => fn(id, limit, before)),
        signal,
        readTimeoutMs,
      );
    },
    blockers(agent: Agent, id: string, hint?: { scope?: string; state?: string }) {
      check();
      const fn = opts.sources[agent].blockers;
      return fn
        ? bounded(Promise.resolve().then(() => fn(id, hint)), signal, readTimeoutMs)
        : Promise.resolve(null);
    },
  });

  const handlePost = (route: ButlerRoutePolicyEntry) => async (req: Request, res: Response) => {
    const sid = sidOf(req);
    if (!sid) { reply(res, 401, 'expired'); return; }
    const appKey = appKeyOf(sid);
    const isMemoryRoute = route.path.startsWith('/memory/');
    const isWatchOrTaskRoute = route.path === '/watch' || route.path.startsWith('/watch/') || route.path.startsWith('/tasks/');
    if ((isV3 || isMemoryRoute || isWatchOrTaskRoute) && !appKey) { reply(res, 401, 'expired'); return; }

    if (route.path === '/clear') {
      if (modulePromise) (await modulePromise).run.forget(sid);
      res.json({ ok: true }); return;
    }
    if (disabled() || opts.lifetime.aborted) { reply(res, 503, 'disabled'); return; }
    const sync = route.path === '/sync';
    const verify = route.path === '/verify';
    const vision = route.path === '/vision';
    const slot = route.busySlot ? `${route.busySlot}:${sid}` : undefined;
    if (slot && busy.has(slot)) { reply(res, 429, 'busy'); return; }
    if (slot) busy.add(slot);

    const stop = new AbortController();
    const deadline = AbortSignal.timeout(route.timeoutMs ?? 85_000);
    const reqCtx = { sidHash: sidHashOf(sid), ...(appKey ? { appKey } : {}), stop };
    activeRequests.add(reqCtx);
    const cancel = () => stop.abort();
    res.once('close', cancel);

    let lease: any = null;
    let foregroundMarked = false;
    let service: LoadedButlerModule | null = null;

    try {
      service = await getService();
      if (vision && !service.available()) { reply(res, 503, 'dsh_missing'); return; }
      if (service.store && appKey) {
        lease = service.store.acquireLease({
          appKey,
          sidHash: reqCtx.sidHash,
          kind: isMemoryRoute ? 'memory' : 'request',
        });
      }
      const signals: AbortSignal[] = [stop.signal, opts.lifetime, deadline];
      if (lease?.abortController?.signal) signals.push(lease.abortController.signal);
      const signal = AbortSignal.any(signals);

      const check = () => {
        syncDisabledAuthority();
        signal.throwIfAborted();
        if (sidOf(req) !== sid || (isV3 && appKeyOf(sid) !== appKey)) {
          stop.abort();
          throw Object.assign(new Error('expired'), { code: 'expired' });
        }
        if (disabled()) {
          stop.abort();
          throw Object.assign(new Error('disabled'), { code: 'disabled' });
        }
      };

      if (service.crawler && !isMemoryRoute && !(isWatchOrTaskRoute && route.path !== '/watch')) {
        service.crawler.beginForeground();
        foregroundMarked = true;
      }

      // Phase 1 Memory Mutation Routes
      if (route.path === '/memory/alias') {
        if (!service.store || !appKey) { reply(res, 401, 'expired'); return; }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
        const action = typeof body.action === 'string' ? body.action : '';
        if (!ALIAS_ACTIONS.has(action)) { reply(res, 400, 'invalid_input'); return; }

        if (action === 'remove') {
          let target: Record<string, unknown> | undefined;
          if (body.target != null) {
            try { target = parseRef(body.target, { allowWorkspace: true, allowRevision: true }); }
            catch { reply(res, 400, 'invalid_input'); return; }
          }
          const id = typeof body.id === 'string' ? body.id.trim() : undefined;
          const alias = typeof body.alias === 'string' ? body.alias.trim() : undefined;
          if (!id && !alias) { reply(res, 400, 'invalid_input'); return; }
          check();
          const commit = service.store.commitWithLease(
            lease,
            { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
            () => service!.store.removeBinding(appKey, { id, alias, target }),
          );
          if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
          res.json({ ok: true, bindings: service.store.listBindingsPublic(appKey) });
          return;
        }

        const alias = typeof body.alias === 'string' ? body.alias : '';
        const project = typeof body.project === 'string' ? body.project : undefined;
        if (!alias.trim() || alias.length > 120 || (project != null && project.length > 120)) {
          reply(res, 400, 'invalid_input'); return;
        }
        let target: Record<string, unknown>;
        try {
          target = parseRef(body.target, { allowWorkspace: true, allowRevision: true });
        } catch {
          reply(res, 400, 'invalid_input'); return;
        }

        // Pre-validate sensitivity before hitting live provider catalog.
        const { assertNotSensitive } = await import('./store.mjs');
        assertNotSensitive(alias);
        if (project && project.trim()) assertNotSensitive(project);

        const verifyState: { targetAgent?: Agent; providerFailure: { timedOut: boolean; error: unknown } | null } = {
          targetAgent: target.agent as Agent,
          providerFailure: null,
        };
        const read = makeReadBridge(check, signal, verifyState, deadline);
        check();
        const verified = await service.run.verify(target, read, sid, signal);
        check();
        const verifyRes = verified as { ok?: boolean; reason?: string; transient?: boolean; issue?: string; missing?: unknown; target?: Record<string, unknown> };
        if (verifyState.providerFailure) {
          if (verifyState.providerFailure.timedOut) { reply(res, 504, 'timeout'); return; }
          const mapped = mapBoundedError(verifyState.providerFailure.error);
          reply(res, mapped ? mapped.status : 502, mapped ? mapped.code : 'unavailable');
          return;
        }
        if (!verifyRes.ok || !verifyRes.target) {
          res.json({
            ok: false,
            reason: verifyRes.reason || 'not_found',
            ...(verifyRes.transient ? { transient: true } : {}),
            ...(verifyRes.issue ? { issue: verifyRes.issue } : {}),
            bindings: service.store.listBindingsPublic(appKey),
          });
          return;
        }

        const verifiedTarget = verifyRes.target;
        const commit = service.store.commitWithLease(
          lease,
          { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
          () => service!.store.upsertBinding(appKey, {
            action,
            alias,
            project: project?.trim() || (typeof verifiedTarget.project === 'string' ? verifiedTarget.project : ''),
            agent: verifiedTarget.agent,
            threadId: verifiedTarget.id,
            scope: typeof verifiedTarget.scope === 'string' ? verifiedTarget.scope : '',
            workspace: typeof verifiedTarget.workspace === 'string' ? verifiedTarget.workspace : '',
            role: body.role === 'secondary' ? 'secondary' : 'primary',
            provenance: 'user_confirmed_ui',
          }),
        );
        if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
        res.json({ ok: true, binding: commit.result, bindings: service.store.listBindingsPublic(appKey) });
        return;
      }

      if (route.path === '/memory/fact') {
        if (!service.store || !appKey) { reply(res, 401, 'expired'); return; }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
        const action = typeof body.action === 'string' ? body.action : '';
        if (!FACT_ACTIONS.has(action)) { reply(res, 400, 'invalid_input'); return; }
        if (body.category === 'alias') { reply(res, 400, 'invalid_input'); return; }

        if (action === 'remove') {
          const id = typeof body.id === 'string' ? body.id.trim() : undefined;
          const category = typeof body.category === 'string' ? body.category : undefined;
          const keyStr = typeof body.key === 'string' ? body.key.trim() : undefined;
          if (!id && (!category || !FACT_CATEGORIES.has(category) || !keyStr)) {
            reply(res, 400, 'invalid_input'); return;
          }
          check();
          const commit = service.store.commitWithLease(
            lease,
            { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
            () => service!.store.removeFact(appKey, { id, category, key: keyStr }),
          );
          if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
          res.json({ ok: true, facts: service.store.listFactsPublic(appKey) });
          return;
        }

        const category = typeof body.category === 'string' ? body.category : '';
        if (!FACT_CATEGORIES.has(category)) { reply(res, 400, 'invalid_input'); return; }
        const keyStr = typeof body.key === 'string' ? body.key : '';
        const valStr = typeof body.value === 'string' ? body.value : '';
        const id = typeof body.id === 'string' ? body.id.trim() : undefined;
        if (!keyStr.trim() || !valStr.trim() || keyStr.length > 120 || valStr.length > 400) {
          reply(res, 400, 'invalid_input'); return;
        }
        check();
        const commit = service.store.commitWithLease(
          lease,
          { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
          () => service!.store.upsertFact(appKey, {
            action,
            id,
            category,
            key: keyStr,
            value: valStr,
            provenance: 'ui_manual',
          }),
        );
        if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
        res.json({ ok: true, fact: commit.result, facts: service.store.listFactsPublic(appKey) });
        return;
      }

      if (route.path === '/memory/clear') {
        if (!service.store || !appKey) { reply(res, 401, 'expired'); return; }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
        const scope = body.scope === undefined ? 'all' : (typeof body.scope === 'string' ? body.scope : '');
        if (!CLEAR_SCOPES.has(scope)) { reply(res, 400, 'invalid_input'); return; }
        check();
        const commit = service.store.commitWithLease(
          lease,
          { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
          () => service!.store.clearMemory(appKey, scope),
        );
        if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
        if (scope === 'all') service.run.forget(sid);
        res.json({
          ok: true,
          scope,
          bindings: service.store.listBindingsPublic(appKey),
          facts: service.store.listFactsPublic(appKey),
          indexStats: service.store.getIndexStats(),
        });
        return;
      }

      // Phase 2 Watch & Task Routes (Unified butler_tasks)
      if (route.path === '/watch') {
        if (!service.store || !service.watchHub || !appKey) { reply(res, 401, 'expired'); return; }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
        let target: Record<string, unknown>;
        try {
          target = parseRef(body.target, { allowWorkspace: true, allowRevision: true });
        } catch {
          reply(res, 400, 'invalid_input'); return;
        }
        let triggers: string[] | undefined;
        if (body.triggers !== undefined) {
          if (!Array.isArray(body.triggers) || body.triggers.length > 32) {
            reply(res, 400, 'invalid_input'); return;
          }
          triggers = [];
          for (const item of body.triggers) {
            if (typeof item !== 'string' || !WATCH_TRIGGERS.has(item)) {
              reply(res, 400, 'invalid_input'); return;
            }
            triggers.push(item);
          }
        }
        const note = body.note === undefined ? '' : (typeof body.note === 'string' && body.note.length <= 200 ? body.note : null);
        if (note === null) { reply(res, 400, 'invalid_input'); return; }
        const taskId = body.taskId === undefined ? undefined : (typeof body.taskId === 'string' && SAFE_ID_RE.test(body.taskId) ? body.taskId : null);
        if (taskId === null) { reply(res, 400, 'invalid_input'); return; }
        const opId = body.opId === undefined ? undefined : (typeof body.opId === 'string' && SAFE_ID_RE.test(body.opId) ? body.opId : null);
        if (opId === null) { reply(res, 400, 'invalid_input'); return; }
        const opHash = body.opHash === undefined ? undefined : (typeof body.opHash === 'string' && body.opHash.length <= 128 ? body.opHash : null);
        if (opHash === null) { reply(res, 400, 'invalid_input'); return; }
        const opMode = body.mode === undefined ? undefined : (typeof body.mode === 'string' && body.mode.length <= 32 ? body.mode : null);
        if (opMode === null) { reply(res, 400, 'invalid_input'); return; }
        const origin = body.origin === undefined ? undefined : (typeof body.origin === 'string' && TASK_ORIGINS.has(body.origin) ? body.origin : null);
        if (origin === null) { reply(res, 400, 'invalid_input'); return; }

        const verifyState: { targetAgent?: Agent; providerFailure: { timedOut: boolean; error: unknown } | null } = {
          targetAgent: target.agent as Agent,
          providerFailure: null,
        };
        const read = makeReadBridge(check, signal, verifyState, deadline);
        check();
        const verified = await service.run.verify(target, read, sid, signal);
        check();
        const verifyRes = verified as { ok?: boolean; reason?: string; transient?: boolean; issue?: string; missing?: unknown; target?: Record<string, unknown> };
        if (verifyState.providerFailure) {
          if (verifyState.providerFailure.timedOut) { reply(res, 504, 'timeout'); return; }
          const mapped = mapBoundedError(verifyState.providerFailure.error);
          reply(res, mapped ? mapped.status : 502, mapped ? mapped.code : 'unavailable');
          return;
        }
        if (!verifyRes.ok || !verifyRes.target) {
          res.json({
            ok: false,
            reason: verifyRes.reason || 'not_found',
            ...(verifyRes.transient ? { transient: true } : {}),
            ...(verifyRes.issue ? { issue: verifyRes.issue } : {}),
          });
          return;
        }

        const verifiedTarget = verifyRes.target;
        const isCodex = verifiedTarget.agent === 'codex';
        let deliveryPhase: string | undefined = opId ? 'verified_pending' : undefined;
        let runId: string | undefined;
        let recState: ReconciledOperation['state'] | undefined;

        if (opId && opts.reconcileOp) {
          const rec = await opts.reconcileOp(verifiedTarget.agent as Agent, opId).catch(() => null);
          if (rec) {
            recState = rec.state;
            if (typeof rec.turnId === 'string' && rec.turnId.trim()) {
              runId = rec.turnId.trim();
            }
            if (rec.state === 'accepted') {
              deliveryPhase = 'accepted';
            } else if (rec.state === 'failed') {
              deliveryPhase = 'failed';
            } else if (rec.state === 'uncertain') {
              deliveryPhase = 'uncertain';
            }
          }
        }

        let lifecycleState: string;
        if (recState === 'failed' || verifiedTarget.state === 'error') {
          lifecycleState = 'failed';
        } else if (verifiedTarget.state === 'waiting') {
          lifecycleState = 'needs_me';
        } else if (isCodex && opId && !runId) {
          // Codex opId without a trusted turnId (e.g. queued while an earlier turn is still active):
          // never promote to 'running' purely from verifiedTarget.state === 'running'.
          lifecycleState = deliveryPhase === 'accepted' ? 'accepted' : 'queued_remote';
        } else if (verifiedTarget.state === 'running' || verifiedTarget.backgroundRunning === true) {
          lifecycleState = 'running';
        } else if (opId) {
          lifecycleState = 'accepted';
        } else {
          lifecycleState = 'running';
        }

        const nowMs = opts.clock ? opts.clock() : Date.now();
        const commit = service.store.commitWithLease(
          lease,
          { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
          () => service!.store.upsertTaskWatch(appKey, {
            agent: verifiedTarget.agent,
            threadId: verifiedTarget.id,
            scope: typeof verifiedTarget.scope === 'string' ? verifiedTarget.scope : '',
            workspace: typeof verifiedTarget.workspace === 'string' ? verifiedTarget.workspace : '',
            project: typeof verifiedTarget.project === 'string' ? verifiedTarget.project : '',
            title: typeof verifiedTarget.title === 'string' ? verifiedTarget.title : '',
            triggers,
            note,
            taskId,
            opId,
            opHash,
            opMode,
            ...(runId ? { runId } : {}),
            origin,
            deliveryPhase,
            lifecycleState,
            threadWatermarkMs: Number(verifiedTarget.updatedAt || 0),
            confirmed: Boolean(opId || (triggers === undefined || triggers.length > 0)),
            now: nowMs,
          }),
        );
        if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
        const pub = service.store.formatPublicTask(commit.result, nowMs);
        if (pub?.watchEnabled) {
          service.watchHub.pushSnapshotToAppKey(appKey);
        }
        res.json({
          ok: true,
          watchId: pub.taskId,
          taskId: pub.taskId,
          watch: pub,
          task: pub,
          activeWatchCount: service.store.countActiveWatches(appKey, nowMs),
          maxWatches: 10,
        });
        return;
      }

      if (route.path === '/watch/remove') {
        if (!service.store || !service.watchHub || !appKey) { reply(res, 401, 'expired'); return; }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
        const watchId = body.watchId === undefined ? undefined : (typeof body.watchId === 'string' && SAFE_ID_RE.test(body.watchId) ? body.watchId : null);
        if (watchId === null) { reply(res, 400, 'invalid_input'); return; }
        let target: Record<string, unknown> | undefined;
        if (body.target !== undefined) {
          try { target = parseRef(body.target); }
          catch { reply(res, 400, 'invalid_input'); return; }
        }
        if (!watchId && !target) { reply(res, 400, 'invalid_input'); return; }
        check();
        const nowMs = opts.clock ? opts.clock() : Date.now();
        const commit = service.store.commitWithLease(
          lease,
          { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
          () => service!.store.removeWatch(appKey, { watchId, target, now: nowMs }),
        );
        if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
        if (commit.result?.removed && commit.result?.row) {
          service.watchHub.emitMutedEvent(appKey, commit.result.row, { unwatched: true });
          service.watchHub.pushSnapshotToAppKey(appKey);
        }
        res.json({
          ok: true,
          removed: Boolean(commit.result?.removed),
          watchId: commit.result?.row?.task_id ?? watchId ?? null,
          activeWatchCount: service.store.countActiveWatches(appKey, nowMs),
          maxWatches: 10,
        });
        return;
      }

      if (route.path === '/watch/ack') {
        if (!service.store || !service.watchHub || !appKey) { reply(res, 401, 'expired'); return; }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
        const watchId = body.watchId === undefined ? undefined : (typeof body.watchId === 'string' && SAFE_ID_RE.test(body.watchId) ? body.watchId : null);
        if (watchId === null) { reply(res, 400, 'invalid_input'); return; }
        let target: Record<string, unknown> | undefined;
        if (body.target !== undefined) {
          try { target = parseRef(body.target); }
          catch { reply(res, 400, 'invalid_input'); return; }
        }
        const alertKey = body.alertKey === undefined ? undefined : (typeof body.alertKey === 'string' && body.alertKey.length <= 240 ? body.alertKey : null);
        if (alertKey === null || (!watchId && !target)) { reply(res, 400, 'invalid_input'); return; }
        check();
        const nowMs = opts.clock ? opts.clock() : Date.now();
        const commit = service.store.commitWithLease(
          lease,
          { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
          () => service!.store.ackWatch(appKey, { watchId, target, alertKey, now: nowMs }),
        );
        if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
        const pub = commit.result ? service.store.formatPublicTask(commit.result, nowMs) : null;
        res.json({
          ok: true,
          acked: Boolean(pub),
          watchId: pub?.taskId ?? watchId ?? null,
          task: pub,
        });
        return;
      }

      if (route.path === '/watch/mute') {
        if (!service.store || !service.watchHub || !appKey) { reply(res, 401, 'expired'); return; }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
        const watchId = body.watchId === undefined ? undefined : (typeof body.watchId === 'string' && SAFE_ID_RE.test(body.watchId) ? body.watchId : null);
        if (watchId === null) { reply(res, 400, 'invalid_input'); return; }
        let target: Record<string, unknown> | undefined;
        if (body.target !== undefined) {
          try { target = parseRef(body.target, { allowWorkspace: true }); }
          catch { reply(res, 400, 'invalid_input'); return; }
        }
        if (!watchId && !target) { reply(res, 400, 'invalid_input'); return; }
        if (body.muted !== undefined && typeof body.muted !== 'boolean') {
          reply(res, 400, 'invalid_input'); return;
        }
        if (body.ttlMs !== undefined && (typeof body.ttlMs !== 'number' || !Number.isSafeInteger(body.ttlMs) || body.ttlMs < 0)) {
          reply(res, 400, 'invalid_input'); return;
        }
        const muted = body.muted !== false;
        const ttlMs = body.ttlMs as number | undefined;
        check();
        const nowMs = opts.clock ? opts.clock() : Date.now();
        const commit = service.store.commitWithLease(
          lease,
          { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
          () => service!.store.muteWatch(appKey, { watchId, target, muted, ttlMs, now: nowMs }),
        );
        if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
        if (commit.result) {
          service.watchHub.emitMutedEvent(appKey, commit.result);
          service.watchHub.pushSnapshotToAppKey(appKey);
        }
        const pub = commit.result ? service.store.formatPublicTask(commit.result, nowMs) : null;
        res.json({
          ok: true,
          muted: pub ? pub.muted : false,
          mutedUntilMs: pub ? pub.mutedUntilMs : 0,
          watchId: pub?.taskId ?? watchId ?? null,
          task: pub,
        });
        return;
      }

      if (route.path === '/tasks/cancel') {
        if (!service.store || !service.watchHub || !appKey) { reply(res, 401, 'expired'); return; }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
        const taskId = typeof body.taskId === 'string' && SAFE_ID_RE.test(body.taskId) ? body.taskId : '';
        if (!taskId) { reply(res, 400, 'invalid_input'); return; }
        const reason = body.reason === undefined ? '' : (typeof body.reason === 'string' && body.reason.length <= 120 ? body.reason : null);
        if (reason === null) { reply(res, 400, 'invalid_input'); return; }
        check();
        const nowMs = opts.clock ? opts.clock() : Date.now();
        const commit = service.store.commitWithLease(
          lease,
          { isDisabled: disabled, getActiveAppKeys: opts.activeAppKeys ? getActiveAppKeys : undefined },
          () => service!.store.cancelTask(appKey, taskId, reason, nowMs),
        );
        if (!commit.committed) { reply(res, disabled() ? 503 : 401, disabled() ? 'disabled' : 'expired'); return; }
        if (commit.result) {
          service.watchHub.emitMutedEvent(appKey, commit.result, { unwatched: true });
          service.watchHub.pushSnapshotToAppKey(appKey);
        }
        const pub = commit.result ? service.store.formatPublicTask(commit.result, nowMs) : null;
        res.json({
          ok: true,
          cancelled: Boolean(pub),
          taskId,
          task: pub,
        });
        return;
      }

      const verifyState: {
        targetAgent?: Agent;
        providerFailure: { timedOut: boolean; error: unknown } | null;
      } = { providerFailure: null };

      const read = makeReadBridge(check, signal, verify ? verifyState : undefined, deadline);

      if (verify) {
        let target: Record<string, unknown>;
        try {
          target = parseRef(req.body?.target, { allowWorkspace: true, allowRevision: true });
        } catch {
          reply(res, 400, 'invalid_input'); return;
        }
        verifyState.targetAgent = target.agent as Agent;
        check();
        const verified = await service.run.verify(target, read, sid, signal);
        check();
        const failure = verifyState.providerFailure;
        if (failure) {
          if (failure.timedOut) {
            reply(res, 504, 'timeout');
            return;
          }
          const mapped = mapBoundedError(failure.error);
          if (mapped) {
            reply(res, mapped.status, mapped.code);
          } else {
            reply(res, 502, 'unavailable');
          }
          return;
        }
        res.json(verified);
        return;
      }

      let input: Record<string, unknown>;
      let requestId: string | undefined;
      try {
        requestId = parseRequestId(req.body?.requestId);
        if (sync) {
          input = { mode: 'sync', ...(requestId ? { requestId } : {}) };
        } else {
          const hasIntentHint = req.body?.intentHint != null;
          const intentHint = hasIntentHint ? parseIntentHint(req.body.intentHint) : undefined;
          input = service.inputOf(req.body, { allowEmptyText: hasIntentHint });
          if (requestId) input.requestId = requestId;
          if (intentHint) input.intentHint = intentHint;
          if (vision) input.images = service.admitImages(req.body.images);
          else if (req.body?.images?.length) throw new Error('unexpected images');

          if (req.body?.openedFrom != null) {
            input.openedFrom = parseRef(req.body.openedFrom, { allowFresh: true });
          }
          if (req.body?.explicitPin != null) {
            input.explicitPin = parseRef(req.body.explicitPin);
          }
          if (req.body?.pinned != null) {
            input.pinned = parseRef(req.body.pinned);
          }
          if (req.body?.activeViewId != null) {
            if (typeof req.body.activeViewId !== 'string' || !VIEW_ID_RE.test(req.body.activeViewId)) {
              throw new Error('invalid activeViewId');
            }
            input.activeViewId = req.body.activeViewId;
          }
        }
      } catch (err) {
        const mapped = mapBoundedError(err);
        if (mapped) { reply(res, mapped.status, mapped.code); return; }
        reply(res, 400, 'invalid_input'); return;
      }

      const startedAt = Date.now();
      check();
      const ctx = isV3
        ? {
            appKey,
            requestId,
            lease,
            onProgress: (payload: { stage: string; label: string; count?: number; matchedTitle?: string }) => {
              if (!signal.aborted && !disabled()) {
                emitProgress(appKey, requestId, startedAt, payload);
              }
            },
          }
        : null;
      const result = await service.run(input, read, sid, signal, ctx);
      check();
      res.json(result);
    } catch (error) {
      if (sidOf(req) !== sid || (isV3 && appKeyOf(sid) !== appKey)) {
        reply(res, 401, 'expired');
      } else if (disabled()) {
        reply(res, 503, 'disabled');
      } else if (deadline.aborted) {
        reply(res, 504, 'timeout');
      } else if (stop.signal.aborted || lease?.abortController?.signal?.aborted) {
        reply(res, 504, 'cancelled');
      } else if (opts.lifetime.aborted) {
        reply(res, 503, 'unavailable');
      } else {
        const mapped = mapBoundedError(error);
        if (mapped) {
          reply(res, mapped.status, mapped.code);
        } else {
          reply(res, 502, 'unavailable');
        }
      }
    } finally {
      if (foregroundMarked) service?.crawler?.endForeground();
      lease?.release?.();
      activeRequests.delete(reqCtx);
      if (slot) busy.delete(slot);
      res.off('close', cancel);
    }
  };

  const jsonParsers = new Map<ButlerBodyLimit, express.RequestHandler>();
  const jsonParserFor = (limit: ButlerBodyLimit): express.RequestHandler => {
    let parser = jsonParsers.get(limit);
    if (!parser) {
      parser = express.json({ limit, inflate: false });
      jsonParsers.set(limit, parser);
    }
    return parser;
  };

  for (const route of BUTLER_ROUTE_POLICY) {
    if (route.method === 'GET' && route.path === '/status') {
      router.get(route.path, handleStatus);
      continue;
    }
    if (route.method === 'GET' && route.path === '/memory') {
      router.get(route.path, handleGetMemory);
      continue;
    }
    if (route.method === 'GET' && route.path === '/radar') {
      router.get(route.path, handleGetRadar);
      continue;
    }
    if (route.method === 'GET' && route.path === '/tasks') {
      router.get(route.path, handleGetTasks);
      continue;
    }
    if (route.method === 'POST') {
      const middlewares: express.RequestHandler[] = [];
      if (route.bodyLimit) {
        middlewares.push(jsonParserFor(route.bodyLimit));
      }
      middlewares.push(handlePost(route));
      router.post(route.path, ...middlewares);
      continue;
    }
    throw new Error(`Unhandled butler route policy entry: ${route.method} ${route.path}`);
  }

  // Do not propagate parser errors containing private prompts to the main logger.
  router.use((error: { status?: number; type?: string }, req: Request, res: Response, _next: express.NextFunction) => {
    if (error?.status === 413 || error?.type === 'entity.too.large') {
      reply(res, 413, req.path === '/vision' ? 'images_too_large' : 'payload_too_large');
      return;
    }
    reply(res, 400, 'invalid_input');
  });

  const hasActiveWatchForAgent = (agent: Agent): boolean => {
    if (disabled() || opts.lifetime.aborted) return false;
    return Boolean(loadedService?.watchHub?.hasActiveWatchForAgent(agent));
  };

  const onMobileSyncReady = (socket: RemotePeer, appKey: string): void => {
    if (disabled() || opts.lifetime.aborted || !APP_KEY_RE.test(appKey)) return;
    if (loadedService?.watchHub) {
      loadedService.watchHub.pushSnapshotToPeer(socket, appKey);
    } else if (isV3) {
      void getService()
        .then(svc => {
          if (!disabled() && !opts.lifetime.aborted) {
            svc.watchHub?.pushSnapshotToPeer(socket, appKey);
          }
        })
        .catch(() => {});
    }
  };

  const handleProviderEvent = (message: unknown): void => {
    if (disabled() || opts.lifetime.aborted) return;
    loadedService?.watchHub?.handleProviderEvent(message);
  };

  return Object.assign(router, {
    hasActiveWatchForAgent,
    onMobileSyncReady,
    handleProviderEvent,
  });
}
