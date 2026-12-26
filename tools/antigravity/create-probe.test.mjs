import assert from 'node:assert/strict';
import test from 'node:test';
import { probeCreateContext } from './create-probe.mjs';

const projectId = 'c82646fd-1b7c-415e-9ed0-12f5e917bfe3';
const conversationId = 'd387a851-9753-4663-96d2-0835e1fdc4bc';
const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:44111', ANTIGRAVITY_CSRF_TOKEN: 'synthetic-only' };

test('uses the official scoped reads and only reports project verification', async () => {
  const seen = [];
  const row = { id: conversationId, metadata: { projectId }, annotations: { title: 'private-title' } };
  const fetch = async (url, request) => {
    const method = url.split('/').at(-1);
    seen.push(method);
    assert.ok(url.startsWith('http://127.0.0.1:44111/product.v1.ConversationService/'));
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers['x-antigravity-csrf-token'], env.ANTIGRAVITY_CSRF_TOKEN);
    if (method === 'ListConversations') {
      assert.deepEqual(JSON.parse(request.body), { projectId, pageSize: 1 });
      return Response.json({ conversations: [row] });
    }
    assert.equal(method, 'GetConversation');
    assert.deepEqual(JSON.parse(request.body), { conversationId });
    return Response.json({ conversation: row });
  };
  const result = await probeCreateContext({ projectId, conversationId }, {
    env: { ...env, ANTIGRAVITY_LS_ADDRESS: 'localhost:44111', ANTIGRAVITY_PROJECT_ID: conversationId }, fetch,
  });
  assert.deepEqual(seen, ['ListConversations', 'GetConversation']);
  assert.deepEqual(result, {
    status: 'project_verified', matchedConversation: true, hostAddress: true, hostAuthorization: true, projectContextMatched: false,
  });
});

test('never sends when host authorization is absent or the address is not literal loopback', async () => {
  let requests = 0;
  const fetch = async () => { requests++; };
  assert.equal((await probeCreateContext({ projectId }, { env: {}, fetch })).status, 'host_context_unavailable');
  assert.deepEqual(await probeCreateContext({ projectId }, {
    env: { ...env, ANTIGRAVITY_LS_ADDRESS: '127.0.0.1@example.invalid:44111' }, fetch,
  }), {
    status: 'invalid_host_context', issue: 'address', addressFormat: 'other_host_port', hostAddress: true,
    hostAuthorization: true, projectContextMatched: null,
  });
  assert.equal(requests, 0);
});
