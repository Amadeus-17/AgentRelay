import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePendingControl } from '../src/antigravity-control';
import { ANTIGRAVITY_STEER_IMAGES_ERROR, projectAntigravityHistoryItems, selectAntigravitySendMode } from '../src/antigravity';
import { createCodexDrafts } from '../src/codex-drafts';
import { antigravityImageAttachments, claudeImageAttachments, importDraftImages, maxAntigravityImages, type AntigravityImageAttachment, type DraftImage } from '../src/codex-images';
import { executeAntigravityOutbox, OutboxRetry, prepareAntigravity, type OutboxItem } from '../src/outbox';

const origin = 'https://pc.local:4546';
const convId = '20000000-0000-4000-8000-000000000001';
const opId = '30000000-0000-4000-8000-000000000001';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
    data,
  };
}

function pngBytes(extra = 0): Uint8Array {
  const header = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const bytes = new Uint8Array(header.length + extra);
  bytes.set(header);
  return bytes;
}

function webpBytes(size = 16): Uint8Array {
  const bytes = new Uint8Array(Math.max(12, size));
  bytes.set([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
  return bytes;
}

function installImageBrowserMocks(records: Map<string, Record<string, unknown>>, onFit?: (budget: number) => Uint8Array) {
  const previousIndexedDB = globalThis.indexedDB;
  const previousFileReader = globalThis.FileReader;
  const previousCreateImageBitmap = globalThis.createImageBitmap;
  const previousDocument = globalThis.document;

  const makeStore = () => ({
    get(id: string) {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        req.result = records.get(id);
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
    put(record: Record<string, unknown>) { records.set(String(record.id), record); },
    delete(id: string) { records.delete(id); },
    clear() { records.clear(); },
    index() {
      return {
        openKeyCursor() {
          const req: Record<string, unknown> = {};
          queueMicrotask(() => { req.result = null; (req.onsuccess as (() => void) | undefined)?.(); });
          return req;
        },
      };
    },
  });

  const db = {
    onversionchange: null as (() => void) | null,
    close() {},
    transaction() {
      const tx: Record<string, unknown> = {
        objectStore: () => makeStore(),
      };
      queueMicrotask(() => { (tx.oncomplete as (() => void) | undefined)?.(); });
      return tx;
    },
  };

  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open() {
        const req: Record<string, unknown> = {};
        queueMicrotask(() => {
          req.result = db;
          (req.onsuccess as (() => void) | undefined)?.();
        });
        return req;
      },
    },
  });

  Object.defineProperty(globalThis, 'FileReader', {
    configurable: true,
    value: class FakeFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(blob: Blob) {
        void blob.arrayBuffer().then(buf => {
          this.result = `data:${blob.type};base64,${Buffer.from(buf).toString('base64')}`;
          this.onload?.();
        }, () => { this.onerror?.(); });
      }
    },
  });

  let nextBudget = 600 * 1024;
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    value: async () => ({ width: 64, height: 64, close() {} }),
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toBlob(cb: (blob: Blob | null) => void, mime: string) {
          const payload = onFit ? onFit(nextBudget) : webpBytes(32);
          cb(new Blob([payload], { type: mime }));
        },
      }),
    },
  });

  return {
    setNextFitBudget(value: number) { nextBudget = value; },
    restore() {
      db.onversionchange?.();
      Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: previousIndexedDB });
      Object.defineProperty(globalThis, 'FileReader', { configurable: true, value: previousFileReader });
      Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: previousCreateImageBitmap });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: previousDocument });
    },
  };
}

test('antigravityImageAttachments extracts raw base64, enforces 8-image & provider isolation, and downscales over 600 KiB budget', async () => {
  const records = new Map<string, Record<string, unknown>>();
  let fitCalls = 0;
  const mocks = installImageBrowserMocks(records, () => {
    fitCalls++;
    return webpBytes(1024);
  });
  try {
    const smallPng = pngBytes(4);
    const bigPng = pngBytes(400 * 1024);
    records.set('ag-1', {
      id: 'ag-1', name: 'shot\n1.png', size: smallPng.byteLength,
      origin, threadId: convId, provider: 'antigravity', mime: 'image/png',
      bytes: smallPng.buffer.slice(0), savedAt: Date.now(),
    });
    records.set('ag-2', {
      id: 'ag-2', name: 'big.png', size: bigPng.byteLength,
      origin, threadId: convId, provider: 'antigravity', mime: 'image/png',
      bytes: bigPng.buffer.slice(0), savedAt: Date.now(),
    });
    records.set('ag-3', {
      id: 'ag-3', name: 'big2.png', size: bigPng.byteLength,
      origin, threadId: convId, provider: 'antigravity', mime: 'image/png',
      bytes: bigPng.buffer.slice(0), savedAt: Date.now(),
    });
    records.set('codex-1', {
      id: 'codex-1', name: 'codex.png', size: smallPng.byteLength,
      origin, threadId: convId, provider: 'codex', mime: 'image/png',
      bytes: smallPng.buffer.slice(0), savedAt: Date.now(),
    });

    const single = await antigravityImageAttachments(origin, convId, [
      { id: 'ag-1', name: 'shot\n1.png', size: smallPng.byteLength },
    ]);
    assert.equal(single.length, 1);
    assert.equal(single[0].mimeType, 'image/png');
    assert.equal(single[0].data, Buffer.from(smallPng).toString('base64'));
    assert.equal(single[0].data.startsWith('data:'), false);
    assert.equal(single[0].name, 'shot1.png');
    assert.equal(fitCalls, 0);

    const picture = { id: 'claude-1', name: 'private.png', size: smallPng.byteLength };
    records.set(picture.id, { ...picture, origin, threadId: convId, provider: 'claude', mime: 'image/png',
      bytes: smallPng.buffer.slice(0), savedAt: Date.now() });
    assert.deepEqual(await claudeImageAttachments(origin, convId, [picture]), [
      { mimeType: 'image/png', data: Buffer.from(smallPng).toString('base64') },
    ]);
    await assert.rejects(claudeImageAttachments(origin, convId, [{ ...picture, id: 'ag-1' }]));
    await assert.rejects(antigravityImageAttachments(origin, convId, [picture]));

    // Two 400 KiB images exceed 600 KiB budget -> fitImage is invoked and total fits within budget.
    const resized = await antigravityImageAttachments(origin, convId, [
      { id: 'ag-2', name: 'big.png', size: bigPng.byteLength },
      { id: 'ag-3', name: 'big2.png', size: bigPng.byteLength },
    ]);
    assert.equal(resized.length, 2);
    assert.equal(fitCalls, 2);
    assert.equal(resized[0].mimeType, 'image/webp');
    assert.equal(resized[1].mimeType, 'image/webp');

    // Provider isolation: Codex draft image cannot be read as Antigravity.
    await assert.rejects(
      antigravityImageAttachments(origin, convId, [{ id: 'codex-1', name: 'codex.png', size: smallPng.byteLength }]),
      /与当前对话不匹配/,
    );

    // Rejects > 8 images.
    const nine: DraftImage[] = Array.from({ length: maxAntigravityImages + 1 }, (_, i) => ({
      id: `ag-${i}`, name: `img-${i}.png`, size: 16,
    }));
    await assert.rejects(antigravityImageAttachments(origin, convId, nine), /最多添加 8 张/);

    // importDraftImages reports 8-image limit for antigravity.
    const dummyFiles = Array.from({ length: 2 }, () => new File([smallPng], 'a.png', { type: 'image/png' }));
    await assert.rejects(importDraftImages(origin, convId, dummyFiles, 1, 'antigravity'), /最多添加 8 张/);
  } finally {
    mocks.restore();
  }
});

test('projectAntigravityHistoryItems projects valid desktop image paths and keeps image-only user messages visible', () => {
  const wrappedEmptyUser = '<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-02T04:57:53-05:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Claude Sonnet 5.5.\n</USER_SETTINGS_CHANGE>';
  const metadataOnly = '<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-02T04:57:53-05:00.\n</ADDITIONAL_METADATA>';

  const projected = projectAntigravityHistoryItems([
    {
      id: 'u-text-img',
      kind: 'user',
      text: '看看这张截图',
      images: ['E:\\Projects\\shots\\a.png', 'https://evil.invalid/leak.png', '../escape.png', 'E:/Projects/notes.txt'],
      createdAt: '2026-12-05T10:00:00.000Z',
    },
    {
      id: 'u-img-only',
      kind: 'user',
      text: '',
      images: ['C:/Users/example/pic.webp'],
      createdAt: '2026-12-05T10:01:00.000Z',
    },
    {
      id: 'u-envelope-img-only',
      kind: 'user',
      text: wrappedEmptyUser,
      images: ['D:/screens/diagram.jpg'],
      createdAt: '2026-12-05T10:02:00.000Z',
    },
    {
      id: 'u-metadata-no-img',
      kind: 'user',
      text: metadataOnly,
      createdAt: '2026-12-05T10:03:00.000Z',
    },
    {
      id: 'a-empty',
      kind: 'assistant',
      text: '   ',
      createdAt: '2026-12-05T10:04:00.000Z',
    },
    {
      id: 'a-reply',
      kind: 'assistant',
      text: '已收到图片。',
      createdAt: '2026-12-05T10:05:00.000Z',
    },
  ]);

  assert.deepEqual(
    projected.map(m => ({ key: m.key, kind: m.kind, text: m.text, images: m.images })),
    [
      { key: 'u-text-img', kind: 'user', text: '看看这张截图', images: [{ path: 'E:/Projects/shots/a.png' }] },
      { key: 'u-img-only', kind: 'user', text: '', images: [{ path: 'C:/Users/example/pic.webp' }] },
      { key: 'u-envelope-img-only:model-change', kind: 'system', text: '模型切换为 Claude Sonnet 5.5', images: undefined },
      { key: 'u-envelope-img-only', kind: 'user', text: '', images: [{ path: 'D:/screens/diagram.jpg' }] },
      { key: 'a-reply', kind: 'assistant', text: '已收到图片。', images: undefined },
    ],
  );
});

test('selectAntigravitySendMode blocks steer with images while allowing idle, native, and queue', () => {
  const caps = { queue: true, steer: true, nativeSend: true };

  // Explicit steer with images -> error.
  assert.deepEqual(
    selectAntigravitySendMode({ status: 'running', revision: 'r1', canQueue: true, canSteer: true }, convId, caps, 'steer', true),
    { error: ANTIGRAVITY_STEER_IMAGES_ERROR },
  );

  // Running with only steer available (canQueue false) + images -> error (never falls back to steer).
  assert.deepEqual(
    selectAntigravitySendMode({ status: 'running', revision: 'r1', canQueue: false, canSteer: true }, convId, caps, 'idle', true),
    { error: ANTIGRAVITY_STEER_IMAGES_ERROR },
  );

  // Running with queue available + images -> queue.
  assert.deepEqual(
    selectAntigravitySendMode({ status: 'running', revision: 'r1', canQueue: true, canSteer: true }, convId, caps, 'queue', true),
    { mode: 'queue', revision: 'r1' },
  );

  // Idle / native with images -> idle / native.
  assert.deepEqual(
    selectAntigravitySendMode({ status: 'idle', revision: 'r2', canSteer: false }, convId, caps, 'idle', true),
    { mode: 'idle', revision: 'r2' },
  );
  assert.deepEqual(
    selectAntigravitySendMode({ status: 'unknown', revision: null, nativeRevision: convId, canSteer: false }, convId, caps, 'idle', true),
    { mode: 'native', revision: convId },
  );

  // Text-only steer still works.
  assert.deepEqual(
    selectAntigravitySendMode({ status: 'running', revision: 'r1', canQueue: false, canSteer: true }, convId, caps, 'steer', false),
    { mode: 'steer', revision: 'r1' },
  );
});

test('Antigravity draft enforces 8-image limit and clearSent clears sent text/images even while working without losing newer edits', () => {
  const storage = memoryStorage();
  const drafts = createCodexDrafts(storage);
  const draft = drafts.open(origin, convId, 'antigravity');
  const eight = Array.from({ length: 8 }, (_, i) => ({ id: `img-${i}`, name: `p${i}.png`, size: 100 + i }));
  assert.equal(draft.addImages(eight), true);
  assert.equal(draft.addImages([{ id: 'img-9', name: 'extra.png', size: 100 }]), false);

  // Simulate in-flight send (`working === true`) receiving immediate `applied` receipt.
  draft.edit('带图消息');
  const op = draft.begin()!;
  assert.equal(draft.get().working, true);
  draft.clearSent('带图消息', eight);
  op.finish();
  assert.deepEqual(draft.get(), { text: '', uncertain: false, working: false });

  // Simulate queued message with image while user adds a new edit + second image before `applied`.
  const img1 = { id: 'q-1', name: 'q1.png', size: 50 };
  const img2 = { id: 'q-2', name: 'q2.png', size: 60 };
  draft.edit('排队文本');
  draft.addImages([img1]);
  draft.edit('下一条新草稿');
  draft.addImages([img2]);
  draft.clearSent('排队文本', [img1]);
  assert.equal(draft.get().text, '下一条新草稿');
  assert.deepEqual(draft.get().images, [img2]);
});

test('parsePendingControl preserves validated draft images and rejects oversized image lists', () => {
  const validPayload = JSON.stringify({
    opId,
    action: 'send_model',
    text: '',
    images: [{ id: 'a1', name: 'shot.png', size: 123 }],
    since: 1000,
    status: 'pending',
  });
  const parsed = parsePendingControl(validPayload);
  assert.ok(parsed);
  assert.deepEqual(parsed.images, [{ id: 'a1', name: 'shot.png', size: 123 }]);

  const tooMany = JSON.stringify({
    opId,
    action: 'send_model',
    text: '',
    images: Array.from({ length: 9 }, (_, i) => ({ id: `a${i}`, name: 'shot.png', size: 123 })),
    since: 1000,
    status: 'pending',
  });
  assert.equal(parsePendingControl(tooMany), null);
});

test('outbox prepareAntigravity queues images only by explicit choice and retries for idle otherwise', async () => {
  const imageItem = (mode: 'idle' | 'queue' | 'steer', model?: string): OutboxItem => ({
    id: opId,
    ref: { gateway: origin, provider: 'antigravity', conversationId: convId },
    intent: { kind: 'message', text: '', images: [{ id: 'i1', name: 'a.png', size: 100 }], mode, ...(model ? { model } : {}) },
    createdAt: 1000,
  });

  // Running + canQueue=false + canSteer=true -> MUST throw OutboxRetry (never steer!).
  await assert.rejects(
    prepareAntigravity(imageItem('steer'), {
      readAntigravityMessages: async () => ({
        provider: 'antigravity', conversationId: convId, status: 'running', revision: 'rev-1',
        canSteer: true, canQueue: false, items: [], nextCursor: null,
      }),
      getAntigravityControl: async () => { throw new Error('unexpected'); },
    }),
    OutboxRetry,
  );

  // Reconnection must not convert a normal image message to a queued turn.
  await assert.rejects(prepareAntigravity(imageItem('idle'), {
    readAntigravityMessages: async () => ({
      provider: 'antigravity', conversationId: convId, status: 'running', revision: 'rev-1',
      canSteer: true, canQueue: true, items: [], nextCursor: null,
    }),
    getAntigravityControl: async () => { throw new Error('unexpected'); },
  }));
  const queuedPlan = await prepareAntigravity(imageItem('queue'), {
    readAntigravityMessages: async () => ({
      provider: 'antigravity', conversationId: convId, status: 'running', revision: 'rev-1',
      canSteer: true, canQueue: true, items: [], nextCursor: null,
    }),
    getAntigravityControl: async () => { throw new Error('unexpected'); },
  });
  assert.deepEqual(queuedPlan, { route: 'ag', mode: 'queue', revision: 'rev-1' });

  // Idle with model -> ag-control send_model.
  const modelPlan = await prepareAntigravity(imageItem('idle', 'claude-sonnet-5-5'), {
    readAntigravityMessages: async () => ({
      provider: 'antigravity', conversationId: convId, status: 'idle', revision: 'rev-2',
      canSteer: false, items: [], nextCursor: null,
    }),
    getAntigravityControl: async () => ({
      provider: 'antigravity', conversationId: convId, revision: 'rev-2', stateVersion: 'sv-1',
      models: [{ id: 'claude-sonnet-5-5', label: 'Claude' }], requests: [], canStop: false, canSendModel: true, runState: 'idle',
    }),
  });
  assert.deepEqual(modelPlan, {
    route: 'ag-control', action: 'send_model', revision: 'rev-2', stateVersion: 'sv-1', model: 'claude-sonnet-5-5',
  });
});

test('outbox executeAntigravityOutbox sends encoded images on ag and ag-control, blocks steer, and never re-sends when attempted', async () => {
  const encoded: AntigravityImageAttachment[] = [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'a.png' }];
  const sentCalls: unknown[] = [];
  const controlCalls: unknown[] = [];
  let pollCalls = 0;
  let encodeCalls = 0;

  const api = {
    sendAntigravityMessage: async (input: unknown) => {
      sentCalls.push(input);
      return { provider: 'antigravity' as const, opId, conversationId: convId, mode: 'idle' as const, status: 'applied' as const };
    },
    submitAntigravityControl: async (input: unknown) => {
      controlCalls.push(input);
      return { provider: 'antigravity' as const, opId, conversationId: convId, action: 'send_model' as const, status: 'applied' as const };
    },
    stopAntigravityNext: async () => { throw new Error('unexpected'); },
    getAntigravityOperation: async () => {
      pollCalls++;
      return { provider: 'antigravity' as const, opId, conversationId: convId, mode: 'idle' as const, status: 'applied' as const };
    },
    getAntigravityControlOperation: async () => {
      pollCalls++;
      return { provider: 'antigravity' as const, opId, conversationId: convId, action: 'send_model' as const, status: 'applied' as const };
    },
  };
  const encodeImages = async () => { encodeCalls++; return encoded; };

  const item: OutboxItem = {
    id: opId,
    ref: { gateway: origin, provider: 'antigravity', conversationId: convId },
    intent: { kind: 'message', text: '', images: [{ id: 'i1', name: 'a.png', size: 100 }], mode: 'idle' },
    createdAt: 1000,
  };

  // 1) ag idle image-only send.
  await executeAntigravityOutbox(item, { route: 'ag', mode: 'idle', revision: 'rev-1' }, api, encodeImages);
  assert.equal(sentCalls.length, 1);
  assert.deepEqual(sentCalls[0], {
    gateway: origin, conversationId: convId, opId, revision: 'rev-1', mode: 'idle', text: '', images: encoded,
  });

  // 2) ag-control send_model image-only send.
  await executeAntigravityOutbox(
    { ...item, intent: { ...item.intent, kind: 'message', text: '', images: [{ id: 'i1', name: 'a.png', size: 100 }], mode: 'idle', model: 'm1' } },
    { route: 'ag-control', action: 'send_model', revision: 'rev-1', stateVersion: 'sv-1', model: 'm1' },
    api,
    encodeImages,
  );
  assert.equal(controlCalls.length, 1);
  assert.deepEqual(controlCalls[0], {
    gateway: origin, conversationId: convId, opId, revision: 'rev-1', stateVersion: 'sv-1',
    action: 'send_model', model: 'm1', text: '', images: encoded,
  });

  // 3) Defense-in-depth: ag steer with images throws without calling sendAntigravityMessage.
  await assert.rejects(
    executeAntigravityOutbox(item, { route: 'ag', mode: 'steer', revision: 'rev-1' }, api, encodeImages),
    /下一步引导暂不支持附带图片/,
  );
  assert.equal(sentCalls.length, 1);

  // 4) Already attempted -> polls receipt without re-encoding or re-sending!
  const beforeEncode = encodeCalls;
  await executeAntigravityOutbox({ ...item, attempted: true }, { route: 'ag', mode: 'idle', revision: 'rev-1' }, api, encodeImages);
  assert.equal(pollCalls, 1);
  assert.equal(encodeCalls, beforeEncode);
  assert.equal(sentCalls.length, 1);
});

test('a normal send during a run steers the next step and never opts into an idle wait', () => {
  const active = { status: 'running' as const, revision: 'r', canQueue: true, canSteer: true };
  const caps = { queue: true, steer: true, nativeSend: true };
  assert.deepEqual(selectAntigravitySendMode(active, convId, caps, 'idle', false), { mode: 'steer', revision: 'r' });
  assert.deepEqual(selectAntigravitySendMode(active, convId, caps, 'queue', false), { mode: 'queue', revision: 'r' });
  assert.equal(selectAntigravitySendMode({ ...active, canSteer: false }, convId, caps, 'idle', false), undefined);
  assert.deepEqual(selectAntigravitySendMode({ ...active, backgroundRunning: true }, convId, caps, 'idle', false),
    { mode: 'idle', revision: 'r' });
});
