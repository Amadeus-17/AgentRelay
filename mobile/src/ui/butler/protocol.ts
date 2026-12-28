import type { AgentId } from '../types';
import { toButlerPinned, type ButlerPinnedPayload } from './companion-settings';

export const BUTLER_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,36}$/;

const VALID_AGENTS = new Set<string>(['codex', 'claude', 'antigravity']);
const VALID_MEMORY_ALIAS_ACTIONS = new Set<string>(['set_primary', 'add', 'remove']);
const VALID_MEMORY_FACT_ACTIONS = new Set<string>(['add', 'update', 'remove']);
const VALID_MEMORY_FACT_CATEGORIES = new Set<string>(['preference', 'focus', 'fact']);
const VALID_MEMORY_CLEAR_SCOPES = new Set<string>(['all', 'dossiers', 'facts', 'aliases']);
const VALID_WATCH_TRIGGERS = new Set<string>([
  'completed',
  'background_finished',
  'waiting',
  'failed',
  'disconnected',
]);
const VALID_NEEDS_ME_CATEGORIES = new Set<string>([
  'approval',
  'missing_info',
  'decision',
  'failed',
  'disconnected',
]);

export type ButlerWatchTrigger =
  | 'completed'
  | 'background_finished'
  | 'waiting'
  | 'failed'
  | 'disconnected';

export const DEFAULT_BUTLER_WATCH_TRIGGERS: readonly ButlerWatchTrigger[] = [
  'completed',
  'background_finished',
  'waiting',
  'failed',
  'disconnected',
];

export type ButlerLifecycleState =
  | 'queued_local'
  | 'queued_remote'
  | 'accepted'
  | 'running'
  | 'needs_me'
  | 'completed'
  | 'failed'
  | 'disconnected';

export const BUTLER_LIFECYCLE_LABELS: Record<ButlerLifecycleState, string> = {
  queued_local: '手机待发',
  queued_remote: '电脑排队',
  accepted: '已接收 · 等待开始',
  running: '执行中',
  needs_me: '需要我',
  completed: '已完成',
  failed: '失败',
  disconnected: '失联 · 未自动重发',
};

export type ButlerAmbiguousCandidateStatus = 'online' | 'offline' | 'unverifiable';

export interface ButlerAmbiguousCandidate {
  bindingId?: string;
  alias: string;
  project: string;
  agent: AgentId;
  threadId: string;
  status: ButlerAmbiguousCandidateStatus;
  reason?: string;
}

export type ButlerNeedsMeCategory =
  | 'approval'
  | 'missing_info'
  | 'decision'
  | 'failed'
  | 'disconnected';

export const BUTLER_NEEDS_ME_CATEGORY_LABELS: Record<ButlerNeedsMeCategory, string> = {
  approval: '审批',
  missing_info: '缺信息',
  decision: '选方案',
  failed: '失败',
  disconnected: '失联',
};

export interface ButlerCapabilities {
  viewId: boolean;
  splitContext: boolean;
  verifyTarget: boolean;
  errorCodes: boolean;
  blockers: boolean;
  brief: boolean;
  localStatus: boolean;
  memory: boolean;
  bindings: boolean;
  progress: boolean;
  radar: boolean;
  watch: boolean;
  tasks: boolean;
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
  isV3: boolean;
  canModel: boolean;
  canLocalStatus: boolean;
  canMemory: boolean;
  canBindings: boolean;
  canProgress: boolean;
  canRadar: boolean;
  canWatch: boolean;
  canTasks: boolean;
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

export interface ButlerSourceLike {
  agent: AgentId;
  id: string;
  title: string;
  project?: string;
  updatedAt: number;
  state: 'running' | 'idle' | 'waiting' | 'error' | 'unknown';
  scope?: string;
  workspace?: string;
  backgroundRunning?: boolean;
  backgroundState?: 'active' | 'stale';
}

export type ButlerMemoryAliasAction = 'set_primary' | 'add' | 'remove';

export interface ButlerMemoryAliasPayload {
  action: ButlerMemoryAliasAction;
  alias?: string;
  project?: string;
  target?: ButlerVerifyTarget;
  id?: string;
}

export type ButlerMemoryFactAction = 'add' | 'update' | 'remove';
export type ButlerMemoryFactCategory = 'preference' | 'focus' | 'fact';

export interface ButlerMemoryFactPayload {
  action: ButlerMemoryFactAction;
  id?: string;
  category?: ButlerMemoryFactCategory;
  key?: string;
  value?: string;
}

export type ButlerMemoryClearScope = 'all' | 'dossiers' | 'facts' | 'aliases';

export interface ButlerMemoryBinding {
  id: string;
  alias: string;
  project?: string;
  role: 'primary' | 'secondary';
  agent: AgentId;
  threadId: string;
  scope?: string;
  workspace?: string;
  title?: string;
  staleReason?: string;
  provenance?: string;
  confirmedAt?: number;
  lastVerifiedAt?: number;
}

export interface ButlerMemoryFact {
  id: string;
  category: ButlerMemoryFactCategory;
  key: string;
  value: string;
  provenance?: string;
  updatedAt?: number;
}

export interface ButlerIndexStats {
  indexedThreads: number;
  totalThreads: number;
  chunks?: number;
  dossiers?: number;
  unsyncedCount?: number;
  unsyncedScope?: string;
  lastCrawledAt?: number;
  dbBytes?: number;
}

export interface ButlerMemorySnapshot {
  bindings: ButlerMemoryBinding[];
  facts: ButlerMemoryFact[];
  indexStats: ButlerIndexStats;
}

export interface ButlerMemoryMutationResponse {
  ok?: boolean;
  reason?: string;
  binding?: unknown;
  bindings?: unknown[];
  fact?: unknown;
  facts?: unknown[];
  scope?: ButlerMemoryClearScope;
}

export interface ButlerBindingSuggestion {
  alias?: string;
  project?: string;
  target?: ButlerSourceLike;
  candidates?: ButlerSourceLike[];
}

export interface NormalizedButlerBindingSuggestion {
  alias: string;
  project?: string;
  candidates: ButlerSourceLike[];
}

export interface ButlerMemoryConfirm {
  kind?: string;
  mode?: string;
  action?: string;
  category?: string;
  key?: string;
  value?: string;
  alias?: string;
  project?: string;
  target?: ButlerVerifyTarget & { title?: string };
  label?: string;
  summary?: string;
  prompt?: string;
}

export type NormalizedButlerMemoryConfirm =
  | {
      kind: 'fact';
      category: ButlerMemoryFactCategory;
      key: string;
      value: string;
      summary: string;
    }
  | {
      kind: 'alias';
      action: 'set_primary' | 'add';
      alias: string;
      project?: string;
      target: ButlerVerifyTarget;
      targetTitle?: string;
      summary: string;
    };

export interface ButlerProgressFrame {
  type: 'butler.progress';
  requestId: string;
  stage: string;
  label: string;
  count?: number;
  matchedTitle?: string;
  elapsedMs?: number;
}

export interface ButlerRadarItem {
  id: string;
  taskId?: string;
  watchId?: string;
  agent: AgentId;
  threadId: string;
  scope?: string;
  workspace?: string;
  project?: string;
  title: string;
  group: 'needs_me' | 'in_progress' | 'completed';
  lifecycleState: ButlerLifecycleState;
  deliveryPhase?: string;
  needsMeCategory?: ButlerNeedsMeCategory;
  safeLabel?: string;
  snippet?: string;
  lastSteerPreview?: string;
  updatedAt: number;
  lastVerifiedAt?: number;
  isLivePending: boolean;
  watchEnabled: boolean;
  muted: boolean;
  mutedUntilMs?: number;
  acked: boolean;
  alertKey?: string;
  runId?: string;
  lastOpId?: string;
}

export interface ButlerRadarDigest {
  needsMeCount: number;
  inProgressCount: number;
  completedCount: number;
  summaryLine: string;
}

export interface ButlerRadarSnapshot {
  generatedAt: number;
  lastVerifiedAt: number;
  digest: ButlerRadarDigest;
  groups: {
    needs_me: ButlerRadarItem[];
    in_progress: ButlerRadarItem[];
    completed: ButlerRadarItem[];
  };
  activeWatchCount: number;
  maxWatches: number;
  missing?: string[];
}

export interface ButlerTaskSummary {
  taskId: string;
  watchId: string;
  agent: AgentId;
  threadId: string;
  scope?: string;
  workspace?: string;
  project?: string;
  title: string;
  origin?: 'existing_thread' | 'butler_followup' | 'watch_only';
  runId?: string;
  lastOpId?: string;
  deliveryPhase?: string;
  lifecycleState: ButlerLifecycleState;
  watchEnabled: boolean;
  watchTriggers: ButlerWatchTrigger[];
  watchNote?: string;
  watchExpiresAtMs?: number;
  muted: boolean;
  mutedUntilMs?: number;
  lastSteerPreview?: string;
  lastVerifiedAt?: number;
  updatedAt: number;
  cancelledAtMs?: number;
}

export interface ButlerWatchPayload {
  target: ButlerVerifyTarget;
  triggers?: ButlerWatchTrigger[];
  note?: string;
  taskId?: string;
  opId?: string;
}

export interface ButlerWatchRemovePayload {
  watchId?: string;
  target?: ButlerPinnedPayload;
}

export interface ButlerWatchAckPayload {
  watchId?: string;
  target?: ButlerPinnedPayload;
  alertKey?: string;
}

export interface ButlerWatchMutePayload {
  watchId?: string;
  target?: ButlerPinnedPayload;
  muted?: boolean;
  ttlMs?: number;
}

export interface ButlerTaskCancelPayload {
  taskId: string;
  reason?: string;
}

export interface ButlerWatchMutationResponse {
  ok?: boolean;
  reason?: string;
  watchId?: string;
  taskId?: string;
  task?: unknown;
  watch?: unknown;
  muted?: boolean;
  mutedUntilMs?: number;
  watchEnabled?: boolean;
  activeWatchCount?: number;
}

export interface ButlerWatchSuggestion {
  target?: ButlerSourceLike | null;
  candidates?: ButlerSourceLike[];
  taskId?: string;
  opId?: string;
  triggers?: ButlerWatchTrigger[];
  note?: string;
  summary?: string;
  label?: string;
}

export interface NormalizedButlerWatchSuggestion {
  target: ButlerSourceLike | null;
  candidates: ButlerSourceLike[];
  taskId?: string;
  opId?: string;
  triggers: ButlerWatchTrigger[];
  note?: string;
  summary: string;
}

export type ButlerWatchFrame =
  | {
      type: 'butler.watch.event';
      watchId?: string;
      taskId?: string;
      agent: AgentId;
      threadId: string;
      scope?: string;
      workspace?: string;
      project?: string;
      title?: string;
      reportKind: string;
      trigger?: string;
      canonicalKind?: string;
      lifecycleState?: ButlerLifecycleState;
      deliveryPhase?: string;
      needsMeCategory?: ButlerNeedsMeCategory;
      safeLabel?: string;
      snippet?: string;
      lastSteerPreview?: string;
      alertKey?: string;
      runId?: string;
      opId?: string;
      cleared?: boolean;
      notify: boolean;
      watchEnabled?: boolean;
      muted?: boolean;
      mutedUntilMs?: number;
      updatedAt: number;
    }
  | {
      type: 'butler.watch.snapshot';
      watches: ButlerTaskSummary[];
      generatedAt: number;
    }
  | {
      type: 'butler.watch.muted';
      watchId?: string;
      taskId?: string;
      agent?: AgentId;
      threadId?: string;
      scope?: string;
      muted: boolean;
      mutedUntilMs?: number;
      watchEnabled?: boolean;
      removed?: boolean;
    };

const EMPTY_CAPABILITIES: ButlerCapabilities = {
  viewId: false,
  splitContext: false,
  verifyTarget: false,
  errorCodes: false,
  blockers: false,
  brief: false,
  localStatus: false,
  memory: false,
  bindings: false,
  progress: false,
  radar: false,
  watch: false,
  tasks: false,
};

export function isValidButlerRequestId(value: unknown): value is string {
  return typeof value === 'string' && BUTLER_REQUEST_ID_RE.test(value);
}

export function createButlerRequestId(): string {
  let raw = '';
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      raw = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    }
  } catch {
    /* fallback below */
  }
  if (!raw) {
    raw = Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }
  const id = ('req_' + raw.replace(/[^A-Za-z0-9_-]/g, '')).slice(0, 28);
  return id.length >= 8 ? id : (id + '00000000').slice(0, 12);
}

export function negotiateButlerCapabilities(status?: ButlerStatusResponse | null): NegotiatedButlerCapabilities {
  if (!status) {
    return {
      available: false,
      protocolVersion: 1,
      isV2: false,
      isV3: false,
      canModel: false,
      canLocalStatus: false,
      canMemory: false,
      canBindings: false,
      canProgress: false,
      canRadar: false,
      canWatch: false,
      canTasks: false,
      capabilities: { ...EMPTY_CAPABILITIES },
    };
  }
  const version = typeof status.protocolVersion === 'number' && Number.isFinite(status.protocolVersion)
    ? status.protocolVersion
    : 1;
  const disabled = status.available !== true && status.reason === 'disabled';
  const isV2 = version >= 2 && !disabled;
  const isV3 = version >= 3 && !disabled;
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
        memory: isV3 && raw?.memory === true,
        bindings: isV3 && raw?.bindings === true,
        progress: isV3 && raw?.progress === true,
        radar: isV3 && raw?.radar === true,
        watch: isV3 && raw?.watch === true,
        tasks: isV3 && raw?.tasks === true,
      }
    : { ...EMPTY_CAPABILITIES };

  const canModel = status.available === true;
  const canLocalStatus = !disabled && (canModel || (isV2 && capabilities.localStatus));
  const canMemory = isV3 && capabilities.memory;
  const canBindings = isV3 && capabilities.bindings;
  const canProgress = isV3 && capabilities.progress;
  const canRadar = isV3 && capabilities.radar;
  const canWatch = isV3 && capabilities.watch;
  const canTasks = isV3 && capabilities.tasks;

  return {
    available: status.available === true,
    ...(status.reason ? { reason: status.reason } : {}),
    protocolVersion: isV2 ? version : 1,
    isV2,
    isV3,
    canModel,
    canLocalStatus,
    canMemory,
    canBindings,
    canProgress,
    canRadar,
    canWatch,
    canTasks,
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
  requestId?: string;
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
  requestId?: string;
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

    if (negotiated.isV3 && negotiated.capabilities.progress && isValidButlerRequestId(input.requestId)) {
      payload.requestId = input.requestId;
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

function cleanString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function cleanVerifyTarget(raw: unknown): ButlerVerifyTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const agent = typeof obj.agent === 'string' && VALID_AGENTS.has(obj.agent) ? (obj.agent as AgentId) : undefined;
  const id = cleanString(obj.id ?? obj.threadId ?? obj.thread_id, 180);
  if (!agent || !id) return undefined;
  const scope = typeof obj.scope === 'string' && obj.scope.length <= 512 ? obj.scope : undefined;
  const workspace = cleanString(obj.workspace ?? obj.cwd, 200);
  const revision = typeof obj.revision === 'string' && obj.revision.length <= 120
    ? obj.revision
    : typeof obj.revision === 'number' && Number.isFinite(obj.revision)
      ? String(obj.revision)
      : undefined;
  return {
    agent,
    id,
    ...(scope !== undefined ? { scope } : {}),
    ...(workspace ? { workspace } : {}),
    ...(revision !== undefined ? { revision } : {}),
  };
}

function cleanSourceLike(raw: unknown): ButlerSourceLike | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const agent = typeof obj.agent === 'string' && VALID_AGENTS.has(obj.agent) ? (obj.agent as AgentId) : undefined;
  const id = cleanString(obj.id ?? obj.threadId ?? obj.thread_id, 180);
  if (!agent || !id) return undefined;
  const title = cleanString(obj.title, 200) ?? id;
  const project = cleanString(obj.project, 120);
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
  const rawState = obj.state;
  const state: ButlerSourceLike['state'] =
    rawState === 'running' || rawState === 'idle' || rawState === 'waiting' || rawState === 'error' || rawState === 'unknown'
      ? rawState
      : 'unknown';
  const scope = typeof obj.scope === 'string' && obj.scope.length <= 512 ? obj.scope : undefined;
  const workspace = cleanString(obj.workspace ?? obj.cwd, 200);
  return {
    agent,
    id,
    title,
    ...(project ? { project } : {}),
    updatedAt,
    state,
    ...(scope !== undefined ? { scope } : {}),
    ...(workspace ? { workspace } : {}),
    ...(typeof obj.backgroundRunning === 'boolean' ? { backgroundRunning: obj.backgroundRunning } : {}),
    ...(obj.backgroundState === 'active' || obj.backgroundState === 'stale' ? { backgroundState: obj.backgroundState } : {}),
  };
}

export function buildButlerMemoryAliasPayload(input: ButlerMemoryAliasPayload): ButlerMemoryAliasPayload {
  if (!VALID_MEMORY_ALIAS_ACTIONS.has(input.action)) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  const id = cleanString(input.id, 180);
  const alias = cleanString(input.alias, 120);
  const project = cleanString(input.project, 120);
  const target = input.target ? cleanVerifyTarget(input.target) : undefined;

  if (input.action === 'remove') {
    if (!id && !alias) {
      throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
    }
    return {
      action: 'remove',
      ...(id ? { id } : {}),
      ...(alias ? { alias } : {}),
      ...(project ? { project } : {}),
      ...(target ? { target } : {}),
    };
  }
  if (!alias || !target) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  return {
    action: input.action,
    alias,
    ...(project ? { project } : {}),
    target,
    ...(id ? { id } : {}),
  };
}

export function buildButlerMemoryFactPayload(input: ButlerMemoryFactPayload): ButlerMemoryFactPayload {
  if (!VALID_MEMORY_FACT_ACTIONS.has(input.action)) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  const id = cleanString(input.id, 180);
  const key = cleanString(input.key, 120);
  const value = cleanString(input.value, 400);
  let category: ButlerMemoryFactCategory | undefined;
  if (input.category !== undefined) {
    if (!VALID_MEMORY_FACT_CATEGORIES.has(input.category)) {
      throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
    }
    category = input.category;
  }

  if (input.action === 'remove') {
    if (!id && !(category && key)) {
      throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
    }
    return {
      action: 'remove',
      ...(id ? { id } : {}),
      ...(category ? { category } : {}),
      ...(key ? { key } : {}),
    };
  }

  if (!category || !key || !value) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  if (input.action === 'update' && !id) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  return {
    action: input.action,
    ...(id ? { id } : {}),
    category,
    key,
    value,
  };
}

export function buildButlerMemoryClearPayload(scope: ButlerMemoryClearScope): { scope: ButlerMemoryClearScope } {
  if (!VALID_MEMORY_CLEAR_SCOPES.has(scope)) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  return { scope };
}

export function parseButlerProgressFrame(raw: unknown): ButlerProgressFrame | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > 64 * 1024 || !raw.includes('butler.progress')) return null;
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  if (rec.type !== 'butler.progress') return null;
  if (!isValidButlerRequestId(rec.requestId)) return null;
  const stage = cleanString(rec.stage, 48) ?? 'working';
  const label = cleanString(rec.label, 120) ?? '';
  const count = typeof rec.count === 'number' && Number.isFinite(rec.count) && rec.count >= 0
    ? Math.floor(rec.count)
    : undefined;
  const matchedTitle = cleanString(rec.matchedTitle, 120);
  const elapsedMs = typeof rec.elapsedMs === 'number' && Number.isFinite(rec.elapsedMs) && rec.elapsedMs >= 0
    ? Math.round(rec.elapsedMs)
    : undefined;
  return {
    type: 'butler.progress',
    requestId: rec.requestId,
    stage,
    label,
    ...(count !== undefined ? { count } : {}),
    ...(matchedTitle ? { matchedTitle } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  };
}

export function matchesActiveButlerProgress(
  frame: ButlerProgressFrame | null | undefined,
  activeRequestId: string | undefined,
): boolean {
  return Boolean(frame && activeRequestId && frame.requestId === activeRequestId);
}

export function formatButlerProgressStep(frame: ButlerProgressFrame): string {
  if (frame.label) return frame.label;
  if (frame.matchedTitle) return `命中 ${frame.matchedTitle}`;
  if (frame.count !== undefined && frame.stage.includes('recall')) return `已检索 ${frame.count} 条线程`;
  switch (frame.stage) {
    case 'binding':
    case 'fast_path':
      return '核对主线程绑定';
    case 'recall':
    case 'search':
      return '正在检索线程';
    case 'fetch':
    case 'history':
      return '正在读取最新记录';
    case 'summarize':
    case 'model':
      return '正在整理…';
    case 'sync':
      return '正在同步索引';
    default:
      return '正在处理…';
  }
}

export function normalizeButlerUnsyncedScope(raw: unknown): string | undefined {
  if (typeof raw === 'string') return cleanString(raw, 240);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const direct = cleanString(obj.summary ?? obj.label ?? obj.text ?? obj.message, 240);
    if (direct) return direct;
    const count = typeof obj.count === 'number' && Number.isFinite(obj.count) && obj.count > 0
      ? Math.floor(obj.count)
      : typeof obj.threads === 'number' && Number.isFinite(obj.threads) && obj.threads > 0
        ? Math.floor(obj.threads)
        : undefined;
    if (count) return `仍有 ${count} 条会话未完成深度索引`;
  }
  return undefined;
}

export function normalizeButlerUnverifiedNotice(raw: unknown): string | undefined {
  if (typeof raw === 'string') return cleanString(raw, 300);
  if (raw === true) {
    return '当前仅命中相关讨论或历史记录，项目主线程尚未确认，最新执行进度未核实。';
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    return cleanString(obj.message ?? obj.text ?? obj.summary, 300);
  }
  return undefined;
}

export function normalizeButlerAmbiguousCandidates(raw: unknown): ButlerAmbiguousCandidate[] {
  if (!Array.isArray(raw)) return [];
  const out: ButlerAmbiguousCandidate[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const agentRaw = obj.agent ?? obj.provider;
    if (typeof agentRaw !== 'string' || !VALID_AGENTS.has(agentRaw)) continue;
    const agent = agentRaw as AgentId;
    const threadId = cleanString(obj.threadId ?? obj.thread_id ?? obj.id, 180);
    if (!threadId) continue;
    const bindingId = cleanString(obj.bindingId ?? obj.binding_id, 180);
    const alias = cleanString(obj.alias ?? obj.aliasDisplay ?? obj.alias_display, 120) ?? '';
    const project = cleanString(obj.project ?? obj.projectDisplay ?? obj.project_display ?? obj.title, 120) ?? '';
    const reason = cleanString(obj.reason, 120);
    const rawStatus = cleanString(obj.status, 32)?.toLowerCase();
    let status: ButlerAmbiguousCandidateStatus | undefined;
    if (rawStatus === 'online' || rawStatus === 'offline' || rawStatus === 'unverifiable') {
      status = rawStatus;
    } else if (reason === 'provider_unavailable' || rawStatus === 'provider_unavailable') {
      status = 'offline';
    } else if (reason === 'directory_unverifiable') {
      status = 'unverifiable';
    }
    if (!status) continue;
    const dedupeKey = `${agent}:${threadId}:${bindingId ?? alias}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      ...(bindingId ? { bindingId } : {}),
      alias,
      project,
      agent,
      threadId,
      status,
      ...(reason ? { reason } : {}),
    });
    if (out.length >= 10) break;
  }
  return out;
}

export function normalizeButlerBindingSuggestion(
  raw: unknown,
  fallbackSources?: readonly ButlerSourceLike[],
): NormalizedButlerBindingSuggestion | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const alias = cleanString(obj.alias ?? obj.aliasDisplay ?? obj.alias_display, 120);
  if (!alias) return undefined;
  const project = cleanString(obj.project ?? obj.projectDisplay ?? obj.project_display, 120);
  const rawList: unknown[] = [];
  if (Array.isArray(obj.candidates)) rawList.push(...obj.candidates);
  if (obj.target) rawList.push(obj.target);
  if (!rawList.length && fallbackSources?.length) rawList.push(...fallbackSources.slice(0, 3));

  const seen = new Set<string>();
  const candidates: ButlerSourceLike[] = [];
  for (const item of rawList) {
    const clean = cleanSourceLike(item);
    if (!clean) continue;
    const key = `${clean.agent}:${clean.id}:${clean.scope ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(clean);
    if (candidates.length >= 3) break;
  }
  if (!candidates.length) return undefined;
  return {
    alias,
    ...(project ? { project } : {}),
    candidates,
  };
}

export function normalizeButlerMemoryConfirm(raw: unknown): NormalizedButlerMemoryConfirm | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const kindRaw = cleanString(obj.kind ?? obj.mode, 32)?.toLowerCase();
  const summaryOverride = cleanString(obj.summary ?? obj.label ?? obj.prompt, 240);

  if (kindRaw === 'alias' || kindRaw === 'binding' || kindRaw === 'memory_alias' || (obj.alias && obj.target)) {
    const alias = cleanString(obj.alias, 120);
    const target = cleanVerifyTarget(obj.target);
    if (!alias || !target) return undefined;
    const project = cleanString(obj.project, 120);
    const targetObj = obj.target && typeof obj.target === 'object' ? (obj.target as Record<string, unknown>) : undefined;
    const targetTitle = cleanString(targetObj?.title ?? obj.targetTitle, 160);
    const action: 'set_primary' | 'add' = obj.action === 'add' ? 'add' : 'set_primary';
    const summary = summaryOverride ?? `将「${alias}」绑定为主线程：${targetTitle ?? target.id}`;
    return {
      kind: 'alias',
      action,
      alias,
      ...(project ? { project } : {}),
      target,
      ...(targetTitle ? { targetTitle } : {}),
      summary,
    };
  }

  const rawCategory = cleanString(obj.category ?? (kindRaw !== 'fact' && kindRaw !== 'memory_fact' ? kindRaw : undefined), 32)?.toLowerCase();
  const category: ButlerMemoryFactCategory | undefined =
    rawCategory && VALID_MEMORY_FACT_CATEGORIES.has(rawCategory)
      ? (rawCategory as ButlerMemoryFactCategory)
      : kindRaw === 'fact' || kindRaw === 'memory_fact'
        ? 'fact'
        : undefined;
  if (!category) return undefined;
  const key = cleanString(obj.key, 120);
  const value = cleanString(obj.value, 400);
  if (!key || !value) return undefined;
  const summary = summaryOverride ?? `${key}：${value}`;
  return {
    kind: 'fact',
    category,
    key,
    value,
    summary,
  };
}

function normalizeMemoryBindingRow(raw: unknown): ButlerMemoryBinding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const targetObj = obj.target && typeof obj.target === 'object' ? (obj.target as Record<string, unknown>) : undefined;
  const agentRaw = obj.agent ?? targetObj?.agent;
  if (typeof agentRaw !== 'string' || !VALID_AGENTS.has(agentRaw)) return null;
  const agent = agentRaw as AgentId;
  const threadId = cleanString(obj.threadId ?? obj.thread_id ?? targetObj?.id, 180);
  const alias = cleanString(obj.alias ?? obj.aliasDisplay ?? obj.alias_display ?? obj.aliasNorm ?? obj.alias_norm, 120);
  if (!threadId || !alias) return null;
  const id = cleanString(obj.id ?? obj.bindingId ?? obj.binding_id, 180) ?? `${agent}:${threadId}:${alias}`;
  const project = cleanString(obj.project ?? obj.projectDisplay ?? obj.project_display ?? obj.projectNorm ?? obj.project_norm, 120);
  const role: 'primary' | 'secondary' = obj.role === 'secondary' ? 'secondary' : 'primary';
  const scopeRaw = obj.scope ?? targetObj?.scope;
  const scope = typeof scopeRaw === 'string' && scopeRaw.length > 0 && scopeRaw.length <= 512 ? scopeRaw : undefined;
  const workspace = cleanString(obj.workspace ?? targetObj?.workspace, 200);
  const title = cleanString(obj.title ?? obj.threadTitle ?? targetObj?.title, 200);
  const staleReason = cleanString(obj.staleReason ?? obj.stale_reason, 120);
  const provenance = cleanString(obj.provenance, 64);
  const confirmedAt = typeof (obj.confirmedAt ?? obj.confirmedAtMs ?? obj.confirmed_at_ms) === 'number'
    ? Number(obj.confirmedAt ?? obj.confirmedAtMs ?? obj.confirmed_at_ms)
    : undefined;
  const lastVerifiedAt = typeof (obj.lastVerifiedAt ?? obj.lastVerifiedMs ?? obj.last_verified_ms) === 'number'
    ? Number(obj.lastVerifiedAt ?? obj.lastVerifiedMs ?? obj.last_verified_ms)
    : undefined;
  return {
    id,
    alias,
    ...(project ? { project } : {}),
    role,
    agent,
    threadId,
    ...(scope ? { scope } : {}),
    ...(workspace ? { workspace } : {}),
    ...(title ? { title } : {}),
    ...(staleReason ? { staleReason } : {}),
    ...(provenance ? { provenance } : {}),
    ...(confirmedAt !== undefined && Number.isFinite(confirmedAt) ? { confirmedAt } : {}),
    ...(lastVerifiedAt !== undefined && Number.isFinite(lastVerifiedAt) ? { lastVerifiedAt } : {}),
  };
}

function normalizeMemoryFactRow(raw: unknown): ButlerMemoryFact | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawCat = cleanString(obj.category ?? obj.kind, 32)?.toLowerCase();
  if (!rawCat || !VALID_MEMORY_FACT_CATEGORIES.has(rawCat)) return null;
  const category = rawCat as ButlerMemoryFactCategory;

  let payloadObj: Record<string, unknown> | undefined;
  if (obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)) {
    payloadObj = obj.payload as Record<string, unknown>;
  } else if (typeof obj.payload_json === 'string') {
    try {
      const parsed = JSON.parse(obj.payload_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payloadObj = parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore */
    }
  }

  const key = cleanString(obj.key ?? payloadObj?.key ?? obj.keyNorm ?? obj.key_norm, 120);
  const value = cleanString(obj.value ?? payloadObj?.value ?? payloadObj?.text, 400);
  if (!key || !value) return null;
  const id = cleanString(obj.id, 180) ?? `${category}:${key}`;
  const provenance = cleanString(obj.provenance, 64);
  const updatedAtRaw = obj.updatedAt ?? obj.updatedAtMs ?? obj.updated_at_ms;
  const updatedAt = typeof updatedAtRaw === 'number' && Number.isFinite(updatedAtRaw) ? updatedAtRaw : undefined;
  return {
    id,
    category,
    key,
    value,
    ...(provenance ? { provenance } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function normalizeButlerMemoryResponse(raw: unknown): ButlerMemorySnapshot {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const bindingsRaw = Array.isArray(obj.bindings) ? obj.bindings : [];
  const factsRaw = Array.isArray(obj.facts) ? obj.facts : [];
  const bindings = bindingsRaw.map(normalizeMemoryBindingRow).filter((b): b is ButlerMemoryBinding => b !== null);
  const facts = factsRaw.map(normalizeMemoryFactRow).filter((f): f is ButlerMemoryFact => f !== null);

  const statsRaw = obj.indexStats && typeof obj.indexStats === 'object' && !Array.isArray(obj.indexStats)
    ? (obj.indexStats as Record<string, unknown>)
    : {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
  const indexedThreads = num(statsRaw.indexedThreads ?? statsRaw.indexed_threads ?? statsRaw.backfillDone ?? statsRaw.indexed) ?? 0;
  const totalThreads = Math.max(
    indexedThreads,
    num(statsRaw.totalThreads ?? statsRaw.total_threads ?? statsRaw.total) ?? 0,
  );
  const chunks = num(statsRaw.chunks ?? statsRaw.totalChunks ?? statsRaw.chunkCount);
  const dossiers = num(statsRaw.dossiers ?? statsRaw.dossierCount ?? statsRaw.dossiersCount);
  const unsyncedCount = num(statsRaw.unsyncedCount ?? statsRaw.pendingThreads);
  const unsyncedScope = normalizeButlerUnsyncedScope(statsRaw.unsyncedScope ?? obj.unsyncedScope);
  const lastCrawledAt = num(statsRaw.lastCrawledAt ?? statsRaw.lastCrawledMs ?? statsRaw.last_crawled_ms);
  const dbBytes = num(statsRaw.dbBytes ?? statsRaw.db_bytes);

  return {
    bindings,
    facts,
    indexStats: {
      indexedThreads,
      totalThreads,
      ...(chunks !== undefined ? { chunks } : {}),
      ...(dossiers !== undefined ? { dossiers } : {}),
      ...(unsyncedCount !== undefined ? { unsyncedCount } : {}),
      ...(unsyncedScope ? { unsyncedScope } : {}),
      ...(lastCrawledAt !== undefined ? { lastCrawledAt } : {}),
      ...(dbBytes !== undefined ? { dbBytes } : {}),
    },
  };
}

export function normalizeButlerLifecycleState(raw: unknown): ButlerLifecycleState | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toLowerCase()) {
    case 'queued_local':
    case 'submitting':
      return 'queued_local';
    case 'queued':
    case 'queued_remote':
      return 'queued_remote';
    case 'accepted':
      return 'accepted';
    case 'running':
      return 'running';
    case 'needs_me':
    case 'needs':
    case 'waiting':
      return 'needs_me';
    case 'completed':
    case 'complete':
    case 'done':
    case 'result':
    case 'background_finished':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'disconnected':
    case 'offline':
      return 'disconnected';
    default:
      return undefined;
  }
}

function cleanWatchTriggers(raw: unknown): ButlerWatchTrigger[] {
  if (!Array.isArray(raw)) return [];
  const out: ButlerWatchTrigger[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase();
    if (!VALID_WATCH_TRIGGERS.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized as ButlerWatchTrigger);
    if (out.length >= 32) break;
  }
  return out;
}

function cleanThreadRefOnly(raw: unknown): ButlerPinnedPayload | undefined {
  const full = cleanVerifyTarget(raw);
  if (!full) return undefined;
  return {
    agent: full.agent,
    id: full.id,
    ...(full.scope !== undefined ? { scope: full.scope } : {}),
  };
}

function cleanSteerPreview(raw: unknown): string | undefined {
  const s = cleanString(raw, 120);
  if (!s) return undefined;
  return s.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || undefined;
}

function parseEpochMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function buildButlerWatchPayload(input: ButlerWatchPayload): ButlerWatchPayload {
  const target = cleanVerifyTarget(input.target);
  if (!target) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  let triggers: ButlerWatchTrigger[] | undefined;
  if (input.triggers !== undefined) {
    if (!Array.isArray(input.triggers)) {
      throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
    }
    triggers = [];
    for (const item of input.triggers) {
      if (typeof item !== 'string' || !VALID_WATCH_TRIGGERS.has(item)) {
        throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
      }
      if (!triggers.includes(item as ButlerWatchTrigger)) {
        triggers.push(item as ButlerWatchTrigger);
      }
    }
  }
  const note = cleanString(input.note, 200);
  const taskId = cleanString(input.taskId, 180);
  const opId = cleanString(input.opId, 180);
  return {
    target,
    ...(triggers !== undefined ? { triggers } : {}),
    ...(note ? { note } : {}),
    ...(taskId ? { taskId } : {}),
    ...(opId ? { opId } : {}),
  };
}

export function buildButlerWatchRemovePayload(input: ButlerWatchRemovePayload): ButlerWatchRemovePayload {
  const watchId = cleanString(input.watchId, 180);
  const target = input.target ? cleanThreadRefOnly(input.target) : undefined;
  if (!watchId && !target) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  return {
    ...(watchId ? { watchId } : {}),
    ...(target ? { target } : {}),
  };
}

export function buildButlerWatchAckPayload(input: ButlerWatchAckPayload): ButlerWatchAckPayload {
  const watchId = cleanString(input.watchId, 180);
  const target = input.target ? cleanThreadRefOnly(input.target) : undefined;
  if (!watchId && !target) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  const rawAlertKey = typeof input.alertKey === 'string'
    ? input.alertKey.replace(/[\u0000-\u001f\u007f]+/g, '').trim()
    : '';
  const alertKey = rawAlertKey ? rawAlertKey.slice(0, 240) : undefined;
  return {
    ...(watchId ? { watchId } : {}),
    ...(target ? { target } : {}),
    ...(alertKey ? { alertKey } : {}),
  };
}

export function buildButlerWatchMutePayload(input: ButlerWatchMutePayload): ButlerWatchMutePayload {
  const watchId = cleanString(input.watchId, 180);
  const target = input.target ? cleanThreadRefOnly(input.target) : undefined;
  if (!watchId && !target) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  const ttlMs =
    typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs >= 0
      ? Math.floor(input.ttlMs)
      : undefined;
  return {
    ...(watchId ? { watchId } : {}),
    ...(target ? { target } : {}),
    ...(typeof input.muted === 'boolean' ? { muted: input.muted } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  };
}

export function buildButlerTaskCancelPayload(input: ButlerTaskCancelPayload): ButlerTaskCancelPayload {
  const taskId = cleanString(input.taskId, 180);
  if (!taskId) {
    throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' });
  }
  const reason = cleanString(input.reason, 120);
  return {
    taskId,
    ...(reason ? { reason } : {}),
  };
}

export function normalizeButlerWatchSuggestion(
  raw: unknown,
  fallbackSources?: readonly ButlerSourceLike[],
): NormalizedButlerWatchSuggestion | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const explicitNullTarget = obj.target === null;
  const rawTarget = explicitNullTarget ? undefined : cleanSourceLike(obj.target ?? obj.source);

  const rawCandidates: unknown[] = [];
  if (Array.isArray(obj.candidates)) rawCandidates.push(...obj.candidates);
  if (rawTarget) rawCandidates.push(rawTarget);

  const seen = new Set<string>();
  const candidates: ButlerSourceLike[] = [];
  for (const item of rawCandidates) {
    const clean = cleanSourceLike(item);
    if (!clean) continue;
    const key = `${clean.agent}:${clean.id}:${clean.scope ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(clean);
    if (candidates.length >= 5) break;
  }

  let target: ButlerSourceLike | null = rawTarget ?? null;
  if (candidates.length > 1 || explicitNullTarget) {
    target = null;
  } else if (!target && candidates.length === 0 && !explicitNullTarget && fallbackSources?.length) {
    const cleanFallback: ButlerSourceLike[] = [];
    for (const item of fallbackSources) {
      const clean = cleanSourceLike(item);
      if (!clean) continue;
      const key = `${clean.agent}:${clean.id}:${clean.scope ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cleanFallback.push(clean);
      if (cleanFallback.length >= 5) break;
    }
    if (cleanFallback.length === 1) {
      target = cleanFallback[0];
      candidates.push(cleanFallback[0]);
    } else if (cleanFallback.length > 1) {
      candidates.push(...cleanFallback);
      target = null;
    }
  }

  if (!target && candidates.length === 0) return undefined;

  const parsedTriggers = cleanWatchTriggers(obj.triggers);
  const triggers = parsedTriggers.length > 0 ? parsedTriggers : [...DEFAULT_BUTLER_WATCH_TRIGGERS];
  const taskId = target ? cleanString(obj.taskId ?? obj.task_id ?? obj.watchId, 180) : undefined;
  const opId = target ? cleanString(obj.opId ?? obj.op_id, 180) : undefined;
  const note = cleanString(obj.note, 200);
  const summary =
    cleanString(obj.summary ?? obj.label, 240) ??
    (target
      ? `盯住「${target.title}」，完成、需要处理或出错时提醒你`
      : '请选择要盯办的目标会话，完成、需要处理或出错时提醒你');
  return {
    target,
    candidates,
    ...(taskId ? { taskId } : {}),
    ...(opId ? { opId } : {}),
    triggers,
    ...(note ? { note } : {}),
    summary,
  };
}

function normalizeRadarItem(raw: unknown, fallbackGroup: ButlerRadarItem['group']): ButlerRadarItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const targetObj = obj.target && typeof obj.target === 'object' ? (obj.target as Record<string, unknown>) : undefined;
  const agentRaw = obj.agent ?? obj.provider ?? targetObj?.agent;
  if (typeof agentRaw !== 'string' || !VALID_AGENTS.has(agentRaw)) return null;
  const agent = agentRaw as AgentId;
  const threadId = cleanString(obj.threadId ?? obj.thread_id ?? obj.id ?? targetObj?.id, 180);
  if (!threadId) return null;
  const scopeRaw = obj.scope ?? targetObj?.scope;
  const scope = typeof scopeRaw === 'string' && scopeRaw.length > 0 && scopeRaw.length <= 512 ? scopeRaw : undefined;
  const workspace = cleanString(obj.workspace ?? targetObj?.workspace, 200);
  const project = cleanString(obj.project ?? targetObj?.project, 120);
  const title = cleanString(obj.title ?? obj.threadTitle ?? targetObj?.title, 160) ?? threadId;
  const groupRaw = obj.group;
  const group: ButlerRadarItem['group'] =
    groupRaw === 'needs_me' || groupRaw === 'in_progress' || groupRaw === 'completed'
      ? groupRaw
      : fallbackGroup;
  const lifecycleState =
    normalizeButlerLifecycleState(obj.lifecycleState ?? obj.lifecycle_state) ??
    (group === 'needs_me' ? 'needs_me' : group === 'completed' ? 'completed' : 'running');
  const deliveryPhase = cleanString(obj.deliveryPhase ?? obj.delivery_phase, 32);
  const rawCat = cleanString(obj.needsMeCategory ?? obj.needs_me_category ?? obj.category, 32)?.toLowerCase();
  const needsMeCategory = rawCat && VALID_NEEDS_ME_CATEGORIES.has(rawCat)
    ? (rawCat as ButlerNeedsMeCategory)
    : group === 'needs_me' && lifecycleState === 'disconnected'
      ? 'disconnected'
      : group === 'needs_me' && lifecycleState === 'failed'
        ? 'failed'
        : undefined;
  const safeLabel = cleanString(obj.safeLabel ?? obj.safe_label, 120);
  const snippet = cleanString(obj.snippet, 220);
  const lastSteerPreview = cleanSteerPreview(obj.lastSteerPreview ?? obj.last_steer_preview);
  const taskId = cleanString(obj.taskId ?? obj.task_id ?? obj.watchId ?? obj.watch_id, 180);
  const watchId = cleanString(obj.watchId ?? obj.watch_id ?? taskId, 180);
  const updatedAt = parseEpochMs(obj.updatedAt ?? obj.updated_at_ms ?? obj.at);
  const lastVerifiedAt = parseEpochMs(obj.lastVerifiedAt ?? obj.last_verified_at_ms) || undefined;
  const isLivePending = Boolean(obj.isLivePending ?? obj.is_live_pending);
  const watchEnabled = Boolean(obj.watchEnabled ?? obj.watch_enabled);
  const mutedUntilRaw = obj.mutedUntilMs ?? obj.muted_until_ms;
  const mutedUntilMs = typeof mutedUntilRaw === 'number' && Number.isFinite(mutedUntilRaw)
    ? Math.trunc(mutedUntilRaw)
    : undefined;
  const muted = Boolean(obj.muted) || mutedUntilMs === -1 || (mutedUntilMs !== undefined && mutedUntilMs > Date.now());
  const acked = Boolean(obj.acked);
  const alertKey = cleanString(obj.alertKey ?? obj.alert_key ?? obj.lastReportKey, 240);
  const runId = cleanString(obj.runId ?? obj.run_id, 180);
  const lastOpId = cleanString(obj.lastOpId ?? obj.last_op_id ?? obj.opId, 180);
  const id = `${agent}:${threadId}:${scope ?? ''}`;
  return {
    id,
    ...(taskId ? { taskId } : {}),
    ...(watchId ? { watchId } : {}),
    agent,
    threadId,
    ...(scope ? { scope } : {}),
    ...(workspace ? { workspace } : {}),
    ...(project ? { project } : {}),
    title,
    group,
    lifecycleState,
    ...(deliveryPhase ? { deliveryPhase } : {}),
    ...(needsMeCategory ? { needsMeCategory } : {}),
    ...(safeLabel ? { safeLabel } : {}),
    ...(snippet ? { snippet } : {}),
    ...(lastSteerPreview ? { lastSteerPreview } : {}),
    updatedAt,
    ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
    isLivePending,
    watchEnabled,
    muted,
    ...(mutedUntilMs !== undefined ? { mutedUntilMs } : {}),
    acked,
    ...(alertKey ? { alertKey } : {}),
    ...(runId ? { runId } : {}),
    ...(lastOpId ? { lastOpId } : {}),
  };
}

export function normalizeButlerRadarResponse(raw: unknown): ButlerRadarSnapshot {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const groupsObj = obj.groups && typeof obj.groups === 'object' && !Array.isArray(obj.groups)
    ? (obj.groups as Record<string, unknown>)
    : {};
  const rawNeeds = Array.isArray(groupsObj.needs_me) ? groupsObj.needs_me : [];
  const rawInProg = Array.isArray(groupsObj.in_progress) ? groupsObj.in_progress : [];
  const rawDone = Array.isArray(groupsObj.completed)
    ? groupsObj.completed
    : Array.isArray(groupsObj.done)
      ? groupsObj.done
      : [];

  const needs_me = rawNeeds.map(r => normalizeRadarItem(r, 'needs_me')).filter((x): x is ButlerRadarItem => x !== null);
  const in_progress = rawInProg.map(r => normalizeRadarItem(r, 'in_progress')).filter((x): x is ButlerRadarItem => x !== null);
  const completed = rawDone.map(r => normalizeRadarItem(r, 'completed')).filter((x): x is ButlerRadarItem => x !== null);

  const digestRaw = obj.digest && typeof obj.digest === 'object' && !Array.isArray(obj.digest)
    ? (obj.digest as Record<string, unknown>)
    : {};
  const countOr = (val: unknown, fallback: number) =>
    typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.floor(val) : fallback;
  const needsMeCount = countOr(digestRaw.needsMeCount, needs_me.length);
  const inProgressCount = countOr(digestRaw.inProgressCount, in_progress.length);
  const completedCount = countOr(digestRaw.completedCount, completed.length);
  const summaryParts: string[] = [];
  if (needsMeCount > 0) summaryParts.push(`需要你决定 ${needsMeCount} 项`);
  if (inProgressCount > 0) summaryParts.push(`进行中 ${inProgressCount} 项`);
  if (completedCount > 0) summaryParts.push(`已完成 ${completedCount} 项`);
  const summaryLine =
    cleanString(digestRaw.summaryLine, 200) ??
    (summaryParts.length ? summaryParts.join(' · ') : '当前没有需要你处理或进行中的任务');

  const generatedAt = parseEpochMs(obj.generatedAt) || Date.now();
  const lastVerifiedAt = parseEpochMs(obj.lastVerifiedAt) || generatedAt;
  const activeWatchCount = countOr(obj.activeWatchCount, 0);
  const maxWatches = countOr(obj.maxWatches, 10);
  const missing = Array.isArray(obj.missing)
    ? obj.missing.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined;

  return {
    generatedAt,
    lastVerifiedAt,
    digest: {
      needsMeCount,
      inProgressCount,
      completedCount,
      summaryLine,
    },
    groups: {
      needs_me,
      in_progress,
      completed,
    },
    activeWatchCount,
    maxWatches,
    ...(missing?.length ? { missing } : {}),
  };
}

export function normalizeButlerTaskRow(raw: unknown): ButlerTaskSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const targetObj = obj.target && typeof obj.target === 'object' ? (obj.target as Record<string, unknown>) : undefined;
  const agentRaw = obj.agent ?? obj.provider ?? targetObj?.agent;
  if (typeof agentRaw !== 'string' || !VALID_AGENTS.has(agentRaw)) return null;
  const agent = agentRaw as AgentId;
  const threadId = cleanString(obj.threadId ?? obj.thread_id ?? targetObj?.id, 180);
  if (!threadId) return null;
  const taskId = cleanString(obj.taskId ?? obj.task_id ?? obj.watchId ?? obj.watch_id ?? obj.id, 180) ?? `${agent}:${threadId}`;
  const watchId = cleanString(obj.watchId ?? obj.watch_id, 180) ?? taskId;
  const scopeRaw = obj.scope ?? targetObj?.scope;
  const scope = typeof scopeRaw === 'string' && scopeRaw.length > 0 && scopeRaw.length <= 512 ? scopeRaw : undefined;
  const workspace = cleanString(obj.workspace ?? targetObj?.workspace, 200);
  const project = cleanString(obj.project ?? targetObj?.project, 120);
  const title = cleanString(obj.title ?? targetObj?.title, 160) ?? threadId;
  const rawOrigin = obj.origin;
  const origin: ButlerTaskSummary['origin'] =
    rawOrigin === 'existing_thread' || rawOrigin === 'butler_followup' || rawOrigin === 'watch_only'
      ? rawOrigin
      : undefined;
  const runId = cleanString(obj.runId ?? obj.run_id, 180);
  const lastOpId = cleanString(obj.lastOpId ?? obj.last_op_id ?? obj.opId, 180);
  const deliveryPhase = cleanString(obj.deliveryPhase ?? obj.delivery_phase, 32);
  const lifecycleState = normalizeButlerLifecycleState(obj.lifecycleState ?? obj.lifecycle_state) ?? 'running';
  const watchTriggers = cleanWatchTriggers(obj.triggers ?? obj.watchTriggers ?? obj.watch_triggers);
  const watchEnabled = Boolean(obj.watchEnabled ?? obj.watch_enabled);
  const watchNote = cleanString(obj.watchNote ?? obj.watch_note ?? obj.note, 200);
  const watchExpiresAtMs = parseEpochMs(obj.expiresAtMs ?? obj.watchExpiresAtMs ?? obj.watch_expires_at_ms) || undefined;
  const mutedUntilRaw = obj.mutedUntilMs ?? obj.muted_until_ms;
  const mutedUntilMs = typeof mutedUntilRaw === 'number' && Number.isFinite(mutedUntilRaw)
    ? Math.trunc(mutedUntilRaw)
    : undefined;
  const muted = Boolean(obj.muted) || mutedUntilMs === -1 || (mutedUntilMs !== undefined && mutedUntilMs > Date.now());
  const lastSteerPreview = cleanSteerPreview(obj.lastSteerPreview ?? obj.last_steer_preview);
  const lastVerifiedAt = parseEpochMs(obj.lastVerifiedAt ?? obj.last_verified_at_ms) || undefined;
  const updatedAt = parseEpochMs(obj.updatedAt ?? obj.updated_at_ms);
  const cancelledAtMs = parseEpochMs(obj.cancelledAtMs ?? obj.cancelled_at_ms) || undefined;
  return {
    taskId,
    watchId,
    agent,
    threadId,
    ...(scope ? { scope } : {}),
    ...(workspace ? { workspace } : {}),
    ...(project ? { project } : {}),
    title,
    ...(origin ? { origin } : {}),
    ...(runId ? { runId } : {}),
    ...(lastOpId ? { lastOpId } : {}),
    ...(deliveryPhase ? { deliveryPhase } : {}),
    lifecycleState,
    watchEnabled,
    watchTriggers,
    ...(watchNote ? { watchNote } : {}),
    ...(watchExpiresAtMs ? { watchExpiresAtMs } : {}),
    muted,
    ...(mutedUntilMs !== undefined ? { mutedUntilMs } : {}),
    ...(lastSteerPreview ? { lastSteerPreview } : {}),
    ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
    updatedAt,
    ...(cancelledAtMs ? { cancelledAtMs } : {}),
  };
}

export function normalizeButlerTasksResponse(raw: unknown): ButlerTaskSummary[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).tasks)
      ? ((raw as Record<string, unknown>).tasks as unknown[])
      : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).watches)
        ? ((raw as Record<string, unknown>).watches as unknown[])
        : [];
  return arr.map(normalizeButlerTaskRow).filter((t): t is ButlerTaskSummary => t !== null);
}

export function startOfLocalDayMs(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Filter "今天要我决定的事":
 * - Unconditionally keeps ALL live pending blockers (isLivePending === true), even without `at` / updatedAt!
 * - Filters non-live historical items by `updatedAt >= localMidnightMs`.
 */
export function filterTodayDecisions(
  items: readonly ButlerRadarItem[],
  localMidnightMs: number = startOfLocalDayMs(),
): ButlerRadarItem[] {
  return items.filter(item => item.isLivePending || item.updatedAt >= localMidnightMs);
}

export function parseButlerWatchFrame(raw: unknown): ButlerWatchFrame | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > 256 * 1024 || !raw.includes('butler.watch.')) return null;
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const type = rec.type;

  if (type === 'butler.watch.snapshot') {
    const watches = normalizeButlerTasksResponse(rec.watches ?? rec.tasks ?? []);
    const generatedAt = parseEpochMs(rec.generatedAt) || Date.now();
    return { type: 'butler.watch.snapshot', watches, generatedAt };
  }

  if (type === 'butler.watch.muted') {
    const agentRaw = rec.agent ?? rec.provider;
    const agent = typeof agentRaw === 'string' && VALID_AGENTS.has(agentRaw) ? (agentRaw as AgentId) : undefined;
    const threadId = cleanString(rec.threadId ?? rec.thread_id, 180);
    const scope = typeof rec.scope === 'string' && rec.scope.length > 0 && rec.scope.length <= 512 ? rec.scope : undefined;
    const watchId = cleanString(rec.watchId ?? rec.watch_id ?? rec.taskId ?? rec.task_id, 180);
    const taskId = cleanString(rec.taskId ?? rec.task_id ?? watchId, 180);
    const mutedUntilRaw = rec.mutedUntilMs ?? rec.muted_until_ms;
    const mutedUntilMs = typeof mutedUntilRaw === 'number' && Number.isFinite(mutedUntilRaw)
      ? Math.trunc(mutedUntilRaw)
      : undefined;
    const muted = Boolean(rec.muted);
    const removed = Boolean(rec.removed || rec.unwatched);
    const watchEnabled = typeof rec.watchEnabled === 'boolean' ? rec.watchEnabled : undefined;
    if (!watchId && !(agent && threadId)) return null;
    return {
      type: 'butler.watch.muted',
      ...(watchId ? { watchId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(agent ? { agent } : {}),
      ...(threadId ? { threadId } : {}),
      ...(scope ? { scope } : {}),
      muted,
      ...(mutedUntilMs !== undefined ? { mutedUntilMs } : {}),
      ...(watchEnabled !== undefined ? { watchEnabled } : {}),
      ...(removed ? { removed } : {}),
    };
  }

  if (type === 'butler.watch.event') {
    const agentRaw = rec.agent ?? rec.provider;
    if (typeof agentRaw !== 'string' || !VALID_AGENTS.has(agentRaw)) return null;
    const agent = agentRaw as AgentId;
    const threadId = cleanString(rec.threadId ?? rec.thread_id, 180);
    if (!threadId) return null;
    const scope = typeof rec.scope === 'string' && rec.scope.length > 0 && rec.scope.length <= 512 ? rec.scope : undefined;
    const workspace = cleanString(rec.workspace, 200);
    const project = cleanString(rec.project, 120);
    const title = cleanString(rec.title, 160);
    const watchId = cleanString(rec.watchId ?? rec.watch_id ?? rec.taskId ?? rec.task_id, 180);
    const taskId = cleanString(rec.taskId ?? rec.task_id ?? watchId, 180);
    const reportKind = cleanString(rec.reportKind ?? rec.report_kind ?? rec.kind, 32)?.toLowerCase() ?? 'state';
    const trigger = cleanString(rec.trigger, 32)?.toLowerCase();
    const canonicalKind = cleanString(rec.canonicalKind ?? rec.canonical_kind, 32)?.toLowerCase();
    const rawLifecycleStr = cleanString(rec.lifecycleState ?? rec.lifecycle_state, 32)?.toLowerCase();
    const lifecycleState =
      normalizeButlerLifecycleState(rawLifecycleStr) ??
      (reportKind === 'steer' ? undefined : normalizeButlerLifecycleState(canonicalKind ?? trigger ?? reportKind));
    const cleared =
      rec.cleared === true ||
      rawLifecycleStr === 'idle' ||
      rawLifecycleStr === 'cleared' ||
      trigger === 'idle' ||
      trigger === 'cleared' ||
      trigger === 'question_cleared' ||
      canonicalKind === 'idle' ||
      canonicalKind === 'cleared';
    const deliveryPhase = cleanString(rec.deliveryPhase ?? rec.delivery_phase, 32);
    const rawCat = cleanString(rec.needsMeCategory ?? rec.needs_me_category ?? rec.category, 32)?.toLowerCase();
    const needsMeCategory = rawCat && VALID_NEEDS_ME_CATEGORIES.has(rawCat)
      ? (rawCat as ButlerNeedsMeCategory)
      : undefined;
    const safeLabel = cleanString(rec.safeLabel ?? rec.safe_label, 120);
    const snippet = cleanString(rec.snippet, 220);
    const lastSteerPreview = cleanSteerPreview(rec.lastSteerPreview ?? rec.last_steer_preview);
    const alertKey = cleanString(rec.alertKey ?? rec.alert_key ?? rec.reportKey, 240);
    const runId = cleanString(rec.runId ?? rec.run_id, 180);
    const opId = cleanString(rec.opId ?? rec.op_id, 180);
    const notify = reportKind !== 'steer' && rec.notify === true;
    const watchEnabled = typeof rec.watchEnabled === 'boolean' ? rec.watchEnabled : undefined;
    const muted = typeof rec.muted === 'boolean' ? rec.muted : undefined;
    const mutedUntilRaw = rec.mutedUntilMs ?? rec.muted_until_ms;
    const mutedUntilMs = typeof mutedUntilRaw === 'number' && Number.isFinite(mutedUntilRaw)
      ? Math.trunc(mutedUntilRaw)
      : undefined;
    const updatedAt = parseEpochMs(rec.at ?? rec.updatedAt) || Date.now();
    return {
      type: 'butler.watch.event',
      ...(watchId ? { watchId } : {}),
      ...(taskId ? { taskId } : {}),
      agent,
      threadId,
      ...(scope ? { scope } : {}),
      ...(workspace ? { workspace } : {}),
      ...(project ? { project } : {}),
      ...(title ? { title } : {}),
      reportKind,
      ...(trigger ? { trigger } : {}),
      ...(canonicalKind ? { canonicalKind } : {}),
      ...(lifecycleState ? { lifecycleState } : {}),
      ...(deliveryPhase ? { deliveryPhase } : {}),
      ...(needsMeCategory ? { needsMeCategory } : {}),
      ...(safeLabel ? { safeLabel } : {}),
      ...(snippet ? { snippet } : {}),
      ...(lastSteerPreview ? { lastSteerPreview } : {}),
      ...(alertKey ? { alertKey } : {}),
      ...(runId ? { runId } : {}),
      ...(opId ? { opId } : {}),
      ...(cleared ? { cleared: true } : {}),
      notify,
      ...(watchEnabled !== undefined ? { watchEnabled } : {}),
      ...(muted !== undefined ? { muted } : {}),
      ...(mutedUntilMs !== undefined ? { mutedUntilMs } : {}),
      updatedAt,
    };
  }

  return null;
}

function rebuildRadarSummaryLine(
  needs: ButlerRadarItem[],
  inProg: ButlerRadarItem[],
  done: ButlerRadarItem[],
): string {
  const parts: string[] = [];
  if (needs.length) parts.push(`需要你决定 ${needs.length} 项`);
  if (inProg.length) parts.push(`进行中 ${inProg.length} 项`);
  if (done.length) parts.push(`已完成 ${done.length} 项`);
  return parts.length ? parts.join(' · ') : '当前没有需要你处理或进行中的任务';
}

export function applyButlerWatchFrameToRadar(
  prev: ButlerRadarSnapshot | null,
  frame: ButlerWatchFrame,
): ButlerRadarSnapshot | null {
  const base: ButlerRadarSnapshot = prev ?? {
    generatedAt: Date.now(),
    lastVerifiedAt: Date.now(),
    digest: { needsMeCount: 0, inProgressCount: 0, completedCount: 0, summaryLine: '当前没有需要你处理或进行中的任务' },
    groups: { needs_me: [], in_progress: [], completed: [] },
    activeWatchCount: 0,
    maxWatches: 10,
  };
  const sameItem = (
    item: ButlerRadarItem,
    agent?: string,
    threadId?: string,
    scope?: string,
    watchId?: string,
    taskId?: string,
  ) => {
    if (watchId && (item.watchId === watchId || item.taskId === watchId)) return true;
    if (taskId && (item.taskId === taskId || item.watchId === taskId)) return true;
    return Boolean(agent && threadId && item.agent === agent && item.threadId === threadId && (item.scope ?? '') === (scope ?? ''));
  };
  const all = [...base.groups.needs_me, ...base.groups.in_progress, ...base.groups.completed];

  if (frame.type === 'butler.watch.snapshot') {
    const map = new Map(all.map(item => [item.id, item]));
    for (const w of frame.watches) {
      const id = `${w.agent}:${w.threadId}:${w.scope ?? ''}`;
      const existing = map.get(id);
      const group: ButlerRadarItem['group'] =
        w.lifecycleState === 'needs_me' || w.lifecycleState === 'failed' || w.lifecycleState === 'disconnected'
          ? 'needs_me'
          : w.lifecycleState === 'completed'
            ? 'completed'
            : 'in_progress';
      const leavingNeedsMe = existing?.group === 'needs_me' && group !== 'needs_me';
      const next: ButlerRadarItem = {
        id: existing?.id ?? id,
        taskId: w.taskId,
        watchId: w.watchId,
        agent: w.agent,
        threadId: w.threadId,
        ...(w.scope ? { scope: w.scope } : existing?.scope ? { scope: existing.scope } : {}),
        ...(w.workspace ? { workspace: w.workspace } : existing?.workspace ? { workspace: existing.workspace } : {}),
        ...(w.project ? { project: w.project } : existing?.project ? { project: existing.project } : {}),
        title: w.title || existing?.title || w.threadId,
        group,
        lifecycleState: w.lifecycleState,
        ...(w.deliveryPhase ? { deliveryPhase: w.deliveryPhase } : existing?.deliveryPhase ? { deliveryPhase: existing.deliveryPhase } : {}),
        ...(group === 'needs_me' && existing?.needsMeCategory ? { needsMeCategory: existing.needsMeCategory } : {}),
        ...(!leavingNeedsMe && existing?.safeLabel ? { safeLabel: existing.safeLabel } : {}),
        ...(!leavingNeedsMe && existing?.snippet ? { snippet: existing.snippet } : {}),
        ...(w.lastSteerPreview ? { lastSteerPreview: w.lastSteerPreview } : existing?.lastSteerPreview ? { lastSteerPreview: existing.lastSteerPreview } : {}),
        updatedAt: Math.max(existing?.updatedAt ?? 0, w.updatedAt || frame.generatedAt),
        ...(w.lastVerifiedAt ? { lastVerifiedAt: w.lastVerifiedAt } : existing?.lastVerifiedAt ? { lastVerifiedAt: existing.lastVerifiedAt } : {}),
        isLivePending: w.lifecycleState === 'needs_me',
        watchEnabled: w.watchEnabled,
        muted: w.muted,
        ...(w.mutedUntilMs !== undefined ? { mutedUntilMs: w.mutedUntilMs } : existing?.mutedUntilMs !== undefined ? { mutedUntilMs: existing.mutedUntilMs } : {}),
        acked: leavingNeedsMe ? false : Boolean(existing?.acked),
        ...(existing?.alertKey ? { alertKey: existing.alertKey } : {}),
        ...(w.runId ? { runId: w.runId } : existing?.runId ? { runId: existing.runId } : {}),
        ...(w.lastOpId ? { lastOpId: w.lastOpId } : existing?.lastOpId ? { lastOpId: existing.lastOpId } : {}),
      };
      map.set(id, next);
    }
    const items = [...map.values()];
    const needs_me = items.filter(x => x.group === 'needs_me');
    const in_progress = items.filter(x => x.group === 'in_progress');
    const completed = items.filter(x => x.group === 'completed');
    const activeWatchCount = frame.watches.filter(w => w.watchEnabled).length;
    return {
      ...base,
      generatedAt: frame.generatedAt,
      lastVerifiedAt: Math.max(base.lastVerifiedAt, frame.generatedAt),
      digest: {
        needsMeCount: needs_me.length,
        inProgressCount: in_progress.length,
        completedCount: completed.length,
        summaryLine: rebuildRadarSummaryLine(needs_me, in_progress, completed),
      },
      groups: { needs_me, in_progress, completed },
      activeWatchCount,
    };
  }

  if (frame.type === 'butler.watch.muted') {
    if (!prev) return prev;
    const nextItems = all.map(item => {
      if (!sameItem(item, frame.agent, frame.threadId, frame.scope, frame.watchId, frame.taskId)) return item;
      return {
        ...item,
        muted: frame.muted,
        ...(frame.mutedUntilMs !== undefined ? { mutedUntilMs: frame.mutedUntilMs } : {}),
        watchEnabled: frame.removed ? false : (frame.watchEnabled !== undefined ? frame.watchEnabled : item.watchEnabled),
      };
    });
    const needs_me = nextItems.filter(x => x.group === 'needs_me');
    const in_progress = nextItems.filter(x => x.group === 'in_progress');
    const completed = nextItems.filter(x => x.group === 'completed');
    const activeWatchCount = nextItems.filter(x => x.watchEnabled).length;
    return {
      ...base,
      digest: {
        needsMeCount: needs_me.length,
        inProgressCount: in_progress.length,
        completedCount: completed.length,
        summaryLine: rebuildRadarSummaryLine(needs_me, in_progress, completed),
      },
      groups: { needs_me, in_progress, completed },
      activeWatchCount,
    };
  }

  if (frame.type === 'butler.watch.event') {
    const id = `${frame.agent}:${frame.threadId}:${frame.scope ?? ''}`;
    const existing = all.find(item => sameItem(item, frame.agent, frame.threadId, frame.scope, frame.watchId, frame.taskId));

    // Silent cleared/idle state event (e.g. question count fell to 0 with no active lifecycle): drop cleanly from needs_me.
    if (frame.cleared && !frame.lifecycleState && frame.reportKind === 'state' && !frame.notify) {
      if (!existing) return prev;
      const nextItems = all.filter(item => item !== existing && item.id !== id);
      const needs_me = nextItems.filter(x => x.group === 'needs_me');
      const in_progress = nextItems.filter(x => x.group === 'in_progress');
      const completed = nextItems.filter(x => x.group === 'completed');
      return {
        ...base,
        generatedAt: frame.updatedAt || Date.now(),
        lastVerifiedAt: Math.max(base.lastVerifiedAt, frame.updatedAt || Date.now()),
        digest: {
          needsMeCount: needs_me.length,
          inProgressCount: in_progress.length,
          completedCount: completed.length,
          summaryLine: rebuildRadarSummaryLine(needs_me, in_progress, completed),
        },
        groups: { needs_me, in_progress, completed },
        activeWatchCount: nextItems.filter(x => x.watchEnabled).length,
      };
    }

    const nextLifecycle = frame.lifecycleState ?? existing?.lifecycleState ?? 'running';
    const nextGroup: ButlerRadarItem['group'] =
      frame.reportKind === 'steer' && existing
        ? existing.group
        : nextLifecycle === 'needs_me' || nextLifecycle === 'failed' || nextLifecycle === 'disconnected'
          ? 'needs_me'
          : nextLifecycle === 'completed'
            ? 'completed'
            : 'in_progress';
    const leavingNeedsMe = existing?.group === 'needs_me' && nextGroup !== 'needs_me';
    const updatedItem: ButlerRadarItem = {
      id: existing?.id ?? id,
      ...(frame.taskId ? { taskId: frame.taskId } : existing?.taskId ? { taskId: existing.taskId } : {}),
      ...(frame.watchId ? { watchId: frame.watchId } : existing?.watchId ? { watchId: existing.watchId } : {}),
      agent: frame.agent,
      threadId: frame.threadId,
      ...(frame.scope ? { scope: frame.scope } : existing?.scope ? { scope: existing.scope } : {}),
      ...(frame.workspace ? { workspace: frame.workspace } : existing?.workspace ? { workspace: existing.workspace } : {}),
      ...(frame.project ? { project: frame.project } : existing?.project ? { project: existing.project } : {}),
      title: frame.title || existing?.title || frame.threadId,
      group: nextGroup,
      lifecycleState: nextLifecycle,
      ...(frame.deliveryPhase ? { deliveryPhase: frame.deliveryPhase } : existing?.deliveryPhase ? { deliveryPhase: existing.deliveryPhase } : {}),
      ...(nextGroup === 'needs_me'
        ? (frame.needsMeCategory ? { needsMeCategory: frame.needsMeCategory } : existing?.needsMeCategory ? { needsMeCategory: existing.needsMeCategory } : {})
        : {}),
      ...(frame.safeLabel ? { safeLabel: frame.safeLabel } : !leavingNeedsMe && existing?.safeLabel ? { safeLabel: existing.safeLabel } : {}),
      ...(frame.snippet ? { snippet: frame.snippet } : !leavingNeedsMe && existing?.snippet ? { snippet: existing.snippet } : {}),
      ...(frame.lastSteerPreview ? { lastSteerPreview: frame.lastSteerPreview } : existing?.lastSteerPreview ? { lastSteerPreview: existing.lastSteerPreview } : {}),
      updatedAt: Math.max(existing?.updatedAt ?? 0, frame.updatedAt || Date.now()),
      lastVerifiedAt: frame.updatedAt || Date.now(),
      isLivePending: nextLifecycle === 'needs_me' ? true : (frame.reportKind === 'steer' ? Boolean(existing?.isLivePending) : false),
      watchEnabled: frame.watchEnabled !== undefined ? frame.watchEnabled : (existing?.watchEnabled ?? true),
      muted: frame.muted !== undefined ? frame.muted : (existing?.muted ?? false),
      ...(frame.mutedUntilMs !== undefined ? { mutedUntilMs: frame.mutedUntilMs } : existing?.mutedUntilMs !== undefined ? { mutedUntilMs: existing.mutedUntilMs } : {}),
      acked: frame.reportKind === 'steer' ? Boolean(existing?.acked) : false,
      ...(frame.alertKey ? { alertKey: frame.alertKey } : existing?.alertKey ? { alertKey: existing.alertKey } : {}),
      ...(frame.runId ? { runId: frame.runId } : existing?.runId ? { runId: existing.runId } : {}),
      ...(frame.opId ? { lastOpId: frame.opId } : existing?.lastOpId ? { lastOpId: existing.lastOpId } : {}),
    };
    const rest = all.filter(item => item !== existing && item.id !== updatedItem.id);
    const nextItems = [updatedItem, ...rest];
    const needs_me = nextItems.filter(x => x.group === 'needs_me');
    const in_progress = nextItems.filter(x => x.group === 'in_progress');
    const completed = nextItems.filter(x => x.group === 'completed');
    return {
      ...base,
      generatedAt: frame.updatedAt || Date.now(),
      lastVerifiedAt: Math.max(base.lastVerifiedAt, frame.updatedAt || Date.now()),
      digest: {
        needsMeCount: needs_me.length,
        inProgressCount: in_progress.length,
        completedCount: completed.length,
        summaryLine: rebuildRadarSummaryLine(needs_me, in_progress, completed),
      },
      groups: { needs_me, in_progress, completed },
      activeWatchCount: nextItems.filter(x => x.watchEnabled).length,
    };
  }

  return prev;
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
  memory_rejected_sensitive: '为保护隐私，管家不会保存凭据、令牌或敏感路径。',
  watch_limit_reached: '活跃盯办已达上限，请先取消不需要的盯办。',
  ambiguous_alias: '同名目标有多个候选，请先明确指定。',
  scope_mismatch: '已绑定会话的运行环境或作用域已变化，未读取内容，请重新确认主线程。',
  workspace_mismatch: '已绑定会话的工作区已变化，未读取内容，请重新确认主线程。',
  provider_unavailable: '已绑定会话所属智能体当前离线，暂无法核实最新进度。',
  directory_unverifiable: '当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。',
  not_found: '目标会话已不在当前网关列表，请刷新后重新选择。',
  op_conflict: '该操作已绑定到另一条会话，未重复覆盖。',
};

export function extractButlerErrorCode(error: unknown): string | undefined {
  if (!error) return undefined;
  if (typeof error === 'object') {
    const obj = error as { code?: unknown; reason?: unknown; data?: { code?: unknown } };
    const direct = typeof obj.code === 'string' ? obj.code.trim().toLowerCase() : '';
    if (direct && direct in BOUNDED_BUTLER_ERROR_HINTS) return direct;
    const nested = typeof obj.data?.code === 'string' ? obj.data.code.trim().toLowerCase() : '';
    if (nested && nested in BOUNDED_BUTLER_ERROR_HINTS) return nested;
    const reason = typeof obj.reason === 'string' ? obj.reason.trim().toLowerCase() : '';
    if (reason && reason in BOUNDED_BUTLER_ERROR_HINTS) return reason;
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
