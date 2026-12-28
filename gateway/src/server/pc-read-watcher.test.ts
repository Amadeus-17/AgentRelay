import { describe, expect, it, vi } from 'vitest';
import { createPcReadWatcher, matchReadConversations, matchesDesktopTitle } from './pc-read-watcher.js';
import type { RecentNotification } from '../shared/protocol.js';

describe('pc-read-watcher', () => {
  it('matches desktop window titles ignoring unread badges, workspace suffixes, side prefixes, and truncation', () => {
    expect(matchesDesktopTitle('(1) AgentRelay Source Code Analysis', 'AgentRelay Source Code Analysis')).toBe(true);
    expect(matchesDesktopTitle('(3) 多Agent会话进展总结 - Outsid...', '多Agent会话进展总结')).toBe(true);
    expect(matchesDesktopTitle('测试 - Outside Workspace', '测试')).toBe(true);
    expect(matchesDesktopTitle('语音转文字...', '语音转文字与风格改写')).toBe(true);
    expect(matchesDesktopTitle('AgentRelay Source Cod...', 'AgentRelay Source Code Analysis')).toBe(true);
    expect(matchesDesktopTitle('论文对比模型预训练协作', '侧边 · 论文对比模型预训练协作')).toBe(true);
    expect(matchesDesktopTitle('其他无关对话', 'AgentRelay Source Code Analysis')).toBe(false);
  });

  it('auto-dismisses both main conversation and its side-chat alerts using metadata or aux-pane lookup', () => {
    const unread: RecentNotification[] = [
      { id: '1', provider: 'antigravity', conversationId: 'main-1', title: '多Agent会话进展总结', kind: 'completed', revision: 'r1', at: 100 },
      { id: '2', provider: 'antigravity', conversationId: 'side-1', title: '侧边 · 查一下报错原因', parentId: 'main-1', parentTitle: '多Agent会话进展总结', kind: 'completed', revision: 'r2', at: 101 },
      { id: '3', provider: 'antigravity', conversationId: 'side-2', title: '侧边 · 没有带parentTitle的子问题', kind: 'completed', revision: 'r3', at: 102 },
      { id: '4', provider: 'antigravity', conversationId: 'other-1', title: '无关主对话', kind: 'completed', revision: 'r4', at: 103 },
    ];
    const sideLookup = {
      parentBySide: new Map([['side-2', 'main-1']]),
      titleById: new Map([['main-1', '多Agent会话进展总结']]),
    };
    const hits = matchReadConversations(
      { processName: 'Antigravity', windowTitle: '(3) 多Agent会话进展总结 - Outsid...' },
      unread,
      sideLookup,
    );
    expect(hits).toEqual([
      { provider: 'antigravity', conversationId: 'main-1' },
      { provider: 'antigravity', conversationId: 'side-1' },
      { provider: 'antigravity', conversationId: 'side-2' },
    ]);
  });

  it('matches Codex and ChatGPT by exact active ID as well as title, and matches WSL Claude window title', () => {
    const unread: RecentNotification[] = [
      { id: 'c1', provider: 'codex', conversationId: 'thr_123', title: '任意标题', kind: 'completed', revision: 'r1', at: 100 },
      { id: 'g1', provider: 'chatgpt', conversationId: 'cg-abc', title: '附件精读与立项裁决', kind: 'completed', revision: 'r2', at: 101 },
      { id: 'l1', provider: 'claude', conversationId: 'cl-1', title: '论文预训练复核', kind: 'completed', revision: 'r3', at: 102 },
    ];
    expect(matchReadConversations(
      { processName: 'ChatGPT', windowTitle: 'ChatGPT', codexActiveThreadId: 'thr_123' },
      unread,
    )).toEqual([{ provider: 'codex', conversationId: 'thr_123' }]);

    expect(matchReadConversations(
      { processName: 'ChatGPT', windowTitle: 'ChatGPT', chatgptActiveId: 'cg-abc' },
      unread,
    )).toEqual([{ provider: 'chatgpt', conversationId: 'cg-abc' }]);

    expect(matchReadConversations(
      { processName: 'msrdc', windowTitle: 'Ubuntu Desktop - Decodo (Decodo-WSL)', claudeActiveTitle: '论文预训练复核 — Claude' },
      unread,
    )).toEqual([{ provider: 'claude', conversationId: 'cl-1' }]);
  });

  it('dismisses focused Codex Desktop thread, skips idle walk-away PC, and skips probing when unread is empty', async () => {
    let now = 1_000_000;
    const probe = vi.fn().mockResolvedValue({ processName: 'Codex', windowTitle: 'Codex', codexActiveTitle: '评估模拟电路设计学习流程', idleMs: 120_000 });
    const dismiss = vi.fn();
    let unread: RecentNotification[] = [];
    const watcher = createPcReadWatcher({
      getUnread: () => unread,
      dismiss,
      probe,
      intervalMs: 60_000,
      clock: () => now,
      readSideLookup: async () => ({ parentBySide: new Map(), titleById: new Map() }),
    });
    await watcher.tick();
    expect(probe).not.toHaveBeenCalled();

    // Seed initial focus while user was already away (idle 120s).
    unread = [{ id: 'c0', provider: 'codex', conversationId: 'other', title: '别的会话', kind: 'completed', revision: 'r0', at: now - 50_000 }];
    await watcher.tick();
    expect(dismiss).not.toHaveBeenCalled();

    // New notification arrives while PC has been idle for 120s on the same window -> must NOT falsely dismiss.
    now += 30_000;
    unread = [{ id: 'c1', provider: 'codex', conversationId: 't-1', title: '评估模拟电路设计学习流程', kind: 'completed', revision: 'r1', at: now - 1000 }];
    await watcher.tick();
    expect(dismiss).not.toHaveBeenCalled();

    // User returns to PC and moves mouse (idleMs = 200, lastInputAt > item.at + 500) -> immediately dismisses!
    probe.mockResolvedValue({ processName: 'Codex', windowTitle: 'Codex', codexActiveTitle: '评估模拟电路设计学习流程', idleMs: 200 });
    await watcher.tick();
    expect(dismiss).toHaveBeenCalledWith('codex', 't-1');
    watcher.close();
  });

  it('does not falsely dismiss on first cold-start tick, unread badge title bump, or pre-completion mouse movement', async () => {
    let now = 2_000_000;
    const probe = vi.fn().mockResolvedValue({
      processName: 'Antigravity',
      windowTitle: '(2) AgentRelay Source Code Analysis',
      idleMs: 180_000, // User walked away 3 minutes ago
    });
    const dismiss = vi.fn();
    let unread: RecentNotification[] = [
      { id: 'a1', provider: 'antigravity', conversationId: '978dfc01', title: 'AgentRelay Source Code Analysis', kind: 'completed', revision: 'r1', at: now - 500 },
    ];
    const watcher = createPcReadWatcher({
      getUnread: () => unread,
      dismiss,
      probe,
      intervalMs: 60_000,
      clock: () => now,
      readSideLookup: async () => ({ parentBySide: new Map(), titleById: new Map() }),
    });

    // 1. Cold-start first tick while PC is idle on matching window must NOT dismiss.
    await watcher.tick();
    expect(dismiss).not.toHaveBeenCalled();

    // 2. Electron bumps unread badge "(2)" -> "(3)" with no user input -> must NOT dismiss.
    now += 2_000;
    probe.mockResolvedValue({
      processName: 'Antigravity',
      windowTitle: '(3) AgentRelay Source Code Analysis',
      idleMs: 182_000,
    });
    await watcher.tick();
    expect(dismiss).not.toHaveBeenCalled();

    // 3. User touched mouse 5s BEFORE completion then walked away -> must NOT dismiss.
    now += 1_000;
    unread = [
      { id: 'a2', provider: 'antigravity', conversationId: '978dfc01', title: 'AgentRelay Source Code Analysis', kind: 'completed', revision: 'r2', at: now - 1_000 },
    ];
    probe.mockResolvedValue({
      processName: 'Antigravity',
      windowTitle: '(3) AgentRelay Source Code Analysis',
      idleMs: 6_000, // lastInputAt = now - 6000 < item.at (now - 1000)
    });
    await watcher.tick();
    expect(dismiss).not.toHaveBeenCalled();

    // 4. User returns and interacts AFTER completion (lastInputAt = now - 200 >= item.at + 500) -> dismisses!
    probe.mockResolvedValue({
      processName: 'Antigravity',
      windowTitle: '(3) AgentRelay Source Code Analysis',
      idleMs: 200,
    });
    await watcher.tick();
    expect(dismiss).toHaveBeenCalledWith('antigravity', '978dfc01');
    watcher.close();
  });

  it('uses exact active thread ID without fuzzy-dismissing sibling Codex threads and fails closed when idleMs is absent', async () => {
    const unread: RecentNotification[] = [
      { id: 'c1', provider: 'codex', conversationId: 'thr_1', title: '实验分析报告', kind: 'completed', revision: 'r1', at: 100 },
      { id: 'c2', provider: 'codex', conversationId: 'thr_2', title: '实验分析报告', kind: 'completed', revision: 'r2', at: 101 },
    ];
    expect(matchReadConversations(
      { processName: 'Codex', windowTitle: '实验分析报告', codexActiveTitle: '实验分析报告', codexActiveThreadId: 'thr_1' },
      unread,
    )).toEqual([{ provider: 'codex', conversationId: 'thr_1' }]);

    const dismiss = vi.fn();
    const watcher = createPcReadWatcher({
      getUnread: () => unread,
      dismiss,
      probe: async () => ({ processName: 'Codex', windowTitle: '实验分析报告', codexActiveThreadId: 'thr_1' }),
      intervalMs: 60_000,
      clock: () => 50_000,
      readSideLookup: async () => ({ parentBySide: new Map(), titleById: new Map() }),
    });
    await watcher.tick();
    expect(dismiss).not.toHaveBeenCalled();
    watcher.close();
  });
});
