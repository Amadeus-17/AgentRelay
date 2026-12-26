import { useState } from 'react';
import { DuoMark, ScanIcon } from './icons';
import { PageBar } from './PageBar';
import type { LinkDisplay, LinkInfo, PairingActions, SettingsActions } from './types';

export function RestoringPairing({ message, onRetry }: { message?: string; onRetry: () => void }) {
  return <main className="dd-restore" role="status" aria-label="正在恢复配对">
    <div className="dd-pair-logo"><DuoMark size={54} /></div>
    {message && <div className="dd-restore-error"><p>{message}</p><button type="button" className="dd-secondary" onClick={onRetry}>重试</button></div>}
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
      <div><b>1</b><span>电脑和手机都打开 Tailscale 并保持连接。</span></div>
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
  const background = actions.background;
  return <div className="dd-page dd-settings">
    <PageBar title="设置" onBack={onBack} />
    <section className="dd-card dd-set-card">
      <div className="dd-set-row">
        <div><div style={{ fontWeight: 700 }}>{link.computer ?? '电脑'}</div><small>已配对的电脑</small></div>
        <span className="dd-pill"><span className="dd-dot" data-state={link.display ?? link.phase} />{phaseText[link.display ?? link.phase]}</span>
      </div>
      {link.via && <div className="dd-set-row"><small>连接方式</small><span>{link.via}</span></div>}
      <div className="dd-set-actions">
        <button type="button" className="dd-secondary" disabled={actions.busy} onClick={actions.reconnect}>重新连接</button>
        {!confirm ? <button type="button" className="dd-secondary" disabled={actions.busy} onClick={() => setConfirm(true)}>解除配对</button>
          : <>
            <p className="dd-notice">解除后需要在电脑上重新显示二维码才能再次连接。</p>
            <button type="button" className="dd-secondary dd-danger" disabled={actions.busy}
              onClick={() => { setConfirm(false); actions.forget(); }}>确认解除配对</button>
            <button type="button" className="dd-secondary" onClick={() => setConfirm(false)}>取消</button>
          </>}
      </div>
    </section>
    {background?.supported && <section className="dd-card dd-set-card">
      <div className="dd-set-row">
        <div><b>后台任务通知</b><br /><small>任务完成或需要审批时提醒我</small></div>
        <button type="button" role="switch" aria-label="后台任务通知" aria-checked={background.state.enabled}
          className="dd-secondary" disabled={background.busy}
          onClick={() => void background.setEnabled(!background.state.enabled)}>{background.state.enabled ? '已开启' : '已关闭'}</button>
      </div>
      {background.state.enabled && <>
        <div className="dd-set-row"><small>后台连接</small><span>{background.state.running
          ? background.state.connected ? '已连接' : '正在连接' : '等待任务'}</span></div>
        {background.state.permission !== 'granted' && <div className="dd-set-actions">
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
      {actions.version && <div className="dd-set-row"><small>版本</small><span>{actions.version}</span></div>}
    </section>
  </div>;
}
