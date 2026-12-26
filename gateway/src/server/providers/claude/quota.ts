import path from 'node:path';
import { createHash } from 'node:crypto';
import { currentClaudeQuota, type ClaudeQuota, type ClaudeQuotaWindow } from '../../../shared/claude.js';
import { readDesktopQuota } from './desktop-quota.js';
import { readJson, record, writeJson } from './state.js';

const kinds = ['five_hour', 'seven_day'] as const;

export function claudeQuotaEvent(frame: unknown, observedAt = Date.now()): ClaudeQuotaWindow[] {
  const envelope = record(frame);
  if (envelope.type !== 'rate_limit_event') return [];
  const info = record(envelope.rate_limit_info);
  const unified = record(info.unifiedWindows);
  const windows: ClaudeQuotaWindow[] = [];
  for (const window of kinds) {
    const row = record(unified[window] ?? (info.rateLimitType === window ? info : undefined));
    const { utilization, resetsAt } = row;
    if (typeof utilization !== 'number' || !Number.isFinite(utilization) || utilization < 0 ||
        typeof resetsAt !== 'number' || !Number.isSafeInteger(resetsAt) || resetsAt <= 0 || resetsAt > 10_000_000_000) continue;
    windows.push({ window, usedPercent: Math.min(100, utilization * 100), resetsAt, observedAt });
  }
  return windows;
}

function validWindow(value: unknown): value is ClaudeQuotaWindow & { resetsAt: number } {
  const row = record(value);
  return kinds.some(kind => kind === row.window) && typeof row.usedPercent === 'number' &&
    Number.isFinite(row.usedPercent) && row.usedPercent >= 0 && row.usedPercent <= 100 && typeof row.resetsAt === 'number' &&
    Number.isSafeInteger(row.resetsAt) && row.resetsAt > 0 && row.resetsAt <= 10_000_000_000 && typeof row.observedAt === 'number' &&
    Number.isSafeInteger(row.observedAt) && row.observedAt > 0;
}

export class ClaudeQuotaCache {
  private readonly cache = new Map<string, Promise<ClaudeQuota | undefined>>();
  private pending = Promise.resolve();
  constructor(private readonly directory: string) {}

  async status(claudeHome: string, wslHome?: string, now = Date.now()): Promise<ClaudeQuota | undefined> {
    if (wslHome && claudeHome === path.join(wslHome, '.claude')) {
      const desktop = await readDesktopQuota(wslHome, now);
      if (desktop !== undefined) return desktop ?? undefined;
    }
    const cli = await this.read(claudeHome);
    return cli && currentClaudeQuota({ source: 'cli', windows: cli.windows }, now);
  }

  private file(scope: string) {
    return path.join(this.directory, createHash('sha256').update(scope).digest('hex') + '.json');
  }

  read(scope: string): Promise<ClaudeQuota | undefined> {
    let entry = this.cache.get(scope);
    if (!entry) {
      entry = readJson(this.file(scope), 4096).then(value => {
        const rows = record(value).windows;
        const windows = Array.isArray(rows) ? rows.filter(validWindow).slice(0, kinds.length) : [];
        return windows.length ? { windows } : undefined;
      }).catch(() => undefined);
      this.cache.set(scope, entry);
    }
    return entry;
  }

  merge(scope: string, rows: unknown): Promise<void> {
    if (!Array.isArray(rows) || !rows.some(validWindow)) return Promise.resolve();
    const work = this.pending.then(async () => {
      const previous = await this.read(scope);
      const windows = new Map(previous?.windows.map(row => [row.window, row]));
      let changed = false;
      for (const row of rows.slice(0, kinds.length).filter(validWindow)) {
        if ((windows.get(row.window)?.observedAt ?? -1) >= row.observedAt) continue;
        const { window, usedPercent, resetsAt, observedAt } = row;
        windows.set(window, { window, usedPercent, resetsAt, observedAt });
        changed = true;
      }
      if (!changed) return;
      const next = { windows: [...windows.values()] };
      this.cache.set(scope, Promise.resolve(next));
      await writeJson(this.file(scope), next);
    });
    this.pending = work.catch(() => {});
    return work;
  }
}
