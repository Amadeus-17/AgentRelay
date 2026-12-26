// Only observe Antigravity's own undelivered index. All changes go through
// the desktop service. Never edit files under the native brain directory.
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { validateAntigravityImages } from './native-models.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const defaultRoot = path.join(homedir(), '.gemini', 'antigravity', 'brain');

async function child(root, ...parts) {
  const file = path.join(root, ...parts);
  const actual = await realpath(file);
  if (path.relative(await realpath(root), actual) !== path.join(...parts)) throw Error('unsafe queue path');
  return file;
}

async function json(root, directory, id, limit) {
  const file = await child(root, directory, id + '.json');
  const info = await lstat(file);
  if (!info.isFile() || info.size > limit) throw Error('invalid queue file');
  return JSON.parse(await readFile(file, 'utf8'));
}

// CortexStep.userInput (19) contains clientUserMessageId (19) and text (2).
// Parse exact wire fields. A UUID that merely occurs in the prompt is not an ID.
function fields(bytes, wanted) {
  let p = 0;
  const result = new Map();
  function varint() {
    let value = 0;
    for (let shift = 0; shift < 70 && p < bytes.length; shift += 7) {
      const b = bytes[p++];
      value += (b & 127) * 2 ** shift;
      if (!(b & 128)) return value;
    }
    throw Error('invalid varint');
  }
  while (p < bytes.length) {
    const tag = varint(), field = Math.floor(tag / 8);
    if (!field || field > 0x1fffffff) throw Error('invalid field');
    if (wanted.includes(field) && (tag % 8 !== 2 || result.has(field))) throw Error('ambiguous field');
    switch (tag % 8) {
      case 0: varint(); break;
      case 1: p += 8; break;
      case 2: {
        const size = varint();
        if (wanted.includes(field)) result.set(field, bytes.subarray(p, p + size));
        p += size;
        break;
      }
      case 5: p += 4; break;
      default: throw Error('unsupported wire type');
    }
    if (p > bytes.length) throw Error('short field');
  }
  return result;
}

async function match(cfg, dir, conversationId, id) {
  const marker = await child(dir, 'undelivered', id);
  if (!(await lstat(marker)).isFile()) return;
  const message = await json(dir, '.', id, 4 * 1024 * 1024);
  if (message.id !== id || message.recipient !== conversationId || message.sender !== 'user' ||
      !['MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE', 2].includes(message.deliveryStrategy) ||
      typeof message.stepPayload !== 'string') return;
  const input = fields(fields(Buffer.from(message.stepPayload, 'base64'), [19]).get(19), [2, 19]);
  const opId = input.get(19)?.toString('utf8');
  if (!uuid.test(opId ?? '')) return;
  const [request, receipt] = await Promise.all([
    json(cfg.state, 'requests', opId, 2 * 1024 * 1024), json(cfg.state, 'receipts', opId, 65536),
  ]);
  if (request.opId !== opId || request.conversationId !== conversationId || request.dispatchJournal !== 1 ||
      !['idle', 'native', 'queue', 'native_model_send'].includes(request.mode) ||
      !uuid.test(request.revision ?? '') || !(Date.parse(request.createdAt) >= (cfg.enabledAt ? Date.parse(cfg.enabledAt) : 0)) ||
      receipt.opId !== opId || receipt.status !== 'accepted' ||
      !(Math.abs(Date.parse(message.timestamp) - Date.parse(receipt.dispatchedAt)) < 120_000) ||
      typeof request.text !== 'string' || (input.get(2)?.toString('utf8') ?? '') !== request.text ||
      (request.images !== undefined && !validateAntigravityImages(request.images)) ||
      (!request.text.trim() && !request.images?.length)) return;
  return { request, id };
}

export async function waitingMessages(cfg, conversationId, root = defaultRoot) {
  if (!uuid.test(conversationId)) return [];
  try {
    const dir = await child(root, conversationId, '.system_generated', 'messages');
    const markers = await child(dir, 'undelivered');
    const names = (await readdir(markers)).filter(id => uuid.test(id));
    if (names.length > 128) return [];
    const records = new Map();
    for (const name of names) {
      const item = await match(cfg, dir, conversationId, name).catch(() => null);
      if (!item) continue;
      const key = item.request.opId;
      records.set(key, records.has(key) ? null : item);
    }
    return [...records.values()].filter(Boolean);
  } catch { return []; }
}

export async function removedMarker(conversationId, id, root = defaultRoot) {
  if (!uuid.test(conversationId) || !uuid.test(id)) return false;
  try {
    const directory = await child(root, conversationId, '.system_generated', 'messages', 'undelivered');
    return !(await readdir(directory)).includes(id);
  } catch { return false; }
}
