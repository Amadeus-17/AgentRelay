export type UsageTool = 'codex' | 'antigravity';

export interface UsageCounts {
  grossInput: number;
  cachedInput: number;
  newInput: number;
  output: number;
  calls: number;
  turns: number;
}

export interface UsageProject { id: string; name: string }
export interface UsageHour extends UsageCounts { hour: number }
export interface UsageBucket extends UsageHour { tool: UsageTool; project: UsageProject; model: string | null }
export interface UsageConversation extends UsageCounts {
  conversationId: string;
  tool: UsageTool;
  title?: string;
  project: UsageProject;
  updatedAt: number;
}

export interface UsageSummary {
  status: 'indexing' | 'ready' | 'unavailable';
  updatedAt: number | null;
  totals: UsageCounts;
  tools: Record<UsageTool, UsageCounts>;
  hours: UsageHour[];
  conversations?: UsageConversation[];
}

export interface UsageDetail {
  buckets: UsageBucket[];
  conversations?: UsageConversation[];
}

export const hourMs = 3_600_000;
export const usageHours = 24 * 150;
export const emptyUsage = (): UsageCounts => ({ grossInput: 0, cachedInput: 0, newInput: 0, output: 0, calls: 0, turns: 0 });
export const totalTokens = (counts: UsageCounts) => counts.grossInput + counts.output;

export function addUsage(to: UsageCounts, from: UsageCounts) {
  to.grossInput += from.grossInput;
  to.cachedInput += from.cachedInput;
  to.newInput += from.newInput;
  to.output += from.output;
  to.calls += from.calls;
  to.turns += from.turns;
  return to;
}
