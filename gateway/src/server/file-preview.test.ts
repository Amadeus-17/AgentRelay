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
      if (source.endsWith('oversized.docx')) throw new OfficePreviewError('文档超过 32 MiB，请下载原文件。', 413);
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

  describe('isolated NUL sanitization, binary rejection, and structured preview reasons', () => {
    it('sanitizes an isolated NUL at offset 0 in-memory without touching disk bytes', async () => {
      const target = path.join(directory, 'nul-offset-0.md');
      const raw = Buffer.concat([Buffer.from([0x00]), Buffer.from('# 合成标题\n首字节异常空字符测试。\n', 'utf8')]);
      await fs.writeFile(target, raw);

      const preview = await readPreviewFile(target);
      expect(preview).toMatchObject({
        kind: 'markdown',
        truncated: false,
        text: '\uFFFD# 合成标题\n首字节异常空字符测试。\n',
        sanitizedNulls: { count: 1, firstOffset: 0, firstLine: 1, firstColumn: 1 },
      });
      expect(preview.text).not.toContain('\u0000');
      expect((await fs.readFile(target)).equals(raw)).toBe(true);
    });

    it('sanitizes an isolated NUL at byte offset 197 (line 3, col 73) over readPreviewFile and HTTP while keeping disk identical', async () => {
      const target = path.join(directory, 'nul-offset-197.md');
      // 100% synthetic Chinese + ASCII Markdown:
      // Line 1: 21 bytes, Line 2: 46 bytes (67 bytes total).
      // Line 3 prefix: 29 Chinese chars (87 bytes) + 43 ASCII chars (43 bytes) = 130 bytes, 72 chars -> NUL at offset 197, line 3, col 73.
      const line1 = '# 合成测试文档\n';
      const line2 = '第二行用于验证偏移与行列计算。\n';
      const line3Prefix = '甲'.repeat(29) + 'a'.repeat(43);
      const prefixBytes = Buffer.from(line1 + line2 + line3Prefix, 'utf8');
      expect(prefixBytes.length).toBe(197);
      const suffixBytes = Buffer.from('后续中文段落完整保留。\n', 'utf8');
      const raw = Buffer.concat([prefixBytes, Buffer.from([0x00]), suffixBytes]);
      await fs.writeFile(target, raw);

      const preview = await readPreviewFile(target);
      expect(preview).toMatchObject({
        kind: 'markdown',
        truncated: false,
        sanitizedNulls: { count: 1, firstOffset: 197, firstLine: 3, firstColumn: 73 },
      });
      expect(preview.text).toBe(`${line1}${line2}${line3Prefix}\uFFFD后续中文段落完整保留。\n`);
      expect(preview.text).not.toContain('\u0000');

      const response = await request(`${origin}/api/file-preview?${new URLSearchParams({ path: target })}`,
        { headers: { cookie: 'preview=test' } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        kind: 'markdown',
        truncated: false,
        sanitizedNulls: { count: 1, firstOffset: 197, firstLine: 3, firstColumn: 73 },
      });
      expect((await fs.readFile(target)).equals(raw)).toBe(true);
    });

    it('scans beyond the first 8 KiB so isolated NULs after 8192 bytes never leak raw NUL bytes', async () => {
      const target = path.join(directory, 'nul-after-8k.md');
      const before = Array.from({ length: 160 }, (_, index) => `Line ${String(index + 1).padStart(3, '0')}: synthetic markdown filler payload for offset > 8192.\n`).join('');
      const prefixBytes = Buffer.from(before + 'tail-prefix-', 'utf8');
      expect(prefixBytes.length).toBeGreaterThan(8192);
      const raw = Buffer.concat([prefixBytes, Buffer.from([0x00]), Buffer.from('after-nul-suffix\n', 'utf8')]);
      await fs.writeFile(target, raw);

      const preview = await readPreviewFile(target);
      expect(preview.kind).toBe('markdown');
      expect(preview.truncated).toBe(false);
      expect(preview.text).not.toContain('\u0000');
      expect(preview.text).toContain('tail-prefix-\uFFFDafter-nul-suffix\n');
      expect(preview.sanitizedNulls).toEqual({
        count: 1,
        firstOffset: prefixBytes.length,
        firstLine: 161,
        firstColumn: 'tail-prefix-'.length + 1,
      });
      expect((await fs.readFile(target)).equals(raw)).toBe(true);
    });

    it('keeps clean Chinese Markdown untouched without sanitizedNulls metadata', async () => {
      const target = path.join(directory, 'clean-chinese.md');
      const content = '# 中文合成样本\n\n- 段落一：正常中文与标点符号。\n- 段落二：包含 emoji ✅ 与代码块。\n\n```txt\nhello\n```\n';
      await fs.writeFile(target, content, 'utf8');

      const preview = await readPreviewFile(target);
      expect(preview).toMatchObject({ kind: 'markdown', truncated: false, text: content });
      expect(preview.sanitizedNulls).toBeUndefined();
      expect(preview.reason).toBeUndefined();
    });

    it('rejects dense NULs, single-NUL binary extensions, and disguised binary headers even with .md extension', async () => {
      const fixtures: Array<[string, Buffer]> = [
        ['dense-count.md', Buffer.concat([
          Buffer.from('# Title\n' + 'x'.repeat(4000)),
          ...Array.from({ length: 10 }, () => Buffer.from('\x00' + 'y'.repeat(500))),
        ])],
        ['dense-ratio.md', Buffer.from('a'.repeat(50) + '\x00' + 'b'.repeat(50) + '\x00' + 'c'.repeat(50) + '\x00')],
        ['only-nul.md', Buffer.from([0x00])],
        ['isolated-unknown.bin', Buffer.concat([Buffer.from('plain text prefix ' + 'z'.repeat(400)), Buffer.from([0x00]), Buffer.from(' suffix')])],
        ['fake-png.md', Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('IHDRsynthetic')])],
        ['fake-pdf.md', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')],
        ['fake-elf.md', Buffer.concat([Buffer.from([0x7F, 0x45, 0x4C, 0x46, 0x02, 0x01, 0x01, 0x00]), Buffer.from('synthetic-elf')])],
        ['fake-zip.md', Buffer.concat([Buffer.from([0x50, 0x4B, 0x03, 0x04]), Buffer.from('synthetic-zip-entry')])],
        ['utf16le-bom.md', Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('# Heading\nBody text', 'utf16le')])],
        ['utf16be-bom.md', Buffer.from([0xFE, 0xFF, 0x00, 0x23, 0x00, 0x20, 0x00, 0x48, 0x00, 0x69])],
        ['utf16le-alternating.md', Buffer.from('# Synthetic UTF-16 without BOM\nBody line.', 'utf16le')],
        ['excessive-controls.md', Buffer.concat([Buffer.from('normal text '), Buffer.alloc(24, 0x07), Buffer.from(' end')])],
      ];

      for (const [name, content] of fixtures) {
        const target = path.join(directory, name);
        await fs.writeFile(target, content);
        const preview = await readPreviewFile(target);
        expect(preview, name).toMatchObject({ kind: 'binary', reason: 'binary' });
        expect(preview.text, name).toBeUndefined();
        expect(preview.sanitizedNulls, name).toBeUndefined();
        expect((await fs.readFile(target)).equals(content), `${name} disk unchanged`).toBe(true);
      }
    });

    it('rejects invalid UTF-8 sequences (with or without an isolated NUL) using reason invalid_utf8', async () => {
      const invalidRaw = Buffer.concat([Buffer.from('# Bad UTF-8\n', 'utf8'), Buffer.from([0xC3, 0x28, 0xFF, 0x80]), Buffer.from('\nend', 'utf8')]);
      const invalidPath = path.join(directory, 'invalid-utf8.md');
      await fs.writeFile(invalidPath, invalidRaw);
      const first = await readPreviewFile(invalidPath);
      expect(first).toMatchObject({ kind: 'binary', reason: 'invalid_utf8' });
      expect(first.text).toBeUndefined();

      const splitCharRaw = Buffer.concat([
        Buffer.from('# Prefix ' + 'x'.repeat(250), 'utf8'),
        Buffer.from([0xE4, 0x00, 0xB8, 0xAD]), // NUL inside 3-byte UTF-8 sequence
        Buffer.from(' suffix\n', 'utf8'),
      ]);
      const splitPath = path.join(directory, 'nul-inside-utf8.md');
      await fs.writeFile(splitPath, splitCharRaw);
      const second = await readPreviewFile(splitPath);
      expect(second).toMatchObject({ kind: 'binary', reason: 'invalid_utf8' });
      expect(second.text).toBeUndefined();
    });

    it('bounds oversized (> 1 MiB) Chinese Markdown safely at UTF-8 character boundaries and sanitizes isolated NULs in-memory', async () => {
      const cleanOversized = path.join(directory, 'oversized-chinese.md');
      // 3-byte Chinese char repeated so 1 MiB (1048576 % 3 === 1) splits a character cleanly!
      const rawClean = Buffer.from('# ' + '汉'.repeat(350_000), 'utf8');
      expect(rawClean.length).toBeGreaterThan(1024 * 1024);
      await fs.writeFile(cleanOversized, rawClean);

      const previewClean = await readPreviewFile(cleanOversized);
      expect(previewClean.kind).toBe('markdown');
      expect(previewClean.truncated).toBe(true);
      expect(previewClean.text).toBeDefined();
      expect(previewClean.text).not.toContain('\uFFFD');
      expect(Buffer.byteLength(previewClean.text!, 'utf8')).toBeLessThanOrEqual(1024 * 1024);
      expect((await fs.readFile(cleanOversized)).equals(rawClean)).toBe(true);

      const nulOversized = path.join(directory, 'oversized-nul.md');
      const head = Buffer.from('# Oversized\n' + 'a'.repeat(9000), 'utf8');
      const tail = Buffer.from('b'.repeat(1024 * 1024), 'utf8');
      const rawNul = Buffer.concat([head, Buffer.from([0x00]), tail]);
      await fs.writeFile(nulOversized, rawNul);

      const previewNul = await readPreviewFile(nulOversized);
      expect(previewNul.kind).toBe('markdown');
      expect(previewNul.truncated).toBe(true);
      expect(previewNul.text).not.toContain('\u0000');
      expect(previewNul.sanitizedNulls).toEqual({
        count: 1,
        firstOffset: head.length,
        firstLine: 2,
        firstColumn: 9001,
      });
      expect((await fs.readFile(nulOversized)).equals(rawNul)).toBe(true);
    });

    it('returns structured reason codes for forbidden, not_found, and too_large without leaking local paths', async () => {
      const headers = { cookie: 'preview=test' };
      const missingPath = path.join(directory, 'definitely-missing-synthetic.md');
      const notFound = await request(`${origin}/api/file-preview?${new URLSearchParams({ path: missingPath })}`, { headers });
      expect(notFound.status).toBe(404);
      const notFoundJson = await notFound.json();
      expect(notFoundJson).toMatchObject({ reason: 'not_found' });
      expect(JSON.stringify(notFoundJson)).not.toContain(directory);

      const forbiddenPath = path.join(directory, '.env');
      const forbidden = await request(`${origin}/api/file-preview?${new URLSearchParams({ path: forbiddenPath })}`, { headers });
      expect(forbidden.status).toBe(403);
      const forbiddenJson = await forbidden.json();
      expect(forbiddenJson).toMatchObject({ reason: 'forbidden' });
      expect(JSON.stringify(forbiddenJson)).not.toContain(directory);

      const oversizedDocx = path.join(directory, 'oversized.docx');
      await fs.writeFile(oversizedDocx, 'synthetic oversized office fixture');
      const tooLarge = await request(`${origin}/api/file-preview/document?${new URLSearchParams({ path: oversizedDocx })}`, { headers });
      expect(tooLarge.status).toBe(413);
      expect(await tooLarge.json()).toMatchObject({ reason: 'too_large' });
    });
  });
});
