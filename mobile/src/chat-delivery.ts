import { cancelOutboxItem, enqueue, observeOutboxDelivery, outboxNotice, type OutboxItem } from './outbox';
import { openCodexDraft } from './codex-drafts';
import { sameConversation } from './conversation-ref';
import type { ChatActions, ChatModel } from './ui/types';

/** Keep ordering per conversation, even when a connection returns before the backlog drains. */
export function withChatDelivery(chat: ChatModel, initial: ChatActions, outbox: readonly OutboxItem[], ready: boolean) {
  const ref = chat.thread.ref;
  const pending = outbox.filter(item => sameConversation(item.ref, ref));
  const offline = !ready || chat.ready === false;
  const draft = openCodexDraft(ref.gateway, ref.conversationId, ref.provider);
  const modelOverrides = ref.provider === 'codex'
    ? chat.modelSettings?.turnOverrides : chat.selectedNextModel ? { model: chat.selectedNextModel } : undefined;
  const turn = chat.targetTurnId;
  const request = (id: string | number) => chat?.nativeRequests?.find(entry => entry.requestId === id);
  const model = { ...chat, outbox: pending, canDefer: true, notice: outboxNotice(ref) || chat.notice };
  const actions: ChatActions = {
    ...initial,
    async send(text, mode, delivery) {
      if (!offline && !pending.length && !delivery?.verification?.offline) return initial.send(text, mode, delivery);
      const images = [...(draft.get().images ?? [])];
      const deliveryOverrides = chat.persistentTurn && mode === 'steer' ? { expectedTurnId: turn } : modelOverrides;
      const opId = delivery?.opId;
      if (delivery) {
        observeOutboxDelivery(delivery.opId, delivery.onUpdate);
      }
      const guard = delivery?.verification;
      enqueue(ref, { kind: 'message', text, images, mode, ...deliveryOverrides,
        ...(guard ? { butlerCheck: { workspace: guard.workspace, turn: guard.turn } } : {}) }, opId);
      draft.moveToOutbox(text, images);
      return false;
    },
    stop() {
      if (!offline && !pending.length) { initial.stop(); return; }
      if (!turn) return;
      try { enqueue(ref, { kind: 'stop', turn }); } catch (error) { initial.reportError?.(error); }
    },
    ...(initial.respond ? { async respond(id, result) {
      if (!offline && !pending.length) return initial.respond!(id, result);
      const pendingRequest = request(id);
      if (!pendingRequest) throw new Error('已在电脑上处理');
      enqueue(ref, { kind: 'reply', requestId: id, method: pendingRequest.method,
        turn: typeof pendingRequest.params.turnId === 'string' ? pendingRequest.params.turnId : undefined, result });
    } } : {}),
    ...(initial.answerAsyncQuestion ? { async answerAsyncQuestion(group, text, onDispatched) {
      if (!offline && !pending.length) return initial.answerAsyncQuestion!(group, text, onDispatched);
      enqueue(ref, { kind: 'question', group, text });
      return 'queued' as const;
    } } : {}),
    cancelOutbox(id) {
      try {
        cancelOutboxItem(id, item => {
          if (item.intent.kind === 'message') draft.restoreOutbox(item.intent.text, item.intent.images);
        });
      } catch (error) { initial.reportError?.(error); }
    },
  };
  return { chat: model, actions };
}
