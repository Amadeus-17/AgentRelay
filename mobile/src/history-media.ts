import type { ProviderId } from './conversation-ref';
import { previewTarget } from '../../gateway/src/client/preview-links';
import { normalizePreviewPath } from '../../gateway/src/shared/file-preview';

export type HistoryImageSource = { url: string } | { path: string };

const inlineImage = /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif);base64,/i;
const imageFile = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const htmlFile = /\.(?:html?)$/i;
const textFile = /\.(?:md|markdown|txt|csv|tsv|json|log)$/i;
const codeFile = /\.(?:py|ts|tsx|js|jsx|mjs|cjs|kt|kts|java|cs|c|cc|cpp|cxx|h|hpp|v|sv|sp|cir|yaml|yml|toml|sh|ps1|sql|html?|css|scss|xml|ini|cfg|rs|go|bat|gradle|cmake|m|r)$/i;
const isDrivePath = (value: string) => /^[A-Za-z]:\/[^\x00-\x1f:]+$/.test(value);

export function isInlineHistoryImage(value: string): boolean {
  return inlineImage.test(value);
}

export function historyFile(href: string, cwd = '', provider?: ProviderId): { path: string; type: 'image' | 'text' | 'html' } | { path: string; type: 'pdf'; page?: number } | undefined {
  if (href.length > 4096 || /^\/\//.test(href)) return;
  const anchor = /\.pdf(#page=([1-9]\d{0,8}))$/i.exec(href);
  const target = previewTarget(anchor ? href.slice(0, -anchor[1].length) : href, cwd);
  if (target?.kind !== 'file' || !(isDrivePath(target.path) || provider === 'claude' && /^\/(?!\/)[^\x00-\x1f]+$/.test(target.path))) return;
  // Claude has a separate conversation-scoped file API, currently limited to text, HTML and images.
  if (provider !== 'claude' && /\.pdf$/i.test(target.path)) {
    return { path: target.path, type: 'pdf', ...(anchor && { page: Number(anchor[2]) }) };
  }
  if (imageFile.test(target.path)) return { path: target.path, type: 'image' };
  if (htmlFile.test(target.path)) return { path: target.path, type: 'html' };
  if (textFile.test(target.path) || provider === 'claude' && codeFile.test(target.path)) return { path: target.path, type: 'text' };
}

export function desktopHistoryImage(path: string): HistoryImageSource | undefined {
  const normalized = normalizePreviewPath(path);
  if (normalized.length <= 4096 && isDrivePath(normalized) && imageFile.test(normalized)) return { path: normalized };
}

export function markdownHistoryImage(src: string, cwd = '', provider?: ProviderId): HistoryImageSource | undefined {
  if (isInlineHistoryImage(src) && src.length <= 1_500_000) return { url: src };
  const file = historyFile(src, cwd, provider);
  if (file?.type === 'image') return { path: file.path };
}

export function isLocalHistoryLink(href: string, cwd = ''): boolean {
  return previewTarget(href, cwd)?.kind === 'file';
}
