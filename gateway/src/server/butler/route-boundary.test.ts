import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mobileApiAllowed, phoneApiBoundary, type SessionScope } from '../access-policy.js';
import { apiBoundary } from '../api-boundary.js';
import { generatePhoneLanIdentity } from '../phone-lan.js';
import { WorkspaceSnapshots } from '../workspace-snapshots.js';
import { BUTLER_ROUTE_POLICY, butlerApiAllowed } from './route-policy.js';
import { butlerRouter, type Sources } from './router.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const APP_KEY_A = 'a'.repeat(64);
const APP_KEY_B = 'b'.repeat(64);

type SessionInfo = { sid: string; scope: SessionScope };
type ExpressLayer = {
  route?: {
    path: string | string[];
    methods: Record<string, boolean>;
  };
};

let tlsIdentityDir = '';
let tlsIdentity: { cert: string; key: string };
const shutdown: Array<() => Promise<void>> = [];

beforeAll(async () => {
  tlsIdentityDir = await mkdtemp(join(tmpdir(), 'butler-boundary-tls-'));
  tlsIdentity = await generatePhoneLanIdentity(tlsIdentityDir);
});

afterEach(async () => {
  for (const end of shutdown.splice(0)) await end();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  if (tlsIdentityDir) {
    await rm(tlsIdentityDir, { recursive: true, force: true });
  }
});

function extractRegisteredRoutes(router: express.Router): Array<{ method: string; path: string }> {
  const stack = (router as unknown as { stack: ExpressLayer[] }).stack;
  const routes: Array<{ method: string; path: string }> = [];
  for (const layer of stack) {
    if (!layer.route) continue;
    const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (!enabled) continue;
      for (const routePath of paths) {
        routes.push({ method: method.toUpperCase(), path: routePath });
      }
    }
  }
  return routes.sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`));
}

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: unknown;
}

function rawRequest(opts: {
  protocol: 'https' | 'http';
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const payload = opts.body;
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (payload !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(Buffer.byteLength(payload, 'utf8'));
    }
    const onResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown;
        try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
      res.on('error', reject);
    };
    const req = opts.protocol === 'https'
      ? https.request({
          host: '127.0.0.1',
          port: opts.port,
          method: opts.method,
          path: opts.path,
          headers,
          ca: tlsIdentity.cert,
          rejectUnauthorized: true,
        }, onResponse)
      : http.request({
          host: '127.0.0.1',
          port: opts.port,
          method: opts.method,
          path: opts.path,
          headers,
        }, onResponse);
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function createFullBoundaryFixture(opts: {
  sources?: Sources;
  readTimeoutMs?: number;
} = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'butler-boundary-'));
  const lifetime = new AbortController();
  const now = Date.now();
  const claudeScope = JSON.stringify(['wsl', 'Ubuntu-22.04', 'dev', 'k-synth']);

  let codexRows: Array<Record<string, unknown>> = [
    {
      id: 't-live',
      name: '网关核验测试',
      projectName: 'DeskDuo',
      cwd: 'E:\\Synthetic\\DeskDuo\\gateway',
      status: { type: 'active' },
      updatedAt: now,
    },
  ];
  let claudeRows: Array<Record<string, unknown>> = [
    {
      id: 'cl-live',
      title: 'Claude 合成会话',
      project: { name: 'DeskDuo' },
      cwd: '/home/dev/DeskDuo/mobile',
      runtime: { kind: 'wsl', distribution: 'Ubuntu-22.04', user: 'dev', key: 'k-synth' },
      status: 'idle',
      updatedAt: now - 500,
    },
  ];

  const defaultSources: Sources = {
    codex: {
      list: async () => ({ data: codexRows }),
      history: async () => ({ items: [{ item: { type: 'agentMessage', text: '合成测试已通过' } }] }),
    },
    claude: {
      list: async () => ({ provider: 'claude', data: claudeRows }),
      history: async () => ({ provider: 'claude', conversationId: 'cl-live', items: [] }),
    },
    antigravity: {
      list: async () => ({ provider: 'antigravity', data: [] }),
      history: async () => ({ provider: 'antigravity', conversationId: 'ag-none', items: [] }),
    },
  };
  const sources = opts.sources ?? defaultSources;

  const model = vi.fn(async (_input: unknown, _signal: AbortSignal, task: string) =>
    task === 'plan' ? { kind: 'reply', reply: '合成管家回复' } : '合成总结 [1]');

  const sessions = new Map<string, SessionInfo>([
    ['session=mobile-valid', { sid: 'sid-mobile-1', scope: 'mobile' }],
    ['session=mobile-b', { sid: 'sid-mobile-2', scope: 'mobile' }],
    ['session=mobile-no-appkey', { sid: 'sid-mobile-orphan', scope: 'mobile' }],
    ['session=mobile-bad-appkey', { sid: 'sid-mobile-bad', scope: 'mobile' }],
    ['session=web-valid', { sid: 'sid-web-1', scope: 'web' }],
  ]);
  const sidToAppKey = new Map<string, string | undefined>([
    ['sid-mobile-1', APP_KEY_A],
    ['sid-mobile-2', APP_KEY_B],
    ['sid-mobile-orphan', undefined],
    ['sid-mobile-bad', 'not-64-hex'],
  ]);

  const readSession = (req: Request): SessionInfo | null => {
    const cookie = req.headers.cookie;
    if (!cookie) return null;
    return sessions.get(cookie) ?? null;
  };

  let phoneSocketOwned = true;
  let httpsPort = 0;

  // Mirror gateway/src/server/index.ts requireAuth
  function requireAuth(req: Request, res: Response, next: NextFunction): void {
    res.setHeader('Cache-Control', 'no-store');
    const session = readSession(req);
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (session.scope === 'mobile' && !mobileApiAllowed(req.originalUrl.split('?')[0]!, req.method)) {
      res.status(403).json({ error: '手机会话没有主机管理权限。' });
      return;
    }
    next();
  }

  // Mirror gateway/src/server/index.ts app + /api apiBoundary(requireAuth) + /api/butler butlerRouter
  const app = express();
  app.use('/api', apiBoundary(requireAuth));
  const router = butlerRouter({
    dataDir,
    lifetime: lifetime.signal,
    session: readSession,
    appKey: sid => sidToAppKey.get(sid),
    activeAppKeys: () => new Set([APP_KEY_A, APP_KEY_B]),
    ownsPhoneSocket: req => phoneSocketOwned && req.socket.localPort === httpsPort,
    sources,
    model,
    disableBackgroundCrawler: true,
    ...(opts.readTimeoutMs !== undefined ? { readTimeoutMs: opts.readTimeoutMs } : {}),
  });
  app.use('/api/butler', router);

  // Mirror gateway/src/server/index.ts phoneApp
  const phoneApp = express();
  phoneApp.use(phoneApiBoundary, (req, res, next) => {
    if (readSession(req)?.scope === 'web') {
      res.status(403).json({ error: '此入口仅接受已配对手机的会话。' });
      return;
    }
    next();
  }, app);

  const httpsServer = https.createServer({ ...tlsIdentity, minVersion: 'TLSv1.2' }, phoneApp);
  const httpServer = http.createServer(app);
  httpsServer.listen(0, '127.0.0.1');
  httpServer.listen(0, '127.0.0.1');
  await Promise.all([once(httpsServer, 'listening'), once(httpServer, 'listening')]);

  const httpsAddr = httpsServer.address();
  const httpAddr = httpServer.address();
  if (!httpsAddr || typeof httpsAddr === 'string' || !httpAddr || typeof httpAddr === 'string') {
    throw new Error('Failed to bind test boundary listeners');
  }
  httpsPort = httpsAddr.port;
  const httpPort = httpAddr.port;

  shutdown.push(async () => {
    lifetime.abort();
    httpsServer.closeAllConnections();
    httpServer.closeAllConnections();
    await Promise.all([
      new Promise<void>(resolve => httpsServer.close(() => resolve())),
      new Promise<void>(resolve => httpServer.close(() => resolve())),
    ]);
    await rm(dataDir, { recursive: true, force: true });
  });

  const callHttps = (
    method: string,
    path: string,
    options: { cookie?: string | null; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const cookie = options.cookie === undefined ? 'session=mobile-valid' : options.cookie;
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (cookie) headers.cookie = cookie;
    let body: string | undefined;
    if (options.body !== undefined) {
      body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
    }
    return rawRequest({ protocol: 'https', port: httpsPort, method, path, headers, ...(body !== undefined ? { body } : {}) });
  };

  const callHttp = (
    method: string,
    path: string,
    options: { cookie?: string | null; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const cookie = options.cookie === undefined ? 'session=mobile-valid' : options.cookie;
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (cookie) headers.cookie = cookie;
    let body: string | undefined;
    if (options.body !== undefined) {
      body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
    }
    return rawRequest({ protocol: 'http', port: httpPort, method, path, headers, ...(body !== undefined ? { body } : {}) });
  };

  return {
    router,
    httpsPort,
    httpPort,
    claudeScope,
    model,
    callHttps,
    callHttp,
    setPhoneSocketOwned: (value: boolean) => { phoneSocketOwned = value; },
    setCodexRows: (rows: Array<Record<string, unknown>>) => { codexRows = rows; },
    setClaudeRows: (rows: Array<Record<string, unknown>>) => { claudeRows = rows; },
  };
}

describe('Butler route policy single-source-of-truth parity (Phase 2 — 17 routes)', () => {
  it('maintains strict 1:1 parity between butlerRouter.stack, BUTLER_ROUTE_POLICY, butlerApiAllowed, and mobileApiAllowed', async () => {
    const f = await createFullBoundaryFixture();
    const stackRoutes = extractRegisteredRoutes(f.router);
    const policyRoutes = BUTLER_ROUTE_POLICY
      .map(entry => ({ method: entry.method, path: entry.path }))
      .sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`));

    expect(stackRoutes).toEqual(policyRoutes);
    expect(stackRoutes).toHaveLength(17);

    for (const entry of BUTLER_ROUTE_POLICY) {
      expect(entry.fullPath).toBe(`/api/butler${entry.path}`);
      expect(butlerApiAllowed(entry.fullPath, entry.method)).toBe(true);
      expect(mobileApiAllowed(entry.fullPath, entry.method)).toBe(true);

      // Wrong HTTP methods must always be rejected
      const wrongMethod = entry.method === 'GET' ? 'POST' : 'GET';
      expect(butlerApiAllowed(entry.fullPath, wrongMethod)).toBe(false);
      expect(mobileApiAllowed(entry.fullPath, wrongMethod)).toBe(false);
      for (const extraMethod of ['PUT', 'DELETE', 'PATCH']) {
        expect(butlerApiAllowed(entry.fullPath, extraMethod)).toBe(false);
        expect(mobileApiAllowed(entry.fullPath, extraMethod)).toBe(false);
      }
      // Strict exact match: trailing slash and query strings are rejected
      expect(mobileApiAllowed(`${entry.fullPath}/`, entry.method)).toBe(false);
      expect(mobileApiAllowed(`${entry.fullPath}?a=1`, entry.method)).toBe(false);
    }

    // Explicit method-mismatch assertions across V2 + V3 Phase 1 + Phase 2 routes
    expect(mobileApiAllowed('/api/butler/verify', 'GET')).toBe(false);
    expect(mobileApiAllowed('/api/butler/status', 'POST')).toBe(false);
    expect(mobileApiAllowed('/api/butler/memory', 'POST')).toBe(false);
    expect(mobileApiAllowed('/api/butler/memory/alias', 'GET')).toBe(false);
    expect(mobileApiAllowed('/api/butler/memory/fact', 'GET')).toBe(false);
    expect(mobileApiAllowed('/api/butler/memory/clear', 'GET')).toBe(false);
    expect(mobileApiAllowed('/api/butler/radar', 'POST')).toBe(false);
    expect(mobileApiAllowed('/api/butler/watch', 'GET')).toBe(false);
    expect(mobileApiAllowed('/api/butler/watch/remove', 'GET')).toBe(false);
    expect(mobileApiAllowed('/api/butler/watch/ack', 'GET')).toBe(false);
    expect(mobileApiAllowed('/api/butler/watch/mute', 'GET')).toBe(false);
    expect(mobileApiAllowed('/api/butler/tasks', 'POST')).toBe(false);
    expect(mobileApiAllowed('/api/butler/tasks/cancel', 'GET')).toBe(false);

    // Unregistered and traversal paths must always be rejected
    for (const forbidden of [
      '/api/butler',
      '/api/butler/send',
      '/api/butler/admin',
      '/api/butler/../auth/setup',
      '/api/butler/verify/extra',
      '/api/butler/memory/export',
      '/api/butler/watch/delete',
      '/api/butler/tasks/stop',
    ]) {
      for (const method of ['GET', 'POST']) {
        expect(butlerApiAllowed(forbidden, method)).toBe(false);
        expect(mobileApiAllowed(forbidden, method)).toBe(false);
      }
    }
  });
});

describe('Butler full-boundary HTTPS integration (phoneApiBoundary -> web check -> apiBoundary -> butlerRouter)', () => {
  it('(a)(b) admits paired mobile HTTPS across all 17 Butler routes and enforces V3 memory/watch/task contracts & cross-device isolation', async () => {
    const f = await createFullBoundaryFixture();

    // (a) Paired mobile HTTPS POST /api/butler/verify -> 200 { ok: true, ... }
    const verifyCodex = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live', workspace: 'DeskDuo/gateway' } },
    });
    expect(verifyCodex.status).toBe(200);
    expect(verifyCodex.headers['cache-control']).toBe('no-store');
    expect(verifyCodex.json).toMatchObject({
      ok: true,
      target: { agent: 'codex', id: 't-live', workspace: 'DeskDuo/gateway' },
    });

    const verifyClaude = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'claude', id: 'cl-live', scope: f.claudeScope } },
    });
    expect(verifyClaude.status).toBe(200);
    expect(verifyClaude.json).toMatchObject({
      ok: true,
      target: { agent: 'claude', id: 'cl-live', scope: f.claudeScope },
    });

    // (b) GET /status advertises protocolVersion 3 with V3 capabilities
    const statusRes = await f.callHttps('GET', '/api/butler/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.json).toEqual({
      available: true,
      protocolVersion: 3,
      capabilities: {
        viewId: true,
        splitContext: true,
        verifyTarget: true,
        errorCodes: true,
        blockers: true,
        brief: true,
        localStatus: true,
        memory: true,
        bindings: true,
        progress: true,
        radar: true,
        watch: true,
        tasks: true,
      },
    });

    const syncRes = await f.callHttps('POST', '/api/butler/sync', { body: { requestId: 'sync_req_01' } });
    expect(syncRes.status).toBe(200);
    expect(syncRes.json).toMatchObject({ kind: 'sync', count: 2 });

    const askRes = await f.callHttps('POST', '/api/butler/ask', {
      body: { text: '你好', requestId: 'ask_req_12345678' },
    });
    expect(askRes.status).toBe(200);
    expect(askRes.json).toMatchObject({ kind: 'reply' });

    const visionRes = await f.callHttps('POST', '/api/butler/vision', {
      body: {
        text: '看这张合成图',
        requestId: 'vision-req-0001',
        images: [{ mimeType: 'image/png', data: TINY_PNG_BASE64 }],
      },
    });
    expect(visionRes.status).toBe(200);
    expect(visionRes.json).toMatchObject({ kind: 'reply' });

    const clearRes = await f.callHttps('POST', '/api/butler/clear', { body: {} });
    expect(clearRes.status).toBe(200);
    expect(clearRes.json).toEqual({ ok: true });

    // Phase 1 V3 Memory Routes: GET /memory, POST /memory/{alias,fact,clear}
    const memEmpty = await f.callHttps('GET', '/api/butler/memory');
    expect(memEmpty.status).toBe(200);
    expect(memEmpty.json).toMatchObject({ bindings: [], facts: [] });

    // POST /memory/alias -> live verify + save primary binding for Device A
    const aliasSet = await f.callHttps('POST', '/api/butler/memory/alias', {
      body: {
        action: 'set_primary',
        alias: '网关核验',
        project: 'DeskDuo',
        target: { agent: 'codex', id: 't-live', workspace: 'DeskDuo/gateway' },
      },
    });
    expect(aliasSet.status).toBe(200);
    const aliasJson = aliasSet.json as { ok: boolean; binding: { id: string; role: string }; bindings: unknown[] };
    expect(aliasJson.ok).toBe(true);
    expect(aliasJson.binding.role).toBe('primary');
    expect(aliasJson.bindings).toHaveLength(1);

    // POST /memory/fact -> add preference for Device A
    const factAdd = await f.callHttps('POST', '/api/butler/memory/fact', {
      body: { action: 'add', category: 'preference', key: '回复风格', value: '先给结论再列卡点' },
    });
    expect(factAdd.status).toBe(200);
    const factJson = factAdd.json as { ok: boolean; fact: { id: string; category: string }; facts: unknown[] };
    expect(factJson.ok).toBe(true);
    expect(factJson.fact.category).toBe('preference');
    expect(factJson.facts).toHaveLength(1);

    // MUST reject category === 'alias' on /memory/fact with 400 invalid_input
    const badCat = await f.callHttps('POST', '/api/butler/memory/fact', {
      body: { action: 'add', category: 'alias', key: 'foo', value: 'bar' },
    });
    expect(badCat.status).toBe(400);
    expect(badCat.json).toEqual({ error: 'invalid_input', code: 'invalid_input' });

    // MUST reject sensitive credentials / raw paths with 400 memory_rejected_sensitive
    for (const sensitive of [
      'C:\\Users\\alice\\.ssh\\id_rsa',
      '/Users/bob/.env',
      'token=sk-1234567890abcdef123456',
      'AppData\\Roaming\\secret',
      'bad\u0000control',
    ]) {
      const badFact = await f.callHttps('POST', '/api/butler/memory/fact', {
        body: { action: 'add', category: 'fact', key: '测试', value: sensitive },
      });
      expect(badFact.status).toBe(400);
      expect(badFact.json).toEqual({ error: 'memory_rejected_sensitive', code: 'memory_rejected_sensitive' });

      const badAlias = await f.callHttps('POST', '/api/butler/memory/alias', {
        body: { action: 'set_primary', alias: sensitive, target: { agent: 'codex', id: 't-live' } },
      });
      expect(badAlias.status).toBe(400);
      expect(badAlias.json).toEqual({ error: 'memory_rejected_sensitive', code: 'memory_rejected_sensitive' });
    }

    // Cross-device appKey isolation: Device B sees 0 of Device A's bindings & facts and cannot delete them!
    const memB = await f.callHttps('GET', '/api/butler/memory', { cookie: 'session=mobile-b' });
    expect(memB.status).toBe(200);
    expect(memB.json).toMatchObject({ bindings: [], facts: [] });

    await f.callHttps('POST', '/api/butler/memory/fact', {
      cookie: 'session=mobile-b',
      body: { action: 'remove', id: factJson.fact.id },
    });
    await f.callHttps('POST', '/api/butler/memory/alias', {
      cookie: 'session=mobile-b',
      body: { action: 'remove', id: aliasJson.binding.id },
    });
    const memAAfter = await f.callHttps('GET', '/api/butler/memory');
    expect((memAAfter.json as { bindings: unknown[]; facts: unknown[] }).bindings).toHaveLength(1);
    expect((memAAfter.json as { bindings: unknown[]; facts: unknown[] }).facts).toHaveLength(1);

    // Fail-closed 401 expired when appKey is missing or invalid 64-hex!
    for (const badCookie of ['session=mobile-no-appkey', 'session=mobile-bad-appkey']) {
      const statusOrphan = await f.callHttps('GET', '/api/butler/status', { cookie: badCookie });
      expect(statusOrphan.status).toBe(401);
      expect(statusOrphan.json).toEqual({ error: 'expired', code: 'expired' });

      const memOrphan = await f.callHttps('GET', '/api/butler/memory', { cookie: badCookie });
      expect(memOrphan.status).toBe(401);
      expect(memOrphan.json).toEqual({ error: 'expired', code: 'expired' });
    }

    // POST /memory/clear rejects non-contract scope ('bindings') with 400 and supports exact scopes
    const badClear = await f.callHttps('POST', '/api/butler/memory/clear', { body: { scope: 'bindings' } });
    expect(badClear.status).toBe(400);
    expect(badClear.json).toEqual({ error: 'invalid_input', code: 'invalid_input' });

    const clearFacts = await f.callHttps('POST', '/api/butler/memory/clear', { body: { scope: 'facts' } });
    expect(clearFacts.status).toBe(200);
    expect(clearFacts.json).toMatchObject({ ok: true, scope: 'facts', facts: [] });
    expect((clearFacts.json as { bindings: unknown[] }).bindings).toHaveLength(1);

    const clearAll = await f.callHttps('POST', '/api/butler/memory/clear', { body: { scope: 'all' } });
    expect(clearAll.status).toBe(200);
    expect(clearAll.json).toMatchObject({ ok: true, scope: 'all', bindings: [], facts: [] });

    // Phase 2 V3 Chief-of-Staff Routes: GET /radar, GET /tasks, POST /watch, /watch/{ack,mute,remove}, /tasks/cancel
    const radarRes = await f.callHttps('GET', '/api/butler/radar');
    expect(radarRes.status).toBe(200);
    expect(radarRes.json).toMatchObject({
      maxWatches: 10,
      activeWatchCount: 0,
      groups: { needs_me: [], completed: [] },
    });

    const watchAdd = await f.callHttps('POST', '/api/butler/watch', {
      body: {
        target: { agent: 'codex', id: 't-live', workspace: 'DeskDuo/gateway' },
        triggers: ['completed', 'waiting', 'failed'],
        note: '合成盯办备注',
      },
    });
    expect(watchAdd.status).toBe(200);
    const watchJson = watchAdd.json as { ok: boolean; watchId: string; taskId: string; activeWatchCount: number };
    expect(watchJson.ok).toBe(true);
    expect(watchJson.watchId).toBe(watchJson.taskId);
    expect(watchJson.activeWatchCount).toBe(1);

    const tasksA = await f.callHttps('GET', '/api/butler/tasks');
    expect(tasksA.status).toBe(200);
    expect((tasksA.json as { tasks: unknown[]; activeWatchCount: number }).tasks).toHaveLength(1);
    expect((tasksA.json as { activeWatchCount: number }).activeWatchCount).toBe(1);

    // Cross-device isolation on Phase 2 tasks/watch routes: Device B sees 0 of Device A's tasks & cannot cancel them!
    const tasksB = await f.callHttps('GET', '/api/butler/tasks', { cookie: 'session=mobile-b' });
    expect(tasksB.status).toBe(200);
    expect((tasksB.json as { tasks: unknown[]; activeWatchCount: number }).tasks).toHaveLength(0);

    const cancelByB = await f.callHttps('POST', '/api/butler/tasks/cancel', {
      cookie: 'session=mobile-b',
      body: { taskId: watchJson.taskId, reason: 'cross_device_attempt' },
    });
    expect(cancelByB.status).toBe(200);
    expect((cancelByB.json as { cancelled: boolean }).cancelled).toBe(false);

    const ackRes = await f.callHttps('POST', '/api/butler/watch/ack', {
      body: { watchId: watchJson.watchId, alertKey: `${watchJson.watchId}:result:1` },
    });
    expect(ackRes.status).toBe(200);
    expect(ackRes.json).toMatchObject({ ok: true, acked: true });

    const muteRes = await f.callHttps('POST', '/api/butler/watch/mute', {
      body: { watchId: watchJson.watchId, muted: true, ttlMs: 3600_000 },
    });
    expect(muteRes.status).toBe(200);
    expect(muteRes.json).toMatchObject({ ok: true, muted: true });

    const removeRes = await f.callHttps('POST', '/api/butler/watch/remove', {
      body: { watchId: watchJson.watchId },
    });
    expect(removeRes.status).toBe(200);
    expect(removeRes.json).toMatchObject({ ok: true, removed: true, activeWatchCount: 0 });

    const watchForCancel = await f.callHttps('POST', '/api/butler/watch', {
      body: { target: { agent: 'codex', id: 't-live', workspace: 'DeskDuo/gateway' }, triggers: ['completed'] },
    });
    const cancelTaskId = (watchForCancel.json as { taskId: string }).taskId;
    const cancelRes = await f.callHttps('POST', '/api/butler/tasks/cancel', {
      body: { taskId: cancelTaskId, reason: 'user_cancelled' },
    });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.json).toMatchObject({ ok: true, cancelled: true, taskId: cancelTaskId });

    // Fail-closed 401 on missing/bad appKey for Phase 2 routes too!
    for (const badCookie of ['session=mobile-no-appkey', 'session=mobile-bad-appkey']) {
      expect((await f.callHttps('GET', '/api/butler/radar', { cookie: badCookie })).status).toBe(401);
      expect((await f.callHttps('GET', '/api/butler/tasks', { cookie: badCookie })).status).toBe(401);
      expect((await f.callHttps('POST', '/api/butler/watch', { cookie: badCookie, body: {} })).status).toBe(401);
    }
  });

  it('validates optional requestId bounds on /ask, /vision, and /sync', async () => {
    const f = await createFullBoundaryFixture();

    expect((await f.callHttps('POST', '/api/butler/sync', { body: { requestId: 'a'.repeat(8) } })).status).toBe(200);
    expect((await f.callHttps('POST', '/api/butler/ask', { body: { text: '你好', requestId: 'A'.repeat(36) } })).status).toBe(200);
    expect((await f.callHttps('POST', '/api/butler/vision', {
      body: { text: '看图', requestId: 'req_09-AZ_az', images: [{ mimeType: 'image/png', data: TINY_PNG_BASE64 }] },
    })).status).toBe(200);

    for (const bad of ['', 'short77', 'x'.repeat(37), 'bad space!', 'req/../1234', 12345678]) {
      const syncBad = await f.callHttps('POST', '/api/butler/sync', { body: { requestId: bad } });
      expect(syncBad.status).toBe(400);
      expect(syncBad.json).toEqual({ error: 'invalid_input', code: 'invalid_input' });

      const askBad = await f.callHttps('POST', '/api/butler/ask', { body: { text: '你好', requestId: bad } });
      expect(askBad.status).toBe(400);
      expect(askBad.json).toEqual({ error: 'invalid_input', code: 'invalid_input' });

      const visionBad = await f.callHttps('POST', '/api/butler/vision', {
        body: { text: '看图', requestId: bad, images: [{ mimeType: 'image/png', data: TINY_PNG_BASE64 }] },
      });
      expect(visionBad.status).toBe(400);
      expect(visionBad.json).toEqual({ error: 'invalid_input', code: 'invalid_input' });
    }
  });

  it('(c)(d)(e)(f)(g) enforces 401/403 across unauth, web scope, Origin header, cleartext HTTP, !ownsPhoneSocket, wrong method, and unregistered paths for all 17 routes', async () => {
    const f = await createFullBoundaryFixture();

    // (c) Unpaired / no session -> 401 across all 17 registered Butler routes
    for (const entry of BUTLER_ROUTE_POLICY) {
      const res = await f.callHttps(entry.method, entry.fullPath, {
        cookie: null,
        ...(entry.method === 'POST' ? { body: {} } : {}),
      });
      expect(res.status).toBe(401);
    }

    // (d) web scope session -> 403 across all 17 registered Butler routes
    for (const entry of BUTLER_ROUTE_POLICY) {
      const res = await f.callHttps(entry.method, entry.fullPath, {
        cookie: 'session=web-valid',
        ...(entry.method === 'POST' ? { body: {} } : {}),
      });
      expect(res.status).toBe(403);
    }

    // (e) Paired mobile with Origin header -> 403
    for (const origin of ['https://evil.example', 'http://127.0.0.1:8787']) {
      const res = await f.callHttps('POST', '/api/butler/verify', {
        headers: { origin },
        body: { target: { agent: 'codex', id: 't-live' } },
      });
      expect(res.status).toBe(403);
      expect(res.json).toEqual({ error: 'paired_phone_required', code: 'paired_phone_required' });

      const memOrigin = await f.callHttps('GET', '/api/butler/memory', { headers: { origin } });
      expect(memOrigin.status).toBe(403);

      const radarOrigin = await f.callHttps('GET', '/api/butler/radar', { headers: { origin } });
      expect(radarOrigin.status).toBe(403);
    }

    // (f) Cleartext HTTP -> 403 (even with paired mobile cookie)
    const cleartextVerify = await f.callHttp('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live' } },
    });
    expect(cleartextVerify.status).toBe(403);
    expect(cleartextVerify.json).toEqual({ error: 'paired_phone_required', code: 'paired_phone_required' });

    const cleartextMem = await f.callHttp('GET', '/api/butler/memory');
    expect(cleartextMem.status).toBe(403);

    const cleartextRadar = await f.callHttp('GET', '/api/butler/radar');
    expect(cleartextRadar.status).toBe(403);

    // (f) HTTPS with !ownsPhoneSocket -> 403
    f.setPhoneSocketOwned(false);
    const unownedVerify = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live' } },
    });
    expect(unownedVerify.status).toBe(403);
    expect(unownedVerify.json).toEqual({ error: 'paired_phone_required', code: 'paired_phone_required' });
    f.setPhoneSocketOwned(true);

    // (g) Wrong HTTP methods and unregistered/traversal paths -> 403 on both phoneApp and requireAuth
    for (const [method, path] of [
      ['GET', '/api/butler/verify'],
      ['POST', '/api/butler/status'],
      ['POST', '/api/butler/memory'],
      ['GET', '/api/butler/memory/alias'],
      ['GET', '/api/butler/memory/fact'],
      ['GET', '/api/butler/memory/clear'],
      ['POST', '/api/butler/radar'],
      ['GET', '/api/butler/watch'],
      ['GET', '/api/butler/watch/remove'],
      ['GET', '/api/butler/watch/ack'],
      ['GET', '/api/butler/watch/mute'],
      ['POST', '/api/butler/tasks'],
      ['GET', '/api/butler/tasks/cancel'],
      ['GET', '/api/butler/ask'],
      ['POST', '/api/butler/send'],
      ['GET', '/api/butler/admin'],
      ['POST', '/api/butler/../auth/setup'],
    ] as const) {
      const httpsRes = await f.callHttps(method, path, method === 'POST' ? { body: {} } : {});
      expect(httpsRes.status).toBe(403);

      const httpRes = await f.callHttp(method, path, method === 'POST' ? { body: {} } : {});
      expect(httpRes.status).toBe(403);
    }

    expect(f.model).not.toHaveBeenCalled();
  });

  it('(h) returns fail-closed 200 { ok: false, reason } for not_found, scope_mismatch, and workspace_mismatch', async () => {
    const f = await createFullBoundaryFixture();

    const wsMismatch = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live', workspace: 'OtherRepo/gateway' } },
    });
    expect(wsMismatch.status).toBe(200);
    expect(wsMismatch.json).toMatchObject({ ok: false, reason: 'workspace_mismatch' });

    const scopeMismatch = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'claude', id: 'cl-live', scope: '["native",null,null,null]' } },
    });
    expect(scopeMismatch.status).toBe(200);
    expect(scopeMismatch.json).toMatchObject({ ok: false, reason: 'scope_mismatch' });

    const missingScope = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'claude', id: 'cl-live' } },
    });
    expect(missingScope.status).toBe(200);
    expect(missingScope.json).toMatchObject({ ok: false, reason: 'scope_mismatch' });

    expect((await f.callHttps('POST', '/api/butler/sync', { body: {} })).status).toBe(200);
    f.setCodexRows([]);
    const deleted = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live' } },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.json).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('(i) fails closed with 502/504 when provider throws/times out, recovers to 200 ok:true, and never resolves ok:true on disconnect', async () => {
    const now = Date.now();
    const liveRow = {
      id: 't-live',
      name: '恢复测试会话',
      projectName: 'DeskDuo',
      cwd: 'E:\\Synthetic\\DeskDuo\\gateway',
      status: { type: 'active' },
      updatedAt: now,
    };

    type ProviderMode = 'throw' | 'timeout-err' | 'hang' | 'ok' | 'manual';
    let mode: ProviderMode = 'throw';
    let releaseManual: (() => void) | null = null;
    let manualStarted: (() => void) | null = null;

    const sources: Sources = {
      codex: {
        list: async () => {
          if (mode === 'throw') throw new Error('synthetic codex bridge offline');
          if (mode === 'timeout-err') {
            throw Object.assign(new Error('synthetic codex upstream timeout'), { name: 'TimeoutError' });
          }
          if (mode === 'hang') {
            return await new Promise<unknown>(() => {});
          }
          if (mode === 'manual') {
            manualStarted?.();
            await new Promise<void>(resolve => { releaseManual = resolve; });
            return { data: [liveRow] };
          }
          return { data: [liveRow] };
        },
        history: async () => ({ items: [] }),
      },
      claude: {
        list: async () => ({ provider: 'claude', data: [] }),
        history: async () => ({ provider: 'claude', items: [] }),
      },
      antigravity: {
        list: async () => ({ provider: 'antigravity', data: [] }),
        history: async () => ({ provider: 'antigravity', items: [] }),
      },
    };

    const f = await createFullBoundaryFixture({ sources, readTimeoutMs: 120 });

    mode = 'throw';
    const thrownRes = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live' } },
    });
    expect(thrownRes.status).toBe(502);
    expect(thrownRes.json).toEqual({ error: 'unavailable', code: 'unavailable' });

    mode = 'timeout-err';
    const timeoutErrRes = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live' } },
    });
    expect(timeoutErrRes.status).toBe(504);
    expect(timeoutErrRes.json).toEqual({ error: 'timeout', code: 'timeout' });

    mode = 'hang';
    const hungRes = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live' } },
    });
    expect(hungRes.status).toBe(504);
    expect(hungRes.json).toEqual({ error: 'timeout', code: 'timeout' });

    mode = 'ok';
    const recoveredRes = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live', workspace: 'DeskDuo/gateway' } },
    });
    expect(recoveredRes.status).toBe(200);
    expect(recoveredRes.json).toMatchObject({
      ok: true,
      target: { agent: 'codex', id: 't-live', workspace: 'DeskDuo/gateway' },
    });

    mode = 'manual';
    const started = new Promise<void>(resolve => { manualStarted = resolve; });
    let receivedResponse = false;
    const abortedResult = new Promise<'aborted' | 'responded'>(resolve => {
      const payload = JSON.stringify({ target: { agent: 'codex', id: 't-live' } });
      const req = https.request({
        host: '127.0.0.1',
        port: f.httpsPort,
        method: 'POST',
        path: '/api/butler/verify',
        headers: {
          cookie: 'session=mobile-valid',
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload, 'utf8')),
        },
        ca: tlsIdentity.cert,
        rejectUnauthorized: true,
      }, res => {
        receivedResponse = true;
        res.resume();
        resolve('responded');
      });
      req.on('error', () => resolve('aborted'));
      req.on('close', () => {
        if (!receivedResponse) resolve('aborted');
      });
      req.write(payload);
      req.end();

      void started.then(() => {
        req.destroy();
      });
    });

    expect(await abortedResult).toBe('aborted');
    expect(receivedResponse).toBe(false);

    mode = 'ok';
    releaseManual?.();
    await new Promise(resolve => setTimeout(resolve, 30));

    const postAbortRes = await f.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-live' } },
    });
    expect(postAbortRes.status).toBe(200);
    expect(postAbortRes.json).toMatchObject({ ok: true, target: { agent: 'codex', id: 't-live' } });
  });

  it('Fix #2: automatically retries once on real WorkspaceSnapshots mid-read workspace mutation to catch workspace_mismatch, rejects persistent stale/cyclic/truncated directories with 200 directory_unverifiable (0 writes), and isolates explicit Codex verify from unrelated offline/slow providers', async () => {
    const now = Date.now();
    let rpcCallCount = 0;
    let workspaceMutated = false;

    const snapshots = new WorkspaceSnapshots(async (method) => {
      if (method !== 'thread/list') return {};
      rpcCallCount += 1;
      if (rpcCallCount === 1) {
        // Simulate mid-read workspace mutation while the first list RPC is in flight!
        await Promise.resolve();
        workspaceMutated = true;
        snapshots.event('thread/updated', { threadId: 't-mut' });
        return {
          data: [{
            id: 't-mut',
            name: '实时工作区核验',
            projectName: 'DeskDuo',
            cwd: 'E:\\Synthetic\\DeskDuo\\old-ws',
            status: { type: 'idle' },
            updatedAt: now,
          }],
          nextCursor: null,
        };
      }
      return {
        data: [{
          id: 't-mut',
          name: '实时工作区核验',
          projectName: 'DeskDuo',
          cwd: workspaceMutated ? 'E:\\Synthetic\\DeskDuo\\new-ws' : 'E:\\Synthetic\\DeskDuo\\old-ws',
          status: { type: 'idle' },
          updatedAt: now + 1000,
        }],
        nextCursor: null,
      };
    });

    let claudeListCalls = 0;
    let agListCalls = 0;
    const sourcesWithSnapshots: Sources = {
      codex: {
        list: (_limit, cursor) => snapshots.list(cursor ?? null, false, !cursor),
        history: async () => ({ items: [] }),
      },
      claude: {
        // Unrelated provider hangs/errors — MUST NEVER be called or delay explicit Codex /verify!
        list: async () => {
          claudeListCalls += 1;
          throw new Error('unrelated claude offline');
        },
        history: async () => ({ provider: 'claude', items: [] }),
      },
      antigravity: {
        list: async () => {
          agListCalls += 1;
          return await new Promise<unknown>(() => {}); // Deliberately hangs forever if called!
        },
        history: async () => ({ provider: 'antigravity', items: [] }),
      },
    };

    const f1 = await createFullBoundaryFixture({ sources: sourcesWithSnapshots, readTimeoutMs: 400 });

    // 1st WorkspaceSnapshots read returns snapshot.stale === true due to mid-read mutation -> verify retries ONCE cleanly -> catches workspace_mismatch immediately!
    const t0 = performance.now();
    const midReadRes = await f1.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-mut', workspace: 'DeskDuo/old-ws' } },
    });
    const elapsedMs = performance.now() - t0;
    expect(midReadRes.status).toBe(200);
    expect(midReadRes.json).toMatchObject({ ok: false, reason: 'workspace_mismatch' });
    expect(rpcCallCount).toBe(2);
    // Unrelated offline/hanging Claude & Antigravity providers were NEVER queried and did NOT delay Codex verify!
    expect(claudeListCalls).toBe(0);
    expect(agListCalls).toBe(0);
    expect(elapsedMs).toBeLessThan(350);

    // Next verify against the updated workspace succeeds cleanly.
    const okWsRes = await f1.callHttps('POST', '/api/butler/verify', {
      body: { target: { agent: 'codex', id: 't-mut', workspace: 'DeskDuo/new-ws' } },
    });
    expect(okWsRes.status).toBe(200);
    expect(okWsRes.json).toMatchObject({ ok: true, target: { id: 't-mut', workspace: 'DeskDuo/new-ws' } });

    // Persistent indexing / stale / cyclic_cursor / truncated directories fail closed with HTTP 200 directory_unverifiable & 0 writes!
    let mode: 'stale' | 'indexing' | 'cyclic' | 'truncated' = 'stale';
    let pageCounter = 0;
    const incompleteSources: Sources = {
      codex: {
        list: async (_limit, cursor) => {
          const row = { id: 't-inc', name: '不完整列表', projectName: 'DeskDuo', cwd: 'C:/DeskDuo/app', status: { type: 'idle' }, updatedAt: now };
          if (mode === 'stale') return { data: [row], snapshot: { stale: true }, nextCursor: null };
          if (mode === 'indexing') return { data: [row], indexing: true, nextCursor: null };
          if (mode === 'cyclic') return { data: cursor ? [] : [row], nextCursor: 'same-cursor' };
          pageCounter += 1;
          return { data: cursor ? [] : [row], nextCursor: `page-${pageCounter}` };
        },
        history: async () => ({ items: [] }),
      },
      claude: { list: async () => ({ provider: 'claude', data: [] }), history: async () => ({ provider: 'claude', items: [] }) },
      antigravity: { list: async () => ({ provider: 'antigravity', data: [] }), history: async () => ({ provider: 'antigravity', items: [] }) },
    };
    const f2 = await createFullBoundaryFixture({ sources: incompleteSources });

    for (const testMode of ['stale', 'indexing', 'cyclic', 'truncated'] as const) {
      mode = testMode;
      pageCounter = 0;
      const expectedIssue = testMode === 'cyclic' ? 'cyclic_cursor' : testMode;
      const vRes = await f2.callHttps('POST', '/api/butler/verify', { body: { target: { agent: 'codex', id: 't-inc' } } });
      expect(vRes.status).toBe(200);
      expect(vRes.json).toMatchObject({ ok: false, reason: 'directory_unverifiable', transient: true, issue: expectedIssue });

      const aRes = await f2.callHttps('POST', '/api/butler/memory/alias', {
        body: { action: 'set_primary', alias: `别名_${testMode}`, target: { agent: 'codex', id: 't-inc' } },
      });
      expect(aRes.status).toBe(200);
      expect(aRes.json).toMatchObject({ ok: false, reason: 'directory_unverifiable', transient: true, bindings: [] });

      const wRes = await f2.callHttps('POST', '/api/butler/watch', {
        body: { target: { agent: 'codex', id: 't-inc' }, triggers: ['completed'] },
      });
      expect(wRes.status).toBe(200);
      expect(wRes.json).toMatchObject({ ok: false, reason: 'directory_unverifiable', transient: true });
    }
    expect(((await f2.callHttps('GET', '/api/butler/memory')).json as any).bindings).toHaveLength(0);
    expect(((await f2.callHttps('GET', '/api/butler/tasks')).json as any).tasks).toHaveLength(0);
  });
});
