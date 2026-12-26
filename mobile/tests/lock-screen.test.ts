import { afterEach, expect, it, vi } from 'vitest';
import { lockScreenPolicy } from '../src/lock-screen';

afterEach(() => { vi.useRealTimers(); });
it('keeps enabled connections and grants disabled connections two minutes', async () => {
  vi.useFakeTimers();
  const disconnect = vi.fn();
  let enabled = true;
  const visibility = lockScreenPolicy(async () => enabled, disconnect);
  visibility(false);
  await vi.advanceTimersByTimeAsync(180000);
  enabled = false;
  visibility(false);
  await vi.advanceTimersByTimeAsync(119999);
  expect(disconnect).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(disconnect).toHaveBeenCalledOnce();
});
it('cancels a pending native decision on unlock', async () => {
  vi.useFakeTimers();
  const disconnect = vi.fn();
  const visibility = lockScreenPolicy(async () => false, disconnect);
  visibility(false);
  vi.advanceTimersByTime(120000);
  visibility(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(disconnect).not.toHaveBeenCalled();
});
