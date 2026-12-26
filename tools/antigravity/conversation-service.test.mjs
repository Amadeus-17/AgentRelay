import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConversationService } from './conversation-service.mjs';

const ungrouped = { id: '00000000-0000-0000-0000-000000000000', name: '默认（不归属项目）' };
const projectId = 'c82646fd-1b7c-415e-9ed0-12f5e917bfe3';
const syntheticProjectId = '29ca8e95-0d87-43a8-8f2a-c23508c17351';
const conversationId = 'd387a851-9753-4663-96d2-0835e1fdc4bc';
const opId = 'd3293309-1b6c-4c09-9768-ebc9c3b31368';
const env = { ANTIGRAVITY_LS_ADDRESS: 'localhost:44111', ANTIGRAVITY_CSRF_TOKEN: 'synthetic-only' };
const request = { opId, conversationId: projectId, text: '只回：好\n🙂', model: 'claude-sonnet-5-5-medium' };

async function withFixture(t, handle) {
  const projectsDirectory = await mkdtemp(path.join(tmpdir(), 'agentrelay-create-fixture-'));
  t.after(() => rm(projectsDirectory, { recursive: true, force: true }));
  await writeFile(path.join(projectsDirectory, projectId + '.json'), JSON.stringify({ id: projectId, name: '真项目' }));
  await writeFile(path.join(projectsDirectory, syntheticProjectId + '.json'),
    JSON.stringify({ id: syntheticProjectId, name: '后台脚本生成', sidecar: { sidecarId: 'fixture' } }));
  const calls = [];
  const fetch = async (url, options) => {
    const method = url.split('/').at(-1);
    assert.equal(url, 'http://127.0.0.1:44111/product.v1.ConversationService/' + method);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-antigravity-csrf-token'], env.ANTIGRAVITY_CSRF_TOKEN);
    const body = JSON.parse(options.body);
    calls.push({ method, body });
    return handle(method, body);
  };
  return { service: createConversationService({ projectsDirectory, env, fetch }), calls, projectsDirectory };
}

test('only authorized real projects are advertised and creation keeps the first prompt and selected model', async t => {
  const { service, calls } = await withFixture(t, method => method === 'ListConversations'
    ? Response.json({}) : Response.json({ conversation: { id: conversationId, metadata: { projectId } } }));
  assert.deepEqual(await service.projects(), [ungrouped, { id: projectId, name: '真项目' }]);
  assert.deepEqual(await service.create({ ...request, conversationId: syntheticProjectId }, () => true),
    { status: 'failed', code: 'project_not_verified' });
  assert.deepEqual(await service.create(request, () => false), { status: 'state_changed', code: 'create_unavailable' });
  const { dispatchedAt, ...result } = await service.create(request, () => true);
  assert.ok(Number.isFinite(Date.parse(dispatchedAt)));
  assert.deepEqual(result, { status: 'applied', createdConversationId: conversationId });
  assert.deepEqual(calls, [
    { method: 'ListConversations', body: { pageSize: 1 } },
    { method: 'CreateConversation', body: { projectId, model: request.model, tags: ['agentrelay-' + opId],
      prompt: [{ text: request.text }] } },
  ]);
});

test('reconciles a lost create response by exact tag and project without repeating the write', async t => {
  const { service, calls } = await withFixture(t, (method, body) => {
    if (method === 'CreateConversation') throw new Error('Response lost after server received write');
    return Response.json({ conversations: [{ id: conversationId, metadata: { projectId, tags: body.tags } }] });
  });
  assert.equal((await service.create(request, () => true)).createdConversationId, conversationId);
  assert.deepEqual(calls.map(call => call.method), ['CreateConversation', 'ListConversations']);
});

test('never accepts a different project even when the operation tag matches', async t => {
  const { service, calls } = await withFixture(t, (method, body) => {
    const conversation = { id: conversationId, metadata: { projectId: syntheticProjectId, tags: body.tags } };
    return Response.json(method === 'CreateConversation' ? { conversation } : { conversations: [conversation] });
  });
  const { dispatchedAt, ...result } = await service.create(request, () => true);
  assert.deepEqual(result, { status: 'unknown', code: 'create_unconfirmed' });
  assert.deepEqual(calls.map(call => call.method), ['CreateConversation', 'ListConversations']);
});

test('empty project directory allows ungrouped creation and tagged recovery', async t => {
  const { service, calls, projectsDirectory } = await withFixture(t, (method, body) =>
    Response.json(body.pageSize === 2 ? { conversations: [{ id: conversationId, metadata: { tags: body.tags } }] } : {}));
  await rm(path.join(projectsDirectory, projectId + '.json'));
  await rm(path.join(projectsDirectory, syntheticProjectId + '.json'));
  assert.deepEqual(await service.projects(), [ungrouped]);
  const result = await service.create({ ...request, conversationId: ungrouped.id }, () => true);
  assert.equal(result.createdConversationId, conversationId);
  assert.ok(calls.every(call => !('projectId' in call.body)));
  assert.deepEqual(calls[2].body, { tags: ['agentrelay-' + opId], pageSize: 2 });
});

test('accepts a native ungrouped conversation id without project metadata', async t => {
  const { service, calls } = await withFixture(t, () => Response.json({ conversation: { id: conversationId } }));
  const result = await service.create({ ...request, conversationId: ungrouped.id }, () => true);
  assert.equal(result.createdConversationId, conversationId);
  assert.equal(calls.length, 1);
  assert.equal('projectId' in calls[0].body, false);
});

for (const timeout of [false, true]) {
  test('confirms outside-of-project creation ' + (timeout ? 'by tag after timeout' : 'directly'), async t => {
    const { service, calls } = await withFixture(t, (method, body) => {
      const conversation = { id: conversationId, metadata: { projectId: 'outside-of-project', tags: body.tags } };
      if (method === 'CreateConversation') {
        if (timeout) throw new DOMException('Timed out', 'TimeoutError');
        return Response.json({ conversation });
      }
      return Response.json({ conversations: [conversation] });
    });
    const { dispatchedAt, ...result } = await service.create({ ...request, conversationId: ungrouped.id }, () => true);
    assert.deepEqual(result, { status: 'applied', createdConversationId: conversationId });
    assert.deepEqual(calls.map(c => c.method), timeout ? ['CreateConversation', 'ListConversations'] : ['CreateConversation']);
    if (timeout) assert.deepEqual(calls[1].body.tags, ['agentrelay-' + opId]);
  });
}
