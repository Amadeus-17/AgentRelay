import { turnInput } from '../../gateway/src/client/slash-commands';
import type { ConversationRef, ProviderId } from './conversation-ref';

export interface DraftImage { id: string; name: string; size: number }
interface StoredImage extends DraftImage {
  origin: string;
  threadId: string;
  provider?: ProviderId;
  bytes: ArrayBuffer;
  mime: string;
  savedAt: number;
  sanitized: true;
}

function belongsTo(item: Partial<StoredImage>, origin: string, threadId: string, provider: ProviderId) {
  return item.origin === origin && item.threadId === threadId && (item.provider ?? 'codex') === provider;
}
export const maxImages = 20;
export const imageLimit = (provider: ProviderId) => provider === 'chatgpt' ? 4 : maxImages;
const maxSource = 10 * 1024 * 1024;
// Leave space for the prompt, RPC envelope and the native 1 MiB event path.
const imageBudget = 600 * 1024;
const keepMs = 24 * 60 * 60 * 1000;
let opening: Promise<IDBDatabase> | undefined;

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

function pruneExpired() {
  void write(store => erase(store, 'savedAt', IDBKeyRange.upperBound(Date.now() - keepMs))).catch(() => {});
}

if (typeof window !== 'undefined' && typeof indexedDB !== 'undefined') {
  pruneExpired();
  window.addEventListener('pageshow', pruneExpired);
  window.setInterval(pruneExpired, 60 * 60 * 1000);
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

export function migrateDraftImages(previous: string, origin: string, conversations: Set<string>) {
  return write(store => {
    const query = store.index('origin').openCursor(IDBKeyRange.only(previous));
    query.onsuccess = () => {
      const cursor = query.result;
      if (!cursor) return;
      const image = cursor.value as StoredImage;
      if (conversations.has(JSON.stringify([image.provider ?? 'codex', image.threadId]))) {
        cursor.update({ ...image, origin });
      }
      cursor.continue();
    };
  });
}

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
      if (!item || !item.savedAt || item.savedAt <= Date.now() - keepMs) return reject(new Error('草稿中的图片文件已不存在，请移除后重新选择。'));
      if (!belongsTo(item, origin, threadId, provider)) return reject(new Error('图片草稿与当前对话不匹配，请重新选择。'));
      // Older versions could store original photos, even when backed by bytes.
      const safe = (blob: Blob) => resolve(item.sanitized ? blob : fitImage(blob, imageBudget));
      if (item.bytes?.byteLength === image.size && item.mime) return safe(new Blob([item.bytes], {type: item.mime}));
      // Drafts created before byte-backed storage may still contain a readable Blob.
      if (item.blob?.size === image.size) return safe(item.blob);
      reject(new Error('草稿中的图片内容不完整，请移除后重新选择。'));
    };
  });
}

function encode(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) return resolve(blob);
      canvas.toBlob(png => png ? resolve(png) : reject(new Error('图片转换失败，请换一张图片。')), 'image/png');
    }, 'image/webp', 0.86);
  });
}

async function fitImage(blob: Blob, budget: number): Promise<Blob> {
  const bitmap = await createImageBitmap(blob).catch(() => { throw new Error('手机无法读取此图片，请选择可打开的 JPG、PNG 或 WebP 图片。'); });
  try {
    // Only decoded pixels may cross the storage or network boundary.
    const canvas = document.createElement('canvas');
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
  } finally { bitmap.close(); }
}

export async function importDraftImages(origin: string, threadId: string, files: File[], room: number, provider: ProviderId = 'codex'): Promise<DraftImage[]> {
  if (files.length > Math.min(room, imageLimit(provider))) throw new Error(`每条消息最多添加 ${imageLimit(provider)} 张图片。`);
  const images: StoredImage[] = [];
  for (const file of files) {
    if (!file.type.startsWith('image/') || !file.size || file.size > maxSource) throw new Error('请选择不超过 10 MB 的非空图片。');
    // Android pickers may return a temporary content://-backed File. Copy it
    // while the selection is live; IndexedDB stores owned bytes, not that grant.
    const source = await file.arrayBuffer();
    if (source.byteLength !== file.size) throw new Error('没有读到完整图片，请重新选择。');
    const owned = new Blob([source], {type: file.type});
    const blob = await fitImage(owned, imageBudget);
    images.push({ id: crypto.randomUUID(), name: file.name.slice(0, 180) || '图片', size: blob.size,
      origin, threadId, provider, mime: blob.type, sanitized: true, bytes: await blob.arrayBuffer(), savedAt: Date.now() });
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

export async function prepareUploadImages(origin: string, threadId: string, images: readonly DraftImage[], provider: ProviderId = 'codex') {
  if (images.length > imageLimit(provider)) throw new Error(`每条消息最多添加 ${imageLimit(provider)} 张图片。`);
  let remaining = imageBudget;
  const allocations = new Map<string, number>();
  for (const [index, image] of [...images].sort((a, b) => a.size - b.size).entries()) {
    const share = Math.min(image.size, Math.floor(remaining / (images.length - index)));
    allocations.set(image.id, share);
    remaining -= share;
  }
  const attachments: { name: string; mime: string; dataUrl: string }[] = [];
  for (const image of images) {
    const raw = await readDraftImage(origin, threadId, image, provider);
    const budget = allocations.get(image.id)!;
    const prepared = raw.size <= budget ? raw : await fitImage(raw, budget);
    attachments.push({ name: image.name, mime: prepared.type, dataUrl: await dataUrl(prepared) });
  }
  return attachments;
}

export async function imageTurnInput(origin: string, threadId: string, text: string, images: readonly DraftImage[], provider: ProviderId = 'codex') {
  const attachments = await prepareUploadImages(origin, threadId, images, provider);
  return turnInput(text, attachments.map(({ dataUrl }) => ({ url: dataUrl })));
}
