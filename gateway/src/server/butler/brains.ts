import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ButlerBrain,
  ButlerCitation,
  ButlerClaudeEffort,
  ButlerMood,
  ButlerOverview,
  ButlerProjectOption,
  ButlerProvider,
  ButlerTurn,
} from '../../shared/butler.js';
import { readAntigravityHistory } from '../providers/antigravity/history.js';
import { createRequest, defaultCreateModel, readOperation } from '../providers/antigravity/operations.js';
import {
  defaultConfigPath,
  installationEnabled,
  loadConfig,
  readHeartbeat,
  readJournal,
  uuid,
} from '../providers/antigravity/state.js';
import type { ButlerStore, SearchEvidenceHit } from './store.js';

export interface ProposedActionDraft {
  action: 'continue' | 'create';
  provider: ButlerProvider;
  conversationId?: string;
  targetQuery?: string;
  projectQuery?: string;
  text: string;
  model?: string;
  effort?: string;
}

export interface BrainResponse {
  reply: string;
  mood: ButlerMood;
  citedIds: string[];
  proposedAction?: ProposedActionDraft;
  actualBrain: ButlerBrain;
  actualEffort?: ButlerClaudeEffort;
  fallbackNote?: string;
}

export interface ButlerBrainCall {
  brain: ButlerBrain;
  effort?: ButlerClaudeEffort;
  userText: string;
  personaEnabled: boolean;
  overview: ButlerOverview;
  evidence: Array<{ code: string; hit: SearchEvidenceHit }>;
  projects: ButlerProjectOption[];
  recentTurns: ButlerTurn[];
  needCrossBrainSync: boolean;
}

export interface ButlerBrainsDeps {
  store: ButlerStore;
  antigravityConfigPath?: string;
  workspaceWinPath?: string;
  workspaceWslPath?: string;
  wslDistro?: string;
  wslUser?: string;
  runClaudeCli?: (input: { prompt: string; sessionId?: string; effort: ButlerClaudeEffort }) => Promise<{ sessionId?: string; result: string; isError: boolean }>;
  runAntigravityTurn?: (input: { prompt: string; conversationId?: string }) => Promise<{ conversationId?: string; result: string }>;
}

const DEFAULT_WIN_WORKSPACE = process.env.DESKDUO_BUTLER_WIN_WORKSPACE ?? path.join(homedir(), '.deskduo', 'butler-workspace');
const DEFAULT_WSL_WORKSPACE = process.env.DESKDUO_BUTLER_WSL_WORKSPACE ?? '/tmp/agentrelay-butler-workspace';
const MAX_TURNS_BEFORE_ROLLOVER = 35;

const FIND_CLAUDE_BIN = 'BIN=$(find "$HOME/.config/Claude/claude-code" -maxdepth 3 -type f -name claude 2>/dev/null | sort -V | tail -n 1); [ -n "$BIN" ] || BIN=$(command -v claude); ';

function formatOverviewForPrompt(overview: ButlerOverview): string {
  const fmtCards = (cards: ButlerOverview['sections']['running'], limit = 6) =>
    cards.slice(0, limit).map(c =>
      `- [${c.provider}] ${c.title} (id=${c.conversationId}, project=${c.project ?? '-'}, status=${c.status}, updated=${c.updatedAt}${c.summary ? `, latest="${c.summary.slice(0, 90)}"` : ''})`
    ).join('\n') || '(none)';
  return [
    `Providers: codex=${overview.providers.codex.ready ? 'ready' : 'offline'}(${overview.providers.codex.running} running), antigravity=${overview.providers.antigravity.ready ? 'ready' : 'offline'}(${overview.providers.antigravity.running} running), claude=${overview.providers.claude.ready ? 'ready' : 'offline'}(${overview.providers.claude.running} running), chatgpt=${overview.providers.chatgpt.ready ? 'ready' : 'offline'}(${overview.providers.chatgpt.running} running)`,
    `Waiting Approvals (${overview.sections.approvals.length}):\n${fmtCards(overview.sections.approvals, 6)}`,
    `Running (${overview.sections.running.length}):\n${fmtCards(overview.sections.running, 8)}`,
    `Recent Completed / Active 24h (${overview.sections.recentCompleted.length}):\n${fmtCards(overview.sections.recentCompleted, 8)}`,
    `Attention / Errors (${overview.sections.attention.length}):\n${fmtCards(overview.sections.attention, 6)}`,
  ].join('\n');
}

export function buildButlerPrompt(call: ButlerBrainCall): string {
  const evidenceText = call.evidence.length
    ? call.evidence.map(({ code, hit }) =>
      `[${code}] provider=${hit.provider} convId=${hit.conversationId} title="${hit.title}" project="${hit.project ?? '-'}" time="${hit.createdAt ?? 'unknown'}" role=${hit.role}\nEXCERPT: ${hit.text.slice(0, 700)}`
    ).join('\n\n')
    : '(No matching conversation excerpts found in local index.)';

  const projectsText = call.projects.slice(0, 24).map(p =>
    `- [${p.provider}] name="${p.name}" id="${p.id}"${p.cwd ? ` cwd="${p.cwd}"` : ''}${p.wslPath ? ` wslPath="${p.wslPath}"` : ''}`
  ).join('\n') || '(none)';

  const syncText = call.needCrossBrainSync && call.recentTurns.length
    ? '\n<cross_brain_sync>\nRecent turns from the same Amadeus Butler conversation (handled by the other brain):\n'
      + call.recentTurns.slice(-4).map(t => `[${t.role}${t.brain ? `/${t.brain}` : ''}] ${t.text.slice(0, 350)}`).join('\n')
      + '\n</cross_brain_sync>\n'
    : '';

  const personaRule = call.personaEnabled
    ? 'Style: Respond in natural Chinese with a light, composed Makise Kurisu (Amadeus) scientific-partner tone (crisp, intelligent, occasional gentle tsundere remark ONLY in opening/closing sentence). NEVER fabricate numbers or alter technical/experimental facts for roleplay.'
    : 'Style: Respond in concise, plain, direct Chinese without roleplay.';

  return [
    'You are the Amadeus Butler inside AgentRelay, supervising the user\'s four AI agents (Antigravity, Codex, WSL Claude Code, ChatGPT).',
    'STRICT EXECUTION RULES:',
    '1. DO NOT invoke ANY tools, shell commands, file reads/writes, web searches, or subagents. Answer purely from the attached snapshot and evidence pack.',
    '2. Ground every experimental metric, bug detail, or historical conclusion strictly in the provided [E#] excerpts. If evidence is missing or ambiguous, explicitly say so and never invent numbers.',
    '3. If the user asks to open a NEW conversation or CONTINUE an existing conversation in one of the 4 agents, fill `proposedAction` so the user can review and confirm on mobile. Do NOT pretend you already executed it.',
    `4. ${personaRule}`,
    '5. Output ONLY a single valid JSON object (no markdown commentary outside JSON) with this exact schema:',
    '{"reply":"string (Chinese)","mood":"idle|thinking|speaking|happy|alert|uncertain","citedIds":["E1"],"proposedAction":null | {"action":"create|continue","provider":"codex|antigravity|claude|chatgpt","conversationId":"optional exact id from snapshot/evidence","targetQuery":"optional title/keyword to match","projectQuery":"optional project name/path for create","text":"exact prompt to send to target agent","model":"optional model id","effort":"optional effort"}}',
    syncText,
    '<live_overview>',
    formatOverviewForPrompt(call.overview),
    '</live_overview>',
    '<available_projects>',
    projectsText,
    '</available_projects>',
    '<evidence_pack>',
    evidenceText,
    '</evidence_pack>',
    '<user_message>',
    call.userText,
    '</user_message>',
  ].join('\n');
}

export function parseBrainJson(raw: string): { reply: string; mood: ButlerMood; citedIds: string[]; proposedAction?: ProposedActionDraft } {
  const trimmed = raw.trim();
  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const obj = JSON.parse(candidate) as Record<string, unknown>;
      if (typeof obj.reply === 'string' && obj.reply.trim()) {
        const validMoods: ButlerMood[] = ['idle', 'listening', 'thinking', 'speaking', 'happy', 'alert', 'uncertain'];
        const mood: ButlerMood = validMoods.includes(obj.mood as ButlerMood) ? (obj.mood as ButlerMood) : 'speaking';
        const citedIds = Array.isArray(obj.citedIds)
          ? obj.citedIds.filter((v): v is string => typeof v === 'string' && /^E\d+$/i.test(v.trim())).map(v => v.trim().toUpperCase())
          : [];
        const pa = obj.proposedAction && typeof obj.proposedAction === 'object' ? obj.proposedAction as Record<string, unknown> : null;
        let proposedAction: ProposedActionDraft | undefined;
        if (pa && (pa.action === 'create' || pa.action === 'continue')
          && ['codex', 'antigravity', 'claude', 'chatgpt'].includes(String(pa.provider))
          && typeof pa.text === 'string' && pa.text.trim()) {
          proposedAction = {
            action: pa.action,
            provider: pa.provider as ButlerProvider,
            ...(typeof pa.conversationId === 'string' && pa.conversationId.trim() ? { conversationId: pa.conversationId.trim() } : {}),
            ...(typeof pa.targetQuery === 'string' && pa.targetQuery.trim() ? { targetQuery: pa.targetQuery.trim() } : {}),
            ...(typeof pa.projectQuery === 'string' && pa.projectQuery.trim() ? { projectQuery: pa.projectQuery.trim() } : {}),
            text: pa.text.trim().slice(0, 8000),
            ...(typeof pa.model === 'string' && pa.model.trim() ? { model: pa.model.trim() } : {}),
            ...(typeof pa.effort === 'string' && pa.effort.trim() ? { effort: pa.effort.trim() } : {}),
          };
        }
        return { reply: obj.reply.trim(), mood, citedIds, ...(proposedAction ? { proposedAction } : {}) };
      }
    } catch { /* try next candidate */ }
  }

  return {
    reply: trimmed || '当前没有拿到有效回复，请稍后重试。',
    mood: 'uncertain',
    citedIds: [],
  };
}

export function verifyCitations(citedIds: string[], evidence: Array<{ code: string; hit: SearchEvidenceHit }>): ButlerCitation[] {
  const byCode = new Map(evidence.map(e => [e.code.toUpperCase(), e.hit]));
  const seen = new Set<string>();
  const out: ButlerCitation[] = [];
  for (const id of citedIds) {
    const key = id.toUpperCase();
    if (seen.has(key)) continue;
    const hit = byCode.get(key);
    if (!hit) continue;
    seen.add(key);
    out.push({
      id: key,
      provider: hit.provider,
      conversationId: hit.conversationId,
      title: hit.title,
      ...(hit.project ? { project: hit.project } : {}),
      ...(hit.createdAt ? { timestamp: hit.createdAt } : {}),
      role: hit.role,
      excerpt: hit.text.replace(/\s+/g, ' ').slice(0, 260),
      verified: true,
    });
  }
  return out;
}

export class ButlerBrains {
  private readonly winWorkspace: string;
  private readonly wslWorkspace: string;
  private readonly distro: string;
  private readonly wslUser: string;

  constructor(private readonly deps: ButlerBrainsDeps) {
    this.winWorkspace = deps.workspaceWinPath ?? DEFAULT_WIN_WORKSPACE;
    this.wslWorkspace = deps.workspaceWslPath ?? DEFAULT_WSL_WORKSPACE;
    this.distro = deps.wslDistro ?? process.env.DESKDUO_CLAUDE_WSL_DISTRO ?? 'Decodo-WSL';
    this.wslUser = deps.wslUser ?? process.env.DESKDUO_CLAUDE_WSL_USER ?? '';
  }

  async invoke(call: ButlerBrainCall): Promise<BrainResponse> {
    const prompt = buildButlerPrompt(call);
    if (call.brain === 'antigravity') {
      try {
        const res = await this.callAntigravity(prompt);
        const parsed = parseBrainJson(res.result);
        return { ...parsed, actualBrain: 'antigravity' };
      } catch (err) {
        const fallbackNote = `Antigravity 管家会话暂不可用（${err instanceof Error ? err.message : '离线'}），已自动回退至 Claude Opus 5.6 medium。`;
        const claudeRes = await this.callClaude(prompt, 'medium');
        const parsed = parseBrainJson(claudeRes.result);
        return {
          ...parsed,
          actualBrain: 'claude',
          actualEffort: 'medium',
          fallbackNote,
        };
      }
    }

    const effort: ButlerClaudeEffort = call.effort ?? 'low';
    const res = await this.callClaude(prompt, effort);
    const parsed = parseBrainJson(res.result);
    return { ...parsed, actualBrain: 'claude', actualEffort: effort };
  }

  private async callClaude(prompt: string, effort: ButlerClaudeEffort): Promise<{ sessionId?: string; result: string }> {
    let sessionId = this.deps.store.getMeta('claude_session_id');
    const turns = Number(this.deps.store.getMeta('claude_turns') ?? '0');
    if (turns >= MAX_TURNS_BEFORE_ROLLOVER) {
      sessionId = undefined;
      this.deps.store.deleteMeta('claude_session_id');
      this.deps.store.setMeta('claude_turns', '0');
    }

    const exec = this.deps.runClaudeCli ?? (input => this.spawnClaudeReadOnly(input));
    let response = await exec({ prompt, ...(sessionId ? { sessionId } : {}), effort });
    if (response.isError && sessionId) {
      // Retry once with a fresh dedicated butler session if prior session expired or overflowed.
      this.deps.store.deleteMeta('claude_session_id');
      this.deps.store.setMeta('claude_turns', '0');
      response = await exec({ prompt, effort });
    }
    if (response.isError || !response.result.trim()) {
      throw new Error('Claude Code 管家调用失败或返回空结果。');
    }
    if (response.sessionId && uuid.test(response.sessionId)) {
      const normalized = response.sessionId.toLowerCase();
      this.deps.store.setMeta('claude_session_id', normalized);
      this.deps.store.registerHiddenId('claude', normalized);
      this.deps.store.setMeta('claude_turns', String((sessionId === normalized ? turns : 0) + 1));
    }
    return response;
  }

  private async spawnClaudeReadOnly(input: { prompt: string; sessionId?: string; effort: ButlerClaudeEffort }) {
    await mkdir(this.winWorkspace, { recursive: true }).catch(() => {});
    const resumePart = input.sessionId ? '--resume "$1" ' : '';
    const cmd = 'mkdir -p ' + JSON.stringify(this.wslWorkspace) + ' && cd ' + JSON.stringify(this.wslWorkspace) + ' && '
      + FIND_CLAUDE_BIN
      + 'exec "$BIN" -p '
      + resumePart
      + '--model claude-opus-5-6 --effort ' + input.effort
      + ' --permission-mode plan --permission-prompts none'
      + ' --disallowedTools Bash,Edit,Write,NotebookEdit'
      + ' --settings "$HOME/.claude/agy_discuss_settings.json"'
      + ' --output-format json';
    const argv = [
      '-d', this.distro,
      ...(this.wslUser ? ['-u', this.wslUser] : []),
      '-e', 'bash', '-lc', cmd,
      ...(input.sessionId ? ['--', input.sessionId] : []),
    ];

    return new Promise<{ sessionId?: string; result: string; isError: boolean }>((resolve, reject) => {
      const child = spawn('wsl.exe', argv, { windowsHide: true, timeout: 150_000 });
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (stdout.length < 4 * 1024 * 1024) stdout += chunk;
      });
      child.stderr.resume();
      child.once('error', err => reject(err));
      child.once('close', code => {
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>;
          const sid = typeof parsed.session_id === 'string' ? parsed.session_id : undefined;
          const result = typeof parsed.result === 'string' ? parsed.result : '';
          resolve({
            ...(sid ? { sessionId: sid } : {}),
            result,
            isError: code !== 0 || parsed.is_error === true || !result.trim(),
          });
        } catch {
          resolve({ result: stdout.trim(), isError: code !== 0 || !stdout.trim() });
        }
      });
      child.stdin.end(input.prompt, 'utf8');
    });
  }

  private async callAntigravity(prompt: string): Promise<{ conversationId?: string; result: string }> {
    let conversationId = this.deps.store.getMeta('ag_conversation_id');
    const turns = Number(this.deps.store.getMeta('ag_turns') ?? '0');
    if (turns >= MAX_TURNS_BEFORE_ROLLOVER) {
      conversationId = undefined;
      this.deps.store.deleteMeta('ag_conversation_id');
      this.deps.store.setMeta('ag_turns', '0');
    }

    if (this.deps.runAntigravityTurn) {
      const res = await this.deps.runAntigravityTurn({ prompt, ...(conversationId ? { conversationId } : {}) });
      if (res.conversationId && uuid.test(res.conversationId)) {
        const normalized = res.conversationId.toLowerCase();
        this.deps.store.setMeta('ag_conversation_id', normalized);
        this.deps.store.registerHiddenId('antigravity', normalized);
        this.deps.store.setMeta('ag_turns', String((conversationId === normalized ? turns : 0) + 1));
      }
      return res;
    }

    const config = await loadConfig(this.deps.antigravityConfigPath ?? defaultConfigPath());
    if (!config || !await installationEnabled(config)) {
      throw new Error('Antigravity 适配器未启用');
    }
    const now = Date.now();
    const transport = await readHeartbeat(config.directory, now);
    if (!transport || transport.kind !== 'native') {
      throw new Error('Antigravity 桌面离线');
    }

    const dispatchedAt = new Date().toISOString();
    let targetId: string;
    if (!conversationId) {
      const firstProject = transport.createProjects.values().next().value;
      if (!firstProject) throw new Error('Antigravity 无可用创建项目');
      const opId = randomUUID();
      await createRequest(config.directory, {
        opId,
        conversationId: firstProject.id,
        mode: 'create',
        revision: opId,
        text: prompt,
        model: defaultCreateModel,
        createdAt: dispatchedAt,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const created = await this.waitForOperation(config.directory, {
        opId, conversationId: firstProject.id, mode: 'create', revision: opId, text: prompt,
        createdAt: dispatchedAt, expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }, 30_000);
      if (!created.conversationId || !uuid.test(created.conversationId)) {
        throw new Error('未能创建 Antigravity 管家专用会话');
      }
      targetId = created.conversationId.toLowerCase();
      this.deps.store.setMeta('ag_conversation_id', targetId);
      this.deps.store.registerHiddenId('antigravity', targetId);
      this.deps.store.setMeta('ag_turns', '1');
    } else {
      targetId = conversationId;
      const journal = await readJournal(config.directory, Date.now(), config.enabledAt);
      const current = journal.get(targetId);
      const mode = current?.status === 'idle' && current.revision ? 'idle' : 'native';
      const revision = mode === 'idle' ? current!.revision! : targetId;
      const opId = randomUUID();
      const req = {
        opId,
        conversationId: targetId,
        mode: mode as 'idle' | 'native',
        revision,
        text: prompt,
        createdAt: dispatchedAt,
        expiresAt: new Date(Date.now() + 45_000).toISOString(),
      };
      await createRequest(config.directory, req);
      const op = await this.waitForOperation(config.directory, req, 20_000);
      if (op.status === 'failed' || op.status === 'state_changed') {
        // Reset dedicated AG session if stale and retry cleanly on next call
        this.deps.store.deleteMeta('ag_conversation_id');
        throw new Error(`Antigravity 管家会话状态变更 (${op.status})`);
      }
      this.deps.store.setMeta('ag_turns', String(turns + 1));
    }

    // Poll journal + transcript until the dedicated Antigravity butler turn finishes.
    const deadline = Date.now() + 110_000;
    let sawStarted = false;
    while (Date.now() < deadline) {
      await delay(500);
      const journal = await readJournal(config.directory, Date.now(), config.enabledAt);
      const conv = journal.get(targetId);
      if (conv?.lastHook?.kind === 'started' && conv.lastHook.at >= dispatchedAt) sawStarted = true;
      if (conv?.status === 'idle' && conv.lastHook?.kind === 'stopped' && conv.lastHook.at >= dispatchedAt) {
        const page = await readAntigravityHistory(config.transcriptRoot, targetId, { limit: 10 }).catch(() => undefined);
        const reply = [...(page?.items ?? [])].reverse().find(i => i.kind === 'assistant' && i.text.trim())?.text;
        if (reply) return { conversationId: targetId, result: reply };
      }
      if (!sawStarted && Date.now() - Date.parse(dispatchedAt) > 25_000) {
        const page = await readAntigravityHistory(config.transcriptRoot, targetId, { limit: 6 }).catch(() => undefined);
        const latestAssistant = [...(page?.items ?? [])].reverse().find(i =>
          i.kind === 'assistant' && i.text.trim() && (!i.createdAt || i.createdAt >= dispatchedAt));
        if (latestAssistant) return { conversationId: targetId, result: latestAssistant.text };
      }
    }
    throw new Error('等待 Antigravity 管家回复超时');
  }

  private async waitForOperation(directory: string, request: Parameters<typeof readOperation>[1], timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const op = await readOperation(directory, request, Date.now());
      if (op.status !== 'pending') return op;
      await delay(250);
    }
    throw new Error('Antigravity 操作确认超时');
  }
}
