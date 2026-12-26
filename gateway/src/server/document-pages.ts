import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_BYTES, officeExtensions, OfficePreviewError, OfficePreviews, officeProcessEnvironment } from './office-preview.js';
import { previewRevision } from './preview-watch.js';

export const pagedDocumentExtensions = new Set(['.pdf', ...officeExtensions]);
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_CACHE_BYTES = 48 * 1024 * 1024;
const IDLE_MS = 5 * 60_000;
const invalidPage = () => new OfficePreviewError('页码无效或超出文档范围。', 400);
const unavailable = () => new OfficePreviewError('电脑上的 Python 或 PyMuPDF 不可用，无法生成文档预览。', 503);

// One binary response: a big-endian page count followed by optional image bytes.
const script = `
import io, sys
try:
    import fitz
    fitz.TOOLS.mupdf_display_errors(False)
    fitz.TOOLS.mupdf_display_warnings(False)
except Exception:
    sys.exit(3)

source, page, width = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
doc = fitz.open(source) if source else fitz.open(stream=sys.stdin.buffer.read(), filetype='pdf')
if doc.needs_pass:
    sys.exit(2)
count = doc.page_count
sys.stdout.buffer.write(count.to_bytes(4, 'big'))
if 1 <= page <= count <= 500:
    p = doc[page - 1]
    scale = min(width / p.rect.width, 4096 / p.rect.height)
    pix = p.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
    try:
        from PIL import Image
        img = Image.frombytes('RGB', [pix.width, pix.height], pix.samples)
        buf = io.BytesIO()
        img.save(buf, format='WEBP', quality=85)
        data = buf.getvalue()
    except Exception:
        data = pix.tobytes('png')
    sys.stdout.buffer.write(data)
`;

type RenderPdf = (source: string | Buffer, page: number, width: number) => Promise<{ pageCount: number; data?: Buffer }>;

const renderWithPython: RenderPdf = (source, page, width) => new Promise((resolve, reject) => {
  const child = spawn('python', ['-c', script, typeof source === 'string' ? source : '', String(page), String(width)], {
    windowsHide: true, env: officeProcessEnvironment(), stdio: ['pipe', 'pipe', 'ignore']
  });
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => {
    child.kill();
    reject(new OfficePreviewError('文档页面渲染超时，请稍后重试。'));
  }, 20_000);
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES + 4) {
      child.kill();
      reject(new OfficePreviewError('预览图片超过 6 MiB，请降低分辨率。', 413));
    } else chunks.push(chunk);
  });
  child.once('error', () => { clearTimeout(timer); reject(unavailable()); });
  child.once('close', code => {
    clearTimeout(timer);
    if (code === 3 || code === 9009) return reject(unavailable());
    if (code !== 0 || size < 4) return reject(new OfficePreviewError('文档可能已加密或损坏，无法预览。'));
    const result = Buffer.concat(chunks);
    resolve({ pageCount: result.readUInt32BE(), data: result.subarray(4) });
  });
  // An unavailable interpreter may exit before consuming the PDF. Report its exit status above.
  child.stdin.on('error', () => {});
  child.stdin.end(Buffer.isBuffer(source) ? source : undefined);
});

export class DocumentPageRenderer {
  private cache = new Map<string, { pdf: Buffer; expires: number }>();
  private active = 0;

  constructor(private readonly office: OfficePreviews, private readonly renderPdf: RenderPdf = renderWithPython) {}

  private async converted(realPath: string, key: string) {
    const now = Date.now();
    for (const [id, entry] of this.cache) if (entry.expires <= now) this.cache.delete(id);
    const pdf = this.cache.get(key)?.pdf ?? await this.office.read(realPath);
    this.cache.delete(key);
    this.cache.set(key, { pdf, expires: Date.now() + IDLE_MS });
    let bytes = [...this.cache.values()].reduce((total, entry) => total + entry.pdf.length, 0);
    for (const [id, entry] of this.cache) {
      if (this.cache.size <= 4 && bytes <= MAX_CACHE_BYTES) break;
      this.cache.delete(id);
      bytes -= entry.pdf.length;
    }
    return pdf;
  }

  private async render(requestedPath: string, page: number, width: number, expectedRevision?: string) {
    const ext = path.extname(requestedPath).toLowerCase();
    if (!path.isAbsolute(requestedPath) || !pagedDocumentExtensions.has(ext) ||
        /[\x00-\x1f]|^[\\/]{2}|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(requestedPath) ||
        (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(requestedPath) || requestedPath.slice(2).includes(':')))) {
      throw new OfficePreviewError('文档路径或格式无效。', 400);
    }
    const realPath = await fs.realpath(requestedPath);
    if (path.extname(realPath).toLowerCase() !== ext) throw new OfficePreviewError('文档扩展名不匹配。', 400);
    const info = await fs.stat(realPath);
    if (!info.isFile()) throw new OfficePreviewError('文档不存在。', 404);
    if (info.size > MAX_BYTES) throw new OfficePreviewError('文档超过 32 MiB，无法预览。', 413);
    const revision = previewRevision(info);
    if (expectedRevision && expectedRevision !== revision) {
      throw new OfficePreviewError('电脑上的文档已更新，请重试以加载最新版本。', 409);
    }
    let source: string | Buffer = realPath;
    if (ext === '.pdf') {
      const file = await fs.open(realPath, 'r');
      try {
        const header = Buffer.alloc(5);
        await file.read(header, 0, 5, 0);
        if (!header.equals(Buffer.from('%PDF-'))) throw new OfficePreviewError('PDF 文件格式错误或已损坏。');
      } finally { await file.close(); }
    } else {
      source = await this.converted(realPath, JSON.stringify([realPath, info.size, info.mtimeMs, info.ctimeMs]));
    }

    if (this.active >= 4) throw new OfficePreviewError('文档预览繁忙，请稍后重试。', 429);
    this.active++;
    try {
      const { pageCount, data } = await this.renderPdf(source, page, width);
      if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 500) {
        throw new OfficePreviewError('仅支持预览 1 至 500 页的文档。');
      }
      if (page > pageCount) throw invalidPage();
      const kind = ext === '.pdf' ? 'pdf' as const : 'office' as const;
      return { meta: { path: realPath, name: path.basename(realPath), kind, pageCount, revision }, data };
    } finally { this.active--; }
  }

  async info(requestedPath: string) {
    return (await this.render(requestedPath, 0, 1280)).meta;
  }

  async renderPage(requestedPath: string, page: number, width = 1280, revision?: string) {
    if (!Number.isInteger(page) || page < 1 || page > 500) throw invalidPage();
    const target = Number.isFinite(width) ? Math.min(1800, Math.max(480, Math.round(width))) : 1280;
    const { meta: { pageCount }, data } = await this.render(requestedPath, page, target, revision);
    if (data?.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
      return { mime: 'image/webp' as const, data, pageCount };
    }
    if (data?.toString('latin1', 0, 4) === '\x89PNG') return { mime: 'image/png' as const, data, pageCount };
    throw new OfficePreviewError('文档页面图像无效，请重试。');
  }
}
