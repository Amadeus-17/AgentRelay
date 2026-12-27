import { offersFast } from '../shared/codex-speed.js';
import { withReadDeadline, type MetadataReader } from './bootstrap.js';
import { assertLocalPath } from './file-access.js';

type Rule = (value: unknown) => boolean;
type Fields = Record<string, Rule>;
type Params = Record<string, unknown>;

export class MobileRpcPolicyError extends Error {
  readonly status = 403;
  readonly code = -32003;
  constructor(message = '手机请求包含不支持的参数或本机文件引用；操作未发出，请保留草稿并在电脑核对。') { super(message); }
}

const text = (maximum: number): Rule => value => typeof value === 'string' && value.length > 0 && value.length <= maximum;
const textAllowEmpty = (maximum: number): Rule => value => typeof value === 'string' && value.length <= maximum && !value.includes('\0');
const uuidRule: Rule = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const requestIdRule: Rule = value =>
  (typeof value === 'string' && value.trim().length > 0 && value.length <= 180 && !value.includes('\0'))
  || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
const id: Rule = value => text(512)(value) && !/[\x00-\x1f]/.test(value as string);
const optional = (rule: Rule): Rule => value => value === undefined || rule(value);
const nullable = (rule: Rule): Rule => value => value === null || rule(value);
const choice = (...values: unknown[]): Rule => value => values.includes(value);
const boolean: Rule = value => typeof value === 'boolean';
const list = (rule: Rule, maximum: number): Rule => value => Array.isArray(value) && value.length <= maximum && value.every(rule);
const limit: Rule = value => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 200;
const legacyEffort = choice('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra');
const effort = nullable(value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value));
const directory: Rule = value => {
  if (typeof value !== 'string') return false;
  try { assertLocalPath(value); return true; } catch { return false; }
};
const record = (value: unknown): value is Params => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const matches = (value: unknown, fields: Fields): boolean => record(value)
  && Object.keys(value).every(key => Object.hasOwn(fields, key))
  && Object.entries(fields).every(([key, rule]) => rule(value[key]));
const shape = (fields: Fields): Rule => value => matches(value, fields);
const page: Fields = { cursor: optional(nullable(text(4096))), limit: optional(limit) };
const thread: Fields = { threadId: id };
const settings: Fields = {
  model: optional(nullable(id)), effort: optional(effort),
};

function safeInput(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 21) return false;
  let bytes = 0;
  let images = 0;
  for (const item of value) {
    if (!record(item)) return false;
    if (item.type === 'text') {
      if (!matches(item, { type: choice('text'), text: text(256 * 1024), text_elements: optional(list(() => false, 0)) })) return false;
      bytes += Buffer.byteLength(item.text as string, 'utf8');
    } else if (item.type === 'image') {
      if (++images > 20 || !matches(item, { type: choice('image'), url: text(1024 * 1024) })) return false;
      const url = item.url as string;
      // Mobile owns these bytes. A desktop path, URL, skill path or text element
      // must never turn this message channel into a second filesystem API.
      if (!/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) return false;
      bytes += url.length;
    } else return false;
    if (bytes > 1024 * 1024) return false;
  }
  return true;
}

const input: Fields = { ...thread, input: safeInput, clientUserMessageId: id };
const empty: Fields = {};
const imageIdsRule: Rule = value => list(uuidRule, 8)(value) && (value as unknown[]).length >= 1;
const controlResultRule: Rule = value => {
  if (!record(value) || Object.keys(value).length === 0) return false;
  try { return JSON.stringify(value).length <= 32_768; } catch { return false; }
};
const claudeAnswerText = (maximum: number): Rule => value =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum && !value.includes('\0');
const claudeAnswersRule: Rule = value => {
  if (!record(value)) return false;
  const keys = Object.keys(value);
  if (keys.length < 1 || keys.length > 32) return false;
  let serializedLength = 0;
  try { serializedLength = JSON.stringify(value).length; } catch { return false; }
  if (serializedLength > 32_768) return false;
  return Object.entries(value).every(([key, entry]) =>
    claudeAnswerText(1024)(key)
    && (claudeAnswerText(4000)(entry) || (Array.isArray(entry) && entry.length >= 1 && entry.length <= 32 && entry.every(claudeAnswerText(4000))))
  );
};
const claudePermissionMode = optional(choice('default', 'acceptEdits', 'plan'));
const claudeEffort = optional(choice('default', 'low', 'medium', 'high', 'xhigh', 'max'));

type ModelCatalog = Pick<MetadataReader, 'cachedModels' | 'models'>;

function assertEffortAvailable(rows: readonly unknown[], model: unknown, effort: string) {
  // An inherited model is intentionally absent on older phones. Desktop still
  // resolves the active model and enforces its own capabilities at dispatch.
  const available = rows.some(row => record(row) && row.hidden !== true && row.isLocked !== true && row.locked !== true
    && typeof (row.model ?? row.id) === 'string' && (model == null || model === (row.model ?? row.id))
    && Array.isArray(row.supportedReasoningEfforts) && row.supportedReasoningEfforts.some(level =>
      record(level) && level.reasoningEffort === effort && level.isLocked !== true && level.locked !== true));
  if (!available) throw new MobileRpcPolicyError('当前模型未开放这个推理档位。请刷新模型列表或切换档位，消息没有发出。');
}

function checkEffort(model: unknown, effort: string, reader?: ModelCatalog): void | Promise<void> {
  const cached = reader?.cachedModels?.();
  if (cached) return assertEffortAvailable(cached, model, effort);
  // A paired phone may already have its own picker cached after gateway restart.
  // Known modes never wait on a second native read before sending.
  if (effort === 'persistent') return;
  if (!reader) throw new MobileRpcPolicyError();
  return withReadDeadline(reader.models()).then(
    snapshot => assertEffortAvailable(snapshot.data, model, effort),
    () => { throw new MobileRpcPolicyError('暂时无法读取电脑的模型列表。请刷新后重试，消息没有发出。'); },
  );
}

/**
 * Validate before forwarding any phone RPC to Desktop. This is deliberately an
 * allowlist of parameter shapes, including nested input, rather than a blacklist
 * of known dangerous keys. It does not rewrite the request or replay a write.
 * Callers must additionally authorize mobileRpcDirectories against local project
 * roots: syntactically local does not mean the phone is allowed to select it.
 */
export function validateMobileRpc(method: string, value: unknown, reader?: ModelCatalog): void | Promise<void> {
  const params = value === undefined ? {} : value;
  if (!record(params)) throw new MobileRpcPolicyError();
  let fields: Fields;
  switch (method) {
    case 'thread/start': fields = { cwd: optional(directory), projectId: optional(id), ...settings }; break;
    case 'thread/resume': fields = { ...thread, excludeTurns: choice(true) }; break;
    case 'thread/read': fields = { ...thread, includeTurns: choice(false) }; break;
    case 'turn/start': fields = { ...input, ...settings, serviceTierForTurn: optional(choice('default', 'priority')) }; break;
    case 'turn/steer': fields = { ...input, expectedTurnId: id }; break;
    case 'turn/interrupt': fields = { ...thread, turnId: id }; break;
    case 'thread/queue/add': fields = input; break;
    case 'thread/queue/update': fields = { ...thread, queuedSubmissionId: id, input: safeInput }; break;
    case 'thread/queue/delete':
    case 'thread/queue/start': fields = { ...thread, queuedSubmissionId: id }; break;
    case 'thread/queue/list': fields = { ...thread, ...page }; break;
    case 'thread/name/set': fields = { ...thread, name: text(512) }; break;
    case 'thread/unsubscribe':
    case 'thread/archive':
    case 'thread/unarchive':
    case 'thread/compact/start':
    case 'thread/goal/get': fields = thread; break;
    case 'thread/settings/update': fields = { ...thread, ...settings, collaborationMode: optional(choice('default', 'plan')) }; break;
    case 'thread/goal/clear': fields = { ...thread, origin: choice('user') }; break;
    case 'thread/goal/set':
      fields = { ...thread, origin: choice('user'), objective: optional(text(64 * 1024)), status: optional(choice('active', 'paused')) };
      if (params.objective === undefined && params.status === undefined) throw new MobileRpcPolicyError();
      break;
    case 'thread/fork': fields = { ...thread, excludeTurns: choice(true), deferGoalContinuation: optional(choice(true)), lastTurnId: optional(id) }; break;
    case 'thread/revert': fields = { ...thread, beforeTurnId: id }; break;
    case 'thread/list': fields = { ...page, sortKey: optional(choice('created_at', 'updated_at')), sortDirection: optional(choice('asc', 'desc')),
      useStateDbOnly: optional(choice(true)), archived: optional(boolean), modelProviders: optional(list(id, 20)) }; break;
    case 'thread/loaded/list': fields = page; break;
    case 'thread/turns/list': fields = { ...thread, ...page, itemsView: choice('notLoaded', 'summary') }; break;
    case 'thread/items/list': fields = { ...thread, ...page, turnId: optional(id) }; break;
    case 'thread/items/read': fields = { ...thread, turnId: id, itemIds: list(id, 100) }; break;
    case 'thread/attachment/list': fields = { ...thread, ...page }; break;
    case 'model/list': fields = { ...page, includeHidden: optional(choice(false)) }; break;
    case 'project/list': fields = page; break;
    case 'project/read': fields = { projectId: id }; break;
    case 'permissionProfile/list': fields = { ...page, cwd: optional(directory) }; break;
    case 'skills/list': fields = { cwds: optional(list(directory, 20)) }; break;
    case 'collaborationMode/list':
    case 'account/rateLimits/read': fields = empty; break;
    case 'account/read': fields = { refreshToken: optional(choice(false)) }; break;
    case 'getAuthStatus': fields = { includeToken: choice(false), refreshToken: choice(false) }; break;
    case 'review/start': fields = { ...thread, delivery: choice('inline'), target: value =>
      matches(value, { type: choice('uncommittedChanges') })
      || matches(value, { type: choice('baseBranch'), branch: id })
      || matches(value, { type: choice('commit'), sha: value => typeof value === 'string' && /^[a-f0-9]{7,64}$/i.test(value), title: optional(nullable(text(512))) }) };
      break;
    case 'provider/antigravity/send':
      fields = {
        conversationId: uuidRule, opId: uuidRule, mode: choice('idle', 'steer', 'native', 'queue'),
        revision: text(128), text: textAllowEmpty(4000), imageIds: optional(imageIdsRule),
      };
      break;
    case 'provider/antigravity/queue/update':
      fields = { conversationId: uuidRule, opId: uuidRule, targetOpId: uuidRule, action: choice('send_now', 'cancel') };
      break;
    case 'provider/antigravity/stopNext':
      fields = { conversationId: uuidRule, opId: uuidRule, revision: uuidRule };
      break;
    case 'provider/antigravity/create':
      fields = { projectId: uuidRule, opId: uuidRule, text: text(4000), model: optional(text(96)) };
      break;
    case 'provider/antigravity/control/submit':
      fields = {
        conversationId: uuidRule, opId: uuidRule, revision: text(128), stateVersion: optional(uuidRule),
        action: choice('send_model', 'respond', 'stop'), model: optional(text(160)), text: optional(textAllowEmpty(4000)),
        imageIds: optional(imageIdsRule), requestId: optional(requestIdRule), result: optional(controlResultRule),
        confirmed: optional(choice(true)),
      };
      break;
    case 'provider/antigravity/operation/get':
      fields = { opId: uuidRule };
      break;
    case 'provider/antigravity/control/operation/get':
      fields = { conversationId: uuidRule, opId: uuidRule, action: optional(choice('send_model', 'respond', 'stop')) };
      break;
    case 'provider/claude/create':
      fields = {
        opId: uuidRule, projectId: text(200), text: text(32_000), permissionMode: claudePermissionMode,
        model: optional(text(160)), effort: claudeEffort, runtimeKey: optional(text(160)),
      };
      break;
    case 'provider/claude/desktop':
      fields = { conversationId: uuidRule, opId: uuidRule, runtimeKey: text(160), desktopBinding: text(64), enabled: boolean };
      break;
    case 'provider/claude/send':
      if (params.appendTo !== undefined && (params.desktopBinding === undefined || params.runtimeKey === undefined))
        throw new MobileRpcPolicyError();
      fields = {
        conversationId: uuidRule, opId: uuidRule, text: text(32_000), permissionMode: claudePermissionMode,
        desktopBinding: optional(text(64)), appendTo: optional(uuidRule), images: optional(list(value => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
          const row = value as Params;
          return Object.keys(row).length === 2 && choice('image/png', 'image/jpeg', 'image/webp')(row.mimeType) &&
            text(900_000)(row.data);
        }, 8)),
        model: optional(text(160)), effort: claudeEffort, handoffConfirmed: optional(boolean), runtimeKey: optional(text(160)),
      };
      break;
    case 'provider/claude/stop':
      fields = { conversationId: uuidRule, opId: uuidRule, runtimeKey: optional(text(160)),
        desktopBinding: optional(text(64)), desktopTurn: optional(uuidRule), cliTurn: optional(uuidRule) };
      break;
    case 'provider/claude/release':
      fields = { conversationId: uuidRule, opId: uuidRule, runtimeKey: optional(text(160)) };
      break;
    case 'provider/claude/respond':
      fields = {
        conversationId: uuidRule, opId: uuidRule, requestId: text(256), allow: boolean,
        desktopBinding: optional(text(64)), desktopTurn: optional(uuidRule), cliTurn: optional(uuidRule),
        answers: optional(claudeAnswersRule), runtimeKey: optional(text(160)),
      };
      break;
    case 'provider/claude/operation/get':
      fields = { opId: uuidRule };
      break;
    // getConversationSummary has legacy path-based variants and no current phone
    // caller. Files/config/credentials and unknown future methods remain denied.
    default: throw new MobileRpcPolicyError();
  }
  // Permission profiles and approval/sandbox policies are selected on the host.
  // A mobile speed override applies to a single new turn. Never change global or thread settings.
  if (!matches(params, fields)) throw new MobileRpcPolicyError();
  if (method === 'turn/start' && params.serviceTierForTurn !== undefined) {
    const check = (rows: readonly unknown[]) => {
      if (!rows.some(row => record(row) && offersFast(row) &&
          (params.model == null || (row.model ?? row.id) === params.model))) {
        throw new MobileRpcPolicyError('当前模型未开放快速模式，请刷新列表或选择跟随桌面。消息没有发出。');
      }
      if (typeof params.effort === 'string' && !legacyEffort(params.effort)) {
        assertEffortAvailable(rows, params.model, params.effort);
      }
    };
    const cached = reader?.cachedModels?.();
    if (cached) return check(cached);
    if (!reader) throw new MobileRpcPolicyError();
    return withReadDeadline(reader.models()).then(snapshot => check(snapshot.data), () => {
      throw new MobileRpcPolicyError('无法核对模型速度，消息没有发出。请刷新模型列表。');
    });
  }
  if ((method === 'turn/start' || method === 'thread/start' || method === 'thread/settings/update') &&
      typeof params.effort === 'string' && !legacyEffort(params.effort)) {
    return checkEffort(params.model, params.effort, reader);
  }
}

/** Only use after validateMobileRpc; filesystem authorization remains asynchronous. */
export function mobileRpcDirectories(_method: string, value: unknown): string[] {
  if (!record(value)) return [];
  return [...(typeof value.cwd === 'string' ? [value.cwd] : []), ...(Array.isArray(value.cwds) ? value.cwds as string[] : [])];
}
