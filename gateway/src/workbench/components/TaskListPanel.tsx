import React from 'react';
import { AlertTriangle, FolderCog, Inbox, Play, Search, X } from 'lucide-react';
import {
  AGENT_LABELS,
  buildDeduplicatedTaskCopy,
  formatExactDateTime,
  formatRelativeTime,
  groupTasksForSections,
  sanitizePlainText,
  type PartialAlertSummary
} from '../state';
import type { WorkbenchAgent, WorkbenchNavSection, WorkbenchTaskItem } from '../types';
import { StatusBadge } from './StatusBadge';

interface TaskListPanelProps {
  nav: WorkbenchNavSection;
  tasks: WorkbenchTaskItem[];
  totalUnfilteredCount: number;
  selectedKey: string | null;
  agentFilter: WorkbenchAgent | 'all';
  query: string;
  partialAlert: PartialAlertSummary;
  initialLoading: boolean;
  onSelectTask: (task: WorkbenchTaskItem) => void;
  onChangeAgentFilter: (agent: WorkbenchAgent | 'all') => void;
  onChangeQuery: (value: string) => void;
  onClearFilters: () => void;
  onStartGateway: () => void;
  onGoToApps: () => void;
  listScrollRef: React.RefObject<HTMLDivElement | null>;
}

const AGENT_FILTER_OPTIONS: Array<{ id: WorkbenchAgent | 'all'; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'claude', label: 'Claude' }
];

export const TaskListPanel: React.FC<TaskListPanelProps> = ({
  nav,
  tasks,
  totalUnfilteredCount,
  selectedKey,
  agentFilter,
  query,
  partialAlert,
  initialLoading,
  onSelectTask,
  onChangeAgentFilter,
  onChangeQuery,
  onClearFilters,
  onStartGateway,
  onGoToApps,
  listScrollRef
}) => {
  const hasActiveFilters = agentFilter !== 'all' || query.trim().length > 0;
  const sections = groupTasksForSections(tasks);

  const renderTaskRow = (task: WorkbenchTaskItem) => {
    const selected = selectedKey === task.identityKey;
    const safeTitle = sanitizePlainText(task.title, '(无标题会话)');
    const safeProject = sanitizePlainText(task.project, '未归类项目');
    const { preview: safePreview, waitLine } = buildDeduplicatedTaskCopy({
      latestStep: task.latestStep ?? null,
      summary: task.summary,
      waitReason: task.waitReason ?? null,
      pendingApprovals: task.pendingApprovals,
      pendingQuestions: task.pendingQuestions
    });
    const timeIso = task.updatedAt || task.lastActivityAt;
    const relTime = formatRelativeTime(timeIso);
    const exactTime = formatExactDateTime(timeIso);

    return (
      <button
        key={task.identityKey}
        type="button"
        className={`wb-task-row${selected ? ' is-selected' : ''}`}
        data-task-key={task.identityKey}
        data-task-agent={task.agent}
        data-task-state={task.state}
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelectTask(task)}
      >
        <div className="wb-task-row-top">
          <div className="wb-task-title-line">
            <span className="wb-project-tag" title={safeProject}>
              {safeProject}
            </span>
            <span className="wb-task-title" title={safeTitle}>
              {safeTitle}
            </span>
          </div>
          <StatusBadge state={task.state} stateLabel={task.stateLabel} compact />
        </div>

        <div className="wb-task-row-bottom">
          <div className="wb-task-meta-left">
            <span className={`wb-agent-tag wb-agent-${task.agent}`}>
              {AGENT_LABELS[task.agent] ?? task.agent}
            </span>
            {task.runtimeLabel && (
              <span className="wb-runtime-chip" title={task.scope || task.runtimeLabel}>
                {sanitizePlainText(task.runtimeLabel)}
              </span>
            )}
            {safePreview && (
              <span className="wb-task-snippet" title={safePreview}>
                {safePreview}
              </span>
            )}
          </div>
          <time className="wb-task-time wb-mono" dateTime={timeIso ?? undefined} title={exactTime}>
            {relTime}
          </time>
        </div>

        {waitLine && (
          <div className="wb-task-wait-line" title={waitLine}>
            {waitLine}
          </div>
        )}
      </button>
    );
  };

  const renderSection = (
    id: string,
    title: string,
    subtitle: string | null,
    items: WorkbenchTaskItem[],
    tone?: 'danger' | 'active' | 'neutral'
  ) => {
    if (items.length === 0) return null;
    return (
      <section className="wb-task-section" key={id} data-section={id} aria-label={title}>
        <div className="wb-section-head">
          <div className="wb-section-title-group">
            <h2 className={`wb-section-title${tone ? ` wb-st-${tone}` : ''}`}>{title}</h2>
            <span className="wb-section-count wb-mono">{items.length}</span>
            {subtitle && <span className="wb-section-sub">{subtitle}</span>}
          </div>
        </div>
        <div className="wb-task-rows">{items.map(renderTaskRow)}</div>
      </section>
    );
  };

  const sectionElements =
    nav === 'overview'
      ? [
          renderSection('needs_me', '需要我', null, sections.needsMe, 'danger'),
          renderSection('running', '运行中', null, sections.running, 'active'),
          renderSection('ended_errors', '失败与中断', '不计入已完成', sections.endedErrors, 'danger'),
          renderSection('completed', '最近完成', null, sections.completed, 'neutral'),
          renderSection('other', '其余会话', '空闲 / 未知 / 待核实，不计入已完成', sections.other, 'neutral')
        ]
      : nav === 'needs_me'
        ? [renderSection('needs_me', '需要我', null, sections.needsMe, 'danger')]
        : nav === 'running'
          ? [renderSection('running', '运行中', null, sections.running, 'active')]
          : [renderSection('completed', '最近完成', null, sections.completed, 'neutral')];

  return (
    <div className="wb-list-pane" aria-label="任务列表">
      <div className="wb-filter-bar">
        <div className="wb-search-wrap">
          <Search size={14} strokeWidth={2} className="wb-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="wb-search-input"
            value={query}
            onChange={e => onChangeQuery(e.target.value)}
            placeholder="搜索项目名、会话标题或最近一步…"
            aria-label="搜索任务"
            data-testid="task-search-input"
          />
          {query && (
            <button
              type="button"
              className="wb-search-clear"
              onClick={() => onChangeQuery('')}
              aria-label="清空搜索词"
              title="清空搜索词"
            >
              <X size={13} />
            </button>
          )}
        </div>

        <div className="wb-filter-pills" role="group" aria-label="按助手筛选">
          {AGENT_FILTER_OPTIONS.map(opt => {
            const active = agentFilter === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`wb-filter-pill${active ? ' is-active' : ''}`}
                aria-pressed={active}
                data-filter-agent={opt.id}
                onClick={() => onChangeAgentFilter(opt.id)}
              >
                {opt.label}
              </button>
            );
          })}
          {hasActiveFilters && (
            <button
              type="button"
              className="wb-btn-link wb-clear-filters"
              onClick={onClearFilters}
              data-testid="clear-filters-btn"
            >
              清除筛选
            </button>
          )}
        </div>
      </div>

      {partialAlert.hasIssues && (
        <div className="wb-partial-banner" role="status" aria-live="polite" data-testid="partial-warning-banner">
          <div className="wb-partial-banner-head">
            <AlertTriangle size={15} strokeWidth={2.2} aria-hidden="true" className="wb-partial-icon" />
            <strong>
              {partialAlert.gatewayOffline
                ? '网关离线 · 当前数据为离线或上次缓存状态'
                : '部分来源异常或待核实 · 其余正常助手仍可查看'}
            </strong>
          </div>
          <ul className="wb-partial-list">
            {partialAlert.messages.map((msg, idx) => (
              <li key={idx}>{msg}</li>
            ))}
          </ul>
          {partialAlert.gatewayOffline && (
            <div className="wb-partial-actions">
              <button type="button" className="wb-btn wb-btn-primary wb-btn-xs" onClick={onStartGateway}>
                <Play size={12} aria-hidden="true" />
                <span>启动网关</span>
              </button>
              <button type="button" className="wb-btn wb-btn-secondary wb-btn-xs" onClick={onGoToApps}>
                <FolderCog size={12} aria-hidden="true" />
                <span>前往应用与路径</span>
              </button>
            </div>
          )}
        </div>
      )}

      <div className="wb-list-scroll" ref={listScrollRef} data-testid="task-list-scroll">
        {initialLoading && tasks.length === 0 ? (
          <div className="wb-empty-state" data-testid="task-list-loading">
            <p className="wb-empty-title">正在同步本机助手状态…</p>
            <p className="wb-empty-desc">不会调用大模型，也不影响原软件与手机连接。</p>
          </div>
        ) : tasks.length === 0 ? (
          <div className="wb-empty-state" data-testid="task-empty-state">
            <Inbox size={26} strokeWidth={1.7} aria-hidden="true" className="wb-empty-icon" />
            {hasActiveFilters && totalUnfilteredCount > 0 ? (
              <>
                <p className="wb-empty-title">没有匹配当前筛选条件的任务</p>
                <p className="wb-empty-desc">
                  当前共载入 {totalUnfilteredCount} 条会话，可调整搜索词或助手筛选条件。
                </p>
                <button
                  type="button"
                  className="wb-btn wb-btn-secondary wb-btn-sm"
                  onClick={onClearFilters}
                >
                  清除筛选
                </button>
              </>
            ) : (
              <>
                <p className="wb-empty-title">
                  {partialAlert.hasIssues
                    ? '当前视图暂无可展示任务（部分来源存在异常）'
                    : nav === 'overview'
                      ? '当前没有活动或历史会话'
                      : '当前分组下暂无会话'}
                </p>
                <p className="wb-empty-desc">
                  在 Codex、Antigravity 或 Claude 中开始任务后，这里会自动同步真实进展；不会用假数据占位。
                </p>
              </>
            )}
          </div>
        ) : (
          sectionElements
        )}
      </div>
    </div>
  );
};
