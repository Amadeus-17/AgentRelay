import { Worker } from 'node:worker_threads';
import { Router } from 'express';
import { addUsage, emptyUsage, hourMs, usageHours, type UsageBucket, type UsageHour, type UsageSummary } from '../shared/local-usage.js';

type Message = { status: UsageSummary['status']; updatedAt: number | null; buckets: UsageBucket[] };

export function summarizeUsage(message: Message, now = Date.now()): UsageSummary {
  const totals = emptyUsage();
  const tools = { codex: emptyUsage(), antigravity: emptyUsage() };
  const hours = new Map<number, UsageHour>();
  const end = (Math.floor(now / hourMs) + 1) * hourMs;
  const start = end - usageHours * hourMs;
  for (const bucket of message.buckets) {
    addUsage(totals, bucket);
    addUsage(tools[bucket.tool], bucket);
    if (bucket.hour < start || bucket.hour >= end) continue;
    const current = hours.get(bucket.hour);
    if (current) addUsage(current, bucket);
    else hours.set(bucket.hour, { hour: bucket.hour, ...addUsage(emptyUsage(), bucket) });
  }
  return { status: message.status, updatedAt: message.updatedAt, totals, tools, hours: [...hours.values()].sort((a, b) => a.hour - b.hour) };
}

export function localUsageRouter(directory: string, codexHome: string, home?: string, signal?: AbortSignal) {
  const router = Router();
  let snapshot: Message = { status: 'indexing', updatedAt: null, buckets: [] };
  let summary = summarizeUsage(snapshot);
  let worker: Worker | undefined;
  let restartAt = 0;
  const start = () => {
    if (signal?.aborted || worker || Date.now() < restartAt) return;
    try {
      const next = new Worker(new URL('./local-usage-worker.js', import.meta.url), { workerData: { directory, codexHome, home } });
      worker = next;
      next.on('message', (message: Message) => {
        snapshot = message;
        summary = summarizeUsage(message);
      });
      const failed = () => {
        if (worker !== next) return;
        worker = undefined;
        restartAt = Date.now() + 30_000;
        summary = { ...summary, status: 'unavailable' };
      };
      next.on('error', failed);
      next.on('exit', failed);
      next.unref();
    } catch { summary = { ...summary, status: 'unavailable' }; restartAt = Date.now() + 30_000; }
  };
  start();
  signal?.addEventListener('abort', () => {
    const current = worker; worker = undefined;
    if (current) void current.terminate().catch(() => {});
  }, { once: true });

  router.get('/', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    start();
    if (req.query.refresh === '1') worker?.postMessage('scan');
    if (req.query.from === undefined && req.query.hours === undefined) { res.json(summary); return; }
    const from = typeof req.query.from === 'string' && /^\d{1,16}$/.test(req.query.from) ? Number(req.query.from) : NaN;
    const hours = typeof req.query.hours === 'string' && /^\d{1,2}$/.test(req.query.hours) ? Number(req.query.hours) : NaN;
    if (!Number.isSafeInteger(from) || from % hourMs !== 0 || hours < 1 || hours > 26 || !Number.isInteger(hours)) {
      res.status(400).json({ error: 'INVALID_USAGE_RANGE' });
      return;
    }
    const to = from + hours * hourMs;
    res.json({ buckets: snapshot.buckets.filter(bucket => bucket.hour >= from && bucket.hour < to) });
  });
  return router;
}
