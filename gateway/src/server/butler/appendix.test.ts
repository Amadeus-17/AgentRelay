import { describe, expect, it, vi } from 'vitest';
import { inputOf, MAX_BUTLER_STYLE_LENGTH } from './flash.mjs';
import { createOrchestra } from './orchestra.mjs';

const now = Date.now();
const signal = new AbortController().signal;

describe('Butler gateway appendix regressions', () => {
  it('preserves full 150-char style plus appended customName and callMe up to MAX_BUTLER_STYLE_LENGTH', () => {
    expect(MAX_BUTLER_STYLE_LENGTH).toBe(240);
    const description = '甲'.repeat(150);
    const combined = `${description}，你的名字是「星野小璃测试名字一二三四五六」，称呼对方为「亲爱的总架构师先生您好呀呀呀」`;
    expect(combined.length).toBeGreaterThan(150);
    expect(combined.length).toBeLessThanOrEqual(MAX_BUTLER_STYLE_LENGTH);

    const parsed = inputOf({ text: '看看进度', style: combined, previous: [] });
    expect(parsed.style).toBe(combined);

    const oversized = inputOf({ text: '看看进度', style: '乙'.repeat(300), previous: [] });
    expect(oversized.style.length).toBe(MAX_BUTLER_STYLE_LENGTH);
  });

  it('routes pinned quick-query target B strictly without leaking previous focused thread A', async () => {
    const codexA = { id: 'codex-a', name: 'Codex 主线程 A', projectName: 'Alpha', status: { type: 'idle' }, updatedAt: now - 1000 };
    const antiB = { id: 'anti-b', title: 'Antigravity 运行任务 B', project: { name: 'Beta' }, status: 'running', updatedAt: now };
    let includeNewC = false;
    const antiC = { id: 'anti-c', title: 'Antigravity 新建任务 C', project: { name: 'Gamma' }, status: 'waiting', updatedAt: now + 1000 };

    const list = vi.fn(async (agent: string) => {
      if (agent === 'codex') return { data: [codexA] };
      if (agent === 'antigravity') return { provider: 'antigravity', data: includeNewC ? [antiB, antiC] : [antiB] };
      return { provider: 'claude', data: [] };
    });
    const history = vi.fn(async (agent: string, id: string) => {
      if (agent === 'codex') return { items: [{ item: { type: 'agentMessage', text: 'Codex A 进展' } }] };
      return {
        provider: agent,
        conversationId: id,
        items: [{ kind: 'assistant', text: `${id} 最新进展完成` }],
      };
    });

    let nextPlan: Record<string, unknown> = { kind: 'read', query: '主线程 A', agent: 'codex', follow: false };
    const model = vi.fn(async (_input: unknown, _sig: AbortSignal, task: string) => {
      if (task === 'plan') return nextPlan;
      return '已核对 [1]';
    });

    const run = createOrchestra(model);
    try {
      // Turn 1 focuses Codex A
      const turn1 = await run({ text: 'Codex A 进展如何', style: '', previous: [], pinned: { agent: 'codex', id: 'codex-a' } }, { list, history }, 'phone-1', signal);
      expect(turn1.sources.map((s: any) => s.id)).toEqual(['codex-a']);

      // Turn 2 switches pinned to Antigravity B even if planner sets follow: true
      history.mockClear();
      nextPlan = { kind: 'read', query: '运行任务 B', agent: 'antigravity', follow: true };
      const turn2 = await run(
        { text: '查看「Antigravity 运行任务 B」的最新进展', style: '', previous: ['Codex A 进展如何'], pinned: { agent: 'antigravity', id: 'anti-b' } },
        { list, history },
        'phone-1',
        signal,
      );
      expect(turn2.sources.map((s: any) => s.id)).toEqual(['anti-b']);
      expect(history.mock.calls.every(call => call[0] === 'antigravity' && call[1] === 'anti-b')).toBe(true);

      // Turn 3: stale Codex A pin when user explicitly queries Antigravity does not misroute to Codex A
      history.mockClear();
      nextPlan = { kind: 'read', query: '运行任务 B', agent: 'antigravity', follow: false };
      const turn3 = await run(
        { text: '看看 Antigravity 运行任务 B 的进展', style: '', previous: [], pinned: { agent: 'codex', id: 'codex-a' } },
        { list, history },
        'phone-1',
        signal,
      );
      expect(turn3.sources.map((s: any) => s.id)).toEqual(['anti-b']);
      expect(history.mock.calls.every(call => call[0] === 'antigravity')).toBe(true);

      // Turn 4: newly created pinned thread C forces index refresh inside the 15s cache window + waiting prompt fallback
      includeNewC = true;
      history.mockClear();
      model.mockImplementationOnce(async () => { throw new Error('plan fallback'); });
      const turn4 = await run(
        { text: '看看「Antigravity 新建任务 C」在等什么处理', style: '', previous: [], pinned: { agent: 'antigravity', id: 'anti-c' } },
        { list, history },
        'phone-1',
        signal,
      );
      expect(turn4.sources.map((s: any) => s.id)).toEqual(['anti-c']);
    } finally {
      run.close();
    }
  });

  it('recognizes confirmed Antigravity backgroundRunning vs foreground running, waiting, and stale without mutating idle to running', async () => {
    const bgIso = new Date(now - 30_000).toISOString();
    const staleIso = new Date(now - 30 * 60_000).toISOString();
    const rows = {
      codex: [
        { id: 'codex-wait', name: 'Codex 待审批', projectName: 'Core', status: { type: 'active', activeFlags: [{ type: 'waitingOnUserInput' }] }, updatedAt: now },
      ],
      antigravity: [
        { id: 'anti-fg', title: 'Anti 前台运行', project: { name: 'Lab' }, status: 'running', backgroundRunning: true, backgroundState: 'active', updatedAt: now },
        { id: 'anti-bg', title: 'Anti 后台运行', project: { name: 'Lab' }, status: 'idle', backgroundRunning: true, backgroundState: 'active', backgroundUpdatedAt: bgIso, updatedAt: now - 1000 },
        { id: 'anti-stale', title: 'Anti 过旧后台', project: { name: 'Lab' }, status: 'idle', backgroundRunning: false, backgroundState: 'stale', backgroundUpdatedAt: staleIso, updatedAt: now - 2000 },
        { id: 'anti-idle', title: 'Anti 已空闲', project: { name: 'Lab' }, status: 'idle', backgroundRunning: false, backgroundState: null, backgroundUpdatedAt: null, updatedAt: now - 3000 },
      ],
      claude: [],
    };
    const list = async (agent: string) => ({ provider: agent, data: (rows as Record<string, unknown[]>)[agent] || [] });
    let summarizePrompt: any;
    const history = async (agent: string, id: string) => ({
      provider: agent,
      conversationId: id,
      items: [{ kind: 'assistant', text: '后台编译正在执行中' }],
    });
    const model = vi.fn(async (payload: unknown, _sig: AbortSignal, task: string) => {
      if (task === 'plan') return { kind: 'status', agent: '' };
      summarizePrompt = payload;
      return '后台仍在运行 [1]';
    });

    const run = createOrchestra(model);
    try {
      const status = await run({ text: '哪些线程在跑？', style: '', previous: [] }, { list, history }, 'phone-bg', signal);
      // 1 foreground running (anti-fg, deduped even though it also had backgroundRunning),
      // 1 background-only (anti-bg), 1 waiting (codex-wait), 1 stale (anti-stale)
      expect(status.reply).toContain('1 条前台运行中');
      expect(status.reply).toContain('1 条后台运行中');
      expect(status.reply).toContain('1 条等你处理');
      expect(status.reply).toContain('另有 1 条上次有后台任务，待核实');

      const ids = status.sources.map((s: any) => s.id);
      expect(ids).toEqual(['codex-wait', 'anti-fg', 'anti-bg', 'anti-stale']);
      expect(ids).not.toContain('anti-idle');

      // Background-only session MUST keep state === 'idle' (NEVER turned into 'running')
      const bgSource = status.sources.find((s: any) => s.id === 'anti-bg');
      expect(bgSource.state).toBe('idle');
      expect(bgSource.backgroundRunning).toBe(true);
      expect(bgSource.backgroundState).toBe('active');

      const staleSource = status.sources.find((s: any) => s.id === 'anti-stale');
      expect(staleSource.state).toBe('idle');
      expect(staleSource.backgroundRunning).toBeUndefined();
      expect(staleSource.backgroundState).toBe('stale');

      // Reading a background-only session preserves state='idle' + background metadata for summarize prompt
      model.mockImplementationOnce(async () => ({ kind: 'read', query: 'Anti 后台运行', agent: 'antigravity', follow: false }));
      await run(
        { text: '查看 Anti 后台运行的进展', style: '', previous: [], pinned: { agent: 'antigravity', id: 'anti-bg' } },
        { list, history },
        'phone-bg',
        signal,
      );
      expect(summarizePrompt.sources[0].state).toBe('idle');
      expect(summarizePrompt.sources[0].backgroundRunning).toBe(true);
      expect(summarizePrompt.sources[0].backgroundState).toBe('active');
      expect(summarizePrompt.sources[0].backgroundUpdatedAt).toBeTruthy();
    } finally {
      run.close();
    }
  });
});
