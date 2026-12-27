import { ChatActionError, type CodexChannel } from './codex-channel';
import type { imageTurnInput } from './codex-images';

export type CodexInput = Awaited<ReturnType<typeof imageTurnInput>>;
export type DeliveryMethod = 'turn/start' | 'turn/steer' | 'thread/queue/add';

interface Submission {
  method: DeliveryMethod;
  threadId: string;
  input: CodexInput;
  id: string;
  turn?: string | null;
  model?: string;
  effort?: string | null;
  serviceTierForTurn?: 'default' | 'priority';
}

/** Both paths use the same payload, stable write ID and receipt checks. */
export async function deliverCodexMessage(channel: Pick<CodexChannel, 'rpc'>, submission: Submission) {
  const { method, threadId, input, id, turn, model, effort } = submission;
  const message = { threadId, input, clientUserMessageId: id };
  if (method === 'turn/start') {
    const result = await channel.rpc<{ turn?: { id?: string } }>(method, {
      ...message, ...(submission.serviceTierForTurn ? { serviceTierForTurn: submission.serviceTierForTurn } : {}),
      ...(model ? { model } : {}), ...(effort !== undefined ? { effort } : {}),
    }, true, id);
    if (!result?.turn?.id) throw new ChatActionError('发送回执缺少轮次，请先核对原会话。', true);
    return result.turn.id;
  }
  if (method === 'turn/steer' && !turn) throw new ChatActionError('原轮次已变化，请先核对对话。');
  await channel.rpc(method, method === 'turn/steer' ? { ...message, expectedTurnId: turn } : message, true, id);
}
