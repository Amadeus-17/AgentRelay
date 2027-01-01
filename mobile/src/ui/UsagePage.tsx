import { useMemo, useState, type CSSProperties } from 'react';
import { addUsage, emptyUsage, totalTokens, type UsageBucket, type UsageConversation, type UsageCounts, type UsageTool } from '../../../gateway/src/shared/local-usage';
import type { ConversationRef } from '../conversation-ref';
import { cacheRate, formatTokens, localDay, useUsageDay, type useLocalUsage } from '../local-usage';
import { AgentGlyph, ChevronRight, RefreshIcon, SparkIcon } from './icons';
import { PageBar } from './PageBar';
import type { ThreadSummaryModel } from './types';
import './usage.css';

export type LocalUsageView = ReturnType<typeof useLocalUsage>;
const weeks = 17;
const palette = ['var(--cat-1)', 'var(--cat-2)', 'var(--cat-3)', 'var(--cat-4)', 'var(--cat-5)', 'var(--cat-6)'];

function Calendar({ days, selected, select, months = false }: {
  days?: Map<string, UsageCounts>; selected?: string; select?: (day: string) => void; months?: boolean;
}) {
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  start.setDate(start.getDate() - (start.getDay() + 6) % 7 - (weeks - 1) * 7);
  const cells = Array.from({ length: weeks * 7 }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const key = localDay(date);
    const counts = days?.get(key);
    return { date, key, count: counts ? totalTokens(counts) : 0, future: key > localDay(today) };
  });
  const maximum = Math.max(1, ...cells.map(cell => cell.count));
  return <>
    <div className="dd-use-grid" aria-label="最近十七周的每日 Token 用量">
      {cells.map(cell => {
        const level = cell.count ? Math.min(4, Math.max(1, Math.ceil(Math.sqrt(cell.count / maximum) * 4))) : 0;
        const label = `${cell.key} · ${formatTokens(cell.count)} Token`;
        const attrs = { title: cell.future ? undefined : label, 'data-level': level,
          'data-future': cell.future || undefined, className: 'dd-use-cell' };
        return select && !cell.future ? <button key={cell.key} type="button" {...attrs} aria-label={label}
          aria-pressed={selected === cell.key} onClick={() => select(cell.key)} /> :
          <span key={cell.key} {...attrs} aria-hidden="true" />;
      })}
    </div>
    {months && <div className="dd-use-months" aria-hidden="true">
      {cells.filter((cell, index) => !cell.future && (index === 0 || cell.date.getDate() === 1 && index >= 14))
        .map(cell => <span key={cell.key} style={{ gridColumnStart: Math.floor(cells.indexOf(cell) / 7) + 1 }}>{cell.date.getMonth() + 1}月</span>)}
    </div>}
  </>;
}

function Tiles({ entries }: { entries: Array<[string, string]> }) {
  return <dl className="dd-use-tiles">
    {entries.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

export function UsageHeatCard({ usage, onOpen }: { usage?: LocalUsageView; onOpen: () => void }) {
  const today = usage?.days.get(localDay(new Date())) ?? emptyUsage();
  const lifetime = usage?.summary?.totals;
  return <section className="dd-card dd-use-card dd-use-workbench" aria-label="用量热力图">
    <button type="button" className="dd-use-card-link" onClick={onOpen} aria-label="打开用量统计">
      <strong><SparkIcon size={17} />用量热力图</strong><ChevronRight size={17} />
      <Calendar days={usage?.days} />
    </button>
    <Tiles entries={[
      ['今日消耗', lifetime ? formatTokens(totalTokens(today)) : '—'],
      ['累计消耗', lifetime ? formatTokens(totalTokens(lifetime)) : '—'],
      ['缓存命中率', lifetime ? cacheRate(lifetime) : '—'],
      ['对话轮次', lifetime?.turns.toLocaleString('en-US') ?? '—'],
    ]} />
    {usage?.summary?.status === 'indexing' && <p className="dd-use-note" role="status">正在统计本机记录…</p>}
  </section>;
}

type Segment = { id: string; label: string; counts: UsageCounts };
function useDayBreakdown(buckets: UsageBucket[] | undefined, day: string) {
  return useMemo(() => {
    const hours = Array.from({ length: 24 }, () => emptyUsage());
    const projects = new Map<string, Segment>();
    const tools = new Map<string, Segment>();
    function addGroup(groups: Map<string, Segment>, id: string, label: string, row: UsageCounts) {
      const group = groups.get(id) ?? { id, label, counts: emptyUsage() };
      addUsage(group.counts, row);
      groups.set(id, group);
    }
    for (const row of buckets ?? []) {
      const time = new Date(row.hour);
      if (localDay(time) !== day) continue;
      addUsage(hours[time.getHours()], row);
      addGroup(projects, row.project.id, row.project.name, row);
      addGroup(tools, row.tool, row.tool === 'codex' ? 'Codex' : 'Antigravity', row);
    }
    const compare = (a: Segment, b: Segment) => totalTokens(b.counts) - totalTokens(a.counts);
    return { hours, projects: [...projects.values()].sort(compare), tools: [...tools.values()].sort(compare) };
  }, [buckets, day]);
}

function HourChart({ hours, date }: { hours: UsageCounts[]; date: string }) {
  const values = hours.map(totalTokens);
  const maximum = Math.max(1, ...values);
  return <section className="dd-card dd-use-card">
    <h2>分时用量 <small>{date.slice(5)}</small></h2>
    <div className="dd-use-chart" aria-label="按手机时区统计的每小时用量">
      {values.map((value, index) => <div key={index} className="dd-use-column" role="img"
        aria-label={`${index.toString().padStart(2, '0')}:00 · ${formatTokens(value)} Token`}>
        <span style={{ height: `${100 * value / maximum}%` }} />
      </div>)}
    </div>
    <div className="dd-use-axis" aria-hidden="true">{['00', '04', '08', '12', '16', '20', '23'].map(value => <span key={value}>{value}</span>)}</div>
  </section>;
}

function Ring({ title, source, cache = false }: { title: string; source: Segment[]; cache?: boolean }) {
  const used = source.filter(row => totalTokens(row.counts) > 0);
  const other = used.slice(5);
  const rows = used.slice(0, 5);
  if (other.length) rows.push({ id: 'other', label: '其他项目', counts: other.reduce((sum, row) => addUsage(sum, row.counts), emptyUsage()) });
  const total = rows.reduce((sum, row) => sum + totalTokens(row.counts), 0);
  let end = 0;
  const slices = rows.map((row, i) => {
    const left = end;
    end += 100 * totalTokens(row.counts) / total;
    return `${palette[i]} ${left}% ${end}%`;
  });
  return <section className="dd-card dd-use-card">
    <h2>{title}</h2>
    {rows.length ? <div className="dd-use-breakdown">
      <div className="dd-use-ring" style={{ '--slices': `conic-gradient(${slices.join(', ')})` } as CSSProperties} aria-hidden="true">
        <span>{formatTokens(total)}</span>
      </div>
      <ul>{rows.map((row, index) => <li key={row.id}>
        <i style={{ background: palette[index] }} />
        <span>{row.label}{cache && <small>缓存 {cacheRate(row.counts)}</small>}</span>
        <b>{formatTokens(totalTokens(row.counts))}</b>
      </li>)}</ul>
    </div> : <p className="dd-use-note">当天暂无用量</p>}
  </section>;
}

function ConversationUsageCard({
  origin,
  date,
  allRows,
  dayRows,
  threads,
  onOpenConversation,
}: {
  origin?: string;
  date: string;
  allRows?: UsageConversation[];
  dayRows?: UsageConversation[];
  threads?: ThreadSummaryModel[];
  onOpenConversation?: (ref: ConversationRef) => void;
}) {
  const [scope, setScope] = useState<'all' | 'day'>('all');
  const [agentFilter, setAgentFilter] = useState<'all' | UsageTool>('all');
  const [expanded, setExpanded] = useState(false);

  const threadTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of threads ?? []) {
      if (row.title && !map.has(`${row.agent}\0${row.id}`)) map.set(`${row.agent}\0${row.id}`, row.title);
    }
    return map;
  }, [threads]);

  const source = scope === 'all' ? (allRows ?? []) : (dayRows ?? []);
  const filtered = useMemo(() => (
    agentFilter === 'all' ? source : source.filter(row => row.tool === agentFilter)
  ), [source, agentFilter]);

  const filteredTotal = useMemo(() => filtered.reduce((sum, row) => sum + totalTokens(row), 0), [filtered]);
  const maxTokens = Math.max(1, filtered[0] ? totalTokens(filtered[0]) : 1);
  const shown = expanded ? filtered : filtered.slice(0, 15);
  const counts = useMemo(() => ({
    all: source.length,
    codex: source.filter(r => r.tool === 'codex').length,
    antigravity: source.filter(r => r.tool === 'antigravity').length,
  }), [source]);

  return <section className="dd-card dd-use-card dd-use-convs" aria-label="对话用量排行">
    <div className="dd-use-convs-head">
      <h2>对话用量排行</h2>
      <div className="dd-use-seg" role="group" aria-label="统计范围">
        <button type="button" aria-pressed={scope === 'all'} onClick={() => { setScope('all'); setExpanded(false); }}>累计</button>
        <button type="button" aria-pressed={scope === 'day'} onClick={() => { setScope('day'); setExpanded(false); }}>当日 {date.slice(5)}</button>
      </div>
    </div>
    <div className="dd-use-filters" role="group" aria-label="按 Agent 筛选">
      {([
        ['all', `全部 (${counts.all})`],
        ['codex', `Codex (${counts.codex})`],
        ['antigravity', `Antigravity (${counts.antigravity})`],
      ] as const).map(([key, label]) => (
        <button key={key} type="button" className="dd-use-filter" aria-pressed={agentFilter === key}
          onClick={() => { setAgentFilter(key); setExpanded(false); }}>{label}</button>
      ))}
    </div>
    {filtered.length > 0 && <p className="dd-use-convs-sub">
      共 {filtered.length} 个对话 · 合计 <b>{formatTokens(filteredTotal)}</b> Token
    </p>}
    {shown.length ? <ul className="dd-use-conv-list">
      {shown.map(row => {
        const total = totalTokens(row);
        const pct = Math.max(3, Math.round((total / maxTokens) * 100));
        const resolvedTitle = row.title
          || threadTitles.get(`${row.tool}\0${row.conversationId}`)
          || `${row.project.name} · ${row.conversationId.slice(0, 8)}`;
        const canOpen = Boolean(origin && onOpenConversation);
        const content = <>
          <div className="dd-use-conv-top">
            <span className="dd-use-conv-agent" data-agent={row.tool}>
              <AgentGlyph agent={row.tool} size={13} />
            </span>
            <strong className="dd-use-conv-title">{resolvedTitle}</strong>
            <b className="dd-use-conv-total">{formatTokens(total)}</b>
          </div>
          <div className="dd-use-conv-meta">
            <span>{row.project.name}</span>
            <span>入 {formatTokens(row.grossInput)} / 出 {formatTokens(row.output)}</span>
            <span>缓存 {cacheRate(row)}</span>
            {row.turns > 0 && <span>{row.turns} 轮</span>}
          </div>
          <div className="dd-use-conv-bar" aria-hidden="true"><i style={{ width: `${pct}%` }} data-agent={row.tool} /></div>
        </>;
        return <li key={`${row.tool}:${row.conversationId}`}>
          {canOpen ? <button type="button" className="dd-use-conv-btn"
            onClick={() => onOpenConversation!({ gateway: origin!, provider: row.tool, conversationId: row.conversationId })}>
            {content}
          </button> : <div className="dd-use-conv-btn">{content}</div>}
        </li>;
      })}
    </ul> : <p className="dd-use-note">{scope === 'day' ? '当天该分类下暂无对话用量记录' : '该分类下暂无对话用量记录'}</p>}
    {filtered.length > 15 && <button type="button" className="dd-use-more" onClick={() => setExpanded(v => !v)}>
      {expanded ? '收起列表' : `展开全部 ${filtered.length} 个对话`}
    </button>}
  </section>;
}

export function UsagePage({ origin, usage, threads, onOpenConversation, onBack }: {
  origin?: string;
  usage?: LocalUsageView;
  threads?: ThreadSummaryModel[];
  onOpenConversation?: (ref: ConversationRef) => void;
  onBack: () => void;
}) {
  const [date, select] = useState(() => localDay(new Date()));
  const detail = useUsageDay(origin, date, usage?.summary?.updatedAt);
  const breakdown = useDayBreakdown(detail.data?.buckets, date);
  const ready = Boolean(usage?.summary);
  const day = usage?.days.get(date) ?? emptyUsage();
  const stat = (value: number) => ready ? formatTokens(value) : '—';
  const unit = (value: number, label: string) => ready ? `${value.toLocaleString('en-US')} ${label}` : '—';
  return <main className="dd-page dd-use-page">
    <PageBar title="用量统计" onBack={onBack} actions={
      <button type="button" className="dd-link-btn" disabled={!origin || !usage} onClick={usage?.refresh}><RefreshIcon size={16} />刷新</button>
    } />
    {usage?.error && <p className="dd-use-note" role="status">暂时无法读取网关用量。</p>}
    {usage?.summary?.status === 'unavailable' && <p className="dd-use-note" role="status">部分本机记录暂不可读。</p>}
    {usage?.summary?.status === 'indexing' && <p className="dd-use-note" role="status">正在统计本机记录，数据将陆续更新。</p>}
    <section className="dd-card dd-use-card">
      <h2>用量热力图</h2>
      <Calendar days={usage?.days} selected={date} select={select} months />
      <p className="dd-use-note">{date} · 手机本地时间</p>
    </section>
    <HourChart hours={breakdown.hours} date={date} />
    <Tiles entries={[
      ['总 Token', stat(totalTokens(day))], ['毛输入', stat(day.grossInput)], ['新增输入', stat(day.newInput)],
      ['缓存命中', stat(day.cachedInput)], ['缓存命中率', ready ? cacheRate(day) : '—'], ['输出 Token', stat(day.output)],
      ['对话轮次', unit(day.turns, '轮')], ['模型调用', unit(day.calls, '次')],
    ]} />
    {detail.failed && <p className="dd-use-note" role="status">暂时无法读取当天的分组明细。</p>}
    <Ring title="项目用量" source={breakdown.projects} />
    <Ring title="分工具用量" source={breakdown.tools} cache />
    <ConversationUsageCard origin={origin} date={date} allRows={usage?.summary?.conversations}
      dayRows={detail.data?.conversations} threads={threads} onOpenConversation={onOpenConversation} />
  </main>;
}
