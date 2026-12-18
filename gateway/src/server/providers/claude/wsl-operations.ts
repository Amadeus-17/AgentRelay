import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ClaudeOperation, ClaudeOperationKind } from '../../../shared/claude.js';
import { ClaudeError, parseId, readJson, record, writeJson } from './state.js';

interface Entry { runtimeKey: string; fingerprint: string; receipt: ClaudeOperation }
function receiptMatches(value: unknown, id: string, kind: ClaudeOperationKind, target: string | null): value is ClaudeOperation {
  const result = record(value);
  return result.provider === 'claude' && result.opId === id && result.kind === kind &&
    typeof result.createdAt === 'string' && ['accepted', 'applied', 'unknown', 'failed'].includes(String(result.status)) &&
    (target === null ? result.conversationId === null || typeof result.conversationId === 'string' : result.conversationId === target);
}
/** The Windows journal prevents a lost stdio reply becoming a fresh model submission. */
export class WslOperations {
  private readonly active = new Map<string, Promise<ClaudeOperation>>();
  constructor(private readonly directory: string) {}
  private file(id: string): string { return path.join(this.directory, parseId(id) + '.json'); }
  private async entry(id: string): Promise<Entry | undefined> {
    try {
      const value = record(await readJson(this.file(id), 64 * 1024));
      const receipt = record(value.receipt);
      if (typeof value.runtimeKey !== 'string' || typeof value.fingerprint !== 'string' || receipt.opId !== id ||
          receipt.provider !== 'claude') throw new Error('Invalid journal entry');
      return value as unknown as Entry;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new ClaudeError(503, 'operation_unknown', 'WSL 操作记录无法确认，已阻止重发，请核对原会话。');
    }
  }
  async get(id: string, runtimeKey?: string, query?: () => Promise<ClaudeOperation>): Promise<ClaudeOperation | undefined> {
    const active = this.active.has(parseId(id));
    const entry = await this.entry(id);
    if (!entry) return;
    if (active) return entry.receipt;
    if (entry.receipt.status === 'unknown' && runtimeKey === entry.runtimeKey && query) {
      try {
        const refreshed = await query();
        if (receiptMatches(refreshed, id, entry.receipt.kind, entry.receipt.conversationId)) {
          entry.receipt = refreshed;
          await writeJson(this.file(id), entry);
        }
      } catch { /* Query failure never becomes a new dispatch or a definite rejection. */ }
    }
    return entry.receipt;
  }
  async run(runtimeKey: string, kind: ClaudeOperationKind, id: string | null, input: unknown,
    dispatch: () => Promise<ClaudeOperation>): Promise<ClaudeOperation> {
    const body = record(input), opId = parseId(body.opId);
    const fingerprint = createHash('sha256').update(JSON.stringify([runtimeKey, kind, id, body])).digest('hex');
    const existing = await this.entry(opId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new ClaudeError(409, 'operation_conflict', '此操作标识已用于其他消息或运行环境。');
      return this.active.get(opId) ?? existing.receipt;
    }
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    if ((await fs.readdir(this.directory)).length >= 20_000) throw new ClaudeError(503, 'operation_limit', 'WSL 操作记录已达上限，请在电脑归档后继续。');
    const entry: Entry = { runtimeKey, fingerprint, receipt: { provider: 'claude', opId, kind, conversationId: id,
      status: 'unknown', createdAt: new Date().toISOString() } };
    try { await writeJson(this.file(opId), entry, true); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return this.run(runtimeKey, kind, id, input, dispatch);
      throw error;
    }
    const operation = (async () => {
      try {
        const receipt = await dispatch();
        if (!receiptMatches(receipt, opId, kind, id)) throw new Error('WSL operation receipt identity mismatch');
        entry.receipt = receipt;
      } catch (error) {
        entry.receipt.status = error instanceof ClaudeError ? 'failed' : 'unknown';
        entry.receipt.error = { code: error instanceof ClaudeError ? error.code : 'wsl_operation_unknown',
          message: error instanceof ClaudeError ? error.message : 'WSL 未确认这次操作。请核对原会话，消息不会自动重发。' };
      }
      await writeJson(this.file(opId), entry);
      return entry.receipt;
    })();
    this.active.set(opId, operation);
    try { return await operation; } finally { this.active.delete(opId); }
  }
}
