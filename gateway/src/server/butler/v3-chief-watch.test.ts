import express from 'express';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionLedger } from '../action-ledger.js';
import { MetadataReader } from '../bootstrap.js';
import { EphemeralChats } from '../ephemeral-chats.js';
import { EventJournal } from '../event-journal.js';
import type { RemotePeer } from '../http-connections.js';
import { createPeerHub } from '../peer-hub.js';
import { antigravityRouter } from '../providers/antigravity/index.js';
import { QuestionTracker } from '../question-tracker.js';
import { SessionConnections } from '../session-connections.js';
import { createCrawler } from './crawler.mjs';
import { createOrchestra } from './orchestra.mjs';
import { butlerRouter, type ReconciledOperation, type Sources } from './router.js';
import { createButlerStore, MAX_STEER_PREVIEW_CHARS } from './store.mjs';
import { createWatchHub } from './watch-hub.mjs';

const APP_KEY_A = 'a'.repeat(64);
const APP_KEY_B = 'b'.repeat(64);
const CLAUDE_SCOPE_WSL = JSON.stringify(['wsl', 'Ubuntu-22.04', 'dev', 'k-synth-chief']);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function makeTempDir(prefix = 'butler-p2-') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('Phase 2 Unified butler_tasks Schema, Caps, Op Conflict, Read-Only Reconciliation & OpenDots Fencing', () => {
  it('enforces single Table #8 butler_tasks (zero split tables, zero last_report_text), 10-watch cap, 64-row LRU cap, 409 op_conflict, and OpenDots cancel/lease/version fencing', async () => {
    const dataDir = await makeTempDir('butler-p2-store-');
    const store = createButlerStore(dataDir);
    cleanups.push(() => store.close());

    // 1. Verify single unified butler_tasks table and zero forbidden split-brain tables
    const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name);
    expect(tables).toContain('butler_tasks');
    for (const forbidden of ['butler_watches', 'runs', 'events', 'task_reports', 'mcp_actions']) {
      expect(tables).not.toContain(forbidden);
    }

    // 2. Verify exact 36 columns and ZERO last_report_text blob!
    const cols = (store.db.prepare('PRAGMA table_info(butler_tasks)').all() as Array<{ name: string }>).map(c => c.name);
    expect(cols).toEqual([
      'task_id', 'app_key', 'agent', 'thread_id', 'scope', 'workspace', 'project', 'title',
      'origin', 'run_id', 'lifecycle_state', 'last_op_id', 'last_op_hash', 'last_op_mode',
      'delivery_phase', 'last_verified_at_ms', 'last_confirmed_at_ms', 'thread_watermark_ms',
      'watch_enabled', 'watch_triggers', 'watch_note', 'watch_expires_at_ms', 'muted_until_ms',
      'last_report_kind', 'last_report_key', 'last_blocker_fp', 'reported_kinds_mask',
      'last_steer_preview', 'last_report_at_ms', 'acked_report_key', 'state_version',
      'worker_lease', 'lease_until_ms', 'cancelled_at_ms', 'created_at_ms', 'updated_at_ms',
    ]);
    expect(cols).not.toContain('last_report_text');

    // 3. Verify <= 10 active watch cap (only watch_enabled=1 AND watch_expires_at_ms > now counts!)
    let now = 1_750_000_000_000;
    for (let i = 0; i < 10; i++) {
      store.upsertTaskWatch(APP_KEY_A, {
        agent: 'codex',
        threadId: `w-${i}`,
        title: `Active Watch ${i}`,
        triggers: ['completed', 'waiting'],
        now,
      });
    }
    expect(store.countActiveWatches(APP_KEY_A, now)).toBe(10);

    // 11th active watch MUST reject with 409 watch_limit_reached
    expect(() => store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'w-10',
      title: 'Overflow Watch',
      triggers: ['completed'],
      now,
    })).toThrow(/watch_limit_reached/);

    // Mute-only rows (watch_enabled=0) & continuity-only rows (triggers: []) MUST NOT count toward the 10-watch cap!
    const mutedUnwatched = store.muteWatch(APP_KEY_A, {
      target: { agent: 'codex', id: 'raw-blocker-1' },
      muted: true,
      ttlMs: 3600_000,
      now,
    });
    expect(mutedUnwatched).toBeTruthy();
    expect(mutedUnwatched.watch_enabled).toBe(0);

    const continuityOnly = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cont-1',
      title: 'Continuity Only',
      triggers: [],
      opId: 'op-cont-1',
      opHash: 'hash-1',
      now,
    });
    expect(continuityOnly.watch_enabled).toBe(0);
    expect(store.countActiveWatches(APP_KEY_A, now)).toBe(10);

    // Same opId on a DIFFERENT thread MUST reject with 409 op_conflict!
    let conflictErr: any;
    try {
      store.upsertTaskWatch(APP_KEY_A, {
        agent: 'codex',
        threadId: 'cont-2',
        title: 'Different Thread Same OpId',
        triggers: [],
        opId: 'op-cont-1',
        opHash: 'hash-1',
        now,
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr?.code).toBe('op_conflict');
    expect(conflictErr?.status).toBe(409);

    // 4. Total rows/device <= 64 via LRU pruning of oldest non-watched rows, preserving all 10 active watches!
    for (let i = 0; i < 70; i++) {
      store.upsertTaskWatch(APP_KEY_A, {
        agent: 'codex',
        threadId: `non-watched-${i}`,
        title: `Track ${i}`,
        triggers: [],
        now: now + i + 1,
      });
    }
    expect(store.listTasks(APP_KEY_A).length).toBeLessThanOrEqual(64);
    expect(store.countActiveWatches(APP_KEY_A, now + 100)).toBe(10);

    // 5. OpenDots single-claim worker lease + cancelTask rejecting late results + state_version fencing!
    const targetRow = store.findTaskByThread(APP_KEY_A, 'codex', 'w-0', '')!;
    const claim1 = store.claimTaskWorker(APP_KEY_A, targetRow.task_id, { leaseToken: 'wk-1', ttlMs: 30_000, now });
    expect(claim1.claimed).toBe(true);
    const claim2 = store.claimTaskWorker(APP_KEY_A, targetRow.task_id, { leaseToken: 'wk-2', ttlMs: 30_000, now: now + 1000 });
    expect(claim2.claimed).toBe(false);

    // Acquire authority lease before cancel
    const workerAuthLease = store.acquireLease({ appKey: APP_KEY_A, kind: 'request' });
    const cancelled = store.cancelTask(APP_KEY_A, targetRow.task_id, 'user_stop_tracking', now + 2000);
    expect(cancelled.cancelled_at_ms).toBe(now + 2000);
    expect(cancelled.watch_enabled).toBe(0);
    expect(cancelled.worker_lease).toBeNull();
    expect(cancelled.state_version).toBeGreaterThan(claim1.stateVersion!);

    // Late worker transition MUST commit 0 rows!
    const lateCommit = store.commitTaskTransition(
      workerAuthLease,
      { isDisabled: () => false, getActiveAppKeys: () => new Set([APP_KEY_A]) },
      {
        appKey: APP_KEY_A,
        taskId: targetRow.task_id,
        expectedVersion: claim1.stateVersion!,
        workerLease: 'wk-1',
        patch: { lifecycle_state: 'completed', last_report_kind: 'result' },
        now: now + 3000,
      },
    );
    expect(lateCommit.committed).toBe(false);
    expect(lateCommit.changes).toBe(0);
    expect(store.getTask(APP_KEY_A, targetRow.task_id)?.lifecycle_state).not.toBe('completed');
    workerAuthLease.release();

    // Stale expectedVersion on an active (uncancelled) task also commits 0 rows!
    const w1 = store.findTaskByThread(APP_KEY_A, 'codex', 'w-1', '')!;
    const staleLease = store.acquireLease({ appKey: APP_KEY_A, kind: 'request' });
    const staleRes = store.commitTaskTransition(
      staleLease,
      { isDisabled: () => false, getActiveAppKeys: () => new Set([APP_KEY_A]) },
      {
        appKey: APP_KEY_A,
        taskId: w1.task_id,
        expectedVersion: Number(w1.state_version) + 99,
        patch: { lifecycle_state: 'completed' },
        now: now + 4000,
      },
    );
    expect(staleRes.committed).toBe(false);
    expect(staleRes.changes).toBe(0);
    staleLease.release();

    expect(store.integrityCheck()).toBe('ok');
  });

  it('performs strictly read-only ActionLedger.inspect() & lost-receipt reconciliation (accepted != completed, never auto-resends, /verify side-effect-free)', async () => {
    const dir = await makeTempDir('butler-p2-ledger-');
    const missingDir = join(dir, 'nonexistent-ledger');
    const missingLedger = new ActionLedger(missingDir);

    // Read-only inspect on nonexistent dir MUST return unknown AND MUST NOT create the directory!
    expect(await missingLedger.inspect(randomUUID())).toEqual({ state: 'unknown' });
    expect(existsSync(missingDir)).toBe(false);

    const ledgerDir = join(dir, 'ledger');
    const ledger = new ActionLedger(ledgerDir);
    const opAccepted = randomUUID();
    const opFailed = randomUUID();
    const opUncertain = randomUUID();
    const opUnknown = randomUUID();

    // Execute accepted, failed, and lost-receipt uncertain ops
    const dispatchAccepted = vi.fn(async () => ({ turn: { id: 'turn-101' } }));
    await ledger.execute(opAccepted, 'turn/start', { threadId: 't-1' }, dispatchAccepted);

    const dispatchFailed = vi.fn(async () => {
      throw Object.assign(new Error('native rejection'), { code: -32001 });
    });
    await expect(ledger.execute(opFailed, 'turn/start', { threadId: 't-2' }, dispatchFailed)).rejects.toThrow();

    const dispatchLost = vi.fn(async () => {
      throw new Error('socket closed mid-flight');
    });
    await expect(ledger.execute(opUncertain, 'turn/start', { threadId: 't-3' }, dispatchLost)).rejects.toThrow();

    expect(await ledger.inspect(opAccepted)).toMatchObject({ state: 'accepted', result: { turn: { id: 'turn-101' } } });
    expect(await ledger.inspect(opFailed)).toMatchObject({ state: 'failed', error: { code: -32001 } });
    expect(await ledger.inspect(opUncertain)).toMatchObject({ state: 'uncertain' });
    expect(await ledger.inspect(opUnknown)).toEqual({ state: 'unknown' });
    expect(await ledger.inspect('not-a-uuid')).toEqual({ state: 'unknown' });

    // None of the dispatches were re-run!
    expect(dispatchAccepted).toHaveBeenCalledTimes(1);
    expect(dispatchFailed).toHaveBeenCalledTimes(1);
    expect(dispatchLost).toHaveBeenCalledTimes(1);

    // Now test through full butlerRouter: /verify creates 0 rows; /watch binds opId and reconciles read-only!
    const dataDir = await makeTempDir('butler-p2-reconcile-');
    const lifetime = new AbortController();
    const reconcileSpy = vi.fn(async (_agent: string, opId: string): Promise<ReconciledOperation> => {
      const res = await ledger.inspect(opId);
      return { state: res.state };
    });

    const app = express();
    app.use((req, _res, next) => { Object.defineProperty(req, 'secure', { value: true }); next(); });
    app.use('/api/butler', butlerRouter({
      dataDir,
      lifetime: lifetime.signal,
      disableBackgroundCrawler: true,
      session: () => ({ sid: 'sid-a', scope: 'mobile' }),
      appKey: () => APP_KEY_A,
      activeAppKeys: () => new Set([APP_KEY_A]),
      ownsPhoneSocket: () => true,
      reconcileOp: reconcileSpy,
      sources: {
        codex: {
          list: async () => ({
            data: [
              { id: 't-1', name: '任务一', projectName: 'P', status: { type: 'idle' }, updatedAt: Date.now() },
              { id: 't-3', name: '任务三', projectName: 'P', status: { type: 'idle' }, updatedAt: Date.now() },
            ],
          }),
          history: async () => ({ items: [] }),
        },
        claude: { list: async () => ({ provider: 'claude', data: [] }), history: async () => ({ provider: 'claude', items: [] }) },
        antigravity: { list: async () => ({ provider: 'antigravity', data: [] }), history: async () => ({ provider: 'antigravity', items: [] }) },
      },
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    cleanups.push(async () => {
      lifetime.abort();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const call = (method: 'GET' | 'POST', p: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/butler${p}`, {
        method,
        headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      });

    // POST /verify MUST remain strictly read-only (0 rows written to butler_tasks!)
    expect((await call('POST', '/verify', { target: { agent: 'codex', id: 't-1' } })).status).toBe(200);
    const tasksAfterVerify = await (await call('GET', '/tasks')).json();
    expect(tasksAfterVerify.tasks).toHaveLength(0);

    // POST /watch with opAccepted -> reconciled as deliveryPhase: 'accepted', lifecycleState: 'accepted' (NEVER 'completed'!)
    const watchAcc = await (await call('POST', '/watch', {
      target: { agent: 'codex', id: 't-1' },
      opId: opAccepted,
      triggers: [],
    })).json();
    expect(watchAcc.ok).toBe(true);
    expect(watchAcc.task.deliveryPhase).toBe('accepted');
    expect(watchAcc.task.lifecycleState).toBe('accepted');
    expect(watchAcc.task.lifecycleState).not.toBe('completed');

    // POST /watch with opUncertain -> reconciled as deliveryPhase: 'uncertain' (never auto-resends!)
    const watchUnc = await (await call('POST', '/watch', {
      target: { agent: 'codex', id: 't-3' },
      opId: opUncertain,
      triggers: [],
    })).json();
    expect(watchUnc.ok).toBe(true);
    expect(watchUnc.task.deliveryPhase).toBe('uncertain');
    expect(reconcileSpy).toHaveBeenCalledTimes(2);
    expect(dispatchLost).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 2 Orchestra — bound_task_followup ("再让他对比一下上一版"), 0-LLM "只看今天要我决定的事", Watch Intent & Guards', () => {
  it('deterministically resolves "再让他对比一下上一版" across list reorder, duplicate title & LLM rewrite, while strictly preserving v2.test.ts:482 & refusal guards', async () => {
    const dataDir = await makeTempDir('butler-p2-followup-');
    const store = createButlerStore(dataDir);
    cleanups.push(() => store.close());
    const crawler = createCrawler({ store, isDisabled: () => false, getActiveAppKeys: () => new Set([APP_KEY_A]) });
    const watchHub = createWatchHub({ store, isDisabled: () => false, getActiveAppKeys: () => new Set([APP_KEY_A]) });
    cleanups.push(() => watchHub.close());

    const now = Date.now();
    // Initial thread list: t-orig is target; t-dup has SAME title in different workspace; t-distract matches LLM's rewritten query "上一版"!
    let codexRows = [
      { id: 't-orig', name: '阻抗对比分析', projectName: 'SynthADC', cwd: 'E:\\Synthetic\\SynthADC\\sim', status: { type: 'idle' }, updatedAt: now - 10_000 },
      { id: 't-dup', name: '阻抗对比分析', projectName: 'OtherLab', cwd: 'E:\\Synthetic\\OtherLab\\sim', status: { type: 'idle' }, updatedAt: now - 5_000 },
      { id: 't-distract', name: '上一版归档', projectName: 'Archive', cwd: 'E:\\Synthetic\\Archive', status: { type: 'idle' }, updatedAt: now },
    ];

    const read = {
      list: async (agent: string) => ({ provider: agent, data: agent === 'codex' ? codexRows : [] }),
      history: async () => ({ items: [{ item: { type: 'agentMessage', text: '分析完成' } }] }),
    };

    let nextPlan: Record<string, unknown> = {
      kind: 'draft',
      query: '上一版归档', // Simulated adversarial LLM rewrite!
      agent: '',
      text: '再对比一下上一版的结果差异',
      follow: true,
    };
    const model = vi.fn(async (_input: unknown, _sig: AbortSignal, task: string) =>
      task === 'plan' ? nextPlan : '已总结 [1]');

    const run = createOrchestra(model, {
      store,
      crawler,
      watchHub,
      isDisabled: () => false,
      getActiveAppKeys: () => new Set([APP_KEY_A]),
    });
    cleanups.push(() => run.close());
    const signal = new AbortController().signal;

    // Seed a confirmed task on t-orig (within 30 min)
    const task = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 't-orig',
      workspace: 'SynthADC/sim',
      project: 'SynthADC',
      title: '阻抗对比分析',
      triggers: [],
      opId: 'op-followup-1',
      deliveryPhase: 'accepted',
      lifecycleState: 'accepted',
      confirmed: true,
      now,
    });

    // Reorder list so t-distract and t-dup are ahead of t-orig!
    codexRows = [codexRows[2], codexRows[1], codexRows[0]];

    // 1. "再让他对比一下上一版。" with previous -> deterministically anchors t-orig via task_id + 4-tuple verify, returns manual draft (index: 0)!
    const followRes = await run(
      {
        text: '再让他对比一下上一版。',
        style: '',
        previous: ['用户: 阻抗对比分析怎么样了？', '助手: 已完成第一版分析。'],
      },
      read,
      'sid-s2',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(followRes.kind).toBe('draft');
    expect(followRes.index).toBe(0);
    expect(followRes.resolvedVia).toBe('bound_task_followup');
    expect(followRes.taskId).toBe(task.task_id);
    expect(followRes.options).toHaveLength(1);
    expect(followRes.options[0].id).toBe('t-orig');

    // 2. Preserve v2.test.ts:482: multi-card activeViewId + "问一下它" MUST NEVER auto-select!
    const multiView = await run({ text: '列出全部会话', style: '', previous: [] }, read, 'sid-s2', signal, { appKey: APP_KEY_A });
    expect(multiView.sources.length).toBeGreaterThan(1);
    nextPlan = { kind: 'draft', query: '', agent: '', text: '现在到哪一步了', follow: true };
    const ambigPronoun = await run(
      {
        text: '问一下它',
        style: '',
        previous: ['用户: 上一轮'],
        activeViewId: multiView.viewId,
        openedFrom: { agent: 'codex', id: 't-orig', fresh: false },
      },
      read,
      'sid-s2',
      signal,
      { appKey: APP_KEY_A },
    );
    if (ambigPronoun.kind === 'draft') {
      expect(ambigPronoun.index).toBe(-1);
    } else {
      expect(ambigPronoun.kind).toBe('reply');
    }

    // 3. openedFrom.fresh === true MUST refuse bound_task_followup!
    nextPlan = { kind: 'draft', query: '', agent: '', text: '再对比一下上一版', follow: true };
    const freshOpened = await run(
      {
        text: '再让他对比一下上一版。',
        style: '',
        previous: ['用户: 之前'],
        openedFrom: { agent: 'codex', id: 't-dup', fresh: true },
      },
      read,
      'sid-s2',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(freshOpened.kind).toBe('draft');
    expect(freshOpened.index).toBe(-1);

    // 4. OpenBot planner guard: "new deliverable != follow-up" (even with "顺便"!)
    nextPlan = { kind: 'draft', query: '', agent: '', text: '顺便再新建一份新的周报给我', follow: true };
    const newDeliv = await run(
      {
        text: '顺便再新建一份新的周报给我',
        style: '',
        previous: ['用户: 看看阻抗对比分析'],
      },
      read,
      'sid-s2',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(newDeliv.index).not.toBe(0);

    // 5. OpenBot planner guard: "stop only exact matched task" — ambiguous stop refuses completely!
    nextPlan = { kind: 'draft', query: '', agent: '', text: '停止执行', follow: true };
    const vagueStop = await run(
      {
        text: '停掉它',
        style: '',
        previous: ['用户: 看看阻抗对比分析'],
      },
      read,
      'sid-s2',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(vagueStop.kind).toBe('reply');
    expect(vagueStop.reply).toContain('未找到精确匹配的任务');

    // 6. delivery_phase === 'uncertain' MUST refuse bound_task_followup!
    const lease = store.acquireLease({ appKey: APP_KEY_A, kind: 'request' });
    store.commitTaskTransition(lease, { isDisabled: () => false, getActiveAppKeys: () => new Set([APP_KEY_A]) }, {
      appKey: APP_KEY_A,
      taskId: task.task_id,
      expectedVersion: task.state_version,
      patch: { delivery_phase: 'uncertain' },
    });
    lease.release();
    nextPlan = { kind: 'draft', query: '', agent: '', text: '再对比一下上一版', follow: true };
    const uncertainFollow = await run(
      {
        text: '再让他对比一下上一版。',
        style: '',
        previous: ['用户: 之前'],
      },
      read,
      'sid-s2',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(uncertainFollow.index).not.toBe(0);

    // 7. Cancelled task MUST refuse bound_task_followup!
    store.cancelTask(APP_KEY_A, task.task_id, 'cancelled', Date.now());
    const cancelledFollow = await run(
      {
        text: '再让他对比一下上一版。',
        style: '',
        previous: ['用户: 之前'],
      },
      read,
      'sid-s2',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(cancelledFollow.index).not.toBe(0);
    expect(cancelledFollow.resolvedVia).toBeUndefined();
    expect(cancelledFollow.taskId).toBeUndefined();
  });

  it('emits canonical resolvedVia: bound_task_followup when anchored on a single-card read view without a butler_tasks row and includes taskId when available', async () => {
    const dataDir = await makeTempDir('butler-p2-read-followup-');
    const store = createButlerStore(dataDir);
    cleanups.push(() => store.close());
    const crawler = createCrawler({ store, isDisabled: () => false, getActiveAppKeys: () => new Set([APP_KEY_A]) });
    const watchHub = createWatchHub({ store, isDisabled: () => false, getActiveAppKeys: () => new Set([APP_KEY_A]) });
    cleanups.push(() => watchHub.close());

    const now = Date.now();
    let codexRows = [
      { id: 't-read-only', name: '热噪声仿真对比', projectName: 'SynthADC', cwd: 'E:\\Synthetic\\SynthADC\\noise', status: { type: 'idle' }, updatedAt: now - 10_000 },
      { id: 't-distract', name: '上一版归档', projectName: 'Archive', cwd: 'E:\\Synthetic\\Archive', status: { type: 'idle' }, updatedAt: now },
    ];
    const read = {
      list: async (agent: string) => ({ provider: agent, data: agent === 'codex' ? codexRows : [] }),
      history: async (_agent: string, id: string) => ({
        items: [{
          item: {
            type: 'agentMessage',
            text: id === 't-read-only' ? '热噪声仿真已完成' : '历史归档记录已整理',
          },
        }],
      }),
    };

    let nextPlan: Record<string, unknown> = {
      kind: 'read',
      query: '热噪声仿真对比',
      agent: 'codex',
      follow: false,
    };
    const model = vi.fn(async (_input: unknown, _sig: AbortSignal, task: string) =>
      task === 'plan' ? nextPlan : '热噪声仿真已完成 [1]');

    const run = createOrchestra(model, {
      store,
      crawler,
      watchHub,
      isDisabled: () => false,
      getActiveAppKeys: () => new Set([APP_KEY_A]),
    });
    cleanups.push(() => run.close());
    const signal = new AbortController().signal;

    // Step 1: Single-card read view with ZERO butler_tasks rows in SQLite
    const readRes = await run(
      { text: '看看热噪声仿真对比进展', style: '', previous: [] },
      read,
      'sid-read-follow',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(readRes.kind).toBe('reply');
    expect(readRes.sources).toHaveLength(1);
    expect(readRes.sources[0].id).toBe('t-read-only');
    expect(readRes.viewId).toBeTruthy();
    expect(store.findTaskByThread(APP_KEY_A, 'codex', 't-read-only', '')).toBeNull();

    // Reorder list so distractor is first
    codexRows = [codexRows[1], codexRows[0]];

    // Step 2: Follow-up anchored on single-card read view without butler_tasks row -> emits canonical resolvedVia without taskId
    nextPlan = {
      kind: 'draft',
      query: '上一版归档',
      agent: '',
      text: '再对比一下上一版的结果差异',
      follow: true,
    };
    const followNoTask = await run(
      {
        text: '再让他对比一下上一版。',
        style: '',
        previous: ['用户: 看看热噪声仿真对比进展', '助手: 热噪声仿真已完成 [1]'],
        activeViewId: readRes.viewId,
      },
      read,
      'sid-read-follow',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(followNoTask.kind).toBe('draft');
    expect(followNoTask.index).toBe(0);
    expect(followNoTask.resolvedVia).toBe('bound_task_followup');
    expect(followNoTask.taskId).toBeUndefined();
    expect(followNoTask.options).toHaveLength(1);
    expect(followNoTask.options[0].id).toBe('t-read-only');

    // Step 3: Non-pronoun follow-up (plan.follow: true, empty query) on single-card read view without task row
    nextPlan = {
      kind: 'draft',
      query: '',
      agent: '',
      text: '补充低温角结果',
      follow: true,
    };
    const followPlain = await run(
      {
        text: '顺便补充一下低温角结果。',
        style: '',
        previous: ['用户: 看看热噪声仿真对比进展', '助手: 热噪声仿真已完成 [1]'],
        activeViewId: readRes.viewId,
      },
      read,
      'sid-read-follow',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(followPlain.kind).toBe('draft');
    expect(followPlain.index).toBe(0);
    expect(followPlain.resolvedVia).toBe('bound_task_followup');
    expect(followPlain.taskId).toBeUndefined();
    expect(followPlain.options[0].id).toBe('t-read-only');

    // Step 4: Once a butler_tasks row exists for the same thread, BOTH resolvedVia and taskId are emitted cleanly
    const seededTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 't-read-only',
      workspace: 'SynthADC/noise',
      project: 'SynthADC',
      title: '热噪声仿真对比',
      triggers: ['completed'],
      lifecycleState: 'running',
      now,
    });
    const followWithTask = await run(
      {
        text: '再让他对比一下上一版。',
        style: '',
        previous: ['用户: 看看热噪声仿真对比进展', '助手: 热噪声仿真已完成 [1]'],
        activeViewId: readRes.viewId,
      },
      read,
      'sid-read-follow',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(followWithTask.kind).toBe('draft');
    expect(followWithTask.index).toBe(0);
    expect(followWithTask.resolvedVia).toBe('bound_task_followup');
    expect(followWithTask.taskId).toBe(seededTask.task_id);
    expect(followWithTask.options[0].id).toBe('t-read-only');
  });

  it('serves "只看今天要我决定的事" and "做完告诉我，有问题再找我" with 0 LLM calls, including live pending blockers without timestamps, and never injects steerWords into LLM prompts', async () => {
    const dataDir = await makeTempDir('butler-p2-radar-');
    const store = createButlerStore(dataDir);
    cleanups.push(() => store.close());
    const crawler = createCrawler({ store, isDisabled: () => false, getActiveAppKeys: () => new Set([APP_KEY_A]) });
    const sentFrames: Array<{ appKey: string; msg: any; opts?: any }> = [];
    const watchHub = createWatchHub({
      store,
      isDisabled: () => false,
      getActiveAppKeys: () => new Set([APP_KEY_A]),
      sendToAppKey: (appKey: string, msg: any, opts?: any) => {
        sentFrames.push({ appKey, msg, opts });
        return 1;
      },
    });
    cleanups.push(() => watchHub.close());

    const now = Date.now();
    const twoDaysAgo = now - 2 * 24 * 60 * 60 * 1000;

    // Seed Tier-A dossier for completed thread (0-LLM snippet source — NO last_report_text on butler_tasks!)
    const doneKey = JSON.stringify(['codex', 'cx-done', '']);
    store.upsertThreadRow({ agent: 'codex', id: 'cx-done', scope: '', project: 'Synth', title: '已完成仿真', workspace: 'Synth/sim', updatedAt: now - 1000 });
    store.upsertDossierTierA(doneKey, {
      goal: '仿真目标',
      latestAssistantNote: 'TierA 摘要：全部 12 项回归通过。',
      sourceWatermark: `${now - 1000}:fp1`,
    });

    // Seed 1 active watch on cx-run and 1 completed watch on cx-done
    const runTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-run',
      title: '后台综合任务',
      project: 'Synth',
      triggers: ['completed', 'background_finished', 'waiting', 'failed', 'disconnected'],
      lifecycleState: 'running',
      now,
    });
    store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-done',
      title: '已完成仿真',
      project: 'Synth',
      triggers: ['completed'],
      lifecycleState: 'completed',
      now: now - 1000,
    });

    // Record direct desktop steer with a canary secret + >120 chars to verify scrubbing, cap, 0 buzz & zero LLM prompt leakage!
    const canaryText = 'STEER_CANARY_NEVER_IN_LLM --password TOPSECRET_999 ' + '请优先测低温角'.repeat(30);
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'item/started',
      params: {
        threadId: 'cx-run',
        item: { id: 'item-steer-1', type: 'userMessage', content: [{ type: 'text', text: canaryText }] },
      },
    });

    // Steer frame MUST be notify: false, scrubbed, and <= 120 chars!
    const steerFrame = sentFrames.find(f => f.msg?.reportKind === 'steer');
    expect(steerFrame).toBeTruthy();
    expect(steerFrame!.msg.notify).toBe(false);
    expect(steerFrame!.msg.lastSteerPreview.length).toBeLessThanOrEqual(MAX_STEER_PREVIEW_CHARS);
    expect(steerFrame!.msg.lastSteerPreview).not.toContain('TOPSECRET_999');

    // Live sources:
    // - cx-unwatched-wait: UNWATCHED Codex thread waiting with NO `at` timestamp on blocker and updatedAt = 0!
    // - cl-wait: UNWATCHED Claude approval request
    // - cx-run: watched running thread
    // - cx-done: watched completed thread
    // - cx-old-fail: old failed task from 2 days ago (not live_pending -> filtered out of "today"!)
    store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-old-fail',
      title: '前天失败的任务',
      project: 'Synth',
      triggers: ['failed'],
      lifecycleState: 'failed',
      now: twoDaysAgo,
    });

    const read = {
      list: async (agent: string) => ({
        provider: agent,
        data: agent === 'codex'
          ? [
              { id: 'cx-unwatched-wait', name: '无时间戳实时卡点', projectName: 'Synth', status: { type: 'active', activeFlags: [{ type: 'waitingOnUserInput' }] }, updatedAt: 0 },
              { id: 'cx-run', name: '后台综合任务', projectName: 'Synth', status: { type: 'active' }, updatedAt: now },
              { id: 'cx-done', name: '已完成仿真', projectName: 'Synth', status: { type: 'idle' }, updatedAt: now - 1000 },
            ]
          : agent === 'claude'
            ? [
                { id: 'cl-wait', title: 'Claude 审批卡点', project: { name: 'Synth' }, runtime: { kind: 'wsl', distribution: 'Ubuntu-22.04', user: 'dev', key: 'k-synth-chief' }, status: 'waiting', updatedAt: now - 500 },
              ]
            : [],
      }),
      history: async () => ({ items: [{ item: { type: 'agentMessage', text: '正在执行综合任务' } }] }),
      blockers: async (agent: string, id: string) => {
        if (agent === 'codex' && id === 'cx-unwatched-wait') {
          // Deliberately OMIT `at` timestamp to prove live_pending is NEVER dropped!
          return { blockers: [{ kind: 'question_pending', toolCategory: 'user_input', turnScope: 'live_pending' }] };
        }
        if (agent === 'claude' && id === 'cl-wait') {
          return { blockers: [{ kind: 'approval_required', toolCategory: 'shell', turnScope: 'live_pending' }] };
        }
        return { blockers: [] };
      },
    };

    const capturedLlmPayloads: unknown[] = [];
    const model = vi.fn(async (payload: unknown, _sig: AbortSignal, task: string) => {
      capturedLlmPayloads.push({ task, payload });
      return task === 'plan' ? { kind: 'read', query: '后台综合任务', agent: '', follow: false } : '已汇总 [1]';
    });

    const run = createOrchestra(model, {
      store,
      crawler,
      watchHub,
      isDisabled: () => false,
      getActiveAppKeys: () => new Set([APP_KEY_A]),
    });
    cleanups.push(() => run.close());
    const signal = new AbortController().signal;

    // 1. Unified 3-group Radar snapshot (0 LLM calls!)
    const radar = await watchHub.buildRadarSnapshot(APP_KEY_A, read, signal);
    expect(model).not.toHaveBeenCalled();
    expect(radar.groups.needs_me.map((i: any) => i.id)).toEqual(expect.arrayContaining(['cx-unwatched-wait', 'cl-wait', 'cx-old-fail']));
    const unwatchedLive = radar.groups.needs_me.find((i: any) => i.id === 'cx-unwatched-wait');
    expect(unwatchedLive.isLivePending).toBe(true);
    expect(unwatchedLive.needsMeCategory).toBe('missing_info');
    expect(unwatchedLive.updatedAt).toBeGreaterThan(0); // Safe fallback timestamp!
    const claudeLive = radar.groups.needs_me.find((i: any) => i.id === 'cl-wait');
    expect(claudeLive.isLivePending).toBe(true);
    expect(claudeLive.needsMeCategory).toBe('approval');

    const inProg = radar.groups.in_progress.find((i: any) => i.id === 'cx-run');
    expect(inProg.watchId).toBe(runTask.task_id);
    expect(inProg.watchEnabled).toBe(true);
    expect(inProg.lastSteerPreview).toContain('STEER_CANARY_NEVER_IN_LLM');

    const doneItem = radar.groups.completed.find((i: any) => i.id === 'cx-done');
    expect(doneItem.snippet).toContain('TierA 摘要');
    expect(doneItem.canSummarize).toBe(true);

    // 2. "只看今天要我决定的事。" -> 0 LLM calls, includes live pending blockers WITHOUT `at`, drops 2-day-old non-live failure!
    const t0 = performance.now();
    const todayRes = await run({ text: '只看今天要我决定的事。', style: '', previous: [] }, read, 'sid-s4', signal, { appKey: APP_KEY_A });
    const elapsedMs = performance.now() - t0;
    expect(model).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(500);
    expect(todayRes.radarGroup).toBe('needs_me');
    expect(todayRes.todayOnly).toBe(true);
    expect(todayRes.sources.map((s: any) => s.id)).toEqual(expect.arrayContaining(['cx-unwatched-wait', 'cl-wait']));
    expect(todayRes.sources.map((s: any) => s.id)).not.toContain('cx-old-fail');

    // 3. "做完告诉我，有问题再找我。" -> 0 LLM calls, returns watchSuggestion without unintended SQLite writes!
    const tasksBeforeSuggest = store.listTasks(APP_KEY_A).length;
    const watchReply = await run(
      { text: '做完告诉我，有问题再找我。', style: '', previous: [], openedFrom: { agent: 'codex', id: 'cx-run', fresh: false } },
      read,
      'sid-s3',
      signal,
      { appKey: APP_KEY_A },
    );
    expect(model).not.toHaveBeenCalled();
    expect(watchReply.watchSuggestion).toBeTruthy();
    expect(watchReply.watchSuggestion.target.id).toBe('cx-run');
    expect(watchReply.watchSuggestion.triggers).toEqual(expect.arrayContaining(['completed', 'background_finished', 'waiting', 'failed', 'disconnected']));
    expect(store.listTasks(APP_KEY_A).length).toBe(tasksBeforeSuggest); // ZERO unintended writes!

    // 4. steerWords canary MUST NEVER enter ANY LLM prompt (plan or summarize)!
    capturedLlmPayloads.length = 0;
    await run({ text: '后台综合任务进展怎么样？', style: '', previous: [] }, read, 'sid-canary', signal, { appKey: APP_KEY_A });
    expect(capturedLlmPayloads.length).toBeGreaterThan(0);
    expect(JSON.stringify(capturedLlmPayloads)).not.toContain('STEER_CANARY_NEVER_IN_LLM');
  });
});

describe('Phase 2 Watch-Hub Events, 1x Dedup, Mute/Unwatch, AG 5s Watch-Only Poll, PeerHub Sync-Ready & Revocation Isolation', () => {
  it('enforces 1x alertKey dedup, 15s disconnect grace with safe 未自动重发 label, mute/unmute suppression, and unwatch cleanup', async () => {
    vi.useFakeTimers();
    const dataDir = await makeTempDir('butler-p2-events-');
    const store = createButlerStore(dataDir);
    cleanups.push(() => store.close());

    const pushed: Array<{ appKey: string; msg: any; opts?: any }> = [];
    const watchHub = createWatchHub({
      store,
      isDisabled: () => false,
      getActiveAppKeys: () => new Set([APP_KEY_A]),
      sendToAppKey: (appKey: string, msg: any, opts?: any) => {
        pushed.push({ appKey, msg, opts });
        return 1;
      },
      disconnectGraceMs: 15_000,
    });
    cleanups.push(() => watchHub.close());

    const task = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-ev-1',
      title: '事件流测试',
      triggers: ['completed', 'waiting', 'failed', 'disconnected'],
      lifecycleState: 'accepted',
    });

    // 1. turn/started -> running (notify: false!)
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/started',
      params: { threadId: 'cx-ev-1', turn: { id: 'turn-1' } },
    });
    expect(pushed.at(-1)?.msg).toMatchObject({ lifecycleState: 'running', notify: false });

    // 2. server.request -> needs (notify: true) + exact duplicate pushed 0 extra times!
    pushed.length = 0;
    const approvalEvent = {
      type: 'server.request',
      requestId: 'req-42',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'cx-ev-1' },
    };
    watchHub.handleProviderEvent(approvalEvent);
    watchHub.handleProviderEvent(approvalEvent);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].opts).toEqual({ foregroundOnly: false });
    expect(pushed[0].msg).toMatchObject({
      type: 'butler.watch.event',
      watchId: task.task_id,
      reportKind: 'needs',
      needsMeCategory: 'approval',
      alertKey: `${task.task_id}:needs:req_req-42`,
      notify: true,
    });
    // Resolve the approval before testing muted turn completion so turn-1 can legitimately settle as completed.
    watchHub.handleProviderEvent({ type: 'server.request.resolved', requestId: 'req-42' });

    // 3. Mute -> suppresses subsequent events!
    pushed.length = 0;
    const mutedRow = store.muteWatch(APP_KEY_A, { watchId: task.task_id, muted: true, ttlMs: 0 }); // permanent mute (-1)
    expect(mutedRow.muted_until_ms).toBe(-1);
    watchHub.emitMutedEvent(APP_KEY_A, mutedRow);
    expect(pushed.at(-1)?.msg).toMatchObject({ type: 'butler.watch.muted', muted: true, mutedUntilMs: -1 });

    pushed.length = 0;
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-ev-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    expect(pushed).toHaveLength(0); // Suppressed while muted!

    // 4. Unmute + >15s disconnect grace -> emits disconnected with safe 未自动重发 label!
    store.muteWatch(APP_KEY_A, { watchId: task.task_id, muted: false });
    const discTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-ev-2',
      title: '断线测试任务',
      triggers: ['disconnected'],
      lifecycleState: 'running',
    });
    pushed.length = 0;
    watchHub.handleProviderEvent({ type: 'bridge.status', status: 'offline' });
    vi.advanceTimersByTime(14_000);
    expect(pushed).toHaveLength(0); // Within 15s grace!
    vi.advanceTimersByTime(1_500);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].msg).toMatchObject({
      watchId: discTask.task_id,
      lifecycleState: 'disconnected',
      reportKind: 'failed',
      trigger: 'disconnected',
      notify: true,
    });
    expect(pushed[0].msg.safeLabel).toContain('未自动重发');

    // 5. Ack suppresses re-push of the exact same alertKey!
    const ackTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-ack',
      title: '已读去重测试',
      triggers: ['completed'],
      lifecycleState: 'running',
    });
    store.ackWatch(APP_KEY_A, { watchId: ackTask.task_id, alertKey: `${ackTask.task_id}:result:turn-ack-1` });
    pushed.length = 0;
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-ack', turn: { id: 'turn-ack-1', status: 'completed' } },
    });
    expect(pushed).toHaveLength(0);
  });

  it('emits mutedUntilMs on all butler.watch.event payloads (timed-muted steer/state, permanent mute, and unmuted alerts)', async () => {
    const dataDir = await makeTempDir('butler-p2-muted-until-');
    const store = createButlerStore(dataDir);
    cleanups.push(() => store.close());

    const baseNow = 1_760_000_000_000;
    let now = baseNow;
    const pushed: Array<{ appKey: string; msg: any; opts?: any }> = [];
    const watchHub = createWatchHub({
      store,
      isDisabled: () => false,
      getActiveAppKeys: () => new Set([APP_KEY_A]),
      sendToAppKey: (appKey: string, msg: any, opts?: any) => {
        pushed.push({ appKey, msg, opts });
        return 1;
      },
      clock: () => now,
    });
    cleanups.push(() => watchHub.close());

    // 1. Timed-muted task (muted_until_ms = baseNow + 3_600_000, NOT -1)
    const timedTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-timed-mute',
      title: '定时免打扰任务',
      triggers: ['completed', 'waiting', 'failed'],
      lifecycleState: 'accepted',
      now,
    });
    const timedMutedRow = store.muteWatch(APP_KEY_A, {
      watchId: timedTask.task_id,
      muted: true,
      ttlMs: 3_600_000,
      now,
    });
    const expectedTimedUntil = baseNow + 3_600_000;
    expect(timedMutedRow.muted_until_ms).toBe(expectedTimedUntil);

    // State transition (accepted -> running) MUST carry muted: true AND exact timed mutedUntilMs!
    pushed.length = 0;
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/started',
      params: { threadId: 'cx-timed-mute', turn: { id: 'turn-tm-1' } },
    });
    expect(pushed).toHaveLength(1);
    expect(pushed[0].msg).toMatchObject({
      type: 'butler.watch.event',
      watchId: timedTask.task_id,
      reportKind: 'state',
      lifecycleState: 'running',
      notify: false,
      muted: true,
      mutedUntilMs: expectedTimedUntil,
    });

    // Steer transition on timed-muted task MUST carry muted: true AND exact timed mutedUntilMs!
    pushed.length = 0;
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'item/started',
      params: {
        threadId: 'cx-timed-mute',
        item: { id: 'steer-tm-1', type: 'userMessage', content: [{ type: 'text', text: '优先跑慢角仿真' }] },
      },
    });
    expect(pushed).toHaveLength(1);
    expect(pushed[0].msg).toMatchObject({
      type: 'butler.watch.event',
      watchId: timedTask.task_id,
      reportKind: 'steer',
      notify: false,
      muted: true,
      mutedUntilMs: expectedTimedUntil,
    });

    // Actionable completion alert remains suppressed while timed mute is active
    pushed.length = 0;
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-timed-mute', turn: { id: 'turn-tm-1', status: 'completed' } },
    });
    expect(pushed).toHaveLength(0);

    // 2. Permanent mute (ttlMs: 0 -> mutedUntilMs: -1) emits mutedUntilMs: -1 on steer/state
    const permTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-perm-mute',
      title: '永久免打扰任务',
      triggers: ['completed'],
      lifecycleState: 'accepted',
      now,
    });
    store.muteWatch(APP_KEY_A, { watchId: permTask.task_id, muted: true, ttlMs: 0, now });
    pushed.length = 0;
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/started',
      params: { threadId: 'cx-perm-mute', turn: { id: 'turn-pm-1' } },
    });
    expect(pushed).toHaveLength(1);
    expect(pushed[0].msg).toMatchObject({
      type: 'butler.watch.event',
      reportKind: 'state',
      muted: true,
      mutedUntilMs: -1,
    });

    // 3. Unmuted task emits muted: false AND mutedUntilMs: 0 on state, steer, and alertable events
    const unmutedTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-unmuted',
      title: '未免打扰任务',
      triggers: ['completed', 'waiting'],
      lifecycleState: 'accepted',
      now,
    });
    pushed.length = 0;
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/started',
      params: { threadId: 'cx-unmuted', turn: { id: 'turn-u-1' } },
    });
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'item/started',
      params: {
        threadId: 'cx-unmuted',
        item: { id: 'steer-u-1', type: 'userMessage', content: [{ type: 'text', text: '继续验证' }] },
      },
    });
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-unmuted', turn: { id: 'turn-u-1', status: 'completed' } },
    });
    expect(pushed).toHaveLength(3);
    expect(pushed[0].msg).toMatchObject({ watchId: unmutedTask.task_id, reportKind: 'state', notify: false, muted: false, mutedUntilMs: 0 });
    expect(pushed[1].msg).toMatchObject({ watchId: unmutedTask.task_id, reportKind: 'steer', notify: false, muted: false, mutedUntilMs: 0 });
    expect(pushed[2].msg).toMatchObject({ watchId: unmutedTask.task_id, reportKind: 'result', notify: true, muted: false, mutedUntilMs: 0 });
  });

  it('starts Antigravity 5s watch-only poll ONLY when an AG watch is active and stops immediately at 0 watches / disabled / 0 active devices', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const waitIo = () => new Promise<void>(resolve => setTimeout(resolve, 60));
    const dir = await makeTempDir('butler-p2-ag5s-');
    const hostDir = join(dir, 'host');
    const transcriptRoot = join(dir, 'transcripts');
    const workspace = join(dir, 'workspace');
    await Promise.all([
      mkdir(join(hostDir, 'requests'), { recursive: true }),
      mkdir(join(hostDir, 'receipts'), { recursive: true }),
      mkdir(transcriptRoot, { recursive: true }),
      mkdir(workspace, { recursive: true }),
    ]);

    const projectId = '10000000-0000-4000-8000-000000000101';
    const convId = '30000000-0000-4000-8000-000000000202';
    const configPath = join(hostDir, 'config.json');
    await writeFile(configPath, JSON.stringify({
      project: { id: projectId, name: 'AGWatchProj', workspace, transcriptRoot },
      titles: { [convId]: 'AG 合成任务' },
    }));

    let now = Date.parse('2026-12-28T06:00:00.000Z');
    await writeFile(join(hostDir, 'heartbeat.json'), JSON.stringify({
      at: new Date(now).toISOString(),
      idleTransport: 'native',
    }));
    await appendFile(join(hostDir, 'events.jsonl'), JSON.stringify({
      id: randomUUID(),
      conversationId: convId,
      kind: 'started',
      at: new Date(now).toISOString(),
    }) + '\n');

    const storeDir = await makeTempDir('butler-p2-agstore-');
    const store = createButlerStore(storeDir);
    cleanups.push(() => store.close());

    let isDisabled = false;
    let activeApps = new Set<string>([APP_KEY_A]);
    const pushedToMobile: any[] = [];
    const watchHub = createWatchHub({
      store,
      isDisabled: () => isDisabled,
      getActiveAppKeys: () => activeApps,
      sendToAppKey: (_appKey: string, msg: any) => { pushedToMobile.push(msg); return 1; },
      clock: () => now,
    });
    cleanups.push(() => watchHub.close());

    const agLifetime = new AbortController();
    cleanups.push(() => agLifetime.abort());

    const agEvents: any[] = [];
    const ag = antigravityRouter({
      configPath,
      clock: () => now,
      polling: true,
      signal: agLifetime.signal,
      hasClients: () => false, // ZERO foreground clients!
      hasBackgroundWatch: () => watchHub.hasActiveWatchForAgent('antigravity'),
      publish: ev => {
        agEvents.push(ev);
        watchHub.handleProviderEvent(ev);
      },
    });

    // Establish initialRead via list (mirrors POST /watch verifying the thread)
    const initialList = await ag.reads.list(20);
    expect(initialList.data).toHaveLength(1);

    // 1. With 0 AG watches -> advancing 15s MUST trigger 0 polls & 0 events even if events.jsonl transitions!
    now += 1000;
    await appendFile(join(hostDir, 'events.jsonl'), JSON.stringify({
      id: randomUUID(),
      conversationId: convId,
      kind: 'stopped',
      fullyIdle: false,
      at: new Date(now).toISOString(),
    }) + '\n');
    await writeFile(join(hostDir, 'heartbeat.json'), JSON.stringify({ at: new Date(now).toISOString(), idleTransport: 'native' }));

    expect(watchHub.hasActiveWatchForAgent('antigravity')).toBe(false);
    vi.advanceTimersByTime(15_000);
    await waitIo();
    expect(agEvents).toHaveLength(0);

    // 2. Activate AG watch -> next 750ms tick polls ONCE immediately and picks up backgroundRunning transition!
    const agTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'antigravity',
      threadId: convId,
      title: 'AG 合成任务',
      triggers: ['completed', 'background_finished', 'waiting', 'failed'],
      lifecycleState: 'running',
      now,
    });
    expect(watchHub.hasActiveWatchForAgent('antigravity')).toBe(true);

    vi.advanceTimersByTime(800);
    await waitIo();
    expect(agEvents.length).toBeGreaterThanOrEqual(1);
    expect(agEvents.at(-1)?.params?.backgroundRunning).toBe(true);

    // 3. Throttled to >= 5_000ms: write final completed event at +2s -> MUST NOT poll before +5s, MUST poll after +5s and emit background_finished!
    const countBeforeThrottle = agEvents.length;
    now += 2_000;
    await writeFile(join(hostDir, 'heartbeat.json'), JSON.stringify({ at: new Date(now).toISOString(), idleTransport: 'native' }));
    await appendFile(join(hostDir, 'events.jsonl'), JSON.stringify({
      id: randomUUID(),
      conversationId: convId,
      kind: 'stopped',
      fullyIdle: true,
      terminationReason: 'NO_TOOL_CALL',
      at: new Date(now).toISOString(),
    }) + '\n');
    vi.advanceTimersByTime(3_000); // clock only advanced +2s (< 5s!)
    await waitIo();
    expect(agEvents.length).toBe(countBeforeThrottle);

    now += 3_500; // total +5.5s (>= 5s!)
    await writeFile(join(hostDir, 'heartbeat.json'), JSON.stringify({ at: new Date(now).toISOString(), idleTransport: 'native' }));
    vi.advanceTimersByTime(800);
    await waitIo();
    expect(agEvents.length).toBeGreaterThan(countBeforeThrottle);
    expect(pushedToMobile.some(m =>
      m.type === 'butler.watch.event' &&
      m.agent === 'antigravity' &&
      m.reportKind === 'result' &&
      m.trigger === 'background_finished' &&
      m.notify === true
    )).toBe(true);

    // 4. Stops IMMEDIATELY when disabled, 0 active devices, or watch removed (0 further polls even after +10s)!
    const countBeforeStop = agEvents.length;
    isDisabled = true;
    expect(watchHub.hasActiveWatchForAgent('antigravity')).toBe(false);
    now += 10_000;
    await writeFile(join(hostDir, 'heartbeat.json'), JSON.stringify({ at: new Date(now).toISOString(), idleTransport: 'native' }));
    await appendFile(join(hostDir, 'events.jsonl'), JSON.stringify({
      id: randomUUID(),
      conversationId: convId,
      kind: 'started',
      at: new Date(now).toISOString(),
    }) + '\n');
    vi.advanceTimersByTime(10_000);
    await waitIo();
    expect(agEvents.length).toBe(countBeforeStop);

    isDisabled = false;
    activeApps = new Set();
    expect(watchHub.hasActiveWatchForAgent('antigravity')).toBe(false);
    activeApps = new Set([APP_KEY_A]);
    expect(watchHub.hasActiveWatchForAgent('antigravity')).toBe(true);
    store.removeWatch(APP_KEY_A, { watchId: agTask.task_id, now });
    expect(watchHub.hasActiveWatchForAgent('antigravity')).toBe(false);

    // 5. Verify ag.reads.operation(opId) is strictly read-only!
    expect(await ag.reads.operation(randomUUID())).toBeNull();
  });

  it('isolates devices across PeerHub (onMobileSyncReady snapshot, background watch push, 0 EventJournal frames) and wipes butler_tasks on revokeDevice / all_revoked', async () => {
    const dataDir = await makeTempDir('butler-p2-isolation-');
    vi.stubEnv('DATA_DIR', dataDir);
    vi.resetModules();
    const auth = await import('../auth.js');
    await auth.setPassword('synthetic-phase2-passphrase-456');

    const tokA = auth.replaceAppSession(APP_KEY_A);
    auth.replaceAppSession(APP_KEY_B);

    const eventJournal = new EventJournal();
    const sessionConnections = new SessionConnections();
    cleanups.push(() => sessionConnections.dispose());

    const store = createButlerStore(dataDir);
    cleanups.push(() => store.close());
    const unsubStore = auth.onAuthRevocation(ev => store.invalidateAuthority(ev));
    cleanups.push(unsubStore);

    let watchHub: ReturnType<typeof createWatchHub>;
    const hub = createPeerHub({
      codexBridge: {
        getBinary: () => 'synthetic',
        getStatus: () => 'ready',
        ensureStarted: async () => {},
        getPendingServerRequests: () => [],
        respondToServerRequest: vi.fn(),
      },
      eventJournal,
      questionTracker: new QuestionTracker(),
      metadataReader: new MetadataReader(vi.fn(async () => ({}))),
      workspaceSnapshots: { action: vi.fn() },
      ephemeralChats: new EphemeralChats<RemotePeer>(vi.fn()),
      pushNotifications: { watch: vi.fn() },
      queueDispatcher: { track: vi.fn() },
      sessionConnections,
      onMobileSyncReady: (socket, appKey) => watchHub.pushSnapshotToPeer(socket, appKey),
    });

    watchHub = createWatchHub({
      store,
      isDisabled: () => false,
      getActiveAppKeys: () => auth.getActiveMobileAppKeys(),
      sendToAppKey: hub.sendToAppKey,
      sendToPeer: hub.sendToPeer,
    });
    cleanups.push(() => watchHub.close());

    // Seed Device A watch + muted blocker, and Device B watch
    const taskA = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-a',
      title: '设备A盯办',
      triggers: ['completed', 'waiting'],
      lifecycleState: 'running',
    });
    store.muteWatch(APP_KEY_A, { target: { agent: 'codex', id: 'cx-a-muted' }, muted: true, ttlMs: 3600_000 });
    store.upsertTaskWatch(APP_KEY_B, {
      agent: 'codex',
      threadId: 'cx-b',
      title: '设备B盯办',
      triggers: ['completed'],
      lifecycleState: 'running',
    });

    const makePeer = () => {
      const frames: Array<Record<string, unknown>> = [];
      const peer: RemotePeer = { readyState: 1, bufferedAmount: 0, send: raw => frames.push(JSON.parse(raw)), close: vi.fn() };
      return { peer, frames };
    };
    const devAFg = makePeer();
    const devABg = makePeer();
    const devBFg = makePeer();
    const webPeer = makePeer();

    hub.connectClient(devAFg.peer, () => true, 'mobile', { sid: 'sid-a-fg', appKey: APP_KEY_A });
    hub.connectClient(devABg.peer, () => true, 'mobile', { sid: 'sid-a-bg', appKey: APP_KEY_A });
    hub.connectClient(devBFg.peer, () => true, 'mobile', { sid: 'sid-b-fg', appKey: APP_KEY_B });
    hub.connectClient(webPeer.peer, () => true, 'web', { sid: 'sid-web' });

    for (const p of [devAFg, devABg, devBFg, webPeer]) p.frames.length = 0;

    // 1. sync.resume on Device A background socket -> triggers onMobileSyncReady -> butler.watch.snapshot delivered ONLY to that socket!
    await hub.handleClientMessage(devABg.peer, JSON.stringify({
      type: 'sync.resume', epoch: null, after: 0, threadId: null, background: true,
    }));
    const snapA = devABg.frames.find(f => f.type === 'butler.watch.snapshot');
    expect(snapA).toBeTruthy();
    expect((snapA!.watches as any[]).map(w => w.threadId)).toEqual(expect.arrayContaining(['cx-a', 'cx-a-muted']));
    expect((snapA!.watches as any[]).map(w => w.threadId)).not.toContain('cx-b');
    expect(devBFg.frames.some(f => f.type === 'butler.watch.snapshot')).toBe(false);
    expect(webPeer.frames.some(f => f.type === 'butler.watch.snapshot')).toBe(false);

    // Web client sync.resume NEVER receives butler.watch.snapshot!
    await hub.handleClientMessage(webPeer.peer, JSON.stringify({
      type: 'sync.resume', epoch: null, after: 0, threadId: null,
    }));
    expect(webPeer.frames.some(f => String(f.type || '').startsWith('butler.'))).toBe(false);

    // 2. Watch completion event for Device A reaches BOTH Device A foreground AND Device A background, 0 to Device B, 0 to Web, 0 in EventJournal!
    for (const p of [devAFg, devABg, devBFg, webPeer]) p.frames.length = 0;
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-a', turn: { id: 'turn-iso-1', status: 'completed' } },
    });
    expect(devAFg.frames.some(f => f.type === 'butler.watch.event' && f.watchId === taskA.task_id)).toBe(true);
    expect(devABg.frames.some(f => f.type === 'butler.watch.event' && f.watchId === taskA.task_id)).toBe(true);
    expect(devBFg.frames).toHaveLength(0);
    expect(webPeer.frames).toHaveLength(0);
    expect(eventJournal.sequence).toBe(0);

    // 3. revokeDevice(A) wipes Device A's butler_tasks while preserving Device B's butler_tasks!
    auth.revokeSessionCookie(auth.sessionCookie(tokA, true));
    expect(store.listTasks(APP_KEY_A)).toHaveLength(0);
    expect(store.listTasks(APP_KEY_B)).toHaveLength(1);
    expect(watchHub.hasActiveWatchForAgent('codex')).toBe(true); // Device B still active!

    // 4. revokeAllDevices clears active watches and bumps epoch -> hasActiveWatchForAgent becomes false!
    const epochBefore = store.getAuthority().epoch;
    auth.revokeAllDevices();
    expect(store.getAuthority().epoch).toBeGreaterThan(epochBefore);
    expect(store.countActiveWatches(APP_KEY_B)).toBe(0);
    expect(watchHub.hasActiveWatchForAgent('codex')).toBe(false);
  });

  it('Fix #4, #5, #6: separates accepted from completed, guards run-ID continuity against late/unknown completions, clears question-only needs_me without touching approvals/failures, and deduplicates by stable runId+questionId', async () => {
    const dataDir = await makeTempDir('butler-p2-fixes-456-');
    const store = createButlerStore(dataDir);
    cleanups.push(() => store.close());

    const pushed: Array<{ appKey: string; msg: any }> = [];
    const tracker = new QuestionTracker();
    let reconcileResult: ReconciledOperation | null = { state: 'accepted', turnId: 'run-reconciled' };

    const watchHub = createWatchHub({
      store,
      isDisabled: () => false,
      getActiveAppKeys: () => new Set([APP_KEY_A]),
      sendToAppKey: (appKey: string, msg: any) => {
        pushed.push({ appKey, msg });
        return 1;
      },
      reconcileOp: async () => reconcileResult,
    });
    cleanups.push(() => watchHub.close());

    const now = Date.now();

    // --- Fix #4: accepted / lagging running task NEVER promoted to completed purely from liveRow.state === 'idle' ---
    const acceptedTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-acc',
      title: '已接收未开跑任务',
      triggers: ['completed', 'waiting', 'failed'],
      opId: 'op-acc-1',
      deliveryPhase: 'accepted',
      lifecycleState: 'accepted',
      runId: 'run-acc-1',
      now,
    });
    const claudeAccepted = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'claude',
      threadId: 'cl-acc',
      scope: CLAUDE_SCOPE_WSL,
      title: 'Claude 已接收',
      triggers: ['completed'],
      opId: 'op-cl-1',
      deliveryPhase: 'accepted',
      lifecycleState: 'accepted',
      now,
    });
    // Claude idle snapshot before run started MUST NOT promote accepted -> completed!
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'provider/claude/conversation/changed',
      params: {
        conversationId: 'cl-acc',
        conversation: { id: 'cl-acc', status: 'idle', runtime: { kind: 'wsl', distribution: 'Ubuntu-22.04', user: 'dev', key: 'k-synth-chief' } },
      },
    });
    expect(store.getTask(APP_KEY_A, claudeAccepted.task_id)?.lifecycle_state).toBe('accepted');

    const radarAcc = await watchHub.buildRadarSnapshot(
      APP_KEY_A,
      {
        list: async (agent: string) => ({
          provider: agent,
          data: agent === 'codex'
            ? [{ id: 'cx-acc', name: '已接收未开跑任务', projectName: 'Synth', status: { type: 'idle' }, updatedAt: now }]
            : agent === 'claude'
              ? [{ id: 'cl-acc', title: 'Claude 已接收', project: { name: 'Synth' }, runtime: { kind: 'wsl', distribution: 'Ubuntu-22.04', user: 'dev', key: 'k-synth-chief' }, status: 'idle', updatedAt: now }]
              : [],
        }),
        blockers: async () => ({ blockers: [] }),
      },
      new AbortController().signal,
    );
    expect(radarAcc.digest.completedCount).toBe(0);
    expect(radarAcc.groups.in_progress).toHaveLength(2);
    const accCard = radarAcc.groups.in_progress.find((x: any) => x.id === 'cx-acc');
    expect(accCard.lifecycleState).toBe('accepted');
    expect(accCard.safeLabel).toBe('已接收 · 等待开始');

    // --- Fix #5: late run-old completion ignored while run-new is running; run-new completion notifies EXACTLY ONCE ---
    pushed.length = 0;
    const runTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-run-guard',
      title: '轮次隔离测试',
      triggers: ['completed', 'failed'],
      opId: 'op-run-guard',
      deliveryPhase: 'accepted',
      lifecycleState: 'accepted',
      runId: 'run-new',
      now,
    });
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/started',
      params: { threadId: 'cx-run-guard', turn: { id: 'run-new', status: 'inProgress' } },
    });
    // Inject late completion for run-old + missing turnId completion -> BOTH ignored!
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-run-guard', turn: { id: 'run-old', status: 'completed' } },
    });
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-run-guard', turn: { status: 'completed' } },
    });
    let curRunTask = store.getTask(APP_KEY_A, runTask.task_id)!;
    expect(curRunTask.lifecycle_state).toBe('running');
    expect(curRunTask.run_id).toBe('run-new');
    expect(pushed.filter(p => p.msg.notify)).toHaveLength(0);

    // Real completion for run-new -> transitions to completed & notifies EXACTLY ONCE (replay also ignored)!
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-run-guard', turn: { id: 'run-new', status: 'completed' } },
    });
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-run-guard', turn: { id: 'run-new', status: 'completed' } },
    });
    curRunTask = store.getTask(APP_KEY_A, runTask.task_id)!;
    expect(curRunTask.lifecycle_state).toBe('completed');
    expect(curRunTask.run_id).toBe('run-new');
    expect(pushed.filter(p => p.msg.notify)).toHaveLength(1);
    expect(pushed.filter(p => p.msg.notify)[0].msg.alertKey).toBe(`${runTask.task_id}:result:run-new`);

    // Unknown turn/completed on unstarted accepted task WITHOUT runId is rejected!
    reconcileResult = { state: 'accepted', turnId: 'run-expected-other' };
    const unstartedAcc = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-unstarted',
      title: '无轮次接收任务',
      triggers: ['completed'],
      opId: 'op-unstarted',
      deliveryPhase: 'accepted',
      lifecycleState: 'accepted',
      now,
    });
    pushed.length = 0;
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-unstarted', turn: { id: 'run-stranger', status: 'completed' } },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(store.getTask(APP_KEY_A, unstartedAcc.task_id)?.lifecycle_state).toBe('accepted');
    expect(pushed.filter(p => p.msg.notify)).toHaveLength(0);

    // reconcileTasksReadOnly persists turnId into run_id when missing!
    const unsettled = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-rec-run',
      title: '补齐 runId',
      triggers: ['completed'],
      opId: 'op-rec-run',
      deliveryPhase: 'verified_pending',
      lifecycleState: 'queued_remote',
      now,
    });
    reconcileResult = { state: 'accepted', turnId: 'run-backfilled' };
    const reconciledList = await watchHub.reconcileTasksReadOnly(APP_KEY_A, [unsettled]);
    expect(reconciledList[0].run_id).toBe('run-backfilled');
    expect(reconciledList[0].lifecycle_state).toBe('accepted');

    // --- Fix #6: question clearing, approval/failed preservation, & stable (runId, questionId) deduplication ---
    const qThread = 'cx-q-life';
    const qTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: qThread,
      title: '提问去重与清除',
      triggers: ['completed', 'waiting', 'failed'],
      lifecycleState: 'running',
      runId: 'r10',
      now,
    });
    const emitCodexItem = (threadId: string, item: any, method: 'item/started' | 'item/completed' = 'item/started') => {
      const params = { threadId, item };
      if (tracker.event(method, params)) {
        watchHub.handleProviderEvent({ type: 'questions.snapshot', counts: tracker.snapshot() });
      }
      watchHub.handleProviderEvent({ type: 'event', method, params });
    };

    pushed.length = 0;
    const q1 = { type: 'agentMessage', id: 'q1', questions: [{ title: '选择方案A？', options: ['是', '否'] }] };
    const q2 = { type: 'agentMessage', id: 'q2', questions: [{ title: '选择方案B？', options: ['甲', '乙'] }] };
    const contMsg = { type: 'userMessage', id: 'u-cont-1', content: [{ type: 'text', text: '继续执行下一步' }] };

    // Replay same q1 in same run r10 (item/started twice + item/completed) -> ONLY 1 alert!
    emitCodexItem(qThread, q1, 'item/started');
    emitCodexItem(qThread, q1, 'item/started');
    emitCodexItem(qThread, q1, 'item/completed');
    expect(pushed.filter(p => p.msg.notify && p.msg.reportKind === 'needs')).toHaveLength(1);
    expect(pushed.find(p => p.msg.notify && p.msg.reportKind === 'needs')?.msg.alertKey).toBe(`${qTask.task_id}:needs:q_r10_q1`);

    // Ordinary user continuation clears question-only needs_me -> leaves needs_me, NEVER becomes failed, steer stays notify: false!
    emitCodexItem(qThread, contMsg, 'item/started');
    expect(tracker.pendingIds(qThread).size).toBe(0);
    const afterClearTask = store.getTask(APP_KEY_A, qTask.task_id)!;
    expect(afterClearTask.lifecycle_state).toBe('running');
    expect(afterClearTask.lifecycle_state).not.toBe('failed');
    expect(pushed.some(p => p.msg.cleared === true && p.msg.notify === false)).toBe(true);
    expect(pushed.some(p => p.msg.reportKind === 'steer' && p.msg.notify === false)).toBe(true);

    // Distinct q2 in the SAME run r10 (still count=1!) fires a 2nd alert with distinct alertKey!
    emitCodexItem(qThread, q2, 'item/started');
    const needsKeys = pushed.filter(p => p.msg.notify && p.msg.reportKind === 'needs').map(p => p.msg.alertKey);
    expect(needsKeys).toEqual([`${qTask.task_id}:needs:q_r10_q1`, `${qTask.task_id}:needs:q_r10_q2`]);

    // Clearing questions to 0 MUST NOT clear a real server.request approval or a real failed task!
    const approvalThread = 'cx-approval-keep';
    const approvalTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: approvalThread,
      title: '审批不可误清',
      triggers: ['waiting', 'failed'],
      lifecycleState: 'running',
      runId: 'r-app',
      now,
    });
    const failedTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-failed-keep',
      title: '失败不可误清',
      triggers: ['failed'],
      lifecycleState: 'failed',
      now,
    });
    watchHub.handleProviderEvent({
      type: 'server.request',
      requestId: 'apr-99',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: approvalThread },
    });
    expect(store.getTask(APP_KEY_A, approvalTask.task_id)?.lifecycle_state).toBe('needs_me');

    // Now drop questions.snapshot counts to empty {} AND send an ordinary userMessage -> approval & failed MUST stay untouched!
    watchHub.handleProviderEvent({ type: 'questions.snapshot', counts: {} });
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'item/started',
      params: { threadId: approvalThread, item: { type: 'userMessage', id: 'u-apr', content: [{ type: 'text', text: '普通消息' }] } },
    });
    expect(store.getTask(APP_KEY_A, approvalTask.task_id)?.lifecycle_state).toBe('needs_me');
    expect(store.getTask(APP_KEY_A, failedTask.task_id)?.lifecycle_state).toBe('failed');

    // Stale needs_me in DB when live blockers check cleanly returns 0 MUST NOT be mutated to failed in radar!
    store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: 'cx-stale-needs',
      title: '过期问题状态',
      triggers: ['completed', 'waiting'],
      lifecycleState: 'needs_me',
      opId: 'op-stale-needs',
      deliveryPhase: 'accepted',
      now,
    });
    const radarStale = await watchHub.buildRadarSnapshot(
      APP_KEY_A,
      {
        list: async (agent: string) => ({
          provider: agent,
          data: agent === 'codex'
            ? [{ id: 'cx-stale-needs', name: '过期问题状态', projectName: 'Synth', status: { type: 'idle' }, updatedAt: now }]
            : [],
        }),
        blockers: async () => ({ blockers: [] }),
      },
      new AbortController().signal,
    );
    expect(radarStale.groups.needs_me.some((x: any) => x.id === 'cx-stale-needs')).toBe(false);
    const recoveredStale = radarStale.groups.in_progress.find((x: any) => x.id === 'cx-stale-needs');
    expect(recoveredStale).toBeTruthy();
    expect(recoveredStale.lifecycleState).not.toBe('failed');

    // Keep unused acceptedTask reference checked cleanly
    expect(acceptedTask.task_id).toBeTruthy();

    // --- Fix #6 Addendum: partial answer on 2-question card (no steer JSON pollution), duplicate item/completed of earlier input, and late item/completed on superseded turn ---
    const contThread = 'cx-q-cont';
    const contTask = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: contThread,
      title: '权威 QuestionTracker 连续性验证',
      triggers: ['completed', 'waiting', 'failed'],
      lifecycleState: 'running',
      runId: 'run-a',
      now,
    });
    const emitCont = (item: any, method: 'item/started' | 'item/completed' = 'item/started', turnId = 'run-a') => {
      const params = { threadId: contThread, turnId, item };
      if (tracker.event(method, params)) {
        watchHub.handleProviderEvent({ type: 'questions.snapshot', counts: tracker.snapshot() });
      }
      watchHub.handleProviderEvent({ type: 'event', method, params });
    };

    pushed.length = 0;
    const twoQ = {
      type: 'agentMessage',
      id: 'q-multi',
      questions: [
        { title: '第一题', options: ['A', 'B'] },
        { title: '第二题', options: ['C', 'D'] },
      ],
    };
    const partialAns0 = {
      type: 'userMessage',
      id: 'ans-0',
      content: [{
        type: 'text',
        text: `<send_user_message_question_reply>\n${JSON.stringify([{
          questionItemId: JSON.stringify(['request_user_input_async', 'q-multi', 0]),
          question: '第一题',
          answer: 'A',
        }])}\n</send_user_message_question_reply>`,
      }],
    };
    const ordinaryFollow = { type: 'userMessage', id: 'ord-follow', content: [{ type: 'text', text: '继续下一步' }] };

    // 1) Partial answer on 2-question card -> pending stays 1, task stays needs_me, alerts stay 1, lastSteerPreview NOT polluted with JSON!
    emitCont(twoQ, 'item/started', 'run-a');
    emitCont(partialAns0, 'item/started', 'run-a');
    const afterPartial = store.getTask(APP_KEY_A, contTask.task_id)!;
    expect(tracker.pendingIds(contThread).size).toBe(1);
    expect(afterPartial.lifecycle_state).toBe('needs_me');
    expect(afterPartial.last_steer_preview).toBeNull();
    expect(pushed.filter(p => p.msg.notify && p.msg.reportKind === 'needs')).toHaveLength(1);

    // 2) Ordinary continuation clears q-multi, then q-next opens, then duplicate item/completed for ord-follow MUST NOT clear q-next!
    emitCont(ordinaryFollow, 'item/started', 'run-a');
    expect(store.getTask(APP_KEY_A, contTask.task_id)?.lifecycle_state).toBe('running');
    expect(store.getTask(APP_KEY_A, contTask.task_id)?.last_steer_preview).toBe('继续下一步');
    emitCont({ type: 'agentMessage', id: 'q-next', questions: [{ title: '后续确认', options: ['是', '否'] }] }, 'item/started', 'run-a');
    emitCont(ordinaryFollow, 'item/completed', 'run-a');
    expect(tracker.pendingIds(contThread).size).toBe(1);
    expect(store.getTask(APP_KEY_A, contTask.task_id)?.lifecycle_state).toBe('needs_me');
    expect(pushed.filter(p => p.msg.notify && p.msg.reportKind === 'needs')).toHaveLength(2);

    // 3) Advance to run-b + ordinary message clears q-next; late item/completed of q-next on superseded run-a MUST NOT resurrect needs_me or notify!
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/started',
      params: { threadId: contThread, turn: { id: 'run-b', status: 'inProgress' } },
    });
    emitCont({ type: 'userMessage', id: 'ord-follow-2', content: [{ type: 'text', text: '切到下一轮' }] }, 'item/started', 'run-b');
    expect(tracker.pendingIds(contThread).size).toBe(0);
    emitCont({ type: 'agentMessage', id: 'q-next', questions: [{ title: '后续确认', options: ['是', '否'] }] }, 'item/completed', 'run-a');
    expect(tracker.pendingIds(contThread).size).toBe(0);
    expect(store.getTask(APP_KEY_A, contTask.task_id)?.lifecycle_state).toBe('running');
    expect(pushed.filter(p => p.msg.notify && p.msg.reportKind === 'needs')).toHaveLength(2);
  });

  it('Fix #4/#6 cross-boundary (6FIX-END-TURN): keeps needs_me on matching turn/completed with pending async prompt (both orders) or active approval, preserves normal/failed completion, and ignores late run-old embedded prompts', async () => {
    const dataDir = await makeTempDir('butler-p2-end-turn-');
    const store = createButlerStore(dataDir);
    cleanups.push(() => store.close());

    const pushed: Array<{ appKey: string; msg: any }> = [];
    const tracker = new QuestionTracker();
    const watchHub = createWatchHub({
      store,
      isDisabled: () => false,
      getActiveAppKeys: () => new Set([APP_KEY_A]),
      sendToAppKey: (appKey: string, msg: any) => {
        pushed.push({ appKey, msg });
        return 1;
      },
    });
    cleanups.push(() => watchHub.close());

    const now = Date.now();
    const makePrompt = (id: string) => ({
      type: 'agentMessage',
      id,
      questions: [{ title: '请选择下一步', options: ['方案A', '方案B'] }],
    });
    const makeContinued = (id: string, text = '下一件事') => ({
      type: 'userMessage',
      id,
      content: [{ type: 'text', text }],
    });
    const makeReply = (promptId: string, msgId = 'reply-msg') => ({
      type: 'userMessage',
      id: msgId,
      content: [{
        type: 'text',
        text: `<send_user_message_question_reply>\n${JSON.stringify([{
          questionItemId: JSON.stringify(['request_user_input_async', promptId, 0]),
          question: '请选择下一步',
          answer: '方案A',
        }])}\n</send_user_message_question_reply>`,
      }],
    });
    const emitItem = (threadId: string, item: any, method: 'item/started' | 'item/completed' = 'item/started', turnId = 'run-new') => {
      const params = { threadId, turnId, item };
      if (tracker.event(method, params)) {
        watchHub.handleProviderEvent({ type: 'questions.snapshot', counts: tracker.snapshot() });
      }
      watchHub.handleProviderEvent({ type: 'event', method, params });
    };
    const emitTurnCompleted = (threadId: string, turnId: string, status: string, items?: any[]) => {
      const params = { threadId, turn: { id: turnId, status, ...(items ? { items } : {}) } };
      if (tracker.event('turn/completed', params)) {
        watchHub.handleProviderEvent({ type: 'questions.snapshot', counts: tracker.snapshot() });
      }
      watchHub.handleProviderEvent({ type: 'event', method: 'turn/completed', params });
    };
    const radarFor = async (threadId: string) => watchHub.buildRadarSnapshot(
      APP_KEY_A,
      {
        list: async (agent: string) => ({
          provider: agent,
          data: agent === 'codex'
            ? [{ id: threadId, name: threadId, projectName: 'Synth', status: { type: 'idle' }, updatedAt: now }]
            : [],
        }),
        blockers: async (_agent: string, id: string) => ({
          blockers: [...tracker.pendingIds(id)].map(() => ({
            kind: 'question_pending',
            toolCategory: 'user_input',
            turnScope: 'live_pending',
          })),
        }),
      },
      new AbortController().signal,
    );

    // 1. Order A (item/started + item/completed -> matching turn/completed with prompt)
    const threadA = 'cx-end-order-a';
    const taskA = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: threadA,
      title: 'Order A 结束提问',
      triggers: ['completed', 'waiting', 'failed'],
      lifecycleState: 'accepted',
      runId: 'run-a1',
      now,
    });
    watchHub.handleProviderEvent({ type: 'event', method: 'turn/started', params: { threadId: threadA, turn: { id: 'run-a1', status: 'inProgress' } } });
    pushed.length = 0;
    const promptA = makePrompt('q-order-a');
    emitItem(threadA, promptA, 'item/started', 'run-a1');
    emitItem(threadA, promptA, 'item/completed', 'run-a1');
    emitTurnCompleted(threadA, 'run-a1', 'completed', [promptA]);
    expect(store.getTask(APP_KEY_A, taskA.task_id)?.lifecycle_state).toBe('needs_me');
    expect(pushed.filter(p => p.msg.notify).map(p => p.msg.reportKind)).toEqual(['needs']);
    expect(pushed.find(p => p.msg.notify)?.msg.alertKey).toBe(`${taskA.task_id}:needs:q_run-a1_q-order-a`);
    expect((await radarFor(threadA)).digest.needsMeCount).toBe(1);

    // Ordinary user input clears Order A cleanly (never stays needs_me, never becomes failed)
    emitItem(threadA, makeContinued('u-a1'), 'item/started', 'run-a1');
    expect(tracker.pendingIds(threadA).size).toBe(0);
    expect(store.getTask(APP_KEY_A, taskA.task_id)?.lifecycle_state).toBe('running');
    expect((await radarFor(threadA)).digest.needsMeCount).toBe(0);

    // 2. Order B (prompt arrives ONLY inside matching turn/completed.params.turn.items)
    const threadB = 'cx-end-order-b';
    const taskB = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: threadB,
      title: 'Order B 仅在 turn/completed 携带提问',
      triggers: ['completed', 'waiting', 'failed'],
      lifecycleState: 'accepted',
      runId: 'run-b1',
      now,
    });
    watchHub.handleProviderEvent({ type: 'event', method: 'turn/started', params: { threadId: threadB, turn: { id: 'run-b1', status: 'inProgress' } } });
    pushed.length = 0;
    const promptB = makePrompt('q-order-b');
    emitTurnCompleted(threadB, 'run-b1', 'completed', [promptB]);
    // Replaying turn/completed or a late item/completed for the same prompt MUST NOT double-fire!
    emitTurnCompleted(threadB, 'run-b1', 'completed', [promptB]);
    emitItem(threadB, promptB, 'item/completed', 'run-b1');
    expect(store.getTask(APP_KEY_A, taskB.task_id)?.lifecycle_state).toBe('needs_me');
    expect(pushed.filter(p => p.msg.notify).map(p => p.msg.reportKind)).toEqual(['needs']);
    expect(pushed.find(p => p.msg.notify)?.msg.alertKey).toBe(`${taskB.task_id}:needs:q_run-b1_q-order-b`);
    expect((await radarFor(threadB)).digest.needsMeCount).toBe(1);

    // Real question reply clears Order B cleanly without steer JSON pollution
    emitItem(threadB, makeReply('q-order-b'), 'item/started', 'run-b1');
    expect(tracker.pendingIds(threadB).size).toBe(0);
    expect(store.getTask(APP_KEY_A, taskB.task_id)?.lifecycle_state).toBe('running');
    expect(store.getTask(APP_KEY_A, taskB.task_id)?.last_steer_preview).toBeNull();
    expect((await radarFor(threadB)).digest.needsMeCount).toBe(0);

    // 3. Normal turn completion with 0 pending questions still transitions to completed + 'result'
    const threadOk = 'cx-end-normal';
    const taskOk = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: threadOk,
      title: '正常结束任务',
      triggers: ['completed', 'waiting', 'failed'],
      lifecycleState: 'accepted',
      runId: 'run-ok-1',
      now,
    });
    watchHub.handleProviderEvent({ type: 'event', method: 'turn/started', params: { threadId: threadOk, turn: { id: 'run-ok-1', status: 'inProgress' } } });
    pushed.length = 0;
    emitTurnCompleted(threadOk, 'run-ok-1', 'completed', [{ type: 'agentMessage', id: 'm-ok', text: '全部完成' }]);
    expect(store.getTask(APP_KEY_A, taskOk.task_id)?.lifecycle_state).toBe('completed');
    expect(pushed.filter(p => p.msg.notify).map(p => p.msg.reportKind)).toEqual(['result']);

    // 4. Failed turn still transitions to failed + 'failed' even if a prompt was pending
    const threadFail = 'cx-end-failed';
    const taskFail = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: threadFail,
      title: '失败结束任务',
      triggers: ['completed', 'waiting', 'failed'],
      lifecycleState: 'accepted',
      runId: 'run-fail-1',
      now,
    });
    watchHub.handleProviderEvent({ type: 'event', method: 'turn/started', params: { threadId: threadFail, turn: { id: 'run-fail-1', status: 'inProgress' } } });
    emitItem(threadFail, makePrompt('q-before-fail'), 'item/started', 'run-fail-1');
    pushed.length = 0;
    emitTurnCompleted(threadFail, 'run-fail-1', 'failed', [makePrompt('q-before-fail')]);
    expect(store.getTask(APP_KEY_A, taskFail.task_id)?.lifecycle_state).toBe('failed');
    expect(pushed.filter(p => p.msg.notify).map(p => p.msg.reportKind)).toEqual(['failed']);

    // 5. Late turn/completed from run-old with an embedded old question MUST NOT resurrect needs_me or block run-new completion!
    const threadLate = 'cx-end-late-old';
    const taskLate = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: threadLate,
      title: '旧轮次延迟完成防复活',
      triggers: ['completed', 'waiting', 'failed'],
      lifecycleState: 'accepted',
      runId: 'run-new-1',
      now,
    });
    watchHub.handleProviderEvent({ type: 'event', method: 'turn/started', params: { threadId: threadLate, turn: { id: 'run-new-1', status: 'inProgress' } } });
    pushed.length = 0;
    // Inject late turn/completed for run-old carrying an unseen embedded prompt directly into watchHub
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: threadLate, turn: { id: 'run-old-1', status: 'completed', items: [makePrompt('q-from-run-old')] } },
    });
    expect(store.getTask(APP_KEY_A, taskLate.task_id)?.lifecycle_state).toBe('running');
    expect(pushed.filter(p => p.msg.notify)).toHaveLength(0);
    // Real completion for run-new-1 cleanly transitions to completed (proving q-from-run-old did NOT pollute codexQuestions!)
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: threadLate, turn: { id: 'run-new-1', status: 'completed' } },
    });
    expect(store.getTask(APP_KEY_A, taskLate.task_id)?.lifecycle_state).toBe('completed');
    expect(pushed.filter(p => p.msg.notify).map(p => p.msg.reportKind)).toEqual(['result']);

    // 6. Active server.request approval prevents premature completion until server.request.resolved arrives
    const threadApr = 'cx-end-active-apr';
    const taskApr = store.upsertTaskWatch(APP_KEY_A, {
      agent: 'codex',
      threadId: threadApr,
      title: '未决审批不误标完成',
      triggers: ['completed', 'waiting', 'failed'],
      lifecycleState: 'accepted',
      runId: 'run-apr-1',
      now,
    });
    watchHub.handleProviderEvent({ type: 'event', method: 'turn/started', params: { threadId: threadApr, turn: { id: 'run-apr-1', status: 'inProgress' } } });
    pushed.length = 0;
    watchHub.handleProviderEvent({
      type: 'server.request',
      requestId: 'apr-end-1',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: threadApr },
    });
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: threadApr, turn: { id: 'run-apr-1', status: 'completed' } },
    });
    expect(store.getTask(APP_KEY_A, taskApr.task_id)?.lifecycle_state).toBe('needs_me');
    expect(pushed.filter(p => p.msg.notify).map(p => p.msg.reportKind)).toEqual(['needs']);

    // After resolving approval, matching turn/completed cleanly transitions to completed + 'result'
    watchHub.handleProviderEvent({ type: 'server.request.resolved', requestId: 'apr-end-1' });
    expect(store.getTask(APP_KEY_A, taskApr.task_id)?.lifecycle_state).toBe('running');
    watchHub.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: threadApr, turn: { id: 'run-apr-1', status: 'completed' } },
    });
    expect(store.getTask(APP_KEY_A, taskApr.task_id)?.lifecycle_state).toBe('completed');
    expect(pushed.filter(p => p.msg.notify).map(p => p.msg.reportKind)).toEqual(['needs', 'result']);
  });

  it('Fix #5 queued opId guard (6FIX-QUEUE-RUN): does not promote opId without turnId to running on active thread, ignores earlier turn/completed, completes once on new turn, and preserves passive no-opId watches', async () => {
    const dataDir = await makeTempDir('butler-p2-queued-run-');
    const lifetime = new AbortController();
    const events: any[] = [];
    const rows = [
      { id: 'cx-queued', name: '排队任务', projectName: 'Synth', cwd: 'C:/Demo/Synth', status: { type: 'active' }, updatedAt: Date.now() },
      { id: 'cx-queued-unc', name: '不确定排队任务', projectName: 'Synth', cwd: 'C:/Demo/Synth', status: { type: 'active' }, updatedAt: Date.now() },
      { id: 'cx-passive', name: '被动盯办任务', projectName: 'Synth', cwd: 'C:/Demo/Synth', status: { type: 'active' }, updatedAt: Date.now() },
    ];
    const opStates = new Map<string, ReconciledOperation>();

    const router = butlerRouter({
      dataDir,
      lifetime: lifetime.signal,
      disableBackgroundCrawler: true,
      session: () => ({ sid: 'sid-q', scope: 'mobile' }),
      appKey: () => APP_KEY_A,
      activeAppKeys: () => new Set([APP_KEY_A]),
      ownsPhoneSocket: () => true,
      sendToAppKey: (_k, m) => { events.push(m); return 1; },
      reconcileOp: async (_agent, opId) => opStates.get(opId) ?? { state: 'accepted' },
      sources: {
        codex: {
          list: async () => ({ data: rows }),
          history: async () => ({ items: [{ item: { type: 'agentMessage', text: '正常' } }] }),
          blockers: async () => ({ blockers: [] }),
        },
        claude: { list: async () => ({ provider: 'claude', data: [] }), history: async () => ({ provider: 'claude', items: [] }) },
        antigravity: { list: async () => ({ provider: 'antigravity', data: [] }), history: async () => ({ items: [] }) },
      },
    });
    const app = express();
    app.use((req, _res, next) => { Object.defineProperty(req, 'secure', { value: true }); next(); });
    app.use('/api/butler', router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    cleanups.push(async () => {
      lifetime.abort();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const api = async (method: 'GET' | 'POST', p: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/butler${p}`, {
        method,
        headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      });
      expect(r.status).toBe(200);
      return r.json();
    };

    // 1. Queued opId with reconcileOp { state: 'accepted' } (NO turnId) while thread is active -> lifecycleState stays 'accepted' (NOT 'running'!)
    const opQueued = randomUUID();
    opStates.set(opQueued, { state: 'accepted' });
    const queuedWatch = await api('POST', '/watch', {
      target: { agent: 'codex', id: 'cx-queued' },
      triggers: ['completed', 'waiting', 'failed'],
      opId: opQueued,
    });
    expect(queuedWatch.ok).toBe(true);
    expect(queuedWatch.task.deliveryPhase).toBe('accepted');
    expect(queuedWatch.task.lifecycleState).toBe('accepted');
    expect(queuedWatch.task.runId).toBeUndefined();

    // 2. Queued opId with reconcileOp { state: 'uncertain' } (NO turnId) while thread is active -> lifecycleState is 'queued_remote' (NOT 'running'!)
    const opUnc = randomUUID();
    opStates.set(opUnc, { state: 'uncertain' });
    const uncWatch = await api('POST', '/watch', {
      target: { agent: 'codex', id: 'cx-queued-unc' },
      triggers: ['completed', 'waiting', 'failed'],
      opId: opUnc,
    });
    expect(uncWatch.ok).toBe(true);
    expect(uncWatch.task.deliveryPhase).toBe('uncertain');
    expect(uncWatch.task.lifecycleState).toBe('queued_remote');

    // 3. Earlier active turn completes (even with an embedded old question!) -> MUST be ignored for cx-queued!
    events.length = 0;
    router.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: {
        threadId: 'cx-queued',
        turn: {
          id: 'earlier-running-turn',
          status: 'completed',
          items: [{ type: 'agentMessage', id: 'q-earlier', questions: [{ title: '旧问题', options: ['一', '二'] }] }],
        },
      },
    });
    rows[0].status.type = 'idle';
    await new Promise(resolve => setTimeout(resolve, 30));
    const tasksAfterOld = await api('GET', '/tasks');
    const queuedAfterOld = tasksAfterOld.tasks.find((t: any) => t.threadId === 'cx-queued');
    expect(queuedAfterOld.lifecycleState).toBe('accepted');
    expect((await api('GET', '/radar')).groups.completed).toHaveLength(0);
    expect(events.filter(e => e.notify)).toHaveLength(0);

    // 4. Subsequent new queued turn starts & completes twice -> completes ONCE with 1 'result' alert!
    rows[0].status.type = 'active';
    router.handleProviderEvent({
      type: 'event',
      method: 'turn/started',
      params: { threadId: 'cx-queued', turn: { id: 'new-queue-turn', status: 'inProgress' } },
    });
    rows[0].status.type = 'idle';
    router.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-queued', turn: { id: 'new-queue-turn', status: 'completed' } },
    });
    router.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-queued', turn: { id: 'new-queue-turn', status: 'completed' } },
    });
    const tasksAfterNew = await api('GET', '/tasks');
    const queuedAfterNew = tasksAfterNew.tasks.find((t: any) => t.threadId === 'cx-queued');
    expect(queuedAfterNew).toMatchObject({ runId: 'new-queue-turn', lifecycleState: 'completed' });
    expect(events.filter(e => e.notify && e.threadId === 'cx-queued').map(e => e.reportKind)).toEqual(['result']);

    // 5. Passive watch WITHOUT opId on already-active thread starts as 'running' and completes normally on turn/completed!
    const passiveWatch = await api('POST', '/watch', {
      target: { agent: 'codex', id: 'cx-passive' },
      triggers: ['completed', 'waiting', 'failed'],
    });
    expect(passiveWatch.ok).toBe(true);
    expect(passiveWatch.task.lifecycleState).toBe('running');
    events.length = 0;
    rows[2].status.type = 'idle';
    router.handleProviderEvent({
      type: 'event',
      method: 'turn/completed',
      params: { threadId: 'cx-passive', turn: { id: 'passive-turn-1', status: 'completed' } },
    });
    const tasksAfterPassive = await api('GET', '/tasks');
    const passiveDone = tasksAfterPassive.tasks.find((t: any) => t.threadId === 'cx-passive');
    expect(passiveDone).toMatchObject({ runId: 'passive-turn-1', lifecycleState: 'completed' });
    expect(events.filter(e => e.notify && e.threadId === 'cx-passive').map(e => e.reportKind)).toEqual(['result']);
  });
});
