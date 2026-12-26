import { claudeEffortLevels, type ClaudeConversation, type ClaudeEffort, type ClaudeHistory, type ClaudeMessage, type ClaudeModel, type ClaudeOperation, type ClaudeOperationKind, type ClaudeRunState, type ClaudeStatus } from '../../gateway/src/shared/claude';
import { insertHistoryPage } from './history-pagination';
import type { ChatMessageModel } from './ui/types';

export const claudeUuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export const claudePromptLimit = 32_000;
export const claudePermissionLabels = {
  default: '逐项确认', acceptEdits: '允许文件编辑', plan: '只做计划',
} as const;
export function claudeEffortOptions(models: ClaudeModel[], id: string, supported: boolean): ClaudeEffort[] {
  if (!supported) return [];
  const model = models.find(item => item.id === id);
  const declared = model?.efforts;
  const levels = Array.isArray(declared)
    ? (['low', 'medium', 'high', 'xhigh', 'max'] as const).filter(level => declared.includes(level))
    : claudeEffortLevels(model?.resolvedModel ?? id);
  return levels.length ? ['default', ...levels] : [];
}
// Older gateways expose only the configuration key. Prefer isolation on those hosts.
export function claudeStorageScope(runtime?: ClaudeStatus['runtime']): string {
  return JSON.stringify([runtime?.kind ?? 'native', runtime?.distribution, runtime?.user, runtime?.storageKey ?? runtime?.key]);
}
export function claudeRuntimeKey(runtime?: ClaudeStatus['runtime']): string {
  return JSON.stringify([runtime?.kind ?? 'native', runtime?.distribution, runtime?.user, runtime?.key]);
}
/** Consent belongs to the exact external session snapshot, never a later writer or runtime. */
export function claudeHandoffToken(conversation: ClaudeConversation, runtime?: ClaudeStatus['runtime']): string {
  const location = conversation.runtime ?? runtime;
  return JSON.stringify([conversation.id, claudeRuntimeKey(location), claudeRuntimeKey(runtime),
    conversation.project.id, conversation.project.cwd, conversation.revision, conversation.updatedAt, conversation.requiresHandoff]);
}
export function claudeRuntimeLabel(runtime?: ClaudeStatus['runtime']): string {
  return runtime?.kind === 'wsl'
    ? ['WSL', runtime.distribution, runtime.user].filter(Boolean).join(' · ')
    : runtime?.label || '本机 Claude CLI';
}
export function claudeOperationMatches(value: unknown, opId: string, kind: ClaudeOperationKind, conversationId?: string): value is ClaudeOperation {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ClaudeOperation>;
  return item.provider === 'claude' && item.opId === opId && item.kind === kind &&
    ['accepted', 'applied', 'unknown', 'failed'].includes(item.status ?? '') &&
    (conversationId ? item.conversationId === conversationId
      : item.conversationId === null || typeof item.conversationId === 'string' && claudeUuid.test(item.conversationId));
}
/** Model work can be accepted asynchronously; handing back requires a completed release. */
export function claudeOperationSucceeded(receipt: ClaudeOperation): boolean {
  return receipt.status === 'applied' || receipt.status === 'accepted' && (receipt.kind === 'create' || receipt.kind === 'send');
}
export function claudeMessage(item: ClaudeMessage): ChatMessageModel {
  const at = item.createdAt ? Date.parse(item.createdAt) || undefined : undefined;
  return {
    key: item.id, kind: item.kind === 'tool' ? 'activity' : item.kind === 'systemNote' ? 'system' : item.kind,
    text: item.text, label: item.label, detailText: item.detailText, at,
    ...(item.detailCursor ? { deferred: true, detailCursor: item.detailCursor, detailVersion: item.detailVersion } : {}),
    status: item.status === 'running' ? 'inProgress' : item.status,
    streaming: item.kind === 'assistant' && item.status === 'running',
    liveBody: item.kind === 'assistant' && item.status === 'running',
  };
}
function lastClaudePrompt(items: ChatMessageModel[]): number {
  let index = items.length - 1;
  while (index >= 0 && items[index].kind !== 'user') index--;
  return index;
}

/** The recent page owns its order and membership. Keep only the prefix older than it. */
export function mergeClaudeHistory(previous: ChatMessageModel[], incoming: ClaudeMessage[], before: boolean,
  hasOlder = true, anchor?: string): ChatMessageModel[] {
  const next = [...new Map(incoming.map(item => [item.id, claudeMessage(item)])).values()];
  if (before) return insertHistoryPage(previous, next, anchor);
  const expanded = new Map(previous.filter(item => item.detailVersion && !item.deferred).map(item => [item.key, item]));
  for (const item of next) {
    const old = expanded.get(item.key);
    if (old && old.detailVersion === item.detailVersion) {
      item.detailText = old.detailText;
      item.deferred = false;
    }
  }
  const incomingIds = new Set(next.map(item => item.key));

  const overlap = previous.findIndex(item => incomingIds.has(item.key));
  const earliest = next.find(item => item.at !== undefined)?.at;
  const older = hasOlder && next.length ? previous.filter((item, index) => !incomingIds.has(item.key) &&
    !/^(pending|stream):/.test(item.key) && (overlap >= 0 ? index < overlap :
      earliest !== undefined && item.at !== undefined && item.at < earliest)) : [];

  // The CLI's final transcript can arrive one poll after idle. Only retain a
  // streamed reply for the same proven prompt and while no recorded reply exists.
  const previousPrompt = lastClaudePrompt(previous);
  const currentPrompt = lastClaudePrompt(next);
  if (previousPrompt >= 0 && currentPrompt >= 0 && previous[previousPrompt].key === next[currentPrompt].key &&
    !next.slice(currentPrompt + 1).some(item => item.kind === 'assistant')) {
    const placeholder = previous.slice(previousPrompt + 1).reverse()
      .find(item => item.kind === 'assistant' && item.key.startsWith('stream:') && item.text.trim());
    if (placeholder) next.push(placeholder);
  }
  return [...older, ...next];
}
/** Older gateways can leave a live copy alongside the recorded reply after a turn ends. */
export function visibleClaudeMessages(messages: ChatMessageModel[], state?: ClaudeRunState): ChatMessageModel[] {
  const ended = state === 'idle' || state === 'error';
  if (state === 'running' || !messages.some(item => item.kind === 'assistant' &&
    (item.streaming || item.liveBody || ended && item.key.startsWith('stream:')))) return messages;
  const lastPrompt = lastClaudePrompt(messages);
  const recorded = ended && new Set(messages.slice(lastPrompt + 1)
    .filter(item => item.kind === 'assistant' && !item.key.startsWith('stream:') && !item.streaming)
    .map(item => item.text.trim()));
  return messages.filter((item, index) => !(recorded && index > lastPrompt && item.kind === 'assistant' &&
    item.key.startsWith('stream:') && recorded.has(item.text.trim())))
    .map(item => item.kind === 'assistant' && (item.streaming || item.liveBody)
      ? { ...item, streaming: false, liveBody: false } : item);
}
export function validClaudeHistory(value: ClaudeHistory, conversationId: string): boolean {
  return value?.provider === 'claude' && value.conversationId === conversationId && value.conversation?.id === conversationId &&
    Array.isArray(value.items) && Array.isArray(value.requests);
}
