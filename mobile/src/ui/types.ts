import type { ClaudeEffort, ClaudePermissionMode, ClaudePermissionRequest, ClaudeQuota, ClaudeStatus, ClaudeUsage } from '../../../gateway/src/shared/claude';
import type { useCodexModels } from '../codex-models';
import type { useBackgroundNotifications } from '../background-notifications';
import type { ServerRequest } from '../../../gateway/src/client/types';
import type { MobileQuestionGroup } from '../codex-async-questions';
import type { ConversationRef, ProviderId } from '../conversation-ref';
import type { GatewayRestartPhase } from '../gateway-restart';
import type { AntigravityAccountQuota } from '../gateway';
import type { HistoryImageSource } from '../history-media';
import type { AgentActivity, AgentLink } from './agent-lights';
import type { AccessNotice, ComputerRoutePolicy, PhoneRouteMode } from '../phone-route-settings';

// View models for the DeskDuo UI. The UI only depends on these shapes;
// adapters (see ./adapters.ts) translate the data hooks into them.

export type AgentId = ProviderId;

export type LinkPhase = 'restoring' | 'unpaired' | 'connecting' | 'connected' | 'offline';
/** What the status pills show: drops are held back briefly so short reconnects never flash "已断开". */
export type LinkDisplay = LinkPhase | 'reconnecting';

export interface LinkInfo {
  /** Real connection state. Gate actions on this, never on `display`. */
  phase: LinkPhase;
  /** Smoothed state for labels and status dots; falls back to `phase`. */
  display?: LinkDisplay;
  syncing?: boolean;
  restarting?: GatewayRestartPhase;
  computer?: string;
  /** Short description of the route, e.g. "Tailscale". */
  via?: string;
  routeMode?: PhoneRouteMode;
  accessNotice?: AccessNotice;
  routePolicy?: ComputerRoutePolicy;
  cellularStatus?: 'vpn' | 'no-vpn' | 'no-route';
  needsLanPairing?: boolean;
  noAvailableRoutes?: boolean;
  quarantinedRelayCount?: number;
  lanMismatch?: boolean;
  phoneIp?: string;
  savedLanHosts?: string[];
}

export interface QuotaBar {
  label: string;
  minutes?: number;
  resetsAt?: number;
  /** Time until the window resets, e.g. "2h14m". */
  resetsIn?: string;
  usedPercent: number;
}

export interface AgentCardModel {
  id: AgentId;
  name: string;
  available: boolean;
  link: AgentLink;
  activity: AgentActivity;
  quota?: QuotaBar[];
  quotaObservedAt?: number;
  quotaReadFailed?: boolean;
  claudeQuota?: ClaudeQuota;
  note?: string;
}

export type ThreadState = 'running' | 'idle' | 'waiting' | 'error' | 'unknown';
export type ThreadBackgroundState = 'active' | 'stale';

export interface ThreadSummaryModel {
  cwd?: string;
  ref: ConversationRef;
  id: string;
  agent: AgentId;
  title: string;
  project?: string;
  /** Milliseconds since epoch; 0 when unknown. */
  updatedAt: number;
  state: ThreadState;
  /** Confirmed fresh background activity, kept separate from foreground `state`. */
  backgroundRunning?: boolean;
  /** Distinguishes confirmed live background activity ('active') vs aged/offline/unverified ('stale'). */
  backgroundState?: ThreadBackgroundState;
  /** Milliseconds since epoch for the background-activity evidence timestamp. */
  backgroundUpdatedAt?: number;
}

export interface ChatMessageModel {
  /** Codex commentary and partial answers are not the final response. */
  progressOnly?: boolean;
  delivery?: 'sending' | 'accepted' | 'queued' | 'failed' | 'uncertain';
  images?: HistoryImageSource[];
  questionHistory?: { groupId: string; questions: Array<{ title: string; options: string[] | null; answer?: string; open: boolean }> };
  key: string;
  kind: 'user' | 'assistant' | 'activity' | 'thinking' | 'system';
  text: string;
  /** For activity rows: what kind of step it was ("执行命令", "修改文件"…). */
  label?: string;
  /** Milliseconds since epoch, when known. */
  at?: number;
  streaming?: boolean;
  liveBody?: boolean;
  deferred?: boolean;
  detailCursor?: string;
  detailVersion?: string;
  detailText?: string;
  turnId?: string;
  status?: string;
  commandPreview?: string;
  /** For thinking rows: how long the model thought. */
  seconds?: number;
}

export interface PendingRequestModel {
  id: string | number;
  kind: 'command' | 'file' | 'permission' | 'question';
  title: string;
  detail?: string;
}

export type SendMode = 'idle' | 'queue' | 'steer';

export type DeliveryPhase =
  | 'queued_local'
  | 'submitting'
  | 'queued_remote'
  | 'accepted'
  | 'failed'
  | 'uncertain';

export interface DeliveryUpdate {
  opId: string;
  phase: DeliveryPhase;
  gateway: string;
  agent: AgentId;
  threadId: string;
  scope?: string;
  mode?: SendMode;
  detail?: string;
  draftPreserved?: boolean;
  updatedAt: number;
}

export interface DeliveryObserver {
  /** Carry the user-confirmed destination through a disconnect. */
  verification?: { workspace?: string; turn: string | null; offline: boolean };
  opId: string;
  onUpdate: (update: DeliveryUpdate) => void;
}

export interface ChatCapabilities {
  send: boolean;
  queue: boolean;
  steer: boolean;
  stop: boolean;
  approve: boolean;
}

export interface QueuedMessageModel {
  id: string;
  status: 'submitting' | 'queued' | 'accepted' | 'appended' | 'unknown';
  text?: string;
}

export interface ChatModel {
  codexDesktopStatus?: 'starting' | 'ready' | 'restarting' | 'offline';
  outbox?: import('../outbox').OutboxItem[];
  canDefer?: boolean;
  targetTurnId?: string;
  persistentTurn?: boolean;
  selectedNextModel?: string;
  claude?: { requests: ClaudePermissionRequest[]; permissionMode: ClaudePermissionMode; settingsEnabled: boolean;
    effort?: ClaudeEffort; effortOptions?: readonly ClaudeEffort[];
    connection?: 'desktop' | 'managed';
    routeChoices?: boolean;
    route?: 'desktop' | 'cli';
    desktopControls?: 'off' | 'loading' | 'ready';
    desktopControlPolicy?: 'auto' | 'disabled' | 'unavailable';
    desktopAvailable?: boolean;
    requiresHandoff: boolean; handoffConfirmed: boolean; handoffSnapshot?: string; usage?: ClaudeUsage; runtime?: ClaudeStatus['runtime'];
    canRelease?: boolean; releasing?: boolean; released?: boolean };
  showUsage?: boolean;
  accountQuota?: AntigravityAccountQuota;
  accountQuotaReadFailed?: boolean;
  steerLabel?: string;
  stopLabel?: string;
  stopBlocked?: boolean;
  stopHint?: string;
  lastInvocation?: {
    model: string | null;
    observedAt?: string | null;
    inputTokens?: number | null;
    cacheReadTokens?: number | null;
    outputTokens?: number | null;
  };
  asyncQuestions?: MobileQuestionGroup[];
  contextUsage?: import('../../../gateway/src/shared/context-usage').ContextWindowUsage & { estimated?: boolean };
  thread: ThreadSummaryModel;
  messages: ChatMessageModel[];
  running: boolean;
  backgroundRunning?: boolean;
  /** Milliseconds since epoch when the current run started. */
  runningSince?: number;
  runningStep?: { label: string; detail?: string };
  pendingQueue?: QueuedMessageModel;
  waitingDelivery?: QueuedMessageModel[];
  updatingQueue?: string;
  hasOlder: boolean;
  loadingOlder: boolean;
  loading: boolean;
  requests: PendingRequestModel[];
  modelSettings?: ReturnType<typeof useCodexModels>;
  nextModel?: { label: string; selected?: string; following?: boolean; desktopLabel?: string;
    desktopEffort?: ClaudeEffort; modelHint?: string; observedLabel?: string; options: Array<{ id: string; label: string }> };
  nativeRequests?: ServerRequest[];
  uncertain?: boolean;
  working?: boolean;
  ready?: boolean;
  model?: string;
  effort?: string;
  capabilities: ChatCapabilities;
  /** A problem the user must see (red). */
  error?: string;
  /** Neutral information, e.g. "结果未确认，草稿已保留". */
  notice?: string;
  /** Draft kept by the data layer (e.g. after an uncertain send). */
  draft?: string;
  /** Allows saving a draft when this conversation cannot currently send. */
  draftPlaceholder?: string;
  draftImages?: import('../codex-images').DraftImage[];
  imageOrigin?: string;
}

export interface ChatActions {
  chooseClaudeRoute?(route: 'desktop' | 'cli'): void;
  configureDesktop?(enabled: boolean): Promise<void>;
  cancelOutbox?(id: string): void;
  respondClaude?(id: string, allow: boolean, answers?: Record<string, string | string[]>): Promise<void>;
  selectClaudePermission?(mode: ClaudePermissionMode): void;
  selectClaudeEffort?(effort: ClaudeEffort): void;
  confirmClaudeHandoff?(snapshot: string): void;
  releaseClaude?(): Promise<void>;
  refresh?(): void;
  openInitialModel?(): void;
  selectNextModel?(id: string): void | Promise<void>;
  answerAsyncQuestion?(group: MobileQuestionGroup, text: string, onDispatched?: () => void): Promise<void | 'queued'>;
  loadOlder(): void;
  send(text: string, mode: SendMode, delivery?: DeliveryObserver): Promise<boolean> | boolean;
  stop(): void;
  answer(id: string | number, allow: boolean): void;
  draftChanged?(text: string): void;
  restoreClaudeDraft?(): void;
  addImages?(files: File[]): Promise<void>;
  removeImage?(id: string): void;
  acknowledgeDraft?(): void;
  updateQueue?(opId: string, action: 'cancel' | 'send_now'): Promise<void>;
  respond?(id: string | number, result: unknown): Promise<void>;
  reportError?(error: unknown): void;
  loadDetails?(key: string): Promise<void> | void;
}

export interface PairingActions {
  busy: boolean;
  message?: string;
  scan(): void;
  paste(text: string): void;
}

export interface SettingsActions {
  antigravityStatus?: string;
  connectionMessage?: string;
  claudeStatus?: string;
  busy: boolean;
  reconnect(): void;
  rePair?(): void;
  probeLanAddress?: (ip: string) => Promise<void>;
  setRouteMode?: (mode: PhoneRouteMode) => Promise<void>;
  pendingCount?: number;
  forget(): void;
  version?: string;
  background?: ReturnType<typeof useBackgroundNotifications>;
}
