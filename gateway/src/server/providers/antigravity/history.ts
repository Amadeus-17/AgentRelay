import { fitHistory, toolDetail } from '../history-budget.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const SCAN_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 512 * 1024;
const RECORD_BYTES = SCAN_BYTES;
const PAGE_BYTES = 1024 * 1024;
const ANCHOR_BYTES = 64;
const LF = 10;

export type AntigravityMessage = {
  id: string;
  kind: 'user' | 'assistant' | 'thinking' | 'activity' | 'systemNote';
  text: string;
  createdAt: string | null;
  label?: string;
  detailText?: string;
};

export type AntigravityConfirmedMessage = { conversationId: string; stepIndex: number; text: string };
export type AntigravitySentMessage = {
  text: string;
  mode: 'idle' | 'steer';
  createdAt: string;
  expiresAt: string;
  opId: string;
};
export type AntigravityHistoryPage = {
  items: AntigravityMessage[];
  nextCursor: string | null;
  firstUserText?: string;
  // Internal correlation for gateway receipts, never include in the HTTP history response.
  matchedOpIds?: string[];
};
type HistoryOptions = {
  limit?: number;
  before?: string;
  confirmed?: readonly AntigravityConfirmedMessage[];
  sent?: readonly AntigravitySentMessage[];
};
type HistoryCursor = { end: number; below: number | null; discardTail: boolean; anchor: string; full?: boolean };
type CandidateWindow = { id: string; text: string; since: number; until: number };
type SentIndex = ReadonlyMap<string, CandidateWindow[]>;

const messages = {
  invalid_cursor: '历史分页已变化，请重新打开这条对话。',
  invalid_conversation: '会话 ID 无效。',
  history_unavailable: '暂时无法读取 Antigravity 原生消息。',
};

export class AntigravityHistoryError extends Error {
  constructor(readonly code: keyof typeof messages) { super(messages[code]); }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function natural(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseCursor(value: string, id: string): HistoryCursor {
  try {
    if (value.length > 384 || !/^ag1\.[\w-]+$/.test(value)) throw new Error();
    const parsed: unknown = JSON.parse(Buffer.from(value.slice(4), 'base64url').toString('utf8'));
    if (!object(parsed) || parsed.id !== id || !natural(parsed.end) || parsed.end === 0
      || (parsed.below !== null && !natural(parsed.below))
      || (parsed.full !== undefined && typeof parsed.full !== 'boolean')
      || typeof parsed.discardTail !== 'boolean' || typeof parsed.anchor !== 'string'
      || !/^[\da-f]{32}$/.test(parsed.anchor)) throw new Error();
    return { end: parsed.end, below: parsed.below, discardTail: parsed.discardTail, anchor: parsed.anchor, full: parsed.full === true };
  } catch {
    throw new AntigravityHistoryError('invalid_cursor');
  }
}

const transcriptFiles = ['transcript.jsonl', 'transcript_full.jsonl', 'powertools-telemetry.jsonl'] as const;

export async function openTranscript(
  root: string, id: string, target: boolean | typeof transcriptFiles[number] = false,
): Promise<FileHandle | undefined> {
  if (!UUID.test(id)) throw new AntigravityHistoryError('invalid_conversation');
  const filename = typeof target === 'boolean' ? transcriptFiles[target ? 2 : 0] : target;
  if (!transcriptFiles.includes(filename)) throw new AntigravityHistoryError('history_unavailable');
  const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  let file: string;
  try {
    const base = await realpath(root);
    let current = base;
    for (const name of [id, '.system_generated', 'logs']) {
      current = path.join(current, name);
      const directory = await lstat(current);
      if (!directory.isDirectory() || directory.isSymbolicLink() || path.relative(current, await realpath(current))) {
        throw new AntigravityHistoryError('history_unavailable');
      }
    }
    file = path.join(current, filename);
    const entry = await lstat(file, { bigint: true });
    if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1n || path.relative(file, await realpath(file))) {
      throw new AntigravityHistoryError('history_unavailable');
    }
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== entry.dev || opened.ino !== entry.ino
        || path.relative(file, await realpath(file))) throw new AntigravityHistoryError('history_unavailable');
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  } catch (error) {
    if (missing(error)) return;
    throw new AntigravityHistoryError('history_unavailable');
  }
}

async function readBytes(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  const data = Buffer.alloc(end - start);
  const { bytesRead } = await handle.read(data, 0, data.length, start);
  if (bytesRead !== data.length) throw new AntigravityHistoryError('history_unavailable');
  return data;
}

async function cursorAnchor(handle: FileHandle, end: number) {
  const sample = await readBytes(handle, Math.max(0, end - ANCHOR_BYTES), end);
  return createHash('sha256').update(sample).digest('hex').slice(0, 32);
}

function utcTime(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : NaN;
}

function indexSent(sent: readonly AntigravitySentMessage[]): SentIndex {
  const index = new Map<string, CandidateWindow[]>();
  for (const message of sent) {
    const createdAt = utcTime(message.createdAt);
    const until = utcTime(message.expiresAt);
    if (!UUID.test(message.opId) || typeof message.text !== 'string' || !message.text.trim()
      || !Number.isFinite(createdAt) || !Number.isFinite(until) || until < createdAt) continue;
    const key = message.mode + '\0' + message.text;
    const entries = index.get(key) ?? [];
    entries.push({ id: message.opId, text: message.text, since: Math.floor(createdAt / 1000) * 1000, until });
    index.set(key, entries);
  }
  return index;
}

function confirmedSentText(mode: AntigravitySentMessage['mode'], content: unknown, time: number, sent: SentIndex, nativeUser = false) {
  if (!sent.size || !Number.isFinite(time) || typeof content !== 'string') return;
  let text: string;
  let observed = time;
  if (mode === 'idle' && !nativeUser) {
    const header = '<SYSTEM_MESSAGE>\n[Message] timestamp=';
    const footer = '\n</SYSTEM_MESSAGE>';
    const start = content.lastIndexOf(header);
    if (start < 0 || (start > 0 && content[start - 1] !== '\n') || !content.endsWith(footer)) return;
    const body = content.slice(start + header.length, -footer.length);
    const match = /^([^\s]+) sender=system priority=MESSAGE_PRIORITY_HIGH content=([\s\S]*)$/.exec(body);
    if (!match?.[1] || match[2] === undefined) return;
    observed = utcTime(match[1]);
    text = match[2];
  } else {
    if (!nativeUser && (!content.startsWith('<USER_REQUEST>\n') ||
        !content.includes('\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n'))) return;
    const range = requestRange(content);
    if (!range || range.end < 0) return;
    text = content.slice(range.start, range.end).replace(/^\r?\n|\r?\n$/g, '');
  }
  const candidates = sent.get(mode + '\0' + text)?.filter(range =>
    time >= range.since && time <= range.until && observed >= range.since && observed <= range.until);
  // The native transcript carries no operation ID. Overlapping matches cannot
  // prove which request produced the row, so keep that row hidden.
  if (candidates?.length === 1) return candidates[0];
}

function requestRange(content: string) {
  const request = /(?:^|\r?\n)[ \t]*<USER_REQUEST>/.exec(content);
  if (request) {
    const start = request.index + request[0].length;
    return { start, end: content.indexOf('</USER_REQUEST>', start) };
  }
}

function userText(content: string, title = false): string | undefined {
  const request = requestRange(content);
  if (request) {
    const { start, end } = request;
    if (end < 0 && !title) return;
    content = content.slice(start, end < 0 ? undefined : end).replace(/^\r?\n|\r?\n$/g, '');
  }
  const text = content.replace(
    /<([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?:[ \t][^>\/\r\n]*)?(?:\/>|>[\s\S]*?(?:<\/\1>|$))|<\/[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+>/g,
    '',
  );
  if (!text.trim()) return;
  return text === content ? text : text.trimEnd();
}

export function visibleAntigravityUserText(content: string): string | undefined {
  return userText(content);
}

export function conversationTitleText(content: string): string {
  return userText(content, true)?.trim().replace(/\s+/g, ' ').slice(0, 160) ?? '';
}

function settingsNote(content: string): string | undefined {
  const body = /(?:^|\r?\n)[ \t]*<USER_SETTINGS_CHANGE>\s*([\s\S]*?)\s*<\/USER_SETTINGS_CHANGE>/.exec(content)?.[1];
  if (!body) return;
  const model = /^(?:The user changed setting `Model Selection`|Model changed) from [^\r\n]{1,120}? to ((?:Claude|Gemini|Gemma|GPT|OpenAI|o[1-9])(?:[ -][A-Za-z0-9][A-Za-z0-9 ._+/\-]{0,72}?)?(?: \([A-Za-z0-9 +./\-]{1,24}\))?)(?=\.\s|\.?$)/i.exec(body)?.[1];
  if (model) return '模型切换为 ' + model;
  return /`Model Selection`|^Model changed/i.test(body) ? '模型已切换' : '已更新会话设置';
}

function projectRecord(line: Buffer, confirmed: ReadonlyMap<number, string>, sent: SentIndex) {
  if (!line.length || line.length > RECORD_BYTES) return;
  let row: unknown;
  try {
    row = JSON.parse(line.toString('utf8').replace(/^\uFEFF/, ''));
  } catch { return; }
  if (!object(row) || !natural(row.step_index) || row.status !== 'DONE') return;
  const step = row.step_index;
  const time = utcTime(row.created_at);
  const id = 'step:' + step;
  const createdAt = Number.isFinite(time) ? new Date(time).toISOString() : null;
  let text: unknown;
  let operationId: string | undefined;
  let kind: AntigravityMessage['kind'];
  if (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL') {
    const messages: AntigravityMessage[] = [];
    if (typeof row.thinking === 'string' && row.thinking.trim()) {
      messages.push({ id: id + ':thinking', kind: 'thinking', text: row.thinking.trim(), createdAt });
    }
    if (Array.isArray(row.tool_calls)) {
      row.tool_calls.forEach((rawTool, index) => {
        if (!object(rawTool)) return;
        const label = typeof rawTool.name === 'string' && rawTool.name.trim() ? rawTool.name.trim() : 'tool';
        const args = rawTool.args;
        let summary = label;
        let detailText: string | undefined;
        if (args !== undefined) {
          if (object(args) && typeof args.toolSummary === 'string' && args.toolSummary.trim()) {
            summary = args.toolSummary.trim().replace(/^"(.*)"$/, '$1');
          } else {
            try { summary = JSON.stringify(args).slice(0, 160); } catch { summary = label; }
          }
          try { detailText = toolDetail(args); } catch { /* ignore */ }
        }
        messages.push({
          id: id + ':tool:' + index,
          kind: 'activity',
          label,
          text: summary.slice(0, 160),
          ...(detailText ? { detailText } : {}),
          createdAt,
        });
      });
    }
    if (typeof row.content === 'string' && row.content.trim()) {
      messages.push({ id, kind: 'assistant', text: row.content, createdAt });
    }
    return messages.length ? { step, messages, operationId } : undefined;
  } else if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && typeof row.content === 'string') {
    const request = requestRange(row.content);
    const note = !request ? settingsNote(row.content) : request.end >= 0
      ? settingsNote(row.content.slice(request.end + '</USER_REQUEST>'.length)) : undefined;
    const user = visibleAntigravityUserText(row.content);
    if (user && request) operationId = confirmedSentText('idle', row.content, time, sent, true)?.id;
    const messages: AntigravityMessage[] = [];
    if (user) messages.push({ id, kind: 'user', text: user, createdAt });
    if (note) messages.push({ id: id + ':settings', kind: 'systemNote', text: note, createdAt });
    return messages.length ? { step, messages, operationId } : undefined;
  } else if ((row.type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM')
    || (row.type === 'USER_INPUT' && row.source === 'SYSTEM_SDK')) {
    kind = 'user';
    text = confirmed.get(step);
    if (text === undefined) {
      // SDK steering envelopes include additional private metadata. Only a
      // bare SDK request can also represent a native idle user message.
      const bare = row.type === 'USER_INPUT' && typeof row.content === 'string' &&
        row.content.startsWith('<USER_REQUEST>') && row.content.trimEnd().endsWith('</USER_REQUEST>');
      const own = confirmedSentText(row.type === 'SYSTEM_MESSAGE' || bare ? 'idle' : 'steer', row.content, time, sent, bare);
      text = own?.text;
      operationId = own?.id;
    }
  } else return;
  if (typeof text !== 'string' || !text.trim()) return;
  const message: AntigravityMessage = { id, kind, text, createdAt };
  return { step, messages: [message], operationId };
}

/** The caller must first establish that the project Hooks observed the UUID. */
export async function readAntigravityHistory(
  transcriptRoot: string, conversationId: string, options: HistoryOptions = {},
): Promise<AntigravityHistoryPage> {
  if (!UUID.test(conversationId)) throw new AntigravityHistoryError('invalid_conversation');
  const cursor = options.before !== undefined ? parseCursor(options.before, conversationId) : undefined;
  const limit = natural(options.limit) ? Math.min(Math.max(options.limit, 1), 100) : 40;
  const fullHandle = !cursor || cursor.full
    ? await openTranscript(transcriptRoot, conversationId, 'transcript_full.jsonl') : undefined;
  const handle = fullHandle ?? (cursor?.full ? undefined : await openTranscript(transcriptRoot, conversationId));
  if (!handle) {
    if (cursor) throw new AntigravityHistoryError('invalid_cursor');
    return { items: [], nextCursor: null };
  }
  try {
    const size = (await handle.stat()).size;
    const end = cursor?.end ?? size;
    if (!natural(size) || end > size || (cursor && cursor.anchor !== await cursorAnchor(handle, end))) {
      throw new AntigravityHistoryError('invalid_cursor');
    }
    const confirmed = new Map((options.confirmed ?? [])
      .filter(row => row.conversationId === conversationId && natural(row.stepIndex) && typeof row.text === 'string')
      .map(row => [row.stepIndex, row.text]));
    const sent = indexSent(options.sent ?? []);
    const start = Math.max(0, end - SCAN_BYTES);
    const page: { messages: AntigravityMessage[]; operationId?: string | undefined }[] = [];
    let below = cursor?.below ?? null;
    let bytes = 0;
    let messageCount = 0;
    const projectedOperations = new Set<string>();
    const finish = async (boundary: number, discardTail = false): Promise<AntigravityHistoryPage> => {
      let nextCursor: string | null = null;
      if (boundary > 0) {
        const anchor = await cursorAnchor(handle, boundary);
        nextCursor = 'ag1.' + Buffer.from(JSON.stringify({
          id: conversationId, end: boundary, below, discardTail, anchor, ...(fullHandle ? { full: true } : {}),
        })).toString('base64url');
      }
      page.reverse();
      const items = page.flatMap(row => row.messages);
      const matchedOpIds = page.flatMap(row => row.operationId ? [row.operationId] : []);
      const firstUser = nextCursor === null && items.find(item => item.kind === 'user');
      const firstUserText = firstUser && conversationTitleText(firstUser.text);
      return { items, nextCursor, ...(firstUserText ? { firstUserText } : {}),
        ...(matchedOpIds.length ? { matchedOpIds } : {}) };
    };

    // Keep offsets in bytes. A separator belongs to the earlier record's cursor.
    let boundary = end;
    let discardTail = cursor?.discardTail ?? false;
    const carry: Buffer[] = [];
    let chunkEnd = end;
    while (chunkEnd > start) {
      const chunkStart = Math.max(start, chunkEnd - CHUNK_BYTES);
      const data = await readBytes(handle, chunkStart, chunkEnd);
      chunkEnd = chunkStart;
      let lineEnd = data.length;
      while (lineEnd > 0) {
        const separator = data.lastIndexOf(LF, lineEnd - 1);
        const fragment = data.subarray(separator + 1, lineEnd);
        if (separator < 0 && chunkStart > 0) {
          if (!discardTail) carry.push(fragment);
          break;
        }
        const lineStart = chunkStart + separator + 1;
        if (!discardTail) {
          // Decode only complete lines, joining even a multi-chunk record just once.
          const line = carry.length ? Buffer.concat([fragment, ...carry.reverse()]) : fragment;
          carry.length = 0;
          const row = projectRecord(line, confirmed, sent);
          // Native step indexes grow monotonically. The newest copy wins across pages.
          if (row && (below === null || row.step < below)
            && (row.operationId === undefined || !projectedOperations.has(row.operationId))) {
            const rowBytes = fitHistory(row.messages, PAGE_BYTES);
            // Keep a request and its setting note on the same side of the cursor.
            if ((messageCount && messageCount + row.messages.length > limit) || bytes + rowBytes > PAGE_BYTES) {
              return await finish(boundary);
            }
            page.push(row);
            if (row.operationId !== undefined) projectedOperations.add(row.operationId);
            bytes += rowBytes;
            messageCount += row.messages.length;
            below = row.step;
            if (messageCount >= limit || bytes >= PAGE_BYTES) return await finish(lineStart);
          }
        }
        discardTail = false;
        boundary = lineStart;
        lineEnd = separator;
      }
    }
    // Retry a partial record from its end, unless it already filled the entire window.
    if (start > 0) return await (boundary < end ? finish(boundary) : finish(start, true));
    return await finish(start);
  } catch (error) {
    if (error instanceof AntigravityHistoryError) throw error;
    throw new AntigravityHistoryError('history_unavailable');
  } finally {
    await handle.close();
  }
}
