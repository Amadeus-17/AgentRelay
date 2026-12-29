import { useEffect, useRef } from 'react';
import type { ContextWindowUsage } from '../../../gateway/src/shared/context-usage';
import { antigravityModelLabel } from '../antigravity-models';
import { activeQuotaBars, detailWindowLabel, isQuotaBarExpired, remainingPercent } from '../quota-model';
import { stamp } from './format';
import type { AgentCardModel, AgentId, ChatModel, QuotaBar } from './types';

const tokens = new Intl.NumberFormat('zh-CN');

function AntigravityInvocation({ invocation }: { invocation?: ChatModel['lastInvocation'] }) {
  const observedAt = Date.parse(invocation?.observedAt ?? '');
  const observed = Number.isFinite(observedAt);
  const metrics = [
    { label: '输入', count: invocation?.inputTokens },
    { label: '输出', count: invocation?.outputTokens },
    { label: '缓存读取', count: invocation?.cacheReadTokens },
  ];
  return <>
    <h3>最近一次已完成的调用</h3>
    {invocation ? <>
      {(invocation.model || observed) && <p className="dd-usage-observed">
        {invocation.model && <span>{antigravityModelLabel(invocation.model)}</span>}
        {observed && <time dateTime={invocation.observedAt ?? undefined}>{stamp(observedAt)}</time>}
      </p>}
      <dl className="dd-usage-metrics">
        {metrics.map(({ label, count }) => <div key={label}>
          <dt>{label}</dt><dd>{count === null || count === undefined ? '暂未上报' : `${tokens.format(count)} tokens`}</dd>
        </div>)}
      </dl>
    </> : <p>暂未取得调用记录</p>}
  </>;
}

export function ChatUsage({ usage, account, provider = 'codex', invocation, accountQuota, model, tokensPerSecond }: {
  usage?: ContextWindowUsage;
  model?: string;
  tokensPerSecond?: number;
  account?: AgentCardModel;
  provider?: AgentId;
  invocation?: ChatModel['lastInvocation'];
  accountQuota?: ChatModel['accountQuota'];
}) {
  const sheet = useRef<HTMLDialogElement>(null);
  const antigravity = provider === 'antigravity';
  const title = antigravity ? 'Antigravity 用量' : '上下文与额度';
  const openLabel = antigravity ? '查看 Antigravity 用量' : '查看上下文与额度';
  const percent = usage?.windowTokens ? Math.min(100, usage.usedTokens * 100 / usage.windowTokens) : undefined;
  const label = percent === undefined ? '上下文占用未知' : '上下文已用 ' + Math.round(percent) + '%';
  const quota: readonly QuotaBar[] = accountQuota?.bars ?? account?.quota ?? [];
  const nowSec = Math.floor(Date.now() / 1000);
  const activeQuota = activeQuotaBars(quota, nowSec);
  const pool = /gemini/i.test(model ?? invocation?.model ?? '') ? 'gemini'
    : /claude|gpt/i.test(model ?? invocation?.model ?? '') ? 'claude' : undefined;
  const windows = [300, 10080].flatMap(minutes => {
    const bar = activeQuota.find(b => b.minutes === minutes && Number.isFinite(b.usedPercent) &&
      (!antigravity || pool && b.label.toLowerCase().includes(pool)));
    return bar ? [Math.round(remainingPercent(bar.usedPercent)) + '%'] : [];
  });
  const speed = typeof tokensPerSecond === 'number' && Number.isFinite(tokensPerSecond) && tokensPerSecond > 0
    ? tokensPerSecond.toFixed(1) + ' tok/s' : '';
  const quotaObservedAt = Date.parse(accountQuota?.observedAt ?? '');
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
    <button type="button" className="dd-telemetry-bar"
      aria-label={[label, speed, windows.length && '剩余额度 ' + windows.join(' / '), openLabel].filter(Boolean).join('，')}
      aria-haspopup="dialog" onClick={() => sheet.current?.showModal()}>
      <span data-level={percent != null && percent > 90 ? 'critical' : percent != null && percent > 75 ? 'warning' : undefined}>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6" opacity=".32" />
          <circle cx="8" cy="8" r="6" pathLength="100" strokeDasharray={String(percent ?? 0) + ' 100'} transform="rotate(-90 8 8)" />
        </svg>{percent === undefined ? '—' : percent.toFixed(1) + '%'}
      </span>
      {speed && <span><svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2 12a6.5 6.5 0 1 1 12 0M8 10l3-4M4 9h1M8 4v1M11 9h1" />
      </svg>{speed}</span>}
      {windows.length > 0 && <span><svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" /><path d="M8 4.5A3.5 3.5 0 1 0 11.5 8" />
      </svg>{windows.join(' / ')}</span>}
    </button>
    <dialog ref={sheet} className="dd-card dd-usage-sheet" aria-label={title}
      onClick={event => {
        if (event.target !== sheet.current || !sheet.current) return;
        const box = sheet.current.getBoundingClientRect();
        if (event.clientY < box.top || event.clientX < box.left || event.clientX > box.right) sheet.current.close();
      }}>
      <header><h2>{title}</h2><button type="button" className="dd-mini" onClick={() => sheet.current?.close()}>关闭</button></header>
      {antigravity && <AntigravityInvocation invocation={invocation} />}
      <h3>本对话上下文</h3>
      {usage ? <p>已用 <b>{tokens.format(usage.usedTokens)}</b> / {usage.windowTokens ? tokens.format(usage.windowTokens) : '上限未知'} tokens
        {percent !== undefined && <span> · {Math.round(percent)}%</span>}</p>
        : <p>{antigravity ? '上下文占用暂不可用' : '等待上报此对话的用量'}</p>}
      <h3>{antigravity ? '本机 Antigravity 账号额度' : '账号额度'}</h3>
      {quota.length ? <div className="dd-quota">
        {Number.isFinite(quotaObservedAt) &&
          <small>读取时间 <time dateTime={accountQuota?.observedAt}>{stamp(quotaObservedAt)}</time></small>}
        {quota.map(bar => {
          const expired = isQuotaBarExpired(bar, nowSec);
          const remaining = remainingPercent(bar.usedPercent);
          const period = detailWindowLabel(bar.minutes, bar.label);
          return <div key={bar.label + '/' + (bar.minutes ?? '')}>
            <div className="dd-quota-row"><span>{antigravity ? bar.label + ' · ' + period : period}</span>
              <span className="dd-bar"><i style={{ width: (expired ? 0 : remaining) + '%' }} /></span>
              <b>{expired ? '已到重置时间，等待同步' : `剩余 ${Math.round(remaining)}%`}</b></div>
            {bar.resetsAt && <small>重置时间 {new Date(bar.resetsAt * 1000).toLocaleString('zh-CN')}</small>}
          </div>;
        })}
        {(!activeQuota.some(bar => bar.minutes === 300) || !activeQuota.some(bar => bar.minutes === 10080)) &&
          <small>{[!activeQuota.some(bar => bar.minutes === 300) && '5 小时', !activeQuota.some(bar => bar.minutes === 10080) && '每周'].filter(Boolean).join('、')}额度暂未上报</small>}
      </div> : <p>{antigravity ? '5 小时和每周额度暂不可用' : account?.note || '额度暂不可用'}</p>}
    </dialog>
  </>;
}
