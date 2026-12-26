import { useEffect, useState } from 'react';
import { AgentGlyph, ChevronRight, PlusIcon, RefreshIcon, SettingsIcon, SidebarIcon } from './icons';
import { relativeTime, resetCountdown } from './format';
import type { AgentCardModel, LinkDisplay, LinkInfo, QuotaBar, ThreadSummaryModel } from './types';
import { conversationKey } from '../conversation-ref';
import { GatewayRestartBanner } from './GatewayRestartBanner';
import { LanMismatchNotice } from './Pairing';
import { UsageHeatCard, type LocalUsageView } from './UsagePage';
import { formatTokens } from '../local-usage';
import { totalTokens, type UsageCounts } from '../../../gateway/src/shared/local-usage';
import { ClaudeQuotaRows } from './ClaudeUsageView';
import { QuotaUpdatedAt } from './QuotaUpdatedAt';
import { QuotaWindowStrip, formatQuotaAriaLabel } from './QuotaWindowStrip';
import { agentLights, isAgentActive, threadStateText } from './agent-lights';
import './workbench-drawer.css';

export const linkText: Record<LinkDisplay, string> = {
  restoring: '正在恢复连接', unpaired: '未配对', connecting: '连接中', connected: '已连接', offline: '已断开',
  reconnecting: '重新连接中',
};

export const stateText = threadStateText;

export function ThreadRow({ row, current, onOpen }: {
  row: ThreadSummaryModel; current?: boolean; onOpen: (row: ThreadSummaryModel) => void;
}) {
  const state = stateText(row);
  const foregroundStatus = row.state === 'running' || row.state === 'waiting' || row.state === 'error';
  const bgState = foregroundStatus ? undefined
    : row.backgroundRunning || row.backgroundState === 'active' ? 'active'
    : row.backgroundState === 'stale' ? 'stale' : undefined;
  const activityState = row.state === 'running' || row.state === 'waiting' ? row.state
    : bgState === 'active' ? 'background'
    : bgState === 'stale' ? 'stale' : 'idle';
  return <button type="button" className="dd-thread" data-current={current ? 'true' : undefined}
    data-state={row.state} data-background={bgState} onClick={() => onOpen(row)}>
    <span className="dd-thread-icon" data-provider={row.agent} aria-hidden="true"><AgentGlyph agent={row.agent} size={13} /></span>
    <span className="dd-thread-main">
      <span className="dd-thread-title">{row.title}</span>
      <span className="dd-thread-sub">
        <span className="dd-thread-activity" data-state={row.state === 'error' ? 'error' : activityState}>
          {row.state !== 'error' && <span className="dd-activity-dot" data-state={activityState} aria-hidden="true" />}
          {state}
        </span>
        {state && row.project && <span aria-hidden="true">·</span>}
        {row.project && <span>{row.project}</span>}
        {!state && !row.project && <span>{row.agent === 'codex' ? 'Codex' : row.agent === 'claude' ? 'Claude Code' : 'Antigravity'}</span>}
      </span>
    </span>
    <span className="dd-thread-side">
      {row.state === 'running' && <span className="dd-eq-wave" aria-hidden="true"><i /><i /><i /></span>}
      {row.state === 'waiting' && <span className="dd-wait-halo" aria-hidden="true"><i /></span>}
      {bgState === 'active' && <span className="dd-bg-pulse" aria-hidden="true"><i /></span>}
      <span>{relativeTime(row.updatedAt)}</span>
    </span>
  </button>;
}

function QuotaRow({ bar, label = bar.label, now }: { bar: QuotaBar; label?: string; now?: number }) {
  const [tick, setTick] = useState(0);
  const hasLiveReset = now === undefined && bar.resetsAt !== undefined && Number.isFinite(bar.resetsAt) && bar.resetsAt > 0;
  useEffect(() => {
    if (!hasLiveReset) return;
    const timer = window.setTimeout(() => setTick(value => value + 1), 60_000);
    return () => window.clearTimeout(timer);
  }, [bar.resetsAt, hasLiveReset, tick]);
  const remaining = Math.max(0, Math.min(100, 100 - bar.usedPercent));
  const rounded = Math.round(remaining);
  const countdown = bar.resetsAt !== undefined ? resetCountdown(bar.resetsAt * 1000, now ?? Date.now()) : '';
  return <div className="dd-quota-row">
    <span>{label}</span>
    <span className="dd-bar"><i style={{ width: `${remaining}%` }} /></span>
    <b aria-label={formatQuotaAriaLabel(rounded, countdown)}>{rounded}</b>
    {countdown && <small className="dd-quota-reset" aria-hidden="true">{countdown}</small>}
  </div>;
}

function AntigravityQuota({ bars, observedAt, readFailed, now }: {
  bars: QuotaBar[]; observedAt?: number; readFailed?: boolean; now?: number;
}) {
  const pools = new Map<string, QuotaBar[]>();
  for (const bar of bars) {
    const pool = pools.get(bar.label);
    if (pool) pool.push(bar);
    else pools.set(bar.label, [bar]);
  }
  return <div className="dd-quota dd-agent-ag-quota">
    {pools.size === 1 ? <QuotaWindowStrip windows={bars} now={now} /> : [...pools].map(([label, windows]) =>
      <div className="dd-agent-quota-pool" key={label}>
        <strong>{label}</strong>
        <QuotaWindowStrip windows={windows} now={now} />
      </div>)}
    <QuotaUpdatedAt observedAt={observedAt} readFailed={readFailed} />
  </div>;
}

function AgentCard({ agent, lights, usage, now, onOpen }: {
  agent: AgentCardModel; lights: ReturnType<typeof agentLights>; usage?: UsageCounts; now?: number; onOpen?: () => void;
}) {
  return <button type="button" className="dd-card dd-agent" data-provider={agent.id} data-available={agent.available}
    data-activity={lights.activity?.state}
    disabled={!agent.available || !onOpen} onClick={onOpen}>
    <div className="dd-agent-top">
      <div className="dd-agent-name">
        <span className="dd-agent-logo" data-provider={agent.id} aria-hidden="true"><AgentGlyph agent={agent.id} size={13} /></span>
        <span>{agent.name}</span>
      </div>
      <div className="dd-agent-state">
        <span className="dd-agent-link" data-state={lights.link.state} title={lights.link.label}>
          <span className="dd-dot" data-state={lights.link.state} aria-hidden="true" />
          <span>{lights.link.label}</span>
        </span>
        {lights.activity && <span className="dd-agent-activity" data-state={lights.activity.state}
          data-compound={lights.activity.compound ? 'true' : undefined} title={lights.activity.label}>
          <span className="dd-activity-dot" data-state={lights.activity.state} aria-hidden="true" />
          <span className="dd-agent-activity-full" aria-hidden="true">{lights.activity.label}</span>
          {lights.activity.shortLabel && <span className="dd-agent-activity-short" aria-hidden="true">{lights.activity.shortLabel}</span>}
          {(lights.activity.compactLabel !== undefined || lights.activity.count !== undefined) &&
            <span className="dd-agent-activity-count" aria-hidden="true">{lights.activity.compactLabel ?? lights.activity.count}</span>}
          <span className="dd-visually-hidden">{lights.activity.label}</span>
        </span>}
      </div>
    </div>
    {agent.id === 'claude' ? <ClaudeQuotaRows quota={agent.claudeQuota} readFailed={agent.quotaReadFailed} compact now={now} />
      : agent.quota?.length ? agent.id === 'antigravity' ? <AntigravityQuota bars={agent.quota} observedAt={agent.quotaObservedAt} readFailed={agent.quotaReadFailed} now={now} />
      : <div className="dd-quota">{agent.quota.length > 1 ? <QuotaWindowStrip windows={agent.quota} now={now} /> : <QuotaRow bar={agent.quota[0]!} now={now} />}
        <QuotaUpdatedAt observedAt={agent.quotaObservedAt} readFailed={agent.quotaReadFailed} /></div>
      : agent.available && agent.note ? <div className="dd-quota"><small className="dd-agent-note">{agent.note}</small></div> : null}
    {agent.id === 'claude' && agent.available && agent.note && <small className="dd-claude-quota-time">{agent.note}</small>}
    {usage && <span className="dd-agent-usage-totals">{formatTokens(totalTokens(usage))} · {usage.turns.toLocaleString('en-US')} 轮</span>}
  </button>;
}

export function Workbench({ butler, link, agents, threads, loading, error, usage, now, onOpenUsage, onOpenThread, onOpenDrawer, onOpenSettings, onRefresh, onOpenAgent, onNewThread }: {
  link: LinkInfo;
  agents: AgentCardModel[];
  threads: ThreadSummaryModel[];
  loading: boolean;
  error?: string;
  usage?: LocalUsageView;
  now?: number;
  onOpenUsage: () => void;
  onOpenThread: (row: ThreadSummaryModel) => void;
  onOpenDrawer: () => void;
  onOpenSettings: () => void;
  butler?: React.ReactNode;
  onRefresh: () => void;
  onOpenAgent?: (id: AgentCardModel['id']) => void;
  onNewThread?: () => void;
}) {
  const shown = link.display ?? link.phase;
  const cards = agents.map(agent => ({ agent, lights: agentLights(shown, agent.link, agent.activity) }));
  const availableAgents = agents.filter(agent => agent.available).length;
  const runningAgents = cards.filter(({ agent, lights }) => agent.available && lights.activity && isAgentActive(agent.activity)).length;
  const foregroundAgents = cards.filter(({ agent, lights }) => agent.available && lights.activity && agent.activity.running > 0).length;
  const waitingAgents = cards.filter(({ agent, lights }) => agent.available && lights.activity?.state === 'waiting').length;
  const unverifiedAgents = cards.filter(({ agent, lights }) =>
    agent.available && lights.activity && ((agent.activity.staleBackground ?? 0) > 0 || agent.activity.partial === true),
  ).length;
  const liveState = foregroundAgents > 0 ? 'running'
    : runningAgents > 0 ? 'background'
    : waitingAgents > 0 ? 'waiting'
    : unverifiedAgents > 0 ? 'stale' : undefined;
  const summaryLabel = runningAgents === 0 && unverifiedAgents > 0
    ? `运行中 0/${availableAgents} · 待核实`
    : `运行中 ${runningAgents}/${availableAgents}`;
  const recent = threads.slice(0, 6);
  return <div className="dd-page dd-wb-page">
    <header className="dd-wb-head">
      <div className="dd-workbench-brand"><span aria-hidden="true">AgentRelay</span><h1 aria-label="AgentRelay 工作台">工作台</h1></div>
      <div className="dd-actions">
        {onNewThread && <button type="button" className="dd-icon-btn" aria-label="新对话" onClick={onNewThread}><PlusIcon /></button>}
        <button type="button" className="dd-icon-btn" aria-label="全部对话" onClick={onOpenDrawer}><SidebarIcon /></button>
        <button type="button" className="dd-icon-btn" aria-label="设置" onClick={onOpenSettings}><SettingsIcon /></button>
      </div>
    </header>
    <div className="dd-wb-status-bar">
      <span className="dd-computer"><span className="dd-dot" data-state={shown} />
        <span>{link.computer ?? '电脑'} · {link.syncing ? '已连接，正在同步' : linkText[shown]}{link.via && shown === 'connected' ? ` · ${link.via}` : ''}</span></span>
      {butler}
    </div>

    <LanMismatchNotice shown={shown} link={link} onOpenSettings={onOpenSettings} />
    <GatewayRestartBanner phase={link.restarting} />
    <UsageHeatCard usage={usage} onOpen={onOpenUsage} />

    <div className="dd-section-head">
      <h2>智能体看板</h2>
      <small className={liveState ? 'dd-wb-live-pill' : undefined} data-live={liveState}>
        {liveState && liveState !== 'stale' && <span className="dd-live-dot" aria-hidden="true" />}
        {liveState === 'stale' && <span className="dd-activity-dot" data-state="stale" aria-hidden="true" />}
        {summaryLabel}
      </small>
    </div>
    <div className="dd-agents">
      {cards.map(({ agent, lights }) => <AgentCard key={agent.id} agent={agent} lights={lights} now={now}
        usage={agent.id === 'claude' ? undefined : usage?.summary?.tools[agent.id]}
        onOpen={agent.available && onOpenAgent ? () => onOpenAgent(agent.id) : undefined} />)}
    </div>

    <div className="dd-section-head">
      <h2>最近对话</h2>
      <span className="dd-section-actions">
        <button type="button" className="dd-link-btn" aria-label="刷新" disabled={loading} onClick={onRefresh}><RefreshIcon size={16} /></button>
        <button type="button" className="dd-link-btn" onClick={onOpenDrawer}>全部<ChevronRight size={16} /></button>
      </span>
    </div>
    {error && <p className="dd-notice" role="status">{error}</p>}
    <section className="dd-card dd-threads">
      {recent.length ? recent.map(row => <ThreadRow key={conversationKey(row.ref)} row={row} onOpen={onOpenThread} />)
        : <div className="dd-empty">{shown === 'connecting' ? '正在连接电脑…'
          : shown !== 'connected' && shown !== 'reconnecting' ? '连接电脑后显示对话'
            : loading ? '正在读取对话…' : error ? '可以点刷新重试。' : '还没有对话'}</div>}
    </section>
  </div>;
}
