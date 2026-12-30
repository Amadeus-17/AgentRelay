import { Worker } from 'node:worker_threads';
import { Router } from 'express';
import {
  addUsage, emptyUsage, hourMs, totalTokens, usageHours,
  type UsageBucket, type UsageConversation, type UsageHour, type UsageSummary
} from '../shared/local-usage.js';

export type ConversationHourRow = UsageConversation & { hour: number };
type Message = {
  status: UsageSummary['status'];
  updatedAt: number | null;
  buckets: UsageBucket[];
  conversations?: UsageConversation[];
  conversationHours?: ConversationHourRow[];
};

const MAX_SUMMARY_CONVERSATIONS = 100;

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
  const conversations = message.conversations
    ? [...message.conversations]
      .filter(row => totalTokens(row) > 0)
      .sort((a, b) => totalTokens(b) - totalTokens(a) || b.updatedAt - a.updatedAt)
      .slice(0, MAX_SUMMARY_CONVERSATIONS)
    : undefined;
  return {
    status: message.status,
    updatedAt: message.updatedAt,
    totals,
    tools,
    hours: [...hours.values()].sort((a, b) => a.hour - b.hour),
    ...(conversations ? { conversations } : {}),
  };
}

export function rangeConversations(rows: readonly ConversationHourRow[] | undefined, from: number, to: number): UsageConversation[] {
  if (!rows?.length) return [];
  const grouped = new Map<string, UsageConversation>();
  for (const row of rows) {
    if (row.hour < from || row.hour >= to) continue;
    const key = `${row.tool}\0${row.conversationId}`;
    const existing = grouped.get(key);
    if (existing) {
      addUsage(existing, row);
      if (row.updatedAt > existing.updatedAt) existing.updatedAt = row.updatedAt;
      if (!existing.title && row.title) existing.title = row.title;
    } else {
      grouped.set(key, {
        conversationId: row.conversationId,
        tool: row.tool,
        ...(row.title ? { title: row.title } : {}),
        project: row.project,
        updatedAt: row.updatedAt,
        ...addUsage(emptyUsage(), row),
      });
    }
  }
  return [...grouped.values()]
    .filter(row => totalTokens(row) > 0)
    .sort((a, b) => totalTokens(b) - totalTokens(a) || b.updatedAt - a.updatedAt);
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
    const current = worker;
    worker = undefined;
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
    res.json({
      buckets: snapshot.buckets.filter(bucket => bucket.hour >= from && bucket.hour < to),
      conversations: rangeConversations(snapshot.conversationHours, from, to),
    });
  });
  return router;
}
