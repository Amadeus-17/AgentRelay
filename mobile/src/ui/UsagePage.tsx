import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { addUsage, emptyUsage, totalTokens, type UsageBucket, type UsageCounts } from '../../../gateway/src/shared/local-usage';
import { cacheRate, formatTokens, localDay, useUsageDay, type useLocalUsage } from '../local-usage';
import { ChevronRight, RefreshIcon, SparkIcon } from './icons';
import { PageBar } from './PageBar';
import './usage.css';

export type LocalUsageView = ReturnType<typeof useLocalUsage>;
const weeks = 17;
const palette = [
  'var(--use-slice-0)',
  'var(--use-slice-1)',
  'var(--use-slice-2)',
  'var(--use-slice-3)',
  'var(--use-slice-4)',
  'var(--use-slice-5)',
];

type MonthMark = { key: string; col: number; label: string };

function monthMarks(cells: ReadonlyArray<{ date: Date; key: string; future: boolean }>): MonthMark[] {
  const marks: MonthMark[] = [];
  for (let index = 0; index < cells.length; index++) {
    const cell = cells[index]!;
    if (cell.future) continue;
    if (cell.date.getDate() === 1) {
      marks.push({ key: cell.key, col: Math.floor(index / 7), label: `${cell.date.getMonth() + 1}月` });
    }
  }
  const first = cells[0];
  if (first && !first.future) {
    const firstMark = marks[0];
    // Include the initial month when it spans at least 2 full week columns before the next month starts.
    // When a new month begins in column 0 (e.g. Aug 31 + Sep 1), keep that month label instead of a 1-day stub.
    if (!firstMark || firstMark.col >= 2) {
      marks.unshift({ key: first.key, col: 0, label: `${first.date.getMonth() + 1}月` });
    }
  }
  return marks;
}

function monthMarkStyle(col: number): CSSProperties {
  if (col >= 15) {
    return {
      gridRow: 1,
      gridColumn: `${Math.max(1, col - 2)} / ${Math.min(weeks + 1, col + 2)}`,
      justifySelf: 'end',
    };
  }
  return {
    gridRow: 1,
    gridColumn: `${col + 1} / ${Math.min(weeks + 1, col + 5)}`,
    justifySelf: 'start',
  };
}

function Calendar({ days, selected, select, months = false, todayKey = localDay(new Date()) }: {
  days?: Map<string, UsageCounts>; selected?: string; select?: (day: string) => void; months?: boolean; todayKey?: string;
}) {
  const today = new Date(todayKey + 'T12:00:00');
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  start.setDate(start.getDate() - (start.getDay() + 6) % 7 - (weeks - 1) * 7);
  const cells = useMemo(() => Array.from({ length: weeks * 7 }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const key = localDay(date);
    const counts = days?.get(key);
    return { date, key, count: counts ? totalTokens(counts) : 0, future: key > localDay(today) };
  }), [days, todayKey]);
  const maximum = Math.max(1, ...cells.map(cell => cell.count));
  const labels = useMemo(() => (months ? monthMarks(cells) : []), [cells, months]);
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
      {labels.map(mark => <span key={mark.key} style={monthMarkStyle(mark.col)}>{mark.label}</span>)}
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
      <strong><SparkIcon size={16} />用量热力图</strong>
      <span className="dd-use-card-more" aria-hidden="true">统计<ChevronRight size={15} /></span>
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
        <span data-empty={value === 0 ? 'true' : undefined} style={{ height: value ? `max(3px, ${100 * value / maximum}%)` : '0%' }} />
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

export function UsagePage({ origin, usage, onBack }: { origin?: string; usage?: LocalUsageView; onBack: () => void }) {
  const [todayKey, setTodayKey] = useState(() => localDay(new Date()));
  const previousDay = useRef(todayKey);
  const [date, select] = useState(todayKey);
  useEffect(() => {
    let timer: number;
    const update = () => {
      const now = new Date(); const next = new Date(now); next.setHours(24, 0, 0, 20);
      const day = localDay(now);
      setTodayKey(day);
      select(current => current === previousDay.current ? day : current);
      previousDay.current = day;
      window.clearTimeout(timer);
      timer = window.setTimeout(update, next.getTime() - now.getTime());
    };
    const visible = () => { if (!document.hidden) update(); };
    update(); document.addEventListener('visibilitychange', visible);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', visible); };
  }, []);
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
      <Calendar todayKey={todayKey} days={usage?.days} selected={date} select={select} months />
      <div className="dd-use-heat-foot">
        <p className="dd-use-note">{date} · 手机本地时间</p>
        <span className="dd-use-legend" aria-hidden="true">
          <span>少</span>
          <i data-level="0" /><i data-level="1" /><i data-level="2" /><i data-level="3" /><i data-level="4" />
          <span>多</span>
        </span>
      </div>
    </section>
    <HourChart hours={breakdown.hours} date={date} />
    <section className="dd-card dd-use-card dd-use-kpi-card" aria-label="当日用量明细">
      <Tiles entries={[
        ['总 Token', stat(totalTokens(day))], ['毛输入', stat(day.grossInput)], ['新增输入', stat(day.newInput)],
        ['缓存命中', stat(day.cachedInput)], ['缓存命中率', ready ? cacheRate(day) : '—'], ['输出 Token', stat(day.output)],
        ['对话轮次', unit(day.turns, '轮')], ['模型调用', unit(day.calls, '次')],
      ]} />
    </section>
    {detail.failed && <p className="dd-use-note" role="status">暂时无法读取当天的分组明细。</p>}
    <Ring title="项目用量" source={breakdown.projects} />
    <Ring title="分工具用量" source={breakdown.tools} cache />
  </main>;
}
