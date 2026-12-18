import { createHash } from 'node:crypto';
import { parseAntigravityImages, type AntigravityImageAttachment } from './operations.js';
import { uuid } from './state.js';

export class AntigravityImageStoreError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'AntigravityImageStoreError';
  }
}

interface StoredImage {
  attachment: AntigravityImageAttachment;
  sha256: string;
  bytes: number;
  expiresAt: number;
}

const TTL_MS = 30 * 60_000;
const MAX_ENTRIES = 64;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_IMAGES_PER_REQUEST = 8;

export class AntigravityImageStore {
  private readonly entries = new Map<string, StoredImage>();
  private totalBytes = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  private evictExpired(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(id);
        this.totalBytes -= entry.bytes;
      }
    }
  }

  put(rawImageId: string, rawBody: unknown): {
    imageId: string;
    mimeType: AntigravityImageAttachment['mimeType'];
    bytes: number;
    duplicate: boolean;
  } {
    if (typeof rawImageId !== 'string' || !uuid.test(rawImageId)) {
      throw new AntigravityImageStoreError(400, 'invalid_request', '图片标识无效。');
    }
    const imageId = rawImageId.toLowerCase();
    let attachment: AntigravityImageAttachment;
    try {
      const parsed = parseAntigravityImages([rawBody]);
      if (!parsed?.[0]) throw new Error('invalid');
      attachment = parsed[0];
    } catch {
      throw new AntigravityImageStoreError(422, 'invalid_request', '图片附件格式无效或超过大小限制。');
    }
    const sha256 = createHash('sha256')
      .update(attachment.mimeType)
      .update('\0')
      .update(attachment.data)
      .update('\0')
      .update(attachment.name ?? '')
      .digest('hex');
    const bytes = Buffer.byteLength(attachment.data, 'utf8');
    const now = this.clock();
    this.evictExpired(now);

    const existing = this.entries.get(imageId);
    if (existing) {
      if (existing.sha256 !== sha256 || existing.attachment.mimeType !== attachment.mimeType) {
        throw new AntigravityImageStoreError(409, 'operation_conflict', '该图片标识已用于不同的图片内容。');
      }
      // Refresh LRU order and TTL on idempotent re-upload.
      this.entries.delete(imageId);
      existing.expiresAt = now + TTL_MS;
      this.entries.set(imageId, existing);
      return { imageId, mimeType: existing.attachment.mimeType, bytes: existing.bytes, duplicate: true };
    }

    while (this.entries.size >= MAX_ENTRIES || (this.entries.size > 0 && this.totalBytes + bytes > MAX_TOTAL_BYTES)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
    }

    this.entries.set(imageId, { attachment, sha256, bytes, expiresAt: now + TTL_MS });
    this.totalBytes += bytes;
    return { imageId, mimeType: attachment.mimeType, bytes, duplicate: false };
  }

  resolve(rawImageIds: unknown): AntigravityImageAttachment[] {
    if (!Array.isArray(rawImageIds) || rawImageIds.length < 1 || rawImageIds.length > MAX_IMAGES_PER_REQUEST) {
      throw new AntigravityImageStoreError(422, 'invalid_request', '图片附件标识无效。');
    }
    const now = this.clock();
    this.evictExpired(now);
    const resolved: AntigravityImageAttachment[] = [];
    for (const rawId of rawImageIds) {
      if (typeof rawId !== 'string' || !uuid.test(rawId)) {
        throw new AntigravityImageStoreError(422, 'invalid_request', '图片附件标识无效。');
      }
      const imageId = rawId.toLowerCase();
      const entry = this.entries.get(imageId);
      if (!entry) {
        throw new AntigravityImageStoreError(409, 'image_expired', '图片附件缓存已过期，请重新发送。');
      }
      entry.expiresAt = now + TTL_MS;
      resolved.push(entry.attachment);
    }
    try {
      const validated = parseAntigravityImages(resolved);
      if (!validated?.length) throw new Error('invalid');
      return validated;
    } catch {
      throw new AntigravityImageStoreError(422, 'invalid_request', '图片附件格式无效或超过大小限制。');
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}
