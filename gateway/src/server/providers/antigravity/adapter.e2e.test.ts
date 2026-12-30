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
  | { kind: 'tool' }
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
    at = new Date(this.now).toISOString(), media?: Array<{ mime_type: string; uri: string }>) {
    const directory = path.join(this.transcriptRoot, conversationId, '.system_generated', 'logs');
    await mkdir(directory, { recursive: true });
    const step = this.stepIndex.get(conversationId) ?? 0;
    await appendFile(path.join(directory, 'transcript.jsonl'), JSON.stringify({
      step_index: step, type, source, status: 'DONE', created_at: at, content, model, ...(media ? { media } : {}),
    }) + '\n');
    this.stepIndex.set(conversationId, step + 1);
    return step;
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
  vi.resetModules();
  const auth = await import('../../auth.js');
  await auth.setPassword('Synthetic Antigravity gateway fixture');
  const cookie = auth.sessionCookie(auth.issueSession('DeskDuo test device'), false).split(';')[0]!;
  const authorized = (header?: string) => Boolean(auth.readSessionCookie(header));
  const noCodex = vi.fn(async () => { throw new Error('The test does not contact Codex'); });
  const journal = new EventJournal();
  const peers = createPeerHub({
    codexBridge: { getBinary: () => 'synthetic',
      getStatus: () => 'offline', getPendingServerRequests: () => [], respondToServerRequest: noCodex },
    eventJournal: journal,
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
  app.use(base, express.json({ limit: '2mb' }), antigravityRouter({
    configPath: configured ? host.configPath : '',
    publish: peers.broadcast,
    checkWriteOrigin: (candidate: string | undefined) => assertTrustedOrigin(candidate, [origin]),
    clock: () => host.now,
    signal: stopPolling.signal,
    readQuota: options.readQuota,
    controlMock: options.controlMock,
  }));
  app.use(express.json({ limit: '1mb' }));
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
  for (let attempt = 0; ; attempt++) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Loopback address not available');
    origin = 'http://127.0.0.1:' + address.port;
    try {
      // An OS-assigned port on Windows can be on Fetch's prohibited-port list.
      await fetch(origin, { method: 'HEAD', headers: { connection: 'close' } });
      break;
    } catch (error) {
      if (attempt >= 7 || !(error instanceof Error) || !(error.cause instanceof Error) || error.cause.message !== 'bad port') throw error;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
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

  return { origin, host, get, post, connect, unauthorizedStatus, noCodex, journal };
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

it('routes native model changes and scoped interactions through the installed Sidecar contract', async t => {
  const { host, get, post } = await launch(t);
  host.advance(1000);
  const installationId = randomUUID();
  const enabledAt = new Date(host.now).toISOString();
  await writeFile(host.configPath, JSON.stringify({
    mode: 'installed', scope: 'global', enabledAt, installationId, transcriptRoot: path.join(host.directory, 'transcripts'),
  }));
  const permit = path.join(host.directory, 'permit.json');
  await writeFile(permit, JSON.stringify({ scope: 'global', enabledAt, installationId }));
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
  const requests = path.join(host.directory, 'requests');
  expect(await readdir(requests)).toEqual([]);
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
    }).toBe(true);
    return request!;
  };
  const resultFile = async (opId: unknown, data: object) => {
    await writeFile(path.join(host.directory, 'claims', String(opId)), '');
    await writeFile(path.join(host.directory, 'receipts', String(opId) + '.json'), JSON.stringify({ opId, ...data }));
  };
  const stateToken = 'a'.repeat(64);
  const state = async (result: object) => {
    const pending = await waitRequest('native_pending');
    await resultFile(pending.opId, { status: 'applied', result });
  };
  const controlRead = get(control());
  const request = await waitRequest('native_models');
  const { opId } = request;
  expect(request).toEqual({ opId, conversationId: mockChatId, mode: 'native_models', revision: opId, text: '',
    createdAt: enabledAt, expiresAt: new Date(host.now + 20_000).toISOString() });
  await resultFile(opId, { status: 'applied', result: { models: [
      { id: 'gemini-test-medium', label: '示例 Gemini Medium', stateToken: 'PRIVATE_HOST_MARKER' },
      { id: 'claude-test-medium', label: '示例 Claude Medium' },
    ], otherData: 'PRIVATE_HOST_MARKER'.repeat(300) },
  });
  await state({ runState: 'idle', stateToken, interactions: [], currentModelId: 'gemini-test-medium' });
  const controls = { provider: 'antigravity', conversationId: mockChatId, revision: mockChatId, runState: 'idle', requests: [], canStop: false, canSendModel: true,
    stateVersion: expect.any(String),
    currentModel: { id: 'gemini-test-medium', label: '示例 Gemini Medium' },
    models: [{ id: 'gemini-test-medium', label: '示例 Gemini Medium' }, { id: 'claude-test-medium', label: '示例 Claude Medium' }] };
  const initial = await result(await controlRead, 200);
  expect(initial).toEqual(controls);
  expect(JSON.stringify(initial)).not.toContain(stateToken);
  const requestedUsage = get('/conversations/' + mockChatId + '/usage?context=1');
  const contextRequest = await waitRequest('native_context');
  await resultFile(contextRequest.opId, { status: 'applied', result: {
    contextUsage: { used: 24000, max: 160000, diagnostic: 'PRIVATE_HOST_MARKER' },
  } });
  const usageWithContext = await result(await requestedUsage, 200);
  expect(usageWithContext.contextUsage).toEqual({ used: 24000, max: 160000, percent: 15, estimated: true });
  expect(JSON.stringify(usageWithContext)).not.toContain('PRIVATE_HOST_MARKER');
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
  await host.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', '同秒内更早的原生答复', send.model, nativeAt());
  expect(await result(await get(operation(send.opId)), 200)).toMatchObject({ status: 'accepted' });
  await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', `<USER_REQUEST>\n${send.text}\n</USER_REQUEST>`, undefined, nativeAt());
  expect(await result(await get(operation(send.opId)), 200)).toMatchObject({ status: 'applied' });
  expect(JSON.parse(await readFile(path.join(host.directory, 'receipts', send.opId + '.json'), 'utf8'))).toMatchObject({
    opId: send.opId, status: 'applied', dispatchedAt,
  });
  await host.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', undefined, send.model, nativeAt());
  expect(await result(await get(operation(send.opId)), 200)).toMatchObject({ status: 'applied' });

  host.advance(1000);
  const wrongModelRead = get(control());
  await state({ runState: 'idle', stateToken: 'f'.repeat(64), interactions: [] });
  const wrongModelView = await result(await wrongModelRead, 200);
  const wrongModelSend = { ...send, opId: randomUUID(), stateVersion: wrongModelView.stateVersion, text: '模型冲突时不误判成功' };
  expect(await result(await post(control(), wrongModelSend), 202)).toMatchObject({ status: 'pending' });
  await waitRequest('native_model_send', wrongModelSend.opId);
  await resultFile(wrongModelSend.opId, { status: 'accepted', dispatchedAt: new Date(host.now).toISOString() });
  await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', wrongModelSend.text, undefined, nativeAt());
  await host.addMessage(mockChatId, 'PLANNER_RESPONSE', 'MODEL', '错误模型的回复', 'gemini-test-medium', nativeAt());
  expect(await result(await get(operation(wrongModelSend.opId)), 200)).toMatchObject({ status: 'accepted' });
  expect(JSON.parse(await readFile(path.join(host.directory, 'receipts', wrongModelSend.opId + '.json'), 'utf8'))).toMatchObject({
    opId: wrongModelSend.opId, status: 'accepted',
  });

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
  expect(await result(await get(operation(duplicate.opId)), 200)).toMatchObject({ status: 'accepted' });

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
  expect(ordinary).toMatchObject({ runState: 'waiting', canStop: true,
    requests: [{ requestId: questionId, method: 'item/tool/requestUserInput' }, { requestId: approvalId, method: 'item/commandExecution/requestApproval' }] });
  const ordinaryStop = { opId: randomUUID(), revision: ordinary.revision, stateVersion: ordinary.stateVersion, action: 'stop' };
  expect(await result(await post(control(mockOlderChatId), ordinaryStop), 202))
    .toMatchObject({ action: 'stop', status: 'pending' });
  expect(await waitRequest('native_cancel', ordinaryStop.opId)).toMatchObject({ conversationId: mockOlderChatId, stateToken });
  await resultFile(ordinaryStop.opId, { status: 'accepted', result: { executionId, runState: 'idle' } });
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
  await result(await post(control(), { ...answer, result: { answers: { 'question-0': { answers: ['红色'] } } } }), 422);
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
  expect(JSON.parse(await readFile(path.join(host.directory, 'receipts', stop.opId + '.json'), 'utf8'))).toMatchObject({
    opId: stop.opId, status: 'applied', result: { executionId, runState: 'cancelling' },
  });

  // Background execution permits additional input but is never a foreground stop target.
  const bgBoundary = await host.event(mockChatId, { kind: 'stopped', fullyIdle: false });
  const bgRunningRead = get(control());
  const queuedId = randomUUID();
  await state({ runState: 'running', stateToken: '1'.repeat(64), backgroundRevision: bgBoundary, interactions: [],
    waitingDelivery: [{ opId: queuedId, preview: '测试', hasImages: false, messageId: 'PRIVATE_HOST_MARKER' }, { opId: 'invalid' }] });
  const bgRunningView = await result(await bgRunningRead, 200);
  expect(bgRunningView).toMatchObject({
    revision: bgBoundary, runState: 'running', canStop: false, stopUnavailable: 'background_only', canSendModel: true,
  });
  expect(bgRunningView.waitingDelivery).toEqual([{ opId: queuedId, preview: '测试', hasImages: false }]);
  const bgOpId = randomUUID();
  await result(await post(control(), {
    opId: bgOpId, revision: bgBoundary, stateVersion: bgRunningView.stateVersion,
    action: 'send_model', model: 'claude-test-medium', text: '在后台任务运行时补充指令',
  }), 202);
  expect(await waitRequest('native_model_send', bgOpId)).toMatchObject({ stateToken: '1'.repeat(64) });
  await resultFile(bgOpId, { status: 'failed' });

  const bgIdleRead = get(control());
  await state({ runState: 'idle', stateToken: '2'.repeat(64), interactions: [] });
  const bgIdleView = await result(await bgIdleRead, 200);
  expect(bgIdleView).toMatchObject({
    revision: bgBoundary, runState: 'idle', canStop: false, stopUnavailable: 'background_only', canSendModel: true,
  });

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
    provider: 'antigravity', status: 'ready',
    conversationCount: 2, runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0,
    activityVersion: '0000000000000000',
    capabilities: { list: true, history: true, send: true, steer: true, stop: false,
      createConversation: false, setModel: false, approve: false },
  });
  const newest = await result(await get('/conversations?limit=1'), 200);
  expect(newest.data).toEqual([{
    id: mockChatId, title: '测试项目验收', project: { id: mockProjectId, name: '示例桌面项目' },
    status: 'idle', revision: host.revision(), canSteer: false, updatedAt: expect.any(String),
    backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null,
    runtime: { startedAt: null, lastEvent: { kind: 'stopped', at: new Date(host.now).toISOString() } },
    queuedOperation: null,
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
  expect(await result(await get(messages()), 200)).toMatchObject({ status: 'idle', backgroundRunning: true, revision: null, canSteer: false });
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
  const background = await host.event(mockOlderChatId, { kind: 'stopped', fullyIdle: false });
  expect(await result(await get(messages(mockOlderChatId)), 200))
    .toMatchObject({ status: 'idle', backgroundRunning: true, nativeRevision: null, revision: null, canSteer: false });
  await host.heartbeat('native', { backgroundSend: 1 });
  expect(await result(await get(messages(mockOlderChatId)), 200))
    .toMatchObject({ status: 'idle', backgroundRunning: true, nativeRevision: null, revision: background, canSteer: false });
  await result(await post(send(mockOlderChatId), {
    opId: randomUUID(), mode: 'idle', revision: background, text: '后台仍在跑，开始新的消息',
  }), 202);
  await result(await post(send(mockOlderChatId), {
    opId: randomUUID(), mode: 'native', revision: mockOlderChatId, text: '后台任务仍在进行',
  }), 409);
  host.advance(16 * 60_000);
  await host.heartbeat();
  expect(await result(await get(messages(mockOlderChatId)), 200))
    .toMatchObject({ status: 'idle', nativeRevision: null, revision: null, canSteer: false });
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
    createProjects: [{ id: mockProjectId, name: '没有旧会话的项目' }, { id: 'invalid', name: '隐藏' }] });
  expect(await result(await get('/status'), 200)).toMatchObject({ capabilities: { createConversation: true } });
  expect(await result(await get('/projects'), 200)).toEqual({ provider: 'antigravity',
    data: [{ id: mockProjectId, name: '没有旧会话的项目' }] });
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
  expect(update.params).toMatchObject({ status: 'applied', projectId: mockProjectId, conversationId: createdConversationId });
  expect(await result(await get(`/operations/${opId}`), 200)).toMatchObject({ status: 'applied', conversationId: createdConversationId });
  await connection.close();
});

it('exposes offline and unconfigured states without dispatching unknown operations', async t => {
  const { get } = await launch(t, false);
  expect(await result(await get('/status'), 200)).toEqual({
    provider: 'antigravity', status: 'unconfigured',
    conversationCount: 0, runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0,
    activityVersion: '0000000000000000',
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
  host.advance(14 * 60_000);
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

it('cleans read-only dispatch journals and keeps /usage non-blocking with stale-while-revalidate and a 1.5s cold bound', async t => {
  const { host, get } = await launch(t);
  host.advance(1000);
  const installationId = randomUUID();
  const enabledAt = new Date(host.now).toISOString();
  await writeFile(host.configPath, JSON.stringify({
    mode: 'installed', scope: 'global', enabledAt, installationId, transcriptRoot: path.join(host.directory, 'transcripts'),
  }));
  await writeFile(path.join(host.directory, 'permit.json'), JSON.stringify({ scope: 'global', enabledAt, installationId }));
  await writeFile(path.join(host.directory, 'catalog.json'), JSON.stringify({
    installationId, indexing: false, items: [
      { id: mockChatId, title: '主会话', updatedAt: enabledAt, project: { id: mockProjectId, name: '项目' }, hasHistory: true },
      { id: mockOlderChatId, title: '冷会话', updatedAt: enabledAt, project: { id: mockProjectId, name: '项目' }, hasHistory: true },
    ],
  }));
  await host.heartbeat('native', { nativeControls: 1 });

  const requestsDir = path.join(host.directory, 'requests');
  const receiptsDir = path.join(host.directory, 'receipts');
  const waitContextRequest = async (conversationId: string) => {
    let matched: { opId: string } | undefined;
    await expect.poll(async () => {
      for (const file of (await readdir(requestsDir)).filter(name => name.endsWith('.json'))) {
        const row = JSON.parse(await readFile(path.join(requestsDir, file), 'utf8').catch(() => '{}'));
        if (row.mode === 'native_context' && row.conversationId === conversationId) { matched = row; return true; }
      }
      return false;
    }).toBe(true);
    return matched!;
  };
  const answerContext = async (opId: string, used: number, max: number) => {
    await writeFile(path.join(host.directory, 'claims', opId), '');
    await writeFile(path.join(receiptsDir, opId + '.dispatch'), 'claimed\n');
    await writeFile(path.join(receiptsDir, opId + '.json'), JSON.stringify({
      opId, status: 'applied', result: { contextUsage: { used, max } },
    }));
  };

  // 1. Cold read populates cache and cleanStateRead deletes receipts/<opId>.dispatch too.
  const firstRead = get('/conversations/' + mockChatId + '/usage?context=1');
  const firstReq = await waitContextRequest(mockChatId);
  await answerContext(firstReq.opId, 24000, 160000);
  const firstBody = await result(await firstRead, 200);
  expect(firstBody.contextUsage).toEqual({ used: 24000, max: 160000, percent: 15, estimated: true });
  expect(await readdir(receiptsDir)).not.toContain(firstReq.opId + '.dispatch');
  expect(await readdir(requestsDir)).toEqual([]);

  // 2. Warm read (>=10s, <60s) returns cached value immediately while refreshing in background.
  host.advance(15_000);
  await host.heartbeat('native', { nativeControls: 1 });
  const warmStart = performance.now();
  const warmBody = await result(await get('/conversations/' + mockChatId + '/usage?context=1'), 200);
  expect(performance.now() - warmStart).toBeLessThan(1000);
  expect(warmBody.contextUsage).toEqual({ used: 24000, max: 160000, percent: 15, estimated: true });
  const bgReq = await waitContextRequest(mockChatId);
  await answerContext(bgReq.opId, 48000, 160000);
  await expect.poll(async () => (await readdir(requestsDir)).length).toBe(0);
  const refreshedBody = await result(await get('/conversations/' + mockChatId + '/usage'), 200);
  expect(refreshedBody.contextUsage).toEqual({ used: 48000, max: 160000, percent: 30, estimated: true });

  // 3. Cold read with unresponsive Sidecar is bounded at ~1500ms instead of blocking 6.5s.
  const coldStart = performance.now();
  const coldBody = await result(await get('/conversations/' + mockOlderChatId + '/usage?context=1'), 200);
  const coldElapsed = performance.now() - coldStart;
  expect(coldElapsed).toBeGreaterThanOrEqual(1400);
  expect(coldElapsed).toBeLessThan(3500);
  expect(coldBody.contextUsage).toBeNull();

  // Answer the still-in-flight cold read cleanly so background polling exits before teardown.
  const coldReq = await waitContextRequest(mockOlderChatId);
  await answerContext(coldReq.opId, 16000, 160000);
  await expect.poll(async () => (await readdir(requestsDir)).length).toBe(0);
  // The background cleanup removes the request first, then its claim and both
  // receipts in separate fs operations. Await the actual final deletion too.
  await expect.poll(() => readdir(receiptsDir)).not.toContain(coldReq.opId + '.dispatch');
}, 10_000);

it('validates, routes, and confirms Antigravity image attachments for send and send_model while rejecting invalid media', async t => {
  const { host, get, post } = await launch(t);
  const pngHeader = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]);
  const jpegHeader = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);
  const smallPng = { mimeType: 'image/png', data: pngHeader.toString('base64'), name: 'shot.png' };
  const smallJpeg = { mimeType: 'image/jpeg', data: jpegHeader.toString('base64') };
  // ~740 KiB decoded PNG -> ~987 KiB base64 (>1 MiB JSON with envelope, under 2 MiB route limit and <=750 KiB decoded).
  const largePngBuf = Buffer.alloc(740 * 1024);
  pngHeader.copy(largePngBuf);
  const largePng = { mimeType: 'image/png', data: largePngBuf.toString('base64'), name: 'large.png' };
  const overMaxBuf = Buffer.alloc(750 * 1024 + 1);
  pngHeader.copy(overMaxBuf);
  const overMaxPng = { mimeType: 'image/png', data: overMaxBuf.toString('base64') };

  // Non-global mode does not advertise images and rejects image sends with 501.
  expect((await result(await get('/status'), 200)).capabilities).not.toHaveProperty('images');
  await result(await post(send(), { opId: randomUUID(), mode: 'idle', revision: host.revision(), text: '', images: [smallPng] }), 501);

  // Switch to global mode with nativeControls: 1.
  host.advance(1000);
  const installationId = randomUUID();
  const enabledAt = new Date(host.now).toISOString();
  await writeFile(host.configPath, JSON.stringify({
    mode: 'installed', scope: 'global', enabledAt, installationId, transcriptRoot: path.join(host.directory, 'transcripts'),
  }));
  await writeFile(path.join(host.directory, 'permit.json'), JSON.stringify({ scope: 'global', enabledAt, installationId }));
  await writeFile(path.join(host.directory, 'catalog.json'), JSON.stringify({
    installationId, indexing: false, items: [
      { id: mockChatId, title: '图片测试会话', updatedAt: enabledAt,
        project: { id: mockProjectId, name: '示例项目' }, hasHistory: true },
    ],
  }));
  await host.heartbeat('native', { nativeControls: 1, queue: true, stopNext: true });
  expect(await result(await get('/status'), 200)).toMatchObject({
    capabilities: { images: true, nativeSend: true, conversationControl: true },
  });

  // Reject malformed images, oversized >750 KiB, >8 images, spoofed MIME, bad name, and images on steer/stop.
  const invalidPayloads = [
    { opId: randomUUID(), mode: 'native', revision: mockChatId, text: 'bad', images: [] },
    { opId: randomUUID(), mode: 'native', revision: mockChatId, text: 'bad', images: [{ mimeType: 'image/jpeg', data: smallPng.data }] },
    { opId: randomUUID(), mode: 'native', revision: mockChatId, text: 'bad', images: [{ mimeType: 'image/gif', data: Buffer.from('GIF89a').toString('base64') }] },
    { opId: randomUUID(), mode: 'native', revision: mockChatId, text: 'bad', images: [overMaxPng] },
    { opId: randomUUID(), mode: 'native', revision: mockChatId, text: 'bad', images: Array.from({ length: 9 }, () => smallPng) },
    { opId: randomUUID(), mode: 'native', revision: mockChatId, text: 'bad', images: [{ ...smallPng, name: 'a\x00b.png' }] },
    { opId: randomUUID(), mode: 'native', revision: mockChatId, text: '   ', images: [smallPng] },
    { opId: randomUUID(), mode: 'steer', revision: mockChatId, text: 'steer img', images: [smallPng] },
  ];
  for (const body of invalidPayloads) {
    await result(await post(send(), body), 422);
  }
  await result(await post('/conversations/' + mockChatId + '/stop', {
    how: 'next_invocation', opId: randomUUID(), revision: mockChatId, images: [smallPng],
  }), 422);

  // Image-only native send succeeds, deduplicates exact retry, conflicts on different images, and confirms via row.media.
  const imgOnlyOp = randomUUID();
  const imgOnlyReq = { opId: imgOnlyOp, mode: 'native', revision: mockChatId, text: '', images: [largePng] };
  expect(await result(await post(send(), imgOnlyReq), 202)).toMatchObject({ opId: imgOnlyOp, status: 'pending' });
  expect(await result(await post(send(), imgOnlyReq), 202)).toMatchObject({ opId: imgOnlyOp, status: 'pending' });
  await result(await post(send(), { ...imgOnlyReq, images: [smallJpeg] }), 409);

  const stored = JSON.parse(await readFile(path.join(host.directory, 'requests', imgOnlyOp + '.json'), 'utf8'));
  expect(stored).toMatchObject({ opId: imgOnlyOp, mode: 'native', text: '', images: [largePng] });

  host.advance(1000 - host.now % 1000 + 150);
  const dispatchedAt = new Date(host.now).toISOString();
  const nativeAt = () => new Date(Math.floor(host.now / 1000) * 1000).toISOString();
  const step = await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', '', undefined, nativeAt(), [
    { mime_type: 'image/png', uri: 'C:\\Users\\demo\\.gemini\\antigravity\\brain\\id\\.user_uploaded\\media_large.png' },
  ]);
  await writeFile(path.join(host.directory, 'receipts', imgOnlyOp + '.json'), JSON.stringify({
    opId: imgOnlyOp, status: 'accepted', dispatchedAt, result: { userInputStep: step },
  }));
  expect(await result(await get('/operations/' + imgOnlyOp), 200)).toMatchObject({ status: 'applied' });
  const historyPage = await result(await get(messages()), 200);
  expect(historyPage.items.at(-1)).toMatchObject({
    id: 'step:' + step, kind: 'user', text: '',
    images: ['C:/Users/demo/.gemini/antigravity/brain/id/.user_uploaded/media_large.png'],
  });

  // send_model with image-only and ~740 KiB image via /control: forwarded cleanly, deduplicated, and confirmed by modelApplied().
  const requestsDir = path.join(host.directory, 'requests');
  const waitRequest = async (mode: string, opId?: string) => {
    let matched: Record<string, unknown> | undefined;
    await expect.poll(async () => {
      for (const file of (await readdir(requestsDir)).filter(name => name.endsWith('.json'))) {
        const row = JSON.parse(await readFile(path.join(requestsDir, file), 'utf8').catch(() => '{}'));
        if (row.mode === mode && (opId === undefined || row.opId === opId)) { matched = row; return true; }
      }
      return false;
    }).toBe(true);
    return matched!;
  };
  const answerSidecar = async (opId: unknown, data: object) => {
    await writeFile(path.join(host.directory, 'claims', String(opId)), '');
    await writeFile(path.join(host.directory, 'receipts', String(opId) + '.json'), JSON.stringify({ opId, ...data }));
  };
  const stateToken = 'e'.repeat(64);
  const controlRead = get(control());
  const modelsReq = await waitRequest('native_models');
  await answerSidecar(modelsReq.opId, { status: 'applied', result: { models: [{ id: 'claude-test-medium', label: 'Claude Test' }] } });
  const pendingReq = await waitRequest('native_pending');
  await answerSidecar(pendingReq.opId, { status: 'applied', result: { runState: 'idle', stateToken, interactions: [] } });
  const snapshot = await result(await controlRead, 200);

  // Reject invalid images on send_model.
  await result(await post(control(), {
    opId: randomUUID(), revision: mockChatId, stateVersion: snapshot.stateVersion,
    action: 'send_model', model: 'claude-test-medium', text: '', images: [{ mimeType: 'image/jpeg', data: smallPng.data }],
  }), 422);

  // Submit image-only send_model with large 740 KiB PNG.
  const modelOpId = randomUUID();
  const modelBody = {
    opId: modelOpId, revision: mockChatId, stateVersion: snapshot.stateVersion,
    action: 'send_model', model: 'claude-test-medium', text: '', images: [largePng],
  };
  expect(await result(await post(control(), modelBody), 202)).toMatchObject({ opId: modelOpId, status: 'pending' });
  expect(await result(await post(control(), modelBody), 202)).toMatchObject({ opId: modelOpId, status: 'pending' });
  await result(await post(control(), { ...modelBody, images: [smallJpeg] }), 409);

  const modelReq = await waitRequest('native_model_send', modelOpId);
  expect(modelReq).toMatchObject({ mode: 'native_model_send', model: 'claude-test-medium', text: '', images: [largePng], stateToken });

  host.advance(1000);
  const modelDispatchedAt = new Date(host.now).toISOString();
  await answerSidecar(modelOpId, { status: 'accepted', dispatchedAt: modelDispatchedAt });
  const opRoute = control() + '/operations/' + modelOpId;
  expect(await result(await get(opRoute), 200)).toMatchObject({ status: 'accepted' });

  // Adding a matching USER_INPUT with media confirms image-only send_model -> applied immediately (even before PLANNER_RESPONSE).
  await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT', '', undefined, nativeAt(), [
    { mime_type: 'image/png', uri: 'C:/Users/demo/.gemini/antigravity/brain/id/.user_uploaded/media_model.png' },
  ]);
  expect(await result(await get(opRoute), 200)).toMatchObject({ status: 'applied' });
  expect(JSON.parse(await readFile(path.join(host.directory, 'receipts', modelOpId + '.json'), 'utf8'))).toMatchObject({
    opId: modelOpId, status: 'applied', dispatchedAt: modelDispatchedAt,
  });
}, 15_000);

it('persists applied receipts, reconciles late history after timeout, and recovers latest 16 operations without stale unknown storms', async t => {
  const { host, get, post, connect } = await launch(t);
  const connection = await connect();

  // 1. Sub-second clock skew (-1s before createdAt) and >60s..120s window match cleanly and persist status: 'applied' on disk.
  const rev1 = host.revision()!;
  const op1 = { opId: randomUUID(), mode: 'idle', revision: rev1, text: '跨整秒边界与落盘回写' };
  expect(await result(await post(send(), op1), 202)).toMatchObject({ status: 'pending' });
  const dispatched1 = new Date(host.now + 200).toISOString();
  const skewedAt = new Date(host.now - 1000).toISOString();
  await writeFile(path.join(host.directory, 'receipts', op1.opId + '.json'), JSON.stringify({
    opId: op1.opId, status: 'accepted', dispatchedAt: dispatched1, result: { userInputStep: 7 },
  }));
  await host.addMessage(mockChatId, 'USER_INPUT', 'SYSTEM_SDK',
    `<USER_REQUEST>\n${op1.text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nPRIVATE\n</ADDITIONAL_METADATA>`,
    undefined, skewedAt);
  expect(await result(await get('/operations/' + op1.opId), 200)).toMatchObject({ status: 'applied' });
  expect(JSON.parse(await readFile(path.join(host.directory, 'receipts', op1.opId + '.json'), 'utf8'))).toEqual({
    opId: op1.opId, status: 'applied', dispatchedAt: dispatched1, result: { userInputStep: 7 },
  });

  // 2. Late reconciliation after 120s awaitingHistory timeout still confirms via sentByConversation and writes receipt 'applied'.
  const rev2 = await host.finish(mockChatId, '回复一');
  await host.heartbeat();
  const op2 = { opId: randomUUID(), mode: 'idle', revision: rev2, text: '超时后补刷落盘确认' };
  expect(await result(await post(send(), op2), 202)).toMatchObject({ status: 'pending' });
  const dispatched2 = new Date(host.now).toISOString();
  const within120sAt = new Date(host.now + 95_000).toISOString();
  await writeFile(path.join(host.directory, 'receipts', op2.opId + '.json'), JSON.stringify({
    opId: op2.opId, status: 'accepted', dispatchedAt: dispatched2, result: { userInputStep: 9 },
  }));
  expect(await result(await get('/operations/' + op2.opId), 200)).toMatchObject({ status: 'accepted' });

  // Advance past 120s before transcript flushes -> awaitingHistory emits unknown and deletes op2.
  host.advance(125_000);
  await host.heartbeat();
  await result(await get('/status'), 200);
  await connection.find(frame => frame.method === 'provider/antigravity/operation/changed'
    && frame.params?.opId === op2.opId && frame.params?.status === 'unknown');

  // Now the transcript row (recorded at +95s <= dispatchedAt + 120s) becomes readable.
  await host.addMessage(mockChatId, 'USER_INPUT', 'USER_EXPLICIT',
    `<USER_REQUEST>\n${op2.text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nPRIVATE\n</ADDITIONAL_METADATA>`,
    undefined, within120sAt);
  expect(await result(await get('/operations/' + op2.opId), 200)).toMatchObject({ status: 'applied' });
  expect(JSON.parse(await readFile(path.join(host.directory, 'receipts', op2.opId + '.json'), 'utf8'))).toEqual({
    opId: op2.opId, status: 'applied', dispatchedAt: dispatched2, result: { userInputStep: 9 },
  });
  await connection.close();

  // 3. Restart recovery: sorts by createdAt ascending (keeping latest 16 even with low hex UUIDs)
  //    and skips awaitingHistory for stale >120s accepted operations while still matching them on GET /operations/:id.
  const baseMs = host.now;
  // Create 18 older applied operations with high 'f...' UUIDs so lexical UUID order would evict newer '0...' UUIDs.
  for (let i = 0; i < 18; i++) {
    const olderId = `f0000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const at = new Date(baseMs + i * 1000).toISOString();
    await writeFile(path.join(host.directory, 'requests', olderId + '.json'), JSON.stringify({
      opId: olderId, conversationId: mockChatId, mode: 'idle', revision: rev2,
      text: `历史填充-${i}`, createdAt: at, expiresAt: new Date(baseMs + i * 1000 + 45_000).toISOString(),
    }));
    await writeFile(path.join(host.directory, 'receipts', olderId + '.json'), JSON.stringify({
      opId: olderId, status: 'applied', dispatchedAt: at,
    }));
  }
  // Create a newer (>120s old at restart wall clock, but newest among all requests) 'accepted' operation with a low '0...' UUID.
  const newestStaleId = '00000001-0000-4000-8000-000000000001';
  const newestCreatedMs = baseMs + 30_000;
  const newestCreatedIso = new Date(newestCreatedMs).toISOString();
  const newestText = '重启后按时间保留最新十六条且不广播旧未知';
  await writeFile(path.join(host.directory, 'requests', newestStaleId + '.json'), JSON.stringify({
    opId: newestStaleId, conversationId: mockChatId, mode: 'idle', revision: rev2,
    text: newestText, createdAt: newestCreatedIso, expiresAt: new Date(newestCreatedMs + 45_000).toISOString(),
  }));
  await writeFile(path.join(host.directory, 'receipts', newestStaleId + '.json'), JSON.stringify({
    opId: newestStaleId, status: 'accepted', dispatchedAt: newestCreatedIso,
  }));
  await host.addMessage(mockChatId, 'SYSTEM_MESSAGE', 'SYSTEM',
    `PRIVATE_PREFIX\n<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(newestCreatedMs + 5000).toISOString()} sender=system priority=MESSAGE_PRIORITY_HIGH content=${newestText}\n</SYSTEM_MESSAGE>`,
    undefined, new Date(newestCreatedMs + 5000).toISOString());

  // Advance wall clock > 120s past newestCreatedMs and mount a fresh router instance to simulate gateway restart.
  host.advance(200_000);
  await host.heartbeat();
  const restartedEvents: Frame[] = [];
  const restartedApp = express();
  restartedApp.use(base, express.json({ limit: '2mb' }), antigravityRouter({
    configPath: host.configPath,
    publish: event => restartedEvents.push(event as unknown as Frame),
    clock: () => host.now,
    polling: false,
  }));
  const restartedServer = createServer(restartedApp);
  t.onTestFinished(async () => {
    if (restartedServer.listening) await new Promise<void>(resolve => restartedServer.close(() => resolve()));
  });
  restartedServer.listen(0, '127.0.0.1');
  await once(restartedServer, 'listening');
  const restartedPort = (restartedServer.address() as { port: number }).port;
  const restartedGet = (route: string) => fetch(`http://127.0.0.1:${restartedPort}${base}${route}`);

  // Initial refresh on restart must NOT broadcast any unknown operation/changed events for >120s accepted operations.
  expect(await result(await restartedGet('/status'), 200)).toMatchObject({ status: 'ready' });
  expect(restartedEvents.filter(e => e.method === 'provider/antigravity/operation/changed')).toEqual([]);

  // Yet newestStaleId was preserved in the latest-16 window, projects in history, reconciles to applied, and updates disk receipt!
  expect(await result(await restartedGet('/operations/' + newestStaleId), 200)).toMatchObject({ status: 'applied' });
  expect(JSON.parse(await readFile(path.join(host.directory, 'receipts', newestStaleId + '.json'), 'utf8'))).toMatchObject({
    opId: newestStaleId, status: 'applied',
  });
  const restartedHistory = await result(await restartedGet(messages()), 200);
  expect(restartedHistory.items.some((item: { text: string }) => item.text === newestText)).toBe(true);
});



