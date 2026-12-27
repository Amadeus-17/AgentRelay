import { randomUUID } from 'node:crypto';
import { realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { AntigravityControlError, controlChanged, invalidControl, readControlIntent,
  type AntigravityControlSnapshot, type ControlRequest, type Intent } from './control.js';
import type { CatalogueEntry } from './catalog.js';
import { readAntigravityHistory } from './history.js';
import { createRequest, markReceiptApplied, modelId, type NativeControlReadRequest, type NativeControlWriteRequest,
  type OperationStatus } from './operations.js';
import { installationEnabled, provider, readLocal, record, utc, uuid,
  type Conversation, type ProviderConfig } from './state.js';
import { readAntigravityInvocation } from './usage.js';

type Models = AntigravityControlSnapshot['models'];
const nativeHash = /^[\da-f]{64}$/;
const executionKey = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
const unavailable = () => new AntigravityControlError(503, 'native_state_unavailable', '暂时无法确认 Antigravity 原会话的状态。');
const operationConflict = () => new AntigravityControlError(409, 'operation_conflict', '这项操作已用于不同的内容或会话。');
const notFound = () => new AntigravityControlError(404, 'not_found', '找不到这项 Antigravity 操作。');

function enrollment(config: ProviderConfig) {
  return [config.directory, config.installationId, config.enabledAt].join('\0');
}


function modelChoices(input: unknown): Models | null {
  const { models } = record(input);
  if (!Array.isArray(models)) return null;
  const projected = new Map<string, Models[number]>();
  for (const entry of models.slice(0, 128)) {
    const { id, label } = record(entry);
    if (typeof id !== 'string' || !modelId.test(id) || typeof label !== 'string' || !label.trim() ||
      label.length > 160 || /[\x00-\x1f\x7f]/.test(label) || projected.has(id)) continue;
    projected.set(id, { id, label });
  }
  return projected.size ? [...projected.values()] : null;
}

async function cleanStateRead(directory: string, opId: string) {
  for (const [folder, file] of [
    ['requests', opId + '.json'],
    ['claims', opId],
    ['receipts', opId + '.json'],
    ['receipts', opId + '.dispatch'],
  ]) {
    const parent = path.join(directory, folder!);
    try {
      if (path.relative(parent, await realpath(parent)) === '') await unlink(path.join(parent, file!));
    } catch (error) {
      // Never delete claims/receipts while the request file still survives on disk (e.g. Windows EBUSY).
      if (folder === 'requests' && (error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
  }
}

async function readSidecar(
  config: ProviderConfig,
  conversationId: string,
  now: number,
  mode: NativeControlReadRequest['mode'],
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<unknown> {
  if (options?.signal?.aborted) return null;
  const opId = randomUUID();
  const timeoutMs = Math.max(1, Math.min(options?.timeoutMs ?? 6_500, 20_000));
  const request: NativeControlReadRequest = { opId, conversationId, mode, revision: opId,
    text: '', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 20_000).toISOString() };
  if (!await installationEnabled(config) || options?.signal?.aborted || !await createRequest(config.directory, request)) return null;
  const receiptPath = path.join(config.directory, 'receipts', opId + '.json');
  const deadline = performance.now() + timeoutMs;
  try {
    while (!options?.signal?.aborted && performance.now() < deadline) {
      try {
        const raw = await readLocal(receiptPath, config.directory, 128 * 1024);
        const receipt = record(JSON.parse(raw));
        if (receipt.opId !== opId) return null;
        return receipt.status === 'applied' ? receipt.result : null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0 || options?.signal?.aborted) break;
      try {
        await delay(
          Math.min(150, Math.ceil(remaining)),
          undefined,
          options?.signal ? { signal: options.signal } : undefined,
        );
      } catch {
        break;
      }
    }
    return null;
  } finally {
    await cleanStateRead(config.directory, opId);
  }
}

/** One account catalogue per currently permitted desktop enrollment. */
function createNativeModelReader(clock: () => number) {
  let cached: { key: string; models: Models | null; expires: number } | undefined;
  let pending: { key: string; models: Promise<Models | null> } | undefined;
  return async (config: ProviderConfig, conversationId: string) => {
    if (config.scope !== 'global' || !config.installationId) return null;
    const key = enrollment(config);
    const now = clock();
    if (cached?.key === key && cached.expires > now) return cached.models;
    if (pending?.key === key) return pending.models;
    const models = readSidecar(config, conversationId, now, 'native_models').then(modelChoices).catch(() => null);
    pending = { key, models };
    const result = await models;
    if (pending?.models === models) {
      pending = undefined;
      cached = { key, models: result, expires: clock() + (result ? 120_000 : 10_000) };
    }
    return result;
  };
}

interface Target {
  config: ProviderConfig;
  conversation: Conversation;
  catalogue?: CatalogueEntry | undefined;
}

type NativeState = {
  runState: 'idle' | 'running' | 'cancelling' | 'unknown';
  stateToken?: string;
  executionId?: string;
  backgroundRevision?: string;
  currentModelId?: string;
  waitingDelivery?: AntigravityControlSnapshot['waitingDelivery'];
  waiting: boolean;
  interactionIds: string[];
  requests: ControlRequest[];
};

function displayText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && Boolean(value.trim()) && !value.includes('\0');
}

function questionRows(input: unknown) {
  if (!Array.isArray(input) || input.length === 0 || input.length > 16) return;
  const rows = [];
  for (const [index, value] of input.entries()) {
    const { question, isMultiSelect, options } = record(value);
    if (!displayText(question, 4096) || !Array.isArray(options) || options.length === 0 || options.length > 32) return;
    const choices = new Map<string, { id: string; label: string }>();
    for (const option of options) {
      const { id, text } = record(option);
      if (!displayText(id, 128) || !displayText(text, 2048) || choices.has(id)) return;
      choices.set(id, { id, label: text });
    }
    rows.push({ id: 'question-' + index, header: '', question, isMultiSelect: isMultiSelect === true, options: [...choices.values()] });
  }
  return rows;
}

function projectState(target: Target, value: unknown): NativeState | null {
  const input = record(value);
  const { stateToken, runState, executionId, currentModelId, interactions, backgroundRevision } = input;
  if (runState !== 'idle' && runState !== 'running' && runState !== 'cancelling' && runState !== 'unknown' ||
    !Array.isArray(interactions) || interactions.length > 32) return null;
  const params = { threadId: target.conversation.id, turnId: target.conversation.revision ?? target.conversation.id };
  const requests: ControlRequest[] = [];
  const seen = new Set<string>();
  for (const interaction of interactions) {
    const item = record(interaction);
    const { id, kind } = item;
    if (typeof id !== 'string' || !nativeHash.test(id) || seen.has(id)) continue;
    seen.add(id);
    if (kind === 'ask_question') {
      const questions = questionRows(item.questions);
      if (questions) requests.push({ requestId: id, method: 'item/tool/requestUserInput', params: { ...params, canCancel: true, questions } });
    } else if (kind === 'run_command' && displayText(item.commandLine, 32767)) {
      requests.push({ requestId: id, method: 'item/commandExecution/requestApproval', params: {
        ...params, command: item.commandLine, availableDecisions: ['decline', 'accept'],
        ...(displayText(item.cwd, 4096) ? { cwd: item.cwd } : {}),
      } });
    } else if ((kind === 'permission' || kind === 'file_permission') &&
      displayText(item.action, 256) && displayText(item.target, 8192)) {
      requests.push({ requestId: id, method: 'item/permissions/requestApproval', params: {
        ...params, permissions: { action: item.action, target: item.target },
        ...(kind === 'file_permission' ? { permissionKind: 'file' } : {}),
        availableDecisions: item.canAllow === true ? ['decline', 'accept'] : ['decline'],
        ...(displayText(item.description, 2048) ? { reason: item.description } : {}),
      } });
    }
  }
  const waitingDelivery = Array.isArray(input.waitingDelivery) ? input.waitingDelivery.slice(0, 8).flatMap(row => {
    const { opId, preview, hasImages } = record(row);
    return typeof opId === 'string' && uuid.test(opId) && typeof preview === 'string' && preview.length <= 160
      ? [{ opId, preview, hasImages: hasImages === true }] : [];
  }) : [];
  return { runState, ...(waitingDelivery.length ? { waitingDelivery } : {}), waiting: interactions.length > 0, requests, interactionIds: [...seen],
    ...(typeof stateToken === 'string' && nativeHash.test(stateToken) ? { stateToken } : {}),
    ...(typeof backgroundRevision === 'string' && uuid.test(backgroundRevision) ? { backgroundRevision } : {}),
    ...(typeof executionId === 'string' && executionKey.test(executionId) ? { executionId } : {}),
    ...(typeof currentModelId === 'string' && modelId.test(currentModelId) ? { currentModelId } : {}),
  };
}

function decisionFor(request: ControlRequest, input: unknown): object {
  const fields = record(input);
  if (Object.keys(fields).length !== 1) return invalidControl();
  if (request.method !== 'item/tool/requestUserInput') {
    const allowed = request.params.availableDecisions;
    if (!Array.isArray(allowed) || !allowed.includes(fields.decision)) return invalidControl();
    return { allow: fields.decision === 'accept' };
  }
  if (fields.cancelled === true) return { cancelled: true };
  const questions = request.params.questions as NonNullable<ReturnType<typeof questionRows>>;
  const answers = record(fields.answers);
  if (questions.length !== Object.keys(answers).length) return invalidControl();
  return { responses: questions.map(question => {
    const values = record(answers[question.id]).answers;
    if (!Array.isArray(values) || !values.length || values.length > (question.isMultiSelect ? question.options.length : 1) ||
      new Set(values).size !== values.length || !values.every(value => question.options.some(option => option.id === value))) {
      return invalidControl();
    }
    return { selectedOptionIds: values };
  }) };
}

type SavedIntent = { intent: Intent; conversationId: string; createdAt: string; expiresAt: string; executionId?: string;
  beforeStep?: number };
type Receipt = {
  provider: typeof provider;
  conversationId: string;
  opId: string;
  action: Intent['action'];
  status: OperationStatus;
};
const statusValues = new Set<unknown>(['accepted', 'applied', 'state_changed', 'unknown', 'failed']);
const modesForAction = { send_model: 'native_model_send', respond: 'native_interact', stop: 'native_cancel' } as const;

function transcriptStep(messageId?: string): number | undefined {
  const index = /^step:(\d+)(?::settings)?$/.exec(messageId ?? '')?.[1];
  const step = Number(index);
  return Number.isSafeInteger(step) ? step : undefined;
}

async function savedIntent(config: ProviderConfig, opId: string): Promise<SavedIntent | undefined> {
  try {
    const input = record(JSON.parse(await readLocal(path.join(config.directory, 'requests', opId + '.json'),
      config.directory, 2 * 1024 * 1024)));
    if (input.opId !== opId || input.revision !== opId || typeof input.conversationId !== 'string' ||
      !uuid.test(input.conversationId) || !input.intent) return;
    const rawIntent = record(input.intent);
    if (input.mode === 'native_model_send' && Object.hasOwn(rawIntent, 'images')
      && !isDeepStrictEqual(rawIntent.images, input.images)) return;
    const intent = readControlIntent(
      input.mode === 'native_model_send' && input.images !== undefined && !Object.hasOwn(rawIntent, 'images')
        ? { ...rawIntent, images: input.images }
        : input.intent,
    );
    const createdAt = utc(input.createdAt);
    const expiresAt = utc(input.expiresAt);
    if (intent.opId !== opId || modesForAction[intent.action] !== input.mode || !createdAt || !expiresAt ||
      (config.enabledAt && createdAt < config.enabledAt) || expiresAt < createdAt) return;
    return { intent, conversationId: input.conversationId, createdAt, expiresAt,
      ...(typeof input.beforeStep === 'number' && Number.isSafeInteger(input.beforeStep) && input.beforeStep >= 0
        ? { beforeStep: input.beforeStep } : {}),
      ...(typeof input.executionId === 'string' && executionKey.test(input.executionId) ? { executionId: input.executionId } : {}) };
  } catch { /* No matching operation in this enrollment. */ }
}

async function rawReceipt(config: ProviderConfig, opId: string) {
  try {
    const value = record(JSON.parse(await readLocal(path.join(config.directory, 'receipts', opId + '.json'),
      config.directory, 128 * 1024)));
    if (value.opId === opId && statusValues.has(value.status)) {
      return { status: value.status as OperationStatus, dispatchedAt: utc(value.dispatchedAt), result: record(value.result) };
    }
  } catch { /* Still waiting for the native receipt. */ }
}

type VersionedState = { state: NativeState; version: string; expires: number };

export interface AntigravityPeekState {
  runState: 'idle' | 'running' | 'cancelling' | 'waiting' | 'unknown';
  waiting: boolean;
  requests: ControlRequest[];
  fromCache: boolean;
}

export interface NativeControlHooks {
  modelReader?: (config: ProviderConfig, conversationId: string) => Promise<Models | null>;
}

export function createNativeControls(clock: () => number, hooks?: NativeControlHooks) {
  const modelReader = hooks?.modelReader ?? createNativeModelReader(clock);
  const reads = new Map<string, Promise<NativeState | null>>();
  const versions = new Map<string, VersionedState>();
  const peekCache = new Map<string, { state: NativeState; expires: number }>();
  const peekReads = new Map<string, { promise: Promise<NativeState | null>; controller: AbortController; waiters: number }>();
  const contextWindows = new Map<string, { sampledAt: number; value?: { used: number; max: number; percent: number; estimated: true } }>();
  const contextReads = new Map<string, Promise<void>>();
  const applied = new Map<string, number>();
  const busy = new Set<string>();
  const activeWrites = new Map<string, { opId: string; expiresAt: number }>();
  const keyFor = (target: Target) => enrollment(target.config) + '\0' + target.conversation.id;
  const sweep = <T>(map: Map<string, T>, limit: number) => {
    if (map.size > limit) map.delete(map.keys().next().value!);
  };

  function projectPeekState(target: Target, state: NativeState, fromCache: boolean): AntigravityPeekState {
    const backgroundOnly = isBackgroundOnly(target.conversation);
    const backgroundStale = target.conversation.status !== 'running'
      && target.conversation.status !== 'waiting'
      && target.conversation.backgroundState === 'stale';
    const foregroundEvidence = hasForegroundControlEvidence(target.conversation);
    const allowRequests = foregroundEvidence;
    const exposedRequests = allowRequests ? state.requests : [];
    const runState = backgroundStale
      ? (state.runState === 'unknown' ? 'unknown' : 'idle')
      : state.waiting && allowRequests ? 'waiting'
        : state.runState === 'cancelling' ? 'running'
          : !backgroundOnly && !foregroundEvidence && state.runState === 'running' ? 'idle' : state.runState;
    return {
      runState,
      waiting: Boolean(state.waiting && allowRequests),
      requests: exposedRequests,
      fromCache,
    };
  }

  async function readState(target: Target) {
    const key = keyFor(target);
    const pending = reads.get(key);
    if (pending) return pending;
    const read = readSidecar(target.config, target.conversation.id, clock(), 'native_pending')
      .then(result => projectState(target, result)).catch(() => null).finally(() => reads.delete(key));
    reads.set(key, read);
    return read;
  }

  function readContext(target: Target, key: string) {
    const pending = contextReads.get(key);
    if (pending) return pending;
    const reading = readSidecar(target.config, target.conversation.id, clock(), 'native_context').then(result => {
      const { used, max } = record(record(result).contextUsage);
      const value = typeof used === 'number' && Number.isSafeInteger(used) && used >= 0 &&
        typeof max === 'number' && Number.isSafeInteger(max) && max > 0
        ? { used, max, percent: used / max * 100, estimated: true as const } : undefined;
      if (value || !contextWindows.has(key)) contextWindows.set(key, { sampledAt: clock(), ...(value ? { value } : {}) });
      sweep(contextWindows, 128);
    }).catch(() => {}).finally(() => contextReads.delete(key));
    contextReads.set(key, reading);
    return reading;
  }

  function isBackgroundOnly(conversation: Target['conversation']): boolean {
    return conversation.status !== 'running'
      && conversation.status !== 'waiting'
      && (conversation.backgroundRunning === true || conversation.backgroundState === 'stale');
  }

  function hasForegroundControlEvidence(conversation: Target['conversation']): boolean {
    if (isBackgroundOnly(conversation)) return false;
    return conversation.status === 'running'
      || conversation.status === 'waiting'
      || conversation.status === 'unobserved';
  }

  function canSendModel(state: NativeState, conversation: Target['conversation']): boolean {
    return Boolean(!state.waiting && state.stateToken &&
      (state.runState === 'idle' || state.runState === 'running' && isBackgroundOnly(conversation) &&
        state.backgroundRevision && state.backgroundRevision === conversation.revision));
  }

  async function modelApplied(target: Target, saved: SavedIntent, dispatchedAt: string) {
    const { intent } = saved;
    if (intent.action !== 'send_model') return false;
    const dispatch = Date.parse(dispatchedAt);
    const created = Date.parse(saved.createdAt);
    const earliest = Number.isFinite(created) ? Math.min(created, dispatch) : dispatch;
    // The native transcript records both input and model timestamps in whole seconds.
    const start = new Date(Math.floor(earliest / 1000) * 1000 - 2_000).toISOString();
    const end = new Date(dispatch + 120_000).toISOString();
    const { transcriptRoot } = target.config;
    const { conversationId } = saved;
    const [history, invocation] = await Promise.all([
      readAntigravityHistory(transcriptRoot, conversationId, { limit: 100 }),
      readAntigravityInvocation(transcriptRoot, conversationId),
    ]).catch(() => [] as const);
    if (!history) return false;
    const matchesIntent = (item: typeof history.items[number]) =>
      intent.text === '' && intent.images?.length
        ? item.text === '' && Boolean(item.images?.length)
        : item.text === intent.text && (!intent.images?.length || Boolean(item.images?.length));
    // Count uncollapsed native user rows so repeating a prompt cannot confirm a specific operation.
    const inputs = history.items.filter(item => item.kind === 'user' && item.createdAt &&
      item.createdAt >= start && item.createdAt <= end &&
      (transcriptStep(item.id) ?? -1) > (saved.beforeStep ?? -1) &&
      matchesIntent(item));
    if (inputs.length !== 1) return false;
    const step = transcriptStep(inputs[0]!.id);
    if (step === undefined) return false;
    if (invocation && invocation.stepIndex > step && invocation.usage.model && invocation.usage.model !== intent.model) {
      return false;
    }
    return true;
  }

  async function receipt(target: Target, saved: SavedIntent): Promise<Receipt> {
    const { intent, conversationId, expiresAt } = saved;
    const { opId, action } = intent;
    const key = keyFor(target) + '\0' + opId;
    const base = { provider, conversationId, opId, action };
    if (applied.has(key)) return { ...base, status: 'applied' };
    const native = await rawReceipt(target.config, opId);
    if (!native) {
      if (Date.parse(expiresAt) > clock()) return { ...base, status: 'pending' };
      // The Sidecar claims an operation before writing and checks its expiry
      // again immediately before dispatch. An expired unclaimed file never ran.
      try { await readLocal(path.join(target.config.directory, 'claims', opId), target.config.directory, 1024); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...base, status: 'failed' };
      }
      return { ...base, status: 'unknown' };
    }
    if (native.status !== 'accepted') return { ...base, status: native.status };
    const start = native.dispatchedAt ?? saved.createdAt;
    const completion = target.conversation.completion;
    const sameExecution = !!saved.executionId && native.result.executionId === saved.executionId;
    let isApplied = action === 'send_model' ? await modelApplied(target, saved, start)
      : action === 'stop' ? native.result.runState === 'idle' && sameExecution ||
        completion?.revision === intent.revision && completion.outcome === 'cancelled' && completion.endedAt >= start
      : intent.action === 'respond' && native.result.interactionState === 'resolved' && native.result.interactionId === intent.requestId;
    if (!isApplied && action === 'stop' && sameExecution && native.result.runState === 'cancelling') {
      // Some cancellations end before a tool starts and never emit a Stop
      // hook. With the exact execution already seen cancelling, native idle
      // confirms completion without requiring a synthetic hook or another stop.
      isApplied = (await readState(target))?.runState === 'idle';
    }
    if (!isApplied && intent.action === 'respond') {
      const snapshot = await readState(target);
      // The Sidecar first bound the write to a specific pending step and acknowledged it.
      // Its next successful snapshot must also show that precise request left the waiting list.
      isApplied = !!snapshot && snapshot.runState !== 'unknown' && typeof intent.requestId === 'string' &&
        !snapshot.interactionIds.includes(intent.requestId);
    }
    if (isApplied) {
      applied.set(key, clock());
      sweep(applied, 512);
      await markReceiptApplied(target.config.directory, opId);
      return { ...base, status: 'applied' };
    }
    return { ...base, status: clock() > Date.parse(start) + 120_000 ? 'unknown' : 'accepted' };
  }

  return {
    /**
     * Strictly read-only, non-mutating state peek for Butler blocker inspection.
     * NEVER calls modelReader() and NEVER mutates `versions` / `stateVersion`.
     */
    async peekState(target: Target, timeoutMs = 2000, signal?: AbortSignal): Promise<AntigravityPeekState | null> {
      if (signal?.aborted) return null;
      if (!await installationEnabled(target.config) || signal?.aborted) return null;
      const key = keyFor(target);
      const now = clock();
      const versioned = versions.get(key);
      if (versioned && versioned.expires > now) {
        return projectPeekState(target, versioned.state, true);
      }
      const cached = peekCache.get(key);
      if (cached && cached.expires > now) {
        return projectPeekState(target, cached.state, true);
      }

      const effectiveTimeout = Math.max(1, Math.min(timeoutMs, 20_000));
      const raceWithBudget = (work: Promise<NativeState | null>) => new Promise<{ timedOut: boolean; state: NativeState | null }>(resolve => {
        let settled = false;
        const finish = (outcome: { timedOut: boolean; state: NativeState | null }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(outcome);
        };
        const onAbort = () => finish({ timedOut: true, state: null });
        const timer = setTimeout(() => finish({ timedOut: true, state: null }), effectiveTimeout);
        timer.unref?.();
        if (signal) {
          if (signal.aborted) { onAbort(); return; }
          signal.addEventListener('abort', onAbort, { once: true });
        }
        void work.then(
          state => finish({ timedOut: false, state }),
          () => finish({ timedOut: false, state: null }),
        );
      });

      const inFlightRead = reads.get(key);
      if (inFlightRead) {
        const outcome = await raceWithBudget(inFlightRead);
        if (outcome.timedOut || !outcome.state || signal?.aborted) return null;
        if (!await installationEnabled(target.config)) return null;
        peekCache.set(key, { state: outcome.state, expires: clock() + 5_000 });
        sweep(peekCache, 64);
        return projectPeekState(target, outcome.state, false);
      }

      let entry = peekReads.get(key);
      if (!entry) {
        const controller = new AbortController();
        const created = {
          controller,
          waiters: 0,
          promise: readSidecar(target.config, target.conversation.id, clock(), 'native_pending', {
            timeoutMs: effectiveTimeout,
            signal: controller.signal,
          }).then(result => {
            const state = projectState(target, result);
            if (state && !controller.signal.aborted) {
              peekCache.set(key, { state, expires: clock() + 5_000 });
              sweep(peekCache, 64);
            }
            return state;
          }).catch(() => null).finally(() => {
            if (peekReads.get(key) === created) peekReads.delete(key);
          }),
        };
        peekReads.set(key, created);
        entry = created;
      }

      entry.waiters += 1;
      try {
        const outcome = await raceWithBudget(entry.promise);
        if (outcome.timedOut || signal?.aborted) {
          entry.waiters = Math.max(0, entry.waiters - 1);
          if (entry.waiters === 0) {
            entry.controller.abort();
            // Await immediate sidecar request/claim cleanup before returning.
            await Promise.race([entry.promise, delay(250).catch(() => {})]);
          }
          return null;
        }
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (!outcome.state || !await installationEnabled(target.config)) return null;
        return projectPeekState(target, outcome.state, false);
      } catch {
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (entry.waiters === 0) entry.controller.abort();
        return null;
      }
    },
    async contextUsage(target: Target, refresh: boolean) {
      const key = keyFor(target);
      const last = contextWindows.get(key);
      if (last && clock() - last.sampledAt < 60_000) {
        if (refresh && clock() - last.sampledAt >= 10_000) void readContext(target, key);
        return last.value;
      }
      if (refresh) {
        const timer = new AbortController();
        try {
          await Promise.race([
            readContext(target, key),
            delay(1500, undefined, { signal: timer.signal }).catch(() => {}),
          ]);
        } finally {
          timer.abort();
        }
      }
      const current = contextWindows.get(key);
      return current && clock() - current.sampledAt < 60_000 ? current.value : undefined;
    },
    async read(target: Target): Promise<AntigravityControlSnapshot> {
      const revision = target.conversation.revision ?? target.conversation.id;
      const [models, state] = await Promise.all([modelReader(target.config, target.conversation.id), readState(target)]);
      if (!await installationEnabled(target.config)) throw unavailable();
      const backgroundOnly = isBackgroundOnly(target.conversation);
      const backgroundStale = target.conversation.status !== 'running'
        && target.conversation.status !== 'waiting'
        && target.conversation.backgroundState === 'stale';
      const foregroundEvidence = hasForegroundControlEvidence(target.conversation);
      if (!state) return { revision, runState: 'unknown', models: models ?? [], requests: [], canStop: false,
        ...(backgroundOnly ? { stopUnavailable: 'background_only' } as const
          : target.conversation.status === 'running' ? { stopUnavailable: 'native_turn_unconfirmed' } as const : {}) };
      const key = keyFor(target);
      const current = versions.get(key);
      const version = current && isDeepStrictEqual(current.state, state) ? current.version : randomUUID();
      versions.set(key, { version, state, expires: clock() + 20_000 });
      sweep(versions, 128);
      const allowRequests = foregroundEvidence;
      const exposedRequests = allowRequests ? state.requests : [];
      const runState = backgroundStale
        ? (state.runState === 'unknown' ? 'unknown' : 'idle')
        : state.waiting && allowRequests ? 'waiting'
          : state.runState === 'cancelling' ? 'running'
            : !backgroundOnly && !foregroundEvidence && state.runState === 'running' ? 'idle' : state.runState;
      const currentModel = models?.find(model => model.id === state.currentModelId);
      const stopUnavailable = backgroundOnly ? 'background_only'
        : state.runState === 'cancelling' ? 'cancelling'
          : state.runState === 'running' && (!foregroundEvidence || !state.stateToken) ? 'native_turn_unconfirmed' : undefined;
      const canStop = foregroundEvidence && state.runState === 'running' && !!state.stateToken;
      return { revision, stateVersion: version, runState, models: models ?? [], requests: exposedRequests,
        canStop, canSendModel: canSendModel(state, target.conversation),
        ...(state.waitingDelivery ? { waitingDelivery: state.waitingDelivery } : {}),
        ...(stopUnavailable ? { stopUnavailable } : {}),
        ...(currentModel ? { currentModel } : {}) };
    },
    async submit(target: Target, input: unknown): Promise<Receipt> {
      const { config, conversation } = target;
      const intent = readControlIntent(input);
      const replyExisting = (existing: SavedIntent) => {
        if (existing.conversationId !== conversation.id || !isDeepStrictEqual(existing.intent, intent)) throw operationConflict();
        return receipt(target, existing);
      };
      const existing = await savedIntent(config, intent.opId);
      if (existing) return replyExisting(existing);
      const key = keyFor(target);
      const cached = versions.get(key);
      const revision = conversation.revision ?? conversation.id;
      if (intent.revision !== revision || !cached || !intent.stateVersion || cached.version !== intent.stateVersion ||
        cached.expires <= clock()) return controlChanged();
      const { state } = cached;
      if (busy.has(key)) return controlChanged();
      busy.add(key);
      try {
        const now = clock();
        const active = activeWrites.get(key);
        if (active && active.expiresAt > now && !await rawReceipt(config, active.opId)) return controlChanged();
        const storedIntent: Intent = intent.action === 'send_model' && intent.images
          ? (({ images: _images, ...rest }) => rest)(intent)
          : intent;
        const request = { opId: intent.opId, revision: intent.opId, conversationId: conversation.id, intent: storedIntent,
          createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 45_000).toISOString() };
        let native: NativeControlWriteRequest;
        if (intent.action === 'send_model') {
          if (!state.stateToken || !canSendModel(state, conversation)) return controlChanged();
          const models = await modelReader(config, conversation.id);
          if (!models?.some(model => model.id === intent.model)) return invalidControl();
          const history = await readAntigravityHistory(config.transcriptRoot, conversation.id, { limit: 1 }).catch(() => undefined);
          const beforeStep = transcriptStep(history?.items.at(-1)?.id);
          native = { ...request, mode: 'native_model_send', model: intent.model, text: intent.text, stateToken: state.stateToken,
            ...(intent.images ? { images: intent.images } : {}),
            ...(beforeStep === undefined ? {} : { beforeStep }) };
        } else if (intent.action === 'stop') {
          if (isBackgroundOnly(conversation)) {
            throw new AntigravityControlError(501, 'unsupported', '后台任务请在 Antigravity 桌面上停止。');
          }
          if (!hasForegroundControlEvidence(conversation) || state.runState !== 'running' || !state.stateToken) return controlChanged();
          native = { ...request, mode: 'native_cancel', text: '', stateToken: state.stateToken,
            ...(state.executionId ? { executionId: state.executionId } : {}) };
        } else {
          if (!hasForegroundControlEvidence(conversation)) return controlChanged();
          const pending = state.requests.find(request => request.requestId === intent.requestId);
          if (!pending || typeof pending.requestId !== 'string') return controlChanged();
          native = { ...request, mode: 'native_interact', text: '', interactionId: pending.requestId,
            decision: decisionFor(pending, intent.result) };
        }
        if (versions.get(key)?.version !== cached.version) return controlChanged();
        if (!await installationEnabled(config)) throw unavailable();
        if (await createRequest(config.directory, native)) {
          activeWrites.set(key, { opId: intent.opId, expiresAt: now + 45_000 });
          sweep(activeWrites, 128);
          versions.delete(key);
          return { provider, conversationId: conversation.id, opId: intent.opId, action: intent.action, status: 'pending' };
        }
        const matched = await savedIntent(config, intent.opId);
        if (!matched) throw operationConflict();
        return await replyExisting(matched);
      } finally { busy.delete(key); }
    },
    async operation(target: Target, opId: string): Promise<Receipt> {
      const saved = await savedIntent(target.config, opId);
      if (!saved || saved.conversationId !== target.conversation.id) throw notFound();
      return receipt(target, saved);
    },
  };
}
