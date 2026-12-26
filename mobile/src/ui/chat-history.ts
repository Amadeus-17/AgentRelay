import type { ChatMessageModel } from './types';

export type HistoryRow =
  | { key: string; kind: 'older' }
  | { key: string; kind: 'stamp'; at: number }
  | { key: string; kind: 'author' }
  | { key: string; kind: 'activities'; items: ChatMessageModel[] }
  | { key: string; kind: 'thinkingGroup'; items: ChatMessageModel[] }
  | { key: string; kind: 'message'; message: ChatMessageModel };

type Anchor = { rowKey: string; inset: number; viewportTop?: number };

export function moveAnchor(anchor: Anchor, userDelta: number) {
  anchor.inset += userDelta;
  if (anchor.viewportTop !== undefined) anchor.viewportTop -= userDelta;
}

export function nearHistoryStart(offset: number, height: number) {
  return offset < Math.max(800, height * 1.4);
}

export function prependPosition(before: HistoryRow[], rows: HistoryRow[], anchor?: Anchor) {
  if (rows.length <= before.length) return;
  // A leading timestamp or author can disappear when the two pages merge.
  let oldIdx = before.findIndex(row => row.kind !== 'older');
  if (oldIdx < 0) return;
  let newIdx = rows.findIndex(row => row.key === before[oldIdx].key);
  if (newIdx < 0) {
    oldIdx = before.findIndex(row => ['message', 'activities', 'thinkingGroup'].includes(row.kind));
    if (oldIdx < 0) return;
    newIdx = rows.findIndex(row => row.key === before[oldIdx].key);
  }
  if (newIdx <= oldIdx) return;
  if (anchor && rows.some(row => row.key === anchor.rowKey)) return anchor;
  return { rowKey: rows[newIdx].key, inset: 0 };
}

const timeGap = 30 * 60 * 1000;

export function thinkingGroupLabel(items: ChatMessageModel[]): string {
  const count = `思考 ${items.length} 次`;
  let seconds = 0;
  for (const item of items) {
    if (item.streaming || typeof item.seconds !== 'number' || !Number.isFinite(item.seconds) || item.seconds < 0) return count;
    seconds += item.seconds;
  }
  return `${count} · 共 ${seconds.toFixed(1)} 秒`;
}

export function historyRows(messages: ChatMessageModel[], hasOlder: boolean,
  expanded: ReadonlySet<string> = new Set(), previousGroups: ReadonlyMap<string, string> = new Map(),
  previousThinkingGroups: ReadonlyMap<string, string> = new Map()): HistoryRow[] {
  const rows: HistoryRow[] = hasOlder ? [{ key: 'older', kind: 'older' }] : [];
  const groupKeys = new Set<string>();
  let lastAt = 0;
  let needsAuthor = true;
  let activities: ChatMessageModel[] = [];
  const messageRow = (message: ChatMessageModel) => rows.push({ key: `message:${message.key}`, kind: 'message', message });
  function groupKey(items: ChatMessageModel[], previous: ReadonlyMap<string, string>, prefix: string) {
    const existing = items.map(item => previous.get(item.key)).find(key => key && !groupKeys.has(key));
    const key = existing ?? `${prefix}:${items[0].key}`;
    groupKeys.add(key);
    return key;
  }
  function appendThinking(items: ChatMessageModel[]) {
    if (!items.length) return;
    if (items.length === 1) { messageRow(items[0]); return; }
    const key = groupKey(items, previousThinkingGroups, 'thinking');
    rows.push({ key, kind: 'thinkingGroup', items });
    if (expanded.has(key)) items.forEach(messageRow);
  }
  const flushActivities = () => {
    if (activities.length === 0) return;
    const key = groupKey(activities, previousGroups, 'activities');
    rows.push({ key, kind: 'activities', items: activities });
    if (expanded.has(key)) {
      let thinking: ChatMessageModel[] = [];
      for (const message of activities) {
        if (message.kind === 'thinking') thinking.push(message);
        else {
          appendThinking(thinking);
          thinking = [];
          messageRow(message);
        }
      }
      appendThinking(thinking);
    }
    activities = [];
  };
  for (const message of messages) {
    const activity = message.kind === 'activity' || message.kind === 'thinking';
    if (activity && activities.length && activities[0].turnId === message.turnId) {
      activities.push(message);
      if (message.at) lastAt = message.at;
      continue;
    }
    flushActivities();
    if (message.at && (!lastAt || message.at - lastAt > timeGap)) {
      rows.push({ key: `stamp:${message.key}`, kind: 'stamp', at: message.at });
    }
    if (message.at) lastAt = message.at;
    if (message.kind === 'system') { messageRow(message); continue; }
    if (message.kind === 'user') {
      needsAuthor = true;
    } else if (needsAuthor) {
      rows.push({ key: `author:${message.key}`, kind: 'author' });
      needsAuthor = false;
    }
    if (activity) activities.push(message);
    else messageRow(message);
  }
  flushActivities();
  return rows;
}

function activeActivity(message: ChatMessageModel) {
  return message.streaming || /^(?:running|inprogress|started|pending)$/i.test(message.status?.replace(/[-_ ]/g, '') ?? '');
}

export function activityGroupSummary(items: ChatMessageModel[]): { title: string; preview?: string } {
  const newestFirst = [...items].reverse();
  const activeTool = newestFirst.find(message => message.kind === 'activity' && activeActivity(message));
  const running = activeTool ?? newestFirst.find(activeActivity);
  const representative = running ?? newestFirst.find(message => message.kind === 'activity') ?? newestFirst[0];
  const preview = representative?.commandPreview || (representative?.kind === 'activity' ? representative.text.split('\n', 1)[0] : undefined);
  const label = representative?.kind === 'thinking' ? '思考' : representative?.label ?? '处理任务';
  return { title: running ? `正在${label}` : `${items.length} 个步骤 · ${label}`, preview };
}

export interface LiveReply { key: string; from: number; length: number }

export function liveReplyUpdates(previous: ChatMessageModel[], current: ChatMessageModel[]): LiveReply[] {
  const earlier = new Map(previous.map(message => [message.key, message]));
  return current.flatMap(message => {
    if (message.kind !== 'assistant' || !message.liveBody || !message.text) return [];
    const old = earlier.get(message.key);
    const revealFrom = !old ? 0 : message.text.startsWith(old.text) ? old.text.length : message.text.length;
    return revealFrom < message.text.length ? [{ key: message.key, from: revealFrom, length: message.text.length }] : [];
  });
}

export const typingInterval = 180;

export function typedReplyLength(reply: LiveReply, elapsed: number): number {
  return Math.min(reply.length, reply.from + 180 * (1 + Math.floor(Math.max(0, elapsed) / typingInterval)));
}

export function replyPreview(text: string, length: number): string {
  const last = text.charCodeAt(length - 1);
  const continues = length < text.length && last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, length - Number(continues));
}
