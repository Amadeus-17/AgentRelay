import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

export async function withProbe(Probe: () => null, check: (root: ReturnType<typeof createRoot>) => Promise<void>) {
  const container = { nodeType: 1, tagName: 'DIV', addEventListener() {}, ownerDocument: { addEventListener() {} } };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    HTMLIFrameElement: class {}, setTimeout, clearTimeout, setInterval, clearInterval,
  } });
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await act(() => root.render(createElement(Probe)));
    await check(root);
  } finally {
    await act(() => root.unmount());
    if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment);
    else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    if (saved) Object.defineProperty(globalThis, 'window', saved);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}
