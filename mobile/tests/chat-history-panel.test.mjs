import { afterEach, expect, test, vi } from 'vitest';
import { ChatHistory } from '../src/ui/ChatHistory';
import { readingPositions } from '../src/reading-positions';

// Run the panel's layout effects after attaching a measured scroll pane.
// Preserve refs across renders, with no browser or timing dependency.
const hooks = vi.hoisted(() => ({ refs: [], index: 0, effects: [], virtual: {} }));
vi.mock('react', async importOriginal => ({
  ...await importOriginal(),
  useRef: current => hooks.refs[hooks.index++] ??= { current },
  useState: init => [typeof init === 'function' ? init() : init, vi.fn()],
  useCallback: fn => fn,
  useMemo: fn => fn(),
  useEffect: () => {},
  useLayoutEffect: fn => hooks.effects.push(fn),
}));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: options => Object.assign(hooks.virtual, { options }),
}));
vi.mock('../../gateway/src/client/components/MarkdownText', () => ({ MarkdownText: () => null }));

const conversationRef = { gateway: 'https://test', provider: 'codex', conversationId: 'old' };
const user = key => ({ key, kind: 'user', text: key });
afterEach(() => {
  vi.unstubAllGlobals();
  readingPositions.set(conversationRef, null);
});

function mount() {
  hooks.refs = [];
  let resize, frame, offset = 0;
  const observed = new Set();
  vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
  vi.stubGlobal('CSS', { escape: key => key });
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { resize = callback; }
    observe(node) { observed.add(node); }
  });
  vi.stubGlobal('requestAnimationFrame', fn => { frame = fn; return 1; });
  const pane = {
    clientHeight: 400, scrollHeight: 1400, firstElementChild: {}, rowStart: 100,
    get scrollTop() { return offset; },
    set scrollTop(value) { offset = Math.min(value, this.scrollHeight - this.clientHeight); },
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: selector => selector.includes('message:first')
      ? { getBoundingClientRect: () => ({ top: pane.rowStart - offset }) } : null,
  };
  const virtual = hooks.virtual = {
    getTotalSize: () => pane.scrollHeight,
    scrollToEnd: vi.fn(),
    getVirtualItems: () => Array.from({ length: virtual.options.count }, (_, index) =>
      ({ index, start: index * 100, end: (index + 1) * 100 })),
  };
  const loadOlder = vi.fn();
  function render(messages) {
    hooks.index = 0;
    const panel = ChatHistory({ conversationRef, messages, ready: true, hasOlder: true, loadOlder });
    const { props } = panel.type(panel.props);
    props.ref.current = pane;
    hooks.effects.splice(0).forEach(effect => effect());
    return props;
  }
  const messages = [user('first'), user('last')];
  const props = render(messages);
  const scroll = top => {
    pane.scrollTop = top;
    props.onScroll({ currentTarget: pane });
  };
  return { pane, virtual, messages, render, props, loadOlder, scroll, observed,
    resize: () => resize(), frame: () => frame() };
}

test.each(['message:first', 'message:outside-page'])('opens at bottom despite saved %s', rowKey => {
  readingPositions.set(conversationRef, { rowKey, inset: 20 });
  const { pane, virtual, loadOlder, scroll } = mount();
  expect(virtual.scrollToEnd).toHaveBeenCalled();
  expect(pane.scrollTop).toBe(1000);
  scroll(0);
  expect(loadOlder).not.toHaveBeenCalled();
});

test('layout scroll and delayed row growth keep the untouched panel following', () => {
  const { pane, observed, virtual, resize, scroll, loadOlder } = mount();
  expect(observed).toEqual(new Set([pane, pane.firstElementChild]));
  pane.scrollHeight += 900;
  scroll(120);
  expect(virtual.shouldAdjustScrollPositionOnItemSizeChange({ start: 0 }, 900, { scrollOffset: 120 })).toBe(false);
  resize();
  expect(pane.scrollTop).toBe(1900);
  expect(loadOlder).not.toHaveBeenCalled();
});

test('upward gesture loads older rows and holds the visible message through remeasurement', () => {
  const { pane, props, scroll, resize, loadOlder, render, messages, frame } = mount();
  props.onTouchStart();
  scroll(125);
  expect(loadOlder).toHaveBeenCalledTimes(1);
  pane.rowStart += 300;
  pane.scrollHeight += 300;
  render([user('older'), ...messages]);
  expect(pane.rowStart - pane.scrollTop).toBe(-25);
  pane.rowStart += 72;
  pane.scrollHeight += 72;
  resize();
  frame();
  expect(pane.rowStart - pane.scrollTop).toBe(-25);
});
