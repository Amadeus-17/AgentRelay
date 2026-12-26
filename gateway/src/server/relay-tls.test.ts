import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { apiBoundary } from './api-boundary.js';
import { createRelayTlsServer } from './relay-tls.js';
import { localSetupRequest, relaySockets } from './request-security.js';

it('isolates HTTPS and upgrades even through a local TCP forwarder', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'relay-tls-'));
  const key = path.join(folder, 'key.pem'), cert = path.join(folder, 'cert.pem');
  let binary = 'openssl';
  try { execFileSync(binary, ['version']); } catch {
    const git = execFileSync('where.exe', ['git.exe']).toString().split(/\r?\n/)[0]!;
    binary = path.resolve(git, '../../usr/bin/openssl.exe');
  }
  execFileSync(binary, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
  const app = express();
  app.use('/api', apiBoundary((_req, res) => res.sendStatus(401)));
  app.get('/api/auth/status', (req, res) => res.json({ setupAllowed: localSetupRequest(req) }));
  const server = createRelayTlsServer(readFileSync(cert), readFileSync(key), app, (req, socket) => {
    expect(relaySockets.has(req.socket)).toBe(true);
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
  });
  try {
    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBe(70_000);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as { port: number };
    const get = (pathname: string, upgrade = false, method = 'GET') => new Promise<[number, string]>((resolve, reject) => {
      https.get({ method, host: '127.0.0.1', port: address.port, path: pathname, ca: readFileSync(cert),
        headers: upgrade ? { Connection: 'Upgrade', Upgrade: 'websocket' } : {} }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve([res.statusCode!, data]));
      }).on('error', reject);
    });
    for (const p of ['/deskduo', '/deskduo/x', '/api/auth/setup', '/api/auth/login', '/api/automations']) {
      expect((await get(p))[0]).toBe(403);
    }
    expect((await get('/api/providers/chatgpt/status'))[0]).toBe(401);
    expect((await get('/api/providers/chatgpt/conversations', false, 'POST'))[0]).toBe(401);
    expect((await get('/api/providers/chatgpt-extra/status'))[0]).toBe(404);
    for (const endpoint of ['/api/app/update/latest', '/api/app/update/apk']) {
      expect((await get(endpoint))[0]).toBe(401);
      expect((await get(endpoint, false, 'POST'))[0]).toBe(404);
      expect((await get(endpoint + '/extra'))[0]).toBe(404);
    }
    expect((await get('/'))[0]).toBe(404);
    expect(await get('/api/auth/status')).toEqual([200, '{"setupAllowed":false}']);
    expect((await get('/ws/terminal', true))[0]).toBe(403);
    expect((await get('/ws', true))[0]).toBe(401);
    vi.stubEnv('RELAY_TLS_PORT', '');
    vi.stubEnv('RELAY_TLS_KEY_FILE', '');
    vi.stubEnv('RELAY_TLS_CERT_FILE', cert);
    vi.stubEnv('RELAY_CERT_SHA256', '');
    vi.resetModules();
    const { config } = await import('./config.js');
    expect(config.relayCertSha256).toMatch(/^[a-f0-9]{64}$/);
    vi.stubEnv('RELAY_CERT_SHA256', '0'.repeat(64));
    vi.resetModules();
    await expect(import('./config.js')).rejects.toThrow(/does not match/);
    vi.stubEnv('RELAY_TLS_PORT', '');
    vi.stubEnv('RELAY_TLS_KEY_FILE', '');
    vi.stubEnv('RELAY_TLS_CERT_FILE', '');
    vi.stubEnv('RELAY_CERT_SHA256', '');
    vi.stubEnv('RELAY_ORIGIN', 'https://192.0.2.1');
    vi.resetModules();
    await expect(import('./config.js')).rejects.toThrow(/IPv4/);
  } finally {
    vi.unstubAllEnvs();
    server.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
