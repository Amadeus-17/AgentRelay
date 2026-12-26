import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const maxBytes = 4 * 1024 * 1024;
const retention = 7 * 24 * 60 * 60 * 1000;
const filename = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(webp|png|jpg)$/;
const directory = (dataDir: string) => path.join(path.resolve(dataDir), 'mobile-uploads');
const normalized = (file: string) => file.replaceAll(path.sep, '/');

export function toWslPath(file: string) {
  return file.replace(/^([A-Za-z]):\//, (_, drive: string) => '/mnt/' + drive.toLowerCase() + '/');
}

export function isMobileUploadPath(dataDir: string, candidate: unknown): candidate is string {
  if (typeof candidate !== 'string') return false;
  const dir = directory(dataDir);
  const name = path.basename(candidate);
  if (!filename.test(name) || candidate !== normalized(path.join(dir, name))) return false;
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    const file = lstatSync(candidate);
    return file.isFile() && file.nlink === 1 && file.size > 0 && file.size <= maxBytes && file.mtimeMs > Date.now() - retention;
  } catch { return false; }
}

async function secureDirectory(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw Error('Invalid upload directory');
  if (process.platform !== 'win32') return chmod(dir, 0o700);
  // Node's mode bits do not restrict Windows readers. Set an inheritable owner-only DACL before writing.
  await promisify(execFile)(path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl = New-Object Security.AccessControl.DirectorySecurity',
    '$acl.SetAccessRuleProtection($true, $false)',
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))",
    '[IO.Directory]::SetAccessControl($env:UPLOAD_DIR, $acl)',
  ].join('\n')], { windowsHide: true, timeout: 10000, env: { ...process.env, UPLOAD_DIR: dir } });
}

async function prune(dir: string) {
  const cutoff = Date.now() - retention;
  for (const name of await readdir(dir)) {
    if (!filename.test(name.replace(/\.tmp$/, ''))) continue;
    const file = path.join(dir, name);
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile() && info.mtimeMs <= cutoff) await unlink(file).catch(() => {});
  }
}

export class InvalidImage extends Error {}

export async function saveMobileUpload(dataDir: string, mime: unknown, data: unknown) {
  if (typeof data !== 'string' || !data || data.length > 4 * Math.ceil(maxBytes / 3) || data.length % 4)
    throw new InvalidImage();
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > maxBytes || bytes.toString('base64') !== data) throw new InvalidImage();
  const ext = mime === 'image/webp' && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' ? 'webp'
    : mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
    : mime === 'image/jpeg' && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? 'jpg' : null;
  if (!ext) throw new InvalidImage();

  const dir = directory(dataDir);
  await secureDirectory(dir);
  const file = path.join(dir, randomUUID() + '.' + ext);
  const temp = file + '.tmp';
  try {
    await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  await prune(dir).catch(() => {});
  const saved = normalized(file);
  return { path: saved, wslPath: process.platform === 'win32' ? toWslPath(saved) : saved };
}
