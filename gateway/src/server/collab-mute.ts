import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

type Input = {
  provider: 'codex' | 'antigravity' | 'claude' | 'chatgpt';
  id?: string; title?: string | undefined; source?: unknown; threadSource?: string | null;
  isSide?: boolean; claudePlanMode?: boolean;
};
let cache: { file: string; time: number; size: number; ids: Set<string> } | undefined;
const limit = 2 * 1024 * 1024;
function listed(provider: string, id: string) {
  const root = process.env.LOCALAPPDATA || (process.platform === 'win32' ? path.join(homedir(), 'AppData', 'Local') : undefined);
  if (!root || !id) return false;
  try {
    const file = path.join(root, 'DeskDuo', 'collab-thread-ids.jsonl');
    const info = statSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > limit) { cache = undefined; return false; }
    if (cache?.file !== file || cache.time !== info.mtimeMs || cache.size !== info.size) {
      const ids = new Set<string>();
      const fd = openSync(file, 'r');
      try {
        if (!fstatSync(fd).isFile()) return false;
        const bytes = Buffer.alloc(info.size);
        if (readSync(fd, bytes) !== bytes.length) return false;
        for (const raw of bytes.toString().split('\n')) {
          const line = raw.trim();
          if (/^[\w.:-]+$/.test(line)) ids.add('*:' + line);
          else if (line.startsWith('{')) {
            try {
              const row = JSON.parse(line);
              if (typeof row.id === 'string' && (row.provider === undefined || /^(codex|claude|antigravity|chatgpt)$/.test(row.provider)))
                ids.add((row.provider ?? '*') + ':' + row.id);
            } catch { /* Ignore incomplete records. */ }
          }
        }
      } finally { closeSync(fd); }
      cache = { file, time: info.mtimeMs, size: info.size, ids };
    }
    return cache.ids.has('*:' + id) || cache.ids.has(provider + ':' + id);
  } catch { cache = undefined; return false; }
}

const common = /^Swarm\s+|^\[(?:Claude|Antigravity|Codex)\b|^\[来自\s*(?:Claude|Antigravity|Codex)|\(Verifier\s+[^)]+\)|（(?:Carbon核验|Neon|Claude审计|6 Pro终检)）/i;
export function isCollabMuted({ provider, id, title, source, claudePlanMode }: Input, options?: { forApproval?: boolean }): boolean {
  const name = title?.trim() ?? '';
  if (common.test(name) || (!options?.forApproval && id && listed(provider, id))) return true;
  switch (provider) {
    case 'codex': return source === 'exec' || !!(source && typeof source === 'object' && 'subAgent' in source);
    case 'antigravity': return false;
    case 'claude': return claudePlanMode === true || /-(audit|review|verify|idea-r\d+)$/i.test(name);
    case 'chatgpt': return /^\[来自\s*|^IDEA-R\d+/i.test(name);
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

// Keep only classification, never conversation text. Sparse events often carry just an ID.
export class CodexMute {
  private readonly muted = new Set<string>();
  observe(value: unknown) {
    const t = record(value);
    const id = t.id;
    if (typeof id !== 'string') return;
    const title = [t.name, t.title, t.preview].find(v => typeof v === 'string' && v.trim());
    if (isCollabMuted({ provider: 'codex', title: String(title ?? ''), source: t.source })) {
      this.muted.add(id);
      if (this.muted.size > 4096) this.muted.delete(this.muted.values().next().value!);
    }
  }
  result(value: unknown, list: boolean) {
    const result = record(value);
    this.observe(result.thread);
    if (list && Array.isArray(result.data)) for (const row of result.data) this.observe(row);
  }
  markThread(value: unknown): unknown {
    const thread = record(value);
    const { id } = thread;
    if (typeof id !== 'string') return value;
    this.observe(value);
    return this.muted.has(id) || isCollabMuted({ provider: 'codex', id })
      ? { ...thread, suppressNotification: true } : value;
  }
  markRpcResult(method: string, params: unknown, result: unknown): unknown {
    this.result(result, method === 'thread/list');
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    const r = record(result);
    if (method === 'thread/list' && Array.isArray(r.data)) {
      const rows = r.data;
      const data = rows.map(row => this.markThread(row));
      if (data.some((row, i) => row !== rows[i])) return { ...r, data };
    } else if (['thread/read', 'thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
      const thread = this.markThread(r.thread);
      if (record(thread).suppressNotification === true) return { ...r, thread, suppressNotification: true };
    } else if (method === 'thread/turns/list' && this.check(params)) {
      return { ...r, suppressNotification: true };
    }
    return result;
  }
  check(value: unknown) {
    const p = record(value);
    const t = record(p.thread);
    const id = p.threadId ?? t.id;
    if (typeof id !== 'string') return false;
    if (p.thread) this.observe({ ...t, id });
    if (p.source || p.threadName || p.title || p.name) this.observe({ id, source: p.source, title: p.title, name: p.threadName ?? p.name });
    return p.suppressNotification === true || this.muted.has(id) || isCollabMuted({ provider: 'codex', id });
  }
  /** Blocking human approvals must still notify for desktop threads listed only in collab-thread-ids.jsonl. */
  checkApproval(value: unknown) {
    const p = record(value);
    const t = record(p.thread);
    const id = p.threadId ?? t.id;
    if (typeof id !== 'string') return false;
    if (p.thread) this.observe({ ...t, id });
    if (p.source || p.threadName || p.title || p.name) this.observe({ id, source: p.source, title: p.title, name: p.threadName ?? p.name });
    const title = [p.title, p.threadName, p.name, t.name, t.title, t.preview].find(v => typeof v === 'string' && v.trim());
    return p.suppressNotification === true || this.muted.has(id)
      || isCollabMuted({ provider: 'codex', id, title: String(title ?? ''), source: p.source ?? t.source }, { forApproval: true });
  }
  mark<T extends { params?: unknown }>(frame: T): T {
    return this.check(frame.params) ? { ...frame, suppressNotification: true,
      params: { ...record(frame.params), suppressNotification: true } } : frame;
  }
}
