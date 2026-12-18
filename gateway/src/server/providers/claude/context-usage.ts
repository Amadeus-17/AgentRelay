import type { ClaudeUsage } from '../../../shared/claude.js';
import { record } from './state.js';

export interface ClaudeContextInvocation {
  id: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

export function claudeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Assistant usage describes one model API invocation. Its output count may still be a placeholder. */
export function readClaudeContextInvocation(value: unknown, previous?: ClaudeContextInvocation): ClaudeContextInvocation | undefined {
  const { id, model, usage: rawUsage } = record(value);
  if (typeof id !== 'string' || !id || id.length > 160 || typeof model !== 'string' || !model || model.length > 160) return;
  const usage = record(rawUsage);
  const input = claudeTokenCount(usage.input_tokens);
  const cacheRead = claudeTokenCount(usage.cache_read_input_tokens ?? 0);
  const cacheWrite = claudeTokenCount(usage.cache_creation_input_tokens ?? 0);
  const same = previous?.id === id && previous.model === model ? previous : undefined;
  const inputTokens = input !== undefined && cacheRead !== undefined && cacheWrite !== undefined
    ? claudeTokenCount(input + cacheRead + cacheWrite) : same?.inputTokens;
  return { id, model, ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(same?.outputTokens !== undefined ? { outputTokens: same.outputTokens } : {}) };
}

export function estimateClaudeContext(invocation: ClaudeContextInvocation | undefined,
  rawModelUsage: unknown): ClaudeUsage['contextUsage'] {
  if (invocation?.inputTokens === undefined) return;
  const models = record(rawModelUsage);
  let model: Record<string, unknown>;
  if (Object.hasOwn(models, invocation.model)) model = record(models[invocation.model]);
  else {
    // Claude can report a provider-specific key or alias alongside its canonical ID.
    const aliases = Object.values(models).map(record).filter(entry => entry.canonicalModel === invocation.model);
    if (aliases.length !== 1) return;
    model = aliases[0]!;
  }
  const windowTokens = claudeTokenCount(model.contextWindow);
  const usedTokens = claudeTokenCount(invocation.inputTokens + (invocation.outputTokens ?? 0));
  if (!windowTokens || usedTokens === undefined) return;
  return { usedTokens, windowTokens, estimated: true };
}
