import { describe, expect, it, vi } from 'vitest';
import { inputOf, MAX_BUTLER_STYLE_LENGTH } from './flash.mjs';
import { latest, transcript, extractSafeBlockers } from './library.mjs';
import { createOrchestra } from './orchestra.mjs';
import { PassageIndex } from './passages.mjs';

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

  it('passes through 6 alternating user/butler previous turns up to 450 chars, rejects oversized context, and resolves follow-up against last user turn', async () => {
    const exactMaxTurn = '用户: ' + '甲'.repeat(446);
    expect(exactMaxTurn.length).toBe(450);
    const parsed = inputOf({
      text: '第 2 条卡在哪？',
      style: '',
      previous: [
        '管家: 早期回复',
        '用户: 看看音频降噪进展',
        '管家: 音频降噪已完成初步测试 [1]',
        '用户: 顺便查下散热仿真',
        '管家: 散热仿真正在跑网格划分 [2]',
        exactMaxTurn,
      ],
    });
    expect(parsed.previous).toHaveLength(6);
    expect(parsed.previous[0]).toBe('管家: 早期回复');
    expect(parsed.previous[5].length).toBe(450);

    // V2 strict budget: > 6 items or item > 450 chars rejects with context_too_long instead of silently truncating
    expect(() => inputOf({ text: '继续', style: '', previous: ['1', '2', '3', '4', '5', '6', '7'] })).toThrow(/context_too_long/);
    expect(() => inputOf({ text: '继续', style: '', previous: ['甲'.repeat(451)] })).toThrow(/context_too_long/);

    // Plain string arrays remain backward compatible
    const plain = inputOf({ text: '继续', style: '', previous: ['第一问', '第二问'] });
    expect(plain.previous).toEqual(['第一问', '第二问']);

    // Orchestra follow-up fallback strips "用户:" and ignores trailing "管家:" lines
    const list = vi.fn(async (agent: string) => ({
      provider: agent,
      data: agent === 'codex'
        ? [
            { id: 'thermal-1', name: '散热仿真网格优化', projectName: 'ThermalLab', status: { type: 'active' }, updatedAt: now },
            { id: 'distractor-1', name: '汇总汇报模板', projectName: 'Notes', status: { type: 'idle' }, updatedAt: now + 1000 },
          ]
        : [],
    }));
    const history = vi.fn(async (_agent: string, id: string) => ({
      items: [{ item: { type: 'agentMessage', text: `${id} 正在等网格收敛` } }],
    }));
    let planInput: any;
    const model = vi.fn(async (payload: unknown, _sig: AbortSignal, task: string) => {
      if (task === 'plan') {
        planInput = payload;
        return { kind: 'read', query: '卡在哪', agent: '', follow: true };
      }
      return '散热仿真正在等网格收敛 [1]';
    });

    const run = createOrchestra(model);
    try {
      const previous = [
        '用户: 散热仿真网格优化做得怎么样了',
        '管家: 我先记一下汇总汇报模板的结论',
      ];
      const res = await run({ text: '它现在卡在哪？', style: '', previous }, { list, history }, 'phone-follow', signal);
      expect(planInput.previous).toEqual(previous);
      expect(res.sources.map((s: any) => s.id)).toEqual(['thermal-1']);
      expect(res.sources.map((s: any) => s.id)).not.toContain('distractor-1');
    } finally {
      run.close();
    }
  });

  it('surfaces allowlist-only SafeBlocker metadata in summary reads while keeping transcript prose clean and secret-free', async () => {
    const codexRow = { agent: 'codex', id: 'cx-fail', title: 'CI 修复', project: 'Core', updatedAt: now };
    const codexPage = {
      items: [
        { item: { type: 'userMessage', content: [{ type: 'text', text: '帮我跑一下集成测试' }] } },
        { item: { type: 'commandExecution', command: 'echo ok', status: 'completed', exitCode: 0, aggregatedOutput: 'OK_OUTPUT' } },
        { item: { type: 'commandExecution', command: 'step-1', status: 'failed', exitCode: 1, aggregatedOutput: 'old failure 1' } },
        { item: { type: 'commandExecution', command: 'curl -H "Authorization: Bearer super-secret-jwt" https://api.test', exitCode: 22, aggregatedOutput: 'api_key=sk-1234567890abcdef123456 failed' } },
        { item: { type: 'commandExecution', command: 'npm run test:int', status: 'failed', exitCode: 1, aggregatedOutput: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg== ECONNREFUSED 5432' } },
        { item: { type: 'agentMessage', text: '集成测试连接数据库失败，等待下一步指令。' } },
      ],
      pendingRequests: [
        { command: 'rm -rf ./tmp --token=tok_secret_999' },
        { question: '是否重启本地 Postgres？' },
        { question: '第三条超出上限应被裁剪' },
      ],
    };

    // V2 structural allowlist: transcript() emits ONLY user/assistant prose (ZERO raw commands/stdout/approval text!)
    const summaryTurns = transcript(codexRow, codexPage, false);
    expect(summaryTurns.every((m: any) => m.role === 'user' || m.role === 'assistant')).toBe(true);
    const serializedTurns = JSON.stringify(summaryTurns);
    expect(serializedTurns).not.toContain('super-secret-jwt');
    expect(serializedTurns).not.toContain('sk-1234567890abcdef123456');
    expect(serializedTurns).not.toContain('tok_secret_999');
    expect(serializedTurns).not.toContain('iVBORw0KGgo');
    expect(serializedTurns).not.toContain('ECONNREFUSED');
    expect(serializedTurns).not.toContain('Postgres');

    // Structured SafeBlockers capture failure categories/exitCodes/reasonTags and live pending approvals without raw strings
    const codexBlockers = extractSafeBlockers(codexRow, codexPage, null);
    expect(codexBlockers.some((b: any) => b.kind === 'approval_required' && b.toolCategory === 'shell' && b.turnScope === 'live_pending')).toBe(true);
    expect(codexBlockers.some((b: any) => b.kind === 'question_pending' && b.toolCategory === 'user_input' && b.turnScope === 'live_pending')).toBe(true);
    expect(codexBlockers.some((b: any) => b.kind === 'command_failed' && b.exitCode === 1 && b.safeReasonTag === 'network_or_port')).toBe(true);
    expect(JSON.stringify(codexBlockers)).not.toMatch(/super-secret-jwt|tok_secret_999|curl|Postgres|iVBORw0KGgo/);

    // full=true MUST stay strictly user/assistant prose only
    const fullTurns = transcript(codexRow, codexPage, true);
    expect(fullTurns.every((m: any) => m.role === 'user' || m.role === 'assistant')).toBe(true);
    expect(JSON.stringify(fullTurns)).not.toContain('ECONNREFUSED');
    expect(JSON.stringify(fullTurns)).not.toContain('Postgres');

    // Claude / Antigravity failed activity + control/asyncQuestions extraction via SafeBlocker allowlist
    const antiRow = { agent: 'antigravity', id: 'ag-wait', title: '版图检查', project: 'ADC', updatedAt: now };
    const antiPage = {
      provider: 'antigravity',
      conversationId: 'ag-wait',
      items: [
        { kind: 'user', text: '跑一下 DRC' },
        { kind: 'activity', status: 'completed', label: '读取网表', text: 'ok' },
        { kind: 'activity', status: 'error', label: 'Calibre DRC', text: 'license error password=my_pw_123' },
        { kind: 'assistant', text: 'DRC 检查异常中断。' },
      ],
      control: {
        requests: [
          { requestId: 'req-1', method: 'item/commandExecution/requestApproval', params: { command: 'calibre -drc top.gds' } },
        ],
      },
      asyncQuestions: [{ title: '是否改用备用 license 服务器？', options: ['是', '否'] }],
    };
    const antiSummary = transcript(antiRow, antiPage, false);
    expect(antiSummary.every((m: any) => m.role === 'user' || m.role === 'assistant')).toBe(true);
    expect(JSON.stringify(antiSummary)).not.toContain('my_pw_123');
    expect(JSON.stringify(antiSummary)).not.toContain('calibre -drc');

    const antiBlockers = extractSafeBlockers(antiRow, antiPage, null);
    expect(antiBlockers).toEqual([
      { kind: 'approval_required', toolCategory: 'shell', turnScope: 'live_pending' },
      { kind: 'question_pending', toolCategory: 'user_input', turnScope: 'live_pending' },
      { kind: 'tool_failed', toolCategory: 'other', safeReasonTag: 'auth_error', turnScope: 'current_turn' },
    ]);
    expect(JSON.stringify(antiBlockers)).not.toMatch(/my_pw_123|calibre|top\.gds|license/);

    const antiFull = transcript(antiRow, antiPage, true);
    expect(antiFull.every((m: any) => m.role === 'user' || m.role === 'assistant')).toBe(true);

    // PassageIndex using full=true does NOT index system failure/approval text
    const idx = new PassageIndex();
    const readForIdx = { history: vi.fn(async () => antiPage) };
    await idx.advance(readForIdx, antiRow, signal);
    const bodySearch = await idx.search(readForIdx, [antiRow], 'calibre', 'calibre', signal, [antiRow]);
    expect(bodySearch.hits).toHaveLength(0);

    // latest() keeps up to 8 prose turns cleanly across pages
    const pagedRead = {
      history: vi.fn(async (_agent: string, _id: string, before?: string) => {
        if (!before) {
          return {
            provider: 'antigravity',
            conversationId: 'ag-wait',
            items: [
              { kind: 'activity', status: 'failed', label: '构建', text: '编译失败' },
              { kind: 'user', text: 'u1' },
              { kind: 'assistant', text: 'a1' },
              { kind: 'user', text: 'u2' },
              { kind: 'user', text: 'u3' },
              { kind: 'user', text: 'u4' },
              { kind: 'user', text: 'u5' },
              { kind: 'user', text: 'u6' },
            ],
            requests: [{ summary: '确认执行部署' }],
            nextCursor: 'page-1',
          };
        }
        return {
          provider: 'antigravity',
          conversationId: 'ag-wait',
          items: [
            { kind: 'user', text: 'u0' },
            { kind: 'assistant', text: 'a0' },
          ],
          requests: [{ summary: '确认执行部署' }],
          nextCursor: null,
        };
      }),
    };
    const recent = await latest(pagedRead, antiRow);
    expect(pagedRead.history).toHaveBeenCalledTimes(2);
    expect(recent).toHaveLength(8);
    expect(recent.every((m: any) => m.role === 'user' || m.role === 'assistant')).toBe(true);
    expect(recent.some((m: any) => m.text === 'u6')).toBe(true);

    // End-to-end orchestra passes structured SafeBlockers into summarize sources without raw command/approval text
    let summarizePayload: any;
    const model = vi.fn(async (payload: unknown, _sig: AbortSignal, task: string) => {
      if (task === 'plan') return { kind: 'read', query: '版图检查', agent: 'antigravity', follow: false };
      summarizePayload = payload;
      return 'Calibre DRC 失败且有待审批项 [1]';
    });
    const run = createOrchestra(model);
    try {
      await run(
        { text: '版图检查卡在哪了', style: '', previous: [] },
        {
          list: async (agent: string) => ({
            provider: agent,
            data: agent === 'antigravity' ? [{ id: 'ag-wait', title: '版图检查', project: { name: 'ADC' }, status: 'waiting', updatedAt: now }] : [],
          }),
          history: async () => antiPage,
        },
        'phone-sys',
        signal,
      );
      const src = summarizePayload.sources[0];
      expect(src.messages.every((m: any) => m.role === 'user' || m.role === 'assistant')).toBe(true);
      expect(src.waitingDetailStatus).toBe('verified');
      expect(src.blockers.some((b: any) => b.kind === 'tool_failed' && b.safeReasonTag === 'auth_error')).toBe(true);
      expect(src.blockers.some((b: any) => b.kind === 'approval_required' && b.turnScope === 'live_pending')).toBe(true);
      expect(JSON.stringify(summarizePayload)).not.toMatch(/my_pw_123|calibre -drc/);
    } finally {
      run.close();
    }
  });

  it('includes a compact 1-line waiting/running preview in zero-LLM status digest while preserving exact counts', async () => {
    const list = async (agent: string) => ({
      provider: agent,
      data: agent === 'codex'
        ? [
            { id: 'w1', name: '审批迁移脚本', projectName: 'DB', status: { type: 'active', activeFlags: [{ type: 'waitingOnUserInput' }] }, updatedAt: now },
            { id: 'w2', name: '确认发布版本', projectName: 'Release', status: { type: 'active', activeFlags: [{ type: 'waitingOnUserInput' }] }, updatedAt: now - 1000 },
            { id: 'r1', name: '全量回归测试', projectName: 'QA', status: { type: 'active' }, updatedAt: now - 2000 },
            { id: 'r2', name: '构建安装包', projectName: 'Pack', status: { type: 'active' }, updatedAt: now - 3000 },
          ]
        : [],
    });
    const model = vi.fn(async () => ({ kind: 'status', agent: '' }));
    const run = createOrchestra(model);
    try {
      const res = await run({ text: '现在有哪些任务在跑？', style: '', previous: [] }, { list, history: vi.fn() }, 'phone-status', signal);
      expect(model).toHaveBeenCalledTimes(0); // true zero-LLM anchored fast-path
      expect(res.reply).toContain('已查到 2 条运行中，2 条等你处理。');
      const lines = res.reply.split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain('待处理：DB「审批迁移脚本」、Release「确认发布版本」');
      expect(lines[1]).toContain('运行中：QA「全量回归测试」…');
      expect(lines[1]).not.toContain('构建安装包'); // capped at 3 items total
    } finally {
      run.close();
    }
  });

  it('offers body-topic draft candidates safely with index -1 and never auto-selects 0', async () => {
    const list = async (agent: string) => ({
      provider: agent,
      data: agent === 'antigravity'
        ? [
            { id: 'ag-body', title: 'Workspace Alpha', project: { name: 'Lab' }, status: 'idle', updatedAt: now },
            { id: 'ag-other', title: 'Workspace Beta', project: { name: 'Lab' }, status: 'idle', updatedAt: now - 1000 },
          ]
        : [],
    });
    const history = vi.fn(async (agent: string, id: string) => ({
      provider: agent,
      conversationId: id,
      items: [
        { kind: 'assistant', text: id === 'ag-body' ? '已经完成了噪声整形校准参数扫描' : '普通环境初始化记录' },
      ],
      nextCursor: null,
    }));
    const model = vi.fn(async () => ({
      kind: 'draft',
      query: '噪声整形校准',
      agent: '',
      text: '请把校准结果导成表格',
      follow: false,
    }));
    const run = createOrchestra(model);
    try {
      const draft = await run(
        { text: '让做噪声整形校准的那个把校准结果导成表格', style: '', previous: [] },
        { list, history },
        'phone-draft-fallback',
        signal,
      );
      expect(draft.kind).toBe('draft');
      expect(draft.text).toBe('请把校准结果导成表格');
      // Even with a single body-topic match, index MUST remain -1 (manual selection required)
      expect(draft.index).toBe(-1);
      expect(draft.options.map((o: any) => o.id)).toEqual(['ag-body']);

      // Direct title match still auto-selects index 0 when unambiguous
      model.mockImplementationOnce(async () => ({
        kind: 'draft',
        query: 'Workspace Beta',
        agent: '',
        text: '同步下状态',
        follow: false,
      }));
      const direct = await run(
        { text: '给 Workspace Beta 发消息同步下状态', style: '', previous: [] },
        { list, history },
        'phone-draft-fallback',
        signal,
      );
      expect(direct.kind).toBe('draft');
      expect(direct.index).toBe(0);
      expect(direct.options.map((o: any) => o.id)).toEqual(['ag-other']);
    } finally {
      run.close();
    }
  });
});
