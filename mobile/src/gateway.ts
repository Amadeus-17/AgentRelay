import { App } from '@capacitor/app';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { BarcodeFormat, BarcodeScanner } from '@capacitor-mlkit/barcode-scanning';
import { useEffect, useRef, useState } from 'react';
import { forgetPairing } from './pairing-reset';
import type { AccessNotice, ComputerRoutePolicy, PhoneRouteMode } from './phone-route-settings';
import { createGatewaySession, type GatewaySessionDeps, type RouteChangedEvent } from './gateway-session';
import type { AntigravityImageAttachment } from './codex-images';
import type { ConversationRef } from './conversation-ref';
import type { ClaudeStatus, ClaudeModels, ClaudeProject, ClaudeConversationPage, ClaudeHistory, ClaudeOperation,
  ClaudeCreateInput, ClaudeSendInput, ClaudeRespondInput, ClaudeFile } from '../../gateway/src/shared/claude';
import type { PreviewSanitizedNulls } from '../../gateway/src/shared/file-preview';
import type { UsageDetail, UsageSummary } from '../../gateway/src/shared/local-usage';
import type {
  ButlerAmbiguousCandidate,
  ButlerAmbiguousCandidateStatus,
  ButlerAskPayload,
  ButlerBindingSuggestion,
  ButlerCapabilities,
  ButlerIndexStats,
  ButlerLifecycleState,
  ButlerMemoryAliasAction,
  ButlerMemoryAliasPayload,
  ButlerMemoryBinding,
  ButlerMemoryClearScope,
  ButlerMemoryConfirm,
  ButlerMemoryFact,
  ButlerMemoryFactAction,
  ButlerMemoryFactCategory,
  ButlerMemoryFactPayload,
  ButlerMemoryMutationResponse,
  ButlerMemorySnapshot,
  ButlerNeedsMeCategory,
  ButlerProgressFrame,
  ButlerRadarDigest,
  ButlerRadarItem,
  ButlerRadarSnapshot,
  ButlerStatusResponse,
  ButlerTaskCancelPayload,
  ButlerTaskSummary,
  ButlerVerifyResponse,
  ButlerVerifyTarget,
  ButlerWatchAckPayload,
  ButlerWatchFrame,
  ButlerWatchMutePayload,
  ButlerWatchMutationResponse,
  ButlerWatchPayload,
  ButlerWatchRemovePayload,
  ButlerWatchSuggestion,
  ButlerWatchTrigger,
} from './ui/butler/protocol';
import {
  buildButlerMemoryAliasPayload,
  buildButlerMemoryClearPayload,
  buildButlerMemoryFactPayload,
  buildButlerTaskCancelPayload,
  buildButlerWatchAckPayload,
  buildButlerWatchMutePayload,
  buildButlerWatchPayload,
  buildButlerWatchRemovePayload,
  isValidButlerRequestId,
  normalizeButlerMemoryResponse,
  normalizeButlerRadarResponse,
  normalizeButlerTasksResponse,
  parseButlerProgressFrame,
  parseButlerWatchFrame,
} from './ui/butler/protocol';

export type {
  ButlerAmbiguousCandidate,
  ButlerAmbiguousCandidateStatus,
  ButlerAskPayload,
  ButlerBindingSuggestion,
  ButlerCapabilities,
  ButlerIndexStats,
  ButlerLifecycleState,
  ButlerMemoryAliasAction,
  ButlerMemoryAliasPayload,
  ButlerMemoryBinding,
  ButlerMemoryClearScope,
  ButlerMemoryConfirm,
  ButlerMemoryFact,
  ButlerMemoryFactAction,
  ButlerMemoryFactCategory,
  ButlerMemoryFactPayload,
  ButlerMemoryMutationResponse,
  ButlerMemorySnapshot,
  ButlerNeedsMeCategory,
  ButlerProgressFrame,
  ButlerRadarDigest,
  ButlerRadarItem,
  ButlerRadarSnapshot,
  ButlerStatusResponse,
  ButlerTaskCancelPayload,
  ButlerTaskSummary,
  ButlerVerifyResponse,
  ButlerVerifyTarget,
  ButlerWatchAckPayload,
  ButlerWatchFrame,
  ButlerWatchMutePayload,
  ButlerWatchMutationResponse,
  ButlerWatchPayload,
  ButlerWatchRemovePayload,
  ButlerWatchSuggestion,
  ButlerWatchTrigger,
};

export interface AntigravityCapabilities {
  list: boolean;
  history: boolean;
  send: boolean;
  steer: boolean;
  stop: boolean;
  nativeSend?: boolean;
  queue?: boolean;
  queueActions?: boolean;
  stopNext?: boolean;
  createConversation?: boolean;
  setModel?: boolean;
  approve?: boolean;
  conversationControl?: boolean;
  images?: boolean;
}

export interface AntigravityStatus {
  provider: 'antigravity';
  status: 'ready' | 'offline' | 'unconfigured';
  capabilities: AntigravityCapabilities;
  scope?: 'global';
  indexing?: boolean;
}

export interface AntigravityConversationState {
  backgroundRunning?: boolean;
  status: 'idle' | 'running' | 'waiting' | 'unknown';
  revision: string | null;
  canSteer: boolean;
  canQueue?: boolean;
  canStopNext?: boolean;
  nativeRevision?: string | null;
  hasHistory?: boolean;
  runtime?: {
    startedAt: string | null;
    lastEvent: { kind: 'started' | 'step' | 'tool' | 'stopped'; at: string; stepIndex?: number };
  } | null;
  queuedOperation?: { opId: string; revision: string; createdAt: string; expiresAt: string; status: 'pending' } | null;
}

export interface AntigravityConversation extends AntigravityConversationState {
  id: string;
  title: string;
  project: { id: string; name: string; workspace?: string; workspaces?: string[] };
  updatedAt: string;
}

export interface AntigravityPage {
  provider: 'antigravity';
  data: AntigravityConversation[];
  nextCursor: string | null;
  indexing?: boolean;
}

export interface AntigravityHistory extends AntigravityConversationState {
  provider: 'antigravity';
  conversationId: string;
  items: Array<{ id: string; kind: 'user' | 'assistant' | 'systemNote'; text: string; createdAt: string | null; images?: string[] }>;
  nextCursor: string | null;
}

export type AntigravitySendMode = 'idle' | 'steer' | 'native' | 'queue';

export interface AntigravityOperation {
  code?: string;
  provider: 'antigravity';
  opId: string;
  conversationId: string;
  mode: AntigravitySendMode | 'stop_next';
  status: 'pending' | 'accepted' | 'applied' | 'state_changed' | 'unknown' | 'failed';
  revision?: string;
  createdAt?: string;
  expiresAt?: string;
}

// The gateway keeps the Sidecar's state token and projects actionable requests.
export interface AntigravityControlSnapshot {
  provider: 'antigravity';
  conversationId: string;
  revision: string;
  models: Array<{ id: string; label: string }>;
  currentModel?: { id: string; label: string };
  requests: import('../../gateway/src/client/types').ServerRequest[];
  canStop: boolean;
  canSendModel?: boolean;
  waitingDelivery?: { opId: string; preview: string; hasImages: boolean }[];
  stopUnavailable?: 'native_turn_unconfirmed' | 'test_scope_only' | 'background_only' | 'cancelling';
  runState?: AntigravityConversationState['status'];
  stateVersion?: string;
}

export type AntigravityControlAction =
  | { action: 'send_model'; text: string; model: string; images?: AntigravityImageAttachment[] }
  | { action: 'respond'; requestId: string | number; result: unknown }
  | { action: 'stop' };

export interface AntigravityControlReceipt {
  provider: 'antigravity';
  conversationId: string;
  opId: string;
  action: AntigravityControlAction['action'];
  status: AntigravityOperation['status'];
}

export interface AntigravityProject {
  id: string;
  name: string;
}

export type AntigravityCreateOperation = {
  provider: 'antigravity';
  mode: 'create';
  opId: string;
  projectId: string;
  code?: string;
} & ({ status: 'applied'; conversationId: string } |
  { status: Exclude<AntigravityOperation['status'], 'applied'>; conversationId: null });

export interface AntigravityUsage {
  provider: 'antigravity';
  conversationId: string;
  model: string | null;
  observedAt: string | null;
  lastInvocation: {
    inputTokens: number | null;
    cacheReadTokens: number | null;
    outputTokens: number | null;
  } | null;
  quota?: AntigravityAccountQuota | null;
  contextUsage?: { used: number; max: number; percent: number; estimated: true };
}

export interface AntigravityAccountQuota {
  observedAt: string;
  bars: Array<{ label: string; minutes: 300 | 10080; usedPercent: number; resetsAt?: number }>;
}

export interface AntigravityGatewayError extends Error {
  code: string;
  data: { definite: boolean; httpStatus?: number };
}

export interface GatewayState {
  phase: 'restoring' | 'unpaired' | 'offline' | 'connecting' | 'connected';
  connectionVersion?: number;
  resumeSyncNeeded?: boolean;
  name?: string;
  origin?: string;
  linkOrigins?: string[];
  route?: 'lan' | 'tailscale' | 'relay' | '自建中继';
  routeKind?: 'lan' | 'tailscale' | 'relay';
  hasRelays?: boolean;
  quarantinedRelayCount?: number;
  noAvailableRoutes?: boolean;
  routeMode?: PhoneRouteMode;
  accessNotice?: AccessNotice;
  routePolicy?: ComputerRoutePolicy;
  cellularStatus?: 'vpn' | 'no-vpn' | 'no-route';
  needsLanPairing?: boolean;
  lanMismatch?: boolean;
  phoneIp?: string;
  savedLanHosts?: string[];
  recoveryReason?: 'PAIRING_UNREADABLE' | 'PAIRING_UPGRADE_REQUIRED';
}

export function isGatewayReadInterrupted(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'OFFLINE' || code === 'offline' || code === 'READ_FAILED' || code === 'history_unavailable' ||
    code === 'SESSION_CHANGED' || code === 'GATEWAY_CHANGED' || code === 'NOT_SENT';
}

const READ_RETRY_DELAYS_MS = [400, 800, 1600, 3000] as const;

export function nextInterruptedReadDelay(attempt: number): number {
  const index = Math.max(0, Math.min(Math.floor(attempt), READ_RETRY_DELAYS_MS.length - 1));
  return READ_RETRY_DELAYS_MS[index];
}

export interface GatewayConnectionEvent {
  at: number;
  kind: 'up' | 'down';
  route: string;
  reason: string;
  durationMs?: number;
  background?: boolean;
  lastFrameAgeMs?: number;
  lastPingAgeMs?: number;
  backgroundMs?: number;
  previousBackgroundMs?: number;
  probeLagMs?: number;
  networkBlocked?: boolean;
}

export interface GatewayHistoryTiming {
  provider: 'codex' | 'antigravity' | 'claude'; at: number; queueMs: number; readMs: number;
}
export interface GatewayReadFailure {
  at: number;
  route: string;
  reason: string;
  type: string;
  message: string;
  durationMs: number;
  phone: string;
  computer: string;
}

export type MediaTransferStage = 'request' | 'ttfb' | 'transfer' | 'decode';

export interface MediaTransferProgressEvent {
  transferId: string;
  stage: MediaTransferStage;
  bytesRead: number;
  totalBytes?: number;
  attempt?: number;
  resumedBytes?: number;
  retrying?: boolean;
  statusText?: string;
}

export interface GatewayMediaTransferRecord {
  at: number;
  media: 'pdf' | 'image' | 'document';
  stage: MediaTransferStage;
  outcome: 'ok' | 'failed' | 'cancelled';
  httpStatus?: number;
  bytesRead: number;
  totalBytes?: number;
  resumedBytes: number;
  attempts: number;
  elapsedMs: number;
  ttfbMs?: number;
  errorClass?: string;
  reason?: string;
}

interface GatewayClientPlugin {
  networkDiagnostics(): Promise<{
    counts: Record<string, number>;
    events?: GatewayConnectionEvent[];
    readFailures?: GatewayReadFailure[];
    historyTimings?: GatewayHistoryTiming[];
    mediaTransfers?: GatewayMediaTransferRecord[];
  }>;
  getClaudeFile(input: { gateway: string; conversationId: string; path: string }): Promise<
    Omit<ClaudeFile, 'kind'> & { kind: 'text' | 'markdown' | 'html' | 'image' }
  >;
  getClaudeStatus(input: { gateway: string }): Promise<ClaudeStatus>;
  listClaudeModels(input: { gateway: string }): Promise<ClaudeModels>;
  listClaudeProjects(input: { gateway: string }): Promise<{ provider: 'claude'; data: ClaudeProject[] }>;
  listClaudeConversations(input: { gateway: string; cursor?: string; limit?: number }): Promise<ClaudeConversationPage>;
  readClaudeMessages(input: { gateway: string; conversationId: string; before?: string; limit?: number;
    toolView?: 'summary' | 'detail' }): Promise<ClaudeHistory>;
  createClaudeConversation(input: ClaudeCreateInput & { gateway: string }): Promise<ClaudeOperation>;
  sendClaudeMessage(input: ClaudeSendInput & { gateway: string; conversationId: string }): Promise<ClaudeOperation>;
  configureClaudeDesktop(input: import('../../gateway/src/shared/claude').ClaudeDesktopInput & { gateway: string; conversationId: string }): Promise<ClaudeOperation>;
  stopClaudeConversation(input: { gateway: string; conversationId: string; opId: string; runtimeKey?: string; desktopBinding?: string; desktopTurn?: string; cliTurn?: string }): Promise<ClaudeOperation>;
  releaseClaudeConversation(input: { gateway: string; conversationId: string; opId: string; runtimeKey?: string }): Promise<ClaudeOperation>;
  respondClaudeRequest(input: ClaudeRespondInput & { gateway: string; conversationId: string }): Promise<ClaudeOperation>;
  getClaudeOperation(input: { gateway: string; opId: string }): Promise<ClaudeOperation>;
  readLocalUsage(input: { gateway: string; refresh?: boolean }): Promise<UsageSummary>;
  readLocalUsage(input: { gateway: string; from: string; hours: number }): Promise<UsageDetail>;
  setVisibleThread(options: { threadId: string | null; provider?: ConversationRef['provider']; gateway?: string }): Promise<void>;
  getAntigravityStatus(input: { gateway: string }): Promise<AntigravityStatus>;
  listAntigravityProjects(input: { gateway: string }): Promise<{ provider: 'antigravity'; data: AntigravityProject[];
    modelMenu?: { models: { id: string; label: string }[]; desktopId?: string } }>;
  createAntigravityConversation(input: {
    gateway: string; projectId: string; opId: string; text: string; model?: string;
  }): Promise<AntigravityCreateOperation>;
  listAntigravityConversations(input: { gateway: string; cursor?: string; limit?: number }): Promise<AntigravityPage>;
  readAntigravityMessages(input: { gateway: string; conversationId: string; before?: string; limit?: number }): Promise<AntigravityHistory>;
  readAntigravityUsage(input: { gateway: string; conversationId: string; context?: boolean }): Promise<AntigravityUsage>;
  readAntigravityQuota(input: { gateway: string }): Promise<{ provider: 'antigravity'; quota: AntigravityAccountQuota | null }>;
  getAntigravityControl(input: { gateway: string; conversationId: string }): Promise<AntigravityControlSnapshot>;
  submitAntigravityControl(input: AntigravityControlAction & {
    gateway: string; conversationId: string; opId: string; revision: string; stateVersion?: string;
  }): Promise<AntigravityControlReceipt>;
  getAntigravityControlOperation(input: {
    gateway: string; conversationId: string; opId: string; action: AntigravityControlAction['action'];
  }): Promise<AntigravityControlReceipt>;
  sendAntigravityMessage(input: {
    gateway: string; conversationId: string; opId: string; mode: AntigravitySendMode; revision: string; text: string;
    images?: AntigravityImageAttachment[];
  }): Promise<AntigravityOperation>;
  uploadAntigravityImage(input: {
    gateway: string;
    imageId: string;
    mimeType: AntigravityImageAttachment['mimeType'];
    data: string;
    name?: string;
  }): Promise<{ provider: 'antigravity'; imageId: string; mimeType: string; bytes: number }>;
  stopAntigravityNext(input: { gateway: string; conversationId: string; opId: string; revision: string }): Promise<AntigravityOperation>;
  getAntigravityOperation(input: { gateway: string; opId: string; projectId: string }): Promise<AntigravityCreateOperation>;
  getAntigravityOperation(input: { gateway: string; opId: string }): Promise<AntigravityOperation>;
  connect(options?: { reselect?: boolean }): Promise<GatewayState>;
  resumeConnection(): Promise<GatewayState>;
  restorePairing(): Promise<GatewayState>;
  disconnect(options?: { backgroundOnly?: boolean }): Promise<GatewayState>;
  forget(): Promise<GatewayState>;
  pair(input: { qr: string }): Promise<GatewayState>;
  scanPairingQr?(): Promise<{ qr?: string }>;
  probeLanAddress(input: { ip: string; port?: number }): Promise<GatewayState>;
  setRouteMode(input: { mode: PhoneRouteMode; origin: string }): Promise<GatewayState>;
  listThreads(options?: { cursor?: string; fresh?: boolean }): Promise<{ data: unknown[]; nextCursor: string | null }>;
  readHistory(input: { threadId: string; before?: string; limit?: number }): Promise<{
    items: unknown[]; nextCursor: string | null; activeTurnId: string | null; turns?: unknown[]; continuationError?: string;
    contextUsage?: import('../../gateway/src/shared/context-usage').ContextWindowUsage;
  }>;
  readHistoryItem(input: { threadId: string; turnId: string; itemId: string }): Promise<{ data: unknown[] }>;
  readHistoryImage(input: { gateway: string; path: string; transferId?: string }): Promise<{ url: string }>;
  openComputerPage(input: { gateway: string; url: string }): Promise<void>;
  openHtmlPreview(options: { title: string; html: string; truncated?: boolean }): Promise<void>;
  openHistoryPdf(input: { gateway: string; path: string; page: number }): Promise<void>;
  readHistoryDocument(input: { gateway: string; path: string }): Promise<{
    name: string; text: string; truncated: boolean; kind?: 'text' | 'markdown' | 'html'; sanitizedNulls?: PreviewSanitizedNulls;
  }>;
  listCodexModels(input: { fresh?: boolean }): Promise<unknown>;
  readCodexModelDefaults(input: { cwd?: string }): Promise<unknown>;
  sendChatFrame(input: { frame: string }): Promise<void>;
  addListener(event: 'connection', handler: (state: GatewayState) => void): Promise<PluginListenerHandle>;
  addListener(event: 'routeChanged', handler: (event: RouteChangedEvent) => void): Promise<PluginListenerHandle>;
  addListener(event: 'chatFrame', handler: (event: { frame: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'mediaProgress', handler: (event: MediaTransferProgressEvent) => void): Promise<PluginListenerHandle>;
}

export const gateway = registerPlugin<GatewayClientPlugin>('GatewayClient');

export interface ButlerBridgeSource {
  agent: 'codex' | 'claude' | 'antigravity';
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

export type ButlerBridgeAskResponse =
  | {
      kind: 'draft';
      index: number;
      text: string;
      options: ButlerBridgeSource[];
      attach?: number[];
      why?: string;
      conflict?: string;
      taskId?: string;
      resolvedVia?: string;
      bindingReason?: string;
    }
  | {
      kind: 'reply';
      reply: string;
      code?: string;
      sources?: ButlerBridgeSource[];
      secondarySources?: ButlerBridgeSource[];
      ambiguousCandidates?: ButlerAmbiguousCandidate[];
      unsyncedScope?: unknown;
      unverifiedPrimaryNotice?: unknown;
      bindingSuggestion?: ButlerBindingSuggestion;
      memoryConfirm?: ButlerMemoryConfirm;
      watchSuggestion?: ButlerWatchSuggestion;
      taskId?: string;
      viewId?: string;
    }
  | { kind: 'sync'; count: number; missing?: string[] };

export interface RelayButlerPlugin {
  ask(v: { mode: 'status'; gateway: string }): Promise<ButlerStatusResponse>;
  ask(v: { mode: 'clear'; gateway: string }): Promise<{ ok: boolean }>;
  ask(v: { mode: 'sync'; gateway: string; requestId?: string }): Promise<{ kind: 'sync'; count: number; missing?: string[] }>;
  ask(v: { mode: 'verify'; gateway: string; target: ButlerVerifyTarget }): Promise<ButlerVerifyResponse>;
  ask(v: { mode: 'memory'; gateway: string }): Promise<unknown>;
  ask(v: { mode: 'memory_alias'; gateway: string } & ButlerMemoryAliasPayload): Promise<ButlerMemoryMutationResponse>;
  ask(v: { mode: 'memory_fact'; gateway: string } & ButlerMemoryFactPayload): Promise<ButlerMemoryMutationResponse>;
  ask(v: { mode: 'memory_clear'; gateway: string; scope: ButlerMemoryClearScope }): Promise<{ ok: boolean; scope?: ButlerMemoryClearScope }>;
  ask(v: { mode: 'radar'; gateway: string }): Promise<unknown>;
  ask(v: { mode: 'watch'; gateway: string } & ButlerWatchPayload): Promise<ButlerWatchMutationResponse>;
  ask(v: { mode: 'watch_remove'; gateway: string } & ButlerWatchRemovePayload): Promise<ButlerWatchMutationResponse>;
  ask(v: { mode: 'watch_ack'; gateway: string } & ButlerWatchAckPayload): Promise<ButlerWatchMutationResponse>;
  ask(v: { mode: 'watch_mute'; gateway: string } & ButlerWatchMutePayload): Promise<ButlerWatchMutationResponse>;
  ask(v: { mode: 'tasks'; gateway: string }): Promise<unknown>;
  ask(v: { mode: 'task_cancel'; gateway: string } & ButlerTaskCancelPayload): Promise<{ ok: boolean; taskId?: string }>;
  ask(v: ButlerAskPayload): Promise<ButlerBridgeAskResponse>;
  prepare(): Promise<void>;
  release(): Promise<void>;
  listen(arg: { id: string }): Promise<{ text: string }>;
  finish(arg: { id: string; cancel: boolean }): Promise<void>;
}

export const relayButler = registerPlugin<RelayButlerPlugin>('RelayButler');

export function butlerStatus(origin: string): Promise<ButlerStatusResponse> {
  return relayButler.ask({ mode: 'status', gateway: origin });
}

export function verifyButlerTarget(origin: string, target: ButlerVerifyTarget): Promise<ButlerVerifyResponse> {
  return relayButler.ask({ mode: 'verify', gateway: origin, target });
}

export function butlerAsk(payload: ButlerAskPayload): Promise<ButlerBridgeAskResponse> {
  return relayButler.ask(payload);
}

export function butlerSync(origin: string, requestId?: string): Promise<{ kind: 'sync'; count: number; missing?: string[] }> {
  return relayButler.ask({
    mode: 'sync',
    gateway: origin,
    ...(isValidButlerRequestId(requestId) ? { requestId } : {}),
  });
}

export function butlerClear(origin: string): Promise<{ ok: boolean }> {
  return relayButler.ask({ mode: 'clear', gateway: origin });
}

export async function butlerMemory(origin: string): Promise<ButlerMemorySnapshot> {
  const raw = await relayButler.ask({ mode: 'memory', gateway: origin });
  return normalizeButlerMemoryResponse(raw);
}

export function butlerMemoryAlias(
  origin: string,
  payload: ButlerMemoryAliasPayload,
): Promise<ButlerMemoryMutationResponse> {
  const clean = buildButlerMemoryAliasPayload(payload);
  return relayButler.ask({ mode: 'memory_alias', gateway: origin, ...clean });
}

export function butlerMemoryFact(
  origin: string,
  payload: ButlerMemoryFactPayload,
): Promise<ButlerMemoryMutationResponse> {
  const clean = buildButlerMemoryFactPayload(payload);
  return relayButler.ask({ mode: 'memory_fact', gateway: origin, ...clean });
}

export function butlerMemoryClear(
  origin: string,
  scope: ButlerMemoryClearScope,
): Promise<{ ok: boolean; scope?: ButlerMemoryClearScope }> {
  const clean = buildButlerMemoryClearPayload(scope);
  return relayButler.ask({ mode: 'memory_clear', gateway: origin, scope: clean.scope });
}

export async function butlerRadar(origin: string): Promise<ButlerRadarSnapshot> {
  const raw = await relayButler.ask({ mode: 'radar', gateway: origin });
  return normalizeButlerRadarResponse(raw);
}

export function butlerWatch(
  origin: string,
  payload: ButlerWatchPayload,
): Promise<ButlerWatchMutationResponse> {
  const clean = buildButlerWatchPayload(payload);
  return relayButler.ask({ mode: 'watch', gateway: origin, ...clean });
}

export function butlerWatchRemove(
  origin: string,
  payload: ButlerWatchRemovePayload,
): Promise<ButlerWatchMutationResponse> {
  const clean = buildButlerWatchRemovePayload(payload);
  return relayButler.ask({ mode: 'watch_remove', gateway: origin, ...clean });
}

export function butlerWatchAck(
  origin: string,
  payload: ButlerWatchAckPayload,
): Promise<ButlerWatchMutationResponse> {
  const clean = buildButlerWatchAckPayload(payload);
  return relayButler.ask({ mode: 'watch_ack', gateway: origin, ...clean });
}

export function butlerWatchMute(
  origin: string,
  payload: ButlerWatchMutePayload,
): Promise<ButlerWatchMutationResponse> {
  const clean = buildButlerWatchMutePayload(payload);
  return relayButler.ask({ mode: 'watch_mute', gateway: origin, ...clean });
}

export async function butlerTasks(origin: string): Promise<ButlerTaskSummary[]> {
  const raw = await relayButler.ask({ mode: 'tasks', gateway: origin });
  return normalizeButlerTasksResponse(raw);
}

export function butlerTaskCancel(
  origin: string,
  payload: ButlerTaskCancelPayload,
): Promise<{ ok: boolean; taskId?: string }> {
  const clean = buildButlerTaskCancelPayload(payload);
  return relayButler.ask({ mode: 'task_cancel', gateway: origin, ...clean });
}

export function subscribeButlerProgress(
  onProgress: (frame: ButlerProgressFrame) => void,
): () => void {
  let active = true;
  let handle: PluginListenerHandle | undefined;
  void Promise.resolve(
    gateway.addListener('chatFrame', ({ frame }) => {
      if (!active || typeof frame !== 'string') return;
      const parsed = parseButlerProgressFrame(frame);
      if (parsed) onProgress(parsed);
    }),
  ).then(listener => {
    if (!active) {
      void listener.remove().catch(() => {});
    } else {
      handle = listener;
    }
  }).catch(() => {});
  return () => {
    active = false;
    if (handle) void handle.remove().catch(() => {});
  };
}

export function subscribeButlerWatch(
  onWatch: (frame: ButlerWatchFrame) => void,
): () => void {
  let active = true;
  let handle: PluginListenerHandle | undefined;
  void Promise.resolve(
    gateway.addListener('chatFrame', ({ frame }) => {
      if (!active || typeof frame !== 'string') return;
      const parsed = parseButlerWatchFrame(frame);
      if (parsed) onWatch(parsed);
    }),
  ).then(listener => {
    if (!active) {
      void listener.remove().catch(() => {});
    } else {
      handle = listener;
    }
  }).catch(() => {});
  return () => {
    active = false;
    if (handle) void handle.remove().catch(() => {});
  };
}
export function isNativeMobilePlatform(platform = Capacitor.getPlatform()): boolean {
  return platform === 'android' || platform === 'ios';
}
const native = isNativeMobilePlatform();
export const antigravityNewChatKey = (origin: string) => 'deskduo:antigravity-new-chat:' + origin;

/** A selected thread behind the drawer or a backgrounded WebView is not being read. */
function useVisibleNotificationTarget(target: { threadId: string | null; provider?: ConversationRef['provider']; gateway?: string }) {
  const { threadId, provider, gateway: origin } = target;
  useEffect(() => {
    if (!native) return;
    const report = () => {
      void gateway.setVisibleThread({ threadId: document.hidden ? null : threadId, provider, gateway: origin }).catch(() => {});
    };
    report();
    document.addEventListener('visibilitychange', report);
    return () => document.removeEventListener('visibilitychange', report);
  }, [threadId, provider, origin]);
  useEffect(() => () => {
    if (native) void gateway.setVisibleThread({ threadId: null }).catch(() => {});
  }, []);
}

export function useVisibleNotificationThread(threadId: string | null) {
  useVisibleNotificationTarget({ threadId });
}

export function useVisibleNotificationConversation(ref: ConversationRef | null) {
  useVisibleNotificationTarget({ threadId: ref?.conversationId ?? null, provider: ref?.provider, gateway: ref?.gateway });
}

export { createGatewaySession, type GatewaySessionApp, type GatewaySessionDeps, type GatewaySessionPlugin } from './gateway-session';

export const RELAY_AUTH_RETRY_MESSAGE =
  '自建中继暂未授权此设备（可能已被电脑暂停或移除），恢复权限后将自动重连。';

export function handleGatewaySecurityError(
  error: unknown,
  securityBlocked: { current: boolean },
  setMessage: (value: string) => void,
): boolean {
  const code = (error as { code?: string })?.code;
  if (code === 'RELAY_AUTH_FAILED') {
    setMessage(RELAY_AUTH_RETRY_MESSAGE);
    return false;
  }
  if (code !== 'LAN_PIN_MISMATCH' && code !== 'PAIRING_UPGRADE_REQUIRED') return false;
  securityBlocked.current = true;
  setMessage(
    code === 'LAN_PIN_MISMATCH'
      ? '电脑证书与配对指纹不符，已停止自动连接。请在电脑核对后重新配对。'
      : '旧版配对缺少安全传输信息，请升级电脑端后重新扫码。',
  );
  return true;
}

export function useGateway(foregroundSync?: GatewaySessionDeps['foregroundSync']) {
  const [state, setState] = useState<GatewayState>({ phase: native ? 'restoring' : 'unpaired' });
  const [writesReady, setWritesReady] = useState(false);
  const [awaitingForegroundSync, setAwaitingForegroundSyncState] = useState(false);
  const awaitingForegroundSyncRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef(false);
  const actionVersion = useRef(0);
  const securityBlocked = useRef(false);
  const activity = useRef({ foreground: true, generation: 0 });
  const latest = useRef<GatewayState | undefined>(undefined);
  const resumeQueuedRefresh = useRef<(retry?: boolean) => void>(() => {});
  const requestResumeSync = useRef<(connected: GatewayState, generation: number) => void>(() => {});

  function setAwaitingForegroundSync(value: boolean) {
    if (awaitingForegroundSyncRef.current === value) return;
    awaitingForegroundSyncRef.current = value;
    setAwaitingForegroundSyncState(value);
  }

  function isStaleNative(next: GatewayState): boolean {
    const previous = latest.current;
    return next.connectionVersion !== undefined && previous?.connectionVersion !== undefined &&
      next.connectionVersion < previous.connectionVersion;
  }

  function applyNative(next: GatewayState): GatewayState['phase'] {
    if (isStaleNative(next)) return latest.current!.phase;
    latest.current = next;
    setState(next);
    return next.phase;
  }

  function report(error: unknown) {
    const code = (error as { code?: string })?.code;
    if (code === 'RELAY_AUTH_FAILED') {
      setMessage(RELAY_AUTH_RETRY_MESSAGE);
      return;
    }
    const detail = error instanceof Error ? error.message : (error as { message?: string })?.message;
    setMessage(detail || '无法完成连接，请重试。');
  }

  function blockSecurityError(error: unknown): boolean {
    return handleGatewaySecurityError(error, securityBlocked, setMessage);
  }

  useEffect(() => {
    if (!native) return;
    const session = createGatewaySession({
      plugin: gateway,
      app: App,
      foregroundSync,
      pending,
      actionVersion,
      securityBlocked,
      activity,
      latest,
      awaitingForegroundSync: awaitingForegroundSyncRef,
      setState,
      setWritesReady,
      setAwaitingForegroundSync,
      setMessage,
      blockSecurityError,
      onResyncRequired: () => window.dispatchEvent(new Event('agentrelay-resync-required')),
    });
    resumeQueuedRefresh.current = session.resumeQueuedRefresh;
    requestResumeSync.current = session.requestResumeSync;
    return () => {
      resumeQueuedRefresh.current = () => {};
      requestResumeSync.current = () => {};
      session.dispose();
    };
  }, []);

  async function perform(
    action: () => Promise<GatewayState | undefined>,
    retry = false,
    successMessage?: string | ((next: GatewayState) => string),
  ) {
    if (!native) { setMessage('请在 AgentRelay 手机应用里完成配对。'); return; }
    if (pending.current) return;
    pending.current = true;
    actionVersion.current++;
    const generation = activity.current.generation;
    setBusy(true);
    if (!securityBlocked.current) setMessage('');
    try {
      const next = await action();
      if (next) {
        securityBlocked.current = false;
        setMessage(typeof successMessage === 'function' ? successMessage(next) : (successMessage ?? ''));
        if (activity.current.foreground && generation === activity.current.generation) {
          if (next.phase === 'connected' && next.resumeSyncNeeded && !isStaleNative(next)) {
            setWritesReady(false);
            setAwaitingForegroundSync(true);
            applyNative(next);
            requestResumeSync.current(next, generation);
            retry = false;
          } else {
            const phase = applyNative(next);
            if (phase !== 'connected') setAwaitingForegroundSync(false);
            setWritesReady(phase === 'connected' && !awaitingForegroundSyncRef.current);
            if (phase === 'connected' || phase === 'unpaired') retry = false;
          }
        }
      }
      return next;
    } catch (error) {
      if (blockSecurityError(error)) {
        setWritesReady(false);
        setAwaitingForegroundSync(false);
        setState(previous => previous.origin ? { ...previous, phase: 'offline' } : previous);
      }
      else if (!securityBlocked.current) report(error);
    } finally { pending.current = false; setBusy(false); resumeQueuedRefresh.current(retry); }
  }

  return {
    state, busy, message, writesReady, awaitingForegroundSync,
    connect: () => perform(() => gateway.connect({ reselect: true }), true),
    forget: () => perform(() => forgetPairing(() => gateway.forget())),
    pair: (qr: string) => perform(() => gateway.pair({ qr })),
    setRouteMode: async (mode: PhoneRouteMode) => {
      const origin = state.origin;
      if (!origin || pending.current || mode === state.routeMode) return;
      await perform(() => gateway.setRouteMode({ mode, origin }), true);
    },
    probeLanAddress: async (ip: string) => {
      const trimmed = ip.trim();
      if (!trimmed) { setMessage('请输入电脑局域网 IP。'); return; }
      await perform(
        () => gateway.probeLanAddress({ ip: trimmed }),
        false,
        next => next.phase === 'offline' || next.phase === 'unpaired'
          ? '未能通过该局域网地址连接，请核对电脑 IP。'
          : '已通过局域网连接',
      );
    },
    scan: () => perform(async () => {
      if (Capacitor.getPlatform() === 'ios') {
        const scanned = await gateway.scanPairingQr?.();
        const qr = scanned?.qr;
        return qr ? gateway.pair({ qr }) : undefined;
      }
      const available = await BarcodeScanner.isGoogleBarcodeScannerModuleAvailable();
      if (!available.available) {
        await BarcodeScanner.installGoogleBarcodeScannerModule();
        setMessage('扫码组件正在下载。稍后可重试，也可以粘贴配对信息。');
        return;
      }
      const result = await BarcodeScanner.scan({ formats: [BarcodeFormat.QrCode] });
      const qr = result.barcodes[0]?.rawValue;
      return qr ? gateway.pair({ qr }) : undefined;
    }),
  };
}
