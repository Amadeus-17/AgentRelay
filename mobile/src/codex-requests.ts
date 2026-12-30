import { approvalDecisions, commandApprovalOptions, permissionApprovalResponse, type PermissionDecision } from '../../gateway/src/client/approval';
import { elicitationResponse, readElicitation, type Elicitation, type ElicitationDecision, type ElicitationValues } from '../../gateway/src/client/mcp-elicitation';
import type { ServerRequest } from '../../gateway/src/client/types';
import type { ServerMessage } from '../../gateway/src/shared/protocol';
import { record } from './codex-timeline';

const methods = {
  'item/commandExecution/requestApproval': 'command',
  'item/fileChange/requestApproval': 'files',
  'item/permissions/requestApproval': 'permissions',
  'item/tool/requestUserInput': 'question',
  'item/tool/requestOptionPicker': 'optionPicker',
  'mcpServer/elicitation/request': 'elicitation',
} as const;

const interactiveDynamicTools = new Set([
  'request_option_picker',
  'request_onboarding_input',
  'request_environment_input',
  'setup_codex_step',
]);

export function isCodexInteractiveMethod(method: string, params?: Record<string, unknown>): boolean {
  if (Object.hasOwn(methods, method) || method.endsWith('/requestApproval') || method.endsWith('/elicitation/request') ||
    method === 'execCommandApproval' || method === 'applyPatchApproval') return true;
  if (method.startsWith('item/tool/request') && method !== 'item/tool/requestSetupCodexContextPicker') return true;
  if (method === 'item/tool/call') {
    const tool = typeof params?.tool === 'string' ? params.tool : '';
    return interactiveDynamicTools.has(tool) || tool.startsWith('request_');
  }
  return false;
}

type RequestId = ServerRequest['requestId'];
type ApprovalOption = ReturnType<typeof commandApprovalOptions>[number];
export type CodexRequestResponse = { kind: 'approval'; decision: ApprovalOption['decision'] }
  | { kind: 'elicitation'; decision: ElicitationDecision; values?: ElicitationValues }
  | { kind: 'answers'; answers: Record<string, string>; skip?: boolean }
  | { kind: 'optionPicker'; action: 'submit' | 'dismiss'; selectedOptions: string[]; freeformAnswer?: string | null };

interface CodexQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: Array<{ label: string; description?: string }>;
}

interface CodexOptionPickerOption {
  label: string;
  description?: string;
}

interface RequestCardBase {
  requestId: RequestId;
  title: string;
  detail?: string;
  uncertain: boolean;
}

export type CodexRequestCard = RequestCardBase & (
  { kind: 'question'; questions: CodexQuestion[] }
  | { kind: 'optionPicker'; question: string; options: CodexOptionPickerOption[]; allowMultiple: boolean; submitLabel?: string; skipLabel?: string }
  | ({ kind: 'elicitation' } & Elicitation)
  | { kind: 'command' | 'files' | 'permissions'; options: ApprovalOption[] }
  | { kind: 'desktop'; method: string }
);

const approvalLabels: Record<PermissionDecision, string> = {
  accept: '允许一次', acceptForSession: '本次会话允许', decline: '拒绝', cancel: '取消',
};
const requestTitles = {
  command: '允许运行命令？',
  files: '允许修改文件？',
  permissions: '允许额外权限？',
  question: 'Codex 需要你的选择',
  optionPicker: 'Codex 需要你的选择',
};

export type CodexServerRequest = ServerRequest;

export function requestCard(request: CodexServerRequest, uncertain: boolean): CodexRequestCard {
  const { requestId, params } = request;
  const kind = Object.hasOwn(methods, request.method) ? methods[request.method as keyof typeof methods] : undefined;
  if (!kind) {
    const tool = typeof params.tool === 'string' ? params.tool : '';
    const detail = [
      tool && `交互工具 · ${tool}`,
      typeof params.message === 'string' ? params.message : undefined,
      typeof params.reason === 'string' ? params.reason : undefined,
      typeof params.question === 'string' ? params.question : undefined,
    ].filter(Boolean).join('\n') || request.method;
    return { kind: 'desktop', method: request.method, requestId, title: '需要在 Desktop 处理', detail, uncertain };
  }
  if (kind === 'elicitation') {
    const card = readElicitation(params);
    const title = card.server === 'cua_repl' || /browser/i.test(card.message) ? '浏览器权限审批'
      : card.server ? 'MCP 审批 · ' + card.server : '需要你的批准';
    return { ...card, kind, requestId, uncertain, title, detail: [card.message, ...card.urls].join('\n') };
  }
  const reason = typeof params.reason === 'string' ? params.reason : undefined;
  const base = { requestId, title: requestTitles[kind], uncertain };
  if (kind === 'optionPicker') {
    const question = typeof params.question === 'string' ? params.question : '请选择一项继续执行';
    const options = (Array.isArray(params.options) ? params.options : []).flatMap(value => {
      const option = record(value);
      return typeof option?.label === 'string' ? [{ label: option.label,
        description: typeof option.description === 'string' ? option.description : undefined }] : [];
    });
    return {
      ...base, kind, question, detail: question, options,
      allowMultiple: params.allowMultiple === true,
      submitLabel: typeof params.submitLabel === 'string' && params.submitLabel.trim() ? params.submitLabel : undefined,
      skipLabel: typeof params.skipLabel === 'string' && params.skipLabel.trim() ? params.skipLabel : undefined,
    };
  }
  if (kind === 'question') {
    const seen = new Set<string>();
    const questions = (Array.isArray(params.questions) ? params.questions : []).flatMap(value => {
      const question = record(value);
      if (!question || typeof question.id !== 'string' || !question.id || typeof question.question !== 'string' || seen.has(question.id)) return [];
      seen.add(question.id);
      const options = (Array.isArray(question.options) ? question.options : []).flatMap(value => {
        const option = record(value);
        return typeof option?.label === 'string' ? [{ label: option.label,
          description: typeof option.description === 'string' ? option.description : undefined }] : [];
      });
      return [{ id: question.id, question: question.question,
        header: typeof question.header === 'string' ? question.header : '', isOther: question.isOther === true,
        isSecret: question.isSecret === true, options }];
    });
    return { ...base, kind, detail: reason, questions };
  }
  const context = kind === 'command' ? params.command : kind === 'files' ? params.grantRoot
    : params.permissions && JSON.stringify(params.permissions, null, 2);
  const detail = [reason, typeof context === 'string' ? context : undefined].filter(Boolean).join('\n') || undefined;
  const options = kind === 'command' ? commandApprovalOptions(params.availableDecisions)
    : approvalDecisions(params.availableDecisions).map(decision => ({ decision, label: approvalLabels[decision] }));
  return { ...base, kind, detail, options };
}

/** Translate the mobile form into the same response payload as the Desktop approval dock. */
export function responseFor(request: CodexServerRequest, response: CodexRequestResponse): unknown {
  const card = requestCard(request, false);
  if (card.kind === 'optionPicker' && response.kind === 'optionPicker') {
    if (response.action === 'dismiss') return { action: 'dismiss', selectedOptions: [], freeformAnswer: null };
    const selected = response.selectedOptions.filter(opt => card.options.some(o => o.label === opt));
    const freeform = response.freeformAnswer?.trim() || null;
    if (!selected.length && !freeform) throw new Error('请选择至少一项或输入自定义内容。');
    if (!card.allowMultiple && selected.length > 1) throw new Error('此问题仅支持单选。');
    return { action: 'submit', selectedOptions: selected, freeformAnswer: freeform };
  }
  if (card.kind === 'question' && response.kind === 'answers') {
    if (response.skip === true) return { answers: {} };
    if (!card.questions.length || card.questions.some(question => {
      const answer = Object.hasOwn(response.answers, question.id) ? response.answers[question.id] : undefined;
      return !answer?.trim() || (!question.isOther && question.options.length > 0 && !question.options.some(option => option.label === answer));
    })) throw new Error('请回答请求中的每个问题。');
    return { answers: Object.fromEntries(card.questions.map(({ id }) => [id, { answers: [response.answers[id]] }])) };
  }
  if (card.kind === 'elicitation' && response.kind !== 'answers' && response.kind !== 'optionPicker' && typeof response.decision === 'string') {
    const result = elicitationResponse(card, response.decision, response.kind === 'elicitation' ? response.values : undefined);
    if (!result) throw new Error('请核对表单内容和请求提供的审批选项。');
    return result;
  }
  if ((card.kind === 'command' || card.kind === 'files' || card.kind === 'permissions') && response.kind === 'approval') {
    const option = card.options.find(option => JSON.stringify(option.decision) === JSON.stringify(response.decision));
    if (!option) throw new Error('这项请求未提供所选的审批选项。');
    if (card.kind === 'permissions' && typeof option.decision === 'string') {
      return permissionApprovalResponse(option.decision, record(request.params.permissions));
    }
    return { decision: option.decision };
  }
  throw new Error('回复与请求类型不符。');
}

// Request IDs can be emitted as a number or string by different native notifications.
const keyOf = (id: RequestId) => String(id);

function isRequest(value: unknown): value is CodexServerRequest & { params: { threadId: string } } {
  const request = record(value);
  const params = record(request?.params);
  const thread = params?.threadId;
  return typeof thread === 'string' && !!thread && typeof request?.method === 'string'
    && isCodexInteractiveMethod(request.method, params ?? undefined)
    && (typeof request.requestId === 'string' || typeof request.requestId === 'number');
}

function resolvedKey(frame: ServerMessage) {
  const id = frame.type === 'server.request.resolved' ? frame.requestId
    : frame.type === 'event' && frame.method === 'serverRequest/resolved' ? record(frame.params)?.requestId : undefined;
  if (typeof id === 'string' || typeof id === 'number') return keyOf(id);
}

/** The directory needs pending IDs across threads, never the form contents. */
export function updateRequestThreads(pending: Map<string, string>, frame: ServerMessage): boolean {
  if (frame.type === 'server.request.snapshot' && Array.isArray(frame.requests)) {
    pending.clear();
    for (const request of frame.requests) {
      if (isRequest(request)) pending.set(keyOf(request.requestId), request.params.threadId);
    }
  } else if (frame.type === 'server.request' && isRequest(frame)) {
    pending.set(keyOf(frame.requestId), frame.params.threadId);
  } else if (frame.type === 'bridge.status' && frame.status !== 'ready') {
    pending.clear();
  } else {
    const key = resolvedKey(frame);
    return key !== undefined && pending.delete(key);
  }
  return true;
}

export class CodexRequests {
  private pending = new Map<string, CodexServerRequest>();
  private resolved = new Set<string>();
  private uncertain = new Set<string>();

  constructor(private readonly threadId: string) {}

  reset() {
    this.pending.clear();
    this.resolved.clear();
    this.uncertain.clear();
  }

  get(id: RequestId) { return this.pending.get(keyOf(id)); }
  values() { return [...this.pending.values()]; }
  isUncertain(id: RequestId) { return this.uncertain.has(keyOf(id)); }
  markUncertain(id: RequestId) { if (this.pending.has(keyOf(id))) this.uncertain.add(keyOf(id)); }

  private read(value: unknown): CodexServerRequest | undefined {
    if (!isRequest(value) || value.params.threadId !== this.threadId || this.resolved.has(keyOf(value.requestId))) return;
    const { requestId, method, params } = value;
    return { requestId, method, params };
  }

  apply(frame: ServerMessage): boolean {
    if (frame.type === 'server.request.snapshot' && Array.isArray(frame.requests)) {
      const pending = new Map<string, CodexServerRequest>();
      for (const value of frame.requests) {
        const request = this.read(value);
        if (request) pending.set(keyOf(request.requestId), request);
      }
      for (const key of this.pending.keys()) {
        if (!pending.has(key)) {
          this.resolved.add(key);
          this.uncertain.delete(key);
        }
      }
      this.pending = pending;
      return true;
    }
    if (frame.type === 'server.request') {
      const request = this.read(frame);
      if (!request) return false;
      this.pending.set(keyOf(request.requestId), request);
      return true;
    }
    const key = resolvedKey(frame);
    if (key === undefined) return false;
    this.resolved.add(key);
    this.uncertain.delete(key);
    return this.pending.delete(key);
  }
}
