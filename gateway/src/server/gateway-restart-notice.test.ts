import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { gatewayRestartNoticeFile, gatewayRestartNoticeMessage, watchGatewayRestartNotice } from './gateway-restart-notice.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(remove => remove()));
});

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrelay-notice-'));
  const file = path.join(directory, gatewayRestartNoticeFile);
  const announce = vi.fn();
  const start = Date.parse('2026-12-02T18:30:00Z');
  let now = start;
  const options = { interval: 60_000, now: () => now };
  const watcher = watchGatewayRestartNotice(directory, announce, options);
  cleanup.push(async () => {
    watcher.close();
    await fs.unlink(file).catch(() => {});
    await fs.rm(directory, { recursive: true, force: true });
  });
  const write = (extra: Record<string, unknown> = {}) => fs.writeFile(file, JSON.stringify({
    id: randomUUID(), at: new Date(now).toISOString(), version: '0.6.4', ...extra
  }));
  return { directory, file, start, announce, options, watcher, write, time: (offset: number) => { now = start + offset; } };
}

it('emits a current update once without exposing arbitrary marker fields', async () => {
  const { announce, watcher, write, time } = await fixture();
  const id = randomUUID();
  await watcher.poll();
  expect(announce).not.toHaveBeenCalled();
  time(100);
  await write({ id, message: '内容来自文件' });
  await Promise.all([watcher.poll(), watcher.poll()]);
  time(120);
  await write({ id: id.toUpperCase() });
  await watcher.poll();
  expect(announce).toHaveBeenCalledExactlyOnceWith(gatewayRestartNoticeMessage);
  await write({ at: '2026-12-02T18:30:00.1200000Z' });
  await watcher.poll();
  expect(announce).toHaveBeenCalledTimes(2);
});

it('ignores old, future and malformed markers', async () => {
  const { announce, file, start, watcher, write, time } = await fixture();
  time(40_000);
  for (const extra of [{ at: new Date(start).toISOString() }, { at: new Date(start + 10_000).toISOString() },
    { at: new Date(start + 50_000).toISOString() }, { at: '2026/12/02 18:30:40' },
    { version: 'latest' }, { id: 'not-a-uuid' }]) {
    await write(extra);
    await watcher.poll();
  }
  await fs.writeFile(file, '{');
  await watcher.poll();
  await fs.writeFile(file, ' '.repeat(513));
  await watcher.poll();
  await fs.unlink(file);
  await fs.mkdir(file);
  await watcher.poll();
  expect(announce).not.toHaveBeenCalled();
});

it('does not replay the updater marker after the gateway restarts', async () => {
  const { announce, directory, options, watcher, write, time } = await fixture();
  time(1000);
  await write();
  await watcher.poll();
  expect(announce).toHaveBeenCalledTimes(1);

  time(3000);
  const nextWatcher = watchGatewayRestartNotice(directory, announce, options);
  try {
    await nextWatcher.poll();
    expect(announce).toHaveBeenCalledTimes(1);
  } finally {
    nextWatcher.close();
  }
});

it('ignores the marker after shutdown and rejects hard-linked files', async () => {
  const { announce, directory, file, watcher, write, time } = await fixture();
  time(100);
  await write();
  await fs.link(file, path.join(directory, 'other-file'));
  await watcher.poll();
  expect(announce).not.toHaveBeenCalled();
  await fs.unlink(path.join(directory, 'other-file'));
  watcher.close();
  await watcher.poll();
  expect(announce).not.toHaveBeenCalled();
});
