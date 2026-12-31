import { act, Children, createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { ApprovalDock } from '../../gateway/src/client/components/ApprovalDock';
import type { ServerMessage } from '../../gateway/src/shared/protocol';
import { ChatActionError, type CodexChannel } from '../src/codex-channel';
import { useCodexConversation } from '../src/codex-conversation';
import { CodexRequests, requestCard, responseFor, type CodexServerRequest } from '../src/codex-requests';
import { useCodexThreads } from '../src/codex-threads';
import { gateway } from '../src/gateway';
import { withProbe } from './with-probe';

vi.mock('../src/gateway', () => ({ gateway: { addListener: vi.fn(), readHistory: vi.fn(), listThreads: vi.fn() } }));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

const message = 'Allow download from http://127.0.0.1:37337?';
const once = { action: 'accept', content: {}, _meta: null };
const deny = { action: 'decline', content: null, _meta: null };
function request(params: Record<string, unknown> = {}, requestId: string | number = 7): CodexServerRequest {
  return { requestId, method: 'mcpServer/elicitation/request', params: {
    threadId: 'main', turnId: null, environmentId: null, serverName: 'cua_repl', mode: 'form', _meta: null,
    requestedSchema: { type: 'object', properties: {} }, message, ...params,
  } };
}

function render(row: CodexServerRequest) {
  return renderToStaticMarkup(createElement(ApprovalDock, { requests: [row], onRespond: vi.fn(), onError: vi.fn() }));
}

test.each(['form', 'openai/form', 'openaiForm'])('turnless %s survives live and snapshot delivery until resolution', mode => {
  const row = request({ mode, requestedSchema: mode === 'form' ? undefined : { type: 'object' } });
  const requests = new CodexRequests('main');
  expect(requests.apply({ type: 'server.request', ...row })).toBe(true);
  requests.apply({ type: 'server.request.snapshot', requests: [row, request({ threadId: 'other' }, 8)] });
  expect(requests.values()).toEqual([row]);
  const current = requests.get('7')!;
  expect(requestCard(current, false)).toMatchObject({ kind: 'elicitation', title: '浏览器权限审批', detail: message,
    options: [{ decision: 'accept' }, { decision: 'decline' }] });
  expect(responseFor(current, { kind: 'approval', decision: 'accept' })).toEqual(once);
  expect(responseFor(current, { kind: 'approval', decision: 'decline' })).toEqual(deny);
  expect(responseFor(current, { kind: 'elicitation', decision: 'cancel' })).toEqual({ ...deny, action: 'cancel' });
  expect(() => responseFor(current, { kind: 'approval', decision: 'acceptForSession' })).toThrow();
  const html = render(current);
  for (const text of ['Browser use 权限审批', message, '允许一次', '拒绝']) expect(html).toContain(text);
  expect(html).not.toMatch(/本次会话允许|始终允许|需要在 Desktop 处理/);
  requests.apply({ type: 'server.request.resolved', requestId: '7' });
  requests.apply({ type: 'server.request.snapshot', requests: [row] });
  expect(requests.values()).toEqual([]);
});

test.each([
  [{ persist: 'session' }, true, false], [{ persist: 'always' }, false, true],
  [{ persist: ['always', 'session'] }, true, true], [{ persistOptions: ['session', 'always'] }, true, true],
  [{ codex_approval_kind: 'mcp_tool_call' }, true, true],
  [{ codex_approval_kind: 'mcp_tool_call', persistOptions: ['session'] }, true, false],
  [{ persistOptions: ['forever'] }, false, false],
] as const)('only offers advertised scopes for %j', (_meta, session, always) => {
  const row = request({ _meta: { ..._meta, host: 'example.test', private: 'secret' } });
  const html = render(row);
  expect(html).toContain('example.test');
  expect(html).not.toContain('secret');
  expect(html.includes('本次会话允许')).toBe(session);
  expect(html.includes('始终允许')).toBe(always);
  for (const [decision, persist, allowed] of [['acceptForSession', 'session', session], ['acceptAlways', 'always', always]] as const) {
    const reply = () => responseFor(row, { kind: 'elicitation', decision });
    if (allowed) expect(reply()).toEqual({ ...once, _meta: { persist } });
    else expect(reply).toThrow();
  }
});

test('URL mode displays context safely, ignores form fields and sends null content', () => {
  const row = request({ serverName: 'tools', mode: 'url', url: 'https://example.test/start', message: 'Confirm <link>',
    _meta: { origin: 'https://example.test', persist: 'session' }, requestedSchema: { type: 'array' } });
  const html = render(row);
  expect(html).toContain('允许 tools 操作？');
  expect(html).toContain('Confirm &lt;link&gt;');
  expect(html).toContain('Origin / URL · https://example.test/start');
  expect(requestCard(row, false)).toMatchObject({ title: 'MCP 审批 · tools', detail: expect.stringContaining('https://example.test') });
  expect(responseFor(row, { kind: 'elicitation', decision: 'accept' })).toEqual({ ...once, content: null });
  expect(responseFor(row, { kind: 'approval', decision: 'acceptForSession' })).toEqual({
    ...once, content: null, _meta: { persist: 'session' },
  });
  expect(responseFor(row, { kind: 'approval', decision: 'decline' })).toEqual(deny);
});

test.each([{ type: 'object', properties: { nested: { type: 'object' } } },
  { type: 'object', additionalProperties: { type: 'object' } },
  { type: 'object', properties: { multi: { type: 'array' } } }, { type: 'object', required: ['missing'] },
  { type: 'object', oneOf: [] }, { type: 'object', properties: { invalid: { enum: [{}] } } }])(
  'complex or invalid form %j can only be declined here', requestedSchema => {
    const row = request({ serverName: '', requestedSchema, _meta: { persist: 'always' } });
    const html = render(row);
    expect(html).toContain('允许 MCP 请求？');
    expect(html).toContain(message);
    expect(html).toMatch(/请在电脑上的 Codex Desktop.*拒绝/);
    expect(html).not.toMatch(/允许一次|允许并提交|始终允许/);
    expect(() => responseFor(row, { kind: 'approval', decision: 'accept' })).toThrow();
    expect(responseFor(row, { kind: 'approval', decision: 'decline' })).toEqual(deny);
  });

// Exercise the real component handlers with the same hook harness as the composer.
async function withDock(row: CodexServerRequest, check: (buttons: Map<string, any>, inputs: any[], send: ReturnType<typeof vi.fn>) => Promise<void>) {
  const send = vi.fn(async () => {});
  const buttons = new Map<string, any>(), inputs: any[] = [];
  function walk(nodes: ReactNode) {
    Children.forEach(nodes, node => {
      if (!isValidElement<Record<string, any>>(node)) return;
      if (typeof node.type === 'function') {
        walk((node.type as (props: typeof node.props) => ReactNode)(node.props));
      } else {
        if (node.type === 'button') buttons.set(node.props.children, node.props);
        if (node.type === 'input' || node.type === 'select') inputs.push(node.props);
        walk(node.props.children);
      }
    });
  }
  function Probe() {
    buttons.clear();
    inputs.length = 0;
    walk(ApprovalDock({ requests: [row], onRespond: send, onError: error => { throw error; } }));
    return null;
  }
  await withProbe(Probe, () => check(buttons, inputs, send));
}

test('browser buttons submit exact envelopes and ignore duplicate taps', async () => {
  const row = request({ _meta: { persist: ['session', 'always'] } });
  await withDock(row, async (buttons, _, send) => {
    for (const [label, payload] of [['允许一次', once], ['本次会话允许', { ...once, _meta: { persist: 'session' } }],
      ['始终允许', { ...once, _meta: { persist: 'always' } }], ['拒绝', deny]] as const) {
      const button = buttons.get(label);
      expect(button.disabled).toBe(false);
      await act(async () => { button.onClick(); button.onClick(); });
      expect(send).toHaveBeenCalledExactlyOnceWith(row, payload);
      send.mockClear();
    }
  });
});

test('primitive fields preserve types and validate required values, bounds, integer steps and enums', async () => {
  const row = request({ serverName: 'tools', requestedSchema: { type: 'object', required: ['name', 'ok', 'count', 'color'],
    properties: { name: { type: 'string', title: '姓名', minLength: 2 }, ok: { type: 'boolean' },
      count: { type: 'integer', minimum: 0, maximum: 5 }, color: { type: 'string', enum: ['red', 'blue'] },
      ratio: { type: 'number', default: 0.5 }, extra: { type: 'string' } } } });
  const values = { name: 'Test', ok: false, count: 0, color: 'blue', ratio: 0.5 };
  const reply = (overrides: object) => responseFor(row, { kind: 'elicitation', decision: 'accept', values: { ...values, ...overrides } });
  for (const invalid of [{ name: 'x' }, { ok: 'false' }, { count: 0.3 }, { count: 6 }, { color: 'pink' }, { ratio: Infinity }])
    expect(() => reply(invalid)).toThrow();
  expect(reply({ unrelated: 'ignored' })).toEqual({ ...once, content: values });
  await withDock(row, async (buttons, inputs, send) => {
    expect(buttons.get('允许并提交').disabled).toBe(true);
    await act(() => {
      for (const [i, value] of ['Test', '1', '0', '1'].entries()) inputs[i].onChange({ currentTarget: { value, valueAsNumber: Number(value) } });
    });
    expect(buttons.get('允许并提交').disabled).toBe(false);
    await act(async () => { buttons.get('允许并提交').onClick(); });
    expect(send).toHaveBeenCalledExactlyOnceWith(row, { ...once, content: values });
  });
});

test.each([null, 'previous-turn'])('answers a thread-scoped request across a turn boundary (initial %s)', async activeTurnId => {
  const history = vi.mocked(gateway.readHistory).mockResolvedValueOnce({ activeTurnId, items: [], nextCursor: null })
    .mockResolvedValue({ activeTurnId: 'next-turn', items: [], nextCursor: null });
  let emit!: (frame: ServerMessage) => void;
  const respond = vi.fn(async () => {});
  const channel = { subscribe(fn: typeof emit) { emit = fn; return () => {}; }, rpc: async () => ({ data: [] }), respond,
    isLive: () => true } as unknown as CodexChannel;
  const origin = crypto.randomUUID();
  let conv!: ReturnType<typeof useCodexConversation>;
  let writable = true, connected = true;
  function Probe() {
    conv = useCodexConversation({ id: 'main' }, channel, connected, { writable, origin });
    return null;
  }
  await withProbe(Probe, async root => {
    const rerender = () => act(() => root.render(createElement(Probe)));
    await act(() => emit({ type: 'server.request.snapshot', requests: [request(), request({ turnId: 'stale' }, 8)] }));
    expect(conv.requestCards[0].title).toBe('浏览器权限审批');
    await expect(conv.answer(8, once)).rejects.toThrow(/状态已变化/);
    writable = false;
    await rerender();
    await expect(conv.answer(7, once)).rejects.toThrow(/状态已变化/);
    writable = true;
    await rerender();
    await act(() => conv.respondToRequest('7', { kind: 'elicitation', decision: 'accept' }));
    expect(respond).toHaveBeenCalledExactlyOnceWith(7, once);
    expect(history).toHaveBeenCalledTimes(1);
    await act(() => emit({ type: 'server.request.resolved', requestId: '7' }));
    await expect(conv.answer(7, deny)).rejects.toThrow(/已经处理/);
    await act(() => emit({ type: 'server.request', ...request({ turnId: undefined }, 9) }));
    await act(() => conv.refresh());
    await act(() => conv.answer(9, deny));
    expect(respond).toHaveBeenLastCalledWith(9, deny);
    connected = false;
    await rerender();
    await expect(conv.answer(9, once)).rejects.toThrow(/状态已变化/);
    expect(respond).toHaveBeenCalledTimes(2);
  });
});

test('blocks unsynchronized or uncertain responses and rechecks explicit turn IDs before sending', async () => {
  const page = { activeTurnId: 'turn', items: [], nextCursor: null };
  const first = Promise.withResolvers<typeof page>();
  vi.mocked(gateway.readHistory).mockReturnValueOnce(first.promise).mockResolvedValue({ ...page, activeTurnId: 'other' });
  let emit!: (frame: ServerMessage) => void;
  const respond = vi.fn().mockRejectedValue(new ChatActionError('timeout', true));
  const channel = { subscribe(fn) { emit = fn; return () => {}; }, rpc: async () => ({ data: [] }), respond } as CodexChannel;
  let conv!: ReturnType<typeof useCodexConversation>;
  function Probe() {
    conv = useCodexConversation({ id: 'main' }, channel, true, { writable: true });
    return null;
  }
  await withProbe(Probe, async () => {
    await act(() => emit({ type: 'server.request.snapshot', requests: [request(), request({ turnId: 'turn' }, 8)] }));
    await expect(conv.answer(7, once)).rejects.toThrow(/状态已变化/);
    await act(async () => first.resolve(page));
    await act(async () => { await expect(conv.answer(8, once)).rejects.toThrow(/轮次已变化/); });
    await act(async () => { await expect(conv.answer(7, once)).rejects.toThrow('timeout'); });
    expect(conv.requestCards[0].uncertain).toBe(true);
    await expect(conv.answer(7, once)).rejects.toThrow(/状态已变化/);
    expect(respond).toHaveBeenCalledExactlyOnceWith(7, once);
  });
});

test('thread rows merge live and snapshot request IDs independently of status and async questions', async () => {
  vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, hidden: false });
  let accept!: (event: { frame: string }) => void;
  vi.mocked(gateway.addListener).mockImplementation(async (_, handler) => { accept = handler; return { remove: async () => {} }; });
  vi.mocked(gateway.listThreads).mockResolvedValue({ data: [{ id: 'main', status: { type: 'idle' } }, { id: 'other' }], nextCursor: null });
  let list!: ReturnType<typeof useCodexThreads>;
  function Probe() { list = useCodexThreads(true, 'origin'); return null; }
  const emit = (frame: object) => act(() => accept({ frame: JSON.stringify(frame) }));
  const waiting = () => list.rows.filter(row => row.awaitingInput).map(row => row.id);
  await withProbe(Probe, async () => {
    await emit({ type: 'server.request', ...request() });
    await emit({ type: 'server.request', provider: 'antigravity', ...request({ threadId: 'other' }, 5) });
    await emit({ type: 'event', method: 'thread/status/changed', params: { threadId: 'main', status: { type: 'idle' } } });
    await act(() => list.refresh());
    expect(waiting()).toEqual(['main']);
    await emit({ type: 'server.request.snapshot', requests: [request(), request({}, 8), request({ threadId: 'other' }, 9)] });
    await emit({ type: 'server.request.resolved', requestId: '7' });
    expect(waiting()).toEqual(['main', 'other']);
    await emit({ type: 'event', method: 'serverRequest/resolved', params: { requestId: 8 } });
    expect(waiting()).toEqual(['other']);
    await emit({ type: 'questions.snapshot', counts: { main: 1 } });
    await emit({ type: 'server.request.snapshot', requests: [] });
    expect(waiting()).toEqual(['main']);
    await emit({ type: 'questions.snapshot', counts: {} });
    expect(waiting()).toEqual([]);
  });
});

test('passes through optionPicker, interactive tool/call and future requestApproval without silent drop', () => {
  const picker = {
    requestId: 'p1',
    method: 'item/tool/requestOptionPicker',
    params: { threadId: 'main', question: 'Select mode', options: [{ label: 'Fast' }, { label: 'Safe' }], allowMultiple: false },
  };
  const dynamicCall = {
    requestId: 'd1',
    method: 'item/tool/call',
    params: { threadId: 'main', tool: 'request_onboarding_input', arguments: { questions: [] } },
  };
  const nonInteractiveCall = {
    requestId: 'd2',
    method: 'item/tool/call',
    params: { threadId: 'main', tool: 'internal_helper', arguments: {} },
  };
  const futureApproval = {
    requestId: 'f1',
    method: 'item/futureCapability/requestApproval',
    params: { threadId: 'main', reason: 'Allow future feature?' },
  };
  const tracked = new CodexRequests('main');
  expect(tracked.apply({ type: 'server.request.snapshot', requests: [picker, dynamicCall, nonInteractiveCall, futureApproval] })).toBe(true);
  expect(tracked.values().map(r => r.requestId)).toEqual(['p1', 'd1', 'f1']);
  expect(requestCard(picker, false)).toMatchObject({ kind: 'optionPicker', question: 'Select mode' });
  expect(responseFor(picker, { kind: 'optionPicker', action: 'submit', selectedOptions: ['Fast'] }))
    .toEqual({ action: 'submit', selectedOptions: ['Fast'], freeformAnswer: null });
  expect(responseFor(picker, { kind: 'optionPicker', action: 'dismiss', selectedOptions: [] }))
    .toEqual({ action: 'dismiss', selectedOptions: [], freeformAnswer: null });
  expect(requestCard(dynamicCall, false)).toMatchObject({ kind: 'desktop', title: '需要在 Desktop 处理' });
  expect(requestCard(futureApproval, false)).toMatchObject({ kind: 'desktop', title: '需要在 Desktop 处理' });
});

test('command approval uses one-tap direct button for single rule and modal sheet for multiple rules', async () => {
  const ruleA = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['run', 'python', '-m', 'very_long_command_arg'] } };
  const ruleB = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['run', 'npm', 'test'] } };
  const singleRow: CodexServerRequest = {
    requestId: 'cmd-single',
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'main',
      command: 'python -m very_long_command_arg',
      availableDecisions: ['decline', 'accept', ruleA],
    },
  };
  const singleHtml = render(singleRow);
  expect(singleHtml).not.toContain('<details');
  expect(singleHtml).toContain('approval-policy-direct');
  expect(singleHtml).toContain('run python -m very_long_command_arg');
  const multiRow: CodexServerRequest = {
    requestId: 'cmd-multi',
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'main',
      command: 'python -m very_long_command_arg',
      availableDecisions: ['decline', 'acceptForSession', 'accept', ruleA, ruleA, ruleB],
    },
  };
  const multiHtml = render(multiRow);
  expect(multiHtml).not.toContain('<details');
  expect(multiHtml).toContain('approval-policy-trigger');
  expect(multiHtml).toContain('始终允许（2 条规则）');
  const actionsPart = multiHtml.slice(multiHtml.indexOf('class="approval-actions"'), multiHtml.indexOf('approval-policy-trigger'));
  expect(actionsPart).toContain('允许一次');
  expect(actionsPart).toContain('拒绝');
  expect(actionsPart).not.toContain('approval-policy-detail');
});
