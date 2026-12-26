import { chatgptCommands } from '../../agent-commands.js';
import { isMobileUploadPath } from '../../mobile-uploads.js';
import { isCollabMuted } from '../../collab-mute.js';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mergeModels, modelCatalog, chatModel } from '../../model-catalog.js';
import { Bridge, BridgeError, connect, openChat, rowId, snapshot, submit, type Session } from './dom-bridge.js';
import type { ChatGptButlerHook } from '../../butler/indexer.js';

const provider = 'chatgpt';
type Options = {
  dataDir?: string;
  publish(event: { type: 'event'; method: string; provider: 'chatgpt'; params: object }): void;
  onButlerHook?: (hook: ChatGptButlerHook) => void;
  checkWriteOrigin?(origin?: string): void;
  connect?: () => Promise<Session>;
  pollMs?: number;
  clock?: () => number;
  graceMs?: number;
};
type Completion = { revision: string; completedAt: string; status: 'completed' | 'failed' | 'stopped' };
type Run = { id: string; title: string; startedAt: string; last: string; stable: number; before: number };
export function chatgptRouter(opts: Options) {
  const router = express.Router(), bridge = new Bridge(opts.connect ?? (() => connect(opts.dataDir)));
  const clock = opts.clock ?? Date.now;
  type Snapshot = Awaited<ReturnType<typeof snapshot>>;
  type Sample = { view: Snapshot; at: number };
  let cached: Sample | undefined, lastHealthy: Sample | undefined;
  let pending: Promise<Snapshot> | undefined;
  function invalidateSnapshot() {
    cached = undefined;
    pending = undefined;
  }
  function readSnapshot(force = false) {
    if (pending) return pending;
    if (!force && cached && clock() - cached.at < 3000) return Promise.resolve(cached.view);
    const request = bridge.run(snapshot).then(view => {
      if (pending === request) {
        // Only the live run watcher needs message bodies.
        cached = { view: { ...view, items: [] }, at: clock() };
        if (view.mounted) lastHealthy = cached;
      }
      return view;
    }).finally(() => { if (pending === request) pending = undefined; });
    pending = request;
    return request;
  }

  // The sidebar gives an order but may omit dates. Keep observation times stable across refreshes.
  const observed = new Map<string, string>();
  const done = new Map<string, Completion>();
  let run: Run | undefined;
  const state = (id: string, running = false) => run?.id === id ? { status: 'running', startedAt: run.startedAt }
    : running ? { status: 'running' } : { status: 'idle', completion: done.get(id) };
  const emit = (task: Run) => opts.publish({ type: 'event', provider, method: 'provider/chatgpt/conversation/changed',
    params: { provider, conversationId: task.id, title: task.title,
      ...(isCollabMuted({ provider: 'chatgpt', id: task.id, title: task.title }) && { suppressNotification: true }), startedAt: task.startedAt, ...state(task.id), historyChanged: true } });
  function finish(task: Run, status: Completion['status']) {
    if (run !== task) return;
    run = undefined;
    done.set(task.id, { status, revision: randomUUID(), completedAt: new Date().toISOString() });
    if (done.size > 500) done.delete(done.keys().next().value!);
    emit(task);
  }
  function schedule(task: Run) {
    setTimeout(async () => {
      if (task !== run) return;
      if (Date.now() - Date.parse(task.startedAt) >= 1800000) return finish(task, 'failed');
      try {
        const view = await readSnapshot(true);
        if (task !== run) return;
        if (!view.active || rowId(view.active) !== task.id) task.stable = 0;
        else {
          task.title = view.active.title;
          if (view.failed) return finish(task, 'failed');
          const last = view.items.at(-1);
          const signature = JSON.stringify([view.running, view.items.length, last]);
          const changed = signature !== task.last;
          task.last = signature;
          task.stable = !view.running && last?.kind === 'assistant' && view.items.length > task.before
            ? (changed ? 1 : task.stable + 1) : 0;
          if (task.stable >= 2) return finish(task, 'completed');
          if (changed) emit(task);
        }
      } catch { task.stable = 0; }
      if (task === run) schedule(task);
    }, opts.pollMs ?? 4000).unref();
  }
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST') opts.checkWriteOrigin?.(req.get('origin'));
    next();
  });
  router.get('/status', async (_req, res) => {
    let view = await readSnapshot().catch(() => undefined);
    if (!view?.mounted && lastHealthy && clock() - lastHealthy.at <= (opts.graceMs ?? 20_000)) {
      view = lastHealthy.view;
    }
    const ready = !!view?.mounted;
    const currentModel = view?.currentModel || null;
    res.json({ provider, commands: chatgptCommands(), status: ready ? 'ready' : 'unavailable', currentModel,
      models: mergeModels(modelCatalog().chatgpt, [...(view?.models ?? []), currentModel]),
      capabilities: { list: ready, history: ready, send: ready, createConversation: ready, modelSwitch: ready } });
  });
  router.get('/conversations', async (_req, res) => {
    const view = await readSnapshot();
    if (!view.mounted) throw new BridgeError(503, '暂时无法读取 ChatGPT 会话列表。');
    const now = clock();
    const data = view.rows.map((r, index) => {
      const id = rowId(r);
      if (!observed.has(id)) observed.set(id, new Date(now - index * 1000).toISOString());
      if (observed.size > 2000) observed.delete(observed.keys().next().value!);
      return { id, title: r.title, active: r.active, ...state(id, r.active && view.running),
        updatedAt: run?.id === id ? run.startedAt : done.get(id)?.completedAt ?? observed.get(id) };
    });
    res.json({ provider, data, nextCursor: null });
  });
  router.get('/conversations/:id/messages', async (req, res) => {
    const id = req.params.id;
    const view = await bridge.run(async s => {
      const current = await snapshot(s);
      if (!current.settings && current.active && rowId(current.active) === id && (current.items.length || req.query.passive === '1')) return current;
      if (req.query.passive === '1') throw new BridgeError(409, '桌面已切换会话，请手动刷新。');
      invalidateSnapshot();
      const target = await openChat(s, id, true);
      if (!target) throw new BridgeError(409, '会话已变化。');
      return target;
    });
    res.json({ provider, conversationId: id, ...state(id, view.running), model: view.currentModel,
      items: view.items.map((item, i) => ({ ...item, id: id + '-' + i, createdAt: null })), nextCursor: null });
  });
  router.post(['/conversations', '/conversations/:id/send'], async (req, res) => {
    const id = req.params.id;
    if (Array.isArray(id)) throw new BridgeError(400, '会话无效。');
    const text: unknown = req.body?.text;
    const model: unknown = req.body?.model;
    const imagePaths: unknown = req.body?.imagePaths === undefined ? [] : req.body.imagePaths;
    if (!Array.isArray(imagePaths) || imagePaths.length > 4 ||
        !imagePaths.every(file => opts.dataDir && isMobileUploadPath(opts.dataDir, file)))
      throw new BridgeError(400, '图片路径无效。');
    if (typeof text !== 'string' || (!text.trim() && !imagePaths.length) || text.length > 32767 ||
        model !== undefined && (typeof model !== 'string' || !chatModel.test(model)))
      throw new BridgeError(400, '消息或模型无效。');
    const conversationId = await bridge.run(async s => {
      if (run) throw new BridgeError(409, 'ChatGPT 正在运行。');
      invalidateSnapshot();
      await openChat(s, id);
      const current = await snapshot(s);
      if (current.running || (id ? !current.active || rowId(current.active) !== id : current.items.length > 0))
        throw new BridgeError(409, '请确认桌面会话已就绪。');
      await submit(s, text, model, id, imagePaths);
      for (let i = 0; i < 25; i++) {
        const view = await snapshot(s);
        const submitted = view.running || view.items.slice(current.items.length).some(item => item.kind === 'user');
        if (view.active && (!id || rowId(view.active) === id) && submitted) {
          const task = { id: rowId(view.active), title: view.active.title, startedAt: new Date().toISOString(),
            last: '', stable: 0, before: current.items.length };
          run = task;
          emit(task);
          schedule(task);
          return task.id;
        }
        await delay(160);
      }
      throw new BridgeError(502, '已点击发送，请在桌面确认结果，避免重复提交。');
    });
    res.status(202).json({ provider, conversationId, ...state(conversationId) });
  });
  router.post('/conversations/:id/stop', async (req, res) => {
    const id = req.params.id;
    await bridge.run(async s => {
      invalidateSnapshot();
      await openChat(s, id);
      if (!await s.run('stop')) throw new BridgeError(409, '没有可停止的生成。');
      if (run?.id === id) finish(run, 'stopped');
    });
    res.status(202).json({ provider, conversationId: id });
  });
  router.use((e: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = e instanceof BridgeError ? e.status : e instanceof Error && e.name === 'UntrustedOriginError' ? 403 : 503;
    res.status(status).json({ error: { code: 'chatgpt_error', message: e instanceof BridgeError ? e.message : '暂时无法访问 ChatGPT。' } });
  });
  opts.onButlerHook?.({
    async listPassive() {
      const view = await readSnapshot().catch(() => undefined);
      if (!view?.mounted) return { ready: false, rows: [] };
      const now = clock();
      const rows = view.rows.map((r, index) => {
        const id = rowId(r);
        if (!observed.has(id)) observed.set(id, new Date(now - index * 1000).toISOString());
        return {
          id,
          title: r.title,
          active: r.active,
          status: state(id, r.active && view.running).status,
          updatedAt: run?.id === id ? run.startedAt : done.get(id)?.completedAt ?? observed.get(id) ?? new Date(now).toISOString(),
        };
      });
      return { ready: true, rows };
    },
    async send({ conversationId: id, text, model }) {
      const resultId = await bridge.run(async s => {
        if (run) throw new BridgeError(409, 'ChatGPT 正在运行。');
        invalidateSnapshot();
        await openChat(s, id);
        const current = await snapshot(s);
        if (current.running || (id ? !current.active || rowId(current.active) !== id : current.items.length > 0))
          throw new BridgeError(409, '请确认桌面会话已就绪。');
        await submit(s, text, model, id, []);
        for (let i = 0; i < 25; i++) {
          const view = await snapshot(s);
          const submitted = view.running || view.items.slice(current.items.length).some(item => item.kind === 'user');
          if (view.active && (!id || rowId(view.active) === id) && submitted) {
            const task = { id: rowId(view.active), title: view.active.title, startedAt: new Date().toISOString(),
              last: '', stable: 0, before: current.items.length };
            run = task;
            emit(task);
            schedule(task);
            return task.id;
          }
          await delay(160);
        }
        throw new BridgeError(502, '已点击发送，请在桌面确认结果，避免重复提交。');
      });
      return { conversationId: resultId };
    },
  });

  return router;
}
