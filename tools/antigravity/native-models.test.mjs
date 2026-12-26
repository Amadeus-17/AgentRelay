import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildNativeIdleSend, buildNativeModelSend, configuredNativeModel, projectNativeModels } from './native-models.mjs';

const medium = 'claude-sonnet-5-5-medium';
const flash = 'gemini-4-hydrogen-low';
const current = 'MODEL_PLACEHOLDER_M527';
const target = 'MODEL_PLACEHOLDER_M404';
const conversationId = '10000000-0000-4000-8000-000000000001';
const opId = '20000000-0000-4000-8000-000000000002';

function hostModels() {
  return { response: {
    models: {
      [flash]: { displayName: 'Gemini 4 Hydrogen (Low)', model: current, recommended: true },
      [medium]: { displayName: 'Claude Sonnet 5.5 (Medium)', model: target, supportsThinking: true,
        maxTokens: 250000, maxOutputTokens: 64000, quotaInfo: { remainingFraction: 0, resetTime: '2026-12-03T04:00:00Z' } },
      disabled: { displayName: 'Disabled model', model: 'MODEL_DISABLED', disabled: true },
      internal: { displayName: 'Internal model', model: 'MODEL_INTERNAL', isInternal: true },
      retired: { displayName: 'Retired model', model: 'MODEL_RETIRED', recommended: true },
      orchestrator: { displayName: 'Orchestrator', model: 'MODEL_ORCHESTRATOR' },
      hidden: { displayName: 'Not in the current picker', model: 'MODEL_OLD', recommended: true },
      'chat_20706': { displayName: 'Private placeholder', model: 'MODEL_CHAT_20706' },
    },
    agentModelSorts: [{ groups: [{ modelIds: [medium, 'internal', 'disabled', flash, medium] },
      { modelIds: ['retired', 'orchestrator', 'chat_20706', 'model-not-in-response'] }] }],
    defaultAgentModelId: flash,
    deprecatedModelIds: { retired: {} },
  } };
}

test('projects only live single-model picker options and retains exact private model enums', () => {
  const result = projectNativeModels(hostModels());
  assert.deepEqual(result.models, [
    { id: medium, label: 'Claude Sonnet 5.5 (Medium)', supportsThinking: true, maxTokens: 250000,
      quota: { remainingFraction: 0, resetTime: '2026-12-03T04:00:00.000Z' } },
    { id: flash, label: 'Gemini 4 Hydrogen (Low)', supportsThinking: false },
  ]);
  assert.deepEqual([...result.nativeById.keys()], [medium, flash]);
  assert.equal(result.nativeById.get(medium).model, target);
  assert.equal(result.defaultModelId, flash);
  assert.doesNotMatch(JSON.stringify(result.models), /MODEL_|internal/);
});

test('reads the current conversation model without assuming the global default or exposing a native enum', () => {
  const { nativeById } = projectNativeModels(hostModels());
  assert.equal(configuredNativeModel({ plannerConfig: { modelName: medium, planModel: current } }, nativeById), medium);
  assert.equal(configuredNativeModel({ plannerConfig: { requestedModel: { model: current } } }, nativeById), flash);
  assert.equal(configuredNativeModel({ plannerConfig: { planModel: 'MODEL_UNKNOWN' } }, nativeById), undefined);
  assert.equal(configuredNativeModel({}, nativeById), undefined);
});

test('uses recommended concrete options when native curation is absent and rejects malformed quota', () => {
  const host = hostModels();
  delete host.response.agentModelSorts;
  host.response.models[medium].recommended = true;
  host.response.models[medium].quotaInfo = { remainingFraction: 1.5, resetTime: 'not a timestamp' };
  host.response.models.alias = { ...host.response.models[medium], disabled: true };
  const result = projectNativeModels(host);
  assert.deepEqual([...result.nativeById.keys()], [medium, flash, 'hidden']);
  assert.equal(result.models[0].quota, undefined);
  assert.equal(projectNativeModels({ models: host.response.models }).models.length, 0);
});

test('builds the 2.37 next-round body for the exact model, turn and same host config', () => {
  const { nativeById } = projectNativeModels(hostModels());
  const previous = {
    executorConfig: { fast: true },
    checkpointConfig: { maxTokenLimit: 256000, tokenThreshold: 200000, isSync: true },
    plannerConfig: {
      planModel: current, requestedModel: { alias: 'MODEL_ALIAS_PRO' }, modelName: flash,
      planExecuteConfig: { executionModel: current }, customModelInfoOverride: { modelName: 'retired' },
      toolConfig: {
        grep: {}, permissionConfig: { effectiveGrants: { permissions: ['test-stale-allow'] } },
        runCommand: { shellPath: 'local-sensitive-path', readOnlySandbox: true, disableSandboxBypass: true },
        autoAllowAllInteractions: false, autoInteractionBehavior: 'AUTO_INTERACTION_BEHAVIOR_DENY_ALL',
      },
    },
  };
  const before = structuredClone(previous);
  const text = ' 汉字与换行 \n  保留原输入 🙂 ';
  const payload = buildNativeModelSend({ conversationId, opId, text, model: medium, mode: 'queue' }, nativeById, previous);
  assert.deepEqual(payload, {
    cascadeId: conversationId, items: [{ text }], deliveryStrategy: 1, clientMessageId: opId,
    cascadeConfig: {
      executorConfig: { fast: true }, checkpointConfig: { maxTokenLimit: 186000, tokenThreshold: 186000, isSync: true },
      plannerConfig: { planModel: target, requestedModel: { model: target }, modelName: medium,
        toolConfig: { grep: {}, runCommand: { readOnlySandbox: true, disableSandboxBypass: true },
          autoAllowAllInteractions: false, autoInteractionBehavior: 'AUTO_INTERACTION_BEHAVIOR_DENY_ALL' } },
    },
  });
  assert.deepEqual(previous, before);
});

test('does not send unlisted models, mid-round switches or missing native config', () => {
  const { nativeById } = projectNativeModels(hostModels());
  const request = { conversationId, opId, text: '离线测试输入', model: medium, mode: 'idle' };
  const config = { plannerConfig: { toolConfig: { autoAllowAllInteractions: true, autoInteractionBehavior: 1 } } };
  assert.equal(buildNativeModelSend({ ...request, model: 'hidden' }, nativeById, config), undefined);
  assert.equal(buildNativeModelSend({ ...request, mode: 'steer' }, nativeById, config), undefined);
  assert.equal(buildNativeModelSend({ ...request, opId: 'bad' }, nativeById, config), undefined);
  assert.equal(buildNativeModelSend(request, nativeById, undefined), undefined);
  assert.deepEqual(buildNativeModelSend(request, nativeById, config).cascadeConfig.plannerConfig,
    { planModel: target, requestedModel: { model: target }, modelName: medium });
});

test('idle request keeps native binding and checkpoint unchanged', () => {
  const plannerConfig = { modelName: medium, planModel: current, requestedModel: { model: current } };
  const config = { plannerConfig, checkpointConfig: { maxTokenLimit: 200000 } };
  const body = buildNativeIdleSend({ conversationId, opId, mode: 'queue', text: 'hello' },
    { ...config, plannerConfig: { ...plannerConfig, planExecuteConfig: {}, customModelInfoOverride: {} } });
  assert.deepEqual(body, { cascadeId: conversationId, clientMessageId: opId, items: [{ text: 'hello' }],
    deliveryStrategy: 1, cascadeConfig: config });
});
