import { asyncQuestions, parseQuestionReplies, questionItemId, type QuestionReply } from '../../gateway/src/shared/async-user-input';
import { QuestionContinuation } from '../../gateway/src/shared/question-continuation';
import type { QuestionGroup } from '../../gateway/src/client/async-questions';
import type { ServerMessage } from '../../gateway/src/shared/protocol';

export interface MobileQuestionGroup extends QuestionGroup {
  threadId: string;
  turnId: string;
  messageId: string;
}

const object = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
const SKIPPED_STORAGE_KEY = 'dd.codex.skippedQuestions';
const MAX_SKIPPED_IDS = 200;

function readSkippedIds(key: string): Set<string> {
  try {
    if (typeof localStorage === 'undefined') return new Set();
    const raw = localStorage.getItem(key);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0).slice(-MAX_SKIPPED_IDS));
  } catch {
    return new Set();
  }
}

function persistSkippedIds(key: string, ids: readonly string[]) {
  try {
    if (typeof localStorage === 'undefined' || !ids.length) return;
    const stored = readSkippedIds(key);
    for (const id of ids) {
      if (!id) continue;
      stored.delete(id);
      stored.add(id);
    }
    const trimmed = [...stored].slice(-MAX_SKIPPED_IDS);
    localStorage.setItem(key, JSON.stringify(trimmed));
  } catch {
    /* Ignore storage quota or private-mode restrictions. */
  }
}

/** Desktop persists asynchronous prompts on agentMessage.questions and replies on userMessage.content. */
export class AsyncQuestionIndex {
  readonly groups = new Map<string, MobileQuestionGroup>();
  private answers = new Map<string, QuestionReply>();
  private skipped: Set<string>;
  private readonly storageKey: string;
  private readonly continued = new Set<string>();
  private continuation = new QuestionContinuation();
  authoritativeSummary = false;
  revision = 0;

  constructor(readonly threadId: string, origin = '') {
    this.storageKey = SKIPPED_STORAGE_KEY + ':' + JSON.stringify([origin, threadId]);
    this.skipped = readSkippedIds(this.storageKey);
  }

  recordAnswers(replies: QuestionReply[]) {
    for (const reply of replies) {
      if (this.answers.get(reply.questionItemId)?.answer === reply.answer) continue;
      this.answers.set(reply.questionItemId, reply);
      this.revision++;
    }
  }

  skip(questionIds: readonly string[]) {
    const added: string[] = [];
    for (const id of questionIds) {
      if (!id || this.skipped.has(id)) continue;
      this.skipped.add(id);
      added.push(id);
    }
    if (!added.length) return;
    this.revision++;
    persistSkippedIds(this.storageKey, added);
  }

  isSkipped(questionId: string): boolean {
    return this.skipped.has(questionId) || this.continued.has(questionId);
  }

  private *pendingIds() {
    for (const group of this.groups.values()) for (const q of this.pending(group)) yield q.id;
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

  /** Reconcile directly against Desktop's authoritative chronological turn summary. */
  reconcileSummary(entries: unknown[]) {
    this.authoritativeSummary = true;
    const prevKey = [...this.groups.keys()].join(',') + '|' + [...this.continued].join(',') + '|' + this.answers.size;
    this.groups.clear();
    this.continued.clear();
    this.continuation = new QuestionContinuation();
    for (const value of entries) {
      const entry = object(value);
      this.item(entry?.turnId, entry?.item);
    }
    const items = entries.map(value => object(value)?.item);
    for (const id of this.continuation.observe(items, this.pendingIds(), 'current')) {
      this.continued.add(id);
    }
    const nextKey = [...this.groups.keys()].join(',') + '|' + [...this.continued].join(',') + '|' + this.answers.size;
    if (nextKey !== prevKey) this.revision++;
  }

  history(entries: unknown[], older = false) {
    const items = entries.map(value => object(value)?.item);
    for (const id of this.continuation.observe(items, this.pendingIds(), older ? 'older' : 'current')) {
      if (!this.continued.has(id)) {
        this.continued.add(id);
        this.revision++;
      }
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
    return group.questions.filter(q => !this.continued.has(q.id) && !this.skipped.has(q.id) && !this.answerFor(q));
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
  const allowOpen = index.authoritativeSummary || count !== 0;
  for (const group of index.groups.values()) {
    const unanswered = index.pending(group);
    if (allowOpen && unanswered.length) pending.push({ ...group, questions: unanswered });
    history.set(group.turnId + '/' + group.messageId, group.questions.map(q => ({
      title: q.title, options: q.options, answer: index.answerFor(q),
      open: allowOpen && !index.answerFor(q) && !index.isSkipped(q.id),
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
