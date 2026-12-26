import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { MiB } from './history-page.js';

// All offsets are byte positions. End is exclusive, including the final LF if present.
export interface Span { start: number; end: number }
export type TranscriptLine = Span & { bytes: Buffer; abbreviated?: boolean };

export async function readRange(handle: FileHandle, start: number, end: number) {
  const buffer = Buffer.allocUnsafe(end - start);
  for (let offset = 0; offset < buffer.length;) {
    const { bytesRead } = await handle.read(buffer, offset, Math.min(MiB, buffer.length - offset), start + offset);
    if (!bytesRead) throw Error('Transcript changed during read');
    offset += bytesRead;
  }
  return buffer;
}

export async function transcriptAnchor(handle: FileHandle, end: number, size = 4096) {
  return createHash('sha256').update(await readRange(handle, Math.max(0, end - size), end))
    .digest('hex').slice(0, 32);
}

/** Find the last complete newline, including when a large write is in progress. */
export async function completeEnd(handle: FileHandle, end: number) {
  let length = 4096;
  while (end > 0) {
    const start = Math.max(0, end - length);
    const offset = (await readRange(handle, start, end)).lastIndexOf(10);
    if (offset >= 0) return start + offset + 1;
    end = start;
    length = MiB;
  }
  return 0;
}

// Very large attachments can occupy a single JSON string. Preserve the surrounding
// identity, lineage and role. Discard whole oversized strings, never partial JSON or
// the tail of a system envelope. The result must still pass normal provider parsing.
async function compactLine(handle: FileHandle, span: Span) {
  const out = Buffer.allocUnsafe(8 * MiB);
  const marker = Buffer.from('"（单项内容过大，请在电脑查看）"');
  let write = 0, quote = -1, escape = false, omit = false;
  for (let pos = span.start; pos < span.end; pos += MiB) {
    const block = await readRange(handle, pos, Math.min(span.end, pos + MiB));
    for (const byte of block) {
      if (write >= out.length) return Buffer.alloc(0);
      if (!omit) out[write++] = byte;
      if (quote < 0) {
        if (byte === 34) quote = write - 1;
        continue;
      }
      if (escape) escape = false;
      else if (byte === 92) escape = true;
      else if (byte === 34) {
        if (omit) { marker.copy(out, quote); write = quote + marker.length; }
        quote = -1;
        omit = false;
      }
      if (quote >= 0 && write - quote > 512 * 1024) omit = true;
    }
  }
  return quote < 0 ? Buffer.from(out.subarray(0, write)) : Buffer.alloc(0);
}

export async function readLine(handle: FileHandle, span: Span): Promise<TranscriptLine> {
  return span.end - span.start > 8 * MiB
    ? { ...span, bytes: await compactLine(handle, span), abbreviated: true }
    : { ...span, bytes: await readRange(handle, span.start, span.end) };
}

/** Reverse pagination for the two file-backed providers. A line crossing a window
 * is returned once, in full, with its own start as the next exclusive boundary.
 * The floor is used to read just the newly appended suffix of a cached window. */
export async function transcriptBlock(handle: FileHandle, end: number, floor = 0) {
  const offset = Math.max(floor, end - MiB);
  const data = await readRange(handle, offset, end);
  const rows: TranscriptLine[] = [];
  let high = data.length;
  while (high > 0) {
    const last = data[high - 1] === 10 ? high - 1 : high;
    const split = last ? data.lastIndexOf(10, last - 1) : -1;
    if (split < 0 && offset > floor) {
      if (rows.length) break;
      const start = Math.max(floor, await completeEnd(handle, offset));
      rows.push(await readLine(handle, { start, end }));
      return { start, rows };
    }
    const low = split + 1;
    rows.push({ start: offset + low, end: offset + high, bytes: data.subarray(low, high) });
    high = low;
  }
  return { start: offset + high, rows };
}

export function parseLine(line: TranscriptLine): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(line.bytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (row && typeof row === 'object' && !Array.isArray(row)) return row as Record<string, unknown>;
  } catch { /* A single malformed record cannot invalidate older pages. */ }
}
