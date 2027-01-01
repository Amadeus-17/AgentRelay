import { permissionProfileId, permissionProfileUpdate, permissionDescription, permissionLabel, type PermissionProfile } from '../../gateway/src/shared/permissions';
import type { PermissionControl } from './ui/types';
import { useEffect, useRef, useState } from 'react';
import { codexSpeed, offersFast, type CodexSpeed } from '../../gateway/src/shared/codex-speed';
import type { ModelInfo } from '../../gateway/src/client/types';
import { findModelInfo, modelDisplayName, reasoningOptionsForModel } from '../../gateway/src/client/workspace-model';
import { isCatalogSnapshot } from '../../gateway/src/shared/catalog';
import { isTaskThread } from '../../gateway/src/shared/thread-source';
import type { CodexChannel } from './codex-channel';
import { gateway } from './gateway';

export interface CodexModelOption {
  value: string;
  label: string;
  description?: string;
}

export interface CodexTurnOverrides {
  model?: string;
  effort?: string;
  serviceTierForTurn?: CodexSpeed;
}

type Selection = { model: string; effort: string; speed?: CodexSpeed };
type ModelDefaults = { model: string | null; effort: string | null; speed?: CodexSpeed };
type NativeSettings = { permission?: string | null; model?: string | null; effort?: string | null; speed?: CodexSpeed | null; provider?: string | null; cwd?: string };
type CatalogState = { origin?: string; models: ModelInfo[]; status: 'loading' | 'ready' | 'error' };
const inherit: Selection = { model: '', effort: '' };
const nativeEmpty: NativeSettings = {};
const noModels: ModelInfo[] = [];
export const effortNames: Record<string, string> = {
  none: '无', minimal: '极低', low: '轻度', medium: '中', high: '高', xhigh: '极高', max: 'Max', ultra: 'Ultra',
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export function allowedProfiles(result: unknown): PermissionProfile[] {
  const data = record(result).data;
  return Array.isArray(data) ? data.filter(p =>
    p?.allowed === true && typeof p.id === 'string' && p.id.trim() && p.id.length <= 512) : [];
}

export function parseCodexModels(snapshot: unknown): ModelInfo[] {
  if (!isCatalogSnapshot<unknown>(snapshot)) throw new Error('电脑返回了不完整的模型列表。');
  const turnSpeedControl = record(snapshot).turnSpeedControl === true;
  return snapshot.data.flatMap(value => {
    const entry = record(value);
    const model = readString(entry.model) ?? readString(entry.id);
    if (!model || entry.hidden === true) return [];
    const efforts = new Map<string, { reasoningEffort: string; description?: string }>();
    if (Array.isArray(entry.supportedReasoningEfforts)) {
      for (const value of entry.supportedReasoningEfforts) {
        const effort = record(value);
        const name = readString(effort.reasoningEffort);
        if (name && !efforts.has(name)) efforts.set(name, { reasoningEffort: name, description: readString(effort.description) });
      }
    }
    return [{
      id: readString(entry.id) ?? model,
      model,
      modelProvider: readString(entry.modelProvider) ?? readString(entry.provider),
      displayName: readString(entry.displayName) ?? model,
      description: readString(entry.description) ?? '',
      isDefault: entry.isDefault === true,
      hidden: false,
      fastAvailable: offersFast(entry),
      turnSpeedControl,
      supportedReasoningEfforts: [...efforts.values()],
    }];
  });
}

function settingField(value: unknown): string | null | undefined {
  return value === null ? null : readString(value);
}

export function threadModelSettings(result: unknown, threadId: string): NativeSettings | undefined {
  const response = record(result);
  const thread = record(response.thread);
  if (thread.id !== threadId) return;
  // start/resume may supply effective settings on the envelope, read may supply them on the thread.
  const model = settingField('model' in response ? response.model : thread.model);
  const effort = settingField('reasoningEffort' in response ? response.reasoningEffort : thread.reasoningEffort);
  const provider = readString(response.modelProvider) ?? readString(thread.modelProvider);
  const cwd = readString(response.cwd) ?? readString(thread.cwd);
  const permission = permissionProfileId(response) ?? permissionProfileId(thread);
  const tier = 'serviceTier' in response ? response.serviceTier : thread.serviceTier;
  return {
    ...(permission ? { permission } : {}),
    ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}),
    ...(provider ? { provider } : {}), ...(cwd ? { cwd } : {}),
    ...(tier !== undefined ? { speed: codexSpeed(tier) ?? null } : {}),
  };
}

export function effectiveThreadSettings(thread: NativeSettings, defaults?: ModelDefaults): NativeSettings {
  return {
    ...thread,
    // A missing field is unknown. Only an explicit inheritance marker can use project configuration.
    model: thread.model === null ? defaults?.model ?? null : thread.model,
    effort: thread.effort === null ? defaults?.effort ?? null : thread.effort,
  };
}

function followDesktop(detail?: string): string {
  return detail ? `跟随桌面 · ${detail}` : '跟随桌面';
}

export function codexModelView(models: ModelInfo[], requested: Selection, native: NativeSettings = nativeEmpty, defaults?: ModelDefaults) {
  const explicitModel = findModelInfo(models, requested.model, native.provider);
  const activeModel = explicitModel ?? findModelInfo(models, native.model, native.provider);
  const candidates = activeModel ? [activeModel] : !native.model && !requested.model ? models : [];
  // With an unknown inherited model, only show levels the entire catalog supports.
  const effortOptions = reasoningOptionsForModel(candidates[0]).filter(option =>
    candidates.every(model => model.supportedReasoningEfforts?.some(level => level.reasoningEffort === option.value)));
  const effortHint = effortOptions.length || !models.length ? undefined : activeModel
    ? '这个模型没有提供可选的推理强度。' : '先选一个模型，再选择它支持的推理强度。';
  const explicitEffort = !requested.model || explicitModel
    ? effortOptions.find(option => option.value === requested.effort) : undefined;
  const nativeModel = findModelInfo(models, native.model, native.provider);
  const desktopModel = nativeModel?.model ?? native.model ?? undefined;
  const sameModel = !explicitModel || explicitModel.model === desktopModel;
  const desktopEffort = sameModel && native.effort
    ? effortOptions.find(option => option.value === native.effort)?.label ?? effortNames[native.effort] ?? native.effort : undefined;
  const speedModel = activeModel ?? (!native.model && !requested.model ? findModelInfo(models, defaults?.model, native.provider) : undefined);
  const speedControl = models.some(entry => entry.turnSpeedControl);
  const canSetSpeed = speedControl && (!requested.model || !!explicitModel) &&
    (speedModel ? !!speedModel.fastAvailable : candidates.length > 0 && candidates.every(entry => entry.fastAvailable));
  const speed = canSetSpeed ? codexSpeed(requested.speed) : undefined;
  const displaySpeed = (tier: CodexSpeed) => tier === 'priority' ? '快速' : '标准';
  const speedNote = !speedControl ? '请更新网关并刷新模型列表。'
    : !canSetSpeed ? speedModel ? '这个模型没有提供快速模式。' : '先选择一个支持快速模式的模型。'
    : sameModel && native.speed ? '会话速度 · ' + displaySpeed(native.speed)
    : defaults?.speed ? '桌面默认 · ' + displaySpeed(defaults.speed) : '未指定时沿用桌面设置';
  const modelOptions: CodexModelOption[] = [{ value: '', label: followDesktop(desktopModel) }];
  const seen = new Set<string>();
  for (const entry of models) {
    if (seen.has(entry.model)) continue;
    seen.add(entry.model);
    const description = findModelInfo(models, entry.model, native.provider)?.description;
    modelOptions.push({ value: entry.model, label: modelDisplayName(models, entry.model), description });
  }
  const model = explicitModel?.model ?? '';
  const effort = explicitEffort?.value ?? '';
  const inheritedEffort = followDesktop(desktopEffort);
  const effectiveEffort = explicitEffort?.label ?? desktopEffort;
  const turnOverrides: CodexTurnOverrides = {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(speed ? { serviceTierForTurn: speed } : {}),
  };
  return {
    models: modelOptions,
    efforts: [{ value: '', label: inheritedEffort }, ...effortOptions],
    model,
    effort,
    speed,
    canSetSpeed,
    speedNote,
    speedLabel: speed ? displaySpeed(speed) : sameModel && native.speed ? displaySpeed(native.speed) : undefined,
    modelLabel: explicitModel?.model ?? desktopModel ?? '模型·跟随桌面',
    effortLabel: effectiveEffort ? '推理 ' + effectiveEffort : '推理·跟随桌面',
    effortHint,
    turnOverrides,
  };
}

export function codexModelScope(origin: string | undefined, threadId: string): string {
  return JSON.stringify([origin ?? '', threadId]);
}

export function useCodexModels(
  channel: Pick<CodexChannel, 'rpc' | 'subscribe'>,
  threadId: string | null,
  connected: boolean,
  { origin, cwd, draft = false }: { origin?: string; cwd?: string; draft?: boolean } = {},
) {
  const scope = threadId ? codexModelScope(origin, threadId) : null;
  const [selections, setSelections] = useState(() => new Map<string, Selection>());
  const [catalog, setCatalog] = useState<CatalogState>();
  const [thread, setThread] = useState<{ scope: string; settings: NativeSettings }>();
  const [defaults, setDefaults] = useState<{ profiles: PermissionProfile[]; defaultProfile?: string; scope: string; model: string | null; effort: string | null; speed?: CodexSpeed }>();
  const [reloadCount, setReloadCount] = useState(0);
  const lastCatalogReload = useRef(0);
  const threadSettings = thread?.scope === scope ? thread.settings : undefined;
  const directory = threadSettings?.cwd ?? cwd;
  const defaultsScope = JSON.stringify([origin ?? '', directory ?? '']);
  const needsDefaults = Boolean(draft || (threadId && directory));
  const [chosen, choose] = useState<{ scope: string; value: string }>();
  const [updating, setUpdating] = useState(false);
  const revision = useRef(0);
  const confirmPermission = useRef<((value: string) => void) | undefined>(undefined);
  const hasThread = Boolean(threadId);

  useEffect(() => {
    if (!origin && !connected) {
      setSelections(new Map());
      setCatalog(undefined);
      setThread(undefined);
      setDefaults(undefined);
    }
  }, [origin, connected]);

  useEffect(() => {
    revision.current++;
    if (!scope || !threadId || !connected || draft) return;
    setThread(undefined);
    let active = true;
    let observed: NativeSettings = {};
    let desktopChanges: NativeSettings = {};
    const commit = (settings?: NativeSettings) => {
      if (active) setThread(previous => ({ scope, settings: {
        ...(settings ?? (previous?.scope === scope ? previous.settings : nativeEmpty)), ...observed, ...desktopChanges,
      } }));
    };
    confirmPermission.current = permission => {
      desktopChanges = { ...desktopChanges, permission };
      commit();
    };
    const unsubscribe = channel.subscribe(message => {
      // Invalidate an outstanding preflight before a write can be dispatched.
      if (message.type === 'event' && (message.method === 'turn/started' || message.method === 'thread/status/changed')
          && record(message.params).threadId === threadId ||
          message.type === 'server.request' && record(message.params).threadId === threadId ||
          message.type === 'server.request.snapshot' && message.requests.some(req => record(req.params).threadId === threadId)) {
        revision.current++;
        return;
      }
      if (message.type === 'event' && message.method === 'thread/settings/updated') {
        const params = record(message.params);
        if (params.threadId !== threadId) return;
        const settings = record(params.threadSettings);
        const permission = permissionProfileId(settings);
        if (permission || 'cwd' in settings) revision.current++;
        desktopChanges = {
          ...desktopChanges,
          ...(permission ? { permission } : {}),
          ...('serviceTier' in settings ? { speed: codexSpeed(settings.serviceTier) ?? null } : {}),
          ...('model' in settings ? { model: settingField(settings.model) } : {}),
          ...('effort' in settings ? { effort: settingField(settings.effort) } : {}),
          ...('cwd' in settings ? { cwd: readString(settings.cwd) } : {}),
        };
      } else if (message.type === 'rpc.result') {
        const settings = threadModelSettings(message.result, threadId);
        if (!settings) return;
        observed = { ...observed, ...settings };
      } else return;
      commit();
    });
    void channel.rpc<unknown>('thread/read', { threadId, includeTurns: false }).then(result => {
      const settings = threadModelSettings(result, threadId);
      commit(settings);
      const thread = record(record(result).thread);
      if (active && settings && !settings.permission && !desktopChanges.permission &&
          isTaskThread(thread) && ['idle', 'notLoaded'].includes(String(record(thread.status).type)) && !thread.archived) {
        // Some Desktop versions expose the effective profile only on resume.
        void channel.rpc('thread/resume', { threadId, excludeTurns: true }, true)
          .then(reply => commit(threadModelSettings(reply, threadId)), () => {});
      }
    }, () => commit());
    return () => { active = false; revision.current++; confirmPermission.current = undefined; unsubscribe(); };
  }, [channel, connected, scope, threadId, reloadCount, draft]);

  useEffect(() => {
    if (!connected || !hasThread) return;
    let active = true;
    const fresh = reloadCount !== lastCatalogReload.current;
    lastCatalogReload.current = reloadCount;
    const previousModels = (previous: CatalogState | undefined) => previous?.origin === origin ? previous?.models ?? noModels : noModels;
    setCatalog(previous => ({ origin, models: previousModels(previous), status: 'loading' }));
    void gateway.listCodexModels({ fresh, gateway: origin }).then(parseCodexModels).then(models => {
      if (active) setCatalog({ origin, models, status: 'ready' });
    }, () => {
      if (active) setCatalog(previous => ({ origin, models: previousModels(previous), status: 'error' }));
    });
    return () => { active = false; };
  }, [connected, hasThread, origin, reloadCount]);

  useEffect(() => {
    setDefaults(undefined);
    if (!connected || !needsDefaults) return;
    let active = true;
    void gateway.readCodexModelDefaults({ gateway: origin, cwd: directory }).then(result => {
      const data = record(record(result).defaults);
      if (active) setDefaults({
        scope: defaultsScope,
        profiles: allowedProfiles(result),
        defaultProfile: readString(record(result).defaultProfile),
        model: readString(data.model) ?? null,
        effort: readString(data.reasoningEffort) ?? null,
        speed: codexSpeed(data.serviceTier),
      });
    }, () => {});
    return () => { active = false; };
  }, [connected, defaultsScope, directory, needsDefaults, reloadCount]);

  const desktop = defaults?.scope === defaultsScope ? defaults : undefined;
  const profiles = desktop?.profiles ?? [];
  const override = draft && chosen?.scope === defaultsScope && profiles.some(p => p.id === chosen.value)
    ? chosen.value : undefined;
  const current = draft ? override ?? desktop?.defaultProfile : threadSettings?.permission;
  const permissionSettings: PermissionControl = {
    label: current ? permissionLabel(current) : draft ? '跟随桌面' : '未确认',
    note: draft ? '应用于新对话。' : current ? '仅修改当前对话，桌面同步生效。' : '尚未确认当前线程权限，请刷新后重试。',
    value: current ?? '', disabled: !connected || updating || !profiles.length || (!draft && !current),
    options: profiles.map(p => ({ value: p.id, label: permissionLabel(p.id),
      description: permissionDescription(p.id, p.description) })),
    async select(value) {
      if (!scope || !threadId || permissionSettings.disabled || !profiles.some(p => p.id === value)) return;
      if (draft) { choose({ scope: defaultsScope, value }); return; }
      const version = ++revision.current;
      setUpdating(true);
      try {
        const check = record(await channel.rpc('thread/read', { threadId, includeTurns: false }));
        const latest = record(check.thread);
        const effective = threadModelSettings(check, threadId)?.permission;
        if (!isTaskThread(latest) || (effective && effective !== current) || latest.id !== threadId || record(latest.status).type !== 'idle' || latest.archived ||
            (latest.cwd && latest.cwd !== directory) || revision.current !== version) throw Error('对话状态已变化，请重新核对。');
        await channel.rpc('thread/settings/update', { threadId, ...permissionProfileUpdate(value) }, true);
        if (revision.current === version) confirmPermission.current?.(value);
      } catch (error) {
        if (revision.current === version) setReloadCount(n => n + 1);
        throw error;
      } finally { setUpdating(false); }
    },
  };
  const native = effectiveThreadSettings(draft ? { model: null, effort: null } : threadSettings ?? nativeEmpty, desktop);
  const ownCatalog = catalog?.origin === origin ? catalog : undefined;
  const models = ownCatalog?.models ?? noModels;
  const view = codexModelView(models, scope ? selections.get(scope) ?? inherit : inherit, native, desktop);
  const status = hasThread ? ownCatalog?.status ?? (connected ? 'loading' : 'idle') : 'idle';

  function select(field: keyof Selection, value: string) {
    if (!scope) return;
    setSelections(previous => {
      const current = codexModelView(models, previous.get(scope) ?? inherit, native, desktop);
      if (field === 'speed') {
        if (!current.canSetSpeed || (value !== '' && !codexSpeed(value))) return previous;
      } else if (!(field === 'model' ? current.models : current.efforts).some(option => option.value === value)) {
        return previous;
      }
      const next = codexModelView(models, {
        model: current.model,
        effort: current.effort,
        ...(current.speed ? { speed: current.speed } : {}),
        ...(field === 'speed' ? { speed: codexSpeed(value) } : { [field]: value }),
      }, native, desktop);
      const selections = new Map(previous);
      if (next.model || next.effort || next.speed) {
        selections.set(scope, { model: next.model, effort: next.effort, ...(next.speed ? { speed: next.speed } : {}) });
      } else selections.delete(scope);
      return selections;
    });
  }

  return {
    ...view,
    permissionSettings, permissionOverride: override,
    status,
    error: status === 'error' ? '暂时无法读取 Codex 模型列表，请重试。' : undefined,
    selectModel: (value: string) => select('model', value),
    selectEffort: (value: string) => select('effort', value),
    selectSpeed: (value: string) => select('speed', value),
    reload: () => setReloadCount(value => value + 1),
  };
}

type FullCodexModels = ReturnType<typeof useCodexModels>;
export type CodexModels = Omit<FullCodexModels, 'permissionSettings' | 'permissionOverride' | 'speed' | 'canSetSpeed' | 'speedNote' | 'speedLabel' | 'selectSpeed'>
  & Partial<Pick<FullCodexModels, 'speed' | 'canSetSpeed' | 'speedNote' | 'speedLabel' | 'selectSpeed'>>;
