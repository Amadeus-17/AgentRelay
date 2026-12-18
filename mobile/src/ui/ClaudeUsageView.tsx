import { useState } from 'react';
import type { ClaudeQuota, ClaudeUsage } from '../../../gateway/src/shared/claude';
import { ContextUsageDetails, UsageRings } from './ChatUsage';
import { ChoiceSheet } from './ChoiceSheet';
import { stamp } from './format';
import { QuotaUpdatedAt } from './QuotaUpdatedAt';
import { QuotaWindowStrip } from './QuotaWindowStrip';
import type { ChatModel } from './types';

export function ClaudeQuotaRows({ quota, compact = false, readFailed, now }: {
  quota?: ClaudeQuota; compact?: boolean; readFailed?: boolean; now?: number;
}) {
  const windows = quota?.windows;
  const observedAt = windows?.length ? Math.max(...windows.map(row => row.observedAt)) : undefined;
  if (compact) return <div className="dd-quota" aria-label="Claude 订阅剩余额度">
    <QuotaWindowStrip windows={windows?.map(row => ({
      minutes: row.window === 'five_hour' ? 300 : 10080,
      usedPercent: row.usedPercent,
      resetsAt: row.resetsAt,
    }))} showMissing now={now} />
    <QuotaUpdatedAt observedAt={observedAt} readFailed={readFailed} />
  </div>;

  return <div className="dd-quota" aria-label="Claude 订阅剩余额度">
    {([['five_hour', '5 小时'], ['seven_day', '每周']] as const).map(([kind, label]) => {
      const window = windows?.find(row => row.window === kind);
      const remaining = window && Math.max(0, Math.round(100 - window.usedPercent));
      return <div key={kind}>
        <div className="dd-quota-row"><span>{label}</span>
          <span className="dd-bar">{remaining !== undefined && <i style={{ width: `${remaining}%` }} />}</span>
          <b>{remaining === undefined ? '—' : `${remaining}%`}</b>
        </div>
        {window && <small className="dd-claude-quota-time">
          {Date.now() >= window.resetsAt * 1000 ? '已过重置时间' : '重置 ' + stamp(window.resetsAt * 1000)}
        </small>}
      </div>;
    })}
    {observedAt !== undefined ? <QuotaUpdatedAt observedAt={observedAt} readFailed={readFailed} />
      : <small className="dd-claude-quota-time">等待 CLI 上报额度</small>}
  </div>;
}

export function ClaudeUsageView({ usage, contextUsage, quota, readFailed }: {
  usage?: ClaudeUsage; contextUsage?: ChatModel['contextUsage']; quota?: ClaudeQuota; readFailed?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const counters = [['输入', usage?.inputTokens], ['输出', usage?.outputTokens], ['缓存读取', usage?.cacheReadTokens], ['缓存写入', usage?.cacheCreationTokens]] as const;
  const window = quota?.windows.find(row => row.window === 'five_hour') ?? quota?.windows.find(row => row.window === 'seven_day');
  return <>
    <UsageRings usage={contextUsage} quota={window && { usedPercent: window.usedPercent,
      period: window.window === 'five_hour' ? '5 小时' : '每周' }} openLabel="查看 Claude CLI 额度和用量"
      onOpen={() => setOpen(true)} />
    {open && <ChoiceSheet title="Claude CLI 用量" onClose={() => setOpen(false)}>
      <ContextUsageDetails usage={contextUsage} missing="上下文占用暂不可用" />
      <ClaudeQuotaRows quota={quota} readFailed={readFailed} />
      <p className="dd-desktop-action">最近完成轮次由 CLI 上报的用量</p>
      <dl className="dd-usage-metrics">{counters.map(([label, value]) => <div key={label}><dt>{label}</dt>
        <dd>{value === undefined ? '暂未上报' : `${value.toLocaleString('zh-CN')} tokens`}</dd></div>)}</dl>
    </ChoiceSheet>}
  </>;
}
