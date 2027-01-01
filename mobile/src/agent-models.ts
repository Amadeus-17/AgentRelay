import { useState } from 'react';
import type { PermissionControl } from './ui/types';
import type { ClaudePermission, AgentModel, ClaudeState } from './gateway';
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

const claudeLabels = { default: '默认审批', acceptEdits: '自动改文件', plan: '只读规划' };

export function claudePermissionChoice(modes: ClaudePermission[] | undefined, state: Partial<ClaudeState> | undefined,
  choice: string) {
  const locked = state?.permissionLocked === true;
  const options = (['default', 'acceptEdits', 'plan'] as const).filter(value =>
    modes?.includes(value) && (!locked || value === 'plan'));
  const mode = options.find(value => value === choice) ?? options.find(value => value === state?.permissionMode)
    ?? options.find(value => value === (locked ? 'plan' : 'default'));
  return { locked, mode, options };
}

export function useClaudePermissions(origin: string, id: string, modes?: ClaudePermission[], state?: Partial<ClaudeState>) {
  const key = (thread: string) => JSON.stringify(['agent-permission', 'claude', origin, thread]);
  const [choice, choose] = useState(() => {
    if (id !== 'new-claude') try { return localStorage.getItem(key(id)) ?? ''; } catch { /* session only */ }
    return '';
  });
  const { mode, locked, options } = claudePermissionChoice(modes, state, choice);
  const save = (thread: string, value?: string) => {
    if (value && thread !== 'new-claude') try { localStorage.setItem(key(thread), value); } catch { /* session only */ }
  };
  const current = state?.permissionMode;
  const permissionSettings: PermissionControl = {
    label: mode ? claudeLabels[mode] : '桌面管理', value: mode ?? '',
    disabled: locked || !mode || (id !== 'new-claude' && state?.permissionLocked === undefined),
    note: locked ? '协作会话已锁定，只允许只读规划。' : !mode ? '当前网关未提供权限设置。' :
      (current && Object.hasOwn(claudeLabels, current) ? '最近模式为' + claudeLabels[current] + '。' : '') + '选择在下一轮发送时生效。',
    options: options.map(value => ({ value, label: claudeLabels[value] })),
    select(value) {
      if (permissionSettings.disabled || !options.some(candidate => candidate === value)) return;
      choose(value); save(id, value);
    },
  };
  return { permissionSettings, permissionMode: mode, rememberPermission: (thread: string) => save(thread, mode) };
}
