const modelId = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const nativeModel = /^MODEL_[A-Z0-9_]{1,126}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Native MessageDeliveryStrategy. Only an explicitly queued turn waits
// for background jobs to finish. NEXT_INVOCATION does not cancel those jobs.
export const NEXT_INVOCATION = 1;
export const WHEN_IDLE = 2;
const nextRoundModes = new Set(['idle', 'native', 'queue', 'native_model_send']);
const currentModelModes = new Set(['idle', 'native', 'queue']);
const maxChoices = 128;
const maxRequestChars = 32_767;
const allowedImageMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const maxImageCount = 8;
const maxTotalImageBytes = 750 * 1024;
const maxImageBase64Chars = Math.ceil(maxTotalImageBytes / 3) * 4;
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
const controlChars = /[\x00-\x1f\x7f]/;

function matchesImageMagic(mimeType, bytes) {
  if (mimeType === 'image/png') {
    return bytes.length >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
      && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A;
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
  }
  return bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

export function validateAntigravityImages(images) {
  if (!Array.isArray(images) || images.length === 0 || images.length > maxImageCount) return;
  const validated = [];
  let totalBytes = 0;
  for (const raw of images) {
    const entry = record(raw);
    if (!entry) return;
    for (const key of Object.keys(entry)) {
      if (key !== 'mimeType' && key !== 'data' && key !== 'name') return;
    }
    const { mimeType, data, name } = entry;
    if (typeof mimeType !== 'string' || !allowedImageMimes.has(mimeType)) return;
    if (typeof data !== 'string' || data.length === 0 || data.length > maxImageBase64Chars
      || data.length % 4 !== 0 || !base64Pattern.test(data)) return;
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || !matchesImageMagic(mimeType, bytes)) return;
    totalBytes += bytes.byteLength;
    if (totalBytes > maxTotalImageBytes) return;
    if (name !== undefined && (typeof name !== 'string' || name.length > 180 || controlChars.test(name))) return;
    validated.push({ mimeType, data, ...(typeof name === 'string' && name.length > 0 ? { name } : {}) });
  }
  return validated;
}

export function projectNativeMedia(images) {
  const validated = validateAntigravityImages(images);
  if (!validated) return;
  return validated.map(({ mimeType, data, name }) => ({
    mimeType,
    inlineData: data,
    ...(name ? { displayName: name } : {}),
  }));
}

function validNativeModelEnum(value) {
  return typeof value === 'string' && nativeModel.test(value) &&
    !['MODEL_UNSPECIFIED', 'MODEL_UNKNOWN'].includes(value) &&
    !/orchestrator/i.test(value);
}

function record(data) {
  return data !== null && typeof data === 'object' && !Array.isArray(data) ? data : undefined;
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function quotaInfo(raw) {
  const quota = record(raw);
  if (!quota) return;
  const remainingFraction = quota.remainingFraction;
  const parsedReset = typeof quota.resetTime === 'string' && quota.resetTime.length <= 40
    ? Date.parse(quota.resetTime) : NaN;
  const hasFraction = Number.isFinite(remainingFraction) && remainingFraction >= 0 && remainingFraction <= 1;
  const resetTime = Number.isFinite(parsedReset) ? new Date(parsedReset).toISOString() : undefined;
  if (!hasFraction && !resetTime) return;
  return { ...(hasFraction ? { remainingFraction } : {}), ...(resetTime ? { resetTime } : {}) };
}

// These IDs are selector entries, not standalone planner model enums.
export function isOrchestratorId(id) {
  return typeof id === 'string' && /^gemini-pro-(?:coordinator|orchestrator(?:-[a-z0-9._-]+)?)$/.test(id);
}

const effortSuffix = /-(none|low|medium|high|xhigh|max)(?:-effort)?$/;
function resolveRole(bindings, requested, families) {
  const eligible = [...bindings].filter(([id, value]) => !isOrchestratorId(id) && validNativeModelEnum(value.model));
  const roles = Array.isArray(families) ? families.filter(value => typeof value === 'string') : [];
  const family = id => id.replace(effortSuffix, '');
  const selected = eligible.find(([id, entry]) => entry.model === requested &&
    (!roles.length || roles.includes(family(id))));
  if (selected) return selected[1];
  // Desktop prefers High in the first available family, otherwise its highest effort.
  const order = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  for (const name of roles) {
    const matches = eligible.filter(([id]) => family(id) === name);
    if (!matches.length) continue;
    const rank = ([id]) => order.indexOf(effortSuffix.exec(id)?.[1]);
    return (matches.find(entry => rank(entry) === order.indexOf('high')) ??
      matches.sort((a, b) => rank(b) - rank(a))[0])[1];
  }
}

function bindOrchestrator(id, anchor, bindings, roles, settings) {
  // Some Desktop builds expose the Orchestrator row but no role catalog
  // or settings RPC. Match the published default families only when both
  // are available in this account's live picker. Never pin native enum IDs.
  const defaults = !roles?.orchestrators?.length && !roles?.executors?.length;
  const planner = resolveRole(bindings, settings?.orchestratorModel,
    defaults ? ['gemini-4-neon', 'gemini-neon'] : roles?.orchestrators);
  const executor = resolveRole(bindings, settings?.orchestratorExecutorModel,
    defaults ? ['gemini-4-hydrogen', 'gemini-hydrogen'] : roles?.executors);
  if (id === 'gemini-pro-coordinator' && !settings?.orchestratorModel && !settings?.orchestratorExecutorModel &&
      validNativeModelEnum(anchor.model)) return { ...anchor, orchestrator: true };
  if (!planner || !executor || planner.model === executor.model) return;
  return { ...planner, orchestrator: true, anchor: anchor.model, executionModel: executor.model };
}

export function desktopSelection(nativeById, selected) {
  if (!selected) return;
  const matches = [...nativeById].filter(([, value]) => (value.anchor ?? value.model) === selected);
  return matches.length === 1 ? matches[0][0] : undefined;
}

function projectModel(id, raw, deprecated) {
  const model = record(raw[id]);
  if (!modelId.test(id) || id.startsWith('chat_') || Object.hasOwn(deprecated, id) || !model ||
      model.disabled === true || model.isInternal === true || /^unavailable$/i.test(model.tagTitle ?? '') ||
      typeof model.model !== 'string' || !nativeModel.test(model.model) ||
      ['MODEL_UNSPECIFIED', 'MODEL_UNKNOWN'].includes(model.model)) return;
  const label = typeof model.displayName === 'string' ? model.displayName.trim() : '';
  if (!label || label.length > 160 || /[\x00-\x1f\x7f]/.test(label)) return;

  if (!isOrchestratorId(id) && (/orchestrator/i.test(id) || /^orchestrator\b/i.test(label) ||
      !validNativeModelEnum(model.model))) return;
  const quota = quotaInfo(model.quotaInfo);
  const maxTokens = positiveInteger(model.maxTokens);
  const binding = {
    model: model.model, maxTokens, maxOutputTokens: positiveInteger(model.maxOutputTokens),
  };
  return {
    row: { id, label, supportsThinking: model.supportsThinking === true,
      ...(maxTokens ? { maxTokens } : {}), ...(quota ? { quota } : {}) },
    binding,
  };
}

/** Project the installed Desktop's official picker without exposing native enums. */
export function projectNativeModels(hostValue, { roles, settings } = {}) {
  const response = record(record(hostValue)?.response);
  const raw = record(response?.models);
  const models = [];
  const nativeById = new Map();
  if (!raw) return { models, nativeById };
  const deprecated = record(response.deprecatedModelIds) ?? {};
  const groups = response.agentModelSorts?.[0]?.groups;
  const curated = Array.isArray(groups) ? groups.flatMap(group =>
    Array.isArray(group?.modelIds) ? group.modelIds.filter(id => typeof id === 'string') : []) : [];
  const choices = curated.length ? curated : Object.keys(raw).sort().filter(id => raw[id]?.recommended === true);
  const labels = new Set();
  let orchestrator;
  for (const id of choices) {
    if (models.length >= maxChoices) break;
    if (!Object.hasOwn(raw, id) || nativeById.has(id)) continue;
    const match = projectModel(id, raw, deprecated);
    if (!match || labels.has(match.row.label.toLowerCase())) continue;
    if (isOrchestratorId(id)) {
      if (!orchestrator || id === 'gemini-pro-orchestrator') orchestrator = match;
      continue;
    }
    labels.add(match.row.label.toLowerCase());
    models.push(match.row);
    nativeById.set(id, match.binding);
  }
  if (orchestrator && models.length < maxChoices) {
    const { id } = orchestrator.row;
    const binding = bindOrchestrator(id, orchestrator.binding, nativeById, roles ?? response.orchestratorModelRoles, settings);
    if (binding) {
      nativeById.set(id, binding);
      models.unshift({ ...orchestrator.row, label: '编排器模式' });
    }
  }
  const defaultModelId = nativeById.has(response.defaultAgentModelId) ? response.defaultAgentModelId : undefined;
  return { models, nativeById, ...(defaultModelId ? { defaultModelId } : {}) };
}

export function configuredNativeModel(config, nativeById) {
  const planner = record(record(config)?.plannerConfig);
  if (!planner) return;
  if (planner.planExecuteConfig?.executionModel && nativeById) {
    const orchestrator = [...nativeById].find(([, entry]) => entry.orchestrator);
    if (orchestrator) return orchestrator[0];
  }
  const name = planner.modelName;
  if (typeof name === 'string' && modelId.test(name)) return name;
  const actual = record(planner.requestedModel)?.model ?? planner.planModel;
  if (typeof actual !== 'string' || !nativeModel.test(actual) || !nativeById) return;
  return desktopSelection(nativeById, actual);
}

function sanitizePlannerConfig(plannerConfig) {
  delete plannerConfig.planExecuteConfig;
  delete plannerConfig.customModelInfoOverride;
  const existingTools = record(plannerConfig.toolConfig);
  if (!existingTools) return;
  const toolConfig = { ...existingTools };
  // Do not replay historical per-turn command or approval overrides. The
  // host resolves the conversation's current permission preset at dispatch.
  delete toolConfig.permissionConfig;
  delete toolConfig.runCommand;
  const runCommand = record(existingTools.runCommand);
  const restrictions = {};
  for (const key of ['forceDisable', 'enableTerminalSandbox', 'readOnlySandbox', 'disableSandboxBypass', 'forbidSearchCommands']) {
    if (runCommand?.[key] === true) restrictions[key] = true;
  }
  if (runCommand?.enableDaemonCommands === false) restrictions.enableDaemonCommands = false;
  if (Object.keys(restrictions).length) toolConfig.runCommand = restrictions;
  if (toolConfig.autoAllowAllInteractions !== false) delete toolConfig.autoAllowAllInteractions;
  if (![2, 'AUTO_INTERACTION_BEHAVIOR_DENY_ALL'].includes(toolConfig.autoInteractionBehavior)) delete toolConfig.autoInteractionBehavior;
  if (Object.keys(toolConfig).length) plannerConfig.toolConfig = toolConfig;
  else delete plannerConfig.toolConfig;
}

/** currentConfig must come from the target conversation's native host metadata. */
export function buildNativeModelSend(request, nativeById, currentConfig) {
  const { conversationId, mode, model, opId, text, images } = record(request) ?? {};
  const planner = record(record(currentConfig)?.plannerConfig);
  const media = images === undefined ? [] : projectNativeMedia(images);
  if (!nextRoundModes.has(mode) || typeof conversationId !== 'string' || !uuid.test(conversationId) ||
      typeof opId !== 'string' || !uuid.test(opId) || typeof model !== 'string' || !modelId.test(model) ||
      typeof text !== 'string' || text.length > maxRequestChars || text.includes('\0') ||
      !media || (!text.trim() && !media.length) || !planner) return;
  const binding = nativeById?.get(model);
  if (!binding) return;

  const plannerConfig = { ...planner, planModel: binding.model, requestedModel: { model: binding.model }, modelName: model };
  sanitizePlannerConfig(plannerConfig);
  if (binding.executionModel) {
    // The desktop writes an actual planner/executor pair. Never send the
    // menu anchor as a single model or replay stale permission overrides.
    delete plannerConfig.modelName;
    delete plannerConfig.requestedModel;
    plannerConfig.planExecuteConfig = { executionModel: binding.executionModel };
  }
  const cascadeConfig = { ...currentConfig, plannerConfig };
  const checkpoint = record(currentConfig.checkpointConfig);
  const maxTokens = binding.maxTokens - (binding.maxOutputTokens ?? 0);
  // Keep host settings except a checkpoint limit the chosen model cannot fit.
  if (checkpoint && maxTokens > 0 && positiveInteger(checkpoint.maxTokenLimit) > maxTokens) {
    cascadeConfig.checkpointConfig = { ...checkpoint, maxTokenLimit: maxTokens,
      ...(positiveInteger(checkpoint.tokenThreshold) > maxTokens ? { tokenThreshold: maxTokens } : {}) };
  }
  return {
    cascadeId: conversationId,
    items: text.trim() ? [{ text }] : [],
    ...(media.length ? { media } : {}),
    deliveryStrategy: mode === 'queue' ? WHEN_IDLE : NEXT_INVOCATION,
    clientMessageId: opId,
    ...(binding.executionModel ? { customAgentSpec: orchestratorAgent() } : {}),
    cascadeConfig,
  };
}

function orchestratorAgent() {
  return { builtinAgent: { defaultAgent: { planExecute: true, isInteractive: true, surface: 'AGENT_SURFACE_HUB' } } };
}

/** Fallback for ordinary sends when the conversation's existing host model is not in the curated picker. */
export function buildNativeCurrentModelSend(request, currentConfig) {
  const { conversationId, mode, model, opId, text, images } = record(request) ?? {};
  const planner = record(record(currentConfig)?.plannerConfig);
  const media = images === undefined ? [] : projectNativeMedia(images);
  if (model !== undefined || !currentModelModes.has(mode) ||
      typeof conversationId !== 'string' || !uuid.test(conversationId) ||
      typeof opId !== 'string' || !uuid.test(opId) ||
      typeof text !== 'string' || text.length > maxRequestChars || text.includes('\0') ||
      !media || (!text.trim() && !media.length) || !planner) return;
  const hasModelName = typeof planner.modelName === 'string' && modelId.test(planner.modelName);
  if (typeof planner.modelName === 'string' && (/orchestrator/i.test(planner.modelName) || isOrchestratorId(planner.modelName) || planner.modelName.startsWith('chat_'))) return;
  if (!hasModelName && record(planner.planExecuteConfig)) return;
  const requested = record(planner.requestedModel)?.model;
  if (requested !== undefined && !validNativeModelEnum(requested)) return;
  const existingModel = requested !== undefined
    ? requested
    : validNativeModelEnum(planner.planModel) ? planner.planModel : undefined;
  if (!existingModel) return;

  const plannerConfig = { ...planner, planModel: existingModel, requestedModel: { model: existingModel } };
  if (typeof planner.modelName === 'string' && modelId.test(planner.modelName)) {
    plannerConfig.modelName = planner.modelName;
  } else {
    delete plannerConfig.modelName;
  }
  sanitizePlannerConfig(plannerConfig);
  const cascadeConfig = { ...currentConfig, plannerConfig };
  return {
    cascadeId: conversationId,
    items: text.trim() ? [{ text }] : [],
    ...(media.length ? { media } : {}),
    deliveryStrategy: mode === 'queue' ? WHEN_IDLE : NEXT_INVOCATION,
    clientMessageId: opId,
    cascadeConfig,
  };
}
