import { AgentGlyph, ChevronRight, PlusIcon, RefreshIcon, SettingsIcon, SidebarIcon } from './icons';
import { relativeTime } from './format';
import type { AgentCardModel, LinkDisplay, LinkInfo, QuotaBar, ThreadSummaryModel } from './types';
import { conversationKey } from '../conversation-ref';
import { GatewayRestartBanner } from './GatewayRestartBanner';
import { UsageHeatCard, type LocalUsageView } from './UsagePage';
import { formatTokens } from '../local-usage';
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
  return <button type="button" className="dd-thread" data-current={current ? 'true' : undefined} onClick={() => onOpen(row)}>
    <span className="dd-thread-icon"><AgentGlyph agent={row.agent} size={18} /></span>
    <span className="dd-thread-main">
      <span className="dd-thread-title">{row.title}</span>
      <span className="dd-thread-sub">
        {state && <><span className="dd-dot" data-state={row.state} />{state}</>}
        {state && row.project && <span>·</span>}
        {row.project && <span>{row.project}</span>}
        {!state && !row.project && <span>{row.agent === 'codex' ? 'Codex' : 'Antigravity'}</span>}
      </span>
    </span>
    <span className="dd-thread-side">{relativeTime(row.updatedAt)}</span>
  </button>;
}

function QuotaRow({ bar, label = bar.label }: { bar: QuotaBar; label?: string }) {
  const remaining = Math.max(0, Math.min(100, 100 - bar.usedPercent));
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
        <QuotaRow key={bar.minutes} bar={bar} label={bar.minutes === 300 ? '5h' : '周'} />)}
    </div>)}
  </div>;
}

function AgentCard({ agent, usage, onOpen }: { agent: AgentCardModel; usage?: UsageCounts; onOpen?: () => void }) {
  const on = agent.available && agent.running > 0;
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
    {agent.quota?.length ? agent.id === 'antigravity' ? <AntigravityQuota bars={agent.quota} />
      : <div className="dd-quota">{agent.quota.map(bar => <QuotaRow bar={bar} key={bar.label} />)}</div>
      : agent.available && agent.note ? <div className="dd-quota"><small style={{ color: 'var(--dim)', fontSize: 12 }}>{agent.note}</small></div> : null}
    <div className="dd-agent-foot">
      {agent.available && <span>运行中对话</span>}
      {agent.available && <strong>{agent.running}</strong>}
    </div>
    {usage && <span className="dd-agent-usage-totals">{formatTokens(totalTokens(usage))} · {usage.turns.toLocaleString('en-US')} 轮</span>}
  </button>;
}

export function Workbench({ link, agents, threads, loading, error, usage, onOpenUsage, onOpenThread, onOpenDrawer, onOpenSettings, onRefresh, onOpenAgent, onNewThread }: {
  link: LinkInfo;
  agents: AgentCardModel[];
  threads: ThreadSummaryModel[];
  loading: boolean;
  error?: string;
  usage?: LocalUsageView;
  onOpenUsage: () => void;
  onOpenThread: (row: ThreadSummaryModel) => void;
  onOpenDrawer: () => void;
  onOpenSettings: () => void;
  onRefresh: () => void;
  onOpenAgent?: (id: AgentCardModel['id']) => void;
  onNewThread?: () => void;
}) {
  const runningAgents = agents.filter(agent => agent.available && agent.running > 0).length;
  const shown = link.display ?? link.phase;
  const recent = threads.slice(0, 6);
  return <div className="dd-page">
    <header className="dd-wb-head">
      <div className="dd-workbench-brand"><span aria-hidden="true">AgentRelay</span><h1 aria-label="AgentRelay 工作台">工作台</h1></div>
      <div className="dd-actions">
        {onNewThread && <button type="button" className="dd-icon-btn" aria-label="新对话" onClick={onNewThread}><PlusIcon /></button>}
        <button type="button" className="dd-icon-btn" aria-label="全部对话" onClick={onOpenDrawer}><SidebarIcon /></button>
        <button type="button" className="dd-icon-btn" aria-label="设置" onClick={onOpenSettings}><SettingsIcon /></button>
      </div>
    </header>
    <div style={{ display: 'flex', marginBottom: 14 }}>
      <span className="dd-computer"><span className="dd-dot" data-state={shown} />
        <span>{link.computer ?? '电脑'} · {linkText[shown]}{link.via && shown === 'connected' ? ` · ${link.via}` : ''}</span></span>
    </div>

    <GatewayRestartBanner phase={link.restarting} />
    <UsageHeatCard usage={usage} onOpen={onOpenUsage} />

    <div className="dd-section-head">
      <h2>智能体看板</h2>
      <small>运行中 {runningAgents}/{agents.filter(agent => agent.available).length}</small>
    </div>
    <div className="dd-agents">
      {agents.map(agent => <AgentCard key={agent.id} agent={agent} usage={usage?.summary?.tools[agent.id]}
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
