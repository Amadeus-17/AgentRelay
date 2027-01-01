import { useState } from 'react';
import './butler.css';
import { ThemeToggle } from './ThemeToggle';
import { ComputerSheet } from './Pairing';
import { AgentGlyph, ChevronRight, RefreshIcon, SettingsIcon, SidebarIcon } from './icons';
import { relativeTime } from './format';
import type { AgentCardModel, LinkDisplay, LinkInfo, QuotaBar, ThreadSummaryModel } from './types';
import { conversationKey } from '../conversation-ref';
import { GatewayRestartBanner } from './GatewayRestartBanner';
import { UsageHeatCard, type LocalUsageView } from './UsagePage';
import { formatTokens } from '../local-usage';
import { activeQuotaBars, compactWindowLabel, remainingPercent } from '../quota-model';
import { totalTokens, type UsageCounts } from '../../../gateway/src/shared/local-usage';

const linkText: Record<LinkDisplay, string> = {
  restoring: '正在恢复连接', unpaired: '未配对', connecting: '连接中', connected: '已连接', offline: '已断开',
  reconnecting: '重新连接中',
};

export function stateText(row: ThreadSummaryModel): string {
  return row.state === 'running' ? '运行中' : row.state === 'waiting' ? '等你处理'
    : row.state === 'error' ? '出错' : '';
}

export function ThreadRow({ row, current, onOpen }: {
  row: ThreadSummaryModel; current?: boolean; onOpen: (row: ThreadSummaryModel) => void;
}) {
  const state = stateText(row);
  const project = row.project || (!state && (row.agent === 'codex' ? 'Codex' : row.agent === 'chatgpt' ? 'ChatGPT'
    : row.agent === 'claude' ? 'Claude' : 'Antigravity'));
  const hasSides = (row.sideCount ?? 0) > 0;
  const sideRunning = row.sideConversations?.filter(item => item.status === 'running').length ?? 0;
  const sideWaiting = row.sideConversations?.some(item => item.status === 'waiting') ?? false;
  return <button type="button" className="dd-thread" data-current={current ? 'true' : undefined} onClick={() => onOpen(row)}>
    <span className="dd-thread-icon"><AgentGlyph agent={row.agent} size={18} /></span>
    <span className="dd-thread-main">
      <span className="dd-thread-title">{row.title}</span>
      <span className="dd-thread-sub">
        {state && <><span className="dd-dot" data-state={row.state} />{state}</>}
        {state && hasSides && <span>·</span>}
        {hasSides && <span className="dd-side-count" data-running={sideRunning > 0 ? 'true' : undefined}
          data-waiting={!sideRunning && sideWaiting ? 'true' : undefined}>
          侧边 {row.sideCount}
          {sideRunning > 0 ? <><span className="dd-dot" data-state="running" />
            <span>运行中{sideRunning > 1 ? ` ${sideRunning}` : ''}</span></>
            : sideWaiting && <><span className="dd-dot" data-state="waiting" /><span>等你处理</span></>}
        </span>}
        {(state || hasSides) && project && <span>·</span>}
        {project && <span>{project}</span>}
      </span>
    </span>
    <span className="dd-thread-side">{relativeTime(row.updatedAt)}</span>
  </button>;
}

function QuotaRow({ bar, label = bar.label }: { bar: QuotaBar; label?: string }) {
  const remaining = remainingPercent(bar.usedPercent);
  return <div className="dd-quota-row">
    <span>{label}</span>
    <span className="dd-bar"><i style={{ width: `${remaining}%` }} /></span>
    <b>{Math.round(remaining)}%</b>
  </div>;
}

function AntigravityQuota({ bars }: { bars: QuotaBar[] }) {
  const pools = new Map<string, QuotaBar[]>();
  for (const bar of bars) {
    const pool = pools.get(bar.label);
    if (pool) pool.push(bar);
    else pools.set(bar.label, [bar]);
  }
  return <div className="dd-quota dd-agent-ag-quota">
    {[...pools].map(([label, windows]) => <div className="dd-agent-quota-pool" key={label}>
      <strong>{label}</strong>
      {windows.sort((a, b) => (a.minutes ?? 0) - (b.minutes ?? 0)).map(bar =>
        <QuotaRow key={bar.minutes} bar={bar} label={compactWindowLabel(bar.minutes, bar.label)} />)}
    </div>)}
  </div>;
}

function AgentCard({ agent, usage, onOpen }: { agent: AgentCardModel; usage?: UsageCounts; onOpen?: () => void }) {
  const on = agent.available && agent.running > 0;
  const quota = activeQuotaBars(agent.quota);
  return <button type="button" className="dd-card dd-agent" data-provider={agent.id} data-available={agent.available}
    disabled={!agent.available || !onOpen} onClick={onOpen}>
    <div className="dd-agent-top">
      <div className="dd-agent-name">{agent.name}</div>
      <div className="dd-agent-state" data-on={on}>
        <span className="dd-agent-logo"><AgentGlyph agent={agent.id} size={13} /></span>
        <span className="dd-dot" data-state={on ? 'running' : undefined} />
        {agent.statusLabel ?? (agent.available ? (on ? '运行中' : '待命') : '暂未接入')}
      </div>
    </div>
    {quota.length ? agent.id === 'antigravity' ? <AntigravityQuota bars={quota} />
      : <div className="dd-quota">{quota.map(bar => <QuotaRow bar={bar} key={bar.label} />)}</div>
      : agent.available && agent.note ? <div className="dd-quota"><small style={{ color: 'var(--dim)', fontSize: 12 }}>{agent.note}</small></div> : null}
    <div className="dd-agent-foot">
      {agent.available && <span>运行中对话</span>}
      {agent.available && <strong>{agent.running}</strong>}
    </div>
    {usage && <span className="dd-agent-usage-totals">{formatTokens(totalTokens(usage))} · {usage.turns.toLocaleString('en-US')} 轮</span>}
  </button>;
}

export function Workbench({ computers, link, agents, threads, loading, error, usage, onOpenUsage, onOpenButler, onOpenThread, onOpenDrawer, onOpenSettings, onRefresh, onOpenAgent, onNewThread }: {
  computers?: import('./types').SettingsActions['computers'];
  link: LinkInfo;
  agents: AgentCardModel[];
  threads: ThreadSummaryModel[];
  loading: boolean;
  error?: string;
  usage?: LocalUsageView;
  onOpenUsage: () => void;
  onOpenButler?: () => void;
  onOpenThread: (row: ThreadSummaryModel) => void;
  onOpenDrawer: () => void;
  onOpenSettings: () => void;
  onRefresh: () => void;
  onOpenAgent?: (id: AgentCardModel['id']) => void;
  onNewThread?: () => void;
}) {
  const runningAgents = agents.filter(agent => agent.available && agent.running > 0).length;
  const waitingThreads = threads.filter(t => t.state === 'waiting').length;
  const runningThreads = threads.filter(t => t.state === 'running').length;
  const [managing, manage] = useState(false);
  const shown = link.display ?? link.phase;
  const recent = threads.slice(0, 6);
  return <div className="dd-page">
    <header className="dd-wb-head">
      <button type="button" className="dd-icon-btn" aria-label="全部对话" onClick={onOpenDrawer}><SidebarIcon /></button>
      <div className="dd-workbench-brand"><span aria-hidden="true">AgentRelay</span><h1 aria-label="AgentRelay 工作台">工作台</h1></div>
      <div className="dd-actions">
        {onNewThread && <button type="button" className="dd-chip dd-create" aria-label="新对话" onClick={onNewThread}>＋<span> 新对话</span></button>}
        <ThemeToggle />
        <button type="button" className="dd-icon-btn" aria-label="设置" onClick={onOpenSettings}><SettingsIcon /></button>
      </div>
    </header>
    <div style={{ display: 'flex', marginBottom: 14 }}>
      <button type="button" className="dd-computer" aria-label="我的电脑" aria-haspopup="dialog"
        style={{ border: 0, maxWidth: '100%' }} onClick={() => computers ? manage(true) : onOpenSettings()}><span className="dd-dot" data-state={shown} />
        <span>{link.computer ?? '电脑'} · {computers?.state.expired ? '需重新配对' : linkText[shown]}{link.via && shown === 'connected' ? ` · ${link.via}` : ''} ▾</span></button>
      {managing && computers && <ComputerSheet connection={computers} close={() => manage(false)} />}
    </div>

    <GatewayRestartBanner phase={link.restarting} />
    {onOpenButler && <button type="button" className="dd-butler-entry" onClick={onOpenButler}>
      <span className="dd-butler-entry-badge" aria-hidden="true">A</span>
      <span className="dd-butler-entry-main">
        <strong>Amadeus 管家</strong>
        <small>汇总四端对话 · 查实验原文 · 跨端开新/续聊（Claude / AG 双脑）</small>
      </span>
      {waitingThreads > 0 ? <span className="dd-butler-entry-pill">待处理 {waitingThreads}</span>
        : runningThreads > 0 ? <span className="dd-butler-entry-pill" data-tone="running">运行 {runningThreads}</span>
        : <ChevronRight size={16} />}
    </button>}
    <UsageHeatCard usage={usage} onOpen={onOpenUsage} />

    <div className="dd-section-head">
      <h2>智能体看板</h2>
      <small>运行中 {runningAgents}/{agents.filter(agent => agent.available).length}</small>
    </div>
    <div className="dd-agents">
      {agents.map(agent => <AgentCard key={agent.id} agent={agent} usage={agent.id === 'claude' || agent.id === 'chatgpt' ? undefined : usage?.summary?.tools[agent.id]}
        onOpen={agent.available && onOpenAgent ? () => onOpenAgent(agent.id) : undefined} />)}
    </div>

    <div className="dd-section-head">
      <h2>最近对话</h2>
      <span style={{ display: 'flex', gap: 4 }}>
        <button type="button" className="dd-link-btn" aria-label="刷新" disabled={loading} onClick={onRefresh}><RefreshIcon size={16} /></button>
        <button type="button" className="dd-link-btn" onClick={onOpenDrawer}>全部<ChevronRight size={16} /></button>
      </span>
    </div>
    {error && <p className="dd-notice" data-tone="error">{error}</p>}
    <section className="dd-card dd-threads">
      {recent.length ? recent.map(row => <ThreadRow key={conversationKey(row.ref)} row={row} onOpen={onOpenThread} />)
        : <div className="dd-empty">{shown === 'connecting' ? '正在连接电脑…'
          : shown !== 'connected' && shown !== 'reconnecting' ? '连接电脑后显示对话' : loading ? '正在读取对话…' : '还没有对话'}</div>}
    </section>
  </div>;
}
