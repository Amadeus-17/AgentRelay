import { notificationComputer } from '../computers';
// Connects the DeskDuo UI to the real data hooks (gateway, thread list, conversation).
import { useAppUpdate } from '../app-update';
import { App as CapacitorApp } from '@capacitor/app';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useGateway, useVisibleNotificationConversation, type GatewayState } from '../gateway';
import { useGatewayRestart } from '../gateway-restart';
import { useCodexThreads, type CodexThread } from '../codex-threads';
import { useBackgroundNotifications } from '../background-notifications';
import { useCodexQuota } from '../codex-quota';
import { activitySummary } from '../codex-activity-summary';
import { parseQuestionReplies, questionItemId } from '../../../gateway/src/shared/async-user-input';
import type { questionStates } from '../codex-async-questions';
import { useCodexCommands } from '../codex-commands';
import { useCodexModels } from '../codex-models';
import { useCodexChannel, type CodexChannel } from '../codex-channel';
import { useCodexConversation, type CodexMessage, type CodexRequestCard } from '../codex-conversation';
import { chatgptRow, useChatGptList } from '../chatgpt';
import { ChatGptView, NewChatGpt } from './ChatGptView';
import { claudeRow, useClaudeList } from '../claude';
import { ClaudeView, NewClaude } from './ClaudeView';
import { DeskDuoUI, type BackEventDetail } from './DeskDuoUI';
import { NewConversation, newChatId } from './NewConversation';
import { NewAntigravityConversation } from './NewAntigravityConversation';
import { totalRunning, sideThreadFor } from '../antigravity-side-pane';
import { antigravityRow, useAntigravityConversation, useAntigravityList } from '../antigravity';
import { useAntigravityAccountQuota } from '../antigravity-quota';
import { useLocalUsage, usageDays } from '../local-usage';
import { useLinkDisplay, useSticky } from './sticky-status';
import { conversationKey, sameConversation, type ConversationRef, type ProviderId } from '../conversation-ref';
import { parseConversationLink, resolveConversationLink, type ConversationDestination } from '../conversation-link';
import { backgroundNotifications } from '../background-notifications';
import type {
  AgentCardModel, ChatActions, ChatMessageModel, ChatModel, LinkInfo, PendingRequestModel, ThreadSummaryModel,
} from './types';

function linkFrom(state: GatewayState): LinkInfo {
  let via: string | undefined;
  if (state.origin) {
    try {
      const host = new URL(state.origin).hostname;
      via = host.endsWith('.ts.net') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ? 'Tailscale' : state.origin.startsWith('https://') ? '云服务器中继' : '局域网';
    } catch { via = undefined; }
  }
  return { phase: state.phase, computer: state.name, via };
}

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

function messageModels(messages: CodexMessage[], activeTurn: string | null, questions: ReturnType<typeof questionStates>): ChatMessageModel[] {
  const lastAssistant = activeTurn ? [...messages].reverse().find(m => m.kind === 'assistant' && m.turnId === activeTurn)?.key : undefined;
  return messages.map(message => {
    const at = message.startedAtMs ?? message.completedAtMs;
    const meta = { turnId: message.turnId, status: message.activity?.status ??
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
    const replies = message.kind === 'user' ? parseQuestionReplies(message.text) : [];
    const questionHistory = questions.history.get(message.key);
    return { ...meta, key: message.key, kind: message.kind, text: replies.length ? replies.map(q => '已回答 · ' + q.answer).join('\n') : message.text,
      ...(questionHistory ? { questionHistory: { groupId: questionItemId(message.itemId, -1), questions: questionHistory } } : {}),
      liveBody: message.liveBody, images: message.images, ...(at ? { at } : {}),
      ...(message.key === lastAssistant && !message.completed ? { streaming: true } : {}) };
  });
}

function requestModel(card: CodexRequestCard): PendingRequestModel {
  const kind = card.kind === 'files' ? 'file'
    : card.kind === 'optionPicker' ? 'question'
    : card.kind === 'permissions' || card.kind === 'elicitation' || card.kind === 'desktop' ? 'permission'
    : card.kind;
  return { id: card.requestId, kind, title: card.title, detail: card.detail };
}

/** Holds the conversation hook for one thread; remounted (keyed) whenever the thread changes. */
function Conversation({ thread, model, channel, connected, writable, origin, settings, questionCount, children }: {
  thread: CodexThread;
  model: ThreadSummaryModel;
  channel: CodexChannel;
  connected: boolean;
  writable: boolean;
  questionCount?: number;
  origin?: string;
  settings: ReturnType<typeof useCodexModels>;
  children: (chat: ChatModel, actions: ChatActions) => ReactNode;
}) {
  const commands = useCodexCommands(channel, connected, thread.cwd);
  const conv = useCodexConversation(thread, channel, connected, { writable, origin, nextTurnSettings: settings.turnOverrides, pendingQuestionCount: questionCount });
  const runningSince = useMemo(() => {
    if (!conv.turnId) return undefined;
    const first = conv.messages.find(m => m.turnId === conv.turnId && m.startedAtMs);
    return first?.startedAtMs;
  }, [conv.messages, conv.turnId]);

  const chat: ChatModel = {
    commands,
    thread: { ...model, state: conv.requests.length || conv.asyncQuestions.pending.length ? 'waiting' : conv.running ? 'running' : model.state === 'running' ? 'idle' : model.state },
    messages: useMemo(() => {
      const server = messageModels(conv.messages, conv.turnId, conv.asyncQuestions);
      return conv.localBubbles.length ? [...server, ...conv.localBubbles] : server;
    }, [conv.messages, conv.turnId, conv.asyncQuestions, conv.localBubbles]),
    asyncQuestions: conv.asyncQuestions.pending,
    running: conv.running, queuedMessages: conv.queuedMessages,
    runningSince,
    hasOlder: conv.hasOlder,
    loadingOlder: conv.loading && conv.loaded,
    loading: conv.loading && !conv.loaded,
    requests: conv.requestCards.map(requestModel),
    model: settings.modelLabel,
    effort: settings.effortLabel,
    modelSettings: settings,
    permissionSettings: { ...settings.permissionSettings, disabled: settings.permissionSettings.disabled ||
      !writable || thread.status !== 'idle' || thread.awaitingInput || !!conv.asyncQuestions.pending.length },
    nativeRequests: conv.requests,
    contextUsage: conv.contextUsage, tokensPerSecond: conv.tokensPerSecond,
    uncertain: conv.uncertain,
    working: conv.working, sendFailed: Boolean(conv.actionError),
    externalEcho: true,
    ready: connected && conv.loaded,
    capabilities: { send: writable, queue: writable, steer: writable, stop: writable, approve: writable },
    error: conv.error || conv.actionError || undefined,
    notice: conv.actionNotice || (conv.uncertain ? '上次操作的结果还没确认，草稿已保留，请先在电脑上核对。' : undefined),
    draft: conv.draft,
    draftImages: conv.draftImages,
    imageOrigin: origin,
  };
  const actions: ChatActions = {
    refresh: () => { void conv.refresh(); },
    loadOlder: () => { void conv.loadOlder(); },
    send: async (text, mode, queueImageIds) => { await conv.send(text, mode, queueImageIds); return mode === 'queue'; },
    ...(writable && connected && {
      interruptAndSend: conv.interruptAndSend,
      editQueuedMessage: conv.editQueuedMessage, deleteQueuedMessage: conv.deleteQueuedMessage,
      reorderQueuedMessages: conv.reorderQueuedMessages,
    }),
    stop: () => { void conv.stop(); },
    answer: (id, allow) => { conv.answer(id, allow ? 'accept' : 'decline').catch(failure => conv.reportActionError(failure)); },
    draftChanged: text => conv.setDraft(text),
    addImages: conv.addImages,
    removeImage: conv.removeImage,
    acknowledgeDraft: clearDraft => conv.acknowledgeDraft(clearDraft),
    respond: conv.answer,
    answerAsyncQuestion: conv.answerAsyncQuestion,
    skipAsyncQuestion: conv.skipAsyncQuestion,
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

export function RealApp() {
  const connection = useGateway();
  const [notification, setNotification] = useState<ConversationRef & { computerId?: string }>();
  const { state, busy } = connection;
  useEffect(() => {
    let pending = true;
    const receive = () => { void backgroundNotifications.consumeNotificationTarget().then(({ target }) => {
      if (pending && target) setNotification(target);
    }).catch(() => {}); };
    const listener = backgroundNotifications.addListener('notificationTarget', receive);
    void listener.then(receive).catch(() => {});
    return () => { pending = false; void listener.then(handle => handle.remove()).catch(() => {}); };
  }, []);
  const attempted = useRef<ConversationRef | undefined>(undefined);
  useEffect(() => {
    if (!notification || busy || state.phase === 'restoring') return;
    const target = notificationComputer(state.computers, notification);
    if (!target) { setNotification(undefined); return; }
    if (target.id !== state.computerId && attempted.current !== notification) {
      attempted.current = notification;
      void connection.switchComputer(target.id);
    }
  }, [notification, state, busy]);
  return <ComputerWorkspace key={state.connectionVersion ?? 0} connection={connection}
    notification={notification && notificationComputer(state.computers, notification)?.id === state.computerId ? notification : undefined}
    consumed={() => setNotification(undefined)} />;
}

function ComputerWorkspace({ connection, notification, consumed }: {
  connection: ReturnType<typeof useGateway>; notification?: ConversationRef; consumed(): void;
}) {
  const { state } = connection;
  const connected = state.phase === 'connected';
  const update = useAppUpdate(connected, state.origin);
  const usage = useLocalUsage(state.origin, connected);
  const list = useCodexThreads(connected, state.origin);
  const [selection, setSelection] = useState<ConversationRef | null>(null);
  const [codexFallback, setCodexFallback] = useState<{ ref: ConversationRef; thread: CodexThread }>();
  const [destination, setDestination] = useState<ConversationDestination>();
  const [draftTarget, setDraftTarget] = useState<{ gateway: string; provider: ProviderId; entry: number }>();
  // New-conversation receipts can switch views before the composer sees its cleared draft.
  const firstVoice = useRef<{ entry: number; confirm: () => void } | undefined>(undefined);
  useEffect(() => { firstVoice.current = undefined; }, [draftTarget, state.origin]);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const selected = selection?.gateway === state.origin ? selection : null;
  const active = selected?.provider === 'codex'
    ? list.rows.find(row => row.id === selected.conversationId) ?? (sameConversation(codexFallback?.ref, selected) ? codexFallback?.thread : undefined)
      ?? { id: selected.conversationId, name: 'Codex 对话', updatedAt: 0, status: 'unknown' as const, awaitingInput: false }
    : undefined;
  const newChat = draftTarget?.gateway === state.origin ? draftTarget : undefined;
  const visibleConversation = !newChat && !overlayOpen && state.phase !== 'unpaired' ? selected : null;
  useVisibleNotificationConversation(visibleConversation);
  // Fill in workspace totals without holding up the first page or conversation reads.
  const { next, loading, error: listError, loadMore } = list;
  useEffect(() => {
    if (!connected || active || !next || loading || listError) return;
    const handle = window.setTimeout(() => { if (!document.hidden) void loadMore(); }, 600);
    return () => window.clearTimeout(handle);
  }, [active, connected, next, loading, listError, loadMore]);
  const channel = useCodexChannel(connected, active?.id ?? null, state.origin);
  const restarting = useGatewayRestart(channel, state.origin, connected);
  const ag = useAntigravityList(channel, state.origin, connected);
  const chatgpt = useChatGptList(channel, state.origin, connected);
  const claude = useClaudeList(channel, state.origin, connected);
  const claudeRows = claude.rows;
  const agQuota = useAntigravityAccountQuota(state.origin, connected && ag.status?.capabilities.history === true, ag.rows[0]?.id);
  const canCreateAntigravity = ag.status?.status === 'ready' && ag.status.capabilities.createConversation === true;
  const { quota, note: quotaNote } = useCodexQuota(channel, state.origin, connected);
  const models = useCodexModels(channel, active?.id ?? null, connected, { origin: state.origin, cwd: active?.cwd });
  const background = useBackgroundNotifications();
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
  const display = useLinkDisplay(state.phase);
  const cacheKey = (name: string) => state.origin ? `agentrelay.workbench.v1:${state.origin}:${name}` : undefined;
  const codexRows = useSticky(list.rows, rows => rows.length > 0, connected, cacheKey('codex-rows'));
  const agStatus = useSticky(ag.status, status => Boolean(status?.capabilities.list), connected, cacheKey('ag-status'));
  const agRows = useSticky(ag.rows, rows => rows.length > 0, connected, cacheKey('ag-rows'));
  const codexQuota = useSticky(quota, bars => Boolean(bars?.length), connected, cacheKey('codex-quota'));
  const agBars = useSticky(agQuota.quota?.bars, bars => Boolean(bars?.length), connected, cacheKey('ag-quota'));
  const claudeBars = useSticky(claude.status?.quota?.bars, bars => Boolean(bars?.length), connected, cacheKey('claude-quota'));
  const usageSummary = useSticky(usage.summary, summary => Boolean(summary), connected, cacheKey('usage'));
  const shownUsage = useMemo(() => usageSummary === usage.summary ? usage
    : { ...usage, summary: usageSummary, days: usageDays(usageSummary) }, [usage, usageSummary]);

  const threads = useMemo(() => !state.origin ? [] : [
    ...codexRows.map(row => threadModel(row, state.origin!)),
    ...chatgpt.rows.map(row => chatgptRow(row, state.origin!)),
    ...claudeRows.map(row => claudeRow(row, state.origin!)),
    ...agRows.map(row => antigravityRow(row, state.origin!)),
  ].sort((a,b) => b.updatedAt - a.updatedAt), [codexRows, agRows, chatgpt.rows, claudeRows, state.origin]);
  const link = { ...linkFrom(state), display, restarting };
  const linkLabel = display === 'reconnecting' ? '重新连接中' : display === 'connecting' ? '连接中' : undefined;
  const agRunning = totalRunning(agRows, ag.status?.runningCount);
  const agents: AgentCardModel[] = [
    { id: 'codex', name: 'Codex', statusLabel: linkLabel,
      available: display === 'connected' || display === 'reconnecting' || (display === 'connecting' && codexRows.length > 0),
      running: threads.filter(t => t.agent === 'codex' && (t.state === 'running' || t.state === 'waiting')).length,
      quota: codexQuota, note: codexQuota?.length ? undefined : quotaNote },
    { id: 'antigravity', name: 'Antigravity', available: Boolean(agStatus?.capabilities.list),
      statusLabel: linkLabel ?? (ag.indexing ? '正在发现对话'
        : agRunning ? '运行中'
        : ag.status?.status === 'ready' ? ag.statusLabel
        // A status check is in flight or briefly failed: keep the last known good state for now.
        : agStatus?.status === 'ready' ? '已连接' : ag.statusLabel),
      running: agRunning,
      quota: agBars,
      note: agQuota.loading ? '正在读取额度…' : '额度暂不可用' },
    { id: 'claude', name: 'Claude', quota: claudeBars, available: !!claude.status?.capabilities.list,
      statusLabel: linkLabel ?? (claude.status?.capabilities.list ? 'Claude Code' : '未连接'),
      running: claudeRows.filter(row => row.status === 'running' || row.status === 'waiting').length,
      note: claudeBars?.length ? undefined : '额度暂不可用' },
    { id: 'chatgpt', name: 'ChatGPT', available: !!chatgpt.status?.capabilities.list,
      statusLabel: linkLabel ?? (chatgpt.status?.capabilities.list ? chatgpt.status.currentModel || '已连接' : '未连接'),
      running: chatgpt.rows.filter(row => row.status === 'running').length },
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
    const focus = resolveConversationLink(destination, state.origin);
    if (focus) select(focus);
    setDestination(undefined);
  }, [connected, destination, select, state.origin]);

  useEffect(() => {
    if (!notification || !connected || notification.gateway !== state.origin) return;
    select(notification);
    consumed();
  }, [connected, notification, select, state.origin]);

  const newThread = (provider: ProviderId) => {
    if (!connected || !state.origin) return;
    if (provider === 'antigravity' && !canCreateAntigravity) return;
    setSelection(null);
    setDraftTarget({ gateway: state.origin, provider, entry: Date.now() });
  };

  const ui = (chat?: ChatModel, chatActions?: ChatActions, chatIntro?: ReactNode) => <DeskDuoUI update={update}
    link={link} agents={agents} threads={threads} usage={shownUsage} usageOrigin={connected ? state.origin : undefined}
    threadsLoading={list.loading || ag.loading || claude.loading || chatgpt.loading} threadsError={list.error || ag.error || claude.error || undefined}
    antigravityIndexing={ag.indexing}
    providerLists={{
      codex: { loading: list.loading, more: list.more, loadMore: () => { void list.loadMore(); } },
      claude, chatgpt,
      antigravity: { loading: ag.loading, more: ag.more, loadMore: ag.loadMore },
    }}
    hasMoreThreads={list.more || ag.more || claude.more} onLoadMoreThreads={() => { void list.loadMore(); ag.loadMore(); claude.loadMore(); }}
    onRefreshThreads={() => { void list.refresh(); ag.refresh(); claude.refresh(); chatgpt.refresh(); }}
    selected={newChat ? { gateway: newChat.gateway, provider: newChat.provider, conversationId: chat?.thread.id ?? newChatId } : selected} onSelect={select}
    chat={chat} chatActions={newChat && chatActions ? { ...chatActions, firstSendFeedback: confirm => {
      firstVoice.current = confirm ? { entry: newChat.entry, confirm } : undefined;
    } } : chatActions} chatIntro={chatIntro}
    pairing={{ busy: connection.busy, message: connection.message, scan: () => void connection.scan(), paste: text => void connection.pair(text) }}
    settings={{ computers: connection, busy: connection.busy, reconnect: () => void connection.connect(), forget: () => { select(null); setDestination(undefined); void connection.forget(); }, version, background, antigravityStatus: ag.statusLabel, gatewayOrigin: state.origin }}
    onNewThread={connected ? () => newThread('codex') : undefined}
    onNewChatGptThread={connected && !!chatgpt.status?.capabilities.createConversation ? () => newThread('chatgpt') : undefined}
    onNewClaudeThread={connected && !!claude.status?.projects.length ? () => newThread('claude') : undefined}
    onNewAntigravityThread={connected && canCreateAntigravity ? () => newThread('antigravity') : undefined}
    onOverlayChange={setOverlayOpen}
  />;

  if (newChat) {
    const origin = newChat.gateway;
    function confirmVoice() {
      const pending = firstVoice.current;
      if (pending && pending.entry === newChat?.entry) {
        firstVoice.current = undefined;
        pending.confirm();
      }
    }
    if (newChat.provider === 'chatgpt') return <NewChatGpt key={origin + ':' + newChat.entry} origin={origin} status={chatgpt.status}
      onSent={conversationId => { confirmVoice(); select({ gateway: origin, provider: 'chatgpt', conversationId }); chatgpt.refresh(); }}>
      {ui}
    </NewChatGpt>;
    if (newChat.provider === 'claude') return <NewClaude key={origin + ':' + newChat.entry} origin={origin} status={claude.status}
      onSent={conversationId => { confirmVoice(); select({ gateway: origin, provider: 'claude', conversationId }); claude.refresh(); }}>
      {ui}
    </NewClaude>;
    if (newChat.provider === 'antigravity') return <NewAntigravityConversation key={origin + ':' + newChat.entry}
      origin={origin} connected={connected} canCreate={canCreateAntigravity} models={ag.status?.models} commands={ag.status?.commands} channel={channel} onSent={conversationId => {
        confirmVoice();
        select({ gateway: origin, provider: 'antigravity', conversationId });
        ag.refresh();
      }}>{ui}</NewAntigravityConversation>;
    return <NewConversation key={origin + ':' + newChat.entry} origin={origin} rows={list.rows} connected={connected} channel={channel}
      onSent={thread => {
        confirmVoice();
        const ref = { gateway: origin, provider: 'codex' as const, conversationId: thread.id };
        setCodexFallback({ ref, thread }); select(ref); void list.refresh();
      }}>
      {ui}
    </NewConversation>;
  }
  if (!selected) return ui();
  const model = threads.find(t => sameConversation(t.ref, selected));
  const key = conversationKey(selected);
  if (selected.provider === 'chatgpt') return <ChatGptView key={key} channel={channel} status={chatgpt.status}
    thread={model ?? { id: selected.conversationId, agent: 'chatgpt', ref: selected, title: 'ChatGPT 对话', updatedAt: 0, state: 'unknown' }}>
    {ui}
  </ChatGptView>;
  if (selected.provider === 'claude') return <ClaudeView key={key}
    thread={model ?? { id: selected.conversationId, agent: 'claude', ref: selected, title: 'Claude 对话', updatedAt: 0, state: 'unknown' }}
    connected={connected} status={claude.status} channel={channel}>{ui}</ClaudeView>;
  if (selected.provider === 'antigravity') return <AntigravityView key={key} refId={selected}
    thread={model ?? sideThreadFor(threads, selected) ?? { id: selected.conversationId, agent: 'antigravity', ref: selected, title: 'Antigravity 对话', updatedAt: 0, state: 'unknown' }}
    connected={connected} status={ag.status} channel={channel}>{ui}</AntigravityView>;
  if (!active) return ui();
  return <Conversation key={key} thread={active} model={model ?? threadModel(active, selected.gateway)} channel={channel}
    connected={connected} writable={true}
    origin={state.origin} settings={models} questionCount={list.questionCounts ? list.questionCounts[active.id] ?? 0 : undefined}>
    {(chat, actions) => ui(chat, actions)}
  </Conversation>;
}
