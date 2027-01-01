import { setThemeMode, useThemeMode } from '../theme';
import { ChoiceSheet } from './ChoiceSheet';
import type { AppUpdate } from '../app-update';
import { AppUpdateBanner } from './AppUpdateBanner';
import { useEffect, useState } from 'react';
import { fetchVoiceStatus, getVoiceArchiveEnabled, getVoiceStyleEnabled, setVoiceArchiveEnabled, setVoiceStyleEnabled, type VoiceStatus } from '../voice';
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

export function Settings({ link, actions, onBack, update }: { update?: AppUpdate; link: LinkInfo; actions: SettingsActions; onBack: () => void }) {
  const theme = useThemeMode();
  const [confirm, setConfirm] = useState(false);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>();
  const [archiveAudio, setArchiveAudio] = useState(() => getVoiceArchiveEnabled(actions.gatewayOrigin));
  const [styleRewrite, setStyleRewrite] = useState(() => getVoiceStyleEnabled());
  const background = actions.background;
  useEffect(() => {
    if (!actions.gatewayOrigin || link.phase !== 'connected') return;
    let live = true;
    void fetchVoiceStatus(actions.gatewayOrigin).then(data => { if (live) setVoiceStatus(data); }).catch(() => {});
    return () => { live = false; };
  }, [actions.gatewayOrigin, link.phase]);
  return <div className="dd-page dd-settings">
    <PageBar title="设置" onBack={onBack} />
    {update && <AppUpdateBanner update={update} settings />}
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
    <section className="dd-card dd-set-card">
      <b>外观</b>
      <div className="dd-use-seg dd-theme-seg" role="group" aria-label="外观">
        {([['dark', '深色'], ['light', '日间银粉'], ['system', '跟随系统']] as const).map(([mode, label]) =>
          <button key={mode} type="button" aria-pressed={theme === mode} onClick={() => setThemeMode(mode)}>{label}</button>)}
      </div>
    </section>
    {background?.supported && <section className="dd-card dd-set-card">
      <div className="dd-set-row">
        <div><b>后台通知与锁屏保活</b><br /><small>保持后台连接，任务完成或需要审批时提醒我</small></div>
        <button type="button" role="switch" aria-label="后台通知与锁屏保活" aria-checked={background.state.enabled}
          className="dd-secondary" disabled={background.busy}
          onClick={() => void background.setEnabled(!background.state.enabled)}>{background.state.enabled ? '已开启' : '已关闭'}</button>
      </div>
      {background.state.enabled && <>
        <div className="dd-set-row"><small>后台连接</small><span>{background.state.running
          ? background.state.connected ? '已连接' : '正在连接' : '未连接'}</span></div>
        <div className="dd-set-row"><small>电池优化</small>
          {background.state.batteryOptimizationIgnored ? <span>已豁免</span> :
            <button type="button" className="dd-secondary" disabled={background.busy}
              onClick={() => void background.requestBatteryExemption()}>去设置防锁屏断网</button>}
        </div>
        {background.state.permission !== 'granted' && <div className="dd-set-actions">
          <button type="button" className="dd-secondary" disabled={background.busy}
            onClick={() => void background.requestPermission()}>允许系统通知</button>
          {background.state.permission === 'denied' && <small>可在系统的 AgentRelay 应用设置中开启通知。</small>}
        </div>}
      </>}
      {background.error && <p role="status" className="dd-notice">{background.error}</p>}
    </section>}
    <section className="dd-card dd-set-card">
      <div className="dd-set-row">
        <div><b>语音识别与微调留档</b><br /><small>确认发送的语音将安全留档在电脑本地，攒够后可微调识别模型</small></div>
      </div>
      {voiceStatus && <>
        <div className="dd-set-row"><small>识别引擎</small><span>{voiceStatus.asrEngine === 'whisper' ? 'Whisper（英文增强）' : 'SenseVoice-Small'}</span></div>
        <div className="dd-set-row"><small>已留档语音样本</small><span>{voiceStatus.recordedClipsCount ?? 0} / {voiceStatus.recommendedTrainThreshold ?? 100} 条{(voiceStatus.recordedClipsCount ?? 0) >= (voiceStatus.recommendedTrainThreshold ?? 100) ? '（可微调）' : ''}</span></div>
      </>}
      <div className="dd-set-row">
        <div><small>本地语音安全留档</small></div>
        <button type="button" role="switch" aria-label="本地语音安全留档" aria-checked={archiveAudio}
          className="dd-secondary" onClick={() => { const next = !archiveAudio; setArchiveAudio(next); setVoiceArchiveEnabled(next, actions.gatewayOrigin); }}>
          {archiveAudio ? '已开启' : '已关闭'}
        </button>
      </div>
      <div className="dd-set-row">
        <div><small>风格改写小模型（关闭可 0.5 秒极速出字）</small></div>
        <button type="button" role="switch" aria-label="启用风格改写小模型" aria-checked={styleRewrite}
          className="dd-secondary" onClick={() => { const next = !styleRewrite; setStyleRewrite(next); setVoiceStyleEnabled(next); }}>
          {styleRewrite ? '已开启' : '已关闭'}
        </button>
      </div>
    </section>
    <section className="dd-card dd-set-card">
      <div className="dd-set-row"><strong>AgentRelay · 接力</strong></div>
      <div className="dd-set-row"><small>Antigravity</small><span style={{ color: 'var(--dim)' }}>{actions.antigravityStatus ?? '暂未接入'}</span></div>
      {actions.version && <div className="dd-set-row"><small>版本</small><span>{actions.version}</span></div>}
    </section>
  </div>;
}

export function ComputerSheet({ connection, close }: {
  connection: NonNullable<SettingsActions['computers']>; close(): void;
}) {
  const { state, busy, message } = connection;
  const [editing, edit] = useState('');
  const [alias, rename] = useState('');
  const [removing, remove] = useState('');
  const [pasting, paste] = useState(false);
  const [text, change] = useState('');
  return <ChoiceSheet title="我的电脑" onClose={close}>
    <div className="dd-model-list">
      {state.computers?.map(pc => {
        const active = pc.id === state.computerId;
        return <section key={pc.id} style={{ paddingBlock: 8 }}>
          <button type="button" className="dd-model-option" disabled={busy || active}
            aria-pressed={active} onClick={() => void connection.switchComputer(pc.id)}>
            <strong style={{ overflowWrap: 'anywhere' }}>{pc.name}</strong>
            <small>{pc.expired ? '需重新配对' : active ? '当前 · ' + phaseText[state.phase] : '未检测 · 切换'}</small>
          </button>
          <div className="dd-set-actions">
            {editing === pc.id ? <>
              <input aria-label="电脑别名" value={alias} maxLength={60} style={{ minWidth: 0 }}
                onChange={e => rename(e.currentTarget.value)} />
              <button className="dd-secondary" disabled={busy || !alias.trim()}
                onClick={() => { void connection.rename(pc.id, alias.trim()); edit(''); }}>保存</button>
            </> : <button className="dd-link-btn" disabled={busy} onClick={() => {
              edit(pc.id); rename(pc.name); remove('');
            }}>改别名</button>}
            <button className="dd-link-btn" disabled={busy} onClick={() => {
              if (removing === pc.id) { void connection.forget(pc.id); remove(''); }
              else { remove(pc.id); edit(''); }
            }}>{removing === pc.id ? '确认解绑并清除本机草稿和缓存' : '解绑'}</button>
            {(editing === pc.id || removing === pc.id) &&
              <button className="dd-link-btn" onClick={() => { edit(''); remove(''); }}>取消</button>}
          </div>
        </section>;
      })}
      <p>仅当前电脑保持连接。切回时补查近期通知。</p>
      <button className="dd-primary" disabled={busy} onClick={() => void connection.scan()}>扫码添加电脑</button>
      <button className="dd-link-btn" onClick={() => paste(!pasting)}>粘贴配对信息</button>
      {pasting && <div className="dd-paste"><textarea aria-label="配对信息" spellCheck={false} autoComplete="off"
        maxLength={2048} value={text} onChange={e => change(e.currentTarget.value)} />
        <button className="dd-secondary" disabled={busy || !text.trim()} onClick={() => {
          void connection.pair(text.trim()); change('');
        }}>配对</button></div>}
      {message && <p role="alert">{message}</p>}
    </div>
  </ChoiceSheet>;
}
