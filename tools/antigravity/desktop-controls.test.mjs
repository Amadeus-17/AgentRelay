import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createDesktopControls } from './desktop-controls.mjs';

const conversationId = randomUUID();
const trajectoryId = randomUUID();
const executionId = randomUUID();
const permit = async () => true;
const env = { ANTIGRAVITY_LS_ADDRESS: 'localhost:9876', ANTIGRAVITY_CSRF_TOKEN: 'local-authority-fixture' };

function request(mode, fields) {
  const opId = randomUUID();
  return { mode, opId, revision: opId, conversationId, text: '', ...fields };
}

test('shows only direct active child waits and never routes replies across trajectories', async () => {
  const child = randomUUID(), childTrajectory = randomUUID(), unavailable = randomUUID();
  const main = { status: 9, requestedInteraction: { runCommand: {} }, runCommand: { commandLine: 'echo main' } };
  const steps = [
    { status: 2, childCascadeId: randomUUID() }, // third child, outside the budget
    { status: 2, cascadeId: unavailable },
    { status: 'CORTEX_STEP_STATUS_RUNNING', invokeSubagent: { children: [{ subagentConversationId: child }] } },
    { status: 9, nestedCascadeId: child.toUpperCase(), conversationId, childConversationId: 'bad-id' },
    ...[3, 6, 7, 'CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_ERROR', 'CORTEX_STEP_STATUS_CANCELED']
      .map(status => ({ status, childCascadeId: randomUUID() })),
    main,
  ];
  const download = 'Allow download from http://127.0.0.1:48498?';
  const childSteps = [...Array(38).fill({}), main,
    { status: 9, childCascadeId: randomUUID(), requestedInteraction: { browserAction: { message: download, private: 'hidden' } } }];
  const probes = [], writes = [];
  const host = createDesktopControls({ env, async fetch(url, init) {
    const body = JSON.parse(init.body);
    if (url.endsWith('GetConversation')) return Response.json({ id: conversationId, state: { runState: 'RUN_STATE_RUNNING' } });
    if (body.cascadeId !== conversationId) probes.push(body);
    if (url.endsWith('GetCascadeTrajectory')) {
      if (body.cascadeId === unavailable) throw Error('offline');
      if (body.cascadeId === child) return Response.json({ numTotalSteps: 96, trajectory: { cascadeId: child, trajectoryId: childTrajectory } });
      return Response.json({ numTotalSteps: steps.length, trajectory: { cascadeId: conversationId, trajectoryId, steps } });
    }
    if (url.endsWith('GetCascadeTrajectorySteps')) return Response.json({ steps: body.cascadeId === child ? childSteps : steps });
    writes.push(body);
    return Response.json({});
  } });
  const result = (await host.handle(request('native_pending'), permit)).result;
  assert.deepEqual(probes, [{ cascadeId: child, disableRehydration: true }, { cascadeId: unavailable, disableRehydration: true },
    { cascadeId: child, stepOffset: 56 }]);
  const [parent, browser, command] = result.waitingApprovals;
  assert.deepEqual(result.interactions, [{ id: parent.id, kind: 'run_command', commandLine: 'echo main' }]);
  assert.deepEqual(result.waitingApprovals, [
    { id: parent.id, kind: 'run_command', summary: 'echo main' },
    { id: browser.id, kind: 'browser_action', summary: download, fromSubagent: true },
    { id: command.id, kind: 'run_command', summary: 'echo main', fromSubagent: true },
  ]);
  assert.notEqual(command.id, parent.id);
  const respond = item => host.handle(request('native_interact', { interactionId: item.id, decision: { allow: true } }), permit);
  for (const item of [command, browser]) assert.equal((await respond(item)).status, 'state_changed');
  assert.deepEqual(writes, []);
  assert.equal((await respond(parent)).status, 'accepted');
  assert.deepEqual(writes, [{ cascadeId: conversationId, interaction: { trajectoryId, stepIndex: steps.length - 1,
    runCommand: { confirm: true, submittedCommandLine: 'echo main' } } }]);
  assert.equal(probes.length, 3);
});

test('native_pending skips child trajectory probes for cleared or unspecified steps', async () => {
  const steps = [
    ...[undefined, null, '', 0, 'CORTEX_STEP_STATUS_UNSPECIFIED'].map(status => ({ status, childCascadeId: randomUUID() })),
    { status: 'CORTEX_STEP_STATUS_CLEARED', invokeSubagent: { subagentConversationId: randomUUID() } },
  ];
  const probes = [];
  const host = createDesktopControls({ env, async fetch(url, init) {
    if (url.endsWith('GetConversation')) return Response.json({ id: conversationId, state: { runState: 'RUN_STATE_RUNNING' } });
    if (url.endsWith('GetCascadeTrajectory')) {
      probes.push(JSON.parse(init.body).cascadeId);
      return Response.json({ numTotalSteps: steps.length, trajectory: { cascadeId: conversationId, trajectoryId, steps } });
    }
    throw Error('Unexpected native method');
  } });
  assert.equal((await host.handle(request('native_pending'), permit)).status, 'applied');
  assert.deepEqual(probes, [conversationId]);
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

test('13 MiB trajectories retain native pending state and visible idle dispatch', async () => {
  const payload = 'x'.repeat(13 * 1024 * 1024);
  const writes = [];
  const host = createDesktopControls({ env, async fetch(url, init) {
    if (url.endsWith('GetConversation')) return Response.json({ id: conversationId,
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T15:00:00Z' } });
    if (url.endsWith('GetCascadeTrajectory')) return Response.json({ numTotalSteps: 1,
      trajectory: { cascadeId: conversationId, trajectoryId, steps: [{ output: payload }],
        executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: 'test' } } }] } });
    if (url.endsWith('GetCascadeTrajectorySteps')) return Response.json({ steps: [{}] });
    writes.push(url.split('/').at(-1));
    return Response.json({});
  } });
  const pending = await host.handle(request('native_pending'), permit);
  assert.equal(pending.status, 'applied');
  assert.match(pending.result.stateToken, /^[a-f0-9]{64}$/);
  assert.equal(pending.result.currentModelId, 'test');
  assert.equal((await host.sendIdleMessage(request('idle', { text: 'hello' }), permit)).status, 'accepted');
  assert.deepEqual(writes, ['SendUserCascadeMessage']);
});

test('idle dispatch preserves the host model and drops approval overrides', async () => {
  let runState = 'RUN_STATE_IDLE', executorMetadatas = [];
  const host = createDesktopControls({ env, async fetch(url, init) {
    if (url.endsWith('GetConversation')) return Response.json({ id: conversationId, state: { runState } });
    if (url.endsWith('GetCascadeTrajectory')) return Response.json({ trajectory: { cascadeId: conversationId, trajectoryId, executorMetadatas } });
    assert.ok(url.endsWith('SendUserCascadeMessage'));
    assert.deepEqual(JSON.parse(init.body).cascadeConfig.plannerConfig, { modelName: 'test' });
    return Response.json({});
  } });
  const send = () => host.sendIdleMessage(request('idle', { text: 'hello' }), permit);
  assert.deepEqual(await send(), { fallback: true });
  executorMetadatas = [{ cascadeConfig: { plannerConfig: { modelName: 'test', toolConfig: { permissionConfig: {} } } } }];
  assert.equal((await send()).status, 'accepted');
  runState = 'RUN_STATE_RUNNING';
  assert.equal((await send()).status, 'state_changed');
});

test('native_model_send avoids fetching trajectory twice and checks conversation freshness', async () => {
  let trajectoryCalls = 0;
  let updateTime = '2026-12-02T15:00:00Z';
  const writes = [];
  const host = createDesktopControls({ env, async fetch(url, init) {
    const method = url.split('/').at(-1);
    if (method === 'GetConversation') return Response.json({ id: conversationId, state: { runState: 'RUN_STATE_IDLE', updateTime } });
    if (method === 'GetAvailableModels') return Response.json({ response: {
      models: { 'gemini-4-neon-xhigh': { displayName: 'Gemini Neon (XHigh)', model: 'MODEL_NEON_XHIGH', recommended: true, maxTokens: 1000000 } },
    } });
    if (method === 'GetCascadeTrajectory') {
      trajectoryCalls++;
      return Response.json({ numTotalSteps: 1, trajectory: { cascadeId: conversationId, trajectoryId,
        steps: [{}], executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: 'gemini-4-neon-high' } } }] } });
    }
    if (method === 'GetCascadeTrajectorySteps') return Response.json({ steps: [{}] });
    if (method === 'SendUserCascadeMessage') { writes.push(JSON.parse(init.body)); return Response.json({}); }
    assert.fail('Unexpected RPC: ' + method);
  } });
  const pending = await host.handle(request('native_pending'), permit);
  assert.equal(pending.status, 'applied');
  trajectoryCalls = 0;
  const sent = await host.handle(request('native_model_send', {
    model: 'gemini-4-neon-xhigh', text: '切换 effort 发送', stateToken: pending.result.stateToken,
  }), permit);
  assert.equal(sent.status, 'accepted');
  assert.equal(trajectoryCalls, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].cascadeConfig.plannerConfig.modelName, 'gemini-4-neon-xhigh');
});

test('side conversations (GetConversation 404) use GetCascadeTrajectory status for pending, model send, and cancel', async () => {
  const writes = [];
  const sideUpdatedAt = '2026-12-26T03:25:54.096Z';
  let cascadeStatus = 'CASCADE_RUN_STATUS_IDLE';
  let sideExecId = 'exec-side-1';
  const host = createDesktopControls({ env, fetch: async (url, init) => {
    const method = url.split('/').pop();
    if (method === 'GetConversation') return new Response('{}', { status: 404 });
    if (method === 'GetAvailableModels') return Response.json({ response: {
      models: { 'gemini-4-neon-high': { displayName: 'Gemini Neon (High)', model: 'MODEL_NEON_HIGH', recommended: true, maxTokens: 1000000 } },
    } });
    if (method === 'GetCascadeTrajectory') {
      return Response.json({
        status: cascadeStatus,
        numTotalSteps: 2,
        trajectory: {
          cascadeId: conversationId,
          trajectoryId,
          trajectoryType: 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION',
          steps: [
            {},
            { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', metadata: { completedAt: sideUpdatedAt, createdAt: sideUpdatedAt, executionId: sideExecId } },
          ],
          executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: 'gemini-4-neon-high' } } }],
        },
      });
    }
    if (method === 'GetCascadeTrajectorySteps') return Response.json({ steps: [{}, {}] });
    if (method === 'SendUserCascadeMessage' || method === 'CancelCascadeInvocation') {
      writes.push({ method, body: JSON.parse(init.body) });
      return Response.json({});
    }
    assert.fail('Unexpected RPC: ' + method);
  } });

  const idlePending = await host.handle(request('native_pending'), permit);
  assert.equal(idlePending.status, 'applied');
  assert.equal(idlePending.result.runState, 'idle');
  assert.ok(idlePending.result.stateToken);

  const sent = await host.handle(request('native_model_send', {
    model: 'gemini-4-neon-high', text: '侧边对话直接发送', stateToken: idlePending.result.stateToken,
  }), permit);
  assert.equal(sent.status, 'accepted');
  assert.equal(writes[0].method, 'SendUserCascadeMessage');

  cascadeStatus = 'CASCADE_RUN_STATUS_RUNNING';
  const runningPending = await host.handle(request('native_pending'), permit);
  assert.equal(runningPending.status, 'applied');
  assert.equal(runningPending.result.runState, 'running');
  assert.ok(runningPending.result.stateToken);
  assert.equal(runningPending.result.executionId, sideExecId);

  const cancelled = await host.handle(request('native_cancel', { stateToken: runningPending.result.stateToken }), permit);
  assert.equal(cancelled.status, 'accepted');
  assert.equal(writes[1].method, 'CancelCascadeInvocation');
});

test('ultra-long conversations (> 10,000 steps) remain sendable and probeable without hitting a hard cliff', async () => {
  const totalSteps = 10_021;
  const stepOffsets = [];
  const writes = [];
  const updatedAt = '2027-01-02T13:20:24.001Z';
  const host = createDesktopControls({ env, async fetch(url, init) {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body);
    if (method === 'GetConversation') {
      return Response.json({ conversation: { id: conversationId, state: { runState: 'RUN_STATE_IDLE', updateTime: updatedAt } } });
    }
    if (method === 'GetAvailableModels') {
      return Response.json({ response: {
        models: { 'gemini-4-neon-high': { displayName: 'Gemini Neon (High)', model: 'MODEL_NEON_HIGH', recommended: true, maxTokens: 1000000 } },
      } });
    }
    if (method === 'GetCascadeTrajectory') {
      return Response.json({
        numTotalSteps: totalSteps,
        trajectory: {
          cascadeId: conversationId,
          trajectoryId,
          executorMetadatas: [{ cascadeConfig: { plannerConfig: { modelName: 'gemini-4-neon-high' } } }],
        },
      });
    }
    if (method === 'GetCascadeTrajectorySteps') {
      stepOffsets.push(body.stepOffset);
      const remaining = totalSteps - body.stepOffset;
      return Response.json({ steps: Array.from({ length: remaining }, () => ({ status: 'CORTEX_STEP_STATUS_DONE' })) });
    }
    if (method === 'SendUserCascadeMessage') {
      writes.push(body);
      return Response.json({});
    }
    assert.fail('Unexpected RPC: ' + method);
  } });

  const probed = await host.handle(request('native_pending'), permit);
  assert.equal(probed.status, 'applied');
  assert.equal(probed.result.runState, 'idle');
  assert.ok(probed.result.stateToken);
  assert.deepEqual(stepOffsets, [totalSteps - 4_000]);

  const sent = await host.handle(request('native_model_send', {
    model: 'gemini-4-neon-high', text: '继续执行', stateToken: probed.result.stateToken,
  }), permit);
  assert.equal(sent.status, 'accepted');
  assert.equal(writes.length, 1);
});
