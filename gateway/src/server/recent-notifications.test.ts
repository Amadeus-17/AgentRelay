import { expect, test, vi } from 'vitest';
import { questionItemId } from '../shared/async-user-input.js';
import { EventJournal } from './event-journal.js';
import { RecentNotifications } from './recent-notifications.js';

function frame(provider: string, outcome: string, extra = {}) {
  return { type: 'event', method: 'provider/' + provider + '/conversation/changed',
    params: { conversationId: 'a', title: 'Main', completion: { revision: 'r', outcome }, ...extra } };
}
const turn = { threadId: 'a', turn: { id: 't', status: 'failed' } };

const agWait = (pendingApprovals: unknown[], extra = {}) => frame('antigravity', '', {
  status: 'waiting', completion: null, pendingApprovals, ...extra,
});

test('announces new Antigravity waits once, drops resolved prompts and keeps the run active', () => {
  const recorded = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, recorded);
  const first = { id: 'browser', summary: 'private' };
  const second = { id: 'permission' };
  cache.observeBroadcast(agWait([first, first, null, {}, { id: 1 }, { id: ' ' }]));
  cache.observeBroadcast(agWait([first]));
  const expected = { id: 'antigravity-approval:a:browser', provider: 'antigravity', conversationId: 'a',
    kind: 'approval', revision: 'browser', title: 'Main', at: expect.any(Number) };
  expect(recorded).toHaveBeenCalledExactlyOnceWith(expected);
  expect(cache.list()).toMatchObject({ activeCount: 2, items: [expected] });
  expect(JSON.stringify(cache.list())).not.toContain('private');
  cache.observeBroadcast(agWait([first, second], { status: 'running' }));
  cache.observeBroadcast(agWait([second]));
  expect(recorded).toHaveBeenCalledTimes(2);
  expect(cache.has(expected.id)).toBe(false);
  expect(cache.list().items).toMatchObject([{ revision: 'permission', kind: 'approval' }]);
  cache.observeBroadcast(agWait([], { status: 'running' }));
  expect(cache.list()).toMatchObject({ activeCount: 1, items: [] });
  cache.observeBroadcast(agWait([{ id: 'last' }]));
  cache.observeBroadcast(frame('antigravity', 'finished', { status: 'idle' }));
  expect(cache.list()).toMatchObject({ activeCount: 0, items: [{ revision: 'r', kind: 'completed' }] });
});

test('keeps Antigravity side approvals independent of Codex reconnects, request IDs and other chats', async () => {
  const recorded = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, recorded);
  const side = agWait([{ id: 'download' }], { isSide: true, title: '侧边 · 问题' });
  cache.observeBroadcast(side);
  cache.observeBroadcast(agWait([{ id: 'download' }], { conversationId: 'b' }));
  const request = 'antigravity:a:download';
  await cache.observeCodexApproval(request, 'execCommandApproval', turn, async id => ({ id }));
  expect(cache.list().items).toHaveLength(3);
  cache.resolveCodexApproval(request);
  cache.resetCodexActivity();
  cache.observeBroadcast(side);
  expect(recorded).toHaveBeenCalledTimes(3);
  expect(cache.list().items).toMatchObject([{ title: '侧边 · 问题', kind: 'approval' }, { conversationId: 'b' }]);
  cache.observeBroadcast(agWait([], { status: 'idle' }));
  expect(cache.list().items).toMatchObject([{ conversationId: 'b' }]);
  cache.observeBroadcast(agWait([], { status: 'failed', conversationId: 'b' }));
  expect(cache.list()).toMatchObject({ activeCount: 0, items: [] });
});

test('silences collaboration waits and removes existing approvals when a side becomes muted', () => {
  const recorded = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, recorded);
  const prompt = [{ id: 'browser' }];
  cache.observeBroadcast(agWait(prompt, { title: 'Swarm audit' }));
  cache.observeBroadcast(agWait(prompt, { title: '[Claude] review' }));
  cache.observeBroadcast({ ...agWait(prompt), suppressNotification: true });
  const muted = agWait(prompt, { title: '侧边 · 问题', isSide: true, suppressNotification: true });
  cache.observeBroadcast(muted);
  expect(recorded).not.toHaveBeenCalled();
  cache.observeBroadcast(agWait(prompt));
  cache.observeBroadcast(muted);
  expect(recorded).toHaveBeenCalledTimes(1);
  expect(cache.list()).toMatchObject({ activeCount: 0, items: [] });
});

test('forgets a newly hidden Antigravity run, approvals and completions without notifying or touching other chats', () => {
  const recorded = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, recorded);
  cache.observeBroadcast(frame('antigravity', 'finished'));
  cache.observeBroadcast(agWait([{ id: 'permission' }]));
  cache.observeBroadcast(agWait([{ id: 'permission' }], { conversationId: 'b' }));
  cache.observeBroadcast(frame('claude', 'finished'));
  expect(cache.list().activeCount).toBe(4);
  cache.forgetAntigravityConversation('a');
  expect(cache.list()).toMatchObject({ activeCount: 2, items: [
    { provider: 'antigravity', conversationId: 'b', kind: 'approval' },
    { provider: 'claude', conversationId: 'a', kind: 'completed' },
  ] });
  expect(recorded).toHaveBeenCalledTimes(4);
});

test('merges four providers, deduplicates and expires completions', async () => {
  const recorded = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, recorded);
  vi.useFakeTimers();
  try {
    cache.observeBroadcast(frame('antigravity', 'finished'));
    const since = Date.now();
    vi.advanceTimersByTime(1);
    cache.observeBroadcast(frame('antigravity', 'finished'));
    cache.observeBroadcast(frame('claude', 'cancelled'));
    cache.observeBroadcast(frame('chatgpt', 'failed'));
    await cache.observeCodexTurnCompleted(turn, async () => ({ id: 'a', preview: 'private' }));
    cache.observeBroadcast(frame('claude', 'completed', { conversationId: 'b', suppressNotification: true }));
    expect(recorded.mock.calls.map(([item]) => item)).toEqual(cache.list().items);
    expect(cache.list().items.map(i => i.kind)).toEqual(['completed', 'stopped', 'failed', 'failed']);
    expect(cache.list(since).items.map(i => i.id)).toEqual(['claude:a:r', 'chatgpt:a:r', 'codex:a:t']);
    expect(JSON.stringify(cache.list())).not.toContain('private');
    vi.advanceTimersByTime(30 * 60_000);
    expect(cache.list().items).toEqual([]);
  } finally { vi.useRealTimers(); }
});

test('suppresses collaboration, Codex side threads and unverified completions', async () => {
  const cache = new RecentNotifications();
  for (const extra of [{ suppressNotification: true }, { title: 'Swarm audit' }, { completion: null }])
    cache.observeBroadcast(frame('claude', 'completed', extra));
  for (const meta of [{ ephemeral: true }, { source: { subAgent: {} } }, { threadSource: 'side_chat' },
    { source: { custom: 'side_chat' } }, { name: 'Swarm audit' }])
    await cache.observeCodexTurnCompleted(turn, async () => ({ id: 'a', ...meta }));
  await cache.observeCodexTurnCompleted(turn, async () => undefined);
  expect(cache.list().items).toEqual([]);
});

test('counts distinct non-muted active conversations until idle or completion', async () => {
  const cache = new RecentNotifications();
  cache.observeBroadcast(frame('claude', '', { status: 'running', completion: null }));
  cache.observeBroadcast(frame('antigravity', '', { status: 'running', isSide: true, completion: null }));
  cache.observeCodexActivity('turn/started', turn);
  cache.observeCodexActivity('thread/status/changed', { threadId: 'a', status: { type: 'active' } });
  expect(cache.list().activeCount).toBe(3);
  cache.observeBroadcast(frame('claude', '', { status: 'idle', completion: null }));
  expect(cache.list().activeCount).toBe(2);
  cache.observeBroadcast(frame('antigravity', 'finished', { status: 'idle', isSide: true, title: '侧边 · 问题' }));
  expect(cache.list().activeCount).toBe(1);
  await cache.observeCodexTurnCompleted(turn, async () => ({ id: 'a' }));
  expect(cache.list().activeCount).toBe(0);
});

test('replays only the lightweight completion to a client with no watched threads', async () => {
  const journal = new EventJournal();
  const cache = new RecentNotifications(undefined, undefined, item => journal.append({ type: 'notification.event', item }));
  journal.append({ type: 'event', method: 'turn/completed', params: turn });
  await cache.observeCodexTurnCompleted(turn, async () => ({ id: 'a' }));
  const { entries } = journal.resume(journal.epoch, 0, new Set());
  expect(entries.map(entry => JSON.parse(entry.payload))).toMatchObject([
    { type: 'notification.event', item: { id: 'codex:a:t' } },
  ]);
});

test('evicts oldest item at capacity', () => {
  const cache = new RecentNotifications(60000, 1);
  cache.observeBroadcast(frame('claude', 'completed'));
  cache.observeBroadcast(frame('chatgpt', 'completed'));
  expect(cache.list().items.map(i => i.provider)).toEqual(['chatgpt']);
});

test('broadcasts a turnless browser approval once without leaking its details or waking muted chats', async () => {
  const journal = new EventJournal();
  const cache = new RecentNotifications(undefined, undefined, item => journal.append({ type: 'notification.event', item }));
  const method = 'mcpServer/elicitation/request';
  const params = { threadId: 'a', turnId: null, serverName: 'cua_repl', mode: 'form',
    message: 'Allow download from http://127.0.0.1:37337?', _meta: { persist: 'session' } };
  const meta = async (id: string) => ({ id, name: 'Main' });
  await cache.observeCodexApproval('mute', method, params, async id => ({ id, name: 'Swarm audit' }));
  await cache.observeCodexApproval('child', method, params, async id => ({ id, source: { subAgent: {} } }));
  await cache.observeCodexApproval('hidden', method, { ...params, suppressNotification: true }, meta);
  await cache.observeCodexApproval(7, method, params, meta);
  await cache.observeCodexApproval('7', method, params, meta);
  const item = { id: 'codex-approval:a:7', provider: 'codex', conversationId: 'a',
    kind: 'approval', revision: '7', title: 'Main', at: expect.any(Number) };
  expect(cache.list()).toMatchObject({ activeCount: 1, items: [item] });
  const { entries } = journal.resume(journal.epoch, 0, new Set());
  expect(entries.map(entry => JSON.parse(entry.payload))).toMatchObject([{ type: 'notification.event', item }]);
  expect(JSON.parse(entries[0]!.payload).item).toEqual(item);
  cache.resolveCodexApproval('7');
  expect(cache.list()).toMatchObject({ activeCount: 0, items: [] });
});

test.each(['item/commandExecution/requestApproval', 'item/permissions/requestApproval',
  'item/tool/requestUserInput', 'execCommandApproval', 'applyPatchApproval'])(
  'broadcasts %s once and keeps it active only until resolution', async method => {
    const recorded = vi.fn();
    const cache = new RecentNotifications(undefined, undefined, recorded);
    const params = { threadId: 'a', command: 'private', questions: [{ question: 'private' }] };
    const meta = async (id: string) => ({ id, name: 'Task' });
    cache.observeCodexActivity('turn/started', params);
    await cache.observeCodexApproval(42, method, params, meta);
    await cache.observeCodexApproval('42', method, params, meta);
    const expected = { id: 'codex-approval:a:42', provider: 'codex', conversationId: 'a',
      title: 'Task', kind: 'approval', revision: '42', at: expect.any(Number) };
    expect(recorded).toHaveBeenCalledExactlyOnceWith(expected);
    expect(cache.list()).toMatchObject({ activeCount: 2, items: [expected] });
    cache.observeCodexActivity('turn/completed', params);
    expect(cache.list().activeCount).toBe(1);
    cache.resolveCodexApproval('42');
    expect(cache.list()).toMatchObject({ activeCount: 0, items: [] });
  });

test('never announces suppressed, unrelated or non-task prompts', async () => {
  const recorded = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, recorded);
  const read = vi.fn(async () => ({ id: 'a' }));
  await cache.observeCodexApproval(1, 'other/method', turn, read);
  await cache.observeCodexApproval(2, 'execCommandApproval', {}, read);
  await cache.observeCodexApproval(3, 'applyPatchApproval', { ...turn, suppressNotification: true }, read);
  await cache.observeCodexQuestions({ ...turn, suppressNotification: true }, ['q'], read);
  expect(read).not.toHaveBeenCalled();
  for (const extra of [{ id: 'other' }, { ephemeral: true }, { suppressNotification: true }, { source: 'exec' },
    { source: { subAgent: { thread_spawn: {} } } }, { source: { subAgent: 'guardian' } },
    { source: 'subAgent' }, { threadSource: 'guardian' }, { threadSource: 'side_chat' },
    { source: { custom: 'queued_side_chat' } }, { name: 'Swarm audit' }, { title: '[Codex] helper' }]) {
    const meta = async () => ({ id: 'a', ...extra });
    await cache.observeCodexApproval(4, 'item/tool/requestUserInput', turn, meta);
    await cache.observeCodexQuestions(turn, ['q'], meta);
  }
  expect(recorded).not.toHaveBeenCalled();
  expect(cache.list()).toMatchObject({ activeCount: 0, items: [] });
});

test('uses a generic title only on an approval metadata timeout and honors known mute signals', async () => {
  const cache = new RecentNotifications();
  const params = { threadId: 'abcdefgh-1234', title: 'private' };
  const timeout = async () => { throw new Error('Native read timed out. Please retry.'); };
  await cache.observeCodexApproval(1, 'execCommandApproval', params, timeout);
  await cache.observeCodexApproval(2, 'execCommandApproval', params, async () => undefined);
  await cache.observeCodexApproval(3, 'execCommandApproval', params, async () => { throw new Error('offline'); });
  await cache.observeCodexApproval(4, 'execCommandApproval', { ...params, thread: { source: { subAgent: 'guardian' } } }, timeout);
  await cache.observeCodexApproval(5, 'execCommandApproval', { ...params, suppressNotification: true }, timeout);
  await cache.observeCodexQuestions(params, ['q'], timeout);
  expect(cache.list()).toMatchObject({ activeCount: 1, items: [{ title: '会话 abcdefgh', revision: '1' }] });
});

test('announces each new async question to unwatched clients and drops answered questions from catch-up', async () => {
  const journal = new EventJournal();
  const cache = new RecentNotifications(undefined, undefined, item => journal.append({ type: 'notification.event', item }));
  const first = questionItemId('m', 0);
  const second = questionItemId('m', 1);
  const meta = vi.fn(async () => ({ id: 'a', title: 'Task' }));
  await cache.observeCodexQuestions(turn, [first, second, first], meta);
  expect(meta).toHaveBeenCalledTimes(1);
  const { entries } = journal.resume(journal.epoch, 0, new Set());
  expect(entries.map(entry => JSON.parse(entry.payload))).toMatchObject([first, second].map(revision => ({
    type: 'notification.event', item: { provider: 'codex', conversationId: 'a', kind: 'approval', revision, title: 'Task' },
  })));
  expect(cache.list().items.map(item => item.revision)).toEqual([first, second]);
  cache.resolveCodexQuestion('a', first);
  expect(cache.list().items.map(item => item.revision)).toEqual([second]);
});

test('a late metadata read cannot revive a resolved request, answered question or disconnected bridge', async () => {
  const recorded = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, recorded);
  const meta = async () => ({ id: 'a' });
  const pending = cache.observeCodexApproval('desktop:1', 'applyPatchApproval', turn, meta);
  const questions = cache.observeCodexQuestions(turn, ['first'], meta);
  cache.resolveCodexApproval('desktop:1');
  cache.resolveCodexQuestion('a', 'first');
  await Promise.all([pending, questions]);
  expect(recorded).not.toHaveBeenCalled();
  cache.observeBroadcast(frame('claude', 'finished'));
  await cache.observeCodexApproval(2, 'execCommandApproval', turn, meta);
  await cache.observeCodexQuestions(turn, ['second'], meta);
  const interrupted = cache.observeCodexApproval(3, 'applyPatchApproval', turn, meta);
  cache.resetCodexActivity();
  await interrupted;
  expect(cache.list()).toMatchObject({ activeCount: 0, items: [{ provider: 'claude' }] });
  expect(recorded).toHaveBeenCalledTimes(3);
});

test('dismiss clears main and child Antigravity side-chat notifications and records dismissed entries', () => {
  const dismissed = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, undefined, dismissed);
  cache.observeBroadcast({
    type: 'event',
    method: 'provider/antigravity/conversation/changed',
    params: { conversationId: 'main-1', title: '主对话', status: 'idle', completion: { revision: 'r1', outcome: 'finished' } },
  });
  cache.observeBroadcast({
    type: 'event',
    method: 'provider/antigravity/conversation/changed',
    params: { conversationId: 'side-1', parentId: 'main-1', parentTitle: '主对话', isSide: true, title: '侧边 · 查原因', status: 'idle', completion: { revision: 'r2', outcome: 'finished' } },
  });
  expect(cache.unreadItems()).toHaveLength(2);
  expect(cache.dismiss('antigravity', 'main-1')).toBe(true);
  expect(cache.unreadItems()).toHaveLength(0);
  expect(dismissed).toHaveBeenCalledWith(expect.objectContaining({ provider: 'antigravity', conversationId: 'main-1' }));
  expect(dismissed).toHaveBeenCalledWith(expect.objectContaining({ provider: 'antigravity', conversationId: 'side-1' }));
  expect(cache.list().dismissed.map(d => d.conversationId).sort()).toEqual(['main-1', 'side-1']);
});

test('announces Codex optionPicker, interactive tool/call, and Claude pending approvals', async () => {
  const recorded = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, recorded);
  const meta = async (id: string) => ({ id, name: 'Task' });
  await cache.observeCodexApproval('opt-1', 'item/tool/requestOptionPicker', { threadId: 'a', question: 'Pick one' }, meta);
  await cache.observeCodexApproval('dyn-1', 'item/tool/call', { threadId: 'a', tool: 'request_onboarding_input' }, meta);
  await cache.observeCodexApproval('dyn-ignored', 'item/tool/call', { threadId: 'a', tool: 'internal_sync' }, meta);
  cache.observeBroadcast(frame('claude', '', {
    status: 'waiting', completion: null, pendingApprovals: [{ id: 'tool-req-1', summary: 'Bash: rm -rf tmp' }],
  }));
  expect(cache.list().items.map(i => `${i.provider}:${i.kind}:${i.revision}`)).toEqual([
    'codex:approval:opt-1',
    'codex:approval:dyn-1',
    'claude:approval:tool-req-1',
  ]);
  cache.observeBroadcast(frame('claude', '', { status: 'running', completion: null, pendingApprovals: [] }));
  expect(cache.list().items.map(i => i.revision)).toEqual(['opt-1', 'dyn-1']);
});

test('EventJournal keeps only the newest account/rateLimits/updated per limitId so reconnect never replays stale quota', () => {
  const journal = new EventJournal();
  journal.append({ type: 'event', method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', primary: { usedPercent: 11 } } } });
  journal.append({ type: 'event', method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', primary: { usedPercent: 64 } } } });
  journal.append({ type: 'event', method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex_other', primary: { usedPercent: 18 } } } });
  const { entries } = journal.resume(journal.epoch, 0, new Set());
  const limits = entries.map(e => JSON.parse(e.payload).params.rateLimits);
  expect(limits).toEqual([
    { limitId: 'codex', primary: { usedPercent: 64 } },
    { limitId: 'codex_other', primary: { usedPercent: 18 } },
  ]);
});

test('tracks runningProviders including collab-muted runs while keeping completion notifications silent', () => {
  const recorded = vi.fn();
  const cache = new RecentNotifications(undefined, undefined, recorded);
  cache.seedRunning('antigravity', ['seeded-collab']);
  expect(cache.list().runningProviders).toEqual(['antigravity:seeded-collab']);
  expect(cache.list().activeCount).toBe(0);
  cache.observeBroadcast(frame('antigravity', '', {
    conversationId: 'collab-1',
    title: '[Claude | 论文对比模型预训练] 协作任务',
    status: 'running',
    completion: null,
    suppressNotification: true,
  }));
  expect(cache.list().runningProviders.sort()).toEqual(['antigravity:collab-1', 'antigravity:seeded-collab']);
  expect(cache.list().activeCount).toBe(0);
  cache.observeBroadcast(frame('antigravity', 'finished', {
    conversationId: 'collab-1',
    title: '[Claude | 论文对比模型预训练] 协作任务',
    status: 'idle',
    suppressNotification: true,
  }));
  expect(cache.list().runningProviders).toEqual(['antigravity:seeded-collab']);
  expect(recorded).not.toHaveBeenCalled();
  cache.forgetAntigravityConversation('seeded-collab');
  expect(cache.list().runningProviders).toEqual([]);
});
