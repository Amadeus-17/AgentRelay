import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { apiBoundary } from '../../gateway/src/server/api-boundary.js';
import { MetadataReader } from '../../gateway/src/server/bootstrap.js';
import { EphemeralChats } from '../../gateway/src/server/ephemeral-chats.js';
import { EventJournal } from '../../gateway/src/server/event-journal.js';
import { assertTrustedOrigin } from '../../gateway/src/server/origin-policy.js';
import { createPeerHub } from '../../gateway/src/server/peer-hub.js';
import { QuestionTracker } from '../../gateway/src/server/question-tracker.js';
import { SessionConnections } from '../../gateway/src/server/session-connections.js';
import { antigravityRouter } from '../../gateway/src/server/providers/antigravity/index.js';
import { loadBridgeConfig } from './bridge.mjs';

const require = createRequire(new URL('../../gateway/package.json', import.meta.url));
const express = require('express');
const { WebSocket, WebSocketServer } = require('ws');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const approvedModels = new Set(['claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'gemini-4-hydrogen-low']);
const initialPrompt = 'Use the file reader to read README.md again, then reply only with 苹果';
const guidePrompt = 'Reply with only 橙子';
const prefix = '/api/providers/antigravity';

const { values } = parseArgs({
  options: { config: { type: 'string' }, 'conversation-id': { type: 'string' }, 'expected-model': { type: 'string' },
    execute: { type: 'boolean' } },
});
const report: {
  idleHttpAccepted?: boolean; guideHttpAccepted?: boolean; idleDispatchClaimed?: boolean;
  guideDispatchClaimed?: boolean; idleReceipt?: string; guideReceipt?: string; answer?: string | undefined;
  observedModel?: string | undefined; userMessagesVerified?: number; originalExecution?: boolean; replay?: boolean;
  modelInvocations?: number; guardQuiescent?: boolean; error?: string;
} = {};

async function readRows(directory: string, name: string) {
  let contents: string;
  try { contents = await readFile(path.join(directory, name), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return contents.split('\n').flatMap(line => {
    if (!line) return [];
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

async function until<T>(label: string, timeout: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + timeout;
  do {
    const result = await probe();
    if (result !== undefined) return result;
    await sleep(25);
  } while (Date.now() < deadline);
  throw new Error(label + ' timed out');
}

async function run() {
  const id = values['conversation-id']?.toLowerCase();
  const model = values['expected-model'];
  if (!values.execute || !id || !uuid.test(id) || !model || !approvedModels.has(model) || !values.config) {
    throw new Error('Required: --config <qualified QA config> --conversation-id <approved ID> --expected-model <approved model> --execute');
  }
  const config = await realpath(values.config);
  const directory = path.dirname(config);
  const installation = await loadBridgeConfig(config);
  if (installation.qaModelGuard?.conversationId?.toLowerCase() !== id || installation.qaModelGuard.model !== model
      || installation.project.name !== 'DeskDuo-AG-Test') {
    throw new Error('The approved project/model guard is missing');
  }
  const registration = JSON.parse(await readFile(path.join(directory, 'registration.json'), 'utf8'));
  const hooks = JSON.parse(await readFile(path.join(installation.project.workspace, '.agents', 'hooks.json'), 'utf8'));
  if (JSON.stringify(hooks['deskduo-antigravity-qa']) !== JSON.stringify(registration.hooks)
      || !registration.hooks?.PreInvocation?.length) throw new Error('The required guarded hook is not registered');
  const permit = JSON.parse(await readFile(path.join(directory, 'permit.json'), 'utf8'));
  if (permit.projectId !== installation.project.id || Date.parse(permit.expiresAt) - Date.now() < 105_000) {
    throw new Error('The remaining QA lease is too short');
  }
  if ((await readdir(path.join(directory, 'requests'))).length !== 0) {
    throw new Error('Use an isolated, empty request directory for this one-shot test');
  }
  const baseline = await readRows(directory, 'events.jsonl');
  const last = baseline.findLast(event => event.conversationId === id);
  if (last?.kind !== 'stopped' || last.fullyIdle !== true) throw new Error('The exact conversation is not proven idle');
  const baselineModel = (await readRows(directory, 'qa-model.jsonl')).length;

  const temporary = await mkdtemp(path.join(tmpdir(), 'deskduo-ag-http-'));
  const stopPolling = new AbortController();
  const connections = new SessionConnections();
  const sockets = new WebSocketServer({ noServer: true });
  const app = express();
  const server = createServer(app);
  const idleId = randomUUID();
  const guideId = randomUUID();
  let started = false;

  try {
    process.env.DATA_DIR = temporary;
    process.env.LAN_PORT = '';
    const auth = await import('../../gateway/src/server/auth.js');
    await auth.setPassword(randomUUID());
    const cookie = auth.sessionCookie(auth.issueSession('Antigravity QA'), false).split(';')[0];
    const authorized = (header?: string) => Boolean(auth.readSessionCookie(header));
    const noCodex = async () => { throw new Error('Codex is out of scope'); };
    const journal = new EventJournal();
    const peers = createPeerHub({
      codexBridge: { getBinary: () => 'qa', getStatus: () => 'offline', getPendingServerRequests: () => [],
        respondToServerRequest: noCodex },
      eventJournal: journal,
      questionTracker: new QuestionTracker(),
      metadataReader: new MetadataReader(noCodex),
      workspaceSnapshots: { action: noCodex },
      ephemeralChats: new EphemeralChats(noCodex),
      sessionConnections: connections,
      pushNotifications: { watch() {} },
      queueDispatcher: { track() {} },
    });
    let origin: string;
    app.use('/api', apiBoundary((req, res, next) => {
      if (authorized(req.headers.cookie)) next();
      else res.sendStatus(401);
    }));
    app.use(express.json());
    app.use(prefix, antigravityRouter({ configPath: config, publish: peers.broadcast,
      checkWriteOrigin: candidate => assertTrustedOrigin(candidate, [origin]), signal: stopPolling.signal }));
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
    if (!address || typeof address === 'string') throw new Error('Loopback address unavailable');
    origin = 'http://127.0.0.1:' + address.port;

    async function request(route: string, body?: object) {
      const response = await fetch(origin + prefix + route, { headers: { cookie, origin, 'content-type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(2500) });
      const data = await response.json();
      if (!response.ok) throw new Error('Provider HTTP ' + response.status + ' ' + (data?.error?.code ?? ''));
      return data;
    }

    async function connect(epoch: string | null = null, after = 0) {
      const frames: any[] = [];
      const socket = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { headers: { Cookie: cookie }, handshakeTimeout: 2500 });
      socket.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString())));
      await once(socket, 'open');
      socket.send(JSON.stringify({ type: 'sync.resume', epoch, after, threadId: id }));
      const ready = await until('WebSocket sync', 3000, async () => frames.find(frame => frame.type === 'sync.ready'));
      return { frames, ready, close: async () => { const closed = once(socket, 'close'); socket.close(); await closed; } };
    }

    const chat = '/conversations/' + id;
    const history = chat + '/messages';
    const send = chat + '/send';
    const op = (opId: string) => request('/operations/' + opId);
    const events = async () => (await readRows(directory, 'events.jsonl')).slice(baseline.length)
      .filter(event => event.conversationId === id);
    const readings = async () => (await readRows(directory, 'qa-model.jsonl')).slice(baselineModel);
    const status = await request('/status');
    const before = await request(history);
    if (status.status !== 'ready' || !status.capabilities.send || !status.capabilities.steer || before.revision !== last.id) {
      throw new Error('The guarded provider is offline or its idle revision changed');
    }
    const oldItems = new Set((before.items ?? []).map((item: any) => item.id));
    const previous = await connect();
    await previous.close();

    await writeFile(path.join(directory, 'live-qa.attempted.json'), JSON.stringify({ idleId, guideId, id, model }),
      { flag: 'wx' });
    started = true;
    const idle = await request(send, { opId: idleId, mode: 'idle', revision: last.id, text: initialPrompt });
    report.idleHttpAccepted = idle.opId === idleId && idle.status === 'pending';
    console.log(JSON.stringify({ phase: 'idle_http', accepted: report.idleHttpAccepted }));
    if (!report.idleHttpAccepted) throw new Error('Unconfirmed idle operation');
    const running = await until('First guarded invocation', 20_000, async () => {
      const modelRows = await readings();
      if (modelRows.some(row => row.accepted === false || row.model !== model)) throw new Error('The model guard refused the invocation');
      if (!modelRows.some(row => row.invocation === 0 && row.accepted === true)) return;
      const rows = await events();
      if (rows.some(row => row.kind === 'stopped')) throw new Error('Execution ended before the guide could be sent');
      return rows.find(row => row.kind === 'started' && row.invocation === 0);
    });

    const guide = await request(send, { opId: guideId, mode: 'steer', revision: running.id, text: guidePrompt });
    report.guideHttpAccepted = guide.opId === guideId && guide.status === 'pending';
    console.log(JSON.stringify({ phase: 'guide_http', accepted: report.guideHttpAccepted }));
    if (!report.guideHttpAccepted) throw new Error('Unconfirmed guide operation');
    const [end, guideResult] = await until('Same-execution guide and Stop', 30_000, async () => {
      const [receipt, rows] = await Promise.all([op(guideId), events()]);
      if (['failed', 'state_changed', 'unknown'].includes(receipt.status)) {
        report.guideReceipt = receipt.status;
        throw new Error('Guide did not apply');
      }
      const final = rows.find(row => row.kind === 'stopped');
      if (final && receipt.status === 'applied') return [final, receipt] as const;
    });
    report.guideReceipt = guideResult.status;
    const idleResult = await op(idleId);
    report.idleReceipt = idleResult.status;
    const after = await request(history);
    const newItems = after.items.filter((item: any) => !oldItems.has(item.id));
    report.userMessagesVerified = newItems.filter((item: any) => item.kind === 'user' && [initialPrompt, guidePrompt].includes(item.text)).length;
    const answer = newItems.findLast((item: any) => item.kind === 'assistant')?.text?.trim();
    report.answer = answer === '橙子' || answer === '苹果' ? answer : 'unexpected';
    const rows = await events();
    const exec = rows.slice(0, rows.findIndex(row => row.id === end.id) + 1);
    const modelRows = await readings();
    report.originalExecution = exec[0]?.id === running.id && exec.at(-1)?.fullyIdle === true
      && exec.filter(row => row.kind === 'started').length === 1
      && exec.some(row => row.kind === 'tool')
      && exec.some(row => row.kind === 'step' && row.invocation === 1);
    report.modelInvocations = modelRows.filter(row => row.accepted === true).length;
    const correctlyGuarded = modelRows.length === 2 && modelRows.every((row, index) =>
      row.accepted === true && row.model === model && row.invocation === index);
    const isState = (frame: any, state: string, revision: string) =>
      frame.method === 'provider/antigravity/conversation/changed'
      && frame.params?.conversationId === id && frame.params?.status === state && frame.params?.revision === revision;
    const operations = (frame: any, opId: string) =>
      frame.method === 'provider/antigravity/operation/changed' && frame.params?.opId === opId && frame.params?.status === 'applied';
    const replay = await connect(previous.ready.epoch, previous.ready.sequence);
    const past = replay.frames.slice(0, replay.frames.indexOf(replay.ready));
    report.replay = replay.ready.resumed === true && past.some(frame => isState(frame,'running',running.id))
      && past.some(frame => isState(frame,'idle',end.id))
      && past.some(frame => operations(frame, guideId)) && past.some(frame => operations(frame, idleId));
    await replay.close();
    if (!correctlyGuarded || report.idleReceipt !== 'applied' || report.userMessagesVerified !== 2
        || report.answer !== '橙子' || !report.originalExecution || !report.replay) {
      throw new Error('One or more live acceptance checks did not pass');
    }
  } finally {
    stopPolling.abort();
    connections.dispose();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    if (started) {
      const claimed = async (opId: string) => lstat(path.join(directory, 'claims', opId)).then(info => info.isFile(), () => false);
      report.idleDispatchClaimed = await claimed(idleId);
      report.guideDispatchClaimed = await claimed(guideId);
      if (report.idleDispatchClaimed) {
        // A refused invocation can precede redelivery from Antigravity's queue.
        // Leave the temporary guard active while the runner waits for full idle.
        report.guardQuiescent = await until('Fully idle host', 20_000, async () => {
          const after = (await readRows(directory, 'events.jsonl')).slice(baseline.length);
          const last = after.findLast(row => row.conversationId === id);
          if (last?.kind === 'stopped' && last.fullyIdle === true) return true;
        }).catch(() => false);
      }
      const received = async (opId: string) => {
        try { return JSON.parse(await readFile(path.join(directory, 'receipts', opId + '.json'), 'utf8')).status; }
        catch { return; }
      };
      report.idleReceipt ??= await received(idleId);
      report.guideReceipt ??= await received(guideId);
      const modelRows = (await readRows(directory, 'qa-model.jsonl')).slice(baselineModel);
      const observed = modelRows.find(row => row.model)?.model;
      if (/^[a-z0-9.-]{1,120}$/i.test(observed)) report.observedModel = observed;
      report.modelInvocations = modelRows.filter(row => row.accepted === true).length;
    }
    await rm(temporary, { recursive: true, force: true });
  }
}

try { await run(); }
catch (error) { report.error = error instanceof Error ? error.message : 'Unexpected trial failure'; process.exitCode = 1; }
console.log(JSON.stringify(report));
