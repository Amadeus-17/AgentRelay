export type ProviderId = 'codex' | 'antigravity' | 'claude';

export interface ConversationRef {
  gateway: string;
  provider: ProviderId;
  conversationId: string;
  /** Storage namespace for providers which can switch between independent environments. */
  scope?: string;
}

export function conversationKey(ref: ConversationRef): string {
  const parts = [ref.gateway, ref.provider, ref.conversationId];
  if (ref.scope) parts.push(ref.scope);
  return JSON.stringify(parts);
}

export function sameConversation(a: ConversationRef | null | undefined, b: ConversationRef | null | undefined): boolean {
  return Boolean(a && b && a.gateway === b.gateway && a.provider === b.provider && a.conversationId === b.conversationId && a.scope === b.scope);
}
