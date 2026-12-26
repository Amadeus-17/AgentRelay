import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyFile, markdownHistoryImage } from '../src/history-media';

test('Windows PDF links from chat use the native reader with optional one-based page', () => {
  const href = 'file:///D:/Test/%E8%AE%BA%E6%96%87%20%23100%25.PDF';
  assert.deepEqual(historyFile(href, '', 'antigravity'), { path: 'D:/Test/论文 #100%.PDF', type: 'pdf' });
  assert.deepEqual(historyFile(href + '#page=13', '', 'codex'), { path: 'D:/Test/论文 #100%.PDF', type: 'pdf', page: 13 });
  assert.deepEqual(historyFile('../docs/main.pdf#page=2', 'D:\\Project\\build', 'antigravity'),
    { type: 'pdf', path: 'D:/Project/docs/main.pdf', page: 2 });
  assert.equal(markdownHistoryImage(href, '', 'antigravity'), undefined);
  assert.deepEqual(historyFile('D:/source/readme.md#L7'), { path: 'D:/source/readme.md', type: 'text' });
});

test('the PDF reader cannot substitute an external URL or another provider file scope', () => {
  for (const href of ['file://server/share/test.pdf', '//server/share/test.pdf', 'https://example.com/test.pdf',
    'javascript:foo.pdf', '/api/file-preview/content/report.pdf', 'content://app/foo.pdf', 'fake.pdf.exe',
    'bad%00name.pdf', 'file:///D:/file.pdf?download=true', 'file:///D:/file.pdf#page=-2']) {
    assert.equal(historyFile(href, 'C:/project', 'codex'), undefined, href);
  }
  assert.equal(historyFile('report.pdf', '', 'antigravity'), undefined);
  assert.equal(historyFile('D:/Win/report.pdf', 'D:/Win', 'claude'), undefined);
  assert.equal(historyFile('report.pdf', '/home/user/project', 'claude'), undefined);
});
