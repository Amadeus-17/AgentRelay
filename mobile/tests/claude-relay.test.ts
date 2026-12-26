import { afterEach, test, vi } from 'vitest';
import { act } from 'react';
import { readFileSync } from 'node:fs';
import { withProbe } from './with-probe';
import { useClaudeConversation, useClaudeList } from '../src/claude';
import { useChatGptList } from '../src/chatgpt';
import type { CodexChannel } from '../src/codex-channel';
import { gateway, type ClaudeStatus, type ChatGptStatus } from '../src/gateway';
import assert from 'node:assert/strict';
import { claudeMessage, claudeRow, mergeClaudeHistory } from '../src/claude-model';
import type { ClaudeConversation } from '../src/gateway';

const row: ClaudeConversation = {
  id: 'session', title: '证明', project: { id: 'project', name: '数学', path: 'work', wslPath: '/home/work' },
  updatedAt: '2026-12-04T00:00:00Z', status: 'running',
};
test('a WSL thread retains its Claude identity, project and clock in the shared drawer', () => {
  const thread = claudeRow(row, 'gateway');
  assert.deepEqual(thread.ref, { gateway: 'gateway', provider: 'claude', conversationId: 'session' });
  assert.deepEqual([thread.agent, thread.title, thread.project, thread.state, thread.updatedAt],
    ['claude', '证明', '数学', 'running', Date.parse(row.updatedAt)]);
});
test('prepend overlaps once, reset a disjoint head and paginate again in order', () => {
  const items = (...ids: string[]) => ids.map(id => claudeMessage({ id, kind: 'assistant', createdAt: null, text: id }));
  const first = mergeClaudeHistory(items('3', '4'), items('1', '2', '3'), true);
  assert.deepEqual(first, items('1', '2', '3', '4'));
  assert.deepEqual(mergeClaudeHistory(first, items('4', '5'), false), items('1', '2', '3', '4', '5'));
  const head = mergeClaudeHistory(first, items('7', '8'), false);
  assert.deepEqual(mergeClaudeHistory(head, items('5', '6'), true), items('5', '6', '7', '8'));
});
test('retains thinking, tool details and assistant output', () => {
  const kinds = ['thinking', 'activity', 'assistant'] as const;
  const messages = kinds.map(kind => claudeMessage({ id: kind, text: kind, kind, createdAt: null, detailText: '参数' }));
  assert.deepEqual(messages.map(m => m.kind), kinds);
  assert.equal(messages[1].detailText, '参数');
});

vi.mock('../src/gateway', () => ({
  gateway: {
    getClaudeStatus: vi.fn(), listClaudeConversations: vi.fn(), readClaudeMessages: vi.fn(), stopClaude: vi.fn(),
    getChatGptStatus: vi.fn(), listChatGptConversations: vi.fn(),
  },
}));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks(); });
const channel = { subscribe: () => () => {} } as unknown as CodexChannel;
const claude: ClaudeStatus = { provider: 'claude', projects: [], models: [], efforts: [],
  commands: [{ command: '/compact', label: 'compact', kind: 'command', description: '压缩' }],
  capabilities: { list: true, history: true, send: true, interrupt: true } };
const chatgpt: ChatGptStatus = { provider: 'chatgpt', status: 'ready', currentModel: 'Auto', models: [],
  capabilities: { list: true, history: true, send: true, createConversation: true, modelSwitch: true } };
const unavailable: ChatGptStatus = { ...chatgpt, status: 'unavailable',
  capabilities: { list: false, history: false, send: false, createConversation: false, modelSwitch: false } };

test('Claude polls at 15s, tolerates two consecutive errors, resets on recovery and refreshes on foreground', async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  const status = vi.mocked(gateway.getClaudeStatus).mockResolvedValue(claude);
  const list = vi.mocked(gateway.listClaudeConversations).mockResolvedValue({ data: [row], nextCursor: null, provider: 'claude' });
  let view!: ReturnType<typeof useClaudeList>;
  function Probe() { view = useClaudeList(channel, 'host', true); return null; }
  const tick = (ms = 15_000) => act(() => vi.advanceTimersByTimeAsync(ms));
  await withProbe(Probe, async () => {
    assert.equal(view.status, claude);
    await tick(14_999);
    assert.equal(status.mock.calls.length, 1);
    status.mockRejectedValue(Error('timeout'));
    await tick(1);
    await tick();
    assert.equal(view.status, claude);
    assert.deepEqual(view.rows, [row]);
    status.mockResolvedValueOnce(claude);
    await tick();
    await tick();
    await tick();
    assert.equal(view.status, claude);
    await tick();
    assert.equal(view.status, undefined);
    assert.deepEqual(view.rows, [row]);
    doc.hidden = true;
    await tick();
    assert.equal(status.mock.calls.length, 7);
    doc.hidden = false;
    status.mockResolvedValue(claude);
    await act(async () => { doc.dispatchEvent(new Event('visibilitychange')); });
    assert.equal(view.status, claude);
    assert.equal(list.mock.calls.length, 2);
  });
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(status.mock.calls.length, 8);
});

test('ChatGPT keeps the last sidebar and status after list failures, counts errors and unavailable responses together', async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  const status = vi.mocked(gateway.getChatGptStatus).mockResolvedValue(chatgpt);
  const data = [{ ...row, active: true }];
  const list = vi.mocked(gateway.listChatGptConversations).mockResolvedValue({ provider: 'chatgpt', data, nextCursor: null });
  let view!: ReturnType<typeof useChatGptList>;
  function Probe() { view = useChatGptList(channel, 'host', true); return null; }
  const tick = (ms = 15_000) => act(() => vi.advanceTimersByTimeAsync(ms));
  await withProbe(Probe, async () => {
    assert.equal(view.status, chatgpt);
    list.mockRejectedValue(Error('sidebar unavailable'));
    await tick(14_999);
    assert.equal(status.mock.calls.length, 1);
    await tick(1);
    assert.equal(list.mock.calls.length, 2);
    assert.equal(view.status, chatgpt);
    assert.equal(view.rows, data);
    status.mockResolvedValueOnce(unavailable).mockRejectedValueOnce(Error('timeout'));
    await tick();
    await tick();
    assert.equal(view.status, chatgpt);
    await tick(); // ready, even though the next list read fails again
    assert.equal(view.status, chatgpt);
    status.mockRejectedValueOnce(Error('timeout')).mockResolvedValue(unavailable);
    await tick();
    await tick();
    assert.equal(view.status, chatgpt);
    await tick();
    assert.equal(view.status, unavailable);
    assert.equal(view.rows, data);
    doc.hidden = true;
    await tick();
    assert.equal(status.mock.calls.length, 8);
    doc.hidden = false;
    status.mockResolvedValue(chatgpt);
    await act(async () => { doc.dispatchEvent(new Event('visibilitychange')); });
    assert.equal(view.status, chatgpt);
    assert.equal(view.rows, data);
    status.mockRejectedValue(Error('timeout'));
    await tick();
    await tick();
    assert.equal(view.status, chatgpt);
    await tick();
    assert.equal(view.status, undefined);
  });
});

test('a first unavailable ChatGPT status is reported immediately without a sidebar read', async () => {
  vi.stubGlobal('document', new EventTarget());
  vi.mocked(gateway.getChatGptStatus).mockResolvedValue(unavailable);
  let view!: ReturnType<typeof useChatGptList>;
  function Probe() { view = useChatGptList(channel, 'host', true); return null; }
  await withProbe(Probe, async () => {
    assert.equal(view.status, unavailable);
    assert.equal(vi.mocked(gateway.listChatGptConversations).mock.calls.length, 0);
  });
});

test('external Claude runs stay read-only until the runner supplies a runId', async () => {
  const thread = claudeRow(row, 'host');
  const page = { provider: 'claude' as const, conversationId: row.id, items: [], nextCursor: null,
    status: 'running' as const, external: true, startedAt: row.updatedAt, model: null, usage: null };
  const history = vi.mocked(gateway.readClaudeMessages).mockResolvedValue(page);
  let view!: ReturnType<typeof useClaudeConversation>;
  function Probe() { view = useClaudeConversation(thread.ref, thread, true, claude, channel); return null; }
  await withProbe(Probe, async () => {
    assert.equal(view.chat.commands, claude.commands);
    assert.equal(view.chat.running, true);
    assert.equal(view.chat.capabilities.stop, false);
    assert.equal(view.chat.capabilities.send, false);
    assert.equal(view.chat.notice, '电脑端 Claude 正在运行，完成后会自动刷新并提醒。');
    view.actions.stop();
    assert.equal(vi.mocked(gateway.stopClaude).mock.calls.length, 0);
    assert.equal(await view.actions.send('no', 'idle'), false);
    history.mockResolvedValue({ ...page, external: false, runId: 'owned' });
    await act(async () => { view.actions.refresh!(); });
    assert.equal(view.chat.capabilities.stop, true);
    assert.equal(view.chat.capabilities.send, true);
  });
});

test('the Android chat frame allowlist admits native skill discovery and compaction', () => {
  const source = readFileSync(new URL('../android/app/src/main/java/local/deskduo/app/GatewayClientPlugin.kt', import.meta.url), 'utf8');
  const methods = /private val chatMethods = setOf\(([^)]+)\)/.exec(source)?.[1] ?? '';
  for (const name of ['skills/list', 'thread/compact/start']) assert.ok(methods.includes('"' + name + '"'));
});
