import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { CodexBridge } from '../codex-bridge.js';
import { RecentNotifications } from '../recent-notifications.js';
import { readLive2dManifest, serveLive2dFile } from './assets.js';
import { routeButlerBrain } from './router-logic.js';
import { ButlerService } from './router.js';
import { ButlerStore, toSearchTokens } from './store.js';

describe('ButlerStore SQLite FTS5 Chinese bigram search', () => {
  it('indexes and recalls 2-char Chinese terms and technical error codes accurately', () => {
    const store = new ButlerStore(':memory:');
    try {
      expect(toSearchTokens('实验进展 E_CONN_RESET')).toContain('实验');
      expect(toSearchTokens('实验进展 E_CONN_RESET')).toContain('e_conn_reset');

      store.upsertConversation({
        provider: 'antigravity',
        conversationId: '11111111-1111-4111-8111-111111111111',
        title: '神经解码实验记录',
        project: 'universal',
        status: 'idle',
        updatedAt: '2026-12-26T04:00:00.000Z',
        pendingCount: 0,
      });
      store.upsertMessages([
        {
          id: 'm1',
          provider: 'antigravity',
          conversationId: '11111111-1111-4111-8111-111111111111',
          role: 'assistant',
          createdAt: '2026-12-26T04:00:00.000Z',
          text: 'EXP-32 Perich 跨天实验验证完成，测试集 R² = 0.742，未出现 E_CONN_RESET。',
        },
      ]);

      const hitCjk = store.searchEvidence('实验', 5);
      expect(hitCjk.length).toBe(1);
      expect(hitCjk[0]!.text).toContain('0.742');

      const hitCode = store.searchEvidence('E_CONN_RESET', 5);
      expect(hitCode.length).toBe(1);

      // Registering a conversation as hidden butler session purges it from index immediately.
      store.registerHiddenId('antigravity', '11111111-1111-4111-8111-111111111111');
      expect(store.getHiddenIds('antigravity').has('11111111-1111-4111-8111-111111111111')).toBe(true);
      expect(store.searchEvidence('实验', 5).length).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe('routeButlerBrain dual-brain + effort policy', () => {
  it('routes ML/LLM questions to Antigravity, experiment/history questions to Claude medium, and casual questions to Claude low', () => {
    expect(routeButlerBrain({ text: '你好', mode: 'auto' })).toMatchObject({
      brain: 'claude',
      effort: 'low',
    });
    expect(routeButlerBrain({ text: '帮我汇总今天有哪些对话完成了，哪些在报错？', mode: 'auto' })).toMatchObject({
      brain: 'claude',
      effort: 'medium',
    });
    expect(routeButlerBrain({ text: 'Transformer 的注意力机制在神经解码 NDT3 里怎么做微调？', mode: 'auto' })).toMatchObject({
      brain: 'antigravity',
    });
    expect(routeButlerBrain({ text: '你好', mode: 'antigravity' })).toMatchObject({
      brain: 'antigravity',
    });
    expect(routeButlerBrain({ text: 'Transformer 微调', mode: 'claude' })).toMatchObject({
      brain: 'claude',
      effort: 'medium',
    });
  });
});

describe('ButlerService end-to-end dual-brain isolation, citation verification, and safe dispatch', () => {
  it('persists single pinned sessions per brain, syncs context across brains, verifies citations, and prevents double-dispatch', async () => {
    const claudeSessionId = randomUUID();
    const agSessionId = randomUUID();
    const claudeCalls: Array<{ prompt: string; sessionId?: string; effort: string }> = [];
    const agCalls: Array<{ prompt: string; conversationId?: string }> = [];
    const codexRequests: Array<{ method: string; params: unknown }> = [];

    const mockCodexBridge = {
      getStatus: () => 'ready',
      request: vi.fn(async (method: string, params: unknown) => {
        codexRequests.push({ method, params });
        if (method === 'thread/list') return { data: [] };
        if (method === 'thread/start') return { thread: { id: 'codex-new-thread-1' } };
        if (method === 'turn/start') return { turn: { id: 'turn-1' } };
        return {};
      }),
    } as unknown as CodexBridge;

    const service = new ButlerService({
      dataDir: ':memory:',
      codexBridge: mockCodexBridge,
      recentNotifications: new RecentNotifications(),
      antigravityConfigPath: path.join(os.tmpdir(), 'nonexistent-antigravity-config.json'),
      brainsOverride: {
        runClaudeCli: async input => {
          claudeCalls.push(input);
          return {
            sessionId: claudeSessionId,
            result: JSON.stringify({
              reply: '根据记录 [E1]，上次测试全部通过。我已起草了在 Codex 新开对话的方案，请确认。',
              mood: 'happy',
              citedIds: ['E1', 'E99'],
              proposedAction: {
                action: 'create',
                provider: 'codex',
                text: '帮我检查最新的语音模块测试',
              },
            }),
            isError: false,
          };
        },
        runAntigravityTurn: async input => {
          agCalls.push(input);
          return {
            conversationId: agSessionId,
            result: JSON.stringify({
              reply: '从大模型微调角度看，LoRA 秩 8 已经足够。',
              mood: 'speaking',
              citedIds: [],
            }),
            isError: false,
          };
        },
      },
    });

    try {
      service.store.upsertConversation({
        provider: 'claude',
        conversationId: '22222222-2222-4222-8222-222222222222',
        title: '语音模块复核',
        project: 'agentrelay',
        status: 'idle',
        updatedAt: '2026-12-26T04:10:00.000Z',
        pendingCount: 0,
      });
      service.store.upsertMessages([
        {
          id: 'c1',
          provider: 'claude',
          conversationId: '22222222-2222-4222-8222-222222222222',
          role: 'assistant',
          createdAt: '2026-12-26T04:10:00.000Z',
          text: '语音模块全量测试 190 项全部通过。',
        },
      ]);

      // Turn 1: Conversation/experiment check -> Claude Opus 5.6 medium
      const t1 = await service.ask({ text: '帮我查一下语音模块测试结果，并在 Codex 开新对话继续检查' });
      expect(t1.assistantTurn.brain).toBe('claude');
      expect(t1.assistantTurn.effort).toBe('medium');
      expect(claudeCalls[0]!.effort).toBe('medium');
      expect(claudeCalls[0]!.sessionId).toBeUndefined();
      // Only verified E1 survives; hallucinated E99 is stripped
      expect(t1.assistantTurn.citations?.map(c => c.id)).toEqual(['E1']);
      expect(service.isHidden('claude', claudeSessionId)).toBe(true);

      // Confirm proposed action -> dispatches once to Codex, second confirm returns cached receipt without double-sending
      const planId = t1.assistantTurn.proposal!.planId;
      const confirmed1 = await service.dispatcher.confirm({ planId });
      expect(confirmed1.receipt.ok).toBe(true);
      expect(confirmed1.receipt.conversationId).toBe('codex-new-thread-1');
      const startCallsAfterFirst = codexRequests.filter(r => r.method === 'thread/start').length;
      expect(startCallsAfterFirst).toBe(1);

      const confirmed2 = await service.dispatcher.confirm({ planId });
      expect(confirmed2.receipt.conversationId).toBe('codex-new-thread-1');
      expect(codexRequests.filter(r => r.method === 'thread/start').length).toBe(1);

      // Turn 2: ML / LLM question -> switches to Antigravity with <cross_brain_sync>
      const t2 = await service.ask({ text: 'LoRA 微调大模型时秩怎么选？' });
      expect(t2.assistantTurn.brain).toBe('antigravity');
      expect(agCalls.length).toBe(1);
      expect(agCalls[0]!.prompt).toContain('<cross_brain_sync>');
      expect(service.isHidden('antigravity', agSessionId)).toBe(true);

      // Turn 3: Ordinary casual question -> back to SAME Claude session with effort=low + cross_brain_sync
      const t3 = await service.ask({ text: '你好' });
      expect(t3.assistantTurn.brain).toBe('claude');
      expect(t3.assistantTurn.effort).toBe('low');
      expect(claudeCalls[1]!.sessionId).toBe(claudeSessionId);
      expect(claudeCalls[1]!.prompt).toContain('<cross_brain_sync>');
    } finally {
      service.close();
    }
  });
});

describe('Live2D asset manifest and path traversal guard', () => {
  it('lists valid Amadeus Kurisu files, backdrop, logo, and 10-slot voice clips while rejecting traversal', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'agentrelay-live2d-test-'));
    try {
      await mkdir(path.join(root, 'amadeus-kurisu'), { recursive: true });
      await mkdir(path.join(root, 'bg'), { recursive: true });
      await mkdir(path.join(root, 'voices', 'greeting'), { recursive: true });
      await writeFile(path.join(root, 'live2dcubismcore.min.js'), '/* core */');
      await writeFile(path.join(root, 'amadeus-kurisu', 'kurisu.model3.json'), '{"Version":3}');
      await writeFile(path.join(root, 'bg', 'amadeus-grid.png'), 'png');
      await writeFile(path.join(root, 'bg', 'amadeus-logo.png'), 'png');
      await writeFile(path.join(root, 'voices', 'greeting', 'hello.ogg'), 'ogg');
      await writeFile(path.join(root, 'secret.env'), 'TOKEN=nope');

      const manifest = await readLive2dManifest(root);
      expect(manifest.ready).toBe(true);
      expect(manifest.modelId).toBe('amadeus-kurisu');
      expect(manifest.backdropFile).toBe('bg/amadeus-grid.png');
      expect(manifest.logoFile).toBe('bg/amadeus-logo.png');
      expect(manifest.voiceClips.greeting).toEqual(['voices/greeting/hello.ogg']);
      expect(manifest.files.map(f => f.path)).toEqual([
        'amadeus-kurisu/kurisu.model3.json',
        'bg/amadeus-grid.png',
        'bg/amadeus-logo.png',
        'live2dcubismcore.min.js',
        'voices/greeting/hello.ogg',
      ]);

      const makeRes = () => {
        const res = {
          statusCode: 200,
          headers: {} as Record<string, string>,
          body: undefined as unknown,
          sentFile: undefined as string | undefined,
          status(code: number) { res.statusCode = code; return res; },
          set(k: string, v: string) { res.headers[k] = v; return res; },
          json(payload: unknown) { res.body = payload; return res; },
          sendFile(filePath: string) { res.sentFile = filePath; return res; },
        };
        return res;
      };

      const traversalRes = makeRes();
      await serveLive2dFile({} as Request, traversalRes as unknown as Response, '../secret.env', root);
      expect(traversalRes.statusCode).toBe(400);

      const badExtRes = makeRes();
      await serveLive2dFile({} as Request, badExtRes as unknown as Response, 'secret.env', root);
      expect(badExtRes.statusCode).toBe(403);

      const okRes = makeRes();
      await serveLive2dFile({} as Request, okRes as unknown as Response, 'amadeus-kurisu/kurisu.model3.json', root);
      expect(okRes.statusCode).toBe(200);
      expect(okRes.sentFile).toContain('kurisu.model3.json');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
