import { randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import path from 'node:path';
import type {
  ButlerBrainMode,
  ButlerConfig,
  ButlerProvider,
  ButlerStatePayload,
  ButlerTurn,
} from '../../shared/butler.js';
import type { CodexBridge } from '../codex-bridge.js';
import type { RecentNotifications } from '../recent-notifications.js';
import { ButlerBrains, verifyCitations, type ButlerBrainsDeps } from './brains.js';
import { readLive2dManifest, serveLive2dFile } from './assets.js';
import { ButlerDispatcher, type ConfirmPlanPatch } from './dispatcher.js';
import { ButlerIndexer, type ChatGptButlerHook, type ClaudeButlerHook } from './indexer.js';
import { routeButlerBrain } from './router-logic.js';
import { ButlerStore } from './store.js';

export interface ButlerServiceOptions {
  dataDir: string;
  codexBridge: CodexBridge;
  recentNotifications: RecentNotifications;
  antigravityConfigPath?: string;
  claudeHook?: ClaudeButlerHook;
  chatGptHook?: ChatGptButlerHook;
  checkWriteOrigin?: (origin?: string) => void;
  clock?: () => number;
  brainsOverride?: Partial<ButlerBrainsDeps>;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

export class ButlerService {
  readonly store: ButlerStore;
  readonly indexer: ButlerIndexer;
  readonly brains: ButlerBrains;
  readonly dispatcher: ButlerDispatcher;
  private askChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: ButlerServiceOptions) {
    const dbPath = opts.dataDir === ':memory:' ? ':memory:' : path.join(opts.dataDir, 'butler', 'butler.sqlite');
    this.store = new ButlerStore(dbPath);
    this.indexer = new ButlerIndexer({
      store: this.store,
      codexBridge: opts.codexBridge,
      recentNotifications: opts.recentNotifications,
      ...(opts.antigravityConfigPath ? { antigravityConfigPath: opts.antigravityConfigPath } : {}),
      ...(opts.claudeHook ? { claudeHook: opts.claudeHook } : {}),
      ...(opts.chatGptHook ? { chatGptHook: opts.chatGptHook } : {}),
      ...(opts.clock ? { clock: opts.clock } : {}),
    });
    this.brains = new ButlerBrains({
      store: this.store,
      ...(opts.antigravityConfigPath ? { antigravityConfigPath: opts.antigravityConfigPath } : {}),
      ...(opts.brainsOverride ?? {}),
    });
    this.dispatcher = new ButlerDispatcher({
      store: this.store,
      codexBridge: opts.codexBridge,
      ...(opts.antigravityConfigPath ? { antigravityConfigPath: opts.antigravityConfigPath } : {}),
      ...(opts.claudeHook ? { claudeHook: opts.claudeHook } : {}),
      ...(opts.chatGptHook ? { chatGptHook: opts.chatGptHook } : {}),
    });
  }

  isHidden(provider: 'claude' | 'antigravity', id: string): boolean {
    if (!id) return false;
    return this.store.getHiddenIds(provider).has(id.toLowerCase());
  }

  close() {
    this.store.close();
  }

  async getState(refresh = false): Promise<ButlerStatePayload> {
    const overview = await this.indexer.refresh(refresh);
    return {
      overview,
      turns: this.store.listTurns(60),
      config: this.store.getConfig(),
      projects: this.indexer.getProjects(),
      brains: {
        claudeSessionActive: Boolean(this.store.getMeta('claude_session_id')),
        antigravitySessionActive: Boolean(this.store.getMeta('ag_conversation_id')),
      },
    };
  }

  ask(input: { text: string; brainMode?: ButlerBrainMode; personaEnabled?: boolean }): Promise<{
    userTurn: ButlerTurn;
    assistantTurn: ButlerTurn;
    overview: ButlerStatePayload['overview'];
    brains: ButlerStatePayload['brains'];
  }> {
    const run = async () => {
      const clean = input.text.trim();
      if (!clean || clean.length > 12_000) throw new Error('提问内容为空或过长。');

      const overview = await this.indexer.refresh(false);
      const hits = this.store.searchEvidence(clean, 8);
      const evidence = hits.map((hit, i) => ({ code: `E${i + 1}`, hit }));
      const config = this.store.getConfig();
      const mode: ButlerBrainMode = input.brainMode ?? config.defaultBrainMode;
      const personaEnabled = typeof input.personaEnabled === 'boolean' ? input.personaEnabled : config.personaEnabled;
      const decision = routeButlerBrain({
        text: clean,
        mode,
        hasEvidenceHits: hits.length > 0,
      });

      const recentTurns = this.store.listTurns(8);
      const lastBrain = this.store.getMeta('last_brain');
      const needCrossBrainSync = Boolean(lastBrain && lastBrain !== decision.brain);

      const nowIso = new Date((this.opts.clock ?? Date.now)()).toISOString();
      const userTurn: ButlerTurn = {
        id: randomUUID(),
        role: 'user',
        text: clean,
        at: nowIso,
      };
      this.store.addTurn(userTurn);

      const brainRes = await this.brains.invoke({
        brain: decision.brain,
        ...(decision.effort ? { effort: decision.effort } : {}),
        userText: clean,
        personaEnabled,
        overview,
        evidence,
        projects: this.indexer.getProjects(),
        recentTurns,
        needCrossBrainSync,
      });

      this.store.setMeta('last_brain', brainRes.actualBrain);
      const citations = verifyCitations(brainRes.citedIds, evidence);
      const assistantTurnId = randomUUID();
      const proposal = brainRes.proposedAction
        ? this.dispatcher.buildProposal(brainRes.proposedAction, this.indexer.getProjects())
        : undefined;
      if (proposal) {
        this.store.savePlan(assistantTurnId, proposal);
      }

      const routeReason = brainRes.fallbackNote
        ? brainRes.fallbackNote
        : decision.reason;

      const assistantTurn: ButlerTurn = {
        id: assistantTurnId,
        role: 'assistant',
        text: brainRes.reply,
        at: new Date((this.opts.clock ?? Date.now)()).toISOString(),
        brain: brainRes.actualBrain,
        ...(brainRes.actualEffort ? { effort: brainRes.actualEffort } : {}),
        routeReason,
        mood: brainRes.mood,
        ...(citations.length ? { citations } : {}),
        ...(proposal ? { proposal } : {}),
      };
      this.store.addTurn(assistantTurn);

      return {
        userTurn,
        assistantTurn,
        overview: this.indexer.buildOverview(),
        brains: {
          claudeSessionActive: Boolean(this.store.getMeta('claude_session_id')),
          antigravitySessionActive: Boolean(this.store.getMeta('ag_conversation_id')),
        },
      };
    };

    const next = this.askChain.then(run, run);
    this.askChain = next.catch(() => {});
    return next;
  }

  router() {
    const r = express.Router();
    r.use((req: Request, res: Response, next) => {
      res.set('Cache-Control', 'no-store');
      if (req.method === 'POST') this.opts.checkWriteOrigin?.(req.get('origin'));
      next();
    });

    r.get('/state', async (req, res) => {
      try {
        const refresh = req.query.refresh === '1';
        res.json(await this.getState(refresh));
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : '读取管家状态失败。' });
      }
    });

    r.post('/refresh', async (_req, res) => {
      try {
        const overview = await this.indexer.refresh(true);
        res.json({ overview, projects: this.indexer.getProjects() });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : '刷新索引失败。' });
      }
    });

    r.post('/ask', async (req, res) => {
      try {
        const body = asObj(req.body);
        const text = typeof body.text === 'string' ? body.text : '';
        const brainMode = body.brainMode === 'auto' || body.brainMode === 'claude' || body.brainMode === 'antigravity'
          ? body.brainMode : undefined;
        const personaEnabled = typeof body.personaEnabled === 'boolean' ? body.personaEnabled : undefined;
        const result = await this.ask({
          text,
          ...(brainMode ? { brainMode } : {}),
          ...(personaEnabled !== undefined ? { personaEnabled } : {}),
        });
        res.json(result);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : '管家回复失败，请重试。' });
      }
    });

    r.post('/confirm', async (req, res) => {
      try {
        const body = asObj(req.body);
        const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
        if (!planId) { res.status(400).json({ error: '缺少 planId。' }); return; }
        const patch: ConfirmPlanPatch = {
          planId,
          ...(typeof body.text === 'string' ? { text: body.text } : {}),
          ...(body.action === 'create' || body.action === 'continue' ? { action: body.action } : {}),
          ...(typeof body.provider === 'string' && ['codex', 'antigravity', 'claude', 'chatgpt'].includes(body.provider)
            ? { provider: body.provider as ButlerProvider } : {}),
          ...(typeof body.conversationId === 'string' ? { conversationId: body.conversationId } : {}),
          ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
          ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
          ...(typeof body.wslPath === 'string' ? { wslPath: body.wslPath } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
        };
        res.json(await this.dispatcher.confirm(patch));
      } catch (err) {
        res.status(409).json({ error: err instanceof Error ? err.message : '执行派发失败。' });
      }
    });

    r.post('/cancel', (req, res) => {
      const body = asObj(req.body);
      const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
      if (!planId) { res.status(400).json({ error: '缺少 planId。' }); return; }
      const proposal = this.dispatcher.cancel(planId);
      if (!proposal) { res.status(404).json({ error: '找不到该计划。' }); return; }
      res.json({ proposal });
    });

    r.post('/config', (req, res) => {
      const body = asObj(req.body);
      const patch: Partial<ButlerConfig> = {
        ...(typeof body.personaEnabled === 'boolean' ? { personaEnabled: body.personaEnabled } : {}),
        ...(typeof body.ttsEnabled === 'boolean' ? { ttsEnabled: body.ttsEnabled } : {}),
        ...(body.defaultBrainMode === 'auto' || body.defaultBrainMode === 'claude' || body.defaultBrainMode === 'antigravity'
          ? { defaultBrainMode: body.defaultBrainMode } : {}),
      };
      res.json({ config: this.store.updateConfig(patch) });
    });

    r.get('/live2d/manifest', async (_req, res) => {
      try {
        res.json(await readLive2dManifest());
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : '读取 Live2D 清单失败。' });
      }
    });

    r.get('/live2d/file/*relPath', async (req, res) => {
      const raw = (req.params as Record<string, string | string[] | undefined>).relPath;
      const rel = Array.isArray(raw) ? raw.join('/') : (raw ?? '');
      await serveLive2dFile(req, res, rel);
    });

    r.post('/clear', (_req, res) => {
      this.store.clearTurns();
      this.store.deleteMeta('claude_session_id');
      this.store.deleteMeta('ag_conversation_id');
      this.store.deleteMeta('claude_turns');
      this.store.deleteMeta('ag_turns');
      this.store.deleteMeta('last_brain');
      res.json({ ok: true });
    });

    return r;
  }
}
