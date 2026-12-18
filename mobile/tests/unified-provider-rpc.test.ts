import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexChannel, ProviderRpcClientError } from '../src/codex-channel';
import {
  clearUploadedAntigravityImages,
  createAntigravityTransport,
  createClaudeTransport,
} from '../src/provider-actions';
import { PROVIDER_RPC_ERROR_CODE } from '../../gateway/src/shared/provider-rpc';

const ORIGIN = 'https://100.64.0.83:4546';
const CONV_ID = '11111111-1111-4111-8111-111111111111';
const PROJ_ID = '22222222-2222-4222-8222-222222222222';
const REV_ID = '33333333-3333-4333-8333-333333333333';
const STATE_ID = '44444444-4444-4444-8444-444444444444';

function makeChannel(opts?: { online?: boolean; sendError?: { message: string; code?: string } }) {
  const sent: Array<Record<string, unknown>> = [];
  let online = opts?.online ?? true;
  const channel = createCodexChannel({
    isOnline: () => online,
    getSelectedId: () => null,
    sendChatFrame: async ({ frame }) => {
      if (opts?.sendError) throw opts.sendError;
      sent.push(JSON.parse(frame));
    },
  });
  return {
    channel,
    sent,
    setOnline(next: boolean) { online = next; },
  };
}

test('createCodexChannel tracks providerRpc and antigravityImageUpload from both hello and sync.ready', () => {
  const { channel } = makeChannel();
  assert.equal(channel.supportsProviderRpc(), false);
  assert.equal(channel.supportsAntigravityImageUpload(), false);

  channel.accept(JSON.stringify({
    type: 'hello',
    connectedAt: new Date().toISOString(),
    codexAvailable: true,
    binary: 'codex',
    capabilities: { providerRpc: true, antigravityImageUpload: true },
  }));
  assert.equal(channel.supportsProviderRpc(), true);
  assert.equal(channel.supportsAntigravityImageUpload(), true);

  // Connecting to an older gateway resets capabilities on legacy hello without capabilities.
  channel.accept(JSON.stringify({
    type: 'hello',
    connectedAt: new Date().toISOString(),
    codexAvailable: true,
    binary: 'codex',
  }));
  assert.equal(channel.supportsProviderRpc(), false);
  assert.equal(channel.supportsAntigravityImageUpload(), false);

  // Resuming a background-retained socket populates capabilities from sync.ready.
  channel.accept(JSON.stringify({
    type: 'sync.ready',
    epoch: 'e1',
    sequence: 10,
    resumed: true,
    capabilities: { providerRpc: true, antigravityImageUpload: true },
  }));
  assert.equal(channel.supportsProviderRpc(), true);
  assert.equal(channel.supportsAntigravityImageUpload(), true);
});

test('channel.providerRpc sends unified WS frame without actionId and preserves structured ProviderRpcErrorData', async () => {
  const { channel, sent } = makeChannel();
  const promise = channel.providerRpc('antigravity', 'provider/antigravity/send', {
    conversationId: CONV_ID,
    opId: '55555555-5555-4555-8555-555555555555',
    mode: 'idle',
    revision: REV_ID,
    text: 'hello',
  }, true);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'rpc');
  assert.equal(sent[0].method, 'provider/antigravity/send');
  assert.equal('actionId' in sent[0], false);

  channel.accept(JSON.stringify({
    type: 'rpc.error',
    id: sent[0].id,
    error: {
      code: PROVIDER_RPC_ERROR_CODE,
      message: '电脑上的任务已变化，草稿已保留。',
      data: {
        provider: 'antigravity',
        code: 'state_changed',
        httpStatus: 409,
        definite: true,
      },
    },
  }));

  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ProviderRpcClientError);
    assert.equal(error.code, 'state_changed');
    assert.equal(error.data.definite, true);
    assert.equal(error.data.httpStatus, 409);
    return true;
  });
});

test('channel.providerRpc maps offline/NOT_SENT to definite true and in-flight disconnect on write to OPERATION_UNKNOWN definite false', async () => {
  const offline = makeChannel({ online: false });
  await assert.rejects(
    offline.channel.providerRpc('claude', 'provider/claude/send', { conversationId: CONV_ID, opId: REV_ID, text: 'hi' }, true),
    (error: unknown) => error instanceof ProviderRpcClientError && error.code === 'NOT_SENT' && error.data.definite === true,
  );

  const live = makeChannel();
  const inFlight = live.channel.providerRpc('antigravity', 'provider/antigravity/send', {
    conversationId: CONV_ID,
    opId: REV_ID,
    mode: 'idle',
    revision: REV_ID,
    text: 'hi',
  }, true);
  live.channel.disconnected();
  await assert.rejects(
    inFlight,
    (error: unknown) => error instanceof ProviderRpcClientError && error.code === 'OPERATION_UNKNOWN' && error.data.definite === false,
  );
});

test('createAntigravityTransport uploads images once, sends imageIds over WS, caches across same-opId retry, and re-uploads on image_expired', async () => {
  const { channel, sent } = makeChannel();
  channel.accept(JSON.stringify({
    type: 'hello',
    connectedAt: new Date().toISOString(),
    codexAvailable: true,
    binary: 'codex',
    capabilities: { providerRpc: true, antigravityImageUpload: true },
  }));

  const uploaded: Array<{ imageId: string; mimeType: string; data: string; name?: string }> = [];
  let httpSendCalls = 0;
  const httpApi = {
    uploadAntigravityImage: async (input: { gateway: string; imageId: string; mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; data: string; name?: string }) => {
      uploaded.push({ imageId: input.imageId, mimeType: input.mimeType, data: input.data, name: input.name });
      return { provider: 'antigravity' as const, imageId: input.imageId, mimeType: input.mimeType, bytes: 12 };
    },
    sendAntigravityMessage: async () => { httpSendCalls++; throw new Error('should not call HTTP send'); },
    stopAntigravityNext: async () => { throw new Error('unused'); },
    createAntigravityConversation: async () => { throw new Error('unused'); },
    submitAntigravityControl: async () => { throw new Error('unused'); },
    getAntigravityOperation: async () => { throw new Error('unused'); },
    getAntigravityControlOperation: async () => { throw new Error('unused'); },
  };

  const transport = createAntigravityTransport(channel, httpApi);
  const opId = '66666666-6666-4666-8666-666666666666';
  clearUploadedAntigravityImages(opId);

  // First attempt: responds image_expired -> transport clears cache, re-uploads once, and retries WS frame!
  const sendPromise = transport.sendAntigravityMessage({
    gateway: ORIGIN,
    conversationId: CONV_ID,
    opId,
    mode: 'idle',
    revision: REV_ID,
    text: 'look at this',
    images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' }],
  });

  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(uploaded.length, 1);
  assert.equal(sent.length, 1);
  const firstParams = sent[0].params as Record<string, unknown>;
  assert.deepEqual(firstParams.imageIds, [uploaded[0].imageId]);
  assert.equal('images' in firstParams, false);

  channel.accept(JSON.stringify({
    type: 'rpc.error',
    id: sent[0].id,
    error: {
      code: PROVIDER_RPC_ERROR_CODE,
      message: '图片附件缓存已过期，请重新发送。',
      data: { provider: 'antigravity', code: 'image_expired', httpStatus: 409, definite: true },
    },
  }));

  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(uploaded.length, 2);
  assert.equal(sent.length, 2);
  const secondParams = sent[1].params as Record<string, unknown>;
  assert.deepEqual(secondParams.imageIds, [uploaded[1].imageId]);
  assert.equal('images' in secondParams, false);

  channel.accept(JSON.stringify({
    type: 'rpc.result',
    id: sent[1].id,
    result: { provider: 'antigravity', opId, conversationId: CONV_ID, mode: 'idle', status: 'pending' },
  }));

  const receipt = await sendPromise;
  assert.equal(receipt.status, 'pending');
  assert.equal(httpSendCalls, 0);

  // Same-opId control submit reuses cached imageIds without another upload.
  const controlPromise = transport.submitAntigravityControl({
    gateway: ORIGIN,
    conversationId: CONV_ID,
    opId,
    revision: REV_ID,
    stateVersion: STATE_ID,
    action: 'send_model',
    model: 'gemini-4',
    text: 'switch',
    images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' }],
  });

  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(uploaded.length, 2);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].method, 'provider/antigravity/control/submit');
  assert.deepEqual((sent[2].params as Record<string, unknown>).imageIds, [uploaded[1].imageId]);

  channel.accept(JSON.stringify({
    type: 'rpc.result',
    id: sent[2].id,
    result: { provider: 'antigravity', conversationId: CONV_ID, opId, action: 'send_model', status: 'pending' },
  }));
  const controlReceipt = await controlPromise;
  assert.equal(controlReceipt.action, 'send_model');
  clearUploadedAntigravityImages(opId);
});

test('createAntigravityTransport and createClaudeTransport fall back to legacy HTTP when gateway lacks providerRpc', async () => {
  const { channel, sent } = makeChannel();
  let agHttpCalls = 0;
  let claudeHttpCalls = 0;

  const agTransport = createAntigravityTransport(channel, {
    uploadAntigravityImage: async () => { throw new Error('unused'); },
    sendAntigravityMessage: async (input) => {
      agHttpCalls++;
      return { provider: 'antigravity', opId: input.opId, conversationId: input.conversationId, mode: input.mode, status: 'pending' };
    },
    stopAntigravityNext: async () => { throw new Error('unused'); },
    createAntigravityConversation: async () => { throw new Error('unused'); },
    submitAntigravityControl: async () => { throw new Error('unused'); },
    getAntigravityOperation: async () => { throw new Error('unused'); },
    getAntigravityControlOperation: async () => { throw new Error('unused'); },
  });

  const claudeTransport = createClaudeTransport(channel, {
    createClaudeConversation: async (input) => {
      claudeHttpCalls++;
      return { provider: 'claude', opId: input.opId, kind: 'create', conversationId: null, status: 'accepted' };
    },
    sendClaudeMessage: async () => { throw new Error('unused'); },
    stopClaudeConversation: async () => { throw new Error('unused'); },
    releaseClaudeConversation: async () => { throw new Error('unused'); },
    respondClaudeRequest: async () => { throw new Error('unused'); },
    getClaudeOperation: async () => { throw new Error('unused'); },
  });

  await agTransport.sendAntigravityMessage({
    gateway: ORIGIN,
    conversationId: CONV_ID,
    opId: '77777777-7777-4777-8777-777777777777',
    mode: 'idle',
    revision: REV_ID,
    text: 'legacy',
  });
  await claudeTransport.createClaudeConversation({
    gateway: ORIGIN,
    opId: '88888888-8888-4888-8888-888888888888',
    projectId: PROJ_ID,
    text: 'legacy claude',
  });

  assert.equal(agHttpCalls, 1);
  assert.equal(claudeHttpCalls, 1);
  assert.equal(sent.length, 0);
});

test('createClaudeTransport routes all 6 Claude write and operation methods over WS when providerRpc is enabled', async () => {
  const { channel, sent } = makeChannel();
  channel.accept(JSON.stringify({
    type: 'sync.ready',
    epoch: 'e2',
    sequence: 1,
    resumed: true,
    capabilities: { providerRpc: true },
  }));

  const unused = async () => { throw new Error('should not use HTTP'); };
  const transport = createClaudeTransport(channel, {
    createClaudeConversation: unused,
    sendClaudeMessage: unused,
    stopClaudeConversation: unused,
    releaseClaudeConversation: unused,
    respondClaudeRequest: unused,
    getClaudeOperation: unused,
  });

  const opId = '99999999-9999-4999-8999-999999999999';
  const calls = [
    { run: () => transport.createClaudeConversation({ gateway: ORIGIN, opId, projectId: PROJ_ID, text: 'new' }), method: 'provider/claude/create', kind: 'create' },
    { run: () => transport.sendClaudeMessage({ gateway: ORIGIN, conversationId: CONV_ID, opId, text: 'hi', handoffConfirmed: true }), method: 'provider/claude/send', kind: 'send' },
    { run: () => transport.stopClaudeConversation({ gateway: ORIGIN, conversationId: CONV_ID, opId }), method: 'provider/claude/stop', kind: 'stop' },
    { run: () => transport.releaseClaudeConversation({ gateway: ORIGIN, conversationId: CONV_ID, opId }), method: 'provider/claude/release', kind: 'release' },
    { run: () => transport.respondClaudeRequest({ gateway: ORIGIN, conversationId: CONV_ID, opId, requestId: 'req-1', allow: true }), method: 'provider/claude/respond', kind: 'respond' },
    { run: () => transport.getClaudeOperation({ gateway: ORIGIN, opId }), method: 'provider/claude/operation/get', kind: 'send' },
  ];

  for (const [index, entry] of calls.entries()) {
    const p = entry.run();
    assert.equal(sent.length, index + 1);
    assert.equal(sent[index].method, entry.method);
    assert.equal('gateway' in (sent[index].params as Record<string, unknown>), false);
    channel.accept(JSON.stringify({
      type: 'rpc.result',
      id: sent[index].id,
      result: { provider: 'claude', opId, kind: entry.kind, conversationId: CONV_ID, status: 'applied' },
    }));
    const res = await p;
    assert.equal(res.status, 'applied');
  }
});
