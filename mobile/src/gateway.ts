import { belongsToComputer, sameConnection, type Binding, type Computer } from './computers';
import { clearChatHistoryCache } from './history-cache';
import { lockScreenPolicy } from './lock-screen';
import { backgroundNotifications } from './background-notifications';
import { App } from '@capacitor/app';
import { Network } from '@capacitor/network';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { useEffect, useRef, useState } from 'react';
import { clearCodexDrafts, migrateDraftOrigin } from './codex-drafts';
import type { ConversationRef } from './conversation-ref';
import type { AgentCommand } from '../../gateway/src/shared/agent-command';
import type { UsageDetail, UsageSummary } from '../../gateway/src/shared/local-usage';

export interface AntigravityCapabilities {
  list: boolean;
  history: boolean;
  send: boolean;
  steer: boolean;
  stop: boolean;
  nativeSend?: boolean;
  queue?: boolean;
  stopNext?: boolean;
  createConversation?: boolean;
  setModel?: boolean;
  approve?: boolean;
  conversationControl?: boolean;
}

export interface AntigravityQueuedItem {
  id: string;
  text: string;
  createdAt: string;
  status: 'queued' | 'dispatching' | 'failed';
  error?: string;
  opId?: string;
}
interface QueueResult { provider: 'antigravity'; conversationId: string; items: AntigravityQueuedItem[] }

export interface AntigravityStatus {
  commands?: AgentCommand[];
  runningCount?: number;
  models?: AgentModel[];
  provider: 'antigravity';
  status: 'ready' | 'offline' | 'unconfigured';
  capabilities: AntigravityCapabilities;
  scope?: 'global';
  indexing?: boolean;
}

export interface AntigravityConversationState {
  status: 'idle' | 'running' | 'waiting' | 'unknown';
  pendingApprovals?: Array<{ id: string; summary?: string }>;
  revision: string | null;
  canSteer: boolean;
  canQueue?: boolean;
  canStopNext?: boolean;
  nativeRevision?: string | null;
  hasHistory?: boolean;
  runtime?: {
    startedAt: string | null;
    waitingKind?: 'timer' | 'background';
    lastEvent: { kind: 'started' | 'step' | 'tool' | 'stopped'; at: string; stepIndex?: number };
  } | null;
  queuedMessages?: AntigravityQueuedItem[];
  queuedOperation?: { opId: string; revision: string; createdAt: string; expiresAt: string; status: 'pending' } | null;
}

export interface AntigravitySideConversation {
  id: string;
  title: string;
  updatedAt: string;
  status: 'idle' | 'running' | 'waiting';
  hasHistory: boolean;
}

export interface AntigravitySideContext {
  isSide: boolean;
  parentId?: string;
  parentTitle?: string;
  sideConversations: AntigravitySideConversation[];
}

export interface AntigravityConversation extends AntigravityConversationState {
  sideConversations?: AntigravitySideConversation[];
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
  sideContext?: AntigravitySideContext;
  provider: 'antigravity';
  conversationId: string;
  items: Array<{ id: string; kind: 'user' | 'assistant' | 'thinking' | 'activity' | 'systemNote'; text: string; createdAt: string | null; label?: string; detailText?: string }>;
  nextCursor: string | null;
}

export type AntigravitySendMode = 'idle' | 'steer' | 'native' | 'queue';

export interface AntigravityOperation {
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
  stopUnavailable?: 'native_turn_unconfirmed' | 'test_scope_only' | 'cancelling';
  runState?: AntigravityConversationState['status'];
  waitingSummary?: string;
  stateVersion?: string;
}

export type AntigravityControlAction =
  | { action: 'send_model'; text: string; model: string }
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

interface UsageMetrics {
  contextUsage?: { usedTokens: number; windowTokens: number } | null;
  tokensPerSecond?: number | null;
}
export interface AntigravityUsage extends UsageMetrics {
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
}

export interface AntigravityAccountQuota {
  observedAt: string;
  bars: Array<{ label: string; minutes: 300 | 10080; usedPercent: number; resetsAt?: number }>;
}

export interface AntigravityGatewayError extends Error {
  code: string;
  data: { definite: boolean; httpStatus?: number };
}

export interface GatewayState extends Binding {
  computers?: Computer[];
  legacyOrigin?: string;
  expired?: boolean;
  phase: 'restoring' | 'unpaired' | 'offline' | 'connecting' | 'connected';
  name?: string;
  origin?: string;
}

export interface ClaudeProject { id: string; name: string; path: string; wslPath: string }
export type AgentModel = { id: string; label: string };
export interface ChatGptStatus {
  commands?: AgentCommand[];
  provider: 'chatgpt'; status: 'ready' | 'unavailable'; currentModel: string | null; models: AgentModel[];
  capabilities: ClaudeStatus['capabilities'] & { createConversation: boolean; modelSwitch: boolean };
}
export interface ChatGptConversation extends ClaudeState {
  id: string; title: string; active: boolean; updatedAt: string;
}
export interface ChatGptHistory extends ClaudeState {
  provider: 'chatgpt'; conversationId: string; model: string; items: ClaudeHistory['items'];
}
type Target = { gateway: string; conversationId: string };
type Prompt = { text: string; model?: string };
export type ClaudePermission = 'default' | 'acceptEdits' | 'plan';
export interface ClaudeStatus {
  permissionModes?: ClaudePermission[];
  commands?: AgentCommand[];
  quota?: AntigravityAccountQuota | null;
  models: AgentModel[]; efforts: string[];
  provider: 'claude'; projects: ClaudeProject[];
  capabilities: { list: boolean; history: boolean; send: boolean; interrupt?: boolean; approve?: boolean };
}
export interface ClaudeState {
  permissionMode?: ClaudePermission;
  permissionLocked?: boolean;
  external?: boolean;
  runId?: string;
  status: 'running' | 'waiting' | 'idle';
  startedAt?: string;
  waitingDetail?: string;
  requests?: import('../../gateway/src/client/types').ServerRequest[];
  completion?: { revision: string; status: 'completed' | 'failed' | 'stopped'; completedAt: string; deniedTools?: string[] };
}
export interface ClaudeConversation extends ClaudeState {
  id: string; project: ClaudeProject; title: string; updatedAt: string;
}
export interface ClaudePage {
  provider: 'claude'; data: ClaudeConversation[]; nextCursor: string | null;
}
export interface ClaudeHistory extends Partial<ClaudeState>, UsageMetrics {
  provider: 'claude'; conversationId: string; nextCursor: string | null; model: string | null; usage: unknown;
  items: Array<{ id: string; kind: 'user' | 'assistant' | 'activity' | 'thinking' | 'systemNote';
    text: string; createdAt: string | null; label?: string; detailText?: string }>;
}
export type AppVersion = { versionCode: number; versionName: string };
export type UpdateInfo = { available: false } | (AppVersion & {
  available: true; sha256: string; size: number; notes: string; publishedAt: string; downloadPath: string;
});
export type UploadedFile = { id: string; name: string; path: string; wslPath: string; size: number };
export type DownloadedFile = { name: string; size: number; location: string };

type ChatGptPrompt = Prompt & { imagePaths?: string[] };
interface GatewayClientPlugin {
  voiceRequest(options: { gateway: string; action: 'status' | 'transcribe' | 'feedback'; requestId?: string; body?: object }): Promise<unknown>;
  cancelVoiceRequest(options: { requestId: string }): Promise<void>;
  addListener(event: 'voiceAsr', handler: (event: import('./voice').AsrStage & { requestId: string }) => void): Promise<PluginListenerHandle>;
  uploadAttachmentImage(input: { gateway: string; mime: string; data: string }): Promise<{ path: string; wslPath: string }>;
  getAppVersion(): Promise<AppVersion>;
  checkAppUpdate(): Promise<UpdateInfo & { currentVersionCode: number; currentVersionName: string }>;
  installAppUpdate(options: { sha256: string; versionCode: number }): Promise<
    { status: 'installing' } | { status: 'permission_required'; message: string }>;
  addListener(event: 'appUpdateProgress', handler: (event: {
    received: number; total: number; percent: number;
  }) => void): Promise<PluginListenerHandle>;
  getChatGptStatus(input: { gateway: string }): Promise<ChatGptStatus>;
  listChatGptConversations(input: { gateway: string }): Promise<{ provider: 'chatgpt'; data: ChatGptConversation[] }>;
  readChatGptMessages(input: Target & { passive?: boolean }): Promise<ChatGptHistory>;
  sendChatGptMessage(input: Target & ChatGptPrompt): Promise<ClaudeState>;
  stopChatGpt(input: Target): Promise<void>;
  createChatGptConversation(input: { gateway: string } & ChatGptPrompt): Promise<ClaudeState & { conversationId: string }>;
  getClaudeStatus(input: { gateway: string }): Promise<ClaudeStatus>;
  listClaudeConversations(input: { gateway: string; cursor?: string; limit?: number }): Promise<ClaudePage>;
  readClaudeMessages(input: { gateway: string; conversationId: string; before?: string; limit?: number }): Promise<ClaudeHistory>;
  sendClaudeMessage(input: Target & Prompt & { permissionMode?: ClaudePermission; expectedRunId?: string; opId?: string; effort?: string }): Promise<ClaudeState>;
  stopClaude(input: { expectedRunId?: string; gateway: string; conversationId: string }): Promise<void>;
  respondClaude(input: Target & { requestId: string | number; result: unknown }): Promise<ClaudeState>;
  createClaudeConversation(input: { permissionMode?: ClaudePermission; gateway: string; requestId: string; projectId: string; wslPath: string; text: string; model?: string; effort?: string }):
    Promise<{ conversationId: string; result: string; is_error: boolean }>;
  readLocalUsage(input: { gateway: string; refresh?: boolean }): Promise<UsageSummary>;
  readLocalUsage(input: { gateway: string; from: string; hours: number }): Promise<UsageDetail>;
  setVisibleThread(options: { threadId: string | null; provider?: ConversationRef['provider']; gateway?: string }): Promise<void>;
  getAntigravityStatus(input: { gateway: string }): Promise<AntigravityStatus>;
  listAntigravityProjects(input: { gateway: string }): Promise<{ provider: 'antigravity'; data: AntigravityProject[] }>;
  createAntigravityConversation(input: {
    gateway: string; projectId: string; opId: string; text: string; model?: string;
  }): Promise<AntigravityCreateOperation>;
  listAntigravityConversations(input: { gateway: string; cursor?: string; limit?: number }): Promise<AntigravityPage>;
  readAntigravityMessages(input: { gateway: string; conversationId: string; before?: string; limit?: number }): Promise<AntigravityHistory>;
  readAntigravityUsage(input: { gateway: string; conversationId: string }): Promise<AntigravityUsage>;
  readAntigravityQuota(input: { gateway: string }): Promise<{ provider: 'antigravity'; quota: AntigravityAccountQuota | null }>;
  getAntigravityControl(input: { gateway: string; conversationId: string }): Promise<AntigravityControlSnapshot>;
  submitAntigravityControl(input: AntigravityControlAction & {
    gateway: string; conversationId: string; opId: string; revision: string; stateVersion?: string;
  }): Promise<AntigravityControlReceipt>;
  getAntigravityControlOperation(input: {
    gateway: string; conversationId: string; opId: string; action: AntigravityControlAction['action'];
  }): Promise<AntigravityControlReceipt>;
  enqueueAntigravityMessage(input: { gateway: string; conversationId: string; text: string; clientId?: string }): Promise<QueueResult & { item: AntigravityQueuedItem }>;
  updateAntigravityQueueItem(input: { gateway: string; conversationId: string; itemId: string; text: string }): Promise<QueueResult & { item: AntigravityQueuedItem }>;
  deleteAntigravityQueueItem(input: { gateway: string; conversationId: string; itemId: string }): Promise<QueueResult>;
  reorderAntigravityQueue(input: { gateway: string; conversationId: string; ids: string[] }): Promise<QueueResult>;
  sendAntigravityMessage(input: {
    gateway: string; conversationId: string; opId: string; mode: AntigravitySendMode; revision: string; text: string;
  }): Promise<AntigravityOperation>;
  stopAntigravityNext(input: { gateway: string; conversationId: string; opId: string; revision: string }): Promise<AntigravityOperation>;
  getAntigravityOperation(input: { gateway: string; opId: string; projectId: string }): Promise<AntigravityCreateOperation>;
  getAntigravityOperation(input: { gateway: string; opId: string }): Promise<AntigravityOperation>;
  connect(): Promise<GatewayState>;
  restorePairing(): Promise<GatewayState>;
  disconnect(): Promise<GatewayState>;
  listComputers(): Promise<GatewayState>;
  switchComputer(input: { targetId: string }): Promise<GatewayState>;
  forgetComputer(input: { targetId: string }): Promise<GatewayState>;
  renameComputer(input: { targetId: string; alias: string }): Promise<GatewayState>;
  scanQr(): Promise<{ rawValue?: string; cancelled?: boolean }>;
  pair(input: { qr: string }): Promise<GatewayState>;
  listThreads(input: { gateway?: string; cursor?: string }): Promise<{ data: unknown[]; nextCursor: string | null }>;
  readHistory(input: { gateway?: string; threadId: string; before?: string; limit?: number }): Promise<{
    items: unknown[]; nextCursor: string | null; activeTurnId: string | null; turns?: unknown[]; continuationError?: string;
    questionEntries?: Array<{ turnId: string; item: unknown }>;
    contextUsage?: import('../../gateway/src/shared/context-usage').ContextWindowUsage;
  }>;
  readHistoryItem(input: { gateway?: string; threadId: string; turnId: string; itemId: string }): Promise<{ data: unknown[] }>;
  readHistoryImage(input: { gateway: string; path: string }): Promise<{ url: string }>;
  readHistoryDocument(input: { gateway: string; path: string }): Promise<{ name: string; text: string; truncated: boolean }>;
  readHistoryDocumentPages(input: { gateway: string; path: string }): Promise<{ name: string; pageCount: number; revision: string }>;
  readHistoryDocumentPage(input: { gateway: string; path: string; page: number; width?: number; revision?: string }): Promise<{ url: string }>;
  openComputerPage(input: { gateway: string; url: string }): Promise<void>;
  downloadHistoryFile(input: { gateway: string; path: string }): Promise<DownloadedFile>;
  pickAndUploadFiles(input: { gateway: string }): Promise<{ cancelled?: boolean; files: UploadedFile[] }>;
  listCodexModels(input: { gateway?: string; fresh?: boolean }): Promise<unknown>;
  readCodexModelDefaults(input: { gateway?: string; cwd?: string }): Promise<unknown>;
  sendChatFrame(input: { frame: string; gateway?: string }): Promise<void>;
  addListener(event: 'connection', handler: (state: GatewayState) => void): Promise<PluginListenerHandle>;
  addListener(event: 'chatFrame', handler: (event: { frame: string }) => void): Promise<PluginListenerHandle>;
}

const nativeGateway = registerPlugin<GatewayClientPlugin>('GatewayClient');
async function webRequest<T>(origin: string, route: string, body?: object): Promise<T> {
  if (new URL(origin).origin !== location.origin) throw Error('请从配对网关打开页面。');
  const result = await fetch('/api/providers/' + route, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {});
  const data = await result.json();
  if (!result.ok) throw Error(data.error?.message || '请求失败');
  return data;
}
async function webPreview(origin: string, route: 'pages' | 'page', params: Record<string, string>) {
  if (new URL(origin).origin !== location.origin) throw Error('请从配对网关打开页面。');
  const response = await fetch(`/api/file-preview/${route}?${new URLSearchParams(params)}`, {
    cache: 'no-store', redirect: 'error',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw Error(typeof data?.error === 'string' ? data.error : '文档预览失败，请重试。');
  }
  return response;
}

const chatPath = (id: string) => 'chatgpt/conversations/' + encodeURIComponent(id);
const web: Pick<GatewayClientPlugin, 'uploadAttachmentImage' | 'getChatGptStatus' | 'listChatGptConversations' | 'readChatGptMessages' |
  'sendChatGptMessage' | 'stopChatGpt' | 'createChatGptConversation' | 'sendClaudeMessage' | 'createClaudeConversation' |
  'getClaudeStatus' | 'listClaudeConversations' | 'readClaudeMessages' | 'stopClaude' | 'respondClaude' |
  'readHistoryDocumentPages' | 'readHistoryDocumentPage' | 'downloadHistoryFile'> = {
  async uploadAttachmentImage({ gateway, mime, data }) {
    if (location.protocol !== 'https:' || new URL(gateway).origin !== location.origin) throw Error('请从配对的 HTTPS 网关上传。');
    const response = await fetch('/api/attachments/upload', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mime, data }),
      credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw Error('图片上传失败，请检查连接。');
    const { path, wslPath } = await response.json();
    if (typeof path !== 'string' || !path || typeof wslPath !== 'string' || !wslPath) throw Error('图片路径无效。');
    return { path, wslPath };
  },
  async readHistoryDocumentPages({ gateway, path }) {
    const { path: returned, name, pageCount, revision } = await (await webPreview(gateway, 'pages', { path })).json();
    if (typeof returned !== 'string' || returned.replace(/\\/g, '/').toLowerCase() !== path.toLowerCase() ||
        typeof name !== 'string' || name.toLowerCase() !== path.split('/').at(-1)?.toLowerCase() ||
        !Number.isInteger(pageCount) || pageCount < 1 || pageCount > 500 || typeof revision !== 'string' || !revision.trim()) {
      throw Error('电脑返回的文档预览信息无效。');
    }
    return { name, pageCount, revision };
  },
  async readHistoryDocumentPage({ gateway, path, page, width, revision }) {
    const response = await webPreview(gateway, 'page', { path, page: String(page),
      ...(width === undefined ? {} : { width: String(width) }), ...(revision ? { revision } : {}) });
    const image = await response.blob();
    if (!['image/webp', 'image/png'].includes(image.type) || image.size > 6 * 1024 * 1024) {
      throw Error('电脑返回的文档页面图像无效。');
    }
    return new Promise<{ url: string }>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ url: String(reader.result) });
      reader.onerror = () => reject(Error('文档页面读取失败。'));
      reader.readAsDataURL(image);
    });
  },
  async downloadHistoryFile({ gateway, path }) {
    if (new URL(gateway).origin !== location.origin) throw Error('请从配对网关下载文件。');
    const response = await fetch(`/api/file-preview/download?${new URLSearchParams({ path })}`, {
      credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw Error(typeof data?.error === 'string' ? data.error : '文件下载失败，请重试。');
    }
    const blob = await response.blob();
    const name = path.replace(/\\/g, '/').split('/').at(-1) || 'download';
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }
    return { name, size: blob.size, location: name };
  },
  getChatGptStatus: p => webRequest(p.gateway, 'chatgpt/status'),
  listChatGptConversations: p => webRequest(p.gateway, 'chatgpt/conversations'),
  readChatGptMessages: p => webRequest(p.gateway, chatPath(p.conversationId) + '/messages' + (p.passive ? '?passive=1' : '')),
  sendChatGptMessage: p => webRequest(p.gateway, chatPath(p.conversationId) + '/send', { text: p.text, model: p.model, imagePaths: p.imagePaths }),
  stopChatGpt: p => webRequest(p.gateway, chatPath(p.conversationId) + '/stop', {}),
  createChatGptConversation: ({ gateway, ...body }) => webRequest(gateway, 'chatgpt/conversations', body),
  getClaudeStatus: p => webRequest(p.gateway, 'claude/status'),
  listClaudeConversations: p => webRequest(p.gateway, 'claude/conversations' + (p.cursor ? '?cursor=' + encodeURIComponent(p.cursor) : '')),
  readClaudeMessages: p => webRequest(p.gateway, 'claude/conversations/' + encodeURIComponent(p.conversationId) + '/messages' +
    (p.before ? '?before=' + encodeURIComponent(p.before) : '')),
  stopClaude: p => webRequest(p.gateway, 'claude/conversations/' + encodeURIComponent(p.conversationId) + '/stop', { expectedRunId: p.expectedRunId }),
  respondClaude: ({ gateway, conversationId, requestId, result }) => webRequest(gateway, 'claude/conversations/' + encodeURIComponent(conversationId) + '/respond', { requestId, result }),
  sendClaudeMessage: ({ gateway, conversationId, ...body }) => webRequest(gateway, 'claude/conversations/' + encodeURIComponent(conversationId) + '/send', body),
  createClaudeConversation: ({ gateway, ...body }) => webRequest(gateway, 'claude/conversations', body),
};
// One binding for the Capacitor bridge. Never resolve a late result into a new workspace.
let activeBinding: GatewayState = { phase: 'restoring' };
const management = new Set(['pair', 'restorePairing', 'switchComputer', 'forgetComputer', 'renameComputer', 'listComputers', 'connect', 'disconnect']);
function adopt(state: GatewayState) {
  if ((state.connectionVersion ?? 0) < (activeBinding.connectionVersion ?? 0)) return false;
  activeBinding = state;
  return true;
}
const boundGateway = new Proxy(nativeGateway, {
  get(target, key) {
    const invoke = Reflect.get(target, key);
    if (key === 'addListener') return (name: string, callback: (value: GatewayState) => void) =>
      invoke(name, (event: GatewayState) => {
        if (name === 'connection' ? adopt(event) : sameConnection(activeBinding, event)) callback(event);
      });
    if (typeof key !== 'string' || typeof invoke !== 'function') return invoke;
    return async (input: { gateway?: string } = {}) => {
      const scope = activeBinding;
      if (input.gateway && input.gateway !== scope.origin) throw Error('连接已切换，请重新打开对话。');
      const result = await invoke({ ...input, computerId: scope.computerId, connectionVersion: scope.connectionVersion });
      if (management.has(key)) {
        if (!adopt(result)) return activeBinding;
      } else if (!sameConnection(scope, activeBinding)) throw Error('连接已切换，请在原电脑核对结果。');
      return result;
    };
  },
});
export const gateway = Capacitor.isNativePlatform() ? boundGateway : new Proxy(nativeGateway, {
  get: (target, key) => Reflect.get(Object.hasOwn(web, key) ? web : target, key),
});
export async function uploadBrowserAttachmentFile(origin: string, file: File): Promise<UploadedFile> {
  if (new URL(origin).origin !== location.origin) throw Error('请从配对网关上传文件。');
  if (file.size <= 0 || file.size > 20 * 1024 * 1024) throw Error('单个文件不能为空且不能超过 20 MB。');
  const id = crypto.randomUUID();
  const response = await fetch(`/api/attachments/${id}?retain=1`, {
    method: 'POST',
    headers: { 'X-Attachment-Name': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' },
    body: file,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Error(typeof data?.error === 'string' ? data.error : '文件上传失败，请重试。');
  if (typeof data?.path !== 'string' || !data.path) throw Error('电脑返回的文件路径无效。');
  return {
    id: String(data.id || id),
    name: String(data.name || file.name),
    path: data.path,
    wslPath: typeof data.wslPath === 'string' && data.wslPath ? data.wslPath : data.path,
    size: typeof data.size === 'number' ? data.size : file.size,
  };
}
const native = Capacitor.getPlatform() === 'android';
export const antigravityNewChatKey = (origin: string) => 'deskduo:antigravity-new-chat:' + origin;

let visibleTargetSeq = 0;

/** A selected thread behind the drawer or a backgrounded WebView is not being read. */
function useVisibleNotificationTarget(target: { threadId: string | null; provider?: ConversationRef['provider']; gateway?: string }) {
  const { threadId, provider, gateway: origin } = target;
  useEffect(() => {
    if (!native) return;
    const seq = ++visibleTargetSeq;
    let activeApp = !document.hidden;
    const report = (active = activeApp) => {
      activeApp = active;
      if (seq !== visibleTargetSeq) return;
      const visible = active && !document.hidden;
      void gateway.setVisibleThread({ threadId: visible ? threadId : null, provider, gateway: origin }).catch(() => {});
    };
    const onVisibility = () => report(!document.hidden);
    report(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    const appHandle = App.addListener('appStateChange', ({ isActive }) => report(isActive));
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      void appHandle.then(handle => handle.remove()).catch(() => {});
    };
  }, [threadId, provider, origin]);
  useEffect(() => () => {
    if (!native) return;
    const seq = visibleTargetSeq;
    queueMicrotask(() => {
      if (seq === visibleTargetSeq) {
        void gateway.setVisibleThread({ threadId: null }).catch(() => {});
      }
    });
  }, []);
}

export function useVisibleNotificationThread(threadId: string | null) {
  useVisibleNotificationTarget({ threadId });
}

export function useVisibleNotificationConversation(ref: ConversationRef | null) {
  useVisibleNotificationTarget({ threadId: ref?.conversationId ?? null, provider: ref?.provider, gateway: ref?.gateway });
}

export function useGateway() {
  const [state, setState] = useState<GatewayState>({ phase: native ? 'restoring' : 'unpaired' });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef(false);
  const currentPhase = useRef<GatewayState['phase']>(state.phase);

  function report(error: unknown) {
    const detail = error instanceof Error ? error.message : (error as { message?: string })?.message;
    setMessage(detail || '无法完成连接，请重试。');
  }

  useEffect(() => {
    if (!native) return;
    let open = true, foreground = true, refreshing = false, restored = false;
    const handles: Promise<PluginListenerHandle>[] = [];
    let retryDelay = 1000;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const lockScreen = lockScreenPolicy(async () => (await backgroundNotifications.getState()).enabled,
      () => {
        void gateway.disconnect().then(update).catch(() => {});
      });
    const resetRetry = () => {
      clearTimeout(retry);
      retry = undefined;
      retryDelay = 1000;
    };
    const scheduleRetry = () => {
      if (!open || !foreground || retry !== undefined) return;
      retry = setTimeout(() => {
        retry = undefined;
        void refresh();
      }, retryDelay);
      retryDelay = Math.min(8000, retryDelay * 2);
    };
    const update = (next: GatewayState) => {
      if (!open) return;
      currentPhase.current = next.phase;
      setState(next);
      if (next.phase === 'offline') scheduleRetry();
      if (next.phase === 'connected' || next.phase === 'unpaired') resetRetry();
    };
    const refresh = async () => {
      if (!open || !foreground || refreshing || pending.current || (restored && activeBinding.expired)) return;
      refreshing = true;
      try {
        if (!restored) {
          // Read the local pairing before DNS, auth or WebSocket startup.
          const saved = await gateway.restorePairing();
          setMessage('');
          if (saved.origin && saved.legacyOrigin && !saved.computers?.some(pc => pc.origin === saved.legacyOrigin)) {
            await migrateDraftOrigin(saved.legacyOrigin, saved.origin).catch(() => {
              report(Error('旧电脑图片草稿暂时无法迁移，原记录已保留。'));
            });
          }
          if (!open || !foreground || pending.current) return;
          restored = true;
          update(saved.origin ? { ...saved, phase: saved.expired ? 'offline' : 'connecting' } : saved);
          if (saved.expired || saved.phase === 'unpaired') return;
        }
        const gatewayState = await gateway.connect();
        update(gatewayState);
      } catch {
        if (open && foreground && currentPhase.current !== 'connected') {
          if (restored) scheduleRetry();
          if (!restored) setMessage('暂时无法读取本机配对。');
          setState(current => current.name ? { ...current, phase: 'offline' } : current);
        }
      } finally {
        refreshing = false;
      }
    };
    handles.push(gateway.addListener('connection', update));
    const visibility = (active: boolean) => {
      if (!open) return;
      const resumed = active && !foreground;
      foreground = active;
      lockScreen(active);
      if (!active || resumed) resetRetry();
      // Android and the document can both report one resume. Probe a live socket once.
      if (active && (currentPhase.current !== 'connected' || (resumed && restored))) void refresh();
    };
    const onVisibility = () => visibility(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    handles.push(App.addListener('appStateChange', ({ isActive }) => visibility(isActive)));
    handles.push(Network.addListener('networkStatusChange', ({ connected }) => { if (connected) void refresh(); }));
    const timer = setInterval(() => { if (currentPhase.current !== 'connected' && retry === undefined) void refresh(); }, 8000);
    void refresh();
    return () => {
      open = false;
      clearInterval(timer);
      resetRetry();
      lockScreen(true);
      document.removeEventListener('visibilitychange', onVisibility);
      for (const handle of handles) void handle.then(listener => listener.remove()).catch(() => {});
      void gateway.disconnect().catch(() => {});
    };
  }, []);

  async function perform(action: () => Promise<GatewayState | undefined>) {
    if (!native) { setMessage('请在 AgentRelay 安卓应用里完成配对。'); return; }
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage('');
    try {
      const next = await action();
      if (next) { currentPhase.current = next.phase; setState(next); }
    } catch (error) { report(error); }
    finally { pending.current = false; setBusy(false); }
  }

  return {
    state, busy, message,
    connect: () => perform(gateway.connect),
    switchComputer: (targetId: string) => perform(() => gateway.switchComputer({ targetId })),
    rename: (targetId: string, alias: string) => perform(() => gateway.renameComputer({ targetId, alias })),
    forget: (targetId = state.computerId) => perform(async () => {
      const computer = state.computers?.find(item => item.id === targetId);
      if (!computer) return;
      const next = await gateway.forgetComputer({ targetId: computer.id });
      clearCodexDrafts(computer.origin);
      clearChatHistoryCache(undefined, computer.origin);
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const key = localStorage.key(i);
          if (key && belongsToComputer(key, computer.origin)) localStorage.removeItem(key);
        }
      } catch { /* Storage may be unavailable. */ }
      return next;
    }),
    pair: (qr: string) => perform(() => gateway.pair({ qr })),
    scan: () => perform(async () => {
      const { rawValue, cancelled } = await gateway.scanQr();
      if (!cancelled && rawValue) return gateway.pair({ qr: rawValue });
    }),
  };
}
