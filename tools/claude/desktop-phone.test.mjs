import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { decodeImages, safeDecision } from './desktop-phone-session.mjs';

const dir = path.resolve('disposable');
const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const image = { mimeType: 'image/png', data };
const pending = { id: 'one', toolName: 'Write', expiresAt: new Date(Date.now() + 60000).toISOString(),
  input: { file_path: path.join(dir, 'approval-test.txt'), content: 'AR-APPROVED' } };

test('only decodes supported images with the expected signature, ignoring phone file names', () => {
  const [file] = decodeImages([{ ...image, name: '../fake.png', path: '/unused' }]);
  assert.deepEqual(file, { mimeType: image.mimeType, data, bytes: Buffer.from(data, 'base64') });
  assert.deepEqual(decodeImages(), []);
  for (const value of [[{ ...image, mimeType: 'image/jpeg' }], [{ ...image, data: data + '?' }],
    [{ ...image, mimeType: 'text/html' }], [null], Array(9).fill(image)]) assert.throws(() => decodeImages(value));
});
test('a single approval uses the pending tool input, never replacement text from the phone', () => {
  const body = { allow: true, requestId: 'one', input: { file_path: '/elsewhere' } };
  assert.deepEqual(safeDecision(pending, body, dir), { behavior: 'allow', updatedInput: pending.input });
  assert.equal(safeDecision(pending, { ...body, allow: false }, dir).behavior, 'deny');
  for (const patch of [{ id: 'two' }, { toolName: 'Bash' }, { expiresAt: '2001-02-03' }, { expiresAt: '' },
    { input: { ...pending.input, file_path: '/other' } }, { input: { ...pending.input, content: 'wrong' } }]) {
    assert.throws(() => safeDecision({ ...pending, ...patch }, body, dir));
  }
  assert.throws(() => safeDecision(undefined, body, dir));
  assert.throws(() => safeDecision(pending, { ...body, allow: 'false' }, dir));
});
