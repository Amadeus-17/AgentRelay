import { tokenRate } from '../../../shared/token-rate.js';
import { fitHistory, toolDetail } from '../history-budget.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { record, utc } from '../antigravity/state.js';

export const windowSize = 1024 * 1024;
export class ClaudeError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export function invalidCursor(): never {
  throw new ClaudeError(400, 'invalid_cursor', '历史分页已变化，请重新打开会话。');
}

export async function openSession(file: string) {
  const st = await lstat(file);
  if (!st.isFile() || st.nlink > 1 || st.isSymbolicLink() || path.relative(file, await realpath(file))) throw Error('Invalid transcript');
  const h = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await h.stat();
    if (st.ino !== actual.ino || st.dev !== actual.dev || actual.nlink > 1 || !actual.isFile() || path.relative(file, await realpath(file))) throw Error('Transcript changed');
    return h;
  } catch (e) { await h.close(); throw e; }
}

export async function bytes(h: FileHandle, start: number, end: number) {
  const b = Buffer.alloc(end - start);
  if ((await h.read(b, 0, b.length, start)).bytesRead !== b.length) invalidCursor();
  return b;
}
export function parse(line: Buffer) {
  try { return record(JSON.parse(line.toString('utf8').replace(/^\uFEFF/, ''))); } catch { return {}; }
}
export function visible(row: Record<string, unknown>) {
  return (row.type === 'user' || row.type === 'assistant') && ![row.isSidechain, row.isMeta,
    row.isCompactSummary, row.isVisibleInTranscriptOnly].includes(true);
}
const clean = (s: unknown) => typeof s === 'string'
  ? s.replace(/<(system-reminder|task-notification)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '').trim() : '';
export interface Item {
  id: string; kind: 'user' | 'assistant' | 'activity' | 'thinking' | 'systemNote';
  text: string; createdAt: string | null; label?: string; detailText?: string;
}
export function project(row: Record<string, unknown>, offset: number): Item[] {
  if (!visible(row)) return [];
  const id = 'cl:' + (typeof row.uuid === 'string' ? row.uuid : offset);
  const createdAt = utc(row.timestamp) ?? null;
  const c = record(row.message).content;
  const blocks = Array.isArray(c) ? c.map(record) : [];
  if (row.type === 'user' || typeof c === 'string') {
    if (blocks.some(b => b.type === 'tool_result')) return [];
    const text = typeof c === 'string' ? clean(c) : blocks.filter(b => b.type === 'text').map(b => clean(b.text)).join('\n').trim();
    if (!text || row.type === 'user' && /^(?:\[Request interrupted by user|Stop hook feedback|<command-|<local-command|<bash-)/.test(text)) return [];
    return [{ id, kind: row.type === 'user' ? 'user' : 'assistant', text, createdAt }];
  }
  return blocks.flatMap<Item>((b, i) => {
    const base = { id: id + ':' + i, createdAt };
    if (b.type === 'tool_use' && typeof b.name === 'string' && 'input' in b) {
      const detailText = toolDetail(b.input);
      return [{ ...base, kind: 'activity', label: b.name, text: JSON.stringify(b.input).slice(0, 160), detailText }];
    }
    const text = clean(b.type === 'thinking' ? b.thinking : b.type === 'text' ? b.text : '');
    return text ? [{ ...base, kind: b.type === 'thinking' ? 'thinking' : 'assistant', text }] : [];
  });
}

// Read backwards in fixed windows. Track absolute byte positions across UTF-8 boundaries.
async function* lines(h: FileHandle, end: number) {
  let tail = Buffer.alloc(0), oversized = false, last = end;
  while (end > 0) {
    const start = Math.max(0, end - windowSize);
    const chunk = await bytes(h, start, end);
    let right = chunk.length;
    for (;;) {
      const lf = right ? chunk.lastIndexOf(10, right - 1) : -1;
      const part = chunk.subarray(lf + 1, right);
      if (part.length + tail.length > 16 * windowSize) oversized = true;
      if (!oversized && part.length) tail = tail.length ? Buffer.concat([part, tail]) : Buffer.from(part);
      if (lf < 0 && start) break;
      const offset = start + lf + 1;
      if (!oversized && tail.length) yield { row: parse(tail), offset, end: last };
      last = offset; tail = Buffer.alloc(0); oversized = false;
      if (lf < 0) break;
      right = lf;
    }
    end = start;
  }
}
const anchor = async (h: FileHandle, end: number) =>
  createHash('sha256').update(await bytes(h, Math.max(0, end - 64), end)).digest('hex');

export function claudeMetrics(message: Record<string, unknown>, start: unknown, finish: unknown) {
  const usage = record(message.usage);
  const counts = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens']
    .map(key => usage[key]).filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
  const modern = typeof message.model === 'string' && /^claude-.*-5-/.test(message.model);
  return {
    contextUsage: counts.length ? { usedTokens: counts.reduce((a, b) => a + b, 0), windowTokens: modern ? 1_000_000 : 200_000 } : null,
    tokensPerSecond: tokenRate(usage.output_tokens, Date.parse(utc(start) ?? ''), Date.parse(utc(finish) ?? '')),
  };
}

export async function readClaudeHistory(file: string, options: { limit?: number; before?: string; latest?: Partial<ReturnType<typeof claudeMetrics>> & { model: string | null; usage: unknown } } = {}) {
  const h = await openSession(file);
  try {
    const size = (await h.stat()).size, id = path.basename(file);
    let end = size, take = Infinity;
    if (options.before !== undefined) {
      const token = options.before;
      if (token.length > 480 || !/^cl1\.[\w-]+$/.test(token)) invalidCursor();
      const c = parse(Buffer.from(token.slice(4), 'base64url'));
      if (c.id !== id || typeof c.end !== 'number' || !Number.isSafeInteger(c.end) || c.end <= 0 || c.end > size ||
        typeof c.take !== 'number' || !Number.isSafeInteger(c.take) || c.take < 1 || c.anchor !== await anchor(h, c.end)) invalidCursor();
      end = c.end; take = c.take;
    }
    const limit = Math.min(100, Math.max(1, options.limit ?? 40));
    const items: Item[] = [];
    let nextCursor: string | null = null, model: string | null = null, usage: unknown = null;
    let measured: Record<string, unknown> | undefined, finish: unknown, start: unknown;
    for await (const line of lines(h, end)) {
      if (line.row.type === 'assistant' && visible(line.row)) {
        const msg = record(line.row.message);
        if (typeof msg.model === 'string') model ??= msg.model;
        if (!usage && msg.usage) {
          usage = msg.usage;
          measured = msg;
          finish = line.row.timestamp;
        }
      } else if (measured && start === undefined && !line.row.isSidechain &&
          (line.row.type === 'user' || line.row.type === 'tool')) {
        start = line.row.timestamp ?? null;
      }
      if (nextCursor) {
        if (options.latest || model && usage && start !== undefined || options.before) break;
        continue;
      }
      const group = project(line.row, line.offset).slice(0, take);
      take = Infinity;
      const remaining = limit - items.length;
      if (group.length > remaining) {
        const count = group.length - remaining;
        nextCursor = 'cl1.' + Buffer.from(JSON.stringify({ id, end: line.end, take: count,
          anchor: await anchor(h, line.end) })).toString('base64url');
        items.unshift(...group.slice(count));
        if (options.latest || model && usage && start !== undefined || options.before) break;
      } else items.unshift(...group);
    }
    const latest = options.latest ?? { model, usage };
    fitHistory(items, 1500 * 1024);
    const metrics = options.latest ?? claudeMetrics(measured ?? {}, start, finish);
    return { items, nextCursor, contextUsage: metrics.contextUsage ?? null, tokensPerSecond: metrics.tokensPerSecond ?? null, model: latest.model?.slice(0, 256) ?? null,
      usage: Buffer.byteLength(JSON.stringify(latest.usage ?? null)) < 24000 ? latest.usage : null };
  } finally { await h.close(); }
}
