import express from 'express';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { relayDenial } from './request-security.js';
import { phoneWebPreview } from './phone-web-preview.js';

describe('paired computer webpage', () => {
  const servers: Server[] = [];
  let dataDir: string, rules: string, endpoint: string, origin: string;
  let seen: { url?: string | undefined; cookie?: string | undefined; auth?: string | undefined }[];
  let permitted = true;
  async function listen(server: Server) {
    servers.push(server);
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no listen port');
    return 'http://127.0.0.1:' + address.port;
  }
  beforeEach(async () => {
    permitted = true;
    dataDir = await mkdtemp(join(tmpdir(), 'relay-preview-'));
    rules = join(dataDir, 'phone-web-previews.txt');
    seen = [];
    origin = await listen(createServer((req, res) => {
      seen.push({ url: req.url, cookie: req.headers.cookie, auth: req.headers.authorization });
      if (req.url === '/moved') return res.writeHead(302, { Location: '/private' }).end();
      if (req.url === '/large') return res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 6 * 1024 * 1024 }).end();
      if (req.url === '/end') permitted = false;
      res.writeHead(200, { 'Content-Type': req.url === '/' ? 'text/html; charset=utf-8' : 'application/json', 'Set-Cookie': 'fixture=1' });
      res.end(req.url === '/' ? '<main>Sample</main>' : '{"value":12}');
    }));
    const app = express();
    // Simulate a secure phone listener for this private HTTP test fixture only.
    app.set('trust proxy', 'loopback');
    app.use((req, res, next) => {
      const denied = relayDenial(req.originalUrl, false, req.method);
      if (denied) { res.status(denied === 404 ? 403 : denied).end(); return; }
      next();
    });
    app.post('/api/phone/web-preview', express.json(), phoneWebPreview({
      dataDir, paired: req => permitted && req.headers.cookie === 'test=phone', blockedPorts: [8521]
    }));
    endpoint = await listen(createServer(app)) + '/api/phone/web-preview';
  });
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  const request = (resource = '/', target = origin, extra: Record<string, string> = {}) =>
    fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'test=phone',
      Authorization: 'private', 'X-Forwarded-Proto': 'https', ...extra }, body: JSON.stringify({ origin: target, resource }) });

  it('requires a mobile credential, secure listener, no browser origin and an exact desktop rule', async () => {
    expect((await fetch(endpoint)).status).toBe(403);
    expect((await request()).status).toBe(403);
    await writeFile(rules, origin + '/\r\n' + origin + '/data\r\n');
    for (const headers of [{ Cookie: 'test=web' }, { Origin: 'https://sample.invalid' }, { 'X-Forwarded-Proto': 'http' }]) {
      expect((await request('/', origin, headers as Record<string, string>)).status).toBe(403);
    }
    expect((await request('/private')).status).toBe(403);
    expect(seen).toEqual([]);
    const home = await request();
    expect(home.headers.get('x-relay-preview-type')).toBe('text/html');
    expect(home.headers.get('set-cookie')).toBeNull();
    expect(home.headers.get('cache-control')).toContain('no-store');
    expect(await home.text()).toBe('<main>Sample</main>');
    expect(await (await request('/data?since=42')).json()).toEqual({ value: 12 });
    expect(seen).toEqual([{ url: '/' }, { url: '/data?since=42' }]);
    await writeFile(rules, '');
    expect((await request()).status).toBe(403);
  });

  it('rejects invalid targets and resources without making an upstream request', async () => {
    await writeFile(rules, origin);
    for (const url of ['https://example.org:8080','http://localhost:4545','http://localhost:8521','http://localhost:9222',
      origin + '/extra', 'http://user@127.0.0.1:8100', 'http://127.1:8100', 'http://[::1]:80', 'file:///demo']) {
      expect((await request('/', url)).status).toBe(400);
    }
    for (const key of ['//wrong','/%2fwrong','/x/../secret','/x/%2e%2e/secret','/bad\\path', '/x\r\n', '/#fragment']) {
      expect((await request(key)).status).toBe(400);
    }
    expect(seen).toEqual([]);
  });

  it('stops at redirects, bounds resource size and rechecks access before delivery', async () => {
    await writeFile(rules, origin);
    expect((await request('/moved')).status).toBe(502);
    expect((await request('/large')).status).toBe(413);
    expect((await request('/end')).status).toBe(401);
    expect(seen.map(row => row.url)).toEqual(['/moved', '/large', '/end']);
  });
});
