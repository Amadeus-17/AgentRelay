import crypto from 'node:crypto';
import fs from 'node:fs';
import { homedir as osHomedir, hostname as osHostname } from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';

import type { ClientRpcMethod, ServerMessage } from '../shared/protocol.js';
import { ProviderRpcError } from '../shared/provider-rpc.js';
import { isTaskThread } from '../shared/thread-source.js';
import type { SessionScope } from './access-policy.js';
import type { ActionLedger } from './action-ledger.js';
import type { WorkbenchPairing } from './desktop-pairing.js';
import type { WorkbenchNetwork } from './desktop-network.js';
import type { RelayVerifyResult } from './relay-connector.js';
import type { SanitizedRelayNode } from './relay-store.js';
import { validAccess, type DeviceAccess } from './desktop-device-access.js';
import { asyncRoute } from './http-route.js';
import { localSetupRequest } from './request-security.js';
import type { AntigravityBlockerSnapshot, AntigravityStatusSnapshot } from './providers/antigravity/index.js';
import type { ClaudeStatusSnapshot } from './providers/claude/index.js';
import { parseAntigravityImages, type AntigravityImageAttachment } from './providers/antigravity/operations.js';
import { imageSize } from './providers/claude/files.js';

export const DESKTOP_WORKBENCH_TOKEN_FILENAME = 'desktop-workbench.token';
export const DESKTOP_WORKBENCH_TOKEN_HEADER = 'x-agentrelay-desktop-token';

export type WorkbenchAgent = 'codex' | 'antigravity' | 'claude';

export type WorkbenchTaskState =
  | 'queued'
  | 'accepted'
  | 'running'
  | 'background_running'
  | 'waiting_question'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'stale_unverified'
  | 'unknown'
  | 'offline';

export type WorkbenchTaskGroup = 'needs_me' | 'running' | 'completed' | 'idle';

export type WorkbenchProviderStatus = 'ready' | 'offline' | 'unconfigured' | 'starting' | 'restarting' | 'error';

export interface DesktopWorkbenchTokenRecord {
  token: string;
  port: number;
  pid: number;
  startedAt: string;
}

export interface DesktopWorkbenchTokenHandle {
  filePath: string;
  record: DesktopWorkbenchTokenRecord;
  cleanup: () => void;
}

export interface WorkbenchGatewayConnections {
  total: number;
  mobile: number;
  web: number;
  foreground: number;
  providerRpc: boolean;
}

export interface WorkbenchGatewaySummary {
  version: string;
  startedAt: string;
  hostname: string;
  port: number;
  phoneLanReady: boolean;
  lanUrls: string[];
  tailscaleUrls: string[];
  relayReady?: boolean;
  relayConnectedCount?: number;
  lastMobileReceiptAt?: string | null;
  connections: WorkbenchGatewayConnections;
  passwordConfigured: boolean;
}

export interface WorkbenchProviderSummary {
  agent: WorkbenchAgent;
  label: string;
  status: WorkbenchProviderStatus;
  statusLabel: string;
  runtimeLabel?: string;
  runningCount: number;
  backgroundCount: number;
  needsMeCount: number;
  completedCount: number;
  failedCount: number;
  totalLoaded: number;
  partial: boolean;
  partialReason?: string;
  error?: string;
  lastSuccessAt: string | null;
  capabilities: Record<string, boolean>;
}

export interface WorkbenchOpenHint {
  app: WorkbenchAgent;
  label: string;
  actionNote: string;
}

export interface WorkbenchTaskProgress {
  active: boolean;
  mode: 'determinate' | 'indeterminate' | 'waiting' | 'done' | 'failed' | 'interrupted' | 'idle' | 'offline';
  currentStep?: string;
  startedAt?: string;
  endedAt?: string;
  elapsedMs?: number;
  completedSteps?: number;
  totalSteps?: number;
  isBackground?: boolean;
  stale?: boolean;
  note?: string;
}

export interface WorkbenchTraceStep {
  id: string;
  kind: 'step' | 'tool' | 'plan' | 'reply' | 'waiting' | 'status' | 'error';
  category?: 'read' | 'edit' | 'command' | 'search' | 'plan' | 'reply' | 'approval' | 'question' | 'other';
  title: string;
  status: 'running' | 'completed' | 'waiting' | 'failed' | 'interrupted' | 'pending';
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  progressFraction?: number;
}

export interface WorkbenchComposerCapability {
  canSend: boolean;
  sendMode?: 'idle' | 'native' | 'steer' | 'queue' | null;
  sendDisabledReason?: string;
  canStop: boolean;
  stopMode?: 'interrupt' | 'stop_next' | 'stop' | null;
  stopDisabledReason?: string;
  expectedRevision?: string | null;
  expectedTurnId?: string | null;
  cliTurn?: string | null;
  desktopBinding?: string | null;
  desktopTurn?: string | null;
  runtimeKey?: string | null;
  placeholder?: string;
}

export type WorkbenchActionReceiptStatus =
  | 'accepted'
  | 'applied'
  | 'queued'
  | 'pending'
  | 'stopped'
  | 'failed'
  | 'unknown'
  | 'state_changed';

export interface WorkbenchActionReceipt {
  opId: string;
  agent: WorkbenchAgent;
  id: string;
  scope?: string;
  mode?: 'idle' | 'native' | 'steer' | 'queue' | 'interrupt' | 'stop_next' | 'stop';
  status: WorkbenchActionReceiptStatus;
  turnId?: string;
  at: string;
}

export interface WorkbenchTaskItem {
  identityKey: string;
  agent: WorkbenchAgent;
  id: string;
  scope?: string;
  runtimeLabel?: string;
  runId?: string;
  title: string;
  project: string;
  workspace?: string;
  state: WorkbenchTaskState;
  stateLabel: string;
  group: WorkbenchTaskGroup;
  waitReason?: string;
  pendingApprovals?: number;
  pendingQuestions?: number;
  summary: string;
  latestStep?: string;
  updatedAt: string;
  lastActivityAt?: string;
  backgroundRunning?: boolean;
  backgroundState?: 'active' | 'stale' | null;
  hasExplicitCompletion: boolean;
  openHint: WorkbenchOpenHint;
  progress: WorkbenchTaskProgress;
  composer: WorkbenchComposerCapability;
}

export interface WorkbenchDeviceSummary {
  id: string;
  name: string;
  connected?: boolean;
  platform?: string;
  deviceKey?: string;
  transport?: 'Tailscale' | '局域网' | '自建中继';
  access?: DeviceAccess;
  path?: 'direct' | 'relay' | 'peer-relay' | 'unknown';
  relayRegion?: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

export type WorkbenchRelayVerifySummary = Pick<
  RelayVerifyResult,
  'elapsedMs' | 'outerTlsVerified' | 'innerTlsVerified' | 'revocationVerified' | 'checkedAt' | 'verificationLevel' | 'connectMs' | 'note'
>;

export interface WorkbenchRelayService {
  list(): SanitizedRelayNode[];
  save(input: unknown): Promise<{ ok: true; relayNodes: SanitizedRelayNode[] } | { ok: false; code?: string; error: string }> | { ok: true; relayNodes: SanitizedRelayNode[] } | { ok: false; code?: string; error: string };
  toggle(id: string, enabled: boolean): Promise<{ ok: true; relayNodes: SanitizedRelayNode[] } | { ok: false; code?: string; error: string }> | { ok: true; relayNodes: SanitizedRelayNode[] } | { ok: false; code?: string; error: string };
  verify(id: string, mode?: 'full' | 'connectivity'): Promise<
    | { ok: true; relayNodes: SanitizedRelayNode[]; result: WorkbenchRelayVerifySummary }
    | { ok: false; code?: string; error: string; relayNodes?: SanitizedRelayNode[]; result?: WorkbenchRelayVerifySummary }
  >;
  remove(id: string): Promise<{ ok: true; relayNodes: SanitizedRelayNode[] } | { ok: false; code?: string; error: string }> | { ok: true; relayNodes: SanitizedRelayNode[] } | { ok: false; code?: string; error: string };
}

export interface WorkbenchOptionalCapabilities {
  dshDiscovered: boolean;
  dshAvailable: boolean;
  dshLabel: string;
  usageAvailable: boolean;
  butlerAvailable: boolean;
}

export interface WorkbenchSnapshotResponse {
  ok: true;
  generatedAt: string;
  gateway: WorkbenchGatewaySummary;
  providers: WorkbenchProviderSummary[];
  tasks: WorkbenchTaskItem[];
  counts: {
    needsMe: number;
    running: number;
    completed: number;
    total: number;
  };
  partial: boolean;
  warnings: string[];
  devices: WorkbenchDeviceSummary[];
  optionalCapabilities: WorkbenchOptionalCapabilities;
}

export interface WorkbenchTaskMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  imageCount?: number;
  timestamp?: string;
  stepLabel?: string;
}

export interface WorkbenchTaskDetailResponse {
  ok: true;
  identityKey: string;
  agent: WorkbenchAgent;
  id: string;
  scope?: string;
  runtimeLabel?: string;
  runId?: string;
  title: string;
  project: string;
  workspace?: string;
  state: WorkbenchTaskState;
  stateLabel: string;
  group: WorkbenchTaskGroup;
  waitReason?: string;
  pendingApprovals?: number;
  pendingQuestions?: number;
  updatedAt: string;
  fetchedAt: string;
  partial?: boolean;
  partialReason?: string;
  openHint: WorkbenchOpenHint;
  progress: WorkbenchTaskProgress;
  trace: WorkbenchTraceStep[];
  composer: WorkbenchComposerCapability;
  messages: WorkbenchTaskMessage[];
}

export interface WorkbenchChangedEvent {
  reason: string;
  agent?: WorkbenchAgent;
  threadId?: string;
  at: string;
}

export interface WorkbenchSessionInfo {
  sid: string;
  scope?: SessionScope;
}

export interface CodexPendingRequest {
  requestId: number | string;
  method: string;
  params: unknown;
}

export interface DesktopWorkbenchOptions {
  desktopToken: string | (() => string);
  pairing?: WorkbenchPairing;
  network?: WorkbenchNetwork;
  relay?: WorkbenchRelayService;
  setDeviceAccess?: (id: string, access: DeviceAccess) => boolean;
  port: number | (() => number);
  version: string;
  startedAt: string;
  hostname?: string;
  lifetime: AbortSignal;
  ownsPhoneSocket?: (req: Request) => boolean;
  readSession: (req: Request) => WorkbenchSessionInfo | null;
  isPasswordConfigured: () => boolean;
  getConnections: () => WorkbenchGatewayConnections;
  getLastMobileReceiptAt?: () => string | null;
  getNetworkStatus: () => {
    phoneLanReady: boolean;
    lanUrls: string[];
    tailscaleUrls: string[];
    relayReady?: boolean;
    relayConnectedCount?: number;
  };
  getDevices: () => WorkbenchDeviceSummary[];
  readRecentLogs: () => Promise<{ lines: string[]; files: string[] }>;
  optionalCapabilities?: () => WorkbenchOptionalCapabilities;
  actionLedger?: Pick<ActionLedger, 'execute'>;
  codex: {
    getStatus: () => 'starting' | 'ready' | 'restarting' | 'offline';
    list: (cursor: string | null, fresh: boolean) => Promise<unknown>;
    history: (threadId: string, limit: number) => Promise<unknown>;
    getPendingServerRequests: () => CodexPendingRequest[];
    getPendingQuestionIds: (threadId: string) => Set<string> | readonly string[] | number;
    request?: (method: ClientRpcMethod, params: unknown) => Promise<unknown>;
    onAction?: (method: string, params: Record<string, unknown>) => void;
  };
  antigravity: {
    statusSnapshot: () => Promise<AntigravityStatusSnapshot>;
    connectionStatus?: () => Promise<AntigravityStatusSnapshot>;
    list: (limit: number, cursor?: string) => Promise<unknown>;
    history: (id: string, limit: number) => Promise<unknown>;
    peekBlockers: (id: string, hint?: { scope?: string; state?: string }, signal?: AbortSignal) => Promise<AntigravityBlockerSnapshot>;
    rpc?: (method: string, params: unknown) => Promise<unknown>;
  };
  claude: {
    statusSnapshot: () => Promise<ClaudeStatusSnapshot>;
    connectionStatus?: () => Promise<{ status: WorkbenchProviderStatus; label: string }>;
    list: (limit: number, cursor?: string) => Promise<unknown>;
    history: (id: string, limit: number) => Promise<unknown>;
    rpc?: (method: string, params: unknown) => Promise<unknown>;
  };
  now?: () => number;
  providerTimeoutMs?: number;
  detailTimeoutMs?: number;
  maxPagesPerProvider?: number;
  maxDetailConcurrency?: number;
  sseCoalesceMs?: number;
  ssePingMs?: number;
  maxSseClients?: number;
}

export type DesktopWorkbenchRouter = Router & {
  notifyDeviceChange: () => void;
  handleBroadcast: (message: ServerMessage) => void;
  hasActiveSubscribers: () => boolean;
  getActiveSseClientCount: () => number;
};

const DEFAULT_PROVIDER_TIMEOUT_MS = 4_000;
const DEFAULT_DETAIL_TIMEOUT_MS = 4_500;
const DEFAULT_MAX_PAGES = 25;
const DEFAULT_MAX_DETAIL_CONCURRENCY = 4;
const DEFAULT_SSE_COALESCE_MS = 120;
const DEFAULT_SSE_PING_MS = 15_000;
const DEFAULT_MAX_SSE_CLIENTS = 16;
const MAX_TRACKED_RUNS = 2_000;
const MAX_KNOWN_RUNS_PER_THREAD = 32;
const MAX_CACHED_TASKS = 4_000;
const MAX_DETAIL_MESSAGES = 20;
const MAX_TRACE_STEPS = 30;
const MAX_PLAN_TRACE_STEPS = 20;
const MAX_PLAN_COUNT_CEILING = 500;
const MAX_STEP_CHARS = 120;
const MAX_SUMMARY_CHARS = 160;
const MAX_TITLE_CHARS = 220;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_SEND_TEXT_CHARS = 16_000;
const MAX_WORKBENCH_OPS = 512;
const PAGE_LIMIT_PROVIDERS = 100;
const SAFE_TASK_ID_RE = /^[a-zA-Z0-9._:-]{1,256}$/;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLAUDE_DESKTOP_BINDING_RE = /^[a-f0-9]{64}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SEND_MODES = new Set<string>(['idle', 'native', 'steer', 'queue']);
const ALLOWED_SEND_KEYS = new Set<string>([
  'agent', 'id', 'opId', 'text', 'scope', 'mode', 'images',
  'expectedTurnId', 'expectedRevision', 'cliTurn', 'desktopBinding', 'desktopTurn', 'runtimeKey',
]);
const ALLOWED_STOP_KEYS = new Set<string>([
  'agent', 'id', 'opId', 'scope',
  'expectedTurnId', 'expectedRevision', 'cliTurn', 'desktopBinding', 'desktopTurn', 'runtimeKey',
]);

const SECRET_FLAG_NAMES = '(?:password|passwd|pwd|pass|token|api[-_]?key|apikey|secret|auth[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|private[-_]?key|bearer|authorization|credential|cookie|session[-_]?id|pat)';
const SECRET_KEY_NAMES = '[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|password|passwd|pwd|secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?token|bearer[_-]?token|webhook[_-]?secret|signing[_-]?key|encryption[_-]?key|master[_-]?key|tokens?)';
const NUMERIC_TOKEN_METRIC = /^(?:(?:max|total|prompt|completion|input|output|cached|context|used|remaining|budget|limit|count|num|avg|min)[_-]?)tokens?$/i;

const RE_CLI_LONG_FLAG = new RegExp(
  `((?:^|[\\s"'(\\[;,])--${SECRET_FLAG_NAMES}(?:=|\\s+))("(?:[^"\\\\]|\\\\.)*(?:"|$)|'(?:[^'\\\\]|\\\\.)*(?:'|$)|[^\\s"'\`,;\\]})]+)`,
  'gi',
);
const RE_KV_SECRET = new RegExp(
  `(["']?)(\\b${SECRET_KEY_NAMES})(\\1)(\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*(?:"|$)|'(?:[^'\\\\]|\\\\.)*(?:'|$)|[^\\s"'\`,;\\]})]+)`,
  'gi',
);

interface PlanProgress {
  completedSteps: number;
  totalSteps: number;
}

interface LivePlanState {
  turnId?: string | undefined;
  planProgress?: PlanProgress | undefined;
  steps: WorkbenchTraceStep[];
  currentStep?: string | undefined;
  updatedAt: string;
}

interface TrackedRunState {
  runId?: string | undefined;
  activeRunId?: string | undefined;
  status?: 'queued' | 'accepted' | 'running' | 'completed' | 'failed' | 'interrupted' | undefined;
  latestStep?: string | undefined;
  summary?: string | undefined;
  startedAt?: string | undefined;
  endedAt?: string | undefined;
  lastActivityAt?: string | undefined;
  hasExplicitCompletion?: boolean | undefined;
  planProgress?: PlanProgress | undefined;
  livePlan?: LivePlanState | undefined;
  knownRunIds: Map<string, number>;
  lastObservedProviderStatus?: string | undefined;
}

interface WorkbenchOpResult {
  httpStatus: number;
  body: Record<string, unknown>;
}

interface WorkbenchOpEntry {
  fingerprint: string;
  inFlight?: Promise<WorkbenchOpResult> | undefined;
  completed?: WorkbenchOpResult | undefined;
}

interface SseClient {
  res: Response;
  cleanup: () => void;
}

class WorkbenchHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'WorkbenchHttpError';
  }
}

export function createDesktopWorkbenchToken(options: {
  dataDir: string;
  port: number;
  pid?: number;
  startedAt?: string;
}): DesktopWorkbenchTokenHandle {
  const filePath = path.join(options.dataDir, DESKTOP_WORKBENCH_TOKEN_FILENAME);
  const record: DesktopWorkbenchTokenRecord = {
    token: crypto.randomBytes(32).toString('hex'),
    port: options.port,
    pid: options.pid ?? process.pid,
    startedAt: options.startedAt ?? new Date().toISOString(),
  };

  fs.mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, filePath);
  } finally {
    fs.rmSync(temp, { force: true });
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      const existing = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<DesktopWorkbenchTokenRecord>;
      if (existing.token !== record.token || existing.pid !== record.pid) return;
    } catch {
      // Never delete if missing, unreadable, or unparseable.
      return;
    }
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // Ignore best-effort cleanup failure on process exit.
    }
  };

  return { filePath, record, cleanup };
}

/**
 * Pure read-only filesystem probe for optional DeepSeek Harness / WorkBuddy installation,
 * matching gateway/src/server/butler/flash.mjs without spawning processes or sending requests.
 */
export function detectDshCapability(options: {
  platform?: NodeJS.Platform;
  localAppData?: string | undefined;
  homeDir?: string;
  exists?: (filePath: string) => boolean;
} = {}): { dshDiscovered: boolean; dshAvailable: boolean; dshLabel: string } {
  const platform = options.platform ?? process.platform;
  const localAppData = options.localAppData !== undefined ? options.localAppData : process.env.LOCALAPPDATA;
  const homeDir = options.homeDir ?? osHomedir();
  const exists = options.exists ?? ((targetPath: string) => {
    try {
      fs.accessSync(targetPath, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  });

  if (platform !== 'win32' || !localAppData) {
    return {
      dshDiscovered: false,
      dshAvailable: false,
      dshLabel: '未检测到 DSH / WorkBuddy（可选）',
    };
  }

  const installDir = path.win32.join(localAppData, 'Programs', 'DeepSeek Harness');
  const exePath = path.win32.join(installDir, 'DeepSeek Harness.exe');
  const asarPath = path.win32.join(installDir, 'resources', 'app.asar');
  const pluginPath = path.win32.join(
    homeDir,
    '.dsh',
    'profiles',
    'desktop',
    'node_modules',
    'dsh-connect-workbuddy',
    'lib',
    'index.js',
  );

  const appInstalled = exists(exePath) && exists(asarPath);
  const pluginInstalled = exists(pluginPath);

  if (appInstalled && pluginInstalled) {
    return {
      dshDiscovered: true,
      dshAvailable: true,
      dshLabel: '已检测到 DSH / WorkBuddy 与连接插件（可选）',
    };
  }
  if (appInstalled) {
    return {
      dshDiscovered: true,
      dshAvailable: false,
      dshLabel: '已发现 DeepSeek Harness，但缺少 WorkBuddy 连接插件（可选）',
    };
  }
  if (pluginInstalled) {
    return {
      dshDiscovered: true,
      dshAvailable: false,
      dshLabel: '已发现 WorkBuddy 连接插件，但未检测到 DeepSeek Harness 客户端（可选）',
    };
  }
  return {
    dshDiscovered: false,
    dshAvailable: false,
    dshLabel: '未检测到 DSH / WorkBuddy（可选）',
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function timingSafeTokenMatch(expected: string, provided: string | undefined): boolean {
  if (!expected || typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function toIsoTimestamp(value: unknown, fallbackIso: string): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallbackIso;
}

function optionalIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

export function redactSensitiveText(input: string): string {
  if (!input) return '';
  return input
    .replace(/data:[^;, \n"']+;base64,[A-Za-z0-9+/=]+/gi, '[附件]')
    .replace(/-----BEGIN [A-Z0-9 _-]{0,30}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 _-]{0,30}PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/([a-z][a-z0-9+.-]{1,15}:\/\/[^/\s:@"'`]+:)([^/\s@"'`]+)(@)/gi, '$1[redacted]$3')
    .replace(/\b((?:set-)?cookie|authorization)\s*:\s*[^\r\n"']+/gi, '$1: [redacted]')
    .replace(/\b(Bearer|Basic)\s+([^\s"',;\]})]+)/gi, '$1 [redacted]')
    .replace(RE_CLI_LONG_FLAG, '$1[redacted]')
    .replace(RE_KV_SECRET, (full, q1: string, keyName: string, q2: string, sep: string, val: string) => {
      if (val === '[redacted]') return full;
      const bare = val.replace(/^["']|["']$/g, '');
      if (NUMERIC_TOKEN_METRIC.test(keyName) && /^\d+(?:[.,_]\d+)?$/.test(bare)) return full;
      return `${q1}${keyName}${q2}${sep}[redacted]`;
    })
    .replace(
      /(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b)/g,
      '[redacted]',
    );
}

function stripThinkingTags(input: string): string {
  return input
    .replace(/<(think|thinking|thought|antthinking)>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(think|thinking|thought|antthinking)>[\s\S]*$/gi, '');
}

function sanitizeStepLabel(raw: unknown, fallback?: string): string | undefined {
  if (typeof raw !== 'string') return fallback;
  const withoutThinking = stripThinkingTags(raw);
  if (/^\s*(?:<system-reminder>|<local-command-|This session is being continued|<task-notification>|<heartbeat)/i.test(withoutThinking)) {
    return fallback;
  }
  const cleaned = redactSensitiveText(withoutThinking.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' '))
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_STEP_CHARS ? `${cleaned.slice(0, MAX_STEP_CHARS - 1)}…` : cleaned;
}

function classifySafeToolLabel(rawName: unknown): {
  category: NonNullable<WorkbenchTraceStep['category']>;
  title: string;
} {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  const head = name.split(/[:\s(/\\]/)[0] ?? '';
  if (/^(?:bash|shell|exec|run|command|terminal|powershell|cmd|run_command)$/i.test(head) || /(?:bash|shell|command|terminal)/i.test(head)) {
    return { category: 'command', title: '运行命令' };
  }
  if (/^(?:read|view|ls|list|cat|head|tail|stat|read_file|view_file|list_dir)$/i.test(head) || /(?:read|view|inspect|list)_?(?:file|dir|resource)/i.test(head)) {
    return { category: 'read', title: '读取文件' };
  }
  if (/^(?:edit|write|patch|multiedit|notebookedit|create|replace|write_file|edit_file|apply_patch)$/i.test(head) || /(?:edit|write|patch|replace)_?(?:file|code)?/i.test(head)) {
    return { category: 'edit', title: '修改文件' };
  }
  if (/^(?:grep|glob|find|search|websearch|webfetch|search_web|find_by_name|grep_search)$/i.test(head) || /(?:search|grep|glob|find|query|fetch)/i.test(head)) {
    return { category: 'search', title: '检索信息' };
  }
  if (/^(?:todowrite|taskcreate|taskupdate|plan|update_plan)$/i.test(head) || /(?:update_plan|todo|plan)/i.test(head)) {
    return { category: 'plan', title: '更新计划' };
  }
  if (/^(?:askuserquestion|requestuserinput)$/i.test(head)) {
    return { category: 'question', title: '等待用户回答' };
  }
  return { category: 'other', title: '调用工具' };
}

function normalizeStepStatus(
  rawStatus: unknown,
  fallback: WorkbenchTraceStep['status'] = 'completed',
): WorkbenchTraceStep['status'] {
  if (typeof rawStatus !== 'string') return fallback;
  const s = rawStatus.trim().toLowerCase();
  if (s === 'inprogress' || s === 'in_progress' || s === 'running' || s === 'active') return 'running';
  if (s === 'completed' || s === 'done' || s === 'checked' || s === 'finished' || s === 'success') return 'completed';
  if (s === 'waiting' || s === 'blocked') return 'waiting';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'interrupted' || s === 'cancelled' || s === 'canceled' || s === 'declined') return 'interrupted';
  if (s === 'pending' || s === 'todo' || s === 'not_started') return 'pending';
  return fallback;
}

function capPlanTraceSteps(allSteps: WorkbenchTraceStep[]): WorkbenchTraceStep[] {
  if (allSteps.length <= MAX_PLAN_TRACE_STEPS) return allSteps;
  const firstOpen = allSteps.findIndex(s => s.status !== 'completed');
  if (firstOpen >= 0 && firstOpen < allSteps.length - MAX_PLAN_TRACE_STEPS) {
    const start = Math.max(0, firstOpen - 4);
    return allSteps.slice(start, start + MAX_PLAN_TRACE_STEPS);
  }
  return allSteps.slice(-MAX_PLAN_TRACE_STEPS);
}

function activePlanStepTitle(allSteps: WorkbenchTraceStep[]): string | undefined {
  return allSteps.find(s => s.status === 'running')?.title
    ?? allSteps.find(s => s.status === 'pending')?.title;
}

function extractRealPlanFromItem(
  item: Record<string, unknown>,
  baseId: string,
  timing: { startedAt?: string | undefined; endedAt?: string | undefined; durationMs?: number | undefined },
): { steps: WorkbenchTraceStep[]; planProgress?: PlanProgress | undefined; activeStepTitle?: string | undefined } {
  const explicitlyIncomplete = item.truncated === true || item.incomplete === true || item.hasMore === true;
  const rawList = Array.isArray(item.steps)
    ? item.steps
    : Array.isArray(item.todos)
      ? item.todos
      : Array.isArray(item.items)
        ? item.items
        : Array.isArray(item.plan)
          ? item.plan
          : null;

  if (rawList && rawList.length > 0) {
    const overCeiling = rawList.length > MAX_PLAN_COUNT_CEILING;
    const scanLimit = overCeiling ? MAX_PLAN_TRACE_STEPS : rawList.length;
    const allSteps: WorkbenchTraceStep[] = [];
    let completedSteps = 0;
    let totalSteps = 0;
    for (let i = 0; i < scanLimit; i++) {
      const entry = asRecord(rawList[i]);
      const rawText = entry.title ?? entry.step ?? entry.text ?? entry.content ?? entry.label;
      const title = sanitizeStepLabel(rawText);
      if (!title) continue;
      const status: WorkbenchTraceStep['status'] = entry.completed === true || entry.done === true
        ? 'completed'
        : normalizeStepStatus(entry.status, 'pending');
      totalSteps += 1;
      if (status === 'completed') completedSteps += 1;
      allSteps.push({
        id: `${baseId}:plan:${allSteps.length}`,
        kind: 'plan',
        category: 'plan',
        title,
        status,
      });
    }
    if (totalSteps > 0) {
      const countable = !explicitlyIncomplete && !overCeiling;
      return {
        steps: capPlanTraceSteps(allSteps),
        ...(countable ? { planProgress: { completedSteps, totalSteps } } : {}),
        activeStepTitle: activePlanStepTitle(allSteps),
      };
    }
  }

  if (typeof item.text === 'string' && item.text.trim()) {
    const textTruncated = explicitlyIncomplete || /…（(?:内容过长|单条内容过长)/.test(item.text);
    const withoutThinking = stripThinkingTags(item.text);
    const lines = withoutThinking.split(/\r?\n/);
    const allSteps: WorkbenchTraceStep[] = [];
    let completedSteps = 0;
    let totalSteps = 0;
    let overCeiling = false;
    const checkboxRe = /^\s*(?:[-*+]|\d+\.)\s+\[([ xX✓✔~-])\]\s+(.+)$/;
    for (const line of lines) {
      const match = checkboxRe.exec(line);
      if (!match) continue;
      const mark = match[1]!;
      const title = sanitizeStepLabel(match[2]);
      if (!title) continue;
      if (totalSteps >= MAX_PLAN_COUNT_CEILING) {
        overCeiling = true;
        break;
      }
      const status: WorkbenchTraceStep['status'] = /[xX✓✔]/.test(mark)
        ? 'completed'
        : mark === '~'
          ? 'running'
          : 'pending';
      totalSteps += 1;
      if (status === 'completed') completedSteps += 1;
      allSteps.push({
        id: `${baseId}:plan:${allSteps.length}`,
        kind: 'plan',
        category: 'plan',
        title,
        status,
      });
    }
    if (totalSteps > 0) {
      const countable = !textTruncated && !overCeiling;
      return {
        steps: capPlanTraceSteps(allSteps),
        ...(countable ? { planProgress: { completedSteps, totalSteps } } : {}),
        activeStepTitle: activePlanStepTitle(allSteps),
      };
    }
  }

  const rawCompleted = item.completedSteps;
  const rawTotal = item.totalSteps;
  if (
    !explicitlyIncomplete
    && typeof rawCompleted === 'number' && Number.isInteger(rawCompleted) && rawCompleted >= 0
    && typeof rawTotal === 'number' && Number.isInteger(rawTotal) && rawTotal > 0
    && rawCompleted <= rawTotal
  ) {
    return {
      steps: [{
        id: baseId,
        kind: 'plan',
        category: 'plan',
        title: `执行计划（${rawCompleted}/${rawTotal}）`,
        status: rawCompleted === rawTotal ? 'completed' : 'running',
        progressFraction: Number((rawCompleted / rawTotal).toFixed(4)),
        ...(timing.startedAt ? { startedAt: timing.startedAt } : {}),
        ...(timing.endedAt ? { endedAt: timing.endedAt } : {}),
        ...(timing.durationMs !== undefined ? { durationMs: timing.durationMs } : {}),
      }],
      planProgress: { completedSteps: rawCompleted, totalSteps: rawTotal },
    };
  }

  return {
    steps: [{
      id: baseId,
      kind: 'plan',
      category: 'plan',
      title: '制定执行计划',
      status: timing.endedAt ? 'completed' : 'running',
      ...(timing.startedAt ? { startedAt: timing.startedAt } : {}),
      ...(timing.endedAt ? { endedAt: timing.endedAt } : {}),
      ...(timing.durationMs !== undefined ? { durationMs: timing.durationMs } : {}),
    }],
  };
}

function isActiveTaskState(state: WorkbenchTaskState): boolean {
  return state === 'running'
    || state === 'background_running'
    || state === 'queued'
    || state === 'accepted'
    || state === 'waiting_approval'
    || state === 'waiting_question';
}

function buildTaskProgress(input: {
  state: WorkbenchTaskState;
  nowMs: number;
  currentStep?: string | undefined;
  startedAt?: string | undefined;
  endedAt?: string | undefined;
  durationMs?: number | undefined;
  planProgress?: PlanProgress | undefined;
  isBackground?: boolean | undefined;
  stale?: boolean | undefined;
  note?: string | undefined;
}): WorkbenchTaskProgress {
  const active = isActiveTaskState(input.state);
  const hasRealPlan = Boolean(
    input.planProgress
    && Number.isInteger(input.planProgress.totalSteps)
    && input.planProgress.totalSteps > 0
    && Number.isInteger(input.planProgress.completedSteps)
    && input.planProgress.completedSteps >= 0
    && input.planProgress.completedSteps <= input.planProgress.totalSteps,
  );

  let mode: WorkbenchTaskProgress['mode'];
  if (input.state === 'waiting_approval' || input.state === 'waiting_question') {
    mode = 'waiting';
  } else if (active) {
    mode = hasRealPlan ? 'determinate' : 'indeterminate';
  } else if (input.state === 'completed') {
    mode = 'done';
  } else if (input.state === 'failed') {
    mode = 'failed';
  } else if (input.state === 'interrupted') {
    mode = 'interrupted';
  } else if (input.state === 'offline') {
    mode = 'offline';
  } else {
    mode = 'idle';
  }

  const startedAt = input.startedAt;
  const endedAt = active ? undefined : input.endedAt;
  let elapsedMs: number | undefined;
  if (active && startedAt) {
    const startMs = Date.parse(startedAt);
    if (Number.isFinite(startMs)) {
      elapsedMs = Math.max(0, input.nowMs - startMs);
    }
  } else if (!active) {
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
      elapsedMs = Math.round(input.durationMs);
    } else if (startedAt && endedAt) {
      const startMs = Date.parse(startedAt);
      const endMs = Date.parse(endedAt);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        elapsedMs = endMs - startMs;
      }
    }
  }

  const currentStep = sanitizeStepLabel(input.currentStep);
  const stale = input.stale === true || input.state === 'stale_unverified' || input.state === 'offline';
  const note = sanitizeStepLabel(input.note);

  return {
    active,
    mode,
    ...(currentStep ? { currentStep } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(hasRealPlan && input.planProgress ? {
      completedSteps: input.planProgress.completedSteps,
      totalSteps: input.planProgress.totalSteps,
    } : {}),
    ...(input.isBackground === true ? { isBackground: true } : {}),
    ...(stale ? { stale: true } : {}),
    ...(note ? { note } : {}),
  };
}

function buildCodexComposer(input: {
  online: boolean;
  state: WorkbenchTaskState;
  activeTurnId?: string | undefined;
  hasLiveQuestionRequest?: boolean | undefined;
}): WorkbenchComposerCapability {
  if (!input.online) {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: 'Codex Desktop 离线，无法发送消息。',
      canStop: false,
      stopMode: null,
      stopDisabledReason: 'Codex Desktop 离线，无法停止任务。',
      expectedTurnId: null,
      placeholder: 'Codex Desktop 离线，暂不可发送',
    };
  }
  const activeTurnId = input.activeTurnId || null;
  if (input.state === 'waiting_approval') {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: '当前有待审批操作，请先在 Codex Desktop 处理。',
      canStop: Boolean(activeTurnId),
      stopMode: activeTurnId ? 'interrupt' : null,
      ...(activeTurnId ? {} : { stopDisabledReason: '缺少可校验的当前轮次标识，无法安全停止。' }),
      expectedTurnId: activeTurnId,
      placeholder: '当前有待审批操作，请先在 Codex Desktop 处理',
    };
  }
  if (input.state === 'waiting_question' && input.hasLiveQuestionRequest) {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: '当前有待回答问题，请先在 Codex Desktop 处理。',
      canStop: Boolean(activeTurnId),
      stopMode: activeTurnId ? 'interrupt' : null,
      ...(activeTurnId ? {} : { stopDisabledReason: '缺少可校验的当前轮次标识，无法安全停止。' }),
      expectedTurnId: activeTurnId,
      placeholder: '当前有待回答问题，请先在 Codex Desktop 处理',
    };
  }
  if (input.state === 'running' || (input.state === 'waiting_question' && Boolean(activeTurnId))) {
    return {
      canSend: true,
      sendMode: activeTurnId ? 'steer' : 'queue',
      canStop: Boolean(activeTurnId),
      stopMode: activeTurnId ? 'interrupt' : null,
      ...(activeTurnId ? {} : { stopDisabledReason: '缺少可校验的当前轮次标识，无法安全停止。' }),
      expectedTurnId: activeTurnId,
      placeholder: activeTurnId ? '向正在运行的 Codex 任务发送补充说明…' : '将消息加入 Codex 排队队列…',
    };
  }
  return {
    canSend: true,
    sendMode: 'idle',
    canStop: false,
    stopMode: null,
    stopDisabledReason: '当前没有正在运行的轮次。',
    expectedTurnId: null,
    placeholder: '给当前 Codex 会话发消息…',
  };
}

function buildAntigravityComposer(input: {
  providerStatus: WorkbenchProviderStatus;
  capabilities: Record<string, boolean>;
  state: WorkbenchTaskState;
  rawStatus: string;
  revision: string | null;
  nativeRevision: string | null;
  canSteer: boolean;
  canQueue: boolean;
  canStopNext: boolean;
  backgroundRunning: boolean;
  backgroundState: 'active' | 'stale' | null;
}): WorkbenchComposerCapability {
  const online = input.providerStatus === 'ready';
  if (!online) {
    const reason = input.providerStatus === 'unconfigured'
      ? 'Antigravity 适配器未启用，无法发送消息。'
      : 'Antigravity 桌面桥离线，无法发送消息。';
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: reason,
      canStop: false,
      stopMode: null,
      stopDisabledReason: input.providerStatus === 'unconfigured'
        ? 'Antigravity 适配器未启用，无法停止任务。'
        : 'Antigravity 桌面桥离线，无法停止任务。',
      expectedRevision: null,
      placeholder: 'Antigravity 离线，暂不可发送',
    };
  }

  if (input.backgroundState === 'stale' || input.state === 'stale_unverified') {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: '后台状态待核实，请刷新后再操作。',
      canStop: false,
      stopMode: null,
      stopDisabledReason: '后台状态待核实，请刷新后再操作。',
      expectedRevision: null,
      placeholder: '后台状态待核实，请刷新后再操作',
    };
  }

  const caps = input.capabilities;
  const rev = input.revision;
  const nativeRev = input.nativeRevision;
  const stopSupported = Boolean(input.canStopNext && rev && caps.stopNext !== false);

  if (input.state === 'waiting_approval' || input.state === 'waiting_question' || input.rawStatus === 'waiting') {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: '当前有待确认操作，请先在 Antigravity 桌面端处理。',
      canStop: stopSupported,
      stopMode: stopSupported ? 'stop_next' : null,
      ...(stopSupported ? {} : {
        stopDisabledReason: !rev
          ? '缺少可校验的会话版本，无法安全停止。'
          : '当前状态暂不支持远程停止，请在 Antigravity 桌面端处理。',
      }),
      expectedRevision: rev,
      placeholder: '请先在 Antigravity 桌面端处理待确认操作',
    };
  }

  if (input.rawStatus === 'running' || input.state === 'running') {
    let canSend = false;
    let sendMode: WorkbenchComposerCapability['sendMode'] = null;
    let sendDisabledReason: string | undefined;
    if (input.canSteer && rev && caps.steer !== false) {
      canSend = true;
      sendMode = 'steer';
    } else if (input.canQueue && rev && caps.queue !== false) {
      canSend = true;
      sendMode = 'queue';
    } else {
      sendDisabledReason = 'Antigravity 运行中暂不支持插话或排队，请等待本轮结束。';
    }
    return {
      canSend,
      sendMode,
      ...(sendDisabledReason ? { sendDisabledReason } : {}),
      canStop: stopSupported,
      stopMode: stopSupported ? 'stop_next' : null,
      ...(stopSupported ? {} : {
        stopDisabledReason: !rev
          ? '缺少可校验的会话版本，无法安全停止。'
          : '当前 Antigravity 适配器暂不支持停止下一步，请在桌面端停止。',
      }),
      expectedRevision: rev,
      placeholder: canSend
        ? (sendMode === 'steer' ? '向运行中的 Antigravity 会话插话…' : '排队一条消息在下一轮发送…')
        : '运行中暂不可发送',
    };
  }

  if (input.state === 'background_running' || input.backgroundRunning) {
    let canSend = false;
    let sendMode: WorkbenchComposerCapability['sendMode'] = null;
    let sendDisabledReason: string | undefined;
    if (rev && input.canQueue && caps.queue !== false) {
      canSend = true;
      sendMode = 'queue';
    } else if (rev && caps.send === true) {
      canSend = true;
      sendMode = 'idle';
    } else {
      sendDisabledReason = 'Antigravity 后台任务运行中，当前版本不支持直接发送。';
    }
    return {
      canSend,
      sendMode,
      ...(sendDisabledReason ? { sendDisabledReason } : {}),
      canStop: stopSupported,
      stopMode: stopSupported ? 'stop_next' : null,
      ...(stopSupported ? {} : { stopDisabledReason: '后台任务请切回 Antigravity 桌面端查看或停止。' }),
      expectedRevision: rev,
      placeholder: canSend ? '向后台运行中的 Antigravity 会话排队消息…' : '后台任务运行中，暂不支持直接发送',
    };
  }

  if (input.state === 'queued') {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: '当前已有排队中的消息，请等待执行完成。',
      canStop: stopSupported,
      stopMode: stopSupported ? 'stop_next' : null,
      ...(stopSupported ? {} : { stopDisabledReason: '当前没有可远程停止的运行轮次。' }),
      expectedRevision: rev,
      placeholder: '已有排队中的消息，请等待完成',
    };
  }

  if (rev && caps.send === true) {
    return {
      canSend: true,
      sendMode: 'idle',
      canStop: false,
      stopMode: null,
      stopDisabledReason: '当前没有正在运行的轮次。',
      expectedRevision: rev,
      placeholder: '给当前 Antigravity 会话发消息…',
    };
  }
  if (nativeRev && (caps.nativeSend === true || caps.send === true)) {
    return {
      canSend: true,
      sendMode: 'native',
      canStop: false,
      stopMode: null,
      stopDisabledReason: '当前没有正在运行的轮次。',
      expectedRevision: nativeRev,
      placeholder: '给当前 Antigravity 会话发消息…',
    };
  }

  return {
    canSend: false,
    sendMode: null,
    sendDisabledReason: !rev && !nativeRev
      ? '尚未获取 Antigravity 会话版本，请刷新或先在桌面端激活该会话。'
      : '当前 Antigravity 适配器配置不支持直接发送。',
    canStop: false,
    stopMode: null,
    stopDisabledReason: '当前没有正在运行的轮次。',
    expectedRevision: rev ?? nativeRev ?? null,
    placeholder: '当前会话暂不支持直接发送',
  };
}

function extractClaudeDesktopMeta(c: Record<string, unknown>) {
  const desktop = asRecord(c.desktop);
  const rawBinding = typeof desktop.binding === 'string' && desktop.binding.trim()
    ? desktop.binding.trim()
    : typeof c.desktopBinding === 'string' && c.desktopBinding.trim()
      ? c.desktopBinding.trim()
      : null;
  const rawTurn = typeof desktop.turn === 'string' && desktop.turn.trim()
    ? desktop.turn.trim()
    : typeof desktop.turnId === 'string' && desktop.turnId.trim()
      ? desktop.turnId.trim()
      : null;
  const appendTo = typeof desktop.appendTo === 'string' && desktop.appendTo.trim()
    ? desktop.appendTo.trim()
    : null;
  const controls = typeof desktop.controls === 'string' ? desktop.controls : undefined;
  const hasDesktopObject = Object.keys(desktop).length > 0 || rawBinding !== null;
  const hasValidBinding = Boolean(rawBinding && CLAUDE_DESKTOP_BINDING_RE.test(rawBinding));
  const desktopSendReady = Boolean(
    hasValidBinding
    && c.desktopSupported !== false
    && desktop.canSend !== false
    && controls !== 'loading',
  );
  return {
    desktop,
    hasDesktopObject,
    desktopBinding: rawBinding,
    hasValidBinding,
    desktopTurn: rawTurn,
    desktopAppendTo: appendTo,
    desktopControlsOff: controls === 'off',
    desktopSendReady,
    requiresHandoff: c.requiresHandoff === true,
  };
}

function buildClaudeComposer(input: {
  providerStatus: WorkbenchProviderStatus;
  capabilities: Record<string, boolean>;
  state: WorkbenchTaskState;
  runtimeKey: string;
  cliTurn: string | null;
  hasDesktopObject: boolean;
  desktopBinding: string | null;
  desktopTurn: string | null;
  desktopAppendTo: string | null;
  desktopControlsOff: boolean;
  desktopSendReady: boolean;
  requiresHandoff: boolean;
  conversationCanSend?: boolean | undefined;
  conversationCanStop?: boolean | undefined;
}): WorkbenchComposerCapability {
  const effectiveDesktopTurn = input.desktopTurn ?? input.desktopAppendTo;
  const baseBindings = {
    runtimeKey: input.runtimeKey,
    ...(input.cliTurn ? { cliTurn: input.cliTurn } : {}),
    ...(input.desktopBinding ? { desktopBinding: input.desktopBinding } : {}),
    ...(effectiveDesktopTurn ? { desktopTurn: effectiveDesktopTurn } : {}),
  };

  if (input.providerStatus !== 'ready') {
    const reason = input.providerStatus === 'unconfigured'
      ? 'Claude 适配器未启用，无法发送消息。'
      : 'Claude CLI 离线，无法发送消息。';
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: reason,
      canStop: false,
      stopMode: null,
      stopDisabledReason: input.providerStatus === 'unconfigured'
        ? 'Claude 适配器未启用，无法停止任务。'
        : 'Claude CLI 离线，无法停止任务。',
      ...baseBindings,
      placeholder: 'Claude 离线，暂不可发送',
    };
  }

  const caps = input.capabilities;
  const hasDesktopTurnBinding = Boolean(input.desktopBinding && input.desktopTurn && !input.desktopControlsOff);
  const hasVerifiableTurn = Boolean(input.cliTurn || hasDesktopTurnBinding);
  const canStopLive = Boolean(caps.stop === true && hasVerifiableTurn && (hasDesktopTurnBinding || input.conversationCanStop !== false));
  const stopDisabledReason = !caps.stop
    ? '当前 Claude 环境不支持远程停止。'
    : !hasVerifiableTurn
      ? '缺少可校验的当前轮次标识，无法安全停止。'
      : '当前会话暂不支持停止。';

  if (input.state === 'waiting_approval' || input.state === 'waiting_question') {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: input.state === 'waiting_question'
        ? '当前有待回答问题，请先在原软件处理。'
        : '当前有待审批操作，请先在原软件处理。',
      canStop: canStopLive,
      stopMode: canStopLive ? 'stop' : null,
      ...(canStopLive ? {} : { stopDisabledReason }),
      ...baseBindings,
      placeholder: '当前有待审批操作，请先在原软件处理',
    };
  }

  if (input.hasDesktopObject && !input.desktopSendReady) {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: '当前 Claude 桌面直连通道暂不可用，请先在原软件处理或刷新。',
      canStop: isActiveTaskState(input.state) ? canStopLive : false,
      stopMode: isActiveTaskState(input.state) && canStopLive ? 'stop' : null,
      ...(isActiveTaskState(input.state) && canStopLive ? {} : {
        stopDisabledReason: isActiveTaskState(input.state) ? stopDisabledReason : '当前没有正在运行的轮次。',
      }),
      ...baseBindings,
      placeholder: 'Claude 桌面直连暂不可用，请先在原软件处理',
    };
  }

  if (input.state === 'running') {
    if (input.hasDesktopObject && input.desktopSendReady && input.desktopAppendTo && caps.send === true) {
      return {
        canSend: true,
        sendMode: 'queue',
        canStop: canStopLive,
        stopMode: canStopLive ? 'stop' : null,
        ...(canStopLive ? {} : { stopDisabledReason }),
        ...baseBindings,
        placeholder: '向运行中的 Claude 桌面会话排队追加消息…',
      };
    }
    const canSteer = !input.hasDesktopObject && !input.requiresHandoff && caps.steer === true;
    const canQueue = !input.hasDesktopObject && !input.requiresHandoff && caps.queue === true;
    return {
      canSend: canSteer || canQueue,
      sendMode: canSteer ? 'steer' : canQueue ? 'queue' : null,
      ...(canSteer || canQueue ? {} : {
        sendDisabledReason: 'Claude 运行中暂不支持插话，请等待本轮结束或先停止。',
      }),
      canStop: canStopLive,
      stopMode: canStopLive ? 'stop' : null,
      ...(canStopLive ? {} : { stopDisabledReason }),
      ...baseBindings,
      placeholder: canSteer || canQueue ? '向运行中的 Claude 发送消息…' : 'Claude 运行中暂不支持插话',
    };
  }

  if (input.state === 'queued' || input.state === 'accepted') {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: '当前已有排队或处理中的消息，请等待完成。',
      canStop: canStopLive,
      stopMode: canStopLive ? 'stop' : null,
      ...(canStopLive ? {} : { stopDisabledReason }),
      ...baseBindings,
      placeholder: '当前消息处理中，请稍候',
    };
  }

  if (input.hasDesktopObject && input.desktopSendReady) {
    const canSendDesktop = caps.send === true;
    return {
      canSend: canSendDesktop,
      sendMode: canSendDesktop ? 'idle' : null,
      ...(canSendDesktop ? {} : { sendDisabledReason: '当前 Claude 环境暂不支持发送消息。' }),
      canStop: false,
      stopMode: null,
      stopDisabledReason: '当前没有正在运行的轮次。',
      ...baseBindings,
      placeholder: canSendDesktop ? '给当前 Claude 桌面会话发消息…' : '当前会话暂不支持直接发送',
    };
  }

  if (input.requiresHandoff) {
    return {
      canSend: false,
      sendMode: null,
      sendDisabledReason: '当前会话由桌面端或其他终端占用，请先在原软件处理或确认交接。',
      canStop: false,
      stopMode: null,
      stopDisabledReason: '当前没有正在运行的轮次。',
      ...baseBindings,
      placeholder: '会话由桌面端或其他终端占用，请先在原软件处理',
    };
  }

  const canSendIdle = caps.send === true && input.conversationCanSend !== false;
  return {
    canSend: canSendIdle,
    sendMode: canSendIdle ? 'idle' : null,
    ...(canSendIdle ? {} : {
      sendDisabledReason: input.conversationCanSend === false
        ? '当前 Claude 会话暂不可发送，请刷新或在原软件检查。'
        : '当前 Claude 环境暂不支持发送消息。',
    }),
    canStop: false,
    stopMode: null,
    stopDisabledReason: '当前没有正在运行的轮次。',
    ...baseBindings,
    placeholder: canSendIdle ? '给当前 Claude 会话发消息…' : '当前会话暂不支持直接发送',
  };
}

function httpStatusForProviderCode(code: string | undefined, fallback = 502): number {
  switch (code) {
    case 'invalid_request':
    case 'invalid_response':
    case 'text_starts_with_option':
    case 'images_unavailable':
    case 'answer_required':
      return 422;
    case 'not_found':
    case 'conversation_not_found':
    case 'project_not_verified':
      return 404;
    case 'state_changed':
    case 'operation_conflict':
    case 'approval_pending':
    case 'question_pending':
    case 'unsupported_while_running':
    case 'missing_turn_binding':
    case 'stale_turn':
    case 'not_running':
    case 'already_stopping':
    case 'conversation_busy':
    case 'handoff_required':
    case 'configuration_changed':
    case 'conversation_open_elsewhere':
    case 'desktop_changed':
    case 'desktop_unavailable':
    case 'desktop_busy':
    case 'desktop_data_unsafe':
    case 'process_limit':
    case 'queue_full':
    case 'history_unavailable':
    case 'session_exit_unknown':
    case 'scope_mismatch':
      return 409;
    case 'unsupported':
      return 501;
    case 'too_many_operations':
      return 429;
    case 'provider_offline':
    case 'provider_unconfigured':
    case 'provider_unavailable':
    case 'cli_missing':
    case 'shutting_down':
    case 'native_sender_unavailable':
      return 503;
    case 'operation_unknown':
    case 'OPERATION_UNKNOWN':
    case 'timeout':
      return 504;
    default:
      return fallback;
  }
}

function isNotFoundError(error: unknown): boolean {
  if (error instanceof WorkbenchHttpError && error.status === 404) return true;
  if (error instanceof ProviderRpcError && (error.httpStatus === 404 || /not_found/i.test(error.code))) return true;
  const rec = asRecord(error);
  if (rec.status === 404 || rec.httpStatus === 404) return true;
  if (typeof rec.code === 'string' && /not_found/i.test(rec.code)) return true;
  const msg = error instanceof Error ? error.message : typeof rec.message === 'string' ? rec.message : '';
  return /\bnot[\s_-]?found\b|unknown\s+thread|no\s+such\s+thread|未找到|找不到该会话/i.test(msg);
}

function sanitizeTitle(raw: unknown, fallback = '未命名会话'): string {
  if (typeof raw !== 'string') return fallback;
  const normalized = redactSensitiveText(raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' '))
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return fallback;
  return normalized.length > MAX_TITLE_CHARS ? normalized.slice(0, MAX_TITLE_CHARS) : normalized;
}

function sanitizeSummary(raw: unknown, maxChars = MAX_SUMMARY_CHARS): string {
  if (typeof raw !== 'string') return '';
  const withoutThinking = stripThinkingTags(raw);
  if (/^\s*(?:<system-reminder>|<local-command-|This session is being continued|<task-notification>|<heartbeat)/i.test(withoutThinking)) {
    return '';
  }
  const cleaned = redactSensitiveText(withoutThinking.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(1, maxChars - 1))}…` : cleaned;
}

function sanitizeMessageText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const withoutThinking = stripThinkingTags(raw);
  if (/^\s*(?:<system-reminder>|<local-command-|This session is being continued|<task-notification>|<heartbeat)/i.test(withoutThinking)) {
    return '';
  }
  const cleaned = redactSensitiveText(withoutThinking.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''))
    .trim();
  if (!cleaned) return '';
  return cleaned.length > MAX_MESSAGE_CHARS ? `${cleaned.slice(0, MAX_MESSAGE_CHARS - 1)}…` : cleaned;
}

function sanitizeProjectName(raw: unknown, cwdFallback?: unknown, defaultLabel = '默认项目'): string {
  if (typeof raw === 'string' && raw.trim()) {
    return redactSensitiveText(raw.trim()).slice(0, 100);
  }
  if (typeof cwdFallback === 'string' && cwdFallback.trim()) {
    const trimmed = cwdFallback.trim().replace(/[\\/]+$/, '');
    const base = trimmed.split(/[\\/]/).pop();
    if (base) return redactSensitiveText(base).slice(0, 100);
  }
  return defaultLabel;
}

function sanitizeWorkspacePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = redactSensitiveText(raw.replace(/[\x00-\x1f\x7f]/g, '').trim());
  if (!cleaned || cleaned.includes('[redacted]')) return undefined;
  return cleaned.slice(0, 200);
}

export function makeIdentityKey(agent: WorkbenchAgent, scope: string | undefined, id: string): string {
  return `${agent}|${scope ?? ''}|${id}`;
}

export function claudeScopeOf(runtime: unknown, explicitScope?: unknown): string {
  if (typeof explicitScope === 'string' && explicitScope.trim()) {
    return explicitScope.trim().slice(0, 200);
  }
  const r = asRecord(runtime);
  const kind = typeof r.kind === 'string' && r.kind ? r.kind : 'native';
  if (kind === 'wsl') {
    const distro = typeof r.distribution === 'string' ? r.distribution.trim() : '';
    const user = typeof r.user === 'string' ? r.user.trim() : '';
    const storageKey = typeof r.storageKey === 'string' && r.storageKey.trim()
      ? r.storageKey.trim()
      : typeof r.key === 'string' && r.key.trim()
        ? r.key.trim()
        : '';
    return ['wsl', distro, user, storageKey].filter(Boolean).join(':');
  }
  const storageKey = typeof r.storageKey === 'string' && r.storageKey.trim()
    ? r.storageKey.trim()
    : typeof r.key === 'string' && r.key.trim()
      ? r.key.trim()
      : '';
  return storageKey ? `native:${storageKey}` : 'native';
}

export function groupForState(state: WorkbenchTaskState): WorkbenchTaskGroup {
  switch (state) {
    case 'waiting_approval':
    case 'waiting_question':
      return 'needs_me';
    case 'running':
    case 'background_running':
    case 'queued':
    case 'accepted':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'interrupted':
    case 'stale_unverified':
    case 'unknown':
    case 'offline':
      return 'idle';
  }
}

export function labelForState(state: WorkbenchTaskState, idleHint = false): string {
  switch (state) {
    case 'waiting_approval': return '待审批';
    case 'waiting_question': return '待回答';
    case 'running': return '运行中';
    case 'background_running': return '后台运行';
    case 'queued': return '排队中';
    case 'accepted': return '已接收';
    case 'completed': return '已完成';
    case 'failed': return '失败';
    case 'interrupted': return '已中断';
    case 'stale_unverified': return '待核实';
    case 'offline': return '离线';
    case 'unknown': return idleHint ? '空闲' : '未知';
  }
}

function stateSortRank(state: WorkbenchTaskState): number {
  switch (state) {
    case 'waiting_approval': return 0;
    case 'waiting_question': return 1;
    case 'running': return 2;
    case 'background_running': return 3;
    case 'queued': return 4;
    case 'accepted': return 5;
    case 'failed': return 6;
    case 'stale_unverified': return 7;
    case 'interrupted': return 8;
    case 'completed': return 9;
    case 'unknown': return 10;
    case 'offline': return 11;
  }
}

function openHintFor(agent: WorkbenchAgent, options?: { claudeDesktop?: boolean; claudeWsl?: boolean }): WorkbenchOpenHint {
  if (agent === 'codex') {
    return {
      app: 'codex',
      label: '在 Codex Desktop 中打开',
      actionNote: '请切回 Codex Desktop 处理审批、回答问题或继续对话。',
    };
  }
  if (agent === 'antigravity') {
    return {
      app: 'antigravity',
      label: '在 Antigravity 中打开',
      actionNote: '请切回 Antigravity 桌面端查看后台任务、处理审批或继续对话。',
    };
  }
  return {
    app: 'claude',
    label: options?.claudeDesktop ? '在 Claude Desktop 中打开' : '在 Claude Code 中打开',
    actionNote: options?.claudeWsl
      ? '请切回对应 WSL Claude 会话或 Claude Desktop 处理审批与回复。'
      : '请切回 Claude Desktop / Claude Code CLI 处理审批与回复。',
  };
}

function isRequestResolvedOrExpired(raw: unknown, nowMs: number): boolean {
  const req = asRecord(raw);
  if (req.resolved === true || req.handled === true || req.expired === true) return true;
  if (typeof req.status === 'string' && /^(?:resolved|completed|approved|denied|cancelled|canceled|expired|closed)$/i.test(req.status)) {
    return true;
  }
  if (req.expiresAt !== undefined && req.expiresAt !== null) {
    const exp = typeof req.expiresAt === 'number'
      ? (req.expiresAt < 1e12 ? req.expiresAt * 1000 : req.expiresAt)
      : Date.parse(String(req.expiresAt));
    if (!Number.isFinite(exp) || exp <= nowMs) return true;
  }
  return false;
}

function isQuestionMethodOrRequest(method: string, params: Record<string, unknown>): boolean {
  return /requestUserInput|askUser|AskUserQuestion|question/i.test(method)
    || (Array.isArray(params.questions) && params.questions.length > 0);
}

function isAntigravityCompletionSuperseded(raw: Record<string, unknown>, endedAtMs: number): boolean {
  if (raw.status === 'running' || raw.status === 'waiting') return true;
  if (raw.backgroundRunning === true || raw.backgroundState === 'active') return true;
  if (endedAtMs > 0) {
    const lastEvent = asRecord(asRecord(raw.runtime).lastEvent);
    if (typeof lastEvent.kind === 'string' && lastEvent.kind !== 'stopped') {
      const eventMs = Date.parse(String(lastEvent.at ?? ''));
      if (Number.isFinite(eventMs) && eventMs >= endedAtMs) return true;
    }
  }
  return false;
}

function withDeadline<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guarded = promise.catch(error => {
    throw error;
  });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WorkbenchHttpError(504, 'timeout', timeoutMessage)), Math.max(1, ms));
    timer.unref?.();
  });
  return Promise.race([guarded, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
    void guarded.catch(() => {});
  });
}

class ConcurrencyGate {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>(resolve => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

function countQuestionIds(value: Set<string> | readonly string[] | number | undefined): number {
  if (value instanceof Set) return value.size;
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  return 0;
}

function localWorkbenchRequest(req: Request): boolean {
  if (!localSetupRequest(req)) return false;
  const localAddress = req.socket.localAddress?.replace(/^::ffff:/, '') ?? '';
  if (localAddress !== '127.0.0.1' && localAddress !== '::1') return false;
  const port = req.socket.localPort;
  const host = req.get('host')?.toLowerCase();
  if (!host || !['127.0.0.1', 'localhost', '[::1]'].some(allowed => host === `${allowed}:${port}`)) {
    return false;
  }
  const origin = req.get('origin');
  if (origin !== undefined && origin.toLowerCase() !== `http://${host}`) {
    return false;
  }
  const secFetchSite = req.get('sec-fetch-site')?.toLowerCase();
  if (secFetchSite !== undefined && secFetchSite !== 'none' && secFetchSite !== 'same-origin') {
    return false;
  }
  return true;
}

function codexStatusLabel(status: 'starting' | 'ready' | 'restarting' | 'offline'): string {
  switch (status) {
    case 'ready': return '已连接';
    case 'starting': return '正在启动';
    case 'restarting': return '正在重连';
    case 'offline': return '等待桌面连接';
  }
}

function providerErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function safeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof WorkbenchHttpError) return error.message;
  if (error instanceof Error && error.message.trim()) {
    return redactSensitiveText(error.message.trim()).slice(0, 180);
  }
  return fallback;
}

export function desktopWorkbenchRouter(options: DesktopWorkbenchOptions): DesktopWorkbenchRouter {
  const router = express.Router();
  const now = options.now ?? Date.now;
  const providerTimeoutMs = options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const detailTimeoutMs = options.detailTimeoutMs ?? DEFAULT_DETAIL_TIMEOUT_MS;
  const maxPagesPerProvider = Math.max(1, options.maxPagesPerProvider ?? DEFAULT_MAX_PAGES);
  const sseCoalesceMs = Math.max(0, options.sseCoalesceMs ?? DEFAULT_SSE_COALESCE_MS);
  const ssePingMs = Math.max(1_000, options.ssePingMs ?? DEFAULT_SSE_PING_MS);
  const maxSseClients = Math.max(1, options.maxSseClients ?? DEFAULT_MAX_SSE_CLIENTS);

  const detailGate = new ConcurrencyGate(Math.max(1, options.maxDetailConcurrency ?? DEFAULT_MAX_DETAIL_CONCURRENCY));
  const inFlightDetails = new Map<string, Promise<WorkbenchTaskDetailResponse>>();

  const lastSuccessAt: Record<WorkbenchAgent, string | null> = {
    codex: null,
    antigravity: null,
    claude: null,
  };
  const lastSnapshotTasks = new Map<string, WorkbenchTaskItem>();
  const trackedRuns = new Map<string, TrackedRunState>();
  const opLedger = new Map<string, WorkbenchOpEntry>();
  let runSeq = 0;

  const sseClients = new Set<SseClient>();
  let pendingSseChange: {
    reason: string;
    agent?: WorkbenchAgent | undefined;
    threadId?: string | undefined;
    multiAgent: boolean;
    multiThread: boolean;
  } | null = null;
  let sseCoalesceTimer: ReturnType<typeof setTimeout> | undefined;

  function touchTrackedRun(identityKey: string): TrackedRunState {
    let entry = trackedRuns.get(identityKey);
    if (!entry) {
      entry = { knownRunIds: new Map() };
      trackedRuns.set(identityKey, entry);
    } else {
      trackedRuns.delete(identityKey);
      trackedRuns.set(identityKey, entry);
    }
    while (trackedRuns.size > MAX_TRACKED_RUNS) {
      const oldest = trackedRuns.keys().next().value;
      if (oldest === undefined) break;
      trackedRuns.delete(oldest);
    }
    return entry;
  }

  function rememberRunId(entry: TrackedRunState, runId: string): number {
    let order = entry.knownRunIds.get(runId);
    if (order === undefined) {
      order = ++runSeq;
      entry.knownRunIds.set(runId, order);
      while (entry.knownRunIds.size > MAX_KNOWN_RUNS_PER_THREAD) {
        const oldest = entry.knownRunIds.keys().next().value;
        if (oldest === undefined) break;
        entry.knownRunIds.delete(oldest);
      }
    }
    return order;
  }

  function isOlderThanCurrentRun(entry: TrackedRunState, incomingRunId: string | undefined): boolean {
    if (!incomingRunId) return false;
    if (entry.activeRunId && incomingRunId !== entry.activeRunId) {
      return true;
    }
    if (entry.runId && incomingRunId !== entry.runId) {
      const currentOrder = entry.knownRunIds.get(entry.runId);
      const incomingOrder = entry.knownRunIds.get(incomingRunId);
      if (currentOrder !== undefined && incomingOrder !== undefined && incomingOrder < currentOrder) {
        return true;
      }
    }
    return false;
  }

  function rememberSnapshotTask(item: WorkbenchTaskItem): void {
    lastSnapshotTasks.delete(item.identityKey);
    lastSnapshotTasks.set(item.identityKey, item);
    while (lastSnapshotTasks.size > MAX_CACHED_TASKS) {
      const oldest = lastSnapshotTasks.keys().next().value;
      if (oldest === undefined) break;
      lastSnapshotTasks.delete(oldest);
    }
  }

  function flushSseChange(): void {
    sseCoalesceTimer = undefined;
    const change = pendingSseChange;
    pendingSseChange = null;
    if (!change || sseClients.size === 0) return;
    const payload: WorkbenchChangedEvent = {
      reason: change.reason,
      ...(!change.multiAgent && change.agent ? { agent: change.agent } : {}),
      ...(!change.multiThread && !change.multiAgent && change.threadId ? { threadId: change.threadId } : {}),
      at: new Date(now()).toISOString(),
    };
    const frame = `event: changed\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...sseClients]) {
      try {
        if (client.res.writableEnded || client.res.destroyed) {
          client.cleanup();
          continue;
        }
        client.res.write(frame);
      } catch {
        client.cleanup();
      }
    }
  }

  function scheduleSseChange(reason: string, agent?: WorkbenchAgent, threadId?: string): void {
    if (sseClients.size === 0) return;
    if (!pendingSseChange) {
      pendingSseChange = { reason, agent, threadId, multiAgent: false, multiThread: false };
    } else {
      pendingSseChange.reason = reason;
      if (agent && pendingSseChange.agent && pendingSseChange.agent !== agent) {
        pendingSseChange.multiAgent = true;
      } else if (agent && !pendingSseChange.agent) {
        pendingSseChange.agent = agent;
      }
      if (threadId && pendingSseChange.threadId && pendingSseChange.threadId !== threadId) {
        pendingSseChange.multiThread = true;
      } else if (threadId && !pendingSseChange.threadId) {
        pendingSseChange.threadId = threadId;
      }
    }
    if (!sseCoalesceTimer) {
      sseCoalesceTimer = setTimeout(flushSseChange, sseCoalesceMs);
      sseCoalesceTimer.unref?.();
    }
  }

  function recordBroadcastState(message: ServerMessage): {
    notify: boolean;
    reason?: string | undefined;
    agent?: WorkbenchAgent | undefined;
    threadId?: string | undefined;
  } {
    const atIso = new Date(now()).toISOString();

    if (message.type === 'bridge.status') {
      return { notify: true, reason: 'bridge_status', agent: 'codex' };
    }
    if (message.type === 'questions.snapshot') {
      return { notify: true, reason: 'questions_changed', agent: 'codex' };
    }
    if (
      message.type === 'server.request'
      || message.type === 'server.request.resolved'
      || message.type === 'server.request.failed'
      || message.type === 'server.request.snapshot'
    ) {
      const params = message.type === 'server.request' ? asRecord(message.params) : {};
      const threadId = typeof params.threadId === 'string' ? params.threadId : undefined;
      return { notify: true, reason: message.type, agent: 'codex', threadId };
    }
    if (message.type !== 'event') {
      return { notify: false };
    }

    const method = message.method;
    const params = asRecord(message.params);

    if (method.startsWith('provider/antigravity/')) {
      const conversationId = typeof params.conversationId === 'string' ? params.conversationId : undefined;
      if (conversationId && method === 'provider/antigravity/conversation/changed') {
        const key = makeIdentityKey('antigravity', undefined, conversationId);
        const entry = touchTrackedRun(key);
        entry.lastActivityAt = optionalIsoTimestamp(params.updatedAt) ?? atIso;
        const rev = typeof params.revision === 'string' ? params.revision : undefined;
        if (rev) {
          rememberRunId(entry, rev);
          entry.runId = rev;
        }
      }
      return { notify: true, reason: method, agent: 'antigravity', threadId: conversationId };
    }

    if (method.startsWith('provider/claude/')) {
      const conversation = asRecord(params.conversation);
      const conversationId = typeof params.conversationId === 'string'
        ? params.conversationId
        : typeof conversation.id === 'string'
          ? conversation.id
          : undefined;
      if (conversationId && method === 'provider/claude/conversation/changed') {
        const scope = claudeScopeOf(conversation.runtime, conversation.scope);
        const key = makeIdentityKey('claude', scope, conversationId);
        const entry = touchTrackedRun(key);
        const nextStatus = typeof asRecord(conversation.desktop).status === 'string' && asRecord(conversation.desktop).status !== 'idle'
          ? String(asRecord(conversation.desktop).status)
          : typeof conversation.status === 'string'
            ? conversation.status
            : undefined;
        const turnId = typeof conversation.cliTurn === 'string'
          ? conversation.cliTurn
          : typeof asRecord(conversation.desktop).turn === 'string'
            ? String(asRecord(conversation.desktop).turn)
            : undefined;

        if (nextStatus === 'running') {
          const wasRunning = entry.status === 'running';
          if (turnId) {
            rememberRunId(entry, turnId);
            entry.activeRunId = turnId;
            entry.runId = turnId;
          }
          entry.status = 'running';
          entry.hasExplicitCompletion = false;
          entry.latestStep = '正在执行当前轮次';
          entry.startedAt = optionalIsoTimestamp(conversation.startedAt) ?? (wasRunning ? entry.startedAt : atIso);
          entry.endedAt = undefined;
        } else if (nextStatus === 'error' || Boolean(conversation.error)) {
          if (!isOlderThanCurrentRun(entry, turnId)) {
            entry.activeRunId = undefined;
            entry.status = 'failed';
            entry.hasExplicitCompletion = false;
            entry.latestStep = '本轮执行失败';
            entry.endedAt = optionalIsoTimestamp(conversation.updatedAt) ?? atIso;
          }
        } else if (nextStatus === 'idle' && entry.lastObservedProviderStatus === 'running') {
          if (!isOlderThanCurrentRun(entry, turnId)) {
            entry.activeRunId = undefined;
            if (entry.status !== 'interrupted') {
              entry.status = 'completed';
              entry.hasExplicitCompletion = true;
              entry.latestStep = '本轮已完成';
              entry.endedAt = optionalIsoTimestamp(conversation.updatedAt) ?? atIso;
            }
          }
        }
        if (nextStatus) entry.lastObservedProviderStatus = nextStatus;
        entry.lastActivityAt = optionalIsoTimestamp(conversation.updatedAt) ?? atIso;
      } else if (conversationId && method === 'provider/claude/operation/changed') {
        const kind = typeof params.kind === 'string' ? params.kind : '';
        const opStatus = typeof params.status === 'string' ? params.status : '';
        if (kind === 'stop' && opStatus === 'applied') {
          for (const [key, entry] of trackedRuns) {
            if (key.startsWith('claude|') && key.endsWith(`|${conversationId}`)) {
              entry.activeRunId = undefined;
              entry.status = 'interrupted';
              entry.hasExplicitCompletion = false;
              entry.latestStep = '本轮已停止';
              entry.endedAt = atIso;
              entry.lastActivityAt = atIso;
            }
          }
        }
      }
      return { notify: true, reason: method, agent: 'claude', threadId: conversationId };
    }

    // Ignore high-frequency streaming deltas for SSE churn & private reasoning.
    if (
      method === 'item/agentMessage/delta'
      || method === 'item/commandExecution/outputDelta'
      || method === 'item/plan/delta'
      || method.startsWith('item/reasoning/')
    ) {
      return { notify: false };
    }

    const threadId = typeof params.threadId === 'string'
      ? params.threadId
      : typeof asRecord(params.thread).id === 'string'
        ? String(asRecord(params.thread).id)
        : undefined;

    if (threadId) {
      const key = makeIdentityKey('codex', undefined, threadId);
      if (method === 'thread/deleted' || method === 'thread/archived') {
        trackedRuns.delete(key);
        lastSnapshotTasks.delete(key);
        return { notify: true, reason: method, agent: 'codex', threadId };
      }

      if (method === 'turn/started') {
        const turn = asRecord(params.turn);
        const turnId = typeof turn.id === 'string' && turn.id
          ? turn.id
          : typeof params.turnId === 'string' && params.turnId
            ? params.turnId
            : undefined;
        const entry = touchTrackedRun(key);
        if (turnId) {
          rememberRunId(entry, turnId);
          entry.activeRunId = turnId;
          entry.runId = turnId;
        }
        entry.status = 'running';
        entry.hasExplicitCompletion = false;
        entry.latestStep = '正在执行当前轮次';
        entry.startedAt = optionalIsoTimestamp(turn.startedAt) ?? atIso;
        entry.endedAt = undefined;
        entry.planProgress = undefined;
        entry.livePlan = undefined;
        entry.lastActivityAt = atIso;
        return { notify: true, reason: method, agent: 'codex', threadId };
      }

      if (method === 'turn/plan/updated') {
        const turnId = typeof params.turnId === 'string' && params.turnId
          ? params.turnId
          : typeof asRecord(params.turn).id === 'string' && String(asRecord(params.turn).id)
            ? String(asRecord(params.turn).id)
            : undefined;
        const entry = touchTrackedRun(key);
        if (isOlderThanCurrentRun(entry, turnId)) {
          return { notify: false };
        }
        // Ignore stale plan updates targeting an already-finished run.
        if (!entry.activeRunId && entry.status && entry.status !== 'running' && turnId && entry.runId && turnId === entry.runId) {
          return { notify: false };
        }
        if (turnId) {
          rememberRunId(entry, turnId);
          if (!entry.activeRunId && !entry.status) entry.runId = turnId;
        }
        const extractedPlan = extractRealPlanFromItem(params, `live-plan:${turnId ?? 'current'}`, { startedAt: atIso });
        const planStepLabel = extractedPlan.activeStepTitle
          ?? (extractedPlan.planProgress
            ? `更新执行计划（${extractedPlan.planProgress.completedSteps}/${extractedPlan.planProgress.totalSteps}）`
            : '更新执行计划');
        entry.planProgress = extractedPlan.planProgress;
        entry.livePlan = {
          turnId: turnId ?? entry.activeRunId ?? entry.runId,
          planProgress: extractedPlan.planProgress,
          steps: extractedPlan.steps,
          currentStep: planStepLabel,
          updatedAt: atIso,
        };
        entry.latestStep = planStepLabel;
        entry.lastActivityAt = atIso;
        return { notify: true, reason: method, agent: 'codex', threadId };
      }

      if (method === 'turn/completed') {
        const turn = asRecord(params.turn);
        const turnId = typeof turn.id === 'string' && turn.id
          ? turn.id
          : typeof params.turnId === 'string' && params.turnId
            ? params.turnId
            : undefined;
        const entry = touchTrackedRun(key);
        // Late completion events from an older turn MUST NOT close or overwrite a newer active run.
        if (isOlderThanCurrentRun(entry, turnId)) {
          return { notify: false };
        }
        if (turnId) {
          rememberRunId(entry, turnId);
          entry.runId = turnId;
        }
        entry.activeRunId = undefined;
        entry.livePlan = undefined;
        if (!entry.startedAt) entry.startedAt = optionalIsoTimestamp(turn.startedAt);
        entry.endedAt = optionalIsoTimestamp(turn.completedAt) ?? atIso;
        entry.lastActivityAt = atIso;
        const turnStatus = typeof turn.status === 'string' ? turn.status : undefined;
        if (turnStatus === 'failed') {
          entry.status = 'failed';
          entry.hasExplicitCompletion = false;
          entry.latestStep = '本轮执行失败';
        } else if (turnStatus === 'interrupted' || turnStatus === 'cancelled' || turnStatus === 'canceled') {
          entry.status = 'interrupted';
          entry.hasExplicitCompletion = false;
          entry.latestStep = '本轮已中断';
        } else if (turnStatus === 'completed') {
          entry.status = 'completed';
          entry.hasExplicitCompletion = true;
          entry.latestStep = '本轮已完成';
        } else {
          entry.status = undefined;
          entry.hasExplicitCompletion = false;
        }
        // Extract visible final assistant message summary if included in turn.items (NEVER reasoning/stdout).
        const items = Array.isArray(turn.items) ? turn.items : [];
        for (let i = items.length - 1; i >= 0; i--) {
          const item = asRecord(items[i]);
          if (item.type === 'agentMessage' && typeof item.text === 'string') {
            const safe = sanitizeSummary(item.text);
            if (safe) {
              entry.summary = safe;
              break;
            }
          }
        }
        return { notify: true, reason: method, agent: 'codex', threadId };
      }

      if (method === 'item/started' || method === 'item/completed') {
        const item = asRecord(params.item);
        const turnId = typeof params.turnId === 'string' && params.turnId
          ? params.turnId
          : typeof item.turnId === 'string' && item.turnId
            ? item.turnId
            : undefined;
        const entry = touchTrackedRun(key);
        if (isOlderThanCurrentRun(entry, turnId)) {
          return { notify: false };
        }
        entry.lastActivityAt = atIso;
        if (item.type === 'agentMessage' && typeof item.text === 'string') {
          const safe = sanitizeSummary(item.text);
          if (safe) entry.summary = safe;
          if (method === 'item/completed') entry.latestStep = '已输出最新回复';
        } else if (item.type === 'commandExecution') {
          entry.latestStep = method === 'item/started'
            ? '正在执行命令'
            : item.status === 'failed'
              ? '命令执行失败'
              : '已完成命令检查';
        } else if (item.type === 'fileChange' || item.type === 'patch') {
          entry.latestStep = method === 'item/started' ? '正在修改文件' : '已完成文件变更';
        } else if (item.type === 'webSearch') {
          entry.latestStep = method === 'item/started' ? '正在检索信息' : '已完成信息检索';
        } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall' || item.type === 'toolCall') {
          entry.latestStep = method === 'item/started' ? '正在调用工具' : '已完成工具调用';
        } else if (item.type === 'plan' || item.type === 'todo' || item.type === 'todoList' || item.type === 'checklist') {
          const extractedPlan = extractRealPlanFromItem(item, `live-plan:${turnId ?? 'current'}`, { startedAt: atIso });
          const planStepLabel = extractedPlan.activeStepTitle
            ?? (extractedPlan.planProgress
              ? `更新执行计划（${extractedPlan.planProgress.completedSteps}/${extractedPlan.planProgress.totalSteps}）`
              : '更新执行计划');
          entry.planProgress = extractedPlan.planProgress;
          entry.livePlan = {
            turnId: turnId ?? entry.activeRunId ?? entry.runId,
            planProgress: extractedPlan.planProgress,
            steps: extractedPlan.steps,
            currentStep: planStepLabel,
            updatedAt: atIso,
          };
          entry.latestStep = planStepLabel;
        }
        return { notify: true, reason: method, agent: 'codex', threadId };
      }

      if (method === 'error') {
        const turnId = typeof params.turnId === 'string' && params.turnId ? params.turnId : undefined;
        const entry = touchTrackedRun(key);
        if (params.willRetry !== true && !isOlderThanCurrentRun(entry, turnId)) {
          entry.lastActivityAt = atIso;
          entry.latestStep = '执行遇到错误';
        }
        return { notify: true, reason: method, agent: 'codex', threadId };
      }

      if (method.startsWith('thread/')) {
        return { notify: true, reason: method, agent: 'codex', threadId };
      }
    }

    if (method.startsWith('thread/') || method === 'remote/connected') {
      return { notify: true, reason: method, agent: 'codex' };
    }

    return { notify: false };
  }

  function handleBroadcast(message: ServerMessage): void {
    const result = recordBroadcastState(message);
    if (result.notify && result.reason) {
      scheduleSseChange(result.reason, result.agent, result.threadId);
    }
  }

  function normalizeCodexThread(
    raw: unknown,
    pendingRequests: CodexPendingRequest[],
    codexOnline: boolean,
    nowMs: number,
    fallbackIso: string,
  ): WorkbenchTaskItem | null {
    const t = asRecord(raw);
    const id = typeof t.id === 'string' ? t.id.trim() : '';
    if (!id || !SAFE_TASK_ID_RE.test(id)) return null;
    if (t.archived === true) return null;
    if (!isTaskThread(t as { ephemeral?: boolean; source?: unknown; threadSource?: string | null })) return null;

    const identityKey = makeIdentityKey('codex', undefined, id);
    const tracked = trackedRuns.get(identityKey);

    const statusObj = asRecord(t.status);
    const statusType = typeof statusObj.type === 'string' ? statusObj.type : 'unknown';
    const activeFlags = Array.isArray(statusObj.activeFlags) ? statusObj.activeFlags.map(asRecord) : [];
    const hasApprovalFlag = activeFlags.some(flag => flag.type === 'waitingOnApproval');
    const hasUserInputFlag = activeFlags.some(flag => flag.type === 'waitingOnUserInput');

    const turns = Array.isArray(t.turns) ? t.turns.map(asRecord) : [];
    const latestTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
    const latestTurnId = typeof latestTurn?.id === 'string' ? latestTurn.id : undefined;
    const latestTurnStatus = typeof latestTurn?.status === 'string'
      ? latestTurn.status
      : typeof t.lastTurnStatus === 'string'
        ? t.lastTurnStatus
        : undefined;
    const liveReportedTurnId = (typeof t.activeTurnId === 'string' && t.activeTurnId ? t.activeTurnId : undefined)
      ?? (latestTurnStatus === 'inProgress' ? latestTurnId : undefined);

    let pendingApprovals = 0;
    let liveQuestionRequests = 0;
    let pendingQuestions = countQuestionIds(options.codex.getPendingQuestionIds(id));
    for (const req of pendingRequests) {
      const params = asRecord(req.params);
      const reqThreadId = typeof params.threadId === 'string'
        ? params.threadId
        : typeof params.conversationId === 'string'
          ? params.conversationId
          : '';
      if (reqThreadId !== id) continue;
      const reqTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
      const matchesLiveReported = Boolean(liveReportedTurnId && reqTurnId === liveReportedTurnId);
      if (!matchesLiveReported && tracked && isOlderThanCurrentRun(tracked, reqTurnId)) continue;
      if (isQuestionMethodOrRequest(req.method, params)) {
        pendingQuestions += 1;
        liveQuestionRequests += 1;
      } else {
        pendingApprovals += 1;
      }
    }

    const updatedAt = toIsoTimestamp(t.updatedAt, fallbackIso);
    const trackedIsFreshActive = Boolean(
      tracked?.activeRunId
      && tracked.status === 'running'
      && (!latestTurn || latestTurnId !== tracked.activeRunId || latestTurnStatus === 'inProgress'),
    );
    const trackedHasLiveOutcome = Boolean(
      tracked
      && !tracked.activeRunId
      && tracked.status
      && (!latestTurnId || !tracked.runId || latestTurnId === tracked.runId || !tracked.knownRunIds.has(latestTurnId)),
    );

    const explicitActiveTurnId = (trackedIsFreshActive ? tracked?.activeRunId : undefined)
      ?? (typeof t.activeTurnId === 'string' && t.activeTurnId ? t.activeTurnId : undefined)
      ?? (latestTurnStatus === 'inProgress' ? latestTurnId : undefined);
    const runId = explicitActiveTurnId ?? latestTurnId ?? tracked?.runId;

    let state: WorkbenchTaskState;
    let idleHint = false;
    let hasExplicitCompletion = false;
    let waitReason: string | undefined;

    if (pendingApprovals > 0 || hasApprovalFlag) {
      state = 'waiting_approval';
      pendingApprovals = Math.max(pendingApprovals, 1);
      waitReason = pendingApprovals > 1 ? `有 ${pendingApprovals} 项待审批操作` : '等待批准命令或权限操作';
    } else if (pendingQuestions > 0 || hasUserInputFlag) {
      state = 'waiting_question';
      pendingQuestions = Math.max(pendingQuestions, 1);
      waitReason = pendingQuestions > 1 ? `有 ${pendingQuestions} 个待回答问题` : '等待你的回复或选择';
    } else if (statusType === 'active' || trackedIsFreshActive || latestTurnStatus === 'inProgress') {
      state = 'running';
    } else if (statusType === 'systemError' || latestTurnStatus === 'failed' || (trackedHasLiveOutcome && tracked?.status === 'failed')) {
      state = 'failed';
      waitReason = '最近一轮执行失败，请查看详情';
    } else if (
      latestTurnStatus === 'interrupted'
      || latestTurnStatus === 'cancelled'
      || latestTurnStatus === 'canceled'
      || (trackedHasLiveOutcome && tracked?.status === 'interrupted')
    ) {
      state = 'interrupted';
      waitReason = '最近一轮已中断或取消';
    } else if (
      latestTurnStatus === 'completed'
      || (trackedHasLiveOutcome && tracked?.hasExplicitCompletion === true && tracked.status === 'completed')
    ) {
      state = 'completed';
      hasExplicitCompletion = true;
    } else {
      state = 'unknown';
      idleHint = statusType === 'idle';
    }

    const title = sanitizeTitle(t.name || t.preview);
    const project = sanitizeProjectName(t.projectName, t.cwd, 'Codex 工作区');
    const workspace = sanitizeWorkspacePath(t.cwd);
    const summary = tracked?.summary || sanitizeSummary(t.preview) || '';
    const latestStep = tracked?.latestStep ?? (
      state === 'waiting_approval' ? '等待审批'
        : state === 'waiting_question' ? '等待回答'
          : state === 'running' ? '正在执行'
            : state === 'completed' ? '本轮已完成'
              : state === 'failed' ? '本轮执行失败'
                : state === 'interrupted' ? '本轮已中断'
                  : idleHint ? '当前空闲'
                    : undefined
    );
    const lastActivityAt = tracked?.lastActivityAt && tracked.lastActivityAt > updatedAt
      ? tracked.lastActivityAt
      : updatedAt;

    const currentTurnForPlan = explicitActiveTurnId ?? latestTurnId;
    const livePlanMatchesCurrentTurn = Boolean(
      isActiveTaskState(state)
      && tracked?.livePlan
      && (!tracked.livePlan.turnId || !currentTurnForPlan || tracked.livePlan.turnId === currentTurnForPlan),
    );
    let planProgress: PlanProgress | undefined = livePlanMatchesCurrentTurn
      ? tracked!.livePlan!.planProgress
      : (isActiveTaskState(state) || (state === 'completed' && trackedHasLiveOutcome))
        ? tracked?.planProgress
        : undefined;
    if (!livePlanMatchesCurrentTurn && !planProgress && Array.isArray(latestTurn?.items)) {
      for (const rawTurnItem of latestTurn.items) {
        const ti = asRecord(rawTurnItem);
        if (ti.type === 'plan' || ti.type === 'todo' || ti.type === 'todoList' || ti.type === 'checklist') {
          const extractedPlan = extractRealPlanFromItem(ti, 'turn-plan', {});
          planProgress = extractedPlan.planProgress;
        }
      }
    }
    const effectiveCurrentStep = livePlanMatchesCurrentTurn && tracked?.livePlan?.currentStep
      ? tracked.livePlan.currentStep
      : latestStep;

    const turnStartedAt = optionalIsoTimestamp(latestTurn?.startedAt)
      ?? (trackedIsFreshActive || trackedHasLiveOutcome ? tracked?.startedAt : undefined);
    const turnEndedAt = optionalIsoTimestamp(latestTurn?.completedAt)
      ?? (trackedHasLiveOutcome ? tracked?.endedAt : undefined);
    const turnDurationMs = typeof latestTurn?.durationMs === 'number' && Number.isFinite(latestTurn.durationMs)
      ? latestTurn.durationMs
      : undefined;

    const progress = buildTaskProgress({
      state,
      nowMs,
      currentStep: effectiveCurrentStep,
      startedAt: turnStartedAt,
      endedAt: turnEndedAt,
      durationMs: turnDurationMs,
      planProgress,
      stale: !codexOnline,
      note: !codexOnline ? 'Codex Desktop 离线，暂无法获取实时进度。' : waitReason,
    });

    const composer = buildCodexComposer({
      online: codexOnline,
      state,
      activeTurnId: isActiveTaskState(state) ? explicitActiveTurnId : undefined,
      hasLiveQuestionRequest: liveQuestionRequests > 0 || hasUserInputFlag,
    });

    return {
      identityKey,
      agent: 'codex',
      id,
      ...(runId ? { runId } : {}),
      title,
      project,
      ...(workspace ? { workspace } : {}),
      state,
      stateLabel: labelForState(state, idleHint),
      group: groupForState(state),
      ...(waitReason ? { waitReason } : {}),
      ...(pendingApprovals > 0 ? { pendingApprovals } : {}),
      ...(pendingQuestions > 0 ? { pendingQuestions } : {}),
      summary,
      ...(latestStep ? { latestStep } : {}),
      updatedAt,
      lastActivityAt,
      hasExplicitCompletion,
      openHint: openHintFor('codex'),
      progress,
      composer,
    };
  }

  function normalizeAntigravityConversation(
    raw: unknown,
    providerStatus: WorkbenchProviderStatus,
    capabilities: Record<string, boolean>,
    blockerSnapshot: AntigravityBlockerSnapshot | undefined,
    nowMs: number,
    fallbackIso: string,
  ): WorkbenchTaskItem | null {
    const providerOnline = providerStatus === 'ready';
    const c = asRecord(raw);
    const id = typeof c.id === 'string' ? c.id.trim() : '';
    if (!id || !SAFE_TASK_ID_RE.test(id)) return null;

    const scope = typeof c.scope === 'string' && c.scope.trim() ? c.scope.trim() : undefined;
    const identityKey = makeIdentityKey('antigravity', scope, id);
    const tracked = trackedRuns.get(identityKey);

    const rawStatus = typeof c.status === 'string' ? c.status : 'unknown';
    const rawBackgroundRunning = c.backgroundRunning === true;
    const rawBackgroundState = c.backgroundState === 'active' || c.backgroundState === 'stale'
      ? c.backgroundState
      : null;

    let pendingApprovals = 0;
    let pendingQuestions = 0;
    const blockers = blockerSnapshot?.blockers ?? [];
    for (const blocker of blockers) {
      if (blocker.turnScope !== 'live_pending') continue;
      const count = typeof blocker.count === 'number' && blocker.count > 0 ? blocker.count : 1;
      if (blocker.kind === 'approval_required') pendingApprovals += count;
      else if (blocker.kind === 'question_pending') pendingQuestions += count;
    }

    const completion = asRecord(c.completion);
    const completionOutcome = typeof completion.outcome === 'string' ? completion.outcome : undefined;
    const completionEndedAtMs = completion.endedAt ? Date.parse(String(completion.endedAt)) : 0;
    const completionValid = Boolean(
      completionOutcome
      && !isAntigravityCompletionSuperseded(c, Number.isFinite(completionEndedAtMs) ? completionEndedAtMs : 0),
    );
    const queuedOp = asRecord(c.queuedOperation);
    const hasPendingQueue = queuedOp.status === 'pending';

    let state: WorkbenchTaskState;
    let idleHint = false;
    let hasExplicitCompletion = false;
    let waitReason: string | undefined;
    let backgroundRunning: boolean | undefined;
    let backgroundState: 'active' | 'stale' | null | undefined;
    let latestStep: string | undefined;

    if (pendingApprovals > 0) {
      state = 'waiting_approval';
      waitReason = pendingApprovals > 1 ? `有 ${pendingApprovals} 项待审批操作` : '等待你在 Antigravity 中批准操作';
      latestStep = '等待审批';
    } else if (pendingQuestions > 0) {
      state = 'waiting_question';
      waitReason = pendingQuestions > 1 ? `有 ${pendingQuestions} 个待回答问题` : '等待你在 Antigravity 中回复问题';
      latestStep = '等待回答';
    } else if (rawStatus === 'waiting') {
      state = 'waiting_approval';
      pendingApprovals = 1;
      waitReason = blockerSnapshot?.waitingDetailStatus === 'unavailable'
        ? '等待你在 Antigravity 中确认或回复（详情待核实）'
        : '等待你在 Antigravity 中确认或回复';
      latestStep = '等待处理';
    } else if (rawStatus === 'running') {
      // Foreground active + background active MUST be counted ONCE as foreground running!
      state = 'running';
      backgroundRunning = rawBackgroundRunning;
      backgroundState = rawBackgroundRunning ? 'active' : rawBackgroundState;
      latestStep = rawBackgroundRunning ? '前台运行中（含后台活动）' : '前台正在运行';
    } else if (rawBackgroundState === 'stale' || (!providerOnline && rawBackgroundRunning)) {
      state = 'stale_unverified';
      backgroundRunning = false;
      backgroundState = 'stale';
      waitReason = '后台状态已过期，待核实';
      latestStep = '后台状态已过期，待核实';
    } else if (rawBackgroundRunning || rawBackgroundState === 'active') {
      state = 'background_running';
      backgroundRunning = true;
      backgroundState = 'active';
      latestStep = '前台已结束，后台任务仍在运行';
    } else if (hasPendingQueue) {
      state = 'queued';
      latestStep = '存在排队中的消息';
    } else if (completionValid && completionOutcome === 'failed') {
      state = 'failed';
      waitReason = '最近一轮执行失败';
      latestStep = '本轮执行失败';
    } else if (
      completionValid
      && (completionOutcome === 'cancelled' || completionOutcome === 'canceled' || completionOutcome === 'interrupted')
    ) {
      state = 'interrupted';
      waitReason = '最近一轮已取消或中断';
      latestStep = '本轮已取消';
    } else if (completionValid && (completionOutcome === 'completed' || completionOutcome === 'finished')) {
      state = 'completed';
      hasExplicitCompletion = true;
      latestStep = '本轮已完成';
    } else if (!providerOnline && rawStatus === 'unknown') {
      state = 'offline';
      waitReason = 'Antigravity 桌面桥离线';
      latestStep = '桌面桥离线';
    } else {
      state = 'unknown';
      idleHint = rawStatus === 'idle';
      latestStep = idleHint ? '当前空闲' : undefined;
    }

    const projectObj = asRecord(c.project);
    const workspaces = Array.isArray(projectObj.workspaces) ? projectObj.workspaces : [];
    const singleWorkspace = workspaces.length <= 1 ? (projectObj.workspace ?? workspaces[0]) : undefined;
    const workspace = sanitizeWorkspacePath(c.workspace ?? singleWorkspace);
    const project = sanitizeProjectName(projectObj.name, workspace, 'Antigravity 工作区');
    const title = sanitizeTitle(c.title, 'Antigravity 会话');
    const updatedAt = toIsoTimestamp(c.updatedAt, fallbackIso);
    const runtimeObj = asRecord(c.runtime);
    const lastHook = asRecord(runtimeObj.lastEvent);
    const bgUpdatedAt = optionalIsoTimestamp(c.backgroundUpdatedAt);
    const lastHookAt = optionalIsoTimestamp(lastHook.at);
    const completionEndedAt = completionValid ? optionalIsoTimestamp(completion.endedAt) : undefined;
    const lastActivityAt = bgUpdatedAt
      ?? lastHookAt
      ?? completionEndedAt
      ?? tracked?.lastActivityAt
      ?? updatedAt;
    const runId = (typeof completion.revision === 'string' && completion.revision)
      || (typeof c.revision === 'string' && c.revision)
      || tracked?.runId;
    const summary = sanitizeSummary(c.summary ?? c.preview) || '';

    const realRunStartedAt = optionalIsoTimestamp(runtimeObj.startedAt ?? c.runStartedAt);
    const progressStartedAt = state === 'background_running'
      ? (realRunStartedAt ?? bgUpdatedAt ?? lastHookAt)
      : state === 'queued'
        ? optionalIsoTimestamp(queuedOp.createdAt)
        : realRunStartedAt;

    const progress = buildTaskProgress({
      state,
      nowMs,
      currentStep: latestStep,
      startedAt: progressStartedAt,
      endedAt: completionEndedAt,
      isBackground: state === 'background_running',
      stale: !providerOnline || state === 'stale_unverified',
      note: !providerOnline
        ? 'Antigravity 桌面桥离线，状态可能已过期。'
        : state === 'stale_unverified'
          ? '后台状态已过期或待核实，未推断进度。'
          : state === 'background_running'
            ? 'Antigravity 前台空闲，后台任务持续活动中。'
            : waitReason,
    });

    const composer = buildAntigravityComposer({
      providerStatus,
      capabilities,
      state,
      rawStatus,
      revision: typeof c.revision === 'string' && c.revision ? c.revision : null,
      nativeRevision: typeof c.nativeRevision === 'string' && c.nativeRevision ? c.nativeRevision : null,
      canSteer: c.canSteer === true,
      canQueue: c.canQueue === true,
      canStopNext: c.canStopNext === true,
      backgroundRunning: rawBackgroundRunning || state === 'background_running',
      backgroundState: backgroundState ?? rawBackgroundState,
    });

    return {
      identityKey,
      agent: 'antigravity',
      id,
      ...(scope ? { scope } : {}),
      ...(runId ? { runId } : {}),
      title,
      project,
      ...(workspace ? { workspace } : {}),
      state,
      stateLabel: labelForState(state, idleHint),
      group: groupForState(state),
      ...(waitReason ? { waitReason } : {}),
      ...(pendingApprovals > 0 ? { pendingApprovals } : {}),
      ...(pendingQuestions > 0 ? { pendingQuestions } : {}),
      summary,
      ...(latestStep ? { latestStep } : {}),
      updatedAt,
      lastActivityAt,
      ...(backgroundRunning !== undefined ? { backgroundRunning } : {}),
      ...(backgroundState !== undefined ? { backgroundState } : {}),
      hasExplicitCompletion,
      openHint: openHintFor('antigravity'),
      progress,
      composer,
    };
  }

  function normalizeClaudeConversation(
    raw: unknown,
    providerStatus: WorkbenchProviderStatus,
    capabilities: Record<string, boolean>,
    nowMs: number,
    fallbackIso: string,
  ): WorkbenchTaskItem | null {
    const c = asRecord(raw);
    const id = typeof c.id === 'string' ? c.id.trim() : '';
    if (!id || !SAFE_TASK_ID_RE.test(id)) return null;

    const runtimeObj = asRecord(c.runtime);
    const scope = claudeScopeOf(c.runtime, c.scope);
    const runtimeKey = typeof runtimeObj.key === 'string' && runtimeObj.key.trim()
      ? runtimeObj.key.trim()
      : scope;
    const runtimeLabel = typeof runtimeObj.label === 'string' && runtimeObj.label.trim()
      ? runtimeObj.label.trim()
      : runtimeObj.kind === 'wsl'
        ? 'WSL'
        : 'Windows 本机';
    const identityKey = makeIdentityKey('claude', scope, id);
    const tracked = trackedRuns.get(identityKey);

    const desktopMeta = extractClaudeDesktopMeta(c);
    const desktop = desktopMeta.desktop;
    const hasDesktop = desktopMeta.hasDesktopObject;
    const desktopStatus = typeof desktop.status === 'string' ? desktop.status : undefined;
    const baseStatus = typeof c.status === 'string' ? c.status : 'unknown';
    const effectiveStatus = desktopStatus && desktopStatus !== 'idle' ? desktopStatus : baseStatus;

    let pendingApprovals = 0;
    let pendingQuestions = 0;
    const seenRequestIds = new Set<string>();
    for (const list of [desktop.requests, c.requests]) {
      if (!Array.isArray(list)) continue;
      for (const reqRaw of list) {
        const req = asRecord(reqRaw);
        const reqId = typeof req.id === 'string' ? req.id : '';
        if (reqId) {
          if (seenRequestIds.has(reqId)) continue;
          seenRequestIds.add(reqId);
        }
        if (isRequestResolvedOrExpired(req, nowMs)) continue;
        const toolName = typeof req.toolName === 'string' ? req.toolName : '';
        if (isQuestionMethodOrRequest(toolName, req)) {
          pendingQuestions += 1;
        } else {
          pendingApprovals += 1;
        }
      }
    }

    const completion = asRecord(c.completion);
    const explicitOutcome = typeof completion.outcome === 'string'
      ? completion.outcome
      : typeof c.lastTurnStatus === 'string'
        ? c.lastTurnStatus
        : typeof c.turnStatus === 'string'
          ? c.turnStatus
          : undefined;

    const queuedAppends = Array.isArray(desktop.queuedAppends) ? desktop.queuedAppends : [];
    const cliTurn = typeof c.cliTurn === 'string' && c.cliTurn.trim() ? c.cliTurn.trim() : null;
    const desktopBinding = desktopMeta.desktopBinding;
    const desktopTurn = desktopMeta.desktopTurn;
    const runId = cliTurn
      || desktopTurn
      || tracked?.activeRunId
      || tracked?.runId;

    let state: WorkbenchTaskState;
    let idleHint = false;
    let hasExplicitCompletion = false;
    let waitReason: string | undefined;
    let latestStep: string | undefined;

    if (pendingApprovals > 0) {
      state = 'waiting_approval';
      waitReason = pendingApprovals > 1 ? `有 ${pendingApprovals} 项待审批工具调用` : '等待批准 Claude 工具调用';
      latestStep = '等待审批';
    } else if (pendingQuestions > 0) {
      state = 'waiting_question';
      waitReason = pendingQuestions > 1 ? `有 ${pendingQuestions} 个待回答问题` : '等待你的回复或选择';
      latestStep = '等待回答';
    } else if (effectiveStatus === 'waiting') {
      state = 'waiting_approval';
      pendingApprovals = 1;
      waitReason = '等待权限审批或用户确认';
      latestStep = '等待处理';
    } else if (effectiveStatus === 'running') {
      state = 'running';
      latestStep = '正在执行';
    } else if (queuedAppends.length > 0 || c.queued === true) {
      state = 'queued';
      latestStep = '排队等待发送';
    } else if (c.accepted === true || tracked?.status === 'accepted') {
      state = 'accepted';
      latestStep = '请求已接收';
    } else if (effectiveStatus === 'error' || Boolean(c.error) || explicitOutcome === 'failed') {
      state = 'failed';
      waitReason = typeof c.error === 'string' && c.error.trim()
        ? sanitizeSummary(c.error, 120)
        : '最近一轮执行出错';
      latestStep = '本轮执行失败';
    } else if (
      explicitOutcome === 'interrupted'
      || explicitOutcome === 'cancelled'
      || explicitOutcome === 'canceled'
      || tracked?.status === 'interrupted'
    ) {
      state = 'interrupted';
      waitReason = '最近一轮已停止或中断';
      latestStep = '本轮已中断';
    } else if (
      explicitOutcome === 'completed'
      || explicitOutcome === 'finished'
      || (tracked?.hasExplicitCompletion === true && tracked.status === 'completed')
    ) {
      state = 'completed';
      hasExplicitCompletion = true;
      latestStep = '本轮已完成';
    } else {
      state = 'unknown';
      idleHint = effectiveStatus === 'idle';
      latestStep = idleHint ? '当前空闲' : undefined;
    }

    const projectObj = asRecord(c.project);
    const workspace = sanitizeWorkspacePath(projectObj.cwd ?? c.workspace);
    const project = sanitizeProjectName(projectObj.name, workspace, 'Claude 项目');
    const title = sanitizeTitle(c.title, 'Claude 会话');
    const updatedAt = toIsoTimestamp(c.updatedAt, fallbackIso);
    const startedAt = optionalIsoTimestamp(c.startedAt)
      ?? (isActiveTaskState(state) || state === 'completed' || state === 'failed' || state === 'interrupted'
        ? tracked?.startedAt
        : undefined);
    const endedAt = !isActiveTaskState(state)
      ? (optionalIsoTimestamp(completion.endedAt ?? c.endedAt) ?? tracked?.endedAt)
      : undefined;
    const lastActivityAt = tracked?.lastActivityAt && tracked.lastActivityAt > updatedAt
      ? tracked.lastActivityAt
      : startedAt && startedAt > updatedAt
        ? startedAt
        : updatedAt;
    const summary = sanitizeSummary(c.summary ?? c.preview) || '';

    const progress = buildTaskProgress({
      state,
      nowMs,
      currentStep: latestStep,
      startedAt,
      endedAt,
      stale: providerStatus !== 'ready',
      note: providerStatus !== 'ready' ? 'Claude 服务离线，暂无法获取实时进度。' : waitReason,
    });

    const composer = buildClaudeComposer({
      providerStatus,
      capabilities,
      state,
      runtimeKey,
      cliTurn,
      hasDesktopObject: desktopMeta.hasDesktopObject,
      desktopBinding: desktopMeta.desktopBinding,
      desktopTurn: desktopMeta.desktopTurn,
      desktopAppendTo: desktopMeta.desktopAppendTo,
      desktopControlsOff: desktopMeta.desktopControlsOff,
      desktopSendReady: desktopMeta.desktopSendReady,
      requiresHandoff: desktopMeta.requiresHandoff,
      conversationCanSend: typeof c.canSend === 'boolean' ? c.canSend : undefined,
      conversationCanStop: typeof c.canStop === 'boolean' ? c.canStop : undefined,
    });

    return {
      identityKey,
      agent: 'claude',
      id,
      scope,
      runtimeLabel,
      ...(runId ? { runId } : {}),
      title,
      project,
      ...(workspace ? { workspace } : {}),
      state,
      stateLabel: labelForState(state, idleHint),
      group: groupForState(state),
      ...(waitReason ? { waitReason } : {}),
      ...(pendingApprovals > 0 ? { pendingApprovals } : {}),
      ...(pendingQuestions > 0 ? { pendingQuestions } : {}),
      summary,
      ...(latestStep ? { latestStep } : {}),
      updatedAt,
      lastActivityAt,
      hasExplicitCompletion,
      openHint: openHintFor('claude', { claudeDesktop: hasDesktop, claudeWsl: runtimeObj.kind === 'wsl' }),
      progress,
      composer,
    };
  }

  function summarizeProviderCounts(
    agent: WorkbenchAgent,
    label: string,
    status: WorkbenchProviderStatus,
    statusLabel: string,
    items: WorkbenchTaskItem[],
    meta: {
      runtimeLabel?: string;
      partial: boolean;
      partialReason?: string;
      error?: string;
      capabilities: Record<string, boolean>;
    },
  ): WorkbenchProviderSummary {
    let runningCount = 0;
    let backgroundCount = 0;
    let needsMeCount = 0;
    let completedCount = 0;
    let failedCount = 0;

    for (const item of items) {
      if (item.state === 'waiting_approval' || item.state === 'waiting_question') {
        needsMeCount += 1;
      } else if (item.state === 'background_running') {
        backgroundCount += 1;
      } else if (item.state === 'running' || item.state === 'queued' || item.state === 'accepted') {
        runningCount += 1;
      } else if (item.state === 'completed' && item.hasExplicitCompletion) {
        completedCount += 1;
      } else if (item.state === 'failed') {
        failedCount += 1;
      }
    }

    return {
      agent,
      label,
      status,
      statusLabel,
      ...(meta.runtimeLabel ? { runtimeLabel: meta.runtimeLabel } : {}),
      runningCount,
      backgroundCount,
      needsMeCount,
      completedCount,
      failedCount,
      totalLoaded: items.length,
      partial: meta.partial,
      ...(meta.partialReason ? { partialReason: meta.partialReason } : {}),
      ...(meta.error ? { error: meta.error } : {}),
      lastSuccessAt: lastSuccessAt[agent],
      capabilities: meta.capabilities,
    };
  }

  async function paginateProvider<TItem>(
    agent: WorkbenchAgent,
    fetchPage: (cursor: string | null) => Promise<unknown>,
    deadlineAt: number,
    expectProviderField: boolean,
  ): Promise<{ rawItems: TItem[]; partial: boolean; partialReason?: string }> {
    const seenCursors = new Set<string>();
    const rawItems: TItem[] = [];
    let cursor: string | null = null;
    let pageCount = 0;
    let partial = false;
    let partialReason: string | undefined;

    while (pageCount < maxPagesPerProvider) {
      const remainingMs = Math.max(1, deadlineAt - now());
      if (remainingMs <= 1 && pageCount > 0) {
        partial = true;
        partialReason = '分页读取超时，已展示已获取的部分会话';
        break;
      }
      const page = await withDeadline(
        fetchPage(cursor),
        remainingMs,
        `${agent} 读取超时（>${providerTimeoutMs}ms）`,
      );
      const record = asRecord(page);
      if (!Array.isArray(record.data)) {
        throw new Error(`${agent} 返回了无效的会话列表结构。`);
      }
      if (expectProviderField && record.provider !== undefined && record.provider !== agent) {
        throw new Error(`${agent} 返回了不匹配的来源标识。`);
      }
      for (const entry of record.data) {
        rawItems.push(entry as TItem);
      }

      if (asRecord(record.snapshot).stale === true && !partialReason) {
        partial = true;
        partialReason = '列表快照正在后台更新，结果可能略有滞后';
      }
      if (record.indexing === true && !partialReason) {
        partial = true;
        partialReason = '目录仍在索引中，列表可能不完整';
      }
      if (record.truncated === true && !partialReason) {
        partial = true;
        partialReason = '列表已截断，仅展示部分会话';
      }

      const nextCursor = typeof record.nextCursor === 'string' && record.nextCursor.length > 0
        ? record.nextCursor
        : null;
      if (!nextCursor) break;

      if (nextCursor === cursor || seenCursors.has(nextCursor)) {
        partial = true;
        partialReason = '检测到重复分页游标，已停止继续翻页（列表可能不完整）';
        break;
      }
      if (pageCount + 1 >= maxPagesPerProvider) {
        partial = true;
        partialReason = '会话页数超过单次读取上限，列表已截断';
        break;
      }

      seenCursors.add(nextCursor);
      cursor = nextCursor;
      pageCount += 1;
    }

    return { rawItems, partial, ...(partialReason ? { partialReason } : {}) };
  }

  async function collectCodex(fresh: boolean, nowMs: number, nowIso: string): Promise<{
    summary: WorkbenchProviderSummary;
    tasks: WorkbenchTaskItem[];
    warning?: string;
  }> {
    const status = options.codex.getStatus();
    const statusLabel = codexStatusLabel(status);
    const canControl = status === 'ready' && Boolean(options.codex.request);
    const capabilities = {
      list: status === 'ready',
      history: status === 'ready',
      send: canControl,
      steer: canControl,
      queue: canControl,
      stop: canControl,
      readOnly: !canControl,
    };
    const deadlineAt = now() + providerTimeoutMs;

    if (status === 'offline') {
      const reason = 'Codex Desktop 离线，无法读取实时会话';
      return {
        summary: summarizeProviderCounts('codex', 'Codex', 'offline', statusLabel, [], {
          partial: true,
          partialReason: reason,
          capabilities,
        }),
        tasks: [],
        warning: `Codex：${reason}`,
      };
    }

    try {
      const { rawItems, partial, partialReason } = await paginateProvider<unknown>(
        'codex',
        cursor => options.codex.list(cursor, fresh && cursor === null),
        deadlineAt,
        false,
      );
      const pendingRequests = options.codex.getPendingServerRequests();
      const dedup = new Map<string, WorkbenchTaskItem>();
      for (const raw of rawItems) {
        const item = normalizeCodexThread(raw, pendingRequests, status === 'ready', nowMs, nowIso);
        if (item && !dedup.has(item.identityKey)) {
          dedup.set(item.identityKey, item);
        }
      }
      const tasks = [...dedup.values()];
      lastSuccessAt.codex = nowIso;
      return {
        summary: summarizeProviderCounts('codex', 'Codex', status, statusLabel, tasks, {
          partial,
          ...(partialReason ? { partialReason } : {}),
          capabilities,
        }),
        tasks,
        ...(partial && partialReason ? { warning: `Codex：${partialReason}` } : {}),
      };
    } catch (error) {
      const message = safeErrorMessage(error, 'Codex 会话读取失败');
      const isTimeout = error instanceof WorkbenchHttpError && error.code === 'timeout';
      const failedStatus: WorkbenchProviderStatus = options.codex.getStatus() === 'offline' ? 'offline' : 'error';
      return {
        summary: summarizeProviderCounts('codex', 'Codex', failedStatus, isTimeout ? '读取超时' : failedStatus === 'offline' ? '等待桌面连接' : '读取失败', [], {
          partial: true,
          partialReason: message,
          error: message,
          capabilities: { list: false, history: false, send: false, stop: false, readOnly: true },
        }),
        tasks: [],
        warning: `Codex：${message}`,
      };
    }
  }

  async function collectAntigravity(nowMs: number, nowIso: string): Promise<{
    summary: WorkbenchProviderSummary;
    tasks: WorkbenchTaskItem[];
    warning?: string;
  }> {
    const deadlineAt = now() + providerTimeoutMs;
    try {
      const statusSnap = await withDeadline(
        options.antigravity.statusSnapshot(),
        Math.max(1, deadlineAt - now()),
        `Antigravity 状态读取超时（>${providerTimeoutMs}ms）`,
      );

      if (statusSnap.status === 'unconfigured') {
        return {
          summary: summarizeProviderCounts('antigravity', 'Antigravity', 'unconfigured', statusSnap.label || '未启用', [], {
            partial: false,
            capabilities: { ...statusSnap.capabilities },
          }),
          tasks: [],
        };
      }

      const providerOnline = statusSnap.status === 'ready';
      const { rawItems, partial: pagePartial, partialReason: pageReason } = await paginateProvider<unknown>(
        'antigravity',
        cursor => options.antigravity.list(PAGE_LIMIT_PROVIDERS, cursor ?? undefined),
        deadlineAt,
        true,
      );

      // Probe blockers ONLY for live waiting items (bounded to avoid slow scrapes).
      const blockerMap = new Map<string, AntigravityBlockerSnapshot>();
      const waitingCandidates = rawItems
        .map(asRecord)
        .filter(item => typeof item.id === 'string' && (item.status === 'waiting'))
        .slice(0, 6);

      if (waitingCandidates.length > 0 && providerOnline) {
        await Promise.all(waitingCandidates.map(async item => {
          const id = String(item.id);
          const remaining = Math.max(1, deadlineAt - now());
          if (remaining < 100) return;
          try {
            const snap = await withDeadline(
              options.antigravity.peekBlockers(id, { state: 'waiting' }, options.lifetime),
              Math.min(1_500, remaining),
              'Antigravity 待处理状态探测超时',
            );
            blockerMap.set(id, snap);
          } catch {
            // Blocker probe failure degrades gracefully to unverified waiting state.
          }
        }));
      }

      const dedup = new Map<string, WorkbenchTaskItem>();
      for (const raw of rawItems) {
        const id = typeof asRecord(raw).id === 'string' ? String(asRecord(raw).id) : '';
        const item = normalizeAntigravityConversation(
          raw,
          statusSnap.status,
          statusSnap.capabilities,
          blockerMap.get(id),
          nowMs,
          nowIso,
        );
        if (item && !dedup.has(item.identityKey)) {
          dedup.set(item.identityKey, item);
        }
      }
      const tasks = [...dedup.values()];

      let partial = pagePartial || statusSnap.indexing === true || !providerOnline;
      let partialReason = pageReason;
      if (!providerOnline && !partialReason) {
        partialReason = 'Antigravity 桌面桥离线，状态可能已过期';
      } else if (statusSnap.indexing === true && !partialReason) {
        partialReason = 'Antigravity 目录正在索引中，列表可能不完整';
      }

      if (providerOnline) {
        lastSuccessAt.antigravity = nowIso;
      }

      return {
        summary: summarizeProviderCounts('antigravity', 'Antigravity', statusSnap.status, statusSnap.label || (providerOnline ? '已连接' : '桌面离线'), tasks, {
          partial,
          ...(partialReason ? { partialReason } : {}),
          capabilities: { ...statusSnap.capabilities },
        }),
        tasks,
        ...(partial && partialReason ? { warning: `Antigravity：${partialReason}` } : {}),
      };
    } catch (error) {
      const code = providerErrorCode(error);
      if (code === 'provider_unconfigured') {
        return {
          summary: summarizeProviderCounts('antigravity', 'Antigravity', 'unconfigured', '未启用', [], {
            partial: false,
            capabilities: {},
          }),
          tasks: [],
        };
      }
      const message = safeErrorMessage(error, 'Antigravity 会话读取失败');
      const isTimeout = error instanceof WorkbenchHttpError && error.code === 'timeout';
      const failedStatus: WorkbenchProviderStatus = code === 'provider_offline' ? 'offline' : 'error';
      return {
        summary: summarizeProviderCounts('antigravity', 'Antigravity', failedStatus, isTimeout ? '读取超时' : failedStatus === 'offline' ? '桌面离线' : '读取失败', [], {
          partial: true,
          partialReason: message,
          error: message,
          capabilities: {},
        }),
        tasks: [],
        warning: `Antigravity：${message}`,
      };
    }
  }

  async function collectClaude(nowMs: number, nowIso: string): Promise<{
    summary: WorkbenchProviderSummary;
    tasks: WorkbenchTaskItem[];
    warning?: string;
  }> {
    const deadlineAt = now() + providerTimeoutMs;
    try {
      const statusSnap = await withDeadline(
        options.claude.statusSnapshot(),
        Math.max(1, deadlineAt - now()),
        `Claude 状态读取超时（>${providerTimeoutMs}ms）`,
      );

      if (statusSnap.status === 'unconfigured') {
        return {
          summary: summarizeProviderCounts('claude', 'Claude', 'unconfigured', statusSnap.label || '未启用', [], {
            ...(statusSnap.runtimeLabel ? { runtimeLabel: statusSnap.runtimeLabel } : {}),
            partial: false,
            capabilities: { ...statusSnap.capabilities },
          }),
          tasks: [],
        };
      }

      if (statusSnap.status === 'offline') {
        const reason = statusSnap.message || 'Claude CLI 离线，无法读取会话';
        return {
          summary: summarizeProviderCounts('claude', 'Claude', 'offline', statusSnap.label || 'CLI 离线', [], {
            ...(statusSnap.runtimeLabel ? { runtimeLabel: statusSnap.runtimeLabel } : {}),
            partial: true,
            partialReason: reason,
            error: reason,
            capabilities: { ...statusSnap.capabilities },
          }),
          tasks: [],
          warning: `Claude：${reason}`,
        };
      }

      const { rawItems, partial, partialReason } = await paginateProvider<unknown>(
        'claude',
        cursor => options.claude.list(PAGE_LIMIT_PROVIDERS, cursor ?? undefined),
        deadlineAt,
        true,
      );

      const dedup = new Map<string, WorkbenchTaskItem>();
      for (const raw of rawItems) {
        const item = normalizeClaudeConversation(raw, statusSnap.status, statusSnap.capabilities, nowMs, nowIso);
        if (item && !dedup.has(item.identityKey)) {
          dedup.set(item.identityKey, item);
        }
      }
      const tasks = [...dedup.values()];
      lastSuccessAt.claude = nowIso;

      return {
        summary: summarizeProviderCounts('claude', 'Claude', 'ready', statusSnap.label || '已就绪', tasks, {
          ...(statusSnap.runtimeLabel ? { runtimeLabel: statusSnap.runtimeLabel } : {}),
          partial,
          ...(partialReason ? { partialReason } : {}),
          capabilities: { ...statusSnap.capabilities },
        }),
        tasks,
        ...(partial && partialReason ? { warning: `Claude：${partialReason}` } : {}),
      };
    } catch (error) {
      const code = providerErrorCode(error);
      if (code === 'provider_unconfigured') {
        return {
          summary: summarizeProviderCounts('claude', 'Claude', 'unconfigured', '未启用', [], {
            partial: false,
            capabilities: {},
          }),
          tasks: [],
        };
      }
      const message = safeErrorMessage(error, 'Claude 会话读取失败');
      const isTimeout = error instanceof WorkbenchHttpError && error.code === 'timeout';
      const failedStatus: WorkbenchProviderStatus = code === 'provider_offline' ? 'offline' : 'error';
      return {
        summary: summarizeProviderCounts('claude', 'Claude', failedStatus, isTimeout ? '读取超时' : failedStatus === 'offline' ? 'CLI 离线' : '读取失败', [], {
          partial: true,
          partialReason: message,
          error: message,
          capabilities: {},
        }),
        tasks: [],
        warning: `Claude：${message}`,
      };
    }
  }

  function extractCodexDetail(rawPage: unknown): {
    messages: WorkbenchTaskMessage[];
    trace: WorkbenchTraceStep[];
    planProgress?: PlanProgress | undefined;
    activeTurnId?: string | undefined;
    latestTurnStatus?: string | undefined;
    latestTurnId?: string | undefined;
    turnStartedAt?: string | undefined;
    turnEndedAt?: string | undefined;
    turnDurationMs?: number | undefined;
    hasAnyItemsOrTurns: boolean;
  } {
    const page = asRecord(rawPage);
    const entries = Array.isArray(page.items) ? page.items : [];
    const messages: WorkbenchTaskMessage[] = [];

    const turns = Array.isArray(page.turns) ? page.turns.map(asRecord) : [];
    const latestTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
    const activeTurnId = typeof page.activeTurnId === 'string' && page.activeTurnId ? page.activeTurnId : undefined;
    const latestTurnId = typeof latestTurn?.id === 'string' ? latestTurn.id : undefined;
    const latestTurnStatus = typeof latestTurn?.status === 'string' ? latestTurn.status : undefined;
    const targetTurn = turns.find(t => t.id === (activeTurnId ?? latestTurnId)) ?? latestTurn;

    let fallbackTurnId: string | undefined;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = asRecord(entries[i]);
      const tid = typeof entry.turnId === 'string' && entry.turnId
        ? entry.turnId
        : typeof asRecord(entry.item).turnId === 'string' && String(asRecord(entry.item).turnId)
          ? String(asRecord(entry.item).turnId)
          : undefined;
      if (tid) {
        fallbackTurnId = tid;
        break;
      }
    }
    const traceTurnId = activeTurnId ?? latestTurnId ?? fallbackTurnId;
    let lastUserIdx = -1;
    for (let i = 0; i < entries.length; i++) {
      const entry = asRecord(entries[i]);
      const item = asRecord(entry.item ?? entry);
      if (item.type === 'userMessage') lastUserIdx = i;
    }

    const trace: WorkbenchTraceStep[] = [];
    let planProgress: PlanProgress | undefined;
    let earliestTraceStartMs: number | undefined;
    let latestTraceEndMs: number | undefined;

    for (let idx = 0; idx < entries.length; idx++) {
      const entry = asRecord(entries[idx]);
      const item = asRecord(entry.item ?? entry);
      const type = typeof item.type === 'string' ? item.type : '';
      const id = typeof item.id === 'string' && item.id ? item.id : `codex-msg-${idx}`;
      const startedAt = optionalIsoTimestamp(entry.startedAtMs ?? item.startedAtMs ?? item.createdAt);
      const endedAt = optionalIsoTimestamp(entry.completedAtMs ?? item.completedAtMs);
      const timestamp = endedAt ?? startedAt;
      const itemDurationMs = typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0
        ? Math.round(item.durationMs)
        : (startedAt && endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : undefined);

      // Visible messages (strictly excluding reasoning, commands, raw tool I/O, file diffs).
      if (type === 'userMessage') {
        const content = Array.isArray(item.content) ? item.content : [];
        const parts: string[] = [];
        let imageCount = 0;
        for (const rawPart of content) {
          const part = asRecord(rawPart);
          if (part.type === 'text' && typeof part.text === 'string') {
            parts.push(part.text);
          } else if (part.type === 'image' || part.type === 'localImage') {
            imageCount++;
          }
        }
        const text = sanitizeMessageText(parts.join('\n')) || (imageCount ? '[图片]' : '');
        if (text) {
          messages.push({ id, role: 'user', text, ...(imageCount ? { imageCount } : {}), ...(timestamp ? { timestamp } : {}) });
        }
      } else if (type === 'agentMessage') {
        const text = sanitizeMessageText(item.text);
        if (text) {
          const phase = typeof item.phase === 'string' ? item.phase : undefined;
          const stepLabel = phase === 'final_answer' ? '最终回复' : phase === 'commentary' ? '进展说明' : undefined;
          messages.push({ id, role: 'assistant', text, ...(timestamp ? { timestamp } : {}), ...(stepLabel ? { stepLabel } : {}) });
        }
      } else if (type === 'plan') {
        const text = sanitizeMessageText(item.text);
        if (text) {
          messages.push({ id, role: 'assistant', text, ...(timestamp ? { timestamp } : {}), stepLabel: '计划' });
        }
      }

      // Sanitized trace extraction for the current/latest turn ONLY.
      const entryTurnId = typeof entry.turnId === 'string' && entry.turnId
        ? entry.turnId
        : typeof item.turnId === 'string' && item.turnId
          ? item.turnId
          : undefined;
      const belongsToTraceTurn = traceTurnId
        ? (entryTurnId ? entryTurnId === traceTurnId : idx > lastUserIdx)
        : idx > lastUserIdx;
      if (!belongsToTraceTurn) continue;

      if (startedAt) {
        const sMs = Date.parse(startedAt);
        if (Number.isFinite(sMs) && (earliestTraceStartMs === undefined || sMs < earliestTraceStartMs)) {
          earliestTraceStartMs = sMs;
        }
      }
      if (endedAt) {
        const eMs = Date.parse(endedAt);
        if (Number.isFinite(eMs) && (latestTraceEndMs === undefined || eMs > latestTraceEndMs)) {
          latestTraceEndMs = eMs;
        }
      }

      // Strictly skip reasoning/thinking and userMessage in trace.
      if (type === 'reasoning' || type === 'thinking' || type === 'userMessage') continue;

      const timingFields = {
        ...(startedAt ? { startedAt } : {}),
        ...(endedAt ? { endedAt } : {}),
        ...(itemDurationMs !== undefined ? { durationMs: itemDurationMs } : {}),
      };

      if (type === 'commandExecution') {
        // NEVER emit raw command string, args, cwd, or aggregatedOutput!
        const stepStatus = normalizeStepStatus(item.status, endedAt ? 'completed' : 'running');
        trace.push({
          id: `trace:${id}`,
          kind: 'tool',
          category: 'command',
          title: '运行命令',
          status: stepStatus,
          ...timingFields,
        });
      } else if (type === 'fileChange' || type === 'patch') {
        // NEVER emit raw diff or file content!
        const changes = Array.isArray(item.changes) ? item.changes : Array.isArray(item.files) ? item.files : [];
        const stepStatus = normalizeStepStatus(item.status, endedAt ? 'completed' : 'running');
        trace.push({
          id: `trace:${id}`,
          kind: 'tool',
          category: 'edit',
          title: changes.length > 0 ? `修改文件（${changes.length} 个）` : '修改文件',
          status: stepStatus,
          ...timingFields,
        });
      } else if (type === 'webSearch') {
        const stepStatus = normalizeStepStatus(item.status, endedAt ? 'completed' : 'running');
        trace.push({
          id: `trace:${id}`,
          kind: 'tool',
          category: 'search',
          title: '检索信息',
          status: stepStatus,
          ...timingFields,
        });
      } else if (type === 'mcpToolCall' || type === 'dynamicToolCall' || type === 'toolCall') {
        // Safe tool category label ONLY — NEVER raw args/result/contentItems!
        const classified = classifySafeToolLabel(item.tool ?? item.name);
        const stepStatus = normalizeStepStatus(item.status, endedAt ? 'completed' : 'running');
        trace.push({
          id: `trace:${id}`,
          kind: 'tool',
          category: classified.category,
          title: classified.title,
          status: stepStatus,
          ...timingFields,
        });
      } else if (type === 'plan' || type === 'todo' || type === 'todoList' || type === 'checklist') {
        const extractedPlan = extractRealPlanFromItem(item, `trace:${id}`, timingFields);
        if (extractedPlan.planProgress) {
          planProgress = extractedPlan.planProgress;
        }
        trace.push(...extractedPlan.steps);
      } else if (type === 'agentMessage') {
        const safeText = sanitizeMessageText(item.text);
        if (safeText) {
          const phase = typeof item.phase === 'string' ? item.phase : undefined;
          trace.push({
            id: `trace:${id}`,
            kind: phase === 'commentary' ? 'step' : 'reply',
            category: 'reply',
            title: phase === 'final_answer' ? '生成最终回复' : phase === 'commentary' ? '输出进展说明' : '生成回复',
            status: 'completed',
            ...timingFields,
          });
        }
      } else if (type === 'imageView') {
        trace.push({
          id: `trace:${id}`,
          kind: 'tool',
          category: 'read',
          title: '查看图片',
          status: endedAt ? 'completed' : 'running',
          ...timingFields,
        });
      } else if (type === 'imageGeneration') {
        trace.push({
          id: `trace:${id}`,
          kind: 'tool',
          category: 'other',
          title: '生成图片',
          status: endedAt ? 'completed' : 'running',
          ...timingFields,
        });
      } else if (type === 'contextCompaction') {
        trace.push({
          id: `trace:${id}`,
          kind: 'step',
          category: 'other',
          title: '整理上下文',
          status: 'completed',
          ...timingFields,
        });
      } else if (type === 'collabAgentToolCall' || type === 'subAgentActivity') {
        trace.push({
          id: `trace:${id}`,
          kind: 'step',
          category: 'other',
          title: '协同子任务',
          status: normalizeStepStatus(item.status ?? item.kind, endedAt ? 'completed' : 'running'),
          ...timingFields,
        });
      }
    }

    const turnStartedAt = optionalIsoTimestamp(targetTurn?.startedAt)
      ?? (earliestTraceStartMs !== undefined ? new Date(earliestTraceStartMs).toISOString() : undefined);
    const turnEndedAt = optionalIsoTimestamp(targetTurn?.completedAt)
      ?? (latestTurnStatus && latestTurnStatus !== 'inProgress' && latestTraceEndMs !== undefined
        ? new Date(latestTraceEndMs).toISOString()
        : undefined);
    const turnDurationMs = typeof targetTurn?.durationMs === 'number' && Number.isFinite(targetTurn.durationMs) && targetTurn.durationMs >= 0
      ? Math.round(targetTurn.durationMs)
      : undefined;

    return {
      messages: messages.slice(-MAX_DETAIL_MESSAGES),
      trace: trace.slice(-MAX_TRACE_STEPS),
      ...(planProgress ? { planProgress } : {}),
      activeTurnId,
      latestTurnId,
      latestTurnStatus,
      turnStartedAt,
      turnEndedAt,
      turnDurationMs,
      hasAnyItemsOrTurns: entries.length > 0 || turns.length > 0 || Boolean(activeTurnId),
    };
  }

  function extractProviderDetailMessages(rawItems: unknown, agent: 'antigravity' | 'claude'): WorkbenchTaskMessage[] {
    if (!Array.isArray(rawItems)) return [];
    const messages: WorkbenchTaskMessage[] = [];
    for (let idx = 0; idx < rawItems.length; idx++) {
      const item = asRecord(rawItems[idx]);
      const kind = typeof item.kind === 'string' ? item.kind : '';
      // Strictly exclude tool, activity, reasoning, thinking, command, raw stdout/stderr.
      if (kind !== 'user' && kind !== 'assistant' && kind !== 'systemNote') continue;
      // Summarize only the visible user's attachments. Never return the provider's
      // local paths, signed URIs, base64 data or tool-generated images here.
      const imageCount = kind !== 'user' ? 0 : Array.isArray(item.images) ? item.images.length
        : typeof item.imageCount === 'number' && Number.isSafeInteger(item.imageCount) && item.imageCount > 0
          ? item.imageCount : 0;
      const text = sanitizeMessageText(item.text) || (imageCount ? '[图片]' : '');
      if (!text) continue;
      const id = typeof item.id === 'string' && item.id ? item.id : `${agent}-msg-${idx}`;
      const timestamp = optionalIsoTimestamp(item.createdAt);
      const role: WorkbenchTaskMessage['role'] = kind === 'systemNote' ? 'system' : kind;
      messages.push({
        id,
        role,
        text,
        ...(imageCount ? { imageCount } : {}),
        ...(timestamp ? { timestamp } : {}),
        ...(role === 'system' ? { stepLabel: '会话状态' } : {}),
      });
    }
    return messages.slice(-MAX_DETAIL_MESSAGES);
  }

  function extractAntigravityTrace(input: {
    page: Record<string, unknown>;
    state: WorkbenchTaskState;
    waitReason?: string | undefined;
    messages: WorkbenchTaskMessage[];
    providerOnline: boolean;
  }): WorkbenchTraceStep[] {
    const steps: WorkbenchTraceStep[] = [];
    const runtimeObj = asRecord(input.page.runtime);
    const runStartedAt = optionalIsoTimestamp(runtimeObj.startedAt ?? input.page.runStartedAt);
    const lastHook = asRecord(runtimeObj.lastEvent);
    const lastHookKind = typeof lastHook.kind === 'string' ? lastHook.kind : undefined;
    const lastHookAt = optionalIsoTimestamp(lastHook.at);
    const completion = asRecord(input.page.completion);
    const completionOutcome = typeof completion.outcome === 'string' ? completion.outcome : undefined;
    const completionEndedAt = optionalIsoTimestamp(completion.endedAt);
    const bgUpdatedAt = optionalIsoTimestamp(input.page.backgroundUpdatedAt);
    const queuedOp = asRecord(input.page.queuedOperation);

    if (runStartedAt) {
      steps.push({
        id: 'ag-trace-started',
        kind: 'step',
        category: 'other',
        title: '开始执行当前轮次',
        status: 'completed',
        startedAt: runStartedAt,
      });
    }

    if (lastHookKind === 'tool') {
      steps.push({
        id: 'ag-trace-hook-tool',
        kind: 'tool',
        category: 'other',
        title: input.state === 'running' ? '正在调用工具' : '执行工具调用',
        status: input.state === 'running' ? 'running' : 'completed',
        ...(lastHookAt ? { startedAt: lastHookAt } : {}),
      });
    } else if (lastHookKind === 'step') {
      steps.push({
        id: 'ag-trace-hook-step',
        kind: 'step',
        category: 'other',
        title: input.state === 'running' ? '正在推进步骤' : '执行阶段步骤',
        status: input.state === 'running' ? 'running' : 'completed',
        ...(lastHookAt ? { startedAt: lastHookAt } : {}),
      });
    } else if (lastHookKind === 'started' && !runStartedAt) {
      steps.push({
        id: 'ag-trace-hook-started',
        kind: 'step',
        category: 'other',
        title: '已启动当前轮次',
        status: input.state === 'running' ? 'running' : 'completed',
        ...(lastHookAt ? { startedAt: lastHookAt } : {}),
      });
    }

    // Visible assistant/system milestones from the latest turn (after last user message).
    let lastUserIdx = -1;
    for (let i = 0; i < input.messages.length; i++) {
      if (input.messages[i]!.role === 'user') lastUserIdx = i;
    }
    for (let i = lastUserIdx + 1; i < input.messages.length; i++) {
      const msg = input.messages[i]!;
      if (msg.role === 'assistant') {
        steps.push({
          id: `ag-trace-reply:${msg.id}`,
          kind: 'reply',
          category: 'reply',
          title: '生成回复',
          status: 'completed',
          ...(msg.timestamp ? { endedAt: msg.timestamp } : {}),
        });
      } else if (msg.role === 'system') {
        const safe = sanitizeStepLabel(msg.text, '会话状态更新')!;
        steps.push({
          id: `ag-trace-sys:${msg.id}`,
          kind: 'status',
          category: 'other',
          title: safe,
          status: 'completed',
          ...(msg.timestamp ? { endedAt: msg.timestamp } : {}),
        });
      }
    }

    if (input.state === 'waiting_approval' || input.state === 'waiting_question') {
      steps.push({
        id: 'ag-trace-waiting',
        kind: 'waiting',
        category: input.state === 'waiting_question' ? 'question' : 'approval',
        title: sanitizeStepLabel(input.waitReason, input.state === 'waiting_question' ? '等待你的回复或选择' : '等待批准操作')!,
        status: 'waiting',
      });
    } else if (input.state === 'background_running') {
      steps.push({
        id: 'ag-trace-bg',
        kind: 'status',
        category: 'other',
        title: '前台已结束，后台任务仍在运行',
        status: 'running',
        ...(bgUpdatedAt ? { startedAt: bgUpdatedAt } : {}),
      });
    } else if (input.state === 'stale_unverified') {
      steps.push({
        id: 'ag-trace-stale',
        kind: 'status',
        category: 'other',
        title: '后台状态已过期，待核实',
        status: 'pending',
        ...(bgUpdatedAt ? { endedAt: bgUpdatedAt } : {}),
      });
    } else if (input.state === 'queued') {
      const queuedAt = optionalIsoTimestamp(queuedOp.createdAt);
      steps.push({
        id: 'ag-trace-queued',
        kind: 'status',
        category: 'other',
        title: '存在排队中的消息',
        status: 'pending',
        ...(queuedAt ? { startedAt: queuedAt } : {}),
      });
    } else if (input.state === 'failed') {
      steps.push({
        id: 'ag-trace-failed',
        kind: 'error',
        category: 'other',
        title: '本轮执行失败',
        status: 'failed',
        ...(completionEndedAt ? { endedAt: completionEndedAt } : {}),
      });
    } else if (input.state === 'interrupted') {
      steps.push({
        id: 'ag-trace-interrupted',
        kind: 'status',
        category: 'other',
        title: '本轮已取消或中断',
        status: 'interrupted',
        ...(completionEndedAt ? { endedAt: completionEndedAt } : {}),
      });
    } else if (input.state === 'completed' && completionOutcome) {
      const dur = runStartedAt && completionEndedAt
        ? Math.max(0, Date.parse(completionEndedAt) - Date.parse(runStartedAt))
        : undefined;
      steps.push({
        id: 'ag-trace-done',
        kind: 'status',
        category: 'other',
        title: '本轮已完成',
        status: 'completed',
        ...(runStartedAt ? { startedAt: runStartedAt } : {}),
        ...(completionEndedAt ? { endedAt: completionEndedAt } : {}),
        ...(dur !== undefined ? { durationMs: dur } : {}),
      });
    } else if (!input.providerOnline) {
      steps.push({
        id: 'ag-trace-offline',
        kind: 'status',
        category: 'other',
        title: 'Antigravity 桌面桥离线',
        status: 'pending',
      });
    }

    return steps.slice(-MAX_TRACE_STEPS);
  }

  function extractClaudeTrace(input: {
    rawItems: unknown;
    requests: unknown;
    state: WorkbenchTaskState;
    startedAt?: string | undefined;
    waitReason?: string | undefined;
    nowMs: number;
  }): WorkbenchTraceStep[] {
    const items = Array.isArray(input.rawItems) ? input.rawItems.map(asRecord) : [];
    let lastUserIdx = -1;
    for (let i = 0; i < items.length; i++) {
      if (items[i]!.kind === 'user') lastUserIdx = i;
    }

    const steps: WorkbenchTraceStep[] = [];
    const toolByUseId = new Map<string, WorkbenchTraceStep>();

    for (let idx = lastUserIdx + 1; idx < items.length; idx++) {
      const item = items[idx]!;
      const kind = typeof item.kind === 'string' ? item.kind : '';
      const rawId = typeof item.id === 'string' && item.id ? item.id : `claude-item-${idx}`;
      const ts = optionalIsoTimestamp(item.createdAt);

      // Strictly exclude reasoning / thinking / raw detailText / raw tool args/outputs!
      if (kind === 'tool') {
        if (rawId.startsWith('tool-result:')) {
          const useId = rawId.slice('tool-result:'.length);
          const matched = toolByUseId.get(useId);
          const failed = item.status === 'failed';
          if (matched) {
            matched.status = failed ? 'failed' : 'completed';
            if (ts) {
              matched.endedAt = ts;
              if (matched.startedAt) {
                const dur = Date.parse(ts) - Date.parse(matched.startedAt);
                if (Number.isFinite(dur) && dur >= 0) matched.durationMs = dur;
              }
            }
          } else if (failed) {
            steps.push({
              id: `claude-trace:${rawId}`,
              kind: 'error',
              category: 'other',
              title: '工具执行失败',
              status: 'failed',
              ...(ts ? { endedAt: ts } : {}),
            });
          }
          continue;
        }

        // Map tool name ONLY to fixed safe category + title — NEVER include detailText or raw command/args!
        const classified = classifySafeToolLabel(item.label ?? item.text);
        const stepStatus = normalizeStepStatus(item.status, 'completed');
        const step: WorkbenchTraceStep = {
          id: `claude-trace:${rawId}`,
          kind: 'tool',
          category: classified.category,
          title: classified.title,
          status: stepStatus,
          ...(ts ? { startedAt: ts } : {}),
        };
        if (rawId.startsWith('tool:')) {
          toolByUseId.set(rawId.slice('tool:'.length), step);
        }
        steps.push(step);
      } else if (kind === 'assistant') {
        const safeText = sanitizeMessageText(item.text);
        if (safeText) {
          steps.push({
            id: `claude-trace:${rawId}`,
            kind: 'reply',
            category: 'reply',
            title: '生成回复',
            status: 'completed',
            ...(ts ? { endedAt: ts } : {}),
          });
        }
      } else if (kind === 'systemNote') {
        const safeLabel = sanitizeStepLabel(item.text, '会话状态')!;
        steps.push({
          id: `claude-trace:${rawId}`,
          kind: 'status',
          category: 'other',
          title: safeLabel,
          status: 'completed',
          ...(ts ? { endedAt: ts } : {}),
        });
      }
    }

    if (Array.isArray(input.requests)) {
      for (let i = 0; i < input.requests.length; i++) {
        const req = asRecord(input.requests[i]);
        if (isRequestResolvedOrExpired(req, input.nowMs)) continue;
        const toolName = typeof req.toolName === 'string' ? req.toolName : '';
        const isQ = isQuestionMethodOrRequest(toolName, req);
        const reqAt = optionalIsoTimestamp(req.createdAt);
        steps.push({
          id: `claude-trace-req:${typeof req.id === 'string' && req.id ? req.id : i}`,
          kind: 'waiting',
          category: isQ ? 'question' : 'approval',
          title: isQ ? '等待你的回复或选择' : '等待批准 Claude 工具调用',
          status: 'waiting',
          ...(reqAt ? { startedAt: reqAt } : {}),
        });
      }
    }

    if (input.state === 'running' && !steps.some(s => s.status === 'running')) {
      steps.push({
        id: 'claude-trace-running',
        kind: 'step',
        category: 'other',
        title: '正在执行当前轮次',
        status: 'running',
        ...(input.startedAt ? { startedAt: input.startedAt } : {}),
      });
    } else if (input.state === 'failed' && !steps.some(s => s.status === 'failed')) {
      steps.push({
        id: 'claude-trace-failed',
        kind: 'error',
        category: 'other',
        title: '本轮执行失败',
        status: 'failed',
      });
    } else if (input.state === 'interrupted' && !steps.some(s => s.status === 'interrupted')) {
      steps.push({
        id: 'claude-trace-interrupted',
        kind: 'status',
        category: 'other',
        title: '本轮已停止或中断',
        status: 'interrupted',
      });
    } else if ((input.state === 'waiting_approval' || input.state === 'waiting_question') && !steps.some(s => s.status === 'waiting')) {
      steps.push({
        id: 'claude-trace-waiting',
        kind: 'waiting',
        category: input.state === 'waiting_question' ? 'question' : 'approval',
        title: sanitizeStepLabel(input.waitReason, '等待处理')!,
        status: 'waiting',
      });
    }

    return steps.slice(-MAX_TRACE_STEPS);
  }

  async function fetchTaskDetail(
    agent: WorkbenchAgent,
    id: string,
    requestedScope: string | undefined,
  ): Promise<WorkbenchTaskDetailResponse> {
    const dedupKey = makeIdentityKey(agent, requestedScope, id);
    const existing = inFlightDetails.get(dedupKey);
    if (existing) return existing;

    const taskPromise = detailGate.run(async (): Promise<WorkbenchTaskDetailResponse> => {
      const nowMs = now();
      const fetchedAt = new Date(nowMs).toISOString();
      const cached = lastSnapshotTasks.get(dedupKey)
        ?? (agent !== 'claude' ? lastSnapshotTasks.get(makeIdentityKey(agent, undefined, id)) : undefined);

      if (agent === 'codex') {
        const rawPage = await withDeadline(
          options.codex.history(id, 60),
          detailTimeoutMs,
          'Codex 会话详情读取超时',
        );
        const extracted = extractCodexDetail(rawPage);
        const tracked = trackedRuns.get(makeIdentityKey('codex', undefined, id));
        const pendingRequests = options.codex.getPendingServerRequests();
        const codexOnline = options.codex.getStatus() === 'ready';

        const reportedActiveTurnId = extracted.activeTurnId
          ?? (extracted.latestTurnStatus === 'inProgress' ? extracted.latestTurnId : undefined);
        let pendingQuestions = countQuestionIds(options.codex.getPendingQuestionIds(id));
        let liveApprovals = 0;
        let liveQuestionRequests = 0;
        for (const req of pendingRequests) {
          const params = asRecord(req.params);
          const reqThreadId = typeof params.threadId === 'string'
            ? params.threadId
            : typeof params.conversationId === 'string'
              ? params.conversationId
              : '';
          if (reqThreadId !== id) continue;
          const reqTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
          const matchesLiveReported = Boolean(reportedActiveTurnId && reqTurnId === reportedActiveTurnId);
          if (!matchesLiveReported && tracked && isOlderThanCurrentRun(tracked, reqTurnId)) continue;
          if (isQuestionMethodOrRequest(req.method, params)) {
            pendingQuestions += 1;
            liveQuestionRequests += 1;
          } else {
            liveApprovals += 1;
          }
        }
        const pendingApprovals = liveApprovals;

        let state: WorkbenchTaskState = cached?.state ?? 'unknown';
        let idleHint = cached ? cached.stateLabel === '空闲' : false;
        let waitReason = cached?.waitReason;
        const trackedDetailActive = Boolean(
          tracked?.activeRunId
          && (!reportedActiveTurnId || reportedActiveTurnId === tracked.activeRunId)
          && (extracted.latestTurnId !== tracked.activeRunId || extracted.latestTurnStatus === 'inProgress'),
        );
        const activeTurnId = reportedActiveTurnId
          ?? (trackedDetailActive ? tracked?.activeRunId : undefined);
        const runId = activeTurnId
          ?? extracted.latestTurnId
          ?? cached?.runId;

        if (!codexOnline) {
          state = 'offline';
          waitReason = 'Codex Desktop 离线';
        } else if (pendingApprovals > 0) {
          state = 'waiting_approval';
          waitReason = pendingApprovals > 1 ? `有 ${pendingApprovals} 项待审批操作` : '等待批准命令或权限操作';
        } else if (pendingQuestions > 0) {
          state = 'waiting_question';
          waitReason = pendingQuestions > 1 ? `有 ${pendingQuestions} 个待回答问题` : '等待你的回复或选择';
        } else if (trackedDetailActive || extracted.activeTurnId) {
          state = 'running';
          waitReason = undefined;
        } else if (extracted.latestTurnStatus === 'failed') {
          state = 'failed';
          waitReason = '最近一轮执行失败，请查看详情';
        } else if (extracted.latestTurnStatus === 'interrupted') {
          state = 'interrupted';
          waitReason = '最近一轮已中断或取消';
        } else if (extracted.latestTurnStatus === 'completed') {
          state = 'completed';
          waitReason = undefined;
        }

        const currentTurnForPlan = activeTurnId ?? extracted.latestTurnId;
        const livePlanMatchesCurrentTurn = Boolean(
          isActiveTaskState(state)
          && tracked?.livePlan
          && (!tracked.livePlan.turnId || !currentTurnForPlan || tracked.livePlan.turnId === currentTurnForPlan),
        );

        const trace: WorkbenchTraceStep[] = livePlanMatchesCurrentTurn
          ? [...extracted.trace.filter(s => s.kind !== 'plan'), ...tracked!.livePlan!.steps]
          : [...extracted.trace];
        if (pendingApprovals > 0) {
          trace.push({
            id: 'codex-trace-waiting-approval',
            kind: 'waiting',
            category: 'approval',
            title: sanitizeStepLabel(waitReason, '等待批准命令或权限操作')!,
            status: 'waiting',
          });
        } else if (pendingQuestions > 0) {
          trace.push({
            id: 'codex-trace-waiting-question',
            kind: 'waiting',
            category: 'question',
            title: sanitizeStepLabel(waitReason, '等待你的回复或选择')!,
            status: 'waiting',
          });
        }
        if (state === 'running' && !trace.some(s => s.status === 'running')) {
          const runningStartedAt = extracted.turnStartedAt ?? tracked?.startedAt;
          trace.push({
            id: 'codex-trace-running',
            kind: 'step',
            category: 'other',
            title: sanitizeStepLabel(tracked?.latestStep, '正在执行当前轮次')!,
            status: 'running',
            ...(runningStartedAt ? { startedAt: runningStartedAt } : {}),
          });
        } else if (state === 'failed' && !trace.some(s => s.status === 'failed')) {
          trace.push({
            id: 'codex-trace-failed',
            kind: 'error',
            category: 'other',
            title: '本轮执行失败',
            status: 'failed',
            ...(extracted.turnEndedAt ? { endedAt: extracted.turnEndedAt } : {}),
          });
        } else if (state === 'interrupted' && !trace.some(s => s.status === 'interrupted')) {
          trace.push({
            id: 'codex-trace-interrupted',
            kind: 'status',
            category: 'other',
            title: '本轮已中断',
            status: 'interrupted',
            ...(extracted.turnEndedAt ? { endedAt: extracted.turnEndedAt } : {}),
          });
        }

        const activeStepTitle = [...trace].reverse().find(s => s.status === 'running' || s.status === 'waiting')?.title
          ?? (livePlanMatchesCurrentTurn ? tracked?.livePlan?.currentStep : undefined)
          ?? trace.at(-1)?.title
          ?? tracked?.latestStep
          ?? cached?.latestStep;
        const planProgress = livePlanMatchesCurrentTurn
          ? tracked!.livePlan!.planProgress
          : (extracted.planProgress ?? (isActiveTaskState(state) ? tracked?.planProgress : undefined));
        const progress = buildTaskProgress({
          state,
          nowMs,
          currentStep: activeStepTitle,
          startedAt: extracted.turnStartedAt ?? tracked?.startedAt,
          endedAt: extracted.turnEndedAt ?? tracked?.endedAt,
          durationMs: extracted.turnDurationMs,
          planProgress,
          stale: !codexOnline,
          note: !codexOnline
            ? 'Codex Desktop 离线，暂无法获取实时进度。'
            : trace.length === 0
              ? '当前会话暂无细粒度执行步骤记录。'
              : waitReason,
        });
        const composer = buildCodexComposer({
          online: codexOnline,
          state,
          activeTurnId: isActiveTaskState(state) ? activeTurnId : undefined,
          hasLiveQuestionRequest: liveQuestionRequests > 0,
        });

        const lastMsgTs = extracted.messages.at(-1)?.timestamp;
        return {
          ok: true,
          identityKey: makeIdentityKey('codex', undefined, id),
          agent: 'codex',
          id,
          ...(runId ? { runId } : {}),
          title: cached?.title ?? 'Codex 会话',
          project: cached?.project ?? 'Codex 工作区',
          ...(cached?.workspace ? { workspace: cached.workspace } : {}),
          state,
          stateLabel: labelForState(state, idleHint),
          group: groupForState(state),
          ...(waitReason ? { waitReason } : {}),
          ...(pendingApprovals > 0 ? { pendingApprovals } : {}),
          ...(pendingQuestions > 0 ? { pendingQuestions } : {}),
          updatedAt: cached?.updatedAt ?? lastMsgTs ?? fetchedAt,
          fetchedAt,
          ...(!codexOnline ? { partial: true, partialReason: 'Codex Desktop 离线，详情状态可能滞后' } : {}),
          openHint: cached?.openHint ?? openHintFor('codex'),
          progress,
          trace: trace.slice(-MAX_TRACE_STEPS),
          composer,
          messages: extracted.messages,
        };
      }

      if (agent === 'antigravity') {
        const rawPage = await withDeadline(
          options.antigravity.history(id, 40),
          detailTimeoutMs,
          'Antigravity 会话详情读取超时',
        );
        const page = asRecord(rawPage);
        if (page.provider !== undefined && page.provider !== 'antigravity') {
          throw new WorkbenchHttpError(502, 'provider_mismatch', 'Antigravity 会话来源不匹配。');
        }
        if (typeof page.conversationId === 'string' && page.conversationId.toLowerCase() !== id.toLowerCase()) {
          throw new WorkbenchHttpError(502, 'conversation_mismatch', 'Antigravity 会话标识不匹配。');
        }
        const statusSnap = await withDeadline(
          options.antigravity.statusSnapshot(),
          Math.min(1_500, detailTimeoutMs),
          'Antigravity 状态读取超时',
        ).catch(() => ({ status: 'offline' as const, label: '桌面离线', capabilities: {} }));
        const providerOnline = statusSnap.status === 'ready';
        const blockers = page.status === 'waiting' && providerOnline
          ? await options.antigravity.peekBlockers(id, { state: 'waiting' }, options.lifetime).catch(() => undefined)
          : undefined;
        const normalized = normalizeAntigravityConversation(
          {
            ...page,
            id,
            title: page.title ?? cached?.title,
            project: page.project ?? (cached ? { name: cached.project, workspace: cached.workspace } : undefined),
          },
          statusSnap.status,
          statusSnap.capabilities,
          blockers,
          nowMs,
          fetchedAt,
        );
        const messages = extractProviderDetailMessages(page.items, 'antigravity');
        const resolved = normalized ?? cached;
        const resolvedState = resolved?.state ?? (providerOnline ? 'unknown' : 'offline');
        const trace = extractAntigravityTrace({
          page,
          state: resolvedState,
          waitReason: resolved?.waitReason,
          messages,
          providerOnline,
        });
        const progress = resolved?.progress ?? buildTaskProgress({
          state: resolvedState,
          nowMs,
          stale: !providerOnline,
          note: !providerOnline ? 'Antigravity 桌面桥离线，暂无法获取实时进度。' : undefined,
        });
        const composer = resolved?.composer ?? buildAntigravityComposer({
          providerStatus: statusSnap.status,
          capabilities: statusSnap.capabilities,
          state: resolvedState,
          rawStatus: typeof page.status === 'string' ? page.status : 'unknown',
          revision: typeof page.revision === 'string' ? page.revision : null,
          nativeRevision: typeof page.nativeRevision === 'string' ? page.nativeRevision : null,
          canSteer: page.canSteer === true,
          canQueue: page.canQueue === true,
          canStopNext: page.canStopNext === true,
          backgroundRunning: page.backgroundRunning === true,
          backgroundState: page.backgroundState === 'active' || page.backgroundState === 'stale' ? page.backgroundState : null,
        });
        return {
          ok: true,
          identityKey: resolved?.identityKey ?? makeIdentityKey('antigravity', requestedScope, id),
          agent: 'antigravity',
          id,
          ...(resolved?.scope ? { scope: resolved.scope } : {}),
          ...(resolved?.runId ? { runId: resolved.runId } : {}),
          title: resolved?.title ?? 'Antigravity 会话',
          project: resolved?.project ?? 'Antigravity 工作区',
          ...(resolved?.workspace ? { workspace: resolved.workspace } : {}),
          state: resolvedState,
          stateLabel: resolved?.stateLabel ?? labelForState(resolvedState),
          group: resolved?.group ?? groupForState(resolvedState),
          ...(resolved?.waitReason ? { waitReason: resolved.waitReason } : {}),
          ...(resolved?.pendingApprovals ? { pendingApprovals: resolved.pendingApprovals } : {}),
          ...(resolved?.pendingQuestions ? { pendingQuestions: resolved.pendingQuestions } : {}),
          updatedAt: resolved?.updatedAt ?? fetchedAt,
          fetchedAt,
          ...(!providerOnline ? { partial: true, partialReason: 'Antigravity 桌面桥离线，详情状态可能滞后' } : {}),
          openHint: resolved?.openHint ?? openHintFor('antigravity'),
          progress,
          trace,
          composer,
          messages,
        };
      }

      // Claude detail fetch with strict runtime scope validation.
      const rawPage = await withDeadline(
        options.claude.history(id, 40),
        detailTimeoutMs,
        'Claude 会话详情读取超时',
      );
      const page = asRecord(rawPage);
      const conversation = asRecord(page.conversation);
      if (page.provider !== undefined && page.provider !== 'claude') {
        throw new WorkbenchHttpError(502, 'provider_mismatch', 'Claude 会话来源不匹配。');
      }
      if ((typeof page.conversationId === 'string' && page.conversationId !== id)
        || (typeof conversation.id === 'string' && conversation.id !== id)) {
        throw new WorkbenchHttpError(502, 'conversation_mismatch', 'Claude 会话标识不匹配。');
      }
      const actualScope = claudeScopeOf(conversation.runtime, conversation.scope);
      if (requestedScope && actualScope !== requestedScope) {
        throw new WorkbenchHttpError(409, 'scope_mismatch', '该 Claude 会话属于其他运行环境，请刷新工作台后重试。');
      }
      const statusSnap = await withDeadline(
        options.claude.statusSnapshot(),
        Math.min(1_500, detailTimeoutMs),
        'Claude 状态读取超时',
      ).catch(() => ({ status: 'offline' as const, label: 'CLI 离线', capabilities: {} }));
      const effectiveRequests = Array.isArray(page.requests) ? page.requests : conversation.requests;
      const normalized = normalizeClaudeConversation(
        {
          ...conversation,
          id,
          requests: effectiveRequests,
        },
        statusSnap.status,
        statusSnap.capabilities,
        nowMs,
        fetchedAt,
      );
      const messages = extractProviderDetailMessages(page.items, 'claude');
      const resolvedState = normalized?.state ?? cached?.state ?? 'unknown';
      const trace = extractClaudeTrace({
        rawItems: page.items,
        requests: effectiveRequests,
        state: resolvedState,
        startedAt: normalized?.progress.startedAt,
        waitReason: normalized?.waitReason,
        nowMs,
      });
      const truncated = page.truncated === true;
      const runtimeObj = asRecord(conversation.runtime);
      const runtimeKey = typeof runtimeObj.key === 'string' && runtimeObj.key.trim() ? runtimeObj.key.trim() : actualScope;
      const desktopMeta = extractClaudeDesktopMeta(conversation);
      const progress = normalized?.progress ?? buildTaskProgress({
        state: resolvedState,
        nowMs,
        stale: statusSnap.status !== 'ready',
      });
      const composer = normalized?.composer ?? buildClaudeComposer({
        providerStatus: statusSnap.status,
        capabilities: statusSnap.capabilities,
        state: resolvedState,
        runtimeKey,
        cliTurn: typeof conversation.cliTurn === 'string' ? conversation.cliTurn : null,
        hasDesktopObject: desktopMeta.hasDesktopObject,
        desktopBinding: desktopMeta.desktopBinding,
        desktopTurn: desktopMeta.desktopTurn,
        desktopAppendTo: desktopMeta.desktopAppendTo,
        desktopControlsOff: desktopMeta.desktopControlsOff,
        desktopSendReady: desktopMeta.desktopSendReady,
        requiresHandoff: desktopMeta.requiresHandoff,
        conversationCanSend: typeof conversation.canSend === 'boolean' ? conversation.canSend : undefined,
        conversationCanStop: typeof conversation.canStop === 'boolean' ? conversation.canStop : undefined,
      });
      return {
        ok: true,
        identityKey: normalized?.identityKey ?? makeIdentityKey('claude', actualScope, id),
        agent: 'claude',
        id,
        scope: normalized?.scope ?? actualScope,
        ...(normalized?.runtimeLabel ? { runtimeLabel: normalized.runtimeLabel } : {}),
        ...(normalized?.runId ? { runId: normalized.runId } : {}),
        title: normalized?.title ?? cached?.title ?? 'Claude 会话',
        project: normalized?.project ?? cached?.project ?? 'Claude 项目',
        ...(normalized?.workspace ? { workspace: normalized.workspace } : {}),
        state: resolvedState,
        stateLabel: normalized?.stateLabel ?? cached?.stateLabel ?? labelForState(resolvedState),
        group: normalized?.group ?? cached?.group ?? groupForState(resolvedState),
        ...(normalized?.waitReason ? { waitReason: normalized.waitReason } : {}),
        ...(normalized?.pendingApprovals ? { pendingApprovals: normalized.pendingApprovals } : {}),
        ...(normalized?.pendingQuestions ? { pendingQuestions: normalized.pendingQuestions } : {}),
        updatedAt: normalized?.updatedAt ?? cached?.updatedAt ?? fetchedAt,
        fetchedAt,
        ...(truncated ? { partial: true, partialReason: '该会话较长，已截断仅展示最新可见消息' } : {}),
        openHint: normalized?.openHint ?? openHintFor('claude'),
        progress,
        trace,
        composer,
        messages,
      };
    }).finally(() => {
      if (inFlightDetails.get(dedupKey) === taskPromise) {
        inFlightDetails.delete(dedupKey);
      }
    });

    inFlightDetails.set(dedupKey, taskPromise);
    return taskPromise;
  }

  interface ParsedControlPayload {
    images?: AntigravityImageAttachment[] | undefined;
    agent: WorkbenchAgent;
    id: string;
    opId: string;
    scope?: string | undefined;
    text?: string | undefined;
    mode?: 'idle' | 'native' | 'steer' | 'queue' | undefined;
    expectedTurnId?: string | undefined;
    expectedRevision?: string | undefined;
    cliTurn?: string | undefined;
    desktopBinding?: string | undefined;
    desktopTurn?: string | undefined;
    runtimeKey?: string | undefined;
  }

  function parseOptionalBoundedString(value: unknown, field: string, maxLen: number): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      throw new WorkbenchHttpError(422, 'invalid_request', `字段 ${field} 格式无效。`);
    }
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > maxLen || CONTROL_CHARS_RE.test(trimmed)) {
      throw new WorkbenchHttpError(422, 'invalid_request', `字段 ${field} 超出限制或包含非法字符。`);
    }
    return trimmed;
  }

  function parseControlPayload(rawBody: unknown, action: 'send' | 'stop'): ParsedControlPayload {
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new WorkbenchHttpError(422, 'invalid_request', '请求体必须是 JSON 对象。');
    }
    const body = rawBody as Record<string, unknown>;
    const allowedKeys = action === 'send' ? ALLOWED_SEND_KEYS : ALLOWED_STOP_KEYS;
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw new WorkbenchHttpError(422, 'invalid_request', `不支持的请求字段：${key}。`);
      }
    }

    const agent = typeof body.agent === 'string' ? body.agent.trim() : '';
    if (agent !== 'codex' && agent !== 'antigravity' && agent !== 'claude') {
      throw new WorkbenchHttpError(422, 'invalid_request', '字段 agent 必须是 codex、antigravity 或 claude。');
    }

    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!id || !SAFE_TASK_ID_RE.test(id) || id.includes('..')) {
      throw new WorkbenchHttpError(422, 'invalid_request', '字段 id 无效。');
    }

    const rawOpId = typeof body.opId === 'string' ? body.opId.trim() : '';
    if (!UUID_V4_RE.test(rawOpId)) {
      throw new WorkbenchHttpError(422, 'invalid_request', '字段 opId 必须是有效的 UUID v4。');
    }
    const opId = rawOpId.toLowerCase();

    let text: string | undefined;
    let images: AntigravityImageAttachment[] | undefined;
    let mode: ParsedControlPayload['mode'];
    if (action === 'send') {
      if (body.images !== undefined) {
        try {
          images = parseAntigravityImages(body.images);
          let bytes = 0;
          for (const image of images ?? []) {
            const buffer = Buffer.from(image.data, 'base64');
            const size = imageSize(buffer, image.mimeType);
            bytes += buffer.length;
            if (bytes > 640 * 1024 || !size || !size[0] || !size[1] || size[0] * size[1] > 24000000
                || Math.max(...size) > 8192 || buffer.toString('base64') !== image.data) throw new Error();
            delete image.name; // No paths, captions or client-chosen filenames cross the adapter.
          }
        } catch {
          throw new WorkbenchHttpError(422, 'invalid_image', '图片格式或大小不支持，请重新选择 PNG、JPEG 或 WebP。');
        }
      }
      if (typeof body.text !== 'string' || body.text.includes('\0') || body.text.length > MAX_SEND_TEXT_CHARS || (!body.text.trim() && !images?.length)) {
        throw new WorkbenchHttpError(422, 'invalid_request', '发送内容不能为空、不能包含 NUL 字节，且长度不能超过 16000 字符。');
      }
      text = body.text;
      if (body.mode !== undefined && body.mode !== null && body.mode !== '') {
        if (typeof body.mode !== 'string' || !SEND_MODES.has(body.mode)) {
          throw new WorkbenchHttpError(422, 'invalid_request', '发送模式 mode 无效。');
        }
        mode = body.mode as ParsedControlPayload['mode'];
      }
    }

    const scope = parseOptionalBoundedString(body.scope, 'scope', 240);
    const expectedTurnId = parseOptionalBoundedString(body.expectedTurnId, 'expectedTurnId', 256);
    const expectedRevision = parseOptionalBoundedString(body.expectedRevision, 'expectedRevision', 256);
    const cliTurn = parseOptionalBoundedString(body.cliTurn, 'cliTurn', 256);
    const desktopBinding = parseOptionalBoundedString(body.desktopBinding, 'desktopBinding', 256);
    const desktopTurn = parseOptionalBoundedString(body.desktopTurn, 'desktopTurn', 256);
    const runtimeKey = parseOptionalBoundedString(body.runtimeKey, 'runtimeKey', 256);

    return {
      agent,
      id,
      opId,
      scope,
      text,
      images,
      mode,
      expectedTurnId,
      expectedRevision,
      cliTurn,
      desktopBinding,
      desktopTurn,
      runtimeKey,
    };
  }

  function computeOpFingerprint(action: 'send' | 'stop', payload: ParsedControlPayload): string {
    return crypto.createHash('sha256').update(JSON.stringify([
      action,
      payload.agent,
      payload.scope ?? '',
      payload.id,
      payload.text ?? '',
      payload.images ?? [],
      payload.mode ?? '',
      payload.expectedTurnId ?? '',
      payload.expectedRevision ?? '',
      payload.cliTurn ?? '',
      payload.desktopBinding ?? '',
      payload.desktopTurn ?? '',
      payload.runtimeKey ?? '',
    ])).digest('hex');
  }

  function evictOldestCompletedOp(): void {
    while (opLedger.size >= MAX_WORKBENCH_OPS) {
      let evicted = false;
      for (const [key, entry] of opLedger) {
        if (!entry.inFlight) {
          opLedger.delete(key);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  async function executeIdempotentOp(
    action: 'send' | 'stop',
    payload: ParsedControlPayload,
    run: () => Promise<WorkbenchOpResult>,
  ): Promise<WorkbenchOpResult> {
    const fingerprint = computeOpFingerprint(action, payload);
    const existing = opLedger.get(payload.opId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return {
          httpStatus: 409,
          body: { ok: false, code: 'operation_conflict', error: '操作标识已用于另一项请求，未重复执行。' },
        };
      }
      if (existing.inFlight) return existing.inFlight;
      if (existing.completed) return existing.completed;
    }

    evictOldestCompletedOp();
    const entry: WorkbenchOpEntry = { fingerprint };
    const promise = (async (): Promise<WorkbenchOpResult> => {
      try {
        const result = await run();
        entry.completed = result;
        return result;
      } catch (error) {
        const fallbackResult = classifyControlError(error, action, payload);
        entry.completed = fallbackResult;
        return fallbackResult;
      } finally {
        entry.inFlight = undefined;
      }
    })();
    entry.inFlight = promise;
    opLedger.set(payload.opId, entry);
    return promise;
  }

  function classifyControlError(
    error: unknown,
    action: 'send' | 'stop',
    payload: ParsedControlPayload,
  ): WorkbenchOpResult {
    const at = new Date(now()).toISOString();
    if (error instanceof WorkbenchHttpError) {
      if (error.code === 'timeout') {
        const receipt: WorkbenchActionReceipt = {
          opId: payload.opId,
          agent: payload.agent,
          id: payload.id,
          ...(payload.scope ? { scope: payload.scope } : {}),
          status: 'unknown',
          at,
        };
        return {
          httpStatus: 504,
          body: {
            ok: false,
            uncertain: true,
            code: 'operation_unknown',
            error: '未收到执行确认，请刷新原会话核对，不会自动重发。',
            receipt,
          },
        };
      }
      return {
        httpStatus: error.status,
        body: { ok: false, code: error.code, error: error.message },
      };
    }
    if (error instanceof ProviderRpcError) {
      if (!error.definite || /^operation_unknown$/i.test(error.code)) {
        const receipt: WorkbenchActionReceipt = {
          opId: payload.opId,
          agent: payload.agent,
          id: payload.id,
          ...(payload.scope ? { scope: payload.scope } : {}),
          status: 'unknown',
          at,
        };
        return {
          httpStatus: 504,
          body: {
            ok: false,
            uncertain: true,
            code: 'operation_unknown',
            error: safeErrorMessage(error, '未收到执行确认，请刷新原会话核对，不会自动重发。'),
            receipt,
          },
        };
      }
      const status = error.httpStatus >= 400 && error.httpStatus <= 599
        ? error.httpStatus
        : httpStatusForProviderCode(error.code, 502);
      return {
        httpStatus: status,
        body: {
          ok: false,
          code: error.code,
          error: safeErrorMessage(error, action === 'send' ? '消息发送失败，草稿已保留。' : '停止任务失败。'),
        },
      };
    }
    if (error instanceof Error && error.message.includes('操作标识已用于另一项请求')) {
      return {
        httpStatus: 409,
        body: { ok: false, code: 'operation_conflict', error: '操作标识已用于另一项请求，未重复执行。' },
      };
    }
    const rec = asRecord(error);
    if (Number.isInteger(rec.code)) {
      const msg = safeErrorMessage(error, action === 'send' ? '消息发送失败，草稿已保留。' : '停止任务失败。');
      const status = isNotFoundError(error) ? 404 : 409;
      return {
        httpStatus: status,
        body: { ok: false, code: status === 404 ? 'not_found' : 'provider_rejected', error: msg },
      };
    }
    const receipt: WorkbenchActionReceipt = {
      opId: payload.opId,
      agent: payload.agent,
      id: payload.id,
      ...(payload.scope ? { scope: payload.scope } : {}),
      status: 'unknown',
      at,
    };
    return {
      httpStatus: 504,
      body: {
        ok: false,
        uncertain: true,
        code: 'operation_unknown',
        error: safeErrorMessage(error, '未收到执行确认，请刷新原会话核对，不会自动重发。'),
        receipt,
      },
    };
  }

  async function verifyCodexThreadExistsAndLive(threadId: string): Promise<{
    activeTurnId?: string | undefined;
    latestTurnId?: string | undefined;
    latestTurnStatus?: string | undefined;
  }> {
    let rawPage: unknown;
    try {
      rawPage = await withDeadline(
        options.codex.history(threadId, 1),
        detailTimeoutMs,
        'Codex 会话状态核对超时',
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new WorkbenchHttpError(404, 'not_found', '未找到对应的 Codex 会话，不会自动新建会话。');
      }
      throw error;
    }
    const extracted = extractCodexDetail(rawPage);
    if (!extracted.hasAnyItemsOrTurns) {
      const deadlineAt = now() + providerTimeoutMs;
      const { rawItems } = await paginateProvider<unknown>(
        'codex',
        cursor => options.codex.list(cursor, false),
        deadlineAt,
        false,
      );
      const found = rawItems.some(raw => {
        const t = asRecord(raw);
        return typeof t.id === 'string' && t.id.trim() === threadId && t.archived !== true;
      });
      if (!found) {
        throw new WorkbenchHttpError(404, 'not_found', '未找到对应的 Codex 会话，不会自动新建会话。');
      }
    }
    const tracked = trackedRuns.get(makeIdentityKey('codex', undefined, threadId));
    const trackedActive = Boolean(
      tracked?.activeRunId
      && tracked.status === 'running'
      && (!extracted.latestTurnId || extracted.latestTurnId !== tracked.activeRunId || extracted.latestTurnStatus === 'inProgress'),
    );
    const activeTurnId = extracted.activeTurnId
      ?? (extracted.latestTurnStatus === 'inProgress' ? extracted.latestTurnId : undefined)
      ?? (trackedActive ? tracked?.activeRunId : undefined);
    return {
      activeTurnId,
      latestTurnId: extracted.latestTurnId,
      latestTurnStatus: extracted.latestTurnStatus,
    };
  }

  function mapProviderOperationReceipt(input: {
    rawReceipt: unknown;
    agent: 'antigravity' | 'claude';
    action: 'send' | 'stop';
    opId: string;
    id: string;
    scope?: string | undefined;
    mode: WorkbenchActionReceipt['mode'];
    turnId?: string | undefined;
    at: string;
  }): WorkbenchOpResult {
    const rec = asRecord(input.rawReceipt);
    const rawStatus = typeof rec.status === 'string' ? rec.status : 'unknown';
    const rawErr = asRecord(rec.error);
    const errCode = typeof rawErr.code === 'string' && rawErr.code
      ? rawErr.code
      : typeof rec.code === 'string' && rec.code
        ? rec.code
        : undefined;
    const errMsg = typeof rawErr.message === 'string' && rawErr.message.trim()
      ? redactSensitiveText(rawErr.message.trim()).slice(0, 180)
      : undefined;

    const baseReceipt = {
      opId: input.opId,
      agent: input.agent,
      id: input.id,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      at: input.at,
    };

    if (rawStatus === 'accepted' || rawStatus === 'applied') {
      scheduleSseChange(input.action === 'send' ? 'workbench/send' : 'workbench/stop', input.agent, input.id);
      const receipt: WorkbenchActionReceipt = { ...baseReceipt, status: rawStatus };
      return { httpStatus: 200, body: { ok: true, receipt } };
    }
    if (rawStatus === 'pending') {
      scheduleSseChange(input.action === 'send' ? 'workbench/send' : 'workbench/stop', input.agent, input.id);
      const receipt: WorkbenchActionReceipt = { ...baseReceipt, status: 'pending' };
      return { httpStatus: 202, body: { ok: true, receipt } };
    }
    if (rawStatus === 'state_changed') {
      const receipt: WorkbenchActionReceipt = { ...baseReceipt, status: 'state_changed' };
      return {
        httpStatus: 409,
        body: {
          ok: false,
          code: errCode ?? 'state_changed',
          error: errMsg ?? '电脑上的任务已变化，草稿已保留。',
          receipt,
        },
      };
    }
    if (rawStatus === 'failed') {
      const receipt: WorkbenchActionReceipt = { ...baseReceipt, status: 'failed' };
      return {
        httpStatus: httpStatusForProviderCode(errCode, 502),
        body: {
          ok: false,
          code: errCode ?? 'provider_failed',
          error: errMsg ?? (input.action === 'send' ? '消息发送失败，草稿已保留。' : '停止任务失败。'),
          receipt,
        },
      };
    }
    const receipt: WorkbenchActionReceipt = { ...baseReceipt, status: 'unknown' };
    return {
      httpStatus: 504,
      body: {
        ok: false,
        uncertain: true,
        code: errCode ?? 'operation_unknown',
        error: errMsg ?? '未收到执行确认，请刷新原会话核对，不会自动重发。',
        receipt,
      },
    };
  }

  async function dispatchSend(payload: ParsedControlPayload): Promise<WorkbenchOpResult> {
    const atIso = new Date(now()).toISOString();
    const text = payload.text!;

    if (payload.agent === 'codex') {
      if (!options.codex.request) {
        throw new WorkbenchHttpError(501, 'unsupported', '当前网关未启用 Codex 发送控制。');
      }
      if (options.codex.getStatus() !== 'ready') {
        throw new WorkbenchHttpError(503, 'provider_offline', 'Codex Desktop 离线，无法发送消息。');
      }
      const live = await verifyCodexThreadExistsAndLive(payload.id);

      // Block send while live approval or blocking user-input request is pending.
      const tracked = trackedRuns.get(makeIdentityKey('codex', undefined, payload.id));
      for (const req of options.codex.getPendingServerRequests()) {
        const params = asRecord(req.params);
        const reqThreadId = typeof params.threadId === 'string'
          ? params.threadId
          : typeof params.conversationId === 'string'
            ? params.conversationId
            : '';
        if (reqThreadId !== payload.id) continue;
        const reqTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
        const matchesLiveActive = Boolean(live.activeTurnId && reqTurnId === live.activeTurnId);
        if (!matchesLiveActive && tracked && isOlderThanCurrentRun(tracked, reqTurnId)) continue;
        if (isQuestionMethodOrRequest(req.method, params)) {
          throw new WorkbenchHttpError(409, 'question_pending', '当前有待回答问题，请先在 Codex Desktop 处理。');
        }
        throw new WorkbenchHttpError(409, 'approval_pending', '当前有待审批操作，请先在 Codex Desktop 处理。');
      }

      if (payload.mode === 'native') {
        throw new WorkbenchHttpError(422, 'invalid_request', 'Codex 不支持 native 发送模式。');
      }

      let effectiveMode: 'idle' | 'steer' | 'queue';
      if (live.activeTurnId) {
        if (payload.mode === 'idle') {
          throw new WorkbenchHttpError(409, 'state_changed', '当前 Codex 会话已开始运行，草稿已保留，请刷新后重试。');
        }
        if (payload.mode === 'queue') {
          effectiveMode = 'queue';
        } else {
          if (payload.expectedTurnId && payload.expectedTurnId !== live.activeTurnId) {
            throw new WorkbenchHttpError(409, 'state_changed', '当前运行轮次已变化，草稿已保留，请刷新后重试。');
          }
          effectiveMode = 'steer';
        }
      } else {
        if (payload.mode === 'steer' || payload.expectedTurnId) {
          throw new WorkbenchHttpError(409, 'state_changed', '目标运行轮次已结束，草稿已保留，请刷新后重试。');
        }
        effectiveMode = payload.mode === 'queue' ? 'queue' : 'idle';
      }

      const input = [
        ...(text.trim() ? [{ type: 'text', text, text_elements: [] }] : []),
        ...(payload.images ?? []).map(({ mimeType, data }) => ({ type: 'image', url: 'data:' + mimeType + ';base64,' + data })),
      ];
      const clientUserMessageId = payload.opId;
      const runCodexRpc = (method: ClientRpcMethod, params: Record<string, unknown>, work: () => Promise<unknown>) =>
        options.actionLedger
          ? options.actionLedger.execute(payload.opId, method, params, work)
          : work();

      if (effectiveMode === 'idle') {
        const rpcParams = { threadId: payload.id, input, clientUserMessageId };
        const result = await withDeadline(
          runCodexRpc('turn/start', rpcParams, async () => {
            await options.codex.request!('thread/resume', { threadId: payload.id, excludeTurns: true });
            return options.codex.request!('turn/start', rpcParams);
          }),
          15_000,
          'Codex 发送确认超时',
        );
        options.codex.onAction?.('thread/resume', { threadId: payload.id, excludeTurns: true });
        options.codex.onAction?.('turn/start', rpcParams);
        const turnIdRaw = asRecord(asRecord(result).turn).id;
        const turnId = typeof turnIdRaw === 'string' && turnIdRaw ? turnIdRaw : undefined;
        const entry = touchTrackedRun(makeIdentityKey('codex', undefined, payload.id));
        if (turnId) {
          rememberRunId(entry, turnId);
          entry.activeRunId = turnId;
          entry.runId = turnId;
        }
        entry.status = 'running';
        entry.hasExplicitCompletion = false;
        entry.startedAt = atIso;
        entry.endedAt = undefined;
        entry.latestStep = '正在执行当前轮次';
        entry.lastActivityAt = atIso;
        scheduleSseChange('workbench/send', 'codex', payload.id);
        const receipt: WorkbenchActionReceipt = {
          opId: payload.opId,
          agent: 'codex',
          id: payload.id,
          mode: 'idle',
          status: 'accepted',
          ...(turnId ? { turnId } : {}),
          at: atIso,
        };
        return { httpStatus: 200, body: { ok: true, receipt } };
      }

      if (effectiveMode === 'steer') {
        const targetTurnId = live.activeTurnId!;
        const rpcParams = { threadId: payload.id, expectedTurnId: targetTurnId, clientUserMessageId, input };
        await withDeadline(
          runCodexRpc('turn/steer', rpcParams, () => options.codex.request!('turn/steer', rpcParams)),
          15_000,
          'Codex 插话确认超时',
        );
        options.codex.onAction?.('turn/steer', rpcParams);
        scheduleSseChange('workbench/send', 'codex', payload.id);
        const receipt: WorkbenchActionReceipt = {
          opId: payload.opId,
          agent: 'codex',
          id: payload.id,
          mode: 'steer',
          status: 'accepted',
          turnId: targetTurnId,
          at: atIso,
        };
        return { httpStatus: 200, body: { ok: true, receipt } };
      }

      const queueParams = { threadId: payload.id, clientUserMessageId, input };
      await withDeadline(
        runCodexRpc('thread/queue/add', queueParams, () => options.codex.request!('thread/queue/add', queueParams)),
        15_000,
        'Codex 排队确认超时',
      );
      options.codex.onAction?.('thread/queue/add', queueParams);
      scheduleSseChange('workbench/send', 'codex', payload.id);
      const receipt: WorkbenchActionReceipt = {
        opId: payload.opId,
        agent: 'codex',
        id: payload.id,
        mode: 'queue',
        status: 'queued',
        ...(live.activeTurnId ? { turnId: live.activeTurnId } : {}),
        at: atIso,
      };
      return { httpStatus: 200, body: { ok: true, receipt } };
    }

    if (payload.agent === 'antigravity') {
      if (!options.antigravity.rpc) {
        throw new WorkbenchHttpError(501, 'unsupported', '当前网关未启用 Antigravity 发送控制。');
      }
      const statusSnap = await withDeadline(
        options.antigravity.statusSnapshot(),
        providerTimeoutMs,
        'Antigravity 状态读取超时',
      );
      if (statusSnap.status === 'unconfigured') {
        throw new WorkbenchHttpError(503, 'provider_unconfigured', 'Antigravity 适配器未启用，无法发送消息。');
      }
      if (statusSnap.status !== 'ready') {
        throw new WorkbenchHttpError(503, 'provider_offline', 'Antigravity 桌面桥离线，无法发送消息。');
      }
      let rawPage: unknown;
      try {
        rawPage = await withDeadline(
          options.antigravity.history(payload.id, 1),
          detailTimeoutMs,
          'Antigravity 会话状态核对超时',
        );
      } catch (error) {
        if (isNotFoundError(error)) {
          throw new WorkbenchHttpError(404, 'not_found', '未找到对应的 Antigravity 会话，不会自动新建会话。');
        }
        throw error;
      }
      const page = asRecord(rawPage);
      const rawStatus = typeof page.status === 'string' ? page.status : 'unknown';
      const liveRevision = typeof page.revision === 'string' && page.revision ? page.revision : null;
      const liveNativeRevision = typeof page.nativeRevision === 'string' && page.nativeRevision ? page.nativeRevision : null;
      const canSteer = page.canSteer === true;
      const canQueue = page.canQueue === true;
      const canStopNext = page.canStopNext === true;
      const bgRunning = page.backgroundRunning === true;
      const bgState = page.backgroundState === 'active' || page.backgroundState === 'stale' ? page.backgroundState : null;

      if (rawStatus === 'waiting') {
        throw new WorkbenchHttpError(409, 'approval_pending', '当前有待确认操作，请先在 Antigravity 桌面端处理。');
      }
      if (bgState === 'stale') {
        throw new WorkbenchHttpError(409, 'state_changed', '后台状态待核实，请刷新后再操作。');
      }

      const normalized = normalizeAntigravityConversation(
        { ...page, id: payload.id },
        statusSnap.status,
        statusSnap.capabilities,
        undefined,
        now(),
        atIso,
      );
      const composer = normalized?.composer ?? buildAntigravityComposer({
        providerStatus: statusSnap.status,
        capabilities: statusSnap.capabilities,
        state: rawStatus === 'running' ? 'running' : bgRunning ? 'background_running' : 'unknown',
        rawStatus,
        revision: liveRevision,
        nativeRevision: liveNativeRevision,
        canSteer,
        canQueue,
        canStopNext,
        backgroundRunning: bgRunning,
        backgroundState: bgState,
      });

      const effectiveMode = payload.mode ?? composer.sendMode;
      const expectedTargetRev = effectiveMode === 'native' ? liveNativeRevision : liveRevision;
      if (payload.expectedRevision && expectedTargetRev && payload.expectedRevision !== expectedTargetRev) {
        throw new WorkbenchHttpError(409, 'state_changed', 'Antigravity 会话状态已变化，草稿已保留，请刷新后重试。');
      }
      if (payload.expectedRevision && !expectedTargetRev) {
        throw new WorkbenchHttpError(409, 'state_changed', 'Antigravity 会话状态已变化，草稿已保留，请刷新后重试。');
      }
      if (!composer.canSend || !effectiveMode) {
        throw new WorkbenchHttpError(409, 'unsupported', composer.sendDisabledReason ?? '当前 Antigravity 会话暂不支持发送。');
      }

      // Validate explicit requested mode against live capability.
      const caps = statusSnap.capabilities;
      if (effectiveMode === 'native') {
        if (!liveNativeRevision || (!caps.nativeSend && !caps.send)) {
          throw new WorkbenchHttpError(409, 'state_changed', '当前 Antigravity 会话不支持 native 发送，请刷新后重试。');
        }
      } else if (effectiveMode === 'steer') {
        if (rawStatus !== 'running' || !canSteer || !liveRevision || caps.steer === false) {
          throw new WorkbenchHttpError(409, 'state_changed', '当前 Antigravity 会话不支持插话，请刷新后重试。');
        }
      } else if (effectiveMode === 'queue') {
        if (!liveRevision || !canQueue || caps.queue === false || (rawStatus !== 'running' && !bgRunning)) {
          throw new WorkbenchHttpError(409, 'state_changed', '当前 Antigravity 会话不支持排队发送，请刷新后重试。');
        }
      } else if (effectiveMode === 'idle') {
        if (rawStatus !== 'idle' || !liveRevision || caps.send !== true) {
          throw new WorkbenchHttpError(409, 'state_changed', '当前 Antigravity 会话不在可发送的空闲状态，请刷新后重试。');
        }
      }

      if (payload.images && (effectiveMode === 'steer' || caps.images !== true)) {
        throw new WorkbenchHttpError(409, 'images_unavailable', effectiveMode === 'steer'
          ? 'Anti 插话不支持图片，等任务空闲后再发。' : '当前 Antigravity 桥接未启用图片发送，草稿已保留。');
      }
      const dispatchRevision = effectiveMode === 'native' ? liveNativeRevision! : liveRevision!;
      if (payload.expectedRevision && payload.expectedRevision !== dispatchRevision) {
        throw new WorkbenchHttpError(409, 'state_changed', 'Antigravity 会话版本已变化，草稿已保留，请刷新后重试。');
      }

      const rawReceipt = await withDeadline(
        options.antigravity.rpc('provider/antigravity/send', {
          conversationId: payload.id,
          opId: payload.opId,
          text,
          ...(payload.images ? { images: payload.images } : {}),
          mode: effectiveMode,
          revision: dispatchRevision,
        }),
        15_000,
        'Antigravity 发送确认超时',
      );
      return mapProviderOperationReceipt({
        rawReceipt,
        agent: 'antigravity',
        action: 'send',
        opId: payload.opId,
        id: payload.id,
        scope: payload.scope,
        mode: effectiveMode,
        at: atIso,
      });
    }

    // Claude send
    if (payload.images && (!payload.desktopBinding || !text.trim())) {
      throw new WorkbenchHttpError(422, 'images_unavailable', 'Claude 图片需要桌面直连，并附上一句话。');
    }
    if (!options.claude.rpc) {
      throw new WorkbenchHttpError(501, 'unsupported', '当前网关未启用 Claude 发送控制。');
    }
    const statusSnap = await withDeadline(
      options.claude.statusSnapshot(),
      providerTimeoutMs,
      'Claude 状态读取超时',
    );
    if (statusSnap.status === 'unconfigured') {
      throw new WorkbenchHttpError(503, 'provider_unconfigured', 'Claude 适配器未启用，无法发送消息。');
    }
    if (statusSnap.status !== 'ready') {
      throw new WorkbenchHttpError(503, 'provider_offline', 'Claude CLI 离线，无法发送消息。');
    }
    let rawPage: unknown;
    try {
      rawPage = await withDeadline(
        options.claude.history(payload.id, 1),
        detailTimeoutMs,
        'Claude 会话状态核对超时',
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new WorkbenchHttpError(404, 'not_found', '未找到对应的 Claude 会话，不会自动新建会话。');
      }
      throw error;
    }
    const page = asRecord(rawPage);
    const conversation = asRecord(page.conversation);
    const runtimeObj = asRecord(conversation.runtime);
    const actualScope = claudeScopeOf(conversation.runtime, conversation.scope);
    const actualRuntimeKey = typeof runtimeObj.key === 'string' && runtimeObj.key.trim()
      ? runtimeObj.key.trim()
      : actualScope;

    if (payload.scope && payload.scope !== actualScope && payload.scope !== actualRuntimeKey) {
      throw new WorkbenchHttpError(409, 'configuration_changed', 'Claude 运行环境已变化，请刷新并重新确认会话。');
    }
    if (payload.runtimeKey && payload.runtimeKey !== actualRuntimeKey && payload.runtimeKey !== actualScope) {
      throw new WorkbenchHttpError(409, 'configuration_changed', 'Claude 运行环境已变化，请刷新并重新确认会话。');
    }

    const effectiveRequests = Array.isArray(page.requests) ? page.requests : conversation.requests;
    const normalized = normalizeClaudeConversation(
      { ...conversation, id: payload.id, requests: effectiveRequests },
      statusSnap.status,
      statusSnap.capabilities,
      now(),
      atIso,
    );
    const state = normalized?.state ?? 'unknown';
    if (state === 'waiting_approval') {
      throw new WorkbenchHttpError(409, 'approval_pending', '当前有待审批操作，请先在原软件处理。');
    }
    if (state === 'waiting_question') {
      throw new WorkbenchHttpError(409, 'question_pending', '当前有待回答问题，请先在原软件处理。');
    }
    const caps = statusSnap.capabilities;
    const desktopMeta = extractClaudeDesktopMeta(conversation);

    // Desktop-bound Claude sessions MUST stay on the authorized desktop-direct channel and NEVER silently fall through to CLI!
    if (desktopMeta.hasDesktopObject) {
      if (!desktopMeta.desktopSendReady) {
        throw new WorkbenchHttpError(409, 'desktop_unavailable', '当前 Claude 桌面直连通道暂不可用，请先在原软件处理或刷新。');
      }
      if (!payload.desktopBinding || payload.desktopBinding !== desktopMeta.desktopBinding) {
        throw new WorkbenchHttpError(409, 'desktop_changed', 'Claude 桌面直连会话已变化或缺少桌面绑定，未改用 CLI；请刷新后重试。');
      }
      if (caps.send !== true) {
        throw new WorkbenchHttpError(409, 'unsupported', '当前 Claude 环境暂不支持发送消息。');
      }
      if (state === 'running') {
        if (!desktopMeta.desktopAppendTo) {
          throw new WorkbenchHttpError(409, 'unsupported_while_running', 'Claude 运行中暂不支持插话，请等待本轮结束或先停止。');
        }
        if (payload.desktopTurn && payload.desktopTurn !== desktopMeta.desktopAppendTo) {
          throw new WorkbenchHttpError(409, 'desktop_changed', 'Claude 桌面运行轮次已变化，未发送；请刷新后重试。');
        }
        const rawReceipt = await withDeadline(
          options.claude.rpc('provider/claude/send', {
            conversationId: payload.id,
            opId: payload.opId,
            text,
            ...(payload.images ? { images: payload.images } : {}),
            runtimeKey: actualRuntimeKey,
            desktopBinding: desktopMeta.desktopBinding!,
            appendTo: desktopMeta.desktopAppendTo,
          }),
          15_000,
          'Claude 桌面直连排队发送确认超时',
        );
        return mapProviderOperationReceipt({
          rawReceipt,
          agent: 'claude',
          action: 'send',
          opId: payload.opId,
          id: payload.id,
          scope: actualScope,
          mode: 'queue',
          turnId: desktopMeta.desktopAppendTo,
          at: atIso,
        });
      }
      if (state === 'queued' || state === 'accepted') {
        throw new WorkbenchHttpError(409, 'desktop_busy', '当前已有排队或处理中的消息，请等待完成。');
      }
      const rawReceipt = await withDeadline(
        options.claude.rpc('provider/claude/send', {
          conversationId: payload.id,
          opId: payload.opId,
          text,
          ...(payload.images ? { images: payload.images } : {}),
          runtimeKey: actualRuntimeKey,
          desktopBinding: desktopMeta.desktopBinding!,
        }),
        15_000,
        'Claude 桌面直连发送确认超时',
      );
      return mapProviderOperationReceipt({
        rawReceipt,
        agent: 'claude',
        action: 'send',
        opId: payload.opId,
        id: payload.id,
        scope: actualScope,
        mode: 'idle',
        at: atIso,
      });
    }

    // Caller targeted a desktop-bound session that has since closed -> NEVER silently fall through to CLI!
    if (payload.desktopBinding) {
      throw new WorkbenchHttpError(409, 'desktop_changed', '原 Claude 桌面直连会话已退出，未自动改用 CLI；请刷新后重试。');
    }

    // Occupied/unconfirmed handoff session -> NEVER pass handoffConfirmed: true or silently take over via CLI!
    if (desktopMeta.requiresHandoff) {
      throw new WorkbenchHttpError(409, 'handoff_required', '当前会话由桌面端或其他终端占用，请先在原软件处理或确认交接。');
    }

    if (state === 'running') {
      if (caps.steer !== true && caps.queue !== true) {
        throw new WorkbenchHttpError(409, 'unsupported_while_running', 'Claude 运行中暂不支持插话，请等待本轮结束或先停止。');
      }
    }
    if (caps.send !== true || conversation.canSend === false) {
      throw new WorkbenchHttpError(409, 'unsupported', '当前 Claude 会话暂不支持发送消息。');
    }

    const rawReceipt = await withDeadline(
      options.claude.rpc('provider/claude/send', {
        conversationId: payload.id,
        opId: payload.opId,
        text,
        runtimeKey: actualRuntimeKey,
      }),
      15_000,
      'Claude 发送确认超时',
    );
    return mapProviderOperationReceipt({
      rawReceipt,
      agent: 'claude',
      action: 'send',
      opId: payload.opId,
      id: payload.id,
      scope: actualScope,
      mode: state === 'running' ? (caps.steer === true ? 'steer' : 'queue') : 'idle',
      at: atIso,
    });
  }

  async function dispatchStop(payload: ParsedControlPayload): Promise<WorkbenchOpResult> {
    const atIso = new Date(now()).toISOString();

    if (payload.agent === 'codex') {
      if (!options.codex.request) {
        throw new WorkbenchHttpError(501, 'unsupported', '当前网关未启用 Codex 停止控制。');
      }
      if (options.codex.getStatus() !== 'ready') {
        throw new WorkbenchHttpError(503, 'provider_offline', 'Codex Desktop 离线，无法停止任务。');
      }
      if (!payload.expectedTurnId) {
        throw new WorkbenchHttpError(409, 'missing_turn_binding', '缺少可校验的当前轮次标识，无法安全停止。');
      }
      const live = await verifyCodexThreadExistsAndLive(payload.id);
      if (!live.activeTurnId) {
        throw new WorkbenchHttpError(409, 'not_running', '当前没有正在运行的 Codex 轮次，无需停止。');
      }
      if (payload.expectedTurnId !== live.activeTurnId) {
        throw new WorkbenchHttpError(409, 'state_changed', '当前运行轮次已变化，未停止新轮次；请刷新后核对。');
      }

      const rpcParams = { threadId: payload.id, turnId: live.activeTurnId };
      const work = () => options.codex.request!('turn/interrupt', rpcParams);
      await withDeadline(
        options.actionLedger ? options.actionLedger.execute(payload.opId, 'turn/interrupt', rpcParams, work) : work(),
        15_000,
        'Codex 停止确认超时',
      );
      options.codex.onAction?.('turn/interrupt', rpcParams);
      scheduleSseChange('workbench/stop', 'codex', payload.id);
      const receipt: WorkbenchActionReceipt = {
        opId: payload.opId,
        agent: 'codex',
        id: payload.id,
        mode: 'interrupt',
        status: 'stopped',
        turnId: live.activeTurnId,
        at: atIso,
      };
      return { httpStatus: 200, body: { ok: true, receipt } };
    }

    if (payload.agent === 'antigravity') {
      if (!options.antigravity.rpc) {
        throw new WorkbenchHttpError(501, 'unsupported', '当前网关未启用 Antigravity 停止控制。');
      }
      if (!payload.expectedRevision) {
        throw new WorkbenchHttpError(409, 'missing_turn_binding', '缺少可校验的会话版本，无法安全停止。');
      }
      const statusSnap = await withDeadline(
        options.antigravity.statusSnapshot(),
        providerTimeoutMs,
        'Antigravity 状态读取超时',
      );
      if (statusSnap.status === 'unconfigured') {
        throw new WorkbenchHttpError(503, 'provider_unconfigured', 'Antigravity 适配器未启用，无法停止任务。');
      }
      if (statusSnap.status !== 'ready') {
        throw new WorkbenchHttpError(503, 'provider_offline', 'Antigravity 桌面桥离线，无法停止任务。');
      }
      let rawPage: unknown;
      try {
        rawPage = await withDeadline(
          options.antigravity.history(payload.id, 1),
          detailTimeoutMs,
          'Antigravity 会话状态核对超时',
        );
      } catch (error) {
        if (isNotFoundError(error)) {
          throw new WorkbenchHttpError(404, 'not_found', '未找到对应的 Antigravity 会话。');
        }
        throw error;
      }
      const page = asRecord(rawPage);
      const rawStatus = typeof page.status === 'string' ? page.status : 'unknown';
      const liveRevision = typeof page.revision === 'string' && page.revision ? page.revision : null;
      const canStopNext = page.canStopNext === true;
      const bgRunning = page.backgroundRunning === true;
      const isActive = rawStatus === 'running' || rawStatus === 'waiting' || bgRunning;

      if (!isActive) {
        throw new WorkbenchHttpError(409, 'not_running', '当前 Antigravity 会话没有正在运行的任务。');
      }
      if (!canStopNext || statusSnap.capabilities.stopNext === false) {
        throw new WorkbenchHttpError(409, 'unsupported', '当前 Antigravity 会话不支持远程停止下一步，请在桌面端停止。');
      }
      if (!liveRevision || payload.expectedRevision !== liveRevision) {
        throw new WorkbenchHttpError(409, 'state_changed', 'Antigravity 会话版本已变化，未停止当前任务；请刷新后核对。');
      }

      const rawReceipt = await withDeadline(
        options.antigravity.rpc('provider/antigravity/stopNext', {
          conversationId: payload.id,
          opId: payload.opId,
          revision: liveRevision,
        }),
        15_000,
        'Antigravity 停止确认超时',
      );
      return mapProviderOperationReceipt({
        rawReceipt,
        agent: 'antigravity',
        action: 'stop',
        opId: payload.opId,
        id: payload.id,
        scope: payload.scope,
        mode: 'stop_next',
        at: atIso,
      });
    }

    // Claude stop — MUST verify either cliTurn OR (desktopBinding + desktopTurn); NEVER stop by id alone!
    if (!options.claude.rpc) {
      throw new WorkbenchHttpError(501, 'unsupported', '当前网关未启用 Claude 停止控制。');
    }
    const hasCliToken = Boolean(payload.cliTurn);
    const hasDesktopTokens = Boolean(payload.desktopBinding && payload.desktopTurn);
    if (!hasCliToken && !hasDesktopTokens) {
      throw new WorkbenchHttpError(409, 'missing_turn_binding', '缺少可校验的当前轮次标识，无法安全停止。');
    }
    if ((payload.desktopBinding && !payload.desktopTurn) || (!payload.desktopBinding && payload.desktopTurn)) {
      throw new WorkbenchHttpError(409, 'missing_turn_binding', '桌面停止需要同时提供 desktopBinding 与 desktopTurn。');
    }

    const statusSnap = await withDeadline(
      options.claude.statusSnapshot(),
      providerTimeoutMs,
      'Claude 状态读取超时',
    );
    if (statusSnap.status === 'unconfigured') {
      throw new WorkbenchHttpError(503, 'provider_unconfigured', 'Claude 适配器未启用，无法停止任务。');
    }
    if (statusSnap.status !== 'ready') {
      throw new WorkbenchHttpError(503, 'provider_offline', 'Claude CLI 离线，无法停止任务。');
    }
    if (statusSnap.capabilities.stop !== true) {
      throw new WorkbenchHttpError(409, 'unsupported', '当前 Claude 环境不支持远程停止。');
    }

    let rawPage: unknown;
    try {
      rawPage = await withDeadline(
        options.claude.history(payload.id, 1),
        detailTimeoutMs,
        'Claude 会话状态核对超时',
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new WorkbenchHttpError(404, 'not_found', '未找到对应的 Claude 会话。');
      }
      throw error;
    }
    const page = asRecord(rawPage);
    const conversation = asRecord(page.conversation);
    const runtimeObj = asRecord(conversation.runtime);
    const actualScope = claudeScopeOf(conversation.runtime, conversation.scope);
    const actualRuntimeKey = typeof runtimeObj.key === 'string' && runtimeObj.key.trim()
      ? runtimeObj.key.trim()
      : actualScope;

    if (payload.scope && payload.scope !== actualScope && payload.scope !== actualRuntimeKey) {
      throw new WorkbenchHttpError(409, 'configuration_changed', 'Claude 运行环境已变化，请刷新并重新确认会话。');
    }
    if (payload.runtimeKey && payload.runtimeKey !== actualRuntimeKey && payload.runtimeKey !== actualScope) {
      throw new WorkbenchHttpError(409, 'configuration_changed', 'Claude 运行环境已变化，请刷新并重新确认会话。');
    }

    const desktopMeta = extractClaudeDesktopMeta(conversation);
    const desktop = desktopMeta.desktop;
    const desktopStatus = typeof desktop.status === 'string' ? desktop.status : undefined;
    const baseStatus = typeof conversation.status === 'string' ? conversation.status : 'unknown';
    const effectiveStatus = desktopStatus && desktopStatus !== 'idle' ? desktopStatus : baseStatus;
    if (effectiveStatus !== 'running' && effectiveStatus !== 'waiting') {
      throw new WorkbenchHttpError(409, 'not_running', '这条 Claude 会话当前没有正在运行的任务。');
    }

    let stopRpcParams: Record<string, unknown>;
    let boundTurnId: string;
    if (hasDesktopTokens) {
      const liveDesktopBinding = desktopMeta.desktopBinding;
      const liveDesktopTurn = desktopMeta.desktopTurn;
      if (!liveDesktopBinding || !liveDesktopTurn || desktopMeta.desktopControlsOff) {
        throw new WorkbenchHttpError(409, 'missing_turn_binding', '当前会话缺少可校验的桌面轮次标识，无法安全停止。');
      }
      if (payload.desktopBinding !== liveDesktopBinding || payload.desktopTurn !== liveDesktopTurn) {
        throw new WorkbenchHttpError(409, 'stale_turn', '上一轮已结束或桌面轮次已变化，当前任务未被停止。');
      }
      stopRpcParams = {
        conversationId: payload.id,
        opId: payload.opId,
        runtimeKey: actualRuntimeKey,
        desktopBinding: liveDesktopBinding,
        desktopTurn: liveDesktopTurn,
      };
      boundTurnId = liveDesktopTurn;
    } else {
      const liveCliTurn = typeof conversation.cliTurn === 'string' && conversation.cliTurn.trim() ? conversation.cliTurn.trim() : null;
      if (!liveCliTurn) {
        throw new WorkbenchHttpError(409, 'missing_turn_binding', '当前会话缺少可校验的 CLI 轮次标识，无法安全停止。');
      }
      if (payload.cliTurn !== liveCliTurn) {
        throw new WorkbenchHttpError(409, 'stale_turn', '上一轮已结束，当前任务未被停止。');
      }
      stopRpcParams = {
        conversationId: payload.id,
        opId: payload.opId,
        runtimeKey: actualRuntimeKey,
        cliTurn: liveCliTurn,
      };
      boundTurnId = liveCliTurn;
    }

    const rawReceipt = await withDeadline(
      options.claude.rpc('provider/claude/stop', stopRpcParams),
      15_000,
      'Claude 停止确认超时',
    );
    return mapProviderOperationReceipt({
      rawReceipt,
      agent: 'claude',
      action: 'stop',
      opId: payload.opId,
      id: payload.id,
      scope: actualScope,
      mode: 'stop',
      turnId: boundTurnId,
      at: atIso,
    });
  }

  // Cleanup all SSE clients & timers on gateway shutdown.
  const onLifetimeAbort = () => {
    if (sseCoalesceTimer) {
      clearTimeout(sseCoalesceTimer);
      sseCoalesceTimer = undefined;
    }
    pendingSseChange = null;
    for (const client of [...sseClients]) {
      client.cleanup();
      try {
        if (!client.res.writableEnded) client.res.end();
      } catch {
        // Ignore shutdown close errors.
      }
    }
  };
  if (options.lifetime.aborted) {
    onLifetimeAbort();
  } else {
    options.lifetime.addEventListener('abort', onLifetimeAbort, { once: true });
  }

  const READ_ONLY_PATHS = new Set(['/snapshot', '/task', '/events', '/logs']);
  const CONTROL_WRITE_PATHS = new Set(['/send', '/stop']);

  function gatewaySummary(): WorkbenchGatewaySummary {
    const network = options.getNetworkStatus();
    return {
      version: options.version,
      startedAt: options.startedAt,
      hostname: options.hostname ?? osHostname(),
      port: typeof options.port === 'function' ? options.port() : options.port,
      phoneLanReady: network.phoneLanReady,
      lanUrls: [...network.lanUrls],
      tailscaleUrls: [...network.tailscaleUrls],
      relayReady: network.relayReady ?? false,
      relayConnectedCount: network.relayConnectedCount ?? 0,
      lastMobileReceiptAt: options.getLastMobileReceiptAt?.() ?? null,
      connections: options.getConnections(),
      passwordConfigured: options.isPasswordConfigured(),
    };
  }
  function deviceSummary(): WorkbenchDeviceSummary[] {
    return options.getDevices().map(device => ({
      id: device.id,
      name: device.name,
      ...(typeof device.connected === 'boolean' ? { connected: device.connected } : {}),
      ...(device.platform ? { platform: device.platform } : {}),
      ...(device.deviceKey ? { deviceKey: device.deviceKey } : {}),
      ...(device.connected && device.transport ? { transport: device.transport } : {}),
      ...(device.connected && device.path ? { path: device.path } : {}),
      ...(device.connected && device.path === 'relay' && device.relayRegion ? { relayRegion: device.relayRegion } : {}),
      ...(device.access ? { access: device.access } : {}),
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      expiresAt: device.expiresAt,
    }));
  }
  async function providerHealth() {
    const status = options.codex.getStatus();
    const meta = { partial: true, partialReason: '仅检查连接，未读取任务。', capabilities: {} };
    const health = async (agent: 'antigravity' | 'claude', label: string,
      read: () => Promise<{ status: WorkbenchProviderStatus; label: string }>) => {
      try {
        const snapshot = await withDeadline(read(), Math.min(providerTimeoutMs, 1500), '状态查询超时');
        return summarizeProviderCounts(agent, label, snapshot.status, snapshot.label, [], meta);
      } catch { return summarizeProviderCounts(agent, label, 'error', '状态暂不可用', [], meta); }
    };
    return Promise.all([
      summarizeProviderCounts('codex', 'Codex', status, codexStatusLabel(status), [], meta),
      health('antigravity', 'Antigravity', options.antigravity.connectionStatus ?? options.antigravity.statusSnapshot),
      health('claude', 'Claude', options.claude.connectionStatus ?? options.claude.statusSnapshot),
    ]);
  }
  async function networkRequest(req: Request, res: Response) {
    const service = options.network;
    if (!service || options.lifetime.aborted) {
      res.status(503).json({ ok: false, code: 'network_unavailable', error: '网络设置暂不可用。' }); return;
    }
    const invalid = () => res.status(422).json({ ok: false, code: 'invalid_request', error: '网络请求格式无效。' });
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || req.url.includes('?')) { invalid(); return; }
    if (req.path === '/read' || req.path === '/probe') {
      if (Object.keys(req.body).length) { invalid(); return; }
      const [providers, diagnostics] = await Promise.all([
        providerHealth(), req.path === '/probe' ? service.probe() : undefined,
      ]);
      res.json({
        ok: true,
        gateway: gatewaySummary(),
        devices: deviceSummary(),
        providers,
        network: service.read(),
        relayNodes: options.relay?.list() ?? [],
        ...(diagnostics ? { diagnostics } : {}),
      });
      return;
    }
    if (req.path === '/validate' || req.path === '/apply') {
      const result = service.change(req.body, req.path === '/apply');
      res.status(result.ok ? 200 : result.code === 'invalid_request' ? 422 : result.code === 'save_failed' ? 503 : 409).json(result);
      return;
    }
    if (req.path === '/device') {
      const { id, access } = req.body;
      if (Object.keys(req.body).length !== 2 || typeof id !== 'string' || !/^[a-f0-9]{64}$/i.test(id) || !validAccess(access)) {
        invalid(); return;
      }
      try {
        if (!options.setDeviceAccess?.(id.toLowerCase(), access)) {
          res.status(404).json({ ok: false, code: 'not_found', error: '已配对手机不存在或凭据已更新，请刷新。' }); return;
        }
      } catch {
        res.status(503).json({ ok: false, code: 'save_failed', error: '无法保存设备权限，请检查数据目录。' }); return;
      }
      res.json({ ok: true, access }); return;
    }
    if (req.path === '/relay/save' || req.path === '/relay/toggle' || req.path === '/relay/verify' || req.path === '/relay/test' || req.path === '/relay/remove') {
      const relayService = options.relay;
      if (!relayService) {
        res.status(503).json({ ok: false, code: 'relay_unavailable', error: '自建中继服务暂不可用。' }); return;
      }
      const body = req.body as Record<string, unknown>;
      const keys = Object.keys(body);
      if (req.path === '/relay/save') {
        const allowedKeys = new Set(['id', 'name', 'host', 'port', 'fingerprint', 'gatewayId', 'gatewaySecret', 'enabled']);
        if (keys.length === 0 || keys.some(k => !allowedKeys.has(k))) { invalid(); return; }
        const result = await relayService.save(body);
        if (!result.ok) {
          const status = result.code === 'not_found' ? 404 : result.code === 'save_failed' ? 503 : 422;
          res.status(status).json({ ok: false, code: result.code ?? 'invalid_request', error: result.error }); return;
        }
        scheduleSseChange('devices/changed');
        res.json({ ok: true, relayNodes: result.relayNodes, network: service.read() }); return;
      }
      if (req.path === '/relay/toggle') {
        const id = body.id;
        const enabled = body.enabled;
        if (keys.length !== 2 || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || typeof enabled !== 'boolean') {
          invalid(); return;
        }
        const result = await relayService.toggle(id, enabled);
        if (!result.ok) {
          const status = result.code === 'not_found' ? 404 : result.code === 'save_failed' ? 503 : 422;
          res.status(status).json({ ok: false, code: result.code ?? 'invalid_request', error: result.error }); return;
        }
        scheduleSseChange('devices/changed');
        res.json({ ok: true, relayNodes: result.relayNodes }); return;
      }
      if (req.path === '/relay/verify' || req.path === '/relay/test') {
        const id = body.id;
        const rawMode = body.mode;
        const allowedVerifyKeys = req.path === '/relay/verify' ? new Set(['id', 'mode']) : new Set(['id']);
        if (keys.length === 0 || keys.some(k => !allowedVerifyKeys.has(k)) || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
          invalid(); return;
        }
        let mode: 'full' | 'connectivity' = req.path === '/relay/test' ? 'connectivity' : 'full';
        if (rawMode !== undefined) {
          if (rawMode !== 'full' && rawMode !== 'connectivity') { invalid(); return; }
          mode = rawMode;
        }
        const result = await relayService.verify(id, mode);
        scheduleSseChange('devices/changed');
        if (!result.ok) {
          if (result.code === 'not_found') {
            res.status(404).json({ ok: false, code: 'not_found', error: result.error }); return;
          }
          res.json({
            ok: false,
            code: result.code ?? 'verify_failed',
            error: result.error,
            ...(result.relayNodes ? { relayNodes: result.relayNodes } : {}),
            ...(result.result ? { result: result.result } : {}),
          }); return;
        }
        res.json({ ok: true, relayNodes: result.relayNodes, result: result.result }); return;
      }
      if (req.path === '/relay/remove') {
        const id = body.id;
        if (keys.length !== 1 || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
          invalid(); return;
        }
        const result = await relayService.remove(id);
        if (!result.ok) {
          const status = result.code === 'not_found' ? 404 : result.code === 'save_failed' ? 503 : 422;
          res.status(status).json({ ok: false, code: result.code ?? 'invalid_request', error: result.error }); return;
        }
        scheduleSseChange('devices/changed');
        res.json({ ok: true, relayNodes: result.relayNodes }); return;
      }
    }
    res.status(404).json({ ok: false, code: 'not_found', error: '网络操作不存在。' });
  }

  // Both native management APIs use exactly the same trust boundary, before
  // parsing any input. An authenticated web cookie is never a desktop token.
  router.use(['/pairing', '/network'], (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (options.ownsPhoneSocket?.(req) || !localWorkbenchRequest(req) ||
        req.get('origin') !== undefined || req.get('cookie') !== undefined ||
        Object.keys(req.headers).some(name => /^(?:x-forwarded(?:-|$)|x-real-ip$|via$|true-client-ip$)/.test(name)) ||
        options.readSession(req)?.scope === 'mobile') {
      res.status(403).json({ ok: false, code: 'forbidden', error: '请在本机 AgentRelay 桌面工作台中管理设备。' });
      return;
    }
    const key = typeof options.desktopToken === 'function' ? options.desktopToken() : options.desktopToken;
    if (!timingSafeTokenMatch(key, req.get(DESKTOP_WORKBENCH_TOKEN_HEADER))) {
      res.status(401).json({ ok: false, code: 'desktop_token_required', error: '本机桌面授权已失效，请重新打开工作台。' });
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      res.status(405).json({ ok: false, code: 'invalid_request', error: '仅支持 POST 请求。' });
      return;
    }
    if (!req.is('application/json')) {
      res.status(415).json({ ok: false, code: 'unsupported_media_type', error: '设备管理只接受 JSON。' });
      return;
    }
    next();
  }, express.json({ limit: '2kb', strict: true, inflate: false }), asyncRoute(async (req, res) => {
    if (req.baseUrl.toLowerCase().endsWith('/network')) return networkRequest(req, res);
    const service = options.pairing;
    if (!service || options.lifetime.aborted) {
      res.status(503).json({ ok: false, code: 'pairing_unavailable', error: '配对服务暂不可用。' });
      return;
    }
    const invalid = () => res.status(422).json({ ok: false, code: 'invalid_request', error: '配对请求格式无效。' });
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || req.url.includes('?')) {
      invalid(); return;
    }
    const fields = Object.keys(req.body);
    if (req.path === '/offer') {
      if (fields.length) { invalid(); return; }
      if (!options.isPasswordConfigured()) {
        res.status(409).json({ ok: false, code: 'setup_required', error: '首次配对前请在本机设置 AgentRelay 访问密码。' });
        return;
      }
      const result = await service.offer();
      if (!result.ok) {
        res.status(409).json({ ok: false, code: result.code, error: result.code === 'replaced'
          ? '已生成新的配对码，请使用最新二维码。' : '手机 HTTPS 入口尚未就绪，请检查局域网或 Tailscale 和证书。' });
        return;
      }
      res.json({ ok: true, image: result.image, expiresAt: result.expiresAt, offerId: result.offerId });
      return;
    }
    if (req.path === '/status' || req.path === '/cancel') {
      const handle: unknown = req.body.offerId;
      if (fields.length !== 1 || fields[0] !== 'offerId' || typeof handle !== 'string' || !UUID_V4_RE.test(handle)) {
        invalid(); return;
      }
      const result = req.path === '/cancel' ? service.cancel(handle.toLowerCase()) : service.status(handle.toLowerCase());
      res.json({ ok: true, state: result.state, ...(result.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}) });
      return;
    }
    if (req.path === '/revoke') {
      const id: unknown = req.body.id;
      if (fields.length !== 1 || fields[0] !== 'id' || typeof id !== 'string' || !/^[a-f0-9]{64}$/i.test(id)) {
        invalid(); return;
      }
      if (!service.revoke(id.toLowerCase())) {
        res.status(404).json({ ok: false, code: 'not_found', error: '设备已移除、更新凭据或已过期，请刷新列表。' });
        return;
      }
      res.json({ ok: true });
      return;
    }
    res.status(404).json({ ok: false, code: 'not_found', error: '配对操作不存在。' });
  }), (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    // Do not surface JSON bodies, QR input or native exceptions on this route.
    const type = asRecord(err).type;
    if (type === 'entity.too.large') {
      res.status(413).json({ ok: false, code: 'payload_too_large', error: '请求过大。' });
    } else if (type === 'entity.parse.failed' || type === 'encoding.unsupported' || type === 'charset.unsupported') {
      res.status(400).json({ ok: false, code: 'invalid_request', error: '请求格式无效。' });
    } else if (req.baseUrl.toLowerCase().endsWith('/network')) {
      res.status(503).json({ ok: false, code: 'network_unavailable', error: '网络设置暂不可用，请刷新。' });
    } else {
      res.status(503).json({ ok: false, code: 'pairing_unavailable', error: '配对服务暂不可用，请刷新后重试。' });
    }
  });

  // Strict security boundary middleware for EVERY route under /api/desktop-workbench.
  router.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (options.ownsPhoneSocket?.(req)) {
      res.status(403).json({ ok: false, error: '此入口仅允许电脑本机访问桌面工作台。' });
      return;
    }
    if (!localWorkbenchRequest(req)) {
      res.status(403).json({ ok: false, error: '仅允许本机回环同源访问桌面工作台接口。' });
      return;
    }

    const session = options.readSession(req);
    if (session?.scope === 'mobile') {
      res.status(403).json({ ok: false, error: '手机会话没有桌面工作台访问权限。' });
      return;
    }

    const providedToken = req.get(DESKTOP_WORKBENCH_TOKEN_HEADER);
    const expectedToken = typeof options.desktopToken === 'function' ? options.desktopToken() : options.desktopToken;
    const hasValidToken = timingSafeTokenMatch(expectedToken, providedToken);
    const hasWebSession = session?.scope === 'web';

    if (!hasValidToken && !hasWebSession) {
      res.status(401).json({ ok: false, error: '需要桌面工作台令牌或本机管理员登录会话。' });
      return;
    }

    if (READ_ONLY_PATHS.has(req.path)) {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        res.status(405).json({ ok: false, error: '该桌面工作台接口为只读接口，仅支持 GET 请求。' });
        return;
      }
      next();
      return;
    }

    if (CONTROL_WRITE_PATHS.has(req.path)) {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        res.status(405).json({ ok: false, error: '该桌面工作台控制接口仅支持 POST 请求。' });
        return;
      }
      // Cookie-authenticated POST requests MUST carry an exact same-origin Origin header.
      if (!hasValidToken) {
        const host = req.get('host')?.toLowerCase() ?? '';
        const origin = req.get('origin');
        if (!origin || origin.toLowerCase() !== `http://${host}`) {
          res.status(403).json({ ok: false, code: 'untrusted_origin', error: '网页会话发起控制操作必须携带本机同源 Origin。' });
          return;
        }
      }
      const contentType = req.get('content-type') ?? '';
      if (!/^application\/json(?:\s*;|$)/i.test(contentType.trim())) {
        res.status(415).json({ ok: false, code: 'unsupported_media_type', error: '请求必须使用 application/json 格式。' });
        return;
      }
      next();
      return;
    }

    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      res.status(405).json({ ok: false, error: '不支持该 HTTP 方法。' });
      return;
    }

    next();
  });

  const boundedJson = express.json({ limit: '64kb', strict: true });

  router.get('/snapshot', asyncRoute(async (req, res) => {
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    const nowMs = now();
    const generatedAt = new Date(nowMs).toISOString();

    const [codexRes, antigravityRes, claudeRes] = await Promise.all([
      collectCodex(fresh, nowMs, generatedAt),
      collectAntigravity(nowMs, generatedAt),
      collectClaude(nowMs, generatedAt),
    ]);

    const providers: WorkbenchProviderSummary[] = [
      codexRes.summary,
      antigravityRes.summary,
      claudeRes.summary,
    ];

    const taskMap = new Map<string, WorkbenchTaskItem>();
    for (const item of [...codexRes.tasks, ...antigravityRes.tasks, ...claudeRes.tasks]) {
      if (!taskMap.has(item.identityKey)) {
        taskMap.set(item.identityKey, item);
        rememberSnapshotTask(item);
      }
    }

    const tasks = [...taskMap.values()].sort((a, b) => {
      const rankDiff = stateSortRank(a.state) - stateSortRank(b.state);
      if (rankDiff !== 0) return rankDiff;
      const timeDiff = b.updatedAt.localeCompare(a.updatedAt);
      if (timeDiff !== 0) return timeDiff;
      return a.identityKey.localeCompare(b.identityKey);
    });

    const counts = {
      needsMe: tasks.filter(t => t.group === 'needs_me').length,
      running: tasks.filter(t => t.group === 'running').length,
      completed: tasks.filter(t => t.state === 'completed' && t.hasExplicitCompletion).length,
      total: tasks.length,
    };

    const warnings = [codexRes.warning, antigravityRes.warning, claudeRes.warning]
      .filter((w): w is string => Boolean(w));
    const partial = providers.some(provider => provider.partial);

    let devices: WorkbenchDeviceSummary[] = [];
    try { devices = deviceSummary(); }
    catch { warnings.push('设备列表暂时无法读取，请刷新重试。'); }

    const optionalCapabilities: WorkbenchOptionalCapabilities = options.optionalCapabilities?.() ?? {
      dshDiscovered: false,
      dshAvailable: false,
      dshLabel: '未检测到 DSH / WorkBuddy（可选）',
      usageAvailable: true,
      butlerAvailable: true,
    };

    const payload: WorkbenchSnapshotResponse = {
      ok: true,
      generatedAt,
      gateway: gatewaySummary(),
      providers,
      tasks,
      counts,
      partial,
      warnings,
      devices,
      optionalCapabilities,
    };

    res.json(payload);
  }));

  router.get('/task', asyncRoute(async (req, res) => {
    const rawAgent = typeof req.query.agent === 'string' ? req.query.agent.trim() : '';
    if (rawAgent !== 'codex' && rawAgent !== 'antigravity' && rawAgent !== 'claude') {
      res.status(400).json({ ok: false, error: '参数 agent 必须是 codex、antigravity 或 claude。' });
      return;
    }
    const rawId = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!rawId || !SAFE_TASK_ID_RE.test(rawId) || rawId.includes('..')) {
      res.status(400).json({ ok: false, error: '参数 id 无效。' });
      return;
    }
    const rawScope = typeof req.query.scope === 'string' && req.query.scope.trim()
      ? req.query.scope.trim()
      : undefined;
    if (rawScope && (rawScope.length > 240 || /[\x00-\x1f\x7f]/.test(rawScope))) {
      res.status(400).json({ ok: false, error: '参数 scope 无效。' });
      return;
    }

    const detail = await fetchTaskDetail(rawAgent, rawId, rawScope);
    res.json(detail);
  }));

  router.post('/send', express.json({ limit: '1mb', strict: true }), asyncRoute(async (req, res) => {
    const payload = parseControlPayload(req.body, 'send');
    const result = await executeIdempotentOp('send', payload, () => dispatchSend(payload));
    res.status(result.httpStatus).json(result.body);
  }));

  router.post('/stop', boundedJson, asyncRoute(async (req, res) => {
    const payload = parseControlPayload(req.body, 'stop');
    const result = await executeIdempotentOp('stop', payload, () => dispatchStop(payload));
    res.status(result.httpStatus).json(result.body);
  }));

  router.get('/events', (req, res) => {
    if (options.lifetime.aborted) {
      res.status(503).json({ ok: false, error: '网关正在关闭。' });
      return;
    }
    if (sseClients.size >= maxSseClients) {
      res.status(429).json({ ok: false, error: '桌面工作台事件连接数已达上限。' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    let closed = false;
    const pingTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, ssePingMs);
    pingTimer.unref?.();

    const client: SseClient = { res, cleanup: () => cleanup() };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      sseClients.delete(client);
      req.off('close', cleanup);
      res.off('close', cleanup);
      res.off('error', cleanup);
    };

    sseClients.add(client);
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    try {
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, at: new Date(now()).toISOString() })}\n\n`);
    } catch {
      cleanup();
    }
  });

  router.get('/logs', asyncRoute(async (_req, res) => {
    const result = await options.readRecentLogs();
    const lines = Array.isArray(result.lines) ? result.lines.map(line => redactSensitiveText(String(line))) : [];
    const files = Array.isArray(result.files) ? result.files.map(String) : [];
    res.json({ ok: true, lines, files });
  }));

  // Do not fall through to other /api or static handlers.
  router.use((_req, res) => {
    res.status(404).json({ ok: false, error: '未找到对应的桌面工作台接口。' });
  });

  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof WorkbenchHttpError) {
      res.status(error.status).json({ ok: false, code: error.code, error: error.message });
      return;
    }
    const errRec = asRecord(error);
    if (errRec.type === 'entity.too.large') {
      res.status(413).json({ ok: false, code: 'payload_too_large', error: '请求内容过大，请减少图片或缩短文字。' });
      return;
    }
    if (errRec.type === 'entity.parse.failed') {
      res.status(400).json({ ok: false, code: 'invalid_json', error: '请求体不是有效的 JSON。' });
      return;
    }
    const status = typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : typeof (error as { httpStatus?: unknown })?.httpStatus === 'number'
        ? (error as { httpStatus: number }).httpStatus
        : 503;
    const boundedStatus = status >= 400 && status <= 599 ? status : 503;
    res.status(boundedStatus).json({
      ok: false,
      error: safeErrorMessage(error, '读取桌面工作台数据时发生错误，请稍后重试。'),
    });
  });

  return Object.assign(router, {
    notifyDeviceChange: () => scheduleSseChange('devices/changed'),
    handleBroadcast,
    hasActiveSubscribers: () => sseClients.size > 0,
    getActiveSseClientCount: () => sseClients.size,
  });
}
