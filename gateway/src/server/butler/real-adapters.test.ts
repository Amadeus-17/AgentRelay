import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compactHistoryEntries } from '../history-payload.js';
import { QuestionTracker } from '../question-tracker.js';
import { questionItemId, serializeQuestionReplies } from '../../shared/async-user-input.js';
import { createNativeControls } from '../providers/antigravity/native-control.js';
import { antigravityRouter } from '../providers/antigravity/index.js';
import { readClaudeHistory, type HistorySession } from '../providers/claude/history.js';
import type { Conversation, ProviderConfig } from '../providers/antigravity/state.js';
import { butlerRouter, type Sources } from './router.js';
import { createOrchestra } from './orchestra.mjs';
import * as libraryMod from './library.mjs';

const ALLOWED_BLOCKER_KEYS = new Set([
  'kind',
  'toolCategory',
  'exitCode',
  'safeReasonTag',
  'count',
  'turnScope',
  'at',
]);

const cleanupFns: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanupFns.splice(0)) await fn();
  vi.unstubAllEnvs();
});

const liveSignal = new AbortController().signal;

function assertPureSafeBlockers(blockers: unknown[], forbiddenSubstrings: string[] = []) {
  expect(Array.isArray(blockers)).toBe(true);
  for (const b of blockers) {
    expect(b && typeof b === 'object' && !Array.isArray(b)).toBe(true);
    for (const k of Object.keys(b as Record<string, unknown>)) {
      expect(ALLOWED_BLOCKER_KEYS.has(k), `Unexpected SafeBlocker key: ${k}`).toBe(true);
    }
  }
  const serialized = JSON.stringify(blockers);
  for (const secret of forbiddenSubstrings) {
    expect(serialized).not.toContain(secret);
  }
}

async function waitForSidecarRequest(requestsDir: string, mode: string): Promise<Record<string, unknown>> {
  let matched: Record<string, unknown> | undefined;
  await expect.poll(async () => {
    const files = (await readdir(requestsDir).catch(() => [])).filter(name => name.endsWith('.json'));
    for (const file of files) {
      const raw = await readFile(path.join(requestsDir, file), 'utf8').catch(() => '{}');
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.mode === mode) {
          matched = parsed;
          return true;
        }
      } catch { /* ignore partial file */ }
    }
    return false;
  }, { timeout: 2500, interval: 25 }).toBe(true);
  return matched!;
}

async function writeSidecarReceipt(dir: string, opId: string, result: object) {
  await writeFile(path.join(dir, 'claims', opId), '');
  await writeFile(
    path.join(dir, 'receipts', `${opId}.json`),
    JSON.stringify({ opId, status: 'applied', result }),
  );
}

async function makeAntigravityEnrollment(chats: Array<{ id: string; title: string }>, clockNow: number) {
  const tmp = await mkdtemp(path.join(tmpdir(), 'butler-p2-ag-'));
  const root = await realpath(tmp);
  const dir = path.join(root, 'bridge');
  const transcriptRoot = path.join(root, 'transcripts');
  for (const sub of ['requests', 'receipts', 'claims']) {
    await mkdir(path.join(dir, sub), { recursive: true });
  }
  await mkdir(transcriptRoot, { recursive: true });
  const installationId = randomUUID();
  const enabledAt = new Date(clockNow).toISOString();
  const configPath = path.join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    mode: 'installed',
    scope: 'global',
    enabledAt,
    installationId,
    transcriptRoot,
  }));
  await writeFile(path.join(dir, 'permit.json'), JSON.stringify({
    scope: 'global',
    enabledAt,
    installationId,
  }));
  await writeFile(path.join(dir, 'catalog.json'), JSON.stringify({
    installationId,
    indexing: false,
    items: chats.map(c => ({
      id: c.id,
      title: c.title,
      updatedAt: enabledAt,
      project: { id: '30677004-e008-4bbb-9155-895e49778185', name: 'DeskDuo-AG' },
      hasHistory: true,
    })),
  }));
  await writeFile(path.join(dir, 'heartbeat.json'), JSON.stringify({
    at: enabledAt,
    idleTransport: 'native',
    nativeControls: 1,
  }));
  const config: ProviderConfig = {
    scope: 'global',
    directory: dir,
    transcriptRoot,
    titles: {},
    installationId,
    enabledAt,
  };
  cleanupFns.push(async () => rm(root, { recursive: true, force: true }));
  return {
    root,
    dir,
    transcriptRoot,
    configPath,
    config,
    installationId,
    enabledAt,
    async appendEvent(conversationId: string, fields: Record<string, unknown>, atIso: string) {
      const id = randomUUID();
      await appendFile(
        path.join(dir, 'events.jsonl'),
        JSON.stringify({ id, conversationId, at: atIso, ...fields }) + '\n',
      );
      return id;
    },
    async appendTranscript(conversationId: string, stepIndex: number, type: string, source: string, content: string, atIso: string) {
      const logDir = path.join(transcriptRoot, conversationId, '.system_generated', 'logs');
      await mkdir(logDir, { recursive: true });
      await appendFile(
        path.join(logDir, 'transcript.jsonl'),
        JSON.stringify({ step_index: stepIndex, type, source, status: 'DONE', created_at: atIso, content }) + '\n',
      );
    },
  };
}

describe('Phase 2 TDD — Codex Real Read-Only Blocker Adapter', () => {
  it('projects in-memory pendingServerRequests + QuestionTracker with 0 RPCs, verifies active turn, and strips all raw secrets', async () => {
    const buildCodexBlockerSnapshot = (libraryMod as any).buildCodexBlockerSnapshot as (
      threadId: string,
      pendingRequests: Array<{ requestId: number | string; method: string; params: unknown }>,
      pendingQuestionIds: Set<string>,
      hint?: { scope?: string; state?: string; activeTurnId?: string | null },
    ) => { blockers: unknown[]; detailUnavailable?: boolean; waitingDetailStatus?: string };
    expect(typeof buildCodexBlockerSnapshot).toBe('function');

    const tracker = new QuestionTracker();
    tracker.ingest('cx-live', [
      {
        type: 'agentMessage',
        id: 'msg-q1',
        questions: [
          { title: 'CODEX_Q_SECRET_ONE', options: ['A', 'B'] },
          { title: 'CODEX_Q_SECRET_TWO', options: null },
        ],
      },
      {
        type: 'agentMessage',
        id: 'msg-q2',
        questions: [{ title: 'CODEX_Q_SECRET_ANSWERED', options: ['C'] }],
      },
      {
        type: 'userMessage',
        content: [{
          type: 'text',
          text: serializeQuestionReplies([
            { questionItemId: questionItemId('msg-q2', 0), question: 'CODEX_Q_SECRET_ANSWERED', answer: 'C' },
          ]),
        }],
      },
    ]);
    expect(tracker.pendingIds('cx-live').size).toBe(2);

    const pendingServerRequests = [
      {
        requestId: 'desktop:1',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'cx-live',
          turnId: 'turn-active',
          command: 'curl --token=CODEX_APPROVAL_CMD_SECRET https://internal',
        },
      },
      {
        requestId: 'desktop:2',
        method: 'item/fileChange/requestApproval',
        params: {
          threadId: 'cx-live',
          turnId: 'turn-active',
          path: 'C:\\Users\\alice\\.env.secret',
          diff: '+API_KEY=CODEX_FILE_DIFF_SECRET',
        },
      },
      {
        requestId: 'desktop:3',
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'cx-live',
          turnId: 'turn-active',
          permissions: { host: 'CODEX_PERM_SECRET_HOST' },
        },
      },
      {
        requestId: 'desktop:4',
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 'cx-live',
          turnId: 'turn-active',
          questions: [{ id: 'q', question: 'CODEX_USER_INPUT_SECRET' }],
        },
      },
      // Stale request from an already-completed turn on the same thread MUST be excluded when activeTurnId differs
      {
        requestId: 'desktop:5',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'cx-live',
          turnId: 'turn-stale-old',
          command: 'rm -rf CODEX_STALE_SECRET',
        },
      },
      // Request for a DIFFERENT thread MUST be excluded
      {
        requestId: 'desktop:6',
        method: 'item/fileChange/requestApproval',
        params: {
          threadId: 'cx-other',
          turnId: 'turn-other',
          path: 'OTHER_THREAD_SECRET',
        },
      },
    ];

    const secrets = [
      'CODEX_Q_SECRET_ONE',
      'CODEX_Q_SECRET_TWO',
      'CODEX_Q_SECRET_ANSWERED',
      'CODEX_APPROVAL_CMD_SECRET',
      'CODEX_FILE_DIFF_SECRET',
      'CODEX_PERM_SECRET_HOST',
      'CODEX_USER_INPUT_SECRET',
      'CODEX_STALE_SECRET',
      'OTHER_THREAD_SECRET',
      '.env.secret',
    ];

    const snap = buildCodexBlockerSnapshot('cx-live', pendingServerRequests, tracker.pendingIds('cx-live'), {
      state: 'waiting',
      activeTurnId: 'turn-active',
    });
    expect(snap.waitingDetailStatus).toBe('verified');
    expect(snap.detailUnavailable).not.toBe(true);
    assertPureSafeBlockers(snap.blockers, secrets);

    expect(snap.blockers).toEqual(
      expect.arrayContaining([
        { kind: 'approval_required', toolCategory: 'shell', turnScope: 'live_pending' },
        { kind: 'approval_required', toolCategory: 'file_edit', turnScope: 'live_pending' },
        { kind: 'approval_required', toolCategory: 'permission', turnScope: 'live_pending' },
        // 1 requestUserInput + 2 QuestionTracker pending IDs = count 3
        { kind: 'question_pending', toolCategory: 'user_input', turnScope: 'live_pending', count: 3 },
      ]),
    );
    // Ensure stale turn-stale-old shell approval was NOT counted (shell approval count is 1, i.e., no count property)
    const shellApproval = (snap.blockers as any[]).find(b => b.kind === 'approval_required' && b.toolCategory === 'shell');
    expect(shellApproval.count).toBeUndefined();

    // Waiting with zero pending requests and zero questions -> honest detailUnavailable boundary
    const emptyWait = buildCodexBlockerSnapshot('cx-empty-wait', pendingServerRequests, tracker.pendingIds('cx-empty-wait'), {
      state: 'waiting',
    });
    expect(emptyWait.blockers).toEqual([]);
    expect(emptyWait.detailUnavailable).toBe(true);
    expect(emptyWait.waitingDetailStatus).toBe('unavailable');
  });

  it('extracts ONLY current_turn failure from real compactHistoryEntries (aggregatedOutput: null), omits resolved failures 5 turns ago, and filters stale turn requests against newestPage.activeTurnId', async () => {
    const buildCodexBlockerSnapshot = (libraryMod as any).buildCodexBlockerSnapshot;
    const now = Date.now();

    // Real 6-turn Codex history passed through REAL compactHistoryEntries()
    const rawCurrentFailEntries = [
      { turnId: 'turn-1', startedAtMs: now - 60_000, completedAtMs: now - 59_000, item: { type: 'userMessage', content: [{ type: 'text', text: '第一轮跑旧构建' }] } },
      {
        turnId: 'turn-1',
        startedAtMs: now - 58_000,
        completedAtMs: now - 57_000,
        item: {
          type: 'commandExecution',
          command: 'oldbuild --password OLD_TURN_SECRET_1',
          status: 'failed',
          exitCode: 1,
          aggregatedOutput: 'old error output OLD_TURN_SECRET_2',
        },
      },
      { turnId: 'turn-1', startedAtMs: now - 56_000, completedAtMs: now - 55_000, item: { type: 'agentMessage', text: '第一轮已处理' } },
      { turnId: 'turn-2', startedAtMs: now - 50_000, completedAtMs: now - 49_000, item: { type: 'userMessage', content: [{ type: 'text', text: '第二轮' }] } },
      { turnId: 'turn-2', startedAtMs: now - 48_000, completedAtMs: now - 47_000, item: { type: 'agentMessage', text: '第二轮完成' } },
      { turnId: 'turn-3', startedAtMs: now - 40_000, completedAtMs: now - 39_000, item: { type: 'userMessage', content: [{ type: 'text', text: '第三轮' }] } },
      { turnId: 'turn-3', startedAtMs: now - 38_000, completedAtMs: now - 37_000, item: { type: 'agentMessage', text: '第三轮完成' } },
      { turnId: 'turn-4', startedAtMs: now - 30_000, completedAtMs: now - 29_000, item: { type: 'userMessage', content: [{ type: 'text', text: '第四轮' }] } },
      { turnId: 'turn-4', startedAtMs: now - 28_000, completedAtMs: now - 27_000, item: { type: 'agentMessage', text: '第四轮完成' } },
      { turnId: 'turn-5', startedAtMs: now - 20_000, completedAtMs: now - 19_000, item: { type: 'userMessage', content: [{ type: 'text', text: '第五轮' }] } },
      { turnId: 'turn-5', startedAtMs: now - 18_000, completedAtMs: now - 17_000, item: { type: 'agentMessage', text: '第五轮完成' } },
      { turnId: 'turn-6', startedAtMs: now - 10_000, completedAtMs: now - 9_000, item: { type: 'userMessage', content: [{ type: 'text', text: '第六轮执行部署检查' }] } },
      {
        turnId: 'turn-6',
        startedAtMs: now - 8_000,
        completedAtMs: now - 7_000,
        item: {
          type: 'commandExecution',
          command: 'deploy --password CUR_TURN_SECRET_1 --token=CUR_TURN_SECRET_2',
          status: 'failed',
          exitCode: 2,
          aggregatedOutput: 'fatal stderr CUR_TURN_SECRET_3',
        },
      },
      { turnId: 'turn-6', startedAtMs: now - 6_000, completedAtMs: now - 5_000, item: { type: 'agentMessage', text: '部署检查退出码异常' } },
    ];
    const compactedWithCurrentFail = compactHistoryEntries(rawCurrentFailEntries);
    expect((compactedWithCurrentFail[12]!.item as any).aggregatedOutput).toBeNull();

    // Case A: turn-6 has exitCode: 2 failure + stale pending request for turn-1 + live pending request for turn-6
    const tracker = new QuestionTracker();
    const pendingReqs = [
      { requestId: 'desktop:old', method: 'item/fileChange/requestApproval', params: { threadId: 'cx-1', turnId: 'turn-1', path: 'OLD_REQ_SECRET' } },
      { requestId: 'desktop:live', method: 'item/fileChange/requestApproval', params: { threadId: 'cx-1', turnId: 'turn-6', path: 'LIVE_REQ_SECRET' } },
    ];
    let capturedSummarize: any;
    const model = vi.fn(async (payload: unknown, _sig: AbortSignal, task: string) => {
      if (task === 'plan') return { kind: 'read', query: '部署检查', agent: 'codex', follow: false };
      capturedSummarize = payload;
      return '当前轮命令退出码 2 且等待文件修改确认 [1]';
    });
    const run = createOrchestra(model);
    try {
      await run(
        { text: '部署检查卡在哪？', style: '', previous: [] },
        {
          list: async (agent: string) => ({
            provider: agent,
            data: agent === 'codex'
              ? [{ id: 'cx-1', name: '部署检查', projectName: 'DeskDuo', status: { type: 'active', activeFlags: [{ type: 'waitingOnUserInput' }] }, updatedAt: now }]
              : [],
          }),
          history: async () => ({
            items: compactedWithCurrentFail,
            nextCursor: null,
            activeTurnId: 'turn-6',
            turns: [
              { id: 'turn-6', status: 'inProgress', startedAt: null, completedAt: null, durationMs: null },
              { id: 'turn-1', status: 'completed', startedAt: null, completedAt: null, durationMs: null },
            ],
            turnsCursor: null,
          }),
          blockers: async (_agent: string, id: string, hint: any) =>
            buildCodexBlockerSnapshot(id, pendingReqs, tracker.pendingIds(id), hint),
        },
        'codex-p2-sid',
        liveSignal,
      );

      const src = capturedSummarize.sources[0];
      expect(src.waitingDetailStatus).toBe('verified');
      assertPureSafeBlockers(src.blockers, [
        'OLD_TURN_SECRET_1', 'OLD_TURN_SECRET_2',
        'CUR_TURN_SECRET_1', 'CUR_TURN_SECRET_2', 'CUR_TURN_SECRET_3',
        'OLD_REQ_SECRET', 'LIVE_REQ_SECRET', 'deploy', 'oldbuild',
      ]);
      // Only turn-6's file_edit approval (count undefined = 1, turn-1 stale dropped!) and turn-6's exitCode: 2 failure (turn-1 exitCode: 1 omitted!)
      expect(src.blockers).toEqual([
        { kind: 'approval_required', toolCategory: 'file_edit', turnScope: 'live_pending' },
        expect.objectContaining({
          kind: 'command_failed',
          toolCategory: 'shell',
          exitCode: 2,
          safeReasonTag: 'nonzero_exit',
          turnScope: 'current_turn',
        }),
      ]);
      expect(JSON.stringify(capturedSummarize)).not.toContain('CUR_TURN_SECRET');
      expect(JSON.stringify(capturedSummarize)).not.toContain('OLD_TURN_SECRET');

      // Case B: turn-1 failed 5 turns ago, turn-6 succeeded cleanly -> ZERO failure blockers!
      const rawResolvedEntries = rawCurrentFailEntries.filter((_, idx) => idx !== 12);
      const compactedResolved = compactHistoryEntries(rawResolvedEntries);
      capturedSummarize = undefined;
      await run(
        { text: '部署检查进展怎么样？', style: '', previous: [] },
        {
          list: async (agent: string) => ({
            provider: agent,
            data: agent === 'codex'
              ? [{ id: 'cx-1', name: '部署检查', projectName: 'DeskDuo', status: { type: 'idle' }, updatedAt: now }]
              : [],
          }),
          history: async () => ({
            items: compactedResolved,
            nextCursor: null,
            activeTurnId: null,
            turns: [{ id: 'turn-6', status: 'completed', startedAt: null, completedAt: null, durationMs: null }],
            turnsCursor: null,
          }),
          blockers: async (_agent: string, id: string, hint: any) =>
            buildCodexBlockerSnapshot(id, [], tracker.pendingIds(id), hint),
        },
        'codex-p2-sid-2',
        liveSignal,
      );
      expect(capturedSummarize.sources[0].blockers).toEqual([]);
    } finally {
      run.close();
    }
  });
});

describe('Phase 2 TDD — Antigravity Strictly Non-Mutating peekState() & Budgeted peekBlockers()', () => {
  it('peekState NEVER mutates versions/stateVersion, NEVER calls modelReader, reuses cache in 0ms, and truly cancels on timeout or AbortSignal', async () => {
    let clockNow = Date.now() - 60_000;
    const chat1 = '20000000-0000-4000-8000-000000000101';
    const chat2 = '20000000-0000-4000-8000-000000000102';
    const env = await makeAntigravityEnrollment([
      { id: chat1, title: 'AG 会话 1' },
      { id: chat2, title: 'AG 会话 2' },
    ], clockNow);

    const modelReader = vi.fn(async () => [{ id: 'gemini-test-medium', label: 'Gemini Test' }]);
    const controls = createNativeControls(() => clockNow, { modelReader } as any) as any;
    expect(typeof controls.peekState).toBe('function');

    const revision1 = randomUUID();
    const conv1: Conversation = {
      id: chat1,
      status: 'running',
      revision: revision1,
      canSteer: true,
      updatedAt: new Date(clockNow).toISOString(),
      lastEvent: revision1,
    };
    const target1 = { config: env.config, conversation: conv1 };
    const requestsDir = path.join(env.dir, 'requests');

    // Step 1: Normal mobile control read populates versions with stateVersion V1
    const stateToken = 'a'.repeat(64);
    const approvalId = 'b'.repeat(64);
    const readPromise = controls.read(target1);
    const pendingReq = await waitForSidecarRequest(requestsDir, 'native_pending');
    await writeSidecarReceipt(env.dir, String(pendingReq.opId), {
      runState: 'running',
      stateToken,
      interactions: [
        { id: approvalId, kind: 'run_command', commandLine: 'echo AG_PEEK_CMD_SECRET' },
      ],
    });
    const initial = await readPromise;
    expect(initial.stateVersion).toBeTruthy();
    expect(modelReader).toHaveBeenCalledTimes(1);
    modelReader.mockClear();

    // Step 2: peekState reuses cached state in 0ms, NEVER calls modelReader, NEVER mutates stateVersion!
    const t0 = performance.now();
    const peekCached = await controls.peekState(target1, 2000);
    const elapsedCached = performance.now() - t0;
    expect(elapsedCached).toBeLessThan(200);
    expect(peekCached).toMatchObject({
      runState: 'waiting',
      waiting: true,
      fromCache: true,
    });
    expect(peekCached.requests).toHaveLength(1);
    expect(modelReader).toHaveBeenCalledTimes(0);
    expect(await readdir(requestsDir)).toEqual([]);

    // Step 3: Even after peekState runs a live sidecar probe on chat2, modelReader is STILL 0 times and chat1's stateVersion V1 still submits cleanly!
    const revision2 = randomUUID();
    const conv2: Conversation = {
      id: chat2,
      status: 'running',
      revision: revision2,
      canSteer: true,
      updatedAt: new Date(clockNow).toISOString(),
      lastEvent: revision2,
    };
    const target2 = { config: env.config, conversation: conv2 };
    const peekLivePromise = controls.peekState(target2, 2000);
    const liveSidecarReq = await waitForSidecarRequest(requestsDir, 'native_pending');
    await writeSidecarReceipt(env.dir, String(liveSidecarReq.opId), {
      runState: 'running',
      stateToken: 'c'.repeat(64),
      interactions: [
        { id: 'd'.repeat(64), kind: 'ask_question', questions: [{ question: 'AG_PEEK_Q_SECRET', isMultiSelect: false, options: [{ id: 'o1', text: 'Yes' }] }] },
      ],
    });
    const peekLive = await peekLivePromise;
    expect(peekLive).toMatchObject({ runState: 'waiting', waiting: true, fromCache: false });
    expect(peekLive.requests).toHaveLength(1);
    expect(modelReader).toHaveBeenCalledTimes(0);
    // Verify chat2's peekState did NOT populate versions for submit!
    await expect(controls.submit(target2, {
      opId: randomUUID(),
      revision: revision2,
      stateVersion: randomUUID(),
      action: 'stop',
    })).rejects.toMatchObject({ code: 'state_changed' });

    // And chat1's original stateVersion V1 from before peekState MUST STILL WORK for concurrent mobile approval!
    const submitReceipt = await controls.submit(target1, {
      opId: randomUUID(),
      revision: revision1,
      stateVersion: initial.stateVersion,
      action: 'respond',
      requestId: approvalId,
      result: { decision: 'accept' },
    });
    expect(submitReceipt).toMatchObject({ action: 'respond', status: 'pending' });
    // Clean up the submit request file so requestsDir is clean for cancellation assertions
    for (const f of await readdir(requestsDir)) await rm(path.join(requestsDir, f), { force: true });

    // Step 4: True cancellation on timeoutMs (NO sidecar reply) — resolves promptly and cleans up request files!
    const chat3 = '20000000-0000-4000-8000-000000000103';
    const target3 = {
      config: env.config,
      conversation: {
        id: chat3,
        status: 'running' as const,
        revision: randomUUID(),
        canSteer: true,
        updatedAt: new Date(clockNow).toISOString(),
        lastEvent: randomUUID(),
      },
    };
    const tTimeout = performance.now();
    const timedOut = await controls.peekState(target3, 180);
    const timeoutElapsed = performance.now() - tTimeout;
    expect(timedOut).toBeNull();
    expect(timeoutElapsed).toBeLessThan(1200);
    expect(await readdir(requestsDir)).toEqual([]);
    expect(modelReader).toHaveBeenCalledTimes(0);

    // Step 5: True cancellation on AbortSignal — aborts immediately and cleans up request files!
    const ac = new AbortController();
    const abortStart = performance.now();
    const abortPromise = controls.peekState(target3, 5000, ac.signal);
    await waitForSidecarRequest(requestsDir, 'native_pending');
    ac.abort();
    const aborted = await abortPromise;
    expect(aborted).toBeNull();
    expect(performance.now() - abortStart).toBeLessThan(1000);
    expect(await readdir(requestsDir)).toEqual([]);
    expect(modelReader).toHaveBeenCalledTimes(0);
  });

  it('antigravityRouter.peekBlockers enforces fan-out cap (<=2 concurrent, <=3 threads/batch), degrades to detailUnavailable on timeout, yields honest waiting fallback, and omits superseded completion failures', async () => {
    let clockNow = Date.now() - 60_000;
    const c1 = '30000000-0000-4000-8000-000000000001';
    const c2 = '30000000-0000-4000-8000-000000000002';
    const c3 = '30000000-0000-4000-8000-000000000003';
    const c4 = '30000000-0000-4000-8000-000000000004';
    const cFailCurrent = '30000000-0000-4000-8000-000000000005';
    const cFailSupersededHook = '30000000-0000-4000-8000-000000000006';
    const cFailSupersededTranscript = '30000000-0000-4000-8000-000000000007';

    const env = await makeAntigravityEnrollment([
      { id: c1, title: 'AG 活跃 1' },
      { id: c2, title: 'AG 活跃 2' },
      { id: c3, title: 'AG 活跃 3' },
      { id: c4, title: 'AG 活跃 4' },
      { id: cFailCurrent, title: 'AG 当前失败' },
      { id: cFailSupersededHook, title: 'AG 旧失败已恢复' },
      { id: cFailSupersededTranscript, title: 'AG 转录已覆盖旧失败' },
    ], clockNow);

    const t = (offsetMs: number) => new Date(clockNow + offsetMs).toISOString();
    // c1..c4 are running foreground runs
    for (const cid of [c1, c2, c3, c4]) {
      await env.appendTranscript(cid, 0, 'USER_INPUT', 'USER_EXPLICIT', '开始任务', t(100));
      await env.appendEvent(cid, { kind: 'started', invocation: 0 }, t(200));
    }
    // cFailCurrent: started -> stopped(ERROR) -> NO newer messages after endedAt
    await env.appendTranscript(cFailCurrent, 0, 'USER_INPUT', 'USER_EXPLICIT', '运行任务', t(100));
    await env.appendEvent(cFailCurrent, { kind: 'started', invocation: 0 }, t(200));
    await env.appendEvent(cFailCurrent, { kind: 'stopped', fullyIdle: true, terminationReason: 'ERROR' }, t(300));

    // cFailSupersededHook: started -> stopped(ERROR) -> started -> stopped(NO_TOOL_CALL)
    await env.appendTranscript(cFailSupersededHook, 0, 'USER_INPUT', 'USER_EXPLICIT', '第一次运行', t(100));
    await env.appendEvent(cFailSupersededHook, { kind: 'started', invocation: 0 }, t(200));
    await env.appendEvent(cFailSupersededHook, { kind: 'stopped', fullyIdle: true, terminationReason: 'ERROR' }, t(300));
    await env.appendEvent(cFailSupersededHook, { kind: 'started', invocation: 0 }, t(400));
    await env.appendTranscript(cFailSupersededHook, 1, 'PLANNER_RESPONSE', 'MODEL', '第二次运行成功', t(450));
    await env.appendEvent(cFailSupersededHook, { kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }, t(500));

    // cFailSupersededTranscript: started -> stopped(ERROR) at t(300), THEN a newer user/assistant turn at t(10_000)!
    await env.appendTranscript(cFailSupersededTranscript, 0, 'USER_INPUT', 'USER_EXPLICIT', '第一轮失败', t(100));
    await env.appendEvent(cFailSupersededTranscript, { kind: 'started', invocation: 0 }, t(200));
    await env.appendEvent(cFailSupersededTranscript, { kind: 'stopped', fullyIdle: true, terminationReason: 'ERROR' }, t(300));
    await env.appendTranscript(cFailSupersededTranscript, 1, 'USER_INPUT', 'USER_EXPLICIT', '第二轮继续', t(10_000));
    await env.appendTranscript(cFailSupersededTranscript, 2, 'PLANNER_RESPONSE', 'MODEL', '第二轮完成', t(12_000));

    clockNow += 15_000;
    await writeFile(path.join(env.dir, 'heartbeat.json'), JSON.stringify({
      at: new Date(clockNow).toISOString(),
      idleTransport: 'native',
      nativeControls: 1,
    }));

    const stopAg = new AbortController();
    cleanupFns.push(async () => stopAg.abort());
    const ag = antigravityRouter({
      configPath: env.configPath,
      publish: () => {},
      clock: () => clockNow,
      polling: false,
      signal: stopAg.signal,
    }) as any;
    expect(typeof ag.peekBlockers).toBe('function');
    expect(typeof ag.reads.blockers).toBe('function');

    const requestsDir = path.join(env.dir, 'requests');

    // 1. Concurrency cap (<=2 concurrent) + batch cap (<=3 distinct AG threads):
    // Start 2 slow probes (c1 and c2) concurrently.
    const p1 = ag.peekBlockers(c1, { state: 'waiting' }, AbortSignal.timeout(1500));
    const p2 = ag.peekBlockers(c2, { state: 'waiting' }, AbortSignal.timeout(1500));
    await expect.poll(async () => (await readdir(requestsDir)).filter(f => f.endsWith('.json')).length, { timeout: 1500 }).toBe(2);

    // 3rd concurrent probe (c3) MUST immediately degrade (<=2 concurrent cap!)
    const p3Overflow = await ag.peekBlockers(c3, { state: 'waiting' }, AbortSignal.timeout(1500));
    expect(p3Overflow).toMatchObject({ blockers: [], detailUnavailable: true });

    // Respond to c1 & c2 sidecar probes (with secret payloads that MUST be stripped!)
    const reqFiles = (await readdir(requestsDir)).filter(f => f.endsWith('.json'));
    for (const file of reqFiles) {
      const req = JSON.parse(await readFile(path.join(requestsDir, file), 'utf8')) as { opId: string; conversationId: string };
      if (req.conversationId === c1) {
        await writeSidecarReceipt(env.dir, req.opId, {
          runState: 'running',
          stateToken: '1'.repeat(64),
          interactions: [
            { id: 'a'.repeat(64), kind: 'run_command', commandLine: 'deploy --password AG_SECRET_CMD_1' },
            { id: 'b'.repeat(64), kind: 'file_permission', action: 'write', target: 'C:\\Users\\alice\\AG_SECRET_PATH', description: 'AG_SECRET_DESC', canAllow: true },
          ],
        });
      } else {
        await writeSidecarReceipt(env.dir, req.opId, {
          runState: 'running',
          stateToken: '2'.repeat(64),
          interactions: [
            { id: 'c'.repeat(64), kind: 'ask_question', questions: [{ question: 'AG_SECRET_Q_2', isMultiSelect: false, options: [{ id: 'yes', text: 'Yes' }] }] },
          ],
        });
      }
    }
    const [r1, r2] = await Promise.all([p1, p2]);
    assertPureSafeBlockers(r1.blockers, ['AG_SECRET_CMD_1', 'AG_SECRET_PATH', 'AG_SECRET_DESC']);
    expect(r1.blockers).toEqual(
      expect.arrayContaining([
        { kind: 'approval_required', toolCategory: 'shell', turnScope: 'live_pending' },
        { kind: 'approval_required', toolCategory: 'permission', turnScope: 'live_pending' },
      ]),
    );
    assertPureSafeBlockers(r2.blockers, ['AG_SECRET_Q_2']);
    expect(r2.blockers).toEqual([
      { kind: 'question_pending', toolCategory: 'user_input', turnScope: 'live_pending' },
    ]);

    // Now probe c3 (3rd distinct thread in this batch) — times out cleanly on AbortSignal -> detailUnavailable: true!
    const r3Timeout = await ag.peekBlockers(c3, { state: 'waiting' }, AbortSignal.timeout(180));
    expect(r3Timeout).toMatchObject({ blockers: [], detailUnavailable: true });
    expect(await readdir(requestsDir)).toEqual([]);

    // Now probe c4 (4th distinct thread in the same batch window) — degraded immediately without creating any sidecar request!
    const r4BatchCap = await ag.peekBlockers(c4, { state: 'waiting' }, AbortSignal.timeout(1500));
    expect(r4BatchCap).toMatchObject({ blockers: [], detailUnavailable: true });
    expect(await readdir(requestsDir)).toEqual([]);

    // 2. End-to-end orchestra checks:
    // (a) Waiting AG thread whose probe fails/times out yields exact honest fallback phrase!
    // (b) Current completion failure surfaced once; superseded failures omitted!
    let summarizePayload: any;
    let nextQuery = 'AG 活跃 4';
    const model = vi.fn(async (payload: unknown, _sig: AbortSignal, task: string) => {
      if (task === 'plan') return { kind: 'read', query: nextQuery, agent: 'antigravity', follow: false };
      summarizePayload = payload;
      return '状态已检查 [1]';
    });
    const run = createOrchestra(model);
    try {
      const agList = async (agent: string) => {
        if (agent !== 'antigravity') return { provider: agent, data: [] };
        const real = await ag.reads.list(80);
        // Simulate c4 reported as waiting when detail probe degrades
        return {
          ...real,
          data: real.data.map((row: any) => (row.id === c4 ? { ...row, status: 'waiting' } : row)),
        };
      };
      const agRead = {
        list: agList,
        history: (agent: string, id: string, before?: string) => ag.reads.history(id, 36, before),
        blockers: (_agent: string, id: string, hint: any) => ag.peekBlockers(id, hint, AbortSignal.timeout(180)),
      };

      // (a) Waiting without detail -> exact honest fallback phrase!
      nextQuery = 'AG 活跃 4';
      const waitReply = await run({ text: 'AG 活跃 4 卡在哪？', style: '', previous: [] }, agRead, 'ag-sid-wait', liveSignal);
      expect(summarizePayload.sources[0].waitingDetailStatus).toBe('unavailable');
      expect(waitReply.reply).toContain('有待处理事项，详情未获取，请打开原会话核对');

      // (b) Current completion failure -> exactly 1 turn_failed blocker (NOT duplicated!)
      nextQuery = 'AG 当前失败';
      await run({ text: 'AG 当前失败卡在哪？', style: '', previous: [] }, agRead, 'ag-sid-fail1', liveSignal);
      expect(summarizePayload.sources[0].blockers).toEqual([
        expect.objectContaining({
          kind: 'turn_failed',
          toolCategory: 'other',
          safeReasonTag: 'unknown',
          turnScope: 'current_turn',
        }),
      ]);
      expect(summarizePayload.sources[0].blockers[0].count).toBeUndefined();

      // (c) Superseded by newer hook run -> ZERO blockers!
      nextQuery = 'AG 旧失败已恢复';
      await run({ text: 'AG 旧失败已恢复怎么样？', style: '', previous: [] }, agRead, 'ag-sid-fail2', liveSignal);
      expect(summarizePayload.sources[0].blockers).toEqual([]);

      // (d) Superseded by newer transcript messages after completion.endedAt -> ZERO blockers!
      nextQuery = 'AG 转录已覆盖旧失败';
      await run({ text: 'AG 转录已覆盖旧失败怎么样？', style: '', previous: [] }, agRead, 'ag-sid-fail3', liveSignal);
      expect(summarizePayload.sources[0].blockers).toEqual([]);
    } finally {
      run.close();
    }
  });
});

describe('Phase 2 TDD — Claude Real Read-Only Blocker Adapter', () => {
  it('filters live vs expired requests, checks conversation.id + runtime scope, excludes detailText secret canaries & runtime scope strings, omits old resolved tool failures, and emits honest fallback when waiting without live details', async () => {
    const buildClaudeBlockerSnapshot = (libraryMod as any).buildClaudeBlockerSnapshot as (
      id: string,
      headPage: unknown,
      hint?: { scope?: string; state?: string },
      nowMs?: number,
    ) => { blockers: unknown[]; detailUnavailable?: boolean; waitingDetailStatus?: string };
    expect(typeof buildClaudeBlockerSnapshot).toBe('function');

    const nowMs = Date.now();
    const futureIso = new Date(nowMs + 5 * 60_000).toISOString();
    const pastIso = new Date(nowMs - 5 * 60_000).toISOString();
    const createdIso = new Date(nowMs - 60_000).toISOString();

    const runtime = {
      kind: 'wsl' as const,
      label: 'WSL · Ubuntu-24.04 · alice_secret_user',
      distribution: 'Ubuntu-24.04',
      user: 'alice_secret_user',
      storageKey: 'CLAUDE_SCOPE_SECRET_STORAGE_KEY',
      key: 'CLAUDE_SCOPE_SECRET_RUNTIME_KEY',
    };
    const expectedScope = JSON.stringify([runtime.kind, runtime.distribution, runtime.user, runtime.storageKey]);
    const convId = '40000000-0000-4000-8000-000000000001';

    const headPageWithLiveAndExpired = {
      provider: 'claude',
      conversationId: convId,
      conversation: {
        id: convId,
        title: 'Claude 安全测试',
        project: { id: 'p1', name: 'DeskDuo', cwd: '/home/alice_secret_user/DeskDuo' },
        updatedAt: new Date(nowMs).toISOString(),
        status: 'waiting',
        revision: randomUUID(),
        managed: true,
        requiresHandoff: false,
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
        canSend: false,
        canStop: true,
        runtime,
        desktop: {
          binding: 'f'.repeat(64),
          controls: 'ready',
          status: 'waiting',
          requests: [
            {
              id: 'desk-live-edit',
              toolName: 'Edit',
              input: { file_path: '/home/alice_secret_user/.env', new_string: 'CLAUDE_DESKTOP_EDIT_SECRET' },
              createdAt: createdIso,
              expiresAt: futureIso,
            },
            {
              id: 'desk-expired',
              toolName: 'Grep',
              input: { pattern: 'EXPIRED_DESKTOP_SECRET' },
              createdAt: new Date(nowMs - 10 * 60_000).toISOString(),
              expiresAt: pastIso,
            },
          ],
        },
      },
      requests: [
        {
          id: 'cli-live-bash',
          toolName: 'Bash',
          input: { command: 'psql --password CLAUDE_LIVE_BASH_SECRET' },
          createdAt: createdIso,
          expiresAt: futureIso,
        },
        {
          id: 'cli-live-ask',
          toolName: 'AskUserQuestion',
          input: { questions: [{ question: 'CLAUDE_LIVE_ASK_SECRET', options: [] }] },
          questions: [{ question: 'CLAUDE_LIVE_ASK_SECRET', options: [{ label: '确认' }] }],
          createdAt: createdIso,
          expiresAt: futureIso,
        },
        {
          id: 'cli-expired-mcp',
          toolName: 'mcp__github__create_issue',
          input: { token: 'CLAUDE_EXPIRED_MCP_SECRET' },
          createdAt: new Date(nowMs - 10 * 60_000).toISOString(),
          expiresAt: pastIso,
        },
      ],
      items: [
        // Turn 1: old resolved failure with secret detailText MUST be omitted
        { id: 'u1:text:0', kind: 'user', text: '第一轮任务', createdAt: new Date(nowMs - 30_000).toISOString() },
        { id: 'tool:tu-old', kind: 'tool', text: 'Bash', label: 'Bash', detailText: '{"command":"CLAUDE_OLD_TOOL_SECRET"}', createdAt: new Date(nowMs - 29_000).toISOString() },
        { id: 'tool-result:tu-old', kind: 'tool', text: '工具执行失败', label: '工具结果', status: 'failed', detailText: 'CLAUDE_OLD_DETAIL_SECRET', createdAt: new Date(nowMs - 28_000).toISOString() },
        { id: 'a1:text:0', kind: 'assistant', text: '第一轮问题已经修复。', createdAt: new Date(nowMs - 25_000).toISOString() },
        // Turn 2: current-turn failed tool-result with secret detailText
        { id: 'u2:text:0', kind: 'user', text: '第二轮执行测试', createdAt: new Date(nowMs - 10_000).toISOString() },
        { id: 'tool:tu-cur', kind: 'tool', text: 'Bash', label: 'Bash', detailText: '{"command":"pytest --token CLAUDE_CUR_CMD_SECRET"}', createdAt: new Date(nowMs - 9_000).toISOString() },
        { id: 'tool-result:tu-cur', kind: 'tool', text: '工具执行失败', label: '工具结果', status: 'failed', detailText: 'AssertionError: CLAUDE_CUR_DETAIL_SECRET', createdAt: new Date(nowMs - 8_000).toISOString() },
        { id: 'a2:text:0', kind: 'assistant', text: '测试失败，需要确认下一步操作。', createdAt: new Date(nowMs - 7_000).toISOString() },
      ],
      nextCursor: null,
    };

    const claudeSecrets = [
      'alice_secret_user',
      'CLAUDE_SCOPE_SECRET_STORAGE_KEY',
      'CLAUDE_SCOPE_SECRET_RUNTIME_KEY',
      'CLAUDE_DESKTOP_EDIT_SECRET',
      'EXPIRED_DESKTOP_SECRET',
      'CLAUDE_LIVE_BASH_SECRET',
      'CLAUDE_LIVE_ASK_SECRET',
      'CLAUDE_EXPIRED_MCP_SECRET',
      'CLAUDE_OLD_TOOL_SECRET',
      'CLAUDE_OLD_DETAIL_SECRET',
      'CLAUDE_CUR_CMD_SECRET',
      'CLAUDE_CUR_DETAIL_SECRET',
    ];

    // 1. Scope/ID mismatch fails closed
    const wrongScope = buildClaudeBlockerSnapshot(convId, headPageWithLiveAndExpired, {
      scope: JSON.stringify(['native', null, null, null]),
      state: 'waiting',
    }, nowMs);
    expect(wrongScope).toMatchObject({ blockers: [], detailUnavailable: true, waitingDetailStatus: 'unavailable' });

    const wrongId = buildClaudeBlockerSnapshot('40000000-0000-4000-8000-000000000999', headPageWithLiveAndExpired, {
      scope: expectedScope,
      state: 'waiting',
    }, nowMs);
    expect(wrongId).toMatchObject({ blockers: [], detailUnavailable: true, waitingDetailStatus: 'unavailable' });

    // 2. Valid scope + ID extracts ONLY non-expired live requests, ZERO secrets or runtime scope strings
    const liveSnap = buildClaudeBlockerSnapshot(convId, headPageWithLiveAndExpired, {
      scope: expectedScope,
      state: 'waiting',
    }, nowMs);
    expect(liveSnap.waitingDetailStatus).toBe('verified');
    expect(liveSnap.detailUnavailable).not.toBe(true);
    assertPureSafeBlockers(liveSnap.blockers, claudeSecrets);
    expect(liveSnap.blockers).toEqual(
      expect.arrayContaining([
        { kind: 'approval_required', toolCategory: 'shell', turnScope: 'live_pending', at: createdIso },
        { kind: 'approval_required', toolCategory: 'file_edit', turnScope: 'live_pending', at: createdIso },
        { kind: 'question_pending', toolCategory: 'user_input', turnScope: 'live_pending', at: createdIso },
      ]),
    );
    expect(liveSnap.blockers).toHaveLength(3); // expired mcp + expired desktop grep MUST NOT be present!

    // 3. Full orchestra + butlerRouter integration: NO double counting of live requests, ZERO detailText/scope leak to model!
    const dataDir = await mkdtemp(path.join(tmpdir(), 'butler-p2-cl-'));
    const lifetime = new AbortController();
    let capturedModelInputs: unknown[] = [];
    const model = vi.fn(async (input: unknown, _sig: AbortSignal, task: string) => {
      capturedModelInputs.push({ task, input });
      if (task === 'plan') return { kind: 'read', query: 'Claude 安全测试', agent: 'claude', follow: false };
      return '正在等待审批且当前轮工具执行失败 [1]';
    });

    const claudeHistoryRead = vi.fn(async () => headPageWithLiveAndExpired);
    const sources: Sources = {
      codex: { list: async () => ({ data: [] }), history: async () => ({ items: [] }) },
      antigravity: { list: async () => ({ provider: 'antigravity', data: [] }), history: async () => ({ provider: 'antigravity', items: [] }) },
      claude: {
        list: async () => ({ provider: 'claude', data: [headPageWithLiveAndExpired.conversation], nextCursor: null }),
        history: claudeHistoryRead,
        blockers: async (id, hint) => buildClaudeBlockerSnapshot(id, await claudeHistoryRead(), hint, nowMs),
      },
    };
    const app = express();
    app.use((req, _res, next) => { Object.defineProperty(req, 'secure', { value: true }); next(); });
    app.use('/api/butler', butlerRouter({
      dataDir,
      lifetime: lifetime.signal,
      sources,
      model,
      session: () => ({ sid: 'cl-p2-sid', scope: 'mobile' }),
      ownsPhoneSocket: () => true,
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;
    cleanupFns.push(async () => {
      lifetime.abort();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(dataDir, { recursive: true, force: true });
    });

    const askRes = await fetch(`${origin}/api/butler/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Claude 安全测试卡在哪？' }),
    });
    expect(askRes.status).toBe(200);
    const askJson = await askRes.json();
    expect(askJson.kind).toBe('reply');
    expect(askJson.reply).not.toContain('详情未获取');

    const summarizeCall = capturedModelInputs.find((c: any) => c.task === 'summarize') as any;
    expect(summarizeCall).toBeTruthy();
    const claudeSource = summarizeCall.input.sources[0];
    expect(claudeSource.waitingDetailStatus).toBe('verified');
    // Verify ZERO double counting (each live blocker has no count: 2!) and current-turn tool_failed is shell (NOT old turn 1!)
    assertPureSafeBlockers(claudeSource.blockers, claudeSecrets);
    expect(claudeSource.blockers).toHaveLength(4);
    for (const b of claudeSource.blockers) {
      expect(b.count).toBeUndefined();
    }
    expect(claudeSource.blockers).toEqual(
      expect.arrayContaining([
        { kind: 'approval_required', toolCategory: 'shell', turnScope: 'live_pending', at: createdIso },
        { kind: 'approval_required', toolCategory: 'file_edit', turnScope: 'live_pending', at: createdIso },
        { kind: 'question_pending', toolCategory: 'user_input', turnScope: 'live_pending', at: createdIso },
        expect.objectContaining({ kind: 'tool_failed', toolCategory: 'shell', safeReasonTag: 'tool_error', turnScope: 'current_turn' }),
      ]),
    );
    // Entire outbound payload to the model MUST NOT contain ANY secret canary or Claude runtime scope!
    const serializedAllModelInputs = JSON.stringify(capturedModelInputs);
    for (const secret of claudeSecrets) {
      expect(serializedAllModelInputs).not.toContain(secret);
    }

    // 4. Honest boundary: waiting Claude thread with ONLY expired requests and only an OLD resolved turn failure
    const expiredOnlyPage = {
      ...headPageWithLiveAndExpired,
      conversation: {
        ...headPageWithLiveAndExpired.conversation,
        desktop: {
          binding: 'f'.repeat(64),
          controls: 'off',
          status: 'waiting',
          requests: [],
        },
      },
      requests: [
        {
          id: 'cli-expired-only',
          toolName: 'Bash',
          input: { command: 'EXPIRED_ONLY_SECRET' },
          createdAt: new Date(nowMs - 20 * 60_000).toISOString(),
          expiresAt: pastIso,
        },
      ],
      items: [
        ...headPageWithLiveAndExpired.items.slice(0, 4), // Turn 1 failed tool-result (resolved)
        { id: 'u2:text:0', kind: 'user', text: '第二轮无失败', createdAt: new Date(nowMs - 5_000).toISOString() },
        { id: 'a2:text:0', kind: 'assistant', text: '等待进一步确认', createdAt: new Date(nowMs - 4_000).toISOString() },
      ],
    };
    claudeHistoryRead.mockImplementation(async () => expiredOnlyPage);
    capturedModelInputs = [];
    const expiredRes = await fetch(`${origin}/api/butler/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Claude 安全测试现在卡在哪？' }),
    });
    expect(expiredRes.status).toBe(200);
    const expiredJson = await expiredRes.json();
    const expiredSummarize = (capturedModelInputs.find((c: any) => c.task === 'summarize') as any).input.sources[0];
    expect(expiredSummarize.blockers).toEqual([]);
    expect(expiredSummarize.waitingDetailStatus).toBe('unavailable');
    expect(expiredJson.reply).toContain('有待处理事项，详情未获取，请打开原会话核对');
    expect(JSON.stringify(capturedModelInputs)).not.toContain('EXPIRED_ONLY_SECRET');
    expect(JSON.stringify(capturedModelInputs)).not.toContain('CLAUDE_OLD_DETAIL_SECRET');
  });

  it('extracts ONLY current-turn failed tool_result from a real Claude JSONL file via readClaudeHistory(toolView: summary)', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'butler-p2-cl-jsonl-'));
    const root = await realpath(tmp);
    cleanupFns.push(async () => rm(root, { recursive: true, force: true }));

    const projectDir = path.join(root, 'workspace');
    const claudeProjects = path.join(root, 'claude-home', 'projects');
    const folder = path.join(claudeProjects, 'proj-a');
    await mkdir(projectDir, { recursive: true });
    await mkdir(folder, { recursive: true });

    const sessionId = '50000000-0000-4000-8000-000000000001';
    const jsonlFile = path.join(folder, `${sessionId}.jsonl`);
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 50_000).toISOString();
    const t2 = new Date(Date.now() - 40_000).toISOString();
    const t3 = new Date(Date.now() - 30_000).toISOString();
    const t4 = new Date(Date.now() - 10_000).toISOString();
    const t5 = new Date(Date.now() - 9_000).toISOString();
    const t6 = new Date(Date.now() - 8_000).toISOString();

    const rows = [
      { uuid: 'n1', parentUuid: null, sessionId, type: 'user', cwd: projectDir, timestamp: t0, message: { role: 'user', content: '第一轮跑旧命令' } },
      {
        uuid: 'n2', parentUuid: 'n1', sessionId, type: 'assistant', cwd: projectDir, timestamp: t1,
        message: { role: 'assistant', id: 'm1', content: [{ type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: 'OLD_JSONL_SECRET' } }] },
      },
      {
        uuid: 'n3', parentUuid: 'n2', sessionId, type: 'user', cwd: projectDir, timestamp: t2,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: true, content: 'OLD_JSONL_ERR_SECRET' }] },
      },
      {
        uuid: 'n4', parentUuid: 'n3', sessionId, type: 'assistant', cwd: projectDir, timestamp: t3,
        message: { role: 'assistant', id: 'm2', content: [{ type: 'text', text: '第一轮已修复' }] },
      },
      { uuid: 'n5', parentUuid: 'n4', sessionId, type: 'user', cwd: projectDir, timestamp: t4, message: { role: 'user', content: '第二轮执行测试' } },
      {
        uuid: 'n6', parentUuid: 'n5', sessionId, type: 'assistant', cwd: projectDir, timestamp: t5,
        message: { role: 'assistant', id: 'm3', content: [{ type: 'tool_use', id: 'tu-2', name: 'Bash', input: { command: 'pytest --password CUR_JSONL_SECRET' } }] },
      },
      {
        uuid: 'n7', parentUuid: 'n6', sessionId, type: 'user', cwd: projectDir, timestamp: t6,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-2', is_error: true, content: 'CUR_JSONL_ERR_SECRET' }] },
      },
    ];
    await writeFile(jsonlFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n');

    const session: HistorySession = {
      id: sessionId,
      title: 'JSONL 测试',
      project: { id: 'p1', name: 'workspace', cwd: projectDir },
      updatedAt: t6,
      file: jsonlFile,
      transcriptRoot: claudeProjects,
    };
    const page = await readClaudeHistory(session, { limit: 36, toolView: 'summary' });
    const runtime = { kind: 'native' as const, label: '本机 CLI', storageKey: 'k-native' };
    const claudeRow = {
      agent: 'claude',
      id: sessionId,
      title: 'JSONL 测试',
      project: 'workspace',
      state: 'idle',
      updatedAt: Date.now(),
      scope: JSON.stringify(['native', undefined, undefined, 'k-native']),
    };
    const blockers = (libraryMod as any).extractSafeBlockers(
      claudeRow,
      { provider: 'claude', conversationId: sessionId, conversation: { id: sessionId, runtime }, items: page.items, requests: [] },
      null,
    );
    assertPureSafeBlockers(blockers, ['OLD_JSONL_SECRET', 'OLD_JSONL_ERR_SECRET', 'CUR_JSONL_SECRET', 'CUR_JSONL_ERR_SECRET']);
    // Only Turn 2's Bash tool_result failure (shell), NOT Turn 1's Edit failure!
    expect(blockers).toEqual([
      expect.objectContaining({
        kind: 'tool_failed',
        toolCategory: 'shell',
        safeReasonTag: 'tool_error',
        turnScope: 'current_turn',
      }),
    ]);
  });
});
