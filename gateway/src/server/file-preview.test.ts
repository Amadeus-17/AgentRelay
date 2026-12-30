import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { filePreviewRouter, readPreviewFile } from './file-preview.js';
import { FileAccessPolicy } from './file-access.js';
import { OfficePreviews, OfficePreviewError } from './office-preview.js';
import { DocumentPageRenderer } from './document-pages.js';

// Use Node's HTTP client: an OS-assigned test port can be on Fetch's blocked-port list.
function request(url: string | URL, options: { headers?: Record<string, string> } = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    http.get(url, options, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), {
        status: response.statusCode ?? 500,
        headers: Object.fromEntries(Object.entries(response.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      })));
      response.on('error', reject);
    }).on('error', reject);
  });
}

describe('authenticated local previews', () => {
  let directory: string;
  let server: http.Server;
  let origin: string;
  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-preview-'));
    await fs.writeFile(path.join(directory, 'report.md'),
      '# Result\n\n**Compiled** [State](./status.json)\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```ts\nconst ready = true;\n```\n', 'utf8');
    await fs.writeFile(path.join(directory, 'status.json'), '{"ready":true}', 'utf8');
    await fs.writeFile(path.join(directory, 'style.css'), 'h1 { color: black; }', 'utf8');
    await fs.writeFile(path.join(directory, '.env'), 'SYNTHETIC_SECRET=private', 'utf8');
    await fs.writeFile(path.join(directory, 'page.html'), '<!doctype html><h1>Preview</h1>', 'utf8');
    await fs.writeFile(path.join(directory, 'large.txt'), 'x'.repeat(1024 * 1024 + 10), 'utf8');
    await fs.writeFile(path.join(directory, 'document.docx'), Buffer.from([80, 75, 0, 3]));
    const office = new OfficePreviews(async source => {
      if (source.endsWith('encrypted.docx')) throw new OfficePreviewError('Synthetic encrypted file', 422);
      if (source.endsWith('unavailable.xlsx')) throw new OfficePreviewError('转换器不可用。', 503);
      return Buffer.from('%PDF-synthetic');
    });
    const pages = new DocumentPageRenderer(office, async (_, page) => ({
      pageCount: 2, data: Buffer.from(page === 1 ? 'RIFF....WEBP' : '\x89PNG', 'latin1')
    }));
    const app = express();
    const policy = new FileAccessPolicy(async () => [directory], path.join(directory, '__private__'));
    app.use('/api/file-preview', filePreviewRouter((req, res, next) => {
      if (req.get('cookie') !== 'preview=test') { res.sendStatus(401); return; }
      next();
    }, office, undefined, pages, policy));
    await fs.writeFile(path.join(directory, 'unavailable.xlsx'), 'fixture');
    await fs.writeFile(path.join(directory, 'encrypted.docx'), 'encrypted fixture');
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  it('reads bounded text and distinguishes renderable documents from binary downloads', async () => {
    expect(await readPreviewFile(path.join(directory, 'report.md'))).toMatchObject({
      kind: 'markdown', truncated: false, text: expect.stringContaining('| 1 | 2 |')
    });
    expect(await readPreviewFile(path.join(directory, 'large.txt'))).toMatchObject({ kind: 'text', truncated: true });
    expect(await readPreviewFile(path.join(directory, 'document.docx'))).toMatchObject({ kind: 'office',
      previewUrl: expect.stringContaining('/api/file-preview/document?') });
  });
  it.skipIf(process.platform !== 'win32')('normalizes slash-prefixed drive links at metadata, content and document boundaries', async () => {
    const filePath = path.join(directory, 'report.md');
    const slashPrefixed = '/' + filePath.replace(/\\/g, '/');
    expect(await readPreviewFile(slashPrefixed)).toMatchObject({ path: filePath, kind: 'markdown' });
    const options = { headers: { cookie: 'preview=test' } };
    const response = await request(`${origin}/api/file-preview?path=${encodeURIComponent(slashPrefixed)}`, options);
    expect(response.status).toBe(200);
    expect((await response.json()).path).toBe(filePath);
    const content = '/api/file-preview/content/' + slashPrefixed.split('/').map(encodeURIComponent).join('/');
    expect(await (await request(origin + content, options)).text()).toContain('# Result');
    const document = '/' + path.join(directory, 'document.docx').replace(/\\/g, '/');
    expect((await request(`${origin}/api/file-preview/document?path=${encodeURIComponent(document)}`, options)).status).toBe(200);
  });
  it('requires authentication for converted documents and preserves private response/error boundaries', async () => {
    const file = await readPreviewFile(path.join(directory, 'document.docx'));
    expect((await request(origin + file.previewUrl)).status).toBe(401);
    const response = await request(origin + file.previewUrl, { headers: { cookie: 'preview=test' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/pdf');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.text()).toBe('%PDF-synthetic');
    const encrypted = await readPreviewFile(path.join(directory, 'encrypted.docx'));
    const error = await request(origin + encrypted.previewUrl, { headers: { cookie: 'preview=test' } });
    expect(error.status).toBe(422);
    expect(await error.json()).toEqual({ error: 'Synthetic encrypted file' });
  });
  it('authenticates both page routes and returns private, typed page images', async () => {
    const file = path.join(directory, 'document.docx');
    const url = (route: string) => `${origin}/api/file-preview/${route}?path=${encodeURIComponent(file)}`;
    const options = { headers: { cookie: 'preview=test' } };
    expect((await request(url('pages'))).status).toBe(401);
    expect((await request(url('page') + '&page=1')).status).toBe(401);
    expect(await (await request(url('pages'), options)).json()).toEqual({
      path: await fs.realpath(file), name: 'document.docx', kind: 'office', pageCount: 2, revision: expect.any(String)
    });
    for (const [page, mime] of [[1, 'image/webp'], [2, 'image/png']]) {
      const response = await request(url('page') + '&page=' + page, options);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(mime);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
    for (const page of ['', '0', '-1', '1.5', '3', '501', '1&page=2']) {
      expect((await request(url('page') + '&page=' + page, options)).status).toBe(400);
    }
  });
  it('reports page preview failures as JSON without exposing filesystem errors', async () => {
    for (const [file, status] of [['relative.pdf', 400], [path.join(directory, 'report.md'), 400],
      [path.join(directory, 'absent.pdf'), 404], [path.join(directory, 'encrypted.docx'), 422],
      [path.join(directory, 'unavailable.xlsx'), 503]] as const) {
      const response = await request(`${origin}/api/file-preview/pages?path=${encodeURIComponent(file)}`,
        { headers: { cookie: 'preview=test' } });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: expect.any(String) });
    }
  });
  it('requires authentication for metadata and raw content', async () => {
    const result = await readPreviewFile(path.join(directory, 'page.html'));
    expect((await request(`${origin}/api/file-preview?path=${encodeURIComponent(result.path)}`)).status).toBe(401);
    expect((await request(origin + result.contentUrl)).status).toBe(401);
    const response = await request(origin + result.contentUrl, { headers: { cookie: 'preview=test' } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<h1>Preview</h1>');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
  });
  it('keeps raw URLs usable for relative HTML assets and reports missing files', async () => {
    const result = await readPreviewFile(path.join(directory, 'page.html'));
    const url = new URL('./status.json', origin + result.contentUrl);
    const response = await request(url, { headers: { cookie: 'preview=test' } });
    expect(await response.json()).toEqual({ ready: true });
    expect((await request(`${origin}/api/file-preview?path=${encodeURIComponent(path.join(directory, 'missing.md'))}`,
      { headers: { cookie: 'preview=test' } })).status).toBe(404);
  });
  it('limits HTML grants to safe static assets and rejects private directory reads', async () => {
    const response = await request(`${origin}/api/file-preview?path=${encodeURIComponent(path.join(directory, 'page.html'))}`,
      { headers: { cookie: 'preview=test' } });
    const file = await response.json();
    const asset = await request(new URL('./style.css', origin + file.previewUrl));
    expect(await asset.text()).toContain('color: black');
    expect(asset.headers.get('access-control-allow-origin')).toBe('null');
    for (const name of ['.env', 'status.json', 'report.md', 'document.docx']) {
      expect((await request(new URL(`./${name}`, origin + file.previewUrl))).status).toBe(403);
    }
    expect(asset.headers.get('content-security-policy')).toContain("connect-src 'none'");
    expect((await request(origin + file.previewUrl)).status).toBe(200);
    const escape = file.previewUrl.replace(/[^/]+$/, '..%2Foutside.txt');
    expect((await request(origin + escape)).status).toBe(403);
    expect((await request(`${origin}/api/file-preview/render/unknown/status.json`)).status).toBe(401);
    expect((await request(`${origin}/api/file-preview?path=${encodeURIComponent(path.join(directory, 'status.json'))}`)).status).toBe(401);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
    try { expect((await request(origin + file.previewUrl)).status).toBe(401); }
    finally { clock.mockRestore(); }
  });
  it('rejects an HTML grant crossing a directory symlink or junction', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'preview-outside-'));
    const link = path.join(directory, 'outside');
    try {
      await fs.writeFile(path.join(outside, 'private.txt'), 'synthetic private fixture');
      await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      const response = await request(`${origin}/api/file-preview?path=${encodeURIComponent(path.join(directory, 'page.html'))}`,
        { headers: { cookie: 'preview=test' } });
      const file = await response.json();
      const resource = new URL('./outside/private.txt', origin + file.previewUrl);
      expect((await request(resource)).status).toBe(403);
    } finally {
      await fs.unlink(link).catch(() => {});
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
  it('rejects safe-looking assets resolving into a private directory inside the grant', async () => {
    const hidden = path.join(directory, '.private');
    const link = path.join(directory, 'safe-assets');
    try {
      await fs.mkdir(hidden);
      await fs.writeFile(path.join(hidden, 'secret.js'), 'synthetic private fixture');
      await fs.symlink(hidden, link, process.platform === 'win32' ? 'junction' : 'dir');
      const response = await request(`${origin}/api/file-preview?path=${encodeURIComponent(path.join(directory, 'page.html'))}`,
        { headers: { cookie: 'preview=test' } });
      const file = await response.json();
      expect((await request(new URL('./safe-assets/secret.js', origin + file.previewUrl))).status).toBe(403);
    } finally {
      await fs.unlink(link).catch(() => {});
      await fs.rm(hidden, { recursive: true, force: true });
    }
  });
  it('streams selective file downloads with authentication and attachment headers', async () => {
    const target = path.join(directory, 'document.docx');
    const url = `${origin}/api/file-preview/download?path=${encodeURIComponent(target)}`;
    expect((await request(url)).status).toBe(401);
    const res = await request(url, { headers: { cookie: 'preview=test' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('attachment;');
    expect(res.headers.get('content-disposition')).toContain('document.docx');
    expect(res.headers.get('content-type')).toContain('wordprocessingml');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(await fs.readFile(target));
    expect((await request(`${origin}/api/file-preview/download?path=${encodeURIComponent(path.join(directory, 'missing.pdf'))}`,
      { headers: { cookie: 'preview=test' } })).status).toBe(404);
    expect((await request(`${origin}/api/file-preview/download?path=relative.pdf`,
      { headers: { cookie: 'preview=test' } })).status).toBe(400);
    // Sensitive files (.env) must be blocked across preview, content, and download routes.
    expect((await request(`${origin}/api/file-preview?path=${encodeURIComponent(path.join(directory, '.env'))}`,
      { headers: { cookie: 'preview=test' } })).status).toBe(403);
    expect((await request(`${origin}/api/file-preview/download?path=${encodeURIComponent(path.join(directory, '.env'))}`,
      { headers: { cookie: 'preview=test' } })).status).toBe(403);
    // HTTP byte Range requests return 206 partial content.
    const report = await readPreviewFile(path.join(directory, 'report.md'));
    const partial = await request(origin + report.contentUrl, { headers: { cookie: 'preview=test', range: 'bytes=0-7' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toMatch(/^bytes 0-7\//);
    expect(await partial.text()).toBe('# Result');
  });
});
