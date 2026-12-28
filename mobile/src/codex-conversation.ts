import { deliverCodexMessage } from './codex-delivery';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { echoBubbles } from './codex-echo';
import type { ServerMessage } from '../../gateway/src/shared/protocol';
import { isTaskThread } from '../../gateway/src/shared/thread-source';
import { readContextWindow, type ContextWindowUsage } from '../../gateway/src/shared/context-usage';
import type { CodexThread } from './codex-threads';
import { ChatActionError, type CodexChannel } from './codex-channel';
import { openCodexDraft } from './codex-drafts';
import { discardDraftImages, imageTurnInput, importDraftImages, maxImages } from './codex-images';
import { HistoryPagination } from './history-pagination';
import { CodexRequests, requestCard, responseFor, type CodexRequestResponse } from './codex-requests';
import { CodexTimeline, type CodexMessage } from './codex-timeline';
import { gateway, isGatewayReadInterrupted, nextInterruptedReadDelay } from './gateway';
import { readChatHistoryCache } from './history-cache';
import { AsyncQuestionIndex, onQueuedQuestionDelivered, questionStates, withinQuestionCheck, type MobileQuestionGroup } from './codex-async-questions';
import type { ChatMessageModel, DeliveryObserver, DeliveryPhase } from './ui/types';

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

type Snapshot = Extract<ServerMessage, { type: 'server.request.snapshot' }>;
interface RequestSession { requests: CodexRequests; epoch?: string }
const requestSessions = new WeakMap<CodexChannel, Map<string, RequestSession>>();

export function shouldRefreshHistoryOnSyncReady(resumed: boolean, loaded: boolean, readInFlight: boolean): boolean {
  if (resumed) return false;
  return loaded || !readInFlight;
}

function conversationState(channel: CodexChannel, threadId: string, origin?: string) {
  const sessions = requestSessions.get(channel) ?? new Map<string, RequestSession>();
  requestSessions.set(channel, sessions);
  const scope = JSON.stringify([origin ?? '', threadId]);
  const requestSession = sessions.get(scope) ?? { requests: new CodexRequests(threadId) };
  sessions.set(scope, requestSession);
  const cachedMessages: ChatMessageModel[] = origin
    ? (readChatHistoryCache({ gateway: origin, provider: 'codex', conversationId: threadId }) ?? [])
    : [];
  return {
    timeline: new CodexTimeline(threadId), requestSession,
    questions: new AsyncQuestionIndex(threadId),
    contextUsage: undefined as ContextWindowUsage | undefined,
    draft: openCodexDraft(origin, threadId), snapshot: undefined as Snapshot | undefined,
    oldEpochs: new Set<string>(), messages: [] as CodexMessage[], cachedMessages,
    details: new Map<string, Promise<void>>(),
    history: new HistoryPagination(), readToken: null as symbol | null,
    loaded: false, loading: false, readAgain: false, error: '', actionError: '', actionNotice: '',
    approvalProblem: undefined as string | undefined,
    frame: 0, readRetry: 0, readRetryAttempt: 0, connection: null as symbol | null,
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
  const writeGeneration = useMemo(() => Symbol(), [state, connected, writable]);
  const context = { state, connected, writable, writeGeneration, beforeChange: options.beforeMessagesChange, questionCount: options.pendingQuestionCount };
  const latest = useRef(context);
  latest.current = context;
  const [, render] = useReducer((version: number) => version + 1, 0);
  const saved = useSyncExternalStore(draft.subscribe, draft.get);
  const echoes = draft.echoes;
  const pending = useSyncExternalStore(echoes.subscribe, echoes.get);
  const localMessages = useMemo(() => echoBubbles(pending), [pending]);
  useLayoutEffect(() => {
    if (state.loaded) echoes.reconcile(state.messages);
  }, [echoes, state.loaded, state.messages, pending]);

  const publish = useCallback((change: ConversationChange) => {
    if (latest.current.state !== state) return;
    if (state.frame) cancelAnimationFrame(state.frame);
    state.frame = 0;
    latest.current.beforeChange?.(change);
    state.messages = timeline.messages();
    render();
  }, [state, timeline]);

  const read = useCallback(async (before?: string): Promise<void> => {
    if (!latest.current.connected || latest.current.state !== state || state.readToken
      || (before && !state.history.accepts(before))) return;
    const token = Symbol();
    const revision = timeline.turnRevision;
    const usageAtRead = state.contextUsage;
    state.readToken = token;
    window.clearTimeout(state.readRetry);
    state.loading = true;
    state.error = '';
    render();
    try {
      const page = await gateway.readHistory({ threadId, ...(before ? { before } : {}) });
      if (state.readToken !== token) return;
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
      state.questions.history(page.items, Boolean(before));
      if (!before && revision === timeline.turnRevision) timeline.setActiveTurn(page.activeTurnId);
      state.history.accept(keys, before, typeof page.nextCursor === 'string' ? page.nextCursor : null, initial);
      state.loaded = true;
      state.readRetryAttempt = 0;
      if (page.continuationError) state.error = '部分较早的记录暂时无法读取。';
      publish(before ? 'prepend' : initial ? 'initial' : 'live');
    } catch (failure) {
      if (state.readToken === token) {
        if (isGatewayReadInterrupted(failure)) {
          const delay = nextInterruptedReadDelay(state.readRetryAttempt++);
          state.readRetry = window.setTimeout(() => { void read(before); }, delay);
        } else state.error = detailOf(failure, '暂时无法读取这条对话。');
      }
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

  useEffect(() => {
    if (!connected) {
      state.loading = false;
      render();
      return;
    }
    state.connection = Symbol();
    const { requests } = requestSession;
    state.approvalProblem = channel.approvalProblem();
    if (channel.approvalProblem()) { requests.suspend(); state.snapshot = undefined; }
    const refreshHistory = () => {
      if (state.readToken) state.readAgain = true;
      else void read();
    };
    const unsubscribe = channel.subscribe(message => {
      if (latest.current.state !== state) return;
      let requestsChanged = false;
      const approvalProblem = channel.approvalProblem();
      if (message.type === 'server.request.snapshot' && !approvalProblem && state.approvalProblem
        && state.actionError === state.approvalProblem) state.actionError = '';
      state.approvalProblem = approvalProblem;
      if (approvalProblem) {
        requests.suspend();
        state.snapshot = undefined;
        requestsChanged = true;
      }
      if (message.epoch && message.epoch !== requestSession.epoch) {
        if (state.oldEpochs.has(message.epoch)) return;
        if (requestSession.epoch) {
          state.oldEpochs.add(requestSession.epoch);
          timeline.resetSequence();
          requests.reset();
          if (approvalProblem) requests.suspend();
          if (message.type === 'sync.ready' && state.snapshot) requests.apply(state.snapshot);
          requestsChanged = true;
        }
        requestSession.epoch = message.epoch;
      }
      if (!approvalProblem && message.type === 'server.request.snapshot') state.snapshot = message;
      if (requests.apply(message) || requestsChanged) render();
      if (message.type === 'sync.ready' && shouldRefreshHistoryOnSyncReady(message.resumed, state.loaded, state.readToken !== null)) refreshHistory();
      if (message.type === 'bridge.status' && message.status === 'ready' && message.epoch) refreshHistory();
      if (message.type === 'event' && message.method === 'thread/tokenUsage/updated') {
        const params = message.params as { threadId?: string; tokenUsage?: unknown } | null;
        const usage = params?.threadId === threadId ? readContextWindow(params.tokenUsage) : undefined;
        if (usage) { state.contextUsage = usage; render(); }
        return;
      }
      if (message.type !== 'event') return;
      const beforeQuestions = state.questions.revision;
      state.questions.event(message);
      const timelineChanged = timeline.event(message, state.loaded && channel.isLive(threadId));
      if (!timelineChanged && beforeQuestions === state.questions.revision) return;
      if (!state.frame) state.frame = requestAnimationFrame(() => publish('live'));
      if (message.method === 'turn/completed' && state.loaded) refreshHistory();
    });
    void read();
    return () => {
      unsubscribe();
      if (state.frame) publish('live');
      state.connection = null;
      window.clearTimeout(state.readRetry);
      state.readRetryAttempt = 0;
      state.readToken = null;
      state.readAgain = false;
      state.snapshot = undefined;
    };
  }, [channel, connected, publish, read, requestSession, state, timeline]);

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
  useEffect(() => onQueuedQuestionDelivered(({ ref, replies }) => {
    if (ref.provider === 'codex' && ref.gateway === options.origin && ref.conversationId === threadId) {
      state.questions.recordAnswers(replies);
      render();
    }
  }), [options.origin, state, threadId]);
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
      while (alive && before && !seen.has(before) && seen.size < 20) {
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

  const sameActiveTurn = async (expected: string | null, connection: symbol | null, check?: () => void) => {
    verifyActionContext(connection);
    const revision = timeline.turnRevision;
    const fresh = await gateway.readHistory({ threadId, limit: 1 });
    check?.();
    verifyActionContext(connection);
    if (fresh.activeTurnId !== expected || timeline.activeTurnId !== expected) {
      if (revision === timeline.turnRevision && (fresh.activeTurnId === null || typeof fresh.activeTurnId === 'string')) {
        timeline.setActiveTurn(fresh.activeTurnId);
      }
      throw new ChatActionError('正在执行的轮次已变化，草稿已保留。');
    }
  };

  const perform = async (textInput: string, mode: SendMode | 'stop', delivery?: DeliveryObserver) => {
    const attachments = draft.get().images ?? [];
    const id = delivery?.opId || crypto.randomUUID();
    const hasPreservedDraft = () => Boolean(draft.get().text.trim() || (draft.get().images?.length ?? 0) > 0);
    const emitDelivery = (phase: DeliveryPhase, detail?: string, draftPreserved?: boolean) => {
      if (!delivery || mode === 'stop') return;
      delivery.onUpdate({
        opId: id,
        phase,
        gateway: options.origin ?? '',
        agent: 'codex',
        threadId,
        mode,
        ...(detail !== undefined ? { detail } : {}),
        ...(draftPreserved !== undefined ? { draftPreserved } : {}),
        updatedAt: Date.now(),
      });
    };
    const rejectGuard = (message: string) => {
      failAction(message);
      emitDelivery('failed', message, hasPreservedDraft());
    };
    if (!writable || (mode !== 'stop' && !textInput.trim() && !attachments.length)) {
      emitDelivery('failed', '当前连接不可写或消息为空，未发送。', hasPreservedDraft());
      return;
    }
    if (draft.get().working) return rejectGuard('这条对话还有操作等待确认，请稍后查看。');
    if (draft.get().uncertain) return rejectGuard('上次操作的结果未确认，请先核对原对话。');
    if (mode !== 'stop') draft.edit(textInput);
    if (!connected || !state.loaded) return rejectGuard('连接或对话尚未同步，草稿已保留。');
    const expected = timeline.activeTurnId;
    if ((mode === 'idle') !== (expected === null)) return rejectGuard('正在执行的轮次已变化，草稿已保留。');
    const operation = draft.begin(mode === 'stop' ? undefined : textInput, mode !== 'stop');
    if (!operation) {
      emitDelivery('failed', '这条对话还有操作等待确认，未发送。', hasPreservedDraft());
      return;
    }
    const echo = mode === 'stop' ? undefined : echoes.begin({
      id, mode, turn: expected, text: textInput.trim(), images: attachments.length,
    });
    const connection = state.connection;
    state.actionError = '';
    state.actionNotice = '';
    try {
      emitDelivery('submitting', '正在提交到电脑…');
      verifyActionContext(connection);
      const input = mode === 'stop' ? [] : await imageTurnInput(options.origin ?? '', threadId, textInput.trim(), attachments);
      verifyActionContext(connection);
      if (mode === 'idle') {
        const { thread: target } = await channel.rpc<{ thread?: { id?: string } & Parameters<typeof isTaskThread>[0] }>(
          'thread/resume', { threadId, excludeTurns: true },
        );
        if (target?.id !== threadId || !isTaskThread(target)) {
          throw new ChatActionError('原对话状态已变化，草稿已保留。');
        }
      }
      await sameActiveTurn(expected, connection);
      verifyActionContext(connection);
      if (mode === 'stop') {
        operation.dispatched();
        await channel.rpc('turn/interrupt', { threadId, turnId: expected }, true);
        operation.confirmed();
        state.actionNotice = '停止请求已确认。';
        return;
      }
      const revision = timeline.turnRevision;
      const submission = {
        ...options.nextTurnSettings, id, threadId, input, turn: expected,
      };
      operation.dispatched();
      echo?.dispatched();
      const turnId = await deliverCodexMessage(channel, {
        ...submission, method: mode === 'idle' ? 'turn/start' : mode === 'queue' ? 'thread/queue/add' : 'turn/steer',
      });
      if (turnId && revision === timeline.turnRevision) timeline.setActiveTurn(turnId);
      echo?.confirmed(turnId);
      operation.confirmed();
      emitDelivery(
        mode === 'queue' ? 'queued_remote' : 'accepted',
        mode === 'queue' ? '已进入电脑排队队列。' : '电脑已接收，请在原会话查看后续执行。',
        false,
      );
    } catch (failure) {
      const uncertain = failure instanceof ChatActionError && failure.uncertain;
      echo?.failed(uncertain);
      if (uncertain) operation.uncertain();
      const msg = isGatewayReadInterrupted(failure) ? '连接暂不可用，本次操作没有发出。' : detailOf(failure, '发送失败，草稿已保留。');
      failAction(msg);
      emitDelivery(uncertain ? 'uncertain' : 'failed', msg, hasPreservedDraft());
    } finally {
      operation.finish();
      if (latest.current.state === state) render();
    }
  };

  const visibleTurn = timeline.activeTurnId;
  const answerAsyncQuestion = async (group: MobileQuestionGroup, text: string, onDispatched?: () => void) => {
    if (!connected || !writable || !state.loaded || latest.current.questionCount === 0 || draft.get().uncertain) {
      throw new ChatActionError('请先同步原对话并核对问题状态。');
    }
    const connection = state.connection;
    const verifyAnswerContext = () => {
      verifyActionContext(connection);
      if (latest.current.writeGeneration !== writeGeneration) throw new ChatActionError('连接已重新验证，回答没有发出，请再核对。');
    };
    await withinQuestionCheck(async check => {
      const verify = () => { check(); verifyAnswerContext(); };
      const fresh = new AsyncQuestionIndex(threadId);
      verify();
      if (visibleTurn === null) {
        const result = await channel.rpc<{ thread?: { id?: string } & Parameters<typeof isTaskThread>[0] }>(
          'thread/resume', { threadId, excludeTurns: true });
        verify();
        if (result.thread?.id !== threadId || !isTaskThread(result.thread)) throw new ChatActionError('原会话已变化。');
      }
      // Verify the exact prompt and any replies from other devices before locking the composer.
      const seen = new Set<string>();
      let before: string | undefined;
      do {
        if (seen.size >= 21) throw new ChatActionError('问题历史超过自动核对范围，请先在电脑确认。');
        verify();
        const page = await gateway.readHistory({ threadId, before, limit: before ? 100 : 40 });
        verify();
        if (!before && page.activeTurnId !== visibleTurn) throw new ChatActionError('当前轮次已变化，请核对后再答。');
        fresh.history(page.items, Boolean(before));
        state.questions.history(page.items, Boolean(before));
        if (fresh.groups.has(group.id)) break;
        if (!page.nextCursor || seen.has(page.nextCursor)) break;
        before = page.nextCursor;
        seen.add(before);
      } while (before);
      fresh.validate(group, text);
      await sameActiveTurn(visibleTurn, connection, verify);
      verify();
    });
    verifyAnswerContext();
    if (latest.current.questionCount === 0) throw new ChatActionError('此问题已经处理。');
    if (draft.get().uncertain) throw new ChatActionError('请先核对上一项操作，回答没有发出。');
    const replies = state.questions.validate(group, text);
    const operation = draft.begin();
    if (!operation) throw new ChatActionError('这条对话还有操作等待确认，回答没有发出。');
    try {
      const params = { threadId, input: [{ type: 'text', text, text_elements: [] }], clientUserMessageId: crypto.randomUUID() };
      operation.dispatched();
      onDispatched?.();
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

  const answer = async (requestId: string | number, decision: unknown, typed?: CodexRequestResponse) => {
    const approvalProblem = channel.approvalProblem();
    if (approvalProblem) throw new ChatActionError(approvalProblem, false, true);
    const { requests, epoch } = requestSession;
    const request = requests.get(requestId);
    const turn = timeline.activeTurnId;
    if (!request) throw new ChatActionError('这项请求已经处理，请在电脑上核对。');
    if (!connected || !writable || !state.loaded || !turn || (request.params.turnId !== undefined && request.params.turnId !== turn)
      || requests.isUncertain(requestId)) throw new ChatActionError('请求状态已变化，请先在电脑上核对。');
    const operation = draft.begin();
    if (!operation) throw new ChatActionError('这条对话还有操作等待确认，请稍后查看。');
    try {
      const connection = state.connection;
      await sameActiveTurn(turn, connection);
      verifyActionContext(connection);
      const nextProblem = channel.approvalProblem();
      if (nextProblem) throw new ChatActionError(nextProblem, false, true);
      const fresh = requests.get(requestId);
      if (!fresh || epoch !== requestSession.epoch || fresh.method !== request.method || fresh.params.turnId !== request.params.turnId) {
        throw new ChatActionError('这项请求已经处理，请在电脑上核对。');
      }
      const response = typed ? responseFor(fresh, typed)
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
  const approvalProblem = channel.approvalProblem();
  const requests = approvalProblem ? [] : requestSession.requests.values();
  return {
    asyncQuestions: questions, answerAsyncQuestion, localMessages,
    messages: state.messages, cachedMessages: state.loaded ? [] : state.cachedMessages, contextUsage: state.contextUsage, loading: state.loading, loaded: state.loaded, hasOlder: Boolean(state.history.cursor),
    running: turnId !== null, turnId, turnTimings,
    draft: draft.displayingNewDraft() ? '' : saved.text,
    draftImages: pending.some(row => row.phase === 'sending') ? undefined : saved.images,
    uncertain: saved.uncertain, working: saved.working, writable, requests,
    requestCards: requests.map(request => requestCard(request, requestSession.requests.isUncertain(request.requestId))),
    error: approvalProblem || state.error, actionError: approvalProblem || state.actionError, actionNotice: state.actionNotice,
    refresh: () => read(), loadOlder: () => state.history.cursor ? read(state.history.cursor) : Promise.resolve(), loadActivityDetails,
    setDraft: draft.edit,
    addImages: async (files: File[]) => {
      // Android can return the picker result before foreground sync enables writes.
      // Import into the scoped local draft now. Sending still checks the live turn.
      if (!options.origin || !threadId || latest.current.state !== state) {
        throw new ChatActionError('对话已变化，请回到原对话重新选择图片。');
      }
      if (draft.get().working || draft.get().uncertain) throw new ChatActionError('请先核对上一次操作。');
      const imported = await importDraftImages(options.origin, threadId, files, maxImages - (draft.get().images?.length ?? 0));
      if (latest.current.state !== state || !draft.addImages(imported)) {
        await discardDraftImages(imported, { gateway: options.origin, provider: 'codex', conversationId: threadId });
        throw new ChatActionError('草稿已变化，请重新选择图片。');
      }
    },
    removeImage: draft.removeImage,
    send: (text: string, mode: SendMode, delivery?: DeliveryObserver) => perform(text, mode, delivery),
    stop: () => perform('', 'stop'),
    answer: (id: string | number, decision: unknown) => answer(id, decision),
    respondToRequest: (id: string | number, response: CodexRequestResponse) => answer(id, undefined, response),
    acknowledgeDraft: () => { echoes.clearProblem(); draft.acknowledge(); failAction(''); },
    reportActionError: (failure: unknown) => failAction(detailOf(failure, '审批或提问回复未确认，请在电脑上核对。')),
  };
}
