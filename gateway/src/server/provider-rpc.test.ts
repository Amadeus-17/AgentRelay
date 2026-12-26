import express from 'express';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPeerHub } from './peer-hub.js';
import { MetadataReader } from './bootstrap.js';
import { EventJournal } from './event-journal.js';
import { EphemeralChats } from './ephemeral-chats.js';
import { QuestionTracker } from './question-tracker.js';
import { SessionConnections } from './session-connections.js';
import { ActionLedger } from './action-ledger.js';
import { antigravityRouter } from './providers/antigravity/index.js';
import { AntigravityControlMock } from './providers/antigravity/control.js';
import { AntigravityImageStore, AntigravityImageStoreError } from './providers/antigravity/image-store.js';
import { claudeProvider } from './providers/claude/index.js';
import { ClaudeError } from './providers/claude/state.js';
import { conversationOpenElsewhere } from './providers/claude/session-occupancy.js';
import type { ClaudeBackend } from './providers/claude/wsl-protocol.js';
import type { ClientMessage, ServerMessage } from '../shared/protocol.js';
import { PROVIDER_RPC_ERROR_CODE, ProviderRpcError } from '../shared/provider-rpc.js';
import type { RemotePeer } from './http-connections.js';

const sessions: SessionConnections[] = [];
const dirs: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  sessions.splice(0).forEach(s => s.dispose());
  for (const s of servers.splice(0)) await new Promise<void>(resolve => s.close(() => resolve()));
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

const CONV_ID = '11111111-1111-4111-8111-111111111111';
const REV_ID = '22222222-2222-4222-8222-222222222222';
const PROJ_ID = '33333333-3333-4333-8333-333333333333';
const OP_ID = '44444444-4444-4444-8444-444444444444';
const OP_ID_2 = '55555555-5555-4555-8555-555555555555';
const IMG_ID = '66666666-6666-4666-8666-666666666666';
const SAMPLE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makePeerHub(providerRpc: (method: string, params: unknown) => Promise<unknown>, codexStatus: 'ready' | 'offline' = 'offline') {
  const sessionConnections = new SessionConnections();
  sessions.push(sessionConnections);
  const eventJournal = new EventJournal();
  const ephemeralChats = new EphemeralChats<RemotePeer>(vi.fn());
  const native = vi.fn(async () => ({}));
  const hub = createPeerHub({
    codexBridge: {
      getBinary: () => 'synthetic',
      getStatus: () => codexStatus, ensureStarted: async () => {},
      getPendingServerRequests: () => [],
      respondToServerRequest: vi.fn(async () => {}),
    },
    eventJournal,
    questionTracker: new QuestionTracker(),
    metadataReader: new MetadataReader(native),
    workspaceSnapshots: { action: vi.fn() },
    ephemeralChats,
    pushNotifications: { watch: vi.fn() },
    queueDispatcher: { track: vi.fn() },
    sessionConnections,
    providerRpc,
  });
  const received: ServerMessage[] = [];
  const socket: RemotePeer = {
    readyState: 1,
    bufferedAmount: 0,
    send: raw => received.push(JSON.parse(raw)),
    close: vi.fn(),
  };
  const send = (message: ClientMessage) => hub.handleClientMessage(socket, JSON.stringify(message));
  return { hub, socket, received, send, native };
}

async function setupAntigravityFixture(nowMs: number) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-provider-rpc-'));
  dirs.push(root);
  const bridgeDir = path.join(root, 'bridge');
  const transcripts = path.join(root, 'transcripts');
  await fs.mkdir(path.join(bridgeDir, 'requests'), { recursive: true });
  await fs.mkdir(path.join(bridgeDir, 'receipts'), { recursive: true });
  await fs.mkdir(path.join(bridgeDir, 'claims'), { recursive: true });
  await fs.mkdir(transcripts, { recursive: true });

  const nowIso = new Date(nowMs).toISOString();
  const enabledAt = new Date(nowMs - 60_000).toISOString();
  const configPath = path.join(bridgeDir, 'config.json');
  const installId = '77777777-7777-4777-8777-777777777777';
  await fs.writeFile(configPath, JSON.stringify({
    mode: 'installed',
    scope: 'global',
    installationId: installId,
    enabledAt,
    transcriptRoot: transcripts,
  }));
  await fs.writeFile(path.join(bridgeDir, 'permit.json'), JSON.stringify({
    scope: 'global',
    enabledAt,
    installationId: installId,
  }));
  await fs.writeFile(path.join(bridgeDir, 'heartbeat.json'), JSON.stringify({
    at: nowIso,
    idleTransport: 'native',
    queue: true,
    stopNext: true,
    nativeControls: 1,
    queueActions: 1,
    createProjects: [{ id: PROJ_ID, name: 'Demo' }],
  }));
  await fs.writeFile(path.join(bridgeDir, 'events.jsonl'), JSON.stringify({
    id: REV_ID,
    at: nowIso,
    conversationId: CONV_ID,
    kind: 'stopped',
    fullyIdle: true,
  }) + '\n');
  await fs.writeFile(path.join(bridgeDir, 'catalog.json'), JSON.stringify({
    installationId: installId,
    indexing: false,
    items: [{
      id: CONV_ID,
      title: 'Test AG',
      updatedAt: nowIso,
      hasHistory: true,
      project: { id: PROJ_ID, name: 'Demo' },
    }],
  }));

  const events: ServerMessage[] = [];
  const controlMock = new AntigravityControlMock();
  controlMock.set(CONV_ID, {
    revision: REV_ID,
    models: [{ id: 'gemini-4', label: 'Gemini 4' }],
    requests: [],
    canStop: false,
  });
  const ag = antigravityRouter({
    publish: event => events.push(event),
    configPath,
    clock: () => nowMs,
    polling: false,
    controlMock,
  });
  return { ag, events, bridgeDir };
}

describe('unified provider WS RPC & Antigravity image upload', () => {
  it('advertises providerRpc and antigravityImageUpload in both hello and sync.ready', async () => {
    const { hub, socket, received, send } = makePeerHub(async () => ({ ok: true }), 'offline');
    hub.connectClient(socket, undefined, 'mobile');
    expect(received[0]).toMatchObject({
      type: 'hello',
      capabilities: { providerRpc: true, antigravityImageUpload: true },
    });

    await send({ type: 'sync.resume', epoch: null, after: 0, threadId: null });
    expect(received.at(-1)).toMatchObject({
      type: 'sync.ready',
      capabilities: { providerRpc: true, antigravityImageUpload: true },
    });
  });

  it('dispatches Antigravity and Claude WS RPCs even while codexBridge is offline, and preserves structured ProviderRpcError', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const { hub, socket, received, send } = makePeerHub(async (method, params) => {
      calls.push({ method, params });
      if (method === 'provider/antigravity/send') {
        throw new ProviderRpcError('antigravity', 409, 'state_changed', '电脑上的任务已变化，草稿已保留。', true);
      }
      return { provider: 'claude', opId: OP_ID, kind: 'send', conversationId: CONV_ID, status: 'applied' };
    }, 'offline');

    hub.connectClient(socket, undefined, 'mobile');

    // Claude send succeeds while Codex Desktop is offline!
    await send({
      type: 'rpc',
      id: 'rpc-claude-1',
      method: 'provider/claude/send',
      params: { conversationId: CONV_ID, opId: OP_ID, text: 'hello claude', handoffConfirmed: true },
    });
    expect(received.at(-1)).toMatchObject({
      type: 'rpc.result',
      id: 'rpc-claude-1',
      result: { provider: 'claude', opId: OP_ID, kind: 'send', status: 'applied' },
    });

    // Antigravity send preserves structured ProviderRpcErrorData verbatim!
    await send({
      type: 'rpc',
      id: 'rpc-ag-1',
      method: 'provider/antigravity/send',
      params: { conversationId: CONV_ID, opId: OP_ID, mode: 'idle', revision: REV_ID, text: 'hello ag' },
    });
    expect(received.at(-1)).toMatchObject({
      type: 'rpc.error',
      id: 'rpc-ag-1',
      error: {
        code: PROVIDER_RPC_ERROR_CODE,
        message: '电脑上的任务已变化，草稿已保留。',
        data: { provider: 'antigravity', code: 'state_changed', httpStatus: 409, definite: true },
      },
    });

    // Unknown/extra keys on mobile scope are still strictly rejected with -32003!
    await send({
      type: 'rpc',
      id: 'rpc-bad-1',
      method: 'provider/antigravity/send',
      params: { conversationId: CONV_ID, opId: OP_ID, mode: 'idle', revision: REV_ID, text: 'hi', evilPath: '/etc/passwd' },
    });
    expect(received.at(-1)).toMatchObject({
      type: 'rpc.error',
      id: 'rpc-bad-1',
      error: { code: -32003 },
    });
    expect(calls).toHaveLength(2);
  });

  it('binds a queue action to its original operation, rejects extra content and never recreates a duplicate', async () => {
    const { ag, bridgeDir } = await setupAntigravityFixture(Date.now());
    await ag.rpc('provider/antigravity/send', {
      conversationId: CONV_ID, opId: OP_ID, mode: 'idle', revision: REV_ID, text: 'first',
    });
    const method = 'provider/antigravity/queue/update';
    const params = { conversationId: CONV_ID, opId: OP_ID_2, targetOpId: OP_ID, action: 'send_now' };
    await expect(ag.rpc(method, { ...params, text: 'edited' })).rejects.toThrow();
    await expect(ag.rpc(method, { ...params, targetOpId: REV_ID })).rejects.toThrow();
    const pending = ag.rpc(method, params);
    const request = path.join(bridgeDir, 'requests', OP_ID_2 + '.json');
    await expect.poll(() => fs.readFile(request, 'utf8').catch(() => '')).toContain('native_queue_update');
    expect(JSON.parse(await fs.readFile(request, 'utf8'))).toMatchObject({
      ...params, dispatchJournal: 1, revision: OP_ID_2, mode: 'native_queue_update', text: '',
    });
    await fs.writeFile(path.join(bridgeDir, 'receipts', OP_ID_2 + '.json'), JSON.stringify({ opId: OP_ID_2, status: 'applied' }));
    expect(await pending).toEqual({ ...params, status: 'applied' });
    expect(await ag.rpc(method, params)).toEqual({ ...params, status: 'applied' });
    await expect(ag.rpc(method, { ...params, action: 'cancel' })).rejects.toThrow();
  });

  it('supports idempotent HTTPS image upload and resolves imageIds on WS send and control/submit', async () => {
    const nowMs = Date.parse('2026-12-06T05:00:00.000Z');
    const { ag, bridgeDir } = await setupAntigravityFixture(nowMs);
    const app = express();
    app.use('/api/providers/antigravity', express.json({ limit: '2mb' }), ag);
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const upload = async (body: unknown) => fetch(`http://127.0.0.1:${port}/api/providers/antigravity/images/${IMG_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    // First upload -> 201
    const first = await upload({ mimeType: 'image/png', data: SAMPLE_PNG_B64, name: 'pixel.png' });
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ provider: 'antigravity', imageId: IMG_ID, mimeType: 'image/png' });

    // Idempotent duplicate upload -> 200
    const dup = await upload({ mimeType: 'image/png', data: SAMPLE_PNG_B64, name: 'pixel.png' });
    expect(dup.status).toBe(200);

    // Conflicting content for same imageId -> 409
    const conflict = await upload({ mimeType: 'image/png', data: SAMPLE_PNG_B64, name: 'different.png' });
    expect(conflict.status).toBe(409);

    // WS provider/antigravity/send with imageIds resolves the uploaded image onto disk!
    const sendReceipt = await ag.rpc('provider/antigravity/send', {
      conversationId: CONV_ID,
      opId: OP_ID,
      mode: 'idle',
      revision: REV_ID,
      text: 'check image',
      imageIds: [IMG_ID],
    });
    expect(sendReceipt).toMatchObject({ provider: 'antigravity', opId: OP_ID, conversationId: CONV_ID, status: 'pending' });
    const persisted = JSON.parse(await fs.readFile(path.join(bridgeDir, 'requests', `${OP_ID}.json`), 'utf8'));
    expect(persisted.images).toEqual([{ mimeType: 'image/png', data: SAMPLE_PNG_B64, name: 'pixel.png' }]);

    // WS provider/antigravity/operation/get reads the persisted operation!
    const fetched = await ag.rpc('provider/antigravity/operation/get', { opId: OP_ID });
    expect(fetched).toMatchObject({ provider: 'antigravity', opId: OP_ID, status: 'pending' });

    // WS provider/antigravity/control/submit resolves imageIds cleanly!
    const controlReceipt = await ag.rpc('provider/antigravity/control/submit', {
      conversationId: CONV_ID,
      opId: OP_ID_2,
      revision: REV_ID,
      action: 'send_model',
      model: 'gemini-4',
      text: 'switch with image',
      imageIds: [IMG_ID],
    });
    expect(controlReceipt).toMatchObject({ provider: 'antigravity', opId: OP_ID_2, action: 'send_model', status: 'applied' });

    // Missing/expired imageId throws definite 409 image_expired
    await expect(ag.rpc('provider/antigravity/send', {
      conversationId: CONV_ID,
      opId: '88888888-8888-4888-8888-888888888888',
      mode: 'idle',
      revision: REV_ID,
      text: 'missing',
      imageIds: ['99999999-9999-4999-8999-999999999999'],
    })).rejects.toMatchObject({ httpStatus: 409, code: 'image_expired', definite: true });
  });

  it('AntigravityImageStore expires images after TTL', () => {
    let clock = 1_000_000;
    const store = new AntigravityImageStore(() => clock);
    store.put(IMG_ID, { mimeType: 'image/png', data: SAMPLE_PNG_B64 });
    expect(store.resolve([IMG_ID])).toHaveLength(1);
    clock += 31 * 60_000;
    expect(() => store.resolve([IMG_ID])).toThrow(AntigravityImageStoreError);
  });

  it('claudeProvider emits provider/claude/operation/changed and maps handoff conflict to 409 ProviderRpcError', async () => {
    const published: ServerMessage[] = [];
    const stubManager: ClaudeBackend = {
      models: vi.fn(),
      status: vi.fn(),
      projects: vi.fn(),
      list: vi.fn(),
      history: vi.fn(),
      file: vi.fn(),
      create: vi.fn(async () => ({ provider: 'claude', opId: OP_ID, kind: 'create', conversationId: CONV_ID, status: 'applied' })),
      send: vi.fn(async () => ({
        provider: 'claude',
        opId: OP_ID_2,
        kind: 'send',
        conversationId: CONV_ID,
        status: 'failed',
        error: { code: conversationOpenElsewhere, message: '请先关闭桌面端中的这条会话。' },
      })),
      respond: vi.fn(async () => ({ provider: 'claude', opId: OP_ID, kind: 'respond', conversationId: CONV_ID, status: 'applied' })),
      stop: vi.fn(async () => ({ provider: 'claude', opId: OP_ID, kind: 'stop', conversationId: CONV_ID, status: 'applied' })),
      release: vi.fn(async () => ({ provider: 'claude', opId: OP_ID, kind: 'release', conversationId: CONV_ID, status: 'applied' })),
      getOperation: vi.fn(async () => { throw new ClaudeError(503, 'operation_unknown', '待核对'); }),
      close: vi.fn(async () => {}),
    };
    const claude = claudeProvider({
      dataDir: os.tmpdir(),
      publish: msg => published.push(msg),
      manager: stubManager,
    });

    const created = await claude.rpc('provider/claude/create', { opId: OP_ID, projectId: PROJ_ID, text: 'hi' });
    expect(created).toMatchObject({ provider: 'claude', opId: OP_ID, status: 'applied' });
    expect(published.at(-1)).toMatchObject({
      type: 'event',
      method: 'provider/claude/operation/changed',
      params: { provider: 'claude', opId: OP_ID, status: 'applied' },
    });

    await expect(claude.rpc('provider/claude/send', { conversationId: CONV_ID, opId: OP_ID_2, text: 'hi' }))
      .rejects.toMatchObject({ provider: 'claude', httpStatus: 409, code: conversationOpenElsewhere, definite: true });

    await expect(claude.rpc('provider/claude/operation/get', { opId: OP_ID }))
      .rejects.toMatchObject({ provider: 'claude', httpStatus: 503, code: 'operation_unknown', definite: false });
  });
});
