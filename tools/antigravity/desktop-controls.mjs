import { loopbackFetch } from './loopback-fetch.mjs';
import { createHash } from 'node:crypto';
import { collectPendingInteractions, buildInteractionReply } from './native-interactions.mjs';
import { desktopSelection, isOrchestratorId, projectNativeModels, buildNativeModelSend, buildNativeCurrentModelSend, configuredNativeModel, validateAntigravityImages } from './native-models.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const executionKey = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
const tokenShape = /^[\da-f]{64}$/;
const methods = Object.freeze({
  conversation: 'product.v1.ConversationService/GetConversation',
  models: 'exa.language_server_pb.LanguageServerService/GetAvailableModels',
  userStatus: 'exa.language_server_pb.LanguageServerService/GetUserStatus',
  userSettings: 'exa.language_server_pb.LanguageServerService/GetUserSettings',
  trajectory: 'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
  generatorMetadata: 'exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata',
  steps: 'exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps',
  removeQueued: 'exa.language_server_pb.LanguageServerService/DeleteAgentMessage',
  send: 'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
  interact: 'exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction',
  cancel: 'exa.language_server_pb.LanguageServerService/CancelCascadeInvocation',
});
const modes = new Set(['native_models', 'native_pending', 'native_context', 'native_model_send', 'native_interact', 'native_cancel', 'native_queue_update']);
const definitiveErrors = new Set([400, 401, 403, 404, 405, 409, 422, 429, 501]);
const resolvedStepStatuses = new Set(['CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_RUNNING']);
const maxBody = 64 * 1024 * 1024;

export const isDesktopControlMode = mode => modes.has(mode);

export function validDesktopControlRequest(request) {
  if (!modes.has(request.mode) || request.revision !== request.opId) return false;
  const { mode, text, stateToken, interactionId, decision, images } = request;
  if (mode === 'native_model_send') {
    const validImages = images === undefined ? undefined : validateAntigravityImages(images);
    if (images !== undefined && !validImages) return false;
    return (Boolean(text.trim()) || Boolean(validImages)) && typeof request.model === 'string' && tokenShape.test(stateToken ?? '');
  }
  if (text || images !== undefined) return false;
  if (mode === 'native_queue_update') return typeof request.targetOpId === 'string' && uuid.test(request.targetOpId) &&
    request.targetOpId.toLowerCase() !== request.opId.toLowerCase() && request.model === undefined &&
    ['cancel', 'send_now'].includes(request.action);
  if (mode === 'native_cancel') return tokenShape.test(stateToken ?? '');
  if (mode === 'native_interact') {
    return tokenShape.test(interactionId ?? '') && Boolean(decision) && typeof decision === 'object' &&
      !Array.isArray(decision) && JSON.stringify(decision).length <= 12 * 1024;
  }
  return true;
}

async function readJson(response) {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const parts = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {};
      length += value.byteLength;
      if (length > maxBody) return;
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}

const fail = (code, status = 'failed') => ({ status, code });
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const canonicalModel = value => typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
const integerField = value => typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;

export function estimateContext(rows, selectedModels) {
  if (!Array.isArray(rows)) return;
  const aliases = new Set(selectedModels.map(canonicalModel).filter(Boolean));
  let latest;
  for (const row of [...rows].reverse()) {
    const model = row?.chatModel;
    if (!model || row.error || model.error || model.retryInfos?.at?.(-1)?.error) continue;
    const start = model.chatStartMetadata;
    const used = integerField(start?.contextWindowMetadata?.estimatedTokensUsed);
    const max = integerField(start?.contextWindowMetadata?.maxContextTokens);
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(max) || max <= 0) continue;
    const sample = { used, max, estimated: true };
    latest ??= sample;
    const names = [model.modelName, model.modelDisplayName, model.responseModel,
      start.modelName, start.model, start.model?.modelName];
    if (names.some(name => aliases.has(canonicalModel(name)))) return sample;
  }
  return latest;
}

// The host supplies both values to its own Sidecar process. Neither value is
// part of a request file, receipt, diagnostic entry, or API response.
export function createDesktopControls({ env = process.env, fetch = loopbackFetch, readActiveRun = async () => undefined,
  readBackgroundRun = async () => undefined } = {}) {
  const address = /^(127\.0\.0\.1|\[::1\]|localhost):(\d{1,5})$/i.exec(env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? '');
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || +address[2] < 1 || +address[2] > 65535 || typeof token !== 'string' || !token ||
      token.length > 4096 || /[\r\n]/.test(token)) return;
  const origin = `http://${address[1].toLowerCase() === 'localhost' ? '127.0.0.1' : address[1]}:${address[2]}`;
  let catalogue;
  let catalogueAt = 0;
  const contextSamples = new Map();

  async function call(name, body, timeout = 4000) {
    try {
      const response = await fetch(`${origin}/${methods[name]}`, {
        method: 'POST', body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': token },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { http: response.status };
      }
      return { http: response.status, value: await readJson(response) };
    } catch { return {}; }
  }

  async function getState(id) {
    const [identity, current] = await Promise.all([
      call('conversation', { conversationId: id }), call('trajectory', {
        cascadeId: id, trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI', disableRehydration: true,
      }, 8000),
    ]);
    const conversation = identity.value?.conversation ?? identity.value;
    const root = current.value?.trajectory;
    const count = integerField(current.value?.numTotalSteps ?? 0);
    if (conversation?.id?.toLowerCase() !== id || root?.cascadeId?.toLowerCase() !== id ||
        !uuid.test(root?.trajectoryId ?? '') || !Number.isSafeInteger(count) || count < 0 || count > 1_000_000) return;
    const statuses = { RUN_STATE_IDLE: 'idle', RUN_STATE_RUNNING: 'running', RUN_STATE_CANCELLING: 'cancelling' };
    const nativeState = conversation.state?.runState;
    const runState = statuses[nativeState] ?? 'unknown';
    let tail = Array.isArray(root.steps) && (count === 0 || root.steps.length === count) ? root.steps.at(-1) : undefined;
    if (!tail && count && (runState === 'running' || runState === 'cancelling')) {
      const page = await call('steps', {
        cascadeId: id, stepOffset: count - 1,
        trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI', disableRehydration: true,
      }, 8000);
      if (page.value?.steps?.length === 1) [tail] = page.value.steps;
    }
    const rawExecutionId = tail?.metadata?.executionId;
    const executionId = typeof rawExecutionId === 'string' && executionKey.test(rawExecutionId) ? rawExecutionId : undefined;
    const updatedAt = conversation.state?.updateTime;
    const timed = typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt));
    const active = runState === 'running' ? await readActiveRun(id) : undefined;
    const background = runState === 'running' && !active ? await readBackgroundRun(id) : undefined;
    const backgroundRevision = uuid.test(background?.id ?? '') ? background.id : undefined;
    const stepAt = Date.parse(tail?.metadata?.createdAt);
    const started = Date.parse(active?.at);
    const anchored = active && uuid.test(active.id) && count > 0 && Number.isFinite(started) &&
      typeof tail?.type === 'string' && stepAt >= started;
    // Without a native execution ID, bind the exact native snapshot to a real
    // local start boundary. A new turn or a changed tail invalidates the token.
    const stateToken = runState === 'idle' && timed
      ? digest([id, root.trajectoryId, runState, updatedAt, count])
      : backgroundRevision && timed
        ? digest([id, root.trajectoryId, backgroundRevision, updatedAt, count])
      : runState === 'running' && (executionId || anchored && timed && Date.parse(updatedAt) >= started)
        ? digest([id, root.trajectoryId, runState, active?.id ?? null,
          executionId ?? [updatedAt, count, tail.type, tail.metadata.createdAt]]) : null;
    const executor = Array.isArray(root.executorMetadatas) ? root.executorMetadatas.findLast(row => row?.cascadeConfig) : undefined;
    const config = executor?.cascadeConfig;
    return { id, runState, stateToken, root, count, config, executionId, backgroundRevision };
  }

  async function readContext(state, modelId) {
    const selected = [modelId, catalogue?.models.find(model => model.id === modelId)?.label];
    const inline = state.root.generatorMetadata;
    const count = integerField(state.metadataCount);
    if (!Number.isSafeInteger(count) || count <= 0 || count > 1_000_000 || inline?.length === count) {
      return estimateContext(inline, selected);
    }
    const key = state.root.trajectoryId;
    const cached = contextSamples.get(key);
    if (cached?.count === count && cached.modelId === modelId && Date.now() - cached.at < 8000) return cached.value;
    const metadata = await call('generatorMetadata', {
      cascadeId: state.id, generatorMetadataOffset: Math.max(0, count - 16), includeMessages: false,
    }, 1800);
    const value = estimateContext(metadata.value?.generatorMetadata, selected) ?? estimateContext(inline, selected);
    if (contextSamples.size >= 32 && !contextSamples.has(key)) contextSamples.delete(contextSamples.keys().next().value);
    if (value) contextSamples.set(key, { count, modelId, value, at: Date.now() });
    return value;
  }

  async function stepsFrom(state, offset) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > state.count) return;
    const needed = state.count - offset;
    if (needed === 0) return [];
    const collected = [];
    let currentOffset = offset;
    for (let page = 0; page < 64 && collected.length < needed; page++) {
      const { value } = await call('steps', {
        cascadeId: state.id, stepOffset: currentOffset,
        trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI', disableRehydration: true,
      }, 8000);
      if (!Array.isArray(value?.steps) || value.steps.length === 0) return;
      if (page === 0 && value.steps.length >= needed) return value.steps;
      for (const step of value.steps) collected.push(step);
      currentOffset += value.steps.length;
    }
    if (collected.length < needed) return;
    return collected;
  }

  async function pending(state) {
    if (!state.count) return { entries: [] };
    // Pending approval can precede the last 80 steps. Read a complete bounded
    // snapshot; never claim that a truncated scan found no pending approval.
    if (state.count > 10_000) return;
    const offset = 0;
    const steps = Array.isArray(state.root.steps) && state.root.steps.length === state.count
      ? state.root.steps
      : await stepsFrom(state, offset);
    if (!steps) return;
    return { entries: collectPendingInteractions(steps, state.root.trajectoryId, offset), steps, offset };
  }

  async function confirmInteraction(state, entry, before) {
    const after = await getState(state.id);
    if (after?.root.trajectoryId !== entry.trajectoryId || typeof before?.type !== 'string' || !before.metadata ||
        typeof before.metadata.createdAt !== 'string' || !Number.isFinite(Date.parse(before.metadata.createdAt))) return;
    const [step] = await stepsFrom(after, entry.stepIndex) ?? [];
    return step?.type === before.type && step?.metadata?.executionId === before.metadata.executionId &&
      step?.metadata?.createdAt === before.metadata.createdAt && resolvedStepStatuses.has(step.status) &&
      (step.status !== 'CORTEX_STEP_STATUS_RUNNING' || entry.kind === 'run_command');
  }

  async function write(method, requestBody, isAllowed) {
    if (!await isAllowed()) return fail('native_state_changed', 'state_changed');
    const dispatchedAt = new Date().toISOString();
    const reply = await call(method, requestBody, 10_000);
    if (reply.value && reply.http >= 200 && reply.http < 300) return { status: 'accepted', dispatchedAt };
    if (definitiveErrors.has(reply.http)) return { ...fail('native_rejected'), dispatchedAt };
    return { ...fail('native_unconfirmed', 'unknown'), dispatchedAt };
  }

  let modelsInFlight;
  async function loadModels() {
    const reply = await call('models', {});
    const available = reply.value?.response;
    if (!available?.models || !Object.keys(available.models).some(isOrchestratorId)) {
      return projectNativeModels(reply.value);
    }
    const [status, preferences] = await Promise.all([call('userStatus', {}, 2500), call('userSettings', {}, 2500)]);
    // Project only model roles. No account details are returned to the gateway.
    return projectNativeModels(reply.value, {
      roles: status.value?.userStatus?.cascadeModelConfigData?.orchestratorModelRoles,
      settings: preferences.value?.userSettings,
    });
  }

  function readModels() {
    return modelsInFlight ??= loadModels().then(value => {
      if (value.models.length) { catalogue = value; catalogueAt = Date.now(); }
      return value;
    }).finally(() => { modelsInFlight = undefined; });
  }

  async function modelMenu(selectedEnum, fresh = false) {
    const view = !fresh && catalogue && Date.now() - catalogueAt < 90_000 ? catalogue : await readModels();
    const models = view.models.map(({ id, label }) => ({ id, label }));
    const desktopId = desktopSelection(view.nativeById, selectedEnum) ?? (!selectedEnum ? view.defaultModelId : undefined);
    return { models, ...(desktopId ? { desktopId } : {}) };
  }

  function canSubmit(request, state, queueAction) {
    if (!state.stateToken) return false;
    if (state.runState === 'idle') return true;
    if (state.runState !== 'running') return false;
    return queueAction || Boolean(state.backgroundRevision && (request.mode === 'native_model_send' ||
      ['idle', 'queue'].includes(request.mode) && request.revision === state.backgroundRevision));
  }

  async function sendUserTurn(request, state, isAllowed, queueAction) {
    if (!canSubmit(request, state, queueAction)) {
      return fail('native_state_changed', 'state_changed');
    }
    const outstanding = await pending(state);
    if (!outstanding) return fail('native_state_unavailable');
    if (outstanding.entries.length) return fail('native_state_changed', 'state_changed');
    const { nativeById } = await readModels();
    const model = request.model ?? configuredNativeModel(state.config, nativeById);
    const activePair = state.config?.plannerConfig?.planExecuteConfig?.executionModel;
    if (!request.model && activePair && isOrchestratorId(model)) {
      // Respect an existing conversation's own planner/executor override.
      const planner = state.config.plannerConfig.planModel;
      const allowed = [...nativeById.values()].filter(binding => !binding.orchestrator);
      const planning = allowed.find(binding => binding.model === planner);
      if (!planning || !allowed.some(binding => binding.model === activePair)) return fail('native_model_or_config_unavailable');
      const paired = new Map(nativeById);
      paired.set(model, { ...planning, orchestrator: true, executionModel: activePair });
      return sendWithBinding(request, state, isAllowed, model, paired, queueAction);
    }
    return sendWithBinding(request, state, isAllowed, model, nativeById, queueAction);
  }

  async function sendWithBinding(request, state, isAllowed, model, nativeById, queueAction) {
    const body = buildNativeModelSend({ ...request, model }, nativeById, state.config) ??
      (request.model === undefined ? buildNativeCurrentModelSend(request, state.config) : undefined);
    if (!body) return fail('native_model_or_config_unavailable');
    // Recheck again after reading the account's model catalogue.
    const latest = await getState(state.id);
    if (!latest) return fail('native_state_unavailable');
    if (latest.runState !== state.runState || latest.stateToken !== state.stateToken || latest.count !== state.count) {
      return fail('native_state_changed', 'state_changed');
    }
    const latestPending = await pending(latest);
    if (!latestPending) return fail('native_state_unavailable');
    if (latestPending.entries.length !== 0) return fail('native_state_changed', 'state_changed');
    // Do not remove a queued message until its replacement (including
    // model and media) has passed the normal preflight. Never retry a write.
    if (queueAction?.remove) {
      const withdrawal = await queueAction.remove();
      if (withdrawal.status !== 'applied') return withdrawal;
      const after = await getState(state.id);
      if (!after || after.root.trajectoryId !== state.root.trajectoryId ||
          after.count !== state.count || after.runState !== state.runState ||
          after.executionId !== state.executionId || !after.stateToken ||
          (await pending(after))?.entries.length !== 0) {
        return fail('queue_removed_unconfirmed', 'unknown');
      }
    }
    return write('send', body, isAllowed);
  }

  return {
    modelMenu,
    async updateQueue(action, original, isAllowed, native) {
      const id = original.conversationId;
      const changed = () => fail('native_state_changed', 'state_changed');
      if (!uuid.test(id) || !['cancel', 'send_now'].includes(action) || !await isAllowed()) return changed();
      const state = await getState(id);
      if (!state) return fail('native_state_unavailable');
      let removed = false;
      const remove = native && (async () => {
        if (!uuid.test(native.id)) return changed();
        const result = await write('removeQueued', { recipient: id, messageId: native.id },
          async () => await isAllowed() && await native.claimWaiting());
        if (result.status !== 'accepted') return result;
        if (!await native.confirmRemoved()) return fail('queue_removed_unconfirmed', 'unknown');
        removed = true;
        return { status: 'applied', dispatchedAt: result.dispatchedAt };
      });
      if (action === 'cancel') return remove ? remove() : changed();
      const result = await sendUserTurn({ ...original, mode: original.mode === 'native_model_send'
        ? 'native_model_send' : 'idle' }, state, isAllowed, { remove });
      if (result.status === 'accepted') result.result = { userInputStep: state.count };
      return { ...result, removed };
    },
    async sendCurrentModel(request, isAllowed) {
      if (!['idle', 'native', 'queue'].includes(request.mode) || !uuid.test(request.conversationId) ||
          (request.images !== undefined && !validateAntigravityImages(request.images)) || !await isAllowed()) {
        return fail('native_state_changed', 'state_changed');
      }
      const id = request.conversationId.toLowerCase();
      const state = await getState(id);
      if (!state) return fail('native_state_unavailable');
      const result = await sendUserTurn({ ...request, conversationId: id, model: undefined }, state, isAllowed);
      if (result.status === 'accepted') result.result = { userInputStep: state.count };
      return result;
    },
    async handle(request, isAllowed) {
      if (request.mode === 'native_queue_update' || !validDesktopControlRequest(request) || !await isAllowed() || !uuid.test(request.conversationId)) {
        return fail('native_state_changed', 'state_changed');
      }
      const id = request.conversationId.toLowerCase();
      if (request.mode === 'native_models') {
        const { models, defaultModelId } = await readModels();
        return models.length ? { status: 'applied', result: { models, ...(defaultModelId ? { defaultModelId } : {}) } }
          : fail('native_models_unavailable');
      }
      if (request.mode === 'native_context') {
        const data = (await call('trajectory', {
          cascadeId: id, trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI', disableRehydration: true,
        }, 8000)).value;
        const root = data?.trajectory;
        if (root?.cascadeId?.toLowerCase() !== id || !uuid.test(root.trajectoryId ?? '')) return fail('native_state_unavailable');
        const config = root.executorMetadatas?.findLast?.(item => item?.cascadeConfig)?.cascadeConfig;
        const model = configuredNativeModel(config, catalogue?.nativeById);
        const contextUsage = await readContext({ id, root, metadataCount: data.numTotalGeneratorMetadata }, model);
        return { status: 'applied', result: { ...(contextUsage ? { contextUsage } : {}) } };
      }

      const state = await getState(id);
      if (!state) return fail('native_state_unavailable');
      if (request.mode === 'native_pending' || request.mode === 'native_interact') {
        const currentModelId = request.mode === 'native_pending'
          ? configuredNativeModel(state.config, Date.now() - catalogueAt < 120_000 ? catalogue?.nativeById : undefined)
          : undefined;
        const snapshot = await pending(state);
        if (!snapshot) return fail('native_state_unavailable');
        const { entries, steps, offset } = snapshot;
        const { executionId } = state;
        if (request.mode === 'native_pending') {
          return { status: 'applied', result: { runState: state.runState, stateToken: state.stateToken,
            interactions: entries.map(entry => entry.public),
            ...(state.backgroundRevision ? { backgroundRevision: state.backgroundRevision } : {}),
            ...(currentModelId ? { currentModelId } : {}),
            ...(executionId && ['running', 'cancelling'].includes(state.runState) ? { executionId } : {}) } };
        }
        const entry = entries.find(candidate => candidate.id === request.interactionId);
        const interaction = entry && buildInteractionReply(entry, request.decision);
        if (!interaction) return fail('native_interaction_changed', 'state_changed');
        const written = await write('interact', { cascadeId: id, interaction }, isAllowed);
        if (written.status === 'accepted' && await confirmInteraction(state, entry, steps?.[entry.stepIndex - offset])) {
          written.result = { interactionId: entry.id, interactionState: 'resolved' };
        }
        return written;
      }

      if (!state.stateToken || request.stateToken !== state.stateToken) return fail('native_state_changed', 'state_changed');
      if (request.mode === 'native_cancel') {
        if (state.runState !== 'running' || state.backgroundRevision) return fail('native_state_changed', 'state_changed');
        const written = await write('cancel', { cascadeId: id, killBackgroundTasks: false }, async () => {
          if (!await isAllowed()) return false;
          const latest = await getState(id);
          return latest?.runState === 'running' && latest.stateToken === request.stateToken;
        });
        if (written.status === 'accepted') {
          const current = await getState(id);
          if (state.executionId && current?.root.trajectoryId === state.root.trajectoryId && current.executionId === state.executionId &&
              ['idle', 'running', 'cancelling'].includes(current.runState)) {
            written.result = { executionId: state.executionId, runState: current.runState };
          }
        }
        return written;
      }

      return sendUserTurn(request, state, isAllowed);
    },
  };
}
