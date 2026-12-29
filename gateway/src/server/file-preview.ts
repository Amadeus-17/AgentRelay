import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { PreviewFile } from '../shared/file-preview.js';
import { normalizePreviewPath, previewContentUrl } from '../shared/file-preview.js';
import { OfficePreviews, OfficePreviewError, officeExtensions } from './office-preview.js';
import { DocumentPageRenderer } from './document-pages.js';
import { previewRevision, previewWatchRouter } from './preview-watch.js';
import { safePreviewResource, previewPolicy } from '../shared/preview-security.js';

const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const images = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.svg']);
const downloadMimeByExt: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
};

export async function readPreviewFile(requestedPath: string): Promise<PreviewFile> {
  requestedPath = normalizePreviewPath(requestedPath);
  if (!path.isAbsolute(requestedPath)) throw new Error('An absolute file path is required.');
  const filePath = path.resolve(requestedPath);
  const info = await fs.stat(filePath);
  if (!info.isFile()) throw new Error('The selected path is not a file.');
  const extension = path.extname(filePath).toLowerCase();
  const result: PreviewFile = { path: filePath, name: path.basename(filePath), kind: 'text',
    contentUrl: previewContentUrl(filePath), revision: previewRevision(info), truncated: false };
  if (images.has(extension)) return { ...result, kind: 'image' };
  if (extension === '.pdf') return { ...result, kind: 'pdf' };
  if (officeExtensions.has(extension)) return { ...result, kind: 'office',
    previewUrl: `/api/file-preview/document?${new URLSearchParams({ path: filePath })}` };
  const file = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(info.size, MAX_TEXT_BYTES));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (buffer.subarray(0, Math.min(bytesRead, 8192)).includes(0)) return { ...result, kind: 'binary' };
    const text = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
    return { ...result, text, truncated: info.size > bytesRead,
      kind: ['.md', '.markdown', '.mdx'].includes(extension) ? 'markdown'
        : ['.html', '.htm'].includes(extension) ? 'html' : 'text' };
  } finally { await file.close(); }
}

export function filePreviewRouter(authenticate: RequestHandler, office = new OfficePreviews(),
  authorized: (req: Request) => boolean = () => true, pages = new DocumentPageRenderer(office)): Router {
  const router = Router();
  const grants = new Map<string, { directory: string; document: string; expires: number }>();
  const sendContent = (res: Response, filePath: string, resourceUrl?: string) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy',
      `sandbox allow-scripts; frame-ancestors 'self'; ${previewPolicy(resourceUrl)}`);
    res.sendFile(filePath, { dotfiles: 'allow' });
  };
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  // Opaque-origin scripts must never receive a general directory-reading token.
  // Only the chosen document and non-sensitive static resources are accessible.
  router.get('/render/:grant/*relativePath', async (req, res) => {
    const grant = grants.get(String(req.params.grant));
    if (!grant || grant.expires <= Date.now()) { res.sendStatus(401); return; }
    const parts = req.params.relativePath;
    const relative = Array.isArray(parts) ? parts.join('/') : parts ?? '';
    const filePath = path.resolve(grant.directory, relative);
    const within = path.relative(grant.directory, filePath);
    if (within === '..' || within.startsWith(`..${path.sep}`) || path.isAbsolute(within)) { res.sendStatus(403); return; }
    if (within !== grant.document && !safePreviewResource(within)) { res.sendStatus(403); return; }
    const realPath = await fs.realpath(filePath).catch(() => null);
    if (!realPath) { res.sendStatus(404); return; }
    const realRelative = path.relative(grant.directory, realPath);
    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      res.sendStatus(403); return;
    }
    if (realRelative !== grant.document && !safePreviewResource(realRelative)) { res.sendStatus(403); return; }
    const info = await fs.stat(realPath).catch(() => null);
    if (!info?.isFile()) { res.sendStatus(404); return; }
    res.setHeader('Access-Control-Allow-Origin', 'null');
    sendContent(res, realPath, `${req.protocol}://${req.get('host')}${req.baseUrl}${req.path}`);
  });
  router.use(authenticate);
  router.use(previewWatchRouter(authorized));
  router.get(['/pages', '/page'], async (req, res) => {
    const requested = normalizePreviewPath(typeof req.query.path === 'string' ? req.query.path : '');
    try {
      if (/^\/pages\/?$/i.test(req.path)) {
        const info = await pages.info(requested);
        if (!res.destroyed) res.json(info);
        return;
      }
      const { page, width, revision } = req.query;
      const number = typeof page === 'string' && /^\d+$/.test(page) ? Number(page) : NaN;
      const image = await pages.renderPage(requested, number, typeof width === 'string' ? Number(width) : undefined,
        typeof revision === 'string' ? revision : undefined);
      if (!res.destroyed) res.set('X-Content-Type-Options', 'nosniff').type(image.mime).send(image.data);
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof OfficePreviewError) res.status(error.status).json({ error: error.message });
      else if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        res.status(404).json({ error: '电脑上找不到此文档。' });
      } else res.status(422).json({ error: '电脑无法读取此文档，请检查文件或权限。' });
    }
  });
  router.get('/document', async (req, res) => {
    try {
      const pdf = await office.read(normalizePreviewPath(typeof req.query.path === 'string' ? req.query.path : ''));
      if (res.destroyed) return;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', 'inline; filename="preview.pdf"');
      res.send(pdf);
    } catch (error) {
      if (res.destroyed) return;
      res.status(error instanceof OfficePreviewError ? error.status
        : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 422)
        .json({ error: error instanceof OfficePreviewError ? error.message : '文档预览失败，请下载原文件或刷新重试。' });
    }
  });
  router.get('/', async (req, res) => {
    const requestedPath = normalizePreviewPath(typeof req.query.path === 'string' ? req.query.path : '');
    if (!requestedPath || !path.isAbsolute(requestedPath)) {
      res.status(400).json({ error: 'An absolute file path is required.' }); return;
    }
    try {
      const result = await readPreviewFile(requestedPath);
      if (result.kind === 'html') {
        for (const [key, grant] of grants) if (grant.expires <= Date.now()) grants.delete(key);
        const key = randomUUID();
        if (grants.size >= 500) grants.delete(grants.keys().next().value!);
        grants.set(key, { directory: await fs.realpath(path.dirname(result.path)),
          document: path.basename(result.path), expires: Date.now() + 15 * 60_000 });
        result.previewUrl = `/api/file-preview/render/${key}/${encodeURIComponent(result.name)}`;
      }
      res.json(result);
    }
    catch (error) {
      res.status((error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 400)
        .json({ error: (error as Error).message });
    }
  });
  router.get('/download', async (req, res) => {
    const requestedPath = normalizePreviewPath(typeof req.query.path === 'string' ? req.query.path : '');
    if (!requestedPath || !path.isAbsolute(requestedPath)) {
      res.status(400).json({ error: '需要提供电脑上的绝对文件路径。' }); return;
    }
    const filePath = path.resolve(requestedPath);
    const info = await fs.stat(filePath).catch(() => null);
    if (!info?.isFile()) { res.status(404).json({ error: '电脑上找不到该文件。' }); return; }
    if (info.size > MAX_DOWNLOAD_BYTES) {
      res.status(413).json({ error: '单个文件超过 200 MB 上限，请在电脑端直接拷贝。' }); return;
    }
    const name = path.basename(filePath);
    const ext = path.extname(name).toLowerCase();
    const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
    res.setHeader('Content-Type', downloadMimeByExt[ext] ?? 'application/octet-stream');
    res.setHeader('Content-Length', String(info.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    const stream = createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).json({ error: '读取文件失败。' });
      else res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
  router.get('/content/*filePath', async (req, res) => {
    const parts = req.params.filePath;
    const requestedPath = normalizePreviewPath((Array.isArray(parts) ? parts.join('/') : parts) ?? '');
    if (!requestedPath || !path.isAbsolute(requestedPath)) {
      res.status(400).json({ error: 'An absolute file path is required.' }); return;
    }
    const filePath = path.resolve(requestedPath);
    const info = await fs.stat(filePath).catch(() => null);
    if (!info?.isFile()) { res.status(404).json({ error: 'File was not found.' }); return; }
    sendContent(res, filePath);
  });
  return router;
}
