import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertLocalPath, FileAccessPolicy, openLocalFile } from './file-access.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrelay-open-file-')); roots.push(root);
  const project = path.join(root, 'project'), privateDirectory = path.join(root, 'private');
  await fs.mkdir(project); await fs.mkdir(privateDirectory);
  const source = path.join(project, 'ordinary.txt'), secret = path.join(privateDirectory, 'ordinary.txt');
  await fs.writeFile(source, 'AUTHORIZED BYTES'); await fs.writeFile(secret, 'SYNTHETIC PRIVATE BYTES');
  return { root, project, privateDirectory, source, secret,
    policy: new FileAccessPolicy(async () => [project], privateDirectory) };
}

describe('file authorization is bound to the read descriptor', () => {
  it.skipIf(process.platform !== 'win32')('rejects non-local Windows path forms before any file access', () => {
    for (const name of ['\\\\example.invalid\\share\\a.txt', '/\\example.invalid\\share\\a.txt', '\\Windows\\a.txt', '/a/b',
      '//?/UNC/fixture/share/x', '//./NUL', 'C:a.txt', 'C:\\a.txt:metadata', 'C:\\folder\\NUL.txt']) {
      expect(() => assertLocalPath(name)).toThrow();
    }
    expect(() => assertLocalPath('C:/project/a.txt')).not.toThrow();
  });

  it('reads ordinary files and safe dot folders in wide mode while keeping the private boundary', async () => {
    const f = await fixture();
    const wide = new FileAccessPolicy(async () => [f.project], f.privateDirectory, [], async () => [f.root]);
    const publicDir = path.join(f.root, '.github');
    await fs.mkdir(publicDir);
    const outside = path.join(publicDir, 'build.yml');
    await fs.writeFile(outside, 'safe: true');
    const opened = await wide.open(outside);
    try { expect((await opened.read(100)).toString()).toBe('safe: true'); }
    finally { await opened.close(); }
    for (const name of [f.secret, path.join(f.root, '.env.test'), path.join(f.root, '.ssh', 'id_ed25519'),
      path.join(f.root, 'AndroidSigning', 'copy.txt'), path.join(f.root, '.gemini', 'oauth_creds.json'),
      ...['AppData/Local/com.jlcodes.cockpit-tools/state.json', 'AppData/Roaming/com.lbjlaq.antigravity-tools/state.json',
        '.antigravity_tools/data.json', 'AppData/Local/Antigravity Tools/data.json', '.codex/.cockpit_codex_auth.json.bak',
        '.codex/.sandbox-secrets/fixture', '.claude.json.tmp.fixture', '.claude/.claude.json',
        '.gemini/antigravity-browser-profile/Cookies', 'AppData/Roaming/Antigravity/Local Storage/fixture',
        'AppData/Roaming/Microsoft/Crypto/fixture', 'checkout/gateway/data/ordinary.txt',
        'checkout/gateway/data/web-push.json'].map(relative => path.join(f.root, relative))]) {
      await expect(wide.open(name)).rejects.toMatchObject({ status: 403 });
    }
    await expect(wide.authorizeDirectory(publicDir)).rejects.toMatchObject({ status: 403 });
  });
  it('refuses a leaf swapped between authorization and open rather than reading its replacement', async () => {
    const f = await fixture(), originalOpen = fs.open.bind(fs);
    let replaced = false;
    vi.spyOn(fs, 'open').mockImplementation(async (filename, flags, mode) => {
      if (filename === f.source && !replaced) {
        replaced = true;
        await fs.rename(f.source, `${f.source}.original`);
        await (process.platform === 'win32' ? fs.link(f.secret, f.source) : fs.symlink(f.secret, f.source));
      }
      return originalOpen(filename, flags, mode);
    });
    await expect(f.policy.open(f.source)).rejects.toThrow();
    expect(replaced).toBe(true);
  });
  it('closes a descriptor opened through a parent swapped for a junction between the checks', async () => {
    const f = await fixture(), nested = path.join(f.project, 'nested');
    await fs.mkdir(nested);
    const source = path.join(nested, 'ordinary.txt'); await fs.writeFile(source, 'AUTHORIZED CHILD');
    const originalOpen = fs.open.bind(fs);
    let opened: Awaited<ReturnType<typeof fs.open>> | undefined;
    let replaced = false;
    vi.spyOn(fs, 'open').mockImplementation(async (filename, flags, mode) => {
      if (filename === source && !replaced) {
        replaced = true;
        await fs.rename(nested, `${nested}-original`);
        await fs.symlink(f.privateDirectory, nested, process.platform === 'win32' ? 'junction' : 'dir');
        opened = await originalOpen(filename, flags, mode);
        return opened;
      }
      return originalOpen(filename, flags, mode);
    });
    await expect(f.policy.open(source)).rejects.toThrow();
    expect(opened?.fd).toBe(-1);
  });
  it('retains the original authorized bytes after filesystem replacement', async () => {
    const f = await fixture();
    const opened = await f.policy.open(f.source);
    try {
      if (process.platform === 'win32') {
        // Windows prevents moving the parent of an open file, but permits a leaf rename.
        await fs.rename(f.source, `${f.source}.original`);
        await fs.link(f.secret, f.source);
      } else {
        await fs.rename(f.project, `${f.project}-original`);
        await fs.symlink(f.privateDirectory, f.project, 'dir');
      }
      expect((await opened.read(1024)).toString()).toBe('AUTHORIZED BYTES');
    } finally { await opened.close(); }
    expect(opened.handle.fd).toBe(-1);
  });
  it('rejects native attachment symlinks, parent junctions and hardlinks before any content is read', async () => {
    const f = await fixture();
    const hardlink = path.join(f.project, 'hardlink.txt'), parent = path.join(f.project, 'linked-parent');
    const targets = [hardlink, path.join(parent, 'ordinary.txt')];
    if (process.platform !== 'win32') {
      const link = path.join(f.project, 'link.txt'); await fs.symlink(f.secret, link); targets.push(link);
    }
    await fs.link(f.secret, hardlink);
    await fs.symlink(f.privateDirectory, parent, process.platform === 'win32' ? 'junction' : 'dir');
    for (const target of targets) await expect(openLocalFile(target)).rejects.toThrow();
  });
  it('handles short descriptor reads/writes while keeping a bounded snapshot on the same source handle', async () => {
    const f = await fixture(), opened = await f.policy.open(f.source);
    const output = await fs.open(path.join(f.root, 'snapshot'), 'wx', 0o600);
    try {
      const read = opened.handle.read.bind(opened.handle), write = output.write.bind(output);
      vi.spyOn(opened.handle, 'read').mockImplementation(async (buffer, offset, length, position) =>
        read(buffer, offset, Math.min(length, 3), position));
      vi.spyOn(output, 'write').mockImplementation(async (buffer, offset, length, position) =>
        write(buffer, offset, Math.min(length, 2), position));
      expect((await opened.read(1024)).toString()).toBe('AUTHORIZED BYTES');
      expect(await opened.copyTo(output, 1024)).toBe(16);
      await expect(opened.copyTo(output, 3)).rejects.toThrow();
    } finally { await output.close(); await opened.close(); }
    expect(await fs.readFile(path.join(f.root, 'snapshot'), 'utf8')).toBe('AUTHORIZED BYTES');
  });
});
