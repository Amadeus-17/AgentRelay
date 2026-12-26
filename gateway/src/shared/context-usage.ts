export interface ContextWindowUsage {
  usedTokens: number;
  windowTokens: number | null;
}

/** The last model call describes the context window. Lifetime totals count repeated inputs. */
export function readContextWindow(value: unknown): ContextWindowUsage | undefined {
  const usage = value as { last?: { totalTokens?: number }; modelContextWindow?: number } | null;
  const usedTokens = usage?.last?.totalTokens;
  if (typeof usedTokens !== 'number' || !Number.isSafeInteger(usedTokens) || usedTokens < 0) return;
  const limit = usage?.modelContextWindow;
  return { usedTokens, windowTokens: typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? limit : null };
}
