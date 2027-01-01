import { claudeCommands } from '../../agent-commands.js';
import { readBefore } from '../../cached-read.js';
import { isCollabMuted } from '../../collab-mute.js';
import { efforts, modelCatalog } from '../../model-catalog.js';
import express, { type Request } from 'express';
import { randomUUID } from 'node:crypto';
import { record, uuid } from '../antigravity/state.js';
import { readClaudeQuota } from './quota.js';
import { discoverClaude, invalidateClaudeDiscoveryCache, type Session } from './discovery.js';
import { ClaudeError, invalidCursor, readClaudeHistory } from './history.js';
import { ClaudeRunner, claudeLocked, permissionModes, type Completion } from './cli-runner.js';
import type { ClaudeButlerHook } from '../../butler/indexer.js';

function fail(status: number, code: string, message: string): never {
  throw new ClaudeError(status, code, message);
}

interface Options {
  projectsRoots?: string[];
  polling?: boolean;
  pollMs?: number;
  signal?: AbortSignal;
  clock?: () => number;
  quotaFile?: string;
  publish: (e: { type: 'event'; method: string; provider: 'claude'; params: object }) => void;
  isHidden?: (id: string) => boolean;
  onButlerHook?: (hook: ClaudeButlerHook) => void;
  checkWriteOrigin?: (origin?: string) => void;
}
function idOf(value: unknown) {
  if (typeof value !== 'string' || !uuid.test(value)) fail(404, 'not_found', '找不到该会话或操作。');
  return value.toLowerCase();
}
function limit(req: Request, fallback: number) {
  const n = req.query.limit;
  if (n === undefined) return fallback;
  if (typeof n !== 'string' || !/^(?:[1-9]\d?|100)$/.test(n)) fail(400, 'invalid_limit', '分页条数应为 1 到 100。');
  return Number(n);
}
export function claudeRouter(opts: Options) {
  const router = express.Router(), provider = 'claude' as const;
  const clock = opts.clock ?? Date.now;
  const externalRuns = new Map<string, {
    file: string; size: number; mtimeMs: number; title: string; collabMuted: boolean; startedAt: string;
    waiting?: boolean; waitingId?: string;
  }>();
  const externalCompleted = new Map<string, Completion>();
  const publish = (params: object) => opts.publish({ type: 'event',
    method: 'provider/claude/conversation/changed', provider, params: { ...params, provider } });
  const runner = new ClaudeRunner(params => {
    const { conversationId } = record(params);
    if (typeof conversationId === 'string') externalRuns.delete(conversationId);
    invalidateClaudeDiscoveryCache();
    publish(params);
  });
  function state(s: Session) {
    const permissionLocked = claudeLocked(s);
    return { permissionLocked, ...(permissionLocked ? { permissionMode: 'plan' } :
      s.permissionMode ? { permissionMode: s.permissionMode } : {}), ...activity(s) };
  }
  function activity(s: Session) {
    const owned = runner.state(s.id);
    if (owned.status !== 'idle') return owned;
    if (s.externalWaiting) {
      return {
        status: 'waiting' as const,
        startedAt: s.externalStartedAt ?? s.updatedAt,
        external: true as const,
        ...(s.externalWaitingDetail ? { waitingDetail: s.externalWaitingDetail } : {}),
        pendingApprovals: [{ id: s.externalWaitingId ?? s.id, ...(s.externalWaitingDetail ? { summary: s.externalWaitingDetail } : {}) }],
      };
    }
    if (s.externalRunning) return { status: 'running' as const, startedAt: s.externalStartedAt ?? s.updatedAt, external: true as const };
    return { status: 'idle' as const, completion: owned.completion ?? externalCompleted.get(s.id) };
  }
  let projects: Session['project'][] = [];
  let user = process.env.DESKDUO_CLAUDE_WSL_USER;
  const knownFiles = new Map<string, string>();
  const discover = async (id?: string, strict = false) => {
    const knownFile = id ? (externalRuns.get(id)?.file ?? knownFiles.get(id)) : undefined;
    let all = (await discoverClaude({ id, projectsRoots: opts.projectsRoots, now: clock(), knownFile, strict })
      .catch(async err => {
        if (id && knownFile) {
          knownFiles.delete(id);
          return discoverClaude({ id, projectsRoots: opts.projectsRoots, now: clock(), strict });
        }
        throw err;
      }))
      .filter(s => !opts.isHidden?.(s.id));
    for (const s of all) {
      knownFiles.set(s.id, s.file);
      if (knownFiles.size > 500) knownFiles.delete(knownFiles.keys().next().value!);
    }
    if (!id) {
      projects = [...new Map(all.map(s => [s.project.id, s.project])).values()];
      user ||= all[0]?.wslUser;
    }
    return all;
  };

  function finishExternal(id: string) {
    const prev = externalRuns.get(id);
    if (!prev) return;
    externalRuns.delete(id);
    if (runner.state(id).status !== 'idle') return;
    const completion: Completion = { revision: randomUUID(), completedAt: new Date(clock()).toISOString(), status: 'completed' };
    externalCompleted.set(id, completion);
    if (externalCompleted.size > 500) externalCompleted.delete(externalCompleted.keys().next().value!);
    publish({ conversationId: id, status: 'idle', completion, title: prev.title, historyChanged: true,
      ...(prev.collabMuted && { suppressNotification: true }) });
  }
  function observe(s: Session) {
    const { id, title, file, size = 0, mtimeMs = 0 } = s;
    if (runner.state(id).status !== 'idle') { externalRuns.delete(id); return; }
    if (!s.externalRunning) return finishExternal(id);
    const waiting = Boolean(s.externalWaiting);
    const waitingId = s.externalWaitingId;
    const prev = externalRuns.get(id);
    if (prev && prev.size === size && prev.mtimeMs === mtimeMs && prev.file === file &&
        Boolean(prev.waiting) === waiting && prev.waitingId === waitingId) return;
    const startedAt = prev?.startedAt ?? s.externalStartedAt ?? s.updatedAt;
    const collabMuted = !!(prev?.collabMuted || s.collabMuted || isCollabMuted({ provider, id, title }));
    externalRuns.set(id, { file, size, mtimeMs, title, collabMuted, startedAt, waiting, ...(waitingId ? { waitingId } : {}) });
    externalCompleted.delete(id);
    const pendingApprovals = waiting
      ? [{ id: waitingId ?? id, ...(s.externalWaitingDetail ? { summary: s.externalWaitingDetail } : {}) }]
      : [];
    publish({
      conversationId: id,
      status: waiting ? 'waiting' : 'running',
      startedAt,
      external: true,
      title,
      pendingApprovals,
      ...(waiting && s.externalWaitingDetail ? { waitingDetail: s.externalWaitingDetail } : {}),
      ...(prev && (prev.size !== size || prev.mtimeMs !== mtimeMs) && { historyChanged: true }),
      ...(collabMuted && { suppressNotification: true }),
    });
  }
  if (opts.polling !== false && !opts.signal?.aborted) {
    let watching = false, full = true;
    // Alternate full discovery and a direct stat of only the known running files.
    const timer = setInterval(async () => {
      if (watching) return;
      full = !full;
      if (!full && !externalRuns.size) return;
      watching = true;
      try {
        if (full) {
          // Use strict discovery when tracking active external runs so a transient WSL outage
          // never looks like "0 sessions" and triggers false completion notifications.
          const sessions = await discover(undefined, externalRuns.size > 0);
          if (opts.signal?.aborted) return;
          const missing = new Set(externalRuns.keys());
          for (const s of sessions) {
            missing.delete(s.id);
            if (s.externalRunning || externalRuns.has(s.id)) observe(s);
          }
          for (const id of missing) finishExternal(id);
        } else {
          await Promise.all([...externalRuns.keys()].map(async id => {
            const [s] = await discover(id).catch(() => []);
            if (s && !opts.signal?.aborted && externalRuns.has(id)) observe(s);
          }));
        }
      } catch { /* Keep the previous state if WSL is temporarily unavailable. */ }
      finally { watching = false; }
    }, Math.max(1, Math.floor((opts.pollMs ?? 5000) / 2)));
    timer.unref();
    opts.signal?.addEventListener('abort', () => clearInterval(timer), { once: true });
  }

  const session = async (req: Request) => {
    const id = idOf(req.params.id);
    return (await discover(id))[0] ?? fail(404, 'not_found', '找不到该 Claude 会话。');
  };
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST') opts.checkWriteOrigin?.(req.get('origin'));
    next();
  });
  router.get('/status', async (_req, res) => {
    const quotaRead = readClaudeQuota(opts.quotaFile ? { file: opts.quotaFile } : {}).catch(() => null);
    const previous = projects;
    const scan = discover().catch(() => undefined);
    if (!previous.length) await readBefore(scan, 1200, undefined);
    const [quota, commands] = await Promise.all([quotaRead, claudeCommands(process.env.DESKDUO_CLAUDE_WSL_DISTRO, user)]);
    res.json({ provider, projects: previous.length ? previous : projects, quota, commands,
      models: modelCatalog().claude, efforts, permissionModes, status: 'ready', capabilities: { list: true, history: true, send: true, interrupt: true, approve: true } });
  });
  router.get('/conversations', async (req, res) => {
    const n = limit(req, 30), token = req.query.cursor;
    let all = await discover();
    if (token !== undefined) {
      if (typeof token !== 'string' || !/^[\w-]{1,240}$/.test(token)) invalidCursor();
      const [date, id] = Buffer.from(token, 'base64url').toString().split('|');
      if (!date || !id || !uuid.test(id) || !Number.isFinite(Date.parse(date))) invalidCursor();
      all = all.filter(s => s.updatedAt < date || s.updatedAt === date && s.id > id);
    }
    const data = all.slice(0, n).map(s => ({ id: s.id, project: s.project, title: s.title,
      updatedAt: s.updatedAt, ...state(s) }));
    const last = data.at(-1);
    res.json({ provider, data, nextCursor: all.length > n && last ? Buffer.from(last.updatedAt + '|' + last.id).toString('base64url') : null });
  });
  router.get('/conversations/:id/messages', async (req, res) => {
    const s = await session(req), before = req.query.before, n = limit(req, 40);
    if (before !== undefined && typeof before !== 'string') invalidCursor();
    const page = await readClaudeHistory(s.file, { limit: n, latest: s.latest, ...(before !== undefined ? { before } : {}) });
    res.json({ provider, conversationId: s.id, ...page, ...state(s) });
  });
  router.post('/conversations/:id/send', async (req, res) => {
    const s = await session(req);
    const body = record(req.body);
    const { status, runId, startedAt, permissionMode, permissionLocked } = await runner.admitSend(s, body.text, body);
    invalidateClaudeDiscoveryCache();
    res.status(202).json({ provider, conversationId: s.id, status, runId, startedAt, permissionMode, permissionLocked });
  });
  router.post('/conversations/:id/stop', async (req, res) => {
    const conversationId = idOf(req.params.id);
    await runner.stop(conversationId, record(req.body).expectedRunId);
    res.status(202).json({ provider, conversationId });
  });
  router.post('/conversations/:id/respond', (req, res) => {
    const conversationId = idOf(req.params.id);
    const body = record(req.body);
    const next = runner.respond(conversationId, body.requestId, body.result);
    res.json({ provider, conversationId, ...next });
  });
  router.post('/conversations', async (req, res) => {
    const body = record(req.body);
    const source = (await discover()).find(s => (body.wslPath === s.project.wslPath || body.projectPath === s.project.path)
      && (!body.projectId || body.projectId === s.project.id));
    if (!source) return fail(404, 'project_missing', '请选择已发现的工作目录。');
    const id = body.requestId ? idOf(body.requestId) : randomUUID();
    const result = await runner.start(source, body.text, id, body);
    invalidateClaudeDiscoveryCache();
    res.json({ provider, ...result, ...runner.state(result.conversationId) });
  });
  router.use((e: unknown, _req: Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(e);
    const err = e instanceof ClaudeError ? e : e instanceof Error && e.name === 'UntrustedOriginError'
      ? new ClaudeError(403, 'untrusted_origin', '请求来源不受信任。')
      : new ClaudeError(503, 'provider_unavailable', '暂时无法读取或保存 Claude 数据。');
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
  });
  opts.onButlerHook?.({
    async listProjects() {
      await discover();
      return projects;
    },
    async send({ conversationId, text, model, effort }) {
      const target = (await discover(conversationId))[0] ?? fail(404, 'not_found', '找不到该 Claude 会话。');
      const res = await runner.admitSend(target, text, { ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      invalidateClaudeDiscoveryCache();
      return { conversationId: target.id, runId: res.runId };
    },
    async create({ wslPath, projectId, text, model, effort }) {
      const all = await discover();
      const source = all.find(s => s.project.wslPath === wslPath && (!projectId || s.project.id === projectId));
      if (!source) fail(404, 'project_missing', '未发现匹配的 Claude 工作目录。');
      const res = await runner.start(source, text, randomUUID(), { ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      invalidateClaudeDiscoveryCache();
      return { conversationId: res.conversationId, is_error: res.is_error };
    },
  });

  return router;
}
