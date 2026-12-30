import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mobileApiAllowed, phoneApiBoundary } from './access-policy.js';
import { ActionLedger } from './action-ledger.js';
import {
  createDesktopWorkbenchToken,
  DESKTOP_WORKBENCH_TOKEN_FILENAME,
  DESKTOP_WORKBENCH_TOKEN_HEADER,
  desktopWorkbenchRouter,
  detectDshCapability,
  type CodexPendingRequest,
  type DesktopWorkbenchOptions,
  type DesktopWorkbenchRouter,
  type WorkbenchActionReceipt,
  type WorkbenchSnapshotResponse,
  type WorkbenchTaskDetailResponse,
} from './desktop-workbench.js';
import { ProviderRpcError } from '../shared/provider-rpc.js';
import { projectClaudeRecord } from './providers/claude/history.js';
import { QuestionTracker } from './question-tracker.js';
import type { AntigravityBlockerSnapshot, AntigravityStatusSnapshot } from './providers/antigravity/index.js';
import type { ClaudeStatusSnapshot } from './providers/claude/index.js';

const tempDirs: string[] = [];
const activeServers: Server[] = [];
const activeAborts: AbortController[] = [];

function makeTempDir(prefix = 'agentrelay-workbench-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const ac of activeAborts.splice(0)) ac.abort();
  await Promise.all(activeServers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  })));
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function rawHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const bodyBuf = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (bodyBuf !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.byteLength);
    }
    const req = http.request({
      host: '127.0.0.1',
      port: options.port,
      path: options.path,
      method: options.method ?? 'GET',
      headers,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}

interface TestHarness {
  port: number;
  token: string;
  router: DesktopWorkbenchRouter;
  lifetime: AbortController;
  questionTracker: QuestionTracker;
  state: {
    codexStatus: 'starting' | 'ready' | 'restarting' | 'offline';
    codexRequests: CodexPendingRequest[];
    antigravityStatus: AntigravityStatusSnapshot;
    claudeStatus: ClaudeStatusSnapshot;
  };
  spies: {
    codexList: ReturnType<typeof vi.fn>;
    codexHistory: ReturnType<typeof vi.fn>;
    codexRequest: ReturnType<typeof vi.fn>;
    codexOnAction: ReturnType<typeof vi.fn>;
    antigravityList: ReturnType<typeof vi.fn>;
    antigravityHistory: ReturnType<typeof vi.fn>;
    antigravityPeekBlockers: ReturnType<typeof vi.fn>;
    antigravityRpc: ReturnType<typeof vi.fn>;
    claudeList: ReturnType<typeof vi.fn>;
    claudeHistory: ReturnType<typeof vi.fn>;
    claudeRpc: ReturnType<typeof vi.fn>;
    readRecentLogs: ReturnType<typeof vi.fn>;
  };
  request: (route: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
    json: <T = unknown>() => T;
  }>;
  postJson: (route: string, payload: unknown, headers?: Record<string, string>) => Promise<{
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
    json: <T = unknown>() => T;
  }>;
}

async function createHarness(overrides: Partial<DesktopWorkbenchOptions> & {
  mountPhoneBoundary?: boolean;
  simulateRemoteAddress?: string;
  useRealActionLedger?: boolean;
} = {}): Promise<TestHarness> {
  const token = typeof overrides.desktopToken === 'string' ? overrides.desktopToken : 'a1'.repeat(32);
  const lifetime = new AbortController();
  activeAborts.push(lifetime);

  const questionTracker = new QuestionTracker();
  const state = {
    codexStatus: 'ready' as 'starting' | 'ready' | 'restarting' | 'offline',
    codexRequests: [] as CodexPendingRequest[],
    antigravityStatus: {
      status: 'ready',
      label: '已连接',
      scope: 'global',
      indexing: false,
      conversationCount: 0,
      runningCount: 0,
      capabilities: { list: true, history: true, send: true, steer: true, queue: true, stopNext: true, nativeSend: true },
    } as AntigravityStatusSnapshot,
    claudeStatus: {
      status: 'ready',
      label: '已就绪',
      runtimeLabel: 'Windows 本机',
      capabilities: { list: true, history: true, send: true, stop: true, steer: false, queue: false },
    } as ClaudeStatusSnapshot,
  };

  const spies = {
    codexList: vi.fn(async (_cursor: string | null, _fresh: boolean) => ({ data: [], nextCursor: null })),
    codexHistory: vi.fn(async (_id: string, _limit: number) => ({ items: [], nextCursor: null, activeTurnId: null, turns: [] })),
    codexRequest: vi.fn(async (method: string, _params: unknown): Promise<unknown> => {
      if (method === 'turn/start') return { turn: { id: 'turn-started-1', status: 'inProgress' } };
      return { ok: true };
    }),
    codexOnAction: vi.fn(),
    antigravityList: vi.fn(async (_limit: number, _cursor?: string) => ({ provider: 'antigravity', data: [], nextCursor: null })),
    antigravityHistory: vi.fn(async (id: string, _limit: number) => ({
      provider: 'antigravity',
      conversationId: id,
      status: 'idle',
      items: [],
      nextCursor: null,
    })),
    antigravityPeekBlockers: vi.fn(async (_id: string): Promise<AntigravityBlockerSnapshot> => ({ blockers: [] })),
    antigravityRpc: vi.fn(async (_method: string, params: unknown): Promise<unknown> => ({
      provider: 'antigravity',
      opId: (params as { opId?: string })?.opId ?? crypto.randomUUID(),
      status: 'accepted',
    })),
    claudeList: vi.fn(async (_limit: number, _cursor?: string) => ({ provider: 'claude', data: [], nextCursor: null })),
    claudeHistory: vi.fn(async (id: string, _limit: number) => ({
      provider: 'claude',
      conversationId: id,
      conversation: {
        id,
        title: 'Claude Task',
        project: { id: 'p1', name: 'Repo', cwd: 'E:\\Repo' },
        updatedAt: '2026-12-29T10:00:00.000Z',
        status: 'idle',
        runtime: { kind: 'native', label: 'Windows 本机', storageKey: 'win-1' },
      },
      items: [],
      requests: [],
      nextCursor: null,
    })),
    claudeRpc: vi.fn(async (method: string, params: unknown): Promise<unknown> => ({
      provider: 'claude',
      opId: (params as { opId?: string })?.opId ?? crypto.randomUUID(),
      kind: method.endsWith('/stop') ? 'stop' : 'send',
      conversationId: (params as { conversationId?: string })?.conversationId ?? null,
      status: method.endsWith('/stop') ? 'applied' : 'accepted',
      createdAt: '2026-12-29T10:00:00.000Z',
    })),
    readRecentLogs: vi.fn(async () => ({
      lines: ['[gateway] ready', 'Authorization: Bearer secret-token-123'],
      files: ['server.out.log'],
    })),
  };

  const ledger = overrides.actionLedger
    ?? (overrides.useRealActionLedger ? new ActionLedger(path.join(makeTempDir('agentrelay-ledger-'), 'ledger')) : undefined);

  const app = express();
  if (overrides.simulateRemoteAddress) {
    const fakeAddr = overrides.simulateRemoteAddress;
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: fakeAddr, configurable: true });
      next();
    });
  }
  if (overrides.mountPhoneBoundary) {
    app.use(phoneApiBoundary);
  }

  let port = 0;
  const router = desktopWorkbenchRouter({
    desktopToken: overrides.desktopToken ?? token,
    network: overrides.network,
    relay: overrides.relay,
    setDeviceAccess: overrides.setDeviceAccess,
    port: overrides.port ?? 4545,
    version: '0.7.8',
    startedAt: '2026-12-29T09:00:00.000Z',
    hostname: 'TEST-PC',
    lifetime: lifetime.signal,
    ownsPhoneSocket: overrides.ownsPhoneSocket ?? (req => req.get('x-test-phone-socket') === '1'),
    readSession: overrides.readSession ?? (req => {
      const cookie = req.headers.cookie ?? '';
      if (cookie.includes('session=web-valid')) return { sid: 'web-sid', scope: 'web' };
      if (cookie.includes('session=mobile-valid')) return { sid: 'mobile-sid', scope: 'mobile' };
      return null;
    }),
    isPasswordConfigured: overrides.isPasswordConfigured ?? (() => false),
    getConnections: overrides.getConnections ?? (() => ({
      total: 0, mobile: 0, web: 0, foreground: 0, providerRpc: false,
    })),
    getNetworkStatus: overrides.getNetworkStatus ?? (() => ({
      phoneLanReady: false, lanUrls: [], tailscaleUrls: [],
    })),
    getDevices: overrides.getDevices ?? (() => []),
    readRecentLogs: overrides.readRecentLogs ?? spies.readRecentLogs,
    optionalCapabilities: overrides.optionalCapabilities,
    ...(ledger ? { actionLedger: ledger } : {}),
    codex: overrides.codex ?? {
      getStatus: () => state.codexStatus,
      list: (cursor, fresh) => spies.codexList(cursor, fresh),
      history: (threadId, limit) => spies.codexHistory(threadId, limit),
      getPendingServerRequests: () => state.codexRequests,
      getPendingQuestionIds: threadId => questionTracker.pendingIds(threadId),
      request: (method, params) => spies.codexRequest(method, params),
      onAction: (method, params) => spies.codexOnAction(method, params),
    },
    antigravity: overrides.antigravity ?? {
      statusSnapshot: async () => state.antigravityStatus,
      list: (limit, cursor) => spies.antigravityList(limit, cursor),
      history: (id, limit) => spies.antigravityHistory(id, limit),
      peekBlockers: (id) => spies.antigravityPeekBlockers(id),
      rpc: (method, params) => spies.antigravityRpc(method, params),
    },
    claude: overrides.claude ?? {
      statusSnapshot: async () => state.claudeStatus,
      list: (limit, cursor) => spies.claudeList(limit, cursor),
      history: (id, limit) => spies.claudeHistory(id, limit),
      rpc: (method, params) => spies.claudeRpc(method, params),
    },
    providerTimeoutMs: overrides.providerTimeoutMs,
    detailTimeoutMs: overrides.detailTimeoutMs,
    maxPagesPerProvider: overrides.maxPagesPerProvider,
    maxDetailConcurrency: overrides.maxDetailConcurrency,
    sseCoalesceMs: overrides.sseCoalesceMs ?? 25,
    ssePingMs: overrides.ssePingMs ?? 10_000,
    maxSseClients: overrides.maxSseClients,
    now: overrides.now,
  });

  app.use('/api/desktop-workbench', router);

  const server = http.createServer(app);
  activeServers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = (server.address() as AddressInfo).port;

  const request: TestHarness['request'] = async (route, init = {}) => {
    const res = await rawHttpRequest({
      port,
      path: `/api/desktop-workbench${route}`,
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body,
    });
    return {
      ...res,
      json: <T = unknown>() => JSON.parse(res.body) as T,
    };
  };

  return {
    port,
    token,
    router,
    lifetime,
    questionTracker,
    state,
    spies,
    request,
    postJson: (route, payload, headers = {}) => request(route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [DESKTOP_WORKBENCH_TOKEN_HEADER]: token,
        ...headers,
      },
      body: JSON.stringify(payload),
    }),
  };
}

describe('per-boot desktop token lifecycle', () => {
  it('atomically writes 32-byte hex token file and removes it on shutdown without clobbering newer boots (including same-PID race and corrupt files)', () => {
    const dir = makeTempDir();
    // Exact same-PID sequential 2-handle race: first.cleanup() must NOT delete second's token file!
    const firstSamePid = createDesktopWorkbenchToken({ dataDir: dir, port: 4545, startedAt: '2026-12-29T10:00:00.000Z' });
    expect(firstSamePid.filePath).toBe(path.join(dir, DESKTOP_WORKBENCH_TOKEN_FILENAME));
    expect(firstSamePid.record.token).toMatch(/^[0-9a-f]{64}$/);
    expect(firstSamePid.record.pid).toBe(process.pid);
    expect(JSON.parse(fs.readFileSync(firstSamePid.filePath, 'utf8'))).toEqual(firstSamePid.record);
    expect(fs.readdirSync(dir)).toEqual([DESKTOP_WORKBENCH_TOKEN_FILENAME]);

    const secondSamePid = createDesktopWorkbenchToken({ dataDir: dir, port: 4545, startedAt: '2026-12-29T10:01:00.000Z' });
    expect(secondSamePid.record.pid).toBe(process.pid);
    expect(secondSamePid.record.token).not.toBe(firstSamePid.record.token);

    firstSamePid.cleanup();
    expect(fs.existsSync(secondSamePid.filePath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(secondSamePid.filePath, 'utf8')).token).toBe(secondSamePid.record.token);

    // Different-PID newer boot is also never clobbered by older handle cleanup
    const thirdOtherPid = createDesktopWorkbenchToken({ dataDir: dir, port: 4545, pid: process.pid + 9999, startedAt: '2026-12-29T10:05:00.000Z' });
    secondSamePid.cleanup();
    expect(fs.existsSync(thirdOtherPid.filePath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(thirdOtherPid.filePath, 'utf8')).token).toBe(thirdOtherPid.record.token);

    // Unparseable/corrupt token file is NEVER deleted by cleanup()
    const fourth = createDesktopWorkbenchToken({ dataDir: dir, port: 4545, startedAt: '2026-12-29T10:06:00.000Z' });
    fs.writeFileSync(fourth.filePath, '{corrupt json', 'utf8');
    fourth.cleanup();
    expect(fs.existsSync(fourth.filePath)).toBe(true);

    // Clean unlink only when BOTH token and pid match
    const fifth = createDesktopWorkbenchToken({ dataDir: dir, port: 4545, startedAt: '2026-12-29T10:07:00.000Z' });
    fifth.cleanup();
    expect(fs.existsSync(fifth.filePath)).toBe(false);
  });
});

describe('read-only DSH / WorkBuddy capability detection', () => {
  it('distinguishes dshDiscovered vs dshAvailable from filesystem presence without invoking models or network', () => {
    const localAppData = 'C:\\Users\\Test\\AppData\\Local';
    const homeDir = 'C:\\Users\\Test';
    const exe = path.win32.join(localAppData, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
    const asar = path.win32.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar');
    const plugin = path.win32.join(homeDir, '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-connect-workbuddy', 'lib', 'index.js');

    // Full installation (exe + app.asar + workbuddy plugin)
    const full = detectDshCapability({
      platform: 'win32',
      localAppData,
      homeDir,
      exists: p => [exe, asar, plugin].includes(p),
    });
    expect(full.dshDiscovered).toBe(true);
    expect(full.dshAvailable).toBe(true);

    // App installed, plugin missing -> discovered=true, available=false
    const appOnly = detectDshCapability({
      platform: 'win32',
      localAppData,
      homeDir,
      exists: p => [exe, asar].includes(p),
    });
    expect(appOnly.dshDiscovered).toBe(true);
    expect(appOnly.dshAvailable).toBe(false);

    // Plugin present, app missing -> discovered=true, available=false
    const pluginOnly = detectDshCapability({
      platform: 'win32',
      localAppData,
      homeDir,
      exists: p => p === plugin,
    });
    expect(pluginOnly.dshDiscovered).toBe(true);
    expect(pluginOnly.dshAvailable).toBe(false);

    // Neither present -> discovered=false, available=false
    const none = detectDshCapability({
      platform: 'win32',
      localAppData,
      homeDir,
      exists: () => false,
    });
    expect(none.dshDiscovered).toBe(false);
    expect(none.dshAvailable).toBe(false);

    // Non-Windows -> discovered=false, available=false
    const linux = detectDshCapability({
      platform: 'linux',
      localAppData,
      homeDir,
      exists: () => true,
    });
    expect(linux.dshDiscovered).toBe(false);
    expect(linux.dshAvailable).toBe(false);
  });
});

describe('D08 strict security boundary', () => {
  it('denies unauthenticated (401), mobile cookies (403), phoneApiBoundary (403), bad Host/Origin/Sec-Fetch-Site/remote (403), and non-GET writes (405)', async () => {
    const h = await createHarness();

    // Unauthenticated -> 401
    expect((await h.request('/snapshot')).status).toBe(401);
    expect((await h.request('/snapshot', { headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: '00'.repeat(32) } })).status).toBe(401);

    // Mobile cookie -> 403 (even on loopback!)
    expect((await h.request('/snapshot', { headers: { Cookie: 'session=mobile-valid' } })).status).toBe(403);
    // Mobile cookie alongside valid desktop token -> still 403
    expect((await h.request('/snapshot', {
      headers: { Cookie: 'session=mobile-valid', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).status).toBe(403);

    // Phone socket -> 403
    expect((await h.request('/snapshot', {
      headers: { 'x-test-phone-socket': '1', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).status).toBe(403);

    // Forwarded / proxy header -> 403
    expect((await h.request('/snapshot', {
      headers: { 'X-Forwarded-For': '203.0.113.10', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).status).toBe(403);

    // Bad Host header (DNS rebinding / wrong port) -> 403
    expect((await h.request('/snapshot', {
      headers: { Host: 'evil.example:4545', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).status).toBe(403);
    expect((await h.request('/snapshot', {
      headers: { Host: '127.0.0.1:9999', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).status).toBe(403);

    // Cross-origin Origin header -> 403
    expect((await h.request('/snapshot', {
      headers: { Origin: 'https://evil.example', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).status).toBe(403);
    expect((await h.request('/snapshot', {
      headers: { Origin: 'null', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).status).toBe(403);

    // Cross-site Sec-Fetch-Site -> 403
    expect((await h.request('/snapshot', {
      headers: { 'Sec-Fetch-Site': 'cross-site', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).status).toBe(403);
    expect((await h.request('/snapshot', {
      headers: { 'Sec-Fetch-Site': 'same-site', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).status).toBe(403);

    // Non-GET write attempt -> 405 Read-only
    const postRes = await h.request('/snapshot', {
      method: 'POST',
      headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.allow).toBe('GET');

    // Remote non-loopback client socket -> 403
    const remote = await createHarness({ simulateRemoteAddress: '192.168.1.50' });
    expect((await remote.postJson('/pairing/offer', {})).status).toBe(403);
    expect((await remote.request('/snapshot', {
      headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: remote.token },
    })).status).toBe(403);

    // phoneApiBoundary (LAN/Tailnet listener) blocks all /api/desktop-workbench/* routes with 403
    const phone = await createHarness({ mountPhoneBoundary: true });
    for (const route of ['/snapshot', '/task?agent=codex&id=t1', '/events', '/logs']) {
      expect(mobileApiAllowed(`/api/desktop-workbench${route.split('?')[0]}`, 'GET')).toBe(false);
      expect((await phone.request(route, {
        headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: phone.token },
      })).status).toBe(403);
    }
  });

  it('allows valid desktop token WITHOUT phone paired or web password, allows web cookie, leaks zero secrets, and keeps malicious <script> title verbatim', async () => {
    const h = await createHarness();
    const xssTitle = '<script>window.__xss=1</script><img src=x onerror=alert(1)>';
    h.spies.codexList.mockResolvedValue({
      data: [{
        id: 'codex-xss',
        name: xssTitle,
        preview: 'Visible preview Bearer secret-abc-123',
        cwd: 'E:\\Projects\\Demo',
        updatedAt: 1735466400,
        status: { type: 'idle' },
      }],
      nextCursor: null,
    });

    // Works with desktop token even when phoneLanReady=false, devices=[], passwordConfigured=false!
    const tokenRes = await h.request('/snapshot', {
      headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.headers['cache-control']).toBe('no-store');
    expect(tokenRes.headers['x-content-type-options']).toBe('nosniff');

    const snapshot = tokenRes.json<WorkbenchSnapshotResponse>();
    expect(snapshot.ok).toBe(true);
    expect(snapshot.gateway.phoneLanReady).toBe(false);
    expect(snapshot.gateway.passwordConfigured).toBe(false);
    expect(snapshot.devices).toEqual([]);
    expect(snapshot.tasks).toHaveLength(1);
    // Malicious script title returned verbatim as plain data without mutation or crash
    expect(snapshot.tasks[0]!.title).toBe(xssTitle);
    // Secret token scrubbed from summary, and desktop token / pairing codes never leaked
    expect(snapshot.tasks[0]!.summary).not.toContain('secret-abc-123');
    expect(tokenRes.body).not.toContain(h.token);
    expect(tokenRes.body).not.toContain('pairingText');

    // Also works with authenticated web-scope cookie + same-origin Origin & Sec-Fetch-Site
    const webRes = await h.request('/snapshot', {
      headers: {
        Cookie: 'session=web-valid',
        Host: `localhost:${h.port}`,
        Origin: `http://localhost:${h.port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    expect(webRes.status).toBe(200);
    expect(webRes.json<WorkbenchSnapshotResponse>().ok).toBe(true);
  });
});

describe('D02 multi-provider states, anti-fake-completion, and strict identity isolation', () => {
  it('distinguishes all 3 providers, background/fg+bg dedup, stale bg, approvals/questions, failed/interrupted/idle, and cross-agent/cross-scope identity', async () => {
    const h = await createHarness();

    // Seed Codex live approval + async questions via real QuestionTracker
    h.state.codexRequests = [
      {
        requestId: 'desktop:req-1',
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'codex-both', turnId: 'turn-a' },
      },
    ];
    h.questionTracker.event('item/completed', {
      threadId: 'codex-both',
      item: {
        type: 'agentMessage',
        id: 'msg-q1',
        text: 'Pick environment?',
        questions: [{ title: 'Which env?', options: ['dev', 'prod'] }],
      },
    });
    h.questionTracker.event('item/completed', {
      threadId: 'codex-q-only',
      item: {
        type: 'agentMessage',
        id: 'msg-q2',
        text: 'Confirm branch?',
        questions: [{ title: 'Branch?', options: ['main', 'next'] }],
      },
    });

    h.spies.codexList.mockResolvedValue({
      data: [
        {
          id: 'codex-both',
          name: 'Shared Title',
          preview: 'Running deploy check',
          cwd: 'E:\\Proj\\Alpha',
          updatedAt: 1735466500,
          status: { type: 'active' },
        },
        {
          id: 'codex-q-only',
          name: 'Needs Answer',
          preview: 'Waiting for branch choice',
          cwd: 'E:\\Proj\\Alpha',
          updatedAt: 1735466490,
          status: { type: 'idle' },
        },
        {
          id: 'codex-done',
          name: 'Explicitly Completed',
          preview: 'Finished refactoring',
          cwd: 'E:\\Proj\\Beta',
          updatedAt: 1735466480,
          status: { type: 'idle' },
          turns: [{ id: 'turn-done', status: 'completed' }],
        },
        {
          id: 'codex-idle',
          name: 'Just Idle Never Completed',
          preview: 'Old idle thread',
          cwd: 'E:\\Proj\\Beta',
          updatedAt: 1735466470,
          status: { type: 'idle' },
        },
        {
          id: 'codex-failed',
          name: 'Build Failed',
          preview: 'tsc exited 2',
          cwd: 'E:\\Proj\\Beta',
          updatedAt: 1735466460,
          status: { type: 'systemError' },
        },
        {
          id: 'codex-interrupted',
          name: 'Cancelled Run',
          preview: 'Stopped by user',
          cwd: 'E:\\Proj\\Beta',
          updatedAt: 1735466450,
          status: { type: 'idle' },
          turns: [{ id: 'turn-int', status: 'interrupted' }],
        },
      ],
      nextCursor: null,
    });

    h.spies.antigravityList.mockResolvedValue({
      provider: 'antigravity',
      data: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Shared Title',
          project: { id: 'ag-p1', name: 'AG App', workspace: 'E:\\AG\\App' },
          status: 'idle',
          backgroundRunning: true,
          backgroundState: 'active',
          backgroundUpdatedAt: '2026-12-29T10:15:00.000Z',
          updatedAt: '2026-12-29T10:15:00.000Z',
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          title: 'FG And BG Simultaneous',
          project: { id: 'ag-p1', name: 'AG App' },
          status: 'running',
          backgroundRunning: true,
          backgroundState: 'active',
          updatedAt: '2026-12-29T10:14:00.000Z',
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          title: 'Stale Background Session',
          project: { id: 'ag-p1', name: 'AG App' },
          status: 'idle',
          backgroundRunning: false,
          backgroundState: 'stale',
          updatedAt: '2026-12-29T09:00:00.000Z',
        },
        {
          id: '44444444-4444-4444-8444-444444444444',
          title: 'Prose says simulation 85% running in background',
          project: { id: 'ag-p1', name: 'AG App' },
          status: 'idle',
          backgroundRunning: false,
          summary: 'External simulation is 85% running still',
          updatedAt: '2026-12-29T08:30:00.000Z',
        },
        {
          id: '55555555-5555-4555-8555-555555555555',
          title: 'AG Explicitly Completed',
          project: { id: 'ag-p1', name: 'AG App' },
          status: 'idle',
          backgroundRunning: false,
          completion: { revision: 'rev-1', endedAt: '2026-12-29T10:10:00.000Z', outcome: 'completed' },
          updatedAt: '2026-12-29T10:10:00.000Z',
        },
        {
          id: '66666666-6666-4666-8666-666666666666',
          title: 'AG Cancelled',
          project: { id: 'ag-p1', name: 'AG App' },
          status: 'idle',
          backgroundRunning: false,
          completion: { revision: 'rev-2', endedAt: '2026-12-29T10:09:00.000Z', outcome: 'cancelled' },
          updatedAt: '2026-12-29T10:09:00.000Z',
        },
      ],
      nextCursor: null,
    });

    // Claude with SAME conversation ID in TWO different runtime scopes + same title as Codex/Antigravity
    h.spies.claudeList.mockResolvedValue({
      provider: 'claude',
      data: [
        {
          id: 'same-claude-id',
          title: 'Shared Title',
          project: { id: 'c1', name: 'WinProj', cwd: 'E:\\WinProj' },
          status: 'running',
          cliTurn: 'cli-turn-win',
          updatedAt: '2026-12-29T10:16:00.000Z',
          runtime: { kind: 'native', label: 'Windows 本机', storageKey: 'win-store' },
        },
        {
          id: 'same-claude-id',
          title: 'Shared Title',
          project: { id: 'c2', name: 'WslProj', cwd: '/home/dev/WslProj' },
          status: 'idle',
          lastTurnStatus: 'completed',
          updatedAt: '2026-12-29T10:12:00.000Z',
          runtime: { kind: 'wsl', distribution: 'Ubuntu', user: 'dev', label: 'WSL · Ubuntu · dev', storageKey: 'wsl-store' },
        },
        {
          id: 'claude-idle-only',
          title: 'Claude Idle Only',
          project: { id: 'c1', name: 'WinProj', cwd: 'E:\\WinProj' },
          status: 'idle',
          updatedAt: '2026-12-29T08:00:00.000Z',
          runtime: { kind: 'native', label: 'Windows 本机', storageKey: 'win-store' },
        },
      ],
      nextCursor: null,
    });

    const res = await h.request('/snapshot', { headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token } });
    expect(res.status).toBe(200);
    const snap = res.json<WorkbenchSnapshotResponse>();

    // Snapshot MUST NOT scrape any thread history bodies
    expect(h.spies.codexHistory).not.toHaveBeenCalled();
    expect(h.spies.antigravityHistory).not.toHaveBeenCalled();
    expect(h.spies.claudeHistory).not.toHaveBeenCalled();

    const byKey = new Map(snap.tasks.map(t => [t.identityKey, t]));
    expect(snap.tasks).toHaveLength(15);

    // Cross-agent same title & cross-scope Claude same ID kept strictly separate
    expect(byKey.has('codex||codex-both')).toBe(true);
    expect(byKey.has('antigravity||11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(byKey.has('claude|native:win-store|same-claude-id')).toBe(true);
    expect(byKey.has('claude|wsl:Ubuntu:dev:wsl-store|same-claude-id')).toBe(true);
    expect(byKey.get('claude|native:win-store|same-claude-id')!.state).toBe('running');
    expect(byKey.get('claude|wsl:Ubuntu:dev:wsl-store|same-claude-id')!.state).toBe('completed');
    expect(byKey.get('claude|wsl:Ubuntu:dev:wsl-store|same-claude-id')!.hasExplicitCompletion).toBe(true);
    expect(byKey.get('claude|native:win-store|claude-idle-only')!.state).toBe('unknown');
    expect(byKey.get('claude|native:win-store|claude-idle-only')!.hasExplicitCompletion).toBe(false);

    // Codex states
    const codexBoth = byKey.get('codex||codex-both')!;
    expect(codexBoth.state).toBe('waiting_approval');
    expect(codexBoth.group).toBe('needs_me');
    expect(codexBoth.pendingApprovals).toBe(1);
    expect(codexBoth.pendingQuestions).toBe(1);

    expect(byKey.get('codex||codex-q-only')).toMatchObject({ state: 'waiting_question', group: 'needs_me', pendingQuestions: 1 });
    expect(byKey.get('codex||codex-done')).toMatchObject({ state: 'completed', group: 'completed', hasExplicitCompletion: true });
    expect(byKey.get('codex||codex-idle')).toMatchObject({ state: 'unknown', stateLabel: '空闲', group: 'idle', hasExplicitCompletion: false });
    expect(byKey.get('codex||codex-failed')).toMatchObject({ state: 'failed', group: 'idle', hasExplicitCompletion: false });
    expect(byKey.get('codex||codex-interrupted')).toMatchObject({ state: 'interrupted', group: 'idle', hasExplicitCompletion: false });

    // Antigravity states
    expect(byKey.get('antigravity||11111111-1111-4111-8111-111111111111')).toMatchObject({
      state: 'background_running',
      group: 'running',
      backgroundRunning: true,
      backgroundState: 'active',
    });
    expect(byKey.get('antigravity||22222222-2222-4222-8222-222222222222')).toMatchObject({
      state: 'running',
      group: 'running',
    });
    expect(byKey.get('antigravity||33333333-3333-4333-8333-333333333333')).toMatchObject({
      state: 'stale_unverified',
      group: 'idle',
      waitReason: '后台状态已过期，待核实',
      backgroundState: 'stale',
      hasExplicitCompletion: false,
    });
    // Prose mentioning 85% running MUST NOT be guessed as running or completed
    expect(byKey.get('antigravity||44444444-4444-4444-8444-444444444444')).toMatchObject({
      state: 'unknown',
      group: 'idle',
      hasExplicitCompletion: false,
    });
    expect(byKey.get('antigravity||55555555-5555-4555-8555-555555555555')).toMatchObject({
      state: 'completed',
      group: 'completed',
      hasExplicitCompletion: true,
    });
    expect(byKey.get('antigravity||66666666-6666-4666-8666-666666666666')).toMatchObject({
      state: 'interrupted',
      group: 'idle',
      hasExplicitCompletion: false,
    });

    // Antigravity FG+BG simultaneous session is counted ONCE as runningCount=1, separate from background-only backgroundCount=1
    const agSummary = snap.providers.find(p => p.agent === 'antigravity')!;
    expect(agSummary.runningCount).toBe(1);
    expect(agSummary.backgroundCount).toBe(1);
    expect(agSummary.completedCount).toBe(1);

    // Global counts match exact ground truth
    expect(snap.counts).toEqual({
      needsMe: 2,   // codex-both (approval) + codex-q-only (question)
      running: 3,   // ag bg_running + ag fg+bg running (counted ONCE!) + claude win running
      completed: 3, // codex-done + ag-completed + claude-wsl-completed (NEVER idle/failed/interrupted!)
      total: 15,
    });

    // Ordinary user message clears old async question on codex-both WITHOUT clearing pending approval,
    // and clears waiting_question on codex-q-only!
    h.questionTracker.event('item/completed', {
      threadId: 'codex-both',
      item: { type: 'userMessage', id: 'user-msg-2', content: [{ type: 'text', text: '继续执行当前任务' }] },
    });
    h.questionTracker.event('item/completed', {
      threadId: 'codex-q-only',
      item: { type: 'userMessage', id: 'user-msg-3', content: [{ type: 'text', text: '用 main 分支继续' }] },
    });

    const afterMsgSnap = (await h.request('/snapshot', {
      headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).json<WorkbenchSnapshotResponse>();
    const afterByKey = new Map(afterMsgSnap.tasks.map(t => [t.identityKey, t]));
    // Approval remains intact while async question is cleared!
    expect(afterByKey.get('codex||codex-both')!.state).toBe('waiting_approval');
    expect(afterByKey.get('codex||codex-both')!.pendingApprovals).toBe(1);
    expect(afterByKey.get('codex||codex-both')!.pendingQuestions).toBeUndefined();
    // Question-only thread is no longer waiting_question
    expect(afterByKey.get('codex||codex-q-only')!.state).toBe('unknown');
    expect(afterByKey.get('codex||codex-q-only')!.pendingQuestions).toBeUndefined();
    expect(afterMsgSnap.counts.needsMe).toBe(1);
  });
});

describe('D03 live SSE events, listener cleanup, and late old-turn guard', () => {
  it('streams ready + coalesced changed event and releases SSE listener cleanly on disconnect and lifetime abort', async () => {
    const h = await createHarness({ sseCoalesceMs: 30 });
    expect(h.router.getActiveSseClientCount()).toBe(0);

    const events: Array<{ event: string; data: unknown }> = [];
    const req = http.request({
      host: '127.0.0.1',
      port: h.port,
      path: '/api/desktop-workbench/events',
      method: 'GET',
      headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    });

    const responsePromise = new Promise<http.IncomingMessage>((resolve, reject) => {
      req.on('response', resolve);
      req.on('error', reject);
    });
    req.end();

    const res = await responsePromise;
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');

    let buffer = '';
    const waitForEvents = (targetCount: number) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${targetCount} SSE events (got ${events.length})`)), 2000);
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const evLine = frame.split('\n').find(l => l.startsWith('event: '));
          const dataLine = frame.split('\n').find(l => l.startsWith('data: '));
          if (evLine && dataLine) {
            events.push({ event: evLine.slice(7).trim(), data: JSON.parse(dataLine.slice(6)) });
          }
        }
        if (events.length >= targetCount) {
          clearTimeout(timer);
          res.off('data', onData);
          resolve();
        }
      };
      res.on('data', onData);
    });

    await waitForEvents(1);
    expect(events[0]!.event).toBe('ready');
    expect(h.router.getActiveSseClientCount()).toBe(1);
    expect(h.router.hasActiveSubscribers()).toBe(true);

    // Burst 4 rapid broadcasts for the same thread -> coalesced into ONE changed event
    const nextEventPromise = waitForEvents(2);
    h.router.handleBroadcast({ type: 'event', method: 'turn/started', params: { threadId: 't-sse', turn: { id: 'turn-1' } } });
    h.router.handleBroadcast({ type: 'event', method: 'item/started', params: { threadId: 't-sse', turnId: 'turn-1', item: { type: 'commandExecution' } } });
    h.router.handleBroadcast({ type: 'event', method: 'item/completed', params: { threadId: 't-sse', turnId: 'turn-1', item: { type: 'agentMessage', text: 'Done' } } });
    h.router.handleBroadcast({ type: 'event', method: 'turn/completed', params: { threadId: 't-sse', turn: { id: 'turn-1', status: 'completed' } } });
    await nextEventPromise;

    // Wait briefly to confirm no duplicate burst frames arrived
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(events).toHaveLength(2);
    expect(events[1]!.event).toBe('changed');
    expect(events[1]!.data).toMatchObject({
      reason: 'turn/completed',
      agent: 'codex',
      threadId: 't-sse',
    });

    // Disconnect client -> listener cleaned up cleanly (zero leaks)
    req.destroy();
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(h.router.getActiveSseClientCount()).toBe(0);
    expect(h.router.hasActiveSubscribers()).toBe(false);

    // Second client cleaned up on lifetime abort
    const req2 = http.request({
      host: '127.0.0.1',
      port: h.port,
      path: '/api/desktop-workbench/events',
      method: 'GET',
      headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    });
    const res2Promise = new Promise<http.IncomingMessage>((resolve, reject) => {
      req2.on('response', resolve);
      req2.on('error', reject);
    });
    req2.end();
    const res2 = await res2Promise;
    await once(res2, 'data');
    expect(h.router.getActiveSseClientCount()).toBe(1);
    h.lifetime.abort();
    expect(h.router.getActiveSseClientCount()).toBe(0);
    req2.destroy();
  });

  it('prevents late old-turn turn/completed events from overwriting or closing a newer active runId', async () => {
    const h = await createHarness();
    h.spies.codexList.mockResolvedValue({
      data: [{
        id: 't-race',
        name: 'Multi-turn Task',
        preview: 'Working on turn 2',
        cwd: 'E:\\Proj\\Race',
        updatedAt: 1735466600,
        status: { type: 'idle' }, // Stale list cache before turn-2 shows up
        turns: [{ id: 'turn-1', status: 'completed' }],
      }],
      nextCursor: null,
    });

    // Turn 1 starts, then Turn 2 starts, then LATE turn/completed for Turn 1 arrives!
    h.router.handleBroadcast({ type: 'event', method: 'turn/started', params: { threadId: 't-race', turn: { id: 'turn-1', status: 'inProgress' } } });
    h.router.handleBroadcast({ type: 'event', method: 'turn/started', params: { threadId: 't-race', turn: { id: 'turn-2', status: 'inProgress' } } });
    h.router.handleBroadcast({ type: 'event', method: 'turn/completed', params: { threadId: 't-race', turn: { id: 'turn-1', status: 'completed' } } });

    const midSnap = (await h.request('/snapshot', {
      headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).json<WorkbenchSnapshotResponse>();
    const task = midSnap.tasks.find(t => t.id === 't-race')!;
    expect(task.state).toBe('running');
    expect(task.runId).toBe('turn-2');
    expect(task.hasExplicitCompletion).toBe(false);

    // Turn 2 fails, then another even-later turn-1 completed arrives -> MUST NOT overwrite failed!
    h.router.handleBroadcast({ type: 'event', method: 'turn/completed', params: { threadId: 't-race', turn: { id: 'turn-2', status: 'failed' } } });
    h.router.handleBroadcast({ type: 'event', method: 'turn/completed', params: { threadId: 't-race', turn: { id: 'turn-1', status: 'completed' } } });
    h.spies.codexList.mockResolvedValue({
      data: [{
        id: 't-race',
        name: 'Multi-turn Task',
        preview: 'Working on turn 2',
        cwd: 'E:\\Proj\\Race',
        updatedAt: 1735466610,
        status: { type: 'idle' },
      }],
      nextCursor: null,
    });

    const failedSnap = (await h.request('/snapshot', {
      headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    })).json<WorkbenchSnapshotResponse>();
    const failedTask = failedSnap.tasks.find(t => t.id === 't-race')!;
    expect(failedTask.state).toBe('failed');
    expect(failedTask.runId).toBe('turn-2');
    expect(failedTask.hasExplicitCompletion).toBe(false);
  });
});

describe('D04 fault isolation, multi-page cursor dedup/cycle detection, and recovery', () => {
  it('isolates provider timeout/throw, preserves lastSuccessAt, and restores true status upon recovery', async () => {
    let clockMs = Date.parse('2026-12-29T10:00:00.000Z');
    const h = await createHarness({ providerTimeoutMs: 80, now: () => clockMs });

    h.spies.codexList.mockResolvedValue({
      data: [{ id: 'c1', name: 'Codex Alive', preview: 'ok', cwd: 'E:\\C', updatedAt: 1735466400, status: { type: 'active' } }],
      nextCursor: null,
    });
    h.spies.antigravityList.mockResolvedValue({
      provider: 'antigravity',
      data: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'AG Alive', project: { id: 'p', name: 'AG' }, status: 'running', updatedAt: '2026-12-29T10:00:00.000Z' }],
      nextCursor: null,
    });
    h.spies.claudeList.mockResolvedValue({
      provider: 'claude',
      data: [{ id: 'cl1', title: 'Claude Alive', project: { id: 'p', name: 'CL', cwd: 'E:\\CL' }, status: 'running', updatedAt: '2026-12-29T10:00:00.000Z' }],
      nextCursor: null,
    });

    // Initial healthy snapshot establishes lastSuccessAt for all 3
    const healthy = (await h.request('/snapshot', { headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token } })).json<WorkbenchSnapshotResponse>();
    expect(healthy.partial).toBe(false);
    expect(healthy.tasks).toHaveLength(3);
    const agInitialSuccess = healthy.providers.find(p => p.agent === 'antigravity')!.lastSuccessAt;
    expect(agInitialSuccess).toBe('2026-12-29T10:00:00.000Z');

    // Now Antigravity hangs (exceeds 80ms timeout) and Claude throws, while Codex stays healthy
    clockMs = Date.parse('2026-12-29T10:02:00.000Z');
    h.spies.antigravityList.mockImplementation(() => new Promise(() => { /* intentionally hangs */ }));
    h.spies.claudeList.mockRejectedValue(new Error('WSL bridge disconnected'));

    const degraded = (await h.request('/snapshot', { headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token } })).json<WorkbenchSnapshotResponse>();
    expect(degraded.ok).toBe(true);
    expect(degraded.partial).toBe(true);
    expect(degraded.warnings.length).toBeGreaterThanOrEqual(2);
    // Codex unaffected!
    expect(degraded.providers.find(p => p.agent === 'codex')).toMatchObject({ status: 'ready', partial: false, totalLoaded: 1 });
    expect(degraded.tasks.map(t => t.id)).toEqual(['c1']);
    // Antigravity isolated timeout preserves prior lastSuccessAt
    expect(degraded.providers.find(p => p.agent === 'antigravity')).toMatchObject({
      status: 'error',
      partial: true,
      lastSuccessAt: agInitialSuccess,
    });
    expect(degraded.providers.find(p => p.agent === 'claude')).toMatchObject({
      status: 'error',
      partial: true,
      lastSuccessAt: '2026-12-29T10:00:00.000Z',
    });

    // Recovery restores clean status and updates lastSuccessAt
    clockMs = Date.parse('2026-12-29T10:05:00.000Z');
    h.spies.antigravityList.mockResolvedValue({
      provider: 'antigravity',
      data: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'AG Recovered', project: { id: 'p', name: 'AG' }, status: 'running', updatedAt: '2026-12-29T10:05:00.000Z' }],
      nextCursor: null,
    });
    h.spies.claudeList.mockResolvedValue({
      provider: 'claude',
      data: [{ id: 'cl1', title: 'Claude Recovered', project: { id: 'p', name: 'CL', cwd: 'E:\\CL' }, status: 'running', updatedAt: '2026-12-29T10:05:00.000Z' }],
      nextCursor: null,
    });

    const recovered = (await h.request('/snapshot', { headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token } })).json<WorkbenchSnapshotResponse>();
    expect(recovered.partial).toBe(false);
    expect(recovered.warnings).toEqual([]);
    expect(recovered.tasks).toHaveLength(3);
    expect(recovered.providers.find(p => p.agent === 'antigravity')!.lastSuccessAt).toBe('2026-12-29T10:05:00.000Z');
    expect(recovered.providers.find(p => p.agent === 'claude')!.lastSuccessAt).toBe('2026-12-29T10:05:00.000Z');
  });

  it('paginates across multiple cursors, deduplicates repeated items, and halts with partial=true on cyclic cursors', async () => {
    const h = await createHarness();
    h.spies.codexList.mockImplementation(async (cursor: string | null) => {
      if (cursor === null) {
        return {
          data: [
            { id: 't1', name: 'Task 1', preview: 'p1', cwd: 'E:\\P', updatedAt: 1735466500, status: { type: 'active' } },
            { id: 't2', name: 'Task 2', preview: 'p2', cwd: 'E:\\P', updatedAt: 1735466490, status: { type: 'idle' } },
          ],
          nextCursor: 'cursor-2',
        };
      }
      if (cursor === 'cursor-2') {
        return {
          data: [
            { id: 't2', name: 'Task 2 Duplicate', preview: 'p2', cwd: 'E:\\P', updatedAt: 1735466490, status: { type: 'idle' } },
            { id: 't3', name: 'Task 3', preview: 'p3', cwd: 'E:\\P', updatedAt: 1735466480, status: { type: 'idle' } },
          ],
          nextCursor: 'cursor-3',
        };
      }
      // Cyclic cursor jumps back to cursor-2!
      return {
        data: [
          { id: 't4', name: 'Task 4', preview: 'p4', cwd: 'E:\\P', updatedAt: 1735466470, status: { type: 'idle' } },
        ],
        nextCursor: 'cursor-2',
      };
    });

    const snap = (await h.request('/snapshot', { headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token } })).json<WorkbenchSnapshotResponse>();
    expect(h.spies.codexList).toHaveBeenCalledTimes(3);
    expect(snap.tasks.map(t => t.id).sort()).toEqual(['t1', 't2', 't3', 't4']);
    expect(snap.partial).toBe(true);
    const codexSummary = snap.providers.find(p => p.agent === 'codex')!;
    expect(codexSummary.partial).toBe(true);
    expect(codexSummary.partialReason).toContain('游标');
  });
});

describe('on-demand detail endpoint & redacted logs', () => {
  it('strips private reasoning, raw tool output, and secrets while enforcing in-flight dedup, bounded concurrency, and Claude scope safety', async () => {
    const h = await createHarness({ maxDetailConcurrency: 2 });

    h.spies.codexHistory.mockResolvedValue({
      activeTurnId: null,
      turns: [{ id: 'turn-10', status: 'completed' }],
      items: [
        {
          turnId: 'turn-10',
          startedAtMs: 1735466400000,
          item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'Please check the build' }] },
        },
        {
          turnId: 'turn-10',
          item: { type: 'reasoning', id: 'r1', summary: ['PRIVATE THOUGHT'], content: ['SECRET CHAIN OF THOUGHT'] },
        },
        {
          turnId: 'turn-10',
          item: { type: 'commandExecution', id: 'cmd1', command: 'cat .env', aggregatedOutput: 'RAW_STDOUT_SECRET_999', status: 'completed', exitCode: 0 },
        },
        {
          turnId: 'turn-10',
          item: { type: 'mcpToolCall', id: 'mcp1', server: 'db', tool: 'query', arguments: { sql: 'select' }, result: 'RAW_TOOL_RESULT' },
        },
        {
          turnId: 'turn-10',
          completedAtMs: 1735466410000,
          item: {
            type: 'agentMessage',
            id: 'a1',
            phase: 'final_answer',
            text: '<thinking>HIDDEN THINKING</thinking>Build passed cleanly! Used token=super-secret-value-123',
          },
        },
      ],
      nextCursor: null,
    });

    const detailRes = await h.request('/task?agent=codex&id=thread-clean', {
      headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
    });
    expect(detailRes.status).toBe(200);
    const detail = detailRes.json<WorkbenchTaskDetailResponse>();
    expect(detail.ok).toBe(true);
    expect(detail.state).toBe('completed');
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[0]).toMatchObject({ role: 'user', text: 'Please check the build' });
    expect(detail.messages[1]!.role).toBe('assistant');
    expect(detail.messages[1]!.text).toContain('Build passed cleanly!');
    expect(detailRes.body).not.toContain('PRIVATE THOUGHT');
    expect(detailRes.body).not.toContain('SECRET CHAIN OF THOUGHT');
    expect(detailRes.body).not.toContain('HIDDEN THINKING');
    expect(detailRes.body).not.toContain('RAW_STDOUT_SECRET_999');
    expect(detailRes.body).not.toContain('RAW_TOOL_RESULT');
    expect(detailRes.body).not.toContain('super-secret-value-123');

    // In-flight dedup (2 simultaneous identical requests -> 1 underlying call) + bounded concurrency (<=2 concurrent)
    let activeCalls = 0;
    let peakCalls = 0;
    h.spies.codexHistory.mockReset();
    h.spies.codexHistory.mockImplementation(async (id: string) => {
      activeCalls += 1;
      peakCalls = Math.max(peakCalls, activeCalls);
      await new Promise(resolve => setTimeout(resolve, 40));
      activeCalls -= 1;
      return { items: [{ item: { type: 'agentMessage', id: `m-${id}`, text: `Reply ${id}` } }], turns: [], activeTurnId: null, nextCursor: null };
    });

    const authHeaders = { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token };
    const [dupA, dupB, d1, d2, d3, d4] = await Promise.all([
      h.request('/task?agent=codex&id=same-thread', { headers: authHeaders }),
      h.request('/task?agent=codex&id=same-thread', { headers: authHeaders }),
      h.request('/task?agent=codex&id=diff-1', { headers: authHeaders }),
      h.request('/task?agent=codex&id=diff-2', { headers: authHeaders }),
      h.request('/task?agent=codex&id=diff-3', { headers: authHeaders }),
      h.request('/task?agent=codex&id=diff-4', { headers: authHeaders }),
    ]);
    for (const r of [dupA, dupB, d1, d2, d3, d4]) expect(r.status).toBe(200);
    // 1 deduped call for same-thread + 4 distinct calls = 5 total (NOT 6!), peak <= 2
    expect(h.spies.codexHistory).toHaveBeenCalledTimes(5);
    expect(peakCalls).toBeLessThanOrEqual(2);

    // Claude tool output stripped & cross-scope mismatch rejected with 409
    h.spies.claudeHistory.mockResolvedValue({
      provider: 'claude',
      conversationId: 'cl-1',
      conversation: {
        id: 'cl-1',
        title: 'Claude WSL Session',
        project: { id: 'p1', name: 'LinuxRepo', cwd: '/home/dev/repo' },
        updatedAt: '2026-12-29T10:00:00.000Z',
        status: 'idle',
        runtime: { kind: 'wsl', distribution: 'Ubuntu', user: 'dev', label: 'WSL · Ubuntu · dev', storageKey: 'wsl-k' },
      },
      items: [
        { id: 'u1', kind: 'user', text: 'Run tests', createdAt: '2026-12-29T09:59:00.000Z' },
        { id: 't1', kind: 'tool', text: 'Bash', detailText: 'RAW_CLAUDE_TOOL_STDOUT_SECRET', createdAt: '2026-12-29T09:59:30.000Z' },
        { id: 'a1', kind: 'assistant', text: 'All 12 tests passed.', createdAt: '2026-12-29T10:00:00.000Z' },
      ],
      requests: [],
      nextCursor: null,
    });

    // Wrong scope requested -> 409 Conflict
    const mismatch = await h.request('/task?agent=claude&id=cl-1&scope=native:win-k', { headers: authHeaders });
    expect(mismatch.status).toBe(409);

    // Matching scope succeeds and excludes raw tool detailText
    const claudeOk = await h.request('/task?agent=claude&id=cl-1&scope=wsl:Ubuntu:dev:wsl-k', { headers: authHeaders });
    expect(claudeOk.status).toBe(200);
    expect(claudeOk.body).not.toContain('RAW_CLAUDE_TOOL_STDOUT_SECRET');
    expect(claudeOk.json<WorkbenchTaskDetailResponse>().messages).toHaveLength(2);

    // Redacted logs endpoint
    const logsRes = await h.request('/logs', { headers: authHeaders });
    expect(logsRes.status).toBe(200);
    const logs = logsRes.json<{ ok: boolean; lines: string[]; files: string[] }>();
    expect(logs.ok).toBe(true);
    expect(logs.files).toEqual(['server.out.log']);
    expect(logs.lines.join('\n')).not.toContain('secret-token-123');
    expect(logs.lines.join('\n')).toContain('[redacted]');
  });
});

describe('Native network management', () => {
  const prefs = { revision: 3, lanEnabled: true, tailscaleEnabled: true, discoveryEnabled: false, preferred: 'auto' as const };
  const probe = vi.fn(async () => ({ lanReady: true, tailscaleReady: false, discoveryActive: false, checkedAt: Date.now() }));
  const change = vi.fn(() => ({ ok: true as const, network: prefs, requiresConfirmation: false, affectedDevices: 0 }));
  const network = { read: () => prefs, probe, change };
  it('requires the actual native token, loopback, no browser and no mobile entry', async () => {
    const h = await createHarness({ network });
    const remote = await createHarness({ network, simulateRemoteAddress: '192.0.2.5' });
    const phone = await createHarness({ network, mountPhoneBoundary: true });
    for (const action of ['read','probe','validate','apply','device']) {
      const route = '/network/' + action;
      expect((await h.postJson(route, {}, { [DESKTOP_WORKBENCH_TOKEN_HEADER]: 'wrong' })).status).toBe(401);
      for (const blocked of [{ origin: 'http://127.0.0.1:' + h.port }, { cookie: 'session=web-valid' },
        { 'x-test-phone-socket': '1' }, { 'x-forwarded-for': '127.0.0.1' }, { forwarded: 'host=localhost' }]) {
        expect((await h.postJson(route, {}, blocked)).status).toBe(403);
      }
      expect((await remote.postJson(route, {})).status).toBe(403);
      expect((await phone.postJson(route, {})).status).toBe(403);
    }
    expect(change).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });
  it('reads device and provider status only, with no tasks, secrets or app-key reflection', async () => {
    const device = { id: '3'.repeat(64), name: 'phone', connected: true, platform: 'Android', transport: 'Tailscale' as const,
      createdAt: 2, lastSeenAt: 3, expiresAt: 4, path: 'relay' as const, relayRegion: 'xyz', access: 'readonly' as const };
    const setDeviceAccess = vi.fn((id: string) => id === device.id);
    const h = await createHarness({ network, setDeviceAccess, getDevices: () => [
      { ...device, sid: 'private-peer', appKey: 'private-app', remoteIp: 'private-address' },
    ] });
    const result = await h.postJson('/network/read', {});
    expect(result.status).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.json()).toMatchObject({ ok:true, devices: [device], network: prefs, gateway: { port: 4545 } });
    expect(result.body).not.toMatch(/private-|tasks|diagnostics|pairingText|accessToken/);
    expect(probe).not.toHaveBeenCalled();
    const details = await h.postJson('/network/probe', {});
    expect(details.json()).toMatchObject({ diagnostics: { lanReady: true, tailscaleReady: false, discoveryActive: false } });
    expect(probe).toHaveBeenCalledOnce();
    expect(h.spies.codexList).not.toHaveBeenCalled();
    expect(h.spies.claudeList).not.toHaveBeenCalled();
    expect(h.spies.antigravityList).not.toHaveBeenCalled();
    expect(h.spies.antigravityPeekBlockers).not.toHaveBeenCalled();
    expect(h.spies.readRecentLogs).not.toHaveBeenCalled();
    expect((await h.postJson('/network/device', { id: device.id, access: 'paused' })).json()).toEqual({ ok:true, access:'paused' });
    expect((await h.postJson('/network/device', { id:'a'.repeat(64), access:'full' })).status).toBe(404);
    expect((await h.postJson('/network/device', { id:device.id, access:'admin' })).status).toBe(422);
    expect((await h.postJson('/network/probe', { address: 'not-accepted' })).status).toBe(422);
    expect((await h.postJson('/network/read?debug=1', {})).status).toBe(422);
    for (const action of ['validate','apply']) {
      expect((await h.postJson('/network/' + action, prefs)).status).toBe(200);
      expect(change).toHaveBeenLastCalledWith(prefs, action === 'apply');
    }
  });

  it('enforces native trust boundary on /network/relay/* routes and returns sanitized relayNodes', async () => {
    const relayNodes = [{
      id: 'node-1',
      name: 'HK Node',
      host: 'relay.example.com',
      port: 443,
      fingerprint: 'a'.repeat(64),
      gatewayId: 'b'.repeat(32),
      hasSecret: true,
      enabled: true,
      connected: true,
      statusLabel: '已连接',
      lastVerifiedAt: 1700000000000,
      lastVerifyRttMs: 42,
    }];
    const relay = {
      list: vi.fn(() => relayNodes),
      save: vi.fn(() => ({ ok: true as const, relayNodes })),
      toggle: vi.fn(() => ({ ok: true as const, relayNodes })),
      verify: vi.fn(async () => ({
        ok: true as const,
        relayNodes,
        result: {
          elapsedMs: 42,
          outerTlsVerified: true,
          innerTlsVerified: true,
          revocationVerified: true,
          checkedAt: 1700000000000,
        },
      })),
      remove: vi.fn(() => ({ ok: true as const, relayNodes: [] })),
    };
    const h = await createHarness({
      network,
      relay,
      getNetworkStatus: () => ({
        phoneLanReady: true,
        lanUrls: [],
        tailscaleUrls: [],
        relayReady: true,
        relayConnectedCount: 1,
      }),
    });
    const phone = await createHarness({ network, relay, mountPhoneBoundary: true });
    for (const action of ['relay/save', 'relay/toggle', 'relay/verify', 'relay/remove']) {
      expect((await h.postJson('/network/' + action, {}, { [DESKTOP_WORKBENCH_TOKEN_HEADER]: 'wrong' })).status).toBe(401);
      expect((await phone.postJson('/network/' + action, {})).status).toBe(403);
    }

    const readRes = await h.postJson('/network/read', {});
    expect(readRes.status).toBe(200);
    expect(readRes.json()).toMatchObject({
      ok: true,
      gateway: { relayReady: true, relayConnectedCount: 1 },
      relayNodes,
    });

    const saveRes = await h.postJson('/network/relay/save', {
      name: 'HK Node',
      host: 'relay.example.com',
      port: 443,
      fingerprint: 'a'.repeat(64),
      gatewayId: 'b'.repeat(32),
      gatewaySecret: 'A'.repeat(43),
    });
    expect(saveRes.status).toBe(200);
    expect(saveRes.json()).toMatchObject({ ok: true, relayNodes, network: prefs });
    expect((await h.postJson('/network/relay/save', { host: 'relay.example.com', unknownField: 1 })).status).toBe(422);

    const toggleRes = await h.postJson('/network/relay/toggle', { id: 'node-1', enabled: false });
    expect(toggleRes.status).toBe(200);
    expect(relay.toggle).toHaveBeenCalledWith('node-1', false);

    const verifyRes = await h.postJson('/network/relay/verify', { id: 'node-1' });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.json()).toMatchObject({
      ok: true,
      relayNodes,
      result: { elapsedMs: 42, outerTlsVerified: true, innerTlsVerified: true, revocationVerified: true },
    });

    const removeRes = await h.postJson('/network/relay/remove', { id: 'node-1' });
    expect(removeRes.status).toBe(200);
    expect(removeRes.json()).toEqual({ ok: true, relayNodes: [] });
  });
});

describe('Desktop gateway device status and picture submission', () => {
  const png = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
  const payload = (agent = 'codex', id: string = crypto.randomUUID()) => ({
    agent, id, opId: crypto.randomUUID(), text: '请检查截图', images: [png],
  });
  const headers = (h: TestHarness) => ({ [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token });

  it('reports per-device state without reflecting private session fields', async () => {
    const one = { id: 'record-id', name: 'Android', createdAt: 12, lastSeenAt: 23, expiresAt: 45, platform: 'Android' };
    const h = await createHarness({ getDevices: () => [
      { ...one, connected: true, transport: 'Tailscale', deviceKey: '8'.repeat(64), sid: 'not-a-public-sid', appKey: 'not-a-public-key' },
      { ...one, id: 'other', connected: false, transport: '局域网' },
    ] });
    const snap = (await h.request('/snapshot', { headers: headers(h) })).json<WorkbenchSnapshotResponse>();
    expect(snap.devices).toEqual([
      { ...one, connected: true, transport: 'Tailscale', deviceKey: '8'.repeat(64) },
      { ...one, id: 'other', connected: false },
    ]);
  });

  it('keeps long user-visible Markdown and a safe image-only placeholder; no URLs, raw bytes or internal tools', async () => {
    const h = await createHarness(), long = '### 标题\n' + '| 1 | 2 |\n'.repeat(1100) + '\n**结束**';
    h.spies.codexHistory.mockResolvedValue({ items: [
      { item: { type: 'userMessage', id: 'pic', content: [{type:'image',url:'data:image/png;base64,' + png.data}] } },
      { item: { type: 'userMessage', id: 'mixed', content: [{type:'localImage',path:'C:/local-image-private.png'}, {type:'image',url:'https://example.invalid/photo.png'}, {type:'text',text:'正文'}] } },
      { item: { type: 'agentMessage', id: 'long', text: '<think>invisible</think>' + long } },
      { item: { type: 'commandExecution', id: 'cmd', aggregatedOutput: 'secret-output-value' } },
    ] });
    const r = await h.request('/task?agent=codex&id=demo', {headers:headers(h)});
    expect(r.status).toBe(200);
    expect(r.json<WorkbenchTaskDetailResponse>().messages).toMatchObject([
      { role: 'user', text:'[图片]', imageCount:1 }, { role:'user', text:'正文', imageCount:2 }, { role:'assistant', text:long },
    ]);
    expect(r.body).not.toMatch(/local-image-private|example\.invalid|invisible|secret-output-value|base64|iVBORw/);
    h.spies.antigravityHistory.mockResolvedValue({conversationId:'demo',status:'idle',items:[
      {kind:'user',text:'',images:['file:///hidden.webp']},
      {kind:'user',text:'标题',images:['file:///hidden.webp']},
    ]});
    const ag = await h.request('/task?agent=antigravity&id=demo', {headers:headers(h)});
    expect(ag.json<WorkbenchTaskDetailResponse>().messages).toMatchObject([
      {role:'user',text:'[图片]',imageCount:1},{role:'user',text:'标题',imageCount:1},
    ]);
    expect(ag.body).not.toContain('hidden.webp');
    const picture = { type: 'image', source: { type: 'base64', media_type: png.mimeType, data: png.data } };
    const items = [
      ...projectClaudeRecord({ type: 'user', uuid: 'only', message: { content: [picture] } }),
      ...projectClaudeRecord({ type: 'user', uuid: 'mixed', message: { content: [picture, {type:'text',text:'说明'}, picture] } }),
      ...projectClaudeRecord({ type: 'user', uuid: 'hidden', isMeta: true, message: { content: [picture] } }),
    ];
    h.spies.claudeHistory.mockResolvedValue({ provider:'claude',conversationId:'demo',
      conversation:{id:'demo',status:'idle',runtime:{kind:'native',key:'native'}},items,requests:[] });
    const claude = await h.request('/task?agent=claude&id=demo', {headers:headers(h)});
    expect(claude.json<WorkbenchTaskDetailResponse>().messages).toMatchObject([
      {role:'user',text:'[图片]',imageCount:1},{role:'user',text:'说明',imageCount:2},
    ]);
    expect(claude.body).not.toMatch(/base64|iVBORw|hidden:images/);
  });

  it.each(['idle', 'steer', 'queue'] as const)('forwards bounded Codex %s inline images exactly once', async mode => {
    const h = await createHarness({useRealActionLedger:true}), turn=crypto.randomUUID();
    h.spies.codexHistory.mockResolvedValue({items:[],activeTurnId: mode==='idle'?null:turn,
      turns:[{id:turn,status:mode==='idle'?'completed':'inProgress'}]});
    const msg = {...payload(),mode,...(mode==='steer'?{expectedTurnId:turn}:{}),text:mode==='idle'?'':'配图'};
    const rpc = mode==='idle'?'turn/start':mode==='steer'?'turn/steer':'thread/queue/add';
    const r = await h.postJson('/send',msg);
    expect(r.status, r.body).toBe(200);
    expect(r.body).not.toContain(png.data);
    expect(h.spies.codexRequest).toHaveBeenLastCalledWith(rpc, expect.objectContaining({threadId:msg.id,input:[
      ...(msg.text?[{type:'text',text:'配图',text_elements:[]}]:[]),
      {type:'image',url:'data:image/png;base64,'+png.data},
    ]}));
    const repeated=await h.postJson('/send',msg);
    expect(repeated.status).toBe(200);
    const conflict=await h.postJson('/send',{...msg,images:[png,png]});
    expect(conflict.status).toBe(409);
    expect(h.spies.codexRequest.mock.calls.filter(c=>c[0]===rpc)).toHaveLength(1);
  });

  it('rejects malformed or excessive images, unauthenticated writes and any image on stop',async()=>{
    const h=await createHarness();
    const big=(size: number)=>{
      const bytes=Buffer.alloc(size);Buffer.from(png.data,'base64').copy(bytes);
      return {...png,data:bytes.toString('base64')};
    };
    const invalidDimensions=Buffer.from(png.data,'base64');
    invalidDimensions.writeUInt32BE(999999,16);
    const bad=[
      [], Array(9).fill(png), [{...png,mimeType:'image/webp'}], [{...png,path:'D:/other.png'}],
      [{...png,data:'data:image/png;base64,'+png.data}], [{...png,data:invalidDimensions.toString('base64')}],
      [big(640*1024+1)], [big(350*1024),big(350*1024)],
    ];
    for (const images of bad) {
      const r=await h.postJson('/send',{...payload(),images});
      expect(r.status,r.body).toBe(422);
      expect(r.body).not.toContain(png.data);
    }
    expect((await h.postJson('/send',{...payload(),images:[big(850*1024)]})).status).toBe(413);
    expect((await h.postJson('/stop',{agent:'codex',id:'demo',opId:crypto.randomUUID(),images:[png]})).status).toBe(422);
    expect((await h.postJson('/send',payload(),{'x-test-phone-socket':'1'})).status).toBe(403);
    expect((await h.postJson('/send',payload(),{'cookie':'session=mobile-valid'})).status).toBe(403);
    expect((await h.request('/send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload())})).status).toBe(401);
    expect(h.spies.codexRequest).not.toHaveBeenCalled();
    expect(h.spies.codexHistory).not.toHaveBeenCalled();
  });

  it.each(['idle','native','queue','steer'] as const)('honors Antigravity image capabilities in %s',async mode=>{
    const h=await createHarness(), msg=payload('antigravity'), rev=crypto.randomUUID();
    h.spies.antigravityHistory.mockResolvedValue({provider:'antigravity',conversationId:msg.id,
      revision:mode==='native'?null:rev, nativeRevision:mode==='native'?rev:null,
      status:mode==='idle'||mode==='native'?'idle':'running',canQueue:mode==='queue',canSteer:mode==='steer',items:[]});
    const send=()=>h.postJson('/send',{...msg,opId:crypto.randomUUID(),mode,expectedRevision:rev});
    expect((await send()).status).toBe(409);
    expect(h.spies.antigravityRpc).not.toHaveBeenCalled();
    h.state.antigravityStatus.capabilities.images=true;
    const r=await send();
    if (mode==='steer') {
      expect(r.status).toBe(409);
      expect(h.spies.antigravityRpc).not.toHaveBeenCalled();
    } else {
      expect(r.status,r.body).toBe(200);
      expect(h.spies.antigravityRpc).toHaveBeenCalledWith('provider/antigravity/send',
        expect.objectContaining({mode,revision:rev,text:msg.text,images:msg.images}));
    }
  });

  it('only sends Claude pictures to validated desktop bindings including busy turn appends',async()=>{
    const h=await createHarness(),msg=payload('claude'),binding='a'.repeat(64),turn=crypto.randomUUID();
    const send=(extra:Record<string,unknown>)=>h.postJson('/send',{...msg,opId:crypto.randomUUID(),...extra});
    expect((await send({})).status).toBe(422);
    expect((await send({desktopBinding:binding})).status).toBe(409);
    expect((await send({desktopBinding:binding,text:''})).status).toBe(422);
    expect(h.spies.claudeRpc).not.toHaveBeenCalled();
    for(const busy of [false,true]){
      h.spies.claudeHistory.mockResolvedValue({provider:'claude',conversationId:msg.id,
        conversation:{id:msg.id,status:'idle',runtime:{kind:'native',key:'native',storageKey:'local'},
        desktop:{binding,controls:'ready',status:busy?'running':'idle',...(busy?{appendTo:turn}:{}),requests:[]}},items:[],requests:[]});
      const r=await send({scope:'native',desktopBinding:binding,...(busy?{desktopTurn:turn,mode:'queue'}:{mode:'idle'})});
      expect(r.status,r.body).toBe(200);
      expect(h.spies.claudeRpc).toHaveBeenLastCalledWith('provider/claude/send',expect.objectContaining({
        conversationId:msg.id,desktopBinding:binding,text:msg.text,images:msg.images,...(busy?{appendTo:turn}:{}),
      }));
    }
  });
});

describe('Round 3 Part 1: trustworthy sanitized progress, trace timeline, and composer capabilities', () => {
  it('emits determinate progress ONLY when explicit plan/todo steps exist, indeterminate with real elapsed time otherwise, and leaks ZERO secrets/commands/thinking', async () => {
    const nowMs = Date.parse('2026-12-29T10:01:00.000Z');
    const h = await createHarness({ now: () => nowMs });
    const authHeaders = { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token };

    // 1. Codex running WITH real explicit plan checklist -> mode === 'determinate'
    h.spies.codexHistory.mockResolvedValueOnce({
      activeTurnId: 'turn-plan-1',
      turns: [{
        id: 'turn-plan-1',
        status: 'inProgress',
        startedAt: Math.floor(Date.parse('2026-12-29T10:00:15.000Z') / 1000),
        completedAt: null,
        durationMs: null,
      }],
      items: [
        {
          turnId: 'turn-plan-1',
          startedAtMs: Date.parse('2026-12-29T10:00:15.000Z'),
          item: { type: 'userMessage', id: 'u-plan', content: [{ type: 'text', text: 'Implement feature' }] },
        },
        {
          turnId: 'turn-plan-1',
          item: {
            type: 'reasoning',
            id: 'r-secret',
            summary: ['SECRET_REASONING_SUMMARY'],
            content: ['SECRET_CHAIN_OF_THOUGHT'],
          },
        },
        {
          turnId: 'turn-plan-1',
          startedAtMs: Date.parse('2026-12-29T10:00:20.000Z'),
          completedAtMs: Date.parse('2026-12-29T10:00:22.000Z'),
          item: {
            type: 'plan',
            id: 'plan-1',
            text: '<think>HIDDEN_THINK_BLOCK</think>- [x] 检查网关路由\n- [x] 添加安全边界\n- [ ] 运行单元测试',
          },
        },
        {
          turnId: 'turn-plan-1',
          startedAtMs: Date.parse('2026-12-29T10:00:25.000Z'),
          completedAtMs: Date.parse('2026-12-29T10:00:28.000Z'),
          item: {
            type: 'commandExecution',
            id: 'cmd-secret',
            command: 'rm -rf /secret --token=topsecret999',
            cwd: 'E:\\Private\\SecretRepo',
            aggregatedOutput: 'RAW_SHELL_STDOUT_LEAK',
            status: 'completed',
            durationMs: 3000,
          },
        },
        {
          turnId: 'turn-plan-1',
          startedAtMs: Date.parse('2026-12-29T10:00:30.000Z'),
          completedAtMs: Date.parse('2026-12-29T10:00:31.500Z'),
          item: {
            type: 'fileChange',
            id: 'fc-secret',
            status: 'completed',
            changes: [
              { path: 'src/a.ts', diff: '+const API_KEY="SECRET_DIFF_LINE"' },
              { path: 'src/b.ts', diff: '-password=LEAKED_PASS' },
            ],
          },
        },
        {
          turnId: 'turn-plan-1',
          startedAtMs: Date.parse('2026-12-29T10:00:35.000Z'),
          item: {
            type: 'mcpToolCall',
            id: 'mcp-secret',
            server: 'internal',
            tool: 'search_docs',
            status: 'inProgress',
            arguments: { query: 'PRIVATE_TOOL_ARGS_777' },
            result: { secret: 'PRIVATE_TOOL_RESULT_888' },
          },
        },
        {
          turnId: 'turn-plan-1',
          item: {
            type: 'agentMessage',
            id: 'sys-leak',
            text: '<system-reminder>SYSTEM_PROMPT_LEAK_XYZ</system-reminder>',
          },
        },
      ],
      nextCursor: null,
    });

    const planRes = await h.request('/task?agent=codex&id=thread-plan', { headers: authHeaders });
    expect(planRes.status).toBe(200);
    const planDetail = planRes.json<WorkbenchTaskDetailResponse>();
    expect(planDetail.progress).toMatchObject({
      active: true,
      mode: 'determinate',
      startedAt: '2026-12-29T10:00:15.000Z',
      elapsedMs: 45_000,
      completedSteps: 2,
      totalSteps: 3,
    });
    expect(planDetail.composer).toMatchObject({
      canSend: true,
      sendMode: 'steer',
      canStop: true,
      stopMode: 'interrupt',
      expectedTurnId: 'turn-plan-1',
    });
    expect(planDetail.trace.some(s => s.kind === 'plan' && s.title === '检查网关路由' && s.status === 'completed')).toBe(true);
    expect(planDetail.trace.some(s => s.kind === 'tool' && s.category === 'command' && s.title === '运行命令' && s.durationMs === 3000)).toBe(true);
    expect(planDetail.trace.some(s => s.kind === 'tool' && s.category === 'edit' && s.title === '修改文件（2 个）')).toBe(true);
    expect(planDetail.trace.some(s => s.kind === 'tool' && s.category === 'search' && s.title === '检索信息' && s.status === 'running')).toBe(true);

    // STRICT ZERO-LEAK ASSERTION: none of the raw commands, diffs, tool args/outputs, reasoning, or system prompts appear anywhere!
    for (const forbidden of [
      'rm -rf /secret',
      'topsecret999',
      'RAW_SHELL_STDOUT_LEAK',
      'SECRET_DIFF_LINE',
      'LEAKED_PASS',
      'PRIVATE_TOOL_ARGS_777',
      'PRIVATE_TOOL_RESULT_888',
      'SECRET_REASONING_SUMMARY',
      'SECRET_CHAIN_OF_THOUGHT',
      'HIDDEN_THINK_BLOCK',
      'SYSTEM_PROMPT_LEAK_XYZ',
    ]) {
      expect(planRes.body).not.toContain(forbidden);
    }

    // 2. Codex running WITHOUT plan -> mode === 'indeterminate', NO fake completedSteps/totalSteps!
    h.spies.codexHistory.mockResolvedValueOnce({
      activeTurnId: 'turn-no-plan',
      turns: [{
        id: 'turn-no-plan',
        status: 'inProgress',
        startedAt: Math.floor(Date.parse('2026-12-29T10:00:30.000Z') / 1000),
        completedAt: null,
        durationMs: null,
      }],
      items: [
        {
          turnId: 'turn-no-plan',
          startedAtMs: Date.parse('2026-12-29T10:00:32.000Z'),
          item: { type: 'commandExecution', id: 'cmd-2', command: 'echo secret', status: 'inProgress' },
        },
      ],
      nextCursor: null,
    });

    const noPlanRes = await h.request('/task?agent=codex&id=thread-no-plan', { headers: authHeaders });
    const noPlan = noPlanRes.json<WorkbenchTaskDetailResponse>();
    expect(noPlan.progress.active).toBe(true);
    expect(noPlan.progress.mode).toBe('indeterminate');
    expect(noPlan.progress.elapsedMs).toBe(30_000);
    expect(noPlan.progress.completedSteps).toBeUndefined();
    expect(noPlan.progress.totalSteps).toBeUndefined();
    expect(noPlanRes.body).not.toContain('echo secret');

    // 3. Completed historical thread MUST have progress.active === false & mode === 'done' (NEVER running!)
    h.spies.codexHistory.mockResolvedValueOnce({
      activeTurnId: null,
      turns: [{
        id: 'turn-done-hist',
        status: 'completed',
        startedAt: Math.floor(Date.parse('2026-12-29T09:50:00.000Z') / 1000),
        completedAt: Math.floor(Date.parse('2026-12-29T09:50:12.000Z') / 1000),
        durationMs: 12_000,
      }],
      items: [
        {
          turnId: 'turn-done-hist',
          completedAtMs: Date.parse('2026-12-29T09:50:12.000Z'),
          item: { type: 'agentMessage', id: 'a-done', phase: 'final_answer', text: 'All done.' },
        },
      ],
      nextCursor: null,
    });

    const doneDetail = (await h.request('/task?agent=codex&id=thread-done-hist', { headers: authHeaders })).json<WorkbenchTaskDetailResponse>();
    expect(doneDetail.progress).toMatchObject({
      active: false,
      mode: 'done',
      startedAt: '2026-12-29T09:50:00.000Z',
      endedAt: '2026-12-29T09:50:12.000Z',
      elapsedMs: 12_000,
    });
    expect(doneDetail.composer).toMatchObject({ canSend: true, sendMode: 'idle', canStop: false });

    // 4. Claude trace redacts raw tool command & detailText while pairing tool_use + tool_result durations!
    h.spies.claudeHistory.mockResolvedValueOnce({
      provider: 'claude',
      conversationId: 'cl-trace',
      conversation: {
        id: 'cl-trace',
        title: 'Claude Trace Test',
        project: { id: 'p1', name: 'Repo', cwd: 'E:\\Repo' },
        updatedAt: '2026-12-29T10:00:50.000Z',
        startedAt: '2026-12-29T10:00:20.000Z',
        status: 'running',
        cliTurn: 'cli-turn-42',
        runtime: { kind: 'native', label: 'Windows 本机', storageKey: 'win-1', key: 'rk-win-1' },
      },
      items: [
        { id: 'u1', kind: 'user', text: 'Inspect files', createdAt: '2026-12-29T10:00:20.000Z' },
        {
          id: 'tool:tu-1',
          kind: 'tool',
          label: 'Bash: rm -rf /secret',
          text: 'Bash: rm -rf /secret',
          detailText: 'CLAUDE_RAW_CMD_ARGS_SECRET',
          createdAt: '2026-12-29T10:00:21.000Z',
        },
        {
          id: 'tool-result:tu-1',
          kind: 'tool',
          label: '工具结果',
          text: '工具结果',
          detailText: 'CLAUDE_RAW_STDOUT_SECRET',
          status: 'completed',
          createdAt: '2026-12-29T10:00:23.500Z',
        },
      ],
      requests: [],
      nextCursor: null,
    });

    const clRes = await h.request('/task?agent=claude&id=cl-trace', { headers: authHeaders });
    expect(clRes.status).toBe(200);
    const clDetail = clRes.json<WorkbenchTaskDetailResponse>();
    expect(clDetail.progress).toMatchObject({
      active: true,
      mode: 'indeterminate',
      startedAt: '2026-12-29T10:00:20.000Z',
      elapsedMs: 40_000,
    });
    expect(clDetail.progress.completedSteps).toBeUndefined();
    expect(clDetail.trace.some(s => s.category === 'command' && s.title === '运行命令' && s.durationMs === 2500)).toBe(true);
    expect(clDetail.composer).toMatchObject({
      canSend: false,
      canStop: true,
      stopMode: 'stop',
      cliTurn: 'cli-turn-42',
      runtimeKey: 'rk-win-1',
    });
    expect(clRes.body).not.toContain('rm -rf /secret');
    expect(clRes.body).not.toContain('CLAUDE_RAW_CMD_ARGS_SECRET');
    expect(clRes.body).not.toContain('CLAUDE_RAW_STDOUT_SECRET');
  });

  it('handles Antigravity background/stale/failed/interrupted/offline degradation and per-provider composer capability matrix honestly', async () => {
    const nowMs = Date.parse('2026-12-29T10:05:00.000Z');
    const h = await createHarness({ now: () => nowMs });
    const authHeaders = { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token };

    h.state.codexRequests = [{
      requestId: 'req-app-1',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'c-approval', turnId: 'turn-app-1' },
    }];
    h.spies.codexList.mockResolvedValue({
      data: [
        {
          id: 'c-approval',
          name: 'Waiting Approval',
          preview: 'Waiting',
          cwd: 'E:\\P',
          updatedAt: Math.floor(nowMs / 1000),
          status: { type: 'active' },
          turns: [{ id: 'turn-app-1', status: 'inProgress', startedAt: Math.floor((nowMs - 10_000) / 1000) }],
        },
        {
          id: 'c-running-no-turn',
          name: 'Running No TurnId Yet',
          preview: 'Working',
          cwd: 'E:\\P',
          updatedAt: Math.floor(nowMs / 1000),
          status: { type: 'active' },
        },
      ],
      nextCursor: null,
    });

    h.spies.antigravityList.mockResolvedValue({
      provider: 'antigravity',
      data: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          title: 'AG Background Active',
          project: { id: 'p', name: 'AG' },
          status: 'idle',
          revision: null,
          backgroundRunning: true,
          backgroundState: 'active',
          backgroundUpdatedAt: '2026-12-29T10:04:30.000Z',
          updatedAt: '2026-12-29T10:04:30.000Z',
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          title: 'AG Background Stale',
          project: { id: 'p', name: 'AG' },
          status: 'idle',
          revision: null,
          backgroundRunning: false,
          backgroundState: 'stale',
          updatedAt: '2026-12-29T09:00:00.000Z',
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          title: 'AG Native Idle',
          project: { id: 'p', name: 'AG' },
          status: 'idle',
          revision: null,
          nativeRevision: '33333333-3333-4333-8333-333333333333',
          updatedAt: '2026-12-29T10:00:00.000Z',
        },
        {
          id: '44444444-4444-4444-8444-444444444444',
          title: 'AG Failed',
          project: { id: 'p', name: 'AG' },
          status: 'idle',
          revision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          completion: { revision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', endedAt: '2026-12-29T10:03:00.000Z', outcome: 'failed' },
          updatedAt: '2026-12-29T10:03:00.000Z',
        },
        {
          id: '55555555-5555-4555-8555-555555555555',
          title: 'AG Interrupted',
          project: { id: 'p', name: 'AG' },
          status: 'idle',
          revision: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          completion: { revision: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', endedAt: '2026-12-29T10:02:00.000Z', outcome: 'cancelled' },
          updatedAt: '2026-12-29T10:02:00.000Z',
        },
      ],
      nextCursor: null,
    });

    h.spies.claudeList.mockResolvedValue({
      provider: 'claude',
      data: [
        {
          id: 'cl-running-no-turn',
          title: 'Claude Running Without Turn Binding',
          project: { id: 'c1', name: 'Repo', cwd: 'E:\\Repo' },
          status: 'running',
          updatedAt: '2026-12-29T10:04:00.000Z',
          runtime: { kind: 'native', label: 'Windows 本机', storageKey: 'win-s', key: 'rk-win' },
        },
        {
          id: 'cl-desktop-running',
          title: 'Claude Desktop Running',
          project: { id: 'c1', name: 'Repo', cwd: 'E:\\Repo' },
          status: 'idle',
          desktop: { binding: 'bind-1', turn: 'dt-1', controls: 'ready', status: 'running', requests: [] },
          updatedAt: '2026-12-29T10:04:30.000Z',
          runtime: { kind: 'wsl', distribution: 'Ubuntu', user: 'dev', label: 'WSL · Ubuntu · dev', storageKey: 'wsl-s', key: 'rk-wsl' },
        },
      ],
      nextCursor: null,
    });

    const snap = (await h.request('/snapshot', { headers: authHeaders })).json<WorkbenchSnapshotResponse>();
    const byId = new Map(snap.tasks.map(t => [t.id, t]));

    // Codex pending approval: send disabled, stop allowed because activeTurnId known
    expect(byId.get('c-approval')!.progress).toMatchObject({ active: true, mode: 'waiting' });
    expect(byId.get('c-approval')!.composer).toMatchObject({
      canSend: false,
      canStop: true,
      stopMode: 'interrupt',
      expectedTurnId: 'turn-app-1',
    });
    // Codex active without turnId: queue allowed, stop disabled (no verifiable turnId!)
    expect(byId.get('c-running-no-turn')!.composer).toMatchObject({
      canSend: true,
      sendMode: 'queue',
      canStop: false,
    });

    // Antigravity background active: isBackground=true, real elapsedMs=30s, send disabled when revision=null
    expect(byId.get('11111111-1111-4111-8111-111111111111')!.progress).toMatchObject({
      active: true,
      mode: 'indeterminate',
      isBackground: true,
      startedAt: '2026-12-29T10:04:30.000Z',
      elapsedMs: 30_000,
    });
    expect(byId.get('11111111-1111-4111-8111-111111111111')!.composer).toMatchObject({
      canSend: false,
      canStop: false,
    });
    expect(byId.get('11111111-1111-4111-8111-111111111111')!.composer.sendDisabledReason).toContain('后台任务运行中');

    // Antigravity stale -> active=false, stale=true, both send & stop disabled
    expect(byId.get('22222222-2222-4222-8222-222222222222')!.progress).toMatchObject({
      active: false,
      mode: 'idle',
      stale: true,
    });
    expect(byId.get('22222222-2222-4222-8222-222222222222')!.composer).toMatchObject({ canSend: false, canStop: false });

    // Antigravity native idle -> sendMode='native', expectedRevision=nativeRevision
    expect(byId.get('33333333-3333-4333-8333-333333333333')!.composer).toMatchObject({
      canSend: true,
      sendMode: 'native',
      expectedRevision: '33333333-3333-4333-8333-333333333333',
      canStop: false,
    });

    // Failed & interrupted -> active=false, proper mode
    expect(byId.get('44444444-4444-4444-8444-444444444444')!.progress).toMatchObject({ active: false, mode: 'failed' });
    expect(byId.get('55555555-5555-4555-8555-555555555555')!.progress).toMatchObject({ active: false, mode: 'interrupted' });

    // Claude running WITHOUT verifiable turn token -> canSend=false AND canStop=false!
    expect(byId.get('cl-running-no-turn')!.composer).toMatchObject({
      canSend: false,
      canStop: false,
      runtimeKey: 'rk-win',
    });
    expect(byId.get('cl-running-no-turn')!.composer.stopDisabledReason).toContain('缺少可校验的当前轮次标识');

    // Claude desktop running WITH verifiable desktopBinding + desktopTurn -> canStop=true!
    expect(byId.get('cl-desktop-running')!.composer).toMatchObject({
      canSend: false,
      canStop: true,
      stopMode: 'stop',
      desktopBinding: 'bind-1',
      desktopTurn: 'dt-1',
      runtimeKey: 'rk-wsl',
    });

    // Codex offline detail -> progress.mode='offline', active=false, stale=true, composer disabled
    h.state.codexStatus = 'offline';
    const offlineDetail = (await h.request('/task?agent=codex&id=c-offline', { headers: authHeaders })).json<WorkbenchTaskDetailResponse>();
    expect(offlineDetail.progress).toMatchObject({ active: false, mode: 'offline', stale: true });
    expect(offlineDetail.composer).toMatchObject({ canSend: false, canStop: false });
  });
});

describe('Round 3 Part 2: controlled send/stop security boundaries & validation', () => {
  it('enforces auth, mobile 403, phoneApiBoundary 403, same-origin Origin on web cookie, Content-Type 415, payload 422, 404 non-existent, and blocks unknown control paths', async () => {
    const h = await createHarness();
    h.spies.codexList.mockResolvedValue({
      data: [{ id: 'c-1', name: 'Existing Thread', preview: 'hi', cwd: 'E:\\P', updatedAt: 1735466500, status: { type: 'idle' } }],
      nextCursor: null,
    });
    const validSend = { agent: 'codex', id: 'c-1', opId: crypto.randomUUID(), text: 'hello' };
    const validStop = { agent: 'codex', id: 'c-1', opId: crypto.randomUUID(), expectedTurnId: 'turn-1' };

    // Unauth -> 401
    expect((await h.request('/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validSend),
    })).status).toBe(401);

    // Mobile cookie -> 403 (even with valid desktop token!)
    expect((await h.postJson('/send', validSend, { Cookie: 'session=mobile-valid' })).status).toBe(403);
    expect((await h.postJson('/stop', validStop, { Cookie: 'session=mobile-valid' })).status).toBe(403);

    // phoneApiBoundary -> 403 on POST /send & POST /stop
    const phone = await createHarness({ mountPhoneBoundary: true });
    for (const route of ['/send', '/stop']) {
      expect(mobileApiAllowed(`/api/desktop-workbench${route}`, 'POST')).toBe(false);
      expect((await phone.postJson(route, route === '/send' ? validSend : validStop)).status).toBe(403);
    }

    // Web cookie WITHOUT Origin -> 403; WITH cross-origin Origin -> 403; WITH exact same-origin Origin -> 200!
    expect((await h.request('/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'session=web-valid' },
      body: JSON.stringify(validSend),
    })).status).toBe(403);
    expect((await h.request('/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'session=web-valid', Origin: 'https://evil.example' },
      body: JSON.stringify(validSend),
    })).status).toBe(403);
    const webOk = await h.request('/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'session=web-valid',
        Host: `127.0.0.1:${h.port}`,
        Origin: `http://127.0.0.1:${h.port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify(validSend),
    });
    expect(webOk.status).toBe(200);

    // Bad Host -> 403
    expect((await h.postJson('/send', validSend, { Host: 'evil.example:4545' })).status).toBe(403);

    // Non-JSON Content-Type -> 415
    expect((await h.request('/send', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token },
      body: JSON.stringify(validSend),
    })).status).toBe(415);

    // Wrong HTTP methods
    expect((await h.request('/send', { method: 'GET', headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token } })).status).toBe(405);
    expect((await h.request('/stop', { method: 'GET', headers: { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token } })).status).toBe(405);

    // Never expose approval / respond / create / arbitrary RPC endpoints -> 404
    for (const forbiddenRoute of ['/approve', '/respond', '/create', '/rpc']) {
      expect((await h.postJson(forbiddenRoute, {})).status).toBe(404);
    }

    // Strict payload validation -> 422
    expect((await h.postJson('/send', { agent: 'codex', id: 'c-1', opId: crypto.randomUUID(), text: '   ' })).status).toBe(422);
    expect((await h.postJson('/send', { agent: 'codex', id: 'c-1', opId: crypto.randomUUID(), text: 'bad\0nul' })).status).toBe(422);
    expect((await h.postJson('/send', { agent: 'codex', id: 'c-1', opId: 'not-a-uuid', text: 'hi' })).status).toBe(422);
    expect((await h.postJson('/send', { agent: 'unknown', id: 'c-1', opId: crypto.randomUUID(), text: 'hi' })).status).toBe(422);
    expect((await h.postJson('/send', { agent: 'codex', id: '../escape', opId: crypto.randomUUID(), text: 'hi' })).status).toBe(422);
    expect((await h.postJson('/send', { agent: 'codex', id: 'c-1', opId: crypto.randomUUID(), text: 'hi', method: 'fs/readFile' })).status).toBe(422);

    // Non-existent Codex thread -> 404 not_found (NEVER creates a new thread!)
    h.spies.codexRequest.mockClear();
    const missing = await h.postJson('/send', { agent: 'codex', id: 'does-not-exist', opId: crypto.randomUUID(), text: 'hello' });
    expect(missing.status).toBe(404);
    expect(missing.json<{ code: string }>().code).toBe('not_found');
    expect(h.spies.codexRequest).not.toHaveBeenCalled();
  });
});

describe('Round 3 Part 2: controlled provider dispatch, idempotency, receipt honesty, and turn-bound stop', () => {
  it('handles Codex idle send, running steer, opId idempotency/conflict, approval block, and turn-bound stop with real ActionLedger', async () => {
    const h = await createHarness({ useRealActionLedger: true });
    h.spies.codexList.mockResolvedValue({
      data: [{ id: 't-codex', name: 'Codex Task', preview: 'hi', cwd: 'E:\\P', updatedAt: 1735466500, status: { type: 'idle' } }],
      nextCursor: null,
    });

    // 1. Idle send -> calls thread/resume + turn/start once, invalidates caches, returns receipt
    const opIdle = crypto.randomUUID();
    const send1 = await h.postJson('/send', { agent: 'codex', id: 't-codex', opId: opIdle, text: 'Run checks' });
    expect(send1.status).toBe(200);
    const r1 = send1.json<{ ok: true; receipt: WorkbenchActionReceipt }>();
    expect(r1.ok).toBe(true);
    expect(r1.receipt).toMatchObject({ opId: opIdle, agent: 'codex', id: 't-codex', mode: 'idle', status: 'accepted', turnId: 'turn-started-1' });
    expect(h.spies.codexRequest.mock.calls.map(c => c[0])).toEqual(['thread/resume', 'turn/start']);
    expect(h.spies.codexOnAction).toHaveBeenCalledWith('turn/start', expect.objectContaining({ threadId: 't-codex' }));

    // 2. Duplicate opId + identical payload -> returns cached receipt, calls delegate ZERO additional times!
    const dup = await h.postJson('/send', { agent: 'codex', id: 't-codex', opId: opIdle, text: 'Run checks' });
    expect(dup.status).toBe(200);
    expect(dup.json()).toEqual(r1);
    expect(h.spies.codexRequest).toHaveBeenCalledTimes(2); // still only original thread/resume + turn/start!

    // 3. Same opId + different payload (text OR mode OR expectedTurnId OR action stop) -> 409 operation_conflict!
    const conflictText = await h.postJson('/send', { agent: 'codex', id: 't-codex', opId: opIdle, text: 'Different text' });
    expect(conflictText.status).toBe(409);
    expect(conflictText.json<{ code: string }>().code).toBe('operation_conflict');
    const conflictAction = await h.postJson('/stop', { agent: 'codex', id: 't-codex', opId: opIdle, expectedTurnId: 'turn-started-1' });
    expect(conflictAction.status).toBe(409);
    expect(conflictAction.json<{ code: string }>().code).toBe('operation_conflict');
    expect(h.spies.codexRequest).toHaveBeenCalledTimes(2);

    // 4. Running steer + wrong expectedTurnId 409
    h.spies.codexHistory.mockResolvedValue({
      activeTurnId: 'turn-live-2',
      turns: [{ id: 'turn-live-2', status: 'inProgress' }],
      items: [],
      nextCursor: null,
    });
    h.spies.codexRequest.mockClear();

    const wrongSteer = await h.postJson('/send', {
      agent: 'codex',
      id: 't-codex',
      opId: crypto.randomUUID(),
      text: 'Steer wrong turn',
      mode: 'steer',
      expectedTurnId: 'turn-stale-1',
    });
    expect(wrongSteer.status).toBe(409);
    expect(wrongSteer.json<{ code: string }>().code).toBe('state_changed');
    expect(h.spies.codexRequest).not.toHaveBeenCalled();

    const goodSteer = await h.postJson('/send', {
      agent: 'codex',
      id: 't-codex',
      opId: crypto.randomUUID(),
      text: 'Please focus on tests',
      mode: 'steer',
      expectedTurnId: 'turn-live-2',
    });
    expect(goodSteer.status).toBe(200);
    expect(h.spies.codexRequest).toHaveBeenCalledWith('turn/steer', expect.objectContaining({
      threadId: 't-codex',
      expectedTurnId: 'turn-live-2',
    }));

    // 5. Approval pending blocks send with 409 approval_pending
    h.spies.codexRequest.mockClear();
    h.state.codexRequests = [{
      requestId: 'req-1',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't-codex', turnId: 'turn-live-2' },
    }];
    const blockedApproval = await h.postJson('/send', {
      agent: 'codex',
      id: 't-codex',
      opId: crypto.randomUUID(),
      text: 'Try sending during approval',
    });
    expect(blockedApproval.status).toBe(409);
    expect(blockedApproval.json<{ code: string }>().code).toBe('approval_pending');
    expect(h.spies.codexRequest).not.toHaveBeenCalled();
    h.state.codexRequests = [];

    // 6. Stop without expectedTurnId -> 409 missing_turn_binding; wrong expectedTurnId -> 409 state_changed; matching -> turn/interrupt!
    const idOnlyStop = await h.postJson('/stop', { agent: 'codex', id: 't-codex', opId: crypto.randomUUID() });
    expect(idOnlyStop.status).toBe(409);
    expect(idOnlyStop.json<{ code: string }>().code).toBe('missing_turn_binding');

    const wrongTurnStop = await h.postJson('/stop', {
      agent: 'codex',
      id: 't-codex',
      opId: crypto.randomUUID(),
      expectedTurnId: 'turn-previous-0',
    });
    expect(wrongTurnStop.status).toBe(409);
    expect(wrongTurnStop.json<{ code: string }>().code).toBe('state_changed');
    expect(h.spies.codexRequest).not.toHaveBeenCalled();

    const goodStop = await h.postJson('/stop', {
      agent: 'codex',
      id: 't-codex',
      opId: crypto.randomUUID(),
      expectedTurnId: 'turn-live-2',
    });
    expect(goodStop.status).toBe(200);
    expect(goodStop.json<{ ok: true; receipt: WorkbenchActionReceipt }>().receipt).toMatchObject({
      agent: 'codex',
      id: 't-codex',
      mode: 'interrupt',
      status: 'stopped',
      turnId: 'turn-live-2',
    });
    expect(h.spies.codexRequest).toHaveBeenCalledWith('turn/interrupt', { threadId: 't-codex', turnId: 'turn-live-2' });
  });

  it('handles Antigravity revision verification, background send block, pending/unknown/failed receipts, and turn-bound stopNext', async () => {
    const h = await createHarness();
    const convId = '11111111-1111-4111-8111-111111111111';
    const rev1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const revWrong = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    h.spies.antigravityHistory.mockResolvedValue({
      provider: 'antigravity',
      conversationId: convId,
      status: 'idle',
      revision: rev1,
      backgroundRunning: false,
      items: [],
      nextCursor: null,
    });

    // Revision mismatch -> 409 state_changed, 0 RPC calls
    const mismatch = await h.postJson('/send', {
      agent: 'antigravity',
      id: convId,
      opId: crypto.randomUUID(),
      text: 'Hello AG',
      expectedRevision: revWrong,
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.json<{ code: string }>().code).toBe('state_changed');
    expect(h.spies.antigravityRpc).not.toHaveBeenCalled();

    // Pending receipt -> HTTP 202 with status='pending'
    h.spies.antigravityRpc.mockResolvedValueOnce({ provider: 'antigravity', opId: 'x', status: 'pending' });
    const pendingRes = await h.postJson('/send', {
      agent: 'antigravity',
      id: convId,
      opId: crypto.randomUUID(),
      text: 'Hello AG pending',
      expectedRevision: rev1,
    });
    expect(pendingRes.status).toBe(202);
    expect(pendingRes.json<{ ok: true; receipt: WorkbenchActionReceipt }>()).toMatchObject({
      ok: true,
      receipt: { agent: 'antigravity', id: convId, mode: 'idle', status: 'pending' },
    });

    // Unknown receipt -> HTTP 504 with ok=false, uncertain=true, status='unknown' (ZERO auto-retries!)
    h.spies.antigravityRpc.mockResolvedValueOnce({ provider: 'antigravity', opId: 'y', status: 'unknown' });
    const unknownRes = await h.postJson('/send', {
      agent: 'antigravity',
      id: convId,
      opId: crypto.randomUUID(),
      text: 'Hello AG unknown',
      expectedRevision: rev1,
    });
    expect(unknownRes.status).toBe(504);
    expect(unknownRes.json()).toMatchObject({
      ok: false,
      uncertain: true,
      code: 'operation_unknown',
      receipt: { status: 'unknown' },
    });
    expect(h.spies.antigravityRpc).toHaveBeenCalledTimes(2);

    // Background running with revision=null -> 409 unsupported (disabled!)
    h.spies.antigravityHistory.mockResolvedValue({
      provider: 'antigravity',
      conversationId: convId,
      status: 'idle',
      revision: null,
      backgroundRunning: true,
      backgroundState: 'active',
      items: [],
      nextCursor: null,
    });
    const bgBlocked = await h.postJson('/send', {
      agent: 'antigravity',
      id: convId,
      opId: crypto.randomUUID(),
      text: 'Cannot send to bg without backgroundSend',
    });
    expect(bgBlocked.status).toBe(409);
    expect(bgBlocked.json<{ code: string }>().code).toBe('unsupported');
    expect(h.spies.antigravityRpc).toHaveBeenCalledTimes(2);

    // Running Antigravity stopNext: missing expectedRevision -> 409 missing_turn_binding; mismatch -> 409; match -> provider/antigravity/stopNext
    h.spies.antigravityHistory.mockResolvedValue({
      provider: 'antigravity',
      conversationId: convId,
      status: 'running',
      revision: rev1,
      canSteer: true,
      canStopNext: true,
      items: [],
      nextCursor: null,
    });
    expect((await h.postJson('/stop', { agent: 'antigravity', id: convId, opId: crypto.randomUUID() })).status).toBe(409);
    expect((await h.postJson('/stop', {
      agent: 'antigravity',
      id: convId,
      opId: crypto.randomUUID(),
      expectedRevision: revWrong,
    })).status).toBe(409);

    const stopOp = crypto.randomUUID();
    h.spies.antigravityRpc.mockResolvedValueOnce({ provider: 'antigravity', opId: stopOp, status: 'applied' });
    const agStopOk = await h.postJson('/stop', {
      agent: 'antigravity',
      id: convId,
      opId: stopOp,
      expectedRevision: rev1,
    });
    expect(agStopOk.status).toBe(200);
    expect(h.spies.antigravityRpc).toHaveBeenLastCalledWith('provider/antigravity/stopNext', {
      conversationId: convId,
      opId: stopOp,
      revision: rev1,
    });
  });

  it('handles Claude runtimeKey verification, resolved failed/unknown receipts, running-without-steer block, and strict cliTurn + desktopBinding/desktopTurn stop', async () => {
    const h = await createHarness();
    const convId = 'cl-control-1';

    h.spies.claudeHistory.mockResolvedValue({
      provider: 'claude',
      conversationId: convId,
      conversation: {
        id: convId,
        title: 'Claude Controlled',
        project: { id: 'p1', name: 'Repo', cwd: '/home/dev/repo' },
        updatedAt: '2026-12-29T10:00:00.000Z',
        status: 'idle',
        canSend: true,
        canStop: false,
        runtime: { kind: 'wsl', distribution: 'Ubuntu', user: 'dev', label: 'WSL · Ubuntu · dev', storageKey: 'wsl-store', key: 'rk-wsl-live' },
      },
      items: [],
      requests: [],
      nextCursor: null,
    });

    // 1. Wrong scope / runtimeKey -> 409 configuration_changed (0 RPC calls)
    const wrongScope = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope: 'native:win-store',
      opId: crypto.randomUUID(),
      text: 'Wrong runtime',
    });
    expect(wrongScope.status).toBe(409);
    expect(wrongScope.json<{ code: string }>().code).toBe('configuration_changed');
    expect(h.spies.claudeRpc).not.toHaveBeenCalled();

    // 2. Resolved Claude receipt with status='failed' (does NOT throw!) -> HTTP 409 ok=false so UI retains draft!
    const failedOp = crypto.randomUUID();
    h.spies.claudeRpc.mockResolvedValueOnce({
      provider: 'claude',
      opId: failedOp,
      kind: 'send',
      conversationId: convId,
      status: 'failed',
      createdAt: '2026-12-29T10:00:00.000Z',
      error: { code: 'handoff_required', message: '请先退出桌面版中的这条 Claude 会话。' },
    });
    const failedRes = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope: 'wsl:Ubuntu:dev:wsl-store',
      opId: failedOp,
      text: 'Need handoff',
    });
    expect(failedRes.status).toBe(409);
    expect(failedRes.json()).toMatchObject({
      ok: false,
      code: 'handoff_required',
      error: '请先退出桌面版中的这条 Claude 会话。',
      receipt: { status: 'failed' },
    });
    expect(h.spies.claudeRpc).toHaveBeenLastCalledWith('provider/claude/send', {
      conversationId: convId,
      opId: failedOp,
      text: 'Need handoff',
      runtimeKey: 'rk-wsl-live',
    });

    // 3. Resolved Claude receipt with status='unknown' -> HTTP 504 ok=false, uncertain=true (NEVER treated as accepted, ZERO retries!)
    const unknownOp = crypto.randomUUID();
    h.spies.claudeRpc.mockResolvedValueOnce({
      provider: 'claude',
      opId: unknownOp,
      kind: 'send',
      conversationId: convId,
      status: 'unknown',
      createdAt: '2026-12-29T10:00:00.000Z',
      error: { code: 'operation_unknown', message: '未收到执行确认。请刷新原会话核对，消息不会自动重发。' },
    });
    const unknownRes = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope: 'wsl:Ubuntu:dev:wsl-store',
      opId: unknownOp,
      text: 'Uncertain send',
    });
    expect(unknownRes.status).toBe(504);
    expect(unknownRes.json()).toMatchObject({
      ok: false,
      uncertain: true,
      code: 'operation_unknown',
      receipt: { status: 'unknown' },
    });

    // 4. Running Claude without steer -> send blocked with 409 unsupported_while_running
    h.spies.claudeHistory.mockResolvedValue({
      provider: 'claude',
      conversationId: convId,
      conversation: {
        id: convId,
        title: 'Claude Running CLI',
        project: { id: 'p1', name: 'Repo', cwd: '/home/dev/repo' },
        updatedAt: '2026-12-29T10:01:00.000Z',
        status: 'running',
        cliTurn: 'cli-turn-live',
        canSend: false,
        canStop: true,
        runtime: { kind: 'wsl', distribution: 'Ubuntu', user: 'dev', label: 'WSL · Ubuntu · dev', storageKey: 'wsl-store', key: 'rk-wsl-live' },
      },
      items: [],
      requests: [],
      nextCursor: null,
    });
    h.spies.claudeRpc.mockClear();

    const blockedRunning = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope: 'wsl:Ubuntu:dev:wsl-store',
      opId: crypto.randomUUID(),
      text: 'Cannot steer Claude',
    });
    expect(blockedRunning.status).toBe(409);
    expect(blockedRunning.json<{ code: string }>().code).toBe('unsupported_while_running');
    expect(h.spies.claudeRpc).not.toHaveBeenCalled();

    // 5. Claude stop: id-only rejected (409 missing_turn_binding); stale cliTurn rejected (409 stale_turn); matching cliTurn succeeds!
    const idOnlyStop = await h.postJson('/stop', {
      agent: 'claude',
      id: convId,
      scope: 'wsl:Ubuntu:dev:wsl-store',
      opId: crypto.randomUUID(),
    });
    expect(idOnlyStop.status).toBe(409);
    expect(idOnlyStop.json<{ code: string }>().code).toBe('missing_turn_binding');

    const staleStop = await h.postJson('/stop', {
      agent: 'claude',
      id: convId,
      scope: 'wsl:Ubuntu:dev:wsl-store',
      opId: crypto.randomUUID(),
      cliTurn: 'cli-turn-STALE',
    });
    expect(staleStop.status).toBe(409);
    expect(staleStop.json<{ code: string }>().code).toBe('stale_turn');
    expect(h.spies.claudeRpc).not.toHaveBeenCalled();

    const cliStopOp = crypto.randomUUID();
    const cliStopOk = await h.postJson('/stop', {
      agent: 'claude',
      id: convId,
      scope: 'wsl:Ubuntu:dev:wsl-store',
      opId: cliStopOp,
      cliTurn: 'cli-turn-live',
    });
    expect(cliStopOk.status).toBe(200);
    expect(h.spies.claudeRpc).toHaveBeenCalledWith('provider/claude/stop', {
      conversationId: convId,
      opId: cliStopOp,
      runtimeKey: 'rk-wsl-live',
      cliTurn: 'cli-turn-live',
    });

    // Fingerprint conflict when reusing opId with a different cliTurn -> 409 operation_conflict!
    const fpConflict = await h.postJson('/stop', {
      agent: 'claude',
      id: convId,
      scope: 'wsl:Ubuntu:dev:wsl-store',
      opId: cliStopOp,
      cliTurn: 'cli-turn-other',
    });
    expect(fpConflict.status).toBe(409);
    expect(fpConflict.json<{ code: string }>().code).toBe('operation_conflict');

    // 6. Claude desktop-direct stop with desktopBinding + desktopTurn (NEVER invokes provider/claude/desktop or respond!)
    h.spies.claudeHistory.mockResolvedValue({
      provider: 'claude',
      conversationId: convId,
      conversation: {
        id: convId,
        title: 'Claude Desktop Turn',
        project: { id: 'p1', name: 'Repo', cwd: '/home/dev/repo' },
        updatedAt: '2026-12-29T10:02:00.000Z',
        status: 'idle',
        desktop: { binding: 'desk-bind-9', turn: 'desk-turn-9', controls: 'ready', status: 'running', requests: [] },
        runtime: { kind: 'wsl', distribution: 'Ubuntu', user: 'dev', label: 'WSL · Ubuntu · dev', storageKey: 'wsl-store', key: 'rk-wsl-live' },
      },
      items: [],
      requests: [],
      nextCursor: null,
    });
    h.spies.claudeRpc.mockClear();

    const staleDeskStop = await h.postJson('/stop', {
      agent: 'claude',
      id: convId,
      scope: 'wsl:Ubuntu:dev:wsl-store',
      opId: crypto.randomUUID(),
      desktopBinding: 'desk-bind-9',
      desktopTurn: 'desk-turn-OLD',
    });
    expect(staleDeskStop.status).toBe(409);
    expect(staleDeskStop.json<{ code: string }>().code).toBe('stale_turn');

    const deskStopOp = crypto.randomUUID();
    const deskStopOk = await h.postJson('/stop', {
      agent: 'claude',
      id: convId,
      scope: 'wsl:Ubuntu:dev:wsl-store',
      opId: deskStopOp,
      desktopBinding: 'desk-bind-9',
      desktopTurn: 'desk-turn-9',
    });
    expect(deskStopOk.status).toBe(200);
    expect(h.spies.claudeRpc).toHaveBeenCalledWith('provider/claude/stop', {
      conversationId: convId,
      opId: deskStopOp,
      runtimeKey: 'rk-wsl-live',
      desktopBinding: 'desk-bind-9',
      desktopTurn: 'desk-turn-9',
    });

    // Verify ZERO calls to approval / respond / desktop takeover across all Claude RPC calls!
    const allClaudeMethods = h.spies.claudeRpc.mock.calls.map(c => String(c[0]));
    expect(allClaudeMethods.every(m => m === 'provider/claude/send' || m === 'provider/claude/stop')).toBe(true);

    // 7. Non-existent Claude conversation (404 from provider) -> 404 not_found
    h.spies.claudeHistory.mockRejectedValueOnce(new ProviderRpcError('claude', 404, 'conversation_not_found', 'Not found', true));
    const missingCl = await h.postJson('/send', {
      agent: 'claude',
      id: 'missing-claude',
      opId: crypto.randomUUID(),
      text: 'Hello',
    });
    expect(missingCl.status).toBe(404);
    expect(missingCl.json<{ code: string }>().code).toBe('not_found');
  });

  it('counts long 24-step array & markdown plans accurately (23/24, never truncated to 20/20), degrades uncountable plans to indeterminate, and tracks live turn/plan/updated with turn-order safety', async () => {
    const nowMs = Date.parse('2026-12-29T10:10:00.000Z');
    const h = await createHarness({ now: () => nowMs });
    const authHeaders = { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token };
    const threadId = 'thread-long-plan';
    const makeSteps = (n: number) => Array.from({ length: n }, (_, i) => ({
      step: `用例 ${i + 1}`,
      status: i < n - 1 ? 'completed' : 'in_progress',
    }));

    const turn1 = 'turn-plan-old';
    const turn2 = 'turn-plan-active';
    h.spies.codexList.mockResolvedValue({
      data: [{
        id: threadId,
        name: 'Long Plan Task',
        preview: 'Running long checklist',
        cwd: 'E:\\Proj\\Plan',
        updatedAt: Math.floor(nowMs / 1000),
        status: { type: 'active' },
        turns: [{ id: turn2, status: 'inProgress', startedAt: Math.floor((nowMs - 25_000) / 1000) }],
      }],
      nextCursor: null,
    });
    h.spies.codexHistory.mockResolvedValue({
      activeTurnId: turn2,
      turns: [{ id: turn2, status: 'inProgress', startedAt: Math.floor((nowMs - 25_000) / 1000), completedAt: null, durationMs: null }],
      items: [
        {
          turnId: turn2,
          startedAtMs: nowMs - 20_000,
          item: { type: 'plan', id: 'long-plan-item', steps: makeSteps(24) },
        },
      ],
      nextCursor: null,
    });

    // Establish turn ordering: turn1 started, then turn2 started, then 24-step plan item completed on turn2
    h.router.handleBroadcast({ type: 'event', method: 'turn/started', params: { threadId, turn: { id: turn1, status: 'inProgress' } } });
    h.router.handleBroadcast({ type: 'event', method: 'turn/started', params: { threadId, turn: { id: turn2, status: 'inProgress' } } });
    h.router.handleBroadcast({
      type: 'event',
      method: 'item/completed',
      params: { threadId, turnId: turn2, item: { type: 'plan', id: 'long-plan-item', steps: makeSteps(24) } },
    });

    // 1. 24-step array plan (23 completed, 1 in_progress) -> 23/24 on BOTH snapshot and detail (NEVER 20/20!), trace capped <= 20!
    const snap24 = (await h.request('/snapshot?fresh=1', { headers: authHeaders })).json<WorkbenchSnapshotResponse>();
    const task24 = snap24.tasks.find(t => t.id === threadId)!;
    expect(task24.progress).toMatchObject({
      active: true,
      mode: 'determinate',
      completedSteps: 23,
      totalSteps: 24,
    });

    const detail24 = (await h.request(`/task?agent=codex&id=${threadId}`, { headers: authHeaders })).json<WorkbenchTaskDetailResponse>();
    expect(detail24.progress).toMatchObject({
      active: true,
      mode: 'determinate',
      completedSteps: 23,
      totalSteps: 24,
    });
    const planTrace24 = detail24.trace.filter(s => s.kind === 'plan');
    expect(planTrace24.length).toBeLessThanOrEqual(20);
    expect(planTrace24.some(s => s.title === '用例 24' && s.status === 'running')).toBe(true);

    // 2. Live turn/plan/updated for current turn2 -> replaces 23/24 with 6/7 in BOTH snapshot AND detail (even while history still holds 24 steps)!
    h.router.handleBroadcast({
      type: 'event',
      method: 'turn/plan/updated',
      params: { threadId, turnId: turn2, plan: makeSteps(7) },
    });

    const snap7 = (await h.request('/snapshot?fresh=1', { headers: authHeaders })).json<WorkbenchSnapshotResponse>();
    const task7 = snap7.tasks.find(t => t.id === threadId)!;
    expect(task7.progress).toMatchObject({
      active: true,
      mode: 'determinate',
      completedSteps: 6,
      totalSteps: 7,
      currentStep: '用例 7',
    });

    const detail7 = (await h.request(`/task?agent=codex&id=${threadId}`, { headers: authHeaders })).json<WorkbenchTaskDetailResponse>();
    expect(detail7.progress).toMatchObject({
      active: true,
      mode: 'determinate',
      completedSteps: 6,
      totalSteps: 7,
    });
    expect(detail7.trace.filter(s => s.kind === 'plan')).toHaveLength(7);

    // 3. Stale old-turn turn/plan/updated (turn1) MUST BE IGNORED and NEVER overwrite turn2's 6/7!
    h.router.handleBroadcast({
      type: 'event',
      method: 'turn/plan/updated',
      params: { threadId, turnId: turn1, plan: makeSteps(2) },
    });
    const afterStale = (await h.request('/snapshot?fresh=1', { headers: authHeaders })).json<WorkbenchSnapshotResponse>();
    expect(afterStale.tasks.find(t => t.id === threadId)!.progress).toMatchObject({
      mode: 'determinate',
      completedSteps: 6,
      totalSteps: 7,
    });

    // 4. 24-line markdown checkbox plan (23 checked, 1 unchecked) -> 23/24 (NEVER 20/20!)
    const mdLines = Array.from({ length: 24 }, (_, i) => `${i < 23 ? '- [x]' : '- [ ]'} 核对步骤 ${i + 1}`).join('\n');
    h.spies.codexHistory.mockResolvedValueOnce({
      activeTurnId: 'turn-md',
      turns: [{ id: 'turn-md', status: 'inProgress', startedAt: Math.floor((nowMs - 5_000) / 1000) }],
      items: [{ turnId: 'turn-md', item: { type: 'plan', id: 'md-plan', text: mdLines } }],
      nextCursor: null,
    });
    const mdDetail = (await h.request('/task?agent=codex&id=thread-md-24', { headers: authHeaders })).json<WorkbenchTaskDetailResponse>();
    expect(mdDetail.progress).toMatchObject({
      active: true,
      mode: 'determinate',
      completedSteps: 23,
      totalSteps: 24,
    });
    expect(mdDetail.trace.filter(s => s.kind === 'plan').length).toBeLessThanOrEqual(20);

    // 5. Explicitly truncated / incomplete plan -> honest fallback to indeterminate (NO fake complete count!)
    h.spies.codexHistory.mockResolvedValueOnce({
      activeTurnId: 'turn-trunc',
      turns: [{ id: 'turn-trunc', status: 'inProgress', startedAt: Math.floor((nowMs - 5_000) / 1000) }],
      items: [{ turnId: 'turn-trunc', item: { type: 'plan', id: 'trunc-plan', truncated: true, steps: makeSteps(20) } }],
      nextCursor: null,
    });
    const truncDetail = (await h.request('/task?agent=codex&id=thread-trunc', { headers: authHeaders })).json<WorkbenchTaskDetailResponse>();
    expect(truncDetail.progress.active).toBe(true);
    expect(truncDetail.progress.mode).toBe('indeterminate');
    expect(truncDetail.progress.completedSteps).toBeUndefined();
    expect(truncDetail.progress.totalSteps).toBeUndefined();
  });

  it('deduplicates concurrent in-flight POST /send calls with the same opId so provider delegate runs ONLY ONCE', async () => {
    const h = await createHarness();
    h.spies.codexList.mockResolvedValue({
      data: [{ id: 't-conc', name: 'Concurrent Send', preview: 'hi', cwd: 'E:\\P', updatedAt: 1735466500, status: { type: 'idle' } }],
      nextCursor: null,
    });
    h.spies.codexRequest.mockImplementation(async (method: string) => {
      await new Promise(resolve => setTimeout(resolve, 40));
      if (method === 'turn/start') return { turn: { id: 'turn-conc-1', status: 'inProgress' } };
      return { ok: true };
    });

    const opId = crypto.randomUUID();
    const [a, b] = await Promise.all([
      h.postJson('/send', { agent: 'codex', id: 't-conc', opId, text: 'Concurrent message' }),
      h.postJson('/send', { agent: 'codex', id: 't-conc', opId, text: 'Concurrent message' }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.json()).toEqual(b.json());
    expect(h.spies.codexRequest.mock.calls.filter(c => c[0] === 'turn/start')).toHaveLength(1);
  });

  it('enforces Claude desktopBinding direct-send mapping, rejects missing/mismatched/unavailable bindings without CLI fallback, and blocks requiresHandoff without ever sending handoffConfirmed', async () => {
    const h = await createHarness();
    const authHeaders = { [DESKTOP_WORKBENCH_TOKEN_HEADER]: h.token };
    const convId = 'cl-desktop-direct-1';
    const binding64 = 'a'.repeat(64);
    const otherBinding64 = 'b'.repeat(64);
    const appendTurnId = crypto.randomUUID();
    const runtime = { kind: 'wsl', distribution: 'Ubuntu', user: 'dev', label: 'WSL · Ubuntu · dev', storageKey: 'wsl-d', key: 'rk-wsl-d' };
    const scope = 'wsl:Ubuntu:dev:wsl-d';

    // 1. Active Claude desktop-direct idle conversation (even with requiresHandoff=true for CLI)
    h.spies.claudeHistory.mockResolvedValue({
      provider: 'claude',
      conversationId: convId,
      conversation: {
        id: convId,
        title: 'Claude Desktop Direct Idle',
        project: { id: 'p1', name: 'Repo', cwd: '/home/dev/repo' },
        updatedAt: '2026-12-29T10:10:00.000Z',
        status: 'idle',
        requiresHandoff: true,
        desktopSupported: true,
        desktop: { binding: binding64, controls: 'ready', status: 'idle', requests: [] },
        runtime,
      },
      items: [],
      requests: [],
      nextCursor: null,
    });

    const detailIdle = (await h.request(`/task?agent=claude&id=${convId}&scope=${encodeURIComponent(scope)}`, { headers: authHeaders }))
      .json<WorkbenchTaskDetailResponse>();
    expect(detailIdle.composer).toMatchObject({
      canSend: true,
      sendMode: 'idle',
      desktopBinding: binding64,
      runtimeKey: 'rk-wsl-d',
    });

    // Missing desktopBinding -> 409 desktop_changed, NEVER falls through to CLI!
    const missingBinding = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope,
      opId: crypto.randomUUID(),
      text: 'Do not fall through to CLI',
    });
    expect(missingBinding.status).toBe(409);
    expect(missingBinding.json<{ code: string }>().code).toBe('desktop_changed');
    expect(h.spies.claudeRpc).not.toHaveBeenCalled();

    // Mismatched desktopBinding -> 409 desktop_changed, 0 RPC calls!
    const mismatchedBinding = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope,
      opId: crypto.randomUUID(),
      text: 'Wrong binding',
      desktopBinding: otherBinding64,
    });
    expect(mismatchedBinding.status).toBe(409);
    expect(mismatchedBinding.json<{ code: string }>().code).toBe('desktop_changed');
    expect(h.spies.claudeRpc).not.toHaveBeenCalled();

    // Matching desktopBinding -> forwards desktopBinding into provider/claude/send (NEVER handoffConfirmed!)
    const directOp = crypto.randomUUID();
    const directOk = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope,
      opId: directOp,
      text: 'Send via desktop direct',
      desktopBinding: binding64,
    });
    expect(directOk.status).toBe(200);
    expect(h.spies.claudeRpc).toHaveBeenCalledTimes(1);
    expect(h.spies.claudeRpc).toHaveBeenLastCalledWith('provider/claude/send', {
      conversationId: convId,
      opId: directOp,
      text: 'Send via desktop direct',
      runtimeKey: 'rk-wsl-d',
      desktopBinding: binding64,
    });
    expect((h.spies.claudeRpc.mock.calls[0]![1] as Record<string, unknown>).handoffConfirmed).toBeUndefined();

    // Reusing same opId with different desktopBinding -> 409 operation_conflict (desktopBinding in fingerprint!)
    const conflictBindingOp = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope,
      opId: directOp,
      text: 'Send via desktop direct',
      desktopBinding: otherBinding64,
    });
    expect(conflictBindingOp.status).toBe(409);
    expect(conflictBindingOp.json<{ code: string }>().code).toBe('operation_conflict');
    expect(h.spies.claudeRpc).toHaveBeenCalledTimes(1);

    // 2. Desktop-direct busy append (running with desktop.appendTo) forwards BOTH desktopBinding AND appendTo
    h.spies.claudeHistory.mockResolvedValue({
      provider: 'claude',
      conversationId: convId,
      conversation: {
        id: convId,
        title: 'Claude Desktop Busy Append',
        project: { id: 'p1', name: 'Repo', cwd: '/home/dev/repo' },
        updatedAt: '2026-12-29T10:11:00.000Z',
        status: 'idle',
        desktopSupported: true,
        desktop: { binding: binding64, controls: 'off', status: 'running', appendTo: appendTurnId, requests: [] },
        runtime,
      },
      items: [],
      requests: [],
      nextCursor: null,
    });
    const detailBusy = (await h.request(`/task?agent=claude&id=${convId}&scope=${encodeURIComponent(scope)}`, { headers: authHeaders }))
      .json<WorkbenchTaskDetailResponse>();
    expect(detailBusy.composer).toMatchObject({
      canSend: true,
      sendMode: 'queue',
      desktopBinding: binding64,
      desktopTurn: appendTurnId,
    });

    const appendOp = crypto.randomUUID();
    const appendOk = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope,
      opId: appendOp,
      text: 'Queue on busy desktop turn',
      desktopBinding: binding64,
    });
    expect(appendOk.status).toBe(200);
    expect(h.spies.claudeRpc).toHaveBeenLastCalledWith('provider/claude/send', {
      conversationId: convId,
      opId: appendOp,
      text: 'Queue on busy desktop turn',
      runtimeKey: 'rk-wsl-d',
      desktopBinding: binding64,
      appendTo: appendTurnId,
    });

    // 3. Unsupported / unready desktop-direct (desktopSupported=false or controls='loading' or invalid non-64-hex binding) -> canSend=false & 409 desktop_unavailable (NEVER CLI!)
    h.spies.claudeRpc.mockClear();
    for (const unreadyConv of [
      { desktopSupported: false, desktop: { binding: binding64, controls: 'ready', status: 'idle', requests: [] } },
      { desktopSupported: true, desktop: { binding: binding64, controls: 'loading', status: 'idle', requests: [] } },
      { desktopSupported: true, desktop: { binding: binding64, canSend: false, controls: 'ready', status: 'idle', requests: [] } },
      { desktopSupported: true, desktop: { binding: 'not-64-hex', controls: 'ready', status: 'idle', requests: [] } },
    ]) {
      h.spies.claudeHistory.mockResolvedValue({
        provider: 'claude',
        conversationId: convId,
        conversation: {
          id: convId,
          title: 'Unready Desktop',
          project: { id: 'p1', name: 'Repo', cwd: '/home/dev/repo' },
          updatedAt: '2026-12-29T10:12:00.000Z',
          status: 'idle',
          ...unreadyConv,
          runtime,
        },
        items: [],
        requests: [],
        nextCursor: null,
      });
      const det = (await h.request(`/task?agent=claude&id=${convId}&scope=${encodeURIComponent(scope)}`, { headers: authHeaders }))
        .json<WorkbenchTaskDetailResponse>();
      expect(det.composer.canSend).toBe(false);
      expect(det.composer.sendDisabledReason).toContain('桌面直连');

      const rejected = await h.postJson('/send', {
        agent: 'claude',
        id: convId,
        scope,
        opId: crypto.randomUUID(),
        text: 'Must not fall back to CLI',
        desktopBinding: binding64,
      });
      expect(rejected.status).toBe(409);
      expect(rejected.json<{ code: string }>().code).toBe('desktop_unavailable');
    }
    expect(h.spies.claudeRpc).not.toHaveBeenCalled();

    // 4. Non-desktop conversation with requiresHandoff=true -> canSend=false & 409 handoff_required (NEVER sends handoffConfirmed=true or invokes CLI!)
    h.spies.claudeHistory.mockResolvedValue({
      provider: 'claude',
      conversationId: convId,
      conversation: {
        id: convId,
        title: 'Occupied Handoff Required',
        project: { id: 'p1', name: 'Repo', cwd: '/home/dev/repo' },
        updatedAt: '2026-12-29T10:13:00.000Z',
        status: 'idle',
        requiresHandoff: true,
        canSend: true,
        runtime,
      },
      items: [],
      requests: [],
      nextCursor: null,
    });
    const detHandoff = (await h.request(`/task?agent=claude&id=${convId}&scope=${encodeURIComponent(scope)}`, { headers: authHeaders }))
      .json<WorkbenchTaskDetailResponse>();
    expect(detHandoff.composer.canSend).toBe(false);
    expect(detHandoff.composer.sendDisabledReason).toContain('桌面端或其他终端占用');

    const handoffRejected = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope,
      opId: crypto.randomUUID(),
      text: 'Must not auto-confirm handoff',
    });
    expect(handoffRejected.status).toBe(409);
    expect(handoffRejected.json<{ code: string }>().code).toBe('handoff_required');
    expect(h.spies.claudeRpc).not.toHaveBeenCalled();

    // 5. Caller passes desktopBinding after Desktop exited (no live desktop object) -> 409 desktop_changed (NEVER falls through to CLI!)
    h.spies.claudeHistory.mockResolvedValue({
      provider: 'claude',
      conversationId: convId,
      conversation: {
        id: convId,
        title: 'Desktop Exited',
        project: { id: 'p1', name: 'Repo', cwd: '/home/dev/repo' },
        updatedAt: '2026-12-29T10:14:00.000Z',
        status: 'idle',
        requiresHandoff: false,
        canSend: true,
        runtime,
      },
      items: [],
      requests: [],
      nextCursor: null,
    });
    const exitedRejected = await h.postJson('/send', {
      agent: 'claude',
      id: convId,
      scope,
      opId: crypto.randomUUID(),
      text: 'Do not silently switch to CLI',
      desktopBinding: binding64,
    });
    expect(exitedRejected.status).toBe(409);
    expect(exitedRejected.json<{ code: string }>().code).toBe('desktop_changed');
    expect(h.spies.claudeRpc).not.toHaveBeenCalled();
  });
});
