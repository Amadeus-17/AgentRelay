import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { withBridgeLock } from './bridge-lock.mjs';
import { loopbackFetch } from './loopback-fetch.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'agentrelay-security-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('SQLite mutex serializes concurrent hooks and ignores a preserved legacy dead directory', async t => {
  const root = await fixture(t);
  await mkdir(path.join(root, '.bridge-lock'));
  await writeFile(path.join(root, '.bridge-lock', 'evidence'), 'old lock; preserved');
  let active = 0;
  let maximum = 0;
  await Promise.all(Array.from({ length: 12 }, () => withBridgeLock(root, async () => {
    active++; maximum = Math.max(maximum, active); await sleep(4); active--;
  })));
  assert.equal(maximum, 1);
  assert.equal(await readFile(path.join(root, '.bridge-lock', 'evidence'), 'utf8'), 'old lock; preserved');
});

test('killing a lock owner releases the OS mutex without stale-PID deletion', async t => {
  const root = await fixture(t);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./bridge-lock.mjs', import.meta.url)), 'hold', root],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [ready] = await once(child.stdout, 'data');
  assert.equal(ready.toString().trim(), 'locked');
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  assert.equal(await withBridgeLock(root, async () => 'recovered'), 'recovered');
});

test('a corrupt lock database fails closed and is preserved for inspection', async t => {
  const root = await fixture(t);
  const file = path.join(root, '.bridge-lock.sqlite');
  await writeFile(file, 'corrupted locking database');
  let entered = false;
  await assert.rejects(withBridgeLock(root, async () => { entered = true; }));
  assert.equal(entered, false);
  assert.equal(await readFile(file, 'utf8'), 'corrupted locking database');
});

test('private RPC goes directly to literal loopback even when environment proxying is enabled', async t => {
  let targetCalls = 0;
  let proxyCalls = 0;
  const target = createServer((request, response) => {
    targetCalls++;
    assert.equal(request.headers['x-antigravity-csrf-token'], 'synthetic-token');
    response.setHeader('Content-Type', 'application/json'); response.end('{"ok":true}');
  });
  const proxy = createServer((_, response) => { proxyCalls++; response.statusCode = 502; response.end(); });
  target.listen(0, '127.0.0.1'); proxy.listen(0, '127.0.0.1');
  await Promise.all([once(target, 'listening'), once(proxy, 'listening')]);
  t.after(() => { target.closeAllConnections(); proxy.closeAllConnections(); target.close(); proxy.close(); });
  const module = new URL('./loopback-fetch.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { loopbackFetch } from ${JSON.stringify(module)}; const response = await loopbackFetch(process.argv[1], { method:'POST', body:'{}', headers:{'x-antigravity-csrf-token':'synthetic-token'}, signal:AbortSignal.timeout(3000) }); if (!(await response.json()).ok) process.exitCode=1;`,
    `http://127.0.0.1:${target.address().port}/private`], {
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`, NO_PROXY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0); assert.equal(targetCalls, 1); assert.equal(proxyCalls, 0);
});

test('RPC rejects non-loopback and redirects rather than forwarding the host token', async t => {
  await assert.rejects(loopbackFetch('http://example.com/private', { method: 'POST' }));
  await assert.rejects(loopbackFetch('http://localhost/private', { method: 'POST' }));
  const server = createServer((_, response) => { response.writeHead(302, { Location: 'https://example.com/' }); response.end(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await assert.rejects(loopbackFetch(`http://127.0.0.1:${server.address().port}/private`, { method: 'POST' }));
});
