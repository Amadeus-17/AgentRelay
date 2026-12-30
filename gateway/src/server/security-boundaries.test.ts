import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mobileApiAllowed, rpcAllowedForScope } from './access-policy.js';
import { FileAccessPolicy } from './file-access.js';
import { allowedPushEndpoint, publicPushAddress } from './push-endpoint.js';
import { createPeerHub } from './peer-hub.js';
import { MetadataReader } from './bootstrap.js';
import { EventJournal } from './event-journal.js';
import { EphemeralChats } from './ephemeral-chats.js';
import { QuestionTracker } from './question-tracker.js';
import { SessionConnections } from './session-connections.js';
import type { RemotePeer } from './http-connections.js';
import type { ClientRpcMethod } from '../shared/rpc-methods.js';
import { threadRouter } from './thread-router.js';

const directories: string[] = [];
const sessions: SessionConnections[] = [];
const servers: http.Server[] = [];
async function temporary() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrelay-boundary-'));
  directories.push(root);
  return root;
}
afterEach(async () => {
  for (const session of sessions.splice(0)) session.dispose();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  vi.unstubAllEnvs();
  for (const root of directories.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('signed phone token renewal and re-pairing', () => {
  async function authentication() {
    vi.stubEnv('DATA_DIR', await temporary());
    vi.resetModules();
    return import('./auth.js');
  }
  it('retains the original token after a lost renewal response, then revokes the complete device family', async () => {
    const auth = await authentication();
    const original = auth.replaceAppSession('a'.repeat(64));
    const renewed = auth.renewAppSession(auth.sessionCookie(original, true))!;
    const unrelated = auth.replaceAppSession('b'.repeat(64));
    expect(renewed).toBeTypeOf('string');
    expect(renewed).not.toBe(original);
    expect(auth.verifySessionToken(original)?.scope).toBe('mobile');
    expect(auth.verifySessionToken(renewed)?.scope).toBe('mobile');
    expect(auth.authenticatedDevices().devices).toHaveLength(2);
    auth.revokeSessionCookie(auth.sessionCookie(original, true));
    expect(auth.verifySessionToken(original)).toBeNull();
    expect(auth.verifySessionToken(renewed)).toBeNull();
    expect(auth.verifySessionToken(unrelated)).not.toBeNull();
  });
  it('re-pairing invalidates the prior token snapshot without revoking its newly issued replacement', async () => {
    const auth = await authentication();
    const original = auth.replaceAppSession('a'.repeat(64));
    const renewed = auth.renewAppSession(auth.sessionCookie(original, true))!;
    expect(renewed).toBeTypeOf('string');
    const replacement = auth.replaceAppSession('a'.repeat(64));
    expect(auth.verifySessionToken(original)).toBeNull();
    expect(auth.verifySessionToken(renewed)).toBeNull();
    expect(auth.verifySessionToken(replacement)?.scope).toBe('mobile');
    expect(auth.authenticatedDevices().devices).toHaveLength(1);
    expect(auth.verifySessionToken(auth.issueSession('synthetic browser'))?.scope).toBe('web');
    expect(auth.renewAppSession(auth.sessionCookie(auth.issueSession(), true))).toBeNull();
  });
});

describe('project file access', () => {
  async function fixture() {
    const root = await temporary(), project = path.join(root, 'project'), privateDir = path.join(project, 'gateway-private');
    const attachments = path.join(privateDir, 'image-attachments'), outside = path.join(root, 'outside');
    await Promise.all([attachments, outside].map(value => fs.mkdir(value, { recursive: true })));
    const roots = vi.fn(async () => [project]);
    return { project, privateDir, attachments, outside, roots, policy: new FileAccessPolicy(roots, privateDir, [attachments]) };
  }
  it('allows ordinary project files and explicit attachment roots while rejecting private material', async () => {
    const f = await fixture();
    const normal = path.join(f.project, 'report.txt'), upload = path.join(f.attachments, 'synthetic.png');
    for (const target of [normal, upload, path.join(f.privateDir, 'ordinary.txt'), path.join(f.project, 'auth.json'), path.join(f.project, 'private.pem')]) {
      await fs.writeFile(target, 'synthetic fixture');
    }
    await expect(f.policy.authorize(normal)).resolves.toBe(normal);
    await expect(f.policy.authorize(upload)).resolves.toBe(upload);
    for (const target of [path.join(f.privateDir, 'ordinary.txt'), path.join(f.project, 'auth.json'), path.join(f.project, 'private.pem'), f.project]) {
      await expect(f.policy.authorize(target)).rejects.toThrow();
    }
  });
  it('rejects network paths before querying project roots or touching their network filesystem', async () => {
    const f = await fixture();
    for (const target of ['\\\\synthetic-host\\share\\file.png', '//synthetic-host/share/file.png', 'smb://synthetic-host/share', 'file:///synthetic/private']) {
      await expect(f.policy.authorize(target)).rejects.toThrow();
    }
    expect(f.roots).not.toHaveBeenCalled();
  });
  it('rejects symlink escapes, private directory aliases and hardlinked files', async () => {
    const f = await fixture();
    const outsideFile = path.join(f.outside, 'ordinary.txt'), privateFile = path.join(f.privateDir, 'ordinary.txt');
    await fs.writeFile(outsideFile, 'synthetic outside');
    await fs.writeFile(privateFile, 'synthetic private');
    const linked = path.join(f.project, 'hardlink.txt');
    const alias = path.join(f.project, 'outside-dir');
    const privateAlias = path.join(f.project, 'private-dir');
    await fs.symlink(f.outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.symlink(f.privateDir, privateAlias, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.link(outsideFile, linked);
    for (const target of [outsideFile, path.join(alias, 'ordinary.txt'), path.join(privateAlias, 'ordinary.txt'), linked]) {
      await expect(f.policy.authorize(target)).rejects.toThrow();
    }
  });
  it('allows selected project directories without admitting private attachment directories as a task cwd', async () => {
    const f = await fixture();
    await expect(f.policy.authorizeDirectory(f.project)).resolves.toBe(f.project);
    for (const target of [f.privateDir, f.attachments, f.outside]) await expect(f.policy.authorizeDirectory(target)).rejects.toThrow();
    const alias = path.join(f.project, 'elsewhere');
    await fs.symlink(f.outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(f.policy.authorizeDirectory(alias)).rejects.toThrow();
  });
});

describe('push endpoint boundary', () => {
  it('admits only established push services and rejects host, port and URL ambiguity', () => {
    for (const url of ['https://fcm.googleapis.com/fcm/send/synthetic', 'https://updates.push.services.mozilla.com/wpush/v2/synthetic',
      'https://web.push.apple.com/synthetic', 'https://synthetic.notify.windows.com/w/?token=fixture']) expect(allowedPushEndpoint(url)).toBe(true);
    for (const url of ['http://fcm.googleapis.com/fixture', 'https://127.0.0.1/fixture', 'https://169.254.169.254/fixture',
      'https://fcm.googleapis.com.example.invalid/fixture', 'https://example.invalid@fcm.googleapis.com/fixture',
      'https://fcm.googleapis.com:444/fixture', 'https://fcm.googleapis.com/fixture#fragment', 'https://example.invalid/fixture']) {
      expect(allowedPushEndpoint(url)).toBe(false);
    }
  });
  it('rejects internal, CGNAT, mapped, documentation and link-local DNS results', () => {
    for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1',
      '192.0.2.1', '198.18.0.1', '203.0.113.1', '255.255.255.255', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1', '2002:7f00:1::']) {
      expect(publicPushAddress(address)).toBe(false);
    }
    expect(publicPushAddress('8.8.8.8')).toBe(true);
    expect(publicPushAddress('2606:4700:4700::1111')).toBe(true);
  });
});

function peerFixture(scope: 'web' | 'mobile', authorizeMobileDirectory?: (directory: string) => Promise<unknown>) {
  const native = vi.fn(async (_method: string, _params: unknown): Promise<unknown> => ({}));
  const sessionConnections = new SessionConnections(); sessions.push(sessionConnections);
  const received: Array<Record<string, unknown>> = [];
  const peer: RemotePeer = { readyState: 1, bufferedAmount: 0, send: raw => received.push(JSON.parse(raw)), close: vi.fn() };
  const hub = createPeerHub({ codexBridge: { getBinary: () => 'synthetic', getStatus: () => 'ready', ensureStarted: async () => {}, getPendingServerRequests: () => [], respondToServerRequest: vi.fn() },
    eventJournal: new EventJournal(), questionTracker: new QuestionTracker(), metadataReader: new MetadataReader(native),
    workspaceSnapshots: { action: vi.fn() }, ephemeralChats: new EphemeralChats<RemotePeer>(vi.fn()),
    pushNotifications: { watch: vi.fn() }, queueDispatcher: { track: vi.fn() }, sessionConnections,
    ...(authorizeMobileDirectory ? { authorizeMobileDirectory } : {}) });
  hub.connectClient(peer, undefined, scope);
  const rpc = (method: ClientRpcMethod, params: unknown = {}) => hub.handleClientMessage(peer, JSON.stringify({ type: 'rpc', id: 'synthetic', method, params }));
  return { native, received, rpc };
}

describe('mobile scope enforcement in the real peer handler', () => {
  it('blocks administration routes and host RPC while retaining ordinary conversation reads', async () => {
    for (const route of [
      '/deskduo', '/api/automations', '/api/remote-update', '/api/auth/setup', '/api/notifications/test', '/ws/terminal',
      '/api/desktop-workbench/snapshot', '/api/desktop-workbench/task', '/api/desktop-workbench/events', '/api/desktop-workbench/logs',
      '/api/desktop-workbench/send', '/api/desktop-workbench/stop',
      '/api/desktop-workbench/pairing/offer', '/api/desktop-workbench/pairing/status',
      '/api/desktop-workbench/pairing/cancel', '/api/desktop-workbench/pairing/revoke',
      '/api/desktop-workbench/network/read', '/api/desktop-workbench/network/probe',
      '/api/desktop-workbench/network/validate', '/api/desktop-workbench/network/apply', '/api/desktop-workbench/network/device',
    ]) {
      expect(mobileApiAllowed(route, 'GET')).toBe(false);
      expect(mobileApiAllowed(route, 'POST')).toBe(false);
    }
    for (const method of ['fs/readFile', 'fs/readDirectory', 'config/read', 'project/create'] as const) {
      expect(rpcAllowedForScope('mobile', method)).toBe(false);
      expect(rpcAllowedForScope('web', method)).toBe(true);
    }
    const phone = peerFixture('mobile');
    await phone.rpc('fs/readFile', { path: '/synthetic/private/session-secret' });
    expect(phone.received.at(-1)).toMatchObject({ type: 'rpc.error' });
    expect(phone.native).not.toHaveBeenCalled();
    await phone.rpc('thread/read', { threadId: 'synthetic-thread', includeTurns: false });
    expect(phone.native).toHaveBeenCalledWith('thread/read', { threadId: 'synthetic-thread', includeTurns: false });
    expect(phone.received.at(-1)).toMatchObject({ type: 'rpc.result' });
  });
  it('projects phone auth results even when Desktop returns an unexpected token field', async () => {
    const phone = peerFixture('mobile');
    phone.native.mockResolvedValue({ authMethod: 'chatgpt', token: 'synthetic-secret', accessToken: 'synthetic-secret', nested: { token: 'synthetic' } });
    await phone.rpc('getAuthStatus', { includeToken: false, refreshToken: false });
    expect(phone.received.at(-1)).toEqual({ type: 'rpc.result', id: 'synthetic', result: { authMethod: 'chatgpt' } });
  });
  it('blocks nested file references, raw settings and credential requests before a native call can run', async () => {
    const phone = peerFixture('mobile');
    await phone.rpc('turn/start', { threadId: 'thread', clientUserMessageId: 'message',
      input: [{ type: 'localImage', path: '/synthetic/private/image.png' }] });
    expect(phone.received.at(-1)).toMatchObject({ type: 'rpc.error', error: { code: -32003 } });
    await phone.rpc('thread/start', { config: { model_provider: 'synthetic' } });
    expect(phone.received.at(-1)).toMatchObject({ type: 'rpc.error', error: { code: -32003 } });
    await phone.rpc('getAuthStatus', { includeToken: true, refreshToken: false });
    expect(phone.received.at(-1)).toMatchObject({ type: 'rpc.error', error: { code: -32003 } });
    await phone.rpc('thread/settings/update', { threadId: 'thread', permissions: ':danger-full-access', approvalPolicy: 'never' });
    expect(phone.native).not.toHaveBeenCalled();
    const web = peerFixture('web');
    await web.rpc('thread/settings/update', { threadId: 'thread', permissions: ':read-only' });
    expect(web.native).toHaveBeenCalledOnce();
  });
  it('awaits directory authorization, fails closed without a policy, and preserves an allowed phone task creation', async () => {
    const cwd = path.resolve('synthetic-project'), missing = peerFixture('mobile');
    await missing.rpc('thread/start', { cwd });
    expect(missing.native).not.toHaveBeenCalled();
    const authorize = vi.fn(async (_directory: string): Promise<void> => { throw new Error('Synthetic directory denied.'); });
    const phone = peerFixture('mobile', authorize);
    await phone.rpc('thread/start', { cwd });
    expect(authorize).toHaveBeenCalledWith(cwd);
    expect(phone.native).not.toHaveBeenCalled();
    authorize.mockResolvedValue(undefined);
    await phone.rpc('thread/start', { cwd });
    expect(phone.native).toHaveBeenCalledWith('thread/start', { cwd });
    expect(phone.received.at(-1)).toMatchObject({ type: 'rpc.result' });
  });
});

async function permissionFixture(authorizeDirectory: (directory: string) => Promise<unknown>) {
  const request = vi.fn(async (method: string): Promise<unknown> => method === 'permissionProfile/list'
    ? { data: [{ id: ':workspace', allowed: true, description: 'synthetic', token: 'never return this' }] }
    : { config: { model: 'synthetic-model', activePermissionProfile: { id: ':workspace' }, rawSecret: 'never return this' } });
  const app = express();
  app.use(threadRouter({ requireAuth: (_req, _res, next) => next(), authorizeDirectory, codexBridge: { request },
    workspaceSnapshots: { open: vi.fn(), readTimings: vi.fn() }, pushNotifications: { watch: vi.fn() },
    localImages: { remember: vi.fn() }, recordQuestions: vi.fn(), reportImageFailure: vi.fn(), config: { codexWorkdir: path.resolve('synthetic-default') } }));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status((error as { status?: number }).status ?? 400).json({ error: 'Synthetic rejected request' });
  });
  const server = http.createServer(app); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const get = (cwd: string) => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    http.get(`${origin}/api/permissions?${new URLSearchParams({ cwd })}`, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve({ status: response.statusCode ?? 500, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      response.on('error', reject);
    }).on('error', reject);
  });
  return { request, get };
}

describe('HTTP permission projection cannot bypass project authorization', () => {
  it('rejects UNC before the authorization callback and rejects non-authorized local paths before native config reads', async () => {
    const authorize = vi.fn(async () => { throw new Error('Synthetic directory denied.'); });
    const f = await permissionFixture(authorize);
    expect((await f.get('\\\\synthetic-host\\share')).status).toBe(403);
    expect(authorize).not.toHaveBeenCalled();
    expect((await f.get(path.resolve('synthetic-outside'))).status).toBe(400);
    expect(authorize).toHaveBeenCalledOnce();
    expect(f.request).not.toHaveBeenCalled();
  });
  it('returns the allowed defaults/profile projection and bounds repeating catalog cursors', async () => {
    const f = await permissionFixture(async () => {});
    const response = await f.get(path.resolve('synthetic-project'));
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).not.toContain('never return this');
    f.request.mockClear();
    f.request.mockResolvedValue({ data: [{ id: ':workspace', allowed: true }], nextCursor: 'same-cursor' });
    expect((await f.get(path.resolve('synthetic-project'))).status).toBe(400);
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls.map(call => call[0])).toEqual(['permissionProfile/list', 'permissionProfile/list']);
  });
});
