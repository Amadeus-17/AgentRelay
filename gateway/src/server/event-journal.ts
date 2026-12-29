import { randomUUID } from 'node:crypto';
import type { ServerMessage } from '../shared/protocol.js';

interface Entry {
  sequence: number;
  at: number;
  bytes: number;
  payload: string;
  threadId: string | null;
  requestId?: string;
  approvalId?: string;
  singletonKey?: string;
}

function singletonEventKey(message: ServerMessage): string | undefined {
  if (message.type !== 'event') return;
  if (message.method === 'account/rateLimits/updated') {
    const rl = (message.params as { rateLimits?: { limitId?: unknown } } | null)?.rateLimits;
    const limitId = typeof rl?.limitId === 'string' && rl.limitId ? rl.limitId : 'default';
    return 'rateLimits:' + limitId;
  }
}

export class EventJournal {
  epoch = randomUUID();
  sequence = 0;
  private entries: Entry[] = [];
  private bytes = 0;
  private discardedThrough = 0;

  constructor(private readonly maxBytes = 4 * 1024 * 1024, private readonly maxAge = 30 * 60_000) {}

  append(message: ServerMessage): Entry {
    const singletonKey = singletonEventKey(message);
    if (singletonKey) {
      for (let i = this.entries.length - 1; i >= 0; i--) {
        if (this.entries[i]!.singletonKey === singletonKey) {
          this.bytes -= this.entries[i]!.bytes;
          this.entries.splice(i, 1);
        }
      }
    }
    const payload = JSON.stringify({ ...message, epoch: this.epoch, sequence: ++this.sequence });
    const entry: Entry = { sequence: this.sequence, at: Date.now(), bytes: Buffer.byteLength(payload),
      payload, threadId: watchedThreadId(message), ...(singletonKey ? { singletonKey } : {}) };
    if (message.type === 'server.request') entry.requestId = String(message.requestId);
    if (message.type === 'notification.event' && message.item.kind === 'approval') entry.approvalId = message.item.id;
    this.entries.push(entry);
    this.bytes += entry.bytes;
    this.trim();
    return entry;
  }

  resume(epoch: string | null, after: number, threadIds: Set<string>) {
    this.trim();
    const resumed = epoch === this.epoch && Number.isSafeInteger(after) &&
      after >= this.discardedThrough && after <= this.sequence;
    return { epoch: this.epoch, sequence: this.sequence, resumed,
      entries: resumed ? this.entries.filter(entry => entry.sequence > after &&
        (!entry.threadId || threadIds.has(entry.threadId))) : [] };
  }

  reset(): void {
    this.epoch = randomUUID();
    this.entries = [];
    this.bytes = 0;
    this.sequence = 0;
    this.discardedThrough = 0;
  }

  private trim(): void {
    const cutoff = Date.now() - this.maxAge;
    while (this.entries.length && (this.bytes > this.maxBytes || this.entries[0]!.at < cutoff)) {
      const entry = this.entries.shift()!;
      this.bytes -= entry.bytes;
      this.discardedThrough = entry.sequence;
    }
  }
}

export function watchedThreadId(message: ServerMessage): string | null {
  return message.type === 'event' && /^(item|turn)\//.test(message.method)
    ? (message.params as { threadId?: string })?.threadId ?? null : null;
}
