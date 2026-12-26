import { useEffect, useRef, useState } from 'react';
import { currentClaudeQuota, type ClaudeQuota, type ClaudeUsage } from '../../../gateway/src/shared/claude';
import { ContextUsageDetails, UsageRings } from './ChatUsage';
import { ChoiceSheet } from './ChoiceSheet';
import { stamp } from './format';
import { QuotaWindowStrip } from './QuotaWindowStrip';
import type { ChatModel } from './types';

function useSampleTime(fixed?: number) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (fixed !== undefined) return;
    const timer = window.setInterval(() => tick(value => value + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [fixed]);
  return fixed ?? Date.now();
}

export function ClaudeQuotaRows({ quota, compact = false, readFailed, now }: {
  quota?: ClaudeQuota; compact?: boolean; readFailed?: boolean; now?: number;
}) {
  const at = useSampleTime(now);
  const windows = currentClaudeQuota(quota, at)?.windows;
  const observedAt = windows?.length ? Math.min(...windows.map(row => row.observedAt)) : undefined;
  const source = quota?.source === 'desktop' ? '桌面采样' : 'CLI 上报';
  const stale = observedAt && (readFailed || at - observedAt >= 30 * 60_000);
  const observation = observedAt && <small className="dd-claude-quota-time">
    {stale ? '缓存 · ' : ''}{source} · <time dateTime={new Date(observedAt).toISOString()}>
      {compact && new Date(observedAt).toDateString() === new Date(at).toDateString()
        ? stamp(observedAt).slice(-5) : stamp(observedAt)}
    </time>
  </small>;
  if (compact) return <div className="dd-quota" aria-label="Claude 订阅剩余额度">
    <QuotaWindowStrip windows={windows?.map(row => ({
      minutes: row.window === 'five_hour' ? 300 : 10080,
      usedPercent: row.usedPercent,
      resetsAt: row.resetsAt,
    }))} showMissing now={at} />
    {observation}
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
        {window?.resetsAt !== undefined && <small className="dd-claude-quota-time">
          重置 {stamp(window.resetsAt * 1000)}
        </small>}
      </div>;
    })}
    {observation ?? <small className="dd-claude-quota-time">暂无可用的订阅额度数据</small>}
  </div>;
}

export function useClaudeQuotaRing(quota?: ClaudeQuota) {
  const at = useSampleTime();
  const windows = currentClaudeQuota(quota, at)?.windows;
  const window = windows?.find(row => row.window === 'five_hour') ?? windows?.find(row => row.window === 'seven_day');
  return window && {
    usedPercent: window.usedPercent,
    period: window.window === 'five_hour' ? '5 小时' : '每周',
    label: window.window === 'five_hour' ? '额度' : '周额度',
  };
}

export function ClaudeUsageView({ usage, contextUsage, quota, readFailed, openSignal, renderTrigger = true }: {
  usage?: ClaudeUsage; contextUsage?: ChatModel['contextUsage']; quota?: ClaudeQuota; readFailed?: boolean; openSignal?: number; renderTrigger?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const lastSignal = useRef(openSignal ?? 0);
  useEffect(() => {
    if (openSignal && openSignal !== lastSignal.current) {
      lastSignal.current = openSignal;
      setOpen(true);
    }
  }, [openSignal]);
  const counters = [['输入', usage?.inputTokens], ['输出', usage?.outputTokens], ['缓存读取', usage?.cacheReadTokens], ['缓存写入', usage?.cacheCreationTokens]] as const;
  const at = useSampleTime();
  const windows = currentClaudeQuota(quota, at)?.windows;
  const window = windows?.find(row => row.window === 'five_hour') ?? windows?.find(row => row.window === 'seven_day');
  return <>
    {renderTrigger && <UsageRings usage={contextUsage} quota={window && { usedPercent: window.usedPercent,
      period: window.window === 'five_hour' ? '5 小时' : '每周',
      label: window.window === 'five_hour' ? '额度' : '周额度' }} openLabel="查看 Claude 额度和用量"
      onOpen={() => setOpen(true)} />}
    {open && <ChoiceSheet title="Claude 额度和用量" onClose={() => setOpen(false)}>
      <ContextUsageDetails usage={contextUsage} missing="上下文占用暂不可用" />
      <section className="dd-usage-section">
        <h3>订阅剩余额度</h3>
        <div className="dd-sheet-group dd-usage-block">
          <ClaudeQuotaRows quota={quota} readFailed={readFailed} now={at} />
          {windows && quota?.source === 'desktop' && <p className="dd-desktop-action dd-claude-quota-note">桌面定期更新，实际余额可能有变化。</p>}
        </div>
      </section>
      {usage && <section className="dd-usage-section">
        <h3>最近完成轮次的 Token 用量</h3>
        <dl className="dd-usage-metrics">{counters.map(([label, value]) => <div key={label}><dt>{label}</dt>
          <dd>{value === undefined ? '暂未上报' : `${value.toLocaleString('zh-CN')} tokens`}</dd></div>)}</dl>
      </section>}
    </ChoiceSheet>}
  </>;
}
