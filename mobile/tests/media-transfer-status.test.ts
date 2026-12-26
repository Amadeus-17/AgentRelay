import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyImagePreviewError,
  formatImageTransferProgress,
  formatTransferBytes,
  mediaProgressKey,
} from '../src/history-file-cache';

test('formatImageTransferProgress displays explicit stages and sub-1% byte progress without PII', () => {
  assert.equal(formatTransferBytes(0), '0 B');
  assert.equal(formatTransferBytes(131_072), '128 KB');
  assert.equal(formatTransferBytes(1_071_173), '1.0 MB');
  assert.equal(formatTransferBytes(21_334_397), '20.3 MB');

  assert.equal(
    formatImageTransferProgress({ stage: 'request', bytesRead: 0 }),
    '连接请求 · 正在连接电脑…',
  );
  assert.equal(
    formatImageTransferProgress({ stage: 'ttfb', bytesRead: 0 }),
    '等待首字节 · 正在等待电脑响应…',
  );
  assert.equal(
    formatImageTransferProgress({ stage: 'transfer', bytesRead: 65_536, totalBytes: 21_334_397 }),
    '传输中 · 64 KB / 20.3 MB · 0.3%',
  );
  assert.equal(
    formatImageTransferProgress({ stage: 'decode', bytesRead: 1_071_173, totalBytes: 1_071_173 }),
    '解析渲染 · 正在解码图片…',
  );
  // Path-containing native text is rejected and replaced with clean sanitized stage formatting.
  const sanitized = formatImageTransferProgress({
    stage: 'transfer',
    bytesRead: 262_144,
    totalBytes: 1_071_173,
    statusText: '传输中 D:\\PrivatePaper\\secret.png',
  });
  assert.equal(sanitized.includes('PrivatePaper'), false);
  assert.equal(sanitized, '传输中 · 256 KB / 1.0 MB · 24%');
});

test('classifyImagePreviewError differentiates transfer stalls, resets, decode failures, 4xx, and legacy fallback', () => {
  const stall = classifyImagePreviewError({
    code: 'TRANSFER_TIMEOUT',
    message: '传输中阶段停顿超时（已传 256 KB / 1.0 MB）：连接长时间未收到新数据，可重试继续。',
    data: { reason: 'network', stage: 'transfer', failureReason: 'transfer_stall', bytesRead: 262_144, totalBytes: 1_071_173 },
  });
  assert.equal(stall.kind, 'network');
  assert.equal(stall.stage, 'transfer');
  assert.equal(stall.retryable, true);
  assert.match(stall.message, /传输中.*256 KB/);

  const reset = classifyImagePreviewError({
    code: 'TRANSFER_INTERRUPTED',
    data: { reason: 'network', stage: 'transfer', failureReason: 'connection_reset', bytesRead: 131_072, totalBytes: 1_071_173 },
  });
  assert.equal(reset.kind, 'network');
  assert.equal(reset.retryable, true);
  assert.match(reset.message, /传输中阶段连接重置（已传 128 KB \/ 1\.0 MB） · 重试/);

  const decode = classifyImagePreviewError({
    code: 'IMAGE_FORMAT',
    message: '解析渲染阶段解析失败（已传 1.0 MB）：图片内容损坏或无法解码，请在电脑检查原文件。',
    data: { reason: 'format', stage: 'decode', failureReason: 'decode_failed', bytesRead: 1_071_173, totalBytes: 1_071_173 },
  });
  assert.equal(decode.kind, 'format');
  assert.equal(decode.stage, 'decode');
  assert.equal(decode.retryable, false);
  assert.match(decode.message, /解析渲染/);

  const tooLarge = classifyImagePreviewError({
    code: 'IMAGE_TOO_LARGE',
    data: { reason: 'too_large', stage: 'decode', failureReason: 'too_large', bytesRead: 8_388_608 },
  });
  assert.equal(tooLarge.kind, 'too_large');
  assert.equal(tooLarge.retryable, false);

  const forbidden = classifyImagePreviewError({
    code: 'FORBIDDEN',
    data: { reason: 'forbidden', stage: 'request', failureReason: 'forbidden', httpStatus: 403 },
  });
  assert.equal(forbidden.kind, 'forbidden');
  assert.equal(forbidden.retryable, false);

  // Legacy/unstructured fallback preserves backward-compatible retry copy for existing fixtures.
  const legacy = classifyImagePreviewError({
    code: 'HTTP_ERROR',
    message: 'mock image unavailable',
    data: { httpStatus: 404, definite: true },
  });
  assert.equal(legacy.kind, 'network');
  assert.equal(legacy.retryable, true);
  assert.equal(legacy.message, '图片暂不可用，重试');

  // Path leakage in raw error messages is always stripped.
  const leaked = classifyImagePreviewError({
    code: 'TRANSFER_INTERRUPTED',
    message: '读取 D:/Private/secret.png 失败',
    data: { reason: 'network', stage: 'transfer', failureReason: 'network_changed', bytesRead: 4096 },
  });
  assert.equal(leaked.message.includes('Private'), false);
  assert.equal(leaked.retryable, true);
});

test('mediaProgressKey matches Android Kotlin implementation bit-for-bit with zero path leakage', () => {
  const key = mediaProgressKey('https://pc.example.ts.net:4546/', 'D:/Test/论文.png');
  assert.equal(key, 'm_45a55d4708b3e073');
  assert.match(key, /^m_[0-9a-f]{16}$/);
  assert.equal(key.includes('pc.example'), false);
  assert.equal(key.includes('论文'), false);
});
