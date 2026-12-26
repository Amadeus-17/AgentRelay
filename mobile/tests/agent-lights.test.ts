import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agentLights,
  claudeOfflineLink,
  computeAgentActivityVersion,
  countAgentActivity,
  isAgentActive,
  legacyGatewayNeedsActivityRefresh,
  overviewNeedsListRefresh,
  reconcileAgentActivity,
} from '../src/ui/agent-lights';
import type { AgentActivity, AgentLink } from '../src/ui/agent-lights';
import type { LinkDisplay } from '../src/ui/types';

const idle = { running: 0, waiting: 0 };
const running = { running: 2, waiting: 0 };
const waiting = { running: 2, waiting: 1 };

test('a ready Agent reports the connection separately from its idle or running activity', () => {
  assert.deepEqual(agentLights('connected', { state: 'ready' }, idle), {
    link: { state: 'connected', label: '已连接' }, activity: { state: 'idle', label: '空闲' },
  });
  assert.deepEqual(agentLights('connected', { state: 'ready' }, running).activity, {
    state: 'running', label: '运行中 2', shortLabel: '运行 2', count: 2,
  });
});

test('waiting takes precedence over work running on the same Agent', () => {
  assert.deepEqual(agentLights('connected', { state: 'ready', label: 'WSL 已就绪' }, waiting), {
    link: { state: 'connected', label: 'WSL 已就绪' },
    activity: { state: 'waiting', label: '等你处理 1', shortLabel: '待处理 1', count: 1 },
  });
});

const statusCases: Array<[string, LinkDisplay, AgentLink, AgentActivity, string, string, string | undefined]> = [
  ['gateway reconnecting', 'reconnecting', { state: 'ready' }, idle, 'connecting', '重新连接中', 'idle'],
  ['local pairing restoring', 'restoring', { state: 'ready' }, idle, 'connecting', '正在恢复连接', 'idle'],
  ['provider is discovering chats', 'connected', { state: 'discovering' }, running, 'connecting', '正在发现对话', 'running'],
  ['gateway disconnected', 'offline', { state: 'ready' }, waiting, 'offline', '已断开', undefined],
  ['desktop offline', 'connected', { state: 'offline' }, waiting, 'offline', '桌面离线', undefined],
  ['Claude proxy unavailable', 'connected', claudeOfflineLink('proxy_unavailable'), waiting, 'offline', '代理不可用', undefined],
  ['Claude isolation required', 'connected', claudeOfflineLink('claude_isolation_required'), waiting, 'offline', '未隔离', undefined],
  ['Claude needs login', 'connected', claudeOfflineLink('请先登录 Claude CLI'), waiting, 'offline', '需要登录', undefined],
  ['gateway incompatible', 'connected', { state: 'incompatible' }, waiting, 'offline', '网关待升级', undefined],
  ['provider disabled', 'connected', { state: 'disabled' }, running, 'disabled', '暂未接入', undefined],
];

for (const [name, gateway, provider, counts, light, label, activity] of statusCases) {
  test(name, () => {
    const lights = agentLights(gateway, provider, counts);
    assert.deepEqual(lights.link, { state: light, label });
    assert.equal(lights.activity?.state, activity);
  });
}

test('activity counts are independently computed per Agent from both state types', () => {
  assert.deepEqual(countAgentActivity([
    { agent: 'codex', state: 'idle' }, { agent: 'antigravity', state: 'running' },
    { agent: 'antigravity', state: 'running' }, { agent: 'claude', state: 'waiting' },
    { agent: 'claude', state: 'waiting' }, { agent: 'claude', state: 'running' },
  ]), { codex: idle, antigravity: running, claude: { waiting: 2, running: 1 } });
});

test('agentLights distinguishes background-only, foreground+background, waiting, stale, and incomplete lists', () => {
  assert.deepEqual(agentLights('connected', { state: 'ready' }, { running: 0, waiting: 0, background: 1 }).activity, {
    state: 'background', label: '后台 1', shortLabel: '后台 1', count: 1,
  });
  assert.deepEqual(agentLights('connected', { state: 'ready' }, { running: 1, waiting: 0, background: 2 }).activity, {
    state: 'running', label: '前台 1 · 后台 2', shortLabel: '前台 1 · 后台 2', compactLabel: '前1·后2', count: 3, compound: true,
  });
  assert.deepEqual(agentLights('connected', { state: 'ready' }, { running: 0, waiting: 1, background: 2 }).activity, {
    state: 'waiting',
    label: '等你处理 1 · 后台 2',
    shortLabel: '待处理 1 · 后台 2',
    compactLabel: '待1·后2',
    count: 3,
    compound: true,
  });
  assert.deepEqual(agentLights('connected', { state: 'ready' }, { running: 0, waiting: 0, staleBackground: 2 }).activity, {
    state: 'stale', label: '上次有后台，待核实', shortLabel: '待核实', compactLabel: '待核实',
  });
  assert.deepEqual(agentLights('connected', { state: 'ready' }, { running: 0, waiting: 0, partial: true }).activity, {
    state: 'stale', label: '仅查已加载，待核实', shortLabel: '待核实', compactLabel: '待核实',
  });

  assert.equal(isAgentActive({ running: 0, waiting: 0 }), false);
  assert.equal(isAgentActive({ running: 0, waiting: 0, staleBackground: 1 }), false);
  assert.equal(isAgentActive({ running: 0, waiting: 0, background: 1 }), true);
  assert.equal(isAgentActive({ running: 1, waiting: 0, background: 2 }), true);
});

test('countAgentActivity deduplicates overlapping foreground/background by session ID and reconciles page-2 global counts', () => {
  const counts = countAgentActivity([
    { id: 'conv-1', agent: 'antigravity', state: 'running', backgroundRunning: true, backgroundState: 'active' },
    { id: 'conv-1', agent: 'antigravity', state: 'idle', backgroundRunning: true, backgroundState: 'active' },
    { id: 'conv-2', agent: 'antigravity', state: 'idle', backgroundRunning: true, backgroundState: 'active' },
    { id: 'conv-3', agent: 'antigravity', state: 'idle', backgroundRunning: false, backgroundState: 'stale' },
  ]);
  assert.deepEqual(counts.antigravity, { running: 1, waiting: 0, background: 1, staleBackground: 1 });

  // Page 2 active/background session with server overview
  const reconciled = reconcileAgentActivity(
    { running: 0, waiting: 0 },
    { conversationCount: 35, runningCount: 0, waitingCount: 0, backgroundCount: 2, staleBackgroundCount: 0 },
    { incomplete: true, baseline: { running: 0, waiting: 0 }, loadedCount: 30 },
  );
  assert.deepEqual(reconciled, { running: 0, waiting: 0, background: 2 });

  // Incomplete list without server overview never falsely asserts global 0
  assert.deepEqual(reconcileAgentActivity({ running: 0, waiting: 0 }, undefined, { incomplete: true, loadedCount: 30 }), {
    running: 0, waiting: 0, partial: true,
  });
});

test('countAgentActivity includes ref.scope so multi-runtime Claude sessions sharing an ID never collide', () => {
  const gw = 'https://host.ts.net:4546';
  const counts = countAgentActivity([
    { id: 'same-id', agent: 'claude', state: 'running', ref: { gateway: gw, provider: 'claude', conversationId: 'same-id', scope: 'wsl:ubuntu' } },
    { id: 'same-id', agent: 'claude', state: 'running', ref: { gateway: gw, provider: 'claude', conversationId: 'same-id', scope: 'native' } },
    // Duplicate entry with exact same scope deduplicates
    { id: 'same-id', agent: 'claude', state: 'idle', ref: { gateway: gw, provider: 'claude', conversationId: 'same-id', scope: 'wsl:ubuntu' } },
  ]);
  assert.deepEqual(counts.claude, { running: 2, waiting: 0 });
});

test('reconcileAgentActivity clears dropped-event stale counts and detects list refresh contradictions without polling storms', () => {
  // Sole session ended (bg 1 -> 0) without conversation/changed event
  const staleLoaded = { running: 0, waiting: 0, background: 1 };
  const serverZero = { conversationCount: 1, runningCount: 0, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0 };
  assert.deepEqual(reconcileAgentActivity(staleLoaded, serverZero, { incomplete: false, loadedCount: 1 }), { running: 0, waiting: 0 });
  assert.equal(overviewNeedsListRefresh(staleLoaded, serverZero, { incomplete: false, loadedCount: 1 }), true);
  // Once rows catch up, no further refresh needed
  assert.equal(overviewNeedsListRefresh({ running: 0, waiting: 0 }, serverZero, { incomplete: false, loadedCount: 1 }), false);

  // Sole session moved bg -> fg without conversation/changed event: NEVER double-count as 前台 1 · 后台 1!
  const serverFg = { conversationCount: 1, runningCount: 1, waitingCount: 0, backgroundCount: 0, staleBackgroundCount: 0 };
  assert.deepEqual(reconcileAgentActivity(staleLoaded, serverFg, { incomplete: false, loadedCount: 1 }), { running: 1, waiting: 0 });
  assert.equal(overviewNeedsListRefresh(staleLoaded, serverFg, { incomplete: false, loadedCount: 1 }), true);
});

test('computeAgentActivityVersion detects QA 5 -> QA 6 same-count swaps and overviewNeedsListRefresh bounds refreshes for both complete and paginated lists', () => {
  const qa5 = '30000000-0000-4000-8000-000000000005';
  const qa6 = '30000000-0000-4000-8000-000000000006';

  // Empty / idle canonical version
  assert.equal(computeAgentActivityVersion([], 'antigravity'), '0000000000000000');
  assert.equal(computeAgentActivityVersion([
    { id: qa5, agent: 'antigravity', state: 'idle' },
    { id: qa6, agent: 'antigravity', state: 'idle' },
    { id: 'codex-1', agent: 'codex', state: 'running' },
  ], 'antigravity'), '0000000000000000');

  const vQa5 = computeAgentActivityVersion([
    { id: qa5, agent: 'antigravity', state: 'idle', backgroundRunning: true, backgroundState: 'active' },
    { id: qa6, agent: 'antigravity', state: 'idle', backgroundRunning: false },
  ], 'antigravity');
  const vQa5Reordered = computeAgentActivityVersion([
    { id: qa6.toUpperCase(), agent: 'antigravity', state: 'idle' },
    { id: qa5.toUpperCase(), agent: 'antigravity', state: 'idle', backgroundRunning: true, backgroundState: 'active' },
  ], 'antigravity');
  const vQa6 = computeAgentActivityVersion([
    { id: qa5, agent: 'antigravity', state: 'idle', backgroundRunning: false },
    { id: qa6, agent: 'antigravity', state: 'idle', backgroundRunning: true, backgroundState: 'active' },
  ], 'antigravity');

  assert.match(vQa5, /^[0-9a-f]{16}$/);
  assert.match(vQa6, /^[0-9a-f]{16}$/);
  assert.equal(vQa5, vQa5Reordered);
  assert.notEqual(vQa5, vQa6);
  assert.ok(!vQa5.includes('00000005'));
  assert.ok(!vQa6.includes('00000006'));

  const loadedBg1 = { running: 0, waiting: 0, background: 1 };
  const prevQa5 = { conversationCount: 2, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0, activityVersion: vQa5 };
  const nextQa6 = { conversationCount: 2, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0, activityVersion: vQa6 };

  // Complete list: same backgroundCount: 1, different activityVersion -> triggers refresh!
  assert.equal(overviewNeedsListRefresh(loadedBg1, nextQa6, {
    incomplete: false, loadedCount: 2, previousOverview: prevQa5, loadedActivityVersion: vQa5,
  }), true);
  // Complete list even without previousOverview: loadedActivityVersion mismatch triggers refresh!
  assert.equal(overviewNeedsListRefresh(loadedBg1, nextQa6, {
    incomplete: false, loadedCount: 2, loadedActivityVersion: vQa5,
  }), true);
  // Once synced to QA 6 -> 0 extra refreshes!
  assert.equal(overviewNeedsListRefresh(loadedBg1, nextQa6, {
    incomplete: false, loadedCount: 2, previousOverview: nextQa6, loadedActivityVersion: vQa6,
  }), false);

  // Paginated list (30 loaded of 35): activityVersion change vs previousOverview triggers 1 refresh, then stabilizes!
  const pagedPrev = { conversationCount: 35, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0, activityVersion: vQa5 };
  const pagedNext = { conversationCount: 35, runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0, activityVersion: vQa6 };
  assert.equal(overviewNeedsListRefresh(loadedBg1, pagedNext, {
    incomplete: true, loadedCount: 30, previousOverview: pagedPrev, loadedActivityVersion: vQa5,
  }), true);
  // Once synced (previousOverview updated by read()), even if active session is on page 2 (loadedActivityVersion != vQa6), no polling storm!
  assert.equal(overviewNeedsListRefresh({ running: 0, waiting: 0 }, pagedNext, {
    incomplete: true, loadedCount: 30, previousOverview: pagedNext, loadedActivityVersion: '0000000000000000',
  }), false);
});

test('legacyGatewayNeedsActivityRefresh refreshes only while legacy 0.6.85 has active counts and stops once idle', () => {
  // Legacy gateway (no overview counts) with active running / waiting / background -> true
  assert.equal(legacyGatewayNeedsActivityRefresh({ running: 0, waiting: 0, background: 1 }, undefined), true);
  assert.equal(legacyGatewayNeedsActivityRefresh({ running: 1, waiting: 0 }, undefined), true);
  assert.equal(legacyGatewayNeedsActivityRefresh({ running: 0, waiting: 1 }, undefined), true);
  assert.equal(legacyGatewayNeedsActivityRefresh({ running: 0, waiting: 0, background: 1 }, {}), true);

  // Idle or stale-only on legacy gateway -> false (0 extra list refreshes!)
  assert.equal(legacyGatewayNeedsActivityRefresh({ running: 0, waiting: 0 }, undefined), false);
  assert.equal(legacyGatewayNeedsActivityRefresh({ running: 0, waiting: 0, staleBackground: 2 }, undefined), false);

  // Modern gateway with overview counts -> handled by overviewNeedsListRefresh, never legacy fallback
  assert.equal(legacyGatewayNeedsActivityRefresh(
    { running: 0, waiting: 0, background: 1 },
    { runningCount: 0, waitingCount: 0, backgroundCount: 1, staleBackgroundCount: 0 },
  ), false);
});
