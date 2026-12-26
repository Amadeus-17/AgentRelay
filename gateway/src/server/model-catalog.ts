import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

type Model = { id: string; label: string };
export const efforts = ['low', 'medium', 'high', 'xhigh'] as const;
export const modelId = /^[a-z0-9][a-z0-9._-]{0,80}$/;
export const chatModel = /^[a-zA-Z0-9][a-zA-Z0-9 ._()+-]{0,79}$/;
const defaults = {
  antigravity: [] as Model[],
  claude: ['Opus 5.6', 'Sonnet 5.6', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5'].map(name =>
    ({ id: 'claude-' + name.toLowerCase().replace(/[ .]/g, '-'), label: 'Claude ' + name })),
  chatgpt: ['6 Pro', 'Thinking', 'Instant', 'Auto'].map(id => ({ id, label: id })),
};
export function mergeModels(base: Model[], extra: unknown, pattern = chatModel) {
  const models = new Map(base.map(m => [m.id.toLowerCase(), m]));
  if (Array.isArray(extra)) for (const entry of extra) {
    const id: unknown = typeof entry === 'string' ? entry : entry?.id;
    const label: unknown = entry?.label ?? id;
    if (typeof id === 'string' && pattern.test(id) && typeof label === 'string' && /^[^\x00-\x1f]{1,100}$/.test(label)
        && !models.has(id.toLowerCase())) models.set(id.toLowerCase(), { id, label });
  }
  return [...models.values()];
}
let cache: { path: string; stamp: number; models: typeof defaults } | undefined;
export function modelCatalog() {
  if (!process.env.LOCALAPPDATA) return defaults;
  const path = join(process.env.LOCALAPPDATA, 'DeskDuo', 'releases', 'agent-models.json');
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) return defaults;
    if (cache?.path === path && cache.stamp === stat.mtimeMs) return cache.models;
    const data = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    const models = { antigravity: mergeModels([], data.antigravity, /^[a-z0-9][a-z0-9._-]{0,95}$/),
      claude: mergeModels(defaults.claude, data.claude, modelId),
      chatgpt: mergeModels(defaults.chatgpt, data.chatgpt) };
    cache = { path, stamp: stat.mtimeMs, models };
    return models;
  } catch { cache = undefined; return defaults; }
}
