import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { LocalImages } from './local-images.js';
import { FileAccessPolicy, openLocalFile } from './file-access.js';

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-images-')); temporary.push(root);
  const source = path.join(root, 'clipboard.png'); await fs.writeFile(source, 'synthetic image bytes');
  const directory = path.join(root, 'retained');
  const policy = new FileAccessPolicy(async () => [root], directory);
  return { source, directory, images: new LocalImages(directory), policy };
}
async function read(images: LocalImages, source: string, policy?: FileAccessPolicy) {
  const file = await images.open(source, () => policy ? policy.open(source) : openLocalFile(source));
  if (!file) return null;
  try { return { path: file.path, text: (await file.read(8 * 1024 * 1024)).toString() }; }
  finally { await file.close(); }
}

it('preserves native attachments across temporary-file cleanup and server restart using bound retained handles', async () => {
  const { images, source, directory, policy } = await fixture();
  await images.remember({ type: 'userMessage', content: [{ type: 'localImage', path: source }] });
  await fs.unlink(source);
  const retained = await read(new LocalImages(directory), source, policy);
  expect(retained?.path).not.toBe(source);
  expect(retained?.text).toBe('synthetic image bytes');
});
it('shares concurrent captures and persists distinct paths without losing entries', async () => {
  const { images, source, directory, policy } = await fixture();
  const second = path.join(path.dirname(source), 'another.png'); await fs.writeFile(second, 'another image');
  const [first, duplicate] = await Promise.all([read(images, source, policy), read(images, source, policy), read(images, second, policy)]);
  expect(first?.text).toBe(duplicate?.text);
  expect((await fs.readdir(directory)).filter(name => name.endsWith('.png'))).toHaveLength(2);
  await fs.unlink(source); await fs.unlink(second);
  const restarted = new LocalImages(directory);
  expect((await read(restarted, source, policy))?.text).toBe('synthetic image bytes');
  expect((await read(restarted, second, policy))?.text).toBe('another image');
});
it('serves an authorized current file when a referenced path is edited', async () => {
  const { images, source, policy } = await fixture();
  await read(images, source, policy); await fs.writeFile(source, 'updated image bytes');
  expect((await read(images, source, policy))?.text).toBe('updated image bytes');
});
it('does not invent deleted images, retain non-images, or archive model activity', async () => {
  const { images, source, directory } = await fixture();
  await images.remember({ type: 'imageView', path: source });
  expect(await fs.stat(directory).catch(() => null)).toBeNull();
  expect(await read(images, `${source}.missing.png`)).toBeNull();
  expect(await read(images, source.replace('.png', '.txt'))).toBeNull();
});
it('isolates a damaged index while preserving policy-authorized access to original images', async () => {
  const { source, directory, policy } = await fixture();
  await fs.mkdir(directory, { recursive: true });
  const index = path.join(directory, 'index.json'); await fs.writeFile(index, '{"broken":', 'utf8');
  const images = new LocalImages(directory);
  expect((await read(images, source, policy))?.path).toBe(source);
  await fs.unlink(source);
  await expect(read(images, source, policy)).rejects.toThrow('索引');
  expect(await fs.readFile(index, 'utf8')).toBe('{"broken":');
});
it('copies and serves the same authorized descriptor when the original path becomes a private symlink', async () => {
  const { images, source, directory, policy } = await fixture();
  await fs.mkdir(directory); const privateImage = path.join(directory, 'private.png');
  await fs.writeFile(privateImage, 'SYNTHETIC PRIVATE IMAGE');
  const opened = await images.open(source, async () => {
    const file = await policy.open(source);
    await fs.rename(source, `${source}.original`);
    await (process.platform === 'win32' ? fs.link(privateImage, source) : fs.symlink(privateImage, source));
    return file;
  });
  try { expect((await opened!.read(1024)).toString()).toBe('synthetic image bytes'); }
  finally { await opened?.close(); }
  const retained = await images.recorded(source);
  try { expect((await retained!.read(1024)).toString()).toBe('synthetic image bytes'); }
  finally { await retained?.close(); }
});
it('does not follow links or hardlinks in Desktop attachment history', async () => {
  const { images, source, directory } = await fixture();
  const link = source.replace('.png', '-link.png'), hard = source.replace('.png', '-hard.png');
  await (process.platform === 'win32' ? fs.link(source, link) : fs.symlink(source, link));
  await fs.link(source, hard);
  for (const file of [link, hard]) await expect(images.remember({ type: 'userMessage', content: [{ type: 'localImage', path: file }] })).rejects.toThrow();
  expect(await fs.stat(directory).catch(() => null)).toBeNull();
});
it('keeps a retained descriptor bound if its cache pathname is replaced before consumption', async () => {
  const { images, source, directory, policy } = await fixture();
  await read(images, source, policy); await fs.unlink(source);
  const retained = await images.recorded(source);
  try {
    const secret = path.join(directory, 'secret.png'); await fs.writeFile(secret, 'SYNTHETIC PRIVATE IMAGE');
    await fs.rename(retained!.path, `${retained!.path}.original`);
    await (process.platform === 'win32' ? fs.link(secret, retained!.path) : fs.symlink(secret, retained!.path));
    expect((await retained!.read(1024)).toString()).toBe('synthetic image bytes');
  } finally { await retained?.close(); }
  await expect(images.recorded(source)).rejects.toThrow();
});
