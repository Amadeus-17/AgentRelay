import { isTaskThread } from '../shared/thread-source.js';
import type { DismissedNotification, RecentNotification } from '../shared/protocol.js';
import { isCollabMuted } from './collab-mute.js';

export type { DismissedNotification, RecentNotification } from '../shared/protocol.js';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function string(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : '';
}

type ResolveMeta = (id: string) => Promise<unknown>;

const codexInteractiveDynamicTools = new Set([
  'request_option_picker',
  'request_onboarding_input',
  'request_environment_input',
  'setup_codex_step',
]);

export function isCodexApprovalMethod(method: string, params?: unknown): boolean {
  if (method.endsWith('/requestApproval') || method.endsWith('/elicitation/request') ||
    method === 'execCommandApproval' || method === 'applyPatchApproval') return true;
  if (method.startsWith('item/tool/request') && method !== 'item/tool/requestSetupCodexContextPicker') return true;
  if (method === 'item/tool/call') {
    const tool = string(object(params).tool);
    return codexInteractiveDynamicTools.has(tool) || tool.startsWith('request_');
  }
  return false;
}

function mutedThread(thread: Record<string, unknown>, id: string, forApproval = false) {
  if (thread.suppressNotification === true || thread.isSide === true || !isTaskThread(thread) ||
    [thread.threadSource, thread.source].some(value => /^(?:subagent|guardian)/i.test(string(value)))) return true;
  const title = string(thread.name) || string(thread.title) || string(thread.preview);
  return isCollabMuted({ provider: 'codex', id, title, source: thread.source }, { forApproval });
}

async function codexTitle(id: string, resolveMeta: ResolveMeta, allowTimeout = false, forApproval = false) {
  const fallback = '会话 ' + id.slice(0, 8);
  let thread;
  try {
    thread = object(await resolveMeta(id));
  } catch (error) {
    const timeout = error instanceof Error && (error.name === 'TimeoutError' ||
      object(error).code === 'ETIMEDOUT' || /\btime(?:d\s+)?out\b/i.test(error.message));
    if (allowTimeout && timeout && !isCollabMuted({ provider: 'codex', id }, { forApproval })) return fallback;
    return;
  }
  if (thread.id !== id || mutedThread(thread, id, forApproval)) return;
  return string(thread.name) || string(thread.title) || fallback;
}

export class RecentNotifications {
  private items: RecentNotification[] = [];
  private dismissed: DismissedNotification[] = [];
  private readonly seenIds = new Map<string, number>();

  private readonly active = new Set<string>();
  private readonly runningProviders = new Set<string>();
  private readonly pendingApprovals = new Map<string, string>();
  private readonly resolvingPrompts = new Map<string, symbol>();

  constructor(private readonly maxAgeMs = 30 * 60_000, private readonly maxItems = 200,
    private readonly onRecorded?: (entry: RecentNotification) => void,
    private readonly onDismissed?: (entry: DismissedNotification) => void) {}

  resetCodexActivity() {
    for (const key of this.active) if (key.startsWith('codex:')) this.active.delete(key);
    for (const key of this.pendingApprovals.keys()) if (key.startsWith('codex:')) this.pendingApprovals.delete(key);
    this.resolvingPrompts.clear();
    this.items = this.items.filter(item => item.provider !== 'codex' || item.kind !== 'approval');
  }

  observeCodexActivity(method: string, params: unknown, muted = false) {
    const p = object(params);
    const id = string(p.threadId);
    if (!id) return;
    const key = 'codex:' + id;
    const status = string(object(p.status).type) || string(p.status);
    if (muted || p.suppressNotification === true || method === 'turn/completed' ||
      method === 'thread/archived' || method === 'thread/deleted' ||
      (method === 'thread/status/changed' && status !== 'active' && status !== 'running')) {
      this.active.delete(key);
    } else if (method === 'turn/started' || method === 'thread/status/changed') {
      this.active.add(key);
      if (method === 'turn/started' && this.hasUnread('codex', id)) this.dismiss('codex', id);
    }
  }

  private prune(now: number) {
    while (this.items.length && (this.items.length > this.maxItems || this.items[0]!.at <= now - this.maxAgeMs)) {
      this.items.shift();
    }
    while (this.dismissed.length && (this.dismissed.length > this.maxItems || this.dismissed[0]!.at <= now - this.maxAgeMs)) {
      this.dismissed.shift();
    }
    for (const [id, at] of this.seenIds) {
      if (at <= now - this.maxAgeMs || this.seenIds.size > this.maxItems * 2) this.seenIds.delete(id);
      else break;
    }
  }

  has(id: string) {
    return this.items.some(item => item.id === id);
  }

  hasUnread(provider: RecentNotification['provider'], conversationId: string) {
    return this.items.some(item => item.provider === provider &&
      (item.conversationId === conversationId || (provider === 'antigravity' && item.parentId === conversationId)));
  }

  unreadItems(): RecentNotification[] {
    this.prune(Date.now());
    return [...this.items];
  }

  dismiss(provider: RecentNotification['provider'], conversationId: string): boolean {
    if (!conversationId) return false;
    const now = Date.now();
    this.prune(now);
    const ids = new Set<string>([conversationId]);
    if (provider === 'antigravity') {
      for (const item of this.items) {
        if (item.provider === 'antigravity' && item.parentId === conversationId) ids.add(item.conversationId);
      }
    }
    const before = this.items.length;
    this.items = this.items.filter(item => !(item.provider === provider && ids.has(item.conversationId)));
    for (const id of ids) {
      this.dismissed = this.dismissed.filter(entry => !(entry.provider === provider && entry.conversationId === id));
      const entry: DismissedNotification = { provider, conversationId: id, at: now };
      this.dismissed.push(entry);
      this.onDismissed?.(entry);
    }
    this.prune(now);
    return this.items.length < before;
  }

  record(entry: RecentNotification): boolean {
    const now = Date.now();
    this.prune(now);
    if (this.has(entry.id) || (entry.kind !== 'approval' && this.seenIds.has(entry.id))) return false;
    // Prevent same-millisecond collision when a completion is recorded right after an approval dismiss.
    const sameConvDismiss = this.dismissed.find(d => d.provider === entry.provider && d.conversationId === entry.conversationId);
    const at = sameConvDismiss && entry.at <= sameConvDismiss.at ? sameConvDismiss.at + 1 : entry.at;
    const stamped = at === entry.at ? entry : { ...entry, at };
    if (stamped.kind !== 'approval') this.seenIds.set(stamped.id, stamped.at);
    this.items.push(stamped);
    this.items.sort((a, b) => a.at - b.at);
    this.prune(now);
    this.onRecorded?.(stamped);
    return true;
  }

  list(sinceMs?: number) {
    const now = Date.now();
    this.prune(now);
    return { now, activeCount: this.active.size + this.pendingApprovals.size,
      runningProviders: [...this.runningProviders],
      items: this.items.filter(item => sinceMs === undefined || item.at > sinceMs),
      dismissed: this.dismissed.filter(entry => sinceMs === undefined || entry.at > sinceMs) };
  }

  observeBroadcast(message: unknown) {
    const frame = object(message);
    if (frame.type !== 'event') return;
    const provider = /^provider\/(antigravity|claude|chatgpt)\/conversation\/changed$/.exec(string(frame.method))?.[1];
    if (provider !== 'antigravity' && provider !== 'claude' && provider !== 'chatgpt') return;
    const p = object(frame.params);
    const completion = object(p.completion);
    const conversationId = string(p.conversationId);
    const revision = string(completion.revision);
    const title = string(p.title) || '会话 ' + conversationId.slice(0, 8);
    if (!conversationId) return;
    const muted = frame.suppressNotification === true || p.suppressNotification === true ||
      isCollabMuted({ provider, id: conversationId, title, isSide: p.isSide === true, claudePlanMode: p.claudePlanMode === true });
    const key = provider + ':' + conversationId;
    if (string(p.previousId)) {
      this.active.delete(provider + ':' + p.previousId);
      this.runningProviders.delete(provider + ':' + p.previousId);
    }
    const active = p.status === 'running' || p.status === 'waiting';
    const ended = !!revision || p.status === 'idle' || p.status === 'failed';
    if (active) this.runningProviders.add(key);
    else if (ended) this.runningProviders.delete(key);
    const clear = muted || ended;
    const parentId = string(p.parentId) || undefined;
    const parentTitle = string(p.parentTitle) || undefined;
    if (!muted && active) {
      this.active.add(key);
      // Starting a fresh run means prior completion alerts for this thread were seen.
      if (p.status === 'running' && this.items.some(item => item.provider === provider && item.conversationId === conversationId && item.kind !== 'approval')) {
        this.dismiss(provider, conversationId);
      }
    }
    else if (clear) this.active.delete(key);
    if (provider === 'antigravity' || provider === 'claude') {
      if (clear) this.syncProviderApprovals(provider, conversationId, title, [], parentId, parentTitle);
      else if (active && Array.isArray(p.pendingApprovals)) this.syncProviderApprovals(provider, conversationId, title, p.pendingApprovals, parentId, parentTitle);
    }
    if (muted || !revision || active) return;
    const status = string(completion.status) || string(completion.outcome);
    const kind = status === 'failed' ? 'failed' : status === 'cancelled' || status === 'stopped' ? 'stopped' : 'completed';
    this.record({ id: provider + ':' + conversationId + ':' + revision, provider, conversationId, title, kind, revision, at: Date.now(),
      ...(parentId ? { parentId } : {}), ...(parentTitle ? { parentTitle } : {}) });
  }

  // A worker may be identified after its first hook. No further conversation
  // event will arrive to clear that run or its pending approvals.
  seedActive(provider: RecentNotification['provider'], conversationIds: Iterable<string>) {
    for (const id of conversationIds) {
      if (id) {
        this.active.add(provider + ':' + id);
        if (provider !== 'codex') this.runningProviders.add(provider + ':' + id);
      }
    }
  }

  seedRunning(provider: RecentNotification['provider'], conversationIds: Iterable<string>) {
    if (provider === 'codex') return;
    for (const id of conversationIds) {
      if (id) this.runningProviders.add(provider + ':' + id);
    }
  }

  forgetAntigravityConversation(conversationId: string) {
    this.active.delete('antigravity:' + conversationId);
    this.runningProviders.delete('antigravity:' + conversationId);
    this.syncProviderApprovals('antigravity', conversationId, '', []);
    this.items = this.items.filter(item => item.provider !== 'antigravity' || item.conversationId !== conversationId);
  }

  private syncProviderApprovals(
    provider: 'antigravity' | 'claude',
    conversationId: string,
    title: string,
    approvals: unknown[],
    parentId?: string,
    parentTitle?: string,
  ) {
    const prefix = provider + ':' + conversationId + ':';
    const current = new Set(approvals.map(item => string(object(item).id)).filter(Boolean));
    const stale = new Set<string>();
    for (const [key, id] of this.pendingApprovals) {
      if (key.startsWith(prefix) && !current.has(key.slice(prefix.length))) {
        this.pendingApprovals.delete(key);
        stale.add(id);
      }
    }
    if (stale.size) {
      this.items = this.items.filter(item => !stale.has(item.id));
      if (!current.size && !this.hasUnread(provider, conversationId)) this.dismiss(provider, conversationId);
    }
    for (const revision of current) {
      const key = prefix + revision;
      if (this.pendingApprovals.has(key)) continue;
      const id = provider + '-approval:' + conversationId + ':' + revision;
      this.pendingApprovals.set(key, id);
      this.record({ id, provider, conversationId, title, kind: 'approval', revision, at: Date.now(),
        ...(parentId ? { parentId } : {}), ...(parentTitle ? { parentTitle } : {}) });
    }
  }

  async observeCodexApproval(requestId: string | number, method: string, params: unknown, resolveMeta: ResolveMeta) {
    if (!isCodexApprovalMethod(method, params)) return;
    await this.observePrompts('approval', params, [String(requestId)], resolveMeta);
  }

  async observeCodexQuestions(params: unknown, addedIds: string[], resolveMeta: ResolveMeta) {
    await this.observePrompts('question', params, addedIds, resolveMeta);
  }

  private async observePrompts(type: 'approval' | 'question', params: unknown, revisions: string[], resolveMeta: ResolveMeta) {
    const p = object(params);
    const conversationId = string(p.threadId);
    if (!conversationId || mutedThread(p, conversationId, true) || (p.thread && mutedThread(object(p.thread), conversationId, true))) return;
    // Replies and bridge resets can arrive while thread/read is outstanding.
    const token = Symbol();
    const prompts = [];
    for (const revision of revisions) {
      if (!string(revision)) continue;
      const id = 'codex-' + type + ':' + conversationId + ':' + revision;
      const key = type === 'approval' ? 'codex:' + revision : id;
      if (this.pendingApprovals.has(key) || this.resolvingPrompts.has(key)) continue;
      this.resolvingPrompts.set(key, token);
      prompts.push({ key, id, revision });
    }
    if (!prompts.length) return;
    const title = await codexTitle(conversationId, resolveMeta, type === 'approval', true);
    for (const { key, id, revision } of prompts) {
      if (this.resolvingPrompts.get(key) !== token) continue;
      this.resolvingPrompts.delete(key);
      if (!title) continue;
      // Only blocking server requests have a requestId and require a wake lock.
      if (type === 'approval') this.pendingApprovals.set(key, id);
      this.record({ id, provider: 'codex', conversationId, title, kind: 'approval', revision, at: Date.now() });
    }
  }

  resolveCodexApproval(requestId: string | number) {
    const key = 'codex:' + requestId;
    this.resolvingPrompts.delete(key);
    const id = this.pendingApprovals.get(key);
    if (!id) return;
    this.pendingApprovals.delete(key);
    const target = this.items.find(item => item.id === id);
    this.items = this.items.filter(item => item.id !== id);
    if (target && !this.hasUnread('codex', target.conversationId)) this.dismiss('codex', target.conversationId);
  }

  resolveCodexQuestion(conversationId: string, questionId: string) {
    const id = 'codex-question:' + conversationId + ':' + questionId;
    this.resolvingPrompts.delete(id);
    const had = this.items.some(item => item.id === id);
    this.items = this.items.filter(item => item.id !== id);
    if (had && !this.hasUnread('codex', conversationId)) this.dismiss('codex', conversationId);
  }

  async observeCodexTurnCompleted(params: unknown, resolveMeta: ResolveMeta) {
    const p = object(params);
    this.observeCodexActivity('turn/completed', params);
    const turn = object(p.turn);
    const conversationId = string(p.threadId);
    const revision = string(turn.id);
    const kind = turn.status;
    if (!conversationId || !revision || p.suppressNotification === true || (kind !== 'completed' && kind !== 'failed')) return;
    const title = await codexTitle(conversationId, resolveMeta, true);
    if (!title) return;
    this.record({ id: 'codex:' + conversationId + ':' + revision, provider: 'codex', conversationId, title, kind, revision, at: Date.now() });
  }
}
