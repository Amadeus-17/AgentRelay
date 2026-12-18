import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  antigravityOperationTimeoutMs,
  reconcileAntigravityOperation,
  runAntigravitySubmit,
  startAntigravityPendingMonitor,
} from '../src/antigravity';
import {
  ANTIGRAVITY_CONTROL_OPERATION_TIMEOUT_MS,
  ANTIGRAVITY_CONTROL_STATE_STALE_MS,
  nextPendingControlStatus,
  runAntigravityControlSubmit,
  shouldRefreshAntigravityControlSnapshot,
  type PendingControl,
} from '../src/antigravity-control';
import { executeAntigravityOutbox, type OutboxItem } from '../src/outbox';
import type { AntigravityGatewayError, AntigravityOperation } from '../src/gateway';

const origin = 'https://host.ts.net:4546';
const convId = '0730c07b-0c8c-4e97-acb2-abf992b5eab9';
const opId = '11111111-1111-4111-8111-111111111111';
const revId = '22222222-2222-4222-8222-222222222222';

function gwError(code: string, definite: boolean, httpStatus?: number, message = code): AntigravityGatewayError {
  const err = new Error(message) as AntigravityGatewayError;
  err.code = code;
  err.data = { definite, ...(httpStatus !== undefined ? { httpStatus } : {}) };
  return err;
}

test('runAntigravitySubmit retries once with the exact same opId on uncertain network error and settles on 202 or 409', async () => {
  let clock = 1_000_000;
  let stored: Parameters<typeof runAntigravitySubmit>[0] extends never ? never : Record<string, unknown> = {};
  const calls: Array<{ opId: string; revision: string }> = [];
  let notice: { text: string; temporary?: boolean } | undefined;
  let reads = 0;

  // Case 1: First call throws OPERATION_UNKNOWN (definite=false), retry with same opId succeeds (202 pending).
  const api1 = {
    sendAntigravityMessage: async (input: { opId: string; revision: string }) => {
      calls.push({ opId: input.opId, revision: input.revision });
      if (calls.length === 1) throw gwError('OPERATION_UNKNOWN', false);
      return { provider: 'antigravity' as const, opId: input.opId, conversationId: convId, mode: 'idle' as const, status: 'pending' as const };
    },
    stopAntigravityNext: async () => { throw new Error('unexpected'); },
  };
  await runAntigravitySubmit({
    origin, conversationId: convId, mode: 'idle', revision: revId, text: 'hello', opId,
    api: api1, isAlive: () => true, isHidden: () => false,
    getPending: slot => stored[slot] as never,
    remember: (slot, next) => { if (next) stored[slot] = next; else delete stored[slot]; },
    reconcile: op => reconcileAntigravityOperation({
      conversationId: convId, op,
      getPending: slot => stored[slot] as never,
      remember: (slot, next) => { if (next) stored[slot] = next; else delete stored[slot]; },
      clearSentDraft: () => {}, acknowledgeDraft: () => {}, setNotice: n => { notice = n; }, read: () => { reads++; },
      now: () => clock,
    }),
    acknowledgeDraft: () => {}, setNotice: n => { notice = n; }, read: () => { reads++; },
    sleep: async ms => { clock += ms; }, now: () => clock,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.opId, opId);
  assert.equal(calls[1]!.opId, opId);
  assert.equal(calls[1]!.revision, revId);
  assert.equal((stored.message as { status: string; submitted?: boolean }).status, 'pending');
  assert.equal((stored.message as { status: string; submitted?: boolean }).submitted, true);

  // Case 2: First call throws OPERATION_UNKNOWN, retry returns 409 state_changed (definite=true) -> clears pending instead of locking unknown!
  stored = {};
  calls.length = 0;
  let ackCount = 0;
  const api2 = {
    sendAntigravityMessage: async (input: { opId: string; revision: string }) => {
      calls.push({ opId: input.opId, revision: input.revision });
      if (calls.length === 1) throw gwError('OPERATION_UNKNOWN', false);
      throw gwError('state_changed', true, 409, '电脑上的任务已变化，草稿已保留。');
    },
    stopAntigravityNext: async () => { throw new Error('unexpected'); },
  };
  await runAntigravitySubmit({
    origin, conversationId: convId, mode: 'idle', revision: revId, text: 'hello', opId,
    api: api2, isAlive: () => true, isHidden: () => false,
    getPending: slot => stored[slot] as never,
    remember: (slot, next) => { if (next) stored[slot] = next; else delete stored[slot]; },
    reconcile: () => {},
    acknowledgeDraft: () => { ackCount++; }, setNotice: n => { notice = n; }, read: () => { reads++; },
    sleep: async ms => { clock += ms; }, now: () => clock,
  });
  assert.equal(calls.length, 2);
  assert.equal(stored.message, undefined);
  assert.equal(ackCount, 1);
  assert.match(notice?.text ?? '', /任务已变化/);

  // Case 3: Both calls fail with definite=false -> falls back to status='unknown'.
  stored = {};
  calls.length = 0;
  const api3 = {
    sendAntigravityMessage: async (input: { opId: string; revision: string }) => {
      calls.push({ opId: input.opId, revision: input.revision });
      throw gwError('OPERATION_UNKNOWN', false);
    },
    stopAntigravityNext: async () => { throw new Error('unexpected'); },
  };
  await runAntigravitySubmit({
    origin, conversationId: convId, mode: 'idle', revision: revId, text: 'hello', opId,
    api: api3, isAlive: () => true, isHidden: () => false,
    getPending: slot => stored[slot] as never,
    remember: (slot, next) => { if (next) stored[slot] = next; else delete stored[slot]; },
    reconcile: () => {},
    acknowledgeDraft: () => {}, setNotice: n => { notice = n; }, read: () => { reads++; },
    sleep: async ms => { clock += ms; }, now: () => clock,
  });
  assert.equal(calls.length, 2);
  assert.equal((stored.message as { status: string }).status, 'unknown');
});

test('startAntigravityPendingMonitor polls immediately before timing out, aligns timeout at 130s, and recovers unknown -> accepted', async () => {
  assert.equal(antigravityOperationTimeoutMs('idle'), 130_000);
  assert.equal(antigravityOperationTimeoutMs('steer'), 130_000);
  assert.equal(antigravityOperationTimeoutMs('queue'), 30 * 60_000);

  let clock = 2_000_000;
  // Returned from background 70s later (> old 45s timeout, < new 130s timeout) and gateway already applied it!
  let pending: Record<string, { id: string; text: string; mode: AntigravityOperation['mode']; status: AntigravityOperation['status']; since: number; submitted?: boolean }> = {
    message: { id: opId, text: 'hi', mode: 'idle', status: 'pending', since: clock - 70_000, submitted: true },
  };
  const statesSeen: string[] = [];
  let pollCalls = 0;
  let clearedText = '';
  let visCb: (() => void) | undefined;

  const stop = startAntigravityPendingMonitor({
    origin,
    api: {
      getAntigravityOperation: async () => {
        pollCalls++;
        // Record that status was NOT prematurely flipped to 'unknown' before HTTP query ran!
        statesSeen.push(pending.message?.status ?? 'none');
        return { provider: 'antigravity', opId, conversationId: convId, mode: 'idle', status: 'applied' };
      },
    },
    getPending: slot => pending[slot],
    remember: (slot, next) => { if (next) pending[slot] = next; else delete pending[slot]; },
    reconcile: op => reconcileAntigravityOperation({
      conversationId: convId, op,
      getPending: slot => pending[slot],
      remember: (slot, next) => { if (next) pending[slot] = next; else delete pending[slot]; },
      clearSentDraft: t => { clearedText = t; }, acknowledgeDraft: () => {}, setNotice: () => {}, read: () => {},
      now: () => clock,
    }),
    read: () => {},
    doc: {
      hidden: false,
      addEventListener: (_e, cb) => { visCb = cb as () => void; },
      removeEventListener: () => {},
    },
    setIntervalFn: () => 1 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {},
    now: () => clock,
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  stop();
  assert.equal(pollCalls, 1);
  assert.deepEqual(statesSeen, ['pending']);
  assert.equal(pending.message, undefined);
  assert.equal(clearedText, 'hi');
  assert.ok(visCb);

  // Unknown -> accepted recovery within 130s window.
  pending = { message: { id: opId, text: 'hi', mode: 'idle', status: 'unknown', since: clock - 50_000, submitted: true } };
  reconcileAntigravityOperation({
    conversationId: convId,
    op: { provider: 'antigravity', opId, conversationId: convId, mode: 'idle', status: 'accepted' },
    getPending: slot => pending[slot],
    remember: (slot, next) => { if (next) pending[slot] = next; else delete pending[slot]; },
    clearSentDraft: () => {}, acknowledgeDraft: () => {}, setNotice: () => {}, read: () => {},
    now: () => clock,
  });
  assert.equal(pending.message?.status, 'accepted');
});

test('antigravity-control refreshes stale stateVersion >14s, retries once with same opId, and recovers unknown -> accepted within 130s', async () => {
  const now = 5_000_000;
  const freshSnap = {
    provider: 'antigravity' as const, conversationId: convId, revision: revId,
    models: [], requests: [], canStop: false, canSendModel: true, stateVersion: 'sv-1',
  };
  assert.equal(shouldRefreshAntigravityControlSnapshot('send_model', freshSnap, now - 5_000, now), false);
  assert.equal(shouldRefreshAntigravityControlSnapshot('send_model', freshSnap, now - ANTIGRAVITY_CONTROL_STATE_STALE_MS - 1, now), true);
  assert.equal(shouldRefreshAntigravityControlSnapshot('stop', freshSnap, now - 1_000, now), true);

  assert.equal(nextPendingControlStatus('unknown', 'accepted', now - 60_000, now), 'accepted');
  assert.equal(nextPendingControlStatus('unknown', 'accepted', now - ANTIGRAVITY_CONTROL_OPERATION_TIMEOUT_MS - 1, now), 'unknown');

  let clock = now;
  let pending: PendingControl | null = { opId, action: 'send_model', text: 'test', since: clock, status: 'pending' };
  const submittedOpIds: string[] = [];
  let reconciledStatus = '';
  await runAntigravityControlSubmit({
    origin, conversationId: convId, revision: revId, stateVersion: 'sv-1',
    action: { action: 'send_model', model: 'gemini-4-carbon-high', text: 'test' },
    operation: pending,
    api: {
      submitAntigravityControl: async input => {
        submittedOpIds.push(input.opId);
        if (submittedOpIds.length === 1) throw gwError('OPERATION_UNKNOWN', false);
        return { provider: 'antigravity', conversationId: convId, opId: input.opId, action: 'send_model', status: 'accepted' };
      },
    },
    stillHere: () => true,
    isHidden: () => false,
    getPending: () => pending,
    remember: next => { pending = next; },
    clearStoredIfMatching: () => { pending = null; },
    reconcile: (_op, receipt) => { reconciledStatus = receipt.status; return true; },
    sleep: async ms => { clock += ms; },
    now: () => clock,
  });
  assert.deepEqual(submittedOpIds, [opId, opId]);
  assert.equal(reconciledStatus, 'accepted');
});

test('executeAntigravityOutbox retries once idempotently on 404 within 40s for messages and blocks second 404 or stale/stop retries', async () => {
  let clock = 9_000_000;
  const retried = new Set<string>();
  let sendCalls = 0;
  let pollCalls = 0;
  const api = {
    sendAntigravityMessage: async () => {
      sendCalls++;
      return { provider: 'antigravity' as const, opId, conversationId: convId, mode: 'idle' as const, status: 'applied' as const };
    },
    submitAntigravityControl: async () => {
      sendCalls++;
      return { provider: 'antigravity' as const, opId, conversationId: convId, action: 'send_model' as const, status: 'applied' as const };
    },
    stopAntigravityNext: async () => { throw new Error('must not retry stop on 404'); },
    getAntigravityOperation: async () => {
      pollCalls++;
      throw gwError('operation_not_found', true, 404);
    },
    getAntigravityControlOperation: async () => {
      pollCalls++;
      throw gwError('operation_not_found', true, 404);
    },
  };

  const baseItem: OutboxItem = {
    id: opId,
    ref: { gateway: origin, provider: 'antigravity', conversationId: convId },
    intent: { kind: 'message', text: 'hello', images: [], mode: 'idle' },
    createdAt: clock - 10_000,
    attempted: true,
  };

  // 1) First 404 within 40s -> idempotent re-submit succeeds!
  await executeAntigravityOutbox(baseItem, { route: 'ag', mode: 'idle', revision: revId }, api, undefined, { now: () => clock, retriedOn404: retried });
  assert.equal(pollCalls, 1);
  assert.equal(sendCalls, 1);

  // 2) Second 404 for the same opId -> blocked with safety message!
  await assert.rejects(
    executeAntigravityOutbox(baseItem, { route: 'ag', mode: 'idle', revision: revId }, api, undefined, { now: () => clock, retriedOn404: retried }),
    /没有找到原操作回执/,
  );
  assert.equal(sendCalls, 1);

  // 3) Stale (>40s) item -> never retries on 404.
  await assert.rejects(
    executeAntigravityOutbox({ ...baseItem, id: '33333333-3333-4333-8333-333333333333', createdAt: clock - 45_000 },
      { route: 'ag', mode: 'idle', revision: revId }, api, undefined, { now: () => clock, retriedOn404: retried }),
    /没有找到原操作回执/,
  );
  assert.equal(sendCalls, 1);

  // 4) Stop operation -> never retries on 404.
  await assert.rejects(
    executeAntigravityOutbox({ ...baseItem, id: '44444444-4444-4444-8444-444444444444', intent: { kind: 'stop' } },
      { route: 'ag', mode: 'stop_next', revision: revId }, api, undefined, { now: () => clock, retriedOn404: retried }),
    /没有找到原操作回执/,
  );
});
