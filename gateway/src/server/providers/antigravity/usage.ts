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
  contextUsage: null;
  quota: AntigravityQuota | null;
}

const unavailableUsage: AntigravityUsage = Object.freeze({
  model: null, observedAt: null, lastInvocation: null, contextUsage: null, quota: null,
});

interface NativeInvocation {
  stepIndex: number;
  usage: AntigravityUsage;
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function projectInvocation(line: Buffer): NativeInvocation | undefined {
  if (!line.length || line.length > RECORD_BYTES) return;
  let value: unknown;
  try {
    value = JSON.parse(line.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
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
    model: typeof row.model === 'string' && MODEL_ID.test(row.model) ? row.model : null,
    observedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
    lastInvocation: Object.values(lastInvocation).some(value => value !== null) ? lastInvocation : null,
  } };
}

/** Reads a bounded sample of the latest completed native invocation for an authorized conversation. */
export async function readAntigravityInvocation(transcriptRoot: string, conversationId: string): Promise<NativeInvocation | undefined> {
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
    while (end > first) {
      const previous = data.lastIndexOf(LF, end - 1);
      const projection = projectInvocation(data.subarray(Math.max(first, previous + 1), end));
      if (projection) return projection;
      end = previous;
    }
  } catch (error) {
    if (error instanceof AntigravityHistoryError) throw error;
    throw new AntigravityHistoryError('history_unavailable');
  } finally {
    await handle.close();
  }
}

export async function readAntigravityUsage(transcriptRoot: string, conversationId: string): Promise<AntigravityUsage> {
  return (await readAntigravityInvocation(transcriptRoot, conversationId))?.usage ?? unavailableUsage;
}
