import type { ClaudeConversation, ClaudeHistory } from './gateway';
import type { ChatMessageModel, ThreadSummaryModel } from './ui/types';

export function claudeRow(row: ClaudeConversation, origin: string): ThreadSummaryModel {
  return { id: row.id, agent: 'claude', ref: { gateway: origin, provider: 'claude', conversationId: row.id },
    title: row.title, project: row.project.name, cwd: row.project.path,
    updatedAt: Date.parse(row.updatedAt) || 0, state: row.status };
}

// Native rows are append-only. A disjoint head requires a fresh cursor chain.
export function mergeClaudeHistory(previous: ChatMessageModel[], incoming: ChatMessageModel[], older: boolean) {
  const keys = new Set(incoming.map(item => item.key));
  if (older) return [...incoming, ...previous.filter(item => !keys.has(item.key))];
  const overlap = previous.findIndex(item => keys.has(item.key));
  return overlap < 0 ? incoming : [...previous.slice(0, overlap), ...incoming];
}

export function claudeMessage(item: ClaudeHistory['items'][number]): ChatMessageModel {
  return { key: item.id, kind: item.kind === 'systemNote' ? 'system' : item.kind,
    text: item.text, label: item.label, detailText: item.detailText,
    commandPreview: item.kind === 'activity' ? item.text : undefined,
    at: item.createdAt ? Date.parse(item.createdAt) : undefined };
}
