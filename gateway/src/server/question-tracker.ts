import { asyncQuestions, parseQuestionReplies, questionItemId } from '../shared/async-user-input.js';
import { conversationInputId, QuestionContinuation, type QuestionPage } from '../shared/question-continuation.js';

export const questionTrackerLimits = { threads: 1000, idsPerThread: 1000 } as const;
interface Questions {
  pending: Set<string>;
  closed: Set<string>;
  answered: Set<string>;
  dismissed: Set<string>;
  continuation: QuestionContinuation;
}
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;

/** Count-only, bounded memory state. Never scan all task histories or persist question bodies. */
export class QuestionTracker {
  private threads = new Map<string, Questions>();

  constructor(private readonly limits: { threads: number; idsPerThread: number } = questionTrackerLimits) {}

  pendingIds(threadId: string): Set<string> {
    return new Set(this.threads.get(threadId)?.pending ?? []);
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries([...this.threads].filter(([, state]) => state.pending.size)
      .map(([threadId, state]) => [threadId, state.pending.size]));
  }

  dismiss(threadId: string, questionIds: readonly string[]): boolean {
    if (!threadId || !Array.isArray(questionIds) || !questionIds.length) return false;
    const ids = questionIds.filter(id => typeof id === 'string' && id.length > 0);
    if (!ids.length) return false;
    const before = this.snapshot();
    const state = this.threads.get(threadId) ?? {
      pending: new Set<string>(),
      closed: new Set<string>(),
      answered: new Set<string>(),
      dismissed: new Set<string>(),
      continuation: new QuestionContinuation(this.limits.idsPerThread),
    };
    this.threads.delete(threadId);
    this.threads.set(threadId, state);
    for (const id of ids) {
      state.dismissed.add(id);
      state.closed.add(id);
      state.pending.delete(id);
    }
    for (const set of [state.pending, state.closed, state.answered, state.dismissed]) {
      while (set.size > this.limits.idsPerThread) set.delete(set.values().next().value!);
    }
    while (this.threads.size > this.limits.threads) this.threads.delete(this.threads.keys().next().value!);
    const after = this.snapshot();
    return Object.keys(before).length !== Object.keys(after).length ||
      Object.entries(after).some(([id, count]) => before[id] !== count);
  }

  /**
   * Authoritative reconciliation from chronological conversational turn summaries
   * (`thread/turns/list` with `itemsView: 'summary'`). Recovers live async prompts
   * that were pushed beyond the latest 40-100 tool items or missed across reconnects,
   * while still honoring explicit user skips (`dismissed`) and native replies/follow-ups.
   */
  reconcileSummary(threadId: string, values: unknown[]): boolean {
    if (!threadId || !Array.isArray(values)) return false;
    const relevant = values.map(record).filter(item => item &&
      (conversationInputId(item) || item.type === 'agentMessage' && typeof item.id === 'string' && asyncQuestions(item.questions).length ||
       item.type === 'userMessage' && Array.isArray(item.content) && item.content.some((input: unknown) => {
         const text = record(input);
         return text?.type === 'text' && typeof text.text === 'string' && parseQuestionReplies(text.text).length;
       })));
    const existing = this.threads.get(threadId);
    if (!relevant.length && !existing?.pending.size) return false;
    const before = this.snapshot();
    const dismissed = existing?.dismissed ?? new Set<string>();
    const answered = new Set<string>(existing?.answered ?? []);
    const pending = new Set<string>();
    const closed = new Set<string>([...dismissed, ...answered]);
    const continuation = new QuestionContinuation(this.limits.idsPerThread);
    for (const item of relevant) {
      if (item?.type === 'userMessage') {
        if (conversationInputId(item)) {
          for (const id of pending) closed.add(id);
          pending.clear();
        }
        for (const input of Array.isArray(item.content) ? item.content : []) {
          const text = record(input);
          if (text?.type !== 'text' || typeof text.text !== 'string') continue;
          for (const reply of parseQuestionReplies(text.text)) {
            answered.add(reply.questionItemId);
            closed.add(reply.questionItemId);
            pending.delete(reply.questionItemId);
          }
        }
      } else if (item?.type === 'agentMessage' && typeof item.id === 'string') {
        for (const [index] of asyncQuestions(item.questions).entries()) {
          const id = questionItemId(item.id, index);
          if (!closed.has(id) && !dismissed.has(id) && !answered.has(id)) pending.add(id);
        }
      }
    }
    continuation.observe(relevant, pending, 'current');
    const state: Questions = { pending, closed, answered, dismissed, continuation };
    this.threads.delete(threadId);
    this.threads.set(threadId, state);
    for (const ids of [state.pending, state.closed, state.answered, state.dismissed]) {
      while (ids.size > this.limits.idsPerThread) ids.delete(ids.values().next().value!);
    }
    while (this.threads.size > this.limits.threads) this.threads.delete(this.threads.keys().next().value!);
    const after = this.snapshot();
    const changed = Object.keys(before).length !== Object.keys(after).length ||
      Object.entries(after).some(([id, count]) => before[id] !== count);
    if (changed) console.debug('[async-questions] summary changed', { threads: this.threads.size, pending: state.pending.size });
    return changed;
  }

  ingest(threadId: string, values: unknown[], position: QuestionPage = 'current'): boolean {
    if (!threadId || !Array.isArray(values)) return false;
    const relevant = values.map(record).filter(item => item &&
      (conversationInputId(item) || item.type === 'agentMessage' && typeof item.id === 'string' && asyncQuestions(item.questions).length ||
       item.type === 'userMessage' && Array.isArray(item.content) && item.content.some((input: unknown) => {
         const text = record(input);
         return text?.type === 'text' && typeof text.text === 'string' && parseQuestionReplies(text.text).length;
       })));
    if (!relevant.length) return false;
    const before = this.snapshot();
    const state = this.threads.get(threadId) ?? {
      pending: new Set<string>(),
      closed: new Set<string>(),
      answered: new Set<string>(),
      dismissed: new Set<string>(),
      continuation: new QuestionContinuation(this.limits.idsPerThread),
    };
    this.threads.delete(threadId);
    this.threads.set(threadId, state);
    for (const id of state.continuation.observe(relevant, state.pending, position)) {
      state.closed.add(id);
      state.pending.delete(id);
    }
    for (const item of relevant) {
      if (item?.type === 'userMessage') {
        for (const input of item.content as unknown[]) {
          const text = record(input);
          if (text?.type !== 'text' || typeof text.text !== 'string') continue;
          for (const reply of parseQuestionReplies(text.text)) {
            state.answered.add(reply.questionItemId);
            state.closed.add(reply.questionItemId);
            state.pending.delete(reply.questionItemId);
          }
        }
      } else if (item?.type === 'agentMessage') {
        for (const [index] of asyncQuestions(item.questions).entries()) {
          const id = questionItemId(item.id as string, index);
          if (!state.closed.has(id) && !state.dismissed.has(id) && !state.answered.has(id)) state.pending.add(id);
        }
      }
    }
    for (const ids of [state.pending, state.closed, state.answered, state.dismissed]) {
      while (ids.size > this.limits.idsPerThread) ids.delete(ids.values().next().value!);
    }
    while (this.threads.size > this.limits.threads) this.threads.delete(this.threads.keys().next().value!);
    const after = this.snapshot();
    const changed = Object.keys(before).length !== Object.keys(after).length ||
      Object.entries(after).some(([id, count]) => before[id] !== count);
    if (changed) console.debug('[async-questions] summary changed', { threads: this.threads.size, pending: state.pending.size });
    return changed;
  }

  event(method: string, params: Record<string, unknown>): boolean {
    if (typeof params.threadId !== 'string' || !params.threadId) return false;
    if (method === 'thread/deleted' || method === 'thread/archived' || method === 'thread/reverted') {
      const hadQuestions = Boolean(this.threads.get(params.threadId)?.pending.size);
      this.threads.delete(params.threadId);
      return hadQuestions;
    }
    if (method === 'item/started' || method === 'item/completed') return this.ingest(params.threadId, [params.item]);
    if (method === 'turn/started' || method === 'turn/completed') {
      const items = record(params.turn)?.items;
      return Array.isArray(items) && this.ingest(params.threadId, items);
    }
    return false;
  }
}
