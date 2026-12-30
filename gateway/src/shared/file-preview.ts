export type PreviewTarget =
  | { kind: 'file'; path: string; line?: number }
  | { kind: 'url'; url: string };

export interface PreviewSanitizedNulls {
  count: number;
  firstOffset: number;
  firstLine: number;
  firstColumn: number;
}

export type PreviewFailureReason =
  | 'binary'
  | 'invalid_utf8'
  | 'too_large'
  | 'not_found'
  | 'forbidden';

export interface PreviewFile {
  path: string;
  name: string;
  kind: 'text' | 'markdown' | 'html' | 'image' | 'pdf' | 'office' | 'binary';
  contentUrl: string;
  previewUrl?: string;
  revision?: string;
  text?: string;
  truncated: boolean;
  sanitizedNulls?: PreviewSanitizedNulls;
  reason?: PreviewFailureReason;
}

export function previewVersionUrl(url: string, revision: string | undefined): string {
  return revision ? `${url}${url.includes('?') ? '&' : '?'}revision=${encodeURIComponent(revision)}` : url;
}

export function normalizePreviewPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+([a-z]:\/)/i, '$1');
}

export function previewContentUrl(filePath: string): string {
  return '/api/file-preview/content/' + normalizePreviewPath(filePath).split('/').map(encodeURIComponent).join('/');
}
