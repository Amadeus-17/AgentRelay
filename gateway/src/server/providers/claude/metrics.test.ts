import { expect, it } from 'vitest';
import { claudeMetrics } from './history.js';

it('counts both cache counters and validates elapsed seconds', () => {
  const usage = { input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 10 };
  const end = '2026-01-01T00:00:02Z';
  expect(claudeMetrics({ model: 'claude-opus-5-5', usage }, '2026-01-01T00:00:00Z', end))
    .toEqual({ contextUsage: { usedTokens: 16, windowTokens: 1000000 }, tokensPerSecond: 5 });
  expect(claudeMetrics({ model: 'claude-opus-4-1', usage }, end, end))
    .toEqual({ contextUsage: { usedTokens: 16, windowTokens: 200000 }, tokensPerSecond: null });
});
