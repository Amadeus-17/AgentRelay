import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { projectEvents } from './state.js';

function line(fields: Record<string, unknown>) {
  return JSON.stringify({ id: randomUUID(), ...fields });
}

describe('projectEvents cross-conversation wait tracking', () => {
  const convA = '11111111-1111-4111-8111-111111111111';
  const convB = '22222222-2222-4222-8222-222222222222';
  const convC = '33333333-3333-4333-8333-333333333333';
  const t0 = Date.parse('2026-12-25T14:00:00.000Z');
  const at = (offsetSec: number) => new Date(t0 + offsetSec * 1000).toISOString();

  it('keeps dispatcher running while dispatched peer conversation is running and settles when peer finishes', () => {
    const startA = randomUUID();
    const journalRunning = [
      line({ id: startA, conversationId: convA, at: at(0), kind: 'started', invocation: 0 }),
      line({ conversationId: convA, at: at(2), kind: 'tool', dispatchedTo: convB }),
      line({ conversationId: convB, at: at(3), kind: 'started', invocation: 0 }),
      line({ conversationId: convA, at: at(5), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
      line({ conversationId: convB, at: at(20), kind: 'stopped', fullyIdle: false, terminationReason: 'TERMINAL_CUSTOM_HOOK' }),
    ].join('\n');

    const whileWaiting = projectEvents(journalRunning, t0 + 60_000);
    const aWaiting = whileWaiting.get(convA)!;
    expect(aWaiting.status).toBe('running');
    expect(aWaiting.waitingKind).toBe('background');
    expect(aWaiting.completion).toBeUndefined();
    expect(aWaiting.runRevision).toBe(startA);

    const journalDone = [
      journalRunning,
      line({ conversationId: convB, at: at(90), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
    ].join('\n');

    const afterPeerDone = projectEvents(journalDone, t0 + 95_000);
    const aDone = afterPeerDone.get(convA)!;
    expect(aDone.status).toBe('idle');
    expect(aDone.waitingKind).toBeUndefined();
    expect(aDone.completion?.revision).toBe(startA);
    expect(aDone.completion?.outcome).toBe('finished');
  });

  it('bridges the short handoff window before peer starts and never gets stuck if peer never starts', () => {
    const journal = [
      line({ conversationId: convA, at: at(0), kind: 'started', invocation: 0 }),
      line({ conversationId: convA, at: at(2), kind: 'tool', dispatchedTo: convB }),
      line({ conversationId: convA, at: at(4), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
    ].join('\n');

    // 3s after dispatch, before convB has logged PreInvocation -> stays running, no false completion.
    const duringGrace = projectEvents(journal, t0 + 5_000).get(convA)!;
    expect(duringGrace.status).toBe('running');
    expect(duringGrace.waitingKind).toBe('background');
    expect(duringGrace.completion).toBeUndefined();

    // 20s after dispatch with no peer activity -> settles to idle so dispatcher never gets stuck.
    const afterGrace = projectEvents(journal, t0 + 22_000).get(convA)!;
    expect(afterGrace.status).toBe('idle');
    expect(afterGrace.completion).toBeDefined();

    // If peer starts and finishes quickly within the grace window, dispatcher settles immediately.
    const fastPeerDone = [
      journal,
      line({ conversationId: convB, at: at(3), kind: 'started', invocation: 0 }),
      line({ conversationId: convB, at: at(5), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
    ].join('\n');
    const quickSettled = projectEvents(fastPeerDone, t0 + 6_000).get(convA)!;
    expect(quickSettled.status).toBe('idle');
    expect(quickSettled.completion).toBeDefined();
  });

  it('propagates transitive chains (A -> B -> C), supports multiple targets, and survives cycles', () => {
    const chain = [
      line({ conversationId: convA, at: at(0), kind: 'started', invocation: 0 }),
      line({ conversationId: convA, at: at(1), kind: 'tool', dispatchedTo: convB }),
      line({ conversationId: convA, at: at(2), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
      line({ conversationId: convB, at: at(3), kind: 'started', invocation: 0 }),
      line({ conversationId: convB, at: at(4), kind: 'tool', dispatchedTo: convC }),
      line({ conversationId: convB, at: at(5), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
      line({ conversationId: convC, at: at(6), kind: 'started', invocation: 0 }),
    ].join('\n');

    const activeChain = projectEvents(chain, t0 + 60_000);
    expect(activeChain.get(convA)?.status).toBe('running');
    expect(activeChain.get(convB)?.status).toBe('running');
    expect(activeChain.get(convC)?.status).toBe('running');

    const multiTarget = [
      line({ conversationId: convA, at: at(0), kind: 'started', invocation: 0 }),
      line({ conversationId: convA, at: at(1), kind: 'tool', dispatchedTo: convB, dispatchedTargets: [convB, convC] }),
      line({ conversationId: convA, at: at(2), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
      line({ conversationId: convB, at: at(3), kind: 'started', invocation: 0 }),
      line({ conversationId: convC, at: at(3), kind: 'started', invocation: 0 }),
      line({ conversationId: convB, at: at(30), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
    ].join('\n');

    expect(projectEvents(multiTarget, t0 + 60_000).get(convA)?.status).toBe('running');

    // Mutual cycle where both are idle and past grace settles both cleanly to idle without looping.
    const cycle = [
      line({ conversationId: convA, at: at(0), kind: 'started', invocation: 0 }),
      line({ conversationId: convA, at: at(1), kind: 'tool', dispatchedTo: convB }),
      line({ conversationId: convA, at: at(2), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
      line({ conversationId: convB, at: at(3), kind: 'started', invocation: 0 }),
      line({ conversationId: convB, at: at(4), kind: 'tool', dispatchedTo: convA }),
      line({ conversationId: convB, at: at(5), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
    ].join('\n');

    const settledCycle = projectEvents(cycle, t0 + 60_000);
    expect(settledCycle.get(convA)?.status).toBe('idle');
    expect(settledCycle.get(convB)?.status).toBe('idle');
  });

  it('clears prior dispatch dependencies once dispatcher starts a fresh turn', () => {
    const journal = [
      line({ conversationId: convA, at: at(0), kind: 'started', invocation: 0 }),
      line({ conversationId: convA, at: at(1), kind: 'tool', dispatchedTo: convB }),
      line({ conversationId: convA, at: at(2), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
      line({ conversationId: convB, at: at(3), kind: 'started', invocation: 0 }),
      // Conv A receives reply and finishes its own final turn without dispatching again.
      line({ conversationId: convA, at: at(30), kind: 'started', invocation: 0 }),
      line({ conversationId: convA, at: at(35), kind: 'stopped', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
    ].join('\n');

    const result = projectEvents(journal, t0 + 60_000);
    expect(result.get(convA)?.status).toBe('idle');
    expect(result.get(convA)?.completion).toBeDefined();
  });
});
