import path from 'node:path';
import { readLocal } from './state.js';
import { tokenRate } from '../../../shared/token-rate.js';
import { AntigravityHistoryError, openTranscript } from './history.js';
import type { AntigravityQuota } from './quota.js';

const SCAN_BYTES = 1024 * 1024;
const RECORD_BYTES = 512 * 1024;
const LF = 10;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,159}$/;

export interface AntigravityUsage {
  model: string | null;
  observedAt: string | null;
  lastInvocation: {
    inputTokens: number | null;
    cacheReadTokens: number | null;
    outputTokens: number | null;
  } | null;
  contextUsage: { usedTokens: number; windowTokens: number } | null;
  tokensPerSecond: number | null;
  quota: AntigravityQuota | null;
}

const unavailableUsage: AntigravityUsage = Object.freeze({
  model: null, observedAt: null, lastInvocation: null, contextUsage: null, tokensPerSecond: null, quota: null,
});

interface NativeInvocation {
  stepIndex: number;
  usage: AntigravityUsage;
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseStep(line: Buffer): Record<string, unknown> | undefined {
  if (!line.length || line.length > RECORD_BYTES) return;
  let value: unknown;
  try {
    value = JSON.parse(line.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  return value as Record<string, unknown>;
}

function projectInvocation(row: Record<string, unknown>): NativeInvocation | undefined {
  const stepIndex = tokenCount(row.step_index);
  if (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL' || row.status !== 'DONE' || stepIndex === null) return;

  const time = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
  const lastInvocation = {
    inputTokens: tokenCount(row.input_tokens),
    cacheReadTokens: tokenCount(row.cache_read_tokens),
    outputTokens: tokenCount(row.output_tokens),
  };
  return { stepIndex, usage: {
    ...unavailableUsage,
    contextUsage: Object.values(lastInvocation).some(n => n !== null) ? {
      usedTokens: (lastInvocation.inputTokens ?? 0) + (lastInvocation.cacheReadTokens ?? 0) + (lastInvocation.outputTokens ?? 0),
      windowTokens: typeof row.model === 'string' && /^gemini-/i.test(row.model) ? 1_048_576 : 1_000_000,
    } : null,
    model: typeof row.model === 'string' && MODEL_ID.test(row.model) ? row.model : null,
    observedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
    lastInvocation: Object.values(lastInvocation).some(value => value !== null) ? lastInvocation : null,
  } };
}

interface TimingOptions {
  bridgeDir?: string;
  completionEndedAt?: string | undefined;
}

function eventWindow(lines: string[], created: number, bridgeId?: string) {
  let start = NaN;
  const ends: number[] = [];
  for (const line of lines) {
    if (!line.trim() || (bridgeId && !line.includes(bridgeId))) continue;
    try {
      const row = JSON.parse(line);
      if (bridgeId && row.conversationId !== bridgeId) continue;
      const kind = bridgeId ? row.kind : [row.event, row.hook, row.type, row.hookEventName, row.hook_event_name, row.eventName]
        .find(name => ['PreInvocation', 'PreToolUse', 'Stop', 'PostInvocation'].includes(name));
      const time = bridgeId ? Date.parse(row.at) :
        typeof row.ts === 'number' ? row.ts * (row.ts < 1e11 ? 1000 : 1) : Date.parse(row.ts);
      if (!Number.isFinite(time)) continue;
      if (bridgeId ? kind === 'started' || kind === 'step' : kind === 'PreInvocation') {
        const distance = Math.abs(time - created);
        if (distance <= 2500 && (!Number.isFinite(start) || distance < Math.abs(start - created))) start = time;
      } else if (bridgeId ? kind === 'tool' || kind === 'stopped' : kind !== undefined) {
        ends.push(time);
      }
    } catch { /* Partial journal or telemetry record. */ }
  }
  const end = ends.find(time => time > start);
  if (end !== undefined) return { start, end };
}

async function telemetryWindow(root: string, id: string, created: number) {
  const file = await openTranscript(root, id, true);
  if (!file) return;
  try {
    const { size } = await file.stat();
    const tail = Buffer.alloc(Math.min(size, SCAN_BYTES));
    const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length);
    const lines = tail.toString('utf8', 0, bytesRead).split('\n');
    return eventWindow(lines.slice(size > tail.length ? 1 : 0), created);
  } finally { await file.close(); }
}

async function invocationWindow(root: string, id: string, created: number, next: number, options: TimingOptions) {
  const { bridgeDir, completionEndedAt } = options;
  if (bridgeDir) {
    const journal = await readLocal(path.join(bridgeDir, 'events.jsonl'), bridgeDir, 4 * 1024 * 1024, true).catch(() => '');
    const timing = eventWindow(journal.split('\n'), created, id);
    if (timing) return timing;
  }
  return await telemetryWindow(root, id, created).catch(() => undefined)
    ?? { start: created, end: next > created ? next : Date.parse(completionEndedAt ?? '') };
}

/** Reads a bounded sample of the latest completed native invocation for an authorized conversation. */
export async function readAntigravityInvocation(transcriptRoot: string, conversationId: string, options: TimingOptions = {}): Promise<NativeInvocation | undefined> {
  const handle = await openTranscript(transcriptRoot, conversationId);
  if (!handle) return;
  try {
    const { size } = await handle.stat();
    if (!Number.isSafeInteger(size)) throw new AntigravityHistoryError('history_unavailable');
    if (size === 0) return;
    // Read one extra byte to recognize a line that starts exactly at the ceiling.
    const partial = size > SCAN_BYTES;
    const start = Math.max(0, size - SCAN_BYTES - 1);
    const data = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(data, 0, data.length, start);
    if (bytesRead !== data.length) throw new AntigravityHistoryError('history_unavailable');

    // Discard the first partial line when the sample began inside a native row.
    const firstSeparator = partial ? data.indexOf(LF) : -1;
    if (partial && firstSeparator < 0) return;
    const first = firstSeparator + 1;
    let end = data.length - (data.at(-1) === LF ? 1 : 0);
    let nextStepTime = NaN;
    while (end > first) {
      const previous = data.lastIndexOf(LF, end - 1);
      const line = data.subarray(Math.max(first, previous + 1), end);
      const row = parseStep(line);
      const projection = row && projectInvocation(row);
      if (projection) {
        const { usage } = projection;
        if (usage.lastInvocation?.outputTokens && usage.observedAt) {
          const timing = await invocationWindow(transcriptRoot, conversationId, Date.parse(usage.observedAt), nextStepTime, options);
          usage.tokensPerSecond = tokenRate(usage.lastInvocation.outputTokens, timing.start, timing.end);
        }
        return projection;
      }
      if (line.length) nextStepTime = typeof row?.created_at === 'string' ? Date.parse(row.created_at) : NaN;
      end = previous;
    }
  } catch (error) {
    if (error instanceof AntigravityHistoryError) throw error;
    throw new AntigravityHistoryError('history_unavailable');
  } finally {
    await handle.close();
  }
}

export async function readAntigravityUsage(transcriptRoot: string, conversationId: string, options?: TimingOptions): Promise<AntigravityUsage> {
  return (await readAntigravityInvocation(transcriptRoot, conversationId, options))?.usage ?? unavailableUsage;
}
