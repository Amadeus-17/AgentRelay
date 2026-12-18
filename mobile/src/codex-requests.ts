import { approvalDecisions, commandApprovalOptions, permissionApprovalResponse, type PermissionDecision } from '../../gateway/src/client/approval';
import type { ServerRequest } from '../../gateway/src/client/types';
import type { ServerMessage } from '../../gateway/src/shared/protocol';
import { record } from './codex-timeline';

const methods = {
  'item/commandExecution/requestApproval': 'command',
  'item/fileChange/requestApproval': 'files',
  'item/permissions/requestApproval': 'permissions',
  'item/tool/requestUserInput': 'question',
} as const;

type RequestId = ServerRequest['requestId'];
type ApprovalOption = ReturnType<typeof commandApprovalOptions>[number];
export type CodexRequestResponse = { kind: 'approval'; decision: ApprovalOption['decision'] }
  | { kind: 'answers'; answers: Record<string, string> };

interface CodexQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: Array<{ label: string; description?: string }>;
}

interface RequestCardBase {
  requestId: RequestId;
  title: string;
  detail?: string;
  uncertain: boolean;
}

export type CodexRequestCard = RequestCardBase & (
  { kind: 'question'; questions: CodexQuestion[] }
  | { kind: 'command' | 'files' | 'permissions'; options: ApprovalOption[] }
);

const approvalLabels: Record<PermissionDecision, string> = {
  accept: '允许一次', acceptForSession: '本次会话允许', decline: '拒绝', cancel: '取消',
};
const requestTitles = { command: '允许运行命令？', files: '允许修改文件？', permissions: '允许额外权限？', question: 'Codex 需要你的选择' };

export type CodexServerRequest = ServerRequest & { method: keyof typeof methods };
const approvedMethods = (method: string): method is keyof typeof methods => Object.hasOwn(methods, method);

export function requestCard(request: CodexServerRequest, uncertain: boolean): CodexRequestCard {
  const { requestId, params } = request;
  const kind = methods[request.method];
  const reason = typeof params.reason === 'string' ? params.reason : undefined;
  const base = { requestId, title: requestTitles[kind], uncertain };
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
  if (card.kind === 'question' && response.kind === 'answers') {
    if (!card.questions.length || card.questions.some(question => {
      const answer = Object.hasOwn(response.answers, question.id) ? response.answers[question.id] : undefined;
      return !answer?.trim() || (!question.isOther && question.options.length > 0 && !question.options.some(option => option.label === answer));
    })) throw new Error('请回答请求中的每个问题。');
    return { answers: Object.fromEntries(card.questions.map(({ id }) => [id, { answers: [response.answers[id]] }])) };
  }
  if (card.kind !== 'question' && response.kind === 'approval') {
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

export class CodexRequests {
  private pending = new Map<string, CodexServerRequest>();
  private resolved = new Set<string>();
  private uncertain = new Set<string>();
  private suspended = false;

  constructor(private readonly threadId: string) {}

  reset() {
    this.pending.clear();
    this.resolved.clear();
    this.uncertain.clear();
    this.suspended = false;
  }

  /** An incomplete snapshot is not evidence that old requests were resolved. */
  suspend() {
    this.pending.clear();
    this.uncertain.clear();
    this.suspended = true;
  }

  get(id: RequestId) { return this.pending.get(keyOf(id)); }
  values() { return [...this.pending.values()]; }
  isUncertain(id: RequestId) { return this.uncertain.has(keyOf(id)); }
  markUncertain(id: RequestId) { if (this.pending.has(keyOf(id))) this.uncertain.add(keyOf(id)); }

  private read(value: unknown): CodexServerRequest | undefined {
    const request = record(value);
    const params = record(request?.params);
    const requestId = request?.requestId;
    const method = request?.method;
    if (params?.threadId !== this.threadId || (typeof requestId !== 'string' && typeof requestId !== 'number')
      || typeof method !== 'string' || !approvedMethods(method) || this.resolved.has(keyOf(requestId))) return;
    return { requestId, method, params };
  }

  apply(frame: ServerMessage): boolean {
    if (frame.type === 'server.request.snapshot' && Array.isArray(frame.requests)) {
      this.suspended = false;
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
      if (this.suspended) return false;
      const request = this.read(frame);
      if (!request) return false;
      this.pending.set(keyOf(request.requestId), request);
      return true;
    }
    const id = frame.type === 'server.request.resolved' ? frame.requestId
      : frame.type === 'event' && frame.method === 'serverRequest/resolved' ? record(frame.params)?.requestId : undefined;
    if (typeof id !== 'string' && typeof id !== 'number') return false;
    const key = keyOf(id);
    this.resolved.add(key);
    this.uncertain.delete(key);
    return this.pending.delete(key);
  }
}
