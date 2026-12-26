import test from 'node:test';
import assert from 'node:assert/strict';
import { idleSendRoute } from '../src/antigravity-send';

const currentModel = { id: 'current', label: 'Current' };
const snapshot = {
  provider: 'antigravity' as const, conversationId: 'chat', revision: 'r1', runState: 'idle' as const,
  models: [currentModel, { id: 'other', label: 'Other' }], currentModel, requests: [], canStop: false,
};
const options = { nextModelId: '', snapshot, setModel: true, canSendNative: false, canSendIdle: true };

test('unchanged idle model uses send_model even when AgentAPI idle is available', () => {
  assert.deepEqual(idleSendRoute(options), { action: 'send_model', model: 'current' });
  assert.deepEqual(idleSendRoute({ ...options, nextModelId: 'other' }), { action: 'send_model', model: 'other' });
});

test('missing control or model retains native and idle fallbacks', () => {
  assert.deepEqual(idleSendRoute({ ...options, setModel: false }), { action: 'idle' });
  assert.deepEqual(idleSendRoute({ ...options, snapshot: { ...snapshot, currentModel: undefined } }), { action: 'idle' });
  assert.deepEqual(idleSendRoute({ ...options, snapshot: undefined, canSendNative: true }), { action: 'native' });
});

test('observed model must still be in the live idle catalogue', () => {
  const input = { ...options, snapshot: { ...snapshot, currentModel: undefined } };
  assert.deepEqual(idleSendRoute({ ...input, observedModelId: 'other' }), { action: 'send_model', model: 'other' });
  assert.deepEqual(idleSendRoute({ ...input, observedModelId: 'removed' }), { action: 'idle' });
});
