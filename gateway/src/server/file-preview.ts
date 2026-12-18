import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { PreviewFile } from '../shared/file-preview.js';
import { normalizePreviewPath, previewContentUrl } from '../shared/file-preview.js';
import { OfficePreviews, OfficePreviewError, officeExtensions } from './office-preview.js';
import { previewRevision, previewWatchRouter } from './preview-watch.js';
import { safePreviewResource, previewPolicy } from '../shared/preview-security.js';
import { FileAccessError, openLocalFile, type FileAccessPolicy, type OpenedLocalFile } from './file-access.js';

const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_OFFICE_BYTES = 32 * 1024 * 1024;
const images = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.svg']);

/** A string is for trusted local callers/tests; HTTP always supplies a policy-opened handle. */
export async function readPreviewFile(source: string | OpenedLocalFile): Promise<PreviewFile> {
  const file = typeof source === 'string' ? await openLocalFile(normalizePreviewPath(source)) : source;
  try {
    const filePath = file.path, info = file.info;
    const extension = path.extname(filePath).toLowerCase();
    const result: PreviewFile = { path: filePath, name: path.basename(filePath), kind: 'text',
      contentUrl: previewContentUrl(filePath), revision: previewRevision(info), truncated: false };
    if (images.has(extension)) return { ...result, kind: 'image' };
    if (extension === '.pdf') return { ...result, kind: 'pdf' };
    if (officeExtensions.has(extension)) return { ...result, kind: 'office',
      previewUrl: `/api/file-preview/document?${new URLSearchParams({ path: filePath })}` };
    const buffer = await file.read(MAX_TEXT_BYTES);
    if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) return { ...result, kind: 'binary' };
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
    return { ...result, text, truncated: info.size > buffer.length,
      kind: ['.md', '.markdown', '.mdx'].includes(extension) ? 'markdown'
        : ['.html', '.htm'].includes(extension) ? 'html' : 'text' };
  } finally { if (typeof source === 'string') await file.close(); }
}

/** Stream the already authorized descriptor, including PDF byte ranges. Takes ownership. */
export async function sendOpenedFile(req: Request, res: Response, file: OpenedLocalFile, resourceUrl?: string, plainHtml = false): Promise<void> {
  let stream: ReturnType<OpenedLocalFile['handle']['createReadStream']> | undefined;
  try {
    if (res.destroyed) return;
    const size = file.info.size;
    let start = 0, end = size - 1;
    const extension = path.extname(file.path).toLowerCase();
    res.type(plainHtml && ['.htm', '.html'].includes(extension) ? 'text/plain' : extension);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', `sandbox allow-scripts; frame-ancestors 'self'; ${previewPolicy(resourceUrl)}`);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Last-Modified', file.info.mtime.toUTCString());
    const range = req.get('range');
    // If-Range validators are not retained for no-store previews; send a complete response.
    if (range && !req.get('if-range')) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      let valid = !!match && !!(match[1] || match[2]) && size > 0;
      if (match && valid) {
        if (!match[1]) {
          const suffix = Number(match[2]);
          valid = Number.isSafeInteger(suffix) && suffix > 0;
          start = Math.max(0, size - suffix);
        } else {
          start = Number(match[1]); end = match[2] ? Number(match[2]) : size - 1;
          valid = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start < size && end >= start;
          end = Math.min(end, size - 1);
        }
      }
      if (!valid) { res.status(416).set('Content-Range', `bytes */${size}`).end(); return; }
      res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.setHeader('Content-Length', String(size ? end - start + 1 : 0));
    if (req.method === 'HEAD' || !size) { res.end(); return; }
    stream = file.handle.createReadStream({ autoClose: false, start, end });
    await pipeline(stream, res);
  } finally {
    stream?.destroy();
    await file.close();
  }
}

type PreviewAccess = Pick<FileAccessPolicy, 'authorize' | 'open'>;
const unavailable = async (): Promise<never> => { throw new FileAccessError('未配置文件预览范围。'); };

export function filePreviewRouter(authenticate: RequestHandler, office = new OfficePreviews(),
  authorized: (req: Request) => boolean = () => true,
  files: PreviewAccess = { authorize: unavailable, open: unavailable },
  grantAuthority: (req: Request) => () => boolean = req => () => authorized(req),
  phone?: { matches: (req: Request) => boolean; files: PreviewAccess },
  trustedOrigin?: (req: Request) => string | undefined): Router {
  const router = Router();
  const grants = new Map<string, { directory: string; document: string; expires: number; valid: () => boolean }>();
  const officePending = new Map<string, Promise<Buffer>>();
  const fileScope = (req: Request) => phone?.matches(req) ? phone.files : files;
  const renderOffice = (file: OpenedLocalFile): Promise<Buffer> => {
    const extension = path.extname(file.path).toLowerCase();
    if (!officeExtensions.has(extension)) throw new OfficePreviewError('不支持此文档格式。', 400);
    if (file.info.size > MAX_OFFICE_BYTES) throw new OfficePreviewError('文档超过 32 MiB，请下载原文件。', 413);
    const key = `${file.path}:${file.snapshotKey}`;
    const existing = officePending.get(key);
    if (existing) return existing;
    if (officePending.size >= 3) throw new OfficePreviewError('文档预览繁忙，请稍后重试。', 429);
    const work = (async () => {
      // LibreOffice requires a path. It gets only this private snapshot, never the
      // original workspace path checked earlier. Retain no completed source copy.
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-remote-preview-snapshot-'));
      try {
        await fs.chmod(directory, 0o700);
        const snapshot = path.join(directory, path.basename(file.path));
        const output = await fs.open(snapshot, 'wx', 0o600);
        try { await file.copyTo(output, MAX_OFFICE_BYTES); } finally { await output.close(); }
        return await office.read(snapshot);
      } finally { await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }); }
    })().finally(() => officePending.delete(key));
    officePending.set(key, work);
    return work;
  };
  const fail = (res: Response, error: unknown, fallback = 400) => {
    if (res.destroyed) return;
    if (res.headersSent) { res.destroy(); return; }
    res.status(error instanceof FileAccessError ? 403 : error instanceof OfficePreviewError ? error.status
      : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : fallback)
      .json({ error: error instanceof FileAccessError || error instanceof OfficePreviewError ? error.message : '文件不可用，请刷新重试。' });
  };
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.get('/render/:grant/*relativePath', async (req, res) => {
    const grant = grants.get(String(req.params.grant));
    if (!grant || grant.expires <= Date.now() || !grant.valid()) {
      grants.delete(String(req.params.grant)); res.sendStatus(401); return;
    }
    const parts = req.params.relativePath;
    const filePath = path.resolve(grant.directory, Array.isArray(parts) ? parts.join('/') : parts ?? '');
    const permitted = (target: string) => {
      const within = path.relative(grant.directory, target);
      return within !== '..' && !within.startsWith(`..${path.sep}`) && !path.isAbsolute(within)
        && (within === grant.document || safePreviewResource(within));
    };
    if (!permitted(filePath)) { res.sendStatus(403); return; }
    let file: OpenedLocalFile | undefined;
    try {
      file = await files.open(filePath);
      if (!permitted(file.path)) { res.sendStatus(403); return; }
      if (!grant.valid()) { res.sendStatus(401); return; }
      res.setHeader('Access-Control-Allow-Origin', 'null');
      const origin = trustedOrigin?.(req);
      await sendOpenedFile(req, res, file, origin && `${origin}/api/file-preview/render/${req.params.grant}/`);
    } catch (error) { fail(res, error); }
    finally { await file?.close(); }
  });
  router.use(authenticate);
  router.use(async (req, res, next) => {
    try {
      const parts = req.path.startsWith('/content/') ? req.path.slice('/content/'.length) : undefined;
      const requested = normalizePreviewPath(parts === undefined ? (typeof req.query.path === 'string' ? req.query.path : '') : decodeURIComponent(parts));
      if (!requested || !path.isAbsolute(requested)) { res.status(400).json({ error: 'An absolute file path is required.' }); return; }
      res.locals.previewPath = requested;
      // A watch publishes revisions only. All content reads below open a fresh
      // authorized descriptor instead of reusing this pathname-only permission.
      if (req.path === '/watch') await fileScope(req).authorize(requested, true);
      next();
    } catch (error) { fail(res, error); }
  });
  router.use(previewWatchRouter(authorized, (requested, missing, req) => fileScope(req).authorize(requested, missing)));
  router.get('/document', async (req, res) => {
    let file: OpenedLocalFile | undefined;
    try {
      file = await fileScope(req).open(res.locals.previewPath as string);
      const pdf = await renderOffice(file);
      if (res.destroyed) return;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', 'inline; filename="preview.pdf"');
      res.send(pdf);
    } catch (error) { fail(res, error, 422); }
    finally { await file?.close(); }
  });
  router.get('/', async (req, res) => {
    let file: OpenedLocalFile | undefined;
    try {
      file = await fileScope(req).open(res.locals.previewPath as string);
      const result = await readPreviewFile(file);
      if (result.kind === 'html' && phone?.matches(req)) result.kind = 'text';
      if (result.kind === 'html') {
        for (const [key, grant] of grants) if (grant.expires <= Date.now()) grants.delete(key);
        const key = randomUUID();
        if (grants.size >= 500) grants.delete(grants.keys().next().value!);
        grants.set(key, { directory: path.dirname(file.path), document: path.basename(file.path),
          expires: Date.now() + 15 * 60_000, valid: grantAuthority(req) });
        result.previewUrl = `/api/file-preview/render/${key}/${encodeURIComponent(result.name)}`;
      }
      if (!res.destroyed) res.json(result);
    } catch (error) { fail(res, error); }
    finally { await file?.close(); }
  });
  router.get('/content/*filePath', async (req, res) => {
    let file: OpenedLocalFile | undefined;
    try {
      file = await fileScope(req).open(res.locals.previewPath as string);
      await sendOpenedFile(req, res, file, undefined, phone?.matches(req));
    } catch (error) { fail(res, error); }
    finally { await file?.close(); }
  });
  return router;
}
