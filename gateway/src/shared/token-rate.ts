export function tokenRate(output: unknown, start: number, end: number): number | null {
  const seconds = (end - start) / 1000;
  return typeof output === 'number' && Number.isSafeInteger(output) && output > 0 && seconds >= 0.2 && seconds <= 600
    ? Number((output / seconds).toFixed(1)) : null;
}
