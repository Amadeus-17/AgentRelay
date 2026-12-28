import { asyncQuestions, parseQuestionReplies, questionItemId, questionReplyTag } from './async-user-input.js';
import { parseHeartbeatPrompt } from './heartbeat.js';

export type QuestionPage = 'current' | 'older' | 'window';

type Item = { id?: unknown; type?: unknown; questions?: unknown; content?: unknown };

/** Only actual native inputs count. Local drafts, callbacks and automation cannot dismiss a prompt. */
export function conversationInputId(value: unknown): string | undefined {
  const item = value as Item | null;
  if (item?.type !== 'userMessage' || typeof item.id !== 'string' || !item.id || !Array.isArray(item.content)) return;
  let ordinary = false;
  for (const part of item.content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      const text = part.text.trim();
      if (!text) continue;
      if (text.startsWith('<' + questionReplyTag + '>') || parseQuestionReplies(text).length ||
          parseHeartbeatPrompt(text) || /^<(?:system-reminder|environment_context|task-notification|local-command-)/i.test(text)) return;
      ordinary = true;
    } else if (part?.type === 'image' || part?.type === 'localImage') ordinary = true;
  }
  return ordinary ? item.id : undefined;
}

/** Each page is chronological, but the phone discovers older pages after the latest page.
 * Remember IDs only. Continuing a conversation closes prompts without fabricating answers. */
export class QuestionContinuation {
  private inputs = new Set<string>();
  private newestInput: string | undefined;
  constructor(private readonly limit = 1000) {}

  observe(items: readonly unknown[], pending: Iterable<string>, position: QuestionPage): Set<string> {
    let laterInputKnown = position === 'older' && this.newestInput !== undefined;
    let lastInput = -1;
    let newInput = false;
    for (let i = 0; i < items.length; i++) {
      const id = conversationInputId(items[i]);
      if (!id) continue;
      lastInput = i;
      if (id === this.newestInput) laterInputKnown = false;
      newInput = position === 'current' && !this.inputs.has(id);
      if (position !== 'window') {
        this.inputs.add(id);
        if (newInput) this.newestInput = id;
      }
    }
    if (lastInput >= 0 && !this.newestInput && position === 'older') {
      this.newestInput = conversationInputId(items[lastInput]);
    }
    while (this.inputs.size > this.limit) this.inputs.delete(this.inputs.values().next().value!);
    const closed = new Set<string>(newInput ? pending : []);
    if (lastInput < 0 && !laterInputKnown) return closed;
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as Item | null;
      if (item?.type !== 'agentMessage' || typeof item.id !== 'string') continue;
      for (const index of asyncQuestions(item.questions).keys()) {
        const id = questionItemId(item.id, index);
        if (laterInputKnown || i < lastInput) closed.add(id);
        // A replayed turn can contain its initial user message followed by a still-live question.
        else closed.delete(id);
      }
    }
    return closed;
  }
}
