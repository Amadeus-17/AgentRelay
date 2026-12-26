import express from 'express';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, link, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { appUpdateRouter } from './app-update-router.js';

it('serves only complete releases and streams the declared bytes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'app-release-'));
  vi.stubEnv('APP_RELEASE_DIR', dir);
  const server = express().use(appUpdateRouter({ dataDir: dir })).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const get = (name: string) => fetch('http://127.0.0.1:' + port + '/' + name);
    const absent = async () => {
      expect(await (await get('latest')).json()).toEqual({ available: false });
      const res = await get('apk');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'No app update available.' });
    };
    await absent();
    const info = { versionCode: 41, versionName: '0.6.23', size: 3, notes: '更新',
      sha256: 'a'.repeat(64), publishedAt: new Date().toISOString() };
    const save = (fields = {}) => writeFile(path.join(dir, 'release.json'), JSON.stringify({ ...info, file: 'app.apk', ...fields }));
    await save();
    await absent();
    await writeFile(path.join(dir, 'app.apk'), 'apk');
    const latest = await get('latest');
    expect(latest.headers.get('cache-control')).toBe('no-store');
    expect(await latest.json()).toEqual({ ...info, available: true, downloadPath: '/api/app/update/apk' });
    const apk = await get('apk');
    expect(apk.status).toBe(200);
    expect(apk.headers.get('content-type')).toBe('application/vnd.android.package-archive');
    expect(apk.headers.get('content-length')).toBe('3');
    expect(apk.headers.get('x-apk-sha256')).toBe(info.sha256);
    expect(apk.headers.get('cache-control')).toBe('no-store');
    expect(await apk.text()).toBe('apk');
    // Windows may not grant symlink creation to an unprivileged test process.
    const linked = await symlink(path.join(dir, 'app.apk'), path.join(dir, 'alias.apk'))
      .then(() => true).catch(error => {
        if (process.platform === 'win32' && error.code === 'EPERM') return false;
        throw error;
      });
    if (linked) {
      await save({ file: 'alias.apk' });
      await absent();
    }
    await link(path.join(dir, 'app.apk'), path.join(dir, 'app.bin'));
    for (const fields of [{ size: 4 }, { file: 'app.bin' }, { file: './app.apk' }, { file: '../app.apk' },
      { file: '.\\app.apk' }, { sha256: info.sha256.toUpperCase() }, { publishedAt: 'invalid' }]) {
      await save(fields);
      await absent();
    }
  } finally {
    server.close();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
