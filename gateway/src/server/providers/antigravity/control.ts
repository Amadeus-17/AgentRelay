import { isDeepStrictEqual } from 'node:util';
import { modelId, parseAntigravityImages, type AntigravityImageAttachment } from './operations.js';
import { maxPrompt, provider, record, uuid, type Conversation } from './state.js';

export interface ControlRequest {
  requestId: string | number;
  method: string;
  params: Record<string, unknown>;
}

export interface AntigravityControlSnapshot {
  revision: string;
  stateVersion?: string;
  runState?: 'idle' | 'running' | 'waiting' | 'unknown';
  models: Array<{ id: string; label: string }>;
  currentModel?: { id: string; label: string };
  requests: ControlRequest[];
  canStop: boolean;
  canSendModel?: boolean;
  waitingDelivery?: { opId: string; preview: string; hasImages: boolean }[];
  stopUnavailable?: 'native_turn_unconfirmed' | 'background_only' | 'cancelling';
}

export type Intent = { opId: string; revision: string; stateVersion?: string } & (
  { action: 'send_model'; model: string; text: string; images?: AntigravityImageAttachment[] }
  | { action: 'respond'; requestId: string | number; result: unknown }
  | { action: 'stop'; confirmed?: true });

type Receipt = {
  provider: typeof provider;
  conversationId: string;
  opId: string;
  action: Intent['action'];
  status: 'applied';
};

export class AntigravityControlError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const questionMethod = 'item/tool/requestUserInput';
const approvalMethods = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']);
const validId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const validRequestId = (value: unknown): value is string | number =>
  (typeof value === 'string' && value.trim().length > 0 && value.length <= 180 && !value.includes('\0')) ||
  (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);

export function invalidControl(): never {
  throw new AntigravityControlError(422, 'invalid_request', 'Antigravity 交互参数或所选回复无效。');
}

export function controlChanged(): never {
  throw new AntigravityControlError(409, 'state_changed', '原对话或待处理项已变化，草稿已保留。');
}

export function readControlIntent(input: unknown): Intent {
  const fields = record(input);
  const { opId, revision, action, model, text, images: rawImages, requestId, result, stateVersion, confirmed } = fields;
  if (!validId(opId) || !validId(revision) || (stateVersion !== undefined && !validId(stateVersion))) return invalidControl();
  const fieldCount = Object.keys(fields).length - Number(stateVersion !== undefined);
  const stamp = { opId: opId.toLowerCase(), revision: revision.toLowerCase(),
    ...(stateVersion ? { stateVersion: stateVersion.toLowerCase() } : {}) };
  if (action === 'stop' && fieldCount === 3 && confirmed === undefined) return { ...stamp, action };
  if (action === 'stop' && fieldCount === 4 && confirmed === true) return { ...stamp, action, confirmed };
  if (action === 'send_model') {
    const hasImagesField = Object.hasOwn(fields, 'images');
    const expectedFields = 5 + Number(hasImagesField);
    if (fieldCount !== expectedFields || typeof model !== 'string' || !modelId.test(model)
      || typeof text !== 'string' || text.length > maxPrompt || text.includes('\0')) {
      return invalidControl();
    }
    let images: AntigravityImageAttachment[] | undefined;
    if (hasImagesField && rawImages !== undefined) {
      try { images = parseAntigravityImages(rawImages); }
      catch { return invalidControl(); }
    }
    if (!text.trim() && !(images?.length && text === '')) return invalidControl();
    return { ...stamp, action, model, text, ...(images ? { images } : {}) };
  }
  if (action === 'respond' && fieldCount === 5 && validRequestId(requestId) && Object.keys(record(result)).length) {
    return { ...stamp, action, requestId, result };
  }
  return invalidControl();
}

function matchesQuestionAnswers(request: ControlRequest, result: Record<string, unknown>): boolean {
  const questions = request.params.questions;
  const answers = record(result.answers);
  if (!Array.isArray(questions) || !questions.length || Object.keys(answers).length !== questions.length) return false;
  const seen = new Set<string>();
  for (const raw of questions) {
    const { id, isOther, isMultiSelect, options } = record(raw);
    if (typeof id !== 'string' || seen.has(id) || !Object.hasOwn(answers, id)) return false;
    seen.add(id);
    const values = record(answers[id]).answers;
    if (!Array.isArray(values) || !values.length || values.length > (isMultiSelect === true ? 32 : 1) ||
      new Set(values).size !== values.length || !values.every(value =>
        typeof value === 'string' && value.trim() && value.length <= 4096 && !value.includes('\0'))) return false;
    const choices = Array.isArray(options) ? options.map(record) : [];
    const hasOptionIds = choices.some(option => typeof option.id === 'string');
    if (choices.length && (hasOptionIds || isOther !== true) &&
      !values.every(value => choices.some(option => (hasOptionIds ? option.id : option.label) === value))) return false;
  }
  return true;
}

function matchesResponse(request: ControlRequest, input: unknown): boolean {
  const result = record(input);
  if (Object.keys(result).length !== 1) return false;
  if (request.method === questionMethod) return matchesQuestionAnswers(request, result);
  const decisions = request.params.availableDecisions;
  return approvalMethods.has(request.method) && Object.hasOwn(result, 'decision') && Array.isArray(decisions) &&
    decisions.some(decision => isDeepStrictEqual(decision, result.decision));
}

function belongsTo(request: ControlRequest, conversation: Conversation): boolean {
  return validRequestId(request.requestId) &&
    (request.method === questionMethod || approvalMethods.has(request.method)) &&
    request.params.threadId === conversation.id && request.params.turnId === conversation.revision;
}

/** An isolated fixture. No operation in this class is forwarded to a desktop, tool or filesystem. */
export class AntigravityControlMock {
  private readonly states = new Map<string, AntigravityControlSnapshot>();
  private readonly receipts = new Map<string, { intent: Intent; receipt: Receipt }>();
  private readonly consumedModelSends = new Map<string, string>();

  set(conversationId: string, state: AntigravityControlSnapshot): void {
    this.states.set(conversationId, structuredClone(state));
  }

  read(conversation: Conversation): AntigravityControlSnapshot {
    const snapshot = this.states.get(conversation.id);
    if (!snapshot || !conversation.revision || snapshot.revision !== conversation.revision) return controlChanged();
    const running = conversation.status === 'running';
    return {
      revision: snapshot.revision, models: snapshot.models,
      requests: running ? snapshot.requests.filter(request => belongsTo(request, conversation)) : [],
      canStop: running && snapshot.canStop,
    };
  }

  submit(conversation: Conversation, input: unknown): Receipt {
    const intent = readControlIntent(input);
    const previous = this.receipts.get(intent.opId);
    if (previous) {
      if (previous.receipt.conversationId === conversation.id && isDeepStrictEqual(previous.intent, intent)) {
        return previous.receipt;
      }
      throw new AntigravityControlError(409, 'operation_conflict', '这项操作已用于另一项请求。');
    }
    const state = this.read(conversation);
    if (intent.revision !== state.revision) return controlChanged();
    const snapshot = this.states.get(conversation.id)!;
    switch (intent.action) {
      case 'send_model':
        if (conversation.status !== 'idle' || this.consumedModelSends.get(conversation.id) === intent.revision) return controlChanged();
        if (!state.models.some(model => model.id === intent.model)) return invalidControl();
        this.consumedModelSends.set(conversation.id, intent.revision);
        break;
      case 'respond': {
        const request = state.requests.find(candidate => candidate.requestId === intent.requestId);
        if (!request) return controlChanged();
        if (!matchesResponse(request, intent.result)) return invalidControl();
        snapshot.requests = snapshot.requests.filter(candidate => candidate !== request);
        break;
      }
      case 'stop':
        if (!state.canStop) return controlChanged();
        snapshot.canStop = false;
        snapshot.requests = [];
        break;
    }
    const receipt: Receipt = { provider, conversationId: conversation.id, opId: intent.opId, action: intent.action, status: 'applied' };
    this.receipts.set(intent.opId, { intent: structuredClone(intent), receipt });
    return receipt;
  }
}
