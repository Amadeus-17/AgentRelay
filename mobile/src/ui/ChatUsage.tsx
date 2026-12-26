import { useEffect, useRef, type CSSProperties } from 'react';
import type { ContextWindowUsage } from '../../../gateway/src/shared/context-usage';
import { antigravityModelLabel } from '../antigravity-models';
import { stamp } from './format';
import type { AgentCardModel, AgentId, ChatModel } from './types';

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

export function ChatUsage({ usage, account, provider = 'codex', invocation, accountQuota }: {
  usage?: ContextWindowUsage;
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
  const quota = (antigravity ? accountQuota?.bars : account?.quota) ?? [];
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
    <button type="button" className="dd-usage-button" aria-label={label + '，' + openLabel}
      title={label} aria-haspopup="dialog" onClick={() => sheet.current?.showModal()}>
      <span className="dd-usage-ring" aria-hidden="true" style={{
        '--dd-usage-pct': (percent ?? 0) + '%',
        '--dd-usage-color': percent === undefined || percent < 70 ? '#8B80D6' : percent <= 90 ? '#FBBF24' : '#F87171',
      } as CSSProperties}><span>{percent === undefined ? '—' : Math.round(percent)}</span></span>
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
        : <p>{antigravity ? '上下文占用暂不可用' : '等待 Codex 上报此对话的用量'}</p>}
      <h3>{antigravity ? '本机 Antigravity 账号额度' : '账号额度'}</h3>
      {quota.length ? <div className="dd-quota">
        {antigravity && Number.isFinite(quotaObservedAt) &&
          <small>读取时间 <time dateTime={accountQuota?.observedAt}>{stamp(quotaObservedAt)}</time></small>}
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
    </dialog>
  </>;
}
