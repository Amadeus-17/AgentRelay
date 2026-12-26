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
