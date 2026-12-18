import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, DuoMark, ScanIcon } from './icons';
import { PageBar } from './PageBar';
import type { LinkDisplay, LinkInfo, PairingActions, SettingsActions } from './types';
import { gateway, type GatewayConnectionEvent, type GatewayReadFailure, type GatewayHistoryTiming } from '../gateway';

export function lanMismatchNoticeText(phoneIp?: string): string {
  return `当前 Wi-Fi（${phoneIp || '新网段'}）与上次保存的电脑局域网地址不一致。打开 Tailscale 或前往设置输入电脑局域网 IP 即可直连。`;
}

export function lanMismatchDetailText(phoneIp?: string, savedLanHosts?: readonly string[]): string {
  const phone = phoneIp?.trim() || '新网段';
  const saved = savedLanHosts?.map(host => host.trim()).filter(Boolean).join('、');
  return saved
    ? `当前手机 IP（${phone}）与已保存的电脑局域网地址（${saved}）不在同一网段，请输入电脑当前局域网 IP。`
    : `当前手机 IP（${phone}）与已保存的电脑局域网地址不在同一网段，请输入电脑当前局域网 IP。`;
}

const cellularNotice = {
  'no-vpn': '正在使用移动数据。请在手机上连接 Tailscale，再返回 AgentRelay。',
  'vpn': '正在使用移动数据。其他 VPN 可能会断开 Tailscale，请确认 Tailscale 已连接，并检查电脑是否在线。',
  'no-route': '已保存的配对只有局域网地址。请在电脑开启 Tailscale 后重新扫码配对。',
};

export function LanMismatchNotice({ shown, link, onOpenSettings }: {
  shown: LinkDisplay;
  link: Pick<LinkInfo, 'lanMismatch' | 'phoneIp' | 'cellularStatus'>;
  onOpenSettings: () => void;
}) {
  if (shown !== 'offline' || (!link.cellularStatus && !link.lanMismatch)) return null;
  return <div className="dd-notice dd-lan-mismatch-notice" role="status">
    <span>{link.cellularStatus ? cellularNotice[link.cellularStatus] : lanMismatchNoticeText(link.phoneIp)}</span>
    <button type="button" className="dd-link-btn dd-lan-mismatch-action" onClick={onOpenSettings}>
      去设置连接<ChevronRight size={15} />
    </button>
  </div>;
}

export function RestoringPairing({ message, onRetry, onForget }: { message?: string; onRetry: () => void; onForget: () => void }) {
  return <main className="dd-restore" role="status" aria-label="正在恢复配对">
    <div className="dd-pair-logo"><DuoMark size={54} /></div>
    {message && <div className="dd-restore-error"><p>{message}</p><button type="button" className="dd-secondary" onClick={onRetry}>重试</button><button type="button" className="dd-secondary" onClick={onForget}>清除失效配对</button></div>}
  </main>;
}

export function Pairing({ actions }: { actions: PairingActions }) {
  const [paste, setPaste] = useState(false);
  const [text, setText] = useState('');
  return <div className="dd-pair">
    <div className="dd-pair-logo"><DuoMark size={54} /></div>
    <h1>AgentRelay</h1>
    <span className="dd-pair-subtitle">接力</span>
    <p>在手机上接续电脑里的 Codex 和 Antigravity。查看对话、发消息，也能在任务运行中补充指令。</p>
    <div className="dd-steps-hint">
      <div><b>1</b><span>让电脑和手机连上同一局域网，或加入同一个 Tailscale 网络。</span></div>
      <div><b>2</b><span>在电脑上运行 AgentRelay，打开管理页显示配对二维码。</span></div>
      <div><b>3</b><span>点下面的按钮扫码，二维码 10 分钟内有效。</span></div>
    </div>
    <button type="button" className="dd-primary" disabled={actions.busy} onClick={actions.scan}>
      <ScanIcon />{actions.busy ? '正在配对…' : '扫码配对'}
    </button>
    {!paste ? <button type="button" className="dd-link-btn" style={{ margin: '14px auto 0' }} onClick={() => setPaste(true)}>改为粘贴配对信息</button>
      : <div className="dd-paste">
        <textarea value={text} spellCheck={false} autoComplete="off" maxLength={2048}
          placeholder="粘贴电脑管理页复制的配对信息" onChange={event => setText(event.currentTarget.value)} />
        <button type="button" className="dd-secondary" disabled={actions.busy || !text.trim()}
          onClick={() => { const value = text; setText(''); actions.paste(value); }}>配对</button>
      </div>}
    {actions.message && <p className="dd-notice" data-tone="error">{actions.message}</p>}
  </div>;
}

const phaseText: Record<LinkDisplay, string> = {
  restoring: '正在恢复连接', unpaired: '未配对', connecting: '正在连接', connected: '已连接', offline: '连接中断',
  reconnecting: '重新连接中',
};

export function Settings({ link, actions, onBack }: { link: LinkInfo; actions: SettingsActions; onBack: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [lanOpen, setLanOpen] = useState(Boolean(link.lanMismatch));
  const [lanIp, setLanIp] = useState('');
  const [networkCounts, setNetworkCounts] = useState<Record<string, number>>();
  const [networkEvents, setNetworkEvents] = useState<GatewayConnectionEvent[]>();
  const [readFailures, setReadFailures] = useState<GatewayReadFailure[]>();
  const [historyTimings, setHistoryTimings] = useState<GatewayHistoryTiming[]>([]);
  useEffect(() => {
    if (link.lanMismatch) setLanOpen(true);
  }, [link.lanMismatch]);
  const submitLanProbe = () => {
    if (actions.busy || !lanIp.trim()) return;
    void actions.probeLanAddress?.(lanIp);
  };
  const linkReasons: Record<string, string> = { started: '首次连接', recovered: '连接恢复', timeout: '等待超时',
    dns: '域名解析失败', unreachable: '地址不可达', pin: '证书指纹不符', io: '网络错误',
    closed: '网关关闭连接', auth: '登录状态失效', route_switch: '切换线路', background: 'App 进入后台', manual_reconnect: '手动重新连接',
    network_changed: '默认网络变化', transport_lost: '当前网络断开',
    heartbeat: '连续两次心跳未回复', lan_stable: '局域网连续三次探测成功' };
  const background = actions.background;
  return <div className="dd-page dd-settings">
    <PageBar title="设置" onBack={onBack} />
    <section className="dd-card dd-set-card">
      <div className="dd-set-row">
        <div><div style={{ fontWeight: 700 }}>{link.computer ?? '电脑'}</div><small>已配对的电脑</small></div>
        <span className="dd-pill"><span className="dd-dot" data-state={link.display ?? link.phase} />{link.syncing ? '已连接，正在同步' : phaseText[link.display ?? link.phase]}</span>
      </div>
      {link.via && link.phase === 'connected' && <div className="dd-set-row"><small>连接方式</small><span>{link.via}</span></div>}
      {link.cellularStatus && link.phase === 'offline' && <p className="dd-notice">{cellularNotice[link.cellularStatus]}</p>}
      {link.needsLanPairing && <p className="dd-notice">重新配对以启用局域网直连。</p>}
      {actions.connectionMessage && <p role="status" className="dd-notice">{actions.connectionMessage}</p>}
      <div className="dd-set-actions">
        <button type="button" className="dd-secondary" disabled={actions.busy} onClick={actions.reconnect}>重新连接</button>
        {actions.rePair && <button type="button" className="dd-secondary" disabled={actions.busy} onClick={actions.rePair}>重新扫码配对</button>}
        {!confirm ? <button type="button" className="dd-secondary" disabled={actions.busy} onClick={() => setConfirm(true)}>解除配对</button>
          : <>
            <p className="dd-notice">解除后会清除本机草稿{actions.pendingCount ? `和 ${actions.pendingCount} 条待发记录` : '和待发记录'}，再次连接需要重新扫码。</p>
            <button type="button" className="dd-secondary dd-danger" disabled={actions.busy}
              onClick={() => { setConfirm(false); actions.forget(); }}>确认解除配对</button>
            <button type="button" className="dd-secondary" onClick={() => setConfirm(false)}>取消</button>
          </>}
      </div>
      <details className="dd-lan-probe" open={lanOpen} onToggle={event => setLanOpen(event.currentTarget.open)}>
        <summary>
          <span>局域网直连（同 Wi-Fi）</span>
          <ChevronDown size={16} />
        </summary>
        <div className="dd-lan-probe-body">
          {link.lanMismatch && <p className="dd-notice dd-lan-probe-mismatch" role="status">
            {lanMismatchDetailText(link.phoneIp, link.savedLanHosts)}
          </p>}
          <div className="dd-lan-probe-form">
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={64}
              value={lanIp}
              aria-label="电脑局域网 IP"
              placeholder="电脑局域网 IP，如 10.181.65.171"
              onChange={event => setLanIp(event.currentTarget.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  submitLanProbe();
                }
              }}
            />
            <button
              type="button"
              className="dd-secondary dd-lan-probe-btn"
              disabled={actions.busy || !lanIp.trim()}
              onClick={submitLanProbe}
            >
              验证并连接
            </button>
          </div>
          <small className="dd-lan-probe-hint">仅校验已配对电脑的证书指纹，无需重新扫码。</small>
        </div>
      </details>
    </section>
    <details className="dd-card dd-set-card" onToggle={event => {
      if (event.currentTarget.open) void gateway.networkDiagnostics().then(result => setNetworkEvents(result.events ?? [])).catch(() => {});
    }}>
      <summary>连接记录</summary>
      {networkEvents?.length ? <ol className="dd-link-history">
        {[...networkEvents].reverse().map((entry, index) => <li key={entry.at + ':' + index}>
          <div><b>{entry.kind === 'up' ? '已连接' : '断开'}</b>
            <span>{entry.route === 'lan' ? '局域网' : entry.route === 'tailscale' ? 'Tailscale' : ''}</span></div>
          <small><time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleString('zh-CN', { hour12: false })}</time>
            {' · '}{linkReasons[entry.reason] ?? '状态变化'}{entry.durationMs !== undefined &&
              ` · ${entry.kind === 'up' ? '中断' : '已连接'} ${(entry.durationMs / 1000).toFixed(1)} 秒`}</small>
        </li>)}
      </ol> : networkEvents && <p className="dd-desktop-action">暂无连接记录。</p>}
    </details>
    <details className="dd-card dd-set-card" onToggle={event => {
      if (event.currentTarget.open) void gateway.networkDiagnostics().then(result => setReadFailures(result.readFailures ?? [])).catch(() => {});
    }}>
      <summary>读取失败详情</summary>
      {readFailures?.length ? <ol className="dd-link-history">
        {[...readFailures].reverse().map((entry, index) => <li key={entry.at + ':' + index}>
          <div><b>{entry.route === 'lan' ? '局域网' : 'Tailscale'}</b>
            <span>{entry.type} · {(entry.durationMs / 1000).toFixed(1)} 秒</span></div>
          <small>{new Date(entry.at).toLocaleString('zh-CN', { hour12: false })} · {entry.message || linkReasons[entry.reason]}</small>
          <p className="dd-desktop-action">手机 {entry.phone || '未知'} · 电脑 {entry.computer}</p>
        </li>)}
      </ol> : readFailures && <p className="dd-desktop-action">暂无读取失败记录。</p>}
    </details>
    <details className="dd-card dd-set-card" onToggle={event => {
      if (event.currentTarget.open) void gateway.networkDiagnostics().then(result => {
        setNetworkCounts(result.counts); setHistoryTimings(result.historyTimings ?? []);
      }).catch(() => {});
    }}>
      <summary>连接诊断</summary>
      {historyTimings.length > 0 && <><h3>最近读取聊天</h3><ol className="dd-link-history">
        {historyTimings.map(sample => <li key={sample.provider}>
          <div><b>{{codex:'Codex',antigravity:'Antigravity',claude:'Claude'}[sample.provider]}</b>
            <time dateTime={new Date(sample.at).toISOString()}>{new Date(sample.at).toLocaleTimeString('zh-CN', {hour12:false})}</time></div>
          <small>手机排队 {sample.queueMs} ms · 读取和解析 {sample.readMs} ms</small>
        </li>)}
      </ol></>}
      {networkCounts && Object.entries(networkCounts).sort(([left, a], [right, b]) => b - a || left.localeCompare(right)).map(([key, count]) => {
        const [event, route, reason] = key.split(' ');
        const eventLabel: Record<string, string> = { probe_ok: '探测成功', probe_fail: '探测失败', socket_ok: '已建立连接',
          socket_fail: '连接中断', socket_stop: '主动断开', read_fail: '读取中断', write_fail: '写入中断', retry_ok: '重试成功',
          foreground_return: '回到前台', foreground_departure: '切到后台', background_expired: '后台保留到期',
          route_select: '开始选路', resume_reuse: '复用已有连接', resume_reselect: '恢复时重新选路',
          network_changed: '默认网络变化', transport_available: '网络可用', transport_lost: '网络断开',
          route_switch: '切换线路', lan_return_ok: '回切探测成功', lan_return_fail: '回切探测失败',
          heartbeat_ok: '心跳成功' };
        const reasonLabel: Record<string, string> = { timeout: '超时', dns: '地址解析失败',
          unreachable: '不可达', pin: '证书指纹不符', io: '网络错误', network_change: '切网取消', manual_reconnect: '手动重新连接' };
        return <div className="dd-set-row" key={key} aria-label={key + ' = ' + count}>
          <small>{[route === 'lan' ? '局域网' : route === 'tailscale' ? 'Tailscale' : '', eventLabel[event],
            event === 'route_switch' ? (reason === 'lan' ? '转到局域网' : '转到 Tailscale') : reasonLabel[reason]]
            .filter(Boolean).join(' · ')}</small><span>{count}</span>
        </div>;
      })}
    </details>
    {background?.supported && <section className="dd-card dd-set-card">
      <div className="dd-set-row">
        <div><b>后台保持连接</b><br /><small>切换应用后保持消息连接，掉线时自动重连。可能增加耗电，允许通知时会显示常驻提示。</small></div>
        <button type="button" role="switch" aria-label="后台保持连接" aria-checked={Boolean(background.state.persistentConnection)}
          className="dd-secondary" disabled={background.busy}
          onClick={() => void background.setPersistentConnection(!background.state.persistentConnection)}>{background.state.persistentConnection ? '已开启' : '已关闭'}</button>
      </div>
      <div className="dd-set-row">
        <div><b>后台任务通知</b><br /><small>Codex / Claude 任务完成或需要审批时提醒我</small></div>
        <button type="button" role="switch" aria-label="后台任务通知" aria-checked={background.state.enabled}
          className="dd-secondary" disabled={background.busy}
          onClick={() => void background.setEnabled(!background.state.enabled)}>{background.state.enabled ? '已开启' : '已关闭'}</button>
      </div>
      {(background.state.enabled || background.state.persistentConnection) && <>
        <div className="dd-set-row"><small>后台连接</small><span>{background.state.running
          ? background.state.connected ? '已连接' : '正在连接'
          : !background.state.persistentConnection && background.state.permission !== 'granted' ? '需要通知权限'
          : background.state.pausedReason ? '已暂停' : background.state.persistentConnection ? '等待后台服务' : '等待任务'}</span></div>
        {background.state.enabled && background.state.permission !== 'granted' && <div className="dd-set-actions">
          <button type="button" className="dd-secondary" disabled={background.busy}
            onClick={() => void background.requestPermission()}>允许系统通知</button>
          {background.state.permission === 'denied' && <small>可在系统的 AgentRelay 应用设置中开启通知。</small>}
        </div>}
      </>}
      {background.error && <p role="status" className="dd-notice">{background.error}</p>}
    </section>}
    <section className="dd-card dd-set-card">
      <div className="dd-set-row"><strong>AgentRelay · 接力</strong></div>
      <div className="dd-set-row"><small>Antigravity</small><span style={{ color: 'var(--dim)' }}>{actions.antigravityStatus ?? '暂未接入'}</span></div>
      <div className="dd-set-row"><small>Claude Code CLI</small><span style={{ color: 'var(--dim)' }}>{actions.claudeStatus ?? '暂未接入'}</span></div>
      {actions.version && <div className="dd-set-row"><small>版本</small><span>{actions.version}</span></div>}
    </section>
  </div>;
}
