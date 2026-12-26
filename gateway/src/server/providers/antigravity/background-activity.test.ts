import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { expect, it, type TestContext } from 'vitest';
import { antigravityRouter } from './index.js';
import { createNativeControls } from './native-control.js';
import { maximumBackgroundAgeMs, projectEvents, summarizeAntigravityActivity, type Conversation, type ProviderConfig } from './state.js';

const projectId = '10000000-0000-4000-8000-000000000099';
const convId = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface SyntheticEvent {
  type: 'event';
  method: string;
  provider: 'antigravity';
  params: Record<string, unknown>;
}

async function setupRouter(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'deskduo-ag-bg-')));
  const hostDir = path.join(dir, 'host');
  const transcriptRoot = path.join(dir, 'transcripts');
  const workspace = path.join(dir, 'workspace');
  await mkdir(hostDir, { recursive: true });
  await mkdir(path.join(hostDir, 'requests'), { recursive: true });
  await mkdir(path.join(hostDir, 'receipts'), { recursive: true });
  await mkdir(path.join(hostDir, 'claims'), { recursive: true });
  await mkdir(transcriptRoot, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const configPath = path.join(hostDir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    project: { id: projectId, name: '合成后台项目', workspace, transcriptRoot },
    titles: {},
  }));

  let now = Date.parse('2026-12-26T02:00:00.000Z');
  const events: SyntheticEvent[] = [];
  const router = antigravityRouter({
    configPath,
    clock: () => now,
    polling: false,
    publish: event => { events.push(event as SyntheticEvent); },
  });

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/providers/antigravity', router);
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind test server');
  const origin = `http://127.0.0.1:${address.port}/api/providers/antigravity`;

  t.onTestFinished(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  const writeHeartbeat = async (caps: Record<string, unknown> = { backgroundSend: 1, queue: true, queueActions: 1, stopNext: true }) => {
    await writeFile(path.join(hostDir, 'heartbeat.json'), JSON.stringify({
      at: new Date(now).toISOString(),
      idleTransport: 'native',
      ...caps,
    }));
  };

  const appendEvent = async (conversationId: string, fields: Record<string, unknown>) => {
    now += 1000;
    const id = randomUUID();
    await appendFile(path.join(hostDir, 'events.jsonl'), JSON.stringify({
      id, conversationId, at: new Date(now).toISOString(), ...fields,
    }) + '\n');
    return { id, at: new Date(now).toISOString() };
  };

  const getJson = async (route: string) => {
    const res = await fetch(origin + route);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  const postJson = async (route: string, body: object) => {
    const res = await fetch(origin + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  return {
    router,
    events,
    get now() { return now; },
    advance(ms: number) { now += ms; },
    writeHeartbeat,
    appendEvent,
    getJson,
    postJson,
  };
}

it('projects background-only, foreground-only, stale TTL, and deduped session summary accurately in state.ts', () => {
  const baseTime = Date.parse('2026-12-26T02:20:00.000Z');
  const t = (offsetMs: number) => new Date(baseTime + offsetMs).toISOString();
  const cBg = convId(1);
  const cFg = convId(2);
  const cStale = convId(3);
  const cCleared = convId(4);

  const lines = [
    // Background-only fresh (+ multiple stopped fullyIdle=false events on same session)
    { id: randomUUID(), conversationId: cBg, kind: 'started', at: t(0) },
    { id: randomUUID(), conversationId: cBg, kind: 'stopped', fullyIdle: false, at: t(60_000) },
    { id: randomUUID(), conversationId: cBg, kind: 'stopped', fullyIdle: false, at: t(120_000) },
    // Foreground-only
    { id: randomUUID(), conversationId: cFg, kind: 'started', at: t(180_000) },
    // Aged/stale background (> 15 min old at evaluation time)
    { id: randomUUID(), conversationId: cStale, kind: 'started', at: t(-25 * 60_000) },
    { id: randomUUID(), conversationId: cStale, kind: 'stopped', fullyIdle: false, at: t(-20 * 60_000) },
    // Cleared by fullyIdle=true
    { id: randomUUID(), conversationId: cCleared, kind: 'started', at: t(0) },
    { id: randomUUID(), conversationId: cCleared, kind: 'stopped', fullyIdle: false, at: t(30_000) },
    { id: randomUUID(), conversationId: cCleared, kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL', at: t(90_000) },
  ].map(item => JSON.stringify(item)).join('\n');

  const now = baseTime + 200_000;
  const map = projectEvents(lines, now);

  // 1. Background-only stays status='idle', backgroundRunning=true, backgroundState='active', evidence timestamp preserved
  expect(map.get(cBg)).toMatchObject({
    status: 'idle',
    backgroundRunning: true,
    backgroundState: 'active',
    backgroundUpdatedAt: t(120_000),
    canSteer: false,
  });

  // 2. Foreground-only clears backgroundRunning
  expect(map.get(cFg)).toMatchObject({
    status: 'running',
    backgroundRunning: false,
    canSteer: true,
  });
  expect(map.get(cFg)?.backgroundState).toBeUndefined();

  // 7. Aged background transitions to stale (NOT confirmed backgroundRunning, NOT confirmed idle)
  expect(now - Date.parse(t(-20 * 60_000))).toBeGreaterThan(maximumBackgroundAgeMs);
  expect(map.get(cStale)).toMatchObject({
    status: 'idle',
    backgroundRunning: false,
    backgroundState: 'stale',
    backgroundUpdatedAt: t(-20 * 60_000),
  });

  // 6. fullyIdle=true clears both backgroundRunning and backgroundState
  expect(map.get(cCleared)).toMatchObject({
    status: 'idle',
    backgroundRunning: false,
  });
  expect(map.get(cCleared)?.backgroundState).toBeUndefined();
  expect(map.get(cCleared)?.backgroundUpdatedAt).toBeUndefined();

  // 4 & 5. Session-ID deduplication (same ID overlapping foreground + background + waiting never double-counts)
  const overlapId = convId(50);
  const summary = summarizeAntigravityActivity([
    ...map.values(),
    { id: overlapId, status: 'running', backgroundRunning: true, backgroundState: 'active' },
    { id: overlapId, status: 'idle', backgroundRunning: true, backgroundState: 'active' },
    { id: convId(51), status: 'waiting', backgroundRunning: true, backgroundState: 'active' },
    { id: convId(51), status: 'running', backgroundRunning: false },
  ], true);
  expect(summary).toEqual({
    runningCount: 2, // cFg + overlapId (deduped once!)
    waitingCount: 1, // convId(51) (waiting takes precedence!)
    backgroundCount: 1, // cBg only
    staleBackgroundCount: 1, // cStale only
    activityVersion: expect.stringMatching(/^[0-9a-f]{16}$/),
  });

  // Offline summary never asserts live running/waiting/background
  const offlineSummary = summarizeAntigravityActivity(map.values(), false);
  expect(offlineSummary).toEqual({
    runningCount: 0,
    waitingCount: 0,
    backgroundCount: 0,
    staleBackgroundCount: 2, // cBg downgraded to stale + cStale
    activityVersion: expect.stringMatching(/^[0-9a-f]{16}$/),
  });
});

it('covers lifecycle (started -> fullyIdle=false -> fullyIdle=true), explicit false emission, send/stop semantics, stale aging, and offline reconnect', async t => {
  const fx = await setupRouter(t);
  await fx.writeHeartbeat();
  const id = convId(10);

  // Step 1: Foreground starts
  await fx.appendEvent(id, { kind: 'started', invocation: 0 });
  let list = await fx.getJson('/conversations');
  expect(list.status).toBe(200);
  expect((list.body.data as Record<string, unknown>[])[0]).toMatchObject({
    id,
    status: 'running',
    backgroundRunning: false,
    backgroundState: null,
    backgroundUpdatedAt: null,
    canSteer: true,
  });
  expect((await fx.getJson('/status')).body).toMatchObject({
    runningCount: 1,
    waitingCount: 0,
    backgroundCount: 0,
    staleBackgroundCount: 0,
  });

  // Step 2: Foreground ends with fullyIdle=false -> stays status='idle', backgroundRunning=true
  fx.events.length = 0;
  const bg = await fx.appendEvent(id, { kind: 'stopped', fullyIdle: false });
  list = await fx.getJson('/conversations');
  expect((list.body.data as Record<string, unknown>[])[0]).toMatchObject({
    id,
    status: 'idle',
    revision: bg.id,
    backgroundRunning: true,
    backgroundState: 'active',
    backgroundUpdatedAt: bg.at,
    canSteer: false,
    canStopNext: false,
  });
  expect((await fx.getJson('/status')).body).toMatchObject({
    runningCount: 0,
    waitingCount: 0,
    backgroundCount: 1,
    staleBackgroundCount: 0,
  });
  expect(await fx.router.statusSnapshot()).toMatchObject({
    runningCount: 0,
    waitingCount: 0,
    backgroundCount: 1,
    staleBackgroundCount: 0,
  });
  // WS event explicitly carries backgroundRunning: true and global activity
  expect(fx.events.find(e => e.method === 'provider/antigravity/conversation/changed')?.params).toMatchObject({
    conversationId: id,
    status: 'idle',
    backgroundRunning: true,
    backgroundState: 'active',
    backgroundUpdatedAt: bg.at,
    activity: { conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0 },
  });

  // During background-only: normal idle send succeeds (202), while steer & stop_next are rejected (409)!
  expect((await fx.postJson(`/conversations/${id}/send`, {
    opId: randomUUID(), mode: 'idle', revision: bg.id, text: '后台运行期间正常发消息',
  })).status).toBe(202);
  expect((await fx.postJson(`/conversations/${id}/send`, {
    opId: randomUUID(), mode: 'steer', revision: bg.id, text: '禁止后台引导',
  })).status).toBe(409);
  expect((await fx.postJson(`/conversations/${id}/stop`, {
    opId: randomUUID(), how: 'next_invocation', revision: bg.id,
  })).status).toBe(409);

  // Step 3: fullyIdle=true clears backgroundRunning explicitly to false (never omitted!)
  fx.events.length = 0;
  await fx.appendEvent(id, { kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  list = await fx.getJson('/conversations');
  expect((list.body.data as Record<string, unknown>[])[0]).toMatchObject({
    id,
    status: 'idle',
    backgroundRunning: false,
    backgroundState: null,
    backgroundUpdatedAt: null,
  });
  const clearEvent = fx.events.find(e => e.method === 'provider/antigravity/conversation/changed')?.params;
  expect(clearEvent).toBeDefined();
  expect(Object.hasOwn(clearEvent!, 'backgroundRunning')).toBe(true);
  expect(clearEvent).toMatchObject({
    conversationId: id,
    status: 'idle',
    backgroundRunning: false,
    backgroundState: null,
    backgroundUpdatedAt: null,
    activity: { conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0 },
  });

  // Step 4: Foreground restart clears previous backgroundRunning=true explicitly
  await fx.appendEvent(id, { kind: 'stopped', fullyIdle: false });
  await fx.getJson('/conversations');
  fx.events.length = 0;
  await fx.appendEvent(id, { kind: 'started', invocation: 1 });
  await fx.getJson('/conversations');
  expect(fx.events.find(e => e.method === 'provider/antigravity/conversation/changed')?.params).toMatchObject({
    status: 'running',
    backgroundRunning: false,
    backgroundState: null,
    backgroundUpdatedAt: null,
    activity: { runningCount: 1, backgroundCount: 0 },
  });

  // Step 5: Stale background aging (> 15 min) + offline downgrade + reconnect clearing
  const aged = await fx.appendEvent(id, { kind: 'stopped', fullyIdle: false });
  await fx.getJson('/conversations');
  fx.advance(maximumBackgroundAgeMs + 5_000);
  await fx.writeHeartbeat();
  fx.events.length = 0;
  list = await fx.getJson('/conversations');
  expect((list.body.data as Record<string, unknown>[])[0]).toMatchObject({
    id,
    status: 'idle',
    backgroundRunning: false,
    backgroundState: 'stale',
    backgroundUpdatedAt: aged.at,
  });
  expect((await fx.getJson('/status')).body).toMatchObject({
    status: 'ready',
    runningCount: 0,
    backgroundCount: 0,
    staleBackgroundCount: 1,
  });

  // Offline heartbeat expiry -> never claims confirmed backgroundRunning=true
  await fx.appendEvent(id, { kind: 'stopped', fullyIdle: false });
  await fx.writeHeartbeat();
  await fx.getJson('/conversations');
  fx.advance(60_000); // heartbeat expired (> 15s), still within 15m TTL
  expect((await fx.getJson('/status')).body).toMatchObject({
    status: 'offline',
    runningCount: 0,
    backgroundCount: 0,
    staleBackgroundCount: 1,
  });
  const offlineList = await fx.getJson('/conversations');
  expect((offlineList.body.data as Record<string, unknown>[])[0]).toMatchObject({
    id,
    status: 'idle',
    backgroundRunning: false,
    backgroundState: 'stale',
  });

  // Reconnect after fullyIdle=true clears stale marker completely
  await fx.appendEvent(id, { kind: 'stopped', fullyIdle: true });
  await fx.writeHeartbeat();
  expect((await fx.getJson('/status')).body).toMatchObject({
    status: 'ready',
    runningCount: 0,
    backgroundCount: 0,
    staleBackgroundCount: 0,
  });
  const reconnectedList = await fx.getJson('/conversations');
  expect((reconnectedList.body.data as Record<string, unknown>[])[0]).toMatchObject({
    id,
    status: 'idle',
    backgroundRunning: false,
    backgroundState: null,
    backgroundUpdatedAt: null,
  });
});

it('reports global counts on /status and /conversations even when active/background sessions sit on page 2 (>30 rows)', async t => {
  const fx = await setupRouter(t);
  await fx.writeHeartbeat();

  // Create 2 older sessions that will sit on page 2 (indices 1 & 2, oldest updatedAt):
  // #1 has confirmed backgroundRunning=true, #2 has foreground running
  await fx.appendEvent(convId(1), { kind: 'stopped', fullyIdle: false });
  await fx.appendEvent(convId(2), { kind: 'started', invocation: 0 });
  // Create 33 newer idle sessions (page 1 will hold the newest 30, all idle!)
  for (let i = 3; i <= 35; i++) {
    await fx.appendEvent(convId(i), { kind: 'stopped', fullyIdle: true });
  }
  await fx.writeHeartbeat();

  const page1 = await fx.getJson('/conversations?limit=30');
  expect(page1.status).toBe(200);
  const rows = page1.body.data as Array<{ id: string; status: string; backgroundRunning: boolean }>;
  expect(rows).toHaveLength(30);
  expect(page1.body.nextCursor).toEqual(expect.any(String));
  // Every loaded row on page 1 is idle with backgroundRunning=false!
  expect(rows.every(r => r.status === 'idle' && r.backgroundRunning === false)).toBe(true);
  // Yet page 1's global activity summary AND /status accurately report the page-2 foreground + background sessions!
  expect(page1.body.activity).toEqual({
    conversationCount: 35,
    runningCount: 1,
    waitingCount: 0,
    backgroundCount: 1,
    staleBackgroundCount: 0,
    activityVersion: expect.stringMatching(/^[0-9a-f]{16}$/),
  });
  expect((await fx.getJson('/status')).body).toMatchObject({
    status: 'ready',
    conversationCount: 35,
    runningCount: 1,
    waitingCount: 0,
    backgroundCount: 1,
    staleBackgroundCount: 0,
    activityVersion: (page1.body.activity as { activityVersion: string }).activityVersion,
  });
});

it('computes deterministic zero-PII activityVersion that detects QA 5 -> QA 6 same-count swaps across /status, /conversations, and conversation/changed', async t => {
  const qa5 = convId(5);
  const qa6 = convId(6);

  // Empty / idle summary produces canonical empty version
  expect(summarizeAntigravityActivity([], true).activityVersion).toBe('0000000000000000');
  expect(summarizeAntigravityActivity([
    { id: qa5, status: 'idle', backgroundRunning: false },
    { id: qa6, status: 'idle', backgroundRunning: false },
  ], true).activityVersion).toBe('0000000000000000');

  // QA 5 background vs QA 6 background: identical backgroundCount: 1, distinct deterministic activityVersion
  const sumQa5 = summarizeAntigravityActivity([
    { id: qa5, status: 'idle', backgroundRunning: true, backgroundState: 'active' },
    { id: qa6, status: 'idle', backgroundRunning: false },
  ], true);
  const sumQa5Reordered = summarizeAntigravityActivity([
    { id: qa6.toUpperCase(), status: 'idle', backgroundRunning: false },
    { id: qa5.toUpperCase(), status: 'idle', backgroundRunning: true, backgroundState: 'active' },
  ], true);
  const sumQa6 = summarizeAntigravityActivity([
    { id: qa5, status: 'idle', backgroundRunning: false },
    { id: qa6, status: 'idle', backgroundRunning: true, backgroundState: 'active' },
  ], true);

  expect(sumQa5.backgroundCount).toBe(1);
  expect(sumQa6.backgroundCount).toBe(1);
  expect(sumQa5.activityVersion).toMatch(/^[0-9a-f]{16}$/);
  expect(sumQa6.activityVersion).toMatch(/^[0-9a-f]{16}$/);
  expect(sumQa5.activityVersion).toBe(sumQa5Reordered.activityVersion);
  expect(sumQa5.activityVersion).not.toBe(sumQa6.activityVersion);
  // Zero-PII: never embeds raw UUIDs or UUID segments
  expect(sumQa5.activityVersion).not.toContain('30000000');
  expect(sumQa5.activityVersion).not.toContain('00000005');
  expect(sumQa6.activityVersion).not.toContain('30000000');
  expect(sumQa6.activityVersion).not.toContain('00000006');

  // End-to-end router propagation across /status, statusSnapshot(), /conversations, and WS conversation/changed
  const fx = await setupRouter(t);
  await fx.writeHeartbeat();
  await fx.appendEvent(qa5, { kind: 'stopped', fullyIdle: false });
  await fx.appendEvent(qa6, { kind: 'stopped', fullyIdle: true });

  const initialList = await fx.getJson('/conversations');
  const initialStatus = await fx.getJson('/status');
  const initialSnapshot = await fx.router.statusSnapshot();
  expect(initialList.body.activity).toMatchObject({ backgroundCount: 1, activityVersion: sumQa5.activityVersion });
  expect(initialStatus.body).toMatchObject({ backgroundCount: 1, activityVersion: sumQa5.activityVersion });
  expect(initialSnapshot).toMatchObject({ backgroundCount: 1, activityVersion: sumQa5.activityVersion });

  // Stable repeat read keeps exact same activityVersion
  expect((await fx.getJson('/status')).body.activityVersion).toBe(sumQa5.activityVersion);

  // Swap active membership: QA 5 ends, QA 6 starts background (global backgroundCount stays 1!)
  fx.events.length = 0;
  await fx.appendEvent(qa5, { kind: 'stopped', fullyIdle: true });
  await fx.appendEvent(qa6, { kind: 'stopped', fullyIdle: false });
  const swappedList = await fx.getJson('/conversations');
  const swappedStatus = await fx.getJson('/status');
  // Advance 5s so statusSnapshot cache refreshes
  fx.advance(6_000);
  await fx.writeHeartbeat();
  const swappedSnapshot = await fx.router.statusSnapshot();

  expect(swappedList.body.activity).toMatchObject({ backgroundCount: 1, activityVersion: sumQa6.activityVersion });
  expect(swappedStatus.body).toMatchObject({ backgroundCount: 1, activityVersion: sumQa6.activityVersion });
  expect(swappedSnapshot).toMatchObject({ backgroundCount: 1, activityVersion: sumQa6.activityVersion });
  const changeEvents = fx.events.filter(e => e.method === 'provider/antigravity/conversation/changed');
  expect(changeEvents.length).toBeGreaterThanOrEqual(2);
  for (const ev of changeEvents) {
    expect((ev.params.activity as { activityVersion?: string })?.activityVersion).toBe(sumQa6.activityVersion);
  }
});

it('never unlocks native Stop or approval controls when a background marker becomes stale without fresh foreground evidence', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'deskduo-ag-ctrl-stale-')));
  const hostDir = path.join(dir, 'host');
  const transcriptRoot = path.join(dir, 'transcripts');
  await mkdir(path.join(hostDir, 'requests'), { recursive: true });
  await mkdir(path.join(hostDir, 'receipts'), { recursive: true });
  await mkdir(path.join(hostDir, 'claims'), { recursive: true });
  await mkdir(transcriptRoot, { recursive: true });
  t.onTestFinished(async () => { await rm(dir, { recursive: true, force: true }); });

  let now = Date.parse('2026-12-26T02:30:00.000Z');
  const installationId = randomUUID();
  const enabledAt = new Date(now).toISOString();
  await writeFile(path.join(hostDir, 'permit.json'), JSON.stringify({ scope: 'global', installationId, enabledAt }));

  const config: ProviderConfig = {
    scope: 'global',
    directory: hostDir,
    transcriptRoot,
    titles: {},
    installationId,
    enabledAt,
  };
  const controls = createNativeControls(() => now);
  const id = convId(88);
  const bgRev = randomUUID();
  const approvalId = 'd'.repeat(64);
  const stateToken = 'e'.repeat(64);

  const answerSidecar = async (stateResult: object) => {
    const requestsDir = path.join(hostDir, 'requests');
    let answeredModels = false;
    let answeredPending = false;
    const deadline = Date.now() + 3_000;
    while (!answeredPending && Date.now() < deadline) {
      const files = await readdir(requestsDir).catch(() => []);
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const req = JSON.parse(await readFile(path.join(requestsDir, file), 'utf8').catch(() => '{}')) as { opId?: string; mode?: string };
        if (!req.opId) continue;
        const receiptFile = path.join(hostDir, 'receipts', `${req.opId}.json`);
        if (req.mode === 'native_models' && !answeredModels) {
          answeredModels = true;
          await writeFile(receiptFile, JSON.stringify({ opId: req.opId, status: 'applied', result: { models: [{ id: 'gemini-test', label: 'Gemini Test' }] } }));
        } else if (req.mode === 'native_pending' && !answeredPending) {
          answeredPending = true;
          await writeFile(receiptFile, JSON.stringify({ opId: req.opId, status: 'applied', result: stateResult }));
        }
      }
      if (!answeredPending) await new Promise(resolve => setTimeout(resolve, 15));
    }
    expect(answeredPending).toBe(true);
  };

  // Boundary case: expired/stale background marker (status='idle', backgroundRunning=false, backgroundState='stale')
  // while Sidecar still reports runState='running', stateToken, and an interaction.
  const staleConversation: Conversation = {
    id,
    status: 'idle',
    revision: bgRev,
    canSteer: false,
    updatedAt: new Date(now - 20 * 60_000).toISOString(),
    lastEvent: bgRev,
    backgroundRunning: false,
    backgroundState: 'stale',
    backgroundUpdatedAt: new Date(now - 20 * 60_000).toISOString(),
  };

  const staleReadPromise = controls.read({ config, conversation: staleConversation });
  await answerSidecar({
    runState: 'running',
    stateToken,
    executionId: 'exec-bg-1',
    backgroundRevision: bgRev,
    interactions: [{ id: approvalId, kind: 'run_command', commandLine: 'echo hi' }],
  });
  const staleSnap = await staleReadPromise;
  expect(staleSnap.canStop).toBe(false);
  expect(staleSnap.stopUnavailable).toBe('background_only');
  expect(staleSnap.runState).toBe('idle');
  expect(staleSnap.requests).toEqual([]);

  // Direct POST stop and POST respond must both be rejected on stale background!
  await expect(controls.submit({ config, conversation: staleConversation }, {
    opId: randomUUID(), revision: bgRev, stateVersion: staleSnap.stateVersion, action: 'stop',
  })).rejects.toMatchObject({ status: 501, code: 'unsupported' });

  await expect(controls.submit({ config, conversation: staleConversation }, {
    opId: randomUUID(), revision: bgRev, stateVersion: staleSnap.stateVersion, action: 'respond',
    requestId: approvalId, result: { decision: 'accept' },
  })).rejects.toMatchObject({ status: 409, code: 'state_changed' });

  // Once genuine fresh foreground turn starts (status='running', background cleared), controls unlock cleanly!
  const fgRev = randomUUID();
  const fgConversation: Conversation = {
    id,
    status: 'running',
    revision: fgRev,
    canSteer: true,
    updatedAt: new Date(now).toISOString(),
    lastEvent: fgRev,
    runRevision: fgRev,
    runStartedAt: new Date(now).toISOString(),
    lastActiveAt: new Date(now).toISOString(),
    backgroundRunning: false,
  };
  const fgReadPromise = controls.read({ config, conversation: fgConversation });
  await answerSidecar({
    runState: 'running',
    stateToken,
    executionId: 'exec-fg-2',
    interactions: [{ id: approvalId, kind: 'run_command', commandLine: 'echo hi' }],
  });
  const fgSnap = await fgReadPromise;
  expect(fgSnap.canStop).toBe(true);
  expect(fgSnap.runState).toBe('waiting');
  expect(fgSnap.requests).toHaveLength(1);
});
