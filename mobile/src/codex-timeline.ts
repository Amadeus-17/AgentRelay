import { mergeStreamText, OrderedTextStream } from './stream-text';
import type { FileChange } from '../../gateway/src/client/types';
import type { ServerMessage } from '../../gateway/src/shared/protocol';
import type { TurnTiming } from '../../gateway/src/shared/turn-timing';
import { asyncQuestions } from '../../gateway/src/shared/async-user-input';
import { desktopHistoryImage, isInlineHistoryImage, type HistoryImageSource } from './history-media';

const activityLabels = {
  reasoning: '思考摘要', commandExecution: '执行命令', fileChange: '修改文件',
  plan: '计划', webSearch: '网页搜索', mcpToolCall: '工具调用', dynamicToolCall: '工具调用',
  imageView: '查看图片', imageGeneration: '生成图片', contextCompaction: '整理上下文',
  collabAgentToolCall: '协作代理', subAgentActivity: '协作代理',
};

export interface CodexActivity {
  type: keyof typeof activityLabels;
  status?: string;
  command?: string;
  commandActions?: unknown[];
  cwd?: string;
  output?: string;
  exitCode?: number;
  changes?: FileChange[];
  tool?: string;
  server?: string;
  query?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  detailsDeferred?: boolean;
}

export interface CodexMessage {
  progressOnly?: boolean;
  clientUserMessageId?: string;
  liveBody?: boolean;
  images?: HistoryImageSource[];
  key: string;
  itemId: string;
  label: string;
  kind: 'user' | 'assistant' | 'activity';
  text: string;
  turnId: string;
  startedAtMs?: number;
  completedAtMs?: number;
  completed?: boolean;
  durationMs?: number;
  activity?: CodexActivity;
}

type RecordValue = Record<string, unknown>;
export const record = (value: unknown): RecordValue | undefined => value !== null && typeof value === 'object'
  && !Array.isArray(value) ? value as RecordValue : undefined;
const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const messageKey = (turnId: string, itemId: string) => `${turnId}/${itemId}`;
const array = (value: unknown) => Array.isArray(value) ? value as unknown[] : [];

interface ItemEntry {
  liveBody?: boolean;
  itemId: string;
  turnId: string;
  data: RecordValue;
  rank: number;
  version?: number;
  order?: number;
  anchored?: boolean;
  startedAtMs?: number;
  completedAtMs?: number;
  streams?: Map<string, OrderedTextStream>;
  message?: CodexMessage;
}

const ITEM_STARTED = 0;
const HISTORY_ACTIVE = 1;
const TURN_COMPLETED = 2;
const HISTORY_COMPLETED = 3;
const ITEM_COMPLETED = 4;

const streamTypes: Record<string, { type: string; field: string; index?: string }> = {
  'item/agentMessage/delta': { type: 'agentMessage', field: 'text' },
  'item/commandExecution/outputDelta': { type: 'commandExecution', field: 'aggregatedOutput' },
  'item/plan/delta': { type: 'plan', field: 'text' },
  'item/reasoning/summaryTextDelta': { type: 'reasoning', field: 'summary', index: 'summaryIndex' },
  'item/fileChange/outputDelta': { type: 'fileChange', field: 'aggregatedOutput' },
};

function streamText(entry: ItemEntry, field: string, value: unknown, index?: number): string {
  const base = string(value) ?? '';
  const chunks = entry.streams?.get(index === undefined ? field : `${field}/${index}`);
  if (!chunks?.size || (entry.rank >= TURN_COMPLETED && base)) return base;
  const delta = chunks.text();
  // History can already contain some or all of these streamed bytes.
  if (entry.rank === HISTORY_ACTIVE) return mergeStreamText(base, delta);
  return base + delta;
}

function streamLines(entry: ItemEntry, field: string): string {
  const lines = array(entry.data[field]);
  const indices = new Set(lines.map((_, index) => index));
  for (const key of entry.streams?.keys() ?? []) {
    if (key.startsWith(`${field}/`)) indices.add(Number(key.slice(field.length + 1)));
  }
  return [...indices].sort((a, b) => a - b).map(index => streamText(entry, field, lines[index], index))
    .filter(Boolean).join('\n');
}

function closeStreams(entry: ItemEntry) {
  if (!entry.streams) return;
  for (const key of entry.streams.keys()) {
    const [field, index] = key.split('/');
    if (index === undefined) entry.data[field] = streamText(entry, field, entry.data[field]);
    else {
      const lines = [...array(entry.data[field])];
      lines[Number(index)] = streamText(entry, field, lines[Number(index)], Number(index));
      entry.data[field] = lines;
    }
  }
  entry.streams = undefined;
  entry.message = undefined;
}

function projectItem(key: string, entry: ItemEntry): CodexMessage | undefined {
  const { itemId, turnId, data, startedAtMs, completedAtMs } = entry;
  const nativeDuration = number(data.durationMs);
  const durationMs = (nativeDuration !== undefined && nativeDuration >= 0 ? nativeDuration : undefined)
    ?? (startedAtMs !== undefined && completedAtMs !== undefined
    ? Math.max(0, completedAtMs - startedAtMs) : undefined);
  const completed = entry.rank >= TURN_COMPLETED || completedAtMs !== undefined;
  const identity = { key, itemId, turnId, startedAtMs, completedAtMs, completed, durationMs };
  if (data.type === 'userMessage') {
    const images: HistoryImageSource[] = [];
    const text = array(data.content).flatMap(content => {
      const part = record(content);
      if (part?.type === 'text') return typeof part.text === 'string' ? [part.text] : [];
      if (part?.type === 'image' && typeof part.url === 'string' && isInlineHistoryImage(part.url)) {
        images.push({ url: part.url });
        return [];
      }
      if (part?.type === 'localImage' && typeof part.path === 'string') {
        const image = desktopHistoryImage(part.path);
        if (image) {
          images.push(image);
          return [];
        }
      }
      if (part?.type === 'image' || part?.type === 'localImage') return [string(part.name) || '[图片]'];
      if (part?.type === 'skill' || part?.type === 'mention') return [string(part.name) || string(part.path) || ''];
      return [];
    }).filter(Boolean).join('\n');
    return text || images.length ? { ...identity, kind: 'user', label: '你', text,
      ...(typeof data.clientUserMessageId === 'string' ? { clientUserMessageId: data.clientUserMessageId } : {}),
      ...(images.length ? { images } : {}) } : undefined;
  }
  if (data.type === 'agentMessage') {
    const text = streamText(entry, 'text', data.text);
    return text || asyncQuestions(data.questions).length ? { ...identity, kind: 'assistant', label: 'Codex', text, liveBody: entry.liveBody,
      ...(data.phase === 'commentary' || data.phase === 'partial_answer' ? { progressOnly: true } : {}) } : undefined;
  }
  if (typeof data.type !== 'string' || !Object.hasOwn(activityLabels, data.type)) return;
  const type = data.type as CodexActivity['type'];
  const changes = Array.isArray(data.changes)
    ? data.changes.filter((change): change is FileChange => typeof record(change)?.path === 'string') : undefined;
  const activity: CodexActivity = {
    type, status: string(data.status), command: string(data.command), cwd: string(data.cwd),
    commandActions: type === 'commandExecution' && Array.isArray(data.commandActions) ? data.commandActions : undefined,
    output: streamText(entry, 'aggregatedOutput', data.aggregatedOutput) || undefined,
    exitCode: number(data.exitCode), changes, query: string(data.query), tool: string(data.tool),
    server: string(data.server), arguments: data.arguments, result: data.result ?? data.contentItems,
    error: data.error, detailsDeferred: data.detailsDeferred === true,
  };
  let text = '';
  switch (type) {
    case 'reasoning': text = streamLines(entry, 'summary'); break;
    case 'plan': text = streamText(entry, 'text', data.text); break;
    case 'commandExecution': text = [activity.command, activity.output].filter(Boolean).join('\n\n'); break;
    case 'fileChange': text = changes?.map(change => change.path).join('\n') || activity.output || ''; break;
    case 'webSearch': text = activity.query || ''; break;
    case 'imageView': text = string(data.path) || ''; break;
    default: text = [activity.server, activity.tool].filter(Boolean).join(' / ');
  }
  return { ...identity, kind: 'activity', label: activityLabels[type], activity, text };
}

function mergeOrder(current: string[], incoming: string[], prepend: boolean): string[] {
  const batch = [...new Set(incoming)];
  const batchKeys = new Set(batch);
  if (!current.some(key => batchKeys.has(key))) return prepend ? [...batch, ...current] : [...current, ...batch];
  const first = current.findIndex(key => batchKeys.has(key));
  const leading = current.slice(0, first);
  const insertions = new Map<string, string[]>();
  let between: string[] = [];
  for (const key of current.slice(first)) {
    if (batchKeys.has(key)) {
      insertions.set(key, between);
      between = [];
    } else between.push(key);
  }
  const firstShared = prepend ? batch.findIndex(key => insertions.has(key)) : 0;
  const ordered = batch.flatMap((key, index) => [...(index === firstShared ? leading : []), ...(insertions.get(key) ?? []), key]);
  return [...ordered, ...between];
}

function timing(value: unknown, fallback: TurnTiming['status']): TurnTiming | undefined {
  const turn = record(value);
  const id = string(turn?.id);
  if (!turn || !id) return;
  const status = turn.status === 'completed' || turn.status === 'failed' || turn.status === 'interrupted'
    || turn.status === 'inProgress' ? turn.status : fallback;
  return { id, status, startedAt: number(turn.startedAt) ?? null, completedAt: number(turn.completedAt) ?? null,
    durationMs: number(turn.durationMs) ?? null };
}

export class CodexTimeline {
  activeTurnId: string | null = null;
  turnRevision = 0;
  turnTimings: Record<string, TurnTiming> = Object.create(null);
  private entries = new Map<string, ItemEntry>();
  private order: string[] = [];
  private sequence = new Set<number>();
  private lastTurnStart?: number;
  private turnOrder = new Map<string, number>();
  private localSequence = Number.MIN_SAFE_INTEGER;
  private finished = new Set<string>();

  constructor(private readonly threadId: string) {}

  resetSequence() {
    this.sequence.clear();
    this.turnOrder.clear();
    this.lastTurnStart = undefined;
    for (const entry of this.entries.values()) {
      entry.order = undefined;
      entry.version = undefined;
      closeStreams(entry);
    }
  }

  messages(): CodexMessage[] {
    return this.order.flatMap(key => {
      const entry = this.entries.get(key)!;
      const message = entry.message ??= projectItem(key, entry);
      return message ? [message] : [];
    });
  }

  setActiveTurn(turnId: string | null) {
    if (turnId && this.finished.has(turnId)) return;
    if (this.activeTurnId !== turnId) this.turnRevision++;
    this.activeTurnId = turnId;
  }

  private addTiming(next: TurnTiming) {
    const previous = this.turnTimings[next.id];
    const status = previous && previous.status !== 'inProgress' && next.status === 'inProgress' ? previous.status : next.status;
    this.turnTimings = { ...this.turnTimings, [next.id]: {
      ...next, status, startedAt: next.startedAt ?? previous?.startedAt ?? null,
      completedAt: next.completedAt ?? previous?.completedAt ?? null, durationMs: next.durationMs ?? previous?.durationMs ?? null,
    } };
    if (status !== 'inProgress') this.finished.add(next.id);
  }

  private put(turnId: string, raw: unknown, rank: number, wrapper?: RecordValue, order?: number, live = false): string | undefined {
    const data = record(raw);
    const itemId = string(data?.id);
    if (!data || !itemId || typeof data.type !== 'string') return;
    const key = messageKey(turnId, itemId);
    const previous = this.entries.get(key);
    if (previous && data.type !== previous.data.type) return;
    const entry = previous ?? { itemId, turnId, data: {}, rank, order };
    const hasDetails = entry.data.detailsDeferred === false;
    const previousBody = entry.data.text;
    // Older starts and compacted pages may fill missing fields, while final payloads own existing data.
    const meaningful = Object.fromEntries(Object.entries(data).filter(([field, value]) => value != null && value !== ''
      && !(Array.isArray(value) && value.length === 0)
      && !(data.type === 'reasoning' && field === 'content')
      && !(hasDetails && data.detailsDeferred === true && field === 'command' && entry.data.command != null)));
    if (rank > entry.rank || (rank === entry.rank && (order === undefined || entry.version === undefined || order >= entry.version))) {
      entry.data = { ...entry.data, ...meaningful };
      entry.rank = rank;
      entry.version = order;
    } else entry.data = { ...meaningful, ...entry.data };
    if (data.type === 'agentMessage' && entry.data.text !== previousBody) entry.liveBody = live;
    if (hasDetails || data.detailsDeferred === false
      || (rank >= TURN_COMPLETED && data.detailsDeferred !== true && rank !== HISTORY_COMPLETED)) {
      entry.data.detailsDeferred = false;
    }
    entry.startedAtMs ??= number(wrapper?.startedAtMs) ?? number(data.startedAtMs);
    entry.completedAtMs ??= number(wrapper?.completedAtMs) ?? number(data.completedAtMs);
    if (this.finished.has(turnId) && entry.data.status === 'inProgress') delete entry.data.status;
    if (entry.rank >= TURN_COMPLETED) closeStreams(entry);
    entry.message = undefined;
    this.entries.set(key, entry);
    return key;
  }

  private placeLive(key: string, order?: number) {
    const entry = this.entries.get(key)!;
    const first = this.turnOrder.get(entry.turnId);
    if (order !== undefined && (first === undefined || order < first)) this.turnOrder.set(entry.turnId, order);
    const index = this.order.indexOf(key);
    if (index >= 0) {
      if (entry.anchored || order === undefined || (entry.order !== undefined && entry.order <= order)) return;
      this.order.splice(index, 1);
    }
    if (order !== undefined) entry.order = order;
    let location = -1;
    for (let index = this.order.length - 1; index >= 0; index--) {
      const other = this.entries.get(this.order[index]!)!;
      if (other.turnId !== entry.turnId) continue;
      location = index + 1;
      if (entry.order === undefined || other.order === undefined || other.order <= entry.order) break;
      location = index;
    }
    const earlierTurn = location < 0 && order !== undefined ? this.order.findIndex(otherKey => {
      const other = this.entries.get(otherKey)!;
      return !other.anchored && (this.turnOrder.get(other.turnId) ?? order) > order;
    }) : -1;
    this.order.splice(location >= 0 ? location : earlierTurn >= 0 ? earlierTurn : this.order.length, 0, key);
  }

  private placeBatch(keys: string[], prepend = false) {
    for (const key of keys) this.entries.get(key)!.anchored = true;
    this.order = mergeOrder(this.order, keys, prepend);
  }

  history(items: unknown, turns: unknown, activeTurnId: string | null, prepend: boolean, beforeKey?: string) {
    if (!Array.isArray(items)) throw new Error('电脑返回的历史数据格式无法识别。');
    for (const raw of array(turns)) {
      const turn = timing(raw, 'inProgress');
      if (turn) this.addTiming(turn);
    }
    const keys = items.flatMap(value => {
      const entry = record(value);
      const turnId = string(entry?.turnId);
      if (!entry || !turnId) return [];
      const final = entry.completedAtMs != null || record(entry.item)?.completedAtMs != null
        || (turnId !== activeTurnId && turnId !== this.activeTurnId);
      const key = this.put(turnId, entry.item, final ? HISTORY_COMPLETED : HISTORY_ACTIVE, entry);
      return key ? [key] : [];
    });
    if (beforeKey && this.entries.has(beforeKey)) this.placeBatch([...keys, beforeKey]);
    else this.placeBatch(keys, prepend);
    return keys;
  }

  needsDetails(message: CodexMessage) {
    const entry = this.entries.get(message.key);
    return Boolean(entry?.data.detailsDeferred === true && entry.turnId === message.turnId && entry.itemId === message.itemId);
  }

  detail(message: CodexMessage, data: unknown) {
    if (!this.needsDetails(message)) return;
    const entry = array(data).map(record).find(value => value?.turnId === message.turnId
      && record(value.item)?.id === message.itemId && record(value.item)?.type === message.activity?.type);
    if (!entry) throw new Error('电脑未返回这条活动的详情。');
    const current = this.entries.get(message.key)!;
    this.put(message.turnId, { ...record(entry.item), detailsDeferred: false }, current.rank, entry);
  }

  event(frame: Extract<ServerMessage, { type: 'event' }>, live = true): boolean {
    const params = record(frame.params);
    if (!params || params.threadId !== this.threadId) return false;
    const sequence = number(frame.sequence);
    if (sequence !== undefined) {
      if (this.sequence.has(sequence)) return false;
      this.sequence.add(sequence);
    }
    if (frame.method === 'turn/started' || frame.method === 'turn/completed') {
      const ended = frame.method === 'turn/completed';
      const turn = timing(params.turn, ended ? 'completed' : 'inProgress');
      if (!turn) return false;
      if (ended && turn.status === 'inProgress') turn.status = 'completed';
      if (!ended && sequence !== undefined && sequence < (this.turnOrder.get(turn.id) ?? Infinity)) this.turnOrder.set(turn.id, sequence);
      this.addTiming(turn);
      if (ended) {
        this.finished.add(turn.id);
        if (this.activeTurnId === turn.id) this.setActiveTurn(null);
        else this.turnRevision++;
      } else if (!this.finished.has(turn.id) && (sequence === undefined || this.lastTurnStart === undefined || sequence >= this.lastTurnStart)) {
        this.setActiveTurn(turn.id);
        this.lastTurnStart = sequence;
        this.turnRevision++;
      }
      const keys = array(record(params.turn)?.items).flatMap(item => {
        const key = this.put(turn.id, item, ended ? TURN_COMPLETED : ITEM_STARTED, undefined, sequence, live);
        return key ? [key] : [];
      });
      if (keys.length) {
        for (const key of keys) this.placeLive(key, sequence);
        this.placeBatch(keys);
      }
      if (ended) {
        for (const entry of this.entries.values()) {
          if (entry.turnId !== turn.id || entry.rank >= TURN_COMPLETED) continue;
          closeStreams(entry);
          entry.rank = TURN_COMPLETED;
          if (entry.data.status === 'inProgress') delete entry.data.status;
          entry.message = undefined;
        }
      }
      return true;
    }
    const turnId = string(params.turnId);
    if (!turnId) return false;
    if (frame.method === 'item/started' || frame.method === 'item/completed') {
      const key = this.put(turnId, params.item, frame.method === 'item/started' ? ITEM_STARTED : ITEM_COMPLETED, params, sequence, live);
      if (!key) return false;
      this.placeLive(key, sequence);
      return true;
    }
    const stream = Object.hasOwn(streamTypes, frame.method) ? streamTypes[frame.method] : undefined;
    const itemId = string(params.itemId);
    const delta = string(params.delta);
    if (!stream || !itemId || !delta || this.finished.has(turnId)) return false;
    const key = messageKey(turnId, itemId);
    const entry = this.entries.get(key);
    if (entry && (entry.rank >= TURN_COMPLETED || entry.data.type !== stream.type)) return false;
    this.put(turnId, { id: itemId, type: stream.type }, ITEM_STARTED, params, sequence);
    const current = this.entries.get(key)!;
    if (stream.type === 'agentMessage') current.liveBody = live;
    const index = stream.index ? number(params[stream.index]) ?? 0 : undefined;
    const path = index === undefined ? stream.field : `${stream.field}/${index}`;
    const streams = current.streams ??= new Map();
    const chunks = streams.get(path) ?? new OrderedTextStream();
    chunks.set(sequence ?? this.localSequence++, delta);
    streams.set(path, chunks);
    this.placeLive(key, sequence);
    return true;
  }
}
