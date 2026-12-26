import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildNativeCurrentModelSend,
  buildNativeModelSend,
  configuredNativeModel,
  projectNativeMedia,
  projectNativeModels,
  validateAntigravityImages,
} from './native-models.mjs';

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
    cascadeId: conversationId, items: [{ text }], deliveryStrategy: 2, clientMessageId: opId,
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

test('falls back safely to the existing host-configured model enum only when no explicit model is requested', () => {
  const legacyEnum = 'MODEL_LEGACY_DEPRECATED_42';
  const previous = {
    executorConfig: { fast: true },
    checkpointConfig: { maxTokenLimit: 180000, tokenThreshold: 150000, isSync: true },
    plannerConfig: {
      planModel: 'MODEL_FALLBACK_UNUSED',
      requestedModel: { model: legacyEnum },
      modelName: 'retired-legacy-model',
      planExecuteConfig: { executionModel: current },
      customModelInfoOverride: { modelName: 'retired' },
      toolConfig: {
        grep: {},
        permissionConfig: { effectiveGrants: { permissions: ['test-stale-allow'] } },
        runCommand: { shellPath: 'local-sensitive-path', readOnlySandbox: true, disableSandboxBypass: true },
        autoAllowAllInteractions: true,
        autoInteractionBehavior: 1,
      },
    },
  };
  const before = structuredClone(previous);
  const payload = buildNativeCurrentModelSend({ conversationId, opId, text: '继续对话', mode: 'idle' }, previous);
  assert.deepEqual(payload, {
    cascadeId: conversationId, items: [{ text: '继续对话' }], deliveryStrategy: 1, clientMessageId: opId,
    cascadeConfig: {
      executorConfig: { fast: true },
      checkpointConfig: { maxTokenLimit: 180000, tokenThreshold: 150000, isSync: true },
      plannerConfig: {
        planModel: legacyEnum,
        requestedModel: { model: legacyEnum },
        modelName: 'retired-legacy-model',
        toolConfig: { grep: {}, runCommand: { readOnlySandbox: true, disableSandboxBypass: true } },
      },
    },
  });
  assert.deepEqual(previous, before);

  // Falls back to planModel when requestedModel has no concrete model enum, and omits invalid/absent modelName.
  const aliasFallback = buildNativeCurrentModelSend(
    { conversationId, opId, text: '继续', mode: 'queue' },
    { plannerConfig: { planModel: legacyEnum, requestedModel: { alias: 'MODEL_ALIAS_PRO' }, modelName: 'INVALID MODEL' } },
  );
  assert.deepEqual(aliasFallback.cascadeConfig.plannerConfig, {
    planModel: legacyEnum,
    requestedModel: { model: legacyEnum },
  });

  // Never allows explicit client models, native_model_send, steer, or invalid/orchestrator enums.
  assert.equal(buildNativeCurrentModelSend({ conversationId, opId, text: 'hi', mode: 'idle', model: 'retired-legacy-model' }, previous), undefined);
  assert.equal(buildNativeCurrentModelSend({ conversationId, opId, text: 'hi', mode: 'native_model_send' }, previous), undefined);
  assert.equal(buildNativeCurrentModelSend({ conversationId, opId, text: 'hi', mode: 'steer' }, previous), undefined);
  for (const invalidEnum of ['MODEL_UNSPECIFIED', 'MODEL_UNKNOWN', 'MODEL_ORCHESTRATOR', 'MODEL_CUSTOM_ORCHESTRATOR_V2', 'not-a-model']) {
    assert.equal(buildNativeCurrentModelSend(
      { conversationId, opId, text: 'hi', mode: 'idle' },
      { plannerConfig: { planModel: invalidEnum, requestedModel: { model: invalidEnum } } },
    ), undefined);
    // Must not fall back to planModel when requestedModel.model is explicitly invalid.
    assert.equal(buildNativeCurrentModelSend(
      { conversationId, opId, text: 'hi', mode: 'idle' },
      { plannerConfig: { planModel: legacyEnum, requestedModel: { model: invalidEnum } } },
    ), undefined);
  }
  assert.equal(buildNativeCurrentModelSend(
    { conversationId, opId, text: 'hi', mode: 'idle' },
    { plannerConfig: { planModel: legacyEnum, requestedModel: { model: legacyEnum }, modelName: 'orchestrator-v2' } },
  ), undefined);
  assert.equal(buildNativeCurrentModelSend(
    { conversationId, opId, text: 'hi', mode: 'idle' },
    { plannerConfig: { planModel: legacyEnum, requestedModel: { model: legacyEnum }, modelName: 'chat_internal' } },
  ), undefined);
  assert.equal(buildNativeCurrentModelSend(
    { conversationId, opId, text: 'hi', mode: 'idle' },
    { plannerConfig: { planModel: legacyEnum, requestedModel: { model: legacyEnum }, planExecuteConfig: { executionModel: current } } },
  ), undefined);
});

const pngBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]);
const jpegBytes = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);
const webpBytes = Buffer.from('RIFF\x12\x00\x00\x00WEBPVP8 ', 'latin1');

test('validates Antigravity image attachments strictly and projects native media payloads', () => {
  const png = { mimeType: 'image/png', data: pngBytes.toString('base64'), name: 'shot.png' };
  const jpeg = { mimeType: 'image/jpeg', data: jpegBytes.toString('base64') };
  const webp = { mimeType: 'image/webp', data: webpBytes.toString('base64'), name: 'diagram.webp' };

  assert.deepEqual(validateAntigravityImages([png, jpeg, webp]), [png, jpeg, webp]);
  assert.deepEqual(projectNativeMedia([png, jpeg, webp]), [
    { mimeType: 'image/png', inlineData: png.data, displayName: 'shot.png' },
    { mimeType: 'image/jpeg', inlineData: jpeg.data },
    { mimeType: 'image/webp', inlineData: webp.data, displayName: 'diagram.webp' },
  ]);

  // Exact 750 KiB boundary is accepted; 750 KiB + 1 byte is rejected.
  const exactMax = Buffer.alloc(750 * 1024);
  pngBytes.copy(exactMax);
  assert.ok(validateAntigravityImages([{ mimeType: 'image/png', data: exactMax.toString('base64') }]));
  const overMax = Buffer.alloc(750 * 1024 + 1);
  pngBytes.copy(overMax);
  assert.equal(validateAntigravityImages([{ mimeType: 'image/png', data: overMax.toString('base64') }]), undefined);

  // Sum across multiple images exceeding 750 KiB is rejected.
  const halfPlus = Buffer.alloc(400 * 1024);
  jpegBytes.copy(halfPlus);
  const halfPlusImg = { mimeType: 'image/jpeg', data: halfPlus.toString('base64') };
  assert.equal(validateAntigravityImages([halfPlusImg, halfPlusImg]), undefined);

  // Rejects empty, >8 images, spoofed MIME, data-URI prefix, unsupported MIME, bad name, extra fields.
  assert.equal(validateAntigravityImages([]), undefined);
  assert.equal(validateAntigravityImages(null), undefined);
  assert.equal(validateAntigravityImages(Array.from({ length: 9 }, () => png)), undefined);
  assert.equal(validateAntigravityImages([{ mimeType: 'image/jpeg', data: png.data }]), undefined);
  assert.equal(validateAntigravityImages([{ mimeType: 'image/png', data: jpeg.data }]), undefined);
  assert.equal(validateAntigravityImages([{ mimeType: 'image/webp', data: Buffer.from('RIFF\x00\x00\x00\x00AVI ', 'latin1').toString('base64') }]), undefined);
  assert.equal(validateAntigravityImages([{ mimeType: 'image/png', data: 'data:image/png;base64,' + png.data }]), undefined);
  assert.equal(validateAntigravityImages([{ mimeType: 'image/gif', data: Buffer.from('GIF89a').toString('base64') }]), undefined);
  assert.equal(validateAntigravityImages([{ ...png, name: 'bad\nname.png' }]), undefined);
  assert.equal(validateAntigravityImages([{ ...png, name: 'x'.repeat(181) }]), undefined);
  assert.equal(validateAntigravityImages([{ ...png, extra: true }]), undefined);
});

test('builds text+image and image-only payloads in buildNativeModelSend and buildNativeCurrentModelSend while rejecting invalid images', () => {
  const { nativeById } = projectNativeModels(hostModels());
  const config = { plannerConfig: { planModel: current, requestedModel: { model: current }, modelName: flash } };
  const png = { mimeType: 'image/png', data: pngBytes.toString('base64'), name: 'clip.png' };
  const expectedMedia = [{ mimeType: 'image/png', inlineData: png.data, displayName: 'clip.png' }];

  const modelImageOnly = buildNativeModelSend(
    { conversationId, opId, text: '', images: [png], model: medium, mode: 'native_model_send' },
    nativeById, config,
  );
  assert.deepEqual(modelImageOnly.items, []);
  assert.deepEqual(modelImageOnly.media, expectedMedia);

  const modelWithText = buildNativeModelSend(
    { conversationId, opId, text: '请看截图', images: [png], model: medium, mode: 'idle' },
    nativeById, config,
  );
  assert.deepEqual(modelWithText.items, [{ text: '请看截图' }]);
  assert.deepEqual(modelWithText.media, expectedMedia);

  const currentImageOnly = buildNativeCurrentModelSend(
    { conversationId, opId, text: '', images: [png], mode: 'idle' },
    config,
  );
  assert.deepEqual(currentImageOnly.items, []);
  assert.deepEqual(currentImageOnly.media, expectedMedia);

  const currentWithText = buildNativeCurrentModelSend(
    { conversationId, opId, text: '分析一下', images: [png], mode: 'queue' },
    config,
  );
  assert.deepEqual(currentWithText.items, [{ text: '分析一下' }]);
  assert.deepEqual(currentWithText.media, expectedMedia);

  // Invalid images are rejected even when text is valid.
  const spoofed = [{ mimeType: 'image/jpeg', data: png.data }];
  assert.equal(buildNativeModelSend({ conversationId, opId, text: 'ok', images: spoofed, model: medium, mode: 'idle' }, nativeById, config), undefined);
  assert.equal(buildNativeCurrentModelSend({ conversationId, opId, text: 'ok', images: spoofed, mode: 'idle' }, config), undefined);
  assert.equal(buildNativeModelSend({ conversationId, opId, text: '', model: medium, mode: 'idle' }, nativeById, config), undefined);
  assert.equal(buildNativeCurrentModelSend({ conversationId, opId, text: '', mode: 'idle' }, config), undefined);
});

test('Desktop 2.42: available picker with missing role and settings RPC still resolves the published pair', () => {
  const id = 'gemini-pro-orchestrator';
  const models = {
    'gemini-pro-orchestrator-neon': { displayName: 'Orchestrator Neon', model: 'MODEL_OTHER' },
    [id]: { displayName: 'Orchestrator', model: 'MODEL_COORD' },
    'gemini-4-hydrogen-high': { displayName: 'Hydrogen (High)', model: 'MODEL_EXEC' },
    'gemini-4-neon-high': { displayName: 'Neon (High)', model: 'MODEL_PLAN' },
  };
  const host = { response: { models, agentModelSorts: [{ groups: [{ modelIds: Object.keys(models) }] }] } };
  const view = projectNativeModels(host);
  assert.equal(view.models[0].id, id);
  assert.equal(view.nativeById.get(id).model, 'MODEL_PLAN');
  assert.equal(view.nativeById.get(id).executionModel, 'MODEL_EXEC');
  models['gemini-4-hydrogen-high'].disabled = true;
  assert.equal(projectNativeModels(host).nativeById.has(id), false);
  assert.equal(projectNativeModels(host, { roles: { orchestrators: ['other'], executors: ['other'] } })
    .nativeById.has(id), false);
});

test('only intentional queuing waits for idle, including the current-model fallback', () => {
  const { nativeById } = projectNativeModels(hostModels());
  const config = { plannerConfig: { planModel: current, modelName: flash } };
  for (const mode of ['idle', 'native', 'native_model_send', 'queue']) {
    const req = { mode, text: 'test', conversationId, opId };
    const expected = mode === 'queue' ? 2 : 1;
    assert.equal(buildNativeModelSend({ ...req, model: medium }, nativeById, config).deliveryStrategy, expected);
    if (mode !== 'native_model_send') assert.equal(buildNativeCurrentModelSend(req, config).deliveryStrategy, expected);
  }
});
