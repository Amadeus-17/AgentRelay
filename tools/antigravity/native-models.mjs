const modelId = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const nativeModel = /^MODEL_[A-Z0-9_]{1,126}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const nextRoundModes = new Set(['idle', 'native', 'queue', 'native_model_send']);
const maxChoices = 128;
const maxRequestChars = 32_767;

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

function projectModel(id, raw, deprecated) {
  const model = record(raw[id]);
  if (!modelId.test(id) || id.startsWith('chat_') || Object.hasOwn(deprecated, id) || !model ||
      model.disabled === true || model.isInternal === true || /^unavailable$/i.test(model.tagTitle ?? '') ||
      typeof model.model !== 'string' || !nativeModel.test(model.model) ||
      ['MODEL_UNSPECIFIED', 'MODEL_UNKNOWN'].includes(model.model)) return;
  const label = typeof model.displayName === 'string' ? model.displayName.trim() : '';
  if (!label || label.length > 160 || /[\x00-\x1f\x7f]/.test(label)) return;

  // The multi-model Orchestrator also needs execution-model and agent settings.
  // A bare anchor enum is not a usable single-model selection.
  if (/orchestrator/i.test(id) || /^orchestrator\b/i.test(label)) return;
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
export function projectNativeModels(hostValue) {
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
  for (const id of choices) {
    if (models.length >= maxChoices) break;
    if (!Object.hasOwn(raw, id) || nativeById.has(id)) continue;
    const match = projectModel(id, raw, deprecated);
    if (!match || labels.has(match.row.label.toLowerCase())) continue;
    labels.add(match.row.label.toLowerCase());
    models.push(match.row);
    nativeById.set(id, match.binding);
  }
  const defaultModelId = nativeById.has(response.defaultAgentModelId) ? response.defaultAgentModelId : undefined;
  return { models, nativeById, ...(defaultModelId ? { defaultModelId } : {}) };
}

export function configuredNativeModel(config, nativeById) {
  const planner = record(record(config)?.plannerConfig);
  if (!planner) return;
  const name = planner.modelName;
  if (typeof name === 'string' && modelId.test(name)) return name;
  const actual = record(planner.requestedModel)?.model ?? planner.planModel;
  if (typeof actual !== 'string' || !nativeModel.test(actual) || !nativeById) return;
  const ids = [...nativeById].filter(([, binding]) => binding.model === actual);
  if (ids.length === 1) return ids[0][0];
}

/** currentConfig must come from the target conversation's native host metadata. */
export function buildNativeModelSend(request, nativeById, currentConfig) {
  return buildSend(request, nativeById, currentConfig, false);
}

export function buildNativeIdleSend(request, currentConfig) {
  if (!['idle', 'queue', 'native'].includes(request?.mode)) return;
  return buildSend(request, undefined, currentConfig, true);
}

function buildSend(request, nativeById, currentConfig, preserve) {
  const { conversationId, mode, model, opId, text } = record(request) ?? {};
  const planner = record(record(currentConfig)?.plannerConfig);
  if (!nextRoundModes.has(mode) || typeof conversationId !== 'string' || !uuid.test(conversationId) ||
      typeof opId !== 'string' || !uuid.test(opId) || (!preserve && (typeof model !== 'string' || !modelId.test(model))) ||
      typeof text !== 'string' || !text.trim() || text.length > maxRequestChars || text.includes('\0') || !planner) return;
  const binding = nativeById?.get(model);
  if (!preserve && !binding) return;

  const plannerConfig = preserve ? { ...planner } : { ...planner, planModel: binding.model, requestedModel: { model: binding.model }, modelName: model };
  delete plannerConfig.planExecuteConfig;
  delete plannerConfig.customModelInfoOverride;
  const existingTools = record(plannerConfig.toolConfig);
  if (existingTools) {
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
  const cascadeConfig = { ...currentConfig, plannerConfig };
  const checkpoint = record(currentConfig.checkpointConfig);
  const maxTokens = binding ? binding.maxTokens - binding.maxOutputTokens : 0;
  // Keep host settings except a checkpoint limit the chosen model cannot fit.
  if (checkpoint && maxTokens > 0 && positiveInteger(checkpoint.maxTokenLimit) > maxTokens) {
    cascadeConfig.checkpointConfig = { ...checkpoint, maxTokenLimit: maxTokens,
      ...(positiveInteger(checkpoint.tokenThreshold) > maxTokens ? { tokenThreshold: maxTokens } : {}) };
  }
  // deliveryStrategy: 1 delivers immediately even when a background timer/task is sleeping;
  // deliveryStrategy: 2 silently defers without waking timer-waiting conversations.
  return { cascadeId: conversationId, items: [{ text }], deliveryStrategy: 1, clientMessageId: opId, cascadeConfig };
}
