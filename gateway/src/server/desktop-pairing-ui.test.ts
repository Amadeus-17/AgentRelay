import { describe, expect, it, vi } from 'vitest';

import { managerClient, managerPage } from './desktop-pairing-ui.js';

interface MockElement {
  id: string;
  tagName: string;
  className: string;
  textContent: string;
  title: string;
  type: string;
  src: string;
  value: string;
  hidden: boolean;
  disabled: boolean;
  open: boolean;
  scrollTop: number;
  scrollHeight: number;
  style: Record<string, string>;
  dataset: Record<string, string>;
  children: MockElement[];
  listeners: Map<string, Array<(...args: unknown[]) => unknown>>;
  addEventListener: (event: string, handler: (...args: unknown[]) => unknown) => void;
  dispatch: (event: string) => Promise<void>;
  replaceChildren: (...nodes: MockElement[]) => void;
  append: (...nodes: MockElement[]) => void;
  appendChild: (node: MockElement) => MockElement;
  removeChild: (node: MockElement) => MockElement;
  setAttribute: (name: string, val: string) => void;
  removeAttribute: (name: string) => void;
  select: () => void;
}

function createMockElement(tagName: string, id = '', hidden = false): MockElement {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const element: MockElement = {
    id,
    tagName: tagName.toUpperCase(),
    className: '',
    textContent: '',
    title: '',
    type: '',
    src: '',
    value: '',
    hidden,
    disabled: false,
    open: false,
    scrollTop: 0,
    scrollHeight: 240,
    style: {},
    dataset: {},
    children: [],
    listeners,
    addEventListener(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
    async dispatch(event) {
      for (const handler of listeners.get(event) ?? []) {
        await handler();
      }
    },
    replaceChildren(...nodes) {
      element.children = [...nodes];
      element.textContent = nodes.map(node => node.textContent).join(' ');
    },
    append(...nodes) {
      element.children.push(...nodes);
      element.textContent = element.children.map(node => node.textContent).join(' ');
    },
    appendChild(node) {
      element.children.push(node);
      return node;
    },
    removeChild(node) {
      element.children = element.children.filter(child => child !== node);
      return node;
    },
    setAttribute(name, val) {
      if (name === 'hidden') element.hidden = true;
      if (name === 'id') element.id = val;
    },
    removeAttribute(name) {
      if (name === 'src') element.src = '';
      if (name === 'hidden') element.hidden = false;
    },
    select() {},
  };
  return element;
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function extractPageIds(html: string): Set<string> {
  const ids = new Set<string>();
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    if (match[1]) ids.add(match[1]);
  }
  return ids;
}

function mountClient(fetchImpl: (url: string, init?: RequestInit) => Promise<{ status: number; ok: boolean; json: () => Promise<unknown> }>) {
  const elements = new Map<string, MockElement>();
  for (const match of managerPage.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"([^>]*)>/gi)) {
    const tag = match[1]!;
    const id = match[2]!;
    const rest = match[3] ?? '';
    const isHidden = /\bhidden\b/i.test(match[0]);
    const el = createMockElement(tag, id, isHidden);
    if (/\bdisabled\b/i.test(rest) || /\bdisabled\b/i.test(match[0])) el.disabled = true;
    elements.set(id, el);
  }

  const docListeners = new Map<string, Array<() => unknown>>();
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const timeouts: Array<{ fn: () => void; ms: number; id: number }> = [];
  let nextTimerId = 1;
  let clipboardText = '';
  let confirmResult = true;

  const mockDocument = {
    hidden: false,
    body: createMockElement('body'),
    getElementById(id: string) {
      const found = elements.get(id);
      if (!found) throw new Error(`Missing DOM id: ${id}`);
      return found;
    },
    createElement(tag: string) {
      return createMockElement(tag);
    },
    execCommand() {
      return true;
    },
    addEventListener(event: string, fn: () => unknown) {
      const list = docListeners.get(event) ?? [];
      list.push(fn);
      docListeners.set(event, list);
    },
    async emit(event: string) {
      for (const fn of docListeners.get(event) ?? []) {
        await fn();
      }
    },
  };

  const mockWindow = {
    confirm: vi.fn(() => confirmResult),
  };

  const mockNavigator = {
    clipboard: {
      writeText: vi.fn(async (text: string) => {
        clipboardText = text;
      }),
    },
  };

  const runner = new Function(
    'document',
    'window',
    'navigator',
    'fetch',
    'setInterval',
    'clearInterval',
    'setTimeout',
    'clearTimeout',
    managerClient,
  );

  runner(
    mockDocument,
    mockWindow,
    mockNavigator,
    fetchImpl,
    (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      intervals.push({ fn, ms });
      return id;
    },
    () => {},
    (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timeouts.push({ fn, ms, id });
      return id;
    },
    () => {},
  );

  return {
    el: (id: string) => elements.get(id)!,
    document: mockDocument,
    window: mockWindow,
    intervals,
    timeouts,
    getClipboard: () => clipboardText,
    setConfirm: (val: boolean) => { confirmResult = val; },
  };
}

describe('desktop-pairing-ui static & CSP contracts', () => {
  it('preserves required landmarks, strict CSP rules, zero inline handlers, and zero external URLs in managerPage', () => {
    expect(managerPage).toContain('<title>AgentRelay · 接力</title>');
    expect(managerPage).toContain('<h1>AgentRelay</h1>');
    expect(managerPage).toContain('用 AgentRelay 安卓 App 扫描此配对二维码');
    expect(managerPage).toContain('<script src="/deskduo/manage.js" defer></script>');
    expect(managerPage).toContain('<a href="/"');
    expect(managerPage).toContain('打开登录页</a>');

    // Only a single external same-origin script tag and a single style block in <head>.
    const scriptTags = [...managerPage.matchAll(/<script\b[^>]*>/gi)];
    expect(scriptTags).toHaveLength(1);
    expect(scriptTags[0]?.[0]).toBe('<script src="/deskduo/manage.js" defer>');
    expect([...managerPage.matchAll(/<style\b[^>]*>/gi)]).toHaveLength(1);

    // Zero inline event handlers (e.g., onclick=, onload=, onerror=) and zero inline style= attributes.
    expect(managerPage).not.toMatch(/\bon\w+\s*=/i);
    expect(managerPage).not.toMatch(/\bstyle\s*=/i);

    // Zero external http:// or https:// links anywhere in managerPage.
    expect(managerPage).not.toMatch(/https?:\/\//i);
  });

  it('parses managerClient cleanly as valid JavaScript and never uses innerHTML', () => {
    expect(() => new Function(managerClient)).not.toThrow();
    expect(managerClient).not.toContain('innerHTML');
    expect(managerClient).not.toContain('outerHTML');
    expect(managerClient).not.toContain('insertAdjacentHTML');
  });

  it('ensures every el(...) DOM id referenced in managerClient exists in managerPage', () => {
    const pageIds = extractPageIds(managerPage);
    const clientIds = [...managerClient.matchAll(/\bel\(\s*['"]([^'"]+)['"]\s*\)/g)].map(match => match[1]!);

    expect(clientIds.length).toBeGreaterThan(20);
    for (const id of new Set(clientIds)) {
      expect(pageIds.has(id), `Expected managerPage to contain id="${id}"`).toBe(true);
    }

    // Ensure el(...) is never called with a non-literal dynamic expression (except its own declaration).
    const allElCalls = [...managerClient.matchAll(/\bel\(([^)]*)\)/g)].map(match => match[1]!.trim());
    for (const arg of allElCalls) {
      expect(arg).toMatch(/^['"][^'"]+['"]$/);
    }
  });
});

describe('desktop-pairing-ui client runtime behavior', () => {
  it('renders full 3-provider state, connections, endpoints, diagnostic summary, pairing offer, and logs', async () => {
    const fullState = {
      hostname: 'QL',
      version: '0.6.56',
      startedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
      codex: 'ready',
      offerActive: false,
      entry: {
        ready: true,
        urls: ['https://100.64.0.83:4546'],
        lanUrls: ['https://192.168.10.7:4547'],
        fingerprint: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        label: '等待局域网或 Tailscale 地址',
      },
      connections: {
        total: 2,
        mobile: 1,
        web: 1,
        foreground: 1,
        providerRpc: true,
      },
      providers: {
        codex: { status: 'ready', transport: 'desktop', label: '已连接', capabilities: { unifiedWs: true } },
        antigravity: {
          status: 'ready',
          label: '已连接',
          scope: 'global',
          indexing: false,
          conversationCount: 12,
          runningCount: 1,
          capabilities: { send: true, images: true, setModel: true, approve: true, stop: true },
        },
        claude: {
          status: 'ready',
          label: 'WSL 已就绪',
          runtimeLabel: 'WSL · Ubuntu-24.04 · ql',
          message: 'WSL 守护进程已就绪',
          capabilities: { list: true, send: true, approve: true },
        },
      },
      devices: [{ id: 'a'.repeat(64), name: 'AgentRelay · Android', lastSeenAt: new Date().toISOString() }],
    };

    let offerActive = false;
    const calls: string[] = [];
    const ui = mountClient(async (url, init) => {
      calls.push(url);
      if (url === '/deskduo/state') {
        return { status: 200, ok: true, json: async () => ({ ...fullState, offerActive }) };
      }
      if (url === '/deskduo/logs') {
        return { status: 200, ok: true, json: async () => ({ lines: ['[INFO] gateway ready', '[INFO] redacted=***'], files: ['gateway.log'] }) };
      }
      if (url === '/deskduo/offer') {
        offerActive = true;
        return {
          status: 200,
          ok: true,
          json: async () => ({
            image: 'data:image/png;base64,iVBORw0KGgo=',
            expiresAt: Date.now() + 600_000,
            pairingText: '{"v":1,"code":"secret-code"}',
          }),
        };
      }
      if (url === '/deskduo/revoke') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string };
        expect(body.id).toBe('a'.repeat(64));
        fullState.devices = [];
        return { status: 200, ok: true, json: async () => ({ ok: true }) };
      }
      return { status: 200, ok: true, json: async () => ({ ok: true }) };
    });

    await flush();

    expect(ui.el('badge-version').textContent).toBe('v0.6.56');
    expect(ui.el('badge-host').textContent).toBe('主机 · QL');
    expect(ui.el('badge-uptime').textContent).toContain('已运行 12 分钟');

    expect(ui.el('codex-status').textContent).toBe('已连接');
    expect(ui.el('codex-channel').textContent).toBe('Desktop App · 统一 /ws');

    expect(ui.el('ag-status').textContent).toBe('已连接');
    expect(ui.el('ag-mode').textContent).toBe('全局 Sidecar');
    expect(ui.el('ag-stats').textContent).toBe('12 条会话 · 1 个运行中');

    expect(ui.el('claude-status').textContent).toBe('WSL 已就绪');
    expect(ui.el('claude-runtime').textContent).toBe('WSL · Ubuntu-24.04 · ql');
    expect(ui.el('claude-message').textContent).toBe('WSL 守护进程已就绪');

    expect(ui.el('conn-mobile').textContent).toBe('1');
    expect(ui.el('conn-total').textContent).toBe('2');
    expect(ui.el('conn-foreground').textContent).toBe('1');
    expect(ui.el('ws-rpc-text').textContent).toBe('统一 WS 控制面：已启用');

    expect(ui.el('fp-short').textContent).toBe('abcdef0123456789…');
    await ui.el('copy-fp').dispatch('click');
    expect(ui.getClipboard()).toBe(fullState.entry.fingerprint);

    // Pair offer & copy
    await ui.el('pair').dispatch('click');
    await flush();
    expect(ui.el('qr').hidden).toBe(false);
    expect(ui.el('qr').src).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(ui.el('copy').hidden).toBe(false);
    expect(ui.el('expires').textContent).toContain('剩余有效期');

    // Device revocation with confirmation
    const revokeBtn = ui.el('devices').children[0]?.children[1];
    expect(revokeBtn?.textContent).toBe('撤销');
    await revokeBtn!.dispatch('click');
    await flush();
    expect(ui.window.confirm).toHaveBeenCalledTimes(1);
    expect(ui.el('device-count').textContent).toBe('0 台设备');

    // Diagnostic summary must include key telemetry and never leak pairing secrets.
    await ui.el('copy-diag').dispatch('click');
    await flush();
    const summary = ui.getClipboard();
    expect(summary).toContain('v0.6.56');
    expect(summary).toContain('Codex: 已连接');
    expect(summary).toContain('Antigravity: 已连接');
    expect(summary).toContain('Claude Code CLI: WSL 已就绪');
    expect(summary).not.toContain('secret-code');

    // Logs panel fetches /deskduo/logs when opened and scrolls to bottom.
    ui.el('logs-panel').open = true;
    await ui.el('logs-panel').dispatch('toggle');
    await flush();
    expect(calls).toContain('/deskduo/logs');
    expect(ui.el('logs-output').textContent).toContain('[INFO] gateway ready');
    expect(ui.el('logs-output').scrollTop).toBe(ui.el('logs-output').scrollHeight);

    // Live refresh interval is 8000ms and respects document.hidden.
    const poll = ui.intervals.find(item => item.ms === 8000);
    expect(poll).toBeDefined();
    const countBeforeHidden = calls.filter(c => c === '/deskduo/state').length;
    ui.document.hidden = true;
    poll!.fn();
    await flush();
    expect(calls.filter(c => c === '/deskduo/state').length).toBe(countBeforeHidden);

    ui.document.hidden = false;
    await ui.document.emit('visibilitychange');
    await flush();
    expect(calls.filter(c => c === '/deskduo/state').length).toBe(countBeforeHidden + 1);
  });

  it('gracefully handles partial state fixtures and reveals #login on 401', async () => {
    let unauthorized = true;
    const ui = mountClient(async () => {
      if (unauthorized) {
        return { status: 401, ok: false, json: async () => ({ error: '需要管理员登录' }) };
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({
          codex: 'offline',
          offerActive: false,
          entry: { ready: false, urls: [], label: '等待局域网或 Tailscale 地址' },
          devices: [],
        }),
      };
    });

    await flush();
    expect(ui.el('login').hidden).toBe(false);

    unauthorized = false;
    await ui.el('refresh-btn').dispatch('click');
    await flush();
    expect(ui.el('login').hidden).toBe(true);
    expect(ui.el('codex-status').textContent).toBe('等待桌面连接');
    expect(ui.el('ag-status').textContent).toBe('未启用');
    expect(ui.el('claude-status').textContent).toBe('未启用');
    expect(ui.el('conn-mobile').textContent).toBe('—');
  });
});
