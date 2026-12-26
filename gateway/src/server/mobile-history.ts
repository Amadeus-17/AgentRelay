import { fitHistoryPage } from './history-page.js';
import { createHmac, randomBytes } from 'node:crypto';
import type { readThreadHistoryPage } from './thread-history.js';

type Page = Awaited<ReturnType<typeof readThreadHistoryPage>>;
type Picture = { bytes: Buffer; mime: string };
const IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
const prefix = 'C:/__AgentRelayHistory__/';
const inline = /^data:image\/(png|jpe?g|webp|gif|bmp|avif);base64,/i;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Android 0.6.66 already loads localImage separately via /api/local-image.
// These virtual paths are private to this gateway process, never filesystem paths.
export class MobileHistoryImages {
  private readonly key = randomBytes(32);
  private readonly images = new Map<string, Picture>();
  private bytes = 0;

  handles(path: string): boolean {
    return path.startsWith(prefix);
  }

  get(path: string): Picture | undefined {
    const picture = this.images.get(path);
    if (picture) {
      this.images.delete(path);
      this.images.set(path, picture);
    }
    return picture;
  }

  private projectPart(part: unknown): unknown {
    if (!record(part) || part.type !== 'image' || typeof part.url !== 'string' || part.url.length < 128 * 1024) return part;
    const match = inline.exec(part.url);
    if (!match) return part;
    const fmt = match[1]!.toLowerCase().replace('jpg', 'jpeg');
    const src = part.url.slice(match[0].length);
    const invalid = { type: 'text', text: '[图片过大或格式无效，请在电脑查看]' };
    if (src.length > Math.ceil(IMAGE_BYTES / 3) * 4) return invalid;
    const path = prefix + createHmac('sha256', this.key).update(part.url).digest('hex') + '.' + fmt;
    if (!this.get(path)) {
      const bytes = Buffer.from(src, 'base64');
      if (!bytes.length || bytes.length > IMAGE_BYTES || bytes.toString('base64') !== src) return invalid;
      while (this.bytes + bytes.length > IMAGE_CACHE_BYTES || this.images.size >= 512) {
        const oldest = this.images.keys().next().value!;
        this.bytes -= this.images.get(oldest)!.bytes.length;
        this.images.delete(oldest);
      }
      this.images.set(path, { bytes, mime: 'image/' + fmt });
      this.bytes += bytes.length;
    }
    return { type: 'localImage', path };
  }

  project(page: Page): Page {
    return { ...page, items: page.items.map(entry => {
      const item = entry.item;
      if (!record(item) || item.type !== 'userMessage' || !Array.isArray(item.content)) return entry;
      return { ...entry, item: { ...item, content: item.content.map(part => this.projectPart(part)) } };
    }) };
  }
}

// Always obtain a native cursor at the smaller boundary. Slicing an existing
// page but returning its old cursor would silently lose the omitted messages.
export async function mobileHistoryPage(
  read: (size: number) => Promise<Page>, limit: number, media: MobileHistoryImages, contextUsage?: unknown
) {
  return fitHistoryPage(read, limit, source => JSON.stringify({ ...media.project(source), contextUsage }), source => {
    const page = media.project(source);
    // A single oversized item cannot be split by native pagination. Keep
    // its identity, timing and cursor and clearly mark the deferred body.
    const text = '这条记录过大，请在电脑查看完整内容。';
    const items = page.items.map(entry => {
      const item = record(entry.item) ? entry.item : {};
      const base = { type: item.type, id: item.id, detailsDeferred: true };
      const value = item.type === 'userMessage'
        ? { ...base, content: [{ type: 'text', text }] }
        : item.type === 'agentMessage' ? { ...base, text } : { ...base, status: item.status };
      return { turnId: entry.turnId, startedAtMs: entry.startedAtMs, completedAtMs: entry.completedAtMs, item: value };
    });
    return JSON.stringify({ ...page, items, contextUsage, continuationError: text });
  });
}
