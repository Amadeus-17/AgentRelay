import { tokenRate } from '../../gateway/src/shared/token-rate';
import { queuedDraft, replaceQueuedText, type QueuedSubmission } from '../../gateway/src/client/queued-messages';
import { useCallback, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import type { ServerMessage } from '../../gateway/src/shared/protocol';
import { isTaskThread } from '../../gateway/src/shared/thread-source';
import { readContextWindow, type ContextWindowUsage } from '../../gateway/src/shared/context-usage';
import type { CodexThread } from './codex-threads';
import { ChatActionError, type CodexChannel } from './codex-channel';
import { isCompactCommand } from './codex-commands';
import { openCodexDraft } from './codex-drafts';
import { echoBubbles } from './codex-echo';
import { discardDraftImages, imageTurnInput, importDraftImages, maxImages } from './codex-images';
import { CodexHistoryPagination } from './codex-history-pagination';
import { CodexRequests, requestCard, responseFor, type CodexRequestResponse } from './codex-requests';
import { CodexTimeline, type CodexMessage } from './codex-timeline';
import { gateway } from './gateway';
import { waitForInterrupt } from './interrupt';
import { AsyncQuestionIndex, questionStates, type MobileQuestionGroup } from './codex-async-questions';

export type { CodexActivity, CodexMessage } from './codex-timeline';
export type { CodexRequestCard, CodexRequestResponse } from './codex-requests';
export type ConversationChange = 'initial' | 'prepend' | 'live';
export type SendMode = 'idle' | 'queue' | 'steer';

export interface ConversationOptions {
  pendingQuestionCount?: number;
  writable?: boolean;
  origin?: string;
  beforeMessagesChange?: (change: ConversationChange) => void;
  nextTurnSettings?: { model?: string; effort?: string | null; serviceTierForTurn?: 'default' | 'priority' };
}

const liveDeltas = new Set([
  'item/agentMessage/delta', 'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta', 'item/commandExecution/outputDelta',
]);

type Snapshot = Extract<ServerMessage, { type: 'server.request.snapshot' }>;
interface RequestSession { requests: CodexRequests; epoch?: string }
const requestSessions = new WeakMap<CodexChannel, Map<string, RequestSession>>();

function conversationState(channel: CodexChannel, threadId: string, origin?: string) {
  const sessions = requestSessions.get(channel) ?? new Map<string, RequestSession>();
  requestSessions.set(channel, sessions);
  const scope = JSON.stringify([origin ?? '', threadId]);
  const requestSession = sessions.get(scope) ?? { requests: new CodexRequests(threadId) };
  sessions.set(scope, requestSession);
  return {
    queue: [] as QueuedSubmission[], queueVersion: 0,
    timeline: new CodexTimeline(threadId), requestSession,
    questions: new AsyncQuestionIndex(threadId),
    liveRate: undefined as { id: string; rate: number } | undefined,
    tokensPerSecond: undefined as number | undefined,
    contextUsage: undefined as ContextWindowUsage | undefined,
    draft: openCodexDraft(origin, threadId), snapshot: undefined as Snapshot | undefined,
    oldEpochs: new Set<string>(), messages: [] as CodexMessage[], details: new Map<string, Promise<void>>(),
    history: new CodexHistoryPagination(), readToken: null as symbol | null,
    loaded: false, loading: false, readAgain: false, error: '', actionError: '', actionNotice: '',
    flushFrame: 0, flushViaRaf: false, connection: null as symbol | null,
  };
}

const detailOf = (failure: unknown, fallback: string) => (failure as { message?: string } | undefined)?.message || fallback;

export function useCodexConversation(
  thread: Pick<CodexThread, 'id'>,
  channel: CodexChannel,
  connected: boolean,
  options: ConversationOptions = {},
) {
  const threadId = thread.id;
  const writable = options.writable === true;
  const state = useMemo(() => conversationState(channel, threadId, options.origin), [channel, threadId, options.origin]);
  const { timeline, requestSession, draft } = state;
  const context = { state, connected, writable, beforeChange: options.beforeMessagesChange, questionCount: options.pendingQuestionCount };
  const latest = useRef(context);
  latest.current = context;
  const [, render] = useReducer((version: number) => version + 1, 0);
  const saved = useSyncExternalStore(draft.subscribe, draft.get);
  const echoRows = useSyncExternalStore(draft.echoes.subscribe, draft.echoes.get);
  const localBubbles = useMemo(() => echoBubbles(echoRows), [echoRows]);

  const cancelScheduledFlush = useCallback(() => {
    if (!state.flushFrame) return;
    if (state.flushViaRaf && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(state.flushFrame);
    } else {
      window.clearTimeout(state.flushFrame);
    }
    state.flushFrame = 0;
    state.flushViaRaf = false;
  }, [state]);

  const publish = useCallback((change: ConversationChange) => {
    cancelScheduledFlush();
    if (latest.current.state !== state) return;
    latest.current.beforeChange?.(change);
    state.messages = timeline.messages();
    draft.echoes.reconcile(state.messages);
    render();
  }, [cancelScheduledFlush, draft.echoes, state, timeline]);

  const scheduleFlush = useCallback(() => {
    if (state.flushFrame) return;
    if (typeof window.requestAnimationFrame === 'function') {
      state.flushViaRaf = true;
      state.flushFrame = window.requestAnimationFrame(() => publish('live'));
    } else {
      state.flushViaRaf = false;
      state.flushFrame = window.setTimeout(() => publish('live'), 16);
    }
  }, [publish, state]);

  const read = useCallback(async (before?: string): Promise<void> => {
    if (!latest.current.connected || latest.current.state !== state || state.readToken
      || (before && !state.history.accepts(before))) return;
    const token = Symbol();
    const revision = timeline.turnRevision;
    const usageAtRead = state.contextUsage;
    state.readToken = token;
    state.loading = true;
    state.error = '';
    render();
    try {
      const page = await gateway.readHistory({ threadId, ...(before ? { before } : {}) });
      if (state.readToken !== token) return;
      if (!before) state.tokensPerSecond = recentTurnRate(page.turns ?? [], state.liveRate);
      const initial = !state.loaded;
      if (!before && page.contextUsage && state.contextUsage === usageAtRead) {
        state.contextUsage = readContextWindow({ last: { totalTokens: page.contextUsage.usedTokens },
          modelContextWindow: page.contextUsage.windowTokens });
      }
      if (!before && page.activeTurnId !== null && typeof page.activeTurnId !== 'string') {
        throw new Error('电脑返回的轮次数据格式无法识别。');
      }
      const keys = timeline.history(page.items, page.turns, page.activeTurnId, Boolean(before) || initial,
        before ? state.history.anchor : undefined);
      if (!before && Array.isArray(page.questionEntries) && page.questionEntries.length) {
        state.questions.history(page.questionEntries, false);
      }
      state.questions.history(page.items, Boolean(before));
      if (!before && revision === timeline.turnRevision) timeline.setActiveTurn(page.activeTurnId);
      state.history.accept(keys, before, typeof page.nextCursor === 'string' ? page.nextCursor : null, initial);
      state.loaded = true;
      if (page.continuationError) state.error = '部分较早的记录暂时无法读取。';
      publish(before ? 'prepend' : initial ? 'initial' : 'live');
    } catch (failure) {
      if (state.readToken === token) state.error = detailOf(failure, '暂时无法读取这条对话。');
    } finally {
      if (state.readToken === token) {
        state.readToken = null;
        state.loading = false;
        render();
        if (state.readAgain) {
          state.readAgain = false;
          void read();
        }
      }
    }
  }, [publish, state, threadId, timeline]);

  const refreshQueue = useCallback(async () => {
    const version = ++state.queueVersion;
    const rows: QueuedSubmission[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        const page: { data: QueuedSubmission[]; nextCursor?: string } = await channel.rpc('thread/queue/list',
          { threadId, limit: 100, ...(cursor ? { cursor } : {}) });
        if (version !== state.queueVersion || !state.connection) return;
        rows.push(...page.data);
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) return;
        if (cursor) seen.add(cursor);
      } while (cursor);
      state.queue = rows;
      render();
    } catch { /* Older gateways may not expose the queue. */ }
  }, [channel, state, threadId]);

  const updateInput = (id: string, input: QueuedSubmission['input']) =>
    channel.rpc('thread/queue/update', { threadId, queuedSubmissionId: id, input }, true);
  async function changeQueue(change: () => Promise<void>) {
    if (!writable || !connected || !state.connection) throw new Error('请重新连接电脑。');
    try { await change(); } finally { await refreshQueue(); }
  }

  useEffect(() => {
    if (!connected) {
      state.loading = false;
      render();
      return;
    }
    state.connection = Symbol();
    void refreshQueue();
    const { requests } = requestSession;
    const refreshHistory = () => {
      if (state.readToken) state.readAgain = true;
      else void read();
    };
    const unsubscribe = channel.subscribe(message => {
      if (latest.current.state !== state) return;
      const delta = message.type === 'event' && liveDeltas.has(message.method);
      if (message.type !== 'event' && state.flushFrame) publish('live');
      let requestsChanged = false;
      if (message.epoch && message.epoch !== requestSession.epoch) {
        if (state.oldEpochs.has(message.epoch)) return;
        if (requestSession.epoch) {
          state.oldEpochs.add(requestSession.epoch);
          // The bridge can restart without replacing the socket. Invalidate in-flight writes,
          // including the second half of an interrupt-and-send.
          state.connection = Symbol();
          timeline.resetSequence();
          requests.reset();
          if (message.type === 'sync.ready' && state.snapshot) requests.apply(state.snapshot);
          requestsChanged = true;
        }
        requestSession.epoch = message.epoch;
      }
      if (message.type === 'server.request.snapshot') state.snapshot = message;
      if (requests.apply(message) || requestsChanged) render();
      if (message.type === 'sync.ready' || message.type === 'bridge.status' && message.status === 'ready' ||
        message.type === 'event' && ['turn/completed', 'turn/started', 'thread/queue/changed'].includes(message.method) &&
        (message.params as { threadId?: string })?.threadId === threadId) void refreshQueue();
      if (message.type === 'sync.ready' && !message.resumed) refreshHistory();
      if (message.type === 'bridge.status' && message.status === 'ready' && message.epoch) refreshHistory();
      if (message.type === 'event' && message.method === 'thread/tokenUsage/updated') {
        if (state.flushFrame) publish('live');
        const params = message.params as { threadId?: string; tokenUsage?: unknown } | null;
        const usage = params?.threadId === threadId ? readContextWindow(params.tokenUsage) : undefined;
        if (usage) { state.contextUsage = usage; render(); }
        return;
      }
      if (message.type !== 'event') return;
      if (message.method === 'turn/completed') {
        const params = message.params as { threadId?: string; turn?: { id?: string } };
        if (params?.threadId === threadId && params.turn?.id) {
          const rate = recentTurnRate([params.turn]);
          state.liveRate = rate === undefined ? undefined : { id: params.turn.id, rate };
          state.tokensPerSecond = rate;
          render();
        }
      }
      const beforeQuestions = state.questions.revision;
      state.questions.event(message);
      const timelineChanged = timeline.event(message, state.loaded && channel.isLive(threadId));
      if (!timelineChanged && beforeQuestions === state.questions.revision && (delta || !state.flushFrame)) return;
      // The timeline buffers ordered deltas until we publish a new React snapshot.
      if (!delta) publish('live');
      else scheduleFlush();
      if (message.method === 'turn/completed' && state.loaded) refreshHistory();
    });
    void read();
    return () => {
      unsubscribe();
      if (state.flushFrame) publish('live');
      cancelScheduledFlush();
      state.connection = null;
      state.readToken = null;
      state.readAgain = false;
      state.snapshot = undefined;
    };
  }, [cancelScheduledFlush, channel, connected, publish, read, requestSession, scheduleFlush, state, timeline]);

  const loadActivityDetails = async (message: CodexMessage) => {
    if (!timeline.needsDetails(message)) return;
    if (!latest.current.connected || latest.current.state !== state) throw new Error('等待网关重新连接。');
    const prior = state.details.get(message.key);
    if (prior) return prior;
    const connection = state.connection;
    const load = gateway.readHistoryItem({ threadId, turnId: message.turnId, itemId: message.itemId })
      .then(result => {
        if (latest.current.state !== state || connection !== state.connection) return;
        timeline.detail(message, result.data);
        publish('live');
      }).finally(() => state.details.delete(message.key));
    state.details.set(message.key, load);
    return load;
  };

  const failAction = (message: string) => {
    state.actionError = message;
    render();
  };

  const questions = useMemo(() => questionStates(state.questions, options.pendingQuestionCount),
    [state, state.questions.revision, options.pendingQuestionCount]);
  const loadedQuestionCount = questions.pending.reduce((n, group) => n + group.questions.length, 0);
  const missingQuestions = loadedQuestionCount < (options.pendingQuestionCount ?? 0);
  const olderForQuestions = state.history.cursor;
  useEffect(() => {
    if (!connected || !state.loaded || !missingQuestions || !olderForQuestions) return;
    let alive = true;
    // Search the older pages without inserting them into the reader's visible timeline.
    void (async () => {
      let before: string | null = olderForQuestions;
      const seen = new Set<string>();
      while (alive && before && !seen.has(before)) {
        seen.add(before);
        const page = await gateway.readHistory({ threadId, before, limit: 100 });
        if (!alive || latest.current.state !== state) return;
        state.questions.history(page.items, true);
        const total = [...state.questions.groups.values()].reduce((n, group) => n + state.questions.pending(group).length, 0);
        if (total >= (latest.current.questionCount ?? 0)) break;
        before = page.nextCursor;
      }
      if (alive) render();
    })().catch(() => { /* The history pager can retry on reconnect or manual read. */ });
    return () => { alive = false; };
  }, [connected, state, state.loaded, missingQuestions, olderForQuestions, threadId, options.pendingQuestionCount]);

  const verifyActionContext = (connection: symbol | null) => {
    if (!connection || state.connection !== connection || !latest.current.connected
      || !latest.current.writable || latest.current.state !== state) {
      throw new ChatActionError('连接或对话已变化，操作没有发出。');
    }
  };

  const sameActiveTurn = async (expected: string | null, connection: symbol | null) => {
    verifyActionContext(connection);
    const revision = timeline.turnRevision;
    const fresh = await gateway.readHistory({ threadId, limit: 1 });
    verifyActionContext(connection);
    if (fresh.activeTurnId !== expected || timeline.activeTurnId !== expected) {
      if (revision === timeline.turnRevision && (fresh.activeTurnId === null || typeof fresh.activeTurnId === 'string')) {
        timeline.setActiveTurn(fresh.activeTurnId);
      }
      throw new ChatActionError('正在执行的轮次已变化，草稿已保留。');
    }
  };

  const visibleTurn = timeline.activeTurnId;
  const perform = async (textInput: string, mode: SendMode | 'stop' | 'interrupt', queueImageIds?: string[]) => {
    const attachments = (draft.get().images ?? []).filter(image => !queueImageIds || queueImageIds.includes(image.id));
    const start = mode === 'idle' || mode === 'interrupt';
    const compact = isCompactCommand(textInput, start ? 'idle' : mode, attachments.length);
    const textQueue = mode === 'queue' && !attachments.length;
    const reject = (message: string) => {
      if (mode === 'queue') throw new ChatActionError(message);
      failAction(message);
    };
    if (!writable || (mode !== 'stop' && !textInput.trim() && !attachments.length)) {
      if (mode === 'queue') throw new ChatActionError('暂时无法排队。');
      return;
    }
    if (!textQueue && draft.get().working) return reject('这条对话还有操作等待确认，请稍后查看。');
    if (draft.get().uncertain) return reject('上次操作的结果未确认，请先核对原对话。');
    const rawDraft = draft.get().text || textInput;
    // The composer already cleared queued text at tap time. Preserve later edits during FIFO dispatch.
    if (mode !== 'stop' && !queueImageIds) draft.edit(mode === 'queue' ? '' : rawDraft);
    if (!connected || !state.loaded) return reject('连接或对话尚未同步，草稿已保留。');
    const expected = timeline.activeTurnId;
    if ((mode === 'idle') !== (expected === null) || (mode === 'interrupt' && expected !== visibleTurn)) {
      return reject('正在执行的轮次已变化，草稿已保留。');
    }
    const operation = textQueue ? undefined : draft.begin(mode === 'stop' ? undefined : mode === 'queue' ? '' : rawDraft);
    if (!textQueue && !operation) return reject('请等待上次操作完成。');
    const connection = state.connection;
    const clientMessageId = crypto.randomUUID();
    const echo = mode !== 'stop' && mode !== 'queue' && !compact
      ? draft.echoes.begin({
          id: clientMessageId,
          mode: mode === 'interrupt' ? 'idle' : mode,
          text: textInput.trim(),
          images: attachments.length,
          turn: mode === 'interrupt' ? null : expected,
        })
      : undefined;
    state.actionError = '';
    state.actionNotice = '';
    try {
      verifyActionContext(connection);
      const input = mode === 'stop' || compact ? [] : await imageTurnInput(options.origin ?? '', threadId, textInput.trim(), attachments);
      verifyActionContext(connection);
      if (mode === 'interrupt') {
        await sameActiveTurn(expected, connection);
        verifyActionContext(connection);
        operation?.dispatched();
        state.actionNotice = '正在停止当前轮次，确认后发送…';
        render();
        let nextRead = Date.now() + 300;
        await waitForInterrupt(channel.rpc('turn/interrupt', { threadId, turnId: expected }, true), () => {
          verifyActionContext(connection);
          if (timeline.activeTurnId === null) return true;
          if (timeline.activeTurnId !== expected) throw new ChatActionError('已有新轮次开始，草稿已保留。');
          // Live completion normally arrives first. Coalesce fallback reads with existing history refreshes.
          if (!state.readToken && Date.now() >= nextRead) {
            nextRead = Date.now() + 750;
            void read();
          }
        });
        verifyActionContext(connection);
        state.actionNotice = '';
      }
      if (start) {
        const { thread: target } = await channel.rpc<{ thread?: { id?: string } & Parameters<typeof isTaskThread>[0] }>(
          'thread/resume', { threadId, excludeTurns: true },
        );
        if (target?.id !== threadId || !isTaskThread(target)) {
          throw new ChatActionError('原对话状态已变化，草稿已保留。');
        }
      }
      if (mode !== 'queue') await sameActiveTurn(start ? null : expected, connection);
      verifyActionContext(connection);
      if (mode === 'stop') {
        operation?.dispatched();
        await channel.rpc('turn/interrupt', { threadId, turnId: expected }, true);
        operation?.confirmed();
        state.actionNotice = '停止请求已确认。';
        return;
      }
      if (compact) {
        operation?.dispatched();
        try {
          await channel.rpc('thread/compact/start', { threadId }, true);
        } catch (failure) {
          if ((failure as { code?: number })?.code === -32601 ||
              /method (?:not found|not supported)|unknown method|unsupported|不支持|不是安卓对话功能/i.test(detailOf(failure, ''))) {
            throw new ChatActionError('当前 Codex 或网关不支持原生上下文压缩，草稿已保留。');
          }
          throw failure;
        }
        operation?.confirmed();
        state.actionNotice = '已提交上下文压缩，请稍候…';
        if (state.readToken) state.readAgain = true;
        else void read();
        return;
      }
      const message = { threadId, input, clientUserMessageId: clientMessageId };
      operation?.dispatched();
      echo?.dispatched();
      let startedTurn: string | undefined;
      if (start) {
        const { model, effort, serviceTierForTurn } = options.nextTurnSettings ?? {};
        const revision = timeline.turnRevision;
        const result = await channel.rpc<{ turn?: { id?: string } }>('turn/start', {
          ...message,
          ...(model ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(serviceTierForTurn ? { serviceTierForTurn } : {}),
        }, true);
        if (!result.turn?.id) throw new ChatActionError('发送回执缺少轮次，请先核对原会话。', true);
        startedTurn = result.turn.id;
        if (revision === timeline.turnRevision) timeline.setActiveTurn(result.turn.id);
      } else if (mode === 'queue') {
        await channel.rpc('thread/queue/add', message, true);
        await refreshQueue();
      } else {
        await channel.rpc('turn/steer', { ...message, expectedTurnId: expected }, true);
      }
      operation?.confirmed();
      echo?.confirmed(startedTurn);
    } catch (failure) {
      state.actionNotice = '';
      const isUncertain = failure instanceof ChatActionError && failure.uncertain;
      if (isUncertain) operation?.uncertain();
      echo?.failed(isUncertain);
      if (mode === 'queue') throw failure;
      failAction(detailOf(failure, '发送失败，草稿已保留。'));
    } finally {
      operation?.finish();
      if (latest.current.state === state) render();
    }
  };

  const answerAsyncQuestion = async (group: MobileQuestionGroup, text: string) => {
    if (!connected || !writable || !state.loaded || latest.current.questionCount === 0 || draft.get().uncertain) {
      throw new ChatActionError('请先同步原对话并核对问题状态。');
    }
    const operation = draft.begin();
    if (!operation) throw new ChatActionError('这条对话还有操作等待确认。');
    const connection = state.connection;
    const fresh = new AsyncQuestionIndex(threadId);
    try {
      verifyActionContext(connection);
      if (visibleTurn === null) {
        const result = await channel.rpc<{ thread?: { id?: string } & Parameters<typeof isTaskThread>[0] }>(
          'thread/resume', { threadId, excludeTurns: true });
        if (result.thread?.id !== threadId || !isTaskThread(result.thread)) throw new ChatActionError('原会话已变化。');
      }
      // Confirm that a desktop or another phone has not already answered the same question.
      const seen = new Set<string>();
      let before: string | undefined;
      do {
        verifyActionContext(connection);
        const page = await gateway.readHistory({ threadId, before, limit: 100 });
        verifyActionContext(connection);
        if (!before && page.activeTurnId !== visibleTurn) throw new ChatActionError('当前轮次已变化，请核对后再答。');
        if (!before && Array.isArray(page.questionEntries) && page.questionEntries.length) {
          fresh.history(page.questionEntries, false);
          state.questions.history(page.questionEntries, false);
        }
        fresh.history(page.items, Boolean(before));
        state.questions.history(page.items, Boolean(before));
        if (fresh.groups.has(group.id)) break;
        if (!page.nextCursor || seen.has(page.nextCursor)) break;
        before = page.nextCursor;
        seen.add(before);
      } while (before);
      fresh.validate(group, text);
      await sameActiveTurn(visibleTurn, connection);
      if (latest.current.questionCount === 0) throw new ChatActionError('此问题已经处理。');
      const replies = state.questions.validate(group, text);
      const params = { threadId, input: [{ type: 'text', text, text_elements: [] }], clientUserMessageId: crypto.randomUUID() };
      operation.dispatched();
      if (visibleTurn !== null) {
        await channel.rpc('turn/steer', { ...params, expectedTurnId: visibleTurn }, true);
      } else {
        const result = await channel.rpc<{ turn?: { id?: string } }>('turn/start', params, true);
        if (!result.turn?.id) throw new ChatActionError('回答回执不完整，请先核对原会话。', true);
      }
      state.questions.recordAnswers(replies);
      operation.confirmed();
    } catch (failure) {
      if (failure instanceof ChatActionError && failure.uncertain) operation.uncertain();
      throw failure;
    } finally {
      operation.finish();
      if (latest.current.state === state) render();
    }
  };

  const skipAsyncQuestion = (group: MobileQuestionGroup) => {
    const questionIds = group.questions.map(q => q.id).filter(Boolean);
    if (!questionIds.length) return;
    state.questions.skip(questionIds);
    render();
    if (connected) {
      void channel.send({ type: 'questions.dismiss', threadId, questionIds }).catch(() => {
        /* Older gateways without questions.dismiss still respect local skip state. */
      });
    }
  };

  const answer = async (requestId: string | number, decision: unknown, typed?: CodexRequestResponse) => {
    const { requests, epoch } = requestSession;
    const request = requests.get(requestId);
    const turn = timeline.activeTurnId;
    if (!request) throw new ChatActionError('这项请求已经处理，请在电脑上核对。');
    // MCP or interactive prompts can ask on behalf of a thread between turns. Their pending request ID is authoritative.
    const threadScoped = request.params.turnId == null;
    if (!connected || !writable || !state.loaded || (!turn && !threadScoped)
      || (typeof request.params.turnId === 'string' && request.params.turnId !== turn)
      || requests.isUncertain(requestId)) throw new ChatActionError('请求状态已变化，请先在电脑上核对。');
    const operation = draft.begin();
    if (!operation) throw new ChatActionError('这条对话还有操作等待确认，请稍后查看。');
    try {
      const connection = state.connection;
      if (!threadScoped) await sameActiveTurn(turn, connection);
      verifyActionContext(connection);
      const fresh = requests.get(requestId);
      if (!fresh || epoch !== requestSession.epoch || fresh.method !== request.method || fresh.params.turnId !== request.params.turnId) {
        throw new ChatActionError('这项请求已经处理，请在电脑上核对。');
      }
      const response = typed ? responseFor(fresh, typed)
        : fresh.method === 'mcpServer/elicitation/request' && (decision === 'accept' || decision === 'decline' || decision === 'cancel')
          ? responseFor(fresh, { kind: 'elicitation', decision })
        : typeof decision === 'string' && (fresh.method === 'item/commandExecution/requestApproval'
          || fresh.method === 'item/fileChange/requestApproval') ? { decision } : decision;
      await channel.respond(fresh.requestId, response);
    } catch (failure) {
      if (failure instanceof ChatActionError && failure.uncertain && epoch === requestSession.epoch) requests.markUncertain(requestId);
      throw failure;
    } finally {
      operation.finish();
      if (latest.current.state === state) render();
    }
  };

  const { activeTurnId: turnId, turnTimings } = timeline;
  const requests = requestSession.requests.values();
  return {
    asyncQuestions: questions, answerAsyncQuestion, skipAsyncQuestion,
    messages: state.messages, localBubbles, tokensPerSecond: state.tokensPerSecond, contextUsage: state.contextUsage, loading: state.loading, loaded: state.loaded, hasOlder: Boolean(state.history.cursor),
    running: turnId !== null, turnId, turnTimings,
    draft: saved.text, draftImages: saved.images, uncertain: saved.uncertain, working: saved.working, writable, requests,
    requestCards: requests.map(request => requestCard(request, requestSession.requests.isUncertain(request.requestId))),
    error: state.error, actionError: state.actionError, actionNotice: state.actionNotice,
    refresh: () => read(), loadOlder: () => state.history.cursor ? read(state.history.cursor) : Promise.resolve(), loadActivityDetails,
    queuedMessages: state.queue.map(row => ({ id: row.id, text: queuedDraft(row.input).text, status: 'queued' as const })),
    editQueuedMessage: (id: string, text: string) => changeQueue(async () => {
      const row = state.queue.find(item => item.id === id);
      if (!row || !text.trim()) throw new Error('消息为空或队列已变化。');
      await updateInput(id, replaceQueuedText(row.input, text));
    }),
    deleteQueuedMessage: (id: string) => changeQueue(async () => {
      await channel.rpc('thread/queue/delete', { threadId, queuedSubmissionId: id }, true);
    }),
    reorderQueuedMessages: (ids: string[]) => changeQueue(async () => {
      const rows = state.queue;
      const [a, b, extra] = rows.filter((row, index) => row.id !== ids[index]);
      if (!a || !b || extra || ids.length !== rows.length || ids[rows.indexOf(a)] !== b.id || ids[rows.indexOf(b)] !== a.id)
        throw new Error('队列已变化，请刷新。');
      await updateInput(a.id, b.input);
      try { await updateInput(b.id, a.input); }
      catch (error) {
        await updateInput(a.id, a.input).catch(() => {});
        throw error;
      }
    }),
    setDraft: draft.edit,
    addImages: async (files: File[]) => {
      if (!options.origin) throw new ChatActionError('请先连接电脑并打开对话。');
      if (draft.get().working || draft.get().uncertain) throw new ChatActionError('请先核对上一次操作。');
      const imported = await importDraftImages(options.origin, threadId, files, maxImages - (draft.get().images?.length ?? 0));
      if (latest.current.state !== state || !draft.addImages(imported)) {
        await discardDraftImages(imported);
        throw new ChatActionError('草稿已变化，请重新选择图片。');
      }
    },
    removeImage: draft.removeImage,
    send: (text: string, mode: SendMode, queueImageIds?: string[]) => perform(text, mode, queueImageIds),
    interruptAndSend: (text: string) => perform(text, 'interrupt'),
    stop: () => perform('', 'stop'),
    answer: (id: string | number, decision: unknown) => answer(id, decision),
    respondToRequest: (id: string | number, response: CodexRequestResponse) => answer(id, undefined, response),
    acknowledgeDraft(clearDraft?: boolean) {
      draft.acknowledge();
      draft.echoes.clearProblem();
      if (clearDraft) {
        draft.edit('');
        draft.confirmImages(draft.get().images?.map(image => image.id));
      }
      failAction('');
    },
    reportActionError: (failure: unknown) => failAction(detailOf(failure, '审批或提问回复未确认，请在电脑上核对。')),
  };
}

export function recentTurnRate(turns: unknown[], live?: { id: string; rate: number }) {
  type Timing = { id?: string; status?: string; startedAtMs?: number; completedAtMs?: number; outputTokens?: number };
  const completed = (turns as Timing[]).filter(t => t && (t.status === 'completed' ||
    !t.status && Number.isSafeInteger(t.completedAtMs)));
  const latest = completed.reduce<Timing | undefined>((best, next) =>
    !best || (next.completedAtMs ?? 0) > (best.completedAtMs ?? 0) ? next : best, undefined);
  if (!latest) return live?.rate;
  if (live && latest.id === live.id) return live.rate;
  const { startedAtMs, completedAtMs, outputTokens } = latest;
  if (typeof startedAtMs !== 'number' || typeof completedAtMs !== 'number' ||
      !Number.isSafeInteger(startedAtMs) || !Number.isSafeInteger(completedAtMs)) return;
  return tokenRate(outputTokens, startedAtMs, completedAtMs) ?? undefined;
}
