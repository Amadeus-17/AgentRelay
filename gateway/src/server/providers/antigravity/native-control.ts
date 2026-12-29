import { randomUUID } from 'node:crypto';
import { realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { AntigravityControlError, controlChanged, invalidControl, readControlIntent,
  type AntigravityControlSnapshot, type ControlRequest, type Intent } from './control.js';
import { readAntigravityHistory } from './history.js';
import { createRequest, modelId, type NativeControlReadRequest, type NativeControlWriteRequest,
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
  for (const [folder, file] of [['requests', opId + '.json'], ['claims', opId], ['receipts', opId + '.json']]) {
    const parent = path.join(directory, folder!);
    try {
      if (path.relative(parent, await realpath(parent)) === '') await unlink(path.join(parent, file!));
    } catch { /* A read receipt can also be cleaned by its host. */ }
  }
}

async function readSidecar(config: ProviderConfig, conversationId: string, now: number,
  mode: NativeControlReadRequest['mode']): Promise<unknown> {
  const opId = randomUUID();
  const request: NativeControlReadRequest = { opId, conversationId, mode, revision: opId,
    // Ask the Sidecar to discard a late receipt if we time out and remove the probe.
    ...(mode === 'native_pending' ? { healthProbe: true } : {}),
    text: '', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 20_000).toISOString() };
  if (!await installationEnabled(config) || !await createRequest(config.directory, request)) return null;
  const receiptPath = path.join(config.directory, 'receipts', opId + '.json');
  const deadline = performance.now() + (mode === 'native_pending' ? 18_000 : 6_500);
  try {
    while (performance.now() < deadline) {
      try {
        const raw = await readLocal(receiptPath, config.directory, 128 * 1024);
        const receipt = record(JSON.parse(raw));
        if (receipt.opId !== opId) return null;
        return receipt.status === 'applied' ? receipt.result : null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
      await delay(50);
    }
    return null;
  } finally {
    if (mode === 'native_pending') await cleanStateRead(config.directory, opId);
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
}

export type PendingApproval = { id: string; summary?: string };
type NativeState = {
  runState: 'idle' | 'running' | 'cancelling' | 'unknown';
  stateToken?: string;
  executionId?: string;
  currentModelId?: string;
  waiting: boolean;
  pendingApprovals: PendingApproval[];
  interactionIds: string[];
  requests: ControlRequest[];
};
type PendingState = Pick<NativeState, 'runState' | 'waiting' | 'pendingApprovals'>;

function approvalHint(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 2048)
    .replace(/[\s\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .trim().slice(0, 160).replace(/[\ud800-\udbff]$/, '').trimEnd() : '';
}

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
    rows.push({ id: 'question-' + index, header: '', question, isOther: true, isMultiSelect: isMultiSelect === true, options: [...choices.values()] });
  }
  return rows;
}

const confirmInteractionKinds = new Set([
  'approval_interaction',
  'mcp_tool',
  'send_command_input',
  'read_url_content',
  'open_browser_url',
  'browser_action',
  'execute_browser_javascript',
  'capture_browser_screenshot',
  'click_browser_pixel',
  'run_extension_code',
]);

function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 32768) return;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch { return; }
}

function projectState(target: Target, value: unknown): NativeState | null {
  const input = record(value);
  const { stateToken, runState, executionId, currentModelId, interactions, waitingApprovals } = input;
  if (runState !== 'idle' && runState !== 'running' && runState !== 'cancelling' && runState !== 'unknown' ||
    !Array.isArray(interactions) || interactions.length > 32) return null;
  const params = { threadId: target.conversation.id, turnId: target.conversation.revision ?? target.conversation.id };
  const requests: ControlRequest[] = [];
  const approvals = new Map<string, PendingApproval>();
  for (const interaction of interactions) {
    const item = record(interaction);
    const { id, kind } = item;
    if (typeof id !== 'string' || !nativeHash.test(id) || approvals.has(id)) continue;
    const summary = approvalHint(item.description) || approvalHint(item.message) || approvalHint(item.target) || approvalHint(item.commandLine)
      || (Array.isArray(item.questions) && approvalHint(record(item.questions[0]).question));
    approvals.set(id, summary ? { id, summary } : { id });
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
    } else if (typeof kind === 'string' && confirmInteractionKinds.has(kind) && displayText(item.target, 8192)) {
      requests.push({ requestId: id, method: 'item/permissions/requestApproval', params: {
        ...params, permissionKind: 'confirm',
        ...(displayText(item.title, 256) ? { permissionTitle: item.title } : {}),
        permissions: { action: kind, target: item.target },
        availableDecisions: ['decline', 'accept'],
        ...(displayText(item.description, 2048) ? { reason: item.description } : {}),
      } });
    } else if (kind === 'elicitation' && displayText(item.message, 4096)) {
      const requestedSchema = parseJsonObject(item.requestedSchemaJson);
      requests.push({ requestId: id, method: 'mcpServer/elicitation/request', params: {
        ...params,
        ...(displayText(item.serverName, 256) ? { serverName: item.serverName } : {}),
        mode: displayText(item.mode, 64) ? item.mode : 'form',
        message: item.message,
        ...(displayText(item.url, 4096) ? { url: item.url } : {}),
        ...(requestedSchema ? { requestedSchema } : {}),
      } });
    }
  }
  // Only main-trajectory interactions participate in dispatch and response confirmation.
  const interactionIds = [...approvals.keys()];
  if (Array.isArray(waitingApprovals)) {
    // 32 per trajectory, including up to two direct children.
    for (const raw of waitingApprovals.slice(0, 96)) {
      const { id, summary: hint } = record(raw);
      if (typeof id !== 'string' || !nativeHash.test(id) || approvals.get(id)?.summary) continue;
      const summary = approvalHint(hint);
      approvals.set(id, summary ? { id, summary } : { id });
    }
  }
  const pendingApprovals = [...approvals.values()];
  return { runState, waiting: interactions.length > 0 || pendingApprovals.length > 0, requests, interactionIds, pendingApprovals,
    ...(typeof stateToken === 'string' && nativeHash.test(stateToken) ? { stateToken } : {}),
    ...(typeof executionId === 'string' && executionKey.test(executionId) ? { executionId } : {}),
    ...(typeof currentModelId === 'string' && modelId.test(currentModelId) ? { currentModelId } : {}),
  };
}

function decisionFor(request: ControlRequest, input: unknown): object {
  const fields = record(input);
  if (request.method === 'mcpServer/elicitation/request') {
    const action = fields.action;
    if (action !== 'accept' && action !== 'decline' && action !== 'cancel') return invalidControl();
    if (!Object.keys(fields).every(k => k === 'action' || k === 'content' || k === '_meta')) return invalidControl();
    let contentJson: string | undefined;
    if (action === 'accept' && fields.content !== undefined && fields.content !== null) {
      if (typeof fields.content !== 'object' || Array.isArray(fields.content)) return invalidControl();
      contentJson = JSON.stringify(fields.content);
      if (contentJson.length > 16384 || contentJson.includes('\0')) return invalidControl();
    }
    return { action, ...(contentJson ? { contentJson } : {}) };
  }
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
    const entry = record(answers[question.id]);
    const rawValues = entry.answers;
    const explicitWriteIn = entry.writeInResponse;
    if (explicitWriteIn !== undefined && (typeof explicitWriteIn !== 'string' || explicitWriteIn.length > 4096 || explicitWriteIn.includes('\0'))) {
      return invalidControl();
    }
    if (rawValues !== undefined && !Array.isArray(rawValues)) return invalidControl();
    const values = Array.isArray(rawValues) ? rawValues : [];
    const selectedOptionIds: string[] = [];
    const customTexts: string[] = [];
    for (const value of values) {
      if (typeof value !== 'string' || !value.trim() || value.length > 4096 || value.includes('\0')) return invalidControl();
      if (question.options.some(option => option.id === value)) {
        if (selectedOptionIds.includes(value)) return invalidControl();
        selectedOptionIds.push(value);
      } else {
        customTexts.push(value.trim());
      }
    }
    if (typeof explicitWriteIn === 'string' && explicitWriteIn.trim()) {
      const trimmed = explicitWriteIn.trim();
      if (!customTexts.includes(trimmed)) customTexts.push(trimmed);
    }
    if (customTexts.length > 1) return invalidControl();
    const writeInResponse = customTexts[0] ?? '';
    const count = selectedOptionIds.length + Number(Boolean(writeInResponse));
    if (count === 0 || (!question.isMultiSelect && count > 1) || selectedOptionIds.length > question.options.length) {
      return invalidControl();
    }
    return { selectedOptionIds, ...(writeInResponse ? { writeInResponse } : {}) };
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
  const index = /^step:(\d+)(?::|$)/.exec(messageId ?? '')?.[1];
  const step = Number(index);
  return Number.isSafeInteger(step) ? step : undefined;
}

async function savedIntent(config: ProviderConfig, opId: string): Promise<SavedIntent | undefined> {
  try {
    const input = record(JSON.parse(await readLocal(path.join(config.directory, 'requests', opId + '.json'),
      config.directory, 512 * 1024)));
    if (input.opId !== opId || input.revision !== opId || typeof input.conversationId !== 'string' ||
      !uuid.test(input.conversationId) || !input.intent) return;
    const intent = readControlIntent(input.intent);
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

export function createNativeControls(clock: () => number) {
  const modelReader = createNativeModelReader(clock);
  let latest: { key: string; models: Models } | undefined;
  async function readModels(config: ProviderConfig, id: string) {
    const models = await modelReader(config, id);
    if (models) latest = { key: enrollment(config), models };
    return models;
  }
  const reads = new Map<string, Promise<NativeState | null>>();
  const versions = new Map<string, VersionedState>();
  const applied = new Map<string, number>();
  const busy = new Set<string>();
  const activeWrites = new Map<string, { opId: string; expiresAt: number }>();
  const keyFor = (target: Target) => enrollment(target.config) + '\0' + target.conversation.id;
  const sweep = <T>(map: Map<string, T>, limit: number) => {
    if (map.size > limit) map.delete(map.keys().next().value!);
  };

  async function readState(target: Target) {
    const key = keyFor(target) + '\0' + (target.conversation.runRevision ?? target.conversation.revision ?? '');
    const pending = reads.get(key);
    if (pending) return pending;
    const read = readSidecar(target.config, target.conversation.id, clock(), 'native_pending')
      .then(async result => result && await installationEnabled(target.config) ? projectState(target, result) : null)
      .catch(() => null).finally(() => reads.delete(key));
    reads.set(key, read);
    return read;
  }

  async function modelApplied(target: Target, saved: SavedIntent, dispatchedAt: string) {
    const { intent } = saved;
    if (intent.action !== 'send_model') return false;
    const dispatch = Date.parse(dispatchedAt);
    // Native timestamps have whole-second precision and can lag the Sidecar clock.
    const start = new Date(Math.floor(dispatch / 1000) * 1000 - 2000).toISOString();
    const end = new Date(dispatch + 60_000).toISOString();
    const { transcriptRoot } = target.config;
    const { conversationId } = saved;
    const [history, invocation] = await Promise.all([
      readAntigravityHistory(transcriptRoot, conversationId, { limit: 100 }),
      readAntigravityInvocation(transcriptRoot, conversationId),
    ]).catch(() => [] as const);
    // An accepted Sidecar send is delivered as soon as its user step appears.
    // History is oldest first. Later inputs must not invalidate that step.
    const text = intent.text.trim();
    const candidate = history?.items.find(item => item.kind === 'user' && item.createdAt &&
      item.createdAt >= start && item.createdAt <= end && (transcriptStep(item.id) ?? -1) > (saved.beforeStep ?? -1) &&
      item.text.trim() === text);
    const step = transcriptStep(candidate?.id);
    if (step === undefined) return false;
    if (invocation && invocation.stepIndex > step && invocation.usage.observedAt && invocation.usage.observedAt >= start &&
      invocation.usage.model && invocation.usage.model !== intent.model) return false;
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
      return { ...base, status: 'applied' };
    }
    return { ...base, status: clock() > Date.parse(start) + 120_000 ? 'unknown' : 'accepted' };
  }

  return {
    async recoverModels(config: ProviderConfig, ids: string[]) {
      for (const id of ids) {
        const receipt = await rawReceipt(config, id);
        const models = receipt?.status === 'applied' && modelChoices(receipt.result);
        if (models) {
          latest = { key: enrollment(config), models };
          break;
        }
      }
    },
    async statusModels(config: ProviderConfig, target?: string) {
      const prior = latest?.key === enrollment(config) ? latest.models : undefined;
      if (target) {
        const fresh = readModels(config, target);
        if (!prior) return fresh;
        void fresh.catch(() => undefined);
      }
      return prior;
    },
    async probePending(target: Target): Promise<PendingState | null> {
      const state = await readState(target);
      if (!state) return null;
      const { runState, waiting, pendingApprovals } = state;
      return { runState, waiting, pendingApprovals };
    },
    async read(target: Target, onPending?: (state: PendingState) => Promise<void>): Promise<AntigravityControlSnapshot> {
      const revision = target.conversation.revision ?? target.conversation.id;
      const [models, state] = await Promise.all([readModels(target.config, target.conversation.id),
        readState(target).then(async state => {
          // Publish a fresh wait without waiting for the independent model catalogue.
          if (state) await onPending?.(state);
          return state;
        })]);
      if (!await installationEnabled(target.config)) throw unavailable();
      if (!state) return { revision, runState: 'unknown', models: models ?? [], requests: [], canStop: false,
        ...(target.conversation.status === 'running' ? { stopUnavailable: 'native_turn_unconfirmed' } as const : {}) };
      const key = keyFor(target);
      const current = versions.get(key);
      const version = current && isDeepStrictEqual(current.state, state) ? current.version : randomUUID();
      versions.set(key, { version, state, expires: clock() + 120_000 });
      sweep(versions, 128);
      const runState = state.waiting ? 'waiting' : state.runState === 'cancelling' ? 'running' : state.runState;
      const waitingSummary = state.waiting && state.pendingApprovals.find(item => item.summary)?.summary;
      const currentModel = models?.find(model => model.id === state.currentModelId);
      const stopUnavailable = state.runState === 'cancelling' ? 'cancelling'
        : state.runState === 'running' && !state.stateToken ? 'native_turn_unconfirmed' : undefined;
      return { revision, stateVersion: version, runState, models: models ?? [], requests: state.requests,
        ...(waitingSummary ? { waitingSummary } : {}),
        canStop: state.runState === 'running' && !!state.stateToken, ...(stopUnavailable ? { stopUnavailable } : {}),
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
        const request = { opId: intent.opId, revision: intent.opId, conversationId: conversation.id, intent,
          createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 45_000).toISOString() };
        let native: NativeControlWriteRequest;
        if (intent.action === 'send_model') {
          if (state.runState !== 'idle' || state.waiting || !state.stateToken) return controlChanged();
          const models = await readModels(config, conversation.id);
          if (!models?.some(model => model.id === intent.model)) return invalidControl();
          const history = await readAntigravityHistory(config.transcriptRoot, conversation.id, { limit: 1 }).catch(() => undefined);
          const beforeStep = transcriptStep(history?.items.at(-1)?.id);
          native = { ...request, mode: 'native_model_send', model: intent.model, text: intent.text, stateToken: state.stateToken,
            ...(beforeStep === undefined ? {} : { beforeStep }) };
        } else if (intent.action === 'stop') {
          if (state.runState !== 'running' || !state.stateToken) return controlChanged();
          native = { ...request, mode: 'native_cancel', text: '', stateToken: state.stateToken,
            ...(state.executionId ? { executionId: state.executionId } : {}) };
        } else {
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
