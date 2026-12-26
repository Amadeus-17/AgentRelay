import { expect, it, vi } from 'vitest';
import { importDraftImages, readDraftImage } from '../src/codex-images';

it('stores only canvas output even for a small JPEG with an EXIF marker and falls back to PNG', async () => {
  const rows = new Map();
  const request = (result: unknown) => {
    const req = { result, onsuccess() {} };
    queueMicrotask(() => req.onsuccess());
    return req;
  };
  const store = {
    put: (row: { id: string }) => rows.set(row.id, row),
    get: (id: string) => request(rows.get(id)),
    index: () => ({ openKeyCursor: () => request(null) }),
  };
  const db = { transaction() {
    const tx = { objectStore: () => store, oncomplete() {} };
    queueMicrotask(() => tx.oncomplete());
    return tx;
  } };
  vi.stubGlobal('indexedDB', { open: () => request(db) });
  vi.stubGlobal('IDBKeyRange', { upperBound: Number });
  const bitmap = { width: 2, height: 1, close: vi.fn() };
  const drawImage = vi.fn();
  vi.stubGlobal('createImageBitmap', async () => bitmap);
  let webp = true;
  const toBlob = vi.fn((done: BlobCallback, type: string) => {
    done(!webp && type === 'image/webp' ? null : new Blob(['pixels'], { type }));
  });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ drawImage }), toBlob }) });
  try {
    const file = new File([Uint8Array.of(255, 216, 255, 225), 'Exif\0\0GPS camera thumbnail'], 'input.jpg', { type: 'image/jpeg' });
    for (const mime of ['image/webp', 'image/png']) {
      const [image] = await importDraftImages('gateway', 'thread', [file], 1, 'chatgpt');
      expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 2, 1);
      expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/webp', 0.86);
      const record = rows.get(image.id);
      expect(record.mime).toBe(mime);
      expect(new TextDecoder().decode(record.bytes)).toBe('pixels');
      expect(await (await readDraftImage('gateway', 'thread', image, 'chatgpt')).text()).toBe('pixels');
      await expect(readDraftImage('gateway', 'thread', image, 'claude')).rejects.toThrow();
      record.savedAt -= 86400001;
      await expect(readDraftImage('gateway', 'thread', image, 'chatgpt')).rejects.toThrow();
      webp = false;
    }
    expect(bitmap.close).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});
