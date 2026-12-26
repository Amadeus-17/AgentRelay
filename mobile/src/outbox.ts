import { pairingResetPending } from './pairing-reset';
import { openCodexDraft } from './codex-drafts';
import { useEffect, useSyncExternalStore } from 'react';
import { DurableOutbox, outboxHeads } from './durable-outbox';
import { writeCriticalStorage } from './mobile-storage';
import { deliverCodexMessage, type CodexInput, type DeliveryMethod } from './codex-delivery';
import { isTaskThread } from '../../gateway/src/shared/thread-source';
import { ChatActionError, type CodexChannel } from './codex-channel';
import { createAntigravityTransport } from './provider-actions';
import { AsyncQuestionIndex, QuestionCheckTimeout, queuedQuestionDelivered, withinQuestionCheck, type MobileQuestionGroup } from './codex-async-questions';
import { antigravityImageAttachments, discardDraftImages, imageTurnInput, type AntigravityImageAttachment, type DraftImage } from './codex-images';
import { sameConversation, type ConversationRef } from './conversation-ref';
import { gateway, isGatewayReadInterrupted, type AntigravityGatewayError, type AntigravitySendMode } from './gateway';

export type Intent =
  | { kind: 'message'; text: string; images: DraftImage[]; mode: 'idle' | 'queue' | 'steer'; expectedTurnId?: string; model?: string; effort?: string | null }
  | { kind: 'stop'; turn: string }
  | { kind: 'reply'; requestId: string | number; method: string; turn?: string; result: unknown }
  | { kind: 'question'; group: MobileQuestionGroup; text: string };

type Plan =
  | { route: 'codex'; method: DeliveryMethod | 'turn/interrupt'; turn?: string }
  | { route: 'codex-reply'; id: string | number }
  | { route: 'ag'; mode: AntigravitySendMode | 'stop_next'; revision: string }
  | { route: 'ag-control'; action: 'stop' | 'send_model' | 'respond'; revision: string; stateVersion: string; model?: string };

export type OutboxItem = { id: string; ref: ConversationRef; intent: Intent; createdAt: number;
  plan?: Plan; error?: string; attempted?: boolean };
const key = 'agentrelay:outbox:v1';
const active = new Set<string>();
const notices = new Map<string, string>();
const due = new Map<string, number>();
const store = new DurableOutbox<OutboxItem>({
  getItem: key => localStorage.getItem(key),
  setItem: (key, value) => writeCriticalStorage(key, value),
}, key, (value): value is OutboxItem => {
  const item = value as Partial<OutboxItem> | null;
  return Boolean(item && typeof item.id === 'string' && typeof item.createdAt === 'number' &&
    typeof item.ref?.gateway === 'string' && typeof item.ref?.conversationId === 'string' &&
    ['codex', 'antigravity'].includes(item.ref.provider) && item.intent &&
    ['message', 'stop', 'reply', 'question'].includes(item.intent.kind) &&
    (item.intent.kind !== 'message' || typeof item.intent.text === 'string' && Array.isArray(item.intent.images)));
});
const save = (next: OutboxItem[]) => store.save(next);
const revise = (item: OutboxItem, patch: Partial<OutboxItem>) => store.revise(item.id, patch);
if (typeof window !== 'undefined') window.addEventListener('agentrelay-forget', () => {
  store.clearMemory(); notices.clear(); due.clear();
});
const noticeKey = (ref: ConversationRef) => JSON.stringify([ref.gateway, ref.provider, ref.conversationId]);
export function outboxNotice(ref: ConversationRef) { return notices.get(noticeKey(ref)); }

export function enqueue(ref: ConversationRef, intent: Intent): OutboxItem {
  const matching = store.get().find(entry => sameConversation(entry.ref, ref) && !entry.error &&
    (intent.kind === 'stop' && entry.intent.kind === 'stop' && intent.turn === entry.intent.turn ||
     intent.kind === 'reply' && entry.intent.kind === 'reply' && intent.requestId === entry.intent.requestId ||
     intent.kind === 'question' && entry.intent.kind === 'question' && intent.group.id === entry.intent.group.id));
  if (matching) return matching;
  const item = { id: crypto.randomUUID(), ref, intent, createdAt: Date.now() };
  notices.delete(noticeKey(ref));
  save([...store.get(), item]);
  return item;
}

export function cancelOutboxItem(id: string, restore?: (item: OutboxItem) => void): OutboxItem | undefined {
  const item = store.get().find(entry => entry.id === id);
  if (!item || item.attempted && (active.has(id) || !item.error)) return;
  if (store.isCompleted(id)) { store.flushCompleted(); return; }
  // Stop automatic dispatch durably before moving content to another store.
  try { revise(item, { error: '已取消；内容待恢复到草稿。' }); }
  catch { throw new Error('手机无法保存取消状态，取消未完成，原待发送内容仍在。'); }
  restore?.(item);
  store.finish(id);
  due.delete(id);
  return item;
}

export class OutboxRetry extends Error {}
const Retry = OutboxRetry;
class AlreadyHandled extends Error {
  constructor() { super('已在电脑上处理'); }
}
function unsettled(error: unknown) {
  const request = error as AntigravityGatewayError | undefined;
  return error instanceof Retry || error instanceof QuestionCheckTimeout || isGatewayReadInterrupted(error) ||
    error instanceof ChatActionError && (error.uncertain || error.notSent) ||
    request?.code === 'OPERATION_UNKNOWN' || request?.code === 'offline';
}

/** Only reset a freshly persisted dispatch marker when the transport guarantees nothing left the phone. */
export function isDefinitePreSendRetryable(error: unknown, attemptedBefore: boolean): boolean {
  if (attemptedBefore) return false;
  if (error instanceof ChatActionError && error.notSent) return true;
  const agError = error as Partial<AntigravityGatewayError> | null | undefined;
  if (!agError || typeof agError !== 'object') return false;
  if (agError.code === 'LAN_PIN_MISMATCH' || agError.code === 'OPERATION_UNKNOWN') return false;
  if (agError.code === 'NOT_SENT') return true;
  if (agError.code === 'OFFLINE' && agError.data?.definite === true && agError.data?.httpStatus === undefined) return true;
  return false;
}

export function applyOutboxFailure(
  queue: Pick<DurableOutbox<OutboxItem>, 'get' | 'isCompleted' | 'revise' | 'finish' | 'fail'>,
  entry: OutboxItem,
  error: unknown,
  attemptedBefore: boolean,
  recordNotice: (ref: ConversationRef, message: string) => void,
) {
  if (!queue.get().some(value => value.id === entry.id) || queue.isCompleted(entry.id)) return;
  if (isDefinitePreSendRetryable(error, attemptedBefore)) {
    if (entry.attempted || entry.plan !== undefined) {
      try { queue.revise(entry.id, { plan: undefined, attempted: false }); }
      catch { queue.fail(entry.id, '手机无法保存发送状态，内容已保留；请恢复存储后核对。'); }
    }
    return;
  }
  if (unsettled(error)) return;
  if (error instanceof AlreadyHandled) {
    recordNotice(entry.ref, error.message);
    queue.finish(entry.id);
  } else queue.fail(entry.id, error instanceof Error ? error.message : String((error as { message?: string })?.message ?? '提交失败，内容已保留。'));
}

function prepareCodex(item: OutboxItem, channel: CodexChannel): Promise<Plan> {
  return item.intent.kind === 'question'
    ? withinQuestionCheck(check => prepareCodexPlan(item, channel, check))
    : prepareCodexPlan(item, channel);
}

async function prepareCodexPlan(item: OutboxItem, channel: CodexChannel, check?: () => void): Promise<Plan> {
  const desktop = channel.bridgeStatus();
  if (desktop !== undefined && desktop !== 'ready') throw new Retry();
  const { intent, ref: { conversationId: threadId } } = item;
  const page = await gateway.readHistory({ threadId, limit: 1 });
  check?.();
  const activeTurn = page.activeTurnId;
  if (activeTurn !== null && typeof activeTurn !== 'string') throw new Retry();
  if (intent.kind === 'stop') {
    if (activeTurn !== intent.turn) throw new Error('原任务已结束，未停止新的轮次。');
    return { route: 'codex', method: 'turn/interrupt', turn: activeTurn };
  }
  if (intent.kind === 'reply') {
    const pending = channel.pendingRequest(intent.requestId);
    if (pending === undefined) throw new Retry();
    const params = pending?.params as { threadId?: string; turnId?: string } | undefined;
    if (!pending || pending.method !== intent.method || params?.threadId !== threadId ||
        params.turnId !== intent.turn || (intent.turn && activeTurn !== intent.turn)) throw new AlreadyHandled();
    return { route: 'codex-reply', id: intent.requestId };
  }
  if (intent.kind === 'question') {
    const index = new AsyncQuestionIndex(threadId);
    let before: string | undefined;
    const seen = new Set<string>();
    for (let pages = 0; ; pages++) {
      if (pages >= 21) throw new Error('问题历史超过自动核对范围，请在电脑确认，未发送回复。');
      const batch = await gateway.readHistory({ threadId, before, limit: before ? 100 : 40 });
      check?.();
      if (!before && batch.activeTurnId !== activeTurn) throw new Retry();
      index.history(batch.items);
      if (index.groups.has(intent.group.id)) break;
      if (!batch.nextCursor || seen.has(batch.nextCursor)) throw new AlreadyHandled();
      before = batch.nextCursor; seen.add(before);
    }
    try { index.validate(intent.group, intent.text); } catch { throw new AlreadyHandled(); }
  }
  if (intent.kind === 'message' && intent.expectedTurnId && activeTurn !== intent.expectedTurnId) {
    throw new Error('原持续任务已结束，补充指令未发送。可点按取回草稿。');
  }
  const ordinary = activeTurn === null;
  if (!ordinary && intent.kind === 'message' && intent.mode === 'idle' &&
      (intent.model || intent.effort !== undefined)) throw new Retry();
  if (ordinary) {
    const { thread } = await channel.rpc<{ thread?: { id?: string } & Parameters<typeof isTaskThread>[0] }>(
      'thread/resume', { threadId, excludeTurns: true });
    check?.();
    if (thread?.id !== threadId || !isTaskThread(thread)) throw new Error('原对话目前不能发送。');
  }
  const method = ordinary ? 'turn/start' : intent.kind === 'message' && intent.mode !== 'steer' ? 'thread/queue/add' : 'turn/steer';
  return { route: 'codex', method, ...(activeTurn ? { turn: activeTurn } : {}) };
}

export type AntigravityOutboxPlan = Extract<Plan, { route: 'ag' | 'ag-control' }>;

export async function prepareAntigravity(
  item: OutboxItem,
  api: Pick<typeof gateway, 'readAntigravityMessages' | 'getAntigravityControl'> = gateway,
): Promise<AntigravityOutboxPlan> {
  const { intent, ref } = item;
  const target = { gateway: ref.gateway, conversationId: ref.conversationId };
  const latest = await api.readAntigravityMessages({ ...target, limit: 1 });
  if (latest.provider !== 'antigravity' || latest.conversationId !== ref.conversationId) throw new Retry();
  const running = latest.status === 'running' && !latest.backgroundRunning;
  if (intent.kind === 'question') throw new AlreadyHandled();
  if (intent.kind === 'stop' && (!running || latest.revision !== intent.turn)) throw new Error('原任务已结束，未停止新的轮次。');
  // The host checks the same thread and its current turn again before applying any adjustment.
  const unconfirmedSend = intent.kind === 'message' && !latest.revision && latest.nativeRevision !== ref.conversationId;
  if (intent.kind === 'stop' || intent.kind === 'reply' || !running && intent.model || unconfirmedSend) {
    const control = await api.getAntigravityControl(target);
    if (control.provider !== 'antigravity' || control.conversationId !== ref.conversationId) throw new Retry();
    if (intent.kind === 'reply' && !control.requests.some(request => request.requestId === intent.requestId &&
        request.method === intent.method && request.params.threadId === ref.conversationId &&
        request.params.turnId === intent.turn)) {
      if (!control.stateVersion) throw new Retry();
      throw new AlreadyHandled();
    }
    if (intent.kind === 'stop' && !control.canStop && latest.canStopNext && latest.revision) {
      return { route: 'ag', revision: latest.revision, mode: 'stop_next' };
    }
    if (!control.stateVersion || intent.kind === 'stop' && (!control.canStop || control.revision !== intent.turn) ||
        intent.kind === 'message' && control.canSendModel === false) throw new Retry();
    const model = intent.kind === 'message' && (intent.model || (control.runState === 'idle' ? control.currentModel?.id : undefined));
    if (intent.kind === 'message' && !model) throw new Retry();
    return { route: 'ag-control', action: intent.kind === 'stop' ? 'stop' : intent.kind === 'reply' ? 'respond' : 'send_model',
      revision: control.revision, stateVersion: control.stateVersion, ...(model ? { model } : {}) };
  }
  if (latest.status === 'waiting') throw new Retry();
  if (running && intent.model) throw new Retry();
  if (running && latest.revision) {
    const hasImages = intent.kind === 'message' && intent.images.length > 0;
    const mode = intent.mode === 'queue' ? (latest.canQueue ? 'queue' : undefined)
      : !hasImages && latest.canSteer ? 'steer' : undefined;
    if (mode) return { route: 'ag', mode, revision: latest.revision };
    throw new Retry();
  }
  if (!running && latest.backgroundRunning && intent.mode === 'queue') {
    if (!latest.canQueue || !latest.revision) throw new Retry();
    return { route: 'ag', mode: 'queue', revision: latest.revision };
  }
  if (!running && latest.revision) return { route: 'ag', mode: 'idle', revision: latest.revision };
  if (!running && latest.nativeRevision === ref.conversationId) return { route: 'ag', mode: 'native', revision: latest.nativeRevision };
  throw new Retry();
}

const antigravityOutbox404Retried = new Set<string>();
const ANTIGRAVITY_OUTBOX_404_RETRY_WINDOW_MS = 40_000;

export async function executeAntigravityOutbox(
  item: OutboxItem,
  plan: AntigravityOutboxPlan,
  api: Pick<typeof gateway, 'getAntigravityControlOperation' | 'getAntigravityOperation' | 'submitAntigravityControl' | 'stopAntigravityNext' | 'sendAntigravityMessage'> = gateway,
  encodeImages: (origin: string, conversationId: string, images: readonly DraftImage[]) => Promise<AntigravityImageAttachment[]> = antigravityImageAttachments,
  options?: { now?: () => number; retriedOn404?: Set<string> },
) {
  const { intent, ref, id } = item;
  const now = options?.now ?? Date.now;
  const retriedOn404 = options?.retriedOn404 ?? antigravityOutbox404Retried;
  const args = { gateway: ref.gateway, conversationId: ref.conversationId, opId: id, revision: plan.revision };
  const readOperation = () => plan.route === 'ag-control'
    ? api.getAntigravityControlOperation({ ...args, action: plan.action })
    : api.getAntigravityOperation({ gateway: ref.gateway, opId: id });
  const submit = async () => {
    if (plan.route === 'ag-control') {
      const signed = { ...args, stateVersion: plan.stateVersion };
      if (plan.action === 'stop') return api.submitAntigravityControl({ ...signed, action: 'stop' });
      if (plan.action === 'respond' && intent.kind === 'reply') {
        return api.submitAntigravityControl({ ...signed, action: 'respond', requestId: intent.requestId, result: intent.result });
      }
      if (intent.kind === 'message' && (plan.model || intent.model)) {
        const images = intent.images.length
          ? await encodeImages(ref.gateway, ref.conversationId, intent.images)
          : undefined;
        return api.submitAntigravityControl({
          ...signed, action: 'send_model', model: plan.model ?? intent.model!, text: intent.text.trim(),
          ...(images?.length ? { images } : {}),
        });
      }
    } else if (plan.mode === 'stop_next') return api.stopAntigravityNext(args);
    else if (intent.kind === 'message') {
      if (plan.mode === 'steer' && intent.images.length) {
        throw new Error('下一步引导暂不支持附带图片，请等空闲或排队发送，草稿已保留。');
      }
      const images = intent.images.length
        ? await encodeImages(ref.gateway, ref.conversationId, intent.images)
        : undefined;
      return api.sendAntigravityMessage({
        ...args, mode: plan.mode, text: intent.text.trim(),
        ...(images?.length ? { images } : {}),
      });
    }
    throw new Error('待发送操作不完整。');
  };
  const canIdempotentRetryOn404 = (
    (plan.route === 'ag' && plan.mode !== 'stop_next' && intent.kind === 'message') ||
    (plan.route === 'ag-control' && plan.action === 'send_model' && intent.kind === 'message')
  ) && now() - item.createdAt < ANTIGRAVITY_OUTBOX_404_RETRY_WINDOW_MS && !retriedOn404.has(id);
  const receipt = item.attempted ? await readOperation().catch((failure: AntigravityGatewayError) => {
    if (failure.data?.httpStatus === 404) {
      if (canIdempotentRetryOn404) {
        retriedOn404.add(id);
        while (retriedOn404.size > 128) retriedOn404.delete(retriedOn404.values().next().value!);
        return submit();
      }
      throw new Error('没有找到原操作回执，可能已经提交；请核对原对话，已阻止自动重发。');
    }
    throw failure;
  }) : await submit();
  if (receipt.opId !== id || receipt.conversationId !== ref.conversationId) throw new Retry();
  if (receipt.status === 'unknown') throw new Error('可能已经提交，请先核对原对话。');
  if (receipt.status === 'state_changed' && intent.kind === 'reply') throw new AlreadyHandled();
  if (receipt.status === 'failed' || receipt.status === 'state_changed') throw new Error('电脑未执行本次操作。');
  if (receipt.status !== 'applied') throw new Retry();
}

type Prepared = { input?: CodexInput; images?: AntigravityImageAttachment[] };

// Finish all phone-only work before taking a fresh view of the desktop.
// Payloads may include image bytes and must never enter the durable queue.
async function preparePayload({ ref, intent }: OutboxItem): Promise<Prepared> {
  if (intent.kind !== 'message' && intent.kind !== 'question') return {};
  const images = intent.kind === 'message' ? intent.images : [];
  if (ref.provider === 'codex') {
    return { input: await imageTurnInput(ref.gateway, ref.conversationId, intent.text.trim(), images) };
  }
  return images.length ? { images: await antigravityImageAttachments(ref.gateway, ref.conversationId, images) } : {};
}

async function execute(item: OutboxItem, plan: Plan, channel: CodexChannel, prepared: Prepared) {
  const { intent, ref, id } = item;
  if (plan.route === 'codex-reply') {
    if (intent.kind !== 'reply') throw new Error('待发送回复不完整。');
    await channel.respond(plan.id, intent.result);
    return;
  }
  if (plan.route === 'codex') {
    const threadId = ref.conversationId;
    if (plan.method === 'turn/interrupt') {
      await channel.rpc(plan.method, { threadId, turnId: plan.turn }, true, id);
    } else {
      if (!prepared.input) throw new Error('待发送消息不完整。');
      // The offline outbox already shows a cancellable bubble. Keep the same
      // write id when ownership passes to the desktop, including queued sends.
      const handoff = intent.kind === 'message' ? openCodexDraft(ref.gateway, threadId).echoes.begin({
        id, text: intent.text, images: intent.images.length, turn: plan.turn,
        mode: plan.method === 'turn/start' ? 'idle' : plan.method === 'turn/steer' ? 'steer' : 'queue',
      }, true) : undefined;
      const turnId = await deliverCodexMessage(channel, {
        id, threadId, input: prepared.input, method: plan.method, turn: plan.turn,
        ...(intent.kind === 'message' ? { model: intent.model, effort: intent.effort } : {}),
      });
      handoff?.confirmed(turnId);
    }
    return;
  }
  await executeAntigravityOutbox(item, plan, createAntigravityTransport(channel),
    prepared.images ? async () => prepared.images! : antigravityImageAttachments);
}

export function useOutbox(origin: string | undefined, connected: boolean, channel: CodexChannel, connectionVersion?: number) {
  const current = useSyncExternalStore(store.subscribe, store.get);
  const hasWork = current.some(entry => entry.ref.gateway === origin && !entry.error);
  const needsCleanup = current.some(entry => store.isCompleted(entry.id));
  useEffect(() => {
    if ((!origin || !hasWork) && !needsCleanup) return;
    let live = true;
    const run = async (item: OutboxItem) => {
      active.add(item.id);
      let entry = item;
      const attemptedBefore = item.attempted === true;
      const mayDispatch = () => live && !document.hidden && !pairingResetPending() && !store.isCompleted(item.id) &&
        store.get().some(value => value.id === item.id && !value.error);
      try {
        if (attemptedBefore) {
          // Read existing receipts only. Never reconstruct a missing plan from new state.
          const plan = item.plan;
          if (!plan || plan.route === 'codex' || plan.route === 'codex-reply') {
            if (plan?.route === 'codex-reply' && channel.pendingRequest(plan.id) === null) throw new AlreadyHandled();
            throw new Error('操作可能已执行，请先在原对话核对；已阻止自动重发。');
          }
          await execute(item, plan, channel, {});
        } else {
          const payload = await preparePayload(item);
          if (!mayDispatch()) return;
          const plan = await (item.ref.provider === 'codex' ? prepareCodex(item, channel) : prepareAntigravity(item));
          if (!mayDispatch()) return;
          if (item.intent.kind === 'stop' && Date.now() - item.createdAt >= 30_000) throw new Error('网络未恢复，未能停止。');
          // Persist plan and intent together, immediately before the first business write.
          entry = revise(item, { plan, attempted: true });
          await execute(item, plan, channel, payload);
        }
        if (entry.intent.kind === 'question') queuedQuestionDelivered(entry.ref, entry.intent.text);
        store.finish(entry.id);
        if (entry.intent.kind === 'message' && entry.intent.images.length) void discardDraftImages(entry.intent.images, entry.ref).catch(() => {});
      } catch (error) {
        applyOutboxFailure(store, entry, error, attemptedBefore, (ref, message) => {
          notices.set(noticeKey(ref), message);
          while (notices.size > 128) notices.delete(notices.keys().next().value!);
        });
      } finally {
        active.delete(item.id);
        if (store.get().some(entry => entry.id === item.id)) due.set(item.id, Date.now() + 3000);
        else due.delete(item.id);
        store.publish();
      }
    };
    const tick = () => {
      if (pairingResetPending()) return;
      try { store.flushCompleted(); } catch { /* Cleanup never dispatches another request. */ }
      for (const entry of store.get()) {
        if (entry.ref.gateway === origin && entry.intent.kind === 'stop' && !entry.error &&
            !active.has(entry.id) && Date.now() - entry.createdAt >= 30_000) {
          store.fail(entry.id, entry.attempted ? '停止结果待核对，请查看原任务。' : '网络未恢复，未能停止。');
        }
      }
      if (!origin || !live || !connected || document.hidden) return;
      for (const item of outboxHeads(store.get(), origin, active, due)) {
        if (active.size >= 3) break;
        if (!store.isCompleted(item.id)) void run(item);
      }
    };
    const timer = window.setInterval(tick, 1600);
    tick();
    return () => { live = false; window.clearInterval(timer); };
  }, [channel, connected, connectionVersion, origin, hasWork, needsCleanup]);
  return current;
}
