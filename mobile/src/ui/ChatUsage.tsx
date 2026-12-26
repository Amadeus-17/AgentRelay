import { useEffect, useRef, type CSSProperties } from 'react';
import { antigravityModelLabel } from '../antigravity-models';
import { stamp } from './format';
import { QuotaUpdatedAt } from './QuotaUpdatedAt';
import type { AgentCardModel, AgentId, ChatModel } from './types';

const tokens = new Intl.NumberFormat('zh-CN');

export function contextPercent(usage?: ChatModel['contextUsage']): number | undefined {
  return usage?.windowTokens ? Math.min(100, usage.usedTokens * 100 / usage.windowTokens) : undefined;
}

export function resolveChatQuotaWindow({ account, provider = 'codex', accountQuota, accountQuotaReadFailed }: {
  account?: AgentCardModel;
  provider?: AgentId;
  accountQuota?: ChatModel['accountQuota'];
  accountQuotaReadFailed?: boolean;
}) {
  const antigravity = provider === 'antigravity';
  const chatObservedAt = Date.parse(accountQuota?.observedAt ?? '');
  const useChatQuota = antigravity && accountQuota?.bars.length && Number.isFinite(chatObservedAt) &&
    (account?.quotaObservedAt === undefined || chatObservedAt >= account.quotaObservedAt);
  const quota = useChatQuota ? accountQuota.bars : account?.quota ?? [];
  const quotaObservedAt = useChatQuota ? chatObservedAt : account?.quotaObservedAt;
  const readFailed = useChatQuota ? accountQuotaReadFailed : account?.quotaReadFailed;
  const quotaWindow = quota.find(bar => bar.minutes === 300) ?? quota.find(bar => bar.minutes === 10080);
  const ringQuota: { usedPercent: number; period: string; label?: string } | undefined = quotaWindow && {
    usedPercent: quotaWindow.usedPercent,
    period: (antigravity ? 'Gemini ' : '') + (quotaWindow.minutes === 300 ? '5 小时' : '每周'),
  };
  return { quota, quotaObservedAt, readFailed, quotaWindow, ringQuota };
}

export function ContextUsageDetails({ usage, missing }: { usage?: ChatModel['contextUsage']; missing: string }) {
  const percent = contextPercent(usage);
  return <section className="dd-usage-section">
    <h3>本对话上下文{usage?.estimated ? '（估算）' : ''}</h3>
    <div className="dd-sheet-group dd-usage-block">
      {usage ? <>
        <p>已用 <b>{tokens.format(usage.usedTokens)}</b> / {usage.windowTokens ? tokens.format(usage.windowTokens) : '上限未知'} tokens
          {percent !== undefined && <span> · {Math.round(percent)}%</span>}</p>
        {percent !== undefined && <span className="dd-bar dd-usage-context-bar" aria-hidden="true">
          <i style={{ width: `${Math.round(percent)}%` }} />
        </span>}
      </> : <p>{missing}</p>}
    </div>
  </section>;
}

export function UsageRings({ usage, quota, openLabel, onOpen }: {
  usage?: ChatModel['contextUsage']; quota?: { usedPercent: number; period: string; label?: string }; openLabel: string; onOpen: () => void;
}) {
  const percent = contextPercent(usage);
  const label = percent === undefined ? '上下文占用未知'
    : '上下文' + (usage?.estimated ? '估算已用 ' : '已用 ') + Math.round(percent) + '%';
  const remaining = quota && 100 - quota.usedPercent;
  const ring = (kind: 'context' | 'quota', description: string, value: number | undefined, color: string) =>
    <button type="button" className="dd-usage-button" data-kind={kind} aria-label={description + '，' + openLabel}
      title={description} aria-haspopup="dialog" onClick={onOpen}>
      <span className="dd-usage-ring" aria-hidden="true" style={{
        '--dd-usage-pct': (value ?? 0) + '%', '--dd-usage-color': color,
      } as CSSProperties}><span>{value === undefined ? '—' : Math.round(value)}</span></span>
      <small aria-hidden="true">{kind === 'context' ? '上下文' : quota?.label ?? '额度'}</small>
    </button>;
  return <>
    {ring('context', label, percent, percent === undefined || percent < 70 ? '#8B80D6' : percent <= 90 ? '#FBBF24' : '#F87171')}
    {quota && remaining !== undefined && ring('quota', quota.period + '额度剩余 ' + Math.round(remaining) + '%',
      remaining, remaining < 20 ? '#F87171' : '#6CA8E8')}
  </>;
}

function AntigravityInvocation({ invocation }: { invocation?: ChatModel['lastInvocation'] }) {
  const observedAt = Date.parse(invocation?.observedAt ?? '');
  const observed = Number.isFinite(observedAt);
  const metrics = [
    { label: '输入', count: invocation?.inputTokens },
    { label: '输出', count: invocation?.outputTokens },
    { label: '缓存读取', count: invocation?.cacheReadTokens },
  ];
  return <section className="dd-usage-section">
    <h3>最近一次已完成的调用</h3>
    {invocation ? <div className="dd-sheet-group dd-usage-block">
      {(invocation.model || observed) && <p className="dd-usage-observed">
        {invocation.model && <span>{antigravityModelLabel(invocation.model)}</span>}
        {observed && <time dateTime={invocation.observedAt ?? undefined}>{stamp(observedAt)}</time>}
      </p>}
      <dl className="dd-usage-metrics">
        {metrics.map(({ label, count }) => <div key={label}>
          <dt>{label}</dt><dd>{count === null || count === undefined ? '暂未上报' : `${tokens.format(count)} tokens`}</dd>
        </div>)}
      </dl>
    </div> : <div className="dd-sheet-group dd-usage-block"><p>暂未取得调用记录</p></div>}
  </section>;
}

export function ChatUsage({ usage, account, provider = 'codex', invocation, accountQuota, accountQuotaReadFailed, openSignal, renderTrigger = true }: {
  usage?: ChatModel['contextUsage'];
  account?: AgentCardModel;
  provider?: AgentId;
  invocation?: ChatModel['lastInvocation'];
  accountQuota?: ChatModel['accountQuota'];
  accountQuotaReadFailed?: boolean;
  openSignal?: number;
  renderTrigger?: boolean;
}) {
  const sheet = useRef<HTMLDialogElement>(null);
  const lastSignal = useRef(openSignal ?? 0);
  const antigravity = provider === 'antigravity';
  const title = antigravity ? 'Antigravity 用量' : '上下文与额度';
  const openLabel = antigravity ? '查看 Antigravity 用量' : '查看上下文与额度';
  const { quota, quotaObservedAt, readFailed, ringQuota } = resolveChatQuotaWindow({
    account, provider, accountQuota, accountQuotaReadFailed,
  });
  useEffect(() => {
    if (openSignal && openSignal !== lastSignal.current) {
      lastSignal.current = openSignal;
      if (sheet.current && !sheet.current.open) sheet.current.showModal();
    }
  }, [openSignal]);
  useEffect(() => {
    const back = (event: Event) => {
      if (!sheet.current?.open) return;
      (event as CustomEvent<{ handled: boolean }>).detail.handled = true;
      event.stopImmediatePropagation();
      sheet.current.close();
    };
    window.addEventListener('dd-back', back, true);
    return () => window.removeEventListener('dd-back', back, true);
  }, []);
  return <>
    {renderTrigger && <UsageRings usage={usage} quota={ringQuota} openLabel={openLabel}
      onOpen={() => { if (sheet.current && !sheet.current.open) sheet.current.showModal(); }} />}
    <dialog ref={sheet} className="dd-card dd-usage-sheet" aria-label={title}
      onClick={event => {
        if (event.target !== sheet.current || !sheet.current) return;
        const box = sheet.current.getBoundingClientRect();
        if (event.clientY < box.top || event.clientX < box.left || event.clientX > box.right) sheet.current.close();
      }}>
      <div className="dd-sheet-handle" aria-hidden="true" />
      <header className="dd-usage-head"><h2>{title}</h2><button type="button" className="dd-mini" onClick={() => sheet.current?.close()}>关闭</button></header>
      {antigravity && <AntigravityInvocation invocation={invocation} />}
      <ContextUsageDetails usage={usage} missing={antigravity ? '上下文占用暂不可用' : '等待 Codex 上报此对话的用量'} />
      <section className="dd-usage-section">
        <h3>{antigravity ? '本机 Antigravity 账号额度' : '账号额度'}</h3>
        <div className="dd-sheet-group dd-usage-block">
          {quota.length ? <div className="dd-quota">
            <QuotaUpdatedAt observedAt={quotaObservedAt} readFailed={readFailed} />
            {quota.map(bar => {
              const remaining = Math.round(100 - bar.usedPercent);
              const period = bar.minutes === 300 ? '5 小时' : bar.minutes === 10080 ? '每周' : bar.label;
              return <div key={bar.label + '/' + (bar.minutes ?? '')}>
                <div className="dd-quota-row"><span>{antigravity ? bar.label + ' · ' + period : period}</span>
                  <span className="dd-bar"><i style={{ width: (100 - bar.usedPercent) + '%' }} /></span><b>剩余 {remaining}%</b></div>
                {bar.resetsAt && <small>重置时间 {new Date(bar.resetsAt * 1000).toLocaleString('zh-CN')}</small>}
              </div>;
            })}
            {(!quota.some(bar => bar.minutes === 300) || !quota.some(bar => bar.minutes === 10080)) &&
              <small>{[!quota.some(bar => bar.minutes === 300) && '5 小时', !quota.some(bar => bar.minutes === 10080) && '每周'].filter(Boolean).join('、')}额度暂未上报</small>}
          </div> : <p>{antigravity ? '5 小时和每周额度暂不可用' : account?.note || '额度暂不可用'}</p>}
        </div>
      </section>
    </dialog>
  </>;
}
