import { useState } from 'react';
import type { AgentModel } from './gateway';
import { effortNames, type CodexModels } from './codex-models';

export function useAgentModels(provider: 'claude' | 'chatgpt', origin: string, id: string,
  catalog: AgentModel[] = [], levels: string[] = [], current?: string | null) {
  const key = (thread: string) => JSON.stringify(['agent-model', provider, origin, thread]);
  const [choice, setChoice] = useState(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(key(id)) ?? '{}');
      return { model: String(stored.model ?? ''), effort: String(stored.effort ?? '') };
    } catch { return { model: '', effort: '' }; }
  });
  const store = (thread: string, value: typeof choice) => {
    try { localStorage.setItem(key(thread), JSON.stringify(value)); } catch { /* session only */ }
  };
  const select = (value: typeof choice) => { setChoice(value); store(id, value); };
  const selected = catalog.find(m => m.id === choice.model);
  const model = selected?.id ?? '', effort = levels.includes(choice.effort) ? choice.effort : '';
  const fallback = { value: '', label: '跟随默认' };
  const modelSettings: CodexModels = {
    models: [fallback, ...catalog.map(m => ({ value: m.id, label: m.label }))],
    efforts: [fallback, ...levels.map(value => ({ value, label: effortNames[value] ?? value }))],
    model, effort, modelLabel: selected?.label ?? (current ? '默认 · ' + current : '模型 · 跟随默认'),
    effortLabel: effortNames[effort] || effort || '推理 · 跟随默认', effortHint: undefined,
    turnOverrides: { ...(model && { model }), ...(effort && { effort }) },
    status: 'ready', error: undefined, reload() {},
    selectModel: model => select({ ...choice, model }), selectEffort: effort => select({ ...choice, effort }),
  };
  return { modelSettings, remember: (thread: string) => store(thread, { model, effort }) };
}
