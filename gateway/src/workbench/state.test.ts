import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDeduplicatedTaskCopy,
  buildPartialAlertSummary,
  deriveTaskCounts,
  DetailRequestTracker,
  filterTasks,
  formatExactDateTime,
  formatProviderCardMetrics,
  getStateDisplayMeta,
  groupTasksForSections,
  isExplicitlyCompleted,
  isSafeExternalUrl,
  makeIdentityKey,
  normalizeAppsDiscovery,
  resolveEffectiveTaskGroup,
  sanitizePlainText,
  VisibilityRefreshController
} from './state';
import type { WorkbenchSnapshotResponse, WorkbenchTaskItem } from './types';

function makeTask(overrides: Partial<WorkbenchTaskItem>): WorkbenchTaskItem {
  const agent = overrides.agent ?? 'codex';
  const id = overrides.id ?? 't-1';
  const scope = overrides.scope ?? null;
  return {
    identityKey: overrides.identityKey ?? makeIdentityKey(agent, id, scope),
    agent,
    id,
    scope,
    runtimeLabel: overrides.runtimeLabel ?? null,
    runId: overrides.runId ?? null,
    title: overrides.title ?? '默认任务',
    project: overrides.project ?? 'AgentRelay',
    workspace: overrides.workspace ?? 'E:\\proj\\AgentRelay',
    state: overrides.state ?? 'running',
    stateLabel: overrides.stateLabel ?? '运行中',
    group: overrides.group ?? 'running',
    waitReason: overrides.waitReason ?? null,
    pendingApprovals: overrides.pendingApprovals ?? 0,
    pendingQuestions: overrides.pendingQuestions ?? 0,
    summary: overrides.summary ?? '正在处理中',
    latestStep: overrides.latestStep ?? null,
    updatedAt: overrides.updatedAt ?? '2026-12-29T10:00:00.000Z',
    hasExplicitCompletion: overrides.hasExplicitCompletion ?? false,
    openHint: overrides.openHint ?? {
      app: agent,
      label: `打开 ${agent}`,
      actionNote: '请切回原软件处理'
    }
  };
}

describe('workbench state grouping and idle vs completed integrity', () => {
  it('separates needs_me, running, failed/interrupted, explicit completed, and idle without fake completion', () => {
    const tasks: WorkbenchTaskItem[] = [
      makeTask({ id: 'approval', agent: 'codex', state: 'waiting_approval', stateLabel: '待审批', group: 'needs_me', pendingApprovals: 1 }),
      makeTask({ id: 'question', agent: 'claude', state: 'waiting_question', stateLabel: '待回答', group: 'needs_me', pendingQuestions: 1 }),
      makeTask({ id: 'fg', agent: 'codex', state: 'running', stateLabel: '运行中', group: 'running' }),
      makeTask({ id: 'bg', agent: 'antigravity', state: 'background_running', stateLabel: '后台运行', group: 'running', backgroundRunning: true }),
      makeTask({ id: 'done-ok', agent: 'claude', state: 'completed', stateLabel: '已完成', group: 'completed', hasExplicitCompletion: true }),
      // Misclassified completed without explicit completion evidence MUST NOT count as completed!
      makeTask({ id: 'fake-done', agent: 'codex', state: 'completed', stateLabel: '已完成', group: 'completed', hasExplicitCompletion: false }),
      makeTask({ id: 'idle-thread', agent: 'antigravity', state: 'unknown', stateLabel: '空闲', group: 'idle', hasExplicitCompletion: false }),
      makeTask({ id: 'failed-thread', agent: 'codex', state: 'failed', stateLabel: '失败', group: 'idle', hasExplicitCompletion: false }),
      makeTask({ id: 'interrupted-thread', agent: 'claude', state: 'interrupted', stateLabel: '已中断', group: 'idle', hasExplicitCompletion: false }),
      makeTask({ id: 'stale-thread', agent: 'antigravity', state: 'stale_unverified', stateLabel: '待核实', group: 'idle', backgroundState: 'stale' })
    ];

    const sections = groupTasksForSections(tasks);
    const counts = deriveTaskCounts(tasks);

    expect(sections.needsMe.map(t => t.id)).toEqual(['approval', 'question']);
    expect(sections.running.map(t => t.id)).toEqual(['fg', 'bg']);
    expect(sections.completed.map(t => t.id)).toEqual(['done-ok']);
    expect(sections.endedErrors.map(t => t.id)).toEqual(['failed-thread', 'interrupted-thread']);
    expect(sections.other.map(t => t.id)).toEqual(['fake-done', 'stale-thread', 'idle-thread']);

    expect(counts).toEqual({
      needsMe: 2,
      running: 2,
      completed: 1,
      endedErrors: 2,
      other: 3,
      total: 10
    });

    expect(isExplicitlyCompleted(tasks.find(t => t.id === 'fake-done')!)).toBe(false);
    expect(resolveEffectiveTaskGroup(tasks.find(t => t.id === 'fake-done')!)).toBe('idle');
    expect(resolveEffectiveTaskGroup(tasks.find(t => t.id === 'idle-thread')!)).toBe('idle');
  });

  it('preserves distinct identity keys across agents and Claude scopes', () => {
    const a = makeIdentityKey('codex', 'same-id');
    const b = makeIdentityKey('claude', 'same-id', 'native');
    const c = makeIdentityKey('claude', 'same-id', 'wsl:Ubuntu');
    expect(new Set([a, b, c]).size).toBe(3);
  });
});

describe('workbench search and agent filter combination / clearing', () => {
  const sampleTasks: WorkbenchTaskItem[] = [
    makeTask({ id: '1', agent: 'codex', project: 'AlphaCore', title: '修复仿真精度', state: 'waiting_approval', group: 'needs_me' }),
    makeTask({ id: '2', agent: 'antigravity', project: 'AlphaCore', title: '后台跑通回归', state: 'background_running', group: 'running' }),
    makeTask({ id: '3', agent: 'claude', project: 'BetaLab', scope: 'wsl:Ubuntu', runtimeLabel: 'WSL · Ubuntu', title: '整理接口文档', state: 'completed', group: 'completed', hasExplicitCompletion: true })
  ];

  it('combines nav, agent filter, and search query and restores all items when cleared', () => {
    const combined = filterTasks(sampleTasks, { nav: 'overview', agent: 'antigravity', query: 'alphacore' });
    expect(combined.map(t => t.id)).toEqual(['2']);

    const byRuntime = filterTasks(sampleTasks, { nav: 'completed', agent: 'claude', query: 'ubuntu' });
    expect(byRuntime.map(t => t.id)).toEqual(['3']);

    const cleared = filterTasks(sampleTasks, { nav: 'overview', agent: 'all', query: '' });
    expect(cleared).toHaveLength(3);
  });
});

describe('DetailRequestTracker race safety (D03)', () => {
  it('invalidates and aborts Task A when switching quickly to Task B', () => {
    const tracker = new DetailRequestTracker();
    const reqA = tracker.begin('codex||task-a');
    expect(reqA.signal.aborted).toBe(false);
    expect(tracker.isCurrent(reqA.seq, 'codex||task-a')).toBe(true);

    const reqB = tracker.begin('antigravity||task-b');
    expect(reqA.signal.aborted).toBe(true);
    expect(reqB.signal.aborted).toBe(false);
    expect(tracker.isCurrent(reqA.seq, 'codex||task-a')).toBe(false);
    expect(tracker.isCurrent(reqB.seq, 'antigravity||task-b')).toBe(true);

    tracker.clear();
    expect(reqB.signal.aborted).toBe(true);
    expect(tracker.isCurrent(reqB.seq, 'antigravity||task-b')).toBe(false);
  });
});

describe('VisibilityRefreshController polling & visibility lifecycle (D01, D03)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces overlapping fetches and pauses polling when hidden', async () => {
    vi.useFakeTimers();
    let resolveFirst!: () => void;
    let callCount = 0;

    const controller = new VisibilityRefreshController({
      intervalMs: 5000,
      debounceMs: 100,
      fetchFn: () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<void>(resolve => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve();
      }
    });

    controller.start();
    expect(callCount).toBe(1);
    expect(controller.isInFlight).toBe(true);

    // Burst of events during in-flight fetch MUST coalesce instead of overlapping
    controller.trigger({ fresh: false });
    controller.trigger({ fresh: false });
    expect(callCount).toBe(1);

    resolveFirst();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(150);
    expect(callCount).toBe(2);

    // Hide document -> no polling occurs even after 30 seconds
    controller.setDocumentVisible(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(callCount).toBe(2);

    // Show document -> immediate refresh and polling resumes
    controller.setDocumentVisible(true);
    expect(callCount).toBe(3);
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(5000);
    expect(callCount).toBe(4);

    // Dispose stops all timers permanently
    controller.dispose();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(callCount).toBe(4);
  });
});

describe('partial warning propagation and XSS/URL safety', () => {
  it('propagates partial/offline provider errors while preserving healthy provider visibility', () => {
    const snapshot: WorkbenchSnapshotResponse = {
      ok: true,
      generatedAt: '2026-12-29T11:00:00.000Z',
      gateway: { online: true, port: 4545 },
      providers: [
        {
          agent: 'codex',
          label: 'Codex',
          status: 'online',
          statusLabel: '在线',
          runningCount: 1,
          backgroundCount: 0,
          needsMeCount: 0,
          completedCount: 1,
          failedCount: 0,
          totalLoaded: 2,
          partial: false,
          lastSuccessAt: '2026-12-29T11:00:00.000Z'
        },
        {
          agent: 'claude',
          label: 'Claude',
          status: 'offline',
          statusLabel: '离线',
          runningCount: 0,
          backgroundCount: 0,
          needsMeCount: 0,
          completedCount: 0,
          failedCount: 0,
          totalLoaded: 0,
          partial: true,
          partialReason: '读取超时，列表可能不完整',
          error: 'WSL 连接断开',
          lastSuccessAt: '2026-12-29T10:55:00.000Z'
        }
      ],
      tasks: [],
      counts: { needsMe: 0, running: 1, completed: 1, total: 2 },
      partial: true,
      warnings: ['部分分页游标循环已截断'],
      devices: []
    };

    const alert = buildPartialAlertSummary(snapshot, true);
    expect(alert.hasIssues).toBe(true);
    expect(alert.gatewayOffline).toBe(false);
    expect(alert.degradedProviders).toHaveLength(1);
    expect(alert.messages.some(m => m.includes('Claude') && m.includes('WSL 连接断开'))).toBe(true);
    expect(alert.messages.some(m => m.includes('部分分页游标循环已截断'))).toBe(true);
  });

  it('keeps malicious HTML payloads strictly as literal plain text and blocks unsafe URLs', () => {
    const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
    expect(sanitizePlainText(payload)).toBe(payload);
    expect(sanitizePlainText('hello\u0000world')).toBe('helloworld');

    expect(isSafeExternalUrl('https://127.0.0.1:4545/deskduo')).toBe(true);
    expect(isSafeExternalUrl('/deskduo')).toBe(true);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeExternalUrl('//evil.example/path')).toBe(false);
  });

  it('normalizes AppsDiscoveryPayload from both keyed map (DesktopBindings.cs shape) and array shapes', () => {
    const fromArray = normalizeAppsDiscovery({
      scannedAt: '2026-12-29T11:00:00.000Z',
      configWarning: '配置文件损坏，已保留原文件',
      apps: [
        {
          app: 'codex',
          label: 'Codex Desktop',
          bindingStatus: 'invalid',
          bindingInvalidReason: '路径不存在',
          selectedPath: 'C:\\测试 目录\\Codex.exe',
          selectedPackageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0',
          selectedAumid: 'OpenAI.Codex_2p2nqsd0c76g0!App',
          discovered: true,
          pathVerified: false,
          bindingSaved: true,
          processRunning: false,
          bridgeConnected: false,
          sessionsReadable: false,
          candidates: []
        }
      ]
    });
    expect(fromArray.configWarning).toBe('配置文件损坏，已保留原文件');
    expect(fromArray.apps.codex.bindingStatus).toBe('invalid');
    expect(fromArray.apps.codex.boundPath).toBe('C:\\测试 目录\\Codex.exe');
    expect(fromArray.apps.codex.packageFamilyName).toBe('OpenAI.Codex_2p2nqsd0c76g0');
    expect(fromArray.apps.codex.aumid).toBe('OpenAI.Codex_2p2nqsd0c76g0!App');
    expect(fromArray.apps.antigravity.bindingStatus).toBe('not_found');
  });

  it('deduplicates repeated waitReason between preview snippet and blocker line and formats numeric epoch timestamps', () => {
    const dedup1 = buildDeduplicatedTaskCopy({
      latestStep: '等待审批执行命令',
      summary: '等待审批执行命令',
      waitReason: '等待审批执行命令',
      pendingApprovals: 1
    });
    expect(dedup1.preview).toBe('');
    expect(dedup1.waitLine).toBe('1 项待审批 · 等待审批执行命令');

    const dedup2 = buildDeduplicatedTaskCopy({
      latestStep: '等待确认',
      summary: '已生成脚本，等待用户审批后继续。',
      waitReason: '等待确认',
      pendingApprovals: 0
    });
    expect(dedup2.preview).toBe('已生成脚本，等待用户审批后继续。');
    expect(dedup2.waitLine).toBe('等待确认');

    expect(formatExactDateTime(1767007800000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('handles real-API mutually-exclusive runningCount/backgroundCount, partial zero honesty, and unknown vs idle separation (#257)', () => {
    // Antigravity: runningCount=0 (foreground), backgroundCount=1 (background) -> totalActive=1, NEVER "运行 0"!
    const agMetrics = formatProviderCardMetrics(
      {
        agent: 'antigravity',
        label: 'Antigravity',
        status: 'ready',
        statusLabel: '在线',
        runningCount: 0,
        backgroundCount: 1,
        needsMeCount: 0,
        completedCount: 0,
        failedCount: 0,
        totalLoaded: 2,
        partial: false,
        lastSuccessAt: '2026-12-29T11:30:00.000Z'
      },
      true
    );
    expect(agMetrics.totalActive).toBe(1);
    expect(agMetrics.runningText).toBe('1');
    expect(agMetrics.runningSubText).toBe('（后台 1）');
    expect(agMetrics.needsMeText).toBe('0');

    // Partial provider with 0 active MUST NOT claim confirmed "0"
    const partialMetrics = formatProviderCardMetrics(
      {
        agent: 'claude',
        label: 'Claude',
        status: 'offline',
        statusLabel: '离线',
        runningCount: 0,
        backgroundCount: 0,
        needsMeCount: 0,
        completedCount: 0,
        failedCount: 0,
        totalLoaded: 0,
        partial: true,
        error: '连接超时',
        lastSuccessAt: null
      },
      true
    );
    expect(partialMetrics.runningText).toBe('待核实');
    expect(partialMetrics.needsMeText).toBe('待核实');
    expect(partialMetrics.loadedText).toBe('部分同步');

    // Codex notLoaded (`state: 'unknown', stateLabel: '未知'`) MUST stay '未知', distinct from genuine '空闲'!
    expect(getStateDisplayMeta('unknown', '未知').label).toBe('未知');
    expect(getStateDisplayMeta('unknown').label).toBe('未知');
    expect(getStateDisplayMeta('unknown', '空闲').label).toBe('空闲');
    expect(getStateDisplayMeta('idle').label).toBe('空闲');
  });
});
