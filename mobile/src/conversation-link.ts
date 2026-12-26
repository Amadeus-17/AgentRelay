import type { ConversationRef, ProviderId } from './conversation-ref';

export type ConversationDestination = { provider: ProviderId; conversationId: string; gatewayOrigin?: string };
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function gatewayOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
    return url.origin;
  } catch { return; }
}

/** A link selects a chat on the already paired gateway. It cannot pair a device or submit an action. */
export function parseConversationLink(value: string): ConversationDestination | undefined {
  if (value.length > 512) return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'agentrelay:' || url.host !== 'conversation' || url.username || url.password || url.hash) return;
    const match = /^\/(codex|antigravity|chatgpt|claude)\/([A-Za-z\d_-]{1,180})$/.exec(url.pathname);
    if (!match) return;
    const provider = match[1] as ProviderId;
    const id = match[2];
    if (provider === 'chatgpt' && id.length > 128) return;
    if ((provider === 'antigravity' || provider === 'claude') && !uuid.test(id)) return;
    const gateways = url.searchParams.getAll('gateway');
    if (gateways.length > 1 || [...url.searchParams.keys()].some(key => key !== 'gateway')) return;
    const origin = gateways.length ? gatewayOrigin(gateways[0]) : undefined;
    if (gateways.length && !origin) return;
    return { provider, conversationId: provider === 'antigravity' || provider === 'claude' ? id.toLowerCase() : id, gatewayOrigin: origin };
  } catch { return; }
}

export function resolveConversationLink(destination: ConversationDestination, pairedGateway: string): ConversationRef | undefined {
  const origin = gatewayOrigin(pairedGateway);
  if (!origin || destination.gatewayOrigin && destination.gatewayOrigin !== origin) return;
  return { gateway: pairedGateway, provider: destination.provider, conversationId: destination.conversationId };
}
