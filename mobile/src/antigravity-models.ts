import { effortNames, type CodexModels } from './codex-models';
import { gateway, type AgentModel, type AntigravityConversation } from './gateway';

export const antigravityDefaultModel = 'claude-sonnet-5-5-medium';
export const antigravityCreateModelId = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const recentLimit = 12;
const batchSize = 3;

export function antigravityModelLabel(id: string): string {
  const match = /^claude-(sonnet|opus|haiku)-(\d+)-(\d+)(?:-(low|medium|high))?$/i.exec(id);
  if (!match) return id;
  const titleCase = (value: string) => value[0].toUpperCase() + value.slice(1);
  return `Claude ${titleCase(match[1])} ${match[2]}.${match[3]}${match[4] ? ` (${titleCase(match[4])})` : ''}`;
}

export function antigravityObservedModelLabel(id: string, models: Array<{ id: string; label: string }>): string | undefined {
  const known = models.find(model => model.id === id)?.label;
  if (known) return known;
  const formatted = antigravityModelLabel(id);
  if (formatted !== id) return formatted;
  const gemini = /^gemini-(\d+)(?:-(\d+))?-(neon|hydrogen|pro|flash)(?:-(low|medium|high|xhigh))?$/i.exec(id);
  if (!gemini) return;
  const capitalize = (value: string) => value[0].toUpperCase() + value.slice(1);
  return `Gemini ${gemini[1]}${gemini[2] ? '.' + gemini[2] : ''} ${capitalize(gemini[3])}${gemini[4] ? ` (${capitalize(gemini[4])})` : ''}`;
}

export async function readHistoricalAntigravityModels(origin: string, conversations: AntigravityConversation[],
  active: () => boolean): Promise<string[]> {
  const ids = [...new Set(conversations.filter(row => row.hasHistory !== false)
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt)).map(row => row.id))]
    .slice(0, recentLimit);
  const history = new Map<string, number>();
  for (let offset = 0; active() && offset < ids.length; offset += batchSize) {
    const results = await Promise.allSettled(ids.slice(offset, offset + batchSize).map(conversationId =>
      gateway.readAntigravityUsage({ gateway: origin, conversationId }).then(sample => {
        if (sample.provider === 'antigravity' && sample.conversationId === conversationId) return sample;
      })));
    for (const result of results) {
      if (result.status !== 'fulfilled' || !result.value) continue;
      const { model, observedAt } = result.value;
      const time = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
      if (!Number.isFinite(time) || typeof model !== 'string' || model === antigravityDefaultModel || !antigravityCreateModelId.test(model)) continue;
      history.set(model, Math.max(time, history.get(model) ?? 0));
    }
  }
  return [...history.entries()].sort((left, right) => right[1] - left[1]).map(([id]) => id);
}

const levels = ['low', 'medium', 'high', 'xhigh'];
type Family = { value: string; label: string; variants: Array<{ id: string; effort: string }> };

export function groupAntigravityModels(models: AgentModel[]) {
  const families = new Map<string, Family>();
  for (const { id, label } of models) {
    const suffix = /-(low|medium|high|xhigh)$/i.exec(id);
    const tag = /\s*\((low|medium|high|xhigh)\)$/i.exec(label);
    const effort = (suffix?.[1] ?? tag?.[1] ?? '').toLowerCase();
    const base = suffix ? id.slice(0, suffix.index) : id;
    const name = tag ? label.slice(0, tag.index) : label === id
      ? antigravityModelLabel(base).replace(/^gemini-(?:4-)?(\w+)$/i, (_, word: string) => 'Gemini ' + word[0].toUpperCase() + word.slice(1))
      : label.replace(/-(low|medium|high|xhigh)$/i, '');
    const key = suffix ? 'family:' + base : tag ? 'label:' + name : id;
    const value = families.get(key)?.variants.some(v => v.effort === effort && v.id !== id) ? id : key;
    const family = families.get(value) ?? { value, label: name, variants: [] } as Family;
    if (!family.variants.some(v => v.id === id)) family.variants.push({ id, effort });
    family.variants.sort((a, b) => levels.indexOf(a.effort) - levels.indexOf(b.effort));
    families.set(value, family);
  }
  return [...families.values()];
}

export function useAntigravityModelSettings(models: AgentModel[], id: string, select: (id: string) => void,
  fallback = '会话当前模型'): CodexModels | undefined {
  const groups = groupAntigravityModels(models);
  if (!groups.length) return;
  const current = groups.find(g => g.variants.some(v => v.id === id));
  const effort = current?.variants.find(v => v.id === id)?.effort ?? '';
  const options = groups.map(({ value, label }) => ({ value, label }));
  if (!current) options.unshift({ value: '', label: fallback });
  return {
    models: options, model: current?.value ?? '', modelLabel: current?.label ?? fallback,
    efforts: (current?.variants ?? []).filter(v => v.effort).map(v => ({ value: v.effort, label: effortNames[v.effort] })),
    effort, effortLabel: effortNames[effort] ?? '', effortHint: undefined,
    status: 'ready', error: undefined, reload() {}, turnOverrides: current ? { model: id } : {},
    selectModel(value) {
      const group = groups.find(g => g.value === value);
      if (!group) return;
      const choice = group.variants.find(v => v.effort === effort) ?? group.variants.find(v => v.effort === 'high')
        ?? group.variants.at(-1);
      if (choice) select(choice.id);
    },
    selectEffort(value) {
      const choice = current?.variants.find(v => v.effort === value);
      if (choice) select(choice.id);
    },
  };
}
