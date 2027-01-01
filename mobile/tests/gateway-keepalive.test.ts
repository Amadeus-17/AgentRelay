import { expect, it, vi } from 'vitest';
import { useGateway } from '../src/gateway';

const mock = vi.hoisted(() => ({
  connect: vi.fn(),
  state: { phase: 'restoring', name: 'desktop' },
  listeners: new Map<string, Function>(),
  cleanup: [] as Function[],
}));

vi.mock('react', () => ({
  useEffect(effect: Function) {
    const cleanup = effect();
    if (cleanup) mock.cleanup.push(cleanup);
  },
  useRef: (current: unknown) => ({ current }),
  useState: (value: unknown) => [value, (next: any) => {
    if (value && typeof value === 'object') mock.state = typeof next === 'function' ? next(mock.state) : next;
  }],
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'android', isNativePlatform: () => true },
  registerPlugin: () => ({
    restorePairing: async () => ({ phase: 'offline', name: 'desktop', origin: 'https://desktop' }),
    connect: mock.connect,
    disconnect: async () => ({ phase: 'offline', name: 'desktop' }),
    getState: async () => ({ enabled: false }),
    addListener: async (name: string, listener: Function) => {
      mock.listeners.set(name, listener);
      return { remove() {} };
    },
  }),
}));
vi.mock('@capacitor/app', async () => ({ App: (await import('@capacitor/core')).registerPlugin('App') }));
vi.mock('@capacitor/network', async () => ({ Network: (await import('@capacitor/core')).registerPlugin('Network') }));

it('keeps a live socket online after a late refresh failure, foregrounding and timer ticks', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('document', new EventTarget());
  try {
    let fail!: () => void;
    mock.connect.mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error('timeout')); }));
    useGateway();
    await vi.advanceTimersByTimeAsync(0);
    const connection = mock.listeners.get('connection')!;
    connection({ phase: 'connected', name: 'desktop' });
    fail();
    await vi.advanceTimersByTimeAsync(0);
    const visibility = mock.listeners.get('appStateChange')!;
    visibility({ isActive: false });
    mock.connect.mockRejectedValueOnce(new Error('probe failed'));
    visibility({ isActive: true });
    expect(mock.connect).toHaveBeenCalledTimes(2);
    expect(mock.state.phase).toBe('connected');
    await vi.advanceTimersByTimeAsync(0);
    Object.assign(document, { visibilityState: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(24000);
    expect(mock.state.phase).toBe('connected');
    expect(mock.connect).toHaveBeenCalledTimes(2);
    visibility({ isActive: false });
    connection({ phase: 'offline', name: 'desktop' });
    mock.connect.mockResolvedValueOnce({ phase: 'connected', name: 'desktop' });
    visibility({ isActive: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.connect).toHaveBeenCalledTimes(3);
    mock.connect.mockResolvedValueOnce({ phase: 'connected', name: 'desktop' });
    mock.listeners.get('networkStatusChange')!({ connected: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.connect).toHaveBeenCalledTimes(4);
    expect(mock.state.phase).toBe('connected');
    visibility({ isActive: false });
    await vi.advanceTimersByTimeAsync(120000);
    expect(mock.state.phase).toBe('offline');
    mock.connect.mockResolvedValueOnce({ phase: 'connected', name: 'desktop' });
    visibility({ isActive: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.connect).toHaveBeenCalledTimes(5);
    expect(mock.state.phase).toBe('connected');
  } finally {
    mock.cleanup.forEach(cleanup => cleanup());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
