import { previewTarget } from '../../gateway/src/client/preview-links';
import { normalizePreviewPath } from '../../gateway/src/shared/file-preview';

export type HistoryImageSource = { url: string } | { path: string };

const inlineImage = /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif);base64,/i;
const imageFile = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const textFile = /\.(?:md|markdown|txt|csv|tsv|json|log)$/i;
const pagedDocumentFile = /\.(?:pdf|ppt|pptx|doc|docx|xls|xlsx|odt|ods|odp|rtf)$/i;
const isDrivePath = (value: string) => /^[A-Za-z]:\/[^\x00-\x1f:]+$/.test(value);

export function isInlineHistoryImage(value: string): boolean {
  return inlineImage.test(value);
}

// One viewer and one revision. A tap can reuse a pending next-page prefetch.
export function documentPageLoader(read: (page: number) => Promise<{ url: string }>) {
  const cache = new Map<number, string>();
  const pending = new Map<number, Promise<string>>();
  function load(page: number): Promise<string> {
    const cached = cache.get(page);
    if (cached) {
      cache.delete(page);
      cache.set(page, cached);
      return Promise.resolve(cached);
    }
    const existing = pending.get(page);
    if (existing) return existing;
    const request = read(page).then(({ url }) => {
      if (!isInlineHistoryImage(url)) throw Error('文档页面图像无效。');
      if (pending.get(page) === request) {
        cache.set(page, url);
        if (cache.size > 16) cache.delete(cache.keys().next().value!);
      }
      return url;
    }).finally(() => {
      if (pending.get(page) === request) pending.delete(page);
    });
    pending.set(page, request);
    return request;
  }
  return { load, clear() { cache.clear(); pending.clear(); } };
}

export function historyFile(href: string, cwd = ''): { path: string; type: 'image' | 'text' | 'pages' } | undefined {
  if (href.length > 4096 || /^\/\//.test(href)) return;
  const target = previewTarget(href, cwd);
  if (target?.kind !== 'file' || !isDrivePath(target.path)) return;
  if (imageFile.test(target.path)) return { path: target.path, type: 'image' };
  if (textFile.test(target.path)) return { path: target.path, type: 'text' };
  if (pagedDocumentFile.test(target.path) && target.path.length <= 4096 &&
      !/[<>"|?*\x7f]|[. ]\/|\/\//.test(target.path) && !/^[\\/]{2}/.test(href)) {
    try {
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodeURIComponent(href))) return;
    } catch { return; }
    return { path: target.path, type: 'pages' };
  }
}

export function downloadableFile(href: string, cwd = ''): { path: string; name: string } | undefined {
  if (href.length > 4096 || /^\/\//.test(href) || /^[\\/]{2}/.test(href)) return;
  const target = previewTarget(href, cwd);
  if (target?.kind !== 'file' || !isDrivePath(target.path) || target.path.length > 4096) return;
  if (/[<>"|?*\x7f]|[. ]\/|\/\//.test(target.path)) return;
  try {
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodeURIComponent(href))) return;
  } catch { return; }
  const name = target.path.split('/').at(-1);
  if (!name || name === '.' || name === '..') return;
  return { path: target.path, name };
}

export function desktopHistoryImage(path: string): HistoryImageSource | undefined {
  const normalized = normalizePreviewPath(path);
  if (normalized.length <= 4096 && isDrivePath(normalized) && imageFile.test(normalized)) return { path: normalized };
}

export function markdownHistoryImage(src: string, cwd = ''): HistoryImageSource | undefined {
  if (isInlineHistoryImage(src) || /^https:\/\//i.test(src)) return { url: src };
  const file = historyFile(src, cwd);
  if (file?.type === 'image') return { path: file.path };
}
