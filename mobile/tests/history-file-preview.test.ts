import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acquireHistoryFile,
  classifyDocumentPreviewError,
  formatSanitizedNullsNotice,
  normalizeSanitizedNulls,
} from '../src/history-file-cache';

test('formatSanitizedNullsNotice renders exact Chinese notice for offset 0, offset 197, and >8 KiB positions', () => {
  assert.equal(
    formatSanitizedNullsNotice({ count: 1, firstOffset: 0, firstLine: 1, firstColumn: 1 }),
    '预览副本已替换 1 处异常空字符（首处位于第 1 行第 1 列，字节偏移 0），电脑原文件未改动。',
  );
  assert.equal(
    formatSanitizedNullsNotice({ count: 1, firstOffset: 197, firstLine: 3, firstColumn: 73 }),
    '预览副本已替换 1 处异常空字符（首处位于第 3 行第 73 列，字节偏移 197），电脑原文件未改动。',
  );
  assert.equal(
    formatSanitizedNullsNotice({ count: 2, firstOffset: 9421, firstLine: 120, firstColumn: 15 }),
    '预览副本已替换 2 处异常空字符（首处位于第 120 行第 15 列，字节偏移 9421），电脑原文件未改动。',
  );
});

test('normalizeSanitizedNulls accepts valid metadata and drops malformed shapes', () => {
  assert.deepEqual(
    normalizeSanitizedNulls({ count: 1, firstOffset: 197, firstLine: 3, firstColumn: 73 }),
    { count: 1, firstOffset: 197, firstLine: 3, firstColumn: 73 },
  );
  for (const invalid of [
    null,
    undefined,
    'invalid',
    { count: 0, firstOffset: 0, firstLine: 1, firstColumn: 1 },
    { count: 1, firstOffset: -1, firstLine: 1, firstColumn: 1 },
    { count: 1, firstOffset: 0, firstLine: 0, firstColumn: 1 },
    { count: 1, firstOffset: 0, firstLine: 1, firstColumn: 0 },
    { count: 1.5, firstOffset: 0, firstLine: 1, firstColumn: 1 },
    { count: '1', firstOffset: 0, firstLine: 1, firstColumn: 1 },
  ]) {
    assert.equal(normalizeSanitizedNulls(invalid), undefined);
  }
});

test('classifyDocumentPreviewError maps binary, format, and invalid UTF-8 errors without promoting Retry', () => {
  const cases = [
    { code: 'DOCUMENT_BINARY', message: '文件内容异常或为二进制，请在电脑查看。', data: { reason: 'binary' } },
    { code: 'DOCUMENT_INVALID_UTF8', message: '文件编码异常，无法作为文本预览，请在电脑查看。', data: { reason: 'format' } },
    { code: 'DOCUMENT_FORMAT', message: '电脑返回的文件不符合文本预览格式。', data: { reason: 'format' } },
    { code: 'binary_file', message: '此文件包含二进制内容，不能作为代码预览。', data: { httpStatus: 422 } },
    { code: 'unsupported_file', message: '目前支持常见代码、文本和图片预览，请在电脑打开此文件。', data: { httpStatus: 422 } },
    new Error('不是可预览的文本文件。'),
  ];
  for (const error of cases) {
    const result = classifyDocumentPreviewError(error);
    assert.equal(result.kind, 'format');
    assert.equal(result.message, '文件内容异常或为二进制，请在电脑查看');
    assert.equal(result.retryable, false);
  }
  assert.equal(
    classifyDocumentPreviewError({ code: 'DOCUMENT_INVALID_UTF8', data: { reason: 'invalid_utf8' } }).detail,
    '文件内容不是有效的 UTF-8 文本。',
  );
});

test('classifyDocumentPreviewError distinguishes forbidden, not_found, and too_large without primary Retry CTA', () => {
  const forbidden = classifyDocumentPreviewError({
    code: 'DOCUMENT_FORBIDDEN',
    message: '当前无权读取该文件，请在电脑查看。',
    data: { reason: 'forbidden', httpStatus: 403 },
  });
  assert.equal(forbidden.kind, 'forbidden');
  assert.equal(forbidden.message, '当前无权读取该文件，请在电脑查看');
  assert.equal(forbidden.retryable, false);

  const claudeForbidden = classifyDocumentPreviewError({
    code: 'file_outside_project',
    message: '只能预览这条 Claude 会话所在项目中的普通文件。',
    data: { httpStatus: 403 },
  });
  assert.equal(claudeForbidden.kind, 'forbidden');
  assert.equal(claudeForbidden.retryable, false);
  assert.equal(claudeForbidden.detail, '只能预览这条 Claude 会话所在项目中的普通文件。');

  const notFound = classifyDocumentPreviewError({
    code: 'DOCUMENT_NOT_FOUND',
    message: '电脑上未找到该文件，可能已移动或删除。',
    data: { reason: 'not_found', httpStatus: 404 },
  });
  assert.equal(notFound.kind, 'not_found');
  assert.equal(notFound.message, '电脑上未找到该文件，可能已移动或删除');
  assert.equal(notFound.retryable, false);

  const tooLarge = classifyDocumentPreviewError({
    code: 'DOCUMENT_TOO_LARGE',
    message: '文件过大，请在电脑查看。',
    data: { reason: 'too_large', httpStatus: 413 },
  });
  assert.equal(tooLarge.kind, 'too_large');
  assert.equal(tooLarge.message, '文件过大，请在电脑查看');
  assert.equal(tooLarge.retryable, false);
});

test('classifyDocumentPreviewError marks transient network failures retryable and strips leaked local paths', () => {
  for (const error of [
    { code: 'OFFLINE', message: '暂时无法读取附件，请检查网关连接后重试。', data: { reason: 'network' } },
    { code: 'NETWORK_TRANSIENT', message: '电脑网关暂时不可用，请重试。', data: { reason: 'network', httpStatus: 503 } },
    { code: 'ATTACHMENT_READ_FAILED', message: '暂时无法读取电脑上的附件。', data: { reason: 'network' } },
    new Error('socket hang up'),
  ]) {
    const result = classifyDocumentPreviewError(error);
    assert.equal(result.kind, 'network');
    assert.equal(result.retryable, true);
  }

  const leaked = classifyDocumentPreviewError({
    code: 'DOCUMENT_FORBIDDEN',
    message: '无法读取 E:\\Private\\secret.md',
    data: { reason: 'forbidden' },
  });
  assert.equal(leaked.kind, 'forbidden');
  assert.equal(leaked.detail, undefined);
});

test('acquireHistoryFile preserves sanitizedNulls in cache and allows clean retry after transient error', async () => {
  const key = 'synthetic-sanitized-md-' + Date.now();
  let calls = 0;
  const first = acquireHistoryFile(key, async () => {
    calls++;
    if (calls === 1) throw { code: 'OFFLINE', message: '连接中断', data: { reason: 'network' } };
    return {
      type: 'text',
      name: 'synthetic.md',
      text: '# 标题\uFFFD正文',
      truncated: false,
      sanitizedNulls: { count: 1, firstOffset: 197, firstLine: 3, firstColumn: 73 },
    };
  });
  await assert.rejects(first.promise, (err: { code?: string }) => err.code === 'OFFLINE');
  first.release();

  const second = acquireHistoryFile(key, async () => {
    calls++;
    return {
      type: 'text',
      name: 'synthetic.md',
      text: '# 标题\uFFFD正文',
      truncated: false,
      sanitizedNulls: { count: 1, firstOffset: 197, firstLine: 3, firstColumn: 73 },
    };
  });
  const loaded = await second.promise;
  assert.equal(loaded.type, 'text');
  assert.deepEqual(loaded.sanitizedNulls, { count: 1, firstOffset: 197, firstLine: 3, firstColumn: 73 });
  second.release();
});
