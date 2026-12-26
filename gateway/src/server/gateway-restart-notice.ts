import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import type { ServerMessage } from '../shared/protocol.js';

export const gatewayRestartNoticeFile = 'gateway-restart-notice.json';
export const gatewayRestartNoticeMessage = {
  type: 'bridge.status',
  status: 'restarting',
  message: '网关即将重启几秒'
} as const satisfies ServerMessage;

const maxNoticeBytes = 512;
const noticeLifetime = 20_000;

async function readMarker(file: string): Promise<{ id: string; at: number } | undefined> {
  try {
    const original = await lstat(file);
    if (!original.isFile() || original.nlink !== 1 || original.size > maxNoticeBytes) return;
    const descriptor = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0));
    try {
      const current = await descriptor.stat();
      if (current.ino !== original.ino || current.dev !== original.dev || current.nlink !== 1) return;
      const buffer = Buffer.alloc(maxNoticeBytes + 1);
      const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, 0);
      if (bytesRead > maxNoticeBytes) return;
      const marker = JSON.parse(buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, ''));
      if (!marker || typeof marker.id !== 'string' ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(marker.id) ||
          typeof marker.version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(marker.version) ||
          typeof marker.at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(marker.at)) return;
      const at = Date.parse(marker.at);
      if (Number.isFinite(at)) return { id: marker.id.toLowerCase(), at };
    } finally {
      await descriptor.close();
    }
  } catch {
    // Normal when there is no update or the updater is replacing its marker.
  }
}

export function watchGatewayRestartNotice(
  dataDir: string,
  announce: (notice: typeof gatewayRestartNoticeMessage) => void,
  { interval = 400, now = Date.now } = {}
) {
  const file = path.join(dataDir, gatewayRestartNoticeFile);
  const startedAt = now();
  const announced = new Map<string, number>();
  let closed = false;
  let pending: Promise<void> | undefined;

  async function check(): Promise<void> {
    const marker = await readMarker(file);
    if (closed || !marker) return;
    const current = now();
    if (marker.at <= startedAt || marker.at > current + 1000 || marker.at <= current - noticeLifetime) return;
    for (const [id, expiresAt] of announced) {
      if (expiresAt <= current) announced.delete(id);
    }
    if (announced.has(marker.id)) return;
    announced.set(marker.id, current + noticeLifetime);
    announce(gatewayRestartNoticeMessage);
  }

  function poll(): Promise<void> {
    if (closed) return Promise.resolve();
    pending ??= check().finally(() => { pending = undefined; });
    return pending;
  }

  const timer = setInterval(() => { void poll(); }, interval).unref();
  return {
    poll,
    close() {
      closed = true;
      clearInterval(timer);
    }
  };
}
