import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

interface RecordEntry { fingerprint: string; state: 'pending' | 'done' | 'failed'; result?: unknown;
  error?: { message: string; code?: number }; }
export interface ActionInspection {
  state: 'accepted' | 'failed' | 'uncertain' | 'unknown';
  fingerprint?: string;
  result?: unknown;
  error?: { message: string; code?: number };
}
const uncertain = '操作可能已经执行，但未收到确认。为避免重复执行，已阻止自动重发；请先在 Desktop 核对会话记录。';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, canonical(entry)]));
  return value;
}

async function syncDirectory(directory: string): Promise<void> {
  // Windows does not expose directory fsync through Node's file handles.
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

export class ActionLedger {
  private running = new Map<string, { fingerprint: string; operation: Promise<unknown> }>();
  private archiving: Promise<void> | undefined;
  constructor(private directory: string) {}

  async execute(id: string, method: string, params: unknown, dispatch: () => Promise<unknown>): Promise<unknown> {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('操作标识无效。');
    id = id.toLowerCase();
    const { clientUserMessageId: _messageId, ...body } =
      (params && typeof params === 'object' && !Array.isArray(params) ? params : {}) as Record<string, unknown>;
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(canonical([method, body]))).digest('hex');
    const legacyFingerprint = crypto.createHash('sha256').update(JSON.stringify([method, body])).digest('hex');
    const running = this.running.get(id);
    if (running) {
      if (running.fingerprint !== fingerprint) throw new Error('操作标识已用于另一项请求。');
      return running.operation;
    }
    // Reserve synchronously, before the first filesystem await.
    const operation = Promise.resolve().then(() => this.perform(id, fingerprint, legacyFingerprint, dispatch));
    this.running.set(id, { fingerprint, operation });
    try { return await operation; } finally { if (this.running.get(id)?.operation === operation) this.running.delete(id); }
  }

  /**
   * Strictly read-only inspection of an existing ledger entry.
   * NEVER creates directories/files, acquires locks, archives, or retries dispatch.
   */
  async inspect(id: string): Promise<ActionInspection> {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) return { state: 'unknown' };
    const normId = id.toLowerCase();
    const inFlight = this.running.get(normId);
    if (inFlight) {
      return { state: 'uncertain', fingerprint: inFlight.fingerprint };
    }

    const readQuiet = async (file: string): Promise<{ kind: 'ok'; entry: RecordEntry } | { kind: 'missing' } | { kind: 'corrupt' }> => {
      try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as RecordEntry;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.state !== 'string') return { kind: 'corrupt' };
        return { kind: 'ok', entry: parsed };
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
        return { kind: 'corrupt' };
      }
    };

    const projectEntry = (entry: RecordEntry): ActionInspection => {
      if (entry.state === 'done') {
        return { state: 'accepted', fingerprint: entry.fingerprint, result: entry.result };
      }
      if (entry.state === 'failed') {
        return {
          state: 'failed',
          fingerprint: entry.fingerprint,
          ...(entry.error ? { error: entry.error } : {}),
        };
      }
      return { state: 'uncertain', ...(entry.fingerprint ? { fingerprint: entry.fingerprint } : {}) };
    };

    const archivedRes = await readQuiet(this.archived(normId));
    if (archivedRes.kind === 'ok') return projectEntry(archivedRes.entry);
    if (archivedRes.kind === 'corrupt') return { state: 'uncertain' };

    let names: string[];
    try {
      names = await fs.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { state: 'unknown' };
      return { state: 'uncertain' };
    }
    const matches = names.filter(name => name.toLowerCase() === `${normId}.json`);
    if (matches.length === 0) return { state: 'unknown' };
    if (matches.length > 1) return { state: 'uncertain' };
    const rootRes = await readQuiet(path.join(this.directory, matches[0]!));
    if (rootRes.kind === 'ok') return projectEntry(rootRes.entry);
    if (rootRes.kind === 'corrupt') return { state: 'uncertain' };
    return { state: 'unknown' };
  }

  private archived(id: string): string { return path.join(this.directory, 'completed', id.slice(0, 2), `${id}.json`); }

  private async read(file: string): Promise<RecordEntry | null> {
    try { return JSON.parse(await fs.readFile(file, 'utf8')) as RecordEntry; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(uncertain); return null; }
  }

  private async archiveLegacy(): Promise<void> {
    if (this.archiving) return this.archiving;
    this.archiving = (async () => {
      const names = (await fs.readdir(this.directory)).filter(name => /^[a-f0-9-]{36}\.json$/i.test(name));
      if (names.length < 9000) return;
      for (const name of names) {
        const id = name.slice(0, -5).toLowerCase();
        if (this.running.has(id)) continue;
        const file = path.join(this.directory, name);
        const entry = await this.read(file);
        if (!entry || !['done', 'failed'].includes(entry.state)) continue;
        const destination = this.archived(id);
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        if (!await this.read(destination)) await fs.rename(file, destination);
        // Never remove a pending or uncertain record to make space for a replay.
      }
    })().finally(() => { this.archiving = undefined; });
    return this.archiving;
  }

  private async perform(id: string, fingerprint: string, legacyFingerprint: string, dispatch: () => Promise<unknown>): Promise<unknown> {
    const file = path.join(this.directory, `${id}.json`);
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    // A receipt written before case folding may have an uppercase name on a
    // case-sensitive host. Keep that identity when importing an older install.
    const matches = (await fs.readdir(this.directory)).filter(name => name.toLowerCase() === `${id}.json`);
    if (matches.length > 1) throw new Error(uncertain);
    const existing = await this.read(this.archived(id)) ?? await this.read(matches[0] ? path.join(this.directory, matches[0]) : file);
    if (existing) {
      if (existing.fingerprint !== fingerprint && existing.fingerprint !== legacyFingerprint) throw new Error('操作标识已用于另一项请求。');
      if (existing.state === 'done') return existing.result;
      if (existing.state === 'failed') throw Object.assign(new Error(existing.error?.message ?? uncertain), existing.error);
      throw new Error(uncertain);
    }
    // Never evict uncertain actions: deleting one would make an old retry executable again.
    await this.archiveLegacy();
    if ((await fs.readdir(this.directory)).filter(name => name.endsWith('.json')).length >= 10_000) {
      throw new Error('未决操作记录已达上限，请在本机核对；已完成记录会自动归档。');
    }
    const handle = await fs.open(file, 'wx', 0o600).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') throw new Error(uncertain);
      throw error;
    });
    try { await handle.writeFile(JSON.stringify({ fingerprint, state: 'pending' })); await handle.sync(); }
    finally { await handle.close(); }
    await syncDirectory(path.dirname(this.directory));
    await syncDirectory(this.directory);
    const operation = (async () => {
      let final: RecordEntry;
      try {
        const result = await dispatch();
        final = { fingerprint, state: 'done', result };
      } catch (error) {
        const native = error as { code?: number; message?: string };
        if (!Number.isInteger(native.code)) throw new Error(uncertain, { cause: error });
        final = { fingerprint, state: 'failed', error: { code: native.code!, message: native.message ?? '操作失败。' } };
      }
      const bytes = JSON.stringify(final);
      if (Buffer.byteLength(bytes) > 4 * 1024 * 1024) throw new Error(uncertain);
      const destination = this.archived(id);
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
      try {
        const output = await fs.open(temporary, 'wx', 0o600);
        try { await output.writeFile(bytes); await output.sync(); } finally { await output.close(); }
        await fs.rename(temporary, destination);
        await syncDirectory(path.dirname(destination));
        await syncDirectory(path.join(this.directory, 'completed'));
      } finally { await fs.rm(temporary, { force: true }); }
      await fs.unlink(file);
      await syncDirectory(this.directory);
      if (final.state === 'failed') throw Object.assign(new Error(final.error!.message), final.error);
      return final.result;
    })();
    return operation;
  }
}
