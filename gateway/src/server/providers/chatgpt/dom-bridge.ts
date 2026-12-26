/// <reference lib="dom" />
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMobileUploadPath } from '../../mobile-uploads.js';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { validDebugSocket } from '../../desktop-bridge.js';

export type Item = { kind: 'user' | 'assistant' | 'thinking'; text: string };
type Row = { title: string; native: string; active: boolean };
type Snapshot = { settings?: boolean; rows: Row[]; items: Item[]; currentModel: string; models: string[]; running: boolean; failed: boolean; mounted: boolean };
type Point = { x: number; y: number };
type Action = 'read' | 'back' | 'switch' | 'mode' | 'open' | 'new' | 'chat' | 'menu' | 'select' | 'older' |
  'model' | 'power' | 'focus' | 'verify' | 'paste' | 'pasteFiles' | 'canSend' | 'send' | 'stop';

// Serialized into the main renderer. Keep all selectors and helpers local.
export function renderer(action: Action, value = ''): Snapshot | boolean | Point {
  const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));
  const visible = (e: HTMLElement) => e.getClientRects().length > 0 && !e.matches(':disabled,[aria-disabled=true]');
  const label = (e: HTMLElement) => (e.innerText || e.textContent || '').trim();
  const click = (e?: HTMLElement | null) => {
    if (!e || !visible(e)) return false;
    const rect = e.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const button = (selector: string) => all(selector).find(visible);
  const controls = all('button,[role=button],[role=tab],[role^=menuitem],[role=option]').filter(visible);
  const option = (name: string) => controls.find(e => e.closest('[role=menu],[role=listbox]') && label(e).split('\n')[0]?.trim().toLowerCase() === name.toLowerCase());
  const model = 'button[aria-label="Select ChatGPT model"]';
  const mode = 'button[aria-label^="Switch mode"]';
  const stop = controls.find(e => e.getBoundingClientRect().left > 350 &&
    (/^stop/i.test(e.ariaLabel || '') || /^stop/i.test(label(e))));
  const editor = button('div.ProseMirror[contenteditable="true"]');
  const send = controls.find(e => /send/i.test(e.ariaLabel || '') && e.getBoundingClientRect().left > 350);
  const back = controls.find(e => /^(?:Back to app|Back to ChatGPT)$/i.test(e.ariaLabel || label(e)));
  switch (action) {
    case 'back': return click(back);
    case 'switch': return !back && (!!button(model) || /ChatGPT/i.test(button(mode)?.ariaLabel || '') || click(button(mode)));
    case 'mode': return !!button(model) || /ChatGPT/i.test(button(mode)?.ariaLabel || '') ||
      click(controls.find(e => /^ChatGPT\b/i.test(label(e)) && e.matches('[role^=menuitem],button')));
    case 'new': return click(controls.find(e => label(e) === 'New chat' && e.getBoundingClientRect().left < 350));
    case 'chat': return click(controls.find(e => label(e) === 'Chat' && e.getBoundingClientRect().left > 500 && e.getBoundingClientRect().top < 120));
    case 'menu': return click(button(model));
    case 'select': return click(button('[role=menu] [aria-label="Select model"]') ?? option('Select model'));
    case 'older': return click(option('Older models'));
    case 'model': return click(option(value));
    case 'power': {
      const slider = button('[role=menu] [role=slider],[aria-label="Power"]');
      if (!slider) return false;
      slider.focus();
      return click(slider);
    }
    case 'focus':
      if (!editor || label(editor)) return false;
      editor.focus();
      return true;
    case 'verify': return !!editor && label(editor).replace(/\r/g, '') === value.trim().replace(/\r/g, '');
    case 'paste': {
      if (!editor) return false;
      document.getSelection()?.selectAllChildren(editor);
      const data = new DataTransfer();
      data.setData('text/plain', value);
      editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      return true;
    }
    case 'pasteFiles': {
      if (!editor) return false;
      editor.focus();
      const data = new DataTransfer();
      for (const { name, type, base64 } of JSON.parse(value)) {
        const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
        data.items.add(new File([bytes], name, { type }));
      }
      return !editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }
    case 'canSend': return !!send;
    case 'send': return click(send);
    case 'stop': return click(stop);
  }
  const nativeRows = all('[data-sidebar-archive-chatgpt-id]');
  const excluded = '[data-sidebar-archive-thread-id],[data-app-action-sidebar-thread-id],[data-pinned-content-tab-drop-key^="codex:"]';
  const activeSelector = '[aria-current=page],[aria-current=true],[aria-selected=true],[data-active=true],[data-state=active],.active';
  const byId = new Map<string, { row: Row; element: HTMLElement }>();
  for (const e of nativeRows.length ? nativeRows : all('a[href*="/c/"]')) {
    if (e.closest(excluded) || e.querySelector(excluded) || (!nativeRows.length && e.closest('main,[role=main]'))) continue;
    const native = nativeRows.length ? e.getAttribute('data-sidebar-archive-chatgpt-id') : e.getAttribute('href')?.match(/\/c\/([\w-]+)/)?.[1];
    const title = (e.getAttribute('aria-label') || label(e)).split('\n')[0]!.trim();
    if (!native || !title || /^Pinned chat/i.test(title) || (!nativeRows.length && /^Pinned chat/i.test(label(e)))) continue;
    const active = e.getAttribute('aria-current') === 'page' || e.getAttribute('data-app-action-sidebar-thread-selected') === 'true' || e.matches(activeSelector);
    const previous = byId.get(native);
    if (!previous || (!visible(previous.element) && visible(e))) {
      byId.set(native, { row: { native, title, active: active || !!previous?.row.active }, element: e });
    } else if (active) previous.row.active = true;
  }
  const rows = Array.from(byId.values(), entry => entry.row);
  if (action === 'open') {
    const id = value.startsWith('{') ? JSON.parse(value)?.native : value;
    const entry = byId.get(id)?.element;
    entry?.scrollIntoView({ block: 'center' });
    return click(entry);
  }
  const user = '[class*="user-message"],[data-message-author-role=user]';
  const assistant = '[class*="MarkdownRoot-"],[data-message-author-role=assistant]';
  function extractAssistantMarkdown(e: HTMLElement): string {
    type Fiber = { memoizedProps?: Record<string, unknown>; return?: Fiber };
    const key = Object.keys(e).find(k => k.startsWith('__reactFiber'));
    let fiber: Fiber | undefined = key ? Reflect.get(e, key) : undefined;
    for (let depth = 0; fiber && depth < 12; depth++, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      let raw: string | undefined;
      if (typeof props.children === 'string' && props.children.trim() &&
          ('textStyle' in props || 'renderRoot' in props || 'directives' in props)) raw = props.children;
      else if (typeof props.text === 'string' && props.text.trim() &&
          ('splitRichBlocks' in props || 'isHumanAuthored' in props)) raw = props.text;
      if (raw) return raw
        .replace(/\uE200entity\uE202\["[^"]*","([^"]+)"[^\uE201]*\]\uE201/g, '$1')
        .replace(/\uE200(?:cite|filecite|search|navlist)\uE202[^\uE200\uE201\r\n]*(?:\uE201|$)/g, '')
        .trim();
    }
    if (e.nodeType !== 1 || !e.childNodes?.length) return label(e);

    const block = (body: string) => body ? `\n\n${body}\n\n` : '';
    const fence = (body: string, min: number) => {
      for (const run of body.matchAll(/`+/g)) min = Math.max(min, run[0].length + 1);
      return '`'.repeat(min);
    };
    const texOf = (el: Element) => el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim()
      || el.getAttribute('data-tex')?.trim() || el.getAttribute('data-latex')?.trim();
    function serialize(node: Node, literal = false): string {
      if (node.nodeType === 3) {
        const text = node.textContent ?? '';
        return literal ? text : text.replace(/\n{3,}/g, '\n\n');
      }
      if (node.nodeType !== 1) return '';
      const el = node as Element;
      const tag = el.tagName.toUpperCase();
      if (/^(BUTTON|SVG|STYLE|SCRIPT|TEXTAREA|INPUT)$/.test(tag)) return '';
      if (tag === 'BR') return '\n';
      const children = Array.from(el.childNodes);
      if (literal) return children.map(child => serialize(child, true)).join('');
      const display = el.matches('.katex-display, .math-display') || (tag === 'MATH' && el.getAttribute('display') === 'block');
      if (display || tag === 'MATH' || el.matches('.katex, .math-inline')) {
        const tex = texOf(el);
        if (tex) return display || /[\r\n]/.test(tex) ? block(`$$\n${tex}\n$$`) : `$${tex}$`;
      }
      if (el.matches('.katex-html')) {
        const sibling = el.parentElement?.querySelector(':scope > .katex-mathml');
        if (el.closest('.katex, .katex-display, .math-inline, .math-display') || (sibling && texOf(sibling))) return '';
      }
      if (tag === 'PRE' || tag === 'CODE') {
        const code = tag === 'PRE' ? el.querySelector('code') ?? el : el;
        const body = serialize(code, true);
        const ticks = fence(body, tag === 'PRE' ? 3 : 1);
        if (tag === 'PRE') {
          const classes = [code.getAttribute('class'), el.getAttribute('class')].join(' ');
          const lang = classes.match(/\blanguage-([a-z0-9_+-]+)/i)?.[1] ?? '';
          return block(`${ticks}${lang}\n${body}${body.endsWith('\n') ? '' : '\n'}${ticks}`);
        }
        const pad = /^`|`$/.test(body) ? ' ' : '';
        return ticks + pad + body + pad + ticks;
      }
      if (tag === 'UL' || tag === 'OL') {
        const start = Number(el.getAttribute('start') ?? 1);
        const lines = Array.from(el.children).filter(item => item.tagName === 'LI').map((item, i) => {
          const prefix = tag === 'OL' ? `${start + i}. ` : '- ';
          return prefix + serialize(item).trim().replace(/\n/g, '\n' + ' '.repeat(prefix.length));
        });
        return el.parentElement?.tagName === 'LI' ? '\n' + lines.join('\n') + '\n' : block(lines.join('\n'));
      }
      if (tag === 'TABLE') {
        const rows = Array.from((el as HTMLTableElement).rows, row => Array.from(row.cells, cell =>
          serialize(cell).trim().replace(/\|/g, '\\|').replace(/\n+/g, '<br>')));
        if (!rows.length) return '';
        rows.splice(1, 0, rows[0]!.map(() => '---'));
        return block(rows.map(row => `| ${row.join(' | ')} |`).join('\n'));
      }
      // Merge block boundaries without collapsing blank lines inside code or TeX.
      let inner = '';
      for (const child of children) {
        const part = serialize(child);
        if (inner.endsWith('\n') && part.startsWith('\n')) {
          inner = inner.replace(/\n+$/, '') + '\n\n' + part.replace(/^\n+/, '');
        } else inner += part;
      }
      if (/^H[1-6]$/.test(tag)) return block('#'.repeat(Number(tag[1])) + ' ' + inner.trim());
      if (/^(STRONG|B|EM|I|DEL|S)$/.test(tag)) {
        const mark = tag === 'STRONG' || tag === 'B' ? '**' : tag === 'EM' || tag === 'I' ? '*' : '~~';
        const core = inner.trim();
        return core ? inner.replace(core, () => mark + core + mark) : inner;
      }
      if (tag === 'BLOCKQUOTE') return block(inner.trim().replace(/^/gm, '> '));
      if (tag === 'HR') return block('---');
      if (tag === 'A') {
        const href = el.getAttribute('href') ?? '';
        if (inner.trim() && /^(https?:\/\/|mailto:)/i.test(href)) return `[${inner}](${href})`;
      }
      return tag === 'P' || tag === 'DIV' ? block(inner.trim()) : inner;
    }
    return serialize(e).trim();
  }
  const items: Item[] = [];
  for (const e of all(user + ',' + assistant + ',[role=status],button,span,div')) {
    const kind = e.matches(user) ? 'user' : e.matches(assistant) ? 'assistant' : 'thinking';
    if (e.closest('div.ProseMirror,[contenteditable=true]') || e.parentElement?.closest(user + ',' + assistant) || kind === 'thinking' && e.childElementCount) continue;
    const text = kind === 'assistant' ? extractAssistantMarkdown(e) : label(e) || (kind === 'user' && e.querySelector?.('img') ? '[图片]' : '');
    if (!text || kind === 'thinking' && !/^(?:Pro thinking|Thinking|Thought for .+)(?:[.… ]*)$/i.test(text)) continue;
    if (kind === 'thinking' && e.closest('[role=menu],nav,aside,' + model)) continue;
    items.push({ kind, text });
  }
  const currentModel = (button(model) ?? all(model)[0])?.innerText?.trim() ?? '';
  const models = all('[role=menu] button,[role=menu] [role^=menuitem],[role=listbox] [role=option]').map(e => label(e).split('\n')[0]!)
    .filter(s => /^(?:GPT-|Auto$|Instant$|Thinking$|\d+ Pro$)/i.test(s));
  return { settings: !!back, rows, currentModel, models, items, running: !!stop, mounted: !!all(model).length || !!rows.length || !!all(mode).length || !!back,
    failed: !!button('[data-testid=error-message],[data-message-error]') };
}

export interface Session {
  run(action: Action, value?: string): Promise<boolean | Snapshot>;
  attachFiles(paths: string[]): Promise<boolean>;
  insert(text: string): Promise<void>;
  key(name: 'End' | 'Escape' | 'ArrowRight'): Promise<void>;
  close(): void;
}
export async function connect(dataDir?: string): Promise<Session> {
  const response = await fetch('http://127.0.0.1:9229/json/list', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  const pages: unknown = await response.json();
  const targets = Array.isArray(pages) ? pages.filter(p => p?.type === 'page') : [];
  const url: unknown = (targets.find(p => p.url === 'app://-/index.html') ?? targets.find(p => /^app:\/\/-\/index\.html(?:[?#]|$)/.test(p.url)))?.webSocketDebuggerUrl;
  if (typeof url !== 'string' || !validDebugSocket(url, 9229) || !/^ws:\/\/127\.0\.0\.1:9229\/devtools\/page\/[\w-]+$/.test(url)) throw Error();
  const ws = new WebSocket(url, { handshakeTimeout: 5000, maxPayload: 8 << 20 });
  ws.on('error', () => ws.terminate());
  await once(ws, 'open');
  let seq = 0;
  const call = <T = Snapshot | boolean | Point>(method: string, params: object) => new Promise<T>((resolve, reject) => {
    const id = ++seq;
    const timeout = setTimeout(() => ws.terminate(), 8000);
    function cleanup() { clearTimeout(timeout); ws.off('message', receive); ws.off('close', fail); }
    function fail() { cleanup(); reject(Error()); }
    function receive(raw: WebSocket.RawData) {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.id !== id) return;
        if (msg.error || msg.result.exceptionDetails) return fail();
        cleanup();
        resolve(method === 'Runtime.evaluate' ? msg.result.result?.value : msg.result);
      } catch { fail(); }
    }
    ws.on('message', receive).once('close', fail);
    ws.send(JSON.stringify({ id, method, params }));
  });
  return {
    async run(action, value = '') {
      const result = await call('Runtime.evaluate', { returnByValue: true,
        expression: '((__name)=>(' + renderer.toString() + ')(' + JSON.stringify(action) + ',' + JSON.stringify(value) + '))(fn=>fn)' });
      if (typeof result === 'boolean' || !('x' in result)) return result;
      const { x, y } = result;
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      if (action === 'older') {
        await delay(450);
        if (await call('Runtime.evaluate', { expression: 'document.querySelectorAll("[role=menu]").length > 1', returnByValue: true })) return true;
      }
      for (const type of ['mousePressed', 'mouseReleased']) {
        await call('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x, y });
      }
      await delay(150);
      return true;
    },
    async attachFiles(this: Session, paths) {
      if (!dataDir || !paths.length || paths.length > 4 || !paths.every(file => isMobileUploadPath(dataDir, file))) return false;
      const { root } = await call<{ root: { nodeId: number; documentURL: string } }>('DOM.getDocument', { depth: 0 });
      if (!/^app:\/\/-\/index\.html(?:[?#]|$)/.test(root.documentURL)) return false;
      const { nodeId } = await call<{ nodeId: number }>('DOM.querySelector', {
        nodeId: root.nodeId,
        // Never populate an unrelated picker, such as an account avatar input.
        selector: 'form:has(div.ProseMirror:focus) input[type="file"]:not(:disabled)' + (paths.length > 1 ? '[multiple]' : ''),
      });
      if (nodeId) {
        await call('DOM.setFileInputFiles', { files: paths, nodeId });
        return true;
      }
      const files = [];
      for (const file of paths) {
        if (!isMobileUploadPath(dataDir, file)) return false;
        const type = file.endsWith('.jpg') ? 'image/jpeg' : 'image/' + path.extname(file).slice(1);
        files.push({ name: path.basename(file), type, base64: (await readFile(file)).toString('base64') });
      }
      return await this.run('pasteFiles', JSON.stringify(files)) === true;
    },
    async insert(text) { await call('Input.insertText', { text }); },
    async key(key) { for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent',
      { type, key, code: key, windowsVirtualKeyCode: key === 'End' ? 35 : key === 'ArrowRight' ? 39 : 27 }); },
    close: () => ws.close(),
  };
}

export class BridgeError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export function rowId(row: Row) {
  return /^[\w-]{1,128}$/.test(row.native) ? row.native : 'cg-' +
    createHash('sha1').update(row.title.normalize('NFKC').replace(/\s+/g, ' ').trim()).digest('hex').slice(0,16);
}
export async function snapshot(s: Session) {
  const data = await s.run('read');
  if (typeof data === 'boolean') throw Error();
  const activeRows = data.rows.filter(r => r.active);
  return { ...data, active: activeRows.length === 1 ? activeRows[0] : undefined };
}
async function attempt(s: Session, action: Action, value = '', tries = 12) {
  for (let n = 0; n < tries; n++) {
    if (await s.run(action, value)) return true;
    await delay(120);
  }
  return false;
}
function ensure(ok: unknown): asserts ok {
  if (!ok) throw new BridgeError(409, '请检查桌面 ChatGPT 的会话和模型状态。');
}
export async function openChat(s: Session, id?: string, history = false) {
  const leaving = await s.run('back');
  ensure(await attempt(s, 'switch', '', leaving ? 25 : 12));
  ensure(await attempt(s, 'mode'));
  if (!id) {
    ensure(await attempt(s, 'new'));
    await attempt(s, 'chat', '', 3);
    return;
  }
  let data = await snapshot(s);
  for (let n = 0; n < 10 && !data.rows.some(row => rowId(row) === id); n++) {
    await delay(120);
    data = await snapshot(s);
  }
  const target = data.rows.find(row => rowId(row) === id);
  if (!target) throw new BridgeError(404, '未找到此 ChatGPT 对话。');
  const alreadyActive = data.active && rowId(data.active) === id && !data.settings;
  if (alreadyActive && (!history || data.items.length)) return data;
  if (!alreadyActive) ensure(await attempt(s, 'open', target.native));
  const before = JSON.stringify(data.items);
  for (let n = 0; n < 25; n++) {
    await delay(200);
    const view = await snapshot(s);
    if (view.settings) continue;
    const changed = view.items.length > 0 && JSON.stringify(view.items) !== before;
    if (view.active && rowId(view.active) === id && (!history || changed || n === 24)) return view;
    if (history && !view.active && changed && view.rows.some(row => rowId(row) === id)) return view;
  }
  throw new BridgeError(409, '会话切换尚未完成。');
}
export async function submit(s: Session, text: string, model?: string, id?: string, imagePaths: string[] = []) {
  if (model && (await snapshot(s)).currentModel !== model) {
    ensure(await attempt(s, 'menu'));
    try {
      const target = model === '6 Pro' ? 'GPT-6' : model;
      const direct = model !== '6 Pro' && await attempt(s, 'model', target, 2);
      if (!direct) await attempt(s, 'select', '', 4);
      if (!direct && !await attempt(s, 'model', target, 6)) {
        ensure(await attempt(s, 'older'));
        ensure(await attempt(s, 'model', target));
      }
      if (model === '6 Pro') {
        if (!await attempt(s, 'power', '', 3)) {
          ensure(await attempt(s, 'menu'));
          ensure(await attempt(s, 'power'));
        }
        await s.key('End');
        for (let i = 0; i < 5; i++) {
          await delay(100);
          if (/6\s*Pro/i.test((await snapshot(s)).currentModel)) break;
          await s.key('ArrowRight');
        }
      }
    } finally { await s.key('Escape'); }
    if (model === '6 Pro') {
      await delay(180);
      ensure(/6\s*Pro/i.test((await snapshot(s)).currentModel));
    }
  }
  const target = await snapshot(s);
  ensure(!target.running && (id ? target.active && rowId(target.active) === id : target.items.length === 0));
  ensure(await attempt(s, 'focus'));
  // Refuse to send a desktop draft or a stale attachment from a failed submission.
  ensure(!await s.run('canSend'));
  if (imagePaths.length) {
    ensure(await s.attachFiles(imagePaths));
    await delay(800);
    ensure(await attempt(s, 'canSend', '', 60));
    const attached = await snapshot(s);
    ensure(!attached.running && (id ? attached.active && rowId(attached.active) === id : attached.items.length === 0));
    ensure(await s.run('verify', ''));
  }
  if (text.trim()) {
    if (imagePaths.length) ensure(await s.run('focus'));
    try { await s.insert(text); } catch { /* verify before falling back */ }
    if (!await s.run('verify', text)) {
      ensure(await s.run('paste', text));
      ensure(await s.run('verify', text));
    }
  }
  ensure(await attempt(s, 'canSend'));
  const ready = await snapshot(s);
  ensure(!ready.running && (id ? ready.active && rowId(ready.active) === id : ready.items.length === 0));
  ensure(await s.run('verify', text));
  ensure(await s.run('send'));
}
export class Bridge {
  private tail = Promise.resolve();
  constructor(private create = connect) {}
  run<T>(work: (s: Session) => Promise<T>): Promise<T> {
    const task = this.tail.then(async () => {
      const session = await this.create();
      try { return await work(session); } finally { session.close(); }
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }
}
