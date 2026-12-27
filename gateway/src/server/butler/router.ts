import express, { type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

type Agent = 'codex' | 'claude' | 'antigravity';
export interface ConversationReads {
  list(limit: number, cursor?: string): Promise<unknown>;
  history(id: string, limit: number, before?: string): Promise<unknown>;
  blockers?(id: string, hint?: { scope?: string; state?: string }): Promise<unknown>;
}
export type Sources = Record<Agent, ConversationReads>;
type Model = (input: unknown, signal: AbortSignal, task: string, images?: unknown[]) => Promise<unknown>;
interface Options {
  dataDir: string;
  lifetime: AbortSignal;
  session: (req: Request) => { sid: string; scope?: string } | null;
  ownsPhoneSocket: (req: Request) => boolean;
  sources: Sources;
  // Injectable boundary for the isolated gateway tests.
  model?: Model;
}

const VALID_AGENTS = new Set<string>(['codex', 'claude', 'antigravity']);
const VIEW_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,180}$/;

function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new Error('cancelled'));
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    };
    const timer = setTimeout(() => { end(); cancel(); }, 8500);
    signal.addEventListener('abort', cancel, { once: true });
    work.then(value => { end(); resolve(value); }, error => { end(); reject(error); });
  });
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

async function loadModule(opts: Options) {
  const [{ createOrchestra }, { installed, createFlash, inputOf }, { admitImages }, { createButlerError }] = await Promise.all([
    import('./orchestra.mjs'), import('./flash.mjs'), import('./vision.mjs'), import('./library.mjs'),
  ]);
  let model = opts.model;
  const available = () => !!opts.model || installed();
  const run = createOrchestra((input: unknown, signal: AbortSignal, task: string, images?: unknown[]) => {
    signal.throwIfAborted();
    if (!model && !installed()) throw createButlerError('dsh_missing', 503);
    model ??= createFlash(join(opts.dataDir, 'butler'));
    return model!(input, signal, task, images);
  });
  if (opts.lifetime.aborted) run.close();
  else opts.lifetime.addEventListener('abort', () => run.close(), { once: true });
  return { run, inputOf, admitImages, available };
}

// Mounted behind apiBoundary. A model receives no application token or HTTP
// client. The gateway supplies only the same read operations as the app.
export function butlerRouter(opts: Options) {
  const router = express.Router();
  let module: ReturnType<typeof loadModule> | undefined;
  const busy = new Set<string>();
  const sidOf = (req: Request) => {
    const session = opts.session(req);
    return session?.scope === 'mobile' ? session.sid : undefined;
  };
  const disabled = () => process.env.AGENTRELAY_BUTLER === '0' || existsSync(join(opts.dataDir, 'butler.disabled'));
  const reply = (res: Response, status: number, code: string) => {
    if (!res.destroyed) res.status(status).json({ error: code, code });
  };

  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.secure || !opts.ownsPhoneSocket(req) || req.get('origin') || !sidOf(req)) {
      reply(res, 403, 'paired_phone_required'); return;
    }
    if (req.method === 'POST' && !req.is('application/json')) { reply(res, 415, 'invalid_type'); return; }
    next();
  });

  router.get('/status', async (_req, res) => {
    if (disabled()) { res.json({ available: false, reason: 'disabled' }); return; }
    try {
      const service = await (module ??= loadModule(opts));
      const hasModel = service.available();
      const baseCapabilities = {
        viewId: true,
        splitContext: true,
        verifyTarget: true,
        errorCodes: true,
        blockers: true,
        brief: hasModel,
        localStatus: true,
      };
      if (hasModel) {
        res.json({ available: true, protocolVersion: 2, capabilities: baseCapabilities });
      } else {
        res.json({ available: false, reason: 'missing', protocolVersion: 2, capabilities: baseCapabilities });
      }
    } catch {
      module = undefined;
      res.json({ available: false, reason: 'unavailable' });
    }
  });

  const handle = async (req: Request, res: Response) => {
    const sid = sidOf(req);
    if (!sid) { reply(res, 401, 'expired'); return; }
    if (req.path === '/clear') {
      if (module) (await module).run.forget(sid);
      res.json({ ok: true }); return;
    }
    if (disabled() || opts.lifetime.aborted) { reply(res, 503, 'disabled'); return; }
    const sync = req.path === '/sync';
    const verify = req.path === '/verify';
    const vision = req.path === '/vision';
    const slot = (sync ? 'sync:' : verify ? 'verify:' : 'ask:') + sid;
    if (busy.has(slot)) { reply(res, 429, 'busy'); return; }
    busy.add(slot);

    const stop = new AbortController();
    const deadline = AbortSignal.timeout(sync ? 25_000 : verify ? 15_000 : 85_000);
    const signal = AbortSignal.any([stop.signal, opts.lifetime, deadline]);
    const cancel = () => stop.abort();
    res.once('close', cancel);

    try {
      const service = await (module ??= loadModule(opts));
      if (vision && !service.available()) { reply(res, 503, 'dsh_missing'); return; }
      const check = () => {
        signal.throwIfAborted();
        if (sidOf(req) !== sid || disabled()) { stop.abort(); throw new Error('expired'); }
      };

      const read = {
        list(agent: Agent, cursor?: string) {
          check();
          return bounded(opts.sources[agent].list(80, cursor), signal);
        },
        history(agent: Agent, id: string, before?: string, limit = 36) {
          check();
          return bounded(opts.sources[agent].history(id, limit, before), signal);
        },
        blockers(agent: Agent, id: string, hint?: { scope?: string; state?: string }) {
          check();
          const fn = opts.sources[agent].blockers;
          return fn ? bounded(fn(id, hint), signal) : Promise.resolve(null);
        },
      };

      if (verify) {
        let target: Record<string, unknown>;
        try {
          target = parseRef(req.body?.target, { allowWorkspace: true, allowRevision: true });
        } catch {
          reply(res, 400, 'invalid_input'); return;
        }
        check();
        const verified = await service.run.verify(target, read, sid, signal);
        check();
        res.json(verified);
        return;
      }

      let input: Record<string, unknown>;
      try {
        if (sync) {
          input = { mode: 'sync' };
        } else {
          const hasIntentHint = req.body?.intentHint != null;
          const intentHint = hasIntentHint ? parseIntentHint(req.body.intentHint) : undefined;
          input = service.inputOf(req.body, { allowEmptyText: hasIntentHint });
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

      check();
      const result = await service.run(input, read, sid, signal);
      check();
      res.json(result);
    } catch (error) {
      if (sidOf(req) !== sid) {
        reply(res, 401, 'expired');
      } else if (deadline.aborted) {
        reply(res, 504, 'timeout');
      } else if (stop.signal.aborted) {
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
      busy.delete(slot);
      res.off('close', cancel);
    }
  };

  router.post(['/sync', '/ask', '/clear', '/verify'], express.json({ limit: '64kb', inflate: false }), handle);
  router.post('/vision', express.json({ limit: '8mb', inflate: false }), handle);

  // Do not propagate parser errors containing private prompts to the main logger.
  router.use((error: { status?: number; type?: string }, req: Request, res: Response, _next: express.NextFunction) => {
    if (error?.status === 413 || error?.type === 'entity.too.large') {
      reply(res, 413, req.path === '/vision' ? 'images_too_large' : 'payload_too_large');
      return;
    }
    reply(res, 400, 'invalid_input');
  });
  return router;
}
