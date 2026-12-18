import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertLocalPath, openLocalFile, type OpenedLocalFile } from './file-access.js';

export const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);

export class LocalImages {
  private entries: Record<string, string> = Object.create(null);
  private ready: Promise<void>;
  private pending = new Map<string, Promise<void>>();
  private unavailable = false;
  private capture = Promise.resolve();
  private retainedBytes = 0;
  private retainedFiles = 0;
  private readonly maxImageBytes = 8 * 1024 * 1024;
  private readonly maxTotalBytes = 256 * 1024 * 1024;

  constructor(private readonly directory: string) { this.ready = this.load(); }

  private async load(): Promise<void> {
    try {
      const index = await openLocalFile(path.join(this.directory, 'index.json'));
      try {
        if (index.info.size > 1024 * 1024) throw new Error('Image index too large');
        const entries: unknown = JSON.parse((await index.read(1024 * 1024)).toString('utf8'));
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)
          || !Object.values(entries).every(value => typeof value === 'string'
            && /^[\w-]+\.(?:png|jpg|jpeg|webp|gif|bmp|avif)$/i.test(value))) throw new Error('Invalid image index');
        this.entries = Object.assign(Object.create(null), entries);
      } finally { await index.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.unavailable = true;
        console.warn('[images] Attachment index unavailable; existing data was preserved.');
      }
    }
    const names = await fs.readdir(this.directory).catch(() => [] as string[]);
    const images = names.filter(name => imageExtensions.has(path.extname(name).toLowerCase()));
    this.retainedFiles = images.length;
    if (images.length > 4096) { this.retainedBytes = this.maxTotalBytes; return; }
    const stats = await Promise.all(images.map(name => fs.lstat(path.join(this.directory, name)).catch(() => null)));
    this.retainedBytes = stats.reduce((size, info) => size + (info?.size ?? 0), 0);
  }

  /** Only already observed native/authorized attachments can bypass the source root policy. */
  async recorded(source: string): Promise<OpenedLocalFile | null> {
    assertLocalPath(source);
    await this.ready;
    const name = this.entries[path.resolve(source)];
    if (!name) return null;
    let file: OpenedLocalFile;
    try { file = await openLocalFile(path.join(this.directory, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    if (file.info.size <= this.maxImageBytes) return file;
    await file.close();
    throw new Error('图片超过 8 MiB。');
  }

  /** HTTP callers must supply a policy-authorized descriptor; never reopen its pathname. */
  async open(source: string, authorizeSource: () => Promise<OpenedLocalFile>): Promise<OpenedLocalFile | null> {
    assertLocalPath(source);
    await this.ready;
    const absolute = path.resolve(source);
    if (!imageExtensions.has(path.extname(absolute).toLowerCase())) return null;
    let file: OpenedLocalFile;
    try { file = await authorizeSource(); }
    catch (error) {
      const retained = await this.recorded(source);
      if (retained) return retained;
      if (this.unavailable) throw new Error('附件索引暂不可用，请在主机检查并恢复索引后重启 Remote。');
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try { await this.retain(absolute, file); return file; }
    catch (error) { await file.close(); throw error; }
  }

  private async retain(source: string, file: OpenedLocalFile): Promise<void> {
    if (file.info.size > this.maxImageBytes) throw new Error('图片超过 8 MiB。');
    if (this.unavailable || this.entries[source]) return;
    const existing = this.pending.get(source);
    if (existing) return existing;
    const work = this.capture.then(() => this.copy(source, file)).finally(() => this.pending.delete(source));
    this.capture = work.catch(() => {});
    this.pending.set(source, work);
    return work;
  }

  private async copy(source: string, file: OpenedLocalFile): Promise<void> {
    if (this.entries[source] || this.retainedFiles >= 2048 || this.retainedBytes + file.info.size > this.maxTotalBytes) return;
    const name = `${randomUUID()}${path.extname(source).toLowerCase()}`;
    const next = { ...this.entries, [source]: name };
    const serialized = JSON.stringify(next);
    if (Buffer.byteLength(serialized) > 1024 * 1024) return;
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const destination = path.join(this.directory, name);
    const output = await fs.open(destination, 'wx', 0o600);
    try { await file.copyTo(output, this.maxImageBytes); await output.sync(); }
    catch (error) { await output.close(); await fs.unlink(destination).catch(() => {}); throw error; }
    await output.close();
    this.retainedFiles++;
    this.retainedBytes += file.info.size;
    this.entries[source] = name;
    const temporary = path.join(this.directory, `.index-${randomUUID()}.tmp`);
    try {
      const index = await fs.open(temporary, 'wx', 0o600);
      try { await index.writeFile(serialized); await index.sync(); } finally { await index.close(); }
      await fs.rename(temporary, path.join(this.directory, 'index.json'));
    } finally { await fs.unlink(temporary).catch(() => {}); }
  }

  async remember(item: unknown): Promise<void> {
    const message = item as { type?: string; content?: Array<{ type: string; path?: string }> } | null;
    if (message?.type !== 'userMessage' || !Array.isArray(message.content)) return;
    await this.ready;
    await Promise.all(message.content.filter(part => part.type === 'localImage' && part.path).map(async part => {
      const source = part.path!;
      assertLocalPath(source);
      if (!imageExtensions.has(path.extname(source).toLowerCase())) return;
      let file: OpenedLocalFile;
      try { file = await openLocalFile(source); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
      try { await this.retain(path.resolve(source), file); } finally { await file.close(); }
    }));
  }
}
