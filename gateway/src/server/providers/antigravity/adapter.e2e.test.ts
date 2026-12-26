import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile, appendFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { expect, it, vi, type TestContext } from 'vitest';
import { apiBoundary } from '../../api-boundary.js';
import { MetadataReader } from '../../bootstrap.js';
import { EphemeralChats } from '../../ephemeral-chats.js';
import { EventJournal } from '../../event-journal.js';
import { assertTrustedOrigin } from '../../origin-policy.js';
import { createPeerHub } from '../../peer-hub.js';
import { QuestionTracker } from '../../question-tracker.js';
import { RecentNotifications } from '../../recent-notifications.js';
import { SessionConnections } from '../../session-connections.js';
import { antigravityRouter } from './index.js';
import { AntigravityControlMock } from './control.js';
import type { HostRequest, OperationStatus } from './operations.js';
import type { AntigravityQuota } from './quota.js';
import type { ProviderConfig } from './state.js';

const mockProjectId = '10000000-0000-4000-8000-000000000001';
const mockChatId = '20000000-0000-4000-8000-000000000001';
const mockOlderChatId = '20000000-0000-4000-8000-000000000002';
const mockUnobservedChatId = '20000000-0000-4000-8000-000000000003';

type EventFields =
  | { kind: 'started' | 'step'; invocation: number }
  | { kind: 'tool'; tool?: 'schedule'; waitSeconds?: number }
  | { kind: 'stopped'; fullyIdle: boolean; terminationReason?: string };

const hour = 60 * 60_000;

// Synthetic host only. The file contract matches the boundaries observed in 2.37;
// neither this fixture nor the gateway test opens a desktop process.
class MockAntigravityHost {
  private clock = Date.now() - hour;
  private boundaries = new Map<string, { id: string; kind: 'started' | 'stopped'; fullyIdle?: boolean }>();
  private stepIndex = new Map<string, number>();
  readonly delivered: HostRequest[] = [];

  constructor(readonly directory: string) {}

  get now() { return this.clock; }
  get configPath() { return path.join(this.directory, 'config.json'); }

  private get transcriptRoot() { return path.join(this.directory, 'transcripts'); }

  advance(ms: number) { this.clock += ms; }
  revision(chatId = mockChatId) { return this.boundaries.get(chatId)?.id; }

  async initialize(withoutConversations = false) {
    for (const subdir of ['workspace', 'requests', 'receipts', 'claims']) {
      await mkdir(path.join(this.directory, subdir));
    }
    const workspace = await realpath(path.join(this.directory, 'workspace'));
    await writeFile(this.configPath, JSON.stringify({
      project: { id: mockProjectId, name: '示例桌面项目', workspace, transcriptRoot: this.transcriptRoot },
      titles: { [mockChatId]: '测试项目验收', [mockOlderChatId]: '较早会话' },
    }));

    if (withoutConversations) return;
    await this.addMessage(mockOlderChatId, 'USER_INPUT', 'USER_EXPLICIT', '<USER_REQUEST>\n只读历史\n</USER_REQUEST>');
    await this.event(mockOlderChatId, { kind: 'stopped', fullyIdle: true });

    await this.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', '最早的问题');
    await this.addMessage(mockChatId, 'SYSTEM_MESSAGE', 'SYSTEM', 'PRIVATE_SYSTEM_MARKER');
    await this.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', '最早的答复');
    await this.addMessage(mockChatId, 'GENERIC', 'MODEL', 'PRIVATE_TOOL_MARKER');
    await this.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', '最近的问题');
    await this.addMessage(mockChatId, 'USER_INPUT', 'SYSTEM_SDK', 'PRIVATE_INJECTION_MARKER');
    await this.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', '最近的答复');
    await this.event(mockChatId, { kind: 'stopped', fullyIdle: true });

    // A transcript by itself is not an observed or authorized chat.
    await this.addMessage(mockUnobservedChatId, 'USER_INPUT', 'USER_EXPLICIT', 'PRIVATE_UNOBSERVED_MARKER');
    await this.heartbeat();
  }

  async heartbeat(transport: 'cmd' | 'native' = 'native', capabilities = {}) {
    await writeFile(path.join(this.directory, 'heartbeat.json'), JSON.stringify({
      at: new Date(this.now).toISOString(),
      idleTransport: transport,
      ...capabilities,
    }));
  }

  async event(conversationId: string, fields: EventFields) {
    this.advance(50);
    const id = randomUUID();
    await appendFile(path.join(this.directory, 'events.jsonl'), JSON.stringify({
      id, conversationId, at: new Date(this.now).toISOString(), ...fields,
    }) + '\n');
    if (fields.kind === 'started' || fields.kind === 'stopped') {
      this.boundaries.set(conversationId, { id, ...fields });
    }
    return id;
  }

  async addMessage(conversationId: string, type: string, source: string, content: string | undefined, model?: string,
    at = new Date(this.now).toISOString()) {
    const directory = path.join(this.transcriptRoot, conversationId, '.system_generated', 'logs');
    await mkdir(directory, { recursive: true });
    const step = this.stepIndex.get(conversationId) ?? 0;
    await appendFile(path.join(directory, 'transcript.jsonl'), JSON.stringify({
      step_index: step, type, source, status: 'DONE', created_at: at, content, model,
    }) + '\n');
    this.stepIndex.set(conversationId, step + 1);
  }

  private async claim(opId: string, mode: HostRequest['mode']) {
    const request = JSON.parse(await readFile(path.join(this.directory, 'requests', opId + '.json'), 'utf8')) as HostRequest;
    if (request.opId !== opId || request.mode !== mode) throw new Error('Mock request shape mismatch');
    try {
      await writeFile(path.join(this.directory, 'claims', opId), '', { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
      throw error;
    }
    return request;
  }

  private async receipt(opId: string, status: OperationStatus) {
    await writeFile(path.join(this.directory, 'receipts', opId + '.json'), JSON.stringify({ opId, status }), {
      flag: 'wx',
    });
  }

  async acceptIdle(opId: string) {
    const request = await this.claim(opId, 'idle');
    if (!request) return;
    const boundary = this.boundaries.get(request.conversationId);
    if (boundary?.kind !== 'stopped' || !boundary.fullyIdle || boundary.id !== request.revision) {
      await this.receipt(opId, 'state_changed');
      return;
    }
    this.delivered.push(request);
    await this.receipt(opId, 'accepted');
    return await this.event(request.conversationId, { kind: 'started', invocation: 0 });
  }

  async observeIdleDelivery(opId: string) {
    const request = this.delivered.find(item => item.opId === opId && item.mode === 'idle');
    if (!request) throw new Error('Mock Sidecar has not accepted this request');
    const timestamp = new Date(this.now).toISOString();
    await this.addMessage(request.conversationId, 'SYSTEM_MESSAGE', 'SYSTEM',
      'PRIVATE_HOST_PREFIX\n<SYSTEM_MESSAGE>\n[Message] timestamp=' + timestamp
      + ' sender=system priority=MESSAGE_PRIORITY_HIGH content=' + request.text + '\n</SYSTEM_MESSAGE>');
  }

  async nextInvocation(opId: string, invocation: number) {
    const request = await this.claim(opId, 'steer');
    if (!request) return;
    const boundary = this.boundaries.get(request.conversationId);
    if (invocation < 1 || boundary?.kind !== 'started' || boundary.id !== request.revision) {
      await this.receipt(opId, 'state_changed');
      return;
    }
    this.delivered.push(request);
    await this.event(request.conversationId, { kind: 'step', invocation });
    await this.addMessage(request.conversationId, 'USER_INPUT', 'SYSTEM_SDK',
      '<USER_REQUEST>\n' + request.text + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nPRIVATE_HOOK_METADATA\n</ADDITIONAL_METADATA>');
    await this.receipt(opId, 'applied');
  }

  async finish(conversationId: string, answer: string) {
    await this.addMessage(conversationId, 'PLANNER_RESPONSE', 'MODEL', answer);
    return await this.event(conversationId, { kind: 'stopped', fullyIdle: true });
  }
}

const base = '/api/providers/antigravity';
const messages = (id = mockChatId) => '/conversations/' + id + '/messages';
const send = (id = mockChatId) => '/conversations/' + id + '/send';
const control = (id = mockChatId) => '/conversations/' + id + '/control';
type Frame = Record<string, unknown> & { params?: Record<string, unknown> };
type SelectFrame = (frame: Frame) => boolean;

async function launch(t: TestContext, configured = true, options: {
  withoutConversations?: boolean;
  readQuota?: (config: ProviderConfig) => Promise<AntigravityQuota | null>;
  controlMock?: AntigravityControlMock;
} = {}) {
  const temporary = await mkdtemp(path.join(tmpdir(), 'deskduo-ag-e2e-'));
  const directory = await realpath(temporary);
  const dataDir = path.join(directory, 'gateway');
  const host = new MockAntigravityHost(path.join(directory, 'antigravity'));
  const stopPolling = new AbortController();
  const connections = new SessionConnections();
  const sockets = new WebSocketServer({ noServer: true });
  const app = express();
  const server = createServer(app);

  t.onTestFinished(async () => {
    stopPolling.abort();
    connections.dispose();
    for (const ws of sockets.clients) ws.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  await mkdir(host.directory);
  await host.initialize(options.withoutConversations);
  vi.stubEnv('DATA_DIR', dataDir);
  vi.stubEnv('LAN_PORT', '');
  // Never read deployment certificates from the developer's .env in this fixture.
  for (const key of ['RELAY_ORIGIN', 'RELAY_CERT_SHA256', 'RELAY_TLS_PORT', 'RELAY_TLS_CERT_FILE', 'RELAY_TLS_KEY_FILE']) {
    vi.stubEnv(key, '');
  }
  vi.resetModules();
  const auth = await import('../../auth.js');
  await auth.setPassword('Synthetic Antigravity gateway fixture');
  const cookie = auth.sessionCookie(auth.issueSession('DeskDuo test device'), false).split(';')[0]!;
  const authorized = (header?: string) => Boolean(auth.readSessionCookie(header));
  const noCodex = vi.fn(async () => { throw new Error('The test does not contact Codex'); });
  const journal = new EventJournal();
  const recent = new RecentNotifications(undefined, undefined, item => peers.broadcast({ type: 'notification.event', item }));
  const peers = createPeerHub({
    codexBridge: { getBinary: () => 'synthetic',
      getStatus: () => 'offline', getPendingServerRequests: () => [], respondToServerRequest: noCodex },
    eventJournal: journal,
    recentNotifications: recent,
    questionTracker: new QuestionTracker(),
    metadataReader: new MetadataReader(noCodex),
    workspaceSnapshots: { action: vi.fn() },
    ephemeralChats: new EphemeralChats(noCodex),
    sessionConnections: connections,
    pushNotifications: { watch: vi.fn() },
    queueDispatcher: { track: vi.fn() },
  });

  let origin: string;
  app.use('/api', apiBoundary((req, res, next) => {
    if (authorized(req.headers.cookie)) next();
    else res.sendStatus(401);
  }));
  app.use(express.json({ limit: '1mb' }));
  app.use(base, antigravityRouter({
    configPath: configured ? host.configPath : '',
    publish(message) {
      recent.observeBroadcast(message);
      peers.broadcast(message);
    },
    onHidden: id => recent.forgetAntigravityConversation(id),
    checkWriteOrigin: (candidate: string | undefined) => assertTrustedOrigin(candidate, [origin]),
    clock: () => host.now,
    signal: stopPolling.signal,
    readQuota: options.readQuota,
    controlMock: options.controlMock,
  }));
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/ws' || !authorized(request.headers.cookie)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, peer => {
      peers.connectClient(peer, () => authorized(request.headers.cookie));
      peer.on('message', raw => void peers.handleClientMessage(peer, raw.toString()));
      peer.once('close', () => peers.disconnectClient(peer));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback address not available');
  origin = 'http://127.0.0.1:' + address.port;
  const socketUrl = new URL('/ws', origin);
  socketUrl.protocol = 'ws:';

  const get = (route: string) => fetch(origin + base + route, { headers: { cookie } });
  const post = (route: string, input: object, requestOrigin = origin) => fetch(origin + base + route, {
    method: 'POST', headers: { cookie, origin: requestOrigin, 'content-type': 'application/json' }, body: JSON.stringify(input),
  });

  async function connect(epoch: string | null = null, after = 0, threadId: string | null = mockChatId) {
    const socket = new WebSocket(socketUrl, { headers: { Cookie: cookie } });
    const frames: Frame[] = [];
    socket.on('message', raw => frames.push(JSON.parse(raw.toString()) as Frame));
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'sync.resume', epoch, after, threadId }));
    const find = async (select: SelectFrame): Promise<Frame> => {
      await expect.poll(() => frames.some(select), { timeout: 3_000 }).toBe(true);
      return frames.find(select)!;
    };
    const ready = await find(frame => frame.type === 'sync.ready');
    const close = async () => { const closed = once(socket, 'close'); socket.close(); await closed; };
    return { ready, frames, find, close };
  }

  async function unauthorizedStatus() {
    const socket = new WebSocket(socketUrl);
    const status = await new Promise<number>((resolve, reject) => {
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      socket.once('error', reject);
    });
    socket.on('error', () => {});
    socket.terminate();
    return status;
  }

  return { origin, host, get, post, connect, unauthorizedStatus, noCodex, journal, recent, stopPolling };
}

async function result(response: Response, status: number) {
  const json = await response.json();
  expect(response.status, JSON.stringify(json)).toBe(status);
  expect(response.headers.get('cache-control')).toContain('no-store');
  return json;
}

it('does not mount the mock conversation controls on the production router', async t => {
  const { get, post, host } = await launch(t);
  const status = await result(await get('/status'), 200);
  expect(status.capabilities).toMatchObject({ setModel: false, approve: false, stop: false });
  expect(status.capabilities).not.toHaveProperty('conversationControl');
  expect((await get(control())).status).toBe(404);
  expect((await post(control(), { opId: randomUUID(), revision: host.revision(), action: 'stop' })).status).toBe(404);
  expect(await readdir(path.join(host.directory, 'requests'))).toEqual([]);
});

it('keeps mock model sends on their authorized idle conversation and deduplicates by exact operation', async t => {
  const controlMock = new AntigravityControlMock();
  const { host, get, post, origin } = await launch(t, true, { controlMock });
  const revision = host.revision()!;
  const model = 'gemini-test-medium';
  const models = [{ id: model, label: '示例 Gemini Medium' }];
  controlMock.set(mockChatId, { revision, models, requests: [], canStop: false });
  expect((await fetch(origin + base + control())).status).toBe(401);
  expect(await result(await get('/status'), 200)).toMatchObject({
    capabilities: { conversationControl: true, setModel: true, approve: true, stop: true },
  });
  expect(await result(await get(control()), 200))
    .toEqual({ provider: 'antigravity', conversationId: mockChatId, revision, models, requests: [], canStop: false });
  await result(await get(control(mockUnobservedChatId)), 404);
  const first = { opId: randomUUID(), revision, action: 'send_model', model, text: '首行\n第二行' };
  await result(await post(control(), first, 'http://untrusted.example'), 403);
  await result(await post(control(), { ...first, revision: randomUUID() }), 409);
  await result(await post(control(), { ...first, model: 'unavailable-model' }), 422);
  const another = { ...first, opId: randomUUID(), text: '竞争请求' };
  const outcomes = await Promise.all([post(control(), first), post(control(), another)]);
  expect(outcomes.map(response => response.status).sort()).toEqual([202, 409]);
  const [accepted, firstReceipt] = outcomes[0]!.status === 202 ? [first, outcomes[0]!] : [another, outcomes[1]!];
  const receipt = await result(firstReceipt, 202);
  expect(receipt).toEqual({ provider: 'antigravity', conversationId: mockChatId,
    opId: accepted.opId, action: 'send_model', status: 'applied' });
  expect(await result(await post(control(), accepted), 202)).toEqual(receipt);
  await result(await post(control(), { ...accepted, text: '不同的内容' }), 409);
  await result(await post(control(mockOlderChatId), accepted), 409);
  const next = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await result(await get(control()), 409);
  controlMock.set(mockChatId, { revision: next, models, requests: [], canStop: true });
  await result(await post(control(), { ...first, revision: next, opId: randomUUID() }), 409);
  expect(await result(await post(control(), accepted), 202)).toEqual(receipt);
  expect(await readdir(path.join(host.directory, 'requests'))).toEqual([]);
});

it('matches the live pending request, validates its answer, and stops only the exact current mock run', async t => {
  const controlMock = new AntigravityControlMock();
  const { host, get, post } = await launch(t, true, { controlMock });
  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  const target = { threadId: mockChatId, turnId: revision };
  const approval = { requestId: 7, method: 'item/commandExecution/requestApproval',
    params: { ...target, availableDecisions: ['accept', 'decline'], command: 'synthetic preview command' } };
  const question = { requestId: 'question-one', method: 'item/tool/requestUserInput',
    params: { ...target, questions: [{ id: 'choice', question: '选择颜色', isMultiSelect: true,
      options: [{ id: 'color-orange', label: '橙色' }, { id: 'color-green', label: '绿色' }] },
      { id: 'detail', question: '补充一句', isOther: true, options: [{ label: '其他' }] }] } };
  controlMock.set(mockChatId, { revision, models: [], requests: [approval, question,
    { ...approval, requestId: 'wrong-target', params: { ...approval.params, threadId: mockOlderChatId } },
    { ...approval, requestId: 'wrong-turn', params: { ...approval.params, turnId: randomUUID() } }], canStop: true });
  const read = () => get(control()).then(response => result(response, 200));
  expect(await read()).toMatchObject({ requests: [approval, question], canStop: true });
  const reply = { opId: randomUUID(), revision, action: 'respond', requestId: approval.requestId, result: { decision: 'accept' } };
  await result(await post(control(), { ...reply, requestId: String(reply.requestId) }), 409);
  await result(await post(control(), { ...reply, requestId: 'wrong-target' }), 409);
  await result(await post(control(), { ...reply, requestId: 'wrong-turn' }), 409);
  await result(await post(control(), { ...reply, result: { decision: 'acceptForSession' } }), 422);
  const approvalReceipt = await result(await post(control(), reply), 202);
  expect(await result(await post(control(), reply), 202)).toEqual(approvalReceipt);
  await result(await post(control(), { ...reply, opId: randomUUID() }), 409);
  const answer = { ...reply, opId: randomUUID(), requestId: question.requestId,
    result: { answers: { choice: { answers: ['color-orange', 'color-green'] }, detail: { answers: ['合成测试'] } } } };
  await result(await post(control(), { ...answer, result: { answers: { choice: { answers: ['橙色'] } } } }), 422);
  await result(await post(control(), { ...answer, result: { answers: { ...answer.result.answers, choice: { answers: ['绿色'] } } } }), 422);
  expect(await result(await post(control(), answer), 202)).toMatchObject({ action: 'respond', status: 'applied' });
  const stop = { opId: randomUUID(), revision, action: 'stop' };
  await result(await post(control(), { ...stop, revision: randomUUID() }), 409);
  await result(await post(control(), { ...stop, cancelAllThreads: true }), 422);
  const stopReceipt = await result(await post(control(), stop), 202);
  expect(await read()).toMatchObject({ requests: [], canStop: false });
  expect(await result(await post(control(), stop), 202)).toEqual(stopReceipt);
  await result(await post(control(), { ...stop, opId: randomUUID() }), 409);
  expect(await readdir(path.join(host.directory, 'requests'))).toEqual([]);
});

function nativeSidecar(host: MockAntigravityHost) {
  const requests = path.join(host.directory, 'requests');
  const waitRequest = async (mode: string, opId?: string) => {
    let request: Record<string, unknown> | undefined;
    await expect.poll(async () => {
      const files = (await readdir(requests)).filter(name => name.endsWith('.json'));
      for (const file of files) {
        const raw = await readFile(path.join(requests, file), 'utf8').catch(() => '{}');
        const row = JSON.parse(raw);
        if (row.mode === mode && (opId === undefined || row.opId === opId)) { request = row; return true; }
      }
      return false;
    }, { timeout: 3000, interval: 20 }).toBe(true);
    return request!;
  };
  const resultFile = async (opId: unknown, data: object) => {
    await writeFile(path.join(host.directory, 'claims', String(opId)), '');
    await writeFile(path.join(host.directory, 'receipts', String(opId) + '.json'), JSON.stringify({ opId, ...data }));
  };
  const state = async (result: object) => {
    const pending = await waitRequest('native_pending');
    await resultFile(pending.opId, { status: 'applied', result });
  };
  return { requests, waitRequest, resultFile, state };
}

it('routes native model changes and scoped interactions through the installed Sidecar contract', async t => {
  const { host, get, post, stopPolling } = await launch(t);
  stopPolling.abort(); // This fixture drives native reads individually.
  host.advance(1000);
  const { installationId, enabledAt } = await enableGlobalCatalogue(host);
  const permit = path.join(host.directory, 'permit.json');
  await writeFile(path.join(host.directory, 'catalog.json'), JSON.stringify({
    installationId, indexing: false, items: [{ id: mockChatId, title: '原对话', updatedAt: enabledAt,
      project: { id: '30677004-e008-4bbb-9155-895e49778185', name: 'DeskDuo-AG-Test' }, hasHistory: true },
    { id: mockOlderChatId, title: '另一对话', updatedAt: enabledAt,
      project: { id: mockProjectId, name: '普通项目' }, hasHistory: true }],
  }));
  await host.heartbeat('native', { nativeControls: 1 });
  const capability = await result(await get('/status'), 200);
  expect(capability.capabilities)
    .toMatchObject({ conversationControl: true, setModel: true, approve: true, stop: true });
  await result(await get(control(mockUnobservedChatId)), 404);
  const { requests, waitRequest, resultFile, state } = nativeSidecar(host);
  expect(await readdir(requests)).toEqual([]);
  const stateToken = 'a'.repeat(64);
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await host.event(mockChatId, { kind: 'tool', tool: 'schedule', waitSeconds: 7200 });
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: false });
  expect(await result(await get(messages()), 200)).toMatchObject({ revision: null, runtime: { waitingKind: 'timer' } });
  const controlRead = get(control());
  const request = await waitRequest('native_models');
  const { opId } = request;
  expect(request).toEqual({ opId, conversationId: mockChatId, mode: 'native_models', revision: opId, text: '',
    createdAt: new Date(host.now).toISOString(), expiresAt: new Date(host.now + 20_000).toISOString() });
  await resultFile(opId, { status: 'applied', result: { models: [
      { id: 'gemini-test-medium', label: '示例 Gemini Medium', stateToken: 'PRIVATE_HOST_MARKER' },
      { id: 'claude-test-medium', label: '示例 Claude Medium' },
    ], otherData: 'PRIVATE_HOST_MARKER'.repeat(300) },
  });
  await state({ runState: 'idle', stateToken, interactions: [], currentModelId: 'gemini-test-medium' });
  const controls = { provider: 'antigravity', conversationId: mockChatId, revision: mockChatId, runState: 'idle', requests: [], canStop: false,
    stateVersion: expect.any(String),
    currentModel: { id: 'gemini-test-medium', label: '示例 Gemini Medium' },
    models: [{ id: 'gemini-test-medium', label: '示例 Gemini Medium' }, { id: 'claude-test-medium', label: '示例 Claude Medium' }] };
  const initial = await result(await controlRead, 200);
  expect(initial).toEqual(controls);
  const statusModels = (await result(await get('/status'), 200)).models;
  expect(statusModels).toEqual(expect.arrayContaining(controls.models));
  expect(JSON.stringify(statusModels)).not.toContain('PRIVATE_HOST_MARKER');
  expect(JSON.stringify(initial)).not.toContain(stateToken);
  await result(await get('/operations/' + opId), 404);
  const send = { opId: randomUUID(), revision: mockChatId, action: 'send_model', stateVersion: initial.stateVersion,
    model: 'claude-test-medium', text: '原对话模型验证码' };
  await result(await post(control(), { ...send, stateVersion: randomUUID() }), 409);
  await result(await post(control(), { ...send, model: 'unlisted-model' }), 422);
  expect(await result(await post(control(), send), 202)).toMatchObject({ opId: send.opId, status: 'pending' });
  expect(await result(await post(control(), send), 202)).toMatchObject({ opId: send.opId, status: 'pending' });
  await result(await post(control(), { ...send, text: '不同文本' }), 409);
  expect(await waitRequest('native_model_send')).toMatchObject({ mode: 'native_model_send', model: send.model,
    opId: send.opId, conversationId: mockChatId, stateToken, text: send.text, revision: send.opId });
  const operation = (id: string, chat = mockChatId) => control(chat) + '/operations/' + id;
  host.advance(1000 - host.now % 1000 + 182);
  const dispatchedAt = new Date(host.now).toISOString();
  await resultFile(send.opId, { status: 'accepted', dispatchedAt });
  expect(await result(await get(operation(send.opId)), 200)).toMatchObject({ status: 'accepted' });
  await result(await get(operation(send.opId, mockOlderChatId)), 404);
  const nativeAt = () => new Date(Math.floor(host.now / 1000) * 1000).toISOString();
  await host.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', '同秒内更早的原生答复', 'gemini-test-medium', nativeAt());
  expect(await result(await get(operation(send.opId)), 200)).toMatchObject({ status: 'accepted' });
  await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', `<USER_REQUEST>\n${send.text}\n</USER_REQUEST>`, undefined, nativeAt());
  expect(await result(await get(operation(send.opId)), 200)).toMatchObject({ status: 'applied' });
  await host.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', undefined, send.model, nativeAt());
  expect(await result(await get(operation(send.opId)), 200)).toMatchObject({ status: 'applied' });

  host.advance(1000);
  const duplicateRead = get(control());
  await state({ runState: 'idle', stateToken: 'd'.repeat(64), interactions: [] });
  const duplicateView = await result(await duplicateRead, 200);
  const duplicate = { ...send, opId: randomUUID(), stateVersion: duplicateView.stateVersion, text: '同一秒两个完全相同的输入' };
  await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', duplicate.text, undefined, nativeAt());
  await host.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', '发送前已存在的原生答复', duplicate.model, nativeAt());
  expect(await result(await post(control(), duplicate), 202)).toMatchObject({ status: 'pending' });
  await resultFile(duplicate.opId, { status: 'accepted', dispatchedAt: new Date(host.now).toISOString() });
  expect(await result(await get(operation(duplicate.opId)), 200)).toMatchObject({ status: 'accepted' });
  await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', duplicate.text, undefined, nativeAt());
  await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', duplicate.text, undefined, nativeAt());
  await host.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', '重复输入后的答复', duplicate.model, nativeAt());
  expect(await result(await get(operation(duplicate.opId)), 200)).toMatchObject({ status: 'applied' });

  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  const questionId = 'b'.repeat(64);
  const approvalId = 'c'.repeat(64);
  const executionId = randomUUID();
  const waiting = { runState: 'running', stateToken, executionId, interactions: [
    { id: questionId, kind: 'ask_question', questions: [{ question: '选颜色', isMultiSelect: false,
      options: [{ id: 'red', text: '红色' }, { id: 'green', text: '绿色' }] }] },
    { id: approvalId, kind: 'run_command', commandLine: 'Write-Output test' },
  ] };
  const ordinaryRead = get(control(mockOlderChatId));
  await state(waiting);
  const ordinary = await result(await ordinaryRead, 200);
  expect(ordinary).toMatchObject({ runState: 'waiting', waitingSummary: '选颜色', canStop: true,
    requests: [{ requestId: questionId, method: 'item/tool/requestUserInput' },
      { requestId: approvalId, method: 'item/commandExecution/requestApproval' }] });
  expect(ordinary).not.toHaveProperty('stopUnavailable');
  const cancel = { opId: randomUUID(), revision: ordinary.revision, stateVersion: ordinary.stateVersion, action: 'stop' };
  await result(await post(control(mockOlderChatId), { ...cancel, stateVersion: randomUUID() }), 409);
  expect(await result(await post(control(mockOlderChatId), cancel), 202)).toMatchObject({ action: 'stop', status: 'pending' });
  expect(await waitRequest('native_cancel', cancel.opId)).toMatchObject({ conversationId: mockOlderChatId, executionId, stateToken });
  await resultFile(cancel.opId, { status: 'accepted', result: { executionId, runState: 'idle' } });
  expect(await result(await get(operation(cancel.opId, mockOlderChatId)), 200)).toMatchObject({ status: 'applied' });
  async function readWaiting() {
    const response = get(control());
    await state(waiting);
    return result(await response, 200);
  }
  const view = await readWaiting();
  expect(view).toMatchObject({ revision, runState: 'waiting', canStop: true,
    requests: [{ requestId: questionId, params: { threadId: mockChatId, turnId: revision } }, { requestId: approvalId }] });
  const answer = { opId: randomUUID(), revision, stateVersion: view.stateVersion, action: 'respond', requestId: questionId,
    result: { answers: { 'question-0': { answers: ['red'] } } } };
  await result(await post(control(), { ...answer, result: { answers: { 'question-0': { answers: ['   '] } } } }), 422);
  await result(await post(control(), { ...answer, result: { answers: { 'question-0': { answers: ['red', '红色'] } } } }), 422);
  expect(await result(await post(control(), answer), 202)).toMatchObject({ action: 'respond', status: 'pending' });
  expect(await waitRequest('native_interact')).toMatchObject({ interactionId: questionId,
    decision: { responses: [{ selectedOptionIds: ['red'] }] } });
  await resultFile(answer.opId, { status: 'accepted', result: { interactionId: questionId, interactionState: 'resolved' } });
  expect(await result(await get(operation(answer.opId)), 200)).toMatchObject({ status: 'applied' });

  const approvalView = await readWaiting();
  const approve = { opId: randomUUID(), revision, stateVersion: approvalView.stateVersion, action: 'respond',
    requestId: approvalId, result: { decision: 'accept' } };
  await result(await post(control(), { ...approve, result: { decision: 'acceptForSession' } }), 422);
  expect(await result(await post(control(), approve), 202)).toMatchObject({ action: 'respond', status: 'pending' });
  expect(await waitRequest('native_interact', approve.opId)).toMatchObject({ interactionId: approvalId, decision: { allow: true } });
  await resultFile(approve.opId, { status: 'accepted', result: { interactionId: approvalId, interactionState: 'resolved' } });
  expect(await result(await get(operation(approve.opId)), 200)).toMatchObject({ status: 'applied' });

  const current = await readWaiting();
  const stop = { opId: randomUUID(), revision, stateVersion: current.stateVersion, action: 'stop' };
  expect(await result(await post(control(), stop), 202)).toMatchObject({ action: 'stop', status: 'pending' });
  expect(await waitRequest('native_cancel', stop.opId)).toMatchObject({ executionId, stateToken });
  await resultFile(stop.opId, { status: 'accepted', result: { executionId, runState: 'cancelling' } });
  const draining = get(operation(stop.opId));
  await state({ runState: 'cancelling', stateToken: null, executionId, interactions: [] });
  expect(await result(await draining, 200)).toMatchObject({ status: 'accepted' });
  const settledWithoutHook = get(operation(stop.opId));
  await state({ runState: 'idle', stateToken, interactions: [] });
  expect(await result(await settledWithoutHook, 200)).toMatchObject({ status: 'applied' });
  await writeFile(permit, JSON.stringify({ scope: 'global', enabledAt, installationId: randomUUID() }));
  await result(await get(control()), 503);
});

it('serves account quota with an authenticated installed enrollment and no conversations', async t => {
  const readQuota = vi.fn<(config: ProviderConfig) => Promise<AntigravityQuota | null>>();
  const { host, get, origin } = await launch(t, true, { withoutConversations: true, readQuota });
  const installationId = randomUUID();
  const enabledAt = new Date(host.now).toISOString();
  const quota = { observedAt: enabledAt, bars: [{ label: 'Gemini', minutes: 300 as const, usedPercent: 42 }] };
  readQuota.mockResolvedValueOnce(quota).mockResolvedValueOnce(null);
  expect(await result(await get('/quota'), 200)).toEqual({ provider: 'antigravity', quota: null });
  expect(readQuota).not.toHaveBeenCalled();
  await writeFile(host.configPath, JSON.stringify({
    mode: 'installed', scope: 'global', enabledAt, installationId, transcriptRoot: path.join(host.directory, 'transcripts'),
  }));
  const permit = path.join(host.directory, 'permit.json');
  await writeFile(permit, JSON.stringify({ scope: 'global', enabledAt, installationId }));
  expect((await fetch(origin + base + '/quota')).status).toBe(401);
  expect(await result(await get('/conversations'), 200)).toMatchObject({ data: [] });
  expect(await result(await get('/quota'), 200)).toEqual({ provider: 'antigravity', quota });
  expect(readQuota).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scope: 'global', installationId }));
  expect(await result(await get('/quota'), 200)).toEqual({ provider: 'antigravity', quota: null });
  await writeFile(permit, JSON.stringify({ scope: 'global', enabledAt, installationId: randomUUID() }));
  expect(await result(await get('/quota'), 503)).toMatchObject({ error: { code: 'provider_unconfigured' } });
  expect(readQuota).toHaveBeenCalledTimes(2);
});

it('requires a real gateway session, projects the observed project and paginates only visible messages', async t => {
  const { origin, host, get, unauthorizedStatus, noCodex } = await launch(t);
  expect((await fetch(origin + base + '/conversations')).status).toBe(401);
  expect(await unauthorizedStatus()).toBe(401);

  expect(await result(await get('/status'), 200)).toEqual({
    commands: expect.arrayContaining([expect.objectContaining({ command: '/compact', kind: 'command' })]),
    provider: 'antigravity', status: 'ready', runningCount: 0,
    capabilities: { queue: true, list: true, history: true, send: true, steer: true, stop: false,
      createConversation: false, setModel: false, approve: false },
  });
  const newest = await result(await get('/conversations?limit=1'), 200);
  expect(newest.data).toEqual([{
    id: mockChatId, title: '测试项目验收', project: { id: mockProjectId, name: '示例桌面项目' },
    status: 'idle', revision: host.revision(), canSteer: false, updatedAt: expect.any(String),
    runtime: { startedAt: null, lastEvent: { kind: 'stopped', at: new Date(host.now).toISOString() } },
    queuedOperation: null, queuedMessages: [], canQueue: false,
  }]);
  const previousChat = await result(await get('/conversations?limit=1&cursor=' + encodeURIComponent(newest.nextCursor)), 200);
  expect(previousChat.data).toMatchObject([{ id: mockOlderChatId }]);
  expect(previousChat.nextCursor).toBeNull();

  const first = await result(await get(messages() + '?limit=2'), 200);
  expect(first).toMatchObject({ provider: 'antigravity', conversationId: mockChatId, status: 'idle' });
  expect(first.items.map(({ id, text }: { id: string; text: string }) => [id, text])).toEqual([
    ['step:4', '最近的问题'], ['step:6', '最近的答复'],
  ]);
  const previous = await result(await get(messages() + '?limit=2&before=' + encodeURIComponent(first.nextCursor)), 200);
  expect(previous.items.map(({ id, text }: { id: string; text: string }) => [id, text])).toEqual([
    ['step:0', '最早的问题'], ['step:2', '最早的答复'],
  ]);
  expect(previous.nextCursor).toBeNull();
  expect(JSON.stringify([first, previous])).not.toContain('PRIVATE_');
  expect((await get(messages(mockUnobservedChatId))).status).toBe(404);
  expect(await result(await get(messages(mockOlderChatId) + '?before=' + encodeURIComponent(first.nextCursor)), 400))
    .toMatchObject({ error: { code: 'invalid_cursor' } });
  expect(noCodex).not.toHaveBeenCalled();
});

it('reconciles an idle native user bubble to applied without exposing metadata', async t => {
  const { host, get, post } = await launch(t);
  await result(await get('/status'), 200);
  const idle = { opId: randomUUID(), mode: 'idle', revision: host.revision()!, text: '原生气泡' };
  await result(await post(send(), idle), 202);
  await host.acceptIdle(idle.opId);
  await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT',
    '<USER_REQUEST>\n原生气泡\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nPRIVATE_METADATA');
  const history = await result(await get(messages()), 200);
  expect(history.items.filter((item: { text: string }) => item.text === idle.text)).toMatchObject([{ kind: 'user' }]);
  expect(JSON.stringify(history)).not.toContain('PRIVATE_METADATA');
});

for (const mode of ['idle', 'send_model']) it('holds a follow-up until the idle revision changes after ' + mode, async t => {
  const controlMock = new AntigravityControlMock();
  const { host, get, post, stopPolling } = await launch(t, true, { controlMock });
  stopPolling.abort();
  const revision = host.revision()!;
  const first = { opId: randomUUID(), revision, text: 'first' };
  if (mode === 'idle') {
    await result(await post(send(), { ...first, mode }), 202);
  } else {
    const model = 'gemini-test-medium';
    controlMock.set(mockChatId, { revision, models: [{ id: model, label: 'Medium' }], requests: [], canStop: false });
    await result(await post(control(), { ...first, action: mode, model }), 202);
  }
  await result(await post('/conversations/' + mockChatId + '/queue', { text: 'second' }), 201);
  expect(await result(await get(messages()), 200)).toMatchObject({
    revision, queuedMessages: [{ status: 'queued', text: 'second' }],
  });
  if (mode === 'idle') await host.acceptIdle(first.opId);
  else await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await result(await get(messages()), 200);
  const next = await host.finish(mockChatId, 'done');
  const page = await result(await get(messages()), 200);
  expect(page).toMatchObject({ revision: next, queuedMessages: [{ status: 'dispatching' }] });
  const file = path.join(host.directory, 'requests', page.queuedMessages[0].opId + '.json');
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ revision: next, text: 'second' });
});

it('releases the idle revision when the direct send fails before starting', async t => {
  const { host, get, post, stopPolling } = await launch(t);
  stopPolling.abort();
  const revision = host.revision()!;
  const opId = randomUUID();
  await result(await post(send(), { opId, revision, mode: 'idle', text: 'first' }), 202);
  await result(await post('/conversations/' + mockChatId + '/queue', { text: 'second' }), 201);
  expect(await result(await get(messages()), 200)).toMatchObject({ queuedMessages: [{ status: 'queued' }] });
  await writeFile(path.join(host.directory, 'receipts', opId + '.json'), JSON.stringify({ opId, status: 'failed' }));
  expect(await result(await get(messages()), 200)).toMatchObject({
    revision, queuedMessages: [{ status: 'dispatching', text: 'second' }],
  });
});

it('uses the warm native host for enqueue without rescanning the heartbeat', async t => {
  const { host, get, post, stopPolling } = await launch(t);
  stopPolling.abort();
  await result(await get('/status'), 200);
  await host.heartbeat('cmd');
  const response = await post('/conversations/' + mockChatId + '/queue', { text: 'follow-up' });
  expect(await result(response, 201)).toMatchObject({ items: [{ text: 'follow-up' }] });
});

it('pushes running transcript growth without another hook', async t => {
  const { host, get, connect } = await launch(t);
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await result(await get('/status'), 200);
  const connection = await connect();
  await host.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', 'reply');
  const growth = (frame: Frame) => frame.method === 'provider/antigravity/conversation/changed'
    && frame.params?.conversationId === mockChatId && frame.params?.historyChanged === true;
  const first = await connection.find(growth);
  host.advance(749);
  await host.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', 'more');
  await result(await get('/status'), 200);
  expect(connection.frames.filter(growth)).toHaveLength(1);
  host.advance(1);
  await connection.find(frame => growth(frame) && frame !== first);
  await connection.close();
});

it('delivers an idle send once and applies a guide to the same running revision with WebSocket replay', async t => {
  const { host, get, post, connect, noCodex, journal } = await launch(t);
  await result(await get('/status'), 200);
  const connection = await connect();
  const idle = { opId: randomUUID(), mode: 'idle', revision: host.revision()!, text: '只回答苹果' };
  const duplicateResponses = await Promise.all([post(send(), idle), post(send(), idle)]);
  for (const res of duplicateResponses) {
    expect(await result(res, 202)).toMatchObject({ opId: idle.opId, conversationId: mockChatId, status: 'pending' });
  }
  expect(await readdir(path.join(host.directory, 'requests'))).toEqual([idle.opId + '.json']);
  expect(await result(await post(send(), { ...idle, text: '不同消息' }), 409))
    .toMatchObject({ error: { code: 'operation_conflict' } });

  const runningRevision = await host.acceptIdle(idle.opId);
  expect(runningRevision).toBeTruthy();
  expect(await host.acceptIdle(idle.opId)).toBeUndefined();
  const running = await connection.find(frame => frame.method === 'provider/antigravity/conversation/changed'
    && frame.params?.conversationId === mockChatId && frame.params?.status === 'running');
  expect(running).toMatchObject({
    type: 'event', provider: 'antigravity', epoch: connection.ready.epoch, sequence: expect.any(Number),
    params: { provider: 'antigravity', revision: runningRevision, canSteer: true, historyChanged: true },
  });
  const accepted = await connection.find(frame => frame.method === 'provider/antigravity/operation/changed'
    && frame.params?.opId === idle.opId && frame.params?.status === 'accepted');
  expect(accepted.params).toMatchObject({ provider: 'antigravity', conversationId: mockChatId, status: 'accepted' });
  expect(await result(await get('/operations/' + idle.opId), 200)).toMatchObject({ status: 'accepted' });
  await host.observeIdleDelivery(idle.opId);
  expect(await result(await get('/operations/' + idle.opId), 200)).toMatchObject({ status: 'applied' });
  const idleApplied = await connection.find(frame => frame.method === 'provider/antigravity/operation/changed'
    && frame.params?.opId === idle.opId && frame.params?.status === 'applied');
  expect(idleApplied.sequence).toBeGreaterThan(accepted.sequence as number);

  expect(await result(await get('/operations/' + idle.opId), 200)).toMatchObject({ status: 'applied' });
  const guide = { opId: randomUUID(), mode: 'steer', revision: runningRevision!, text: '只回答橙子' };
  expect(await result(await post(send(), guide), 202)).toMatchObject({ opId: guide.opId, status: 'pending' });
  await connection.close();
  await host.event(mockChatId, { kind: 'tool' });
  await host.nextInvocation(guide.opId, 1);
  await host.finish(mockChatId, '橙子');

  await expect.poll(async () => (await result(await get('/operations/' + guide.opId), 200)).status).toBe('applied');
  // Wait for the passive poll to append both events while the socket is closed.
  const isFinal = (frame: Frame) => frame.method === 'provider/antigravity/conversation/changed'
    && frame.params?.status === 'idle' && frame.params?.conversationId === mockChatId;
  const isApplied = (frame: Frame) => frame.method === 'provider/antigravity/operation/changed'
    && frame.params?.opId === guide.opId && frame.params?.status === 'applied';
  await expect.poll(() => {
    const replay = journal.resume(idleApplied.epoch as string, idleApplied.sequence as number, new Set())
      .entries.map(entry => JSON.parse(entry.payload) as Frame);
    return replay.some(isFinal) && replay.some(isApplied);
  }, { timeout: 3_000 }).toBe(true);
  const resumed = await connect(idleApplied.epoch as string, idleApplied.sequence as number, null);
  expect(resumed.ready).toMatchObject({ resumed: true, epoch: idleApplied.epoch });
  const final = await resumed.find(isFinal);
  expect(final.sequence).toBeGreaterThan(idleApplied.sequence as number);
  expect(final.params?.revision).not.toBe(runningRevision);
  const applied = await resumed.find(isApplied);
  expect(applied.params).toMatchObject({ status: 'applied', conversationId: mockChatId });
  expect(resumed.frames.indexOf(final)).toBeLessThan(resumed.frames.indexOf(resumed.ready));
  expect(resumed.frames.indexOf(applied)).toBeLessThan(resumed.frames.indexOf(resumed.ready));
  expect(JSON.stringify(resumed.frames)).not.toContain(idle.text);
  expect(JSON.stringify(resumed.frames)).not.toContain(guide.text);
  expect(host.delivered.map(item => [item.conversationId, item.mode, item.revision, item.text])).toEqual([
    [mockChatId, 'idle', idle.revision, '只回答苹果'],
    [mockChatId, 'steer', runningRevision, '只回答橙子'],
  ]);
  const history = await result(await get(messages()), 200);
  expect(history.items.slice(-3)).toMatchObject([
    { kind: 'user', text: idle.text }, { kind: 'user', text: guide.text }, { kind: 'assistant', text: '橙子' },
  ]);
  expect(JSON.stringify(history)).not.toMatch(/PRIVATE_|SYSTEM_MESSAGE|USER_REQUEST/);
  expect(noCodex).not.toHaveBeenCalled();
  await resumed.close();
}, 10_000);

it('rejects legacy batch sends, wrong origins and stale revisions without dispatching them', async t => {
  const { host, get, post } = await launch(t);
  const idle = { opId: randomUUID(), mode: 'idle', revision: host.revision()!, text: '只回答苹果' };
  expect(await result(await post(send(), idle, 'https://other.invalid'), 403))
    .toMatchObject({ error: { code: 'untrusted_origin' } });
  await host.heartbeat('cmd');
  expect(await result(await get('/status'), 200)).toMatchObject({ capabilities: { send: false, steer: true } });
  expect(await result(await post(send(), { ...idle, text: '一行\n两行 & %PATH%' }), 503))
    .toMatchObject({ error: { code: 'native_sender_unavailable' } });
  await host.heartbeat();
  expect(await result(await post(send(mockUnobservedChatId), idle), 404))
    .toMatchObject({ error: { code: 'not_found' } });

  const running = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  expect(await result(await post(send(), idle), 409)).toMatchObject({ error: { code: 'state_changed' } });
  const guide = { opId: randomUUID(), mode: 'steer', revision: running, text: '下一步只回答橙子' };
  await result(await post(send(), guide), 202);
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: false });
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'running', revision: null, canSteer: false });
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await host.nextInvocation(guide.opId, 1);
  expect(await result(await get('/operations/' + guide.opId), 200)).toMatchObject({ status: 'state_changed' });
  expect(await result(await post(send(), { ...guide, opId: randomUUID() }), 409))
    .toMatchObject({ error: { code: 'state_changed' } });
  expect(await result(await post('/conversations/' + mockChatId + '/stop', {}), 501))
    .toMatchObject({ error: { code: 'unsupported' } });
  expect(host.delivered).toEqual([]);
  expect(await readdir(path.join(host.directory, 'requests'))).toEqual([guide.opId + '.json']);
});

it('stores native multiline messages byte-for-byte through HTTP and bounds oversized input', async t => {
  const { host, post } = await launch(t);
  const opId = randomUUID();
  const text = '只回复：“好” 😀\r\n第二行 "quote" %PATH% & | < > ^\n保留空格  ';
  const request = { opId, mode: 'idle', revision: host.revision(), text };
  expect(await result(await post(send(), request), 202)).toMatchObject({ status: 'pending' });
  const payload = JSON.parse(await readFile(path.join(host.directory, 'requests', opId + '.json'), 'utf8'));
  expect(Buffer.from(payload.text, 'utf8').equals(Buffer.from(text, 'utf8'))).toBe(true);
  await result(await post(send(), { ...request, opId: randomUUID(), text: '长'.repeat(32_768) }), 422);
});

it('advertises queue and cooperative stop separately, validates both and exposes scoped native usage', async t => {
  const { host, connect, get, post } = await launch(t);
  await host.heartbeat('native', { queue: true, stopNext: true });
  expect(await result(await get('/status'), 200)).toMatchObject({
    capabilities: { queue: true, stopNext: true, stop: false },
  });
  const connection = await connect();
  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  const createdAt = new Date(host.now).toISOString();
  const expiresAt = new Date(host.now + 30 * 60_000).toISOString();
  const queue = { opId: randomUUID(), mode: 'queue', revision, text: '本轮结束后继续。' };
  const outcomes = await Promise.all([
    post(send(), queue), post(send(), { ...queue, opId: randomUUID() }),
  ]);
  expect(outcomes.map(response => response.status).sort()).toEqual([202, 409]);
  const accepted = await outcomes.find(response => response.status === 202)!.json();
  expect(accepted).toMatchObject({ mode: 'queue', status: 'pending', conversationId: mockChatId, revision, createdAt, expiresAt });
  expect(accepted).not.toHaveProperty('text');
  const queuedOperation = { opId: accepted.opId, revision, createdAt, expiresAt, status: 'pending' };
  const snapshot = await result(await get(messages()), 200);
  expect(snapshot.queuedOperation).toEqual(queuedOperation);
  expect(snapshot.canQueue).toBe(true);
  expect(JSON.stringify(snapshot)).not.toContain(queue.text);
  const rowEvent = await connection.find(frame => frame.method === 'provider/antigravity/conversation/changed' &&
    frame.params?.conversationId === mockChatId && (frame.params.queuedOperation as { opId?: string } | null)?.opId === accepted.opId);
  expect(rowEvent.params?.queuedOperation).toEqual(queuedOperation);
  const listing = await result(await get('/conversations'), 200);
  expect(listing.data.find((row: { id: string }) => row.id === mockChatId)?.queuedOperation).toEqual(queuedOperation);
  expect(listing.data.find((row: { id: string }) => row.id === mockOlderChatId)?.queuedOperation).toBeNull();
  const stopPath = '/conversations/' + mockChatId + '/stop';
  await result(await post(stopPath, {}), 501);
  await result(await post(stopPath, { how: 'next_invocation', opId: randomUUID(), revision: randomUUID() }), 409);
  expect(await result(await post(stopPath, { how: 'next_invocation', opId: randomUUID(), revision }), 202))
    .toMatchObject({ mode: 'stop_next', status: 'pending' });
  expect(await result(await get('/conversations/' + mockChatId + '/usage'), 200))
    .toMatchObject({ provider: 'antigravity', conversationId: mockChatId, contextUsage: null, quota: null });
  await result(await get('/conversations/' + mockUnobservedChatId + '/usage'), 404);
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: false });
  expect(await result(await get(messages()), 200)).toMatchObject({ queuedOperation });
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'running', queuedOperation });
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'idle', queuedOperation });
  await writeFile(path.join(host.directory, 'receipts', accepted.opId + '.json'),
    JSON.stringify({ opId: accepted.opId, status: 'accepted' }));
  expect(await result(await get(messages()), 200)).toMatchObject({ queuedOperation: null });
  expect(await result(await get('/operations/' + accepted.opId), 200))
    .toMatchObject({ status: 'accepted', revision, createdAt, expiresAt });
  await connection.find(frame => frame.method === 'provider/antigravity/conversation/changed' &&
    frame.params?.conversationId === mockChatId && frame.params?.status === 'idle' && frame.params?.queuedOperation === null);
  await connection.close();
});

it('recovers the persisted queue and preserves newer scoped Hook metadata after a late older row', async t => {
  const { host, get } = await launch(t);
  await host.heartbeat('native', { queue: true });
  const oldTime = new Date(host.now).toISOString();
  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  const startedAt = new Date(host.now).toISOString();
  await host.event(mockChatId, { kind: 'tool' });
  const toolAt = new Date(host.now).toISOString();
  const opId = randomUUID();
  const expiresAt = new Date(host.now + 900).toISOString();
  await writeFile(path.join(host.directory, 'requests', opId + '.json'),
    JSON.stringify({ opId, conversationId: mockChatId, mode: 'queue', revision, createdAt: startedAt, expiresAt, text: 'PRIVATE_QUEUE_MARKER' }));
  await appendFile(path.join(host.directory, 'events.jsonl'), JSON.stringify({
    id: randomUUID(), conversationId: mockChatId, at: oldTime, kind: 'stopped', fullyIdle: true,
    command: 'PRIVATE_TOOL_COMMAND',
  }) + '\n');
  const page = await result(await get(messages()), 200);
  expect(page).toMatchObject({ status: 'running', revision, runtime: { startedAt, lastEvent: { kind: 'tool', at: toolAt } },
    queuedOperation: { opId, revision, createdAt: startedAt, expiresAt, status: 'pending' } });
  expect(JSON.stringify(page)).not.toMatch(/PRIVATE_QUEUE_MARKER|PRIVATE_TOOL_COMMAND/);
  host.advance(1_000);
  expect(await result(await get(messages()), 200)).toMatchObject({ queuedOperation: null, status: 'running' });
  expect(await result(await get('/operations/' + opId), 200))
    .toMatchObject({ status: 'unknown', revision, expiresAt });
});

it('presents an attached history as idle without inventing an idle write revision', async t => {
  const { host, get, post } = await launch(t);
  await host.heartbeat('cmd', { attachHistory: true });
  expect(await result(await get('/status'), 200)).toMatchObject({ capabilities: { attachHistory: true } });
  const request = { conversationId: mockUnobservedChatId, opId: randomUUID() };
  expect(await result(await post('/conversations/attach', request), 202)).toMatchObject({ mode: 'attach', status: 'pending' });
  await result(await get(messages(mockUnobservedChatId)), 404);
  await appendFile(path.join(host.directory, 'events.jsonl'), JSON.stringify({
    id: randomUUID(), conversationId: mockUnobservedChatId, at: new Date(host.now).toISOString(), kind: 'attached',
  }) + '\n');
  await result(await get(messages(mockUnobservedChatId)), 200).then(page => {
    expect(page).toMatchObject({ status: 'idle', revision: null, canSteer: false });
  });
  await result(await post(send(mockUnobservedChatId),
    { opId: randomUUID(), mode: 'idle', revision: randomUUID(), text: '不能猜会话状态' }), 409);
});

it('revokes installed history and ignores pre-enrollment execution state', async t => {
  const { host, get, post } = await launch(t);
  const before = host.revision();
  host.advance(1_000);
  const enabledAt = new Date(host.now).toISOString();
  const installationId = randomUUID();
  const baseline = JSON.parse(await readFile(host.configPath, 'utf8'));
  await writeFile(host.configPath, JSON.stringify({ ...baseline, mode: 'installed', enabledAt, installationId }));
  await result(await get(messages()), 503);
  const permit = path.join(host.directory, 'permit.json');
  await writeFile(permit, JSON.stringify({ projectId: mockProjectId, installationId, enabledAt }));
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'idle', revision: null, runtime: null, queuedOperation: null });
  await result(await post(send(), { opId: randomUUID(), mode: 'idle', revision: before, text: '旧状态' }), 409);
  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: false });
  expect(await result(await get(messages()), 200)).not.toHaveProperty('completion');
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  expect(await result(await get(messages()), 200)).toMatchObject({ completion: { revision, outcome: 'finished' } });
  await writeFile(permit, JSON.stringify({ projectId: mockProjectId, installationId: randomUUID(), enabledAt }));
  await result(await get(messages()), 503);
});

it('lists all verified projects in global mode and routes native sends only to catalogued chats', async t => {
  const { host, get, post, connect } = await launch(t);
  const prior = JSON.parse(await readFile(host.configPath, 'utf8'));
  const installationId = randomUUID();
  host.advance(1_000);
  const enabledAt = new Date(host.now).toISOString();
  await writeFile(host.configPath, JSON.stringify({
    scope: 'global', mode: 'installed', installationId, enabledAt, transcriptRoot: prior.project.transcriptRoot,
  }));
  const permit = path.join(host.directory, 'permit.json');
  const scope = { installationId, enabledAt, scope: 'global' };
  await writeFile(permit, JSON.stringify(scope));
  const otherProject = { id: randomUUID(), name: '另一个项目', workspace: path.join(host.directory, 'other') };
  const knownProject = { id: mockProjectId, name: '原工作区', workspace: prior.project.workspace };
  const updatedAt = new Date(host.now).toISOString();
  const catalogue = {
    installationId, indexing: false, items: [
      { id: mockChatId, project: knownProject, title: '<USER_REQUEST> 原工作区会话</USER_REQUEST>', hasHistory: true, updatedAt },
      { id: mockOlderChatId, project: otherProject, hasHistory: true, updatedAt },
      { id: randomUUID(), project: { id: 'antigravity-unassigned', name: '未分组' }, hasHistory: false, updatedAt },
    ],
  };
  const catalogueFile = path.join(host.directory, 'catalog.json');
  await writeFile(catalogueFile, JSON.stringify(catalogue));
  expect(await result(await get('/status'), 200)).toMatchObject({
    scope: 'global', indexing: false, capabilities: { nativeSend: true },
  });
  const list = await result(await get('/conversations'), 200);
  expect(list.data.map((row: { project: { name: string } }) => row.project.name).sort())
    .toEqual(['原工作区', '另一个项目', '未分组'].sort());
  expect(list.data.map((row: { title: string }) => row.title).sort())
    .toEqual(['原工作区会话', '只读历史', 'Antigravity 会话'].sort());
  const connection = await connect();
  catalogue.items[1]!.title = '桌面重命名后的会话';
  await writeFile(catalogueFile, JSON.stringify(catalogue));
  await connection.find(frame => frame.method === 'provider/antigravity/catalogue/changed');
  const renamed = await result(await get('/conversations'), 200);
  expect(renamed.data).toContainEqual(expect.objectContaining({ id: mockOlderChatId, title: '桌面重命名后的会话' }));
  await connection.close();
  expect(await result(await get(messages(mockOlderChatId)), 200))
    .toMatchObject({ status: 'idle', revision: null, nativeRevision: mockOlderChatId, hasHistory: true });
  await result(await get(messages(mockUnobservedChatId)), 404);
  await result(await post(send(mockUnobservedChatId),
    { opId: randomUUID(), mode: 'native', revision: mockUnobservedChatId, text: '不能读写未登记会话' }), 404);
  const opId = randomUUID();
  expect(await result(await post(send(mockOlderChatId), {
    opId, mode: 'native', revision: mockOlderChatId, text: '继续原会话',
  }), 202)).toMatchObject({ opId, mode: 'native', conversationId: mockOlderChatId });
  await host.event(mockOlderChatId, { kind: 'started', invocation: 0 });
  await result(await post(send(mockOlderChatId), {
    opId: randomUUID(), mode: 'native', revision: mockOlderChatId, text: '旧状态',
  }), 409);
  await host.event(mockOlderChatId, { kind: 'stopped', fullyIdle: false });
  expect(await result(await get(messages(mockOlderChatId)), 200))
    .toMatchObject({ status: 'running', nativeRevision: null, revision: null, canSteer: false });
  await result(await post(send(mockOlderChatId), {
    opId: randomUUID(), mode: 'native', revision: mockOlderChatId, text: '后台任务仍在进行',
  }), 409);
  host.advance(361 * 60_000);
  await host.heartbeat();
  const expired = await result(await get(messages(mockOlderChatId)), 200);
  expect(expired).toMatchObject({ status: 'idle', nativeRevision: null, revision: null, canSteer: false });
  expect(expired).not.toHaveProperty('completion');
  await result(await post(send(mockOlderChatId), {
    opId: randomUUID(), mode: 'native', revision: mockOlderChatId, text: '长时间没有活动',
  }), 409);
  const stop = await host.event(mockOlderChatId, { kind: 'stopped', fullyIdle: true });
  expect(await result(await post(send(mockOlderChatId), {
    opId: randomUUID(), mode: 'idle', revision: stop, text: '已确认空闲',
  }), 202)).toMatchObject({ mode: 'idle' });
  await writeFile(permit, JSON.stringify({ ...scope, installationId: randomUUID() }));
  await result(await get('/conversations'), 503);
});

it('creates once in a verified global project and confirms only an actual new conversation ID', async t => {
  const { host, get, post, connect } = await launch(t);
  const prior = JSON.parse(await readFile(host.configPath, 'utf8'));
  const installationId = randomUUID();
  const enabledAt = new Date(host.now).toISOString();
  await writeFile(host.configPath, JSON.stringify({
    scope: 'global', mode: 'installed', installationId, enabledAt, transcriptRoot: prior.project.transcriptRoot,
  }));
  await writeFile(path.join(host.directory, 'permit.json'), JSON.stringify({ scope: 'global', installationId, enabledAt }));
  const route = `/projects/${mockProjectId}/conversations`;
  const opId = randomUUID();
  const draft = { opId, text: '只回复：好\n测试', model: 'claude-sonnet-5-5-medium' };
  await result(await post(route, draft), 503);
  await host.heartbeat('native', { createConversation: true,
    createProjects: [{ id: '00000000-0000-0000-0000-000000000000', name: '默认（不归属项目）' },
      { id: mockProjectId, name: '没有旧会话的项目' }, { id: 'invalid', name: '隐藏' }] });
  expect(await result(await get('/status'), 200)).toMatchObject({ capabilities: { createConversation: true } });
  expect(await result(await get('/projects'), 200)).toEqual({ provider: 'antigravity',
    data: [{ id: '00000000-0000-0000-0000-000000000000', name: '默认（不归属项目）' },
      { id: mockProjectId, name: '没有旧会话的项目' }] });
  await result(await post(`/projects/${randomUUID()}/conversations`, draft), 404);
  await result(await post(route, draft, 'https://untrusted.example'), 403);
  await result(await post(route, { ...draft, model: 'invalid model' }), 422);

  const replies = await Promise.all([post(route, { opId, text: draft.text }), post(route, draft)]);
  for (const reply of replies) {
    expect(await result(reply, 202)).toMatchObject({ opId, mode: 'create', projectId: mockProjectId,
      conversationId: null, status: 'pending' });
  }
  const requests = path.join(host.directory, 'requests');
  expect(await readdir(requests)).toEqual([`${opId}.json`]);
  expect(JSON.parse(await readFile(path.join(requests, `${opId}.json`), 'utf8')))
    .toMatchObject({ ...draft, conversationId: mockProjectId, revision: opId, mode: 'create' });
  await result(await post(route, { ...draft, text: '新的文案' }), 409);
  const connection = await connect();
  const createdConversationId = randomUUID();
  await writeFile(path.join(host.directory, 'receipts', `${opId}.json`),
    JSON.stringify({ opId, status: 'applied', createdConversationId }));
  const update = await connection.find(frame => frame.method === 'provider/antigravity/operation/changed'
    && frame.params?.opId === opId);
  await connection.find(frame => frame.method === 'provider/antigravity/catalogue/changed'
    && frame.params?.indexing === false && Number(frame.sequence) > Number(update.sequence));
  expect(update.params).toMatchObject({ status: 'applied', projectId: mockProjectId, conversationId: createdConversationId });
  expect(await result(await get(`/operations/${opId}`), 200)).toMatchObject({ status: 'applied', conversationId: createdConversationId });
  await connection.close();
});

it('exposes offline and unconfigured states without dispatching unknown operations', async t => {
  const { get } = await launch(t, false);
  expect(await result(await get('/status'), 200)).toEqual({
    commands: expect.arrayContaining([expect.objectContaining({ command: '/compact', kind: 'command' })]),
    provider: 'antigravity', status: 'unconfigured', runningCount: 0,
    capabilities: { list: false, history: false, send: false, steer: false, stop: false,
      createConversation: false, setModel: false, approve: false },
  });
});

it('keeps history readable offline and leaves an expired unconfirmed send in unknown state', async t => {
  const { host, get, post } = await launch(t);
  const idle = { opId: randomUUID(), mode: 'idle', revision: host.revision(), text: '简短回复' };
  await result(await post(send(), idle), 202);
  host.advance(60_000);
  expect(await result(await get('/status'), 200)).toMatchObject({
    status: 'offline', capabilities: { list: true, history: true, send: false, steer: false },
  });
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'idle', revision: null, canSteer: false });
  expect(await result(await get('/operations/' + idle.opId), 200)).toMatchObject({ status: 'unknown' });
  expect(await result(await post(send(), { ...idle, opId: randomUUID() }), 503))
    .toMatchObject({ error: { code: 'provider_offline' } });
  expect(host.delivered).toEqual([]);
});

it('restores an unexpired timer after an intervening turn', async t => {
  const { host, get } = await launch(t);
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await host.event(mockChatId, { kind: 'tool', tool: 'schedule', waitSeconds: 14400 });
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: false });
  host.advance(1000);
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  expect((await result(await get(messages()), 200)).runtime).not.toHaveProperty('waitingKind');
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: false });
  host.advance(3 * hour);
  await host.heartbeat();
  expect(await result(await get(messages()), 200)).toMatchObject({
    status: 'running', revision: null, runtime: { waitingKind: 'timer' } });
});

it('keeps a two-hour timer running until the resumed invocation fully stops', async t => {
  const { host, get, connect } = await launch(t);
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  const startedAt = new Date(host.now).toISOString();
  await host.event(mockChatId, { kind: 'tool', tool: 'schedule', waitSeconds: 7200 });
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: false, terminationReason: 'NO_TOOL_CALL' });
  const stoppedAt = host.now;
  for (const elapsed of [20_000, 30 * 60_000, 2 * hour]) {
    host.advance(stoppedAt + elapsed - host.now);
    await host.heartbeat();
    const running = await result(await get(messages()), 200);
    expect(running).toMatchObject({ status: 'running', revision: null, canSteer: false,
      runtime: { startedAt, waitingKind: 'timer', lastEvent: { kind: 'stopped' } } });
    expect(running).not.toHaveProperty('completion');
    const listing = await result(await get('/conversations'), 200);
    expect(listing.data.find((row: { id: string }) => row.id === mockChatId))
      .toMatchObject({ status: 'running', runtime: { waitingKind: 'timer' } });
  }
  const connection = await connect();
  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  const completion = { revision, endedAt: new Date(host.now).toISOString(), outcome: 'finished' };
  const idle = await result(await get(messages()), 200);
  expect(idle).toMatchObject({ status: 'idle', completion });
  expect(idle.runtime).not.toHaveProperty('waitingKind');
  const changed = await connection.find(frame => frame.method === 'provider/antigravity/conversation/changed'
    && frame.params?.conversationId === mockChatId && !!frame.params.completion);
  expect(changed.params).toMatchObject({ status: 'idle', completion });
  await connection.close();
});

it('extends a long timer through its five-minute grace period and then expires silently', async t => {
  const { host, get } = await launch(t);
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await host.event(mockChatId, { kind: 'tool', tool: 'schedule', waitSeconds: 25200 });
  const deadline = host.now + 7 * hour + 5 * 60_000;
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: false });
  host.advance(deadline - host.now);
  await host.heartbeat();
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'running' });
  host.advance(1);
  const expired = await result(await get(messages()), 200);
  expect(expired.status).toBe('idle');
  expect(expired).not.toHaveProperty('completion');
});

it('publishes a delayed completion even if heartbeat expiry already made the conversation appear idle', async t => {
  const { host, get, connect } = await launch(t);
  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: false, terminationReason: 'ERROR' });
  host.advance(16_000);
  const idle = await result(await get(messages()), 200);
  expect(idle.status).toBe('idle');
  expect(idle).not.toHaveProperty('completion');
  const connection = await connect();
  host.advance(5_000);
  await host.heartbeat();
  const background = await result(await get(messages()), 200);
  expect(background).toMatchObject({ status: 'running', runtime: { waitingKind: 'background' } });
  expect(background).not.toHaveProperty('completion');
  await host.event(mockChatId, { kind: 'stopped', fullyIdle: true, terminationReason: 'ERROR' });
  await result(await get(messages()), 200);
  const changed = await connection.find(frame => frame.method === 'provider/antigravity/conversation/changed'
    && frame.params?.conversationId === mockChatId && !!frame.params.completion);
  expect(changed.params).toMatchObject({ status: 'idle', completion: { revision, outcome: 'failed' }, historyChanged: true });
  await connection.close();
});

it('pushes a quiet idle status when an observed execution goes stale and rejects its old write revision', async t => {
  const { host, connect, get, post } = await launch(t);
  await result(await get('/status'), 200);
  const connection = await connect();
  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  await host.heartbeat('native', { queue: true, stopNext: true });
  expect(await result(await get(messages()), 200))
    .toMatchObject({ status: 'running', revision, canSteer: true, canQueue: true, canStopNext: true });
  host.advance(14 * 60_000);
  await host.event(mockChatId, { kind: 'tool' });
  await host.heartbeat('native', { queue: true, stopNext: true });
  host.advance(2 * 60_000);
  await host.heartbeat('native', { queue: true, stopNext: true });
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'running', revision });
  host.advance(44 * 60_000);
  await host.heartbeat('native', { queue: true, stopNext: true });
  const expired = await connection.find(frame => frame.method === 'provider/antigravity/conversation/changed'
    && frame.params?.conversationId === mockChatId && frame.params?.status === 'idle');
  expect(expired.params).toMatchObject({ revision: null, canSteer: false, canQueue: false, canStopNext: false,
    runtime: { startedAt: null, lastEvent: { kind: 'tool' } },
    historyChanged: false });
  expect(await result(await post(send(), { opId: randomUUID(), mode: 'queue', revision, text: '旧轮次不能再提交' }), 409))
    .toMatchObject({ error: { code: 'state_changed' } });
  expect(await readdir(path.join(host.directory, 'requests'))).toEqual([]);
  await connection.close();
});

async function enableGlobalCatalogue(host: MockAntigravityHost) {
  const installationId = randomUUID();
  const enabledAt = new Date(host.now).toISOString();
  const permit = { scope: 'global', installationId, enabledAt };
  await writeFile(host.configPath, JSON.stringify({ ...permit, mode: 'installed',
    transcriptRoot: path.join(host.directory, 'transcripts') }));
  await writeFile(path.join(host.directory, 'permit.json'), JSON.stringify(permit));
  return permit;
}

async function installNativeCatalogue(host: MockAntigravityHost, rows: Array<[string, string]>) {
  const { installationId, enabledAt } = await enableGlobalCatalogue(host);
  const items = rows.map(([id, title]) => ({ id, title, updatedAt: enabledAt,
    project: { id: mockProjectId, name: '普通项目' }, hasHistory: true }));
  await writeFile(path.join(host.directory, 'catalog.json'), JSON.stringify({ installationId, items }));
  await host.heartbeat('native', { nativeControls: 1 });
  return nativeSidecar(host);
}

it('notifies without an open chat, shares pending reads with control and clears waits on the next control read', async t => {
  const { host, get, post, connect, recent } = await launch(t);
  const { requests, waitRequest, resultFile, state } = await installNativeCatalogue(host, [[mockChatId, '原对话']]);
  const socket = await connect(null, 0, null);
  await result(await get('/status'), 200);
  expect(await readdir(requests)).toEqual([]);
  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  const id = 'b'.repeat(64);
  const summary = 'Allow download from http://127.0.0.1:48498?';
  const browser = { id, kind: 'desktop_approval', fromSubagent: true, summary: ' \n' + summary + '\0 ', raw: 'PRIVATE' };
  const waiting = { runState: 'running', interactions: [], waitingApprovals: [browser, browser, { id: 'invalid' }] };
  await state(waiting); // Only the background timer can have submitted this read.
  const changed = (frame: Frame) => frame.method === 'provider/antigravity/conversation/changed'
    && frame.params?.conversationId === mockChatId;
  const shown = await socket.find(frame => changed(frame) && frame.params?.status === 'waiting');
  expect(shown.params).toMatchObject({ status: 'waiting', canQueue: true, historyChanged: false });
  expect(shown.params?.pendingApprovals).toEqual([{ id, summary }]);
  const notification = { id: 'antigravity-approval:' + mockChatId + ':' + id, provider: 'antigravity',
    conversationId: mockChatId, kind: 'approval', title: '原对话', revision: id };
  expect(await socket.find(frame => frame.type === 'notification.event')).toMatchObject({ item: notification });
  expect(recent.list()).toMatchObject({ activeCount: 2, items: [notification] });
  expect(JSON.stringify(recent.list())).not.toContain(summary);
  expect((await result(await get('/conversations'), 200)).data).toMatchObject([{ status: 'waiting', pendingApprovals: [{ id, summary }] }]);
  host.advance(2999);
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'waiting', canQueue: true });
  expect(await readdir(requests)).toEqual([]);
  host.advance(1);
  const probe = await waitRequest('native_pending');
  const read = get(control());
  const models = await waitRequest('native_models');
  await resultFile(models.opId, { status: 'applied', result: { models: [{ id: 'demo', label: 'Demo' }] } });
  expect((await readdir(requests)).sort()).toEqual([models.opId + '.json', probe.opId + '.json'].sort());
  await resultFile(probe.opId, { status: 'applied', result: waiting });
  const snapshot = await result(await read, 200);
  expect(snapshot).toMatchObject({ revision, waitingSummary: summary, runState: 'waiting', requests: [], canStop: false,
    stopUnavailable: 'native_turn_unconfirmed' });
  await result(await post(control(), { opId: randomUUID(), action: 'stop', revision, stateVersion: snapshot.stateVersion }), 409);
  expect(JSON.stringify(snapshot)).not.toContain('PRIVATE');
  await result(await post(control(), { opId: randomUUID(), action: 'respond', requestId: id, revision,
    stateVersion: snapshot.stateVersion, result: { decision: 'accept' } }), 409);
  const clear = get(control());
  await state({ runState: 'running', interactions: [] });
  expect(await result(await clear, 200)).not.toHaveProperty('waitingSummary');
  await socket.find(frame => changed(frame) && frame.params?.status === 'running' && frame.params.historyChanged === false);
  expect(recent.list()).toMatchObject({ activeCount: 1, items: [] });
  expect(socket.frames.filter(frame => frame.type === 'notification.event')).toHaveLength(1);
  expect(socket.frames.filter(frame => changed(frame) && frame.params?.status === 'waiting')).toHaveLength(1);
  await socket.close();
});

it('projects ordinary one-time grants, rejects persistent grants and syncs actionable IDs without a background poll', async t => {
  const { host, get, post, recent, stopPolling } = await launch(t);
  stopPolling.abort();
  const { waitRequest, resultFile, state } = await installNativeCatalogue(host, [[mockChatId, '原对话']]);
  const revision = await host.event(mockChatId, { kind: 'started', invocation: 0 });
  const permission = 'a'.repeat(64), file = 'b'.repeat(64), command = 'c'.repeat(64);
  const request = get(control());
  const models = await waitRequest('native_models');
  await resultFile(models.opId, { status: 'applied', result: { models: [{ id: 'demo', label: 'Demo' }] } });
  await state({ runState: 'running', stateToken: 'd'.repeat(64), interactions: [
    { id: permission, kind: 'permission', action: 'read_file', target: 'test', description: ' Read\na file ', canAllow: true },
    { id: file, kind: 'file_permission', action: 'file_access', target: 'file:///C:/Example', canAllow: false },
    { id: command, kind: 'run_command', commandLine: 'echo ' + 'x'.repeat(300) },
  ], waitingApprovals: [{ id: permission, summary: 'duplicate' }] });
  const snapshot = await result(await request, 200);
  expect(snapshot).toMatchObject({ revision, waitingSummary: 'Read a file', runState: 'waiting', canStop: true,
    requests: [
      { requestId: permission, method: 'item/permissions/requestApproval', params: { availableDecisions: ['decline', 'accept'] } },
      { requestId: file, method: 'item/permissions/requestApproval', params: { permissionKind: 'file', availableDecisions: ['decline'] } },
      { requestId: command, method: 'item/commandExecution/requestApproval' },
    ] });
  expect(recent.list().items.map(item => item.revision)).toEqual([permission, file, command]);
  const page = await result(await get(messages()), 200);
  expect(page.pendingApprovals).toEqual([{ id: permission, summary: 'Read a file' }, { id: file, summary: 'file:///C:/Example' },
    { id: command, summary: 'echo ' + 'x'.repeat(155) }]);
  const reply = { opId: randomUUID(), action: 'respond', requestId: permission, revision,
    stateVersion: snapshot.stateVersion, result: { decision: 'accept' } };
  await result(await post(control(), { ...reply, result: { decision: 'acceptForSession' } }), 422);
  await result(await post(control(), { ...reply, requestId: file }), 422);
  await result(await post(control(), reply), 202);
  expect(await waitRequest('native_interact')).toMatchObject({ interactionId: permission, decision: { allow: true } });
  await host.finish(mockChatId, '完成');
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'idle' });
  expect(recent.list()).toMatchObject({ activeCount: 0, items: [{ kind: 'completed' }] });
});

it('retains waits on a failed probe, reports changed IDs while waiting and forgets the old installation', async t => {
  const { host, get, connect, recent } = await launch(t);
  const { requests, waitRequest, resultFile, state } = await installNativeCatalogue(host, [[mockChatId, '原对话']]);
  const socket = await connect();
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  const first = 'a'.repeat(64), second = 'b'.repeat(64);
  const report = async (id: string) => {
    await state({ runState: 'running', interactions: [], waitingApprovals: [{ id }] });
    await socket.find(frame => frame.params?.status === 'waiting' &&
      Array.isArray(frame.params.pendingApprovals) && frame.params.pendingApprovals[0]?.id === id);
    expect(recent.list().items).toMatchObject([{ revision: id, kind: 'approval' }]);
  };
  await report(first);
  host.advance(3000);
  const failed = await waitRequest('native_pending');
  expect(failed.healthProbe).toBe(true);
  await resultFile(failed.opId, { status: 'failed' });
  await expect.poll(() => readdir(requests)).toEqual([]);
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'waiting', pendingApprovals: [{ id: first }] });
  host.advance(3000);
  await report(second);
  expect(socket.frames.filter(frame => frame.params?.status === 'waiting')).toHaveLength(2);
  await installNativeCatalogue(host, [[mockChatId, '新对话']]);
  await expect.poll(async () => (await result(await get(messages()), 200)).status).toBe('idle');
  expect(recent.list()).toMatchObject({ activeCount: 0, items: [] });
  await socket.close();
});

it.for(['主对话', '[Claude] parent'])('pins a waiting side under %s and inherits the parent mute policy', async (parent, t) => {
  const { host, get, connect, recent } = await launch(t);
  const side = randomUUID();
  for (let i = 0; i < 8; i++) await host.addMessage(side, 'GENERIC', 'MODEL', 'step');
  await host.addMessage(side, 'USER_INPUT', 'USER_EXPLICIT', '下载文件');
  const { state } = await installNativeCatalogue(host, [[mockChatId, parent], [mockOlderChatId, '其他'], [side, '']]);
  const socket = await connect();
  await host.event(mockOlderChatId, { kind: 'stopped', fullyIdle: true });
  await host.event(side, { kind: 'started', invocation: 0 });
  const approval = { id: 'd'.repeat(64), summary: 'Allow download?' };
  await state({ runState: 'running', interactions: [], waitingApprovals: [approval] });
  const event = await socket.find(frame => frame.params?.conversationId === side && frame.params?.status === 'waiting');
  expect(event.params).toMatchObject({ isSide: true, parentId: mockChatId, title: '侧边 · 下载文件' });
  const list = await result(await get('/conversations?limit=1'), 200);
  expect(list.data).toMatchObject([{ id: mockOlderChatId }, { id: mockChatId, status: 'idle',
    sideConversations: [{ id: side, status: 'waiting', pendingApprovals: [approval] }] }]);
  if (parent.startsWith('[Claude]')) {
    expect(event.params?.suppressNotification).toBe(true);
    expect(recent.list()).toMatchObject({ activeCount: 0, items: [] });
  } else {
    expect(recent.list().items).toMatchObject([{ title: '侧边 · 下载文件', conversationId: side, kind: 'approval' }]);
  }
  host.advance(3000);
  await state({ runState: 'running', interactions: [], waitingApprovals: [] });
  await socket.find(frame => frame.params?.conversationId === side && frame.params?.status === 'running' && frame.params.historyChanged === false);
  expect(recent.list().items).toEqual([]);
  await socket.close();
});

it('drops an in-flight approval when a blank running conversation receives its first worker dispatch', async t => {
  const { host, get, connect, recent } = await launch(t);
  const id = randomUUID();
  const { requests, waitRequest, resultFile } = await installNativeCatalogue(host, [[id, '']]);
  const socket = await connect();
  expect((await result(await get('/conversations'), 200)).data).toMatchObject([{ id }]);
  await host.event(id, { kind: 'started', invocation: 0 });
  const pending = await waitRequest('native_pending');
  const changed = (frame: Frame) => frame.method === 'provider/antigravity/conversation/changed' && frame.params?.conversationId === id;
  await socket.find(changed);
  await host.addMessage(id, 'SYSTEM_MESSAGE', 'SYSTEM', '<SYSTEM_MESSAGE>\n[Message] sender=' + randomUUID());
  await expect.poll(async () => (await result(await get('/status'), 200)).runningCount).toBe(0);
  await resultFile(pending.opId, { status: 'applied', result: { runState: 'running', interactions: [],
    waitingApprovals: [{ id: 'c'.repeat(64) }] } });
  await expect.poll(() => readdir(requests)).toEqual([]);
  expect(await result(await get('/conversations'), 200)).toMatchObject({ data: [], nextCursor: null });
  expect(socket.frames.filter(changed)).toHaveLength(1);
  expect(recent.list()).toMatchObject({ activeCount: 0, items: [] });
  await socket.close();
});

it('probes the six most recent visible runs serially, discards a late result and does no idle reads', async t => {
  const { host, get, recent } = await launch(t);
  const ids = Array.from({ length: 7 }, () => randomUUID());
  const worker = randomUUID(), verifier = randomUUID();
  // The two newest runs must not consume any of the six probe slots.
  await host.heartbeat();
  const { installationId, enabledAt } = await enableGlobalCatalogue(host);
  await host.addMessage(worker, 'SYSTEM_MESSAGE', 'SYSTEM', '<SYSTEM_MESSAGE>\n[Message] sender=' + randomUUID());
  for (const id of [...ids, worker, verifier]) await host.event(id, { kind: 'started', invocation: 0 });
  const items = ids.map(id => ({ id, title: '运行', updatedAt: enabledAt, project: { id: mockProjectId, name: '普通项目' } }));
  await writeFile(path.join(host.directory, 'catalog.json'), JSON.stringify({ installationId,
    items: [...items, { ...items[0], id: worker, title: '' }, { ...items[0], id: verifier, title: 'Swarm test (Verifier gemini-carbon)' }] }));
  const { requests, waitRequest, resultFile } = nativeSidecar(host);
  await host.heartbeat('native', { nativeControls: 1 });
  for (const id of ids.slice(1).reverse()) {
    const pending = await waitRequest('native_pending');
    expect(pending.conversationId).toBe(id);
    expect(await readdir(requests)).toEqual([pending.opId + '.json']);
    if (id === ids.at(-1)) {
      await host.event(id, { kind: 'stopped', fullyIdle: true });
      await result(await get('/status'), 200);
    }
    await resultFile(pending.opId, { status: 'applied', result: { runState: 'running', interactions: [],
      waitingApprovals: id === ids.at(-1) ? [{ id: 'e'.repeat(64) }] : [] } });
    await expect.poll(async () => (await readdir(requests)).includes(pending.opId + '.json'), { interval: 15 }).toBe(false);
  }
  expect(recent.list().items.some(item => item.kind === 'approval')).toBe(false);
  await result(await get('/status'), 200);
  expect(await readdir(requests)).toEqual([]);
  for (const id of ids.slice(0, -1)) await host.event(id, { kind: 'stopped', fullyIdle: true });
  host.advance(3000);
  expect(await result(await get('/status'), 200)).toMatchObject({ runningCount: 0 });
  expect(await readdir(requests)).toEqual([]);
});

it.for([
  { parent: '主对话', label: '问题', title: '侧边 · 问题', muted: false, running: true },
  { parent: '主对话', label: '稍后写入', title: '侧边 · 稍后写入', muted: false, running: true, delayed: true },
  { parent: '主对话', label: '侧边 · 已有前缀', title: '侧边 · 已有前缀', muted: false },
  { parent: '主对话', label: 'Swarm task', title: '侧边 · Swarm task', muted: true },
  { parent: '[Claude] review', label: '问题', title: '侧边 · 问题', muted: true },
  { parent: '清单中的主对话', label: '问题', title: '侧边 · 问题', muted: true, listed: true },
])('routes a new side completion for $parent / $label across catalogue updates', async (example, t) => {
  const { host, get, post, connect, recent, stopPolling } = await launch(t);
  stopPolling.abort(); // Drive each refresh explicitly, including runs that finish between polls.
  const { installationId, enabledAt } = await enableGlobalCatalogue(host);
  vi.stubEnv('LOCALAPPDATA', host.directory);
  if (example.listed) {
    await mkdir(path.join(host.directory, 'DeskDuo'));
    await writeFile(path.join(host.directory, 'DeskDuo', 'collab-thread-ids.jsonl'),
      JSON.stringify({ provider: 'antigravity', id: mockChatId }));
  }
  const catalogue = path.join(host.directory, 'catalog.json');
  const parent = { id: mockChatId, title: example.parent, project: { id: mockProjectId, name: 'Demo' },
    updatedAt: enabledAt, hasHistory: true };
  await writeFile(catalogue, JSON.stringify({ installationId, items: [parent] }));
  await result(await get('/conversations'), 200);
  const connection = await connect();
  const id = randomUUID();
  const side = { ...parent, id, title: '', hasHistory: Boolean(example.delayed) };
  await writeFile(catalogue, JSON.stringify({ installationId, items: [parent, side] }));
  const revision = await host.event(id, { kind: 'started', invocation: 0 });
  const changed = (frame: Frame) => frame.method === 'provider/antigravity/conversation/changed' && frame.params?.conversationId === id;
  const metadata = { isSide: true, parentId: mockChatId, title: example.title };
  if (example.delayed) {
    await result(await get('/status'), 200);
    expect((await connection.find(changed)).params).not.toHaveProperty('isSide');
  }
  for (let i = 0; i < 8; i++) await host.addMessage(id, 'GENERIC', 'MODEL', 'step');
  await host.addMessage(id, 'USER_INPUT', 'USER_EXPLICIT', example.label);
  if (example.running) {
    await result(await get('/status'), 200);
    const running = await connection.find(frame => changed(frame) && frame.params?.isSide === true);
    expect(running.params).toMatchObject({ ...metadata, status: 'running' });
    expect(recent.list().activeCount).toBe(1);
    await result(await post('/conversations/' + id + '/queue', { text: '继续' }), 201);
  }
  await host.finish(id, '答复');
  await result(await get('/status'), 200);
  const completion = await connection.find(frame => changed(frame) && !!frame.params?.completion);
  expect(completion.params).toMatchObject({ ...metadata, status: 'idle', completion: { revision } });
  expect(recent.list().activeCount).toBe(0);
  if (example.muted) {
    expect(completion.params?.suppressNotification).toBe(true);
    expect(recent.list().items).toEqual([]);
  } else {
    expect(completion.params).not.toHaveProperty('suppressNotification');
    const item = { provider: 'antigravity', conversationId: id, revision, title: example.title, kind: 'completed' };
    expect(recent.list().items).toMatchObject([item]);
    expect(await connection.find(frame => frame.type === 'notification.event')).toMatchObject({ item });
  }
  await connection.close();
});

it('excludes Swarm workers before counting, pinning and paging, keeping a controller and its running /btw', async t => {
  const { host, get, stopPolling } = await launch(t);
  stopPolling.abort();
  const { installationId } = await enableGlobalCatalogue(host);
  const worker = randomUUID(), verifier = randomUUID(), neon = randomUUID(), side = randomUUID();
  const blank = randomUUID(), normal = randomUUID(), last = randomUUID();
  const controller = 'IDEA-R8前置底座-顶会源码协议与35篇文献精读（蜂群）';
  const dispatch = '<SYSTEM_MESSAGE>\n[Message] priority=HIGH sender=' + randomUUID() + '\n</SYSTEM_MESSAGE>';
  await host.addMessage(worker, 'SYSTEM_MESSAGE', 'SYSTEM', dispatch);
  await host.addMessage(side, 'SYSTEM_MESSAGE', 'SYSTEM', dispatch);
  for (let i = 1; i < 8; i++) await host.addMessage(side, 'GENERIC', 'MODEL', 'step');
  await host.addMessage(side, 'USER_INPUT', 'USER_EXPLICIT', '侧边问题');
  function row(id: string, title: string, hasHistory = true) {
    host.advance(10);
    return { id, title, hasHistory, project: { id: mockProjectId, name: 'Demo' }, updatedAt: new Date(host.now).toISOString() };
  }
  const items = [row(mockChatId, controller), row(last, '最后一条'), row(mockOlderChatId, '普通会话'),
    row(normal, '另一条会话'), row(verifier, 'Swarm animal-motor-cross-idea-r7 (Verifier gemini-carbon)'),
    row(blank, '', false), row(neon, 'Swarm plan-a-poisson-multinomial (gemini-neon)'), row(worker, ''), row(side, '')];
  await writeFile(path.join(host.directory, 'catalog.json'), JSON.stringify({ installationId, items }));
  for (const id of [worker, neon]) await host.event(id, { kind: 'started', invocation: 0 });
  // The first status read has no list index to rely on.
  expect(await result(await get('/status'), 200)).toMatchObject({ runningCount: 0 });
  await host.event(side, { kind: 'started', invocation: 0 });
  expect(await result(await get('/status'), 200)).toMatchObject({ runningCount: 1 });
  const page = await result(await get('/conversations?limit=2'), 200);
  expect(page.data).toMatchObject([{ id: blank, title: 'Antigravity 会话' }, { id: normal }, {
    id: mockChatId, title: controller, sideConversations: [{ id: side, title: '侧边问题', status: 'running' }],
  }]);
  expect(JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString())).toMatchObject({ id: normal });
  const more = await result(await get('/conversations?limit=2&cursor=' + page.nextCursor), 200);
  expect(more).toMatchObject({ data: [{ id: mockOlderChatId }, { id: last }], nextCursor: null });
});

it('never publishes worker starts, updates or completions, even before the list or catalogue history flag', async t => {
  const { host, get, connect, recent, stopPolling } = await launch(t);
  stopPolling.abort();
  const { installationId, enabledAt } = await enableGlobalCatalogue(host);
  const project = { id: mockProjectId, name: 'Demo' };
  const parent = { id: mockChatId, title: '主控（蜂群）', project, updatedAt: enabledAt };
  const catalogue = path.join(host.directory, 'catalog.json');
  await writeFile(catalogue, JSON.stringify({ installationId, items: [parent] }));
  await result(await get('/status'), 200);
  const socket = await connect();
  const worker = randomUUID(), harness = randomUUID();
  await host.addMessage(worker, 'SYSTEM_MESSAGE', 'SYSTEM', '<SYSTEM_MESSAGE>\n[Message] sender=' + randomUUID());
  await writeFile(catalogue, JSON.stringify({ installationId, items: [
    { ...parent, id: worker, title: '', hasHistory: false }, { ...parent, id: harness, title: 'Swarm demo (gemini-neon)' }, parent,
  ] }));
  for (const id of [worker, harness]) await host.event(id, { kind: 'started', invocation: 0 });
  expect(await result(await get('/status'), 200)).toMatchObject({ runningCount: 0 });
  await host.addMessage(worker, 'GENERIC', 'MODEL', 'step');
  await host.event(worker, { kind: 'step', invocation: 1 });
  await result(await get('/status'), 200);
  for (const id of [worker, harness]) await host.finish(id, '工作结束');
  await host.event(mockChatId, { kind: 'started', invocation: 0 });
  expect(await result(await get('/status'), 200)).toMatchObject({ runningCount: 1 });
  const changed = (frame: Frame) => frame.method === 'provider/antigravity/conversation/changed';
  await socket.find(frame => changed(frame) && frame.params?.conversationId === mockChatId);
  expect(socket.frames.filter(changed).map(frame => frame.params?.conversationId)).toEqual([mockChatId]);
  expect(recent.list()).toMatchObject({ activeCount: 1, items: [] });
  await socket.close();
});

it('groups only native side histories and keeps direct reads and sends on their own IDs', async t => {
  const { host, get, post } = await launch(t);
  const { installationId, enabledAt } = await enableGlobalCatalogue(host);
  const side = randomUUID(), saved = randomUUID(), orphan = randomUUID();
  const items = [];
  for (const [id, title, step] of [[mockChatId, '主对话', 6], [side, '', 8], [saved, '[↳ 主对话] 已保存', 8],
    [orphan, '', 20]] as const) {
    items.push({ id, title, project: { id: mockProjectId, name: 'Demo' }, updatedAt: enabledAt, hasHistory: true });
    if (id === mockChatId) continue;
    for (let i = 0; i < step; i++) await host.addMessage(id, 'GENERIC', 'MODEL', 'step');
    await host.addMessage(id, 'USER_INPUT', 'USER_EXPLICIT', '<USER_REQUEST>\n问题\n</USER_REQUEST>');
  }
  await writeFile(path.join(host.directory, 'catalog.json'), JSON.stringify({ installationId, items }));
  const revision = await host.event(side, { kind: 'stopped', fullyIdle: true });
  await host.heartbeat();
  const list = await result(await get('/conversations'), 200);
  expect(list.data).toHaveLength(3);
  const summary = { id: side, title: '问题', status: 'idle', hasHistory: true };
  expect(list.data).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: mockChatId, sideConversations: [expect.objectContaining(summary)] }),
    expect.objectContaining({ id: saved, title: '[↳ 主对话] 已保存' }), expect.objectContaining({ id: orphan }),
  ]));
  expect(await result(await get(messages()), 200)).toMatchObject({
    sideContext: { isSide: false, sideConversations: [summary] } });
  expect(await result(await get(messages(side)), 200)).toMatchObject({ conversationId: side,
    sideContext: { isSide: true, parentId: mockChatId, parentTitle: '主对话', sideConversations: [summary] } });
  await result(await post(send(side), { opId: randomUUID(), mode: 'idle', revision, text: '继续' }), 202);
});
