import express, { type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

type Agent = 'codex' | 'claude' | 'antigravity';
export interface ConversationReads {
  list(limit: number, cursor?: string): Promise<unknown>;
  history(id: string, limit: number, before?: string): Promise<unknown>;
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

async function loadModule(opts: Options) {
  const [{ createOrchestra }, { installed, createFlash, inputOf }, { admitImages }] = await Promise.all([
    import('./orchestra.mjs'), import('./flash.mjs'), import('./vision.mjs'),
  ]);
  let model = opts.model;
  const run = createOrchestra((input: unknown, signal: AbortSignal, task: string, images?: unknown[]) => {
    signal.throwIfAborted();
    model ??= createFlash(join(opts.dataDir, 'butler'));
    return model!(input, signal, task, images);
  });
  if (opts.lifetime.aborted) run.close();
  else opts.lifetime.addEventListener('abort', () => run.close(), { once: true });
  return { run, inputOf, admitImages, available: () => !!opts.model || installed() };
}

// Mounted behind apiBoundary. A model receives no application token or HTTP
// client. The gateway supplies only the same three read operations as the app.
export function butlerRouter(opts: Options) {
  const router = express.Router();
  let module: ReturnType<typeof loadModule> | undefined;
  const busy = new Set<string>();
  const sidOf = (req: Request) => {
    const session = opts.session(req);
    return session?.scope === 'mobile' ? session.sid : undefined;
  };
  const disabled = () => process.env.AGENTRELAY_BUTLER === '0' || existsSync(join(opts.dataDir, 'butler.disabled'));
  const reply = (res: Response, code: number, error: string) => { if (!res.destroyed) res.status(code).json({error}); };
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
      res.json(service.available() ? {available:true} : {available:false,reason:'missing'});
    } catch { module = undefined; res.json({available:false,reason:'unavailable'}); }
  });

  const handle = async (req: Request, res: Response) => {
    const sid = sidOf(req);
    if (!sid) { reply(res, 401, 'expired'); return; }
    if (req.path === '/clear') {
      if (module) (await module).run.forget(sid);
      res.json({ok:true}); return;
    }
    if (disabled() || opts.lifetime.aborted) { reply(res,503,'disabled'); return; }
    const sync = req.path === '/sync';
    const vision = req.path === '/vision';
    const slot = (sync ? 'sync:' : 'ask:') + sid;
    if (busy.has(slot)) { reply(res,429,'busy'); return; }
    busy.add(slot);
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, opts.lifetime, AbortSignal.timeout(sync ? 25_000 : 85_000)]);
    const cancel = () => stop.abort();
    res.once('close', cancel);
    try {
      const service = await (module ??= loadModule(opts));
      if (!service.available()) { reply(res,503,'missing'); return; }
      const check = () => {
        signal.throwIfAborted();
        if (sidOf(req) !== sid || disabled()) { stop.abort(); throw new Error('expired'); }
      };
      let input: Record<string, unknown>;
      try {
        input = sync ? {mode:'sync'} : service.inputOf(req.body);
        if (vision) input.images = service.admitImages(req.body.images);
        else if (req.body?.images?.length) throw new Error('unexpected images');
        if (!sync && req.body?.pinned) {
          const {agent,id,scope}=req.body.pinned;
          if (!['codex','claude','antigravity'].includes(agent) || typeof id !== 'string' ||
              id.length > 180 || (scope != null && typeof scope !== 'string')) throw new Error('invalid reference');
          input.pinned={agent,id,scope};
        }
      } catch { reply(res,400,'invalid_input'); return; }
      check();
      const read = {
        list(agent: Agent, cursor?: string) {
          check();
          return bounded(opts.sources[agent].list(80, cursor), signal);
        },
        history(agent: Agent, id: string, before?: string, limit = 36) {
          check();
          return bounded(opts.sources[agent].history(id, limit, before), signal);
        },
      };
      const result = await service.run(input, read, sid, signal);
      check();
      res.json(result);
    } catch (error) {
      if (sidOf(req) !== sid) reply(res,401,'expired');
      else if (signal.aborted) reply(res,504,'cancelled');
      else if (error instanceof Error && error.message === 'format') reply(res,422,'invalid_reply');
      else reply(res,502,vision ? 'vision_failed':'model_failed');
    } finally {
      busy.delete(slot);
      res.off('close',cancel);
    }
  };
  router.post(['/sync','/ask','/clear'],express.json({limit:'24kb',inflate:false}),handle);
  router.post('/vision',express.json({limit:'8mb',inflate:false}),handle);
  // Do not propagate parser errors containing private prompts to the main logger.
  router.use((error: {status?:number}, _req:Request, res:Response, _next:express.NextFunction) => {
    reply(res,error?.status===413?413:400,'invalid_input');
  });
  return router;
}
