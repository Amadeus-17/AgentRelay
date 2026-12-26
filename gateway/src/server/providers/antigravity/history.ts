import { HistoryCache, historyLimit, jsonBytes, MiB, PageBudget, type HistoryPage } from '../../history-page.js';
import { completeEnd, parseLine, transcriptAnchor, transcriptBlock } from '../../transcript-reader.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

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
export type AntigravityHistoryPage = HistoryPage<AntigravityMessage> & {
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

function projectRecord(row: Record<string, unknown>, confirmed: ReadonlyMap<number, string>, sent: SentIndex) {
  if (!natural(row.step_index) || row.status !== 'DONE') return;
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

const pages = new HistoryCache<string, AntigravityHistoryPage>(8 * MiB, 96);

/** The caller must first establish that the project Hooks observed the UUID. */
export async function readAntigravityHistory(
  transcriptRoot: string, conversationId: string, options: HistoryOptions = {},
): Promise<AntigravityHistoryPage> {
  if (!UUID.test(conversationId)) throw new AntigravityHistoryError('invalid_conversation');
  const cursor = options.before !== undefined ? parseCursor(options.before, conversationId) : undefined;
  const limit = historyLimit(options.limit);
  const handle = await openTranscript(transcriptRoot, conversationId);
  if (!handle) {
    if (cursor) throw new AntigravityHistoryError('invalid_cursor');
    return { items: [], nextCursor: null };
  }
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    const end = cursor?.end ?? size;
    if (!natural(size) || end > size || (cursor && cursor.anchor !== await transcriptAnchor(handle, end, 64))) {
      throw new AntigravityHistoryError('invalid_cursor');
    }
    // Receipts can change which forwarded inputs may be shown without changing the file.
    const key = createHash('sha256').update(JSON.stringify([transcriptRoot, conversationId, limit,
      options.before, options.confirmed, options.sent, ...[stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].map(String)]))
      .digest('hex');
    const cached = pages.get(key);
    if (cached) return structuredClone(cached);
    const confirmed = new Map((options.confirmed ?? [])
      .filter(row => row.conversationId === conversationId && natural(row.stepIndex) && typeof row.text === 'string')
      .map(row => [row.stepIndex, row.text]));
    const sent = indexSent(options.sent ?? []);
    const budget = new PageBudget(limit);
    const page: { messages: AntigravityMessage[]; operationId?: string | undefined }[] = [];
    let below = cursor?.below ?? null;
    const projectedOperations = new Set<string>();
    const finish = async (boundary: number, discardTail = false): Promise<AntigravityHistoryPage> => {
      let nextCursor: string | null = null;
      if (boundary > 0) {
        const anchor = await transcriptAnchor(handle, boundary, 64);
        nextCursor = 'ag1.' + Buffer.from(JSON.stringify({
          id: conversationId, end: boundary, below, discardTail, anchor,
        })).toString('base64url');
      }
      page.reverse();
      const items = page.flatMap(row => row.messages);
      const matchedOpIds = page.flatMap(row => row.operationId ? [row.operationId] : []);
      const firstUser = nextCursor === null && items.find(item => item.kind === 'user');
      const firstUserText = firstUser && conversationTitleText(firstUser.text);
      const result = { items, nextCursor, ...(firstUserText ? { firstUserText } : {}),
        ...(matchedOpIds.length ? { matchedOpIds } : {}) };
      pages.set(key, result, jsonBytes(result));
      return structuredClone(result);
    };

    // Resume old ag1 cursors that pointed inside a discarded row.
    let position = cursor?.discardTail ? await completeEnd(handle, end) : end;
    while (position > 0) {
      const block = await transcriptBlock(handle, position);
      for (const line of block.rows) {
        const raw = parseLine(line);
        const row = raw && projectRecord(raw, confirmed, sent);
        if (!row || (below !== null && row.step >= below)) continue;
        const duplicate = row.operationId !== undefined && projectedOperations.has(row.operationId);
        if (duplicate && !row.alwaysVisible) continue;
        const operationId = duplicate ? undefined : row.operationId;
        // Large native rows often contain metadata. Test only the visible payload.
        // If a single message cannot fit, retain its step and a readable preview.
        if (jsonBytes(row.messages) > MiB - 2) {
          for (const message of row.messages) {
            message.text = message.text.slice(0, 128 * 1024) + '\n…（单条内容过长，可在电脑查看全文）';
          }
        }
        if (!budget.add(row.messages)) return await finish(line.end);
        page.push({ messages: row.messages, ...(operationId ? { operationId } : {}) });
        if (operationId) projectedOperations.add(operationId);
        below = row.step;
      }
      position = block.start;
      if (position && page.length && end - position >= MiB) return await finish(position);
    }
    return await finish(0);
  } catch (error) {
    if (error instanceof AntigravityHistoryError) throw error;
    throw new AntigravityHistoryError('history_unavailable');
  } finally {
    await handle.close();
  }
}
