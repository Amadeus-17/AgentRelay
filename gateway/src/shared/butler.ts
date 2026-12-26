export type ButlerProvider = 'codex' | 'antigravity' | 'claude' | 'chatgpt';
export type ButlerBrain = 'claude' | 'antigravity';
export type ButlerBrainMode = 'auto' | ButlerBrain;
export type ButlerClaudeEffort = 'low' | 'medium';
export type ButlerMood = 'idle' | 'listening' | 'thinking' | 'speaking' | 'happy' | 'alert' | 'uncertain';

export interface ButlerCitation {
  id: string;
  provider: ButlerProvider;
  conversationId: string;
  title: string;
  project?: string;
  timestamp?: string;
  role: 'user' | 'assistant' | 'system';
  excerpt: string;
  verified: boolean;
}

export interface ButlerCandidateTarget {
  provider: ButlerProvider;
  conversationId?: string;
  projectId?: string;
  title: string;
  project?: string;
  cwd?: string;
  wslPath?: string;
  status?: string;
  updatedAt?: string;
}

export interface ButlerDispatchReceipt {
  ok: boolean;
  provider: ButlerProvider;
  conversationId?: string;
  message: string;
  dispatchedAt: string;
}

export interface ButlerActionProposal {
  planId: string;
  action: 'continue' | 'create';
  provider: ButlerProvider;
  conversationId?: string;
  conversationTitle?: string;
  projectId?: string;
  projectName?: string;
  cwd?: string;
  wslPath?: string;
  text: string;
  model?: string;
  effort?: string;
  warning?: string;
  candidates?: ButlerCandidateTarget[];
  status: 'pending' | 'dispatching' | 'dispatched' | 'cancelled' | 'expired' | 'failed';
  createdAt: string;
  expiresAt: string;
  receipt?: ButlerDispatchReceipt;
}

export interface ButlerTurn {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: string;
  brain?: ButlerBrain;
  effort?: ButlerClaudeEffort;
  routeReason?: string;
  mood?: ButlerMood;
  citations?: ButlerCitation[];
  proposal?: ButlerActionProposal;
}

export interface ButlerThreadCard {
  provider: ButlerProvider;
  conversationId: string;
  title: string;
  project?: string;
  status: 'running' | 'waiting' | 'idle' | 'error';
  updatedAt: string;
  summary?: string;
  pendingCount?: number;
}

export interface ButlerOverview {
  updatedAt: string;
  indexedConversations: number;
  indexedMessages: number;
  sections: {
    approvals: ButlerThreadCard[];
    running: ButlerThreadCard[];
    recentCompleted: ButlerThreadCard[];
    attention: ButlerThreadCard[];
  };
  providers: Record<ButlerProvider, { ready: boolean; count: number; running: number; note?: string }>;
}

export interface ButlerProjectOption {
  provider: ButlerProvider;
  id: string;
  name: string;
  cwd?: string;
  wslPath?: string;
}

export interface ButlerConfig {
  personaEnabled: boolean;
  ttsEnabled: boolean;
  defaultBrainMode: ButlerBrainMode;
}

export interface ButlerStatePayload {
  overview: ButlerOverview;
  turns: ButlerTurn[];
  config: ButlerConfig;
  projects: ButlerProjectOption[];
  brains: {
    claudeSessionActive: boolean;
    antigravitySessionActive: boolean;
  };
}
