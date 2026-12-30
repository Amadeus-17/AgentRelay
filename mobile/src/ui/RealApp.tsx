// Connects the DeskDuo UI to the real data hooks (gateway, thread list, conversation).
import { App as CapacitorApp } from '@capacitor/app';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useGateway } from '../gateway';
import { accessNoticeText } from '../phone-route-settings';
import { useGatewayRestart } from '../gateway-restart';
import { useCodexThreads, type CodexThread } from '../codex-threads';
import { useBackgroundNotifications } from '../background-notifications';
import { useCodexQuota } from '../codex-quota';
import { activitySummary } from '../codex-activity-summary';
import { parseQuestionReplies, questionItemId } from '../../../gateway/src/shared/async-user-input';
import { heartbeatResponseText, parseHeartbeatPrompt, parseHeartbeatResponse } from '../../../gateway/src/shared/heartbeat';
import type { questionStates } from '../codex-async-questions';
import { useCodexModels } from '../codex-models';
import { useCodexChannel, type CodexChannel } from '../codex-channel';
import { useCodexConversation, type CodexMessage } from '../codex-conversation';
import { useChatHistoryCacheWriter } from '../history-cache';
import { useButler } from './butler/Butler';
import { DeskDuoUI, type BackEventDetail } from './DeskDuoUI';
import { NewConversation, newChatId } from './NewConversation';
import { NewClaudeConversation } from './NewClaudeConversation';
import { claudeRow, useClaudeConversation, useClaudeList } from '../claude';
import { NewAntigravityConversation } from './NewAntigravityConversation';
import { antigravityRow, downgradeAntigravityOfflineRow, useAntigravityConversation, useAntigravityList } from '../antigravity';
import { useAntigravityAccountQuota } from '../antigravity-quota';
import { useLocalUsage, usageDays } from '../local-usage';
import { useLinkDisplay, useSticky } from './sticky-status';
import { claudeOfflineLink, computeAgentAvailability, countAgentActivity, linkFrom, reconcileAgentActivity } from './agent-lights';
export { computeAgentAvailability, linkFrom } from './agent-lights';
import { conversationKey, sameConversation, type ConversationRef, type ProviderId } from '../conversation-ref';
import { parseConversationLink, resolveConversationLink, type ConversationDestination } from '../conversation-link';
import { backgroundNotifications } from '../background-notifications';
import { useOutbox } from '../outbox';
import { withChatDelivery } from '../chat-delivery';
import type {
  AgentCardModel, ChatActions, ChatMessageModel, ChatModel, PendingRequestModel, ThreadSummaryModel,
} from './types';

function threadModel(row: CodexThread, gateway: string): ThreadSummaryModel {
  return {
    id: row.id, agent: 'codex', ref: { gateway, provider: 'codex', conversationId: row.id },
    title: row.name, updatedAt: row.updatedAt * 1000, cwd: row.cwd,
    ...(row.projectName ? { project: row.projectName } : {}),
    state: row.awaitingInput ? 'waiting' : row.status === 'active' ? 'running' : row.status === 'systemError' ? 'error' : 'idle',
  };
}

function activityDetail(message: CodexMessage): string | undefined {
  const a = message.activity;
  if (!a) return;
  const detail = a.type === 'fileChange' ? a.changes?.map(c => [c.path, c.diff].filter(Boolean).join('\n')).join('\n\n')
    : a.type === 'commandExecution' ? [a.command, a.output, a.exitCode != null ? '退出码 ' + a.exitCode : ''].filter(Boolean).join('\n')
    : a.tool ? [a.arguments, a.result, a.error].filter(value => value != null)
      .map(value => typeof value === 'string' ? value : JSON.stringify(value, null, 2)).join('\n\n') : undefined;
  if (!detail) return;
  return detail.length <= 48000 ? detail : detail.slice(0, 48000) + '\n… 其余内容可在电脑查看';
}

const projectedMessages = new WeakMap<CodexMessage, {
  activeTurn: string | null; last: boolean; question: unknown; automated: boolean;
  result: ChatMessageModel | ChatMessageModel[];
}>();

function messageModels(messages: CodexMessage[], activeTurn: string | null, questions: ReturnType<typeof questionStates>): ChatMessageModel[] {
  const lastAssistant = activeTurn ? [...messages].reverse().find(m => m.kind === 'assistant' && m.turnId === activeTurn)?.key : undefined;
  const automationTurns = new Set(messages.filter(message => message.kind === 'user' && parseHeartbeatPrompt(message.text)).map(message => message.turnId));
  return messages.flatMap<ChatMessageModel>(message => {
    const last = message.key === lastAssistant;
    const question = questions.history.get(message.key);
    const automated = automationTurns.has(message.turnId);
    const cached = projectedMessages.get(message);
    if (cached && cached.activeTurn === activeTurn && cached.last === last && cached.question === question && cached.automated === automated) return cached.result;
    const result = (() : ChatMessageModel | ChatMessageModel[] => {
    const at = message.startedAtMs ?? message.completedAtMs;
    const meta = { turnId: message.turnId, ...(message.progressOnly ? { progressOnly: true } : {}), status: message.activity?.status ??
      (message.completed ? 'completed' : message.turnId === activeTurn ? 'inProgress' : undefined) };
    if (message.kind === 'activity' && message.label === '思考摘要') {
      const seconds = message.durationMs === undefined ? undefined : message.durationMs / 1000;
      const summary = message.text.trim().split('\n', 1)[0]?.replace(/^\*\*(.*?)\*\*$/, '$1');
      return { ...meta, key: message.key, kind: 'thinking', text: message.text,
        commandPreview: summary?.slice(0, 140), deferred: message.activity?.detailsDeferred, seconds,
        streaming: Boolean(activeTurn && message.turnId === activeTurn && !message.completed) };
    }
    if (message.kind === 'activity') return { ...meta, key: message.key, kind: 'activity', label: message.label,
      commandPreview: activitySummary(message.activity),
      text: message.text, detailText: activityDetail(message), deferred: message.activity?.detailsDeferred };
    const prompt = message.kind === 'user' && parseHeartbeatPrompt(message.text);
    if (prompt) return [];
    if (message.kind === 'assistant') {
      const response = parseHeartbeatResponse(message.text);
      if (response?.decision === 'DONT_NOTIFY') return [];
      if (response) {
        return [
          ...(response.visibleText ? [{ ...meta, key: message.key, kind: 'assistant' as const, text: response.visibleText }] : []),
          ...(response.message ? [{ ...meta, key: message.key + ':heartbeat', kind: 'system' as const,
            text: '自动检查：' + response.message.replace(/\s+/g, ' ').trim() }] : []),
        ];
      }
    }
    const replies = message.kind === 'user' ? parseQuestionReplies(message.text) : [];
    const questionHistory = questions.history.get(message.key);
    const body = message.kind === 'assistant' && automationTurns.has(message.turnId)
      ? heartbeatResponseText(message.text, !message.completed) : message.text;
    if (message.kind === 'assistant' && !body && !questionHistory) return [];
    return { ...meta, key: message.key, kind: message.kind, text: replies.length ? replies.map(q => '已回答 · ' + q.answer).join('\n') : body,
      ...(questionHistory ? { questionHistory: { groupId: questionItemId(message.itemId, -1), questions: questionHistory } } : {}),
      liveBody: message.liveBody, images: message.images, ...(at ? { at } : {}),
      ...(message.key === lastAssistant && !message.completed ? { streaming: true } : {}) };
    })();
    projectedMessages.set(message, { activeTurn, last, question, automated, result });
    return result;
  });
}

function requestModel(request: { requestId: string | number; method: string; params: Record<string, unknown> }): PendingRequestModel {
  const p = request.params;
  const reason = typeof p.reason === 'string' ? p.reason : '';
  if (request.method === 'item/commandExecution/requestApproval') {
    return { id: request.requestId, kind: 'command', title: 'Codex 想运行一条命令', detail: [String(p.command ?? ''), reason].filter(Boolean).join('\n\n') };
  }
  if (request.method === 'item/fileChange/requestApproval') {
    return { id: request.requestId, kind: 'file', title: 'Codex 想修改文件', detail: [String(p.grantRoot ?? ''), reason].filter(Boolean).join('\n\n') };
  }
  if (request.method === 'item/permissions/requestApproval') {
    return { id: request.requestId, kind: 'permission', title: 'Codex 请求更多权限', detail: reason || undefined };
  }
  return { id: request.requestId, kind: 'question', title: 'Codex 在等你回答一个问题', detail: reason || undefined };
}

/** Holds the conversation hook for one thread; remounted (keyed) whenever the thread changes. */
function Conversation({ thread, model, channel, connected, writable, writesReady, origin, settings, questionCount, children }: {
  thread: CodexThread;
  model: ThreadSummaryModel;
  channel: CodexChannel;
  connected: boolean;
  writable: boolean;
  writesReady: boolean;
  questionCount?: number;
  origin?: string;
  settings: ReturnType<typeof useCodexModels>;
  children: (chat: ChatModel, actions: ChatActions) => ReactNode;
}) {
  const desktop = channel.bridgeStatus();
  const desktopReady = desktop === undefined || desktop === 'ready';
  const conv = useCodexConversation(thread, channel, connected, { writable: writesReady && desktopReady, origin, nextTurnSettings: settings.turnOverrides, pendingQuestionCount: questionCount });
  const persistentTurn = !!conv.turnId && (channel.turnEffort(thread.id, conv.turnId) ?? settings.desktopEffort) === 'persistent';
  const runningSince = useMemo(() => {
    if (!conv.turnId) return undefined;
    const first = conv.messages.find(m => m.turnId === conv.turnId && m.startedAtMs);
    return first?.startedAtMs;
  }, [conv.messages, conv.turnId]);

  const liveMessages = useMemo(() => messageModels(conv.messages, conv.turnId, conv.asyncQuestions), [conv.messages, conv.turnId, conv.asyncQuestions]);
  useChatHistoryCacheWriter(origin ? { gateway: origin, provider: 'codex', conversationId: thread.id } : undefined, conv.loaded, liveMessages);
  const hasCachedPreview = !conv.loaded && conv.cachedMessages.length > 0;
  // Local bubbles never enter the saved desktop history.
  const desktopMessages = conv.loaded || !hasCachedPreview ? liveMessages : conv.cachedMessages;
  const shownMessages = useMemo(() => conv.localMessages.length
    ? [...desktopMessages, ...conv.localMessages] : desktopMessages, [desktopMessages, conv.localMessages]);

  const chat: ChatModel = {
    codexDesktopStatus: desktop,
    thread: { ...model, state: conv.requests.length || conv.asyncQuestions.pending.length ? 'waiting' : conv.running ? 'running' : model.state === 'running' ? 'idle' : model.state },
    messages: shownMessages,
    asyncQuestions: conv.asyncQuestions.pending,
    running: conv.running,
    targetTurnId: conv.turnId ?? undefined,
    persistentTurn,
    steerLabel: persistentTurn ? '补充指令' : undefined,
    runningSince,
    hasOlder: conv.loaded && conv.hasOlder,
    loadingOlder: conv.loading && (conv.loaded || hasCachedPreview),
    loading: conv.loading && !conv.loaded && !hasCachedPreview,
    requests: conv.requests.map(requestModel),
    model: settings.modelLabel,
    effort: settings.effortLabel,
    modelSettings: settings,
    nativeRequests: conv.requests,
    contextUsage: conv.contextUsage,
    uncertain: conv.uncertain,
    working: conv.working,
    ready: connected && desktopReady && conv.loaded,
    capabilities: { send: writable, queue: writable && !persistentTurn, steer: writable, stop: writable, approve: writable },
    error: conv.error || conv.actionError || undefined,
    notice: conv.actionNotice || (conv.uncertain ? '上次操作的结果还没确认，草稿已保留，请先在电脑上核对。' : undefined),
    draft: conv.draft,
    draftImages: conv.draftImages,
    imageOrigin: origin,
  };
  const actions: ChatActions = {
    refresh: () => { void conv.refresh(); },
    loadOlder: () => { void conv.loadOlder(); },
    send: async (text, mode, delivery) => { await conv.send(text, mode, delivery); return false; },
    stop: () => { void conv.stop(); },
    answer: (id, allow) => { conv.answer(id, allow ? 'accept' : 'decline').catch(failure => conv.reportActionError(failure)); },
    draftChanged: text => conv.setDraft(text),
    addImages: conv.addImages,
    removeImage: conv.removeImage,
    acknowledgeDraft: conv.acknowledgeDraft,
    respond: conv.answer,
    answerAsyncQuestion: conv.answerAsyncQuestion,
    reportError: conv.reportActionError,
    loadDetails: key => {
      const message = conv.messages.find(m => m.key === key);
      if (message) return conv.loadActivityDetails(message);
    },
  };
  return <>{children(chat, actions)}</>;
}

function AntigravityView({ thread, refId, connected, status, channel, children }: {
  thread: ThreadSummaryModel; refId: ConversationRef; connected: boolean;
  status: ReturnType<typeof useAntigravityList>['status']; channel: CodexChannel;
  children: (chat: ChatModel, actions: ChatActions) => ReactNode;
}) {
  const { chat, actions } = useAntigravityConversation(refId, thread, connected, status, channel);
  return <>{children(chat, actions)}</>;
}

function ClaudeView({ thread, refId, connected, writable, status, models, effortSupported, channel, children }: {
  thread: ThreadSummaryModel; refId: ConversationRef; connected: boolean; writable: boolean;
  status: ReturnType<typeof useClaudeList>['status']; models: ReturnType<typeof useClaudeList>['models']; effortSupported: boolean; channel: CodexChannel;
  children: (chat: ChatModel, actions: ChatActions) => ReactNode;
}) {
  const { chat, actions } = useClaudeConversation(refId, thread, connected, writable, status, models, effortSupported, channel);
  return <>{children(chat, actions)}</>;
}

export function RealApp() {
  const background = useBackgroundNotifications();
  const foregroundSync = useRef<CodexChannel['resumeForeground'] | undefined>(undefined);
  const connection = useGateway(foregroundSync);
  const { state } = connection;
  const connected = state.phase === 'connected';
  const butler = useButler(state.origin);
  const writesReady = connected && connection.writesReady;
  const [selection, setSelection] = useState<ConversationRef | null>(null);
  const [codexFallback, setCodexFallback] = useState<{ ref: ConversationRef; thread: CodexThread }>();
  const [notification, setNotification] = useState<ConversationRef>();
  const [destination, setDestination] = useState<ConversationDestination>();
  const [draftTarget, setDraftTarget] = useState<{ gateway: string; provider: ProviderId }>();
  const selected = selection?.gateway === state.origin ? selection : null;
  const newChat = draftTarget?.gateway === state.origin ? draftTarget : undefined;
  const inChat = Boolean(selected || newChat);
  const usage = useLocalUsage(state.origin, connected, inChat);
  const list = useCodexThreads(connected, state.origin, inChat);
  const active = selected?.provider === 'codex'
    ? list.rows.find(row => row.id === selected.conversationId) ?? (sameConversation(codexFallback?.ref, selected) ? codexFallback?.thread : undefined)
      ?? { id: selected.conversationId, name: 'Codex 对话', updatedAt: 0, status: 'unknown' as const, awaitingInput: false }
    : undefined;
  // Large catalogs are paged explicitly from the drawer; do not scan every thread while idle.
  const channel = useCodexChannel(connected, active?.id ?? null, state.origin, connection.awaitingForegroundSync, state.connectionVersion);
  foregroundSync.current = channel.resumeForeground;
  const restarting = useGatewayRestart(channel, state.origin, connected);
  const outbox = useOutbox(state.origin, writesReady && !restarting, channel, state.connectionVersion);
  const ag = useAntigravityList(channel, state.origin, connected, inChat);
  const claude = useClaudeList(channel, state.origin, connected, inChat,
    selected?.provider === 'claude' || newChat?.provider === 'claude');
  const canCreateClaude = claude.status?.status === 'ready' && claude.status.capabilities.createConversation === true;
  const agQuota = useAntigravityAccountQuota(state.origin, connected && ag.status?.capabilities.history === true, ag.rows[0]?.id, inChat);
  const canCreateAntigravity = ag.status?.status === 'ready' && ag.status.capabilities.createConversation === true;
  const { quota, api: codexApi, readFailed: codexQuotaReadFailed } = useCodexQuota(channel, state.origin, connected);
  const models = useCodexModels(channel, active?.id ?? null, connected, { origin: state.origin, cwd: active?.cwd });
  const [version, setVersion] = useState<string>();
  useEffect(() => { void CapacitorApp.getInfo().then(info => setVersion(info.version)).catch(() => {}); }, []);

  useEffect(() => channel.subscribe(frame => {
    if (frame.type !== 'event' || !['thread/archived', 'thread/deleted'].includes(frame.method)) return;
    const id = (frame.params as { threadId?: string } | null)?.threadId;
    setSelection(previous => previous?.gateway === state.origin && previous?.provider === 'codex'
      && previous.conversationId === id ? null : previous);
  }), [channel, state.origin]);

  // Workbench display: status comes up at once but goes down slowly, and the last good lists,
  // quota and usage stay on screen (also across app restarts) while the link reconnects.
  const smoothDisplay = useLinkDisplay(state.phase);
  const display = smoothDisplay === 'connected' && !connected ? 'reconnecting' : smoothDisplay;
  const cacheKey = (name: string) => state.origin ? `agentrelay.workbench.v1:${state.origin}:${name}` : undefined;
  const codexRows = useSticky(list.rows, rows => rows.length > 0, connected, cacheKey('codex-rows'));
  const agStatus = useSticky(ag.status, status => Boolean(status?.capabilities.list), connected, cacheKey('ag-status'));
  const cachedAgRows = useSticky(ag.rows, rows => rows.length > 0, connected, cacheKey('ag-rows'));
  const agOffline = !connected || ag.phase === 'offline';
  const agRows = useMemo(
    () => ag.incompatible ? [] : agOffline ? cachedAgRows.map(downgradeAntigravityOfflineRow) : cachedAgRows,
    [ag.incompatible, agOffline, cachedAgRows],
  );
  const claudeRows = useSticky(claude.rows, rows => rows.length > 0, connected, cacheKey('claude-rows:' + claude.runtimeKey));
  // The same WSL runtime can sign into a different subscription. Only trust
  // its current status, never a previous account's workbench snapshot.
  const claudeQuota = claude.status?.quota;
  const codexQuotaKey = cacheKey('codex-quota');
  // A confirmed API account is an explicit empty value. Missing responses are only misses.
  const codexQuota = useSticky(codexApi ? null : quota,
    value => value === null || Boolean(value?.bars?.length && Number.isFinite(value.observedAt)), false, codexQuotaKey);
  const codexApiBilling = codexApi ?? (codexQuota === null);
  useEffect(() => {
    if (!codexApi || !codexQuotaKey) return;
    try { localStorage.removeItem(codexQuotaKey); } catch { /* Storage can be unavailable. */ }
  }, [codexApi, codexQuotaKey]);
  const agAccountQuota = useSticky(agQuota.quota,
    value => Boolean(value?.bars?.length && Number.isFinite(Date.parse(value.observedAt))), false, cacheKey('ag-quota'));
  const usageSummary = useSticky(usage.summary, summary => Boolean(summary), connected, cacheKey('usage'));
  const shownUsage = useMemo(() => usageSummary === usage.summary ? usage
    : { ...usage, summary: usageSummary, days: usageDays(usageSummary) }, [usage, usageSummary]);

  const threads = useMemo(() => !state.origin ? [] : [
    ...codexRows.map(row => threadModel(row, state.origin!)),
    ...agRows.map(row => antigravityRow(row, state.origin!)),
    ...claudeRows.map(row => claudeRow(row, state.origin!)),
  ].sort((a,b) => b.updatedAt - a.updatedAt), [codexRows, agRows, claudeRows, state.origin]);
  const link = { ...linkFrom(state), display, restarting, syncing: connected && connection.awaitingForegroundSync };
  const activity = countAgentActivity(threads);
  const antigravityActivity = reconcileAgentActivity(activity.antigravity, ag.overview, {
    incomplete: ag.more || ag.indexing,
    baseline: ag.overviewBaseline,
    loadedCount: agRows.length,
    preferLoaded: ag.overviewPreferLoaded,
  });
  const codexPhase = channel.bridgeStatus() ?? (list.loaded ? 'ready' : 'checking');
  const availability = computeAgentAvailability(display, {
    codexRows,
    agRows,
    claudeRows,
    agIncompatible: ag.incompatible,
    agCanList: Boolean(agStatus?.capabilities.list),
    claudeCanList: Boolean(claude.status?.capabilities.list),
  });
  const agents: AgentCardModel[] = [
    { id: 'codex', name: 'Codex', link: { state: codexPhase }, activity: activity.codex,
      available: availability.codex,
      quota: codexQuota?.bars, quotaObservedAt: codexQuota?.observedAt, quotaReadFailed: codexQuotaReadFailed,
      note: codexQuota?.bars.length ? undefined : codexApiBilling ? '按 API 计费' : '额度暂不可用' },
    { id: 'antigravity', name: 'Antigravity',
      available: availability.antigravity,
      link: ag.phase === 'error' ? { state: 'checking', label: '正在重试读取' }
        : ag.phase === 'old-gateway' ? { state: 'incompatible' }
        : ag.phase === 'unconfigured' ? { state: 'disabled', label: '项目未启用' }
        : { state: ag.indexing ? 'discovering' : ag.phase === 'disconnected' ? 'checking' : ag.phase },
      activity: antigravityActivity,
      quota: agAccountQuota?.bars, quotaObservedAt: agAccountQuota ? Date.parse(agAccountQuota.observedAt) : undefined,
      quotaReadFailed: agQuota.readFailed,
      note: agQuota.loading ? '正在读取额度…' : '额度暂不可用' },
    { id: 'claude', name: 'Claude Code',
      available: availability.claude,
      link: claude.phase === 'error' ? { state: 'checking', label: '正在重试读取' }
        : claude.phase === 'offline' ? claudeOfflineLink(claude.status?.message)
        : claude.phase === 'old-gateway' ? { state: 'incompatible' }
        : claude.phase === 'unconfigured' ? { state: 'disabled', label: '请在电脑启用' }
        : { state: claude.phase, label: claude.phase === 'ready' ? claude.status?.runtime?.kind === 'wsl' ? 'WSL 已就绪' : '已就绪' : undefined },
      activity: activity.claude,
      claudeQuota, quotaReadFailed: claude.quotaReadFailed,
      note: claude.status?.status !== 'ready' ? claude.status?.message : undefined },
  ];

  // Android back button → let the UI close the drawer / settings / chat first.
  useEffect(() => {
    const handle = CapacitorApp.addListener('backButton', () => {
      const detail: BackEventDetail = { handled: false };
      window.dispatchEvent(new CustomEvent<BackEventDetail>('dd-back', { detail }));
      if (!detail.handled) void CapacitorApp.minimizeApp().catch(() => {});
    });
    return () => { void handle.then(h => h.remove()).catch(() => {}); };
  }, []);

  const select = useCallback((ref: ConversationRef | null) => {
    if (!ref || ref.gateway === state.origin) {
      setDraftTarget(undefined);
      setSelection(ref);
    }
  }, [state.origin]);

  useEffect(() => {
    let active = true;
    const receive = ({ url }: { url: string }) => {
      if (!active) return;
      const target = parseConversationLink(url);
      if (target) setDestination(target);
    };
    const listener = CapacitorApp.addListener('appUrlOpen', receive);
    void listener.then(() => CapacitorApp.getLaunchUrl()).then(result => {
      if (result?.url) receive(result);
    }).catch(() => {});
    return () => { active = false; void listener.then(handle => handle.remove()).catch(() => {}); };
  }, []);
  useEffect(() => {
    if (!destination || !connected || !state.origin) return;
    const focus = resolveConversationLink(destination, state.origin, state.linkOrigins);
    if (focus) { select(focus); window.dispatchEvent(new Event('agentrelay-open-conversation')); }
    setDestination(undefined);
  }, [connected, destination, select, state.origin, state.linkOrigins]);

  useEffect(() => {
    let pending = true;
    const receive = () => { void backgroundNotifications.consumeNotificationTarget().then(({ target }) => {
      if (pending && target) setNotification(target);
    }).catch(() => {}); };
    const listener = backgroundNotifications.addListener('notificationTarget', receive);
    void listener.then(receive).catch(() => {});
    return () => { pending = false; void listener.then(handle => handle.remove()).catch(() => {}); };
  }, []);
  useEffect(() => {
    if (!notification || !connected || !state.origin) return;
    if (notification.gateway === state.origin) { select(notification); window.dispatchEvent(new Event('agentrelay-open-conversation')); }
    setNotification(undefined);
  }, [connected, notification, select, state.origin]);

  const newThread = (provider: ProviderId) => {
    if (!writesReady || !state.origin) return;
    if (provider === 'antigravity' && !canCreateAntigravity || provider === 'claude' && !canCreateClaude) return;
    setSelection(null);
    setDraftTarget({ gateway: state.origin, provider });
  };

  const ui = (chat?: ChatModel, chatActions?: ChatActions, chatIntro?: ReactNode) => {
    if (chat && chatActions && !chatIntro && chat.thread.ref.provider !== 'claude' && state.origin === chat.thread.ref.gateway) {
      ({ chat, actions: chatActions } = withChatDelivery(chat, chatActions, outbox, writesReady && !restarting));
    }
    if (chat && state.accessNotice && !chat.uncertain) {
      const text = accessNoticeText(state.accessNotice);
      chat = chat.error ? { ...chat, error: text + ' ' + chat.error } : { ...chat, notice: text };
    }
    return <DeskDuoUI butler={butler} butlerReady={writesReady && !restarting && !newChat}
    link={link} agents={agents} threads={threads} usage={shownUsage} usageOrigin={connected ? state.origin : undefined}
    threadsLoading={list.loading || ag.loading || claude.loading}
    antigravityIndexing={ag.indexing}
    providerLists={{
      codex: { loading: list.loading, more: list.more, loadMore: () => { void list.loadMore(); } },
      antigravity: { loading: ag.loading, more: ag.more, loadMore: ag.loadMore },
      claude: { loading: claude.loading, more: claude.more, loadMore: claude.loadMore },
    }}
    hasMoreThreads={list.more || ag.more || claude.more} onLoadMoreThreads={() => { void list.loadMore(); ag.loadMore(); claude.loadMore(); }}
    onRefreshThreads={() => { void list.refresh(); ag.refresh(); claude.refresh(); }}
    selected={newChat ? { gateway: newChat.gateway, provider: newChat.provider, conversationId: chat?.thread.id ?? newChatId } : selected} onSelect={select}
    chat={chat} chatActions={chatActions} chatIntro={chatIntro}
    pairing={{ busy: connection.busy, message: connection.message, scan: () => void connection.scan(), paste: text => void connection.pair(text) }}
    settings={{ busy: connection.busy, reconnect: () => void connection.connect(), rePair: () => void connection.scan(), probeLanAddress: connection.probeLanAddress, pendingCount: outbox.length,
      setRouteMode: connection.setRouteMode,
      forget: async () => {
        const next = await connection.forget();
        if (next?.phase === 'unpaired') { select(null); setDestination(undefined); setNotification(undefined); }
      }, connectionMessage: connection.message, version, background, antigravityStatus: ag.statusLabel, claudeStatus: claude.statusLabel }}
    onNewThread={connected && !newChat ? () => newThread('codex') : undefined}
    onNewAntigravityThread={connected && !newChat && canCreateAntigravity ? () => newThread('antigravity') : undefined}
    onNewClaudeThread={connected && !newChat && canCreateClaude ? () => newThread('claude') : undefined}
    />;
  };

  if (newChat) {
    const origin = newChat.gateway;
    if (newChat.provider === 'claude' && claude.scope) return <NewClaudeConversation
      key={JSON.stringify([origin, claude.scope])} origin={origin} scope={claude.scope} connected={writesReady}
      canCreate={canCreateClaude} models={claude.models} effortSupported={claude.effortSupported} runtime={claude.status?.runtime} channel={channel} onSent={conversationId => {
        select({ gateway: origin, provider: 'claude', conversationId, scope: claude.scope }); claude.refresh();
      }}>{ui}</NewClaudeConversation>;
    if (newChat.provider === 'claude') return ui();
    if (newChat.provider === 'antigravity') return <NewAntigravityConversation key={origin}
      origin={origin} connected={writesReady} canCreate={canCreateAntigravity} conversations={ag.rows} channel={channel} onSent={conversationId => {
        select({ gateway: origin, provider: 'antigravity', conversationId });
        ag.refresh();
      }}>{ui}</NewAntigravityConversation>;
    return <NewConversation key={origin} origin={origin} rows={list.rows} connected={writesReady} channel={channel}
      onSent={thread => {
        const ref = { gateway: origin, provider: 'codex' as const, conversationId: thread.id };
        setCodexFallback({ ref, thread }); select(ref); void list.refresh();
      }}>
      {ui}
    </NewConversation>;
  }
  if (!selected) return ui();
  const model = threads.find(t => sameConversation(t.ref, selected));
  const key = conversationKey(selected);
  if (selected.provider === 'claude') {
    const scope = claude.scope ?? selected.scope;
    if (!scope) return ui();
    const ref = { ...selected, scope };
    const row = threads.find(t => sameConversation(t.ref, ref));
    return <ClaudeView key={conversationKey(ref)} refId={ref}
      thread={row ?? { id: ref.conversationId, agent: 'claude', ref, title: 'Claude 对话', updatedAt: 0, state: 'unknown' }}
      connected={connected} writable={writesReady} status={claude.status} models={claude.models}
      effortSupported={claude.effortSupported} channel={channel}>{ui}</ClaudeView>;
  }
  if (selected.provider === 'antigravity') return <AntigravityView key={key} refId={selected}
    thread={model ?? { id: selected.conversationId, agent: 'antigravity', ref: selected, title: 'Antigravity 对话', updatedAt: 0, state: 'unknown' }}
    connected={connected} status={ag.status} channel={channel}>{ui}</AntigravityView>;
  if (!active) return ui();
  return <Conversation key={key} thread={active} model={model ?? threadModel(active, selected.gateway)} channel={channel}
    connected={connected} writable={true} writesReady={writesReady}
    origin={state.origin} settings={models} questionCount={list.questionCounts ? list.questionCounts[active.id] ?? 0 : undefined}>
    {(chat, actions) => ui(chat, actions)}
  </Conversation>;
}
