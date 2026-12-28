import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUTLER_LIFECYCLE_LABELS,
  BUTLER_REQUEST_ID_RE,
  applyButlerWatchFrameToRadar,
  buildButlerAskPayload,
  buildButlerMemoryAliasPayload,
  buildButlerMemoryClearPayload,
  buildButlerMemoryFactPayload,
  buildButlerWatchAckPayload,
  createButlerRequestId,
  formatButlerError,
  formatButlerProgressStep,
  isValidButlerRequestId,
  matchesActiveButlerProgress,
  negotiateButlerCapabilities,
  normalizeButlerAmbiguousCandidates,
  normalizeButlerBindingSuggestion,
  normalizeButlerMemoryConfirm,
  normalizeButlerMemoryResponse,
  normalizeButlerRadarResponse,
  normalizeButlerUnsyncedScope,
  normalizeButlerUnverifiedNotice,
  normalizeButlerWatchSuggestion,
  parseButlerProgressFrame,
  parseButlerWatchFrame,
  type ButlerMemoryAliasAction,
  type ButlerMemoryClearScope,
  type ButlerMemoryFactCategory,
} from '../src/ui/butler/protocol';
import { ButlerDeliveryTracker } from '../src/ui/butler/delivery-tracker';

test('V3 capability negotiation: strict protocolVersion >= 3 gate and graceful V2/V1 fallback', () => {
  const v3 = negotiateButlerCapabilities({
    available: true,
    protocolVersion: 3,
    capabilities: {
      viewId: true,
      splitContext: true,
      verifyTarget: true,
      errorCodes: true,
      blockers: true,
      brief: true,
      localStatus: true,
      memory: true,
      bindings: true,
      progress: true,
    },
  });
  assert.equal(v3.protocolVersion, 3);
  assert.equal(v3.isV2, true);
  assert.equal(v3.isV3, true);
  assert.equal(v3.canModel, true);
  assert.equal(v3.canLocalStatus, true);
  assert.equal(v3.canMemory, true);
  assert.equal(v3.canBindings, true);
  assert.equal(v3.canProgress, true);
  assert.equal(v3.capabilities.memory, true);
  assert.equal(v3.capabilities.bindings, true);
  assert.equal(v3.capabilities.progress, true);

  // V3 with missing DSH model still permits localStatus & memory management.
  const v3Local = negotiateButlerCapabilities({
    available: false,
    reason: 'missing',
    protocolVersion: 3,
    capabilities: {
      viewId: true,
      splitContext: true,
      verifyTarget: true,
      errorCodes: true,
      blockers: true,
      brief: true,
      localStatus: true,
      memory: true,
      bindings: true,
      progress: true,
    },
  });
  assert.equal(v3Local.isV3, true);
  assert.equal(v3Local.canModel, false);
  assert.equal(v3Local.canLocalStatus, true);
  assert.equal(v3Local.canMemory, true);
  assert.equal(v3Local.capabilities.brief, false);

  // Disabled desktop butler turns off V3 surfaces completely.
  const v3Disabled = negotiateButlerCapabilities({
    available: false,
    reason: 'disabled',
    protocolVersion: 3,
    capabilities: { memory: true, bindings: true, progress: true, localStatus: true },
  });
  assert.equal(v3Disabled.isV2, false);
  assert.equal(v3Disabled.isV3, false);
  assert.equal(v3Disabled.canMemory, false);
  assert.equal(v3Disabled.canBindings, false);
  assert.equal(v3Disabled.canProgress, false);

  // V2 gateway MUST NOT unlock V3 flags even if unexpected keys appear.
  const v2 = negotiateButlerCapabilities({
    available: true,
    protocolVersion: 2,
    capabilities: {
      viewId: true,
      splitContext: true,
      verifyTarget: true,
      errorCodes: true,
      blockers: true,
      brief: true,
      localStatus: true,
      memory: true,
      bindings: true,
      progress: true,
    },
  });
  assert.equal(v2.isV2, true);
  assert.equal(v2.isV3, false);
  assert.equal(v2.canMemory, false);
  assert.equal(v2.canBindings, false);
  assert.equal(v2.canProgress, false);
  assert.equal(v2.capabilities.memory, false);
  assert.equal(v2.capabilities.bindings, false);
  assert.equal(v2.capabilities.progress, false);

  // V1 legacy gateway degrades cleanly with all V3 flags off.
  const v1 = negotiateButlerCapabilities({ available: true });
  assert.equal(v1.isV2, false);
  assert.equal(v1.isV3, false);
  assert.equal(v1.canMemory, false);
  assert.equal(v1.canProgress, false);
});

test('requestId generation and buildButlerAskPayload V3 progress gating', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const id = createButlerRequestId();
    assert.match(id, BUTLER_REQUEST_ID_RE);
    assert.equal(isValidButlerRequestId(id), true);
    seen.add(id);
  }
  assert.equal(seen.size, 50);
  assert.equal(isValidButlerRequestId('short'), false);
  assert.equal(isValidButlerRequestId('bad space id!'), false);
  assert.equal(isValidButlerRequestId('a'.repeat(37)), false);

  const v3 = negotiateButlerCapabilities({
    available: true,
    protocolVersion: 3,
    capabilities: { splitContext: true, viewId: true, progress: true, memory: true },
  });
  const v2 = negotiateButlerCapabilities({
    available: true,
    protocolVersion: 2,
    capabilities: { splitContext: true, viewId: true },
  });

  const v3Ask = buildButlerAskPayload({
    gateway: 'https://gw.local',
    text: '查一下最新进展',
    style: '简洁直接',
    previous: [],
    requestId: 'req_abcdef1234',
    negotiated: v3,
  });
  assert.equal(v3Ask.requestId, 'req_abcdef1234');

  const v3BadReqId = buildButlerAskPayload({
    gateway: 'https://gw.local',
    text: '查一下最新进展',
    style: '简洁直接',
    previous: [],
    requestId: 'x',
    negotiated: v3,
  });
  assert.equal('requestId' in v3BadReqId, false);

  // V2 gateway must NOT receive V3 requestId.
  const v2Ask = buildButlerAskPayload({
    gateway: 'https://gw.local',
    text: '查一下最新进展',
    style: '简洁直接',
    previous: [],
    requestId: 'req_abcdef1234',
    negotiated: v2,
  });
  assert.equal('requestId' in v2Ask, false);
});

test('butler.progress frame parsing, strict requestId filtering, and stage formatting', () => {
  const raw = JSON.stringify({
    type: 'butler.progress',
    requestId: 'req_live_001',
    stage: 'recall',
    label: '已检索 14 条线程',
    count: 14,
    matchedTitle: 'Synthetic_Project_A',
    elapsedMs: 125,
  });
  const parsed = parseButlerProgressFrame(raw);
  assert.ok(parsed);
  assert.equal(parsed.requestId, 'req_live_001');
  assert.equal(parsed.stage, 'recall');
  assert.equal(parsed.label, '已检索 14 条线程');
  assert.equal(parsed.count, 14);
  assert.equal(parsed.matchedTitle, 'Synthetic_Project_A');
  assert.equal(parsed.elapsedMs, 125);

  // Strict active requestId matching prevents cross-request leakage.
  assert.equal(matchesActiveButlerProgress(parsed, 'req_live_001'), true);
  assert.equal(matchesActiveButlerProgress(parsed, 'req_other_002'), false);
  assert.equal(matchesActiveButlerProgress(parsed, undefined), false);

  // Non-progress frames and invalid requestIds are rejected.
  assert.equal(parseButlerProgressFrame('{"type":"event","method":"turn/started"}'), null);
  assert.equal(parseButlerProgressFrame('{"type":"butler.progress","requestId":"bad","stage":"recall"}'), null);
  assert.equal(parseButlerProgressFrame('{not-json'), null);

  // Fallback step formatting when label is omitted.
  assert.equal(formatButlerProgressStep(parsed), '已检索 14 条线程');
  assert.equal(
    formatButlerProgressStep({
      type: 'butler.progress',
      requestId: 'req_live_001',
      stage: 'recall',
      label: '',
      count: 9,
    }),
    '已检索 9 条线程',
  );
  assert.equal(
    formatButlerProgressStep({
      type: 'butler.progress',
      requestId: 'req_live_001',
      stage: 'match',
      label: '',
      matchedTitle: 'Module_Alpha',
    }),
    '命中 Module_Alpha',
  );
  assert.equal(
    formatButlerProgressStep({
      type: 'butler.progress',
      requestId: 'req_live_001',
      stage: 'summarize',
      label: '',
    }),
    '正在整理…',
  );
});

test('memory_alias, memory_fact, and memory_clear payload contracts align strictly with ButlerRequest.kt', () => {
  // memory_alias: set_primary / add / remove
  const setPrimary = buildButlerMemoryAliasPayload({
    action: 'set_primary',
    alias: '  核心仿真  ',
    project: '  SimProj  ',
    target: { agent: 'codex', id: 'thread-77', workspace: 'E:/Work/Sim' },
  });
  assert.deepEqual(setPrimary, {
    action: 'set_primary',
    alias: '核心仿真',
    project: 'SimProj',
    target: { agent: 'codex', id: 'thread-77', workspace: 'E:/Work/Sim' },
  });

  const removeById = buildButlerMemoryAliasPayload({
    action: 'remove',
    id: 'bind-42',
  });
  assert.deepEqual(removeById, { action: 'remove', id: 'bind-42' });

  // Disallowed alias actions (e.g. legacy draft names) are rejected.
  assert.throws(
    () => buildButlerMemoryAliasPayload({
      action: 'bind' as ButlerMemoryAliasAction,
      alias: 'x',
      target: { agent: 'codex', id: 't1' },
    }),
    /invalid_input/,
  );
  assert.throws(
    () => buildButlerMemoryAliasPayload({ action: 'set_primary', alias: 'x' }),
    /invalid_input/,
  );

  // memory_fact: preference / focus / fact ONLY; category 'alias' MUST be rejected.
  const addFact = buildButlerMemoryFactPayload({
    action: 'add',
    category: 'preference',
    key: '  汇报风格  ',
    value: '  先给结论再列风险  ',
  });
  assert.deepEqual(addFact, {
    action: 'add',
    category: 'preference',
    key: '汇报风格',
    value: '先给结论再列风险',
  });

  const updateFact = buildButlerMemoryFactPayload({
    action: 'update',
    id: 'fact-1',
    category: 'focus',
    key: '当前重点',
    value: '完成回归测试',
  });
  assert.equal(updateFact.id, 'fact-1');

  assert.throws(
    () => buildButlerMemoryFactPayload({
      action: 'add',
      category: 'alias' as ButlerMemoryFactCategory,
      key: 'a',
      value: 'b',
    }),
    /invalid_input/,
  );
  assert.throws(
    () => buildButlerMemoryFactPayload({
      action: 'update',
      category: 'fact',
      key: 'k',
      value: 'v',
    }),
    /invalid_input/,
  );

  // memory_clear: all / dossiers / facts / aliases
  for (const scope of ['all', 'dossiers', 'facts', 'aliases'] as const) {
    assert.deepEqual(buildButlerMemoryClearPayload(scope), { scope });
  }
  assert.throws(
    () => buildButlerMemoryClearPayload('bindings' as ButlerMemoryClearScope),
    /invalid_input/,
  );
});

test('normalizeButlerMemoryResponse parses both camelCase and snake_case gateway snapshots', () => {
  const snapshot = normalizeButlerMemoryResponse({
    bindings: [
      {
        binding_id: 'b1',
        alias_display: '主线任务A',
        project_display: 'ProjA',
        role: 'primary',
        agent: 'claude',
        thread_id: 'claude-9001',
        scope: '["wsl","Ubuntu","u","s"]',
        workspace: '/home/u/projA',
        title: '主线实施记录',
        stale_reason: 'scope_mismatch',
      },
      {
        id: 'b2',
        alias: '前端重构',
        project: 'ProjB',
        role: 'secondary',
        target: { agent: 'antigravity', id: 'ag-42', title: 'UI 改版讨论' },
      },
    ],
    facts: [
      {
        id: 'f1',
        kind: 'preference',
        key_norm: 'output_format',
        payload_json: JSON.stringify({ key: '输出格式', value: '优先给要点列表' }),
        updated_at_ms: 1700000000000,
      },
      {
        id: 'f2',
        category: 'focus',
        key: '本周目标',
        value: '收口 Phase 1 测试',
      },
      // Invalid 'alias' fact category must be filtered out defensively.
      {
        id: 'f-bad',
        category: 'alias',
        key: 'should-drop',
        value: 'nope',
      },
    ],
    indexStats: {
      indexed_threads: 18,
      total_threads: 24,
      chunks: 410,
      dossiers: 18,
      unsyncedScope: '仍有 6 条较早会话在后台补全',
    },
  });

  assert.equal(snapshot.bindings.length, 2);
  assert.equal(snapshot.bindings[0].id, 'b1');
  assert.equal(snapshot.bindings[0].alias, '主线任务A');
  assert.equal(snapshot.bindings[0].agent, 'claude');
  assert.equal(snapshot.bindings[0].threadId, 'claude-9001');
  assert.equal(snapshot.bindings[0].staleReason, 'scope_mismatch');
  assert.equal(snapshot.bindings[1].agent, 'antigravity');
  assert.equal(snapshot.bindings[1].threadId, 'ag-42');
  assert.equal(snapshot.bindings[1].title, 'UI 改版讨论');

  assert.equal(snapshot.facts.length, 2);
  assert.equal(snapshot.facts[0].category, 'preference');
  assert.equal(snapshot.facts[0].key, '输出格式');
  assert.equal(snapshot.facts[0].value, '优先给要点列表');
  assert.equal(snapshot.facts[1].category, 'focus');

  assert.equal(snapshot.indexStats.indexedThreads, 18);
  assert.equal(snapshot.indexStats.totalThreads, 24);
  assert.equal(snapshot.indexStats.chunks, 410);
  assert.equal(snapshot.indexStats.dossiers, 18);
  assert.equal(snapshot.indexStats.unsyncedScope, '仍有 6 条较早会话在后台补全');
});

test('bindingSuggestion, unverifiedPrimaryNotice, unsyncedScope, and memoryConfirm normalizers', () => {
  const src1 = {
    agent: 'codex' as const,
    id: 't-main-1',
    title: 'Synthetic Main Thread',
    project: 'ProjX',
    updatedAt: 1700000000000,
    state: 'idle' as const,
  };
  const src2 = {
    agent: 'antigravity' as const,
    id: 't-sec-2',
    title: 'Synthetic Secondary',
    project: 'ProjX',
    updatedAt: 1699990000000,
    state: 'idle' as const,
  };

  // Dedupes and caps candidates to 3.
  const sug = normalizeButlerBindingSuggestion({
    alias: '目标方案',
    project: 'ProjX',
    candidates: [src1, src1, src2],
  });
  assert.ok(sug);
  assert.equal(sug.alias, '目标方案');
  assert.equal(sug.project, 'ProjX');
  assert.equal(sug.candidates.length, 2);
  assert.equal(sug.candidates[0].id, 't-main-1');

  // Falls back to reply sources when bindingSuggestion omits candidates.
  const fallbackSug = normalizeButlerBindingSuggestion({ alias: '目标方案' }, [src1]);
  assert.ok(fallbackSug);
  assert.equal(fallbackSug.candidates.length, 1);
  assert.equal(fallbackSug.candidates[0].id, 't-main-1');

  // Honest notices & unsynced scope support string, boolean, and object forms.
  assert.equal(
    normalizeButlerUnverifiedNotice('当前仅命中旧调研记录，主线程尚未确认。'),
    '当前仅命中旧调研记录，主线程尚未确认。',
  );
  assert.ok(normalizeButlerUnverifiedNotice(true)?.includes('主线程尚未确认'));
  assert.equal(normalizeButlerUnsyncedScope({ count: 5 }), '仍有 5 条会话未完成深度索引');
  assert.equal(normalizeButlerUnsyncedScope('Claude 较早 3 条会话尚未索引'), 'Claude 较早 3 条会话尚未索引');

  // Root-anchored memoryConfirm: fact vs alias.
  const factConfirm = normalizeButlerMemoryConfirm({
    kind: 'preference',
    key: '回答长度',
    value: '尽量控制在三句话内',
  });
  assert.deepEqual(factConfirm, {
    kind: 'fact',
    category: 'preference',
    key: '回答长度',
    value: '尽量控制在三句话内',
    summary: '回答长度：尽量控制在三句话内',
  });

  const aliasConfirm = normalizeButlerMemoryConfirm({
    kind: 'alias',
    alias: '主实验',
    project: 'LabProj',
    target: { agent: 'codex', id: 't-lab-9', title: 'Lab Main Run' },
  });
  assert.deepEqual(aliasConfirm, {
    kind: 'alias',
    action: 'set_primary',
    alias: '主实验',
    project: 'LabProj',
    target: { agent: 'codex', id: 't-lab-9' },
    targetTitle: 'Lab Main Run',
    summary: '将「主实验」绑定为主线程：Lab Main Run',
  });

  // Incomplete memoryConfirm is ignored safely.
  assert.equal(normalizeButlerMemoryConfirm({ kind: 'fact', key: 'only-key' }), undefined);
  assert.equal(normalizeButlerMemoryConfirm({ kind: 'alias', alias: 'no-target' }), undefined);
});

test('bounded V3 error codes map to distinct safe hints without leaking raw messages', () => {
  const v3Codes = [
    'memory_rejected_sensitive',
    'watch_limit_reached',
    'ambiguous_alias',
    'scope_mismatch',
    'workspace_mismatch',
    'provider_unavailable',
    'directory_unverifiable',
    'not_found',
    'op_conflict',
  ] as const;
  const outputs = new Set<string>();
  for (const code of v3Codes) {
    const formatted = formatButlerError(Object.assign(new Error('raw secret path C:\\Users\\test'), { code }));
    assert.ok(formatted.length > 0);
    assert.equal(formatted.includes('C:\\Users'), false);
    outputs.add(formatted);
  }
  assert.equal(outputs.size, v3Codes.length);
  assert.ok(formatButlerError({ code: 'memory_rejected_sensitive' }).includes('隐私'));
});

test('B3: buildButlerWatchAckPayload preserves optional alertKey up to 240 chars and strips control chars', () => {
  const ackWithKey = buildButlerWatchAckPayload({
    watchId: 'task-1',
    target: { agent: 'codex', id: 'thread-1' },
    alertKey: 'pull:codex:thread-1:waiting',
  });
  assert.deepEqual(ackWithKey, {
    watchId: 'task-1',
    target: { agent: 'codex', id: 'thread-1' },
    alertKey: 'pull:codex:thread-1:waiting',
  });

  const ackMax = buildButlerWatchAckPayload({
    watchId: 'task-1',
    alertKey: 'a'.repeat(250),
  });
  assert.equal(ackMax.alertKey?.length, 240);

  const ackStripped = buildButlerWatchAckPayload({
    watchId: 'task-1',
    alertKey: 'key\nwith\u0000ctrl',
  });
  assert.equal(ackStripped.alertKey, 'keywithctrl');

  const ackWithoutKey = buildButlerWatchAckPayload({ watchId: 'task-1' });
  assert.equal('alertKey' in ackWithoutKey, false);
});

test('B5: normalizeButlerWatchSuggestion preserves candidates and never falls back to fallbackSources[0] when ambiguous', () => {
  const c1 = {
    agent: 'codex' as const,
    id: 't-run-1',
    title: 'Synthetic Run A',
    project: 'ProjA',
    updatedAt: 1700000001000,
    state: 'running' as const,
  };
  const c2 = {
    agent: 'claude' as const,
    id: 't-run-2',
    title: 'Synthetic Run B',
    project: 'ProjB',
    updatedAt: 1700000002000,
    state: 'waiting' as const,
  };

  // Explicit target: null with 2 candidates must keep target === null and NOT fall back to c1!
  const ambiguous = normalizeButlerWatchSuggestion(
    {
      target: null,
      candidates: [c1, c2],
      triggers: ['completed', 'waiting'],
      note: '做完告诉我',
    },
    [c1, c2],
  );
  assert.ok(ambiguous);
  assert.equal(ambiguous.target, null);
  assert.equal(ambiguous.candidates.length, 2);
  assert.equal(ambiguous.candidates[0].id, 't-run-1');
  assert.equal(ambiguous.candidates[1].id, 't-run-2');
  assert.equal(ambiguous.taskId, undefined);

  // Explicit target: null with empty candidates returns undefined (must NOT fall back to fallbackSources[0]).
  assert.equal(
    normalizeButlerWatchSuggestion({ target: null, candidates: [] }, [c1]),
    undefined,
  );

  // Multiple candidates without target key must also keep target === null.
  const multiNoTarget = normalizeButlerWatchSuggestion({ candidates: [c1, c2] }, [c1]);
  assert.ok(multiNoTarget);
  assert.equal(multiNoTarget.target, null);
  assert.equal(multiNoTarget.candidates.length, 2);

  // Unambiguous single target preserves target + candidates + taskId.
  const single = normalizeButlerWatchSuggestion({
    target: c1,
    candidates: [c1],
    taskId: 'task-single-1',
    triggers: ['completed'],
  });
  assert.ok(single);
  assert.equal(single.target?.id, 't-run-1');
  assert.equal(single.candidates.length, 1);
  assert.equal(single.taskId, 'task-single-1');
});

test('AR-V3-6FIX Fix #2: directory_unverifiable maps to bounded temporary hint across code/reason/error forms', () => {
  const expected = '当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。';
  assert.equal(formatButlerError({ code: 'directory_unverifiable' }), expected);
  assert.equal(formatButlerError({ ok: false, reason: 'directory_unverifiable' }), expected);
  assert.equal(formatButlerError('directory_unverifiable'), expected);
  assert.equal(
    formatButlerError(Object.assign(new Error('raw stale snapshot C:\\secret'), { code: 'directory_unverifiable' })),
    expected,
  );
  assert.equal(expected.includes('已失效'), false);
});

test('AR-V3-6FIX Fix #3: normalizeButlerAmbiguousCandidates keeps online + offline + unverifiable competing targets', () => {
  const normalized = normalizeButlerAmbiguousCandidates([
    {
      bindingId: 'bind-a',
      alias: '核心方案',
      project: 'ProjectA',
      agent: 'codex',
      threadId: 'codex-thread-a',
      status: 'online',
    },
    {
      binding_id: 'bind-b',
      alias_display: '核心方案',
      project_display: 'ProjectB',
      agent: 'claude',
      thread_id: 'claude-thread-b',
      status: 'offline',
      reason: 'provider_unavailable',
    },
    // Duplicate of bind-b should be deduplicated
    {
      bindingId: 'bind-b',
      alias: '核心方案',
      project: 'ProjectB',
      agent: 'claude',
      threadId: 'claude-thread-b',
      status: 'offline',
    },
    // Reason-inferred unverifiable candidate
    {
      alias: '核心方案',
      project: 'ProjectC',
      agent: 'antigravity',
      threadId: 'ag-thread-c',
      reason: 'directory_unverifiable',
    },
    // Invalid agent or unknown status must be ignored defensively
    {
      alias: '核心方案',
      project: 'BadAgent',
      agent: 'unknown-agent',
      threadId: 'bad-1',
      status: 'offline',
    },
    {
      alias: '核心方案',
      project: 'BadStatus',
      agent: 'codex',
      threadId: 'bad-2',
      status: 'mystery',
    },
  ]);

  assert.equal(normalized.length, 3);
  assert.deepEqual(normalized[0], {
    bindingId: 'bind-a',
    alias: '核心方案',
    project: 'ProjectA',
    agent: 'codex',
    threadId: 'codex-thread-a',
    status: 'online',
  });
  assert.deepEqual(normalized[1], {
    bindingId: 'bind-b',
    alias: '核心方案',
    project: 'ProjectB',
    agent: 'claude',
    threadId: 'claude-thread-b',
    status: 'offline',
    reason: 'provider_unavailable',
  });
  assert.deepEqual(normalized[2], {
    alias: '核心方案',
    project: 'ProjectC',
    agent: 'antigravity',
    threadId: 'ag-thread-c',
    status: 'unverifiable',
    reason: 'directory_unverifiable',
  });
});

test('AR-V3-6FIX Fixes #4 & #6: strict accepted != completed and silent cleared-question state sync', () => {
  assert.equal(BUTLER_LIFECYCLE_LABELS.accepted, '已接收 · 等待开始');
  assert.equal(BUTLER_LIFECYCLE_LABELS.running, '执行中');
  assert.equal(BUTLER_LIFECYCLE_LABELS.completed, '已完成');
  assert.notEqual(BUTLER_LIFECYCLE_LABELS.accepted, BUTLER_LIFECYCLE_LABELS.running);
  assert.notEqual(BUTLER_LIFECYCLE_LABELS.accepted, BUTLER_LIFECYCLE_LABELS.completed);

  // Delivery tracker keeps accepted distinct from completed and clears needs_me cleanly on silent state frame.
  const tracker = new ButlerDeliveryTracker('https://gw.local');
  const { opId, observer } = tracker.begin({
    gateway: 'https://gw.local',
    agent: 'codex',
    threadId: 't-accept-1',
    title: 'Accepted Task',
    mode: 'idle',
    text: 'run check',
    imageCount: 0,
  });
  observer.onUpdate({
    opId,
    phase: 'accepted',
    gateway: 'https://gw.local',
    agent: 'codex',
    threadId: 't-accept-1',
    updatedAt: 1000,
  });
  tracker.attachWatch(opId, { taskId: 'task-accept-1', watchId: 'task-accept-1', lifecycleState: 'accepted', watchEnabled: true });
  assert.equal(tracker.get(opId)?.lifecycleState, 'accepted');

  // Move to needs_me then receive silent cleared-question state frame (idle / question_cleared) -> must NOT become completed!
  const needsFrame = parseButlerWatchFrame({
    type: 'butler.watch.event',
    watchId: 'task-accept-1',
    taskId: 'task-accept-1',
    agent: 'codex',
    threadId: 't-accept-1',
    reportKind: 'needs',
    lifecycleState: 'needs_me',
    needsMeCategory: 'missing_info',
    notify: true,
    at: 2000,
  });
  assert.ok(needsFrame);
  tracker.applyWatchFrame(needsFrame);
  assert.equal(tracker.get(opId)?.lifecycleState, 'needs_me');

  const clearedFrame = parseButlerWatchFrame({
    type: 'butler.watch.event',
    watchId: 'task-accept-1',
    taskId: 'task-accept-1',
    agent: 'codex',
    threadId: 't-accept-1',
    reportKind: 'state',
    trigger: 'question_cleared',
    lifecycleState: 'idle',
    notify: false,
    at: 3000,
  });
  assert.ok(clearedFrame && clearedFrame.type === 'butler.watch.event');
  assert.equal(clearedFrame.notify, false);
  assert.equal(clearedFrame.cleared, true);
  assert.equal(clearedFrame.lifecycleState, undefined);
  tracker.applyWatchFrame(clearedFrame);
  assert.equal(tracker.get(opId)?.lifecycleState, 'accepted');

  // Radar state sync: accepted stays in in_progress, and silent cleared-question state frame removes from needs_me.
  const initialRadar = normalizeButlerRadarResponse({
    generatedAt: 1000,
    lastVerifiedAt: 1000,
    groups: {
      needs_me: [
        {
          id: 't-q-clear',
          threadId: 't-q-clear',
          agent: 'codex',
          title: '待回答问题任务',
          group: 'needs_me',
          lifecycleState: 'needs_me',
          needsMeCategory: 'missing_info',
          isLivePending: true,
          snippet: '请确认参数',
          taskId: 'task-q-clear',
          watchId: 'task-q-clear',
          watchEnabled: true,
        },
        {
          id: 't-q-transition',
          threadId: 't-q-transition',
          agent: 'claude',
          title: '问题已答回到已接收',
          group: 'needs_me',
          lifecycleState: 'needs_me',
          needsMeCategory: 'missing_info',
          isLivePending: true,
          snippet: '旧问题文本',
          taskId: 'task-q-trans',
          watchId: 'task-q-trans',
          watchEnabled: true,
        },
      ],
      in_progress: [
        {
          id: 't-accept-1',
          threadId: 't-accept-1',
          agent: 'codex',
          title: 'Accepted Task',
          group: 'in_progress',
          lifecycleState: 'accepted',
          watchEnabled: true,
        },
      ],
      completed: [],
    },
  });
  assert.equal(initialRadar.groups.in_progress[0].lifecycleState, 'accepted');
  assert.equal(initialRadar.groups.completed.length, 0);
  assert.equal(initialRadar.digest.needsMeCount, 2);

  // 1) Silent question_cleared (idle) drops item cleanly from needs_me without moving to completed or failed.
  const clearEvent = parseButlerWatchFrame({
    type: 'butler.watch.event',
    watchId: 'task-q-clear',
    taskId: 'task-q-clear',
    agent: 'codex',
    threadId: 't-q-clear',
    reportKind: 'state',
    trigger: 'question_cleared',
    lifecycleState: 'idle',
    notify: false,
    at: 4000,
  });
  assert.ok(clearEvent);
  const afterClear = applyButlerWatchFrameToRadar(initialRadar, clearEvent);
  assert.ok(afterClear);
  assert.equal(afterClear.digest.needsMeCount, 1);
  assert.equal(afterClear.groups.needs_me.some(i => i.threadId === 't-q-clear'), false);
  assert.equal(afterClear.groups.completed.some(i => i.threadId === 't-q-clear'), false);

  // 2) Silent state transition needs_me -> accepted moves item out of needs_me into in_progress & strips stale question snippet/category.
  const transEvent = parseButlerWatchFrame({
    type: 'butler.watch.event',
    watchId: 'task-q-trans',
    taskId: 'task-q-trans',
    agent: 'claude',
    threadId: 't-q-transition',
    reportKind: 'state',
    lifecycleState: 'accepted',
    notify: false,
    at: 5000,
  });
  assert.ok(transEvent);
  const afterTrans = applyButlerWatchFrameToRadar(afterClear, transEvent);
  assert.ok(afterTrans);
  assert.equal(afterTrans.digest.needsMeCount, 0);
  assert.equal(afterTrans.groups.needs_me.length, 0);
  const moved = afterTrans.groups.in_progress.find(i => i.threadId === 't-q-transition');
  assert.ok(moved);
  assert.equal(moved.lifecycleState, 'accepted');
  assert.equal(moved.isLivePending, false);
  assert.equal(moved.needsMeCategory, undefined);
  assert.equal(moved.snippet, undefined);
  assert.equal(afterTrans.groups.completed.length, 0);
});
