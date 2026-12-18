import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { filePreviewRouter, readPreviewFile } from './file-preview.js';
import { FileAccessPolicy, type OpenedLocalFile } from './file-access.js';
import { OfficePreviews, OfficePreviewError } from './office-preview.js';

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
  let grantValid = true;
  let afterOpen: ((file: OpenedLocalFile) => Promise<void>) | undefined;
  let convertedSource = '', convertedBytes = '';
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
    const policy = new FileAccessPolicy(async () => [directory], path.join(directory, 'private-state'));
    const app = express();
    app.use('/api/file-preview', filePreviewRouter((req, res, next) => {
      if (req.get('cookie') !== 'preview=test') { res.sendStatus(401); return; }
      next();
    }, new OfficePreviews(async source => {
      if (source.endsWith('encrypted.docx')) throw new OfficePreviewError('Synthetic encrypted file', 422);
      convertedSource = source; convertedBytes = await fs.readFile(source, 'utf8');
      return Buffer.from('%PDF-synthetic');
    }), () => grantValid, { authorize: (file, missing) => policy.authorize(file, missing), open: async source => {
      const file = await policy.open(source);
      const hook = afterOpen; afterOpen = undefined;
      try { await hook?.(file); return file; } catch (error) { await file.close(); throw error; }
    } }));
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
  it('invalidates an HTML grant immediately when its original session is revoked', async () => {
    const response = await request(`${origin}/api/file-preview?path=${encodeURIComponent(path.join(directory, 'page.html'))}`,
      { headers: { cookie: 'preview=test' } });
    const file = await response.json();
    expect((await request(origin + file.previewUrl)).status).toBe(200);
    grantValid = false;
    try { expect((await request(origin + file.previewUrl)).status).toBe(401); }
    finally { grantValid = true; }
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

  async function replaceAfterOpening(name: string, content: string) {
    const source = path.join(directory, name), privateFile = path.join(directory, 'private-state', name);
    await fs.mkdir(path.dirname(privateFile), { recursive: true });
    await fs.writeFile(source, content); await fs.writeFile(privateFile, 'SYNTHETIC PRIVATE BYTES');
    let opened: OpenedLocalFile | undefined;
    afterOpen = async file => {
      opened = file;
      await fs.rename(source, `${source}.original`);
      await (process.platform === 'win32' ? fs.link(privateFile, source) : fs.symlink(privateFile, source));
    };
    return { source, get opened() { return opened; }, async restore() {
      afterOpen = undefined; await fs.unlink(source); await fs.rename(`${source}.original`, source);
    } };
  }
  it('reads text from the authorized descriptor when its path is replaced immediately after open', async () => {
    const f = await replaceAfterOpening('bound.txt', 'authorized text');
    try {
      const response = await request(`${origin}/api/file-preview?${new URLSearchParams({ path: f.source })}`, { headers: { cookie: 'preview=test' } });
      expect(response.status).toBe(200);
      expect((await response.json()).text).toBe('authorized text');
      await vi.waitFor(() => expect(f.opened?.handle.fd).toBe(-1));
    } finally { await f.restore(); }
  });
  it('streams byte ranges from the same descriptor and closes it after a pathname replacement', async () => {
    const f = await replaceAfterOpening('bound-range.pdf', '%PDF-authorized-payload');
    try {
      const url = '/api/file-preview/content/' + f.source.split(path.sep).map(encodeURIComponent).join('/');
      const response = await request(origin + url, { headers: { cookie: 'preview=test', range: 'bytes=5-14' } });
      expect(response.status).toBe(206);
      expect(response.headers.get('content-range')).toBe('bytes 5-14/23');
      expect(await response.text()).toBe('authorized');
      await vi.waitFor(() => expect(f.opened?.handle.fd).toBe(-1));
    } finally { await f.restore(); }
  });
  it('streams an HTML grant from its opened file even if the pathname changes before streaming', async () => {
    const source = path.join(directory, 'bound-page.html');
    await fs.writeFile(source, '<h1>authorized page</h1>');
    const metadata = await request(`${origin}/api/file-preview?${new URLSearchParams({ path: source })}`, { headers: { cookie: 'preview=test' } });
    const grant = await metadata.json();
    const f = await replaceAfterOpening('bound-page.html', '<h1>authorized page</h1>');
    try {
      const response = await request(origin + grant.previewUrl);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('<h1>authorized page</h1>');
    } finally { await f.restore(); }
  });
  it('converts only a private snapshot copied from the authorized Office descriptor', async () => {
    const f = await replaceAfterOpening('bound-document.docx', 'AUTHORIZED DOCUMENT');
    try {
      const response = await request(`${origin}/api/file-preview/document?${new URLSearchParams({ path: f.source })}`, { headers: { cookie: 'preview=test' } });
      expect(response.status).toBe(200);
      expect(convertedBytes).toBe('AUTHORIZED DOCUMENT');
      expect(convertedSource).not.toBe(f.source);
      expect(convertedSource).toContain('codex-remote-preview-snapshot-');
      await vi.waitFor(async () => expect(await fs.stat(convertedSource).catch(() => null)).toBeNull());
    } finally { await f.restore(); }
  });
});
