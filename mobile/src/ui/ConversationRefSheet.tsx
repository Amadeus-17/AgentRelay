import { useMemo, useState } from 'react';
import type { ReferableConversation } from '../conversation-refs-prompt';
import { ChoiceSheet } from './ChoiceSheet';
import { relativeTime } from './format';
import { AgentGlyph, RefreshIcon, SearchIcon } from './icons';
import type { AgentId } from './types';

type FilterAgent = 'all' | AgentId;

const FILTER_TABS: Array<[FilterAgent, string]> = [
  ['all', '全部'],
  ['antigravity', 'AG'],
  ['codex', 'Codex'],
  ['claude', 'Claude'],
  ['chatgpt', 'GPT'],
];

function stateLabel(item: ReferableConversation): string {
  if (item.state === 'idle') return '已完成';
  if (item.state === 'running') return '运行中';
  if (item.state === 'waiting') return '待处理';
  if (item.state === 'error') return '异常';
  return '未知';
}

export function ConversationRefSheet({
  items,
  selectedKeys,
  readAll,
  onApply,
  onRefresh,
  onClose,
}: {
  items: readonly ReferableConversation[];
  selectedKeys: readonly string[];
  readAll: boolean;
  onApply: (next: { keys: string[]; readAll: boolean }) => void;
  onRefresh?: () => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<FilterAgent>('all');
  const [query, setQuery] = useState('');
  const [draftAll, setDraftAll] = useState(readAll);
  const [draftKeys, setDraftKeys] = useState<string[]>(() => [...selectedKeys]);

  const selectedSet = useMemo(() => new Set(draftKeys), [draftKeys]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter(item => {
      if (filter !== 'all' && item.agent !== filter) return false;
      if (!q) return true;
      return item.title.toLowerCase().includes(q)
        || (item.project?.toLowerCase().includes(q) ?? false)
        || item.id.toLowerCase().includes(q);
    });
  }, [items, filter, query]);

  const toggleItem = (key: string) => {
    setDraftAll(false);
    setDraftKeys(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key]);
  };

  const selectVisible = () => {
    setDraftAll(false);
    const next = new Set(draftKeys);
    for (const item of filtered.slice(0, 15)) next.add(item.key);
    setDraftKeys([...next]);
  };

  const confirm = () => {
    onApply({ keys: draftAll ? [] : draftKeys, readAll: draftAll });
    onClose();
  };

  return <ChoiceSheet title="引用历史对话（按完成时间排序）" onClose={onClose}>
    <div className="dd-ref-sheet">
      <button
        type="button"
        className="dd-model-option dd-ref-all-toggle"
        aria-pressed={draftAll}
        onClick={() => {
          const next = !draftAll;
          setDraftAll(next);
          if (next) setDraftKeys([]);
        }}
      >
        <span>
          <strong>读取全部近期对话</strong>
          <small>自动调用 cross-session-synthesis 技能全源无截断读取</small>
        </span>
        <span className="dd-ref-check" data-checked={draftAll ? 'true' : undefined}>
          {draftAll ? '✓' : ''}
        </span>
      </button>

      <div className="dd-ref-controls">
        <div className="dd-ref-tabs" role="tablist" aria-label="按平台筛选">
          {FILTER_TABS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={filter === id}
              className="dd-ref-tab"
              data-active={filter === id ? 'true' : undefined}
              onClick={() => setFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="dd-ref-search-row">
          <label className="dd-ref-search">
            <SearchIcon size={15} />
            <input
              type="search"
              value={query}
              placeholder="搜索标题、项目或 ID…"
              onChange={e => setQuery(e.target.value)}
            />
          </label>
          {onRefresh && (
            <button type="button" className="dd-ref-icon-btn" aria-label="刷新对话列表" onClick={onRefresh}>
              <RefreshIcon size={15} />
            </button>
          )}
        </div>
      </div>

      <div className="dd-ref-list">
        {filtered.length ? filtered.map(item => {
          const checked = !draftAll && selectedSet.has(item.key);
          return <button
            key={item.key}
            type="button"
            className="dd-model-option dd-ref-row"
            aria-pressed={checked}
            onClick={() => toggleItem(item.key)}
          >
            <span className="dd-ref-check" data-checked={checked ? 'true' : undefined}>
              {checked ? '✓' : ''}
            </span>
            <span className="dd-ref-row-main">
              <strong className="dd-ref-row-title">
                <AgentGlyph agent={item.agent} size={14} />
                {item.isSide && <em className="dd-ref-side-tag">侧边</em>}
                <span>{item.title}</span>
              </strong>
              <small className="dd-ref-row-sub">
                <span className="dd-ref-state" data-state={item.state}>{stateLabel(item)}</span>
                {item.updatedAt > 0 && <> · {relativeTime(item.updatedAt)}</>}
                {item.project && <> · {item.project}</>}
              </small>
            </span>
          </button>;
        }) : <p className="dd-ref-empty">当前筛选下没有可引用的历史对话。</p>}
      </div>

      <div className="dd-ref-footer">
        <button type="button" className="dd-ref-btn-ghost" disabled={!filtered.length} onClick={selectVisible}>
          选前 {Math.min(filtered.length, 15)} 个
        </button>
        <button type="button" className="dd-ref-btn-ghost" disabled={!draftAll && !draftKeys.length}
          onClick={() => { setDraftAll(false); setDraftKeys([]); }}>
          清空
        </button>
        <button type="button" className="dd-ref-btn-primary" onClick={confirm}>
          {draftAll ? '确认：读取全部' : draftKeys.length ? `确认引用 (${draftKeys.length})` : '完成'}
        </button>
      </div>
    </div>
  </ChoiceSheet>;
}
