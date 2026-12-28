import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { antigravityRow, antigravitySendOptions, canContinueWait, useAntigravityConversation, useAntigravityList } from '../src/antigravity';
import type { CodexChannel } from '../src/codex-channel';
import { useCodexConversation } from '../src/codex-conversation';
import { gateway, type AntigravityHistory, type AntigravityPage, type AntigravityStatus } from '../src/gateway';
import { withProbe } from './with-probe';
import { isCompactCommand, useCodexCommands } from '../src/codex-commands';
import * as images from '../src/codex-images';
import { ChatActionError } from '../src/codex-channel';
import { act } from 'react';
import { ChatHistory } from '../src/ui/ChatHistory';
import { Children, createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Chat, QueuedList } from '../src/ui/Chat';
import { createCodexDrafts, openCodexDraft } from '../src/codex-drafts';
import { conversationKey, type ProviderId } from '../src/conversation-ref';

vi.mock('../src/gateway', async original => ({
  ...await original<typeof import('../src/gateway')>(),
  gateway: {
    readHistory: vi.fn(),
    getAntigravityStatus: vi.fn(), listAntigravityConversations: vi.fn(),
    readAntigravityMessages: vi.fn(), readAntigravityUsage: vi.fn(), sendAntigravityMessage: vi.fn(),
    getAntigravityControl: vi.fn(), submitAntigravityControl: vi.fn(), getAntigravityControlOperation: vi.fn(),
  },
}));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

const agents = ['codex', 'antigravity', 'claude', 'chatgpt'] as const;
function composerElement(agent: ProviderId, state: 'running' | 'idle' | 'waiting', online = true, send = false, submitted?: string[]) {
  const ref = { gateway: 'https://paired.test', conversationId: 'a', provider: agent };
  const element = createElement(Chat, {
    agents: [], onOpenDrawer() {}, onHome() {}, link: { phase: online ? 'connected' : 'connecting' },
    chat: {
      thread: { ref, agent, id: 'a', title: 'test', updatedAt: 0, state }, draft: 'follow-up',
      running: state === 'running', messages: [], requests: [], ready: true, showUsage: false,
      hasOlder: false, loading: false, loadingOlder: false,
      capabilities: { send, queue: false, steer: false, approve: false, stop: state === 'running' && !(send && agent === 'antigravity') },
    },
    actions: { loadOlder() {}, answer() {}, stop() {}, send(text, mode) { submitted?.push(text, mode); return false; }, async addImages() {} },
  });
  return element;
}

function composer(...args: Parameters<typeof composerElement>) {
  const element = composerElement(...args);
  if (!args[4]) return renderToStaticMarkup(element);

  // Capture the real handler before the server renderer strips DOM events.
  let click: (() => void) | undefined;
  function inspect(nodes: ReactNode) {
    Children.forEach(nodes, node => {
      if (!isValidElement<{ className?: string; onClick?: () => void; children?: ReactNode }>(node)) return;
      if (node.props.className === 'dd-send') click = node.props.onClick;
      else inspect(node.props.children);
    });
  }
  function Probe() {
    const conversation = Chat(element.props);
    const tree = conversation.type(conversation.props);
    inspect(tree);
    return tree;
  }
  const html = renderToStaticMarkup(createElement(Probe));
  assert.ok(click);
  click();
  return html;
}

test('direct submit clears immediately, shows a bubble and rolls back on rejection', async () => {
  const element = composerElement('codex', 'idle', true, true);
  const restored: string[] = [];
  const request = Promise.withResolvers<boolean>();
  element.props.actions.send = () => request.promise;
  element.props.actions.draftChanged = text => restored.push(text);
  let click!: () => void;
  let value = '';
  let messages = element.props.chat.messages;
  function inspect(nodes: ReactNode) {
    Children.forEach(nodes, node => {
      if (!isValidElement<{ className?: string; onClick?: () => void; children?: ReactNode; value?: string; messages?: typeof messages }>(node)) return;
      if (node.props.className === 'dd-send') click = node.props.onClick!;
      else if (node.type === 'textarea') value = node.props.value!;
      else if (node.type === ChatHistory) messages = node.props.messages!;
      else inspect(node.props.children);
    });
  }
  // Render the real hooks without mounting the virtualized history or any DOM nodes.
  function Probe() {
    const conversation = Chat(element.props);
    inspect(conversation.type(conversation.props));
    return null;
  }
  await withProbe(Probe, async root => {
    assert.equal(value, 'follow-up');
    await act(() => click());
    assert.equal(value, '');
    assert.deepEqual(restored, []);
    assert.equal(messages.length, 1);
    assert.match(messages[0].key, /^optimistic:/);
    assert.equal(messages[0].kind, 'user');
    assert.equal(messages[0].text, 'follow-up');
    await act(async () => request.reject(new Error('offline')));
    assert.equal(value, 'follow-up');
    assert.deepEqual(restored, ['follow-up']);
    assert.equal(messages.length, 0);

    element.props.actions.send = async () => true;
    const previous = { key: 'previous', kind: 'user' as const, text: 'follow-up' };
    element.props.chat.messages = [previous];
    await act(() => root.render(createElement(Probe)));
    await act(() => click());
    assert.equal(value, '');
    assert.equal(messages.length, 2);
    assert.match(messages[1].key, /^optimistic:/);
    element.props.chat.messages = [previous, { ...previous, key: 'confirmed', text: ' follow-up ' }];
    await act(() => root.render(createElement(Probe)));
    assert.deepEqual(messages.map(message => message.key), ['previous', 'confirmed']);
  });
});

test('image send hides the preview immediately and restores it with newer text on rejection', async () => {
  const { props } = composerElement('antigravity', 'idle', true, true);
  props.chat.imageOrigin = 'https://paired.test';
  props.chat.draftImages = [{ id: 'photo', name: 'photo.jpg', size: 123 }];
  const request = Promise.withResolvers<boolean>();
  props.actions.send = () => request.promise;
  let value = '';
  let preview = false;
  let messages = props.chat.messages;
  let click!: () => void;
  let type!: (event: { currentTarget: { value: string } }) => void;
  function Probe() {
    preview = false;
    const conversation = Chat(props);
    walk(conversation.type(conversation.props), (kind, fields) => {
      if (kind === ChatHistory) messages = fields.messages;
      if (fields.className === 'dd-draft-images') preview = true;
      if (fields.className === 'dd-send') click = fields.onClick;
      if (kind === 'textarea') { value = fields.value; type = fields.onChange; }
    });
    return null;
  }
  await withProbe(Probe, async () => {
    assert.ok(preview);
    await act(() => click());
    assert.equal(value, '');
    assert.equal(preview, false);
    assert.equal(messages[0].text, 'follow-up\n[图片 ×1]');
    await act(() => type({ currentTarget: { value: 'new' } }));
    await act(async () => request.reject(new Error('offline')));
    assert.equal(value, 'follow-up\nnew');
    assert.ok(preview);
    assert.equal(messages.length, 0);
  });
});

test('receipt-driven steer suppresses draft echoes until failure', async () => {
  const { props } = composerElement('antigravity', 'running', true, true);
  props.chat.capabilities.steer = true;
  props.actions.send = async () => { props.chat.working = true; return false; };
  let value = '';
  let messages = props.chat.messages;
  let click!: () => void;
  function Probe() {
    const conversation = Chat(props);
    walk(conversation.type(conversation.props), (kind, fields) => {
      if (kind === ChatHistory) messages = fields.messages;
      if (fields.className === 'dd-send') click = fields.onClick;
      if (kind === 'textarea') { assert.equal(fields.disabled, false); value = fields.value; }
    });
    return null;
  }
  await withProbe(Probe, async root => {
    await act(() => click());
    for (const draft of ['', 'follow-up']) {
      props.chat.draft = draft;
      await act(() => root.render(createElement(Probe)));
      assert.equal(value, '');
      assert.equal(messages.length, 1);
    }
    props.chat.working = false;
    await act(() => root.render(createElement(Probe)));
    assert.equal(value, 'follow-up');
    assert.equal(messages.length, 0);
  });
});

test('running chats support typing and staging images without enabling an unauthorized send', () => {
  for (const agent of agents) {
    assert.match(composer(agent, 'waiting'), /等待桌面处理中，可先输入草稿/);
    const html = composer(agent, 'running');
    assert.match(html, /<textarea[^>]*运行中可先输入草稿[^>]*>follow-up/);
    assert.doesNotMatch(html, /<textarea[^>]*disabled|dd-attach-image[^>]*disabled/);
    assert.match(html, /type="file" accept="image\/\*"/);
    assert.match(html, /class="dd-send"[^>]*disabled/);
  }
  assert.match(composer('claude', 'idle', false), /连接恢复中，可先输入草稿/);
  assert.match(composer('chatgpt', 'idle'), /<textarea[^>]*disabled/);
});

test('direct running sends use idle mode even without a stop action', () => {
  for (const agent of ['claude', 'antigravity'] as const) {
    const submitted: string[] = [];
    const html = composer(agent, 'running', true, true, submitted);
    assert.match(html, agent === 'claude' ? /输入后发送将终止当前轮/ : /等待中，可直接输入/);
    assert.match(html, /class="dd-send" aria-label="(打断并发送|发送并继续)" data-ready="true"/);
    assert.doesNotMatch(html, /class="dd-send"[^>]*disabled/);
    assert.deepEqual(submitted, ['follow-up', 'idle']);
  }
});

test.each(['send', 'steer', 'queue', 'interrupt', 'stop'])('running composer routes %s to exactly one action with a draft', async choice => {
  const sent: string[] = [];
  const { props } = composerElement('codex', 'running', true, true, sent);
  Object.assign(props.chat.capabilities, { queue: true, steer: true });
  props.actions.interruptAndSend = async text => { sent.push(text, 'interrupt'); };
  props.actions.stop = () => sent.push('stop');
  const buttons = new Map<string, Record<string, any>>();
  let placeholder = '';
  function Probe() {
    buttons.clear();
    const conversation = Chat(props);
    walk(conversation.type(conversation.props), (kind, fields) => {
      if (kind === 'textarea') placeholder = fields.placeholder;
      if (kind !== 'button') return;
      if (fields.className === 'dd-send') buttons.set('send', fields);
      if (fields.className === 'dd-chip') {
        const tone = fields['data-tone'];
        buttons.set(tone === 'primary' ? 'steer' : tone ?? 'queue', fields);
      }
    });
    return null;
  }
  await withProbe(Probe, async () => {
    assert.equal(placeholder, '运行中，直接发送将立即插话，或点上方「排队」/「打断并发送」…');
    assert.equal(buttons.get('send')!['aria-label'], '立即引导');
    assert.ok(Children.toArray(buttons.get('steer')!.children).includes('立即插话'));
    assert.equal(buttons.get('interrupt')!.children, '打断并发送');
    assert.ok(!buttons.get(choice)!.disabled);
    await act(async () => { buttons.get(choice)!.onClick(); });
    if (choice === 'stop') {
      assert.deepEqual(sent, []);
      assert.equal(buttons.get(choice)!['aria-label'], '确认停止');
      await act(() => buttons.get(choice)!.onClick());
      assert.deepEqual(sent, ['stop']);
    } else assert.deepEqual(sent, ['follow-up', choice === 'send' ? 'steer' : choice]);
  });
});

test('a blocked steer does not silently fall back to the enabled queue', async () => {
  const sent: string[] = [];
  const { props } = composerElement('antigravity', 'running', true, true, sent);
  Object.assign(props.chat.capabilities, { queue: true, steer: true });
  props.chat.steerLabel = '下一步引导';
  props.chat.working = true;
  props.actions.interruptAndSend = async text => { sent.push(text); };
  let primary!: Record<string, any>, interrupt!: Record<string, any>, queue!: Record<string, any>;
  function Probe() {
    const conversation = Chat(props);
    walk(conversation.type(conversation.props), (_, fields) => {
      if (fields.className === 'dd-send') primary = fields;
      if (fields['data-tone'] === 'interrupt') interrupt = fields;
      if (fields.className === 'dd-chip' && !fields['data-tone']) queue = fields;
    });
    return null;
  }
  await withProbe(Probe, async () => {
    assert.equal(primary['aria-label'], '下一步引导');
    assert.ok(primary.disabled && interrupt.disabled && !queue.disabled);
    await act(() => { primary.onClick(); interrupt.onClick(); });
    assert.deepEqual(sent, []);
    await act(async () => { queue.onClick(); });
    assert.deepEqual(sent, ['follow-up', 'queue']);
  });
});

test('interrupt rejection restores the submitted message and any later edits', async () => {
  const { props } = composerElement('codex', 'running', true, true);
  const request = Promise.withResolvers<void>();
  props.actions.interruptAndSend = () => request.promise;
  props.actions.draftChanged = text => { props.chat.draft = text; };
  let input!: Record<string, any>, interrupt!: () => void, error = '';
  function Probe() {
    const conversation = Chat(props);
    walk(conversation.type(conversation.props), (kind, fields) => {
      if (kind === 'textarea') input = fields;
      if (fields['data-tone'] === 'interrupt') interrupt = fields.onClick;
      if (fields.role === 'alert') error = fields.children;
    });
    return null;
  }
  await withProbe(Probe, async () => {
    await act(() => interrupt());
    await act(() => input.onChange({ currentTarget: { value: 'newer' } }));
    await act(async () => request.reject(new Error('等待停止超时')));
    assert.equal(input.value, 'follow-up\nnewer');
    assert.equal(props.chat.draft, input.value);
    assert.match(error, /等待停止超时/);
  });
});

test('drafts survive reopening and an earlier confirmation cannot erase a new edit', () => {
  let saved = '';
  const storage = { setItem(_key: string, data: string) { saved = data; }, getItem: () => saved, removeItem() { saved = ''; } };
  const store = createCodexDrafts(storage);
  for (const agent of agents) {
    const draft = store.open('gateway', 'a', agent);
    draft.edit('first');
    const action = draft.begin('first')!;
    draft.edit('follow-up ' + agent);
    action.confirmed();
    action.finish();
  }
  for (const agent of agents) {
    const reopened = createCodexDrafts(storage).open('gateway', 'a', agent);
    assert.equal(reopened.get().text, 'follow-up ' + agent);
  }
});

test('empty running composer cannot stop, and the status chip requires two clicks', async () => {
  const element = composerElement('codex', 'running', true, true);
  element.props.chat.draft = '';
  let stops = 0;
  element.props.actions.stop = () => { stops++; };
  type Button = { className?: string; disabled?: boolean; children?: ReactNode; onClick: () => void;
    'aria-label'?: string; 'data-tone'?: string; 'data-confirm'?: boolean };
  let send!: Button;
  let stop!: Button;
  function inspect(nodes: ReactNode, inActions = false) {
    Children.forEach(nodes, node => {
      if (!isValidElement<Button>(node)) return;
      const props = node.props;
      if (props.className === 'dd-send') send = props;
      else if (inActions && props['data-tone'] === 'stop') stop = props;
      else inspect(props.children, inActions || props.className === 'dd-run-actions');
    });
  }
  function Probe() {
    const conversation = Chat(element.props);
    inspect(conversation.type(conversation.props));
    return null;
  }
  await withProbe(Probe, async () => {
    assert.equal(send.disabled, true);
    assert.equal(send['aria-label'], '发送');
    await act(() => send.onClick());
    assert.equal(stops, 0);
    await act(() => stop.onClick());
    assert.equal(stops, 0);
    assert.equal(stop['data-confirm'], true);
    assert.equal(stop['aria-label'], '确认停止');
    assert.ok(Children.toArray(stop.children).includes('确认停止？'));
    await act(() => stop.onClick());
    assert.equal(stops, 1);
    assert.equal(stop['data-confirm'], false);
  });
});

test('queue clears before acknowledgement, accepts another draft and restores a rejected one', async () => {
  const { props } = composerElement('antigravity', 'running', true, true);
  props.chat.capabilities.queue = true;
  props.chat.queuedMessages = [{ id: 'existing', text: 'old', status: 'queued' }];
  const first = Promise.withResolvers<boolean>();
  const request = Promise.withResolvers<boolean>();
  let rows: { id: string; text: string }[] = [];
  props.chat.working = true;
  const sent: string[] = [];
  props.actions.send = (text, mode) => { sent.push(text, mode); return sent.length === 2 ? first.promise : request.promise; };
  const drafts: string[] = [];
  props.actions.draftChanged = text => drafts.push(text);
  let value = '';
  let click!: () => void;
  let type!: (event: { currentTarget: { value: string } }) => void;
  function Probe() {
    const conversation = Chat(props);
    walk(conversation.type(conversation.props), (kind, fields) => {
      if (kind === QueuedList) rows = fields.items;
      if (fields.className === 'dd-send') {
        assert.ok(!fields.disabled || !value);
        if (value) assert.equal(fields['aria-label'], '排队发送');
        click = fields.onClick;
      }
      if (kind === 'textarea') { value = fields.value; type = fields.onChange; }
    });
    return null;
  }
  await withProbe(Probe, async root => {
    await act(() => click());
    assert.equal(value, '');
    assert.deepEqual(drafts, ['']);
    assert.match(rows[1].id, /^optimistic-queue:/);
    await act(() => type({ currentTarget: { value: 'another' } }));
    await act(() => click());
    assert.equal(value, '');
    assert.deepEqual(rows.map(row => row.text), ['old', 'follow-up', 'another']);
    assert.deepEqual(sent, ['follow-up', 'queue']);
    props.chat.queuedMessages!.push({ id: 'real', text: 'follow-up', status: 'queued' });
    await act(() => root.render(createElement(Probe)));
    assert.deepEqual(rows.map(row => row.text), ['old', 'follow-up', 'another']);
    await act(async () => first.resolve(true));
    assert.deepEqual(rows.map(row => row.text), ['old', 'follow-up', 'another']);
    assert.deepEqual(sent, ['follow-up', 'queue', 'another', 'queue']);
    await act(async () => request.reject(new Error('offline')));
    assert.deepEqual(rows.map(row => row.id), ['existing', 'real']);
    assert.equal(value, 'another');
    assert.equal(drafts.at(-1), value);
  });
});

function walk(nodes: ReactNode, visit: (kind: unknown, fields: Record<string, any>) => void) {
  Children.forEach(nodes, node => {
    if (!isValidElement<Record<string, any>>(node)) return;
    visit(node.type, node.props);
    walk(node.props.children, visit);
  });
}

const channel = { subscribe: () => () => {} } as unknown as CodexChannel;

function runningCodex() {
  const threadId = crypto.randomUUID();
  let activeTurnId: string | null = 'current';
  let connected = true;
  let receive!: Parameters<CodexChannel['subscribe']>[0];
  const stop = Promise.withResolvers<void>();
  vi.mocked(gateway.readHistory).mockImplementation(async () => ({ activeTurnId, items: [], nextCursor: null, turns: [] }));
  const rpc = vi.fn(async (method: string, _params: Record<string, unknown>, _write?: boolean) => {
    if (method === 'thread/queue/list') return { data: [] };
    if (method === 'thread/resume') return { thread: { id: threadId } };
    if (method === 'turn/interrupt') return stop.promise;
    if (method === 'turn/start') return { turn: { id: 'next' } };
    if (method === 'turn/steer' || method === 'thread/queue/add') return {};
    throw Error(method);
  });
  const source = { isLive: () => true, rpc, subscribe(listener: typeof receive) { receive = listener; return () => {}; } } as unknown as CodexChannel;
  let view!: ReturnType<typeof useCodexConversation>;
  function Probe() {
    view = useCodexConversation({ id: threadId }, source, connected, { origin: 'host', writable: true,
      nextTurnSettings: { model: 'selected', effort: 'high' } });
    return null;
  }
  return { Probe, threadId, stop, view: () => view, disconnect: () => { connected = false; },
    epoch: (epoch: string) => receive({ type: 'server.request.snapshot', requests: [], epoch }),
    writes: () => rpc.mock.calls.filter(row => row[2]).map(([method, params]) => ({ method, params })),
    finish(turn: string | null = null, live = true) {
      activeTurnId = turn;
      if (live) receive({ type: 'event', method: turn ? 'turn/started' : 'turn/completed',
        params: { threadId, turn: { id: turn ?? 'current', items: [] } } });
    } };
}

test('Codex running steer targets the current turn and queue uses a separate native write', async () => {
  const { Probe, view, threadId, writes } = runningCodex();
  await withProbe(Probe, async () => {
    await act(() => view().send('now', 'steer'));
    await act(() => view().send('later', 'queue'));
    const calls = writes();
    assert.deepEqual(calls.map(row => row.method), ['turn/steer', 'thread/queue/add']);
    assert.equal(calls[0].params.expectedTurnId, 'current');
    assert.equal(calls[0].params.threadId, threadId);
    assert.ok(!('expectedTurnId' in calls[1].params));
    assert.ok(calls.every(({ params }) => !('model' in params) && !('effort' in params)));
  });
});

test.each(['live', 'poll', 'early-event'])('Codex interrupts once and starts with the original settings after idle via %s', async path => {
  vi.useFakeTimers();
  const { Probe, view, threadId, stop, finish, writes } = runningCodex();
  await withProbe(Probe, async () => {
    let sending!: Promise<void>;
    await act(async () => { sending = view().interruptAndSend('follow-up'); });
    assert.equal(view().draft, 'follow-up');
    assert.equal(view().working, true);
    assert.deepEqual(writes(), [{ method: 'turn/interrupt', params: { threadId, turnId: 'current' } }]);
    if (path === 'early-event') await act(() => finish());
    else await act(async () => stop.resolve());
    await act(() => vi.advanceTimersByTimeAsync(200));
    assert.equal(writes().length, 1);
    if (path === 'early-event') await act(async () => stop.resolve());
    else await act(() => finish(null, path === 'live'));
    await act(() => vi.advanceTimersByTimeAsync(600));
    await sending;
    assert.deepEqual(writes().map(row => row.method), ['turn/interrupt', 'turn/start']);
    const params = writes()[1].params;
    assert.equal(params.threadId, threadId);
    assert.deepEqual(params.input, [{ type: 'text', text: 'follow-up', text_elements: [] }]);
    assert.equal(params.model, 'selected');
    assert.equal(params.effort, 'high');
    assert.equal(view().turnId, 'next');
    assert.equal(view().draft, '');
    assert.equal(view().working, false);
  });
});

test.each(['timeout', 'late-receipt', 'failed', 'uncertain', 'replaced', 'disconnect', 'restart'])(
  'Codex retains the draft and never starts a turn after %s', async reason => {
    vi.useFakeTimers();
    const { Probe, view, stop, finish, writes, disconnect, epoch } = runningCodex();
    await withProbe(Probe, async root => {
      if (reason === 'restart') await act(() => epoch('before'));
      let sending!: Promise<void>;
      await act(async () => { sending = view().interruptAndSend('keep this'); });
      await act(async () => {
        if (reason === 'uncertain' || reason === 'failed') stop.reject(new ChatActionError('停止失败', reason === 'uncertain'));
        else if (reason !== 'late-receipt') stop.resolve();
        if (reason === 'replaced') finish('someone-else');
        if (reason === 'restart') { epoch('after'); finish(); }
        if (reason === 'disconnect') { disconnect(); root.render(createElement(Probe)); }
      });
      await act(() => vi.advanceTimersByTimeAsync(6200));
      await sending;
      assert.equal(view().draft, 'keep this');
      assert.equal(view().working, false);
      assert.equal(view().uncertain, reason === 'uncertain');
      assert.match(view().actionError, /等待停止超时|停止失败|新轮次|连接或对话已变化/);
      if (reason === 'timeout' || reason === 'late-receipt') {
        await act(async () => { stop.resolve(); finish(); await vi.advanceTimersByTimeAsync(1000); });
      }
      assert.deepEqual(writes().map(row => row.method), ['turn/interrupt']);
    });
  });

const clearLabel = '电脑已显示，清空草稿';
const keepLabel = '电脑未显示，保留草稿';

for (const agent of ['codex', 'antigravity'] as const) {
  test.each([true, false])(`${agent} confirms an uncertain draft with clearDraft=%s`, async clear => {
    const { props } = composerElement(agent, 'idle', true, true);
    const { thread } = props.chat;
    thread.id = thread.ref.conversationId = crypto.randomUUID();
    const origin = thread.ref.gateway;
    const draft = openCodexDraft(origin, thread.id, agent);
    const photo = { id: 'photo', name: 'photo.jpg', size: 12 };
    draft.addImages([photo]);
    const action = draft.begin('follow-up')!;
    action.uncertain();
    action.finish();
    const calls: Array<boolean | undefined> = [];
    const buttons = new Map<string, () => void>();
    let value = '';
    function Probe() {
      const state = agent === 'codex'
        ? useCodexConversation(thread, channel, false, { origin })
        : useAntigravityConversation(thread.ref, thread, false, undefined, channel);
      const chat = 'chat' in state ? state.chat : state;
      const actions = 'actions' in state ? state.actions : state;
      const conversation = Chat({ ...props,
        chat: { ...props.chat, draft: chat.draft, draftImages: chat.draftImages, uncertain: chat.uncertain },
        actions: { ...props.actions, acknowledgeDraft(flag) { calls.push(flag); actions.acknowledgeDraft!(flag); } },
      });
      buttons.clear();
      walk(conversation.type(conversation.props), (kind, fields) => {
        if (kind === 'button' && !fields.disabled && typeof fields.children === 'string') buttons.set(fields.children, fields.onClick);
        if (kind === 'textarea') value = fields.value;
      });
      return null;
    }
    await withProbe(Probe, async () => {
      assert.equal(value, 'follow-up');
      assert.ok(buttons.has(clearLabel) && buttons.has(keepLabel));
      assert.ok(!buttons.has('我已在电脑上核对'));
      await act(() => buttons.get(clear ? clearLabel : keepLabel)!());
      assert.deepEqual(calls, [clear]);
      assert.equal(value, clear ? '' : 'follow-up');
      assert.equal(draft.get().text, value);
      assert.deepEqual(draft.get().images, clear ? [] : [photo]);
      assert.equal(draft.get().uncertain, false);
      assert.ok(!buttons.has(clearLabel) && !buttons.has(keepLabel));
    });
  });
}

test('an empty uncertain draft and an Antigravity introduction keep their single actions', () => {
  const { props } = composerElement('antigravity', 'idle');
  props.chat.uncertain = true;
  props.actions.acknowledgeDraft = () => {};
  const intro = renderToStaticMarkup(createElement(Chat, { ...props, intro: 'new' }));
  assert.match(intro, /清除重开/);
  props.chat.draft = '';
  const empty = renderToStaticMarkup(createElement(Chat, props));
  assert.match(empty, /我已在电脑上核对/);
  assert.doesNotMatch(intro + empty, /电脑已显示|电脑未显示/);
});

function antigravityFixture() {
  const { props } = composerElement('antigravity', 'idle', true, true);
  const { thread } = props.chat;
  const ref = thread.ref;
  const conversationId = thread.id = ref.conversationId = crypto.randomUUID();
  const draft = openCodexDraft(ref.gateway, conversationId, 'antigravity');
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
  vi.stubGlobal('document', { hidden: false });
  const status: AntigravityStatus = { provider: 'antigravity', status: 'ready', capabilities: {
    list: true, history: true, send: true, steer: false, stop: false,
  } };
  const page: AntigravityHistory = { provider: 'antigravity', conversationId, status: 'idle', revision: 'r',
    canSteer: false, items: [], nextCursor: null };
  vi.mocked(gateway.readAntigravityMessages).mockResolvedValue(page);
  let view!: ReturnType<typeof useAntigravityConversation>;
  let value = '';
  let connected = true;
  let interrupt: (() => void) | undefined;
  function Probe() {
    view = useAntigravityConversation(ref, thread, connected, status, channel);
    const conversation = Chat({ ...props, ...view });
    interrupt = undefined;
    walk(conversation.type(conversation.props), (kind, fields) => {
      if (kind === 'textarea') value = fields.value;
      if (fields['data-tone'] === 'interrupt' && !fields.disabled) interrupt = fields.onClick;
    });
    return null;
  }
  return { Probe, status, page, draft, saved, ref, view: () => view, value: () => value,
    interrupt: () => { assert.ok(interrupt); interrupt(); }, disconnect: () => { connected = false; },
    refresh: () => act(async () => { view.actions.refresh!(); }) };
}

function interruptibleAntigravity(modelRoute: boolean) {
  const fixture = antigravityFixture();
  const { status, page, draft } = fixture;
  draft.edit('follow-up');
  Object.assign(status.capabilities, { stop: true, conversationControl: true, setModel: modelRoute });
  Object.assign(page, { status: 'running', canQueue: true });
  const model = { id: 'selected', label: 'Model' };
  const snapshot = { provider: 'antigravity' as const, conversationId: page.conversationId, revision: 'r',
    stateVersion: 'running-version', models: [model], currentModel: model, requests: [], canStop: true, runState: 'running' as const };
  const control = vi.mocked(gateway.getAntigravityControl).mockResolvedValue(snapshot);
  const submit = vi.mocked(gateway.submitAntigravityControl).mockImplementation(async ({ action, opId, conversationId }) =>
    ({ provider: 'antigravity', action, opId, conversationId, status: action === 'stop' ? 'pending' : 'applied' }));
  const send = vi.mocked(gateway.sendAntigravityMessage).mockImplementation(async ({ mode, opId, conversationId }) =>
    ({ provider: 'antigravity', opId, mode, conversationId, status: 'applied' }));
  const poll = vi.mocked(gateway.getAntigravityControlOperation);
  let result: 'accepted' | 'applied' | 'failed' | 'state_changed' = 'accepted';
  poll.mockImplementation(async ({ action, opId, conversationId }) =>
    ({ provider: 'antigravity', action, opId, conversationId, status: result }));
  return { ...fixture, control, submit, poll, send, receipt(next: typeof result) { result = next; },
    idle() {
      vi.mocked(gateway.readAntigravityMessages).mockResolvedValue({ ...page, status: 'idle', revision: 'idle-revision' });
      control.mockResolvedValue({ ...snapshot, runState: 'idle', canStop: false, stateVersion: 'idle-version', revision: 'idle-revision' });
    } };
}

test.each([true, false])('Antigravity stops once, waits for applied and uses the fresh idle route (model=%s)', async model => {
  vi.useFakeTimers();
  const { Probe, ref, interrupt, receipt, idle, poll, submit, send, view, draft, value } = interruptibleAntigravity(model);
  await withProbe(Probe, async () => {
    const id = ref.conversationId;
    assert.equal(view().chat.stopLabel, '立即停止');
    await act(async () => interrupt());
    const stop = submit.mock.calls[0][0];
    assert.equal(stop.action, 'stop');
    assert.equal(stop.stateVersion, 'running-version');
    assert.equal(stop.conversationId, id);
    assert.equal(draft.get().text, 'follow-up');
    assert.equal(value(), '');
    await act(() => vi.advanceTimersByTimeAsync(500));
    assert.equal(poll.mock.calls[0][0].opId, stop.opId);
    assert.equal(submit.mock.calls.length, 1);
    assert.equal(send.mock.calls.length, 0);
    idle();
    receipt('applied');
    await act(() => vi.advanceTimersByTimeAsync(500));
    await act(() => vi.advanceTimersByTimeAsync(200));
    const writes = [...submit.mock.calls, ...send.mock.calls].map(call => call[0]);
    assert.equal(writes.length, 2);
    const next = writes[1];
    assert.equal(next.conversationId, id);
    assert.notEqual(next.opId, stop.opId);
    assert.equal(next.revision, 'idle-revision');
    assert.equal(next.text, 'follow-up');
    if (model) {
      assert.equal(next.action, 'send_model');
      assert.equal(next.model, 'selected');
      assert.equal(next.stateVersion, 'idle-version');
    } else assert.equal(next.mode, 'idle');
    assert.equal(draft.get().text, '');
    assert.equal(view().chat.working, false);
    assert.equal(view().actions.interruptAndSend, undefined);
  });
});

test.each(['failed', 'state_changed', 'timeout', 'no-idle', 'disconnect'] as const)(
  'Antigravity keeps the prompt on %s and never sends after a late stop', async reason => {
    vi.useFakeTimers();
    const { Probe, interrupt, receipt, idle, submit, send, value, draft, view, disconnect } = interruptibleAntigravity(true);
    await withProbe(Probe, async root => {
      await act(async () => interrupt());
      if (reason === 'disconnect') {
        disconnect();
        await act(() => root.render(createElement(Probe)));
      } else if (reason !== 'timeout') receipt(reason === 'no-idle' ? 'applied' : reason);
      await act(() => vi.advanceTimersByTimeAsync(600));
      await act(() => vi.advanceTimersByTimeAsync(5600));
      assert.equal(draft.get().text, 'follow-up');
      assert.equal(value(), 'follow-up');
      assert.match(view().chat.notice!, /停止未成功|等待停止超时|连接或对话已切换/);
      idle();
      receipt('applied');
      await act(() => vi.advanceTimersByTimeAsync(4000));
      assert.equal(submit.mock.calls.length, 1);
      assert.equal(send.mock.calls.length, 0);
      assert.equal(draft.get().text, 'follow-up');
    });
  });

test('side events update both the list and the open pane immediately, even during a stale refresh', async () => {
  const { ref, status, page } = antigravityFixture();
  const updatedAt = '2026-01-01T00:00:00Z';
  const side = { id: 'side', title: '问题', status: 'idle' as const, updatedAt, hasHistory: true };
  const sibling = { ...side, id: 'sibling' };
  const parent = { id: ref.conversationId, title: '主对话', updatedAt, status: 'idle' as const, revision: null,
    canSteer: false, project: { id: 'p', name: 'Demo' }, sideConversations: [side, sibling] };
  page.sideContext = { isSide: false, sideConversations: parent.sideConversations };
  const snapshot: AntigravityPage = { provider: 'antigravity', data: [parent], nextCursor: null };
  vi.mocked(gateway.getAntigravityStatus).mockResolvedValue(status);
  const fetchList = vi.mocked(gateway.listAntigravityConversations).mockResolvedValue(snapshot);
  const listeners = new Set<Parameters<CodexChannel['subscribe']>[0]>();
  const source = { subscribe(listener, provider) {
    assert.equal(provider, 'antigravity');
    listeners.add(listener);
    return () => listeners.delete(listener);
  } } as CodexChannel;
  const at = '2026-01-01T00:01:00Z';
  const emit = (conversationId: string, status: string) => act(() => {
    for (const listener of listeners) listener({ type: 'event', method: 'provider/antigravity/conversation/changed',
      params: { provider: 'antigravity', conversationId, status, revision: 'r', canSteer: false,
        runtime: { lastEvent: { kind: 'step', at } }, ...(conversationId !== parent.id
          ? { isSide: true, parentId: parent.id, title: '侧边 · 问题', historyChanged: true } : {}) } });
  });
  let list!: ReturnType<typeof useAntigravityList>;
  let view!: ReturnType<typeof useAntigravityConversation>;
  function Probe() {
    list = useAntigravityList(source, ref.gateway, true);
    const thread = antigravityRow(list.rows[0] ?? parent, ref.gateway);
    view = useAntigravityConversation(ref, thread, true, status, source);
    return null;
  }
  vi.useFakeTimers();
  try {
    await withProbe(Probe, async () => {
      assert.equal(list.rows[0].sideConversations?.[0].status, 'idle');
      const pending = Promise.withResolvers<AntigravityPage>();
      const history = Promise.withResolvers<AntigravityHistory>();
      fetchList.mockReturnValueOnce(pending.promise);
      vi.mocked(gateway.readAntigravityMessages).mockReturnValueOnce(history.promise);
      await act(() => { list.refresh(); view.actions.refresh!(); });
      await emit(side.id, 'running');
      const running = { ...side, status: 'running', updatedAt: at };
      assert.deepEqual(list.rows[0], { ...parent, sideConversations: [running, sibling] });
      assert.deepEqual(view.chat.sidePane?.items, [running, sibling]);
      assert.equal(view.chat.running, false);
      await act(async () => { pending.resolve(snapshot); history.resolve(page); });
      assert.deepEqual(list.rows[0].sideConversations, [running, sibling]);
      assert.deepEqual(view.chat.sidePane?.items, [running, sibling]);
      await emit(side.id, 'waiting');
      assert.equal(list.rows[0].sideConversations?.[0].status, 'waiting');
      await emit(side.id, 'unknown');
      assert.equal(list.rows[0].sideConversations?.[0].status, 'idle');
      await emit(parent.id, 'running');
      assert.equal(list.rows[0].status, 'running');
      await act(() => vi.advanceTimersByTimeAsync(100));
      assert.equal(fetchList.mock.calls.length, 2);

      const added = { ...side, id: 'new', status: 'running' as const };
      const sideConversations = [added, side, sibling];
      page.sideContext = { isSide: false, sideConversations };
      fetchList.mockResolvedValue({ ...snapshot, data: [{ ...parent, sideConversations }] });
      await emit(added.id, 'running');
      await act(() => vi.advanceTimersByTimeAsync(100));
      assert.equal(fetchList.mock.calls.length, 3);
      assert.deepEqual(list.rows[0].sideConversations?.[0], added);
      assert.deepEqual(view.chat.sidePane?.items[0], added);
    });
  } finally { vi.useRealTimers(); }
});

test('the side switch shows activity and its picker marks running and waiting chats separately', async () => {
  const { props } = composerElement('antigravity', 'idle');
  const side = { id: 'one', title: '问题', status: 'running' as const, updatedAt: new Date().toISOString(), hasHistory: true };
  props.chat.sidePane = { isSide: false, items: [side, { ...side, id: 'two', status: 'waiting' }] };
  const options = { ...props, onSwitchConversation() {} };
  const html = renderToStaticMarkup(createElement(Chat, options));
  assert.match(html, /class="dd-side-toggle" data-running="true"[^>]*><span class="dd-dot" data-state="running"><\/span>侧边 \(2\)/);
  let open!: () => void;
  const labels: ReactNode[] = [];
  function Probe() {
    const conversation = Chat(options);
    labels.length = 0;
    walk(conversation.type(conversation.props), (_, fields) => {
      if (fields.className === 'dd-side-toggle') open = fields.onClick;
      if (fields.className === 'dd-side-status') labels.push(fields.children);
    });
    return null;
  }
  await withProbe(Probe, async () => {
    await act(() => open());
    assert.match(renderToStaticMarkup(labels[0]), /class="dd-dot" data-state="running"><\/span>运行中/);
    assert.match(renderToStaticMarkup(labels[1]), /class="dd-dot" data-state="waiting"><\/span>等你处理/);
  });
});

test.each(['send_model', 'idle', 'steer'])('refreshed history confirms an unknown %s send', async mode => {
  const { Probe, ref, saved, page, draft, view, refresh, value } = antigravityFixture();
  const since = Date.now() - 70_000;
  const op = { status: 'unknown', text: 'follow-up', since, imageIds: ['sent'] };
  if (mode === 'send_model') {
    saved.set('deskduo-antigravity-control:' + JSON.stringify([ref.gateway, ref.conversationId]),
      JSON.stringify({ ...op, action: mode, opId: crypto.randomUUID() }));
  } else {
    saved.set('deskduo:provider-operation:' + conversationKey(ref), JSON.stringify({ ...op, mode, id: crypto.randomUUID() }));
  }
  draft.edit('follow-up');
  draft.addImages([{ id: 'sent', name: 'sent.jpg', size: 10 }]);
  const match = { kind: 'user' as const, text: ' follow-up ', createdAt: new Date(since - 10_000).toISOString() };
  page.items = [
    { ...match, id: 'outside-tail' },
    ...Array.from({ length: 10 }, (_, i) => ({ ...match, id: String(i), text: 'other' })),
    { ...match, id: 'stale', createdAt: new Date(since - 10_001).toISOString() },
    { ...match, id: 'reply', kind: 'assistant' },
  ];
  await withProbe(Probe, async () => {
    assert.equal(view().chat.uncertain, true);
    assert.equal(value(), 'follow-up');
    if (mode === 'steer') {
      await act(() => {
        draft.edit('new draft');
        draft.addImages([{ id: 'new', name: 'new.jpg', size: 20 }]);
      });
    }
    page.items.push({ ...match, id: 'new-step', createdAt: mode === 'idle' ? null : match.createdAt });
    await refresh();
    assert.equal(view().chat.uncertain, false);
    assert.equal(view().chat.notice, undefined);
    assert.equal(saved.size, 0);
    assert.equal(value(), mode === 'steer' ? 'new draft' : '');
    assert.equal(draft.get().text, value());
    assert.deepEqual(draft.get().images?.map(image => image.id), mode === 'steer' ? ['new'] : []);
  });
});

test('only a new user row confirms an in-flight model send and a late receipt cannot restore it', async () => {
  const { Probe, status, page, draft, saved, view, refresh, value } = antigravityFixture();
  Object.assign(status.capabilities, { conversationControl: true, setModel: true });
  const model = { id: 'current', label: 'Current' };
  vi.mocked(gateway.getAntigravityControl).mockResolvedValue({
    provider: 'antigravity', conversationId: page.conversationId, revision: 'r', runState: 'idle',
    models: [model], currentModel: model, requests: [], canStop: false,
  });
  const reply = Promise.withResolvers<void>();
  vi.mocked(gateway.submitAntigravityControl).mockImplementation(async ({ opId, action, conversationId }) => {
    await reply.promise;
    return { provider: 'antigravity', action, conversationId, opId, status: 'accepted' };
  });
  draft.edit('again');
  const previous = { id: 'first', kind: 'user' as const, text: 'again', createdAt: null };
  page.items.push(previous);
  await withProbe(Probe, async () => {
    let sending: unknown;
    await act(async () => { sending = view().actions.send('again', 'idle'); });
    assert.equal(saved.size, 1);
    page.items.push({ ...previous, kind: 'assistant', id: 'answer' });
    await refresh();
    assert.equal(value(), 'again');
    assert.equal(saved.size, 1);
    page.items.push({ ...previous, id: 'second' });
    await refresh();
    assert.equal(value(), '');
    assert.equal(saved.size, 0);
    await act(async () => { reply.resolve(); await sending; });
    assert.equal(saved.size, 0);
    assert.equal(view().chat.uncertain, false);
    assert.equal(view().chat.working, false);
  });
});

test('re-entering an existing Antigravity chat after send clears draft once running or applied after unmount', async () => {
  const { Probe, status, page, draft, saved, ref, view, value } = antigravityFixture();
  Object.assign(status.capabilities, { conversationControl: true, setModel: true });
  const model = { id: 'current', label: 'Current' };
  vi.mocked(gateway.getAntigravityControl).mockResolvedValue({
    provider: 'antigravity', conversationId: page.conversationId, revision: 'r', runState: 'idle',
    models: [model], currentModel: model, requests: [], canStop: false,
  });

  // Case 1: send_model applied arrives AFTER the user already exited the chat -> draft & localStorage are cleared before re-entry.
  const delayed = Promise.withResolvers<void>();
  vi.mocked(gateway.submitAntigravityControl).mockImplementation(async ({ opId, action, conversationId }) => {
    await delayed.promise;
    return { provider: 'antigravity', action, conversationId, opId, status: 'applied' };
  });
  draft.edit('总结一下');
  let inflight: unknown;
  await withProbe(Probe, async () => {
    await act(async () => { inflight = view().actions.send('[引用历史对话]\n总结一下', 'idle'); });
    assert.equal(saved.size, 1);
  });
  // Unmounted now; resolve applied receipt after leaving the conversation.
  delayed.resolve();
  await inflight;
  assert.equal(draft.get().text, '');
  assert.equal(saved.size, 0);

  // Case 2: user exited while accepted, and re-enters after conversation is already running (even with >12 tool steps).
  const since = Date.now() - 2_000;
  draft.edit('继续执行');
  saved.set('deskduo-antigravity-control:' + JSON.stringify([ref.gateway, ref.conversationId]), JSON.stringify({
    opId: crypto.randomUUID(), action: 'send_model', text: '继续执行', draftText: '继续执行', since, status: 'accepted',
  }));
  page.status = 'running';
  page.runtime = { startedAt: new Date(since + 500).toISOString(), lastEvent: { kind: 'tool', at: new Date(since + 1500).toISOString() } };
  page.items = [
    { id: 'u1', kind: 'user', text: '继续执行', createdAt: new Date(since + 400).toISOString() },
    ...Array.from({ length: 16 }, (_, i) => ({ id: 't' + i, kind: 'activity' as const, text: 'tool ' + i, createdAt: new Date(since + 600 + i * 50).toISOString() })),
  ];
  vi.mocked(gateway.getAntigravityControlOperation).mockResolvedValue({
    provider: 'antigravity', action: 'send_model', conversationId: page.conversationId, opId: 'noop', status: 'accepted',
  });
  await withProbe(Probe, async () => {
    assert.equal(draft.get().text, '');
    assert.equal(value(), '');
    assert.equal(saved.size, 0);
  });
});

test('queue header, row actions and focused editor explicitly replace WebView borders', () => {
  const { actions } = composerElement('codex', 'running').props;
  actions.editQueuedMessage = actions.deleteQueuedMessage = async () => {};
  const html = renderToStaticMarkup(createElement(QueuedList, { actions, report: assert.fail,
    items: [{ id: 'a', text: 'first', status: 'queued' }, { id: 'b', text: 'second', status: 'failed' }] }));
  assert.match(html, /class="dd-queue-head"><strong>1 · 排队中<\/strong><fieldset/);
  assert.match(html, /data-tone="primary">重试/);
  assert.match(html, /data-tone="danger">删除/);
  const chatCss = readFileSync(new URL('../src/ui/chat.css', import.meta.url), 'utf8');
  const style = (selector: string) => chatCss.split(selector + ' {').at(-1)!.split('}')[0];
  assert.match(style('.dd-queued-message > button'), /border: 0/);
  assert.match(style('.dd-queue-row fieldset button'), /border: 1px solid var\(--line\)/);
  assert.match(style('.dd-queue-row textarea'), /border: 1px solid var\(--line-2\)/);
  assert.match(style('.dd-queue-row textarea:focus'), /outline: none; border-color: var\(--accent\)/);
  assert.match(style('.dd-queued-message button:focus-visible'), /outline: 2px solid var\(--accent\)/);
});

test('queue controls move only waiting rows, edit inline, retry and delete', async () => {
  const { actions } = composerElement('antigravity', 'running').props;
  const calls: unknown[] = [];
  actions.reorderQueuedMessages = async ids => { calls.push(ids); };
  actions.editQueuedMessage = async (id, text) => { calls.push([id, text]); };
  actions.deleteQueuedMessage = async id => { calls.push(id); };
  let buttons: Record<string, any>[] = [];
  let type!: (event: { currentTarget: { value: string } }) => void;
  function Probe() {
    buttons = [];
    walk(QueuedList({ actions, report: assert.fail, items: [
      { id: 'busy', status: 'dispatching' }, { id: 'a', text: 'old', status: 'queued' },
      { id: 'b', text: 'failed', status: 'failed' }, { id: 'optimistic-queue:1', text: 'new', status: 'queued' },
    ] }), (kind, fields) => {
      if (kind === 'button') buttons.push(fields);
      if (kind === 'textarea') type = fields.onChange;
    });
    return null;
  }
  const click = async (label: string) => act(async () => {
    const button = buttons.find(row => row.children === label && !row.disabled);
    assert.ok(button);
    button.onClick();
  });
  await withProbe(Probe, async () => {
    await click('↑');
    await click('↓');
    await click('编辑');
    assert.equal(buttons.find(button => button.children === '保存')?.['data-tone'], 'primary');
    await click('取消');
    await click('编辑');
    await act(() => type({ currentTarget: { value: 'new' } }));
    await click('保存');
    await click('重试');
    await click('删除');
    assert.deepEqual(calls, [['b', 'a'], ['b', 'a'], ['a', 'new'], ['b', 'failed'], 'a']);
    await act(() => buttons[0].onClick());
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0]['aria-expanded'], false);
  });
});

test('Antigravity wait offers both queue and immediate continuation', () => {
  const element = composerElement('antigravity', 'running', true, true);
  const interrupt = canContinueWait(true, true, false, 'idle', 'send_model', false);
  const { steerLabel, ...options } = antigravitySendOptions(false, interrupt, true);
  const { chat } = element.props;
  const html = renderToStaticMarkup(createElement(Chat, {
    ...element.props, chat: { ...chat, steerLabel, capabilities: { ...chat.capabilities, ...options } },
  }));
  assert.match(html, /排队<\/button>/);
  assert.match(html, /立即发送并继续<\/button>/);
  assert.equal(antigravitySendOptions(true, interrupt, true).steerLabel, '下一步引导');
});

test.each(agents)('%s picker toggles on an empty draft, filters prefixes, and edits without sending', async agent => {
  const sent: string[] = [], edits: string[] = [];
  const { props } = composerElement(agent, 'idle', true, true, sent);
  props.chat.draft = '';
  props.chat.commands = [
    { command: '/compact', kind: 'command', label: 'compact', description: '压缩上下文' },
    { command: '/plan', kind: 'command', label: 'plan', description: '规划', insertText: '/plan 先 ' },
    { command: '$pdf', kind: 'skill', label: 'pdf', description: '读取 PDF' },
  ];
  props.actions.draftChanged = text => edits.push(text);
  let toggle!: () => void, value = '', input!: (event: object) => void;
  const options = new Map<string, () => void>();
  const type = (value: string) => act(() => input({ currentTarget: { value } }));
  const select = (label: string) => act(() => options.get(label)!());
  function Probe() {
    options.clear();
    const conversation = Chat(props);
    walk(conversation.type(conversation.props), (kind, fields) => {
      if (fields['aria-label'] === '指令与技能') toggle = fields.onClick;
      if (fields.className === 'dd-slash-item') options.set(fields.title, fields.onClick);
      if (kind === 'textarea') { value = fields.value; input = fields.onChange; }
    });
    return null;
  }
  await withProbe(Probe, async () => {
    assert.equal(options.size, 0);
    await act(() => toggle());
    assert.deepEqual([...options.keys()], ['compact', 'plan', 'pdf']);
    await act(() => toggle());
    assert.equal(options.size, 0);
    await type('/');
    assert.equal(options.size, 3);
    await type('/CO');
    assert.deepEqual([...options.keys()], ['compact']);
    await select('compact');
    assert.equal(value, '/compact ');
    assert.equal(options.size, 0);
    await type('$pd');
    assert.deepEqual([...options.keys()], ['pdf']);
    await select('pdf');
    assert.equal(value, '$pdf ');
    await type('/pl 实现方案\n第二行');
    assert.equal(options.size, 0);
    await act(() => toggle());
    await select('plan');
    assert.equal(value, '/plan 先 实现方案\n第二行');
    await type('保留原文');
    await act(() => toggle());
    await select('pdf');
    assert.equal(value, '$pdf 保留原文');
    assert.equal(edits.at(-1), value);
    assert.deepEqual(sent, []);
  });
});

test('Codex lists only current workspace skills with graceful support for old and flat RPC results', async () => {
  const rpc = vi.fn().mockResolvedValueOnce({ data: [{ skills: [
    { name: 'pdf', description: 'long', shortDescription: 'short' }, { name: 'disabled', enabled: false }, null,
  ] }, { skills: [{ name: 'pdf' }, { name: 'nature-writing', description: 'writing' }] }] })
    .mockResolvedValueOnce({ skills: [{ name: 'draw' }] }).mockRejectedValueOnce(Error('unknown method'));
  const channel = { rpc } as unknown as CodexChannel;
  let cwd: string | undefined = 'work', connected = false, commands!: ReturnType<typeof useCodexCommands>;
  function Probe() { commands = useCodexCommands(channel, connected, cwd); return null; }
  await withProbe(Probe, async root => {
    const render = () => act(() => root.render(createElement(Probe)));
    assert.deepEqual(commands.map(item => item.command), ['/compact', '/review']);
    assert.equal(rpc.mock.calls.length, 0);
    connected = true;
    await render();
    assert.deepEqual(rpc.mock.calls[0], ['skills/list', { cwds: ['work'] }]);
    assert.deepEqual(commands.slice(2).map(item => [item.command, item.description]), [['$pdf', 'short'], ['$nature-writing', 'writing']]);
    cwd = undefined;
    await render();
    assert.deepEqual(rpc.mock.calls[1], ['skills/list', {}]);
    assert.deepEqual(commands.slice(2).map(item => [item.command, item.description]), [['$draw', 'Codex Skill']]);
    cwd = 'older';
    await render();
    assert.deepEqual(commands.map(item => item.command), ['/compact', '/review']);
  });
});

test.each(['success', 'unsupported', 'uncertain'])('Codex native compact handles a %s receipt with no fallback turn', async outcome => {
  const threadId = crypto.randomUUID();
  const history = vi.mocked(gateway.readHistory).mockResolvedValue({ activeTurnId: null, items: [], nextCursor: null, turns: [] });
  const rpc = vi.fn(async (method: string) => {
    if (method === 'thread/resume') return { thread: { id: threadId } };
    if (method === 'thread/queue/list') return { data: [] };
    if (method === 'thread/compact/start') {
      if (outcome === 'unsupported') throw new ChatActionError('method not found', false, -32601);
      if (outcome === 'uncertain') throw new ChatActionError('timeout', true);
      return {};
    }
    throw Error(method);
  });
  const bridge = { ...channel, rpc } as unknown as CodexChannel;
  let view!: ReturnType<typeof useCodexConversation>;
  function Probe() {
    view = useCodexConversation({ id: threadId }, bridge, true, { writable: true, origin: 'host' });
    return null;
  }
  await withProbe(Probe, async () => {
    await act(() => view.send('  /compact ', 'idle'));
    assert.deepEqual(rpc.mock.calls.filter(row => row[2]), [['thread/compact/start', { threadId }, true]]);
    if (outcome === 'success') {
      assert.equal(view.actionNotice, '已提交上下文压缩，请稍候…');
      assert.equal(view.draft, '');
      assert.equal(history.mock.calls.length, 3);
    } else {
      assert.equal(view.draft.trim(), '/compact');
      assert.equal(view.uncertain, outcome === 'uncertain');
      if (outcome === 'unsupported') assert.match(view.actionError, /不支持.*压缩.*草稿已保留/);
    }
  });
});

test.each(['/compact 保留结论', '$pdf', '/review', '/compact'])('sends %s as a normal turn with arguments, other commands, or images', async text => {
  const id = crypto.randomUUID(), origin = 'host';
  vi.mocked(gateway.readHistory).mockResolvedValue({ activeTurnId: null, items: [], nextCursor: null, turns: [] });
  const rpc = vi.fn(async (method: string) => method === 'thread/queue/list' ? { data: [] }
    : method === 'thread/resume' ? { thread: { id } } : { turn: { id: 'next' } });
  const bridge = { ...channel, rpc } as unknown as CodexChannel;
  let view!: ReturnType<typeof useCodexConversation>;
  function Probe() {
    view = useCodexConversation({ id }, bridge, true, { writable: true, origin });
    return null;
  }
  const withPhoto = text === '/compact';
  if (withPhoto) {
    openCodexDraft(origin, id).addImages([{ id: 'photo', name: 'file.jpg', size: 200 }]);
    vi.spyOn(images, 'imageTurnInput').mockResolvedValue([{ type: 'text', text, text_elements: [] }, { type: 'image', url: 'data:image/jpeg;base64,/9j/' }]);
  }
  try {
    await withProbe(Probe, async () => {
      await act(() => view.send(text, 'idle'));
      const writes = rpc.mock.calls.filter(call => call[2]);
      assert.deepEqual(writes.map(call => call[0]), ['turn/start']);
      assert.equal(writes[0][1].input[0].text, text);
      assert.equal(writes[0][1].input.length, withPhoto ? 2 : 1);
      assert.equal(isCompactCommand('/compact', 'queue', 0), false);
      assert.equal(isCompactCommand('/compact', 'steer', 0), false);
    });
  } finally { vi.restoreAllMocks(); }
});
