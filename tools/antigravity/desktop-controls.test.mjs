import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createDesktopControls, validDesktopControlRequest } from './desktop-controls.mjs';

const conversationId = randomUUID();
const trajectoryId = randomUUID();
const executionId = randomUUID();
const permit = async () => true;
const env = { ANTIGRAVITY_LS_ADDRESS: 'localhost:9876', ANTIGRAVITY_CSRF_TOKEN: 'local-authority-fixture' };

function request(mode, fields) {
  const opId = randomUUID();
  return { mode, opId, revision: opId, conversationId, text: '', ...fields };
}

test('projects bounded context estimates from the selected model, with read-only fallback', async () => {
  const row = (model, used, max) => ({ chatModel: { modelName: model,
    chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: used, maxContextTokens: max } } } });
  let selected = 'gemini-4-neon-high';
  let reads = 0;
  const host = createDesktopControls({ env, async fetch(url, init) {
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') return Response.json({ conversation: { id: conversationId } });
    if (method === 'GetCascadeTrajectory') return Response.json({ numTotalGeneratorMetadata: 135,
      trajectory: { cascadeId: conversationId, trajectoryId,
        executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: selected } } }] } });
    assert.equal(method, 'GetCascadeTrajectoryGeneratorMetadata');
    assert.deepEqual(JSON.parse(init.body), { cascadeId: conversationId, generatorMetadataOffset: 119, includeMessages: false });
    reads++;
    return Response.json({ generatorMetadata: [
      row('gemini-4-neon-high', '23000', 160000),
      row('another-model', 70000, 200000),
      { ...row('gemini-4-neon-high', 50000, 160000), error: 'synthetic failure' },
      row('another-model', -1, 200000),
    ] });
  } });
  const read = () => host.handle(request('native_context'), permit);
  assert.deepEqual((await read()).result.contextUsage, { used: 23000, max: 160000, estimated: true });
  assert.deepEqual((await read()).result.contextUsage, { used: 23000, max: 160000, estimated: true });
  assert.equal(reads, 1);
  selected = 'absent';
  assert.deepEqual((await read()).result.contextUsage, { used: 70000, max: 200000, estimated: true });
});

test('allows a matched background boundary while retaining active execution and stale-state guards', async () => {
  const model = 'gemini-4-neon-high';
  const boundaryId = randomUUID();
  let lsRunState = 'RUN_STATE_RUNNING';
  let flipToRunningOnModels = false;
  const sends = [];
  const host = createDesktopControls({ env, readBackgroundRun: async () => ({ id: boundaryId }),
    async fetch(url, init) {
      const method = url.split('/').at(-1);
      if (method === 'GetConversation') return Response.json({ conversation: { id: conversationId,
        state: { runState: lsRunState, updateTime: '2026-12-03T12:00:00Z' } } });
      if (method === 'GetCascadeTrajectory') return Response.json({ trajectory: {
        cascadeId: conversationId, trajectoryId, executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: model } } }],
      } });
      if (method === 'GetAvailableModels') {
        if (flipToRunningOnModels) lsRunState = 'RUN_STATE_RUNNING';
        return Response.json({ response: { models: {
          [model]: { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_GEMINI_FIXTURE', recommended: true },
        } } });
      }
      assert.equal(method, 'SendUserCascadeMessage');
      sends.push(JSON.parse(init.body));
      return Response.json({});
    } });
  const fetchState = () => host.handle(request('native_pending'), permit);
  const runningState = (await fetchState()).result;
  assert.equal(runningState.runState, 'running');
  assert.equal(runningState.backgroundRevision, boundaryId);
  assert.equal((await host.handle(request('native_cancel', runningState), permit)).status, 'state_changed');

  const send = state => host.handle(request('native_model_send', { stateToken: state.stateToken, text: 'Fixture', model }), permit);
  assert.equal((await send(runningState)).status, 'accepted');
  assert.equal((await host.sendCurrentModel(request('idle', { revision: boundaryId, text: 'background' }), permit)).status, 'accepted');
  assert.deepEqual(sends.map(body => body.deliveryStrategy), [1, 1]);
  sends.length = 0;
  for (const mode of ['idle', 'queue', 'native']) {
    const rejected = await host.sendCurrentModel(request(mode, { text: 'phone text' }), permit);
    assert.deepEqual(rejected, { status: 'state_changed', code: 'native_state_changed' });
    assert.equal(rejected.dispatchedAt, undefined);
  }
  assert.equal(sends.length, 0);

  // Once LS enters RUN_STATE_IDLE (even with Stop fullyIdle: false boundary still last in events.jsonl), sends succeed.
  lsRunState = 'RUN_STATE_IDLE';
  assert.equal((await send(runningState)).status, 'state_changed');
  const idleState = (await fetchState()).result;
  assert.equal(idleState.runState, 'idle');
  assert.equal((await send(idleState)).status, 'accepted');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].cascadeId, conversationId);
  for (const mode of ['idle', 'queue', 'native']) {
    const message = request(mode, { text: 'phone text' });
    assert.equal((await host.sendCurrentModel(message, permit)).status, 'accepted');
    assert.deepEqual(sends.at(-1).items, [{ text: message.text }]);
    assert.equal(sends.at(-1).clientMessageId, message.opId);
    assert.equal(sends.at(-1).cascadeConfig.plannerConfig.modelName, model);
  }
  assert.equal((await host.sendCurrentModel(request('idle', { text: 'blocked' }), async () => false)).status, 'state_changed');

  // If LS flips back to RUN_STATE_RUNNING during GetAvailableModels, sendUserTurn aborts cleanly without dispatchedAt.
  flipToRunningOnModels = true;
  const raced = await host.sendCurrentModel(request('idle', { text: 'raced background start' }), permit);
  assert.deepEqual(raced, { status: 'state_changed', code: 'native_state_changed' });
  assert.equal(sends.length, 4);
});

test('requires the same verified active execution before issuing a scoped native cancellation', async () => {
  let currentExecution = executionId;
  let target = conversationId;
  const writes = [];
  const host = createDesktopControls({ env, async fetch(url, init) {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:9876');
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body);
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') {
      return Response.json({ conversation: { id: target, state: { runState: 'RUN_STATE_RUNNING' } } });
    }
    if (method === 'GetCascadeTrajectory') {
      return Response.json({ trajectory: { cascadeId: target, trajectoryId,
        steps: [{ metadata: { executionId: currentExecution } }] } });
    }
    if (method !== 'CancelCascadeInvocation') assert.fail('Unexpected native method: ' + method);
    writes.push(body);
    return Response.json({});
  } });

  const pending = await host.handle(request('native_pending'), permit);
  assert.match(pending.result.stateToken, /^[a-f0-9]{64}$/);
  assert.equal(pending.result.executionId, executionId);
  currentExecution = randomUUID();
  assert.equal((await host.handle(request('native_cancel', pending.result), permit)).status, 'state_changed');
  assert.deepEqual(writes, []);
  const now = await host.handle(request('native_pending'), permit);
  const cancel = await host.handle(request('native_cancel', now.result), permit);
  assert.equal(cancel.status, 'accepted');
  assert.deepEqual(cancel.result, { executionId: currentExecution, runState: 'running' });
  assert.deepEqual(writes, [{ cascadeId: conversationId, killBackgroundTasks: false }]);
  target = randomUUID();
  assert.equal((await host.handle(request('native_pending'), permit)).code, 'native_state_unavailable');
});

test('only records interaction resolution from the same native trajectory, step and execution', async () => {
  const createdAt = '2026-12-02T15:00:00.000Z';
  const selectedOptionIds = ['one'];
  let confirmed = false;
  let afterExecution = executionId;
  const step = () => ({ type: 'CORTEX_STEP_TYPE_ASK_QUESTION',
    status: confirmed ? 'CORTEX_STEP_STATUS_DONE' : 'CORTEX_STEP_STATUS_WAITING',
    metadata: { createdAt, executionId: confirmed ? afterExecution : executionId },
    ...(confirmed ? {} : { requestedInteraction: { askQuestion: { questions: [
      { question: 'Choose one', options: [{ text: 'One', id: 'one' }] },
    ] } } }),
  });
  const host = createDesktopControls({ env, async fetch(url, init) {
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') {
      return Response.json({ conversation: { id: conversationId, state: { runState: 'RUN_STATE_RUNNING' } } });
    }
    if (method === 'GetCascadeTrajectory') {
      return Response.json({ numTotalSteps: 1, trajectory: { cascadeId: conversationId, trajectoryId, steps: [step()] } });
    }
    if (method === 'GetCascadeTrajectorySteps') return Response.json({ steps: [step()] });
    if (method !== 'HandleCascadeUserInteraction') assert.fail('Unexpected native method: ' + method);
    const { interaction } = JSON.parse(init.body);
    assert.deepEqual(interaction.askQuestion.responses[0].selectedOptionIds, selectedOptionIds);
    confirmed = true;
    return Response.json({});
  } });
  const pending = await host.handle(request('native_pending'), permit);
  const interactionId = pending.result.interactions[0].id;
  const fields = { interactionId, decision: { responses: [{ selectedOptionIds }] } };
  const first = await host.handle(request('native_interact', fields), permit);
  assert.equal(first.status, 'accepted');
  assert.deepEqual(first.result, { interactionId, interactionState: 'resolved' });
  confirmed = false;
  afterExecution = randomUUID();
  const changed = await host.handle(request('native_interact', fields), permit);
  assert.equal(changed.status, 'accepted');
  assert.equal(changed.result, undefined);
});

test('uses the paged native tail, or a verified current start boundary when its execution ID is absent', async () => {
  const startedAt = '2026-12-02T15:00:00.000Z';
  const stepAt = '2026-12-02T15:00:01.000Z';
  let start = { id: randomUUID(), at: startedAt };
  let currentKey = 'native-exec:opaque-01';
  let count = 9;
  let cancels = 0;
  const host = createDesktopControls({ env, readActiveRun: async () => start, async fetch(url, init) {
    switch (url.split('/').at(-1)) {
      case 'GetConversation': return Response.json({ conversation: { id: conversationId,
        state: { runState: 'RUN_STATE_RUNNING', updateTime: stepAt } } });
      case 'GetCascadeTrajectory': return Response.json({ numTotalSteps: count,
        trajectory: { cascadeId: conversationId, trajectoryId, generatorMetadata: [{ executionId }] } });
      case 'GetCascadeTrajectorySteps': {
        const { stepOffset } = JSON.parse(init.body);
        return Response.json({ steps: Array.from({ length: count - stepOffset }, () => ({ type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
          metadata: { createdAt: stepAt, executionId: currentKey }, status: 'CORTEX_STEP_STATUS_RUNNING' })) });
      }
      case 'CancelCascadeInvocation': cancels++; return Response.json({});
      default: assert.fail('Unexpected RPC');
    }
  } });
  const read = async () => (await host.handle(request('native_pending'), permit)).result;
  const dispatch = fields => host.handle(request('native_cancel', fields), permit);
  const withKey = await read();
  assert.equal(withKey.executionId, currentKey);
  assert.match(withKey.stateToken, /^[a-f0-9]{64}$/);
  currentKey = undefined;
  const bound = await read();
  assert.equal(bound.executionId, undefined);
  assert.match(bound.stateToken, /^[a-f0-9]{64}$/);
  assert.equal((await dispatch(withKey)).status, 'state_changed');
  count++;
  assert.equal((await dispatch(bound)).status, 'state_changed');
  const beforeNewRun = await read();
  start = { id: randomUUID(), at: '2026-12-02T15:00:02.000Z' };
  assert.equal((await read()).stateToken, null);
  assert.equal((await dispatch(beforeNewRun)).status, 'state_changed');
  assert.equal(cancels, 0);
  start = { id: randomUUID(), at: startedAt };
  assert.equal((await dispatch(await read())).status, 'accepted');
  assert.equal(cancels, 1);
});

test('pending and sendCurrentModel reuse complete state.root.steps without calling GetCascadeTrajectorySteps', async () => {
  const model = 'gemini-4-neon-high';
  const createdAt = '2026-12-03T12:00:00.000Z';
  let waiting = false;
  let stepsRpcCalls = 0;
  const sends = [];
  const host = createDesktopControls({ env, async fetch(url, init) {
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') {
      return Response.json({ conversation: { id: conversationId, state: { runState: 'RUN_STATE_IDLE', updateTime: createdAt } } });
    }
    if (method === 'GetCascadeTrajectory') {
      const steps = [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt } },
        waiting
          ? { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_WAITING', metadata: { createdAt, executionId },
            runCommand: { commandLine: 'Write-Output hi' }, requestedInteraction: { runCommand: {} } }
          : { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt } },
      ];
      return Response.json({ numTotalSteps: steps.length, trajectory: {
        cascadeId: conversationId, trajectoryId, steps,
        executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: model } } }],
      } });
    }
    if (method === 'GetCascadeTrajectorySteps') {
      stepsRpcCalls++;
      assert.fail('GetCascadeTrajectorySteps must not be called when trajectory.steps is complete');
    }
    if (method === 'GetAvailableModels') {
      return Response.json({ response: { models: {
        [model]: { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_GEMINI_FIXTURE', recommended: true },
      } } });
    }
    assert.equal(method, 'SendUserCascadeMessage');
    sends.push(JSON.parse(init.body));
    return Response.json({});
  } });

  const idlePending = await host.handle(request('native_pending'), permit);
  assert.equal(idlePending.status, 'applied');
  assert.deepEqual(idlePending.result.interactions, []);
  const sent = await host.sendCurrentModel(request('idle', { text: 'hello' }), permit);
  assert.equal(sent.status, 'accepted');
  assert.equal(sent.result.userInputStep, 2);
  assert.equal(sends.length, 1);

  waiting = true;
  const waitingPending = await host.handle(request('native_pending'), permit);
  assert.equal(waitingPending.status, 'applied');
  assert.equal(waitingPending.result.interactions.length, 1);
  const blocked = await host.sendCurrentModel(request('idle', { text: 'blocked by waiting approval' }), permit);
  assert.equal(blocked.status, 'state_changed');
  assert.equal(blocked.code, 'native_state_changed');
  assert.equal(blocked.dispatchedAt, undefined);
  assert.equal(stepsRpcCalls, 0);
  assert.equal(sends.length, 1);
});

test('GetCascadeTrajectorySteps passes PROD_UI verbosity, disableRehydration, paginates partial responses, and reads >12 MiB bodies', async () => {
  const createdAt = '2026-12-03T12:00:00.000Z';
  const allSteps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt } },
    { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_WAITING', metadata: { createdAt, executionId },
      runCommand: { commandLine: 'Write-Output paged' }, requestedInteraction: { runCommand: {} } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt } },
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_RUNNING', metadata: { createdAt, executionId } },
  ];
  const stepRequests = [];
  let truncateSecondPage = false;
  const largePadding = 'x'.repeat(13 * 1024 * 1024);
  let emitLargeTrajectory = false;

  const host = createDesktopControls({ env, async fetch(url, init) {
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') {
      return Response.json({ conversation: { id: conversationId, state: { runState: 'RUN_STATE_RUNNING', updateTime: createdAt } } });
    }
    if (method === 'GetCascadeTrajectory') {
      return Response.json({
        numTotalSteps: allSteps.length,
        trajectory: {
          cascadeId: conversationId, trajectoryId,
          ...(emitLargeTrajectory ? { steps: allSteps, extraPadding: largePadding } : {}),
        },
      });
    }
    if (method === 'GetCascadeTrajectorySteps') {
      const body = JSON.parse(init.body);
      assert.equal(body.cascadeId, conversationId);
      assert.equal(body.trajectoryVerbosity, 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI');
      assert.equal(body.disableRehydration, true);
      stepRequests.push(body.stepOffset);
      if (truncateSecondPage && body.stepOffset > 0) return Response.json({ steps: [] });
      return Response.json({ steps: allSteps.slice(body.stepOffset, body.stepOffset + 2) });
    }
    assert.fail('Unexpected RPC: ' + method);
  } });

  const paged = await host.handle(request('native_pending'), permit);
  assert.equal(paged.status, 'applied');
  assert.equal(paged.result.interactions.length, 1);
  assert.equal(paged.result.interactions[0].commandLine, 'Write-Output paged');
  // Offset 4 for tail step in getState, then paginated offsets 0, 2, 4 in pending/stepsFrom.
  assert.deepEqual(stepRequests, [4, 0, 2, 4]);

  // Abort cleanly with native_state_unavailable if a subsequent page returns empty.
  truncateSecondPage = true;
  const aborted = await host.handle(request('native_pending'), permit);
  assert.deepEqual(aborted, { status: 'failed', code: 'native_state_unavailable' });

  // Mega-trajectory >12 MiB is read cleanly without aborting on the old 12 MiB cliff.
  truncateSecondPage = false;
  emitLargeTrajectory = true;
  stepRequests.length = 0;
  const mega = await host.handle(request('native_pending'), permit);
  assert.equal(mega.status, 'applied');
  assert.equal(mega.result.interactions.length, 1);
  assert.deepEqual(stepRequests, []);
});

test('unreadable pending snapshot returns failed / native_state_unavailable without dispatchedAt', async () => {
  const model = 'gemini-4-neon-high';
  const createdAt = '2026-12-03T12:00:00.000Z';
  let stepsFail = true;
  let sends = 0;
  const host = createDesktopControls({ env, async fetch(url) {
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') {
      return Response.json({ conversation: { id: conversationId, state: { runState: 'RUN_STATE_IDLE', updateTime: createdAt } } });
    }
    if (method === 'GetCascadeTrajectory') {
      return Response.json({ numTotalSteps: 3, trajectory: {
        cascadeId: conversationId, trajectoryId,
        executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: model } } }],
      } });
    }
    if (method === 'GetCascadeTrajectorySteps') {
      if (stepsFail) return new Response('error', { status: 500 });
      return Response.json({ steps: Array.from({ length: 3 }, () => ({
        type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt },
      })) });
    }
    if (method === 'GetAvailableModels') {
      return Response.json({ response: { models: {
        [model]: { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_GEMINI_FIXTURE', recommended: true },
      } } });
    }
    if (method === 'SendUserCascadeMessage') { sends++; return Response.json({}); }
    assert.fail('Unexpected RPC: ' + method);
  } });

  const pendingResult = await host.handle(request('native_pending'), permit);
  assert.deepEqual(pendingResult, { status: 'failed', code: 'native_state_unavailable' });
  assert.equal(pendingResult.dispatchedAt, undefined);

  const sendResult = await host.sendCurrentModel(request('idle', { text: 'retryable message' }), permit);
  assert.deepEqual(sendResult, { status: 'failed', code: 'native_state_unavailable' });
  assert.equal(sendResult.dispatchedAt, undefined);

  // Also test unreadable snapshot during explicit native_model_send.
  stepsFail = false;
  const okPending = await host.handle(request('native_pending'), permit);
  assert.equal(okPending.status, 'applied');
  stepsFail = true;
  const modelSend = await host.handle(request('native_model_send', {
    stateToken: okPending.result.stateToken, text: 'model send', model,
  }), permit);
  assert.deepEqual(modelSend, { status: 'failed', code: 'native_state_unavailable' });
  assert.equal(modelSend.dispatchedAt, undefined);
  assert.equal(sends, 0);
});

test('sendCurrentModel falls back to an unlisted existing host model enum while sanitizing toolConfig, but explicit native_model_send rejects unlisted models', async () => {
  const createdAt = '2026-12-03T12:00:00.000Z';
  const legacyEnum = 'MODEL_LEGACY_RETIRED_99';
  const sends = [];
  const host = createDesktopControls({ env, async fetch(url, init) {
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') {
      return Response.json({ conversation: { id: conversationId, state: { runState: 'RUN_STATE_IDLE', updateTime: createdAt } } });
    }
    if (method === 'GetCascadeTrajectory') {
      return Response.json({ numTotalSteps: 1, trajectory: {
        cascadeId: conversationId, trajectoryId,
        steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt } }],
        executorMetadatas: [{ cascadeConfig: {
          executorConfig: { keep: true },
          plannerConfig: {
            planModel: legacyEnum,
            requestedModel: { model: legacyEnum },
            modelName: 'retired-legacy-model',
            planExecuteConfig: { executionModel: legacyEnum },
            customModelInfoOverride: { modelName: 'retired-legacy-model' },
            toolConfig: {
              grep: {},
              permissionConfig: { effectiveGrants: { permissions: ['stale-grant'] } },
              runCommand: { shellPath: 'sensitive-path', readOnlySandbox: true, disableSandboxBypass: true },
              autoAllowAllInteractions: true,
              autoInteractionBehavior: 1,
            },
          },
        } }],
      } });
    }
    if (method === 'GetAvailableModels') {
      return Response.json({ response: { models: {
        'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_GEMINI_FIXTURE', recommended: true },
      } } });
    }
    assert.equal(method, 'SendUserCascadeMessage');
    sends.push(JSON.parse(init.body));
    return Response.json({});
  } });

  const state = (await host.handle(request('native_pending'), permit)).result;
  // Explicit native_model_send with an unlisted model must still fail.
  const explicitUnlisted = await host.handle(request('native_model_send', {
    stateToken: state.stateToken, text: 'blocked explicit model', model: 'retired-legacy-model',
  }), permit);
  assert.deepEqual(explicitUnlisted, { status: 'failed', code: 'native_model_or_config_unavailable' });
  assert.equal(sends.length, 0);

  // Ordinary sendCurrentModel preserves the existing host model enum and sanitizes toolConfig.
  const currentReply = await host.sendCurrentModel(request('idle', { text: 'continue legacy conversation' }), permit);
  assert.equal(currentReply.status, 'accepted');
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].cascadeConfig, {
    executorConfig: { keep: true },
    plannerConfig: {
      planModel: legacyEnum,
      requestedModel: { model: legacyEnum },
      modelName: 'retired-legacy-model',
      toolConfig: { grep: {}, runCommand: { readOnlySandbox: true, disableSandboxBypass: true } },
    },
  });
});

test('validDesktopControlRequest and desktop controls support image-only and text+image turns while rejecting malformed media', async () => {
  const model = 'gemini-4-neon-high';
  const createdAt = '2026-12-03T12:00:00.000Z';
  const pngData = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00]).toString('base64');
  const validImages = [{ mimeType: 'image/png', data: pngData, name: 'pic.png' }];
  const spoofedImages = [{ mimeType: 'image/jpeg', data: pngData }];
  const stateToken = 'a'.repeat(64);

  assert.equal(validDesktopControlRequest(request('native_model_send', { model, stateToken, text: '', images: validImages })), true);
  assert.equal(validDesktopControlRequest(request('native_model_send', { model, stateToken, text: '看图', images: validImages })), true);
  assert.equal(validDesktopControlRequest(request('native_model_send', { model, stateToken, text: '看图', images: spoofedImages })), false);
  assert.equal(validDesktopControlRequest(request('native_model_send', { model, stateToken, text: '', images: [] })), false);
  assert.equal(validDesktopControlRequest(request('native_cancel', { stateToken, text: '', images: validImages })), false);
  assert.equal(validDesktopControlRequest(request('native_pending', { text: '', images: validImages })), false);

  const sends = [];
  const host = createDesktopControls({ env, async fetch(url, init) {
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') {
      return Response.json({ conversation: { id: conversationId, state: { runState: 'RUN_STATE_IDLE', updateTime: createdAt } } });
    }
    if (method === 'GetCascadeTrajectory') {
      return Response.json({ numTotalSteps: 1, trajectory: {
        cascadeId: conversationId, trajectoryId,
        steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt } }],
        executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: model } } }],
      } });
    }
    if (method === 'GetAvailableModels') {
      return Response.json({ response: { models: {
        [model]: { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_GEMINI_FIXTURE', recommended: true },
      } } });
    }
    assert.equal(method, 'SendUserCascadeMessage');
    sends.push(JSON.parse(init.body));
    return Response.json({});
  } });

  const state = (await host.handle(request('native_pending'), permit)).result;
  const modelReply = await host.handle(request('native_model_send', {
    stateToken: state.stateToken, text: '', model, images: validImages,
  }), permit);
  assert.equal(modelReply.status, 'accepted');
  assert.deepEqual(sends[0].items, []);
  assert.deepEqual(sends[0].media, [{ mimeType: 'image/png', inlineData: pngData, displayName: 'pic.png' }]);

  const currentReply = await host.sendCurrentModel(request('idle', { text: '说明这张图', images: validImages }), permit);
  assert.equal(currentReply.status, 'accepted');
  assert.deepEqual(sends[1].items, [{ text: '说明这张图' }]);
  assert.deepEqual(sends[1].media, [{ mimeType: 'image/png', inlineData: pngData, displayName: 'pic.png' }]);

  const badCurrent = await host.sendCurrentModel(request('idle', { text: 'spoof', images: spoofedImages }), permit);
  assert.equal(badCurrent.status, 'state_changed');
  assert.equal(sends.length, 2);
});

test('Orchestrator uses the host-selected pair and switches back without retaining execution settings', async () => {
  const anchor = 'gemini-pro-orchestrator';
  const selected = 'MODEL_PLACEHOLDER_M820';
  const runs = [];
  const choices = {
    [anchor]: { model: 'MODEL_PLACEHOLDER_M819', displayName: 'Orchestrator' },
    'gemini-4-neon-high': { model: 'MODEL_PLACEHOLDER_M821', displayName: 'Neon (High)' },
    'gemini-4-neon-medium': { model: selected, displayName: 'Neon (Medium)' },
    'gemini-4-hydrogen-high': { model: 'MODEL_PLACEHOLDER_M822', displayName: 'Hydrogen (High)' },
  };
  let config = { plannerConfig: { planModel: selected, modelName: 'gemini-4-neon-medium',
    toolConfig: { autoAllowAllInteractions: true, runCommand: { readOnlySandbox: true } } } };
  const host = createDesktopControls({ env, async fetch(url, init) {
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') return Response.json({ conversation: { id: conversationId,
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-20T12:00:00Z' } } });
    if (method === 'GetCascadeTrajectory') return Response.json({ trajectory: {
      cascadeId: conversationId, trajectoryId, executorMetadatas: [{ cascadeConfig: config }],
    } });
    if (method === 'GetAvailableModels') return Response.json({ response: { models: choices,
      agentModelSorts: [{ groups: [{ modelIds: Object.keys(choices) }] }] } });
    if (method === 'GetUserSettings') return Response.json({ userSettings: { orchestratorModel: selected } });
    if (method === 'GetUserStatus') return Response.json({ userStatus: { cascadeModelConfigData: {
      orchestratorModelRoles: { orchestrators: ['gemini-4-neon'], executors: ['gemini-4-hydrogen'] } } } });
    if (method === 'SendUserCascadeMessage') runs.push(JSON.parse(init.body));
    return Response.json({});
  } });
  const menu = await host.modelMenu(selected);
  assert.equal(menu.desktopId, 'gemini-4-neon-medium');
  assert.deepEqual(menu.models[0], { id: anchor, label:'编排器模式' });
  assert.doesNotMatch(JSON.stringify(menu), /MODEL_|orchestratorModelRoles/);
  const { stateToken } = (await host.handle(request('native_pending'), permit)).result;
  assert.equal((await host.handle(request('native_model_send', { stateToken, text: 'sample', model: anchor }), permit)).status, 'accepted');
  config = runs[0].cascadeConfig;
  assert.equal(config.plannerConfig.planModel, selected);
  assert.equal(config.plannerConfig.planExecuteConfig.executionModel, 'MODEL_PLACEHOLDER_M822');
  assert.equal(runs[0].customAgentSpec.builtinAgent.defaultAgent.planExecute, true);
  assert.deepEqual(config.plannerConfig.toolConfig, { runCommand: { readOnlySandbox: true } });
  assert.equal((await host.sendCurrentModel(request('idle', { text: 'keep pair' }), permit)).status, 'accepted');
  assert.equal(runs[1].cascadeConfig.plannerConfig.planExecuteConfig.executionModel, 'MODEL_PLACEHOLDER_M822');
  assert.equal((await host.handle(request('native_model_send', { stateToken, text: 'normal', model: 'gemini-4-neon-high' }), permit)).status, 'accepted');
  assert.equal(runs[2].cascadeConfig.plannerConfig.planExecuteConfig, undefined);
  assert.equal(runs[2].customAgentSpec, undefined);
  assert.equal(runs.length, 3);
});
