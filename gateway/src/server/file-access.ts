import fs from 'node:fs/promises';
import { constants, type BigIntStats, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

export class FileAccessError extends Error { readonly status = 403; }
const denied = () => new FileAccessError('此路径不是允许预览的本机普通文件，或包含凭证与私有数据。');

/** Reject device/UNC paths before any filesystem lookup can initiate SMB. */
export function assertLocalPath(value: string): void {
  if (!value || value.length > 4096 || /[\x00-\x1f]/.test(value) || /^(?:\\\\|\/\/)/.test(value)
    || /^\\[?.]\\/.test(value) || /^(?:file|https?|smb):/i.test(value)) throw denied();
  if (process.platform !== 'win32') {
    if (!path.isAbsolute(value)) throw denied();
    return;
  }
  if (!/^[A-Za-z]:[\\/]/.test(value)) throw denied();
  for (const part of value.slice(3).split(/[\\/]/)) {
    if (!part || part === '.' || part === '..') continue;
    if (/[<>:"|?*]|[ .]$/.test(part) || /^(?:con|prn|aux|nul|conin\$|conout\$|[cl](?:om|pt)[1-9¹²³])(?:\.|$)/i.test(part)) throw denied();
  }
}

export function pathWithin(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

const credentialDirectories = new Set(['.git', '.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker', 'androidsigning',
  '.sandbox-secrets', 'antigravity-browser-profile', 'authenticated-devices']);
export function sensitiveFilePath(file: string, knownAttachment = false): boolean {
  const parts = file.toLowerCase().split(/[\\/]/);
  const name = parts.at(-1)!;
  return (!knownAttachment && parts.some((part, index) => part === 'gatewaydata' || part === 'data' && parts[index - 1] === 'gateway')) ||
    parts.some(part => credentialDirectories.has(part) || /(?:^|[.])(?:cockpit|antigravity)[-_. ]?tools(?:[._-].*)?$/.test(part) ||
    /^\.(?:claude\.json|cockpit_codex_auth\.json)(?:[._-].*)?$/.test(part) ||
    /^\.env(?:\.|$)/.test(part) || /^id_(?:rsa|dsa|ecdsa|ed25519)/.test(part) ||
    /^(?:session-secret|phone-lan-identity\.json|auth\.json|web-push\.json|credentials(?:\.json)?|key-password\.txt|\.git-credentials|\.netrc|\.npmrc|\.pypirc)$/.test(part) ||
    /\.(?:jks|keystore|p12|pfx|key|pem)$/.test(part)) ||
    parts.some((part, index) => (part === 'user data' && /^(?:chrome|edge|chromium)(?:[ -].*)?$/.test(parts[index - 1] ?? '')) ||
      (part === 'profiles' && parts[index - 1] === 'firefox') ||
      (['credentials', 'protect', 'vault', 'crypto'].includes(part) && parts[index - 1] === 'microsoft')) ||
    (parts.includes('appdata') && parts.some(part => /^(?:antigravity|codex|chatgpt|claude)(?:[-_. ]|$)/.test(part)) &&
      parts.some(part => /^(?:cookies(?:-journal)?|local state|local storage|session storage|indexeddb|login data(?:-journal)?|web data(?:-journal)?)$/.test(part))) ||
    (parts.includes('antigravitybridge') && ['permit.json', 'registration.json'].includes(name)) ||
    (parts.some(part => ['.codex', '.gemini', '.claude'].includes(part)) &&
      /^(?:\.?credentials(?:[._-].*)?|oauth[._-](?:creds|tokens?)(?:[._-].*)?|(?:access|refresh|id)[._-]tokens?(?:[._-].*)?|\.?tokens?(?:[._-].*)?)$/.test(name));
}

let fixedRootCache: { expires: number; roots: Promise<string[]> } | undefined;
/** Drive letters can be network mappings. Only Windows' fixed drives are eligible for wide preview. */
export function fixedWindowsFileRoots(): Promise<string[]> {
  if (process.platform !== 'win32') return Promise.resolve([]);
  if (fixedRootCache && fixedRootCache.expires > Date.now()) return fixedRootCache.roots;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const roots = promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '[IO.DriveInfo]::GetDrives() | Where-Object DriveType -eq Fixed | ForEach-Object Name'],
  { timeout: 4000, maxBuffer: 4096, windowsHide: true })
    .then(({ stdout }) => stdout.trim().split(/\r?\n/).filter(root => /^[A-Za-z]:\\$/.test(root)))
    .catch(() => { fixedRootCache = undefined; return []; });
  fixedRootCache = { expires: Date.now() + 30_000, roots };
  return roots;
}

const sameNode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.ino !== 0n;
const sameFile = (a: BigIntStats, b: BigIntStats) => sameNode(a, b) && b.isFile() && b.nlink === 1n
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/** Reject ancestor symlinks/junctions before following them and retain their identities. */
async function ancestors(file: string): Promise<Array<{ path: string; info: BigIntStats }>> {
  const root = path.parse(file).root;
  const paths = [root];
  let current = root;
  for (const part of path.relative(root, path.dirname(file)).split(path.sep).filter(Boolean)) {
    current = path.join(current, part); paths.push(current);
  }
  const result: Array<{ path: string; info: BigIntStats }> = [];
  // Sequential: never lstat a child through an ancestor just found to be a link.
  for (const directory of paths) {
    const info = await fs.lstat(directory, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || info.ino === 0n) throw denied();
    result.push({ path: directory, info });
  }
  return result;
}

/** The caller owns this descriptor; no consumer may reopen `path` for its bytes. */
export class OpenedLocalFile {
  private closing: Promise<void> | undefined;
  constructor(readonly path: string, readonly handle: FileHandle, readonly info: Stats,
    private readonly identity: BigIntStats) {}

  get snapshotKey(): string {
    const i = this.identity;
    return `${i.dev}:${i.ino}:${i.size}:${i.mtimeNs}:${i.ctimeNs}`;
  }

  close(): Promise<void> { return this.closing ??= this.handle.close(); }

  private async unchanged(): Promise<void> {
    const now = await this.handle.stat({ bigint: true });
    // A rename/unlink may change ctime/nlink but cannot redirect this descriptor.
    if (!sameNode(this.identity, now) || !now.isFile() || now.nlink > 1n
      || now.size !== this.identity.size || now.mtimeNs !== this.identity.mtimeNs) throw denied();
  }

  async read(maximum: number): Promise<Buffer> {
    if (!Number.isSafeInteger(maximum) || maximum < 0) throw new RangeError('Invalid read limit.');
    const buffer = Buffer.alloc(Math.min(this.info.size, maximum));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await this.handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw denied();
      offset += bytesRead;
    }
    await this.unchanged();
    return buffer;
  }

  /** Copy a bounded snapshot between already-open descriptors, including short I/O. */
  async copyTo(destination: FileHandle, maximum: number): Promise<number> {
    if (this.info.size > maximum) throw new FileAccessError('文件超过允许的预览大小。');
    const buffer = Buffer.alloc(Math.min(this.info.size, 64 * 1024));
    let position = 0;
    while (position < this.info.size) {
      const { bytesRead } = await this.handle.read(buffer, 0, Math.min(buffer.length, this.info.size - position), position);
      if (!bytesRead) throw denied();
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await destination.write(buffer, offset, bytesRead - offset, position + offset);
        if (!bytesWritten) throw new Error('Snapshot write made no progress.');
        offset += bytesWritten;
      }
      position += bytesRead;
    }
    await this.unchanged();
    return position;
  }
}

async function openBoundFile(file: string, expected: BigIntStats,
  revalidate?: () => Promise<{ path: string; info: BigIntStats | null }>): Promise<OpenedLocalFile> {
  const parents = await ancestors(file);
  if (!sameFile(expected, await fs.lstat(file, { bigint: true }))) throw denied();
  // Windows has no portable O_NOFOLLOW; descriptor identity and ancestor checks
  // are still mandatory there. NONBLOCK prevents a swapped FIFO from hanging Unix.
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const handle = await fs.open(file, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!sameFile(expected, opened) || opened.size > BigInt(Number.MAX_SAFE_INTEGER)) throw denied();
    const after = await ancestors(file);
    if (after.length !== parents.length || after.some((entry, index) => !sameNode(entry.info, parents[index]!.info))) throw denied();
    if (!sameFile(opened, await fs.lstat(file, { bigint: true }))) throw denied();
    if (revalidate) {
      const result = await revalidate();
      if (result.path !== file || !result.info || !sameFile(opened, result.info)) throw denied();
    }
    return new OpenedLocalFile(file, handle, await handle.stat(), opened);
  } catch (error) { await handle.close(); throw error; }
}

/** Native Desktop attachments: bind an ordinary local file without following links. */
export async function openLocalFile(requested: string): Promise<OpenedLocalFile> {
  assertLocalPath(requested);
  const file = path.resolve(requested);
  await ancestors(file);
  const info = await fs.lstat(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw denied();
  return openBoundFile(file, info);
}

export class FileAccessPolicy {
  constructor(private readonly roots: () => Promise<string[]>, private readonly privateDirectory: string,
    private readonly attachmentRoots: string[] = [], private readonly previewRoots?: () => Promise<string[]>) {}

  async authorize(requested: string, allowMissing = false): Promise<string> {
    return (await this.resolve(requested, false, allowMissing)).path;
  }

  async authorizeDirectory(requested: string): Promise<string> {
    return (await this.resolve(requested, true, false)).path;
  }

  async open(requested: string): Promise<OpenedLocalFile> {
    const result = await this.resolve(requested, false, false);
    if (!result.info) throw denied();
    return openBoundFile(result.path, result.info, () => this.resolve(requested, false, false));
  }

  private async resolve(requested: string, directory: boolean, allowMissing: boolean): Promise<{ path: string; info: BigIntStats | null }> {
    assertLocalPath(requested);
    const lexical = path.resolve(requested);
    const attachments = directory ? [] : this.attachmentRoots;
    if (sensitiveFilePath(lexical, attachments.some(root => pathWithin(root, lexical)))) throw denied();
    // Do not resolve an untrusted network path or look outside a permitted root.
    const available = !directory && this.previewRoots ? await this.previewRoots() : await this.roots();
    const selected = [...available, ...attachments].filter(root => {
      try { assertLocalPath(root); return pathWithin(path.resolve(root), lexical); } catch { return false; }
    });
    if (!selected.length) throw denied();
    if (pathWithin(this.privateDirectory, lexical) && !attachments.some(root => pathWithin(root, lexical))) throw denied();
    await ancestors(lexical);
    const lexicalInfo = await fs.lstat(lexical, { bigint: true }).catch(error => {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (lexicalInfo?.isSymbolicLink()) throw denied();
    const real = await fs.realpath(lexical).catch(async error => {
      if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return path.join(await fs.realpath(path.dirname(lexical)), path.basename(lexical));
    });
    assertLocalPath(real);
    const privateReal = await fs.realpath(this.privateDirectory).catch(() => path.resolve(this.privateDirectory));
    const attachmentReals = await Promise.all(attachments.map(root => fs.realpath(root).catch(() => root)));
    const isAttachment = attachmentReals.some(root => pathWithin(root, real));
    if (sensitiveFilePath(real, isAttachment) || pathWithin(privateReal, real) && !isAttachment) throw denied();
    const realRoots = await Promise.all(selected.map(root => fs.realpath(root).catch(() => '')));
    if (!realRoots.some(root => root && pathWithin(root, real))) throw denied();
    const info = await fs.lstat(real, { bigint: true }).catch(error => {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!info && allowMissing) return { path: real, info: null };
    if (directory ? !info?.isDirectory() : !info?.isFile() || info.nlink !== 1n) throw denied();
    if (lexicalInfo && info && !sameNode(lexicalInfo, info)) throw denied();
    return { path: real, info };
  }
}
