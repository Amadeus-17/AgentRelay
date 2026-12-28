import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { maxPrompt, uuid } from './state.js';

export interface AntigravityQueuedItem {
  id: string;
  text: string;
  createdAt: string;
  status: 'queued' | 'dispatching' | 'failed';
  opId?: string;
  error?: string;
}

export class QueueError extends Error {}

function validate(text: unknown): string {
  if (typeof text !== 'string' || !text.trim() || text.length > maxPrompt || text.includes('\0') || text.trimStart().startsWith('-'))
    throw new QueueError('消息为空、过长、含非法字符或以短横线开头。');
  return text;
}

export class QueueStore {
  private file: string;
  private rows = new Map<string, AntigravityQueuedItem[]>();
  constructor(directory: string, private clock = Date.now) {
    this.file = path.join(directory, 'mobile-queue.json');
    let raw: string;
    try { raw = readFileSync(this.file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    this.rows = new Map(Object.entries(JSON.parse(raw)));
    for (const [id, items] of this.rows) {
      const head = items[0];
      if (head?.status !== 'dispatching') continue;
      let delivered = false;
      let requestExists = false;
      if (head.opId && uuid.test(head.opId)) {
        requestExists = existsSync(path.join(directory, 'requests', head.opId + '.json'));
        try {
          const receipt = JSON.parse(readFileSync(path.join(directory, 'receipts', head.opId + '.json'), 'utf8'));
          delivered = receipt.opId === head.opId && ['accepted', 'applied'].includes(receipt.status);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      if (delivered) this.complete(id, head.id);
      // If the request file was already exposed to the Sidecar, keep dispatching with the SAME opId
      // so dispatch() polls its existing receipt/expiry instead of duplicating with a brand-new opId.
      else if (!requestExists) this.requeue(id, head.id);
    }
  }

  list(id: string) { return (this.rows.get(id) ?? []).map(item => ({ ...item })); }
  ids() { return [...this.rows.keys()]; }

  // Commit a complete snapshot before exposing the change to concurrent handlers.
  private commit(id: string, items: AntigravityQueuedItem[]) {
    const next = new Map(this.rows);
    if (items.length) next.set(id, items);
    else next.delete(id);
    const temp = this.file + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(Object.fromEntries(next)), { flag: 'wx', mode: 0o600 });
      renameSync(temp, this.file);
      this.rows = next;
    } catch (error) {
      try { unlinkSync(temp); } catch { /* no temporary file */ }
      throw error;
    }
  }

  enqueue(id: string, text: unknown, clientId?: unknown) {
    const items = this.list(id);
    const validText = validate(text);
    const key = typeof clientId === 'string' && uuid.test(clientId) ? clientId.toLowerCase() : undefined;
    if (key) {
      const existing = items.find(row => row.id === key);
      if (existing) return { ...existing };
    }
    if (items.length >= 20) throw new QueueError('待发队列最多 20 条。');
    const item = { id: key ?? randomUUID(), text: validText, createdAt: new Date(this.clock()).toISOString(), status: 'queued' as const };
    this.commit(id, [...items, item]);
    return { ...item };
  }

  private change(id: string, key: string, active: boolean, mutate?: (item: AntigravityQueuedItem) => void) {
    const items = this.list(id);
    const item = items.find(row => row.id === key);
    if (!item || (item.status === 'dispatching') !== active) throw new QueueError('队列已变化，请刷新。');
    if (mutate) mutate(item);
    else items.splice(items.indexOf(item), 1);
    this.commit(id, items);
    return { ...item };
  }

  update(id: string, key: string, text: unknown) {
    return this.change(id, key, false, item => {
      item.text = validate(text);
      item.status = 'queued';
      delete item.error;
      delete item.opId;
    });
  }
  remove(id: string, key: string) { this.change(id, key, false); }
  reorder(id: string, ids: unknown) {
    const items = this.list(id);
    const fixed = items[0]?.status === 'dispatching' ? items.splice(0, 1) : [];
    const byId = new Map(items.map(item => [item.id, item]));
    if (!Array.isArray(ids) || ids.length !== items.length || new Set(ids).size !== ids.length || ids.some(key => !byId.has(key)))
      throw new QueueError('队列顺序无效，请刷新。');
    this.commit(id, [...fixed, ...ids.map(key => byId.get(key)!)]);
  }
  markDispatching(id: string, key: string, opId: string) {
    this.change(id, key, false, item => {
      if (this.rows.get(id)?.[0]?.id !== key || item.status !== 'queued') throw new QueueError('队首已变化。');
      item.status = 'dispatching';
      item.opId = opId;
    });
  }
  requeue(id: string, key: string) {
    this.change(id, key, true, item => { item.status = 'queued'; delete item.opId; });
  }
  markFailed(id: string, key: string, error: string) {
    this.change(id, key, true, item => { item.status = 'failed'; item.error = error; });
  }
  complete(id: string, key: string) { this.change(id, key, true); }
}
