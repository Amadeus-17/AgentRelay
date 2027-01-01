import type { AgentCommand } from '../../../gateway/src/shared/agent-command';
export type { AgentCommand } from '../../../gateway/src/shared/agent-command';
import type { CodexModels } from '../codex-models';
import type { useBackgroundNotifications } from '../background-notifications';
import type { ServerRequest } from '../../../gateway/src/client/types';
import type { MobileQuestionGroup } from '../codex-async-questions';
import type { ConversationRef, ProviderId } from '../conversation-ref';
import type { GatewayRestartPhase } from '../gateway-restart';
import type { AntigravityAccountQuota } from '../gateway';
import type { HistoryImageSource } from '../history-media';

// View models for the DeskDuo UI. The UI only depends on these shapes;
// adapters (see ./adapters.ts) translate the data hooks into them.

export type AgentId = ProviderId;
export type AgentCreationActions = Record<AgentId, (() => void) | undefined>;
export type ModelSettingsModel = CodexModels;

export type LinkPhase = 'restoring' | 'unpaired' | 'connecting' | 'connected' | 'offline';
/** What the status pills show: drops are held back briefly so short reconnects never flash "已断开". */
export type LinkDisplay = LinkPhase | 'reconnecting';

export interface LinkInfo {
  /** Real connection state. Gate actions on this, never on `display`. */
  phase: LinkPhase;
  /** Smoothed state for labels and status dots; falls back to `phase`. */
  display?: LinkDisplay;
  restarting?: GatewayRestartPhase;
  computer?: string;
  /** Short description of the route, e.g. "Tailscale". */
  via?: string;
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
  statusLabel?: string;
  id: AgentId;
  name: string;
  available: boolean;
  running: number;
  quota?: QuotaBar[];
  note?: string;
}

export type ThreadState = 'running' | 'idle' | 'waiting' | 'error' | 'unknown';

export interface ThreadSummaryModel {
  sideCount?: number;
  sideParent?: { id: string; title: string };
  sideConversations?: import('../gateway').AntigravitySideConversation[];
  cwd?: string;
  ref: ConversationRef;
  id: string;
  agent: AgentId;
  title: string;
  project?: string;
  /** Milliseconds since epoch; 0 when unknown. */
  updatedAt: number;
  state: ThreadState;
}

export interface ChatMessageModel {
  images?: HistoryImageSource[];
  questionHistory?: { groupId: string; questions: Array<{ title: string; options: string[] | null; answer?: string; open: boolean }> };
  delivery?: 'sending' | 'accepted' | 'queued' | 'failed' | 'uncertain';
  progressOnly?: boolean;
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

export interface ChatCapabilities {
  send: boolean;
  queue: boolean;
  steer: boolean;
  stop: boolean;
  approve: boolean;
}

export interface QueuedMessageModel {
  id: string;
  status: 'submitting' | 'queued' | 'dispatching' | 'accepted' | 'failed' | 'unknown';
  error?: string;
  text?: string;
}

export type PermissionControl = {
  label: string; value: string; note: string; disabled?: boolean;
  options: Array<{ value: string; label: string; description?: string }>;
  select(value: string): void | Promise<void>;
};

export interface ChatModel {
  permissionSettings?: PermissionControl;
  commands?: AgentCommand[];
  sidePane?: {
    isSide: boolean;
    parentId?: string;
    parentTitle?: string;
    items: import('../gateway').AntigravitySideConversation[];
  };
  showUsage?: boolean;
  accountQuota?: AntigravityAccountQuota;
  steerLabel?: string;
  stopLabel?: string;
  stopBlocked?: boolean;
  stopHint?: string;
  waitingDetail?: string;
  lastInvocation?: {
    model: string | null;
    observedAt?: string | null;
    inputTokens?: number | null;
    cacheReadTokens?: number | null;
    outputTokens?: number | null;
  };
  asyncQuestions?: MobileQuestionGroup[];
  tokensPerSecond?: number;
  usageModel?: string;
  contextUsage?: import('../../../gateway/src/shared/context-usage').ContextWindowUsage;
  thread: ThreadSummaryModel;
  messages: ChatMessageModel[];
  running: boolean;
  /** Milliseconds since epoch when the current run started. */
  runningSince?: number;
  runningStep?: { label: string; detail?: string };
  queuedMessages?: QueuedMessageModel[];
  pendingQueue?: QueuedMessageModel;
  hasOlder: boolean;
  loadingOlder: boolean;
  loading: boolean;
  requests: PendingRequestModel[];
  modelSettings?: ModelSettingsModel;
  nativeRequests?: ServerRequest[];
  uncertain?: boolean;
  working?: boolean;
  sendFailed?: boolean;
  externalEcho?: boolean;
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
  draftImages?: import('../codex-images').DraftImage[];
  imageOrigin?: string;
}

export interface ChatActions {
  firstSendFeedback?(confirm?: () => void): void;
  editQueuedMessage?(id: string, text: string): Promise<void>;
  deleteQueuedMessage?(id: string): Promise<void>;
  reorderQueuedMessages?(ids: string[]): Promise<void>;
  refresh?(): void;
  answerAsyncQuestion?(group: MobileQuestionGroup, text: string): Promise<void>;
  skipAsyncQuestion?(group: MobileQuestionGroup): Promise<void> | void;
  loadOlder(): void;
  send(text: string, mode: SendMode, queueImageIds?: string[]): Promise<boolean> | boolean;
  interruptAndSend?: (text: string) => Promise<void>;
  stop(): void;
  answer(id: string | number, allow: boolean): void;
  draftChanged?(text: string): void;
  addImages?(files: File[]): Promise<void>;
  removeImage?(id: string): void;
  acknowledgeDraft?(clearDraft?: boolean): void;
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
  computers?: ReturnType<typeof import('../gateway').useGateway>;
  antigravityStatus?: string;
  gatewayOrigin?: string;
  busy: boolean;
  reconnect(): void;
  forget(): void;
  version?: string;
  background?: ReturnType<typeof useBackgroundNotifications>;
}
