import { link, mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readLocal, record, utc, provider, uuid } from './state.js';
import type { Intent } from './control.js';

export type Mode = 'idle' | 'native' | 'steer' | 'queue' | 'stop_next' | 'attach' | 'create';
export const modes = new Set<unknown>(['idle', 'native', 'steer', 'queue', 'stop_next', 'attach', 'create']);
export const modelId = /^[a-z0-9][a-z0-9._-]{0,95}$/;
export const defaultCreateModel = 'claude-sonnet-5-5-medium';
const finalStatuses = ['accepted', 'applied', 'state_changed', 'unknown', 'failed'] as const;
export type OperationStatus = typeof finalStatuses[number] | 'pending';
export interface HostRequest {
  opId: string;
  conversationId: string;
  mode: Mode;
  revision: string;
  text: string;
  model?: string;
  createdAt: string;
  expiresAt: string;
}

export type NativeControlReadRequest = Omit<HostRequest, 'mode' | 'model'> & {
  mode: 'native_models' | 'native_pending';
};

export type NativeControlWriteRequest = Omit<NativeControlReadRequest, 'mode'> & { intent: Intent } & (
  { mode: 'native_model_send'; model: string; stateToken: string; beforeStep?: number }
  | { mode: 'native_interact'; interactionId: string; decision: object }
  | { mode: 'native_cancel'; stateToken: string; executionId?: string });

export interface Operation {
  provider: typeof provider;
  opId: string;
  conversationId: string | null;
  projectId?: string;
  mode: Mode;
  status: OperationStatus;
  revision: string;
  createdAt: string;
  expiresAt: string;
  code?: string;
  dispatchedAt?: string;
}

export async function readRequest(directory: string, opId: string, onModels?: (createdAt: string) => void): Promise<HostRequest | undefined> {
  try {
    const contents = await readLocal(path.join(directory, 'requests', opId + '.json'), directory, 256 * 1024);
    const value = record(JSON.parse(contents));
    const { conversationId, mode, revision, text, model } = value;
    // Native reads are internal, and their receipts can carry host state tokens.
    const createdAt = utc(value.createdAt);
    if (mode === 'native_models' && createdAt && value.opId === opId) onModels?.(createdAt);
    if (typeof mode === 'string' && mode.startsWith('native_')) return;
    const expiresAt = utc(value.expiresAt);
    if (value.opId !== opId || typeof conversationId !== 'string' || !uuid.test(conversationId)
      || !modes.has(mode) || typeof revision !== 'string' || !uuid.test(revision) || typeof text !== 'string'
      || (mode === 'create' && revision !== opId)
      || (model !== undefined && (mode !== 'create' || typeof model !== 'string' || !modelId.test(model)))
      || !createdAt || !expiresAt || expiresAt < createdAt) throw new Error('Invalid host request');
    return { opId, conversationId, mode: mode as Mode, revision, text, createdAt, expiresAt,
      ...(typeof model === 'string' ? { model } : {}) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

export async function createRequest(directory: string, request: HostRequest | NativeControlReadRequest | NativeControlWriteRequest): Promise<boolean> {
  const where = path.join(directory, 'requests');
  await mkdir(where, { recursive: true, mode: 0o700 });
  if (path.relative(where, await realpath(where)) !== '') throw new Error('Invalid request directory');
  const temporary = path.join(where, '.request-' + randomUUID());
  const file = path.join(where, request.opId + '.json');
  await writeFile(temporary, JSON.stringify(request), { flag: 'wx', mode: 0o600 });
  try {
    // Hard-link an already complete file. A competing retry cannot replace the original request.
    await link(temporary, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export function pendingOperation(request: HostRequest): Operation {
  const { opId, conversationId, mode, revision, createdAt, expiresAt } = request;
  return { provider, opId, mode, revision, createdAt, expiresAt, status: 'pending',
    ...(mode === 'create' ? { projectId: conversationId, conversationId: null } : { conversationId }) };
}

export async function readOperation(directory: string, request: HostRequest, now: number): Promise<Operation> {
  const operation = pendingOperation(request);
  const { opId, conversationId, mode } = request;
  try {
    const content = await readLocal(path.join(directory, 'receipts', opId + '.json'), directory, 4096);
    const receipt = record(JSON.parse(content));
    const status = finalStatuses.find(value => value === receipt.status);
    if (receipt.opId === opId && status) {
      if (mode === 'create' && status === 'applied') {
        const created = receipt.createdConversationId;
        if (typeof created !== 'string' || !uuid.test(created) || created.toLowerCase() === conversationId) {
          return { ...operation, status: 'unknown', code: 'create_unconfirmed' };
        }
        operation.conversationId = created.toLowerCase();
      }
      const code = receipt.code;
      const dispatchedAt = utc(receipt.dispatchedAt);
      return { ...operation, status, ...(typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? { code } : {}),
        ...(dispatchedAt ? { dispatchedAt } : {}) };
    }
  } catch { /* Receipt is not available yet. */ }
  if (Date.parse(request.expiresAt) < now) operation.status = 'unknown';
  return operation;
}

export function sameRequest(request: HostRequest, proposed: HostRequest): boolean {
  return request.conversationId === proposed.conversationId && request.revision === proposed.revision
    && request.mode === proposed.mode && request.text === proposed.text && request.model === proposed.model;
}

