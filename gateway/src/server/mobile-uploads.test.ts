import { afterEach, beforeEach, expect, it } from 'vitest';
import { link, mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { InvalidImage, isMobileUploadPath, saveMobileUpload, toWslPath } from './mobile-uploads.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'mobile-images-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
it.each([
  ['image/png', png, 'png'],
  ['image/jpeg', '/9j/', 'jpg'],
  ['image/webp', Buffer.from('RIFF1234WEBP').toString('base64'), 'webp'],
])('stores private %s with a generated name', async (mime, data, ext) => {
  const saved = await saveMobileUpload(dir, mime, data);
  expect(saved.path).toMatch(/\/mobile-uploads\/[a-f0-9-]{36}\.\w+$/);
  expect(saved.path.endsWith('.' + ext)).toBe(true);
  expect(saved.wslPath).toBe(toWslPath(saved.path));
  expect(await readFile(saved.path, 'base64')).toBe(data);
  expect(isMobileUploadPath(dir, saved.path)).toBe(true);
  if (process.platform !== 'win32') {
    expect((await stat(path.dirname(saved.path))).mode & 0o777).toBe(0o700);
    expect((await stat(saved.path)).mode & 0o777).toBe(0o600);
  }
});
it('maps Windows drives and preserves POSIX paths', () => {
  expect(toWslPath('C:/Users/A B/image.png')).toBe('/mnt/c/Users/A B/image.png');
  expect(toWslPath('/var/image.png')).toBe('/var/image.png');
});
it('rejects spoofed signatures, malformed or noncanonical base64 and oversize images', async () => {
  for (const [mime, data] of [['image/png', ''], ['image/png', png + '    '], ['image/png', png.slice(0,-2) + 'p='],
    ['image/gif', png], ['image/jpeg', png], ['image/webp', png], ['image/png', '/9j/'],
    ['image/webp', Buffer.from('RIFF0000JPEG').toString('base64')],
    ['image/png', Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(4 * 1024 * 1024 - 7)]).toString('base64')]]) {
    await expect(saveMobileUpload(dir, mime, data)).rejects.toBeInstanceOf(InvalidImage);
  }
});
it('rejects traversal, sibling roots, alternate streams and hard links', async () => {
  const { path: file } = await saveMobileUpload(dir, 'image/png', png);
  for (const p of [file + ':stream', file.replace('/mobile-uploads/', '/mobile-uploads/../mobile-uploads/'),
    file.replace('mobile-uploads', 'mobile-uploads2'), '../' + file, path.basename(file), null])
    expect(isMobileUploadPath(dir, p)).toBe(false);
  await link(file, path.join(dir, 'outside.png'));
  expect(isMobileUploadPath(dir, file)).toBe(false);
});
it('expires uploads after seven days and prunes on save', async () => {
  const old = await saveMobileUpload(dir, 'image/png', png);
  await utimes(old.path, 1, 1);
  expect(isMobileUploadPath(dir, old.path)).toBe(false);
  await saveMobileUpload(dir, 'image/png', png);
  await expect(stat(old.path)).rejects.toMatchObject({ code: 'ENOENT' });
}, 15000);
