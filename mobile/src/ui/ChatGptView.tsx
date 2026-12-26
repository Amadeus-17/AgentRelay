import type { ReactNode } from 'react';
import { useChatGptConversation } from '../chatgpt';
import type { ChatGptStatus } from '../gateway';
import type { CodexChannel } from '../codex-channel';
import type { ChatActions, ChatModel, ThreadSummaryModel } from './types';

type Props = { status?: ChatGptStatus; children(chat: ChatModel, actions: ChatActions, intro?: ReactNode): ReactNode };
export function ChatGptView({ thread, status, channel, children }: Props & {
  thread: ThreadSummaryModel; channel: CodexChannel;
}) {
  const { chat, actions } = useChatGptConversation(thread, status, channel);
  return <>{children(chat, actions)}</>;
}
export function NewChatGpt({ origin, status, onSent, children }: Props & { origin: string; onSent(id: string): void }) {
  const id = 'new-chatgpt';
  const { chat, actions } = useChatGptConversation({ id, agent: 'chatgpt', title: '新建 ChatGPT 对话',
    ref: { gateway: origin, provider: 'chatgpt', conversationId: id }, updatedAt: 0, state: 'idle' }, status, undefined, onSent);
  return <>{children(chat, actions, <p>可在下方选择模型，或沿用桌面设置。</p>)}</>;
}
