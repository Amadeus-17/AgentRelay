import { useEffect, useMemo, useState } from 'react';
import { CloseIcon, RefreshIcon, SearchIcon } from './icons';
import { groupByDay } from './format';
import { ThreadRow } from './Workbench';
import type { ThreadSummaryModel, AgentId } from './types';
import { conversationKey, sameConversation, type ConversationRef } from '../conversation-ref';

export function Drawer({ onNew, open, threads, current, filter, setFilter, loading, indexing, hasMore, onClose, onOpenThread, onLoadMore, onRefresh }: {
  onNew(): void;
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
}) {
  const [query, setQuery] = useState('');
  useEffect(() => { if (!open) setQuery(''); }, [open]);
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = threads.filter(row => (filter === 'all' || row.agent === filter)
      && (!q || row.title.toLowerCase().includes(q) || row.project?.toLowerCase().includes(q)));
    return groupByDay(rows);
  }, [threads, query, filter]);

  return <>
    <div className="dd-scrim" data-open={open} onClick={onClose} aria-hidden="true" />
    <aside className="dd-drawer" data-open={open} aria-hidden={!open} aria-label="全部对话">
      <div className="dd-drawer-head">
        <h2>全部对话</h2>
        <button type="button" className="dd-icon-btn" aria-label="新对话" onClick={onNew}>＋</button>
        <button type="button" className="dd-icon-btn" aria-label="刷新" disabled={loading} onClick={onRefresh}><RefreshIcon size={18} /></button>
        <button type="button" className="dd-icon-btn" aria-label="关闭" onClick={onClose}><CloseIcon size={18} /></button>
      </div>
      <div className="dd-provider-filters" aria-label="应用筛选">
        {(['all', 'codex', 'antigravity', 'claude', 'chatgpt'] as const).map((id, index) =>
          <button key={id} type="button" className="dd-chip" aria-pressed={filter === id} onClick={() => setFilter(id)}>
            {['全部', 'Codex', 'Antigravity', 'Claude', 'ChatGPT'][index]}
          </button>)}
      </div>
      <label className="dd-search">
        <SearchIcon size={17} />
        <input value={query} onChange={event => setQuery(event.currentTarget.value)} placeholder="搜索标题或项目" tabIndex={open ? 0 : -1} />
      </label>
      <div className="dd-drawer-body">
        {groups.map(group => <section key={group.label}>
          <div className="dd-group-label">{group.label}</div>
          {group.rows.map(row => <ThreadRow key={conversationKey(row.ref)} row={row} current={sameConversation(row.ref, current)
            || row.sideConversations?.some(side => sameConversation({ ...row.ref, conversationId: side.id }, current))} onOpen={next => { onClose(); onOpenThread(next); }} />)}
        </section>)}
        {indexing && <p className="dd-empty" role="status">正在发现 Antigravity 对话…</p>}
        {!indexing && !groups.length && <div className="dd-empty">{loading ? '正在读取…' : query ? '没有匹配的对话' : '还没有对话'}</div>}
        {hasMore && !query && <div className="dd-older" style={{ marginTop: 14 }}>
          <button type="button" disabled={loading} onClick={onLoadMore}>{loading ? '正在加载…' : '加载更早的对话'}</button>
        </div>}
      </div>
    </aside>
  </>;
}
