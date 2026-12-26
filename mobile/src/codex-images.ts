import { turnInput } from '../../gateway/src/client/slash-commands';
import type { ConversationRef, ProviderId } from './conversation-ref';

export interface DraftImage { id: string; name: string; size: number }
export type AntigravityImageAttachment = {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  data: string;
  name?: string;
};
interface StoredImage extends DraftImage {
  origin: string;
  threadId: string;
  provider?: ProviderId;
  bytes: ArrayBuffer;
  mime: string;
  savedAt: number;
}

function belongsTo(item: Partial<StoredImage>, origin: string, threadId: string, provider: ProviderId) {
  return item.origin === origin && item.threadId === threadId && (item.provider ?? 'codex') === provider;
}
export const maxImages = 20;
export const maxAntigravityImages = 8;
export const maxClaudeImages = 8;
const maxSource = 10 * 1024 * 1024;
// Leave space for the prompt, RPC envelope and the native 1 MiB event path.
const imageBudget = 600 * 1024;
const maxAntigravityBase64 = 1_000_000;
const keepMs = 7 * 24 * 60 * 60 * 1000;
const antigravityDataUrl = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;
let opening: Promise<IDBDatabase> | undefined;

export function isValidDraftImageList(value: unknown, limit = maxImages): value is DraftImage[] {
  return Array.isArray(value) && value.length <= limit && value.every(image =>
    image && typeof image === 'object' &&
    typeof (image as DraftImage).id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test((image as DraftImage).id) &&
    typeof (image as DraftImage).name === 'string' && (image as DraftImage).name.length <= 180 &&
    Number.isSafeInteger((image as DraftImage).size) && (image as DraftImage).size > 0);
}

function isAntigravityImageMime(mime: string): mime is AntigravityImageAttachment['mimeType'] {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp';
}

function sanitizeImageName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const clean = name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 180);
  return clean || undefined;
}

function db(): Promise<IDBDatabase> {
  if (!opening) opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('deskduo-draft-images', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('images', { keyPath: 'id' });
      store.createIndex('origin', 'origin');
      store.createIndex('savedAt', 'savedAt');
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => { database.close(); opening = undefined; };
      resolve(database);
    };
  }).catch(error => { opening = undefined; throw error; });
  return opening;
}

async function write(change: (store: IDBObjectStore) => void) {
  const database = await db();
  return new Promise<void>((resolve, reject) => {
    const tx = database.transaction('images', 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('手机无法保存图片草稿。'));
    change(tx.objectStore('images'));
  });
}

function erase(store: IDBObjectStore, index: string, range: IDBKeyRange) {
  const query = store.index(index).openKeyCursor(range);
  query.onsuccess = () => {
    const cursor = query.result;
    if (cursor) { store.delete(cursor.primaryKey); cursor.continue(); }
  };
}

export async function discardDraftImages(images: readonly DraftImage[], scope?: ConversationRef) {
  if (!images.length) return;
  await write(store => {
    for (const image of images) {
      if (!scope) { store.delete(image.id); continue; }
      const lookup = store.get(image.id);
      lookup.onsuccess = () => {
        if (lookup.result && belongsTo(lookup.result, scope.gateway, scope.conversationId, scope.provider)) store.delete(image.id);
      };
    }
  });
}

export function forgetAllDraftImages() { return write(store => store.clear()); }

export function forgetDraftImages(origin: string) {
  return write(store => erase(store, 'origin', IDBKeyRange.only(origin)));
}

export async function readDraftImage(origin: string, threadId: string, image: DraftImage, provider: ProviderId = 'codex'): Promise<Blob> {
  const database = await db();
  return new Promise((resolve, reject) => {
    const query = database.transaction('images').objectStore('images').get(image.id);
    query.onerror = () => reject(query.error);
    query.onsuccess = () => {
      const item = query.result as (Partial<StoredImage> & { blob?: Blob }) | undefined;
      if (!item) return reject(new Error('草稿中的图片文件已不存在，请移除后重新选择。'));
      if (!belongsTo(item, origin, threadId, provider)) return reject(new Error('图片草稿与当前对话不匹配，请重新选择。'));
      if (item.bytes?.byteLength === image.size && item.mime) return resolve(new Blob([item.bytes], {type: item.mime}));
      // Drafts created before byte-backed storage may still contain a readable Blob.
      if (item.blob?.size === image.size) return resolve(item.blob);
      reject(new Error('草稿中的图片内容不完整，请移除后重新选择。'));
    };
  });
}

function encode(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(
    blob => blob ? resolve(blob) : reject(new Error('图片转换失败，请换一张图片。')), 'image/webp', 0.86,
  ));
}

async function fitImage(blob: Blob, budget: number): Promise<Blob> {
  const bitmap = await createImageBitmap(blob).catch(() => { throw new Error('手机无法读取此图片，请选择可打开的 JPG、PNG 或 WebP 图片。'); });
  let canvas: HTMLCanvasElement | undefined;
  try {
    if (blob.size <= budget) {
      const signature = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
      const ascii = String.fromCharCode(...signature);
      if (blob.type === 'image/png' && ascii.startsWith('\x89PNG\r\n\x1a\n')
        || blob.type === 'image/jpeg' && ascii.startsWith('\xff\xd8\xff')
        || blob.type === 'image/webp' && ascii.startsWith('RIFF') && ascii.endsWith('WEBP')) return blob;
    }
    canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法处理图片，请换一张图片。');
    let scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    for (let attempt = 0; attempt < 8; attempt++) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const out = await encode(canvas);
      if (out.size <= budget) return out;
      scale *= Math.min(0.82, Math.sqrt(budget / out.size) * 0.92);
    }
    throw new Error('图片太大，请裁剪后再试。');
  } finally { if (canvas) { canvas.width = 0; canvas.height = 0; } bitmap.close(); }
}

export async function importDraftImages(origin: string, threadId: string, files: File[], room: number, provider: ProviderId = 'codex'): Promise<DraftImage[]> {
  const limit = provider === 'antigravity' ? maxAntigravityImages : provider === 'claude' ? maxClaudeImages : maxImages;
  if (files.length > room) throw new Error(`每条消息最多添加 ${limit} 张图片。`);
  const images: StoredImage[] = [];
  for (const file of files) {
    if (!file.type.startsWith('image/') || !file.size || file.size > maxSource) throw new Error('请选择不超过 10 MB 的非空图片。');
    // Android pickers may return a temporary content://-backed File. Copy it
    // while the selection is live; IndexedDB stores owned bytes, not that grant.
    const source = await file.arrayBuffer();
    if (source.byteLength !== file.size) throw new Error('没有读到完整图片，请重新选择。');
    const owned = new Blob([source], {type: file.type});
    const blob = await fitImage(owned, imageBudget);
    images.push({ id: crypto.randomUUID(), name: sanitizeImageName(file.name) ?? '图片', size: blob.size,
      origin, threadId, provider, mime: blob.type, bytes: blob === owned ? source : await blob.arrayBuffer(), savedAt: Date.now() });
  }
  await write(store => {
    erase(store, 'savedAt', IDBKeyRange.upperBound(Date.now() - keepMs));
    for (const image of images) store.put(image);
  });
  return images.map(({id, name, size}) => ({id, name, size}));
}

async function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败，请重试。'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(blob);
  });
}

function allocateBudget(images: readonly DraftImage[]): number[] {
  let remaining = imageBudget;
  const allocations = new Array<number>(images.length);
  const ordered = images.map((image, index) => ({ image, index })).sort((a, b) => a.image.size - b.image.size);
  for (const [rank, { image, index }] of ordered.entries()) {
    const share = Math.min(image.size, Math.floor(remaining / (images.length - rank)));
    allocations[index] = share;
    remaining -= share;
  }
  return allocations;
}

export async function imageTurnInput(origin: string, threadId: string, text: string, images: readonly DraftImage[], provider: ProviderId = 'codex') {
  if (images.length > maxImages) throw new Error(`每条消息最多添加 ${maxImages} 张图片。`);
  const allocations = allocateBudget(images);
  const attachments: { url: string }[] = [];
  for (const [index, image] of images.entries()) {
    const raw = await readDraftImage(origin, threadId, image, provider);
    const budget = allocations[index]!;
    const prepared = raw.size <= budget ? raw : await fitImage(raw, budget);
    attachments.push({ url: await dataUrl(prepared) });
  }
  return turnInput(text, attachments);
}

export async function antigravityImageAttachments(
  origin: string,
  conversationId: string,
  images: readonly DraftImage[],
): Promise<AntigravityImageAttachment[]> {
  return encodedAttachments(origin, conversationId, images, 'antigravity', maxAntigravityImages);
}

export async function claudeImageAttachments(origin: string, conversationId: string, images: readonly DraftImage[]) {
  const files = await encodedAttachments(origin, conversationId, images, 'claude', maxClaudeImages);
  return files.map(({ mimeType, data }) => ({ mimeType, data }));
}

async function encodedAttachments(origin: string, conversationId: string, images: readonly DraftImage[],
  provider: 'antigravity' | 'claude', limit: number): Promise<AntigravityImageAttachment[]> {
  if (!images.length) return [];
  if (images.length > limit) throw new Error(`每条消息最多添加 ${limit} 张图片。`);
  const allocations = allocateBudget(images);
  const attachments: AntigravityImageAttachment[] = [];
  let totalBytes = 0;
  let totalBase64 = 0;
  for (const [index, image] of images.entries()) {
    const raw = await readDraftImage(origin, conversationId, image, provider);
    const budget = allocations[index]!;
    const prepared = raw.size <= budget && isAntigravityImageMime(raw.type) ? raw : await fitImage(raw, budget);
    if (!isAntigravityImageMime(prepared.type)) throw new Error('图片格式不支持，请选择 PNG、JPG 或 WebP 图片。');
    totalBytes += prepared.size;
    if (totalBytes > imageBudget) throw new Error('图片总大小超出限制，请减少数量或换小图后重试。');
    const encoded = await dataUrl(prepared);
    const match = antigravityDataUrl.exec(encoded);
    if (!match) throw new Error('图片编码失败，请移除后重新选择。');
    const mimeType = match[1]!.toLowerCase() as AntigravityImageAttachment['mimeType'];
    const data = match[2]!;
    totalBase64 += data.length;
    if (totalBase64 > maxAntigravityBase64) throw new Error('图片总大小超出限制，请减少数量或换小图后重试。');
    const name = sanitizeImageName(image.name);
    attachments.push({ mimeType, data, ...(name ? { name } : {}) });
  }
  return attachments;
}
