import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const SCAN_BYTES = 1024 * 1024;
const RECORD_BYTES = 512 * 1024;
const PAGE_BYTES = 1024 * 1024;
const ANCHOR_BYTES = 64;
const LF = 10;

export type AntigravityMessage = {
  id: string;
  kind: 'user' | 'assistant' | 'systemNote';
  text: string;
  images?: string[];
  createdAt: string | null;
};

export type AntigravityConfirmedMessage = { conversationId: string; stepIndex: number; text: string };
export type AntigravitySentMessage = {
  text: string;
  hasMedia?: boolean;
  mode: 'idle' | 'steer' | 'user_input';
  step?: number;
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
type HistoryCursor = { end: number; below: number | null; discardTail: boolean; anchor: string };
type CandidateWindow = { id: string; text: string; hasMedia?: boolean; since: number; until: number; step?: number };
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
      || typeof parsed.discardTail !== 'boolean' || typeof parsed.anchor !== 'string'
      || !/^[\da-f]{32}$/.test(parsed.anchor)) throw new Error();
    return { end: parsed.end, below: parsed.below, discardTail: parsed.discardTail, anchor: parsed.anchor };
  } catch {
    throw new AntigravityHistoryError('invalid_cursor');
  }
}

export async function openTranscript(root: string, id: string): Promise<FileHandle | undefined> {
  if (!UUID.test(id)) throw new AntigravityHistoryError('invalid_conversation');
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
    file = path.join(current, 'transcript.jsonl');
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
    const mediaOnly = message.mode === 'user_input' && message.text === '' && message.hasMedia === true;
    if (!UUID.test(message.opId) || typeof message.text !== 'string' || (!message.text.trim() && !mediaOnly)
      || !Number.isFinite(createdAt) || !Number.isFinite(until) || until < createdAt) continue;
    const key = message.mode + '\0' + message.text;
    const entries = index.get(key) ?? [];
    entries.push({
      id: message.opId, text: message.text,
      ...(message.hasMedia ? { hasMedia: true } : {}),
      since: Math.floor(createdAt / 1000) * 1000, until,
      ...(message.step === undefined ? {} : { step: message.step }),
    });
    index.set(key, entries);
  }
  return index;
}

function confirmedSentText(
  mode: AntigravitySentMessage['mode'],
  content: unknown,
  time: number,
  sent: SentIndex,
  step?: number,
  hasRowMedia = false,
) {
  if (!sent.size || !Number.isFinite(time) || typeof content !== 'string') return;
  let text: string;
  let observed = time;
  if (mode === 'idle') {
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
    const header = '<USER_REQUEST>\n';
    const delimiter = '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n';
    const end = content.indexOf(delimiter, header.length);
    if (content.startsWith(header) && end >= 0) {
      text = content.slice(header.length, end);
    } else if (mode === 'user_input' && hasRowMedia && !visibleAntigravityUserText(content)) {
      text = '';
    } else {
      return;
    }
  }
  const candidates = sent.get(mode + '\0' + text)?.filter(range =>
    (mode !== 'user_input' || (range.step !== undefined && step !== undefined && step >= range.step
      && (range.text !== '' || (range.hasMedia === true && hasRowMedia))
      && (!range.hasMedia || hasRowMedia))) &&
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

const IMAGE_MEDIA_EXT = /\.(?:png|jpg|jpeg|webp|gif|bmp|avif)$/i;

function cleanLocalImageUri(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || /[\x00-\x1f\x7f]/.test(raw)) return;
  let value = raw.trim();
  if (/^file:\/\/\//i.test(value)) {
    let decodedRaw: string;
    try { decodedRaw = decodeURIComponent(value); } catch { return; }
    if (decodedRaw.includes('..') || /[\x00-\x1f\x7f]/.test(decodedRaw)) return;
    let parsed: URL;
    try { parsed = new URL(value); } catch { return; }
    if (parsed.protocol !== 'file:' || parsed.host || parsed.search || parsed.hash) return;
    try { value = decodeURIComponent(parsed.pathname); } catch { return; }
    if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1);
  } else if (!/^[A-Za-z]:[/\\]/.test(value)) {
    return;
  }
  value = value.replace(/\\/g, '/');
  if (/[\x00-\x1f\x7f]/.test(value) || value.includes('..') || !IMAGE_MEDIA_EXT.test(value)) return;
  if (!/^(?:[A-Za-z]:\/|\/(?!\/))/.test(value)) return;
  return value;
}

function extractMediaImages(media: unknown): string[] {
  if (!Array.isArray(media) || !media.length) return [];
  const images: string[] = [];
  for (const entry of media.slice(0, 20)) {
    if (!object(entry)) continue;
    const mime = typeof entry.mime_type === 'string' ? entry.mime_type
      : typeof entry.mimeType === 'string' ? entry.mimeType : '';
    if (!mime.toLowerCase().startsWith('image/')) continue;
    const uri = cleanLocalImageUri(entry.uri);
    if (uri) images.push(uri);
  }
  return images;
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
    kind = 'assistant';
    text = row.content;
  } else if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT'
    && (typeof row.content === 'string' || row.content === undefined || row.content === null)) {
    const content = typeof row.content === 'string' ? row.content : '';
    const request = requestRange(content);
    const note = !request ? settingsNote(content) : request.end >= 0
      ? settingsNote(content.slice(request.end + '</USER_REQUEST>'.length)) : undefined;
    const user = visibleAntigravityUserText(content);
    const images = extractMediaImages(row.media);
    const messages: AntigravityMessage[] = [];
    operationId = confirmedSentText('user_input', content, time, sent, step, images.length > 0)?.id;
    if (user) messages.push({ id, kind: 'user', text: user, ...(images.length ? { images } : {}), createdAt });
    else if (images.length) messages.push({ id, kind: 'user', text: '', images, createdAt });
    if (note) messages.push({ id: id + ':settings', kind: 'systemNote', text: note, createdAt });
    return messages.length ? { step, messages, operationId, alwaysVisible: true } : undefined;
  } else if ((row.type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM')
    || (row.type === 'USER_INPUT' && row.source === 'SYSTEM_SDK')) {
    kind = 'user';
    text = confirmed.get(step);
    if (text === undefined) {
      const own = confirmedSentText(row.type === 'SYSTEM_MESSAGE' ? 'idle' : 'steer', row.content, time, sent);
      text = own?.text;
      operationId = own?.id;
      if (own === undefined && row.type === 'USER_INPUT'
        && (typeof row.content === 'string' || row.content === undefined || row.content === null)) {
        const content = typeof row.content === 'string' ? row.content : '';
        const images = extractMediaImages(row.media);
        const userTurn = confirmedSentText('user_input', content, time, sent, step, images.length > 0);
        if (userTurn) {
          const visibleText = userTurn.text.trim() ? userTurn.text : '';
          if (visibleText || images.length) {
            const message: AntigravityMessage = {
              id, kind: 'user', text: visibleText, ...(images.length ? { images } : {}), createdAt,
            };
            return { step, messages: [message], operationId: userTurn.id };
          }
        }
      }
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
  const handle = await openTranscript(transcriptRoot, conversationId);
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
    const data = await readBytes(handle, start, end);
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
          id: conversationId, end: boundary, below, discardTail, anchor,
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

    let lineEnd = data.length;
    if (cursor?.discardTail) {
      lineEnd = data.lastIndexOf(LF);
      if (lineEnd < 0) return await finish(start, true);
    } else if (data.at(-1) === LF) lineEnd--;
    // Read a bounded suffix. Native step indexes grow monotonically, so the newest
    // record for an index wins even if a duplicate is repeated in an older page.
    while (lineEnd > 0) {
      const separator = data.lastIndexOf(LF, lineEnd - 1);
      if (separator < 0 && start > 0) {
        // A record crossing this window is read on the next page, unless it is
        // longer than the whole window. In that case skip its remaining bytes.
        const boundary = start + (lineEnd < data.length ? lineEnd + 1 : lineEnd);
        return await (boundary < end ? finish(boundary) : finish(start, true));
      }
      const row = projectRecord(data.subarray(separator + 1, lineEnd), confirmed, sent);
      if (row && (below === null || row.step < below)) {
        const duplicateOp = row.operationId !== undefined && projectedOperations.has(row.operationId);
        if (duplicateOp && !row.alwaysVisible) {
          lineEnd = separator;
          continue;
        }
        const operationId = duplicateOp ? undefined : row.operationId;
        const rowBytes = Buffer.byteLength(JSON.stringify(row.messages));
        if (rowBytes > PAGE_BYTES) {
          lineEnd = separator;
          continue;
        }
        // Keep a request and its setting note on the same side of the cursor.
        if ((messageCount && messageCount + row.messages.length > limit) || bytes + rowBytes > PAGE_BYTES) {
          return await finish(start + lineEnd + (lineEnd < data.length ? 1 : 0));
        }
        page.push({ messages: row.messages, operationId });
        if (operationId !== undefined) projectedOperations.add(operationId);
        bytes += rowBytes;
        messageCount += row.messages.length;
        below = row.step;
      }
      lineEnd = separator;
    }
    return await finish(start);
  } catch (error) {
    if (error instanceof AntigravityHistoryError) throw error;
    throw new AntigravityHistoryError('history_unavailable');
  } finally {
    await handle.close();
  }
}
