import React from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Info,
  MessageSquareText,
  RefreshCw,
  X
} from 'lucide-react';
import { AGENT_LABELS, formatExactDateTime, sanitizePlainText } from '../state';
import type { WorkbenchTaskDetailResponse, WorkbenchTaskItem } from '../types';
import { StatusBadge } from './StatusBadge';

export interface DetailPaneState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  identityKey: string | null;
  data: WorkbenchTaskDetailResponse | null;
  error: string | null;
}

interface TaskDetailPaneProps {
  selectedTask: WorkbenchTaskItem | null;
  detail: DetailPaneState;
  launchNotice: string | null;
  launching: boolean;
  onRefreshDetail: () => void;
  onLaunchApp: (task: WorkbenchTaskItem) => void;
  onCloseDrawer: () => void;
}

function roleLabel(role: string): string {
  if (role === 'user') return '用户';
  if (role === 'assistant') return '助手';
  if (role === 'system') return '系统';
  return role;
}

export const TaskDetailPane: React.FC<TaskDetailPaneProps> = ({
  selectedTask,
  detail,
  launchNotice,
  launching,
  onRefreshDetail,
  onLaunchApp,
  onCloseDrawer
}) => {
  if (!selectedTask) {
    return (
      <section className="wb-detail-pane wb-detail-empty" aria-label="任务详情">
        <MessageSquareText size={28} strokeWidth={1.6} aria-hidden="true" className="wb-empty-icon" />
        <p className="wb-empty-title">选择左侧任务查看详情</p>
        <p className="wb-empty-desc">
          查看完整标题、等待原因与最新可见回复。
        </p>
      </section>
    );
  }

  // Strict race guard in UI rendering as well: NEVER show detail data belonging to another identityKey!
  const matchedDetail =
    detail.data && detail.data.identityKey === selectedTask.identityKey ? detail.data : null;

  const fullTitle = sanitizePlainText(matchedDetail?.title ?? selectedTask.title, '(无标题会话)');
  const project = sanitizePlainText(matchedDetail?.project ?? selectedTask.project, '未归类项目');
  const workspace = sanitizePlainText(matchedDetail?.workspace ?? selectedTask.workspace, '');
  const runtimeLabel = sanitizePlainText(matchedDetail?.runtimeLabel ?? selectedTask.runtimeLabel, '');
  const scope = sanitizePlainText(matchedDetail?.scope ?? selectedTask.scope, '');
  const runId = sanitizePlainText(matchedDetail?.runId ?? selectedTask.runId, '');
  const state = matchedDetail?.state ?? selectedTask.state;
  const stateLabel = matchedDetail?.stateLabel ?? selectedTask.stateLabel;
  const waitReason = sanitizePlainText(matchedDetail?.waitReason ?? selectedTask.waitReason, '');
  const pendingApprovals = matchedDetail?.pendingApprovals ?? selectedTask.pendingApprovals ?? 0;
  const pendingQuestions = matchedDetail?.pendingQuestions ?? selectedTask.pendingQuestions ?? 0;
  const updatedAt = matchedDetail?.updatedAt ?? selectedTask.updatedAt;
  const fetchedAt = matchedDetail?.fetchedAt ?? null;
  const openHint = matchedDetail?.openHint ?? selectedTask.openHint;
  const isStale = state === 'stale_unverified' || selectedTask.backgroundState === 'stale';

  const partialReasonText = sanitizePlainText(matchedDetail?.partialReason, '').trim();
  const distinctPartialReason =
    partialReasonText && partialReasonText.toLowerCase() !== waitReason.trim().toLowerCase()
      ? partialReasonText
      : '';

  const calloutHeaderParts: string[] = [];
  if (pendingApprovals > 0) calloutHeaderParts.push(`待审批 ${pendingApprovals} 项`);
  if (pendingQuestions > 0) calloutHeaderParts.push(`待回答 ${pendingQuestions} 项`);
  if (isStale) calloutHeaderParts.push('状态待核实');
  const calloutTitle = calloutHeaderParts.length > 0 ? calloutHeaderParts.join(' · ') : '当前状态说明';
  const distinctWaitReason =
    waitReason.trim() && waitReason.trim().toLowerCase() !== calloutTitle.toLowerCase()
      ? waitReason.trim()
      : '';

  return (
    <section
      className="wb-detail-pane is-open"
      aria-label="任务详情"
      data-testid="task-detail-pane"
      data-detail-key={selectedTask.identityKey}
    >
      <div className="wb-detail-header">
        <div className="wb-detail-header-top">
          <div className="wb-detail-badges">
            <StatusBadge state={state} stateLabel={stateLabel} />
            <span className={`wb-agent-tag wb-agent-${selectedTask.agent}`}>
              {AGENT_LABELS[selectedTask.agent] ?? selectedTask.agent}
            </span>
            {runtimeLabel && <span className="wb-runtime-chip">{runtimeLabel}</span>}
            {runId && (
              <span className="wb-runid-chip wb-mono" title={`轮次 ID: ${runId}`}>
                run: {runId}
              </span>
            )}
          </div>
          <div className="wb-detail-header-actions">
            <button
              type="button"
              className="wb-btn wb-btn-ghost wb-btn-xs"
              onClick={onRefreshDetail}
              disabled={detail.status === 'loading'}
              title="刷新此任务详情"
              data-testid="detail-refresh-btn"
            >
              <RefreshCw
                size={13}
                strokeWidth={2}
                aria-hidden="true"
                className={detail.status === 'loading' ? 'wb-spin' : undefined}
              />
              <span>刷新详情</span>
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-ghost wb-btn-xs wb-detail-close-btn"
              onClick={onCloseDrawer}
              aria-label="关闭详情抽屉"
              title="关闭详情 (Esc)"
              data-testid="detail-close-btn"
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        <h2 className="wb-detail-title" data-testid="detail-title">
          {fullTitle}
        </h2>

        <div className="wb-detail-meta-grid">
          <div className="wb-meta-item">
            <span className="wb-meta-label">项目</span>
            <span className="wb-meta-val" title={workspace || project}>
              {project}
            </span>
          </div>
          {workspace && (
            <div className="wb-meta-item">
              <span className="wb-meta-label">路径</span>
              <span className="wb-meta-val wb-mono" title={workspace}>
                {workspace}
              </span>
            </div>
          )}
          {scope && (
            <div className="wb-meta-item">
              <span className="wb-meta-label">环境</span>
              <span className="wb-meta-val wb-mono">{scope}</span>
            </div>
          )}
          <div className="wb-meta-item">
            <span className="wb-meta-label">更新</span>
            <span className="wb-meta-val wb-mono">{formatExactDateTime(updatedAt)}</span>
          </div>
          {fetchedAt && (
            <div className="wb-meta-item">
              <span className="wb-meta-label">拉取</span>
              <span className="wb-meta-val wb-mono">{formatExactDateTime(fetchedAt)}</span>
            </div>
          )}
        </div>
      </div>

      {(distinctWaitReason || pendingApprovals > 0 || pendingQuestions > 0 || isStale || distinctPartialReason) && (
        <div className={`wb-detail-callout${isStale ? ' is-warn' : ' is-alert'}`} role="status">
          <AlertTriangle size={15} strokeWidth={2.2} aria-hidden="true" />
          <div className="wb-callout-body">
            <div className="wb-callout-title">{calloutTitle}</div>
            {distinctWaitReason && <p className="wb-callout-text">{distinctWaitReason}</p>}
            {distinctPartialReason && <p className="wb-callout-text">{distinctPartialReason}</p>}
          </div>
        </div>
      )}

      <div className="wb-honest-action-bar">
        <div className="wb-honest-guidance">
          <Info size={14} strokeWidth={2} aria-hidden="true" className="wb-honest-icon" />
          <span>
            审批、回答与继续对话请切回对应原软件处理。
            {openHint?.actionNote ? ` ${sanitizePlainText(openHint.actionNote)}` : ''}
          </span>
        </div>
        <button
          type="button"
          className="wb-btn wb-btn-primary wb-btn-sm"
          onClick={() => onLaunchApp(selectedTask)}
          disabled={launching}
          data-testid="detail-open-app-btn"
        >
          <ExternalLink size={13} strokeWidth={2.2} aria-hidden="true" />
          <span>{launching ? '正在打开…' : sanitizePlainText(openHint?.label, '打开/定位原软件')}</span>
        </button>
      </div>

      {launchNotice && (
        <div className="wb-inline-notice" role="status" aria-live="polite">
          {launchNotice}
        </div>
      )}

      <div className="wb-detail-messages" data-testid="detail-messages">
        <div className="wb-detail-messages-head">
          <span>最新可见回复</span>
          <span className="wb-mono wb-detail-identity" title={selectedTask.identityKey}>
            {selectedTask.identityKey}
          </span>
        </div>

        {detail.status === 'loading' && !matchedDetail ? (
          <div className="wb-detail-loading" data-testid="detail-loading">
            正在按需加载该会话正文…
          </div>
        ) : detail.status === 'error' && !matchedDetail ? (
          <div className="wb-detail-error" role="alert">
            <p>加载详情失败：{detail.error || '请稍后重试'}</p>
            <button type="button" className="wb-btn wb-btn-secondary wb-btn-xs" onClick={onRefreshDetail}>
              重试加载
            </button>
          </div>
        ) : matchedDetail && matchedDetail.messages.length > 0 ? (
          <div className="wb-message-list">
            {matchedDetail.messages.map((msg, idx) => (
              <article
                key={msg.id || `${selectedTask.identityKey}_m_${idx}`}
                className={`wb-message-item wb-role-${msg.role}`}
                data-testid="detail-message-item"
              >
                <div className="wb-message-head">
                  <span className="wb-message-role">{roleLabel(msg.role)}</span>
                  {msg.stepLabel && (
                    <span className="wb-message-step">{sanitizePlainText(msg.stepLabel)}</span>
                  )}
                  {msg.timestamp && (
                    <time className="wb-message-time wb-mono">{formatExactDateTime(msg.timestamp)}</time>
                  )}
                </div>
                <div className="wb-message-body">{sanitizePlainText(msg.text)}</div>
              </article>
            ))}
          </div>
        ) : (
          <div className="wb-detail-placeholder">
            暂无可展示的可见回复（已过滤私有思考与原始工具输出）。
          </div>
        )}
      </div>
    </section>
  );
};
