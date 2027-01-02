import { createHash } from 'node:crypto';
import { collectPendingInteractions, collectWaitingApprovals, buildInteractionReply } from './native-interactions.mjs';
import { projectNativeModels, buildNativeIdleSend, buildNativeModelSend, configuredNativeModel } from './native-models.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const executionKey = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
const tokenShape = /^[\da-f]{64}$/;
const methods = Object.freeze({
  conversation: 'product.v1.ConversationService/GetConversation',
  models: 'exa.language_server_pb.LanguageServerService/GetAvailableModels',
  trajectory: 'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
  steps: 'exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps',
  send: 'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
  interact: 'exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction',
  cancel: 'exa.language_server_pb.LanguageServerService/CancelCascadeInvocation',
});
const modes = new Set(['native_models', 'native_pending', 'native_model_send', 'native_interact', 'native_cancel']);
const definitiveErrors = new Set([400, 401, 403, 404, 405, 409, 422, 501]);
const resolvedStepStatuses = new Set(['CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_RUNNING']);
const finishedSteps = new Set([
  0, 3, 6, 7, 'CORTEX_STEP_STATUS_UNSPECIFIED', 'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_CANCELED', 'CORTEX_STEP_STATUS_ERROR', 'CORTEX_STEP_STATUS_CLEARED',
]);
const childKey = /^(?:subagent|child|nested)?(?:conversation|cascade)Id$/i;
const maxBody = 256 * 1024 * 1024;

function activeChildren(steps, parentId) {
  const ids = new Set();
  let remaining;
  function inspect(value, depth) {
    if (!value || typeof value !== 'object' || depth > 4) return;
    for (const key in value) {
      if (ids.size >= 2 || --remaining < 0) break;
      const child = value[key];
      if (typeof child === 'string' && childKey.test(key) && uuid.test(child) && child.toLowerCase() !== parentId) {
        ids.add(child.toLowerCase());
      } else if (typeof child === 'object') inspect(child, depth + 1);
    }
  }
  for (let i = steps.length - 1; i >= 0 && ids.size < 2; i--) {
    remaining = 512; // Avoid walking unbounded tool payloads even at shallow depth.
    if (!finishedSteps.has(steps[i]?.status || 0)) inspect(steps[i], 0);
  }
  return [...ids];
}

export const isDesktopControlMode = mode => modes.has(mode);

export function validDesktopControlRequest(request) {
  if (!modes.has(request.mode) || request.revision !== request.opId) return false;
  const { mode, text, stateToken, interactionId, decision } = request;
  if (mode === 'native_model_send') {
    return Boolean(text.trim()) && typeof request.model === 'string' && tokenShape.test(stateToken ?? '');
  }
  if (text) return false;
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

// The host supplies both values to its own Sidecar process. Neither value is
// part of a request file, receipt, diagnostic entry, or API response.
export function createDesktopControls({ env = process.env, fetch = globalThis.fetch, readActiveRun = async () => undefined } = {}) {
  const address = /^(127\.0\.0\.1|\[::1\]|localhost):(\d{1,5})$/i.exec(env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? '');
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || +address[2] < 1 || +address[2] > 65535 || typeof token !== 'string' || !token ||
      token.length > 4096 || /[\r\n]/.test(token)) return;
  const origin = `http://${address[1].toLowerCase() === 'localhost' ? '127.0.0.1' : address[1]}:${address[2]}`;
  let catalogue;
  let catalogueAt = 0;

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
      call('conversation', { conversationId: id }), call('trajectory', { cascadeId: id, disableRehydration: true }, 15_000),
    ]);
    const conversation = identity.value?.conversation ?? identity.value;
    const root = current.value?.trajectory;
    const count = current.value?.numTotalSteps ?? 0;
    const isSideFallback = identity.http === 404 && root?.trajectoryType === 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION';
    if ((!isSideFallback && conversation?.id?.toLowerCase() !== id) || root?.cascadeId?.toLowerCase() !== id ||
        !uuid.test(root?.trajectoryId ?? '') || !Number.isSafeInteger(count) || count < 0 || count > 1_000_000) return;
    const statuses = { RUN_STATE_IDLE: 'idle', RUN_STATE_RUNNING: 'running', RUN_STATE_CANCELLING: 'cancelling' };
    const cascadeStatuses = { CASCADE_RUN_STATUS_IDLE: 'idle', CASCADE_RUN_STATUS_RUNNING: 'running', CASCADE_RUN_STATUS_CANCELLING: 'cancelling' };
    const runState = isSideFallback ? (cascadeStatuses[current.value?.status] ?? 'unknown') : (statuses[conversation.state?.runState] ?? 'unknown');
    let tail = Array.isArray(root.steps) && (count === 0 || root.steps.length === count) ? root.steps.at(-1) : undefined;
    if (!tail && count && (isSideFallback || runState === 'running' || runState === 'cancelling')) {
      const page = await call('steps', { cascadeId: id, stepOffset: count - 1 });
      if (page.value?.steps?.length === 1) [tail] = page.value.steps;
    }
    const rawExecutionId = tail?.metadata?.executionId;
    const executionId = typeof rawExecutionId === 'string' && executionKey.test(rawExecutionId) ? rawExecutionId : undefined;
    const updatedAt = isSideFallback
      ? (tail?.metadata?.completedAt ?? tail?.metadata?.createdAt ?? root?.metadata?.createdAt)
      : conversation.state?.updateTime;
    const timed = typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt));
    const active = runState === 'running' ? await readActiveRun(id) : undefined;
    const stepAt = Date.parse(tail?.metadata?.createdAt);
    const started = Date.parse(active?.at);
    const anchored = active && uuid.test(active.id) && count > 0 && Number.isFinite(started) &&
      typeof tail?.type === 'string' && stepAt >= started;
    // Without a native execution ID, bind the exact native snapshot to a real
    // local start boundary. A new turn or a changed tail invalidates the token.
    const stateToken = runState === 'idle' && timed
      ? digest([id, root.trajectoryId, runState, updatedAt, count])
      : runState === 'running' && (executionId || anchored && timed && Date.parse(updatedAt) >= started)
        ? digest([id, root.trajectoryId, runState, active?.id ?? null,
          executionId ?? [updatedAt, count, tail.type, tail.metadata.createdAt]]) : null;
    const executor = Array.isArray(root.executorMetadatas) ? root.executorMetadatas.findLast(row => row?.cascadeConfig) : undefined;
    const config = executor?.cascadeConfig;
    return { id, runState, stateToken, root, count, config, executionId, updatedAt, sideConversation: isSideFallback };
  }

  async function stepsFrom(state, offset, timeout = 8000) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > state.count) return;
    const needed = state.count - offset;
    if (needed === 0) return [];
    const collected = [];
    let currentOffset = offset;
    for (let page = 0; page < 64 && collected.length < needed; page++) {
      const { value } = await call('steps', { cascadeId: state.id, stepOffset: currentOffset }, timeout);
      if (!Array.isArray(value?.steps) || value.steps.length === 0) return;
      if (page === 0 && value.steps.length >= needed) return value.steps;
      for (const step of value.steps) collected.push(step);
      currentOffset += value.steps.length;
    }
    if (collected.length < needed) return;
    return collected;
  }

  async function childApprovals(id) {
    const { value } = await call('trajectory', { cascadeId: id, disableRehydration: true }, 3000);
    const root = value?.trajectory;
    const count = value?.numTotalSteps;
    if (root?.cascadeId?.toLowerCase() !== id || !uuid.test(root?.trajectoryId ?? '') ||
        !Number.isSafeInteger(count) || count < 1 || count > 1_000_000) return [];
    const offset = Math.max(0, count - 40);
    const steps = await stepsFrom({ id, count }, offset, 3000);
    if (!steps) return [];
    return collectWaitingApprovals(steps.slice(-40), root.trajectoryId, offset + Math.max(0, steps.length - 40));
  }

  async function pending(state, includeWaiting = false) {
    if (!state.count) return { entries: [], waitingApprovals: [] };
    // Scan full trajectory when already embedded in memory or <= 4,000 steps;
    // for ultra-long paged trajectories (> 4,000 steps), scan the latest 4,000-step tail
    // so long-running conversations never hit a hard cliff at 10,000 steps.
    const fullInMemory = Array.isArray(state.root.steps) && state.root.steps.length === state.count;
    const offset = fullInMemory ? 0 : Math.max(0, state.count - 4_000);
    const steps = fullInMemory ? state.root.steps : await stepsFrom(state, offset, 10_000);
    if (!steps) return;
    const entries = collectPendingInteractions(steps, state.root.trajectoryId, offset);
    if (!includeWaiting) return { entries, steps, offset };
    // Never pass a child's request, step coordinates or reply capabilities to the parent.
    const waitingApprovals = collectWaitingApprovals(steps, state.root.trajectoryId, offset, entries);
    const seen = new Set(waitingApprovals.map(item => item.id));
    const children = await Promise.all(activeChildren(steps, state.id).map(id => childApprovals(id).catch(() => [])));
    for (const child of children) {
      for (const item of child) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        waitingApprovals.push({ ...item, fromSubagent: true });
      }
    }
    return { entries, steps, offset, waitingApprovals };
  }

  async function confirmInteraction(state, entry, before) {
    const after = await getState(state.id);
    if (after?.root.trajectoryId !== entry.trajectoryId || typeof before?.type !== 'string' || !before.metadata ||
        typeof before.metadata.createdAt !== 'string' || !Number.isFinite(Date.parse(before.metadata.createdAt))) return;
    const [step] = await stepsFrom(after, entry.stepIndex) ?? [];
    const allowRunning = entry.kind !== 'permission' && entry.kind !== 'file_permission' && entry.kind !== 'ask_question';
    return step?.type === before.type && step?.metadata?.executionId === before.metadata.executionId &&
      step?.metadata?.createdAt === before.metadata.createdAt && resolvedStepStatuses.has(step.status) &&
      (step.status !== 'CORTEX_STEP_STATUS_RUNNING' || allowRunning);
  }

  async function write(method, requestBody, isAllowed) {
    if (!await isAllowed()) return fail('native_state_changed', 'state_changed');
    const dispatchedAt = new Date().toISOString();
    const reply = await call(method, requestBody, 10_000);
    if (reply.value && reply.http >= 200 && reply.http < 300) return { status: 'accepted', dispatchedAt };
    if (definitiveErrors.has(reply.http)) return { ...fail('native_rejected'), dispatchedAt };
    return { ...fail('native_unconfirmed', 'unknown'), dispatchedAt };
  }

  return {
    async sendIdleMessage(request, isAllowed) {
      const changed = () => fail('native_state_changed', 'state_changed');
      if (!uuid.test(request.conversationId) || !await isAllowed()) return changed();
      const state = await getState(request.conversationId.toLowerCase());
      if (!state?.config) return { fallback: true };
      if (state.runState !== 'idle' || (await pending(state))?.entries.length !== 0) return changed();
      const body = buildNativeIdleSend(request, state.config);
      return body ? write('send', body, isAllowed) : fail('native_rejected');
    },
    async handle(request, isAllowed) {
      if (!validDesktopControlRequest(request) || !await isAllowed() || !uuid.test(request.conversationId)) {
        return fail('native_state_changed', 'state_changed');
      }
      const id = request.conversationId.toLowerCase();
      if (request.mode === 'native_models') {
        const modelReply = await call('models', {});
        catalogue = projectNativeModels(modelReply.value);
        catalogueAt = Date.now();
        const { models, defaultModelId } = catalogue;
        return models.length ? { status: 'applied', result: { models, ...(defaultModelId ? { defaultModelId } : {}) } }
          : fail('native_models_unavailable');
      }

      const state = await getState(id);
      if (!state) return fail('native_state_unavailable');
      if (request.mode === 'native_pending' || request.mode === 'native_interact') {
        const snapshot = await pending(state, request.mode === 'native_pending');
        if (!snapshot) return fail('native_state_changed', 'state_changed');
        const { entries, steps, offset } = snapshot;
        const { executionId } = state;
        if (request.mode === 'native_pending') {
          const currentModelId = configuredNativeModel(state.config, Date.now() - catalogueAt < 120_000 ? catalogue?.nativeById : undefined);
          return { status: 'applied', result: { runState: state.runState, stateToken: state.stateToken,
            interactions: entries.map(entry => entry.public),
            waitingApprovals: snapshot.waitingApprovals.map(({ id, kind, summary, fromSubagent }) => ({
              id, kind, ...(summary ? { summary } : {}), ...(fromSubagent ? { fromSubagent: true } : {}),
            })),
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
        if (state.runState !== 'running') return fail('native_state_changed', 'state_changed');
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

      const outstanding = state.runState === 'idle' ? await pending(state) : undefined;
      if (!outstanding || outstanding.entries.length) return fail('native_state_changed', 'state_changed');
      let nativeById = Date.now() - catalogueAt < 120_000 && catalogue?.nativeById?.has(request.model)
        ? catalogue.nativeById : undefined;
      if (!nativeById) {
        const modelReply = await call('models', {});
        catalogue = projectNativeModels(modelReply.value);
        catalogueAt = Date.now();
        nativeById = catalogue.nativeById;
      }
      const body = buildNativeModelSend(request, nativeById, state.config);
      if (!body) return fail('native_model_or_config_unavailable');
      if (state.sideConversation) {
        const latest = await getState(id);
        if (latest?.runState !== 'idle' || latest.stateToken !== request.stateToken) {
          return fail('native_state_changed', 'state_changed');
        }
      } else {
        // Fast metadata recheck avoids downloading a multi-thousand-step trajectory a second time.
        const identity = await call('conversation', { conversationId: id });
        const latestConv = identity.value?.conversation ?? identity.value;
        if (latestConv?.id?.toLowerCase() !== id || latestConv?.state?.runState !== 'RUN_STATE_IDLE' ||
            latestConv?.state?.updateTime !== state.updatedAt) {
          return fail('native_state_changed', 'state_changed');
        }
      }
      return write('send', body, isAllowed);
    },
  };
}
