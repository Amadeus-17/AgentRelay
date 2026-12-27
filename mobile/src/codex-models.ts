import { useEffect, useMemo, useRef, useState } from 'react';
import { codexSpeed, offersFast, type CodexSpeed } from '../../gateway/src/shared/codex-speed';
import type { ModelInfo } from '../../gateway/src/client/types';
import { findModelInfo, modelDisplayName, reasoningOptionsForModel } from '../../gateway/src/client/workspace-model';
import { isCatalogSnapshot } from '../../gateway/src/shared/catalog';
import type { CodexChannel } from './codex-channel';
import { gateway } from './gateway';
import { readPreference, writePreference } from './local-preferences';

export interface CodexModelOption {
  value: string;
  label: string;
  description?: string;
}

export interface CodexTurnOverrides {
  serviceTierForTurn?: CodexSpeed;
  model?: string;
  effort?: string;
}

type Selection = { model: string; effort: string; previousEffort?: string; speed?: CodexSpeed };
type ModelDefaults = { model: string | null; effort: string | null; speed?: CodexSpeed };
type NativeSettings = { speed?: CodexSpeed | null; model?: string | null; effort?: string | null; provider?: string | null; cwd?: string };
type CatalogState = { origin?: string; models: ModelInfo[]; status: 'loading' | 'ready' | 'error' };
const inherit: Selection = { model: '', effort: '' };
const nativeEmpty: NativeSettings = {};
const noModels: ModelInfo[] = [];
const effortNames: Record<string, string> = {
  none: '无', minimal: '极低', low: '轻度', medium: '中', high: '高', xhigh: '极高', max: 'Max', ultra: 'Ultra', persistent: '持续模式',
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export function parseCodexModels(snapshot: unknown): ModelInfo[] {
  if (!isCatalogSnapshot<unknown>(snapshot)) throw new Error('电脑返回了不完整的模型列表。');
  return snapshot.data.flatMap(value => {
    const entry = record(value);
    const model = readString(entry.model) ?? readString(entry.id);
    if (!model || entry.hidden === true || entry.isLocked === true || entry.locked === true) return [];
    const efforts = new Map<string, { reasoningEffort: string; description?: string }>();
    if (Array.isArray(entry.supportedReasoningEfforts)) {
      for (const value of entry.supportedReasoningEfforts) {
        const effort = record(value);
        if (effort.isLocked === true || effort.locked === true) continue;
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
      turnSpeedControl: record(snapshot).turnSpeedControl === true,
      supportedReasoningEfforts: [...efforts.values()],
    }];
  });
}

function settingField(value: unknown): string | null | undefined {
  return value === null ? null : readString(value);
}

function nativeEffort(settings: Record<string, unknown>) {
  const collaboration = record(record(settings.collaborationMode).settings);
  return readString(collaboration.reasoning_effort) ??
    settingField('reasoningEffort' in settings ? settings.reasoningEffort : settings.effort);
}

export function threadModelSettings(result: unknown, threadId: string): NativeSettings | undefined {
  const response = record(result);
  const thread = record(response.thread);
  if (thread.id !== threadId) return;
  // start/resume may supply effective settings on the envelope, read may supply them on the thread.
  const model = settingField('model' in response ? response.model : thread.model);
  const reported = nativeEffort(response);
  const effort = reported === undefined ? nativeEffort(thread) : reported;
  const provider = readString(response.modelProvider) ?? readString(thread.modelProvider);
  const cwd = readString(response.cwd) ?? readString(thread.cwd);
  const tier = 'serviceTier' in response ? response.serviceTier : thread.serviceTier;
  return {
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
  const effortOptions = reasoningOptionsForModel(candidates[0])
    .filter(option => candidates.every(model => model.supportedReasoningEfforts?.some(level => level.reasoningEffort === option.value)))
    .map(option => option.value === 'persistent' ? { ...option, label: effortNames.persistent } : option);
  const effortHint = effortOptions.length || !models.length ? undefined : activeModel
    ? '这个模型没有提供可选的推理强度。' : '先选一个模型，再选择它支持的推理强度。';
  const explicitEffort = !requested.model || explicitModel
    ? effortOptions.find(option => option.value === requested.effort) : undefined;
  const nativeModel = findModelInfo(models, native.model, native.provider);
  const desktopModel = nativeModel?.model ?? native.model ?? undefined;
  const sameModel = !explicitModel || explicitModel.model === desktopModel;
  const desktopEffort = sameModel && native.effort
    ? effortOptions.find(option => option.value === native.effort)?.label ?? effortNames[native.effort] ?? native.effort : undefined;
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
  const persistent = (explicitEffort?.value ?? (sameModel ? native.effort : undefined)) === 'persistent';
  const ordinary = effortOptions.filter(option => option.value !== 'persistent');
  const previous = ordinary.find(option => option.value === requested.previousEffort)
    ?? ordinary.find(option => sameModel && option.value === native.effort)
    ?? ordinary.at(-1);
  // A configured default can describe the picker, but cannot prove the tier
  // actually running on a thread. Only a native settings event can do that.
  const speedModel = activeModel ?? (!native.model && !requested.model ? findModelInfo(models, defaults?.model, native.provider) : undefined);
  const speedControl = models.some(entry => entry.turnSpeedControl);
  const canSetSpeed = speedControl && (!requested.model || !!explicitModel) &&
    (speedModel ? !!speedModel.fastAvailable : candidates.length > 0 && candidates.every(entry => entry.fastAvailable));
  const speed = canSetSpeed ? codexSpeed(requested.speed) : undefined;
  const displaySpeed = (tier: CodexSpeed) => tier === 'priority' ? '快速' : '标准';
  const speedNote = !speedControl ? '请更新 Windows 网关并刷新模型列表。'
    : !canSetSpeed ? speedModel ? '这个模型没有提供快速模式。' : '先选择一个支持快速模式的模型。'
    : sameModel && native.speed ? '会话速度 · ' + displaySpeed(native.speed)
    : defaults?.speed ? '桌面默认 · ' + displaySpeed(defaults.speed) : '未指定时沿用桌面设置';
  const turnOverrides: CodexTurnOverrides = {
    ...(speed ? { serviceTierForTurn: speed } : {}),
    // Bind an explicitly chosen model-specific level to the model shown in the picker.
    // Following Desktop leaves both fields untouched.
    ...(model ? { model } : effort && activeModel && (effort === 'persistent' || !Object.hasOwn(effortNames, effort))
      ? { model: activeModel.model } : {}),
    ...(effort ? { effort } : {}),
  };
  return {
    models: modelOptions,
    efforts: [{ value: '', label: inheritedEffort }, ...effortOptions],
    model,
    effort,
    persistent,
    desktopEffort: native.effort,
    previousEffort: previous,
    speed, canSetSpeed, speedNote,
    speedLabel: speed ? displaySpeed(speed) : sameModel && native.speed ? displaySpeed(native.speed) : undefined,
    modelLabel: explicitModel?.model ?? desktopModel ?? '模型·跟随桌面',
    effortLabel: persistent ? '持续模式' : effectiveEffort ? '推理 ' + effectiveEffort : '推理·跟随桌面',
    effortHint,
    turnOverrides,
  };
}

// The unsent-chat scope is shared across all projects. Never make persistent
// mode the default for a different task, including on upgrades from older APKs.
export function savedCodexSelection(selection: Selection, draft: boolean): Selection {
  if (draft && selection.effort === 'persistent') return { model: selection.model, effort: selection.previousEffort ?? '' };
  if (draft && selection.speed) return { model: selection.model, effort: selection.effort };
  return selection;
}

export const CODEX_MODELS_CACHE_TTL_MS = 5 * 60_000;
const modelsMemoryCache = new Map<string, { models: ModelInfo[]; expiresAt: number }>();
const defaultsMemoryCache = new Map<string, ModelDefaults & { expiresAt: number }>();

export function readCachedCodexModels(origin: string, now = Date.now()): ModelInfo[] | undefined {
  if (!origin) return;
  const entry = modelsMemoryCache.get(origin);
  if (!entry) return;
  if (entry.expiresAt <= now) {
    modelsMemoryCache.delete(origin);
    return;
  }
  return entry.models;
}

export function writeCachedCodexModels(origin: string, models: ModelInfo[], now = Date.now()) {
  if (!origin || !models.length) return;
  modelsMemoryCache.delete(origin);
  modelsMemoryCache.set(origin, { models, expiresAt: now + CODEX_MODELS_CACHE_TTL_MS });
  while (modelsMemoryCache.size > 16) modelsMemoryCache.delete(modelsMemoryCache.keys().next().value!);
}

export function readCachedCodexDefaults(scope: string, now = Date.now()): ModelDefaults | undefined {
  if (!scope) return;
  const entry = defaultsMemoryCache.get(scope);
  if (!entry) return;
  if (entry.expiresAt <= now) {
    defaultsMemoryCache.delete(scope);
    return;
  }
  return { model: entry.model, effort: entry.effort, ...(entry.speed ? { speed: entry.speed } : {}) };
}

export function writeCachedCodexDefaults(scope: string, value: ModelDefaults, now = Date.now()) {
  if (!scope) return;
  defaultsMemoryCache.delete(scope);
  defaultsMemoryCache.set(scope, { ...value, expiresAt: now + CODEX_MODELS_CACHE_TTL_MS });
  while (defaultsMemoryCache.size > 64) defaultsMemoryCache.delete(defaultsMemoryCache.keys().next().value!);
}

export function clearCodexModelsMemoryCache() {
  modelsMemoryCache.clear();
  defaultsMemoryCache.clear();
}

if (typeof window !== 'undefined') window.addEventListener('agentrelay-forget', clearCodexModelsMemoryCache);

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
  const [defaults, setDefaults] = useState<ModelDefaults & { scope: string }>();
  const [reloadCount, setReloadCount] = useState(0);
  const lastCatalogReload = useRef(0);
  const lastDefaultsReload = useRef(0);
  const threadSettings = thread?.scope === scope ? thread.settings : undefined;
  const directory = threadSettings?.cwd ?? cwd;
  const defaultsScope = JSON.stringify([origin ?? '', directory ?? '']);
  const needsDefaults = Boolean(draft || directory && (threadSettings?.model == null || threadSettings?.effort === null || threadSettings?.speed == null));
  const hasThread = Boolean(threadId);
  const catalogKey = 'agentrelay:codex-models:' + (origin ?? '');
  const choiceKey = 'agentrelay:codex-choice:' + scope;

  useEffect(() => {
    if (!origin && !connected) {
      setSelections(new Map());
      setCatalog(undefined);
      setThread(undefined);
      setDefaults(undefined);
    }
  }, [origin, connected]);

  useEffect(() => {
    if (!scope || !threadId || !connected || draft) return;
    let active = true;
    let observed: NativeSettings = {};
    let desktopChanges: NativeSettings = {};
    const commit = (settings?: NativeSettings) => {
      if (active) setThread(previous => ({ scope, settings: {
        ...(settings ?? (previous?.scope === scope ? previous.settings : nativeEmpty)), ...observed, ...desktopChanges,
      } }));
    };
    const unsubscribe = channel.subscribe(message => {
      if (message.type === 'event' && message.method === 'thread/settings/updated') {
        const params = record(message.params);
        if (params.threadId !== threadId) return;
        const settings = record(params.threadSettings);
        desktopChanges = {
          ...desktopChanges,
          ...('serviceTier' in settings ? { speed: codexSpeed(settings.serviceTier) ?? null } : {}),
          ...('model' in settings ? { model: settingField(settings.model) } : {}),
          ...(nativeEffort(settings) !== undefined ? { effort: nativeEffort(settings) } : {}),
          ...('cwd' in settings ? { cwd: readString(settings.cwd) } : {}),
        };
      } else if (message.type === 'rpc.result' && ('model' in record(message.result) || 'serviceTier' in record(message.result))) {
        const settings = threadModelSettings(message.result, threadId);
        if (!settings) return;
        observed = { ...observed, ...settings };
      } else return;
      commit();
    });
    void channel.rpc<unknown>('thread/read', { threadId, includeTurns: false }).then(result => {
      commit(threadModelSettings(result, threadId));
    }, () => commit());
    return () => { active = false; unsubscribe(); };
  }, [channel, connected, scope, threadId, reloadCount, draft]);

  useEffect(() => {
    if (!connected || !hasThread) return;
    let active = true;
    const fresh = reloadCount !== lastCatalogReload.current;
    const previousModels = (previous: CatalogState | undefined) => previous?.origin === origin ? previous?.models ?? noModels : noModels;
    const cached = !fresh && origin ? readCachedCodexModels(origin) : undefined;
    if (cached) {
      setCatalog({ origin, models: cached, status: 'ready' });
      return;
    }
    setCatalog(previous => ({ origin, models: previousModels(previous), status: 'loading' }));
    void gateway.listCodexModels({ fresh }).then(parseCodexModels).then(models => {
      if (active) {
        lastCatalogReload.current = reloadCount;
        if (origin && models.length) {
          writeCachedCodexModels(origin, models);
          writePreference(catalogKey, models);
        }
        setCatalog({ origin, models, status: 'ready' });
      }
    }, () => {
      if (active) setCatalog(previous => ({ origin, models: previousModels(previous), status: 'error' }));
    });
    return () => { active = false; };
  }, [catalogKey, connected, hasThread, origin, reloadCount]);

  useEffect(() => {
    if (!connected || !needsDefaults) return;
    let active = true;
    const fresh = reloadCount !== lastDefaultsReload.current;
    const cached = !fresh && origin ? readCachedCodexDefaults(defaultsScope) : undefined;
    if (cached) {
      setDefaults({ scope: defaultsScope, ...cached });
      return;
    }
    void gateway.readCodexModelDefaults(directory ? { cwd: directory } : {}).then(result => {
      if (!active) return;
      lastDefaultsReload.current = reloadCount;
      const data = record(record(result).defaults);
      const next = { model: readString(data.model) ?? null, effort: readString(data.reasoningEffort) ?? null, speed: codexSpeed(data.serviceTier) };
      if (origin) writeCachedCodexDefaults(defaultsScope, next);
      setDefaults({ scope: defaultsScope, ...next });
    }, () => {});
    return () => { active = false; };
  }, [connected, defaultsScope, directory, needsDefaults, origin, reloadCount]);

  const desktop = defaults?.scope === defaultsScope ? defaults : undefined;
  const native = effectiveThreadSettings(draft ? { model: null, effort: null } : threadSettings ?? nativeEmpty, desktop);
  const ownCatalog = catalog?.origin === origin ? catalog : undefined;
  const stored = useMemo(() => origin ? readPreference<ModelInfo[]>(catalogKey) : undefined, [catalogKey, origin]);
  const models = ownCatalog?.models.length ? ownCatalog.models : Array.isArray(stored) ? stored : noModels;
  const selected = scope ? selections.get(scope) ?? savedCodexSelection(readPreference<Selection>(choiceKey) ?? inherit, draft) : inherit;
  const view = codexModelView(models, selected, native, desktop);
  const status = hasThread ? ownCatalog?.status ?? (connected ? 'loading' : 'idle') : 'idle';

  function select(field: keyof Selection, value: string) {
    if (!scope) return;
    setSelections(previous => {
      const current = codexModelView(models, previous.get(scope) ?? selected, native, desktop);
      if (field === 'speed') {
        if (!current.canSetSpeed || (value !== '' && !codexSpeed(value))) return previous;
      } else if (!(field === 'model' ? current.models : current.efforts).some(option => option.value === value)) return previous;
      const toggleOff = field === 'effort' && value === 'persistent' && current.persistent;
      const choice = toggleOff ? current.previousEffort?.value ?? '' : value;
      const next = codexModelView(models, { model: current.model, effort: current.effort, speed: current.speed, [field]: choice }, native, desktop);
      const nextChoice: Selection = { model: next.model, effort: next.effort, ...(next.speed ? { speed: next.speed } : {}) };
      if (next.effort === 'persistent') {
        nextChoice.previousEffort = current.persistent ? current.previousEffort?.value : current.effort;
      }
      const selections = new Map(previous);
      const saved = savedCodexSelection(nextChoice, draft);
      writePreference(choiceKey, saved.model || saved.effort || saved.speed ? saved : undefined);
      if (next.model || next.effort || next.speed) selections.set(scope, nextChoice);
      else selections.delete(scope);
      return selections;
    });
  }

  return {
    ...view,
    status,
    error: status === 'error' ? '暂时无法读取 Codex 模型列表，请重试。' : undefined,
    selectSpeed: (value: string) => select('speed', value),
    selectModel: (value: string) => select('model', value),
    selectEffort: (value: string) => select('effort', value),
    reload: () => setReloadCount(value => value + 1),
  };
}

export type CodexModels = ReturnType<typeof useCodexModels>;
