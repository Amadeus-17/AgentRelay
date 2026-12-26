import { previewTarget } from '../../gateway/src/client/preview-links';
import { normalizePreviewPath } from '../../gateway/src/shared/file-preview';

export type HistoryImageSource = { url: string } | { path: string };

const inlineImage = /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif);base64,/i;
const imageFile = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const textFile = /\.(?:md|markdown|txt|csv|tsv|json|log)$/i;
const isDrivePath = (value: string) => /^[A-Za-z]:\/[^\x00-\x1f:]+$/.test(value);

export function isInlineHistoryImage(value: string): boolean {
  return inlineImage.test(value);
}

export function historyFile(href: string, cwd = ''): { path: string; type: 'image' | 'text' } | undefined {
  if (href.length > 4096 || /^\/\//.test(href)) return;
  const target = previewTarget(href, cwd);
  if (target?.kind !== 'file' || !isDrivePath(target.path)) return;
  if (imageFile.test(target.path)) return { path: target.path, type: 'image' };
  if (textFile.test(target.path)) return { path: target.path, type: 'text' };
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
