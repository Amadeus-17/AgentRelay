import { App } from '@capacitor/app';
import { Network } from '@capacitor/network';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { BarcodeFormat, BarcodeScanner } from '@capacitor-mlkit/barcode-scanning';
import { useEffect, useRef, useState } from 'react';
import { clearCodexDrafts } from './codex-drafts';
import type { ConversationRef } from './conversation-ref';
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

export interface AntigravityStatus {
  provider: 'antigravity';
  status: 'ready' | 'offline' | 'unconfigured';
  capabilities: AntigravityCapabilities;
  scope?: 'global';
  indexing?: boolean;
}

export interface AntigravityConversationState {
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
  items: Array<{ id: string; kind: 'user' | 'assistant' | 'systemNote'; text: string; createdAt: string | null }>;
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
  name?: string;
  origin?: string;
}

interface GatewayClientPlugin {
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
  sendAntigravityMessage(input: {
    gateway: string; conversationId: string; opId: string; mode: AntigravitySendMode; revision: string; text: string;
  }): Promise<AntigravityOperation>;
  stopAntigravityNext(input: { gateway: string; conversationId: string; opId: string; revision: string }): Promise<AntigravityOperation>;
  getAntigravityOperation(input: { gateway: string; opId: string; projectId: string }): Promise<AntigravityCreateOperation>;
  getAntigravityOperation(input: { gateway: string; opId: string }): Promise<AntigravityOperation>;
  connect(): Promise<GatewayState>;
  restorePairing(): Promise<GatewayState>;
  disconnect(): Promise<GatewayState>;
  forget(): Promise<GatewayState>;
  pair(input: { qr: string }): Promise<GatewayState>;
  listThreads(input: { cursor?: string }): Promise<{ data: unknown[]; nextCursor: string | null }>;
  readHistory(input: { threadId: string; before?: string; limit?: number }): Promise<{
    items: unknown[]; nextCursor: string | null; activeTurnId: string | null; turns?: unknown[]; continuationError?: string;
    contextUsage?: import('../../gateway/src/shared/context-usage').ContextWindowUsage;
  }>;
  readHistoryItem(input: { threadId: string; turnId: string; itemId: string }): Promise<{ data: unknown[] }>;
  readHistoryImage(input: { gateway: string; path: string }): Promise<{ url: string }>;
  readHistoryDocument(input: { gateway: string; path: string }): Promise<{ name: string; text: string; truncated: boolean }>;
  listCodexModels(input: { fresh?: boolean }): Promise<unknown>;
  readCodexModelDefaults(input: { cwd?: string }): Promise<unknown>;
  sendChatFrame(input: { frame: string }): Promise<void>;
  addListener(event: 'connection', handler: (state: GatewayState) => void): Promise<PluginListenerHandle>;
  addListener(event: 'chatFrame', handler: (event: { frame: string }) => void): Promise<PluginListenerHandle>;
}

export const gateway = registerPlugin<GatewayClientPlugin>('GatewayClient');
const native = Capacitor.getPlatform() === 'android';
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

export function useGateway() {
  const [state, setState] = useState<GatewayState>({ phase: native ? 'restoring' : 'unpaired' });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef(false);

  function report(error: unknown) {
    const detail = error instanceof Error ? error.message : (error as { message?: string })?.message;
    setMessage(detail || '无法完成连接，请重试。');
  }

  useEffect(() => {
    if (!native) return;
    let open = true, foreground = true, refreshing = false, restored = false;
    const handles: Promise<PluginListenerHandle>[] = [];
    const refresh = async () => {
      if (!open || !foreground || refreshing || pending.current) return;
      refreshing = true;
      try {
        if (!restored) {
          // Read the local pairing before DNS, auth or WebSocket startup.
          const saved = await gateway.restorePairing();
          if (!open || !foreground || pending.current) return;
          restored = true;
          setMessage('');
          setState(saved.origin ? { ...saved, phase: 'connecting' } : saved);
          if (saved.phase === 'unpaired') return;
        }
        const gatewayState = await gateway.connect();
        if (open && foreground) setState(gatewayState);
      } catch {
        if (open && foreground) {
          if (!restored) setMessage('暂时无法读取本机配对。');
          setState(current => current.name ? { ...current, phase: 'offline' } : current);
        }
      } finally {
        refreshing = false;
      }
    };
    handles.push(gateway.addListener('connection', next => { if (open && foreground) setState(next); }));
    handles.push(App.addListener('appStateChange', ({ isActive }) => {
      foreground = isActive;
      if (isActive) void refresh();
      else void gateway.disconnect().catch(() => {});
    }));
    handles.push(Network.addListener('networkStatusChange', ({ connected }) => { if (connected) void refresh(); }));
    const timer = setInterval(refresh, 8000);
    void refresh();
    return () => {
      open = false;
      clearInterval(timer);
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
      if (next) setState(next);
    } catch (error) { report(error); }
    finally { pending.current = false; setBusy(false); }
  }

  return {
    state, busy, message,
    connect: () => perform(gateway.connect),
    forget: () => perform(async () => {
      const origin = state.origin;
      const next = await gateway.forget();
      if (origin && next.phase === 'unpaired') {
        clearCodexDrafts(origin);
        try { localStorage.removeItem(antigravityNewChatKey(origin)); } catch { /* Storage can be unavailable. */ }
      }
      return next;
    }),
    pair: (qr: string) => perform(() => gateway.pair({ qr })),
    scan: () => perform(async () => {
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
