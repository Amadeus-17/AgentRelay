export type ProviderId = 'codex' | 'antigravity' | 'claude' | 'chatgpt';

export interface ConversationRef {
  gateway: string;
  provider: ProviderId;
  conversationId: string;
}

export function conversationKey(ref: ConversationRef): string {
  return JSON.stringify([ref.gateway, ref.provider, ref.conversationId]);
}

export function sameConversation(a: ConversationRef | null | undefined, b: ConversationRef | null | undefined): boolean {
  return Boolean(a && b && a.gateway === b.gateway && a.provider === b.provider && a.conversationId === b.conversationId);
}
