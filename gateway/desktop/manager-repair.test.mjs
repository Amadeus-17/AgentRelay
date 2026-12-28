import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createManagerSession } from './manager-session.mjs';
import { health, probePublicEntries, mergePublicEntries } from './controller.mjs';
import { repairControl } from './diagnostics.mjs';
import { pendingUpdate } from './update-transaction.mjs';
import { listDesktopProcesses, restartDesktopForRemote } from './desktop-recovery.mjs';

vi.mock('./controller.mjs', () => ({
  health: vi.fn(), installation: vi.fn(), control: vi.fn(), serviceStatus: vi.fn(),
  portListening: vi.fn(), startupReady: vi.fn(), probePublicEntries: vi.fn(),
  mergePublicEntries: vi.fn((status, publicEntries) => ({ ...status, publicEntries,
    publicEntry: publicEntries[0] ?? status.publicEntry }))
}));
vi.mock('./diagnostics.mjs', () => ({ repairControl: vi.fn() }));
vi.mock('./update-transaction.mjs', () => ({ pendingUpdate: vi.fn(), recoverPendingUpdate: vi.fn() }));
vi.mock('./desktop-recovery.mjs', () => ({ listDesktopProcesses: vi.fn(), restartDesktopForRemote: vi.fn() }));

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const roots = [];
afterEach(async () => {
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.useRealTimers();
  vi.resetAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function fixture() {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manager-repair-'));
  roots.push(root);
  const dialog = { showMessageBox: vi.fn().mockResolvedValue({ response: 1 }) };
  const session = createManagerSession({
    app: { getPath: () => root, getVersion: () => 'test' }, dialog, shell: {},
    getWindow: () => null, publish: vi.fn(), here: root, fetchRelease: vi.fn()
  });
  session.settings.root = root;
  pendingUpdate.mockResolvedValue(null);
  const publicEntry = { configured: true, reachable: false, detail: 'HTTP 530', state: 'http-error' };
  health.mockResolvedValue({ root, checkedAt: 1, state: 'healthy', publicEntry });
  probePublicEntries.mockResolvedValue([publicEntry]);
  listDesktopProcesses.mockResolvedValue([]);
  restartDesktopForRemote.mockResolvedValue({ pid: 1, port: 9229 });
  return { session, dialog, publicEntry };
}

describe('manager local service repair', () => {
  it('rejects retired network controls without prompting or changing services', async () => {
    const { session, dialog } = await fixture();
    for (const target of ['Tunnel', 'SshTunnel']) {
      await expect(session.repair(target)).rejects.toThrow('未知');
    }
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(repairControl).not.toHaveBeenCalled();
  });
  it('cancels the local server confirmation without a service mutation', async () => {
    const { session, dialog } = await fixture();
    health.mockResolvedValue({ state: 'degraded', service: { running: true }, backend: { ready: false } });
    dialog.showMessageBox.mockResolvedValue({ response: 0 });
    await session.repair('Server');
    expect(dialog.showMessageBox).toHaveBeenCalledOnce();
    expect(repairControl).not.toHaveBeenCalled();
  });
  it('fails fast when Desktop was started without a debug endpoint', async () => {
    const { session } = await fixture();
    health.mockResolvedValue({ root: session.settings.root, checkedAt: 2, state: 'degraded',
      service: { running: true }, backend: { ready: true }, desktop: false,
      desktopDebug: { port: 9229, reachable: false, targetReady: false },
      publicEntry: { configured: true, reachable: false, state: 'unchecked', detail: 'pending' } });
    await expect(session.repair('Server')).rejects.toThrow('由 Remote 重启 Codex');
    expect(repairControl).not.toHaveBeenCalled();
    expect(session.state.error).toContain('Remote 服务无需重启');
  });
  it('restarts direct Codex only after the explicit Desktop recovery action', async () => {
    const { session, dialog } = await fixture();
    health.mockResolvedValue({ root: session.settings.root, checkedAt: 2, state: 'degraded',
      service: { running: true }, backend: { ready: true }, desktop: false,
      desktopDebug: { port: 9229, reachable: false, targetReady: false },
      publicEntry: { configured: true, reachable: true, state: 'reachable', detail: 'ok' } });
    listDesktopProcesses.mockResolvedValue([{ pid: 123, executable: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
      debugPort: 0, platform: 'darwin' }]);
    await session.repair('Desktop');
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(restartDesktopForRemote).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }),
      { port: 9229 });
    expect(session.state.result).toContain('正在后台恢复');
  });
  it('does not restart an already-debuggable Codex while its bridge reconnects', async () => {
    const { session, dialog } = await fixture();
    health.mockResolvedValue({ root: session.settings.root, checkedAt: 2, state: 'degraded',
      service: { running: true }, backend: { ready: true }, desktop: false,
      desktopDebug: { port: 9229, reachable: false, targetReady: false },
      publicEntry: { configured: true, reachable: true, state: 'reachable', detail: 'ok' } });
    listDesktopProcesses.mockResolvedValue([{ pid: 456, executable: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
      debugPort: 9444, platform: 'darwin' }]);
    await session.repair('Desktop');
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(restartDesktopForRemote).not.toHaveBeenCalled();
    expect(session.state.result).toContain('自动重连');
  });
});
