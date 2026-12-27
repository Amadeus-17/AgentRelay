import type { AgentId } from '../types';
import { toButlerPinned, type ButlerPinnedPayload } from './companion-settings';

export interface ButlerCapabilities {
  viewId: boolean;
  splitContext: boolean;
  verifyTarget: boolean;
  errorCodes: boolean;
  blockers: boolean;
  brief: boolean;
  localStatus: boolean;
}

export interface ButlerStatusResponse {
  available: boolean;
  reason?: string;
  protocolVersion?: number;
  capabilities?: Partial<ButlerCapabilities>;
}

export interface NegotiatedButlerCapabilities {
  available: boolean;
  reason?: string;
  protocolVersion: number;
  isV2: boolean;
  canModel: boolean;
  canLocalStatus: boolean;
  capabilities: ButlerCapabilities;
}

export type ButlerIntentHint =
  | { kind: 'status'; agent?: AgentId; filter?: string }
  | { kind: 'brief'; agent?: AgentId; filter?: string }
  | { kind: 'read'; target: ButlerPinnedPayload };

export interface ButlerOpenedFromPayload extends ButlerPinnedPayload {
  fresh: boolean;
}

export interface ButlerVerifyTarget extends ButlerPinnedPayload {
  workspace?: string;
  revision?: string;
}

export interface ButlerVerifyResponse {
  ok: boolean;
  reason?: string;
  target?: {
    agent: AgentId;
    id: string;
    title: string;
    project?: string;
    updatedAt: number;
    state: 'running' | 'idle' | 'waiting' | 'error' | 'unknown';
    scope?: string;
    workspace?: string;
  };
  missing?: string[];
}

export type ButlerThreadRefLike = {
  agent: AgentId;
  id: string;
  ref?: { provider?: AgentId; conversationId?: string; scope?: string };
};

export interface ButlerOpenedFromState<T extends ButlerThreadRefLike = ButlerThreadRefLike> {
  row: T;
  fresh: boolean;
}

const EMPTY_CAPABILITIES: ButlerCapabilities = {
  viewId: false,
  splitContext: false,
  verifyTarget: false,
  errorCodes: false,
  blockers: false,
  brief: false,
  localStatus: false,
};

export function negotiateButlerCapabilities(status?: ButlerStatusResponse | null): NegotiatedButlerCapabilities {
  if (!status) {
    return {
      available: false,
      protocolVersion: 1,
      isV2: false,
      canModel: false,
      canLocalStatus: false,
      capabilities: { ...EMPTY_CAPABILITIES },
    };
  }
  const version = typeof status.protocolVersion === 'number' && Number.isFinite(status.protocolVersion)
    ? status.protocolVersion
    : 1;
  const disabled = status.available !== true && status.reason === 'disabled';
  const isV2 = version >= 2 && !disabled;
  const raw = isV2 ? status.capabilities : undefined;
  const capabilities: ButlerCapabilities = isV2
    ? {
        viewId: raw?.viewId === true,
        splitContext: raw?.splitContext === true,
        verifyTarget: raw?.verifyTarget === true,
        errorCodes: raw?.errorCodes === true,
        blockers: raw?.blockers === true,
        brief: raw?.brief === true && status.available === true,
        localStatus: raw?.localStatus === true,
      }
    : { ...EMPTY_CAPABILITIES };

  const canModel = status.available === true;
  const canLocalStatus = !disabled && (canModel || (isV2 && capabilities.localStatus));

  return {
    available: status.available === true,
    ...(status.reason ? { reason: status.reason } : {}),
    protocolVersion: isV2 ? version : 1,
    isV2,
    canModel,
    canLocalStatus,
    capabilities,
  };
}

export function toButlerOpenedFrom(
  openedFrom?: ButlerOpenedFromState | null,
): ButlerOpenedFromPayload | undefined {
  if (!openedFrom?.row) return undefined;
  const base = toButlerPinned(openedFrom.row);
  if (!base) return undefined;
  return { ...base, fresh: Boolean(openedFrom.fresh) };
}

export interface BuildButlerAskPayloadInput {
  gateway: string;
  text: string;
  style: string;
  previous: string[];
  images?: Array<{ data: string; mimeType: string }>;
  openedFrom?: ButlerOpenedFromState | null;
  explicitPin?: ButlerThreadRefLike | null;
  activeViewId?: string;
  intentHint?: ButlerIntentHint;
  negotiated: NegotiatedButlerCapabilities;
}

export interface ButlerAskPayload {
  gateway: string;
  text: string;
  style: string;
  previous: string[];
  images?: Array<{ data: string; mimeType: string }>;
  openedFrom?: ButlerOpenedFromPayload;
  explicitPin?: ButlerPinnedPayload;
  pinned?: ButlerPinnedPayload;
  activeViewId?: string;
  intentHint?: ButlerIntentHint;
}

export function buildButlerAskPayload(input: BuildButlerAskPayloadInput): ButlerAskPayload {
  const { negotiated } = input;
  const payload: ButlerAskPayload = {
    gateway: input.gateway,
    text: input.text,
    style: input.style,
    previous: input.previous,
    ...(input.images?.length ? { images: input.images } : {}),
  };

  if (negotiated.isV2) {
    if (negotiated.capabilities.splitContext) {
      const openedFrom = toButlerOpenedFrom(input.openedFrom);
      const explicitPin = toButlerPinned(input.explicitPin);
      if (openedFrom) payload.openedFrom = openedFrom;
      if (explicitPin) payload.explicitPin = explicitPin;
    } else {
      // Defensive fallback if a V2 gateway disabled splitContext: never auto-send openedFrom as pinned.
      const explicitPin = toButlerPinned(input.explicitPin);
      if (explicitPin) payload.pinned = explicitPin;
    }

    if (negotiated.capabilities.viewId && input.activeViewId) {
      payload.activeViewId = input.activeViewId;
    }

    if (input.intentHint) {
      const allowed =
        input.intentHint.kind === 'status' ||
        input.intentHint.kind === 'read' ||
        (input.intentHint.kind === 'brief' && negotiated.capabilities.brief);
      if (allowed) {
        payload.intentHint = input.intentHint;
      }
    }
  } else {
    // New Mobile + Old Gateway:
    // NEVER auto-send openedFrom as legacy pinned (prevents cross-thread hijack).
    // ONLY send legacy pinned when user manually set explicitPin.
    const explicitPin = toButlerPinned(input.explicitPin);
    if (explicitPin) payload.pinned = explicitPin;
  }

  return payload;
}

export interface ActiveViewIdGuard {
  kind: 'reply' | 'draft' | 'sync' | 'error';
  viewId?: string;
  sourceCount: number;
  isOpen: boolean;
  epochMatches: boolean;
  originMatches: boolean;
}

export function shouldApplyActiveViewId(guard: ActiveViewIdGuard): boolean {
  return (
    guard.kind === 'reply' &&
    typeof guard.viewId === 'string' &&
    guard.viewId.trim().length > 0 &&
    guard.sourceCount > 0 &&
    guard.isOpen &&
    guard.epochMatches &&
    guard.originMatches
  );
}

const BOUNDED_BUTLER_ERROR_HINTS: Record<string, string> = {
  auth_required: '电脑端管家模型登录已失效，请在电脑检查 WorkBuddy / DSH 登录状态（不影响手机配对）。',
  quota_exceeded: '管家模型额度暂不可用或已达上限，请稍后再试或切换电脑端模型账号。',
  timeout: '管家思考超时，请缩小查询范围或稍后重试（未自动重发）。',
  dsh_missing: '电脑未检测到 DeepSeek Harness 模型组件，仅本机任务状态可用；请在电脑安装并登录 WorkBuddy。',
  missing: '电脑未检测到 DeepSeek Harness 模型组件，仅本机任务状态可用；请在电脑安装并登录 WorkBuddy。',
  disabled: '这台电脑已关闭管家。',
  text_too_long: '提问正文过长，请精简文字后再发（非图片大小限制）。',
  context_too_long: '管家对话上下文过长，建议在「角色」中清空本次管家对话后重试。',
  images_too_large: '所选图片体积过大，请少选几张或裁剪后再试。',
  payload_too_large: '本次请求整体体积过大，请精简文字、清空上下文或减少附图后再试。',
  bad_format: '管家回复格式异常，请换一种说法重试。',
  invalid_reply: '管家回复格式异常，请换一种说法重试。',
  unavailable: '电脑端管家模型暂时不可用，请稍后重试。',
  model_failed: '电脑端管家模型暂时不可用，请稍后重试。',
  vision_failed: '电脑端看图服务暂时不可用，请稍后重试或去掉附图再问。',
  busy: '上一条提问还在处理，请等待片刻后再发。',
  cancelled: '本次提问已取消，管家没有自动重试。',
  network_error: '电脑连接暂时中断，管家未自动重发提问；网络恢复后请手动重试。',
  backgrounded: '应用切入后台导致本次请求中断，回到前台后请手动重试。',
  gateway_changed: '已切换电脑网关，旧请求已作废，请重新提问。',
  pin_mismatch: '电脑证书指纹不匹配，请在设置中核对配对身份。',
  expired: '配对会话已失效，请在设置中重新连接电脑。',
  unpaired: '尚未配对电脑网关，请先完成扫码配对。',
  unauthorized: '配对会话已失效，请在设置中重新连接电脑。',
  invalid_input: '提问内容或参数无效，请检查文字与图片后重试。',
  gateway_unsupported: '当前电脑网关版本较旧，暂不支持此管家能力，请升级电脑端 AgentRelay。',
  response_too_large: '管家返回内容过长，请缩小查询范围后重试。',
};

export function extractButlerErrorCode(error: unknown): string | undefined {
  if (!error) return undefined;
  if (typeof error === 'object') {
    const obj = error as { code?: unknown; data?: { code?: unknown } };
    const direct = typeof obj.code === 'string' ? obj.code.trim().toLowerCase() : '';
    if (direct && direct in BOUNDED_BUTLER_ERROR_HINTS) return direct;
    const nested = typeof obj.data?.code === 'string' ? obj.data.code.trim().toLowerCase() : '';
    if (nested && nested in BOUNDED_BUTLER_ERROR_HINTS) return nested;
    const msg = typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message.trim().toLowerCase()
      : '';
    if (msg && msg in BOUNDED_BUTLER_ERROR_HINTS) return msg;
  } else if (typeof error === 'string') {
    const normalized = error.trim().toLowerCase();
    if (normalized in BOUNDED_BUTLER_ERROR_HINTS) return normalized;
  }
  return undefined;
}

export function formatButlerError(error: unknown, fallback = '没有收到回复，请稍后再试。'): string {
  const code = extractButlerErrorCode(error);
  if (code) return BOUNDED_BUTLER_ERROR_HINTS[code];
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    const msg = (error as { message: string }).message.trim();
    if (msg) return msg;
  }
  return fallback;
}
