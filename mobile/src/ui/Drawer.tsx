import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, CloseIcon, RefreshIcon, SearchIcon, SettingsIcon } from './icons';
import { groupByDay } from './format';
import { ThreadRow, linkText } from './Workbench';
import type { ThreadSummaryModel, AgentId, LinkInfo } from './types';
import { conversationKey, sameConversation, type ConversationRef } from '../conversation-ref';
import { isProStyle, useButlerStyle } from './butler/ButlerMascot';
import { resolveButlerDisplayName, useCompanionSettings } from './butler/companion-settings';
import './workbench-drawer.css';

function NewChatIcon({ size = 15 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 5H6.5A2.5 2.5 0 0 0 4 7.5v10A2.5 2.5 0 0 0 6.5 20h10a2.5 2.5 0 0 0 2.5-2.5V12" />
    <path d="M18.3 3.7a2.1 2.1 0 0 1 3 3L12.5 15.5 8.5 16.5l1-4 8.8-8.8Z" />
  </svg>;
}

function CompanionIcon({ size = 15 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5.5 10.5 6.5 5l3.6 2.5a7.2 7.2 0 0 1 3.8 0L17.5 5l1 5.5a6.6 6.6 0 0 1-13 0Z" />
    <path d="M9.5 13.8a3.2 3.2 0 0 0 5 0" />
    <circle cx="9.2" cy="11.2" r=".8" fill="currentColor" stroke="none" />
    <circle cx="14.8" cy="11.2" r=".8" fill="currentColor" stroke="none" />
  </svg>;
}

function WorkbenchGridIcon({ size = 18 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="6.5" cy="6.5" r="1.45" /><circle cx="12" cy="6.5" r="1.45" /><circle cx="17.5" cy="6.5" r="1.45" />
    <circle cx="6.5" cy="12" r="1.45" /><circle cx="12" cy="12" r="1.45" /><circle cx="17.5" cy="12" r="1.45" />
    <circle cx="6.5" cy="17.5" r="1.45" /><circle cx="12" cy="17.5" r="1.45" /><circle cx="17.5" cy="17.5" r="1.45" />
  </svg>;
}

function UsageChartIcon({ size = 18 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 19V13" /><path d="M12 19V6" /><path d="M19 19V10" />
  </svg>;
}

export function Drawer({
  open, threads, current, filter, setFilter, loading, indexing, hasMore,
  onClose, onOpenThread, onLoadMore, onRefresh,
  link, onOpenUsage, onOpenSettings, onHome, onOpenButler, onNewThread,
}: {
  open: boolean;
  threads: ThreadSummaryModel[];
  current: ConversationRef | null;
  filter: AgentId | 'all';
  setFilter: (value: AgentId | 'all') => void;
  loading: boolean;
  indexing: boolean;
  hasMore: boolean;
  onClose: () => void;
  onOpenThread: (row: ThreadSummaryModel) => void;
  onLoadMore: () => void;
  onRefresh: () => void;
  link?: LinkInfo;
  onOpenUsage?: () => void;
  onOpenSettings?: () => void;
  onHome?: () => void;
  onOpenButler?: () => void;
  onNewThread?: () => void;
}) {
  const [query, setQuery] = useState('');
  const [companion] = useCompanionSettings();
  const [butlerStyle] = useButlerStyle();
  const butlerDisplayName = resolveButlerDisplayName(companion, isProStyle(butlerStyle));
  useEffect(() => { if (!open) setQuery(''); }, [open]);
  const trimmedQuery = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const rows = threads.filter(row => (filter === 'all' || row.agent === filter)
      && (!trimmedQuery || row.title.toLowerCase().includes(trimmedQuery) || row.project?.toLowerCase().includes(trimmedQuery)));
    return groupByDay(rows).map(group => ({
      ...group,
      label: group.label === '最近 7 天' ? '本周' : group.label,
    }));
  }, [threads, trimmedQuery, filter]);

  const showFooter = Boolean(link || onHome || onOpenUsage || onOpenSettings);
  const shown = link ? (link.display ?? link.phase) : undefined;
  const hostStatus = link && shown
    ? (shown === 'connected' ? (link.syncing ? '同步中' : (link.via ?? linkText.connected)) : linkText[shown])
    : '';
  const hostLabel = link ? `${link.computer ?? '电脑'} · ${hostStatus}` : '';

  return <>
    <div className="dd-scrim" data-open={open} onClick={onClose} aria-hidden="true" />
    <aside className="dd-drawer" data-open={open} inert={!open} aria-hidden={!open} aria-label="全部对话">
      <div className="dd-drawer-head">
        <h2>全部对话</h2>
        <div className="dd-drawer-head-actions">
          <button type="button" className="dd-icon-btn dd-drawer-head-btn" aria-label="刷新" disabled={loading} onClick={onRefresh}>
            <RefreshIcon size={17} />
          </button>
          {onNewThread && <button type="button" className="dd-drawer-new" onClick={() => { onClose(); onNewThread(); }}>
            <NewChatIcon size={14} />
            <span>新对话</span>
          </button>}
          <button type="button" className="dd-icon-btn dd-drawer-head-btn" aria-label="关闭" onClick={onClose}>
            <CloseIcon size={17} />
          </button>
        </div>
      </div>

      <label className="dd-search">
        <SearchIcon size={16} />
        <input value={query} onChange={event => setQuery(event.currentTarget.value)} placeholder="搜索标题或项目" tabIndex={open ? 0 : -1} />
        {query && <button type="button" className="dd-search-clear" aria-label="清空搜索" onClick={() => setQuery('')}><CloseIcon size={12} /></button>}
      </label>

      <div className="dd-provider-filters" aria-label="应用筛选">
        {(['all', 'codex', 'antigravity', 'claude'] as const).map((id, index) =>
          <button key={id} type="button" className="dd-chip" aria-pressed={filter === id} onClick={() => setFilter(id)}>
            {['全部', 'Codex', 'Antigravity', 'Claude'][index]}
          </button>)}
      </div>

      <div className="dd-drawer-body">
        {onOpenButler && !trimmedQuery && <button type="button" className="dd-drawer-butler"
          onClick={() => { onClose(); onOpenButler(); }}>
          <span className="dd-drawer-butler-icon" aria-hidden="true"><CompanionIcon size={15} /></span>
          <span className="dd-drawer-butler-label">伙伴小屋</span>
          <span className="dd-drawer-butler-meta" title={butlerDisplayName}>{butlerDisplayName}</span>
          <ChevronRight size={15} className="dd-drawer-butler-chevron" aria-hidden="true" />
        </button>}

        {groups.map(group => <section key={group.label}>
          <div className="dd-group-label">{group.label}</div>
          {group.rows.map(row => <ThreadRow key={conversationKey(row.ref)} row={row} current={sameConversation(row.ref, current)} onOpen={next => { onClose(); onOpenThread(next); }} />)}
        </section>)}
        {indexing && <p className="dd-empty" role="status">正在发现 Antigravity 对话…</p>}
        {!indexing && !groups.length && <div className="dd-empty">{loading ? '正在读取…' : trimmedQuery ? '没有匹配的对话' : '还没有对话'}</div>}
        {hasMore && !trimmedQuery && <div className="dd-older dd-drawer-older">
          <button type="button" disabled={loading} onClick={onLoadMore}>{loading ? '正在加载…' : '加载更早的对话'}</button>
        </div>}
      </div>

      {showFooter && <footer className="dd-drawer-footer">
        {link && shown && (onOpenSettings
          ? <button type="button" className="dd-drawer-host" title={hostLabel}
              onClick={() => { onClose(); onOpenSettings(); }}>
              <span className="dd-dot" data-state={shown} aria-hidden="true" />
              <span className="dd-drawer-host-text">{hostLabel}</span>
            </button>
          : <span className="dd-drawer-host" title={hostLabel}>
              <span className="dd-dot" data-state={shown} aria-hidden="true" />
              <span className="dd-drawer-host-text">{hostLabel}</span>
            </span>)}
        {(onHome || onOpenUsage || onOpenSettings) && <div className="dd-drawer-footer-actions">
          {onHome && <button type="button" className="dd-drawer-foot-btn" aria-label="回到工作台"
            onClick={() => { onClose(); onHome(); }}><WorkbenchGridIcon size={18} /></button>}
          {onOpenUsage && <button type="button" className="dd-drawer-foot-btn" aria-label="用量统计"
            onClick={() => { onClose(); onOpenUsage(); }}><UsageChartIcon size={18} /></button>}
          {onOpenSettings && <button type="button" className="dd-drawer-foot-btn" aria-label="设置"
            onClick={() => { onClose(); onOpenSettings(); }}><SettingsIcon size={18} /></button>}
        </div>}
      </footer>}
    </aside>
  </>;
}
