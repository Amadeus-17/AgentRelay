import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { modelCatalog } from './model-catalog.js';

it('reloads changed catalogs, deduplicates and falls back after invalid JSON', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-catalog-'));
  vi.stubEnv('LOCALAPPDATA', root);
  try {
    const dir = join(root, 'DeskDuo', 'releases');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'agent-models.json');
    const defaults = modelCatalog();
    writeFileSync(file, JSON.stringify({ antigravity: ['gemini-test-high', 'gemini-test-high'], claude: ['claude-mythos-6-0', 'a;exit'],
      chatgpt: ['Auto', 'auto', { id: 'GPT-7', label: 'GPT-7' }] }));
    expect(modelCatalog().antigravity).toEqual([{ id: 'gemini-test-high', label: 'gemini-test-high' }]);
    expect(modelCatalog().claude).toHaveLength(defaults.claude.length + 1);
    expect(modelCatalog().chatgpt).toHaveLength(defaults.chatgpt.length + 1);
    writeFileSync(file, '{');
    utimesSync(file, 100, 100);
    expect(modelCatalog()).toEqual(defaults);
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});
