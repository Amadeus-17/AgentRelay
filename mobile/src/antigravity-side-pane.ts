import { antigravityConversationTitle } from './antigravity-text';
import type { AntigravityConversation, AntigravitySideContext } from './gateway';
import type { ChatModel, ThreadSummaryModel } from './ui/types';

export function antigravityRow(row: AntigravityConversation, origin: string): ThreadSummaryModel {
  return { id: row.id, agent: 'antigravity', ref: { gateway: origin, provider: 'antigravity', conversationId: row.id },
    title: antigravityConversationTitle(row.title), project: row.project.name,
    ...(row.sideConversations?.length ? { sideCount: row.sideConversations.length, sideConversations: row.sideConversations } : {}),
    updatedAt: Date.parse(row.updatedAt) || 0, state: row.status === 'unknown' ? 'idle' : row.status };
}

// Resolve a hidden row immediately, even while the history request is pending.
export function sideThreadFor(rows: ThreadSummaryModel[], ref: ThreadSummaryModel['ref']): ThreadSummaryModel | undefined {
  if (ref.provider !== 'antigravity') return;
  for (const parent of rows) {
    if (parent.agent !== 'antigravity' || parent.ref.gateway !== ref.gateway) continue;
    const side = parent.sideConversations?.find(item => item.id === ref.conversationId);
    if (side) return {
      id: side.id, ref, agent: 'antigravity', title: side.title, project: parent.project,
      updatedAt: Date.parse(side.updatedAt), state: side.status, sideConversations: parent.sideConversations,
      sideParent: { id: parent.id, title: parent.title },
    };
  }
}

export function sidePaneFor(thread: ThreadSummaryModel, context?: AntigravitySideContext): ChatModel['sidePane'] {
  const items = context?.sideConversations ?? thread.sideConversations;
  if (!items?.length) return;
  if (!context && thread.sideParent) return {
    isSide: true, parentId: thread.sideParent.id, parentTitle: thread.sideParent.title, items,
  };
  return context?.isSide
    ? { isSide: true, parentId: context.parentId, parentTitle: context.parentTitle, items }
    : { isSide: false, items };
}

export function totalRunning(rows: AntigravityConversation[], reported = 0) {
  return Math.max(reported, rows.reduce((count, row) => count + runningCount(row), 0));
}

export function runningCount(row: AntigravityConversation) {
  const active = (item: Pick<AntigravityConversation, 'status'>) => item.status === 'running' || item.status === 'waiting';
  return Number(active(row)) + (row.sideConversations?.filter(active).length ?? 0);
}
