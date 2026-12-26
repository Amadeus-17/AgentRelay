import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { saveMobileUpload } from '../../mobile-uploads.js';
import express from 'express';
import { once } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import { Bridge, openChat, renderer, rowId, type Session, type Item } from './dom-bridge.js';
import { chatgptRouter } from './index.js';

async function fixture(dataDir?: string, clock?: () => number) {
  const actions: string[] = [];
  let inserted = false;
  const attachFiles = vi.fn(async (_files: string[]) => true);
  const publish = vi.fn();
  const view = { mounted: true, failed: false, running: false, currentModel: 'Auto', models: ['Auto', 'GPT-7'],
    rows: [{ native: 'a', active: true, title: 'Topic' }], items: [] as Item[] };
  const session: Session = {
    attachFiles,
    async run(action, value) {
      actions.push(action);
      if (action === 'canSend') return inserted || attachFiles.mock.calls.length > 0;
      if (action === 'read') return view;
      if (action === 'model') expect(value).toBe('GPT-6');
      if (action === 'new') { view.rows = []; view.items = []; }
      if (action === 'send') {
        view.running = true;
        if (!view.rows.length) view.rows.push({ native: 'b', active: true, title: 'New' });
        view.items.push({ kind: 'user', text: 'Hello' }, { kind: 'thinking', text: 'Pro thinking' });
      }
      if (action === 'stop') view.running = false;
      return true;
    },
    async insert(value) { inserted = true; expect(value).toBe('Hello'); },
    async key(key) { if (key === 'End') view.currentModel = '6 Pro'; },
    close() {},
  };
  const app = express().use(express.json(), chatgptRouter({ dataDir, clock, connect: async () => session, publish, pollMs: 20 }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const request = (path: string, body?: object) => fetch('http://127.0.0.1:' + address.port + path, body ?
    { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {});
  return { view, session, actions, publish, request, attachFiles, close: () => server.close() };
}
it('reads passively, merges the menu and tracks Pro until two stable samples', async () => {
  const { request, view, actions, publish, close } = await fixture();
  try {
    const info = await (await request('/status')).json();
    expect(info.models.map((m: { id: string }) => m.id)).toEqual(expect.arrayContaining(['6 Pro','GPT-7']));
    expect((await (await request('/conversations')).json()).data[0]).toMatchObject({ active: true, id: 'a' });
    expect(actions).toEqual(['read']);
    expect(info.commands.map((item: { command: string }) => item.command)).toEqual(['/search', '/deep-research', '/canvas', '/image']);
    expect((await request('/conversations/a/send', { text: 'Hello', model: '6 Pro' })).status).toBe(202);
    expect(actions).toEqual(expect.arrayContaining(['menu','select','model','power','send']));
    const history = async () => (await (await request('/conversations/a/messages')).json()).items;
    expect((await history())[1].kind).toBe('thinking');
    view.items[1] = { kind: 'thinking', text: 'Thought for 3s' };
    view.items.push({ kind: 'assistant', text: 'Done' });
    view.running = false;
    await vi.waitFor(() => expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
      method: 'provider/chatgpt/conversation/changed', params: expect.objectContaining({ status: 'idle',
        completion: expect.objectContaining({ status: 'completed' }) }) })));
    expect((await history())[2].text).toBe('Done');
  } finally { close(); }
});
it('coalesces concurrent sidebar and status reads for three seconds, and drops the snapshot on writes', async t => {
  let now = 10_000;
  const { actions, request, close } = await fixture(undefined, () => now);
  t.onTestFinished(close);
  const readBoth = () => Promise.all(['/status', '/conversations'].map(async path => (await request(path)).json()));
  const [status, page] = await readBoth();
  expect(status.status).toBe('ready');
  expect(page.data[0].id).toBe('a');
  now += 2999;
  await readBoth();
  expect(actions).toEqual(['read']);
  now++;
  await readBoth();
  expect(actions).toEqual(['read', 'read']);
  await request('/conversations', { text: 'Hello' });
  expect((await readBoth())[1].data[0]).toMatchObject({ id: 'b', status: 'running' });
  await request('/conversations/b/stop', {});
  const count = actions.length;
  expect((await readBoth())[1].data[0]).toMatchObject({ id: 'b', status: 'idle' });
  expect(actions.slice(count)).toEqual(['read']);
});

it.for(['timeout', 'unmounted'])('keeps the last healthy view for 20s after %s, without extending grace', async (fault, t) => {
  let now = 0;
  const { session, request, close } = await fixture(undefined, () => now);
  t.onTestFinished(close);
  const status = async () => (await request('/status')).json();
  const healthy = await status();
  const original = session.run.bind(session);
  session.run = async (action, value) => {
    if (fault === 'timeout') throw Error('CDP timeout');
    const data = await original(action, value);
    if (typeof data === 'boolean') throw Error();
    return { ...data, mounted: false, rows: [], currentModel: '' };
  };
  for (now of [3000, 20_000]) expect(await status()).toEqual(healthy);
  expect((await request('/conversations')).status).toBe(503);
  now++;
  expect(await status()).toMatchObject({ status: 'unavailable', capabilities: { list: false, send: false } });
  session.run = original;
  now += 3000;
  expect(await status()).toEqual(healthy);
});

it('shares a pending CDP read and invalidates it when history actively switches chats', async t => {
  const { session, view, request, actions, close } = await fixture();
  t.onTestFinished(close);
  const initial = Promise.withResolvers<typeof view>();
  const read = vi.spyOn(session, 'run').mockImplementationOnce(() => initial.promise);
  const status = request('/status'), list = request('/conversations');
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  initial.resolve(view);
  expect((await status).status).toBe(200);
  expect((await list).status).toBe(200);
  expect(read).toHaveBeenCalledOnce();
  view.items = [{ kind: 'assistant', text: 'Answer' }];
  const run = session.run.bind(session);
  session.run = async (action, value) => {
    if (action === 'back') Object.assign(view, { settings: false });
    return run(action, value);
  };
  Object.assign(view, { settings: true });
  expect((await request('/conversations/a/messages')).status).toBe(200);
  expect(actions).toContain('back');
  const count = actions.length;
  await request('/conversations');
  expect(actions.slice(count)).toEqual(['read']);
});

it('treats a visible Settings back button alone as mounted', () => {
  const back = { innerText: 'Back to app', matches: () => false, getClientRects: () => [{}],
    getBoundingClientRect: () => ({ left: 4 }), closest: () => null };
  vi.stubGlobal('document', { querySelectorAll: (selector: string) => selector.startsWith('button,[role') ? [back] : [] });
  try { expect(renderer('read')).toMatchObject({ settings: true, mounted: true, rows: [] }); }
  finally { vi.unstubAllGlobals(); }
});

it('creates and stops the target, rejects invalid inputs and busy sends', async () => {
  const { request, actions, publish, close } = await fixture();
  try {
    expect((await request('/conversations', { text: '' })).status).toBe(400);
    const result = await request('/conversations', { text: 'Hello' });
    expect(result.status).toBe(202);
    expect((await result.json()).conversationId).toBe('b');
    expect((await request('/conversations', { text: 'Hello' })).status).toBe(409);
    expect((await request('/conversations/b/stop', {})).status).toBe(202);
    expect(actions).toEqual(expect.arrayContaining(['new','chat','stop']));
    expect(publish.mock.calls.at(-1)?.[0].params.completion.status).toBe('stopped');
  } finally { close(); }
});
it('serializes sessions even after failures and normalizes title ids', async () => {
  const row = { native: '', title: ' A  B ', active: true };
  expect(rowId(row)).toMatch(/^cg-[a-f0-9]{16}$/);
  expect(rowId(row)).toBe(rowId({ ...row, title: 'A B' }));
  let busy = 0;
  const bridge = new Bridge(async () => {
    expect(++busy).toBe(1);
    return { close() { busy--; } } as Session;
  });
  await Promise.all([bridge.run(async () => { throw Error(); }).catch(() => {}), bridge.run(async () => {})]);
  expect(busy).toBe(0);
});
it('extracts DOM roles and progress in order without nested duplicates', () => {
  const element = (innerText: string, role: string, nested = false) => ({
    innerText, matches: (s: string) => s.includes(role), childElementCount: 0,
    closest: () => null, parentElement: { closest: () => nested },
  });
  const nodes = [element('Q','user-message'), element('duplicate','MarkdownRoot-',true),
    element('Pro thinking','status'), element('A','MarkdownRoot-')];
  vi.stubGlobal('location', { pathname: '/c/abc' });
  vi.stubGlobal('document', { querySelectorAll: (s: string) => s.startsWith('[class*="user-message"]') ? nodes : [] });
  try {
    expect(renderer('read')).toMatchObject({ items: [{ kind: 'user', text: 'Q' },
      { kind: 'thinking', text: 'Pro thinking' }, { kind: 'assistant', text: 'A' }] });
  } finally { vi.unstubAllGlobals(); }
});

function readAssistant(props: object) {
  const message = { innerText: 'flattened', closest: () => null, ...props,
    matches: (selector: string) => selector.includes('MarkdownRoot-') };
  const document = { querySelectorAll: (selector: string) => selector.startsWith('[class*="user-message"]') ? [message] : [] };
  // Exercise the serialized renderer without access to module helpers.
  const read = new Function('document', '__name', `return (${renderer.toString()})('read').items`);
  return read(document, (fn: unknown) => fn);
}

it('prefers raw assistant Markdown from either React component and cleans private references', () => {
  const text = String.raw`**结果** \(\frac{1}{2}\) and $x^2$`;
  const raw = ` ${text} \uE200entity\uE202["place","北京",1]\uE201\uE200cite\uE202ref\uE201`
    + '\uE200filecite\uE202file\uE201\uE200search\uE202query\uE201\uE200navlist\uE202partial';
  for (const memoizedProps of [{ children: raw, directives: [] }, { text: raw, isHumanAuthored: false }]) {
    expect(readAssistant({ __reactFiber$test: { memoizedProps: { children: 'wrong' }, return: { memoizedProps } } }))
      .toEqual([{ kind: 'assistant', text: text + ' 北京' }]);
  }
});

describe('assistant DOM fallback', () => {
  function element(tagName: string, attrs: Record<string, string>, ...contents: (string | Element)[]): Element {
    const children = contents.filter(value => typeof value !== 'string');
    const node = {
      nodeType: 1, tagName, children, rows: children, cells: children,
      childNodes: contents.map(value => typeof value === 'string' ? { nodeType: 3, textContent: value } : value),
      textContent: contents.map(value => typeof value === 'string' ? value : value.textContent).join(''),
      getAttribute: (key: string) => attrs[key] ?? null,
      matches: (selector: string) => selector.split(', ').includes('.' + attrs.class),
      querySelector(selector: string) {
        for (const child of children) {
          if (selector === child.tagName.toLowerCase() || (child.tagName === 'ANNOTATION' &&
              selector === `annotation[encoding="${child.getAttribute('encoding')}"]`)) return child;
          const found = child.querySelector(selector);
          if (found) return found;
        }
        return null;
      }
    } as unknown as Element;
    for (const child of children) Object.assign(child, { parentElement: node });
    return node;
  }

  it('serializes Markdown and TeX annotations without the KaTeX visual tree', () => {
    const math = (tex: string) => element('SPAN', { class: 'katex' },
      element('SPAN', { class: 'katex-mathml' }, element('MATH', {}, element('ANNOTATION', { encoding: 'application/x-tex' }, tex))),
      element('SPAN', { class: 'katex-html' }, 'garbled\nfraction'));
    const root = element('DIV', {}, element('H2', {}, '结果'),
      element('P', {}, element('STRONG', {}, '公式 '), math('x^2')),
      element('SPAN', { class: 'katex-display' }, math('\\frac{a}{b}')),
      element('PRE', {}, element('BUTTON', {}, 'Copy'), element('CODE', { class: 'language-ts' }, 'const x = "```";')));
    expect(readAssistant(root)).toEqual([{ kind: 'assistant',
      text: '## 结果\n\n**公式** $x^2$\n\n$$\n\\frac{a}{b}\n$$\n\n````ts\nconst x = "```";\n````' }]);
  });

  it('preserves nested lists, quote lines, safe links, literal code and escaped table pipes', () => {
    const root = element('DIV', {},
      element('OL', { start: '3' }, element('LI', {}, 'one', element('UL', {}, element('LI', {}, 'two')))),
      element('BLOCKQUOTE', {}, element('A', { href: 'https://example.org' }, 'go'), element('BR', {}),
        element('A', { href: 'javascript:void(0)' }, 'plain'), element('CODE', {}, '`x`')),
      element('TABLE', {}, element('TR', {}, element('TH', {}, 'a|b')), element('TR', {}, element('TD', {}, 'x'))),
      element('PRE', {}, element('BUTTON', {}, 'Copy'), 'x\n\n\ny'));
    expect(readAssistant(root)[0].text).toBe('3. one\n   - two\n\n> [go](https://example.org)\n> plain`` `x` ``'
      + '\n\n| a\\|b |\n| --- |\n| x |\n\n```\nx\n\n\ny\n```');
  });

  it('uses TeX attributes and promotes multiline inline equations to display math', () => {
    const root = element('DIV', {}, element('SPAN', { class: 'math-inline', 'data-latex': ' x ' }),
      element('SPAN', { class: 'math-inline', 'data-tex': 'a\nb' }),
      element('math', { display: 'block', 'data-tex': 'y' }));
    expect(readAssistant(root)[0].text).toBe('$x$\n\n$$\na\nb\n$$\n\n$$\ny\n$$');
  });
});

it('fails closed when disconnected or given a non-loopback debugger', async () => {
  const { connect } = await import('./dom-bridge.js');
  const list = vi.fn(async () => Response.json([{ type: 'page', url: 'app://-/index.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9228/devtools/page/fake' }]));
  vi.stubGlobal('fetch', list);
  try {
    await expect(connect()).rejects.toThrow();
    expect(list).toHaveBeenCalledWith('http://127.0.0.1:9229/json/list', expect.objectContaining({ redirect: 'error' }));
  } finally { vi.unstubAllGlobals(); }
});
it('does not reopen a different desktop chat during background refresh', async () => {
  const { actions, request, close } = await fixture();
  try {
    expect((await request('/conversations/other/messages?passive=1')).status).toBe(409);
    expect(actions).toEqual(['read']);
  } finally { close(); }
});
it('broadcasts failure when the renderer reports a generation error', async () => {
  const { request, view, publish, close } = await fixture();
  try {
    expect((await request('/conversations/a/send', { text: 'Hello' })).status).toBe(202);
    view.failed = true;
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].params.completion?.status).toBe('failed'));
  } finally { close(); }
});

it('isolates native rows, exits text-only Settings and waits for the requested history', async () => {
  let settings = true, selected = false, loads = 0;
  const node = (innerText: string, attrs: Record<string, string> = {}, hidden = false) => ({
    innerText, getAttribute: (key: string) => attrs[key], matches: () => false,
    closest: (s: string) => Object.keys(attrs).some(key => s.includes('[' + key)) ? {} : null,
    querySelector: () => null, getClientRects: () => hidden ? [] : [{}], scrollIntoView: vi.fn(),
    getBoundingClientRect: () => ({ left: 1, top: 2, width: 10, height: 10 }),
  });
  const native = 'data-sidebar-archive-chatgpt-id';
  const attrs = { [native]: 'b', 'aria-label': 'Topic', 'data-app-action-sidebar-thread-selected': 'false' };
  const target = node('menu', attrs);
  const dirty = Array.from({ length: 100 }, (_, i) => node('Pinned chat ' + i, { 'data-sidebar-archive-thread-id': String(i), href: '/c/' + i }));
  const rows = [...dirty, node('Topic', { [native]: 'a' }), node('Topic', attrs, true), target,
    node('Other', { [native]: 'c', 'data-app-action-sidebar-thread-id': '1' }),
    node('Other', { [native]: 'd', 'data-pinned-content-tab-drop-key': 'codex:x' })];
  vi.stubGlobal('document', { querySelectorAll(s: string) {
    if (s.startsWith('button,[role')) return settings ? [node('Back to app')] : [];
    if (s.includes('Select ChatGPT model') && !settings) return [node('Auto')];
    if (s === '[' + native + ']') return rows;
    if (s.startsWith('a[href')) return [...dirty, node('Pinned chat', { href: '/c/x' }), node('Web', { href: '/c/web' })];
    if (s.startsWith('[class*="user-message"]')) return [{ ...node(selected && ++loads > 1 ? 'new' : 'cached'),
      matches: (selector: string) => selector.includes('MarkdownRoot-') }];
    return [];
  } });
  const session: Session = {
    async run(action, value) {
      const result = renderer(action, value);
      if (typeof result === 'boolean' || 'rows' in result) return result;
      if (action === 'back') settings = false;
      if (action === 'open') {
        expect(value).toBe('b');
        selected = true;
        attrs['data-app-action-sidebar-thread-selected'] = 'true';
      }
      return true;
    }, async attachFiles() { return false; }, async insert() {}, async key() {}, close() {},
  };
  try {
    expect(renderer('read')).toMatchObject({ settings: true, rows: [{ native: 'a' }, { native: 'b', title: 'Topic' }] });
    expect(await openChat(session, 'b', true)).toMatchObject({ settings: false, items: [{ text: 'new' }] });
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    expect(renderer('open', JSON.stringify({ native: 'b' }))).toEqual({ x: 6, y: 7 });
    rows.length = 0;
    expect(renderer('read')).toMatchObject({ rows: [{ native: 'web' }] });
  } finally { vi.unstubAllGlobals(); }
});

it.each(['/conversations', '/conversations/a/send'])('restricts desktop files before a photo-only send on %s', async route => {
  const dir = await mkdtemp(path.join(tmpdir(), 'chatgpt-images-'));
  const { request, close, actions, attachFiles } = await fixture(dir);
  try {
    const { path: file } = await saveMobileUpload(dir, 'image/jpeg', '/9j/');
    for (const imagePaths of [null, file, [], [file + '/../other.jpg'], Array(5).fill(file)]) {
      expect((await request(route, { text: '', imagePaths })).status).toBe(400);
    }
    expect(actions).toEqual([]);
    expect((await request(route, { text: '', imagePaths: [file] })).status).toBe(202);
    expect(attachFiles).toHaveBeenCalledWith([file]);
    expect(actions).toContain('send');
  } finally { close(); await rm(dir, { recursive: true, force: true }); }
}, 15000);
