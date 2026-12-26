import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DocumentPageRenderer } from './document-pages.js';
import { MAX_BYTES, OfficePreviews } from './office-preview.js';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'document-pages-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function fixture(name: string) {
  const file = path.join(root, name);
  await fs.writeFile(file, '%PDF-synthetic');
  return fs.realpath(file);
}

const webp = Buffer.from('RIFF....WEBP');
it('uses PDF paths directly, clamps widths and rejects invalid pages and files', async () => {
  const file = await fixture('a.PDF');
  const convert = vi.fn();
  const render = vi.fn(async () => ({ pageCount: 2, data: webp }));
  const pages = new DocumentPageRenderer(new OfficePreviews(convert), render);
  expect(await pages.info(file)).toMatchObject({ kind: 'pdf', pageCount: 2 });
  for (const [width, target] of [[undefined, 1280], [1, 480], [980.8, 981], [2000, 1800]]) {
    expect(await pages.renderPage(file, 2, width)).toMatchObject({ mime: 'image/webp', data: webp });
    expect(render).toHaveBeenLastCalledWith(file, 2, target);
  }
  for (const page of [0, NaN, 1.5, 3, 501]) {
    await expect(pages.renderPage(file, page)).rejects.toMatchObject({ status: 400 });
  }
  render.mockClear();
  await fs.writeFile(file, 'bad');
  await expect(pages.info(file)).rejects.toMatchObject({ status: 422 });
  await fs.truncate(file, MAX_BYTES + 1);
  await expect(pages.info(file)).rejects.toMatchObject({ status: 413 });
  expect(render).not.toHaveBeenCalled();
  expect(convert).not.toHaveBeenCalled();
});

it('rejects invalid counts and unknown image formats', async () => {
  const file = await fixture('a.pdf');
  for (const pageCount of [0, 501, 1.2, NaN]) {
    const pages = new DocumentPageRenderer(new OfficePreviews(), async () => ({ pageCount }));
    await expect(pages.info(file)).rejects.toMatchObject({ status: 422 });
  }
  const pages = new DocumentPageRenderer(new OfficePreviews(), async () => ({ pageCount: 1, data: Buffer.from('RIFF') }));
  await expect(pages.renderPage(file, 1)).rejects.toMatchObject({ status: 422 });
});

it('shares converted bytes across pages until file change or five minutes idle', async () => {
  const file = await fixture('deck.pptx');
  const pdf = Buffer.from('%PDF-test');
  const convert = vi.fn(async () => pdf);
  const render = vi.fn(async () => ({ pageCount: 2, data: webp }));
  const pages = new DocumentPageRenderer(new OfficePreviews(convert), render);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const first = await pages.info(file);
  for (const page of [1, 2]) {
    clock.mockReturnValue(page * 240_000);
    await pages.renderPage(file, page);
    expect(render).toHaveBeenLastCalledWith(pdf, page, 1280);
  }
  expect(convert).toHaveBeenCalledOnce();
  await fs.appendFile(file, 'changed');
  await expect(pages.renderPage(file, 2, 960, first.revision)).rejects.toMatchObject({ status: 409 });
  expect(convert).toHaveBeenCalledOnce();
  expect((await pages.info(file)).revision).not.toBe(first.revision);
  expect(convert).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(780_000);
  await pages.info(file);
  expect(convert).toHaveBeenCalledTimes(3);
});

it.each([[1, 4], [20, 2]])('evicts least recently used conversions at %i MiB per PDF', async (size, capacity) => {
  const convert = vi.fn(async () => Buffer.alloc(size * 1024 * 1024));
  const pages = new DocumentPageRenderer(new OfficePreviews(convert), async () => ({ pageCount: 1 }));
  const files = await Promise.all(Array.from({ length: capacity + 1 }, (_, i) => fixture(`${i}.xlsx`)));
  for (const file of files.slice(0, capacity)) await pages.info(file);
  await pages.info(files[0]!);
  await pages.info(files[capacity]!);
  await pages.info(files[0]!);
  expect(convert).toHaveBeenCalledTimes(capacity + 1);
  await pages.info(files[1]!);
  expect(convert).toHaveBeenCalledTimes(capacity + 2);
});
