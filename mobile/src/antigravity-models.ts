import { gateway, type AntigravityConversation } from './gateway';

export const antigravityDefaultModel = 'claude-sonnet-5-5-medium';
export const antigravityCreateModelId = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const recentLimit = 12;
const batchSize = 3;
const historicalSamples = new Map<string, { until: number; value: ReturnType<typeof gateway.readAntigravityUsage> }>();
if (typeof window !== 'undefined') window.addEventListener('agentrelay-forget', () => historicalSamples.clear());
function readModelSample(origin: string, conversationId: string) {
  const key = JSON.stringify([origin, conversationId]);
  const cached = historicalSamples.get(key);
  if (cached && cached.until > Date.now()) return cached.value;
  const value = gateway.readAntigravityUsage({ gateway: origin, conversationId });
  historicalSamples.set(key, { until: Date.now() + 60_000, value });
  while (historicalSamples.size > 96) historicalSamples.delete(historicalSamples.keys().next().value!);
  void value.catch(() => { if (historicalSamples.get(key)?.value === value) historicalSamples.delete(key); });
  return value;
}

export function antigravityModelLabel(id: string): string {
  if (/^gemini-pro-(?:coordinator|orchestrator(?:-[a-z0-9._-]+)?)$/.test(id)) return '编排器模式';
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

type ModelOption = { id: string; label: string };
const effortLabel: Record<string, string> = {
  minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra',
};

export function antigravityModelFamilies(options: ModelOption[]) {
  const families = new Map<string, { key: string; label: string; variants: Array<ModelOption & { effort?: string }> }>();
  for (const option of options) {
    const suffix = option.label === '编排器模式' ? null : /[-_](minimal|low|medium|high|x-?high|max|ultra)$/i.exec(option.id);
    const effort = suffix && effortLabel[suffix[1].toLowerCase().replace('-', '')];
    const key = suffix ? option.id.slice(0, suffix.index) : option.id;
    const label = effort ? option.label.replace(/\s*[（(](?:minimal|low|medium|high|x-?high|max|ultra)[)）]\s*$/i, '').trim() : option.label;
    const family = families.get(key) ?? { key, label, variants: [] };
    family.variants.push({ ...option, ...(effort ? { effort } : {}) });
    families.set(key, family);
  }
  return [...families.values()];
}

export async function readHistoricalAntigravityModels(origin: string, conversations: AntigravityConversation[],
  active: () => boolean): Promise<string[]> {
  const ids = [...new Set(conversations.filter(row => row.hasHistory !== false)
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt)).map(row => row.id))]
    .slice(0, recentLimit);
  const history = new Map<string, number>();
  for (let offset = 0; active() && offset < ids.length; offset += batchSize) {
    const results = await Promise.allSettled(ids.slice(offset, offset + batchSize).map(conversationId =>
      readModelSample(origin, conversationId).then(sample => {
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
