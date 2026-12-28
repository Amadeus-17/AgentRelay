import { asyncQuestions, parseQuestionReplies, questionItemId, type QuestionReply } from '../../gateway/src/shared/async-user-input';
import { QuestionContinuation } from '../../gateway/src/shared/question-continuation';
import type { QuestionGroup } from '../../gateway/src/client/async-questions';
import type { ServerMessage } from '../../gateway/src/shared/protocol';
import type { ConversationRef } from './conversation-ref';

export interface MobileQuestionGroup extends QuestionGroup {
  threadId: string;
  turnId: string;
  messageId: string;
}

type DeliveredQuestion = { ref: ConversationRef; replies: QuestionReply[] };
const deliveries = new Set<(value: DeliveredQuestion) => void>();

export function onQueuedQuestionDelivered(listener: (value: DeliveredQuestion) => void) {
  deliveries.add(listener);
  return () => { deliveries.delete(listener); };
}

export function queuedQuestionDelivered(ref: ConversationRef, text: string) {
  const replies = parseQuestionReplies(text);
  for (const listener of deliveries) listener({ ref, replies });
}

export class QuestionCheckTimeout extends Error {
  constructor() { super('核对原对话超时，回答没有发出。可以稍后重试。'); }
}

/** Bound read-only validation before any write can be dispatched. */
export async function withinQuestionCheck<T>(read: (check: () => void) => Promise<T>, budgetMs = 8000): Promise<T> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new QuestionCheckTimeout();
  const cutoff = performance.now() + budgetMs;
  const check = () => {
    if (expired || performance.now() >= cutoff) throw timeout;
  };
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(timeout); }, budgetMs);
  });
  try {
    const result = await Promise.race([deadline, read(check)]);
    check();
    return result;
  } finally { clearTimeout(timer); }
}

const object = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined;

/** Desktop persists asynchronous prompts on agentMessage.questions and replies on userMessage.content. */
export class AsyncQuestionIndex {
  readonly groups = new Map<string, MobileQuestionGroup>();
  private answers = new Map<string, QuestionReply>();
  private readonly continued = new Set<string>();
  private readonly continuation = new QuestionContinuation();
  revision = 0;

  constructor(readonly threadId: string) {}

  recordAnswers(replies: QuestionReply[]) {
    for (const reply of replies) {
      if (this.answers.get(reply.questionItemId)?.answer === reply.answer) continue;
      this.answers.set(reply.questionItemId, reply);
      this.revision++;
    }
  }

  private item(turnId: unknown, raw: unknown) {
    const item = object(raw);
    if (!item || typeof turnId !== 'string' || typeof item.id !== 'string') return;
    if (item.type === 'userMessage' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === 'text' && typeof part.text === 'string') this.recordAnswers(parseQuestionReplies(part.text));
      }
    } else if (item.type === 'agentMessage') {
      const id = item.id;
      const questions = asyncQuestions(item.questions).map((q, index) => ({ ...q, id: questionItemId(id, index) }));
      if (!questions.length) return;
      const groupId = questionItemId(id, -1);
      const previous = this.groups.get(groupId);
      if (previous?.turnId === turnId && JSON.stringify(previous.questions) === JSON.stringify(questions)) return;
      this.groups.set(groupId, { id: groupId, messageId: id, questions, turnId, threadId: this.threadId });
      this.revision++;
    }
  }

  private *pendingIds() {
    for (const group of this.groups.values()) for (const q of this.pending(group)) yield q.id;
  }

  history(entries: unknown[], older = false) {
    const items = entries.map(value => object(value)?.item);
    for (const id of this.continuation.observe(items, this.pendingIds(), older ? 'older' : 'current')) {
      if (!this.continued.has(id)) { this.continued.add(id); this.revision++; }
    }
    for (const value of entries) {
      const entry = object(value);
      this.item(entry?.turnId, entry?.item);
    }
  }

  event(frame: Extract<ServerMessage, { type: 'event' }>) {
    const params = object(frame.params);
    if (!params || params.threadId !== this.threadId) return;
    if (frame.method === 'item/started' || frame.method === 'item/completed') this.history([{ turnId: params.turnId, item: params.item }]);
    if (frame.method === 'turn/started' || frame.method === 'turn/completed') {
      const turn = object(params.turn);
      if (turn && Array.isArray(turn.items)) this.history(turn.items.map(item => ({ turnId: turn.id, item })));
    }
  }

  answerFor(question: { id: string; title: string }) {
    const reply = this.answers.get(question.id);
    return reply?.question === question.title ? reply.answer : undefined;
  }

  pending(group: MobileQuestionGroup) {
    return group.questions.filter(q => !this.continued.has(q.id) && !this.answerFor(q));
  }

  validate(group: MobileQuestionGroup, text: string): QuestionReply[] {
    const current = this.groups.get(group.id);
    const replies = parseQuestionReplies(text);
    const pending = current ? this.pending(current) : [];
    if (!current || current.threadId !== group.threadId || current.turnId !== group.turnId
      || !replies.length || replies.length !== pending.length || !pending.every((q, i) =>
        q.id === replies[i]?.questionItemId && q.title === replies[i]?.question)) {
      throw new Error('问题状态已变化，请核对当前待答项。');
    }
    return replies;
  }
}

/** Keep native positions on IDs even if the desktop has already answered part of a group. */
export function questionStates(index: AsyncQuestionIndex, count: number | undefined) {
  const pending: MobileQuestionGroup[] = [];
  const history = new Map<string, Array<{ title: string; options: string[] | null; answer?: string; open: boolean }>>();
  for (const group of index.groups.values()) {
    const unanswered = index.pending(group);
    if (count !== 0 && unanswered.length) pending.push({ ...group, questions: unanswered });
    history.set(group.turnId + '/' + group.messageId, group.questions.map(q => ({
      title: q.title, options: q.options, answer: index.answerFor(q), open: count !== 0 && unanswered.includes(q),
    })));
  }
  return { pending, history };
}

/** Hide a generated Markdown copy only when it exactly reproduces native titles/options. */
export function questionIntro(text: string, questions: Array<{ title: string; options: string[] | null }>) {
  const normal = (line: string) => line.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim();
  const lines = text.trimEnd().split('\n');
  const expected = questions.flatMap(q => [q.title, ...(q.options ?? [])])
    .flatMap(value => value.split('\n')).map(normal).filter(Boolean);
  for (let i = expected.length - 1; i >= 0; i--) {
    while (lines.length && !lines.at(-1)!.trim()) lines.pop();
    if (!lines.length || normal(lines.pop()!) !== expected[i]) return text;
  }
  return lines.join('\n').trim();
}
