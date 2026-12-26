import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANTIGRAVITY_BACKGROUND_STALE_MS,
  antigravityRow,
  downgradeAntigravityOfflineRow,
  extractAntigravityOverview,
  hasLiveAntigravityEvent,
  hasLiveAntigravityRow,
  mergeAntigravityConversationEvent,
  normalizeAntigravityBackground,
  reconcileAntigravitySnapshot,
  resolveAntigravityControlState,
  selectAntigravitySendMode,
  shouldApplyAntigravityStatus,
  type AntigravityConversationRecord,
} from '../src/antigravity';
import {
  agentLights,
  computeAgentActivityVersion,
  countAgentActivity,
  isAgentActive,
  legacyGatewayNeedsActivityRefresh,
  overviewNeedsListRefresh,
  reconcileAgentActivity,
  threadStateText as stateText,
} from '../src/ui/agent-lights';

const origin = 'https://host.ts.net:4546';
const project = { id: '10000000-0000-4000-8000-000000000001', name: '合成测试项目' };
const now = Date.parse('2026-12-26T02:26:55.000Z');
const iso = (offsetMs = 0) => new Date(now + offsetMs).toISOString();
const convId = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function makeRow(id: string, overrides: Partial<AntigravityConversationRecord> = {}): AntigravityConversationRecord {
  return {
    id,
    title: `合成会话 ${id.slice(-4)}`,
    project,
    updatedAt: iso(),
    status: 'idle',
    revision: `rev-${id.slice(-4)}`,
    canSteer: false,
    backgroundRunning: false,
    backgroundState: null,
    backgroundUpdatedAt: null,
    ...overrides,
  };
}

test('Scenario 1: Background-only session stays state=idle, shows 后台 1, counts as 1 active agent, and preserves idle send without enabling stop/steer', () => {
  const raw = makeRow(convId(1), {
    status: 'idle',
    revision: 'rev-bg-1',
    canSteer: false,
    backgroundRunning: true,
    backgroundState: 'active',
    backgroundUpdatedAt: iso(-30_000),
  });
  const row = antigravityRow(raw, origin, now);
  assert.equal(row.state, 'idle'); // NEVER turned into 'running'
  assert.equal(row.backgroundRunning, true);
  assert.equal(row.backgroundState, 'active');
  assert.equal(row.backgroundUpdatedAt, now - 30_000);
  assert.equal(stateText(row), '后台运行');

  const counts = countAgentActivity([row]);
  assert.deepEqual(counts.antigravity, { running: 0, waiting: 0, background: 1 });
  assert.equal(isAgentActive(counts.antigravity), true);
  assert.deepEqual(agentLights('connected', { state: 'ready' }, counts.antigravity).activity, {
    state: 'background', label: '后台 1', shortLabel: '后台 1', count: 1,
  });

  // Send semantics preserved (idle send works; steer is NOT unlocked)
  const caps = { queue: true, steer: true, nativeSend: true };
  assert.deepEqual(selectAntigravitySendMode(raw, raw.id, caps, 'idle', false), { mode: 'idle', revision: 'rev-bg-1' });
});

test('Scenario 2: Foreground-only session shows 运行中 1 and preserves foreground semantics', () => {
  const raw = makeRow(convId(2), { status: 'running', revision: 'rev-fg-1', canSteer: true, backgroundRunning: false, backgroundState: null });
  const row = antigravityRow(raw, origin, now);
  assert.equal(row.state, 'running');
  assert.equal(row.backgroundRunning, false);
  assert.equal(row.backgroundState, undefined);
  assert.equal(stateText(row), '运行中');

  const counts = countAgentActivity([row]);
  assert.deepEqual(counts.antigravity, { running: 1, waiting: 0 });
  assert.deepEqual(agentLights('connected', { state: 'ready' }, counts.antigravity).activity, {
    state: 'running', label: '运行中 1', shortLabel: '运行 1', count: 1,
  });
});

test('Scenario 3: Foreground + background coexisting shows 前台 1 · 后台 2 and counts Antigravity as 1 active agent', () => {
  const rows = [
    antigravityRow(makeRow(convId(10), { status: 'running', canSteer: true }), origin, now),
    antigravityRow(makeRow(convId(11), { status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso(-20_000) }), origin, now),
    antigravityRow(makeRow(convId(12), { status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso(-10_000) }), origin, now),
  ];
  const counts = countAgentActivity(rows);
  assert.deepEqual(counts.antigravity, { running: 1, waiting: 0, background: 2 });
  assert.equal(isAgentActive(counts.antigravity), true);
  assert.deepEqual(agentLights('connected', { state: 'ready' }, counts.antigravity).activity, {
    state: 'running',
    label: '前台 1 · 后台 2',
    shortLabel: '前台 1 · 后台 2',
    compactLabel: '前1·后2',
    count: 3,
    compound: true,
  });
});

test('Scenario 4: Same conversation overlapping foreground + background deduplicates by session identity (never double-counted)', () => {
  const sameId = convId(20);
  const rows = [
    antigravityRow(makeRow(sameId, { status: 'running', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso() }), origin, now),
    antigravityRow(makeRow(sameId, { status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso() }), origin, now),
    antigravityRow(makeRow(convId(21), { status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso() }), origin, now),
  ];
  const counts = countAgentActivity(rows);
  // sameId counted ONCE as foreground running; convId(21) counted ONCE as background -> total 2, NOT 3!
  assert.deepEqual(counts.antigravity, { running: 1, waiting: 0, background: 1 });
  assert.deepEqual(agentLights('connected', { state: 'ready' }, counts.antigravity).activity, {
    state: 'running',
    label: '前台 1 · 后台 1',
    shortLabel: '前台 1 · 后台 1',
    compactLabel: '前1·后1',
    count: 2,
    compound: true,
  });
});

test('Scenario 5: Waiting for approval preserves approval priority while keeping confirmed background visible', () => {
  const rows = [
    antigravityRow(makeRow(convId(30), { status: 'waiting', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso() }), origin, now),
    antigravityRow(makeRow(convId(31), { status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso() }), origin, now),
  ];
  const counts = countAgentActivity(rows);
  assert.deepEqual(counts.antigravity, { running: 0, waiting: 1, background: 1 });
  assert.equal(stateText(rows[0]!), '等你处理');
  assert.deepEqual(agentLights('connected', { state: 'ready' }, counts.antigravity).activity, {
    state: 'waiting',
    label: '等你处理 1 · 后台 1',
    shortLabel: '待处理 1 · 后台 1',
    compactLabel: '待1·后1',
    count: 2,
    compound: true,
  });
});

test('Scenario 6: Core lifecycle (running -> fullyIdle=false -> fullyIdle=true) transitions cleanly and clears stale true on both explicit false and omitted fields', () => {
  const id = convId(40);
  const caps = { queue: true, steer: true, nativeSend: true };

  // Phase A: Foreground running
  let row = makeRow(id, { status: 'running', revision: 'rev-run', canSteer: true, backgroundRunning: false, backgroundState: null });
  let light = agentLights('connected', { state: 'ready' }, countAgentActivity([antigravityRow(row, origin, now)]).antigravity).activity;
  assert.equal(light?.label, '运行中 1');

  // Phase B: Foreground ends with fullyIdle=false -> 后台 1, state stays idle, normal send works, steer not unlocked
  row = mergeAntigravityConversationEvent(row, {
    status: 'idle',
    revision: 'rev-bg',
    canSteer: false,
    backgroundRunning: true,
    backgroundState: 'active',
    backgroundUpdatedAt: iso(),
  }, now);
  const projectedBg = antigravityRow(row, origin, now);
  assert.equal(projectedBg.state, 'idle');
  assert.equal(projectedBg.backgroundRunning, true);
  assert.equal(stateText(projectedBg), '后台运行');
  light = agentLights('connected', { state: 'ready' }, countAgentActivity([projectedBg]).antigravity).activity;
  assert.deepEqual(light, { state: 'background', label: '后台 1', shortLabel: '后台 1', count: 1 });
  assert.deepEqual(selectAntigravitySendMode(row, id, caps, 'idle', false), { mode: 'idle', revision: 'rev-bg' });

  // Phase C1: fullyIdle=true with explicit backgroundRunning: false clears old true
  const clearedExplicit = mergeAntigravityConversationEvent(row, {
    status: 'idle',
    revision: 'rev-idle',
    canSteer: false,
    backgroundRunning: false,
    backgroundState: null,
    backgroundUpdatedAt: null,
  }, now);
  assert.equal(clearedExplicit.backgroundRunning, false);
  assert.equal(clearedExplicit.backgroundState, null);
  assert.equal(clearedExplicit.backgroundUpdatedAt, null);
  const projectedIdle = antigravityRow(clearedExplicit, origin, now);
  assert.equal(projectedIdle.backgroundRunning, false);
  assert.equal(stateText(projectedIdle), '');
  light = agentLights('connected', { state: 'ready' }, countAgentActivity([projectedIdle]).antigravity).activity;
  assert.deepEqual(light, { state: 'idle', label: '空闲' });

  // Phase C2: Legacy gateway event omitting backgroundRunning ALSO clears old true (no stale residue!)
  const clearedLegacy = mergeAntigravityConversationEvent(row, {
    status: 'idle',
    revision: 'rev-idle-legacy',
    canSteer: false,
  }, now);
  assert.equal(clearedLegacy.backgroundRunning, false);
  assert.equal(clearedLegacy.backgroundState, null);
});

test('Scenario 7: Stale/aged background marker shows 上次有后台，待核实 / 待核实 instead of live running or confirmed idle', () => {
  // 7a: Gateway-marked stale
  const gatewayStale = antigravityRow(makeRow(convId(50), {
    status: 'idle',
    backgroundRunning: false,
    backgroundState: 'stale',
    backgroundUpdatedAt: iso(-20 * 60_000),
  }), origin, now);
  assert.equal(gatewayStale.state, 'idle');
  assert.equal(gatewayStale.backgroundRunning, false);
  assert.equal(gatewayStale.backgroundState, 'stale');
  assert.equal(stateText(gatewayStale), '上次有后台，待核实');

  // 7b: Client-side TTL aging of cached active marker past 15 minutes
  const clientAged = antigravityRow(makeRow(convId(51), {
    status: 'idle',
    backgroundRunning: true,
    backgroundState: 'active',
    backgroundUpdatedAt: iso(-(ANTIGRAVITY_BACKGROUND_STALE_MS + 10_000)),
  }), origin, now);
  assert.equal(clientAged.backgroundRunning, false);
  assert.equal(clientAged.backgroundState, 'stale');

  const counts = countAgentActivity([gatewayStale, clientAged]);
  assert.deepEqual(counts.antigravity, { running: 0, waiting: 0, staleBackground: 2 });
  assert.equal(isAgentActive(counts.antigravity), false);
  assert.deepEqual(agentLights('connected', { state: 'ready' }, counts.antigravity).activity, {
    state: 'stale', label: '上次有后台，待核实', shortLabel: '待核实', compactLabel: '待核实',
  });
});

test('Scenario 8: Offline downgrades live background and reconnect full snapshot clears old true cleanly', () => {
  const id = convId(60);
  const liveBg = makeRow(id, {
    status: 'idle',
    backgroundRunning: true,
    backgroundState: 'active',
    backgroundUpdatedAt: iso(-15_000),
  });

  // Offline downgrade: never claims confirmed live background
  const offlineRow = downgradeAntigravityOfflineRow(liveBg);
  assert.equal(offlineRow.backgroundRunning, false);
  assert.equal(offlineRow.backgroundState, 'stale');
  const offlineLight = agentLights('connected', { state: 'offline' }, countAgentActivity([antigravityRow(offlineRow, origin, now)]).antigravity);
  assert.equal(offlineLight.activity, undefined);

  // Reconnect full snapshot lacking background work replaces old true completely
  const reconnected = reconcileAntigravitySnapshot(
    [liveBg],
    [makeRow(id, { status: 'idle', backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null })],
    new Map(),
    false,
    now,
  );
  assert.equal(reconnected.length, 1);
  assert.equal(reconnected[0]!.backgroundRunning, false);
  assert.equal(reconnected[0]!.backgroundState, null);
  const afterLight = agentLights('connected', { state: 'ready' }, countAgentActivity(reconnected.map(r => antigravityRow(r, origin, now))).antigravity);
  assert.deepEqual(afterLight.activity, { state: 'idle', label: '空闲' });
});

test('Scenario 9: Page-2 active/background session beyond initial 30 loaded rows never falsely displays 0/空闲', () => {
  const page1Rows = Array.from({ length: 30 }, (_, idx) =>
    antigravityRow(makeRow(convId(100 + idx), { status: 'idle', backgroundRunning: false, backgroundState: null }), origin, now),
  );
  const loaded = countAgentActivity(page1Rows).antigravity;
  assert.deepEqual(loaded, { running: 0, waiting: 0 });

  // Server overview reports 1 foreground + 1 background sitting on page 2 (35 total)
  const reconciled = reconcileAgentActivity(
    loaded,
    { conversationCount: 35, runningCount: 1, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0 },
    { incomplete: true, baseline: loaded, loadedCount: page1Rows.length },
  );
  assert.deepEqual(reconciled, { running: 1, waiting: 0, background: 1 });
  assert.equal(isAgentActive(reconciled), true);
  assert.deepEqual(agentLights('connected', { state: 'ready' }, reconciled).activity, {
    state: 'running',
    label: '前台 1 · 后台 1',
    shortLabel: '前台 1 · 后台 1',
    compactLabel: '前1·后1',
    count: 2,
    compound: true,
  });

  // Page 2 background-only session -> Workbench shows 后台 1 and active agent count = 1
  const page2BgOnly = reconcileAgentActivity(
    loaded,
    { conversationCount: 35, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0 },
    { incomplete: true, baseline: loaded, loadedCount: page1Rows.length },
  );
  assert.equal(isAgentActive(page2BgOnly), true);
  assert.deepEqual(agentLights('connected', { state: 'ready' }, page2BgOnly).activity, {
    state: 'background', label: '后台 1', shortLabel: '后台 1', count: 1,
  });

  // Legacy gateway with nextCursor (incomplete list) and NO overview counts -> never falsely claims 空闲 / 0
  const legacyIncomplete = reconcileAgentActivity(loaded, undefined, { incomplete: true, loadedCount: 30 });
  assert.deepEqual(agentLights('connected', { state: 'ready' }, legacyIncomplete).activity, {
    state: 'stale', label: '仅查已加载，待核实', shortLabel: '待核实', compactLabel: '待核实',
  });
});

test('Scenario 10 (Re-review P1 #1): Dropped conversation/changed converges via authoritative status overview without stale 后台 1 or double-counting', () => {
  const soleId = convId(201);
  const loadedBg = countAgentActivity([
    antigravityRow(makeRow(soleId, { status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso(-5_000) }), origin, now),
  ]).antigravity;
  assert.deepEqual(loadedBg, { running: 0, waiting: 0, background: 1 });

  // Transition sequence WITHOUT conversation/changed: bg 1 -> fg 1 -> waiting 1 -> bg 1 -> 0
  const sequence = [
    { overview: { conversationCount: 1, runningCount: 1, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0 }, expected: { running: 1, waiting: 0 }, label: '运行中 1' },
    { overview: { conversationCount: 1, runningCount: 0, waitingCount: 1, backgroundCount: 0, staleBackgroundCount: 0 }, expected: { running: 0, waiting: 1 }, label: '等你处理 1' },
    { overview: { conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0 }, expected: { running: 0, waiting: 0, background: 1 }, label: '后台 1' },
    { overview: { conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0 }, expected: { running: 0, waiting: 0 }, label: '空闲' },
  ];
  for (const step of sequence) {
    const reconciled = reconcileAgentActivity(loadedBg, step.overview, { incomplete: false, baseline: loadedBg, loadedCount: 1 });
    assert.deepEqual(reconciled, step.expected);
    const totalExclusive = reconciled.running + reconciled.waiting + (reconciled.background ?? 0) + (reconciled.staleBackground ?? 0);
    assert.ok(totalExclusive <= step.overview.conversationCount);
    assert.equal(agentLights('connected', { state: 'ready' }, reconciled).activity?.label, step.label);
  }
  assert.equal(overviewNeedsListRefresh(loadedBg, sequence[0]!.overview, { incomplete: false, loadedCount: 1 }), true);
  assert.equal(overviewNeedsListRefresh(loadedBg, sequence[3]!.overview, { incomplete: false, loadedCount: 1 }), true);
});

test('Scenario 11 (Re-review P1 #2): Legacy 0.6.85 backgroundRunning without backgroundUpdatedAt degrades to stale unless backed by fresh stopped hook or live transition', () => {
  // Missing BOTH backgroundUpdatedAt and runtime.lastEvent -> degrades to stale (NEVER treated as active, NEVER stamped Date.now!)
  const missingTs = normalizeAntigravityBackground({ backgroundRunning: true }, now);
  assert.deepEqual(missingTs, { backgroundRunning: false, backgroundState: 'stale', backgroundUpdatedAt: null });

  // Legacy 0.6.85 with fresh stopped runtime.lastEvent -> confirmed active with exact hook timestamp
  const freshHookAt = iso(-60_000);
  const legacyFresh = normalizeAntigravityBackground({
    backgroundRunning: true,
    runtime: { startedAt: null, lastEvent: { kind: 'stopped', at: freshHookAt } },
  }, now);
  assert.deepEqual(legacyFresh, { backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: freshHookAt });

  // Legacy 0.6.85 with aged (>15m) stopped runtime.lastEvent -> degrades cleanly to stale
  const oldHookAt = iso(-(ANTIGRAVITY_BACKGROUND_STALE_MS + 60_000));
  const legacyAged = normalizeAntigravityBackground({
    backgroundRunning: true,
    runtime: { startedAt: null, lastEvent: { kind: 'stopped', at: oldHookAt } },
  }, now);
  assert.deepEqual(legacyAged, { backgroundRunning: false, backgroundState: 'stale', backgroundUpdatedAt: oldHookAt });

  // Real live foreground->background transition observed in-session on legacy gateway stamps once, then ages past 15m
  const runningRow = makeRow(convId(205), { status: 'running', canSteer: true });
  const transitioned = mergeAntigravityConversationEvent(runningRow, {
    status: 'idle', revision: 'rev-legacy-bg', canSteer: false, backgroundRunning: true,
  }, now);
  assert.equal(transitioned.backgroundRunning, true);
  assert.equal(transitioned.backgroundState, 'active');
  assert.equal(transitioned.backgroundUpdatedAt, iso(0));
  // 16 minutes later, that exact stamped marker degrades cleanly to stale!
  const agedAfterTransition = antigravityRow(transitioned, origin, now + ANTIGRAVITY_BACKGROUND_STALE_MS + 60_000);
  assert.equal(agedAfterTransition.backgroundRunning, false);
  assert.equal(agedAfterTransition.backgroundState, 'stale');
});

test('Scenario 12 (Re-review P2 #3): Stale background or observed idle without fresh foreground turn NEVER unlocks Stop or approval controls', () => {
  const id = convId(210);
  const caps = { stop: true, approve: true };
  const fakeReq = {
    requestId: 'req-1',
    method: 'item/commandExecution/requestApproval',
    params: { threadId: id, turnId: 'rev-bg', command: 'echo test' },
  };
  const aggressiveNative = {
    provider: 'antigravity' as const,
    conversationId: id,
    revision: 'rev-bg',
    models: [],
    requests: [fakeReq],
    canStop: true,
    runState: 'running' as const,
  };

  // 12a: Stale background marker + native running/canStop=true -> MUST NOT unlock Stop or approval!
  const staleState = resolveAntigravityControlState(
    { status: 'idle', revision: 'rev-bg', canSteer: false, backgroundRunning: false, backgroundState: 'stale', backgroundUpdatedAt: iso(-20 * 60_000) },
    aggressiveNative,
    caps,
    true,
    undefined,
    now,
  );
  assert.equal(staleState.effectiveState, 'idle');
  assert.equal(staleState.running, false);
  assert.equal(staleState.waiting, false);
  assert.equal(staleState.canStopImmediate, false);
  assert.equal(staleState.nativeRequests, undefined);

  // 12b: Observed idle (with revision, no fresh foreground turn) + native running/canStop=true -> MUST NOT unlock!
  const observedIdle = resolveAntigravityControlState(
    { status: 'idle', revision: 'rev-idle', canSteer: false, backgroundRunning: false, backgroundState: null },
    aggressiveNative,
    caps,
    true,
    undefined,
    now,
  );
  assert.equal(observedIdle.effectiveState, 'idle');
  assert.equal(observedIdle.canStopImmediate, false);
  assert.equal(observedIdle.nativeRequests, undefined);

  // 12c: Genuine fresh foreground turn (status='running') DOES unlock Stop and approval controls!
  const genuineFg = resolveAntigravityControlState(
    { status: 'running', revision: 'rev-fg', canSteer: true, backgroundRunning: false, backgroundState: null },
    { ...aggressiveNative, runState: 'waiting' },
    caps,
    true,
    undefined,
    now,
  );
  assert.equal(genuineFg.effectiveState, 'waiting');
  assert.equal(genuineFg.canStopImmediate, true);
  assert.equal(genuineFg.nativeRequests?.length, 1);
});

test('Scenario 13 (Re-review2 P1): Out-of-order stale offline/error status check is rejected after newer live WS event or read, while fresh real offline applies', () => {
  // Pure helper assertions
  assert.equal(hasLiveAntigravityRow({ status: 'running', backgroundRunning: false }), true);
  assert.equal(hasLiveAntigravityRow({ status: 'waiting', backgroundRunning: false }), true);
  assert.equal(hasLiveAntigravityRow({ status: 'idle', backgroundRunning: true }), true);
  assert.equal(hasLiveAntigravityRow({ status: 'idle', backgroundRunning: false }), false);
  assert.equal(hasLiveAntigravityRow({ status: 'unknown', backgroundRunning: false }), false);

  assert.equal(hasLiveAntigravityEvent({ status: 'running', backgroundRunning: false }), true);
  assert.equal(hasLiveAntigravityEvent({ status: 'waiting', backgroundRunning: false }), true);
  assert.equal(hasLiveAntigravityEvent({ status: 'idle', backgroundRunning: false }), true);
  assert.equal(hasLiveAntigravityEvent({ status: 'unknown', backgroundRunning: true }), true);
  assert.equal(hasLiveAntigravityEvent({ status: 'unknown', backgroundRunning: false }, { runningCount: 1 }), true);
  assert.equal(hasLiveAntigravityEvent({ status: 'unknown', backgroundRunning: false }, { backgroundCount: 1 }), true);
  assert.equal(hasLiveAntigravityEvent({ status: 'unknown', backgroundRunning: false }, { runningCount: 0, waitingCount: 0, backgroundCount: 0 }), false);

  // Monotonic watermark simulation across stateSeq / statusAppliedSeq / overviewAppliedSeq
  let stateSeq = 0;
  let statusAppliedSeq = 0;
  let overviewAppliedSeq = 0;

  // Initial check (seq 1) applies
  const initCheck = ++stateSeq;
  assert.equal(shouldApplyAntigravityStatus(initCheck, statusAppliedSeq), true);
  statusAppliedSeq = initCheck;
  overviewAppliedSeq = initCheck;

  // Delayed offline check starts at seq 2
  const delayedOfflineSeq = ++stateSeq;

  // Live WS running event arrives at seq 3 before delayed offline resolves
  const liveEventSeq = ++stateSeq;
  overviewAppliedSeq = Math.max(overviewAppliedSeq, liveEventSeq);
  if (hasLiveAntigravityEvent({ status: 'running', backgroundRunning: false }, { runningCount: 1 })) {
    statusAppliedSeq = Math.max(statusAppliedSeq, liveEventSeq);
  }
  // Delayed offline check (seq 2) now resolves -> REJECTED!
  assert.equal(shouldApplyAntigravityStatus(delayedOfflineSeq, statusAppliedSeq), false);

  // Delayed error check starts at seq 4, then live read() completes at seq 5
  const delayedErrorSeq = ++stateSeq;
  const liveReadSeq = ++stateSeq;
  if ([makeRow(convId(220), { status: 'running' })].some(hasLiveAntigravityRow)) {
    statusAppliedSeq = Math.max(statusAppliedSeq, liveReadSeq);
  }
  overviewAppliedSeq = Math.max(overviewAppliedSeq, liveReadSeq);
  // Delayed error check (seq 4) rejects -> REJECTED!
  assert.equal(shouldApplyAntigravityStatus(delayedErrorSeq, statusAppliedSeq), false);

  // Manual refresh calls read() (seq 6) then check() (seq 7) -> genuine offline check has strictly higher seq!
  const refreshReadSeq = ++stateSeq;
  statusAppliedSeq = Math.max(statusAppliedSeq, refreshReadSeq);
  const freshOfflineSeq = ++stateSeq;
  assert.equal(shouldApplyAntigravityStatus(freshOfflineSeq, statusAppliedSeq), true);
  statusAppliedSeq = freshOfflineSeq;
  overviewAppliedSeq = Math.max(overviewAppliedSeq, freshOfflineSeq);
  assert.equal(statusAppliedSeq, freshOfflineSeq);
  assert.equal(overviewAppliedSeq, freshOfflineSeq);
});

test('Scenario 14 (Re-review2 P2): extractAntigravityOverview & computeAgentActivityVersion detect QA 5 -> QA 6 same-count swaps in parity with gateway', () => {
  const qa5Id = '30000000-0000-4000-8000-000000000005';
  const qa6Id = '30000000-0000-4000-8000-000000000006';

  const rowQa5Bg = antigravityRow(makeRow(qa5Id, {
    status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso(-10_000),
  }), origin, now);
  const rowQa6Idle = antigravityRow(makeRow(qa6Id, { status: 'idle', backgroundRunning: false }), origin, now);
  const rowQa5Idle = antigravityRow(makeRow(qa5Id, { status: 'idle', backgroundRunning: false }), origin, now);
  const rowQa6Bg = antigravityRow(makeRow(qa6Id, {
    status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: iso(-5_000),
  }), origin, now);

  const vQa5 = computeAgentActivityVersion([rowQa5Bg, rowQa6Idle], 'antigravity');
  const vQa6 = computeAgentActivityVersion([rowQa5Idle, rowQa6Bg], 'antigravity');
  assert.match(vQa5, /^[0-9a-f]{16}$/);
  assert.match(vQa6, /^[0-9a-f]{16}$/);
  assert.notEqual(vQa5, vQa6);

  // Reference dual 32-bit FNV-1a parity check against exact gateway formula (`${id}:${bucket}\n`)
  const gatewayFormula = (id: string, bucket: number) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x811c9dc5 ^ 0x9e3779b9;
    const token = `${id.toLowerCase()}:${bucket}\n`;
    for (let i = 0; i < token.length; i++) {
      const code = token.charCodeAt(i);
      h1 ^= code; h1 = Math.imul(h1, 0x01000193);
      h2 ^= code; h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
  };
  assert.equal(vQa5, gatewayFormula(qa5Id, 2));
  assert.equal(vQa6, gatewayFormula(qa6Id, 2));

  // extractAntigravityOverview preserves trimmed non-empty activityVersion and omits blank strings
  const ovQa5 = extractAntigravityOverview({
    conversationCount: 2, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0,
    activityVersion: ` ${vQa5} `,
  });
  const ovQa6 = extractAntigravityOverview({
    conversationCount: 2, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0,
    activityVersion: vQa6,
  });
  assert.equal(ovQa5?.activityVersion, vQa5);
  assert.equal(ovQa6?.activityVersion, vQa6);
  assert.equal(extractAntigravityOverview({ runningCount: 0, activityVersion: '   ' })?.activityVersion, undefined);

  // overviewNeedsListRefresh triggers on QA 5 -> QA 6 swap even though backgroundCount stays 1
  const loadedQa5 = countAgentActivity([rowQa5Bg, rowQa6Idle]).antigravity;
  assert.equal(overviewNeedsListRefresh(loadedQa5, ovQa6, {
    incomplete: false, loadedCount: 2, previousOverview: ovQa5, loadedActivityVersion: vQa5,
  }), true);
  // Once synced to QA 6 -> false
  const loadedQa6 = countAgentActivity([rowQa5Idle, rowQa6Bg]).antigravity;
  assert.equal(overviewNeedsListRefresh(loadedQa6, ovQa6, {
    incomplete: false, loadedCount: 2, previousOverview: ovQa6, loadedActivityVersion: vQa6,
  }), false);
});

test('Scenario 15 (Re-review2 P2, separate from missing-timestamp stale test): Legacy 0.6.85 with fresh stopped hook triggers reconcile refresh while active and stops once idle', () => {
  // Legacy 0.6.85 has NO overview counts, NO backgroundUpdatedAt, ONLY backgroundRunning=true + fresh runtime.lastEvent(stopped)
  const legacyActiveRow = antigravityRow(makeRow(convId(230), {
    status: 'idle',
    backgroundRunning: true,
    backgroundState: undefined,
    backgroundUpdatedAt: undefined,
    runtime: { startedAt: null, lastEvent: { kind: 'stopped', at: iso(-45_000) } },
  }), origin, now);
  assert.equal(legacyActiveRow.backgroundRunning, true);
  assert.equal(legacyActiveRow.backgroundState, 'active');

  const activeCounts = countAgentActivity([legacyActiveRow]).antigravity;
  assert.deepEqual(activeCounts, { running: 0, waiting: 0, background: 1 });
  assert.equal(legacyGatewayNeedsActivityRefresh(activeCounts, undefined), true);

  // Also true for legacy foreground running or waiting
  assert.equal(legacyGatewayNeedsActivityRefresh({ running: 1, waiting: 0 }, undefined), true);
  assert.equal(legacyGatewayNeedsActivityRefresh({ running: 0, waiting: 1 }, undefined), true);

  // Once server clears marker without WS event and list reconciles -> idle -> 0 extra list refreshes!
  const legacyClearedRow = antigravityRow(makeRow(convId(230), {
    status: 'idle',
    backgroundRunning: false,
    backgroundState: undefined,
    backgroundUpdatedAt: undefined,
    runtime: { startedAt: null, lastEvent: { kind: 'stopped', at: iso(-5_000) } },
  }), origin, now);
  const idleCounts = countAgentActivity([legacyClearedRow]).antigravity;
  assert.deepEqual(idleCounts, { running: 0, waiting: 0 });
  assert.equal(legacyGatewayNeedsActivityRefresh(idleCounts, undefined), false);
});
