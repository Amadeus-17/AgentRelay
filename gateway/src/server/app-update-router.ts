import { Router } from 'express';
import { createReadStream } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

async function regularFile(root: string, name: string, size?: number) {
  const file = path.join(root, name);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || await realpath(file) !== file ||
      (size === undefined ? stat.size > 65536 : stat.size !== size)) throw Error('Invalid release file');
  const handle = await open(file, 'r');
  try {
    const actual = await handle.stat();
    if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.size !== stat.size) throw Error('Release changed');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function release(directory: string) {
  try {
    const root = await realpath(directory);
    const manifest = await regularFile(root, 'release.json');
    const data = await manifest.readFile('utf8').finally(() => manifest.close());
    const { versionCode, versionName, sha256, size, file, notes, publishedAt } = JSON.parse(data);
    if (!Number.isSafeInteger(versionCode) || versionCode <= 0 || versionCode > 2100000000 ||
        typeof versionName !== 'string' || !versionName.trim() ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(size) || size <= 0 ||
        typeof file !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.apk$/.test(file) || file.includes('..') ||
        typeof notes !== 'string' || typeof publishedAt !== 'string' ||
        new Date(publishedAt).toISOString() !== publishedAt) return;
    const apk = await regularFile(root, file, size);
    return { apk, info: { versionCode, versionName, sha256, size, notes, publishedAt } };
  } catch {
    return undefined;
  }
}

export function appUpdateRouter(config: { dataDir: string }) {
  const directory = process.env.APP_RELEASE_DIR || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || config.dataDir, 'DeskDuo', 'releases')
    : path.join(config.dataDir, 'releases'));
  const router = Router();
  router.get(['/latest', '/apk'], async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const result = await release(directory);
    if (req.path === '/latest') {
      await result?.apk.close();
      return res.json(result ? { available: true, ...result.info, downloadPath: '/api/app/update/apk' } : { available: false });
    }
    if (!result) return res.status(404).json({ error: 'No app update available.' });
    const { apk, info } = result;
    res.set({
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': String(info.size),
      'X-APK-SHA256': info.sha256,
    });
    const stream = createReadStream('', { fd: apk });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    if (res.destroyed) stream.destroy();
    else stream.pipe(res);
  });
  return router;
}
