import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryFileLink } from '../src/ui/HistoryImage';
import { PreviewComposer, PreviewComposerProvider } from '../src/ui/PreviewComposer';
import test from 'node:test';
import assert from 'node:assert/strict';
import { documentPageLoader, downloadableFile, historyFile, markdownHistoryImage } from '../src/history-media';

test('shares in-flight reads, evicts old pages, and discards late results on close', async () => {
  const reads: number[] = [];
  const loader = documentPageLoader(async page => {
    reads.push(page);
    return { url: 'data:image/webp;base64,UklGRg==' };
  });
  const prefetch = loader.load(1);
  assert.equal(loader.load(1), prefetch);
  await prefetch;
  for (let i = 2; i <= 16; i++) await loader.load(i);
  await loader.load(1);
  await loader.load(17);
  await loader.load(2);
  assert.deepEqual(reads.slice(16), [17, 2]);
  const late = loader.load(18);
  loader.clear();
  await late;
  await loader.load(18);
  await loader.load(1);
  assert.deepEqual(reads.slice(-3), [18, 18, 1]);
});

test('does not cache failed prefetches', async () => {
  let count = 0;
  const loader = documentPageLoader(async () => {
    if (++count === 1) throw Error('暂时不可用');
    return { url: 'data:image/png;base64,iVBORw==' };
  });
  await assert.rejects(loader.load(2), /暂时不可用/);
  assert.match(await loader.load(2), /^data:image\/png/);
});

test('opens local Office and PDF links in the paged viewer', () => {
  for (const ext of ['ppt', 'pptx', 'doc', 'docx', 'xls', 'xlsx', 'odt', 'ods', 'odp', 'rtf', 'pdf', 'PDF']) {
    const file = { type: 'pages', path: `D:/项目/report 1.${ext}` };
    assert.deepEqual(historyFile(`report%201.${ext}`, 'D:\\项目'), file);
    assert.deepEqual(historyFile(`file:///D:/项目/report%201.${ext}`), file);
    assert.deepEqual(historyFile(file.path), file);
    assert.equal(markdownHistoryImage(file.path), undefined);
  }
  assert.deepEqual(historyFile('D:/a.md'), { type: 'text', path: 'D:/a.md' });
  assert.deepEqual(historyFile('D:/a.png'), { type: 'image', path: 'D:/a.png' });
});

test('rejects non-local, unsupported and unsafe document links', () => {
  for (const href of ['https://host/a.pdf', '//server/share/a.pdf', 'file://host/share/a.pdf', 'data:foo.pdf',
    'D:/file.docm', 'D:/a.pdf.exe', 'D:/x.txt:a.pdf', 'D:/a%00.pdf', 'D:/a//b.pdf', 'D:/a?.pdf',
    '%2E%2E/a.pdf', 'D:/dir/../x.doc', 'D:/a%FF.pdf', 'D:/' + 'x'.repeat(4096) + '.pdf']) {
    assert.equal(historyFile(href, 'D:/project'), undefined, href);
  }
  assert.equal(historyFile('relative.pdf'), undefined);
});

test('unsupported links stay in the app and only web links can navigate', () => {
  const render = (href: string) => renderToStaticMarkup(createElement(HistoryFileLink, {
    origin: 'https://paired.test', link: { href, children: 'link' },
  }));
  for (const href of ['file:///D:/repo/app.ts', 'D:/repo/run.ps1', 'conversation://abc', 'javascript:void(0)', 'https://']) {
    assert.match(render(href), /^<button type="button" class="dd-history-file-link">link<\/button>$/);
  }
  assert.equal(render('https://example.com'), '<a href="https://example.com" target="_blank" rel="noopener noreferrer">link</a>');
});

test('PreviewComposer renders nothing outside chat context and mirrors chat draft inside provider', () => {
  assert.equal(renderToStaticMarkup(createElement(PreviewComposer)), '');
  const html = renderToStaticMarkup(createElement(PreviewComposerProvider, {
    value: {
      draft: '把第 3 页图表标题改大',
      onDraftChange() {},
      onVoiceEdited() {},
      onSend: () => true,
      canCompose: true,
      sendDisabled: false,
      primaryLabel: '发送',
      placeholder: '发消息…',
      running: false,
    },
    children: createElement(PreviewComposer),
  }));
  assert.match(html, /dd-preview-composer/);
  assert.match(html, /把第 3 页图表标题改大/);
  assert.match(html, /aria-label="发送"/);
});

test('downloadableFile accepts local drive files of any extension and rejects unsafe links', () => {
  assert.deepEqual(downloadableFile('file:///D:/work/archive.zip'), { path: 'D:/work/archive.zip', name: 'archive.zip' });
  assert.deepEqual(downloadableFile('D:/work/script.py'), { path: 'D:/work/script.py', name: 'script.py' });
  assert.deepEqual(downloadableFile('result.xlsx', 'D:\\work'), { path: 'D:/work/result.xlsx', name: 'result.xlsx' });
  assert.equal(downloadableFile('https://example.com/a.pdf'), undefined);
  assert.equal(downloadableFile('D:/work/../secret.txt'), undefined);
  assert.equal(downloadableFile('//server/share/a.zip'), undefined);
});
