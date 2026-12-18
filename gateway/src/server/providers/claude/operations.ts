import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ClaudeOperation, ClaudeOperationKind } from '../../../shared/claude.js';
import { ClaudeError, fail, parseId, readJson, record, writeJson } from './state.js';

interface Entry { fingerprint: string; receipt: ClaudeOperation; dispatchStarted: boolean }
/** Persists an uncertain intent before dispatch; restart/reconnect never replays it. */
export class ClaudeOperations {
  private active = new Map<string, Promise<ClaudeOperation>>();
  constructor(private directory: string) {}
  async get(id: string): Promise<ClaudeOperation> {
    const value = record(await readJson(path.join(this.directory, parseId(id) + '.json'), 64 * 1024).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(404, 'operation_not_found', '找不到这项操作；请核对会话后再决定是否重发。');
      throw error;
    }));
    const receipt = value.receipt as ClaudeOperation | undefined;
    if (!receipt || receipt.opId !== id || receipt.provider !== 'claude') return fail(503, 'operation_unavailable', '操作记录暂时无法读取。');
    return receipt;
  }
  async run(idValue: unknown, kind: ClaudeOperationKind, conversationId: string | null, payload: unknown,
    dispatch: () => Promise<string | null>): Promise<ClaudeOperation> {
    const opId = parseId(idValue);
    const fingerprint = createHash('sha256').update(JSON.stringify([kind, conversationId, payload])).digest('hex');
    const file = path.join(this.directory, opId + '.json');
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const existing = await readJson(file, 64 * 1024).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return fail(503, 'operation_unknown', '操作记录无法确认，已阻止重发。请核对原会话。');
    }) as Entry | undefined;
    if (existing) {
      if (existing.fingerprint !== fingerprint) return fail(409, 'operation_conflict', '此操作标识已用于另一条消息或操作。');
      return this.active.get(opId) ?? existing.receipt;
    }
    if ((await fs.readdir(this.directory)).length >= 20_000) return fail(503, 'operation_limit', '操作记录已达上限，请在电脑上归档后继续。');
    const receipt: ClaudeOperation = { provider: 'claude', opId, kind, conversationId, status: 'unknown', createdAt: new Date().toISOString() };
    const entry: Entry = { fingerprint, receipt, dispatchStarted: true };
    try { await writeJson(file, entry, true); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return this.run(opId, kind, conversationId, payload, dispatch);
      throw error;
    }
    const operation = (async () => {
      try {
        receipt.conversationId = await dispatch();
        receipt.status = kind === 'create' || kind === 'send' ? 'accepted' : 'applied';
      } catch (error) {
        // Only a classified pre-dispatch rejection is definite. Pipe failures/timeouts stay uncertain.
        receipt.status = error instanceof ClaudeError ? 'failed' : 'unknown';
        receipt.error = { code: error instanceof ClaudeError ? error.code : 'operation_unknown',
          message: error instanceof ClaudeError ? error.message : '未收到执行确认。请刷新原会话核对，消息不会自动重发。' };
      }
      await writeJson(file, entry);
      return receipt;
    })();
    this.active.set(opId, operation);
    try { return await operation; } finally { this.active.delete(opId); }
  }
}
