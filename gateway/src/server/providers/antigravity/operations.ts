import { link, mkdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { maxPrompt, readLocal, record, utc, provider, uuid } from './state.js';
import type { Intent } from './control.js';

export type Mode = 'idle' | 'native' | 'steer' | 'queue' | 'stop_next' | 'attach' | 'create';
export const modes = new Set<unknown>(['idle', 'native', 'steer', 'queue', 'stop_next', 'attach', 'create']);
const imageModes = new Set<unknown>(['idle', 'native', 'queue']);
export const modelId = /^[a-z0-9][a-z0-9._-]{0,95}$/;
export const defaultCreateModel = 'claude-sonnet-5-5-medium';
const finalStatuses = ['accepted', 'applied', 'state_changed', 'unknown', 'failed'] as const;
export type OperationStatus = typeof finalStatuses[number] | 'pending';

export type AntigravityImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';
export interface AntigravityImageAttachment {
  mimeType: AntigravityImageMimeType;
  data: string;
  name?: string;
}

const allowedImageMimes = new Set<string>(['image/png', 'image/jpeg', 'image/webp']);
const maxImageCount = 8;
const maxTotalImageBytes = 750 * 1024;
const maxImageBase64Chars = Math.ceil(maxTotalImageBytes / 3) * 4;
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
const controlChars = /[\x00-\x1f\x7f]/;

function matchesImageMagic(mimeType: AntigravityImageMimeType, bytes: Buffer): boolean {
  if (mimeType === 'image/png') {
    return bytes.length >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
      && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A;
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
  }
  return bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

export function parseAntigravityImages(input: unknown): AntigravityImageAttachment[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length === 0 || input.length > maxImageCount) {
    throw new Error('Invalid Antigravity image attachments');
  }
  const items: AntigravityImageAttachment[] = [];
  let totalBytes = 0;
  for (const raw of input) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid Antigravity image attachment');
    }
    const entry = raw as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (key !== 'mimeType' && key !== 'data' && key !== 'name') {
        throw new Error('Unexpected Antigravity image attachment field');
      }
    }
    const { mimeType, data, name } = entry;
    if (typeof mimeType !== 'string' || !allowedImageMimes.has(mimeType)) {
      throw new Error('Unsupported Antigravity image MIME type');
    }
    if (typeof data !== 'string' || data.length === 0 || data.length > maxImageBase64Chars
      || data.length % 4 !== 0 || !base64Pattern.test(data)) {
      throw new Error('Invalid Antigravity image base64 data');
    }
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || !matchesImageMagic(mimeType as AntigravityImageMimeType, bytes)) {
      throw new Error('Antigravity image magic bytes mismatch');
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > maxTotalImageBytes) {
      throw new Error('Antigravity image attachments exceed size limit');
    }
    if (name !== undefined && (typeof name !== 'string' || name.length > 180 || controlChars.test(name))) {
      throw new Error('Invalid Antigravity image attachment name');
    }
    items.push({
      mimeType: mimeType as AntigravityImageMimeType,
      data,
      ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
    });
  }
  return items;
}

export interface HostRequest {
  opId: string;
  conversationId: string;
  mode: Mode;
  revision: string;
  text: string;
  images?: AntigravityImageAttachment[];
  model?: string;
  createdAt: string;
  expiresAt: string;
}

export type NativeControlReadRequest = Omit<HostRequest, 'mode' | 'model' | 'images'> & {
  mode: 'native_models' | 'native_pending' | 'native_context';
};

export type NativeQueueUpdate = Omit<NativeControlReadRequest, 'mode'> & {
  mode: 'native_queue_update'; action: 'cancel' | 'send_now'; targetOpId: string;
};

export type NativeControlWriteRequest = Omit<NativeControlReadRequest, 'mode'> & { intent: Intent } & (
  { mode: 'native_model_send'; model: string; stateToken: string; beforeStep?: number; images?: AntigravityImageAttachment[] }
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
  userInputStep?: number;
}

export async function readRequest(directory: string, opId: string): Promise<HostRequest | undefined> {
  try {
    const contents = await readLocal(path.join(directory, 'requests', opId + '.json'), directory, 2 * 1024 * 1024);
    const value = record(JSON.parse(contents));
    const { conversationId, mode, revision, text, model } = value;
    // Native reads are internal, and their receipts can carry host state tokens.
    if (typeof mode === 'string' && mode.startsWith('native_')) return;
    const createdAt = utc(value.createdAt);
    const expiresAt = utc(value.expiresAt);
    const images = parseAntigravityImages(value.images);
    if (value.opId !== opId || typeof conversationId !== 'string' || !uuid.test(conversationId)
      || !modes.has(mode) || typeof revision !== 'string' || !uuid.test(revision)
      || typeof text !== 'string' || text.length > maxPrompt || text.includes('\0')
      || (images !== undefined && !imageModes.has(mode))
      || (imageModes.has(mode) && !text.trim() && !(images?.length && text === ''))
      || ((mode === 'steer' || mode === 'create') && !text.trim())
      || (mode === 'create' && revision !== opId)
      || (model !== undefined && (mode !== 'create' || typeof model !== 'string' || !modelId.test(model)))
      || !createdAt || !expiresAt || expiresAt < createdAt) throw new Error('Invalid host request');
    return { opId, conversationId, mode: mode as Mode, revision, text, createdAt, expiresAt,
      ...(images ? { images } : {}),
      ...(typeof model === 'string' ? { model } : {}) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

export async function createRequest(directory: string, request: HostRequest | NativeControlReadRequest | NativeControlWriteRequest | NativeQueueUpdate): Promise<boolean> {
  const where = path.join(await realpath(directory), 'requests');
  await mkdir(where, { recursive: true, mode: 0o700 });
  if (path.relative(where, await realpath(where)) !== '') throw new Error('Invalid request directory');
  const temporary = path.join(where, '.request-' + randomUUID());
  const file = path.join(where, request.opId + '.json');
  const readOnly = ['attach', 'native_models', 'native_pending', 'native_context'].includes(request.mode);
  await writeFile(temporary, JSON.stringify(readOnly ? request : { ...request, dispatchJournal: 1 }), { flag: 'wx', mode: 0o600 });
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
      const step = record(receipt.result).userInputStep;
      return { ...operation, status, ...(typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? { code } : {}),
        ...(dispatchedAt ? { dispatchedAt } : {}),
        ...(typeof step === 'number' && Number.isSafeInteger(step) && step >= 0 ? { userInputStep: step } : {}) };
    }
  } catch { /* Receipt is not available yet. */ }
  if (Date.parse(request.expiresAt) < now) operation.status = 'unknown';
  return operation;
}

export async function markReceiptApplied(directory: string, opId: string): Promise<void> {
  if (!uuid.test(opId)) return;
  let temporary: string | undefined;
  try {
    const base = await realpath(directory);
    const receiptsDir = path.join(base, 'receipts');
    if (path.relative(receiptsDir, await realpath(receiptsDir)) !== '') return;
    const file = path.join(receiptsDir, opId + '.json');
    const raw = await readLocal(file, base, 128 * 1024);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const receipt = parsed as Record<string, unknown>;
    if (receipt.opId !== opId || receipt.status !== 'accepted') return;
    temporary = path.join(receiptsDir, '.receipt-' + randomUUID() + '.tmp');
    await writeFile(temporary, JSON.stringify({ ...receipt, status: 'applied' }) + '\n', { flag: 'wx', mode: 0o600 });
    if (path.relative(receiptsDir, await realpath(receiptsDir)) !== ''
      || path.relative(file, await realpath(file)) !== '') return;
    await rename(temporary, file);
    temporary = undefined;
  } catch {
    // Ignore ENOENT, EBUSY, or concurrent cleanup errors.
  } finally {
    if (temporary) await unlink(temporary).catch(() => {});
  }
}

export function sameRequest(request: HostRequest, proposed: HostRequest): boolean {
  return request.conversationId === proposed.conversationId && request.revision === proposed.revision
    && request.mode === proposed.mode && request.text === proposed.text && request.model === proposed.model
    && isDeepStrictEqual(request.images, proposed.images);
}

