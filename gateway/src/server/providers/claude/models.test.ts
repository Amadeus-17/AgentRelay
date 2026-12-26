import { expect, it, vi } from 'vitest';
import { ClaudeModelCatalogue, projectClaudeModels, unavailableModels } from './models.js';
import type { ClaudeConfig } from './state.js';

const sample = {
  init: { claude_code_version: '2.1.354', account: { email: 'private' }, models: [
    { value: 'default', resolvedModel: 'claude-opus-5-6' },
    { value: 'opus', displayName: 'Opus 5.6', resolvedModel: 'claude-opus-5-6',
      supportedEffortLevels: ['high', 'low', 'xhigh', 'untrusted'], description: 'private' },
    { value: 'claude-opus-5-5', displayName: 'Opus 5.5', supportsEffort: true, supportedEffortLevels: ['medium', 'max'] },
    { value: 'claude-opus-5-6' }, { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2' },
    { value: 'claude-haiku-4-5-20251001', supportsEffort: false }, { value: '--not-a-model' }, null,
  ] },
  model: 'claude-opus-5-5', effort: 'medium',
};

it('separates the applied CLI default, explicit versions and supported efforts, and omits private metadata', () => {
  const menu = projectClaudeModels(sample);
  expect(menu.source).toBe('cli');
  expect(menu.cliVersion).toBe('2.1.354');
  expect(menu.data.map(row => row.id)).toEqual(['follow-desktop', 'claude-opus-5-6', 'claude-opus-5-5',
    'claude-fable-5-2', 'claude-haiku-4-5-20251001']);
  expect(menu.data[0]).toMatchObject({ resolvedModel: 'claude-opus-5-5', defaultEffort: 'medium', efforts: ['medium','max'] });
  expect(menu.data[1]?.efforts).toEqual(['low','high','xhigh']);
  expect(menu.data.at(-1)?.efforts).toEqual([]);
  expect(JSON.stringify(menu)).not.toMatch(/private|not-a-model|untrusted/);
  expect(projectClaudeModels({ ...sample, init: {} })).toEqual(unavailableModels());
});

it('coalesces parallel reads and never reuses a different runtime catalogue', async () => {
  const probe = vi.fn(async () => projectClaudeModels(sample));
  const cache = new ClaudeModelCatalogue(probe);
  const f: ClaudeConfig = { enabled: true, claudeHome: 'not-a-real-home', projects: [], defaultPermissionMode: 'default' };
  const [a,b] = await Promise.all([cache.list(f),cache.list(f)]);
  expect(a).toBe(b);
  expect(probe).toHaveBeenCalledTimes(1);
  await cache.list({ ...f, claudeHome: 'another-fixture' });
  expect(probe).toHaveBeenCalledTimes(2);
  expect((await cache.list({ ...f, enabled: false })).source).toBe('fallback');
  cache.close();
});
