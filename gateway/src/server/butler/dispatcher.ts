import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ButlerActionProposal,
  ButlerCandidateTarget,
  ButlerDispatchReceipt,
  ButlerProjectOption,
  ButlerProvider,
} from '../../shared/butler.js';
import type { CodexBridge } from '../codex-bridge.js';
import { createRequest, defaultCreateModel, readOperation } from '../providers/antigravity/operations.js';
import {
  defaultConfigPath,
  installationEnabled,
  loadConfig,
  readHeartbeat,
  readJournal,
  uuid,
} from '../providers/antigravity/state.js';
import type { ProposedActionDraft } from './brains.js';
import type { ChatGptButlerHook, ClaudeButlerHook } from './indexer.js';
import type { ButlerStore } from './store.js';

export interface ButlerDispatcherDeps {
  store: ButlerStore;
  codexBridge: CodexBridge;
  antigravityConfigPath?: string;
  claudeHook?: ClaudeButlerHook;
  chatGptHook?: ChatGptButlerHook;
}

export interface ConfirmPlanPatch {
  planId: string;
  text?: string;
  action?: 'create' | 'continue';
  provider?: ButlerProvider;
  conversationId?: string;
  projectId?: string;
  cwd?: string;
  wslPath?: string;
  model?: string;
  effort?: string;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

export class ButlerDispatcher {
  constructor(private readonly deps: ButlerDispatcherDeps) {}

  buildProposal(draft: ProposedActionDraft, projects: ButlerProjectOption[]): ButlerActionProposal {
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + 10 * 60_000).toISOString();
    const proposal: ButlerActionProposal = {
      planId: randomUUID(),
      action: draft.action,
      provider: draft.provider,
      text: draft.text,
      ...(draft.model ? { model: draft.model } : {}),
      ...(draft.effort ? { effort: draft.effort } : {}),
      ...(draft.provider === 'chatgpt' ? { warning: '确认后将切换电脑端 ChatGPT 窗口并发送消息。' } : {}),
      status: 'pending',
      createdAt,
      expiresAt,
    };

    if (draft.action === 'continue') {
      const exact = draft.conversationId
        ? this.deps.store.getConversation(draft.provider, draft.conversationId)
        : undefined;
      if (exact) {
        proposal.conversationId = exact.conversationId;
        proposal.conversationTitle = exact.title;
        if (exact.project) proposal.projectName = exact.project;
        if (exact.cwd) proposal.cwd = exact.cwd;
        if (exact.wslPath) proposal.wslPath = exact.wslPath;
      } else {
        const matches = this.deps.store.findConversations(draft.targetQuery || draft.projectQuery || '', draft.provider, 5);
        if (matches.length === 1) {
          const m = matches[0]!;
          proposal.conversationId = m.conversationId;
          proposal.conversationTitle = m.title;
          if (m.project) proposal.projectName = m.project;
          if (m.cwd) proposal.cwd = m.cwd;
          if (m.wslPath) proposal.wslPath = m.wslPath;
        } else if (matches.length > 1) {
          proposal.conversationId = matches[0]!.conversationId;
          proposal.conversationTitle = matches[0]!.title;
          proposal.candidates = matches.map<ButlerCandidateTarget>(m => ({
            provider: m.provider,
            conversationId: m.conversationId,
            title: m.title,
            ...(m.project ? { project: m.project } : {}),
            ...(m.cwd ? { cwd: m.cwd } : {}),
            ...(m.wslPath ? { wslPath: m.wslPath } : {}),
            status: m.status,
            updatedAt: m.updatedAt,
          }));
        }
      }
    } else {
      const providerProjects = projects.filter(p => p.provider === draft.provider);
      const q = (draft.projectQuery || '').toLowerCase();
      const matched = q
        ? providerProjects.filter(p => p.name.toLowerCase().includes(q) || (p.cwd ?? '').toLowerCase().includes(q) || (p.wslPath ?? '').toLowerCase().includes(q))
        : providerProjects;
      const chosen = matched[0] ?? (!q && providerProjects.length === 1 ? providerProjects[0] : undefined);
      if (chosen) {
        proposal.projectId = chosen.id;
        proposal.projectName = chosen.name;
        if (chosen.cwd) proposal.cwd = chosen.cwd;
        if (chosen.wslPath) proposal.wslPath = chosen.wslPath;
      }
      if (providerProjects.length > 1) {
        proposal.candidates = providerProjects.slice(0, 6).map<ButlerCandidateTarget>(p => ({
          provider: p.provider,
          projectId: p.id,
          title: p.name,
          project: p.name,
          ...(p.cwd ? { cwd: p.cwd } : {}),
          ...(p.wslPath ? { wslPath: p.wslPath } : {}),
        }));
      }
    }

    return proposal;
  }

  async confirm(patch: ConfirmPlanPatch): Promise<{ proposal: ButlerActionProposal; receipt: ButlerDispatchReceipt }> {
    const claimed = this.deps.store.claimPlan(patch.planId, new Date().toISOString());
    if (!claimed) {
      const existing = this.deps.store.getPlan(patch.planId);
      if (!existing) throw new Error('找不到该确认计划，可能已清理。');
      if (existing.proposal.receipt) return { proposal: existing.proposal, receipt: existing.proposal.receipt };
      throw new Error(`该计划当前状态不可重复执行（${existing.proposal.status}）。`);
    }

    const { turnId, proposal } = claimed;
    if (typeof patch.text === 'string' && patch.text.trim()) proposal.text = patch.text.trim().slice(0, 32767);
    if (patch.action === 'create' || patch.action === 'continue') proposal.action = patch.action;
    if (patch.provider && ['codex', 'antigravity', 'claude', 'chatgpt'].includes(patch.provider)) proposal.provider = patch.provider;
    if (typeof patch.conversationId === 'string' && patch.conversationId.trim()) proposal.conversationId = patch.conversationId.trim();
    if (typeof patch.projectId === 'string' && patch.projectId.trim()) proposal.projectId = patch.projectId.trim();
    if (typeof patch.cwd === 'string' && patch.cwd.trim()) proposal.cwd = patch.cwd.trim();
    if (typeof patch.wslPath === 'string' && patch.wslPath.trim()) proposal.wslPath = patch.wslPath.trim();
    if (typeof patch.model === 'string' && patch.model.trim()) proposal.model = patch.model.trim();
    if (typeof patch.effort === 'string' && patch.effort.trim()) proposal.effort = patch.effort.trim();

    try {
      const receipt = await this.execute(proposal);
      proposal.status = receipt.ok ? 'dispatched' : 'failed';
      proposal.receipt = receipt;
      this.deps.store.finishPlan(proposal.planId, turnId, proposal);
      return { proposal, receipt };
    } catch (err) {
      const receipt: ButlerDispatchReceipt = {
        ok: false,
        provider: proposal.provider,
        ...(proposal.conversationId ? { conversationId: proposal.conversationId } : {}),
        message: err instanceof Error ? err.message : '派发失败，请检查目标端状态。',
        dispatchedAt: new Date().toISOString(),
      };
      proposal.status = 'failed';
      proposal.receipt = receipt;
      this.deps.store.finishPlan(proposal.planId, turnId, proposal);
      return { proposal, receipt };
    }
  }

  cancel(planId: string): ButlerActionProposal | undefined {
    const existing = this.deps.store.getPlan(planId);
    if (!existing) return undefined;
    if (existing.proposal.status === 'pending') {
      existing.proposal.status = 'cancelled';
      this.deps.store.finishPlan(planId, existing.turnId, existing.proposal);
    }
    return existing.proposal;
  }

  private async execute(proposal: ButlerActionProposal): Promise<ButlerDispatchReceipt> {
    const dispatchedAt = new Date().toISOString();
    switch (proposal.provider) {
      case 'codex':
        return this.dispatchCodex(proposal, dispatchedAt);
      case 'antigravity':
        return this.dispatchAntigravity(proposal, dispatchedAt);
      case 'claude':
        return this.dispatchClaude(proposal, dispatchedAt);
      case 'chatgpt':
        return this.dispatchChatGpt(proposal, dispatchedAt);
    }
  }

  private async dispatchCodex(proposal: ButlerActionProposal, dispatchedAt: string): Promise<ButlerDispatchReceipt> {
    if (this.deps.codexBridge.getStatus() !== 'ready') {
      throw new Error('Codex Desktop 当前离线，无法派发。');
    }
    let threadId = proposal.conversationId;
    if (proposal.action === 'create') {
      const started = asObj(await this.deps.codexBridge.request('thread/start', {
        ...(proposal.cwd ? { cwd: proposal.cwd } : {}),
        ...(proposal.model ? { model: proposal.model } : {}),
      }));
      threadId = typeof asObj(started.thread).id === 'string' ? String(asObj(started.thread).id) : undefined;
      if (!threadId) throw new Error('Codex 创建新对话未返回 threadId。');
    } else {
      if (!threadId) throw new Error('请先选择要继续的 Codex 对话。');
      await this.deps.codexBridge.request('thread/resume', { threadId, excludeTurns: true });
    }
    await this.deps.codexBridge.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: proposal.text }],
      clientUserMessageId: randomUUID(),
      ...(proposal.effort ? { effort: proposal.effort } : {}),
    });
    return {
      ok: true,
      provider: 'codex',
      conversationId: threadId,
      message: proposal.action === 'create' ? '已在 Codex Desktop 新开对话并发送消息。' : '已向目标 Codex 对话发送消息。',
      dispatchedAt,
    };
  }

  private async dispatchAntigravity(proposal: ButlerActionProposal, dispatchedAt: string): Promise<ButlerDispatchReceipt> {
    const config = await loadConfig(this.deps.antigravityConfigPath ?? defaultConfigPath());
    if (!config || !await installationEnabled(config)) throw new Error('Antigravity 适配器未启用。');
    const transport = await readHeartbeat(config.directory, Date.now());
    if (!transport || transport.kind !== 'native') throw new Error('Antigravity 桌面当前离线。');

    if (proposal.action === 'create') {
      const projectId = proposal.projectId
        ? (transport.createProjects.has(proposal.projectId) ? proposal.projectId : undefined)
        : (transport.createProjects.size === 1 ? transport.createProjects.keys().next().value : undefined);
      if (!projectId) {
        throw new Error(proposal.projectId
          ? '所选 Antigravity 项目当前离线或不可用，请重新选择项目。'
          : '请先明确选择要在哪个 Antigravity 项目中新建对话。');
      }
      const opId = randomUUID();
      const req = {
        opId,
        conversationId: projectId,
        mode: 'create' as const,
        revision: opId,
        text: proposal.text,
        model: proposal.model || defaultCreateModel,
        createdAt: dispatchedAt,
        expiresAt: new Date(Date.now() + 45_000).toISOString(),
      };
      await createRequest(config.directory, req);
      const op = await this.waitAgOp(config.directory, req, 20_000);
      if (op.status === 'failed' || op.status === 'state_changed') throw new Error('Antigravity 创建对话未通过，请重试。');
      if (op.status !== 'applied' && op.status !== 'accepted') {
        throw new Error('Antigravity 创建请求超时未确认，请检查桌面端后再决定是否重试。');
      }
      return {
        ok: true,
        provider: 'antigravity',
        ...(op.conversationId ? { conversationId: op.conversationId } : {}),
        message: '已在 Antigravity 新开对话并开始执行。',
        dispatchedAt,
      };
    }

    const id = proposal.conversationId?.toLowerCase();
    if (!id || !uuid.test(id)) throw new Error('请先选择要继续的 Antigravity 对话。');
    const journal = await readJournal(config.directory, Date.now(), config.enabledAt);
    const current = journal.get(id);
    const mode = current?.status === 'running' ? 'queue'
      : current?.status === 'idle' && current.revision ? 'idle' : 'native';
    const revision = mode === 'native' ? id : (current?.revision ?? current?.runRevision ?? id);
    const opId = randomUUID();
    const req = {
      opId,
      conversationId: id,
      mode: mode as 'idle' | 'native' | 'queue',
      revision,
      text: proposal.text,
      createdAt: dispatchedAt,
      expiresAt: new Date(Date.now() + (mode === 'queue' ? 30 * 60_000 : 45_000)).toISOString(),
    };
    await createRequest(config.directory, req);
    const op = await this.waitAgOp(config.directory, req, 15_000);
    if (op.status === 'failed' || op.status === 'state_changed') {
      throw new Error('目标 Antigravity 对话状态已变化，草稿未发送。');
    }
    if (mode !== 'queue' && op.status !== 'applied' && op.status !== 'accepted') {
      throw new Error('目标 Antigravity 对话派发超时未确认，请检查桌面端状态。');
    }
    return {
      ok: true,
      provider: 'antigravity',
      conversationId: id,
      message: mode === 'queue' ? '目标对话正在运行，已加入排队发送。' : '已向目标 Antigravity 对话发送消息。',
      dispatchedAt,
    };
  }

  private async waitAgOp(directory: string, req: Parameters<typeof readOperation>[1], timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const op = await readOperation(directory, req, Date.now());
      if (op.status !== 'pending' || req.mode === 'queue') return op;
      await delay(200);
    }
    return readOperation(directory, req, Date.now());
  }

  private async dispatchClaude(proposal: ButlerActionProposal, dispatchedAt: string): Promise<ButlerDispatchReceipt> {
    if (!this.deps.claudeHook) throw new Error('Claude Code 服务未挂载。');
    if (proposal.action === 'create') {
      let wslPath = proposal.wslPath;
      let projectId = proposal.projectId;
      if (!wslPath) {
        const list = await this.deps.claudeHook.listProjects();
        const chosen = projectId
          ? list.find(p => p.id === projectId)
          : (list.length === 1 ? list[0] : undefined);
        if (!chosen) {
          throw new Error(projectId
            ? '所选 WSL Claude 项目目录当前不可用，请重新选择项目。'
            : '请先明确选择 WSL Claude 项目目录。');
        }
        wslPath = chosen.wslPath;
        projectId = chosen.id;
      }
      const created = await this.deps.claudeHook.create({
        wslPath,
        ...(projectId ? { projectId } : {}),
        text: proposal.text,
        ...(proposal.model ? { model: proposal.model } : {}),
        ...(proposal.effort ? { effort: proposal.effort } : {}),
      });
      if (created.is_error) throw new Error('Claude Code 创建新对话失败。');
      return {
        ok: true,
        provider: 'claude',
        conversationId: created.conversationId,
        message: '已在 WSL Claude Code 新开对话并完成首轮提交。',
        dispatchedAt,
      };
    }
    if (!proposal.conversationId) throw new Error('请先选择要继续的 Claude 对话。');
    const sent = await this.deps.claudeHook.send({
      conversationId: proposal.conversationId,
      text: proposal.text,
      ...(proposal.model ? { model: proposal.model } : {}),
      ...(proposal.effort ? { effort: proposal.effort } : {}),
    });
    return {
      ok: true,
      provider: 'claude',
      conversationId: sent.conversationId,
      message: '已向目标 Claude Code 对话提交续聊任务。',
      dispatchedAt,
    };
  }

  private async dispatchChatGpt(proposal: ButlerActionProposal, dispatchedAt: string): Promise<ButlerDispatchReceipt> {
    if (!this.deps.chatGptHook) throw new Error('ChatGPT 服务未挂载。');
    if (proposal.action === 'continue' && !proposal.conversationId) {
      throw new Error('请先选择要继续的 ChatGPT 对话。');
    }
    const sent = await this.deps.chatGptHook.send({
      ...(proposal.action === 'continue' && proposal.conversationId ? { conversationId: proposal.conversationId } : {}),
      text: proposal.text,
      ...(proposal.model ? { model: proposal.model } : {}),
    });
    return {
      ok: true,
      provider: 'chatgpt',
      conversationId: sent.conversationId,
      message: proposal.action === 'create' ? '已在桌面 ChatGPT 新开对话并发送消息。' : '已向目标 ChatGPT 对话发送消息。',
      dispatchedAt,
    };
  }
}
